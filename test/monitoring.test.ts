import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CezarHttpError, CezarUnreachableError } from '../src/cezar/client.js';
import { BotStore } from '../src/db.js';
import { assertDisjoint, FEATURE_MODULES } from '../src/features/index.js';
import { projectsResponseSchema, runRecordSchema, runsIndexResponseSchema, type RunRecord } from '../src/features/monitoring/contract.js';
import { cezarTaskLink, hidePaths, prLinks } from '../src/features/monitoring/format.js';
import { createMonitoring, monitoringModules, type MonitoringFeature } from '../src/features/monitoring/index.js';
import { detectTransitions } from '../src/features/monitoring/transitions.js';
import { attentionProblemKey, monitoringDeliveryKey } from '../src/features/monitoring/keys.js';
import { snapshotSchema } from '../src/features/monitoring/attention.js';
import type { CommandInvocation, FeatureContext } from '../src/features/types.js';
import { registerSecret, silentLogger } from '../src/log.js';
import { Notifier, type OutboundMessage } from '../src/notify/notifier.js';
import { CHANNELS, FakeCezar, FakeHttp, FakeSink, testConfig } from './helpers.js';

const FX = path.join(import.meta.dirname, 'fixtures', 'monitoring');
const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(FX, name), 'utf8'));

const T0 = new Date('2026-12-07T03:00:00.000Z');
const P = 'ai-team-discord-bot';
const RUN = '1a2b3c4d-0000-4000-8000-000000000001';
const RUN2 = '1a2b3c4d-0000-4000-8000-000000000002';
const OTHER = '9f9f9f9f-0000-4000-8000-000000000003';
const OWNER = '100000000000000003';

function run(over: Partial<RunRecord> & { id?: string } = {}): RunRecord {
  return { id: RUN, title: 'Phase 4 monitoring', status: 'running', runner: 'claude', createdAt: T0.toISOString(), tokensUsed: 0, ...over } as RunRecord;
}

function frame(r: RunRecord, project = P) {
  return { event: 'run', data: JSON.stringify({ ...r, project, worktreePath: '/home/user/secret/worktree', systemPrompt: 'x' }) };
}

interface Harness {
  f: MonitoringFeature;
  http: FakeHttp;
  sink: FakeSink;
  cezar: FakeCezar;
  store: BotStore;
  clock: { t: number };
  stream: { up: boolean };
  index: Array<Record<string, unknown>>;
  runs: Map<string, RunRecord>;
}

function harness(o: { notifications?: boolean; store?: BotStore; sink?: FakeSink; publicUrl?: string; cooldownMs?: number; maxPerMinute?: number } = {}): Harness {
  const store = o.store ?? new BotStore(':memory:');
  const sink = o.sink ?? new FakeSink();
  const clock = { t: T0.getTime() };
  const now = () => new Date(clock.t);
  const http = new FakeHttp();
  const cezar = new FakeCezar();
  const stream = { up: true };
  const index: Array<Record<string, unknown>> = [];
  const runs = new Map<string, RunRecord>();
  const config = testConfig({ features: { ...(o.notifications ? { taskNotifications: true } : {}), ...(o.cooldownMs ? { alertCooldownMs: o.cooldownMs } : {}) } });
  if (o.publicUrl) config.cezar.publicUrl = o.publicUrl;
  // The real-shaped fixture list plus the test project.
  http.on('GET', '/projects', () => {
    const p = fixture('projects.json') as { projects: Array<Record<string, unknown>> };
    p.projects.push({ id: P, root: '/home/user/AI/tools/ai-team-discord-bot', name: 'ai-team-discord-bot', status: 'ok', repoUrl: 'https://github.com/Team-JEGL/ai-team-discord-bot' });
    return p;
  });
  http.on('GET', '/workspace/runs-index', () => ({ runs: structuredClone(index), perProjectLimit: 200, truncated: [], referenceStatuses: {} }));
  const runRoute = (id: string) => `/p/${P}/runs/${id}`;
  for (const id of [RUN, RUN2]) {
    http.on('GET', runRoute(id), () => {
      const r = runs.get(id);
      if (!r) throw new CezarHttpError(404, 'not found', 'GET run');
      return { ...structuredClone(r), worktreePath: '/home/user/AI/secret', systemPrompt: 'secret prompt' };
    });
  }
  const notifier = new Notifier({ store, sink, logger: silentLogger, maxPerMinute: o.maxPerMinute ?? 1000, now });
  const ctx: FeatureContext = {
    config,
    cezar,
    http,
    store,
    notifier,
    logger: silentLogger,
    managerId: 'mgr',
    now,
    runtime: { startedAt: T0, eventStreamConnected: () => stream.up, discordPingMs: () => 10 },
  };
  const f = createMonitoring(ctx, { healthIntervalMs: 60_000, outageGraceMs: 3 * 60_000, attentionIntervalMs: 600_000 });
  return { f, http, sink, cezar, store, clock, stream, index, runs };
}

function indexEntry(r: RunRecord, project = P): Record<string, unknown> {
  return { projectId: project, id: r.id, title: r.title, status: r.status, createdAt: r.createdAt, lastActivityAt: r.lastActivityAt ?? r.createdAt, finishedAt: r.finishedAt, archived: false, workflow: '(planned)', prRefs: [] };
}

function cmd(name: string, opts: Record<string, string | number | null> = {}): CommandInvocation {
  return {
    name,
    subcommand: null,
    userId: OWNER,
    channelId: CHANNELS.manager,
    string: (n) => (typeof opts[n] === 'string' ? (opts[n] as string) : null),
    integer: (n) => (typeof opts[n] === 'number' ? (opts[n] as number) : null),
    boolean: () => null,
  };
}

async function click(h: Harness, customId: string) {
  const res = h.f.onComponent!({ customId, values: [], userId: OWNER, channelId: CHANNELS.manager, messageId: 'm', messageChannelId: CHANNELS.manager });
  if (!('work' in res)) throw new Error('expected work');
  return res.work();
}

