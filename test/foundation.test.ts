import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { BotStore } from '../src/db.js';
import { canUseComponent, type AccessPolicy } from '../src/discord/access.js';
import { toInteractionReply } from '../src/discord/bot.js';
import { allCommandDefinitions, helpText } from '../src/discord/commands.js';
import { assertDisjoint } from '../src/features/index.js';
import type { FeatureModule } from '../src/features/types.js';
import { silentLogger } from '../src/log.js';
import { Notifier } from '../src/notify/notifier.js';
import { splitMessage } from '../src/notify/split.js';
import { FakeSink } from './helpers.js';

const T0 = new Date('2026-12-07T00:00:00.000Z');

function notifier(store = new BotStore(':memory:'), sink = new FakeSink(), clock = { t: T0.getTime() }, maxPerMinute = 20) {
  const n = new Notifier({ store, sink, logger: silentLogger, maxPerMinute, now: () => new Date(clock.t) });
  return { n, store, sink, clock };
}

describe('Notifier — message de-duplication', () => {
  it('delivers a key once, however often it is posted (duplicate SSE frames, reconcile replays)', async () => {
    const { n, sink } = notifier();
    expect((await n.post({ channelId: 'c1', key: 'run:1:done', text: 'done' })).status).toBe('sent');
    expect((await n.post({ channelId: 'c1', key: 'run:1:done', text: 'done' })).status).toBe('duplicate');
    expect((await n.post({ channelId: 'c1', key: 'run:1:done', text: 'done again' })).status).toBe('duplicate');
    expect(sink.sent).toHaveLength(1);
    expect(n.get('run:1:done')?.suppressed).toBe(2);
  });

  it('survives a restart: a second process on the same database does not re-post', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-'));
    const file = path.join(dir, 'bot.db');
    const sink = new FakeSink();
    const a = notifier(new BotStore(file), sink);
    await a.n.post({ channelId: 'c1', key: 'k', text: 'x' });
    a.store.shutdown();
    const b = notifier(new BotStore(file), sink);
    expect((await b.n.post({ channelId: 'c1', key: 'k', text: 'x' })).status).toBe('duplicate');
    expect(sink.sent).toHaveLength(1);
    b.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('re-alerts the same key only after its cooldown (repeated errors are throttled)', async () => {
    const { n, sink, clock } = notifier();
    const cooldownMs = 60 * 60_000;
    await n.post({ channelId: 'err', key: 'cezar-down', text: 'down', cooldownMs });
    clock.t += 30 * 60_000;
    expect((await n.post({ channelId: 'err', key: 'cezar-down', text: 'down', cooldownMs })).status).toBe('duplicate');
    clock.t += 31 * 60_000;
    expect((await n.post({ channelId: 'err', key: 'cezar-down', text: 'down', cooldownMs })).status).toBe('sent');
    expect(sink.sent).toHaveLength(2);
  });

  it('releases a failed send so the next occurrence retries it', async () => {
    const { n, sink } = notifier();
    sink.failSends = 1;
    expect((await n.post({ channelId: 'c1', key: 'k', text: 'x' })).status).toBe('failed');
    expect(n.has('k')).toBe(false);
    expect((await n.post({ channelId: 'c1', key: 'k', text: 'x' })).status).toBe('sent');
    expect(sink.sent).toHaveLength(1);
  });

  it('treats a send interrupted by a crash as possibly delivered (at most once)', async () => {
    const { n, store, sink } = notifier();
    // A reservation left in `sending` by a dead process.
    store.db
      .prepare("INSERT INTO notifications (dedup_key, channel_id, state, owner, first_at, updated_at) VALUES ('k', 'c1', 'sending', 'dead', ?, ?)")
      .run(T0.toISOString(), T0.toISOString());
    expect((await n.post({ channelId: 'c1', key: 'k', text: 'x' })).status).toBe('duplicate');
    expect(sink.sent).toHaveLength(0);
  });

  it('drops floods per channel and lets the dropped key through later', async () => {
    const { n, sink, clock } = notifier(undefined, undefined, undefined, 2);
    await n.post({ channelId: 'c1', key: 'a', text: 'a' });
    await n.post({ channelId: 'c1', key: 'b', text: 'b' });
    expect((await n.post({ channelId: 'c1', key: 'c', text: 'c' })).status).toBe('rate-limited');
    expect((await n.post({ channelId: 'c2', key: 'd', text: 'd' })).status).toBe('sent');
    clock.t += 61_000;
    expect((await n.post({ channelId: 'c1', key: 'c', text: 'c' })).status).toBe('sent');
    expect(sink.sent.map((s) => s.message.content)).toEqual(['a', 'b', 'd', 'c']);
  });

  it('skips unconfigured channels and splits long text into several messages', async () => {
    const { n, sink } = notifier();
    expect((await n.post({ channelId: undefined, key: 'k', text: 'x' })).status).toBe('no-channel');
    const long = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    const r = await n.post({ channelId: 'c1', key: 'long', text: long });
    expect(r.messageIds.length).toBeGreaterThan(1);
    for (const s of sink.sent) expect((s.message.content ?? '').length).toBeLessThanOrEqual(2000);
    expect(await n.edit('long', { content: 'edited' })).toBe(true);
    expect(sink.edits[0]?.messageId).toBe(r.messageIds[0]);
    expect(await n.edit('missing', { content: 'x' })).toBe(false);
  });

  it('masks secrets and neutralises mass mentions in posted text', async () => {
    const { n, sink } = notifier();
    await n.post({ channelId: 'c1', key: 'k', text: '@everyone token ghp_abcdefghijklmnopqrstuvwxyz0123456789' });
    const c = sink.sent[0]?.message.content ?? '';
    expect(c).not.toContain('@everyone');
    expect(c).not.toContain('ghp_');
  });
});

describe('splitMessage', () => {
  it('keeps short text whole and cuts long text at line boundaries within the limit', () => {
    expect(splitMessage('hello')).toEqual(['hello']);
    const text = Array.from({ length: 100 }, (_, i) => `paragraph ${i}`).join('\n\n');
    const parts = splitMessage(text, 200);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(200);
    expect(parts.join('\n\n').replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
  });

  it('closes and reopens a code fence cut across chunks', () => {
    const code = '```ts\n' + Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n```';
    const parts = splitMessage(code, 300);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect((p.match(/```/g) ?? []).length % 2).toBe(0);
    expect(parts[1]?.startsWith('```ts\n')).toBe(true);
  });
});

