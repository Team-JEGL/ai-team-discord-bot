import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApprovalService } from '../src/approvals/service.js';
import { BotStore } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { FakeCezar, FakePresenter, HEAD, MANAGER_ID, NOW, card, mergeState } from './helpers.js';

const OWNER = '111111111111111111';

function make(store = new BotStore(':memory:'), cezar = new FakeCezar(), presenter = new FakePresenter(), now = NOW) {
  const service = new ApprovalService({
    store,
    cezar,
    presenter,
    logger: silentLogger,
    managerId: MANAGER_ID,
    cezarPublicUrl: 'https://cezar.example.test',
    maxAgeMs: 72 * 3_600_000,
    historyPages: 3,
    now: () => now,
  });
  return { store, cezar, presenter, service };
}

describe('approval detection and display', () => {
  it('posts one card per pending merge-pr card and enriches it with the PR link', async () => {
    const { cezar, presenter, service } = make();
    const c = cezar.add(card());
    await service.reconcile();
    expect(presenter.posts).toHaveLength(1);
    const v = presenter.last(c.id)!;
    expect(v.buttonsEnabled).toBe(true);
    expect(v.prUrl).toBe('https://github.com/Team-JEGL/ai-team-discord-bot/pull/7');
    expect(v.projectId).toBe('ai-team-discord-bot');
    expect(v.title).toBe('feat: approvals');
  });

  it('ignores non merge-pr manager messages and other managers', async () => {
    const { presenter, service } = make();
    await service.onManagerMessage(MANAGER_ID, { id: 'x', seq: 1, at: NOW.toISOString(), kind: 'action', status: 'pending', action: { type: 'add-job', name: 'n', prompt: 'p', everyMinutes: 60 } });
    await service.onManagerMessage(MANAGER_ID, { id: 'y', seq: 2, at: NOW.toISOString(), kind: 'assistant', text: 'hi' });
    await service.onManagerMessage('other-manager', card());
    expect(presenter.posts).toHaveLength(0);
  });

  it('deduplicates repeated SSE frames and a reconcile racing with them', async () => {
    const { cezar, presenter, service } = make();
    const c = cezar.add(card());
    await Promise.all([service.onManagerMessage(MANAGER_ID, c), service.onManagerMessage(MANAGER_ID, c), service.reconcile(), service.onManagerMessage(MANAGER_ID, c)]);
    expect(presenter.posts).toHaveLength(1);
  });

  it('shows a card without head SHA with buttons closed', async () => {
    const { cezar, presenter, service, store } = make();
    const c = cezar.add(card({ action: { headSha: undefined } }));
    await service.reconcile();
    expect(presenter.last(c.id)!.buttonsEnabled).toBe(false);
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.closeReason).toBe('missing-head-sha');
    expect((await service.decide(c.id, 'approve', OWNER)).kind).toBe('refused');
    expect(cezar.decideCalls).toHaveLength(0);
  });

  it('closes expired cards instead of letting them be decided', async () => {
    const { cezar, presenter, service } = make();
    const c = cezar.add(card({ at: '2026-12-01T00:00:00.000Z' }));
    await service.reconcile();
    expect(presenter.last(c.id)!.buttonsEnabled).toBe(false);
    expect(presenter.last(c.id)!.note).toContain('유효 시간');
    expect((await service.decide(c.id, 'approve', OWNER)).kind).toBe('refused');
    expect(cezar.decideCalls).toHaveLength(0);
  });

  it('does not post cards that were already decided when first seen (historic)', async () => {
    const { cezar, presenter, service, store } = make();
    const c = cezar.add(card({ status: 'done', result: 'Merged' }));
    await service.onManagerMessage(MANAGER_ID, c);
    expect(presenter.posts).toHaveLength(0);
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.phase).toBe('closed');
  });
});

