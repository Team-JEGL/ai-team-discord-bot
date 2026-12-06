import { randomUUID } from 'node:crypto';
import { asMergePrCard, type MergePrCard, type MergeState } from '../cezar/contract.js';
import { CezarHttpError, CezarUnreachableError, type CezarApi } from '../cezar/client.js';
import type { ApprovalKey, ApprovalRow, BotStore } from '../db.js';
import { redact, type Logger } from '../log.js';
import { buildCardView, reviewLabel, summarizeChecks, type CardView } from './view.js';

/** Draws and redraws approval cards. The Discord implementation lives in src/discord. */
export interface ApprovalPresenter {
  post(view: CardView, key: ApprovalKey): Promise<{ channelId: string; messageId: string }>;
  update(view: CardView, key: ApprovalKey, at: { channelId: string; messageId: string }): Promise<void>;
}

export type DecisionOutcome =
  | { kind: 'applied'; status: string; message: string }
  | { kind: 'refused'; message: string }
  | { kind: 'closed'; message: string }
  | { kind: 'unknown'; message: string };

export interface ApprovalServiceOptions {
  store: BotStore;
  cezar: CezarApi;
  presenter: ApprovalPresenter;
  logger: Logger;
  managerId: string;
  cezarPublicUrl: string | undefined;
  maxAgeMs: number;
  historyPages: number;
  /** A claim that never reached the send reservation is reclaimable by another process after this long. */
  claimLeaseMs?: number;
  now?: () => Date;
}

/** Team policy: pull requests are integrated with Squash and Merge. */
export const REQUIRED_MERGE_METHOD = 'squash';

export function isGithubUrl(url: string | null | undefined): url is string {
  return typeof url === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url) && redact(url) === url;
}

/** Shorten only a real git object id; anything else is not echoed (it could be a secret prefix). */
export function shortSha(sha: string | null | undefined): string {
  // Redact the whole value first: a shortened prefix of a registered secret would no longer match the mask.
  return typeof sha === 'string' && /^[0-9a-f]{7,64}$/i.test(sha) && redact(sha) === sha ? sha.slice(0, 12) : '형식 오류';
}

const TERMINAL = new Set(['done', 'failed', 'rejected']);

/** Serialises work per approval so SSE, reconcile and button clicks never interleave on one card. */
class KeyedQueue {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

export class ApprovalService {
  private readonly queue = new KeyedQueue();
  private readonly activeClaims = new Set<string>();
  private lastReconcileAt: string | undefined;
  private readonly now: () => Date;
  /** Identifies this process's claims, so a restarted bot never releases a claim a live process holds. */
  readonly instanceId = randomUUID();

  constructor(private readonly o: ApprovalServiceOptions) {
    this.now = o.now ?? (() => new Date());
  }

  get managerId(): string {
    return this.o.managerId;
  }

