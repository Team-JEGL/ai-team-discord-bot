import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  claudeAccountKey,
  fromCezarLiveUsage,
  fromStatusline,
  mergeObservations,
  readClaudeStore,
  recordObservation,
  StoreCorruptError,
  withLock,
  type ClaudeObservation,
} from '../src/usage-limits/claude-store.js';
import { readCezarClaudeObservation } from '../src/usage-limits/cezar-claude.js';
import { collectSubscriptionUsage } from '../src/usage-limits/collect.js';
import { main as installerMain, install, uninstall, wrapperCommand } from '../src/usage-limits/install-statusline.js';
import { resolveExecutable } from '../src/usage-limits/proc.js';
import { usageReportSchema } from '../src/usage-limits/schema.js';
import { runWrapper } from '../src/usage-limits/statusline.js';
import { renderToolEmbed } from '../src/features/operations/subscription.js';

const NOW = new Date('2026-12-08T23:40:00.000Z'); // 08:40 KST
const PROFILE = 'synthetic-claude-profile';
const ACC = claudeAccountKey('/home/test/.claude');
const OTHER = claudeAccountKey('/home/test/.claude-work');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-'));
const iso = (s: string) => new Date(s).toISOString();
const epoch = (s: string) => Date.parse(s) / 1000;

/** Documented status-line stdin (https://code.claude.com/docs/en/statusline), with the session fields we must not keep. */
const statuslineInput = (five: number, week: number) => ({
  session_id: 'SESSION-SECRET-1',
  transcript_path: '/home/test/.claude/projects/x/SESSION-SECRET-1.jsonl',
  cwd: '/home/test/private-project',
  model: { id: 'claude-x', display_name: 'X' },
  rate_limits: {
    five_hour: { used_percentage: five, resets_at: epoch('2026-12-09T03:20:00Z') },
    seven_day: { used_percentage: week, resets_at: epoch('2026-12-13T07:00:00Z') },
  },
});

/** Cezar run `liveUsage` as recorded on 2026-12-09 (shape of rate_limit_event.unifiedWindows). */
const liveUsage = (at: string, five: number, week: number) => ({
  contextTokens: 1000,
  at,
  limits: [
    { window: 'five_hour', utilization: five, resetsAt: '2026-12-09T03:20:00.000Z' },
    { window: 'seven_day', utilization: week, resetsAt: '2026-12-13T07:00:00.000Z' },
  ],
  contextWindow: 1_000_000,
});

const obs = (source: ClaudeObservation['source'], at: string, five: number, reset = '2026-12-09T03:20:00.000Z', accountKey = ACC): ClaudeObservation => ({
  source,
  ...(source === 'cezar-run' ? { cezarProfile: PROFILE } : {}),
  accountKey,
  observedAt: iso(at),
  windows: { five_hour: { usedPercent: five, resetsAt: iso(reset) } },
});

