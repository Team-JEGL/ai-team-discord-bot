import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BotStore } from '../src/db.js';
import { collectUsage, createUsageFeature, renderAgents, renderUsage, runLimit } from '../src/features/operations/usage.js';
import { CHANNELS, FakeSink } from './helpers.js';
import { MANAGER_ID, opsWorld } from './fixtures/operations/world.js';

const AT = '2026-12-07T03:00:00.000Z';
const MSGS = `/workspace/managers/${MANAGER_ID}/messages?limit=20`;
const inv = (name: string) => ({ name, subcommand: null, userId: 'u', channelId: CHANNELS.usage, string: () => null, integer: () => null, boolean: () => null });

const PROVIDERS = {
  providers: [
    { provider: 'claude', status: 'connected', enabled: true },
    { provider: 'codex', status: 'connected', enabled: true },
    { provider: 'opencode', status: 'not-installed', enabled: true, hint: 'Install OpenCode' },
    { provider: 'antigravity', status: 'connected', enabled: true },
  ],
};

const entry = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  projectId: 'proj-a',
  id,
  title: `Task ${id}`,
  status,
  createdAt: '2026-12-06T20:00:00.000Z',
  lastActivityAt: '2026-12-07T02:00:00.000Z',
  ...over,
});

function usageWorld(o: { store?: BotStore; sink?: FakeSink } = {}) {
  const w = opsWorld({ at: AT, ...o });
  const index = [entry('r-claude', 'running'), entry('r-codex', 'running'), entry('r-old', 'done')];
  const records: Record<string, Record<string, unknown>> = {
    'r-claude': {
      id: 'r-claude',
      runner: 'claude',
      status: 'running',
      liveUsage: { at: '2026-12-07T02:59:00.000Z', limits: [{ window: 'five_hour', utilization: 0.6, resetsAt: '2026-12-07T05:00:00.000Z' }] },
    },
    'r-codex': { id: 'r-codex', runner: 'codex', status: 'running' },
  };
  w.http.on('GET', '/providers/status', () => structuredClone(PROVIDERS));
  w.http.on('GET', '/workspace/runs-index', () => ({ runs: structuredClone(index) }));
  w.http.on('GET', MSGS, () => ({ messages: [], hasMore: false }));
  const routeRecord = (id: string) => w.http.on('GET', `/p/proj-a/runs/${id}`, () => structuredClone(records[id]));
  for (const id of Object.keys(records)) routeRecord(id);
  const feature = createUsageFeature(w.ctx);
  const posts = () => w.sink.in(CHANNELS.usage).map((m) => m.message.content ?? '');
  return { ...w, index, records, routeRecord, feature, posts };
}

