import type { ApprovalPresenter } from '../src/approvals/service.js';
import type { CardView } from '../src/approvals/view.js';
import { CezarHttpError, CezarUnreachableError, type CezarApi, type CezarHttp, type MergeStateResult, type MessagesPage } from '../src/cezar/client.js';
import type { ManagerSummary, MergePrCard, MergeState } from '../src/cezar/contract.js';
import { DEFAULT_FEATURE_CONFIG, type BotConfig, type ChannelKey } from '../src/config.js';
import type { ApprovalKey } from '../src/db.js';

/** Distinct fake channel ids per role; every one is "configured". */
export const CHANNELS: Record<ChannelKey, string> = {
  approvals: '100000000000000010',
  manager: '100000000000000011',
  questions: '100000000000000012',
  tasks: '100000000000000013',
  completed: '100000000000000014',
  errors: '100000000000000015',
  server: '100000000000000016',
  usage: '100000000000000017',
  dailyReport: '100000000000000018',
};

/** A full BotConfig for tests; `apiUrl` and anything else can be overridden. */
export function testConfig(over: { apiUrl?: string; features?: Partial<BotConfig['features']>; channels?: Partial<Record<ChannelKey, string | undefined>> } = {}): BotConfig {
  const channels = { ...CHANNELS, ...over.channels };
  return {
    discord: {
      token: 'x'.repeat(30),
      applicationId: '100000000000000001',
      guildId: '100000000000000002',
      ownerId: '100000000000000003',
      approvalsChannelId: channels.approvals ?? CHANNELS.approvals,
      channelIds: new Set(Object.values(channels).filter((c): c is string => c !== undefined)),
      channels,
    },
    cezar: { apiUrl: over.apiUrl ?? 'http://127.0.0.1:4321', publicUrl: undefined, managerId: undefined, timeoutMs: 1000, decisionTimeoutMs: 1000 },
    dbPath: ':memory:',
    logLevel: 'error',
    reconcileIntervalMs: 60_000,
    approvalMaxAgeMs: 72 * 3_600_000,
    historyPages: 3,
    features: { ...DEFAULT_FEATURE_CONFIG, subscriptionUsage: { ...DEFAULT_FEATURE_CONFIG.subscriptionUsage, enabled: false }, ...over.features },
  };
}

export const MANAGER_ID = '00000000-0000-4000-8000-00000000a001';
export const HEAD = 'a'.repeat(40);
export const NOW = new Date('2026-12-06T12:00:00.000Z');

let seq = 100;
type Loose<T> = { [K in keyof T]?: T[K] | undefined };
export function card(overrides: Omit<Partial<MergePrCard>, 'action'> & { action?: Loose<MergePrCard['action']> } = {}): MergePrCard {
  const { action, ...rest } = overrides;
  seq += 1;
  const built = {
    id: `act-${seq}`,
    seq,
    at: '2026-12-06T11:00:00.000Z',
    kind: 'action',
    status: 'pending',
    reason: 'Review approved, CI green; ready to squash.',
    ...rest,
    action: { type: 'merge-pr', projectId: 'ai-team-discord-bot', number: 7, title: 'feat: approvals', method: 'squash', headSha: HEAD, ...action },
  };
  for (const [k, v] of Object.entries(built.action)) if (v === undefined) delete (built.action as Record<string, unknown>)[k];
  return built as MergePrCard;
}

export function mergeState(overrides: Partial<MergeState> = {}): MergeState {
  return {
    number: 7,
    title: 'feat: approvals',
    url: 'https://github.com/Team-JEGL/ai-team-discord-bot/pull/7',
    state: 'open',
    isDraft: false,
    headRef: 'feat/approvals',
    baseRef: 'main',
    headSha: HEAD,
    mergeable: 'mergeable',
    reviewDecision: 'not-required',
    checks: [{ name: 'ci / test', state: 'passing', required: null }],
    checksTier: 'detailed',
    methods: ['merge', 'squash', 'rebase'],
    defaultMethod: 'squash',
    eligibility: 'ready',
    blockers: [],
    canMerge: true,
    canOverride: false,
    ...overrides,
  };
}