describe('Claude observations — parsing', () => {
  it('status line: keeps only the documented rate_limits numbers', () => {
    const o = fromStatusline(statuslineInput(42.5, 61), NOW, ACC)!;
    expect(o).toEqual({
      source: 'statusline',
      accountKey: ACC,
      observedAt: NOW.toISOString(),
      windows: { five_hour: { usedPercent: 42.5, resetsAt: '2026-12-09T03:20:00.000Z' }, seven_day: { usedPercent: 61, resetsAt: '2026-12-13T07:00:00.000Z' } },
    });
    expect(JSON.stringify(o)).not.toMatch(/SESSION-SECRET|private-project|transcript/);
    // Before the first API response there is no rate_limits object; a window without reset time is dropped.
    expect(fromStatusline({ session_id: 'x' }, NOW, ACC)).toBeNull();
    expect(fromStatusline({ rate_limits: { five_hour: { used_percentage: 10 } } }, NOW, ACC)).toBeNull();
    expect(fromStatusline({ rate_limits: { five_hour: { used_percentage: 140, resets_at: 1 } } }, NOW, ACC)).toBeNull();
    expect(fromStatusline('garbage', NOW, ACC)).toBeNull();
  });

  it('Cezar liveUsage: converts utilization 0..1 to percent', () => {
    const o = fromCezarLiveUsage(liveUsage('2026-12-08T23:36:41.308Z', 0.85, 0.65), ACC, PROFILE)!;
    expect(o.source).toBe('cezar-run');
    expect(o.observedAt).toBe('2026-12-08T23:36:41.308Z');
    expect(o.windows).toEqual({ five_hour: { usedPercent: 85, resetsAt: '2026-12-09T03:20:00.000Z' }, seven_day: { usedPercent: 65, resetsAt: '2026-12-13T07:00:00.000Z' } });
    expect(JSON.stringify(o)).not.toContain('contextTokens');
  });

  it.each([
    ['limits missing', { at: '2026-12-08T23:00:00Z' }],
    ['limits not an array', { at: '2026-12-08T23:00:00Z', limits: { five_hour: 0.5 } }],
    ['observation time missing', { limits: [{ window: 'five_hour', utilization: 0.5, resetsAt: '2026-12-09T03:20:00Z' }] }],
    ['window renamed', { at: '2026-12-08T23:00:00Z', limits: [{ window: '5h', utilization: 0.5, resetsAt: '2026-12-09T03:20:00Z' }] }],
    ['utilization as percent (scale change)', { at: '2026-12-08T23:00:00Z', limits: [{ window: 'five_hour', utilization: 85, resetsAt: '2026-12-09T03:20:00Z' }] }],
    ['utilization as string', { at: '2026-12-08T23:00:00Z', limits: [{ window: 'five_hour', utilization: '0.5', resetsAt: '2026-12-09T03:20:00Z' }] }],
    ['resetsAt as epoch number', { at: '2026-12-08T23:00:00Z', limits: [{ window: 'five_hour', utilization: 0.5, resetsAt: 1796786400 }] }],
    ['resetsAt missing', { at: '2026-12-08T23:00:00Z', limits: [{ window: 'five_hour', utilization: 0.5 }] }],
    ['not an object', 'rate_limit_event'],
    ['null', null],
  ])('Cezar liveUsage with an unexpected shape is dropped, not guessed: %s', (_name, input) => {
    expect(fromCezarLiveUsage(input, ACC, PROFILE)).toBeNull();
  });

  it('keeps the valid windows when only some changed shape', () => {
    const o = fromCezarLiveUsage({ at: '2026-12-08T23:00:00Z', limits: [{ window: 'five_hour', utilization: 2, resetsAt: '2026-12-09T03:20:00Z' }, { window: 'seven_day', utilization: 0.4, resetsAt: '2026-12-13T07:00:00Z' }, { window: 'opus_weekly', utilization: 0.1, resetsAt: '2026-12-13T07:00:00Z' }] }, ACC, PROFILE)!;
    expect(Object.keys(o.windows)).toEqual(['seven_day']);
  });

  it('account key: stable per config directory, not an account id', () => {
    expect(ACC).toMatch(/^[0-9a-f]{16}$/);
    expect(claudeAccountKey('/home/test/.claude')).toBe(ACC);
    expect(OTHER).not.toBe(ACC);
    expect(claudeAccountKey(undefined, { CLAUDE_CONFIG_DIR: '/home/test/.claude' })).toBe(ACC);
  });
});

