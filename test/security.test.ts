import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { approvalCustomId, canDecide, canRunCommand, parseApprovalCustomId, type AccessPolicy } from '../src/discord/access.js';
import { createLogger, redact, registerSecret } from '../src/log.js';
import { neutralize } from '../src/discord/render.js';

const FAKE_TOKEN = ['MTAxMjM0NTY3ODkwMTIzNDU2Nw', 'GabCdE', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');

const env = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  DISCORD_BOT_TOKEN: FAKE_TOKEN,
  DISCORD_APPLICATION_ID: '100000000000000001',
  DISCORD_GUILD_ID: '100000000000000002',
  DISCORD_OWNER_ID: '100000000000000003',
  DISCORD_APPROVALS_CHANNEL_ID: '100000000000000004',
  DISCORD_MANAGER_CHANNEL_ID: '100000000000000005',
  CEZAR_API_URL: 'http://127.0.0.1:4321',
  CEZAR_PUBLIC_URL: 'https://cezar.example.test',
  ...over,
});

describe('configuration', () => {
  it('loads a valid environment with defaults', () => {
    const c = loadConfig(env({ HOME: '/home/u', XDG_STATE_HOME: '' }));
    expect(c.discord.channelIds.has('100000000000000004')).toBe(true);
    expect(c.discord.channelIds.has('100000000000000005')).toBe(true);
    expect(c.cezar.apiUrl).toBe('http://127.0.0.1:4321');
    expect(c.reconcileIntervalMs).toBe(120_000);
    expect(c.approvalMaxAgeMs).toBe(72 * 3_600_000);
    expect(c.dbPath.endsWith('ai-team-discord-bot/bot.db')).toBe(true);
  });

  it.each(['http://192.168.0.10:4321', 'https://ai.example.com', 'http://127.0.0.1.evil.com:4321', 'ftp://127.0.0.1'])('refuses a non-loopback Cezar API URL %s', (url) => {
    expect(() => loadConfig(env({ CEZAR_API_URL: url }))).toThrow(ConfigError);
  });

  it('accepts ::1 and localhost', () => {
    expect(loadConfig(env({ CEZAR_API_URL: 'http://[::1]:4321' })).cezar.apiUrl).toBe('http://[::1]:4321');
    expect(loadConfig(env({ CEZAR_API_URL: 'http://localhost:4321/' })).cezar.apiUrl).toBe('http://localhost:4321');
  });

  it('names missing variables without echoing any value', () => {
    try {
      loadConfig(env({ DISCORD_OWNER_ID: 'not-a-snowflake', DISCORD_GUILD_ID: undefined }));
      expect.unreachable();
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('DISCORD_OWNER_ID');
      expect(msg).toContain('DISCORD_GUILD_ID');
      expect(msg).not.toContain('not-a-snowflake');
      expect(msg).not.toContain(FAKE_TOKEN);
    }
  });

  it('requires https for the public Cezar URL', () => {
    expect(() => loadConfig(env({ CEZAR_PUBLIC_URL: 'http://cezar.example.test' }))).toThrow(ConfigError);
  });
});

describe('secret masking', () => {
  it('masks Discord and GitHub tokens and registered secrets in log lines', () => {
    const lines: string[] = [];
    registerSecret('super-secret-value-123');
    const log = createLogger('debug', {}, (l) => lines.push(l));
    log.info(`token ${FAKE_TOKEN}`, { auth: 'Bearer abcdefghijklmnopqrstuvwxyz', gh: 'ghp_' + 'x'.repeat(36), other: 'super-secret-value-123' });
    const out = lines.join('\n');
    expect(out).not.toContain(FAKE_TOKEN);
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(out).not.toContain('ghp_');
    expect(out).not.toContain('super-secret-value-123');
    expect(redact('Bot ' + 'y'.repeat(30))).toBe('Bot [REDACTED]');
  });

  it('masks escaped secrets in messages, nested values, keys and errors before JSON encoding', () => {
    const secret = 'synthetic' + String.fromCharCode(34, 92, 10) + 'secret';
    registerSecret(secret);
    const lines: string[] = [];
    const log = createLogger('info', {}, (line) => lines.push(line)).child({ nested: [{ [secret]: secret }] });
    log.error(`failure: ${secret}`, { detail: { err: new Error(secret), values: [secret] } });
    expect(JSON.parse(lines[0]!)).toMatchObject({
      msg: 'failure: [REDACTED]',
      nested: [{ '[REDACTED]': '[REDACTED]' }],
      detail: { err: { name: 'Error', message: '[REDACTED]' }, values: ['[REDACTED]'] },
    });
  });

  it('serialises errors as name and message only', () => {
    const lines: string[] = [];
    createLogger('info', {}, (l) => lines.push(l)).error('x', { err: new Error('boom') });
    expect(JSON.parse(lines[0]!).err).toEqual({ name: 'Error', message: 'boom' });
  });

  it('neutralises mass mentions in manager-written text', () => {
    expect(neutralize('hi @everyone and @here <@&123> <@456>')).not.toMatch(/@everyone|@here|<@&?\d+>/);
  });
});

describe('access control', () => {
  const policy: AccessPolicy = { guildId: 'G', ownerId: 'OWNER', commandChannelIds: new Set(['APPROVALS', 'MANAGER']), approvalsChannelId: 'APPROVALS' };
  const owner = { userId: 'OWNER', isBot: false, guildId: 'G', channelId: 'APPROVALS' };

  it('allows the owner in a registered channel', () => {
    expect(canRunCommand(owner, policy).ok).toBe(true);
    expect(canDecide(owner, policy, 'APPROVALS').ok).toBe(true);
  });

  it.each([
    ['another user', { ...owner, userId: 'SOMEONE' }],
    ['a bot', { ...owner, isBot: true }],
    ['a bot impersonating the owner id', { ...owner, isBot: true, userId: 'OWNER' }],
    ['another guild', { ...owner, guildId: 'OTHER' }],
    ['a DM', { ...owner, guildId: null, channelId: null }],
    ['an unregistered channel', { ...owner, channelId: 'RANDOM' }],
  ])('blocks %s', (_n, actor) => {
    expect(canRunCommand(actor, policy).ok).toBe(false);
    expect(canDecide(actor, policy, 'APPROVALS').ok).toBe(false);
  });

  it('allows decisions only on cards in the approvals channel', () => {
    expect(canDecide({ ...owner, channelId: 'MANAGER' }, policy, 'MANAGER').ok).toBe(false);
    expect(canDecide(owner, policy, 'MANAGER').ok).toBe(false);
  });

  it('round-trips custom ids and rejects forged ones', () => {
    const id = approvalCustomId('approve', '7f0c3a52-1111-4222-8333-944455556666');
    expect(parseApprovalCustomId(id)).toEqual({ op: 'approve', actionId: '7f0c3a52-1111-4222-8333-944455556666' });
    expect(parseApprovalCustomId('appr:v1:merge:abc')).toBeUndefined();
    expect(parseApprovalCustomId('appr:v1:approve:../x')).toBeUndefined();
    expect(parseApprovalCustomId('other:approve:abc')).toBeUndefined();
  });
});