type DecideBehaviour = 'apply' | '409' | '404' | '400' | 'lost-before' | 'lost-after' | '500-after';

/**
 * In-memory Cezar 0.20.0 manager: one message log with seq paging, the decision
 * semantics of `engine.decide` (404 unknown, 409 not pending, approve →
 * running → done|failed, reject → rejected), and a merge-state per PR.
 */
export class FakeCezar implements CezarApi {
  messages: MergePrCard[] = [];
  /** Non-card messages interleaved in the log (they consume seq and page slots). */
  filler = 0;
  mergeStates = new Map<string, MergeStateResult>();
  decideBehaviour: DecideBehaviour = 'apply';
  mergeOutcome: { ok: boolean; result: string } = { ok: true, result: 'Merged #7 (squash)' };
  decideCalls: Array<{ actionId: string; decision: string }> = [];
  down = false;
  managers: ManagerSummary[] = [{ id: MANAGER_ID, name: 'Engineering Manager', pendingActions: 0, pendingQuestions: 0 }];
  version = '0.20.0';
  onDecide: (() => Promise<void>) | undefined;

  add(c: MergePrCard): MergePrCard {
    this.messages.push(c);
    return c;
  }

  setMergeState(projectId: string, pr: number, s: MergeStateResult): void {
    this.mergeStates.set(`${projectId}#${pr}`, s);
  }

  private guard(route: string): void {
    if (this.down) throw new CezarUnreachableError(route, new Error('ECONNREFUSED'));
  }

  async health() {
    this.guard('health');
    return { version: this.version };
  }

  async listManagers() {
    this.guard('managers');
    return this.managers.map((m) => ({ ...m, pendingActions: this.messages.filter((c) => c.status === 'pending').length }));
  }

  async listMessages(managerId: string, opts: { pending?: boolean; before?: number; limit?: number }): Promise<MessagesPage> {
    this.guard('messages');
    if (managerId !== MANAGER_ID) throw new CezarHttpError(404, 'manager not found', 'messages');
    const limit = opts.limit ?? 100;
    let list = [...this.messages].sort((a, b) => a.seq - b.seq);
    if (opts.pending) list = list.filter((c) => c.status === 'pending');
    if (opts.before !== undefined) list = list.filter((c) => c.seq < opts.before!);
    const page = list.slice(-limit);
    return { cards: page.map((c) => structuredClone(c)), oldestSeq: page[0]?.seq, hasMore: list.length > page.length };
  }

  async decide(managerId: string, actionId: string, decision: 'approve' | 'reject'): Promise<void> {
    this.guard('decide');
    this.decideCalls.push({ actionId, decision });
    if (this.onDecide) await this.onDecide();
    const c = this.messages.find((m) => m.id === actionId);
    if (this.decideBehaviour === 'lost-before') throw new CezarUnreachableError('decide', new Error('socket hang up'));
    if (this.decideBehaviour === '400') throw new CezarHttpError(400, 'invalid', 'decide');
    if (managerId !== MANAGER_ID || !c || this.decideBehaviour === '404') throw new CezarHttpError(404, 'action not found', 'decide');
    if (c.status !== 'pending' || this.decideBehaviour === '409') throw new CezarHttpError(409, `this action is already ${c.status}`, 'decide');
    if (decision === 'reject') {
      c.status = 'rejected';
      c.result = 'Rejected';
    } else {
      c.status = this.mergeOutcome.ok ? 'done' : 'failed';
      c.result = this.mergeOutcome.result;
    }
    if (this.decideBehaviour === 'lost-after') throw new CezarUnreachableError('decide', new Error('timeout'));
    if (this.decideBehaviour === '500-after') throw new CezarHttpError(500, 'internal', 'decide');
  }