const policy: AccessPolicy = {
  guildId: 'g',
  ownerId: 'owner',
  commandChannelIds: new Set(['manager', 'questions']),
  approvalsChannelId: 'approvals',
};
const actor = (over: Partial<{ userId: string; isBot: boolean; guildId: string | null; channelId: string | null }> = {}) => ({
  userId: 'owner',
  isBot: false,
  guildId: 'g',
  channelId: 'questions',
  ...over,
});

describe('component access control (re-checked on every press)', () => {
  it('allows the owner in the module channel on a message of that channel', () => {
    expect(canUseComponent(actor(), policy, 'questions', 'questions').ok).toBe(true);
  });
  it.each([
    ['another user', actor({ userId: 'intruder' }), 'questions', 'questions'],
    ['a bot', actor({ isBot: true }), 'questions', 'questions'],
    ['another guild', actor({ guildId: 'other' }), 'questions', 'questions'],
    ['an unregistered channel', actor({ channelId: 'random' }), 'random', undefined],
    ['a message of another channel', actor(), 'manager', undefined],
    ['the wrong module channel', actor({ channelId: 'manager' }), 'manager', 'questions'],
    ['a module whose channel is not configured', actor(), 'questions', null],
  ] as const)('refuses %s', (_label, a, messageChannel, required) => {
    expect(canUseComponent(a, policy, messageChannel, required).ok).toBe(false);
  });
});

const mod = (name: string, cmds: string[], prefixes: string[], help: string[] = []): FeatureModule => ({
  name,
  commands: cmds.map((c) => ({ name: c, description: c })),
  help,
  componentPrefixes: prefixes,
  create: () => ({}),
});

describe('feature registry', () => {
  it('rejects duplicate commands and overlapping custom-id prefixes', () => {
    const reserved = { commands: ['help', 'status', 'approvals'], prefixes: ['appr:'] };
    expect(() => assertDisjoint([mod('a', ['tasks'], ['t:'])], reserved)).not.toThrow();
    expect(() => assertDisjoint([mod('a', ['status'], [])], reserved)).toThrow(/status/);
    expect(() => assertDisjoint([mod('a', ['x'], ['t:']), mod('b', ['y'], ['t:v1:'])], reserved)).toThrow(/prefix/);
    expect(() => assertDisjoint([mod('a', ['x'], ['appr:v2:'])], reserved)).toThrow(/prefix/);
  });

  it('registers module commands and lists only unimplemented roadmap commands as 준비 중', () => {
    const modules = [mod('tasks', ['tasks', 'task'], [], ['• `/tasks` — 태스크 목록'])];
    expect(allCommandDefinitions(modules).map((c) => c.name)).toEqual(['help', 'status', 'approvals', 'tasks', 'task']);
    const help = helpText(modules);
    expect(help).toContain('• `/tasks` — 태스크 목록');
    expect(help).toContain('`/manager`');
    expect(help.split('준비 중')[1]).not.toContain('`/approvals`');
    expect(help).not.toContain('`/tasks` `');
    expect(helpText([mod('all', ['manager', 'approvals', 'questions', 'projects', 'tasks', 'task', 'agents', 'usage', 'server', 'report', 'stop', 'resume'], [])])).not.toContain('준비 중');
  });

  it('sanitises interaction replies and never allows mentions', () => {
    const r = toInteractionReply({ content: '@here hi' });
    expect(r.content).not.toContain('@here');
    expect(r.allowedMentions).toEqual({ parse: [] });
    expect(toInteractionReply({}).content.length).toBeGreaterThan(0);
  });
});