describe('usage — official data only', () => {
  it('never fabricates token usage or remaining quota; shows what Cezar states', async () => {
    const w = usageWorld();
    const reply = await w.feature.onCommand!(inv('usage'));
    const embed = reply.embeds![0]!;
    const claude = embed.fields!.find((f) => f.name === 'claude')!.value;
    const codex = embed.fields!.find((f) => f.name === 'codex')!.value;
    const antigravity = embed.fields!.find((f) => f.name === 'antigravity')!.value;
    for (const v of [claude, codex, antigravity]) expect(v).toContain('토큰 사용량 · 잔여 한도: 확인 불가 (Cezar 0.20.0 API 미제공)');
    // Utilization and its reset time come verbatim from liveUsage (0.6 → 60 %); reset shown in KST.
    expect(claude).toContain('five_hour: 60% · 초기화 2026-12-07 14:00');
    expect(codex).toContain('사용률 창: 확인 불가');
    expect(antigravity).toContain('사용률 창: 확인 불가');
    // No "remaining"/"남은" quota numbers anywhere.
    expect(JSON.stringify(embed)).not.toMatch(/남은|remaining|잔여 \d/);
    // Providers that are not installed and not on the team list are not shown.
    expect(embed.fields!.map((f) => f.name)).not.toContain('opencode');
  });

  it('reports a usage limit and its reset time only as Cezar records it', async () => {
    const w = usageWorld();
    w.index.push(entry('r-limited', 'failed', { finishedAt: '2026-12-07T01:00:00.000Z' }));
    w.records['r-limited'] = {
      id: 'r-limited',
      runner: 'claude',
      status: 'failed',
      autoResumeReason: 'usage_limit',
      autoResumeAt: '2026-12-07T05:01:00.000Z',
      usageLimitHolds: [{ account: 'default', until: '2026-12-07T05:00:00.000Z' }],
    };
    w.routeRecord('r-limited');
    const s = await collectUsage(w.ctx);
    const claude = s.agents.find((a) => a.provider === 'claude')!;
    expect(claude.limit).toEqual({ active: true, until: '2026-12-07T05:01:00.000Z', sources: ['자동 재개 대기(usage_limit)', '계정 보류 default'] });
    expect(s.agents.find((a) => a.provider === 'codex')!.limit.active).toBe(false);
    const text = JSON.stringify(renderUsage(s, 'Asia/Seoul'));
    expect(text).toContain('한도 도달');
    expect(text).toContain('2026-12-07 14:01 (Cezar 표시)');
  });

  it('expired holds and transient auto-resumes are not limits', () => {
    const now = new Date(AT);
    expect(runLimit({ id: 'x', status: 'failed', autoResumeReason: 'transient', autoResumeAt: '2026-12-07T04:00:00.000Z' }, now).active).toBe(false);
    expect(runLimit({ id: 'x', status: 'failed', usageLimitHolds: [{ account: 'a', until: '2026-12-07T02:00:00.000Z' }] }, now).active).toBe(false);
    expect(runLimit({ id: 'x', status: 'failed', autoResumeReason: 'usage_limit' }, now)).toEqual({ active: false, until: undefined, sources: [] });
  });

  it('says 확인 실패 instead of guessing when Cezar does not answer', async () => {
    const w = usageWorld();
    w.http.down = true;
    const s = await collectUsage(w.ctx);
    expect(s.providersOk).toBe(false);
    expect(s.runsOk).toBe(false);
    const text = JSON.stringify(renderUsage(s, 'Asia/Seoul'));
    expect(text).toContain('확인 실패');
    expect(text).not.toContain('한도 없음');
    expect(await w.feature.check()).toEqual([]);
    expect(w.sink.sent).toHaveLength(0);
  });

  it('shows the manager session pause from its resumeAt', async () => {
    const w = usageWorld();
    w.http.on('GET', MSGS, {
      messages: [
        { seq: 1, at: '2026-12-07T02:00:00.000Z', kind: 'assistant', resumeAt: '2026-12-07T01:00:00.000Z' },
        { seq: 2, at: '2026-12-07T02:30:00.000Z', kind: 'assistant', resumeAt: '2026-12-07T04:00:00.000Z' },
      ],
      hasMore: false,
    });
    const text = JSON.stringify(renderUsage(await collectUsage(w.ctx), 'Asia/Seoul'));
    expect(text).toContain('재개 예정 2026-12-07 13:00 (Cezar 표시)');
  });

  it('/agents lists availability and running tasks per runner', async () => {
    const w = usageWorld();
    const reply = await w.feature.onCommand!(inv('agents'));
    const embed = reply.embeds![0]!;
    expect(embed.fields!.find((f) => f.name === 'claude')!.value).toContain('Task r-claude');
    expect(embed.fields!.find((f) => f.name === 'codex')!.value).toContain('실행 중 태스크 1건');
    expect(embed.fields!.find((f) => f.name === 'antigravity')!.value).toContain('실행 중 태스크 0건');
    expect(JSON.stringify(renderAgents(await collectUsage(w.ctx)))).not.toContain('r-old');
  });

  it('bounds the per-run record reads', async () => {
    const w = usageWorld();
    for (let i = 0; i < 40; i += 1) w.index.push(entry(`q-${i}`, 'queued'));
    const s = await collectUsage(w.ctx);
    expect(w.http.calls.filter((c) => c.route.startsWith('/p/')).length).toBeLessThanOrEqual(25);
    expect(s.skipped).toBeGreaterThan(0);
    expect(s.complete).toBe(false);
  });
});