  get lastReconcile(): string | undefined {
    return this.lastReconcileAt;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private keyOf(actionId: string): ApprovalKey {
    return { managerId: this.o.managerId, actionId };
  }

  private isExpired(row: ApprovalRow): boolean {
    const at = Date.parse(row.proposedAt);
    return Number.isFinite(at) && this.now().getTime() - at > this.o.maxAgeMs;
  }

  /** Entry point for a raw `manager-message` SSE payload. Anything but a merge-pr card is ignored. */
  async onManagerMessage(managerId: string, message: unknown): Promise<void> {
    if (managerId !== this.o.managerId) return;
    const card = asMergePrCard(message);
    if (!card) return;
    await this.ingest(card);
  }

  /** Record a card from Cezar and bring its Discord message in line with it. Idempotent. */
  ingest(card: MergePrCard): Promise<void> {
    return this.queue.run(card.id, () => this.ingestLocked(card));
  }

  private async ingestLocked(card: MergePrCard): Promise<void> {
    const key = this.keyOf(card.id);
    const now = this.iso();
    const { row: initial, isNew, statusChanged } = this.o.store.upsertCard(this.o.managerId, card, now);
    let row = initial;
    if (!isNew && row.cezarStatus === 'unknown' && card.status === 'pending' && row.phase === 'closed') {
      // A lost decision answer that Cezar never applied: show it as still waiting (web only), never reopen buttons.
      this.o.store.setCezarStatus(key, 'pending', now);
      await this.redraw(this.o.store.get(key)!);
      return;
    }
    if (isNew && card.status !== 'pending') {
      // First sighting of an already-decided card (history or a bot that was down): track, never post.
      this.o.store.closeCard(key, 'historic', now);
      return;
    }
    if (row.phase !== 'closed' && TERMINAL.has(row.cezarStatus)) {
      this.o.store.closeCard(key, row.decidedAt ? 'decided' : 'decided-elsewhere', now);
    } else if (row.phase !== 'closed' && row.cezarStatus === 'running' && !this.activeClaims.has(this.claimKey(key))) {
      this.o.store.closeCard(key, row.decidedAt ? 'decided' : 'decided-elsewhere', now);
    } else if (row.phase === 'open' && !row.headSha) {
      this.o.store.closeCard(key, 'missing-head-sha', now);
    } else if (row.phase === 'open' && row.method !== REQUIRED_MERGE_METHOD) {
      // The decision body carries no method: an unpinned card would merge with whatever default Cezar reads later.
      this.o.store.closeCard(key, 'method-not-squash', now);
    } else if (row.phase === 'open' && this.isExpired(row)) {
      this.o.store.closeCard(key, 'expired', now);
    }
    row = this.o.store.get(key)!;
    if (!row.prUrl && row.cezarStatus === 'pending' && row.phase !== 'closed') await this.enrich(row);
    row = this.o.store.get(key)!;
    if (!row.discordMessageId) {
      if (row.cezarStatus === 'pending' || isNew) await this.post(row);
      return;
    }
    if (isNew || statusChanged || initial.phase !== row.phase) await this.redraw(row);
  }

  private async enrich(row: ApprovalRow): Promise<void> {
    try {
      const ms = await this.o.cezar.mergeState(row.projectId, row.prNumber, false);
      if (ms.available && ms.state.number === row.prNumber) this.o.store.setPrUrl(row, ms.state.url, this.iso());
    } catch (err) {
      this.o.logger.warn('merge-state lookup for card display failed', { err, projectId: row.projectId, pr: row.prNumber });
    }
  }

  private async post(row: ApprovalRow): Promise<void> {
    try {
      const at = await this.o.presenter.post(buildCardView(row, this.o.cezarPublicUrl), row);
      this.o.store.setDiscordMessage(row, at.channelId, at.messageId, this.iso());
      this.o.store.markRendered(row, row.renderVersion);
      const current = this.o.store.get(row);
      if (current && current.needsRedraw) await this.redraw(current);
      this.o.logger.info('approval card posted', { actionId: row.actionId, projectId: row.projectId, pr: row.prNumber });
    } catch (err) {
      // Left without a message id: the next reconcile posts it again.
      this.o.logger.error('posting approval card failed', { err, actionId: row.actionId });
    }
  }

  /**
   * Redraw from the stored row. Every displayed-state change bumps `render_version`
   * in the same SQLite statement, so a crash or a failed edit leaves the row dirty
   * for reconcile. After an edit lands, a newer version (another writer, another
   * process) triggers another redraw, so a stale edit that lands last is overwritten.
   */
  private async redraw(input: ApprovalRow): Promise<void> {
    let row = this.o.store.get(input) ?? input;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!row.discordChannelId || !row.discordMessageId) return;
      const token = this.o.store.beginEdit(row, this.instanceId, this.iso());
      try {
        await this.o.presenter.update(buildCardView(row, this.o.cezarPublicUrl), row, { channelId: row.discordChannelId, messageId: row.discordMessageId });
      } catch (err) {
        // The edit may or may not have landed: the card is now in an unknown state and stays dirty.
        this.o.store.finishEdit(row, token, row.renderVersion, false);
        this.o.logger.error('updating approval card failed; will retry', { err, actionId: row.actionId });
        return;
      }
      this.o.store.finishEdit(row, token, row.renderVersion, true);
      const current = this.o.store.get(row);
      if (!current || !current.needsRedraw) return;
      row = current;
    }
  }