describe('feature configuration', () => {
  const base = {
    DISCORD_BOT_TOKEN: 'x'.repeat(40),
    DISCORD_APPLICATION_ID: '100000000000000001',
    DISCORD_GUILD_ID: '100000000000000002',
    DISCORD_OWNER_ID: '100000000000000003',
    DISCORD_APPROVALS_CHANNEL_ID: '100000000000000004',
    DISCORD_TASKS_CHANNEL_ID: '100000000000000006',
    CEZAR_API_URL: 'http://127.0.0.1:4321',
  };

  it('defaults: task notifications off (webhook overlap), report 22:00 Asia/Seoul', () => {
    const c = loadConfig(base);
    expect(c.features.taskNotifications).toBe(false);
    expect(c.features.dailyReport).toEqual({ time: '22:00', timeZone: 'Asia/Seoul' });
    expect(c.discord.channels.tasks).toBe('100000000000000006');
    expect(c.discord.channels.server).toBeUndefined();
  });

  it('accepts overrides and rejects a malformed report time or zone without echoing it', () => {
    const c = loadConfig({ ...base, BOT_TASK_NOTIFICATIONS: 'on', BOT_DAILY_REPORT_TIME: '07:30', BOT_DAILY_REPORT_TZ: 'UTC', BOT_SERVER_DISK_PCT: '80' });
    expect(c.features.taskNotifications).toBe(true);
    expect(c.features.dailyReport).toEqual({ time: '07:30', timeZone: 'UTC' });
    expect(c.features.server.diskPct).toBe(80);
    expect(() => loadConfig({ ...base, BOT_DAILY_REPORT_TIME: '25:99' })).toThrow(/BOT_DAILY_REPORT_TIME/);
    expect(() => loadConfig({ ...base, BOT_DAILY_REPORT_TZ: 'Mars/Base' })).toThrow(/BOT_DAILY_REPORT_TZ/);
  });
});

describe('/approvals', () => {
  it('lists pending merge cards from Cezar with their Discord card link and flags other action types for the web', async () => {
    const { FakeCezar, MANAGER_ID, card } = await import('./helpers.js');
    const { approvalsText } = await import('../src/discord/commands.js');
    const cezar = new FakeCezar();
    const pending = cezar.add(card({ at: '2026-12-06T23:00:00.000Z' }));
    cezar.add(card({ status: 'done' }));
    const old = cezar.add(card({ at: '2026-12-01T00:00:00.000Z', action: { number: 9, title: 'old' } }));
    const store = new BotStore(':memory:');
    store.upsertCard(MANAGER_ID, pending, T0.toISOString());
    store.setDiscordMessage({ managerId: MANAGER_ID, actionId: pending.id }, '100000000000000010', '100000000000000099', T0.toISOString());
    cezar.managers = [{ id: MANAGER_ID, name: 'EM', pendingActions: 0, pendingQuestions: 0 }];
    const listManagers = cezar.listManagers.bind(cezar);
    cezar.listManagers = async () => (await listManagers()).map((m) => ({ ...m, pendingActions: (m.pendingActions ?? 0) + 1 }));
    const text = await approvalsText({ cezar, store, managerId: MANAGER_ID, guildId: 'g1', maxAgeMs: 72 * 3_600_000, now: () => T0 });
    expect(text).toContain('PR 병합 2건');
    expect(text).toContain('https://discord.com/channels/g1/100000000000000010/100000000000000099');
    expect(text).toContain('만료');
    expect(text).toContain(`#${old.action.number}`);
    expect(text).toContain('그 밖의 승인 요청 1건');
    cezar.down = true;
    expect(await approvalsText({ cezar, store, managerId: MANAGER_ID, guildId: 'g1', maxAgeMs: 1 })).toContain('조회하지 못했습니다');
  });
});
