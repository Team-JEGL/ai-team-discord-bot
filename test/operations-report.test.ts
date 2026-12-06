import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BotStore } from '../src/db.js';
import { buildDailyReport, createReportFeature, renderDailyReport } from '../src/features/operations/report.js';
import { CHANNELS, FakeCezar, FakeSink, card, testConfig } from './helpers.js';
import { opsWorld } from './fixtures/operations/world.js';

// 2026-12-07 21:00 KST.
const AT = '2026-12-07T12:00:00.000Z';
const H = 3_600_000;

const run = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  projectId: 'proj-a',
  id,
  title: `Task ${id}`,
  status,
  createdAt: '2026-12-06T00:00:00.000Z',
  lastActivityAt: '2026-12-07T10:00:00.000Z',
  ...over,
});

function reportWorld(o: { store?: BotStore; sink?: FakeSink; cezar?: FakeCezar; at?: string; config?: ReturnType<typeof testConfig> } = {}) {
  const cezar = o.cezar ?? new FakeCezar();
  const w = opsWorld({ at: o.at ?? AT, cezar, ...(o.store ? { store: o.store } : {}), ...(o.sink ? { sink: o.sink } : {}), ...(o.config ? { config: o.config } : {}) });
  const runs = [
    run('done-1', 'done', { finishedAt: '2026-12-07T09:00:00.000Z', prRefs: [{ number: 11, origin: 'created', at: '2026-12-07T08:00:00.000Z' }] }),
    run('done-old', 'done', { finishedAt: '2026-12-05T09:00:00.000Z', prRefs: [{ number: 9, origin: 'created', at: '2026-12-05T08:00:00.000Z' }] }),
    run('done-2', 'done', { projectId: 'proj-b', finishedAt: '2026-12-07T11:00:00.000Z', prRefs: [{ number: 3, origin: 'marker', at: '2026-12-07T08:00:00.000Z' }] }),
    run('failed-1', 'failed', { finishedAt: '2026-12-07T07:00:00.000Z' }),
    run('cancel-1', 'cancelled', { finishedAt: '2026-12-07T07:00:00.000Z' }),
    run('running-1', 'running', { projectId: 'proj-b' }),
    run('waiting-1', 'waiting', { awaitingAnswerSince: '2026-12-07T10:00:00.000Z' }),
    run('queued-1', 'queued', { projectId: 'proj-b', title: 'Next: wire metrics' }),
    run('archived', 'done', { finishedAt: '2026-12-07T09:00:00.000Z', archived: true }),
  ];
  w.http.on('GET', '/workspace/runs-index', () => ({ runs: structuredClone(runs) }));
  w.http.on('GET', '/providers/status', {
    providers: [
      { provider: 'claude', status: 'connected', enabled: true },
      { provider: 'codex', status: 'not-authenticated', enabled: true },
      { provider: 'antigravity', status: 'connected', enabled: false },
      { provider: 'kimi', status: 'not-installed', enabled: true },
    ],
  });
  w.http.on('GET', '/projects', { projects: [{ id: 'proj-a', name: 'Project A' }, { id: 'proj-b', name: 'Project B' }] });
  w.http.on('GET', '/p/proj-a/runs/failed-1', { id: 'failed-1', status: 'failed', runner: 'codex', error: 'npm test failed: 3 failing\nstack…' });
  w.http.on('GET', '/p/proj-a/runs/waiting-1', {
    id: 'waiting-1',
    status: 'waiting',
    attentionRequest: { requestId: 'q1', askedAt: '2026-12-07T10:00:00.000Z', questions: [{ question: 'Which DB should we use?' }] },
  });
  if (!o.cezar) {
    cezar.managers = [{ ...cezar.managers[0]!, pendingQuestions: 2 }];
    cezar.add(card({ at: '2026-12-07T06:00:00.000Z', status: 'done', result: 'Merged #7', action: { number: 7, title: 'feat: merged today' } }));
    cezar.add(card({ at: '2026-12-05T06:00:00.000Z', status: 'done', action: { number: 5, title: 'old merge' } }));
    cezar.add(card({ at: '2026-12-07T07:00:00.000Z', status: 'rejected', action: { number: 8, title: 'rejected one' } }));
    cezar.add(card({ at: '2026-12-07T11:00:00.000Z', status: 'pending', action: { number: 12, title: 'awaiting approval' } }));
  }
  const feature = createReportFeature(w.ctx);
  const reports = () => w.sink.in(CHANNELS.dailyReport);
  return { ...w, feature, reports, runs };
}

const field = (embed: ReturnType<typeof renderDailyReport>, prefix: string) => embed.fields!.find((f) => f.name.startsWith(prefix))!.value;