describe('usage notifications — only on change, keyed, restart-safe', () => {
  it('baselines silently, then posts limit start, nothing while unchanged, and the lift', async () => {
    const w = usageWorld();
    expect(await w.feature.check()).toEqual([]);
    expect(w.sink.sent).toHaveLength(0);
    await w.feature.check();
    expect(w.sink.sent).toHaveLength(0);

    w.records['r-codex'] = { ...w.records['r-codex'], usageLimitHolds: [{ account: 'team', until: '2026-12-07T08:00:00.000Z' }] };
    expect(await w.feature.check()).toEqual(['ops:usage:limit:codex:2']);
    expect(w.posts()[0]).toContain('사용 한도 도달 · codex');
    expect(w.posts()[0]).toContain('2026-12-07 17:00 (Cezar 표시)');
    await w.feature.check();
    expect(w.posts()).toHaveLength(1);

    w.records['r-codex'] = { id: 'r-codex', runner: 'codex', status: 'running' };
    expect(await w.feature.check()).toEqual(['ops:usage:limit:codex:3']);
    expect(w.posts()[1]).toContain('사용 한도 해제 · codex');
  });

  it('posts provider status changes for team agents', async () => {
    const w = usageWorld();
    await w.feature.check();
    w.http.on('GET', '/providers/status', { providers: [{ provider: 'claude', status: 'not-authenticated', enabled: true, hint: 'run claude login' }] });
    await w.feature.check();
    expect(w.posts()).toEqual([expect.stringContaining('에이전트 상태 변경 · claude')]);
    expect(w.posts()[0]).toContain('connected|enabled → not-authenticated|enabled');
  });

  it('an already-active limit is announced on the first observation', async () => {
    const w = usageWorld();
    w.records['r-claude'] = { ...w.records['r-claude'], autoResumeReason: 'usage_limit', autoResumeAt: '2026-12-07T05:00:00.000Z' };
    expect(await w.feature.check()).toEqual(['ops:usage:limit:claude:1']);
  });

  it('does not announce a lift when a run record could not be read', async () => {
    const w = usageWorld();
    w.records['r-codex'] = { ...w.records['r-codex'], usageLimitHolds: [{ account: 'team', until: '2026-12-07T08:00:00.000Z' }] };
    await w.feature.check();
    expect(w.posts()).toHaveLength(1);
    w.http.routes.delete('GET /p/proj-a/runs/r-codex');
    await w.feature.check();
    expect(w.posts()).toHaveLength(1);
  });

  it('does not re-post after a restart, and retries a failed send', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-usage-'));
    const file = path.join(dir, 'bot.db');
    const sink = new FakeSink();
    const a = usageWorld({ store: new BotStore(file), sink });
    a.records['r-claude'] = { ...a.records['r-claude'], autoResumeReason: 'usage_limit', autoResumeAt: '2026-12-07T05:00:00.000Z' };
    sink.failSends = 1;
    expect(await a.feature.check()).toEqual([]);
    expect(await a.feature.check()).toEqual(['ops:usage:limit:claude:1']);
    a.store.shutdown();

    const b = usageWorld({ store: new BotStore(file), sink });
    b.records['r-claude'] = { ...b.records['r-claude'], autoResumeReason: 'usage_limit', autoResumeAt: '2026-12-07T05:00:00.000Z' };
    expect(await b.feature.check()).toEqual([]);
    expect(sink.in(CHANNELS.usage)).toHaveLength(1);
    b.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reacts to usage-limit run frames from the event stream with one debounced check', async () => {
    vi.useFakeTimers();
    try {
      const w = usageWorld();
      const indexReads = () => w.http.calls.filter((c) => c.route === '/workspace/runs-index').length;
      w.feature.onEvent!({ event: 'run', data: JSON.stringify({ id: 'x', status: 'running', tokensUsed: 1 }) });
      w.feature.onEvent!({ event: 'run', data: 'not json usage_limit' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(indexReads()).toBe(0);
      const frame = JSON.stringify({ id: 'r-claude', status: 'failed', autoResumeReason: 'usage_limit', autoResumeAt: '2026-12-07T05:00:00.000Z' });
      w.feature.onEvent!({ event: 'run', data: frame });
      w.feature.onEvent!({ event: 'run', data: frame });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(indexReads()).toBe(1);
      await w.feature.stop!();
    } finally {
      vi.useRealTimers();
    }
  });
});