describe('Claude observations — shared file', () => {
  it('writes atomically with mode 600, one slot per source and account, newer only', async () => {
    const file = path.join(tmp(), 'state', 'obs.json');
    expect(await recordObservation(file, obs('cezar-run', '2026-12-08T23:00:00Z', 50), NOW)).toBe(true);
    expect(await recordObservation(file, obs('statusline', '2026-12-08T23:10:00Z', 55), NOW)).toBe(true);
    expect(await recordObservation(file, obs('cezar-run', '2026-12-08T22:00:00Z', 10), NOW)).toBe(false); // older: kept
    expect(await recordObservation(file, obs('cezar-run', '2026-12-08T23:00:00Z', 50, undefined, OTHER), NOW)).toBe(true);
    const s = readClaudeStore(file)!;
    expect(Object.keys(s.observations).sort()).toEqual([`cezar-run|${ACC}`, `cezar-run|${OTHER}`, `statusline|${ACC}`].sort());
    expect(s.observations[`cezar-run|${ACC}`]!.windows.five_hour!.usedPercent).toBe(50);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['obs.json']); // no temp or lock files left
  });

  it('survives concurrent writers: the file is always valid JSON and the newest observation wins', async () => {
    const file = path.join(tmp(), 'obs.json');
    const writers = Array.from({ length: 40 }, (_, i) => obs(i % 2 ? 'statusline' : 'cezar-run', new Date(NOW.getTime() - 3_600_000 + i * 1000).toISOString(), i));
    const shuffled = [...writers].sort(() => Math.random() - 0.5);
    const results = await Promise.all(shuffled.map((o) => recordObservation(file, o, NOW, 5_000)));
    expect(results.some(Boolean)).toBe(true);
    const s = readClaudeStore(file)!;
    expect(s.observations[`cezar-run|${ACC}`]!.windows.five_hour!.usedPercent).toBe(38);
    expect(s.observations[`statusline|${ACC}`]!.windows.five_hour!.usedPercent).toBe(39);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['obs.json']);
  });

  it('a held lock makes a writer give up quietly; a stale lock is broken', async () => {
    const file = path.join(tmp(), 'obs.json');
    fs.writeFileSync(`${file}.lock`, '1');
    expect(await recordObservation(file, obs('statusline', '2026-12-08T23:00:00Z', 5), NOW, 100)).toBe(false);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    expect(await recordObservation(file, obs('statusline', '2026-12-08T23:00:00Z', 5), NOW, 100)).toBe(true);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    let ran = false;
    expect(await withLock(file, () => (ran = true))).toBe(true);
    expect(ran).toBe(true);
  });

  it('a corrupt file is reported on read and replaced by the next write', async () => {
    const file = path.join(tmp(), 'obs.json');
    fs.writeFileSync(file, '{"schemaVersion":1,"observ');
    expect(() => readClaudeStore(file)).toThrow(StoreCorruptError);
    fs.writeFileSync(file, '{"schemaVersion":99}');
    expect(() => readClaudeStore(file)).toThrow('버전 불일치');
    expect(await recordObservation(file, obs('statusline', '2026-12-08T23:00:00Z', 5), NOW)).toBe(true);
    expect(readClaudeStore(file)!.observations[`statusline|${ACC}`]).toBeDefined();
    expect(readClaudeStore(path.join(tmp(), 'missing.json'))).toBeUndefined();
  });

  it('drops malformed entries of a hand-edited file instead of failing', () => {
    const file = path.join(tmp(), 'obs.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 'x',
        observations: {
          a: { source: 'statusline', accountKey: ACC, observedAt: '2026-12-08T23:00:00Z', windows: { five_hour: { usedPercent: 10, resetsAt: '2026-12-09T03:20:00Z' } } },
          b: { source: 'oauth', accountKey: ACC, observedAt: '2026-12-08T23:00:00Z', windows: {} },
          c: { source: 'cezar-run', accountKey: 'not-a-key', observedAt: '2026-12-08T23:00:00Z', windows: {} },
          d: 'junk',
        },
      }),
    );
    expect(Object.keys(readClaudeStore(file)!.observations)).toEqual([`statusline|${ACC}`]);
  });
});