describe('daily report sections (fake data)', () => {
  it('builds every section from official data over the last 24 h', async () => {
    const w = reportWorld();
    const embed = renderDailyReport(await buildDailyReport(w.ctx, '2026-12-07'));
    expect(embed.title).toBe('일일 보고 · 2026-12-07');
    expect(embed.description).toContain('2026-12-06 21:00 ~ 2026-12-07 21:00 (Asia/Seoul)');
    expect(embed.description).toContain('완료 2 · 진행 2 · 실패 1 · 취소 1 · 대기열 1');

    expect(field(embed, '✅ 완료 태스크 (2)')).toContain('Task done-1');
    expect(field(embed, '✅ 완료 태스크')).not.toContain('done-old');
    expect(field(embed, '✅ 완료 태스크')).not.toContain('archived');
    expect(field(embed, '🔄 진행 중 (2)')).toContain('Task waiting-1');
    expect(field(embed, '❌ 실패 · 주요 오류 (1)')).toContain('Task failed-1 — `proj-a` — npm test failed: 3 failing');
    expect(field(embed, '❌ 실패')).not.toContain('stack');
    // Created PRs: origin `created` inside the window only (not markers, not older).
    expect(field(embed, '🔀 생성된 PR (1)')).toContain('`proj-a` #11');
    // Merged: done merge-pr cards proposed in the window; rejected ones are not merges.
    const merged = field(embed, '🟣 병합된 PR (1)');
    expect(merged).toContain('#7 — feat: merged today');
    expect(merged).not.toContain('#8');
    expect(merged).toContain('결정 시각은 Cezar 미제공');
    expect(field(embed, '🗳️ 승인 대기 (1)')).toContain('#12 — awaiting approval');
    const questions = field(embed, '❓ 미답변 질문 (3)');
    expect(questions).toContain('매니저 미답변 질문: 2건');
    expect(questions).toContain('Which DB should we use?');
    const projects = field(embed, '📁 프로젝트별 진행');
    expect(projects).toContain('Project A: 완료 1 · 실패 1 · 진행/대기 1');
    expect(projects).toContain('Project B: 완료 1 · 실패 0 · 진행/대기 2');
    const agents = field(embed, '🤖 에이전트 상태');
    expect(agents).toContain('claude: connected');
    expect(agents).toContain('codex: not-authenticated');
    expect(agents).toContain('antigravity: connected (비활성화)');
    expect(agents).not.toContain('kimi');
    expect(field(embed, '📋 다음 계획')).toContain('Next: wire metrics');
    // Discord embed limits.
    expect(embed.fields!.length).toBeLessThanOrEqual(25);
    for (const f of embed.fields!) expect(f.value.length).toBeLessThanOrEqual(1024);
    expect(JSON.stringify(embed).length).toBeLessThan(6000);
  });

  it('says 확인 불가 for the next plan when nothing is queued, and 조회 실패 per failed source', async () => {
    const w = reportWorld();
    w.http.on('GET', '/workspace/runs-index', { runs: [] });
    w.http.routes.delete('GET /providers/status');
    w.cezar.down = true;
    const embed = renderDailyReport(await buildDailyReport(w.ctx));
    expect(field(embed, '📋 다음 계획')).toContain('확인 불가');
    expect(field(embed, '🤖 에이전트 상태')).toContain('조회 실패');
    expect(field(embed, '🟣 병합된 PR')).toContain('조회 실패');
    expect(field(embed, '🗳️ 승인 대기')).toContain('조회 실패');
    expect(field(embed, '✅ 완료 태스크 (0)')).toBe('없음');
  });

  it('degrades to 조회 실패 everywhere when Cezar is unreachable, without throwing', async () => {
    const w = reportWorld();
    w.http.down = true;
    w.cezar.down = true;
    const embed = renderDailyReport(await buildDailyReport(w.ctx));
    expect(embed.description).toContain('태스크 목록 조회 실패');
    expect(field(embed, '✅ 완료 태스크')).toContain('조회 실패');
  });

  it('/report replies now and names the next scheduled time', async () => {
    const w = reportWorld();
    const reply = await w.feature.onCommand!({ name: 'report', subcommand: null, userId: 'u', channelId: CHANNELS.dailyReport, string: () => null, integer: () => null, boolean: () => null });
    expect(reply.content).toBe('다음 정기 보고: 2026-12-07 22:00 (Asia/Seoul)');
    expect(reply.embeds).toHaveLength(1);
    expect(w.sink.sent).toHaveLength(0);
  });
});

