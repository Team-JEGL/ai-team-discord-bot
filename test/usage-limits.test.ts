import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { collectSubscriptionUsage, parseReport } from '../src/usage-limits/collect.js';
import { main as cliMain } from '../src/usage-limits/cli.js';
import { childEnv, jsonRpcRead, QueryError } from '../src/usage-limits/proc.js';
import { usageReportSchema, type UsageReport } from '../src/usage-limits/schema.js';
import { CODEX_ALLOWED, CODEX_METHOD, groupModels, parseAgyUsage, parseCodexRateLimits } from '../src/usage-limits/tools.js';
import { BotStore } from '../src/db.js';
import { embedSize, fitEmbeds, progressBar, renderSubscriptionEmbeds, renderToolEmbed, resetLine, SubscriptionUsageSource } from '../src/features/operations/subscription.js';
import { createUsageFeature } from '../src/features/operations/usage.js';
import { CHANNELS } from './helpers.js';
import { MANAGER_ID, opsWorld } from './fixtures/operations/world.js';

const FIX = path.join(import.meta.dirname, 'fixtures', 'usage-limits');
const codexFixture = () => JSON.parse(fs.readFileSync(path.join(FIX, 'codex-rate-limits.json'), 'utf8')) as Record<string, unknown>;
const agyFixture = () => JSON.parse(fs.readFileSync(path.join(FIX, 'agy-usage.json'), 'utf8')) as Record<string, unknown>;
const NOW = new Date('2026-12-08T22:30:00.000Z'); // 07:30 KST
const SECRETS = ['FIXTURE-ACCOUNT-ID-0000', 'FIXTURE-CREDIT-ID-1111', 'accountId', 'reset_usage', 'rateLimitResetCredits'];

function fakeDeps(over: Partial<Parameters<typeof collectSubscriptionUsage>[0]> = {}) {
  return {
    now: () => NOW,
    codexRead: async () => codexFixture(),
    agyRead: async () => agyFixture(),
    version: async () => '9.9.9',
    claudeStoreFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-store-')), 'obs.json'),
    cezarRead: async () => null,
    ...over,
  };
}