describe('Claude observations — merge', () => {
  const store = (...o: ClaudeObservation[]) => ({ schemaVersion: 1 as const, updatedAt: NOW.toISOString(), observations: Object.fromEntries(o.map((x) => [`${x.source}|${x.accountKey}|${x.observedAt}`, x])) });

  it('takes the newest valid observation per window, for the same account only', () => {
    const m = mergeObservations(store(obs('cezar-run', '2026-12-08T23:00:00Z', 50), obs('statusline', '2026-12-08T23:30:00Z', 60), obs('cezar-run', '2026-12-08T23:35:00Z', 99, undefined, OTHER)), ACC, NOW, PROFILE);
    expect(m.five_hour).toMatchObject({ usedPercent: 60, source: 'statusline', expired: false });
    expect(m.seven_day).toBeUndefined();
  });

  it('a valid older observation beats a newer one whose window already reset', () => {
    const m = mergeObservations(store(obs('cezar-run', '2026-12-08T23:00:00Z', 50), obs('statusline', '2026-12-08T23:30:00Z', 90, '2026-12-08T23:35:00Z')), ACC, NOW, PROFILE);
    expect(m.five_hour).toMatchObject({ usedPercent: 50, source: 'cezar-run', expired: false });
  });

  it('flags expired when every observation of a window has reset; ties prefer the primary source', () => {
    const m = mergeObservations(store(obs('cezar-run', '2026-12-08T20:00:00Z', 70, '2026-12-08T22:20:00Z')), ACC, NOW, PROFILE);
    expect(m.five_hour).toMatchObject({ expired: true, usedPercent: 70 });
    const tie = mergeObservations(store(obs('statusline', '2026-12-08T23:00:00Z', 1), obs('cezar-run', '2026-12-08T23:00:00Z', 2)), ACC, NOW, PROFILE);
    expect(tie.five_hour!.source).toBe('cezar-run');
  });
});

