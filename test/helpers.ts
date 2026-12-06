import type { ApprovalPresenter } from '../src/approvals/service.js';
import type { CardView } from '../src/approvals/view.js';
import { CezarHttpError, CezarUnreachableError, type CezarApi, type MergeStateResult, type MessagesPage } from '../src/cezar/client.js';
import type { ManagerSummary, MergePrCard, MergeState } from '../src/cezar/contract.js';
import type { ApprovalKey } from '../src/db.js';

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