describe('decisions', () => {
  let ctx: ReturnType<typeof make>;
  beforeEach(async () => {
    ctx = make();
  });

  it('approves through the Cezar decision API and shows the final merged state', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('applied');
    expect(ctx.cezar.decideCalls).toEqual([{ actionId: c.id, decision: 'approve' }]);
    const v = ctx.presenter.last(c.id)!;
    expect(v.statusLabel).toContain('병합 완료');
    expect(v.buttonsEnabled).toBe(false);
    expect(v.decidedBy).toBe(OWNER);
    const trail = ctx.store.auditTrail({ managerId: MANAGER_ID, actionId: c.id }).map((a) => a.event);
    expect(trail).toEqual(expect.arrayContaining(['seen', 'claim', 'decision-sent', 'decision-result']));
  });

  it('reports a failed merge as failed, not as success', async () => {
    ctx.cezar.mergeOutcome = { ok: false, result: 'GitHub refused the merge' };
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('applied');
    if (out.kind === 'applied') expect(out.status).toBe('failed');
    expect(ctx.presenter.last(c.id)!.statusLabel).toContain('병합 실패');
  });

  it('rejects without reading the PR merge state', async () => {
    const c = ctx.cezar.add(card());
    ctx.cezar.setMergeState('ai-team-discord-bot', 7, { available: true, state: mergeState({ checks: [{ name: 'ci', state: 'failing', required: true }] }) });
    await ctx.service.reconcile();
    const out = await ctx.service.decide(c.id, 'reject', OWNER);
    expect(out.kind).toBe('applied');
    expect(ctx.presenter.last(c.id)!.statusLabel).toBe('거절됨');
  });

  it('sends exactly one decision for concurrent double clicks', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    const results = await Promise.all([ctx.service.decide(c.id, 'approve', OWNER), ctx.service.decide(c.id, 'approve', OWNER), ctx.service.decide(c.id, 'reject', OWNER)]);
    expect(ctx.cezar.decideCalls).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'applied')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'refused')).toHaveLength(2);
  });

  it('refuses a second decision after the first completed', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    await ctx.service.decide(c.id, 'reject', OWNER);
    expect((await ctx.service.decide(c.id, 'approve', OWNER)).kind).toBe('refused');
    expect(ctx.cezar.decideCalls).toHaveLength(1);
  });

  it('closes the card when the PR head moved after the proposal', async () => {
    const c = ctx.cezar.add(card());
    ctx.cezar.setMergeState('ai-team-discord-bot', 7, { available: true, state: mergeState({ headSha: 'b'.repeat(40) }) });
    await ctx.service.reconcile();
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('closed');
    expect(ctx.cezar.decideCalls).toHaveLength(0);
    expect(ctx.presenter.last(c.id)!.note).toContain('head');
  });

  it('closes the card when the original card target differs from what was shown', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    c.action.number = 8; // the official card no longer matches the Discord card
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('closed');
    expect(ctx.cezar.decideCalls).toHaveLength(0);
  });

  it.each([
    ['failing CI', { checks: [{ name: 'ci', state: 'failing' as const, required: true }] }],
    ['pending CI', { checks: [{ name: 'ci', state: 'pending' as const, required: true }] }],
    ['draft', { isDraft: true }],
    ['changes requested', { reviewDecision: 'changes-requested' as const }],
    ['conflict', { mergeable: 'conflicting' as const }],
    ['not eligible', { eligibility: 'blocked' as const, canMerge: false, blockers: [{ code: 'x', message: 'blocked by rule' }] }],
  ])('refuses approval on %s but keeps the card open for a later retry', async (_name, override) => {
    const c = ctx.cezar.add(card());
    ctx.cezar.setMergeState('ai-team-discord-bot', 7, { available: true, state: mergeState(override) });
    await ctx.service.reconcile();
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('refused');
    expect(ctx.cezar.decideCalls).toHaveLength(0);
    const row = ctx.store.get({ managerId: MANAGER_ID, actionId: c.id })!;
    expect(row.phase).toBe('open');
    expect(ctx.presenter.last(c.id)!.buttonsEnabled).toBe(true);
  });

  it('refuses when the merge state is unavailable', async () => {
    const c = ctx.cezar.add(card());
    ctx.cezar.setMergeState('ai-team-discord-bot', 7, { available: false, reason: 'GitHub merge state is unavailable' });
    await ctx.service.reconcile();
    expect((await ctx.service.decide(c.id, 'approve', OWNER)).kind).toBe('refused');
    expect(ctx.cezar.decideCalls).toHaveLength(0);
  });

  it('refuses non-squash merge methods per team policy', async () => {
    const c = ctx.cezar.add(card({ action: { method: 'merge' } }));
    await ctx.service.reconcile();
    expect((await ctx.service.decide(c.id, 'approve', OWNER)).kind).toBe('closed');
    expect(ctx.cezar.decideCalls).toHaveLength(0);
  });

  it('syncs a card decided on the web before the Discord click', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    c.status = 'rejected';
    c.result = 'Rejected';
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('closed');
    expect(ctx.cezar.decideCalls).toHaveLength(0);
    expect(ctx.presenter.last(c.id)!.statusLabel).toBe('거절됨');
  });

  it('handles a 409 race (web decided between our check and our POST)', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    ctx.cezar.onDecide = async () => {
      c.status = 'done';
      c.result = 'Merged on web';
    };
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('closed');
    expect(ctx.presenter.last(c.id)!.statusLabel).toContain('병합 완료');
  });

  it.each(['lost-before', 'lost-after', '500-after'] as const)('never retries when the decision answer is lost (%s) and recovers the real state on reconcile', async (mode) => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    ctx.cezar.decideBehaviour = mode;
    const out = await ctx.service.decide(c.id, 'approve', OWNER);
    expect(out.kind).toBe('unknown');
    expect(ctx.cezar.decideCalls).toHaveLength(1);
    expect(ctx.presenter.last(c.id)!.buttonsEnabled).toBe(false);
    // A second click cannot resend it.
    expect((await ctx.service.decide(c.id, 'approve', OWNER)).kind).toBe('refused');
    ctx.cezar.decideBehaviour = 'apply';
    await ctx.service.reconcile();
    const row = ctx.store.get({ managerId: MANAGER_ID, actionId: c.id })!;
    if (mode === 'lost-before') {
      // Still pending in Cezar but closed in Discord: the user is pointed to the web; no automatic re-approval.
      expect(row.phase).toBe('closed');
      expect(row.cezarStatus).toBe('pending');
      expect(ctx.presenter.last(c.id)!.statusLabel).toContain('Discord 결정 불가');
      expect(ctx.presenter.last(c.id)!.buttonsEnabled).toBe(false);
      await ctx.service.reconcile();
      expect(ctx.cezar.decideCalls).toHaveLength(1);
    } else {
      expect(row.cezarStatus).toBe('done');
      expect(ctx.presenter.last(c.id)!.statusLabel).toContain('병합 완료');
    }
  });

  it('closes cards that Cezar no longer knows (404)', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    ctx.cezar.decideBehaviour = '404';
    expect((await ctx.service.decide(c.id, 'approve', OWNER)).kind).toBe('closed');
  });

  it('refuses unknown action ids', async () => {
    expect((await ctx.service.decide('nope', 'approve', OWNER)).kind).toBe('refused');
  });

  it('keeps the card open when Cezar is unreachable before anything was sent', async () => {
    const c = ctx.cezar.add(card());
    await ctx.service.reconcile();
    ctx.cezar.down = true;
    expect((await ctx.service.decide(c.id, 'approve', OWNER)).kind).toBe('refused');
    expect(ctx.store.get({ managerId: MANAGER_ID, actionId: c.id })!.phase).toBe('open');
  });
});

