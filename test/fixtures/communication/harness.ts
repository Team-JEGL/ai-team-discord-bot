import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { CezarHttpError, CezarUnreachableError, type CezarHttp } from '../../../src/cezar/client.js';
import { BotStore } from '../../../src/db.js';
import type { FeatureContext } from '../../../src/features/types.js';
import { silentLogger } from '../../../src/log.js';
import { Notifier } from '../../../src/notify/notifier.js';
import { FakeCezar, FakeSink, MANAGER_ID, testConfig } from '../../helpers.js';

export const FIX = import.meta.dirname;
export function fixture<T = unknown>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8')) as T;
}

type Msg = Record<string, unknown> & { id: string; seq: number; kind: string };
type Run = Record<string, unknown> & { id: string; status: string };

/**
 * Stateful in-memory Cezar 0.20.0 for the communication routes, with the engine semantics
 * that matter: `send` without askId closes every open ask, with askId only that one (and an
 * unknown askId just sends); run messages dedupe on idempotencyKey.
 */
export class ChatCezar implements CezarHttp {
  messages: Msg[] = [];
  runs = new Map<string, { projectId: string; run: Run }>();
  calls: Array<{ method: 'GET' | 'POST'; route: string; body?: unknown }> = [];
  receipts = new Set<string>();
  runMessages: Array<{ runId: string; text: string; key: string | undefined }> = [];
  down = false;
  /** Fails the next POST matching the predicate with this error (after/before applying it). */
  failPost: { match: RegExp; error: Error; after: boolean } | undefined;
  onPost: ((route: string) => Promise<void>) | undefined;
  snapshot: unknown = fixture('snapshot.json');
  managers: unknown = fixture('managers.json');
  stops = 0;
  private nextSeq = 1000;

  add(m: Msg): Msg {
    this.messages.push(m);
    this.nextSeq = Math.max(this.nextSeq, m.seq + 1);
    return m;
  }

  setRun(projectId: string, run: Run): void {
    this.runs.set(run.id, { projectId, run });
  }

  private parse<T>(schema: z.ZodType<T>, value: unknown, route: string): T {
    const r = schema.safeParse(structuredClone(value));
    if (!r.success) throw new Error(`fake ${route} does not match schema: ${r.error.message}`);
    return r.data;
  }

  async get<T>(route: string, schema: z.ZodType<T>): Promise<T> {
    this.calls.push({ method: 'GET', route });
    if (this.down) throw new CezarUnreachableError(`GET ${route}`, new Error('ECONNREFUSED'));
    const url = new URL(`http://x${route}`);
    const p = url.pathname;
    let m: RegExpExecArray | null;
    if (p === `/workspace/managers/${MANAGER_ID}/messages`) {
      const before = url.searchParams.get('before');
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const all = [...this.messages].sort((a, b) => a.seq - b.seq).filter((x) => before === null || x.seq < Number(before));
      return this.parse(schema, { messages: all.slice(-limit), hasMore: all.length > limit }, route);
    }
    if (p === '/workspace/managers') return this.parse(schema, this.managers, route);
    if (p === `/workspace/managers/${MANAGER_ID}/snapshot`) return this.parse(schema, this.snapshot, route);
    if (p === '/workspace/runs-index') {
      return this.parse(schema, { runs: [...this.runs.values()].map(({ projectId, run }) => ({ projectId, id: run.id, status: run.status, title: run.title, createdAt: '2026-12-06T00:00:00.000Z', workflow: 'planned' })) }, route);
    }
    if ((m = /^\/p\/([^/]+)\/runs\/([^/]+)$/.exec(p))) {
      const r = this.runs.get(decodeURIComponent(m[2]!));
      if (!r || r.projectId !== decodeURIComponent(m[1]!)) throw new CezarHttpError(404, 'not found', route);
      return this.parse(schema, r.run, route);
    }
    throw new CezarHttpError(404, 'not found', route);
  }