  async mergeState(projectId: string, prNumber: number): Promise<MergeStateResult> {
    this.guard('merge-state');
    return this.mergeStates.get(`${projectId}#${prNumber}`) ?? { available: true, state: mergeState({ number: prNumber }) };
  }
}

export class FakePresenter implements ApprovalPresenter {
  posts: Array<{ key: ApprovalKey; view: CardView; messageId: string }> = [];
  updates: Array<{ key: ApprovalKey; view: CardView; messageId: string }> = [];
  failPosts = false;
  failUpdates = false;
  private n = 0;

  async post(view: CardView, key: ApprovalKey) {
    if (this.failPosts) throw new Error('discord unavailable');
    const messageId = `msg-${++this.n}`;
    this.posts.push({ key: { ...key }, view, messageId });
    return { channelId: 'approvals', messageId };
  }

  async update(view: CardView, key: ApprovalKey, at: { channelId: string; messageId: string }) {
    if (this.failUpdates) throw new Error('discord edit failed');
    this.updates.push({ key: { ...key }, view, messageId: at.messageId });
  }

  /** The latest view drawn for an action. */
  last(actionId: string): CardView | undefined {
    const all = [...this.posts, ...this.updates].filter((p) => p.key.actionId === actionId);
    return all.at(-1)?.view;
  }
}

/** In-memory Discord channels for the Notifier: records every send/edit; can fail on demand. */
export class FakeSink {
  sent: Array<{ channelId: string; messageId: string; message: import('../src/notify/notifier.js').OutboundMessage }> = [];
  edits: Array<{ channelId: string; messageId: string; message: import('../src/notify/notifier.js').OutboundMessage }> = [];
  failSends = 0;
  private n = 0;

  async send(channelId: string, message: import('../src/notify/notifier.js').OutboundMessage): Promise<string> {
    if (this.failSends > 0) {
      this.failSends -= 1;
      throw new Error('discord unavailable');
    }
    const messageId = `m-${++this.n}`;
    this.sent.push({ channelId, messageId, message });
    return messageId;
  }

  async edit(channelId: string, messageId: string, message: import('../src/notify/notifier.js').OutboundMessage): Promise<void> {
    this.edits.push({ channelId, messageId, message });
  }

  in(channelId: string) {
    return this.sent.filter((s) => s.channelId === channelId);
  }
}

type Handler = (body: unknown, route: string) => unknown;

/**
 * Route-table fake of `CezarHttp`: register `GET /route` or `POST /route` handlers
 * (exact route incl. query string). A handler may throw `CezarHttpError` /
 * `CezarUnreachableError`. Responses are validated by the caller's schema, as over HTTP.
 */
export class FakeHttp implements CezarHttp {
  routes = new Map<string, Handler>();
  calls: Array<{ method: 'GET' | 'POST'; route: string; body?: unknown }> = [];
  down = false;

  on(method: 'GET' | 'POST', route: string, handler: Handler | unknown): this {
    this.routes.set(`${method} ${route}`, typeof handler === 'function' ? (handler as Handler) : () => structuredClone(handler));
    return this;
  }

  private run<T>(method: 'GET' | 'POST', route: string, schema: import('zod').ZodType<T>, body?: unknown): T {
    this.calls.push(body === undefined ? { method, route } : { method, route, body });
    if (this.down) throw new CezarUnreachableError(`${method} ${route}`, new Error('ECONNREFUSED'));
    const h = this.routes.get(`${method} ${route}`);
    if (!h) throw new CezarHttpError(404, 'not found', `${method} ${route}`);
    const parsed = schema.safeParse(h(body, route));
    if (!parsed.success) throw new Error(`fake response for ${method} ${route} does not match schema: ${parsed.error.message}`);
    return parsed.data;
  }

  async get<T>(route: string, schema: import('zod').ZodType<T>): Promise<T> {
    return this.run('GET', route, schema);
  }

  async post<T>(route: string, schema: import('zod').ZodType<T>, body: unknown): Promise<T> {
    return this.run('POST', route, schema, body);
  }
}