describe('Claude collector — primary (Cezar) and secondary (status line)', () => {
  const base = (file: string, over: Record<string, unknown> = {}) => ({
    tools: ['claude'] as const,
    now: () => NOW,
    version: async () => '2.1.337',
    claudeStoreFile: file,
    claudeConfigDir: '/home/test/.claude',
    cezarClaudeProfile: PROFILE,
    ...over,
  });

  it('OK from the primary source; the observation is persisted; figures, source and time are shown', async () => {
    const file = path.join(tmp(), 'obs.json');
    const r = await collectSubscriptionUsage(base(file, { cezarRead: async (k: string) => fromCezarLiveUsage(liveUsage('2026-12-08T23:36:41.308Z', 0.85, 0.65), k, PROFILE) }));
    usageReportSchema.parse(r);
    const c = r.tools[0]!;
    expect(c).toMatchObject({ status: 'OK', lastSuccessAt: '2026-12-08T23:36:41.308Z', fetchedAt: NOW.toISOString(), fromCache: false });
    expect(c.limits.map((l) => [l.window, l.usedPercent, l.remainingPercent, l.expired, l.observedSource])).toEqual([
      ['five_hour', 85, 15, false, 'Cezar 태스크 기록(rate_limit_event)'],
      ['weekly', 65, 35, false, 'Cezar 태스크 기록(rate_limit_event)'],
    ]);
    expect(readClaudeStore(file)!.observations[`cezar-run|${ACC}`]).toBeDefined();
    const e = renderToolEmbed(c, NOW);
    expect(e.description).toContain('🟢 **OK** · 유효한 최근 관측값');
    expect(e.description).toContain('rate_limit_event는 Claude Code 공식 문서에 없는 필드(비공식)');
    expect(e.fields!.find((f) => f.name === '5시간 · 계정 전체')!.value).toBe(
      '`█████████░` 85% 🟡\n사용 85% · 잔여 15%\n사용량 / 한도: N/A\n초기화: 2026-12-09 12:20 KST · 3시간 40분 후\n관측: 2026-12-09 08:36 KST (3분 전) · Cezar 태스크 기록(rate_limit_event) · 유효',
    );
    expect(e.footer!.text).toBe('마지막 조회 2026-12-09 08:40 KST · 마지막 유효 수집 2026-12-09 08:36 KST');
  });

  it('primary fails → the status-line observation is still shown, with a note', async () => {
    const file = path.join(tmp(), 'obs.json');
    await recordObservation(file, fromStatusline(statuslineInput(30, 40), new Date('2026-12-08T23:20:00Z'), ACC)!, NOW);
    const r = await collectSubscriptionUsage(base(file, { cezarRead: async () => Promise.reject(new Error('down')) }));
    const c = r.tools[0]!;
    expect(c.status).toBe('OK');
    expect(c.limits[0]).toMatchObject({ usedPercent: 30, observedSource: 'Claude Code statusline' });
    expect(c.notes.join()).toContain('주 경로(Cezar) 조회 실패');
  });

  it('a newer valid primary observation wins over an older status-line one (and vice versa)', async () => {
    const file = path.join(tmp(), 'obs.json');
    await recordObservation(file, fromStatusline(statuslineInput(30, 40), new Date('2026-12-08T23:20:00Z'), ACC)!, NOW);
    const r = await collectSubscriptionUsage(base(file, { cezarRead: async (k: string) => fromCezarLiveUsage(liveUsage('2026-12-08T23:30:00Z', 0.5, 0.45), k, PROFILE) }));
    expect(r.tools[0]!.limits[0]!.usedPercent).toBe(50);
    await recordObservation(file, fromStatusline(statuslineInput(52, 46), new Date('2026-12-08T23:38:00Z'), ACC)!, NOW);
    const r2 = await collectSubscriptionUsage(base(file, { cezarRead: async () => null }));
    expect(r2.tools[0]!.limits[0]!.usedPercent).toBe(52);
  });

  it('rejects mismatched observations and ignores old Cezar records without provenance', async () => {
    const file = path.join(tmp(), 'obs.json');
    const foreign = obs('cezar-run', '2026-12-08T23:36:00Z', 97, undefined, OTHER);
    const legacy = { ...foreign, accountKey: ACC, cezarProfile: undefined };
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, observations: { old: legacy } }));
    const report = await collectSubscriptionUsage(base(file, { cezarRead: async () => foreign }));
    expect(report.tools[0]).toMatchObject({ status: 'N/A', limits: [] });
    expect(readClaudeStore(file)?.observations).toEqual({});
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).observations).toEqual({ old: expect.any(Object) });

    const otherProfile = { ...foreign, accountKey: ACC, cezarProfile: 'synthetic-other-profile' };
    const emptyFile = path.join(tmp(), 'obs.json');
    const mismatch = await collectSubscriptionUsage(base(emptyFile, { cezarRead: async () => otherProfile }));
    expect(mismatch.tools[0]?.limits).toEqual([]);
    expect(fs.existsSync(emptyFile)).toBe(false);
  });

  it('observations of another account are never used', async () => {
    const file = path.join(tmp(), 'obs.json');
    await recordObservation(file, fromStatusline(statuslineInput(30, 40), NOW, OTHER)!, NOW);
    const r = await collectSubscriptionUsage(base(file, { cezarRead: async () => null }));
    expect(r.tools[0]).toMatchObject({ status: 'N/A', limits: [] });
  });

  it('after the reset time: expired, no current figures, N/A', async () => {
    const file = path.join(tmp(), 'obs.json');
    await recordObservation(file, fromStatusline(statuslineInput(97, 40), new Date('2026-12-08T23:20:00Z'), ACC)!, NOW);
    const later = new Date('2026-12-13T08:00:00Z');
    const r = await collectSubscriptionUsage(base(file, { now: () => later, cezarRead: async () => null }));
    const c = r.tools[0]!;
    expect(c.status).toBe('N/A');
    expect(c.lastSuccessAt).toBeNull();
    for (const l of c.limits) expect(l).toMatchObject({ expired: true, usedPercent: null, remainingPercent: null, limitReached: null });
    const e = renderToolEmbed(c, later);
    expect(e.description).toContain('⚪ **N/A** · 유효한 관측값 없음');
    const f = e.fields!.find((x) => x.name === '5시간 · 계정 전체 · ⏱ 만료')!;
    expect(f.value).toContain('만료 — 초기화 이후 새 관측 없음');
    expect(f.value).not.toContain('97');
    expect(f.value).toContain('· 만료');
  });

  it('only the 5-hour window reset: weekly stays OK, 5-hour is expired', async () => {
    const file = path.join(tmp(), 'obs.json');
    await recordObservation(file, fromStatusline(statuslineInput(97, 40), new Date('2026-12-08T23:20:00Z'), ACC)!, NOW);
    const later = new Date('2026-12-09T04:00:00Z');
    const c = (await collectSubscriptionUsage(base(file, { now: () => later, cezarRead: async () => null }))).tools[0]!;
    expect(c.status).toBe('OK');
    expect(c.limits.map((l) => [l.window, l.expired, l.usedPercent])).toEqual([
      ['five_hour', true, null],
      ['weekly', false, 40],
    ]);
  });

  it('both paths unavailable → UNKNOWN; no data and no failure → N/A', async () => {
    const file = path.join(tmp(), 'obs.json');
    const r = await collectSubscriptionUsage(base(file, { cezarRead: async () => Promise.reject(new Error('down')) }));
    expect(r.tools[0]).toMatchObject({ status: 'UNKNOWN', error: '주 경로(Cezar) 조회 실패, 저장된 관측값 없음' });
    const r2 = await collectSubscriptionUsage(base(file, { cezarRead: async () => null }));
    expect(r2.tools[0]).toMatchObject({ status: 'N/A' });
    fs.writeFileSync(file, 'garbage');
    const r3 = await collectSubscriptionUsage(base(file, { cezarRead: async () => null }));
    expect(r3.tools[0]).toMatchObject({ status: 'UNKNOWN', error: 'Claude 관측 기록 파일 형식 오류' });
    // A corrupt file does not hide a fresh primary observation.
    const r4 = await collectSubscriptionUsage(base(path.join(tmp(), 'ro', 'x.json'), { cezarRead: async (k: string) => fromCezarLiveUsage(liveUsage('2026-12-08T23:30:00Z', 0.5, 0.45), k, PROFILE) }));
    expect(r4.tools[0]!.status).toBe('OK');
  });
});