describe('usage-limits — Codex account/rateLimits/read', () => {
  it('keeps only whitelisted fields: windows, plan, usage-allowed flag', () => {
    const r = parseCodexRateLimits(codexFixture());
    expect(r.status).toBe('OK');
    expect(r.plan).toBe('plus');
    expect(r.usageAllowed).toBe(false);
    const five = r.limits.find((l) => l.id === 'codex:codex:five_hour')!;
    expect(five).toMatchObject({ scopeKind: 'account', window: 'five_hour', windowMinutes: 300, usedPercent: 37, remainingPercent: 63, limitReached: false, resetsAt: '2026-12-09T04:15:00.000Z', used: null, limit: null });
    const week = r.limits.find((l) => l.id === 'codex:codex:weekly')!;
    expect(week).toMatchObject({ usedPercent: 100, remainingPercent: 0, limitReached: true, resetsAt: '2026-12-10T11:26:02.000Z' });
    // A model-specific bucket is reported as its own scope.
    const fast = r.limits.find((l) => l.id === 'codex:codex_fast:five_hour')!;
    expect(fast).toMatchObject({ scopeKind: 'model', scope: 'GPT-Fast', models: ['gpt-fast'], usedPercent: 12.5, remainingPercent: 87.5 });
    expect(r.notes.join()).toContain('rate_limit_reached');
    const json = JSON.stringify(r);
    for (const s of SECRETS) expect(json).not.toContain(s);
  });

  it('falls back to the single-bucket view and rejects a response without windows', () => {
    const f = codexFixture();
    delete f.rateLimitsByLimitId;
    expect(parseCodexRateLimits(f).limits.map((l) => l.id)).toEqual(['codex:codex:five_hour', 'codex:codex:weekly']);
    expect(() => parseCodexRateLimits({ rateLimits: { limitId: 'codex' } })).toThrow(QueryError);
    expect(() => parseCodexRateLimits('nope')).toThrow(QueryError);
  });

  it('can only ever send initialize / initialized / account/rateLimits/read', async () => {
    expect([...CODEX_ALLOWED].sort()).toEqual(['account/rateLimits/read', 'initialize', 'initialized']);
    await expect(jsonRpcRead(process.execPath, [], 'account/rateLimitResetCredit/consume', CODEX_ALLOWED, 1000)).rejects.toThrow('허용되지 않은 메서드');
  });

  it('talks JSON-RPC to an app-server process and sends nothing but the read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-'));
    const log = path.join(dir, 'methods.log');
    const server = path.join(dir, 'fake-app-server.mjs');
    fs.writeFileSync(
      server,
      `import fs from 'node:fs';
import readline from 'node:readline';
const fixture = fs.readFileSync(${JSON.stringify(path.join(FIX, 'codex-rate-limits.json'))}, 'utf8');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, m.method + '\\n');
  if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
  if (m.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: JSON.parse(fixture) }) + '\\n');
});
`,
    );
    const result = await jsonRpcRead(process.execPath, [server], CODEX_METHOD, CODEX_ALLOWED, 10_000);
    expect(parseCodexRateLimits(result).limits).toHaveLength(3);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual(['initialize', 'initialized', CODEX_METHOD]);
  });

  it.each([
    [-32000, 2, 'account/rateLimits/read 오류 (code -32000)'],
    ['sk-synthetic-rpc-code', 1, 'initialize 오류 (code RPC_CODE_UNKNOWN)'],
    ['sk-synthetic-rpc-code', 2, 'account/rateLimits/read 오류 (code RPC_CODE_UNKNOWN)'],
  ])('sanitizes JSON-RPC error codes (%s, response %s)', async (code, responseId, reason) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-'));
    const server = path.join(dir, 'err.mjs');
    fs.writeFileSync(
      server,
      `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === ${responseId}) process.stdout.write(JSON.stringify({ id: m.id, error: { code: ${JSON.stringify(code)}, message: 'account FIXTURE-ACCOUNT-ID-0000 not signed in' } }) + '\\n');
  else if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
});
`,
    );
    const err = await jsonRpcRead(process.execPath, [server], CODEX_METHOD, CODEX_ALLOWED, 10_000).then(() => new Error("resolved"), (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(QueryError);
    expect(err.message).toBe(reason);
  });

  it('times out a silent server and reports a missing executable without details', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-'));
    const server = path.join(dir, 'silent.mjs');
    fs.writeFileSync(server, 'setInterval(() => {}, 1000);\n');
    await expect(jsonRpcRead(process.execPath, [server], CODEX_METHOD, CODEX_ALLOWED, 300)).rejects.toThrow('응답 시간 초과');
    await expect(jsonRpcRead('/nonexistent/codex-xyz', ['app-server'], CODEX_METHOD, CODEX_ALLOWED, 2000)).rejects.toThrow(/실행 실패 \(ENOENT\)/);
  });
});

describe('usage-limits — agy usage --json', () => {
  it('maps model groups and remaining fraction; notes the missing 5-hour window', () => {
    const r = parseAgyUsage(agyFixture());
    expect(r.limits).toEqual([
      {
        id: 'agy:gemini-weekly',
        scopeKind: 'model-group',
        scope: 'Gemini Models',
        models: ['Gemini 4 Hydrogen', 'Gemini 4 Helium'],
        window: 'weekly',
        windowMinutes: 10080,
        label: '주간',
        resetsAt: '2026-12-14T07:56:48.000Z',
        usedPercent: 75,
        remainingPercent: 25,
        used: null,
        limit: null,
        unit: null,
        limitReached: false,
      },
    ]);
    expect(r.notes.join()).toContain('5시간 한도를 제공하지 않음');
    expect(groupModels('Models within this group: A')).toEqual(['UNKNOWN_MODEL']);
    expect(groupModels(undefined)).toEqual([]);
  });

  it('rejects a failed or malformed result', () => {
    expect(() => parseAgyUsage({ status: 'ERROR' })).toThrow('AGY_STATUS_UNKNOWN');
    expect(() => parseAgyUsage({ status: 'SUCCESS', command: {} })).toThrow(QueryError);
  });
});