describe('daily report scheduler', () => {
  it('fires once at 22:00 KST and not again the same day', async () => {
    const w = reportWorld();
    expect(await w.feature.tick()).toBe('not-yet');
    w.clock.t = Date.parse('2026-12-07T12:59:59.000Z');
    expect(await w.feature.tick()).toBe('not-yet');
    w.clock.t = Date.parse('2026-12-07T13:00:00.000Z');
    expect(await w.feature.tick()).toBe('sent');
    expect(await w.feature.tick()).toBe('already');
    w.clock.t += 1.5 * H;
    expect(await w.feature.tick()).toBe('already');
    expect(w.reports()).toHaveLength(1);
    expect(w.reports()[0]!.message.embeds![0]!.title).toBe('일일 보고 · 2026-12-07');
    expect(w.ctx.notifier.has('report:2026-12-07')).toBe(true);
    expect(w.feature.lastReportDate()).toBe('2026-12-07');
    // Next local day.
    w.clock.t = Date.parse('2026-12-08T12:59:00.000Z');
    expect(await w.feature.tick()).toBe('not-yet');
    w.clock.t = Date.parse('2026-12-08T13:00:30.000Z');
    expect(await w.feature.tick()).toBe('sent');
    expect(w.reports()).toHaveLength(2);
    expect(w.feature.lastReportDate()).toBe('2026-12-08');
  });

  it('a restart near 22:00 neither skips nor double-sends', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-report-'));
    const file = path.join(dir, 'bot.db');
    const sink = new FakeSink();
    const a = reportWorld({ store: new BotStore(file), sink, at: '2026-12-07T12:59:00.000Z' });
    expect(await a.feature.tick()).toBe('not-yet');
    a.store.shutdown();
    // Restarted at 22:00:20 — still sends (not skipped).
    const b = reportWorld({ store: new BotStore(file), sink, at: '2026-12-07T13:00:20.000Z' });
    expect(await b.feature.tick()).toBe('sent');
    b.store.shutdown();
    // Restarted again at 22:01 — does not send twice.
    const c = reportWorld({ store: new BotStore(file), sink, at: '2026-12-07T13:01:00.000Z' });
    expect(await c.feature.tick()).toBe('already');
    expect(sink.in(CHANNELS.dailyReport)).toHaveLength(1);
    c.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('down at 22:00 and back later the same local day → sends once; the next morning does not send a stale report', async () => {
    const w = reportWorld({ at: '2026-12-07T14:30:00.000Z' }); // 23:30 KST
    expect(await w.feature.tick()).toBe('sent');
    expect(await w.feature.tick()).toBe('already');

    const late = reportWorld({ at: '2026-12-07T15:30:00.000Z' }); // 00:30 KST Dec 8: Dec 7 is gone
    expect(await late.feature.tick()).toBe('not-yet');
    expect(late.reports()).toHaveLength(0);
  });

  it('treats a send interrupted by a crash as delivered (at most once)', async () => {
    const w = reportWorld({ at: '2026-12-07T13:05:00.000Z' });
    w.store.db
      .prepare("INSERT INTO notifications (dedup_key, channel_id, state, owner, first_at, updated_at) VALUES ('report:2026-12-07', ?, 'sending', 'dead', ?, ?)")
      .run(CHANNELS.dailyReport, AT, AT);
    expect(await w.feature.tick()).toBe('already');
    expect(w.reports()).toHaveLength(0);
  });

  it('retries after a failed Discord send', async () => {
    const w = reportWorld({ at: '2026-12-07T13:05:00.000Z' });
    w.sink.failSends = 1;
    expect(await w.feature.tick()).toBe('failed');
    expect(await w.feature.tick()).toBe('sent');
    expect(w.reports()).toHaveLength(1);
  });

  it('is disabled without a #daily-report channel', async () => {
    const w = reportWorld({ at: '2026-12-07T13:05:00.000Z', config: testConfig({ channels: { dailyReport: undefined } }) });
    expect(await w.feature.tick()).toBe('no-channel');
    w.feature.start!();
    await w.feature.stop!();
    expect(w.sink.sent).toHaveLength(0);
  });

  it('start() arms a timer that fires at the configured time (other zone/time honoured)', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-10T01:55:00.000Z'), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // 22:00 in New York (EDT, UTC−4) = 02:00Z.
      const w = reportWorld({ at: '2026-07-10T01:55:00.000Z', config: testConfig({ features: { dailyReport: { time: '22:00', timeZone: 'America/New_York' } } }) });
      w.ctx.now = () => new Date();
      const feature = createReportFeature(w.ctx);
      feature.start!();
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(w.reports()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(w.reports()).toHaveLength(1);
      expect(w.reports()[0]!.message.embeds![0]!.title).toBe('일일 보고 · 2026-07-09');
      await vi.advanceTimersByTimeAsync(3 * H);
      expect(w.reports()).toHaveLength(1);
      await feature.stop!();
    } finally {
      vi.useRealTimers();
    }
  });
});