describe('web synchronisation and recovery', () => {
  it('closes buttons when the web decides (SSE frame)', async () => {
    const { cezar, presenter, service } = make();
    const c = cezar.add(card());
    await service.reconcile();
    await service.onManagerMessage(MANAGER_ID, { ...c, status: 'running' });
    expect(presenter.last(c.id)!.buttonsEnabled).toBe(false);
    await service.onManagerMessage(MANAGER_ID, { ...c, status: 'done', result: 'Merged' });
    expect(presenter.last(c.id)!.statusLabel).toContain('병합 완료');
  });

  it('a late duplicate pending frame never reopens a decided card', async () => {
    const { cezar, presenter, service, store } = make();
    const c = cezar.add(card());
    await service.reconcile();
    await service.onManagerMessage(MANAGER_ID, { ...c, status: 'rejected' });
    await service.onManagerMessage(MANAGER_ID, { ...c, status: 'pending' });
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.cezarStatus).toBe('rejected');
    expect(presenter.last(c.id)!.buttonsEnabled).toBe(false);
  });

  it('finds web decisions missed while the stream was down via history paging', async () => {
    const { cezar, presenter, service } = make();
    const c = cezar.add(card());
    await service.reconcile();
    c.status = 'done';
    c.result = 'Merged';
    for (let i = 0; i < 150; i++) cezar.add(card({ status: 'done' })); // push it off the first history page
    await service.reconcile();
    expect(presenter.last(c.id)!.statusLabel).toContain('병합 완료');
  });

  it('pages through more than one page of pending cards', async () => {
    const { cezar, presenter, service } = make();
    for (let i = 0; i < 130; i++) cezar.add(card());
    await service.reconcile();
    expect(presenter.posts).toHaveLength(130);
  });

  it('retries posting a card when Discord was unavailable', async () => {
    const { cezar, presenter, service } = make();
    cezar.add(card());
    presenter.failPosts = true;
    await service.reconcile();
    expect(presenter.posts).toHaveLength(0);
    presenter.failPosts = false;
    await service.reconcile();
    expect(presenter.posts).toHaveLength(1);
  });

  it('survives a bot restart: no duplicate posts, decided state kept, stale claims reopened', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-db-'));
    const file = path.join(dir, 'bot.db');
    const cezar = new FakeCezar();
    const a = cezar.add(card());
    const b = cezar.add(card());
    const first = make(new BotStore(file), cezar);
    await first.service.reconcile();
    await first.service.decide(a.id, 'reject', OWNER);
    // Simulate a crash in the middle of a decision on b: claim taken, nothing sent.
    first.store.claim({ managerId: MANAGER_ID, actionId: b.id }, OWNER, 'approve', NOW.toISOString());
    first.store.shutdown();

    const presenter2 = new FakePresenter();
    const second = make(new BotStore(file), cezar, presenter2);
    await second.service.reconcile();
    expect(presenter2.posts).toHaveLength(0);
    expect(second.store.get({ managerId: MANAGER_ID, actionId: a.id })!.cezarStatus).toBe('rejected');
    expect(second.store.get({ managerId: MANAGER_ID, actionId: b.id })!.phase).toBe('open');
    expect(presenter2.last(b.id)!.buttonsEnabled).toBe(true);
    expect(cezar.decideCalls).toHaveLength(1);
    second.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('marks a card vanished when Cezar no longer lists it anywhere', async () => {
    const { cezar, presenter, service } = make();
    const c = cezar.add(card());
    await service.reconcile();
    cezar.messages = [];
    await service.reconcile();
    expect(presenter.last(c.id)!.buttonsEnabled).toBe(false);
    expect(presenter.last(c.id)!.note).toContain('찾을 수 없습니다');
  });

  it('detail shows PR, CI and review, and flags a moved head', async () => {
    const { cezar, service } = make();
    const c = cezar.add(card());
    cezar.setMergeState('ai-team-discord-bot', 7, { available: true, state: mergeState({ headSha: 'c'.repeat(40) }) });
    await service.reconcile();
    const text = await service.detail(c.id);
    expect(text).toContain('https://github.com/Team-JEGL/ai-team-discord-bot/pull/7');
    expect(text).toContain('CI: 통과 1');
    expect(text).toContain('제안 이후 변경됨');
    expect(text).toContain(HEAD.slice(0, 12));
  });
});