describe('usage-limits — collector', () => {
  it('produces a schema-valid report; Claude Code is N/A (no official token-free source)', async () => {
    const r = await collectSubscriptionUsage(fakeDeps());
    expect(usageReportSchema.parse(r)).toEqual(r);
    expect(r.tools.map((t) => [t.tool, t.status])).toEqual([
      ['codex', 'OK'],
      ['claude', 'N/A'],
      ['agy', 'OK'],
    ]);
    const claude = r.tools.find((t) => t.tool === 'claude')!;
    expect(claude.limits).toEqual([]);
    expect(claude.lastSuccessAt).toBeNull();
    for (const t of r.tools) expect(t.fetchedAt).toBe(NOW.toISOString());
    const json = JSON.stringify(r);
    for (const s of SECRETS) expect(json).not.toContain(s);
  });

  it('isolates failures: one tool UNKNOWN, the others unaffected; unexpected errors are not echoed', async () => {
    const r = await collectSubscriptionUsage(
      fakeDeps({
        codexRead: async () => {
          throw new Error('token sk-FIXTURE leaked in message');
        },
      }),
    );
    const codex = r.tools.find((t) => t.tool === 'codex')!;
    expect(codex).toMatchObject({ status: 'UNKNOWN', fromCache: false, lastSuccessAt: null, limits: [], error: '조회 중 예기치 않은 오류' });
    expect(JSON.stringify(r)).not.toContain('sk-FIXTURE');
    expect(r.tools.find((t) => t.tool === 'agy')!.status).toBe('OK');
  });

  it.each([null, 'synthetic-other-account'])('a failed CLI lookup with account %s withholds previous figures', async (accountId) => {
    const first = await collectSubscriptionUsage(fakeDeps({ codexRead: async () => ({ ...codexFixture(), accountId: 'synthetic-first-account' }) }));
    const db = new BotStore(':memory:');
    const collect = () => collectSubscriptionUsage(fakeDeps({ codexRead: async () => { throw new Error(JSON.stringify({ accountId })); } }));
    const src = new SubscriptionUsageSource(db.db, async () => first, () => NOW, 0);
    await src.get();
    const restarted = new SubscriptionUsageSource(db.db, collect, () => NOW);
    expect((await restarted.get()).tools[0]).toMatchObject({ status: 'UNKNOWN', fromCache: false, lastSuccessAt: null, limits: [] });
    db.shutdown();
  });

  it('keeps invalid and missing usage values unknown', async () => {
    const r = await collectSubscriptionUsage(fakeDeps({
      codexRead: async () => ({ rateLimits: { primary: { usedPercent: 102 }, secondary: {} } }),
      agyRead: async () => ({ command: { data: { groups: [{ buckets: [{ remaining_fraction: -0.1 }, {}] }] } } }),
    }));
    for (const tool of [r.tools[0]!, r.tools[2]!]) {
      expect(tool).toMatchObject({ status: 'UNKNOWN', error: 'USAGE_WINDOW_UNKNOWN', lastSuccessAt: null });
      expect(tool.limits).toHaveLength(2);
      for (const window of tool.limits) expect(window).toMatchObject({ usedPercent: null, remainingPercent: null, limitReached: null });
      expect(renderToolEmbed(tool, NOW).fields?.[0]?.value).toContain('UNKNOWN');
    }
  });

  it('expires reset windows even during the 30-second reuse interval', async () => {
    const store = new BotStore(':memory:');
    const reset = Date.parse('2026-12-09T04:15:00.000Z');
    let now = new Date(reset - 1);
    let calls = 0;
    const src = new SubscriptionUsageSource(store.db, () => {
      calls++;
      return collectSubscriptionUsage(fakeDeps({ tools: ['codex'], now: () => now }));
    }, () => now);
    expect((await src.get()).tools[0]?.limits[0]?.usedPercent).toBe(37);
    now = new Date(reset);
    const report = await src.get();
    expect(calls).toBe(1);
    expect(report.tools[0]?.limits[0]).toMatchObject({ expired: true, usedPercent: null, remainingPercent: null });
    expect(report.tools[0]?.limits[1]?.usedPercent).toBe(100);
    store.shutdown();
  });

  it('keeps synthetic secrets out of Discord, SQLite, CLI output and the CLI cache', async () => {
    const secret = 'sk-synthetic-secret-value';
    const snapshot = { limitId: secret, limitName: secret, normalModelSlug: secret, planType: secret, rateLimitReachedType: secret, primary: { usedPercent: 45 } };
    const agy = { status: 'SUCCESS', command: { data: { groups: [{
      name: secret, description: `Models within this group: ${secret}`,
      buckets: [{ id: secret, window: secret, remaining_fraction: 0.5 }],
    }] } } };
    const store = new BotStore(':memory:');
    const collect = () => collectSubscriptionUsage(fakeDeps({ tools: ['codex', 'agy'], codexRead: async () => ({ rateLimitsByLimitId: { [secret]: snapshot } }), agyRead: async () => agy }));
    const source = new SubscriptionUsageSource(store.db, collect, () => NOW);
    const report = await source.get();
    expect(report.tools[0]?.limits[0]).toMatchObject({ scope: 'UNKNOWN_MODEL', usedPercent: 45 });
    expect(report.tools[1]?.limits[0]).toMatchObject({ scope: 'UNKNOWN_GROUP', models: ['UNKNOWN_MODEL'] });
    expect(JSON.stringify(renderSubscriptionEmbeds(report, NOW))).not.toContain(secret);
    expect(String(store.db.prepare('SELECT report FROM ops_subscription_usage_cache').get()?.report)).not.toContain(secret);
    store.shutdown();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-'));
    const executable = path.join(dir, 'agy');
    const cache = path.join(dir, 'report.json');
    vi.stubEnv('USAGE_AGY_BIN', executable);
    try {
      for (const response of [agy, { status: secret }]) {
        // Seed the report from an older build to cover the separate CLI cache read path.
        fs.writeFileSync(cache, JSON.stringify({ ...report, tools: [{ ...report.tools[1], notes: [secret] }] }));
        fs.writeFileSync(executable, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.5.26; else printf '%s' '${JSON.stringify(response)}'; fi\n`, { mode: 0o755 });
        let out = '';
        let err = '';
        expect(await cliMain(['--tool', 'agy', '--cache', cache, '--no-cezar'], { write: (s: string) => ((out += s), true) } as never, { write: (s: string) => ((err += s), true) } as never)).toBe(0);
        expect(out + err + fs.readFileSync(cache, 'utf8')).not.toContain(secret);
        if (response.status !== 'SUCCESS') expect(parseReport(out)?.tools[0]).toMatchObject({ error: 'AGY_STATUS_UNKNOWN', status: 'UNKNOWN', limits: [], fromCache: false });
      }
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CLI prints the JSON report and writes the cache file (mode 600)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-'));
    const agy = path.join(dir, 'agy');
    fs.writeFileSync(agy, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.5.26; else cat ${JSON.stringify(path.join(FIX, 'agy-usage.json'))}; fi\n`, { mode: 0o755 });
    const cache = path.join(dir, 'c', 'usage.json');
    let out = '';
    const claude = path.join(dir, 'claude');
    fs.writeFileSync(claude, '#!/bin/sh\nprintf "2.1.337\\n"\n', { mode: 0o755 });
    vi.stubEnv('USAGE_AGY_BIN', agy);
    vi.stubEnv('USAGE_CLAUDE_BIN', claude);
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'synthetic-claude'));
    try {
      const code = await cliMain(['--tool', 'agy,claude', '--cache', cache, '--no-cezar', '--claude-state', path.join(dir, 'obs.json')], { write: (s: string) => ((out += s), true) } as never, { write: () => true } as never);
      expect(code).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    const report = usageReportSchema.parse(JSON.parse(out));
    expect(report.tools.map((t) => `${t.tool}:${t.status}:${t.cliVersion}`)).toEqual(['agy:OK:1.5.26', 'claude:N/A:2.1.337']);
    expect(fs.statSync(cache).mode & 0o777).toBe(0o600);
    expect(parseReport(fs.readFileSync(cache, 'utf8'))?.tools[0]?.status).toBe('OK');
    expect(await cliMain(['--tool', 'gemini'], { write: () => true } as never, { write: () => true } as never)).toBe(2);
  });
});

describe('/usage — subscription embeds', () => {
  it('progress bar and reset line (KST, time left, passed)', () => {
    expect(progressBar(0)).toBe('`░░░░░░░░░░`');
    expect(progressBar(37)).toBe('`████░░░░░░`');
    expect(progressBar(100)).toBe('`██████████`');
    expect(progressBar(null)).toBe('`··········`');
    expect(resetLine('2026-12-09T04:15:00.000Z', NOW)).toBe('초기화: 2026-12-09 13:15 KST · 5시간 45분 후');
    expect(resetLine('2026-12-08T20:00:00.000Z', NOW)).toBe('초기화: 2026-12-09 05:00 KST · 시각 지남 (재조회 필요)');
    expect(resetLine(null, NOW)).toBe('초기화: N/A');
  });

  it('renders every window with bar, used/remaining %, absolute N/A, KST reset and last fetch', async () => {
    const r = await collectSubscriptionUsage(fakeDeps());
    const [codex, claude, agy] = renderSubscriptionEmbeds(r, NOW);
    expect(codex!.title).toBe('Codex · 구독 사용 한도');
    expect(codex!.description).toContain('🔴 **OK**');
    expect(codex!.description).toContain('요금제: plus · 현재 사용 가능: 아니오 · CLI 9.9.9 · 출처: codex app-server · account/rateLimits/read (공식)');
    const five = codex!.fields!.find((f) => f.name === '5시간 · 계정 전체')!.value;
    expect(five).toBe('`████░░░░░░` 37%\n사용 37% · 잔여 63%\n사용량 / 한도: N/A\n초기화: 2026-12-09 13:15 KST · 5시간 45분 후');
    expect(codex!.fields!.find((f) => f.name === '주간 · 계정 전체')!.value).toContain('`██████████` 100% 🔴 한도 도달\n사용 100% · 잔여 0%');
    expect(codex!.fields!.find((f) => f.name === '주간 · 계정 전체')!.value).toContain('초기화: 2026-12-10 20:26 KST · 1일 12시간 후');
    expect(codex!.fields!.map((f) => f.name)).toContain('5시간 · GPT-Fast (gpt-fast)');
    expect(codex!.footer!.text).toBe('마지막 조회 2026-12-09 07:30 KST · 마지막 성공 조회 2026-12-09 07:30 KST');

    expect(claude!.description).toContain('⚪ **N/A**');
    expect(claude!.fields!.map((f) => `${f.name}=${f.value}`)).toEqual(expect.arrayContaining(['5시간 · N/A=제공되지 않음', '주간 · N/A=제공되지 않음']));
    expect(claude!.footer!.text).toContain('마지막 성공 조회 없음');

    const week = agy!.fields!.find((f) => f.name === '주간 · Gemini Models (Gemini 4 Hydrogen, Gemini 4 Helium)')!.value;
    expect(week).toBe('`████████░░` 75%\n사용 75% · 잔여 25%\n사용량 / 한도: N/A\n초기화: 2026-12-14 16:56 KST · 5일 9시간 후');
    expect(agy!.fields!.map((f) => f.name)).toContain('5시간 · N/A');
    const all = JSON.stringify([codex, claude, agy]);
    for (const s of SECRETS) expect(all).not.toContain(s);
  });

  it('UNKNOWN shows the failure without previous figures', async () => {
    const report = await collectSubscriptionUsage(fakeDeps({ codexRead: async () => Promise.reject(new QueryError('codex 실행 실패 (ENOENT)')) }));
    const embed = renderToolEmbed(report.tools[0]!, NOW);
    expect(embed.description).toContain('🟠 **UNKNOWN** · 조회 실패: codex 실행 실패 (ENOENT)');
    expect(embed.fields!.map((f) => `${f.name}=${f.value}`)).toEqual(['5시간 · N/A=조회 실패 (UNKNOWN)', '주간 · N/A=조회 실패 (UNKNOWN)']);
  });

  it('/usage keeps the Cezar embed first and appends one embed per tool; a collector failure does not break it', async () => {
    const w = opsWorld({ at: NOW.toISOString() });
    w.http.on('GET', '/providers/status', () => ({ providers: [] }));
    w.http.on('GET', '/workspace/runs-index', () => ({ runs: [] }));
    w.http.on('GET', `/workspace/managers/${MANAGER_ID}/messages?limit=20`, () => ({ messages: [], hasMore: false }));
    const inv = { name: 'usage', subcommand: null, userId: 'u', channelId: CHANNELS.usage, string: () => null, integer: () => null, boolean: () => null };
    const ok = createUsageFeature(w.ctx, { subscription: () => collectSubscriptionUsage(fakeDeps()) });
    const reply = await ok.onCommand!(inv);
    expect(reply.embeds!.map((e) => e.title)).toEqual(['에이전트 사용량 · 한도', 'Codex · 구독 사용 한도', 'Claude Code · 구독 사용 한도', 'Antigravity (agy) · 구독 사용 한도']);

    const w2 = opsWorld({ at: NOW.toISOString() });
    w2.http.on('GET', '/providers/status', () => ({ providers: [] }));
    w2.http.on('GET', '/workspace/runs-index', () => ({ runs: [] }));
    const broken = createUsageFeature(w2.ctx, { subscription: () => Promise.reject(new Error('boom')) });
    const r2 = await broken.onCommand!(inv);
    expect(r2.embeds!.map((e) => e.title)).toEqual(['에이전트 사용량 · 한도', '구독 사용 한도']);
    expect(r2.embeds![1]!.description).toContain('UNKNOWN');
    // /agents is unchanged.
    expect((await broken.onCommand!({ ...inv, name: 'agents' })).embeds).toHaveLength(1);
  });

  it('the source rate-limits queries, shares one in flight, and persists the cache across restarts', async () => {
    const store = new BotStore(':memory:');
    let t = NOW.getTime();
    let calls = 0;
    let fail = false;
    const collect = async () => {
      calls++;
      return collectSubscriptionUsage(fakeDeps({ now: () => new Date(t), ...(fail ? { codexRead: async () => Promise.reject(new QueryError('down')) } : {}) }));
    };
    const src = new SubscriptionUsageSource(store.db, collect, () => new Date(t), 30_000);
    const [a, b] = await Promise.all([src.get(), src.get()]);
    expect(a).toBe(b);
    expect(calls).toBe(1);
    await src.get();
    expect(calls).toBe(1);
    t += 31_000;
    fail = true;
    // A "restart": a new source on the same database starts from the persisted report.
    const again = new SubscriptionUsageSource(store.db, collect, () => new Date(t), 30_000);
    const row = store.db.prepare('SELECT report FROM ops_subscription_usage_cache WHERE id = 1').get();
    expect(parseReport(String(row?.report))?.generatedAt).toBe(NOW.toISOString());
    const r = await again.get();
    expect(calls).toBe(2);
    expect(r.tools[0]).toMatchObject({ status: 'UNKNOWN', fromCache: false, lastSuccessAt: null });
    store.shutdown();
  });

  it('fits the reply into the 6000-character embed budget without touching the Cezar embed', () => {
    const big = (n: number) => ({ title: 't', description: 'd', fields: Array.from({ length: 20 }, (_, i) => ({ name: `f${i}`, value: 'x'.repeat(n) })) });
    const first = { title: 'Cezar', description: 'y'.repeat(1000) };
    const out = fitEmbeds([first, big(200), big(200), big(200)]);
    expect(out[0]).toEqual(first);
    expect(out.reduce((n, e) => n + embedSize(e), 0)).toBeLessThanOrEqual(5900);
    expect(out.at(-1)!.description).toContain('일부 항목 생략');
    expect(fitEmbeds([first, { title: 'a' }])).toEqual([first, { title: 'a' }]);
  });
});

describe('usage-limits — child process hygiene', () => {
  it('passes the CLIs their login environment but none of the bot credentials', () => {
    const env = childEnv({ HOME: '/h', PATH: '/bin', CODEX_HOME: '/c', XDG_CONFIG_HOME: '/x', LC_ALL: 'C', DISCORD_BOT_TOKEN: 'secret', CEZAR_API_TOKEN: 's', GH_TOKEN: 's', GITHUB_TOKEN: 's', OPENAI_API_KEY: 's' });
    expect(Object.keys(env).sort()).toEqual(['CODEX_HOME', 'HOME', 'LC_ALL', 'PATH', 'XDG_CONFIG_HOME']);
  });

  it('ignores server-to-client requests that reuse a response id', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-'));
    const server = path.join(dir, 'req.mjs');
    fs.writeFileSync(
      server,
      `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
  if (m.id === 2) {
    process.stdout.write(JSON.stringify({ id: 2, method: 'item/tool/requestUserInput', params: {} }) + '\\n');
    process.stdout.write(JSON.stringify({ id: 2, result: { ok: true } }) + '\\n');
  }
});
`,
    );
    await expect(jsonRpcRead(process.execPath, [server], CODEX_METHOD, CODEX_ALLOWED, 10_000)).resolves.toEqual({ ok: true });
  });
});