describe('Cezar reader (primary source)', () => {
  const step = (profileId: string) => ({ backend: 'claude', profileId, startedAt: '2026-12-08T21:00:00Z', status: 'done' });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  function fakeCezar(records: Record<string, unknown>, index?: unknown) {
    const calls: string[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push(`${init?.method ?? 'GET'} ${u}`);
      if (u.endsWith('/workspace/runs-index'))
        return json(index ?? { runs: Object.keys(records).map((id, i) => ({ projectId: 'p', id, lastActivityAt: `2026-12-08T2${i}:00:00Z` })) });
      const id = u.split('/').pop()!;
      return id in records ? json(records[id]) : json({ error: 'nf' }, 404);
    }) as typeof fetch;
    return { f, calls };
  }

  it('picks the newest Claude observation, ignores other runners, uses GET only', async () => {
    const { f, calls } = fakeCezar({
      a: { runner: 'claude', steps: [step(PROFILE)], liveUsage: liveUsage('2026-12-08T22:00:00Z', 0.3, 0.6) },
      b: { runner: 'codex', liveUsage: liveUsage('2026-12-08T23:59:00Z', 0.99, 0.99) },
      c: { runner: 'claude', steps: [step(PROFILE)], liveUsage: liveUsage('2026-12-08T23:30:00Z', 0.8, 0.65) },
      unverified: { runner: 'claude', liveUsage: liveUsage('2026-12-08T23:54:00Z', 0.96, 0.96) },
      other: { runner: 'claude', agentProfile: PROFILE, steps: [step('synthetic-other-profile')], liveUsage: liveUsage('2026-12-08T23:55:00Z', 0.97, 0.97) },
      mixed: { runner: 'claude', steps: [step('synthetic-other-profile'), step(PROFILE)], liveUsage: liveUsage('2026-12-08T23:56:00Z', 0.98, 0.98) },
      d: { runner: 'claude', steps: [step(PROFILE)], liveUsage: null },
    });
    const o = await readCezarClaudeObservation({ baseUrl: 'http://127.0.0.1:4321', accountKey: ACC, claudeProfile: PROFILE, fetchImpl: f });
    expect(o!.observedAt).toBe('2026-12-08T23:30:00.000Z');
    expect(o!.windows.five_hour!.usedPercent).toBe(80);
    expect(calls.every((c) => c.startsWith('GET http://127.0.0.1:4321/api/v1/'))).toBe(true);
  });

  it('rejects non-loopback addresses and malformed answers', async () => {
    await expect(readCezarClaudeObservation({ baseUrl: 'https://example.com', accountKey: ACC, claudeProfile: PROFILE })).rejects.toThrow('루프백만 허용');
    const bad = fakeCezar({}, { items: [] });
    await expect(readCezarClaudeObservation({ baseUrl: 'http://127.0.0.1:4321/api/v1', accountKey: ACC, claudeProfile: PROFILE, fetchImpl: bad.f })).rejects.toThrow('runs-index 형식 오류');
    const none = fakeCezar({}, { runs: [{ projectId: 'p', id: 'gone' }] });
    await expect(readCezarClaudeObservation({ baseUrl: 'http://127.0.0.1:4321', accountKey: ACC, claudeProfile: PROFILE, fetchImpl: none.f })).rejects.toThrow('태스크 기록을 읽지 못함');
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await expect(readCezarClaudeObservation({ baseUrl: 'http://127.0.0.1:4321', accountKey: ACC, claudeProfile: PROFILE, fetchImpl: down })).rejects.toThrow('Cezar API 응답 없음');
  });

  it('a changed liveUsage shape yields no observation (null), not an error', async () => {
    const { f } = fakeCezar({ a: { runner: 'claude', steps: [step(PROFILE)], liveUsage: { at: '2026-12-08T23:00:00Z', limits: [{ window: 'five_hour', utilization: 85, resetsAt: '2026-12-09T03:20:00Z' }] } } });
    expect(await readCezarClaudeObservation({ baseUrl: 'http://127.0.0.1:4321', accountKey: ACC, claudeProfile: PROFILE, fetchImpl: f })).toBeNull();
  });
});