function buttons(reply: { components?: Array<{ components: Array<unknown> }> }): string[] {
  return (reply.components ?? []).flatMap((row) => row.components.map((c) => (c as { custom_id: string }).custom_id));
}

const posted = (h: Harness, ch: keyof typeof CHANNELS) => h.sink.in(CHANNELS[ch]);
const text = (x: unknown) => JSON.stringify(x);

describe('monitoring — contract parsing of real-shaped 0.20.0 fixtures', () => {
  it('parses /projects, /workspace/runs-index and run records, dropping local paths', () => {
    const projects = projectsResponseSchema.parse(fixture('projects.json'));
    expect(projects.projects.length).toBeGreaterThan(0);
    expect(text(projects)).not.toContain('/home/');
    const index = runsIndexResponseSchema.parse(fixture('runs-index.json'));
    expect(new Set(index.runs.map((r) => r.status))).toEqual(new Set(['failed', 'running', 'queued', 'done', 'cancelled', 'waiting']));
    expect(index.runs.some((r) => r.diffStat && r.prRefs && r.prRefs.length > 0)).toBe(true);
    for (const name of ['run-waiting.json', 'run-running.json']) {
      const raw = fixture(name) as Record<string, unknown>;
      expect(String(raw.worktreePath)).toContain('/home/');
      const r = runRecordSchema.parse(raw);
      expect(r.runner).toBe('claude');
      expect(text(r)).not.toContain('/home/');
      expect(text(r)).not.toContain('scrubbed task');
    }
    const running = runRecordSchema.parse(fixture('run-running.json'));
    expect(running.autoResumeReason).toBe('usage_limit');
  });

  it('tolerates unknown statuses and malformed optional fields', () => {
    const r = runRecordSchema.parse({ id: 'x', status: 'paused-by-future', diffStat: 'nope', prRefs: 3, usageLimitHolds: [{}] });
    expect(r.status).toBe('paused-by-future');
    expect(r.diffStat).toBeUndefined();
    expect(r.prRefs).toBeUndefined();
  });
});

describe('monitoring — transition table', () => {
  const cases: Array<[string | null, string, Partial<RunRecord>, string[]]> = [
    [null, 'queued', {}, ['created']],
    [null, 'running', {}, ['created']],
    [null, 'failed', {}, ['created', 'failed']],
    ['queued', 'running', {}, ['started']],
    ['failed', 'running', {}, ['resumed']],
    ['cancelled', 'running', {}, ['resumed']],
    ['waiting', 'running', {}, ['resumed']],
    ['review', 'running', {}, ['resumed']],
    ['running', 'waiting', {}, ['waiting']],
    ['running', 'waiting', { autoResumeReason: 'usage_limit' }, ['limit-wait']],
    ['running', 'waiting', { usageLimitHolds: [{ account: 'a', until: T0.toISOString() }] }, ['limit-wait']],
    ['running', 'cancelled', {}, ['cancelled']],
    ['queued', 'cancelled', {}, ['cancelled']],
    ['running', 'done', {}, ['completed']],
    ['running', 'review', {}, ['completed']],
    ['review', 'done', {}, []],
    ['running', 'failed', {}, ['failed']],
    ['running', 'running', {}, []],
    ['running', 'queued', {}, []],
  ];
  it.each(cases)('%s → %s %o ⇒ %o', (from, to, extra, kinds) => {
    const prev = from === null ? undefined : { status: from, runner: 'claude' };
    expect(detectTransitions(prev, { status: to, runner: 'claude', ...extra }).map((t) => t.kind)).toEqual(kinds);
  });

  it('routes kinds to channels and detects a runner change', () => {
    const ts = detectTransitions({ status: 'running', runner: 'claude' }, { status: 'failed', runner: 'codex' });
    expect(ts.map((t) => [t.kind, t.channel])).toEqual([
      ['failed', 'errors'],
      ['runner', 'tasks'],
    ]);
    expect(detectTransitions({ status: 'running', runner: 'claude' }, { status: 'done', runner: 'claude' })[0]?.channel).toBe('completed');
    expect(detectTransitions({ status: 'running', runner: null }, { status: 'running', runner: 'codex' })).toEqual([]);
  });
});