  private claimKey(key: ApprovalKey): string {
    return `${key.managerId}/${key.actionId}`;
  }

  /** Read the official card: the pending list first, then recent history. */
  private async findCard(actionId: string): Promise<MergePrCard | undefined> {
    let before: number | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await this.o.cezar.listMessages(this.o.managerId, { pending: true, limit: 100, ...(before !== undefined ? { before } : {}) });
      const hit = res.cards.find((c) => c.id === actionId);
      if (hit) return hit;
      if (!res.hasMore || res.oldestSeq === undefined) break;
      before = res.oldestSeq;
    }
    before = undefined;
    for (let page = 0; page < this.o.historyPages; page++) {
      const res = await this.o.cezar.listMessages(this.o.managerId, { limit: 100, ...(before !== undefined ? { before } : {}) });
      const hit = res.cards.find((c) => c.id === actionId);
      if (hit) return hit;
      if (!res.hasMore || res.oldestSeq === undefined) break;
      before = res.oldestSeq;
    }
    return undefined;
  }

  /**
   * Re-read the web state: all pending cards (paged), then the recent history for
   * any card this bot still holds open. Run on start, on every SSE reconnect and
   * on a slow timer. Never decides anything.
   */
  async reconcile(): Promise<{ pending: number; updated: number }> {
    const pending = new Map<string, MergePrCard>();
    let before: number | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await this.o.cezar.listMessages(this.o.managerId, { pending: true, limit: 100, ...(before !== undefined ? { before } : {}) });
      for (const c of res.cards) pending.set(c.id, c);
      if (!res.hasMore || res.oldestSeq === undefined) break;
      before = res.oldestSeq;
    }
    for (const card of pending.values()) await this.ingest(card);

    let updated = 0;
    const unresolved = new Map(this.o.store.listNonTerminal(this.o.managerId).filter((r) => !pending.has(r.actionId)).map((r) => [r.actionId, r] as const));
    before = undefined;
    for (let page = 0; page < this.o.historyPages && unresolved.size > 0; page++) {
      const res = await this.o.cezar.listMessages(this.o.managerId, { limit: 100, ...(before !== undefined ? { before } : {}) });
      for (const c of res.cards) {
        if (!unresolved.has(c.id)) continue;
        unresolved.delete(c.id);
        await this.ingest(c);
        updated++;
      }
      if (!res.hasMore || res.oldestSeq === undefined) break;
      before = res.oldestSeq;
    }
    for (const row of unresolved.values()) {
      // Locally pending but neither pending nor in recent history: the web no longer offers it.
      if (row.cezarStatus === 'pending' && row.phase !== 'closed') {
        await this.queue.run(row.actionId, async () => {
          const now = this.iso();
          this.o.store.setCezarStatus(row, 'unknown', now);
          this.o.store.closeCard(row, 'vanished', now);
          await this.redraw(this.o.store.get(row)!);
        });
        updated++;
      }
    }

    // Claims left over from a crash while the card is still pending: nothing was applied, reopen.
    for (const row of this.o.store.listUnclosed(this.o.managerId)) {
      if (row.phase === 'claimed' && pending.has(row.actionId) && !this.activeClaims.has(this.claimKey(row))) {
        await this.queue.run(row.actionId, async () => {
          const current = this.o.store.get(row)!;
          if (current.phase !== 'claimed') return;
          if (current.decidedAt) {
            // The decision may have been sent: never reopen. Discord points to the web instead.
            if (this.o.store.closeCard(row, 'outcome-unknown', this.iso())) await this.redraw(this.o.store.get(row)!);
            return;
          }
          const lease = this.o.claimLeaseMs ?? 5 * 60_000;
          const olderThan = new Date(this.now().getTime() - lease).toISOString();
          if (this.o.store.releaseStaleClaim(row, this.iso(), olderThan, this.instanceId)) await this.redraw(this.o.store.get(row)!);
        });
        updated++;
      } else if (row.phase === 'open' && this.isExpired(row)) {
        await this.queue.run(row.actionId, async () => {
          if (this.o.store.closeCard(row, 'expired', this.iso())) await this.redraw(this.o.store.get(row)!);
        });
        updated++;
      }
    }
    const editLease = new Date(this.now().getTime() - (this.o.claimLeaseMs ?? 5 * 60_000)).toISOString();
    this.o.store.sweepAbandonedEdits(this.instanceId, editLease);
    for (const row of this.o.store.listNeedsRedraw(this.o.managerId)) {
      await this.queue.run(row.actionId, () => this.redraw(this.o.store.get(row)!));
      updated++;
    }
    this.lastReconcileAt = this.iso();
    this.o.store.setKv('lastReconcileAt', this.lastReconcileAt, this.lastReconcileAt);
    return { pending: pending.size, updated };
  }

  /** Read-only detail for the "상세 보기" button. */
  async detail(actionId: string): Promise<string> {
    const row = this.o.store.get(this.keyOf(actionId));
    if (!row) return '알 수 없는 승인 카드입니다.';
    const lines = [
      `**${row.title ?? `PR #${row.prNumber}`}** (#${row.prNumber})`,
      `프로젝트: \`${row.projectId}\``,
      `제안 head: \`${row.headSha ? shortSha(row.headSha) : '없음'}\` · 방식: ${row.method ?? '기본값'}`,
      `Cezar 상태: ${row.cezarStatus}${row.result ? ` — ${redact(row.result).slice(0, 300)}` : ''}`,
    ];
    try {
      const ms = await this.o.cezar.mergeState(row.projectId, row.prNumber, true);
      if (!ms.available) lines.push(`병합 상태 확인 불가: ${redact(ms.reason).slice(0, 200)}`);
      else {
        const s = ms.state;
        lines.push(
          ...(isGithubUrl(s.url) ? [`PR: ${s.url}`] : []),
          `브랜치: \`${s.headRef}\` → \`${s.baseRef}\` · 현재 head \`${shortSha(s.headSha)}\`${row.headSha && s.headSha !== row.headSha ? ' ⚠️ 제안 이후 변경됨' : ''}`,
          `상태: ${s.state}${s.isDraft ? ' (draft)' : ''} · 충돌: ${s.mergeable} · 리뷰: ${reviewLabel(s)}`,
          `CI: ${summarizeChecks(s)}`,
          ...s.checks.slice(0, 10).map((c) => `• ${c.name}: ${c.state}`),
          `병합 가능: ${s.eligibility}${s.blockers.length ? ` — ${redact(s.blockers.map((b) => b.message).join('; ')).slice(0, 300)}` : ''}`,
        );
      }
    } catch (err) {
      this.o.logger.warn('merge-state lookup for detail failed', { err, actionId });
      lines.push('병합 상태 조회 실패 (Bot 로그 확인)');
    }
    lines.push('태스크 연결·변경 요약은 승인 카드 계약에 포함되지 않아 PR 링크와 매니저 사유로 대신 표시합니다.');
    return lines.join('\n');
  }

  /**
   * One owner decision from Discord. Order: local claim (dedupe) → re-read the
   * official card (still pending, same target) → for approval, re-read the PR
   * (open, same head, CI/review/mergeability) → Cezar decision API → final card.
   * The decision is sent at most once; a lost answer is never retried.
   */
  async decide(actionId: string, decision: 'approve' | 'reject', actor: string): Promise<DecisionOutcome> {
    const key = this.keyOf(actionId);
    const row = this.o.store.get(key);
    if (!row) return { kind: 'refused', message: '알 수 없는 승인 카드입니다.' };
    if (row.phase === 'claimed') return { kind: 'refused', message: '이미 처리 중인 요청입니다.' };
    if (row.phase === 'closed' || row.cezarStatus !== 'pending') return { kind: 'refused', message: '이미 처리되었거나 Discord에서 결정할 수 없는 요청입니다.' };

    const claimId = this.o.store.claim(key, actor, decision, this.iso(), this.instanceId);
    if (!claimId) return { kind: 'refused', message: '이미 처리 중이거나 처리된 요청입니다.' };
    const ck = this.claimKey(key);
    this.activeClaims.add(ck);
    try {
      return await this.queue.run(actionId, () => this.decideLocked(key, claimId, decision, actor));
    } finally {
      this.activeClaims.delete(ck);
    }
  }

  private async closeWith(key: ApprovalKey, reason: string, message: string): Promise<DecisionOutcome> {
    this.o.store.closeCard(key, reason, this.iso());
    await this.redraw(this.o.store.get(key)!);
    return { kind: 'closed', message };
  }

  private async refuse(key: ApprovalKey, claimId: string, message: string): Promise<DecisionOutcome> {
    this.o.store.releaseClaim(key, claimId, this.iso(), message);
    await this.redraw(this.o.store.get(key)!);
    return { kind: 'refused', message };
  }

  private async decideLocked(key: ApprovalKey, claimId: string, decision: 'approve' | 'reject', actor: string): Promise<DecisionOutcome> {
    const row = this.o.store.get(key)!;
    await this.redraw(row);
    if (!row.headSha) return this.closeWith(key, 'missing-head-sha', '제안 당시 head SHA가 없어 Discord에서 결정할 수 없습니다.');
    if (this.isExpired(row)) return this.closeWith(key, 'expired', '승인 유효 시간이 지났습니다. 새 제안을 요청하십시오.');

    // 1. The official card, read fresh.
    let fresh: MergePrCard | undefined;
    try {
      fresh = await this.findCard(key.actionId);
    } catch (err) {
      this.o.logger.warn('re-reading card before decision failed', { err, actionId: key.actionId });
      return this.refuse(key, claimId, 'Cezar 카드를 다시 읽지 못했습니다. 잠시 후 다시 시도하십시오.');
    }
    if (!fresh) {
      this.o.store.setCezarStatus(key, 'unknown', this.iso());
      return this.closeWith(key, 'vanished', 'Cezar에서 원본 카드를 찾을 수 없습니다.');
    }
    if (fresh.status !== 'pending') {
      this.o.store.upsertCard(key.managerId, fresh, this.iso());
      return this.closeWith(key, 'decided-elsewhere', `이미 처리된 요청입니다 (Cezar 상태: ${fresh.status}).`);
    }
    const a = fresh.action;
    if (a.projectId !== row.projectId || a.number !== row.prNumber || (a.headSha ?? null) !== row.headSha || (a.method ?? null) !== row.method) {
      return this.closeWith(key, 'target-mismatch', '원본 카드의 대상이 Discord 카드와 다릅니다.');
    }

    // 2. For approval, the pull request itself at the proposed head.
    if (decision === 'approve') {
      let state: MergeState;
      try {
        const ms = await this.o.cezar.mergeState(row.projectId, row.prNumber, true);
        if (!ms.available) return this.refuse(key, claimId, `PR 병합 상태를 확인할 수 없습니다: ${redact(ms.reason).slice(0, 200)}`);
        state = ms.state;
      } catch (err) {
        this.o.logger.warn('merge-state lookup before decision failed', { err, actionId: key.actionId });
        return this.refuse(key, claimId, 'PR 병합 상태 조회에 실패했습니다. 잠시 후 다시 시도하십시오.');
      }
      if (state.number !== row.prNumber) return this.closeWith(key, 'target-mismatch', 'Cezar가 돌려준 PR 번호가 카드와 다릅니다.');
      if (state.url !== row.prUrl) this.o.store.setPrUrl(key, state.url, this.iso());
      if (state.state !== 'open') return this.closeWith(key, 'pr-not-open', `PR이 열려 있지 않습니다 (${state.state}).`);
      if (state.headSha !== row.headSha) return this.closeWith(key, 'head-changed', 'PR head가 제안 이후 변경되었습니다. 새 병합 제안이 필요합니다.');
      if (row.method !== REQUIRED_MERGE_METHOD) return this.closeWith(key, 'method-not-squash', '카드에 squash 병합 방식이 명시되지 않았습니다. 팀 정책은 squash입니다.');
      if (!state.methods.includes(REQUIRED_MERGE_METHOD)) return this.refuse(key, claimId, '저장소에서 squash 병합이 허용되지 않습니다.');
      if (state.isDraft) return this.refuse(key, claimId, 'Draft PR은 승인할 수 없습니다.');
      if (state.checks.some((c) => c.state === 'failing')) return this.refuse(key, claimId, `CI 실패: ${summarizeChecks(state)}`);
      if (state.checks.some((c) => c.state === 'pending')) return this.refuse(key, claimId, `CI 진행 중: ${summarizeChecks(state)}. 완료 후 다시 시도하십시오.`);
      if (state.reviewDecision === 'changes-requested') return this.refuse(key, claimId, '리뷰에서 변경이 요청된 PR입니다.');
      if (state.mergeable === 'conflicting') return this.refuse(key, claimId, '병합 충돌이 있습니다.');
      if (state.eligibility !== 'ready' || !state.canMerge) {
        const why = state.blockers.map((b) => b.message).join('; ') || state.eligibility;
        return this.refuse(key, claimId, `현재 병합할 수 없습니다: ${redact(why).slice(0, 300)}`);
      }
    }

    // 3. The official decision. Sent once; from here on the card never reopens.
    if (!this.o.store.reserveSend(key, claimId, actor, decision, this.iso())) {
      return { kind: 'refused', message: '이 요청은 이미 다른 처리에서 진행되었습니다.' };
    }
    try {
      await this.o.cezar.decide(key.managerId, key.actionId, decision);
    } catch (err) {
      if (err instanceof CezarHttpError && err.status === 409) {
        const card = await this.findCard(key.actionId).catch(() => undefined);
        if (card) this.o.store.upsertCard(key.managerId, card, this.iso());
        this.o.store.audit(key, actor, 'decision-conflict', redact(err.serverMessage ?? '409').slice(0, 300), this.iso());
        return this.closeWith(key, 'decided-elsewhere', '이미 처리된 요청입니다 (Cezar 409).');
      }
      if (err instanceof CezarHttpError && err.status === 404) {
        this.o.store.setCezarStatus(key, 'unknown', this.iso());
        return this.closeWith(key, 'vanished', 'Cezar에서 원본 카드를 찾을 수 없습니다.');
      }
      if (err instanceof CezarHttpError && err.status >= 400 && err.status < 500) {
        // A validation refusal: the server did not act. Keep the card closed anyway (no automatic retry).
        this.o.store.audit(key, actor, 'decision-refused', redact(`${err.status} ${err.serverMessage ?? ''}`).slice(0, 300), this.iso());
        return this.closeWith(key, 'outcome-unknown', `Cezar가 결정을 거부했습니다 (HTTP ${err.status}). Cezar 웹에서 확인하십시오.`);
      }
      const lost = err instanceof CezarUnreachableError || (err instanceof CezarHttpError && err.status >= 500);
      this.o.logger.error('decision outcome unknown', { err, actionId: key.actionId, lost });
      this.o.store.setCezarStatus(key, 'unknown', this.iso());
      this.o.store.audit(key, actor, 'decision-unknown', redact(err instanceof Error ? err.message : String(err)).slice(0, 300), this.iso());
      const out = await this.closeWith(key, 'outcome-unknown', '결정 응답을 받지 못했습니다. 자동 재시도하지 않으며 Cezar 상태를 다시 읽어 카드를 갱신합니다.');
      return { kind: 'unknown', message: out.message };
    }

    // 4. `{ok:true}` is not "merged": read the final card.
    this.o.store.closeCard(key, 'decided', this.iso());
    const final = await this.findCard(key.actionId).catch(() => undefined);
    if (final) this.o.store.upsertCard(key.managerId, final, this.iso());
    const after = this.o.store.get(key)!;
    this.o.store.audit(key, actor, 'decision-result', after.cezarStatus, this.iso());
    await this.redraw(after);
    const label = buildCardView(after, this.o.cezarPublicUrl).statusLabel;
    return { kind: 'applied', status: after.cezarStatus, message: `${decision === 'approve' ? '승인' : '거절'} 결정을 전달했습니다. 결과: ${label}${after.result ? ` — ${redact(after.result).slice(0, 200)}` : ''}` };
  }
}