  async post<T>(route: string, schema: z.ZodType<T>, body: unknown): Promise<T> {
    this.calls.push({ method: 'POST', route, body });
    if (this.down) throw new CezarUnreachableError(`POST ${route}`, new Error('ECONNREFUSED'));
    if (this.onPost) await this.onPost(route);
    const fail = this.failPost && this.failPost.match.test(route) ? this.failPost : undefined;
    if (fail) this.failPost = undefined;
    if (fail && !fail.after) throw fail.error;
    const result = this.apply(route, body);
    if (fail) throw fail.error;
    return this.parse(schema, result, route);
  }

  private apply(route: string, body: unknown): unknown {
    let m: RegExpExecArray | null;
    if (route === `/workspace/managers/${MANAGER_ID}/messages`) {
      const { text, askId } = body as { text: string; askId?: string };
      for (const msg of this.messages) {
        if (msg.kind === 'assistant' && msg.ask && msg.askAnswer === undefined && (askId === undefined || msg.id === askId)) msg.askAnswer = text;
      }
      this.add({ id: `u-${this.nextSeq}`, seq: this.nextSeq, at: '2026-12-06T12:00:00.000Z', kind: 'user', text });
      return { ok: true, attachments: 0 };
    }
    if (route === `/workspace/managers/${MANAGER_ID}/stop`) {
      this.stops += 1;
      return { ok: true };
    }
    if ((m = /^\/p\/([^/]+)\/runs\/([^/]+)\/(messages|continue)$/.exec(route))) {
      const runId = decodeURIComponent(m[2]!);
      const { text, idempotencyKey } = body as { text: string; idempotencyKey?: string };
      const r = this.runs.get(runId);
      if (!r) throw new CezarHttpError(404, 'not found', route);
      const receipt = `${m[3]}:${runId}:${idempotencyKey}`;
      if (idempotencyKey && this.receipts.has(receipt)) return { delivered: true };
      if (idempotencyKey) this.receipts.add(receipt);
      this.runMessages.push({ runId, text, key: idempotencyKey });
      r.run = { ...r.run, status: 'running' };
      delete r.run.attentionRequest;
      return m[3] === 'continue' ? { id: runId, status: 'running' } : { delivered: true };
    }
    throw new CezarHttpError(404, 'not found', route);
  }

  /** The SSE frame Cezar would emit for message `id`. */
  frame(id: string): { event: string; data: string } {
    const msg = this.messages.find((x) => x.id === id);
    return { event: 'manager-message', data: JSON.stringify({ managerId: MANAGER_ID, message: msg }) };
  }

  runFrame(runId: string): { event: string; data: string } {
    const r = this.runs.get(runId)!;
    return { event: 'run', data: JSON.stringify({ ...r.run, project: r.projectId }) };
  }

  postsTo(re: RegExp) {
    return this.calls.filter((c) => c.method === 'POST' && re.test(c.route));
  }
}

export const T0 = new Date('2026-12-06T12:00:00.000Z');

export function makeCtx(opts: { http: CezarHttp; store?: BotStore; sink?: FakeSink; clock?: { t: number }; publicUrl?: string; mirror?: boolean }) {
  const store = opts.store ?? new BotStore(':memory:');
  const sink = opts.sink ?? new FakeSink();
  const clock = opts.clock ?? { t: T0.getTime() };
  const now = () => new Date(clock.t);
  const config = testConfig({ features: { managerMirror: opts.mirror ?? true } });
  config.cezar.publicUrl = opts.publicUrl;
  const notifier = new Notifier({ store, sink, logger: silentLogger, maxPerMinute: 1000, now });
  const ctx: FeatureContext = {
    config,
    cezar: new FakeCezar(),
    http: opts.http,
    store,
    notifier,
    logger: silentLogger,
    managerId: MANAGER_ID,
    now,
    runtime: { startedAt: T0, eventStreamConnected: () => true, discordPingMs: () => 10 },
  };
  return { ctx, store, sink, clock, notifier };
}