describe('monitoring — notifications', () => {
  it('posts nothing when BOT_TASK_NOTIFICATIONS is off (the default), but still tracks state', async () => {
    const h = harness();
    expect(testConfig().features.taskNotifications).toBe(false);
    await h.f.watcher.seed();
    h.f.onEvent!(frame(run({ status: 'queued', createdAt: T0.toISOString() })));
    h.f.onEvent!(frame(run({ status: 'running' })));
    h.f.onEvent!(frame(run({ status: 'failed', error: 'boom' })));
    await h.f.watcher.drain();
    expect(h.sink.sent).toHaveLength(0);
    expect(h.f.store.getRun(RUN)?.status).toBe('failed');
  });

  it('seeds silently from runs-index: no backfill of old runs or old transitions', async () => {
    const h = harness({ notifications: true });
    const old = run({ status: 'failed', createdAt: '2026-12-01T00:00:00.000Z' });
    h.index.push(indexEntry(old), indexEntry(run({ id: RUN2, status: 'done', createdAt: '2026-12-01T00:00:00.000Z' })));
    await h.f.watcher.seed();
    expect(h.f.store.getRun(RUN)?.status).toBe('failed');
    // A progress frame for an already-known run in the same status: nothing.
    h.f.onEvent!(frame(old));
    // A run older than the seed that runs-index did not list (capped): recorded, not announced.
    h.f.onEvent!(frame(run({ id: OTHER, status: 'running', createdAt: '2026-11-01T00:00:00.000Z' })));
    await h.f.watcher.drain();
    expect(h.sink.sent).toHaveLength(0);
    expect(h.f.store.getRun(OTHER)?.status).toBe('running');
  });

  it('frames that arrive before the first seed completes are absorbed silently', async () => {
    const h = harness({ notifications: true });
    h.f.onEvent!(frame(run({ status: 'running' })));
    h.f.onEvent!(frame(run({ status: 'failed' })));
    await h.f.watcher.drain();
    expect(h.sink.sent).toHaveLength(0);
    expect(h.f.store.getRun(RUN)?.status).toBe('failed');
  });

  it('announces a full lifecycle once per transition across #tasks/#completed', async () => {
    const h = harness({ notifications: true, publicUrl: 'https://cezar.example.com' });
    await h.f.watcher.seed();
    h.clock.t += 1000;
    h.f.onEvent!(frame(run({ status: 'queued', createdAt: new Date(h.clock.t).toISOString() })));
    h.f.onEvent!(frame(run({ status: 'running' })));
    h.f.onEvent!(frame(run({ status: 'waiting', autoResumeReason: 'usage_limit', autoResumeAt: '2026-12-07T05:00:00.000Z' })));
    h.f.onEvent!(frame(run({ status: 'running', runner: 'codex' })));
    h.f.onEvent!(
      frame(
        run({
          status: 'review',
          runner: 'codex',
          completionReason: 'pr_opened',
          diffStat: { adds: 10, dels: 2, files: 3 },
          branch: 'cez/1a2b3c4d',
          prRefs: [{ number: 9, origin: 'created', at: T0.toISOString() }],
          pullRequestUrl: 'http://evil.example.com/pull/1',
        }),
      ),
    );
    await h.f.watcher.drain();
    const tasks = posted(h, 'tasks').map((m) => m.message.embeds?.[0]?.title ?? '');
    expect(tasks).toEqual([
      expect.stringContaining('새 작업'),
      expect.stringContaining('작업 시작'),
      expect.stringContaining('토큰 제한 대기'),
      expect.stringContaining('작업 재개'),
      expect.stringContaining('에이전트 할당'),
    ]);
    expect(text(posted(h, 'tasks')[2])).toContain('자동 재개 예정');
    const done = posted(h, 'completed');
    expect(done).toHaveLength(1);
    const body = text(done[0]);
    expect(body).toContain('https://github.com/Team-JEGL/ai-team-discord-bot/pull/9');
    expect(body).not.toContain('evil.example.com');
    expect(body).toContain('https://cezar.example.com/p/ai-team-discord-bot/tasks/' + RUN);
    expect(body).toContain('+10 / -2');
    expect(body).toContain('확인 불가');
    expect(body).not.toContain('/home/');
    expect(posted(h, 'errors')).toHaveLength(0);
  });

  it('a storm of duplicate frames posts one message per transition', async () => {
    const h = harness({ notifications: true });
    h.index.push(indexEntry(run({ status: 'running' })));
    await h.f.watcher.seed();
    for (let i = 0; i < 50; i++) h.f.onEvent!(frame(run({ status: 'done', lastActivityAt: new Date(T0.getTime() + i).toISOString() })));
    await h.f.watcher.drain();
    expect(posted(h, 'completed')).toHaveLength(1);
  });

  it('a restart on the same database file does not re-post, and a reconnect re-seeds silently', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-'));
    const file = path.join(dir, 'bot.db');
    const sink = new FakeSink();
    const a = harness({ notifications: true, store: new BotStore(file), sink });
    a.index.push(indexEntry(run({ status: 'running' })));
    await a.f.watcher.seed();
    a.f.onEvent!(frame(run({ status: 'done' })));
    await a.f.watcher.drain();
    expect(sink.sent).toHaveLength(1);
    await a.f.stop!();
    a.store.shutdown();

    const b = harness({ notifications: true, store: new BotStore(file), sink });
    b.index.push(indexEntry(run({ status: 'done' })));
    await b.f.watcher.seed();
    // The stream replays the current record after reconnecting.
    b.f.onEvent!(frame(run({ status: 'done' })));
    await b.f.watcher.drain();
    expect(sink.sent).toHaveLength(1);

    // Missed while disconnected: running → failed. The reconnect sync absorbs it silently.
    b.index.splice(0, 1, indexEntry(run({ status: 'failed' })));
    b.f.onConnected!();
    await b.f.watcher.seed();
    b.f.onEvent!(frame(run({ status: 'failed' })));
    await b.f.watcher.drain();
    expect(sink.sent).toHaveLength(1);
    b.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('failures: error redacted and path-free, one alert per run per cooldown; other flapping is not suppressed', async () => {
    const h = harness({ notifications: true, cooldownMs: 60 * 60_000 });
    h.index.push(indexEntry(run({ status: 'running' })));
    await h.f.watcher.seed();
    const error = 'spawn failed in /home/user/AI/projects/x/.ai/worktree with token ghp_' + 'a'.repeat(36) + ' @everyone';
    h.f.onEvent!(frame(run({ status: 'failed', error })));
    h.f.onEvent!(frame(run({ status: 'running' })));
    h.f.onEvent!(frame(run({ status: 'failed', error })));
    await h.f.watcher.drain();
    expect(posted(h, 'errors')).toHaveLength(1);
    const body = text(posted(h, 'errors')[0]);
    expect(body).toContain('[경로]');
    expect(body).not.toContain('/home/');
    expect(body).not.toContain('ghp_');
    expect(body).not.toContain('@everyone');
    // Resumes are distinct transitions: both announced.
    expect(posted(h, 'tasks').filter((m) => text(m).includes('작업 재개'))).toHaveLength(1);
    h.clock.t += 61 * 60_000;
    h.f.onEvent!(frame(run({ status: 'running' })));
    h.f.onEvent!(frame(run({ status: 'failed', error })));
    await h.f.watcher.drain();
    expect(posted(h, 'errors')).toHaveLength(2);
    expect(posted(h, 'tasks').filter((m) => text(m).includes('작업 재개'))).toHaveLength(2);
  });

  it('a waiting run with a question points to #questions; archived runs and deletions are handled', async () => {
    const h = harness({ notifications: true });
    h.index.push(indexEntry(run({ status: 'running' })));
    await h.f.watcher.seed();
    h.f.onEvent!(frame(run({ status: 'waiting', attentionRequest: { requestId: 'r', askedAt: T0.toISOString(), questions: [{ question: 'Which DB?' }, { question: 'Port?' }] } })));
    h.f.onEvent!(frame(run({ id: RUN2, status: 'failed', archived: true, createdAt: new Date(T0.getTime() + 5).toISOString() })));
    await h.f.watcher.drain();
    expect(posted(h, 'tasks')).toHaveLength(1);
    expect(text(posted(h, 'tasks')[0])).toContain('#questions');
    expect(text(posted(h, 'tasks')[0])).toContain('Which DB?');
    expect(posted(h, 'errors')).toHaveLength(0);
    h.f.onEvent!({ event: 'run-deleted', data: JSON.stringify({ id: RUN, project: P }) });
    expect(h.f.store.getRun(RUN)).toBeUndefined();
    h.f.onEvent!({ event: 'run', data: '{not json' });
  });
});

describe('monitoring — Cezar connection alerts', () => {
  it('alerts once per outage after the grace period, honours the cooldown and announces recovery once', async () => {
    const h = harness({ cooldownMs: 60 * 60_000 });
    await h.f.outage.check();
    expect(h.sink.sent).toHaveLength(0);
    h.cezar.down = true;
    await h.f.outage.check();
    h.clock.t += 2 * 60_000;
    await h.f.outage.check();
    expect(h.sink.sent).toHaveLength(0);
    h.clock.t += 2 * 60_000;
    await h.f.outage.check();
    h.clock.t += 60_000;
    await h.f.outage.check();
    expect(posted(h, 'errors')).toHaveLength(1);
    expect(posted(h, 'errors')[0]?.message.content).toContain('Cezar 연결 장애');
    h.cezar.down = false;
    await h.f.outage.check();
    await h.f.outage.check();
    expect(posted(h, 'errors')).toHaveLength(2);
    expect(posted(h, 'errors')[1]?.message.content).toContain('복구');
    // A new outage inside the cooldown: no second alert, so no recovery either.
    h.stream.up = false;
    await h.f.outage.check();
    h.clock.t += 5 * 60_000;
    await h.f.outage.check();
    h.stream.up = true;
    await h.f.outage.check();
    expect(posted(h, 'errors')).toHaveLength(2);
  });

  it('remembers an alerted outage across a restart and announces the recovery', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-'));
    const file = path.join(dir, 'bot.db');
    const sink = new FakeSink();
    const a = harness({ store: new BotStore(file), sink });
    a.cezar.down = true;
    await a.f.outage.check();
    a.clock.t += 4 * 60_000;
    await a.f.outage.check();
    expect(sink.sent).toHaveLength(1);
    a.store.shutdown();
    const b = harness({ store: new BotStore(file), sink });
    b.clock.t = a.clock.t + 60_000;
    b.cezar.down = true;
    await b.f.outage.check();
    expect(sink.sent).toHaveLength(1);
    b.cezar.down = false;
    await b.f.outage.check();
    expect(sink.sent).toHaveLength(2);
    expect(sink.sent[1]?.message.content).toContain('복구');
    b.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('monitoring — /projects /tasks /task', () => {
  it('/projects shows counts and never a filesystem path', async () => {
    const h = harness();
    h.index.push(
      indexEntry(run({ status: 'running' })),
      indexEntry(run({ id: RUN2, status: 'failed', finishedAt: '2026-12-07T01:00:00.000Z' })),
      indexEntry(run({ id: OTHER, status: 'failed', finishedAt: '2026-12-01T01:00:00.000Z' })),
    );
    const r = await h.f.onCommand!(cmd('projects'));
    const body = text(r);
    expect(body).toContain('ai-team-discord-bot');
    expect(body).toMatch(/실행 1 · 대기열 0 · 응답 대기 0 · 리뷰 0 · 오늘 실패 1/);
    expect(body).not.toContain('/home/');
    expect(body).not.toContain('root');
  });

  it('/tasks filters, sorts by latest activity and limits', async () => {
    const h = harness();
    h.index.push(
      indexEntry(run({ id: RUN, title: 'older', status: 'running', lastActivityAt: '2026-12-07T01:00:00.000Z' })),
      indexEntry(run({ id: RUN2, title: 'newer', status: 'waiting', lastActivityAt: '2026-12-07T02:00:00.000Z' })),
      indexEntry(run({ id: OTHER, title: 'done one', status: 'done', lastActivityAt: '2026-12-07T02:30:00.000Z' }), 'other'),
    );
    const all = text(await h.f.onCommand!(cmd('tasks')));
    expect(all.indexOf('done one')).toBeLessThan(all.indexOf('newer'));
    expect(all.indexOf('newer')).toBeLessThan(all.indexOf('older'));
    const active = text(await h.f.onCommand!(cmd('tasks', { status: 'active', project: P })));
    expect(active).toContain('newer');
    expect(active).toContain('older');
    expect(active).not.toContain('done one');
    const one = text(await h.f.onCommand!(cmd('tasks', { limit: 1 })));
    expect(one).toContain('작업 1/3개');
  });

  it('/task resolves an 8-char prefix and renders a safe detail', async () => {
    const h = harness({ publicUrl: 'https://cezar.example.com' });
    const r = run({
      status: 'failed',
      error: 'git push failed: /home/user/AI/x Bearer abcdefghijklmnopqrstuvwxyz',
      prRefs: [{ number: 3, url: 'https://github.com/Team-JEGL/ai-team-discord-bot/pull/3', origin: 'created', at: T0.toISOString() }],
      pullRequestUrl: 'https://user:pw@github.com/a/b/pull/1',
      costUsd: 1.234,
      tokensUsed: 1200,
      usageLimitHolds: [{ account: 'default', until: '2026-12-07T05:00:00.000Z' }],
    });
    h.runs.set(RUN, r);
    h.index.push(indexEntry(r), indexEntry(run({ id: OTHER })));
    const reply = await h.f.onCommand!(cmd('task', { id: RUN.slice(0, 8) }));
    const body = text(reply);
    expect(body).toContain('pull/3');
    expect(body).not.toContain('user:pw');
    expect(body).toContain('[경로]');
    expect(body).not.toContain('/home/');
    expect(body).not.toContain('secret prompt');
    expect(body).not.toContain('abcdefghijklmnop');
    expect(body).toContain('$1.23');
    expect(body).toContain('토큰 제한 대기');
    expect(body).toContain('https://cezar.example.com/p/ai-team-discord-bot/tasks/');
  });

  it('/task rejects malformed ids before any route is built and reports ambiguity / not found', async () => {
    const h = harness();
    h.index.push(indexEntry(run({ id: RUN })), indexEntry(run({ id: RUN2 })));
    expect((await h.f.onCommand!(cmd('task', { id: '../../projects' }))).content).toContain('형식');
    expect(h.http.calls).toHaveLength(0);
    expect((await h.f.onCommand!(cmd('task', { id: '1a2b3c4d' }))).content).toContain('여러 작업');
    expect((await h.f.onCommand!(cmd('task', { id: 'ffffffff' }))).content).toContain('찾을 수 없습니다');
  });

  it('reports Cezar being unreachable without leaking details', async () => {
    const h = harness();
    h.http.down = true;
    expect((await h.f.onCommand!(cmd('tasks'))).content).toContain('Cezar에 연결할 수 없습니다');
  });

  it('wires into the registry without colliding with other modules', () => {
    expect(() => assertDisjoint(FEATURE_MODULES, { commands: ['help', 'status'], prefixes: ['appr:'] })).not.toThrow();
    expect(monitoringModules[0]?.commands.map((c) => c.name)).toEqual(['projects', 'tasks', 'task', 'stop', 'resume']);
    for (const c of monitoringModules[0]!.commands) expect(c.description.length).toBeLessThanOrEqual(100);
  });

  it('hides local paths and builds only safe links', () => {
    const p = hidePaths('see /home/u/x and C:\\Users\\u and https://github.com/o/home/pull/1 and ~/x');
    expect(p).toBe('see [경로] and [경로] and https://github.com/o/home/pull/1 and [경로]');
    expect(prLinks({ prRefs: [{ number: 2, origin: 'marker', at: '' }] }, 'https://github.com/o/r.git')).toEqual(['https://github.com/o/r/pull/2']);
    expect(prLinks({ prNumber: 5 }, 'git@github.com:o/r.git')).toEqual([]);
    expect(cezarTaskLink(undefined, P, RUN)).toBeUndefined();
  });
});

describe('monitoring — /stop and /resume', () => {
  function setup(status: string, extra: Partial<RunRecord> = {}) {
    const h = harness();
    const r = run({ status, ...extra });
    h.runs.set(RUN, r);
    h.index.push(indexEntry(r));
    let cancels = 0;
    h.http.on('POST', `/p/${P}/runs/${RUN}/cancel`, () => {
      cancels += 1;
      h.runs.set(RUN, run({ status: 'cancelled' }));
      return { cancelled: true };
    });
    return { h, cancels: () => cancels };
  }

  it('/stop asks for confirmation, cancels once on a double click and audits it', async () => {
    const { h, cancels } = setup('running');
    const prompt = await h.f.onCommand!(cmd('stop', { id: RUN }));
    expect(cancels()).toBe(0);
    const [ok, no] = buttons(prompt as never);
    expect(ok).toMatch(/^mon:v1:ok:/);
    expect(no).toMatch(/^mon:v1:no:/);
    expect(ok!.length).toBeLessThanOrEqual(100);
    expect(ok).not.toContain(RUN);
    const [a, b] = await Promise.all([click(h, ok!), click(h, ok!)]);
    expect(cancels()).toBe(1);
    expect([a.content, b.content].join(' ')).toContain('중단했습니다');
    expect([a.content, b.content].join(' ')).toMatch(/이미 처리/);
    expect((await click(h, ok!)).content).toContain('이미 처리된');
    expect(h.f.store.auditLog().map((x) => [x.action, x.outcome, x.userId])).toEqual([['stop', 'cancelled', OWNER]]);
  });

  it('/stop refuses a terminal run, at command time and again at confirm time', async () => {
    const { h, cancels } = setup('done');
    expect((await h.f.onCommand!(cmd('stop', { id: RUN }))).content).toContain('중단할 수 없습니다');
    h.runs.set(RUN, run({ status: 'running' }));
    const [ok] = buttons((await h.f.onCommand!(cmd('stop', { id: RUN }))) as never);
    h.runs.set(RUN, run({ status: 'failed' }));
    expect((await click(h, ok!)).content).toContain('중단할 수 없습니다');
    expect(cancels()).toBe(0);
    expect(h.f.store.auditLog().map((x) => x.outcome)).toEqual(['refused', 'refused']);
  });

  it('the cancel button dismisses; an expired confirmation does nothing', async () => {
    const { h, cancels } = setup('running');
    const [, no] = buttons((await h.f.onCommand!(cmd('stop', { id: RUN }))) as never);
    expect((await click(h, no!)).content).toContain('취소');
    const [ok2] = buttons((await h.f.onCommand!(cmd('stop', { id: RUN }))) as never);
    h.clock.t += 11 * 60_000;
    expect((await click(h, ok2!)).content).toContain('시간이 지났습니다');
    expect(cancels()).toBe(0);
    expect((await click(h, 'mon:v1:ok:unknowntoken')).content).toContain('만료');
  });

  it('/resume sends one idempotent continue, reusing the key after a lost response', async () => {
    const { h } = setup('failed');
    const bodies: unknown[] = [];
    let lose = true;
    h.http.on('POST', `/p/${P}/runs/${RUN}/continue`, (body: unknown) => {
      bodies.push(body);
      if (lose) {
        lose = false;
        throw new CezarUnreachableError('continue', new Error('timeout'));
      }
      h.runs.set(RUN, run({ status: 'running' }));
      return { continued: true };
    });
    const [ok] = buttons((await h.f.onCommand!(cmd('resume', { id: RUN, message: 'fix the test' }))) as never);
    expect((await click(h, ok!)).content).toContain('다시 누르면');
    expect((await click(h, ok!)).content).toContain('재개했습니다');
    expect((await click(h, ok!)).content).toContain('이미 처리된');
    expect(bodies).toHaveLength(2);
    const [first, second] = bodies as Array<{ text: string; idempotencyKey: string }>;
    expect(first!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
    expect(first!.text).toBe('fix the test');
    expect(h.f.store.auditLog().map((x) => x.outcome)).toEqual(['error', 'continued']);
  });

  it('/resume points a question-waiting run to #questions and refuses active runs', async () => {
    const { h } = setup('waiting', { attentionRequest: { requestId: 'q', askedAt: T0.toISOString(), questions: [{ question: 'A or B?' }] } });
    expect((await h.f.onCommand!(cmd('resume', { id: RUN }))).content).toContain('#questions');
    h.runs.set(RUN, run({ status: 'running' }));
    expect((await h.f.onCommand!(cmd('resume', { id: RUN }))).content).toContain('재개할 수 없습니다');
    expect(h.http.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('/resume surfaces a Cezar 409 and closes the confirmation', async () => {
    const { h } = setup('cancelled');
    h.http.on('POST', `/p/${P}/runs/${RUN}/continue`, () => {
      throw new CezarHttpError(409, 'no agent session to resume', 'continue');
    });
    const [ok] = buttons((await h.f.onCommand!(cmd('resume', { id: RUN }))) as never);
    expect((await click(h, ok!)).content).toContain('no agent session to resume');
    expect((await click(h, ok!)).content).toContain('이미 처리된');
    expect(h.f.store.auditLog().map((x) => x.outcome)).toEqual(['rejected']);
  });
});

describe('monitoring — durable Discord delivery', () => {
  it.each([false, true])('recovers a reserved message on restart (already accepted: %s)', async (accepted) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-reserved-'));
    const file = path.join(dir, 'bot.sqlite');
    let store = new BotStore(file);
    const sink = new FakeSink();
    const receipts = new Map<string, string>();
    const attempts: Array<string | undefined> = [];
    const send = async (channelId: string, message: OutboundMessage, nonce?: string) => {
      attempts.push(nonce);
      if (!nonce) throw new Error('missing stable nonce');
      const receipt = receipts.get(nonce);
      if (receipt) return receipt;
      const id = `discord-${receipts.size + 1}`;
      receipts.set(nonce, id);
      sink.sent.push({ channelId, message, messageId: id });
      return id;
    };
    sink.send = send;
    try {
      const first = harness({ notifications: true, store, sink });
      first.index.push(indexEntry(run()));
      await first.f.watcher.seed();
      // Prevent the in-process drain to put the crash at a precise durable boundary.
      first.f.watcher.retry = async () => undefined;
      first.f.onEvent!(frame(run({ status: 'done' })));
      const row = store.db.prepare('SELECT key, request, nonce FROM mon_outbox').get() as { key: string; request: string; nonce: string };
      expect(row.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
      store.db.prepare(`
        INSERT INTO notifications (dedup_key, channel_id, state, owner, first_at, updated_at)
        VALUES (?, ?, 'sending', 'crashed-process', ?, ?)
      `).run(row.key, CHANNELS.completed, T0.toISOString(), T0.toISOString());
      if (accepted) {
        const { embed } = JSON.parse(row.request);
        await send(CHANNELS.completed, { embeds: [embed] }, row.nonce);
      }
      store.shutdown();
      store = new BotStore(file);
      const restarted = harness({ notifications: true, store, sink });
      await restarted.f.watcher.retry();
      await restarted.f.watcher.retry();
      expect(attempts).toEqual(accepted ? [row.nonce, row.nonce] : [row.nonce]);
      expect(sink.sent).toHaveLength(1);
      expect(store.db.prepare('SELECT state FROM notifications WHERE dedup_key = ?').get(row.key)?.state).toBe('sent');
      expect(store.db.prepare('SELECT key FROM mon_outbox').all()).toEqual([]);
    } finally {
      store.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes only rendered and redacted delivery data', async () => {
    const h = harness({ notifications: true });
    const secret = 'synthetic' + String.fromCharCode(34, 92, 10) + 'credentials';
    registerSecret(secret);
    h.index.push(indexEntry(run()));
    await h.f.watcher.seed();
    h.f.watcher.retry = async () => undefined;
    h.f.onEvent!(frame(run({
      status: 'failed', error: `failed in /home/test/private: ${secret}`,
      activity: 'unused-activity-marker', baseBranch: 'unused-branch-marker',
    })));
    const row = h.store.db.prepare('SELECT request FROM mon_outbox').get()!;
    const request = JSON.parse(String(row.request));
    expect(Object.keys(request).sort()).toEqual(['channelId', 'cooldownMs', 'embed']);
    expect(request.embed.description).toContain('[REDACTED]');
    expect(request.embed.description).toContain('[경로]');
    expect(JSON.stringify(request)).not.toMatch(/synthetic|credentials|unused-|\/home\/test/);
  });

  it('migrates legacy run and attention requests in place and keeps their schedule', async () => {
    const store = new BotStore(':memory:');
    store.db.exec(`CREATE TABLE mon_outbox (
      key TEXT PRIMARY KEY, source TEXT NOT NULL, request TEXT NOT NULL,
      queued_at INTEGER NOT NULL, next_attempt INTEGER NOT NULL
    )`);
    const insert = store.db.prepare('INSERT INTO mon_outbox VALUES (?, ?, ?, ?, ?)');
    const secret = 'synthetic-migration-secret';
    registerSecret(secret);
    const queuedAt = T0.getTime();
    const nextAttempt = queuedAt + 60_000;
    insert.run('legacy-run', 'run', JSON.stringify({
      transition: { kind: 'failed', channel: 'errors', from: 'running', to: 'failed' },
      projectId: P, run: run({ error: secret, activity: 'unused-legacy-activity' }),
    }), queuedAt, nextAttempt);
    insert.run('legacy-attention', 'attention', JSON.stringify({ text: `alert ${secret}` }), queuedAt, nextAttempt);
    new Notifier({ store, sink: new FakeSink(), logger: silentLogger, maxPerMinute: 1000 });
    store.db.prepare(`
      INSERT INTO notifications (dedup_key, channel_id, state, owner, first_at, updated_at)
      VALUES ('legacy-run', ?, 'sending', 'old-process', ?, ?)
    `).run(CHANNELS.errors, T0.toISOString(), T0.toISOString());
    const h = harness({ notifications: true, store });
    const rows = () => store.db.prepare('SELECT * FROM mon_outbox ORDER BY key').all();
    const migrated = rows();
    expect(migrated).toHaveLength(2);
    expect(JSON.stringify(migrated)).not.toMatch(/synthetic-migration-secret|unused-legacy-activity/);
    for (const row of migrated) {
      expect(row.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(row.queued_at).toBe(queuedAt);
      expect(row.next_attempt).toBe(nextAttempt);
      expect(String(row.request)).toContain('[REDACTED]');
    }
    harness({ notifications: true, store });
    expect(rows()).toEqual(migrated);
    await h.f.watcher.retry();
    await h.f.attention.retry();
    expect(h.sink.sent).toHaveLength(0);
    h.clock.t = nextAttempt;
    await h.f.watcher.retry();
    await h.f.attention.retry();
    expect(h.sink.sent).toHaveLength(2);
    expect(store.db.prepare("SELECT state FROM notifications WHERE dedup_key = ?").get(monitoringDeliveryKey('legacy-run'))?.state).toBe('sent');
    expect(rows()).toEqual([]);
    store.shutdown();
  });

  it('migrates attention identities together with pending reservations and sent history', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-monitor-keys-'));
    const file = path.join(dir, 'bot.sqlite');
    let store = new BotStore(file);
    const sink = new FakeSink();
    const secret = ['synthetic', 'key', 'secret'].join('-');
    registerSecret(secret);
    const rawKey = `check:${secret}:123`;
    const delivery = (seq: number) => `mon:attn:${rawKey}:${seq}`;
    const at = T0.toISOString();
    const nonce = 'saved-synthetic-nonce';
    const route = '/workspace/managers/mgr/snapshot';
    try {
      harness({ notifications: true, store, sink });
      store.db.prepare('DELETE FROM mon_meta WHERE key = ?').run('opaque-keys-v1');
      const problem = store.db.prepare('INSERT INTO mon_attention VALUES (?, ?, ?, ?)');
      problem.run('__seeded__', 0, 0, at);
      problem.run(rawKey, 1, 2, at);
      const queueAt = T0.getTime() + 60_000;
      store.db.prepare('INSERT INTO mon_outbox (key, source, request, queued_at, next_attempt, nonce) VALUES (?, ?, ?, ?, ?, ?)').run(
        delivery(2), 'attention', JSON.stringify({ channelId: CHANNELS.errors, content: 'safe message' }), T0.getTime(), queueAt, nonce,
      );
      const history = store.db.prepare(`
        INSERT INTO notifications (dedup_key, channel_id, state, message_ids, owner, first_at, last_sent_at, suppressed, updated_at)
        VALUES (?, ?, ?, ?, 'old-process', ?, ?, 3, ?)
      `);
      history.run(delivery(1), CHANNELS.errors, 'sent', '["old-discord-id"]', at, at, at);
      history.run(delivery(2), CHANNELS.errors, 'sending', '[]', at, null, at);
      history.run('unrelated-notice', CHANNELS.errors, 'sent', '["other-id"]', at, at, at);
      store.shutdown();

      store = new BotStore(file);
      const { f, http, clock } = harness({ notifications: true, store, sink });
      let attention: unknown[] = [{ key: rawKey, kind: 'pr-checks-failing', projectId: P, title: 'test failure' }];
      http.on('GET', route, () => ({ projects: [], attention }));
      const pending = () => store.db.prepare('SELECT * FROM mon_outbox').all();
      const alerts = () => store.db.prepare('SELECT * FROM mon_attention ORDER BY key').all();
      const sent = () => store.db.prepare('SELECT * FROM notifications ORDER BY dedup_key').all();
      expect(JSON.stringify([pending(), alerts(), sent()])).not.toContain(secret);
      expect(alerts()).toContainEqual({ key: attentionProblemKey(rawKey), active: 1, seq: 2, updated_at: at });
      expect(pending()[0]).toMatchObject({ key: monitoringDeliveryKey(delivery(2)), nonce, next_attempt: queueAt });
      expect(sent()).toContainEqual(expect.objectContaining({
        dedup_key: monitoringDeliveryKey(delivery(1)), state: 'sent', message_ids: '["old-discord-id"]', last_sent_at: at, suppressed: 3,
      }));
      expect(sent()).toContainEqual(expect.objectContaining({ dedup_key: 'unrelated-notice', state: 'sent' }));
      const migrated = [pending(), alerts(), sent()];
      harness({ notifications: true, store, sink });
      expect([pending(), alerts(), sent()]).toEqual(migrated);

      const nonces: Array<string | undefined> = [];
      const send = sink.send.bind(sink);
      sink.send = (channelId: string, message: OutboundMessage, requestNonce?: string) => {
        nonces.push(requestNonce);
        return send(channelId, message);
      };
      expect(await f.attention.poll()).toBe(0);
      clock.t = queueAt;
      expect(await f.attention.poll()).toBe(1);
      expect(await f.attention.poll()).toBe(0);
      expect(nonces).toEqual([nonce]);
      expect(pending()).toEqual([]);
      attention = [];
      await f.attention.poll();
      attention = [{ key: rawKey, kind: 'pr-checks-failing', projectId: P, title: 'test failure again' }];
      expect(await f.attention.poll()).toBe(1);
      expect(sent()).toContainEqual(expect.objectContaining({ dedup_key: monitoringDeliveryKey(delivery(3)), state: 'sent' }));
      expect(JSON.stringify([alerts(), sent()])).not.toContain(secret);
    } finally {
      store.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries a failed completion after reopening SQLite and deduplicates replayed frames', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-outbox-'));
    const file = path.join(dir, 'bot.sqlite');
    const sink = new FakeSink();
    let store = new BotStore(file);
    try {
      const first = harness({ notifications: true, store, sink });
      first.index.push(indexEntry(run()));
      await first.f.watcher.seed();
      sink.failSends = 1;
      const done = frame(run({ status: 'done' }));
      first.f.onEvent!(done);
      first.f.onEvent!(done);
      await first.f.watcher.drain();
      expect(sink.failSends).toBe(0);
      expect(sink.sent).toHaveLength(0);
      expect(first.f.store.getRun(RUN)?.status).toBe('done');

      store.shutdown();
      store = new BotStore(file);
      const restarted = harness({ notifications: true, store, sink });
      await restarted.f.watcher.retry();
      expect(sink.sent).toHaveLength(0);
      restarted.clock.t += 60_000;
      await restarted.f.watcher.seed();
      restarted.f.onEvent!(done);
      await Promise.all([restarted.f.watcher.retry(), restarted.f.watcher.retry()]);
      restarted.f.onEvent!(done);
      await restarted.f.watcher.retry();
      expect(posted(restarted, 'completed')).toHaveLength(1);
    } finally {
      store.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries rate-limited completions on a later delivery pass without new frames', async () => {
    const h = harness({ notifications: true, maxPerMinute: 1 });
    h.index.push(indexEntry(run()), indexEntry(run({ id: RUN2 })));
    await h.f.watcher.seed();
    h.f.onEvent!(frame(run({ status: 'done' })));
    h.f.onEvent!(frame(run({ id: RUN2, status: 'done' })));
    await h.f.watcher.drain();
    expect(posted(h, 'completed')).toHaveLength(1);
    await h.f.watcher.retry();
    expect(posted(h, 'completed')).toHaveLength(1);
    h.clock.t += 60_000;
    await h.f.watcher.retry();
    expect(posted(h, 'completed')).toHaveLength(2);
  });

  it('retries a failed attention episode even if the problem has cleared', async () => {
    const h = harness({ notifications: true });
    const route = '/workspace/managers/mgr/snapshot';
    let attention: unknown[] = [];
    h.http.on('GET', route, () => ({ projects: [], attention }));
    await h.f.attention.poll();
    attention = [{ key: 'pr-checks-failing:p:9', kind: 'pr-checks-failing', projectId: P, number: 9 }];
    h.sink.failSends = 1;
    expect(await h.f.attention.poll()).toBe(0);
    expect(await h.f.attention.poll()).toBe(0);
    expect(h.sink.sent).toHaveLength(0);
    attention = [];
    h.clock.t += 60_000;
    expect(await h.f.attention.poll()).toBe(1);
    expect(await h.f.attention.poll()).toBe(0);
    expect(posted(h, 'errors')).toHaveLength(1);
  });
});

describe('monitoring — CI / automation failures from the manager snapshot', () => {
  const route = '/workspace/managers/mgr/snapshot';

  it('parses the real-shaped snapshot and watches only failure kinds', () => {
    const snap = snapshotSchema.parse(fixture('manager-snapshot.json'));
    expect(snap.attention.map((a) => a.kind)).toContain('pr-checks-failing');
  });

  it('seeds silently, announces a new failure once, forgets it when fixed and re-announces a recurrence', async () => {
    const h = harness({ notifications: true });
    const snap = fixture('manager-snapshot.json') as { attention: Array<Record<string, unknown>>; projects: Array<Record<string, unknown>> };
    const failing = snap.attention.find((a) => a.kind === 'pr-checks-failing')!;
    let attention = [...snap.attention];
    let projects = snap.projects;
    h.http.on('GET', route, () => ({ ...snap, attention, projects }));
    expect(await h.f.attention.poll()).toBe(0); // first poll: existing failure is not backfilled
    expect(await h.f.attention.poll()).toBe(0);
    const fresh = { ...failing, key: 'pr-checks-failing:p:77', number: 77, title: 'feat: x', url: 'https://github.com/o/r/pull/77' };
    attention = [...attention, fresh];
    expect(await h.f.attention.poll()).toBe(1);
    expect(await h.f.attention.poll()).toBe(0);
    expect(posted(h, 'errors')[0]?.message.content).toContain('CI 실패: PR #77');
    attention = attention.filter((a) => a.key !== fresh.key);
    await h.f.attention.poll();
    attention = [...attention, fresh];
    expect(await h.f.attention.poll()).toBe(1);
    projects = [{ ...projects[0], prsUnavailable: 'gh auth: token expired for /home/user/.config' }];
    expect(await h.f.attention.poll()).toBe(1);
    const last = posted(h, 'errors').at(-1)?.message.content ?? '';
    expect(last).toContain('GitHub 조회 불가');
    expect(last).not.toContain('/home/');
    // Non-failure kinds (pr-ready, task-needs-you, …) never post.
    expect(posted(h, 'errors')).toHaveLength(3);
  });

  it('posts nothing with task notifications off', async () => {
    const h = harness();
    const snap = fixture('manager-snapshot.json') as { attention: Array<Record<string, unknown>> };
    let attention: Array<Record<string, unknown>> = [];
    h.http.on('GET', route, () => ({ ...snap, attention }));
    await h.f.attention.poll();
    attention = snap.attention;
    expect(await h.f.attention.poll()).toBe(0);
    expect(h.sink.sent).toHaveLength(0);
  });
});