describe('status-line wrapper', () => {
  const sink = () => {
    let out = '';
    return { stream: { write: (c: string | Buffer) => ((out += String(c)), true) } as unknown as NodeJS.WritableStream, text: () => out };
  };

  it('passes the previous status line through unchanged and records only rate limits', async () => {
    const file = path.join(tmp(), 'obs.json');
    const out = sink();
    const input = JSON.stringify(statuslineInput(42, 61));
    const code = await runWrapper({ input, out: out.stream, originalCommand: `node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);process.stdout.write('[' + j.model.display_name + '] ok');process.exit(3)})"`, storeFile: file, accountKey: ACC, now: NOW });
    expect(out.text()).toBe('[X] ok');
    expect(code).toBe(3);
    const text = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(text).observations[`statusline|${ACC}`].windows.five_hour.usedPercent).toBe(42);
    expect(text).not.toMatch(/SESSION-SECRET|private-project|transcript|display_name/);
  });

  it('no previous status line → no output, exit 0; bad input never breaks it', async () => {
    const file = path.join(tmp(), 'obs.json');
    const out = sink();
    expect(await runWrapper({ input: 'not json', out: out.stream, originalCommand: null, storeFile: file, accountKey: ACC, now: NOW })).toBe(0);
    expect(out.text()).toBe('');
    expect(fs.existsSync(file)).toBe(false);
    const out2 = sink();
    expect(await runWrapper({ input: '{}', out: out2.stream, originalCommand: 'printf hi', storeFile: '/proc/forbidden/x.json', accountKey: ACC, now: NOW })).toBe(0);
    expect(out2.text()).toBe('hi');
  });
});

describe('status-line installer', () => {
  const setup = (settings: unknown) => {
    const d = tmp();
    const settingsFile = path.join(d, 'settings.json');
    if (settings !== undefined) fs.writeFileSync(settingsFile, typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2), { mode: 0o644 });
    return { d, settingsFile, originalFile: path.join(d, 'cfg', 'statusline-original.json'), command: wrapperCommand('/usr/bin/node', "/opt/it's/statusline.js") };
  };

  it('backs up, keeps every other setting and statusLine key, saves the previous command; idempotent; uninstall restores', () => {
    const before = { theme: 'dark', permissions: { allow: ['Bash(ls)'] }, statusLine: { type: 'command', command: '~/.claude/my-line.sh', padding: 2 } };
    const o = setup(before);
    const now = new Date(2026, 11, 9, 9, 0, 0);
    const r = install({ ...o, now });
    expect(r).toMatchObject({ action: 'installed', backup: `${o.settingsFile}.bak-20261209-090000`, hadPreviousCommand: true });
    expect(JSON.parse(fs.readFileSync(r.backup!, 'utf8'))).toEqual(before);
    expect(fs.statSync(r.backup!).mode & 0o777).toBe(0o600);
    const after = JSON.parse(fs.readFileSync(o.settingsFile, 'utf8'));
    expect(after).toEqual({ ...before, statusLine: { type: 'command', command: o.command, padding: 2 } });
    expect(fs.statSync(o.settingsFile).mode & 0o777).toBe(0o644);
    expect(JSON.parse(fs.readFileSync(o.originalFile, 'utf8')).statusLine).toEqual(before.statusLine);
    expect(o.command).toBe(`'/usr/bin/node' '/opt/it'\\''s/statusline.js'`);
    expect(install({ ...o, now }).action).toBe('already-installed');
    const u = uninstall({ ...o, now: new Date(2026, 11, 9, 9, 5, 0) });
    expect(u.action).toBe('uninstalled');
    expect(fs.statSync(u.backup!).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(o.settingsFile, 'utf8'))).toEqual(before);
    expect(fs.existsSync(o.originalFile)).toBe(false);
  });

  it.each([{ args: [] }, { args: ['--dry-run'] }, { args: ['--uninstall', '--dry-run'] }, { args: ['--uninstall'] }])('never prints the previous command with options $args', ({ args }) => {
    const secret = 'sk-synthetic-statusline-secret';
    const o = setup({ statusLine: { type: 'command', command: `some-command --token ${secret}` } });
    const wrapper = path.join(o.d, 'wrapper.js');
    fs.writeFileSync(wrapper, '');
    const previous = process.env.AI_USAGE_STATUSLINE_ORIGINAL;
    process.env.AI_USAGE_STATUSLINE_ORIGINAL = o.originalFile;
    try {
      if (args.includes('--uninstall')) install({ ...o, command: wrapperCommand(process.execPath, wrapper) });
      let out = '';
      let err = '';
      const result = installerMain(['--settings', o.settingsFile, '--wrapper', wrapper, ...args], { write: (s: string) => ((out += s), true) } as never, { write: (s: string) => ((err += s), true) } as never);
      expect(result).toBe(0);
      expect(out + err).not.toContain(secret);
      expect(JSON.parse(out)).toMatchObject({ hadPreviousCommand: true, dryRun: args.includes('--dry-run') });
    } finally {
      if (previous === undefined) delete process.env.AI_USAGE_STATUSLINE_ORIGINAL;
      else process.env.AI_USAGE_STATUSLINE_ORIGINAL = previous;
    }
  });

  it('no previous status line: adds one, uninstall removes the key again', () => {
    const before = { theme: 'light' };
    const o = setup(before);
    install(o);
    expect(JSON.parse(fs.readFileSync(o.settingsFile, 'utf8')).statusLine).toEqual({ type: 'command', command: o.command });
    uninstall(o);
    expect(JSON.parse(fs.readFileSync(o.settingsFile, 'utf8'))).toEqual(before);
  });

  it('refuses an invalid settings file without touching it; dry run changes nothing', () => {
    const o = setup('{ "theme": ');
    expect(() => install(o)).toThrow();
    expect(fs.readFileSync(o.settingsFile, 'utf8')).toBe('{ "theme": ');
    const p = setup({ theme: 'x' });
    expect(install({ ...p, dryRun: true }).action).toBe('installed');
    expect(JSON.parse(fs.readFileSync(p.settingsFile, 'utf8'))).toEqual({ theme: 'x' });
    expect(fs.readdirSync(p.d)).toEqual(['settings.json']);
  });
});

describe('executable lookup', () => {
  it('falls back to ~/.local/bin when the service PATH lacks it', () => {
    expect(resolveExecutable('/abs/claude')).toBe('/abs/claude');
    expect(resolveExecutable('sh', { PATH: '/usr/bin:/bin' })).toMatch(/\/sh$/);
    expect(resolveExecutable('definitely-not-a-command-xyz', { PATH: '/usr/bin' })).toBe('definitely-not-a-command-xyz');
  });
});
