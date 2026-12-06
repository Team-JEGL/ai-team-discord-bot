import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { redact } from './log.js';

/** Discord snowflake: 17–20 decimal digits. */
const snowflake = z.string().trim().regex(/^\d{17,20}$/, 'must be a Discord snowflake (17-20 digits)');

/** The Cezar API must be reached on the loopback interface only (no tunnel, no public port). */
const loopbackHttpUrl = z
  .string()
  .trim()
  .url()
  .refine((value) => {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  }, 'must point at a loopback host (127.0.0.0/8, ::1 or localhost)');

/** A link that is safe to publish in Discord: https, no credentials, no query or fragment. */
export function isSafePublicLink(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    // No percent escapes at all: an encoded secret would pass a raw-text mask and be recoverable by decoding.
    if (value.includes('%') || url.href.includes('%')) return false;
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.search === '' && url.hash === '' && redact(value) === value && redact(url.href) === url.href;
  } catch {
    return false;
  }
}

const httpsUrl = z
  .string()
  .trim()
  .url()
  .refine(isSafePublicLink, 'must be an https URL without credentials, query or fragment');

const positiveInt = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const optionalSnowflake = z.preprocess((v) => (v === '' ? undefined : v), snowflake.optional());
const optionalString = z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().min(1).optional());

const envSchema = z.object({
  DISCORD_BOT_TOKEN: z.string().trim().min(20, 'is missing or too short'),
  DISCORD_APPLICATION_ID: snowflake,
  DISCORD_GUILD_ID: snowflake,
  DISCORD_OWNER_ID: snowflake,
  DISCORD_APPROVALS_CHANNEL_ID: snowflake,
  DISCORD_MANAGER_CHANNEL_ID: optionalSnowflake,
  DISCORD_QUESTIONS_CHANNEL_ID: optionalSnowflake,
  DISCORD_TASKS_CHANNEL_ID: optionalSnowflake,
  DISCORD_COMPLETED_CHANNEL_ID: optionalSnowflake,
  DISCORD_ERRORS_CHANNEL_ID: optionalSnowflake,
  DISCORD_SERVER_CHANNEL_ID: optionalSnowflake,
  DISCORD_USAGE_CHANNEL_ID: optionalSnowflake,
  DISCORD_DAILY_REPORT_CHANNEL_ID: optionalSnowflake,
  CEZAR_API_URL: loopbackHttpUrl,
  CEZAR_PUBLIC_URL: z.preprocess((v) => (v === '' ? undefined : v), httpsUrl.optional()),
  /** Optional: the existing manager's id. When absent the bot requires exactly one manager. */
  CEZAR_MANAGER_ID: optionalString,
  BOT_DB_PATH: optionalString,
  BOT_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Low-frequency re-check of the web state while the SSE stream is up. */
  BOT_RECONCILE_INTERVAL_SECONDS: positiveInt(120, 15, 3600),
  /** A card older than this is not decided from Discord; the user is sent to the web. */
  BOT_APPROVAL_MAX_AGE_HOURS: positiveInt(72, 1, 24 * 30),
  /** Pages of manager history read per reconcile to find decided cards (100 messages a page). */
  BOT_HISTORY_PAGES: positiveInt(5, 1, 50),
  CEZAR_TIMEOUT_MS: positiveInt(15_000, 1_000, 600_000),
  /** The decision call performs the merge before answering, so it gets a longer budget. */
  CEZAR_DECISION_TIMEOUT_MS: positiveInt(180_000, 5_000, 900_000),
});

export interface BotConfig {
  discord: {
    token: string;
    applicationId: string;
    guildId: string;
    ownerId: string;
    approvalsChannelId: string;
    /** Every configured channel; slash commands are accepted only in these. */
    channelIds: ReadonlySet<string>;
  };
  cezar: {
    apiUrl: string;
    publicUrl: string | undefined;
    managerId: string | undefined;
    timeoutMs: number;
    decisionTimeoutMs: number;
  };
  dbPath: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  reconcileIntervalMs: number;
  approvalMaxAgeMs: number;
  historyPages: number;
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim() !== '' ? env.XDG_STATE_HOME : path.join(os.homedir(), '.local', 'state');
  return path.join(stateHome, 'ai-team-discord-bot', 'bot.db');
}

/**
 * Validate the environment. Error messages name the variable and the rule only —
 * never the offending value, so a misplaced token cannot leak into the journal.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
  }
  const e = parsed.data;
  const channelIds = new Set<string>(
    [
      e.DISCORD_APPROVALS_CHANNEL_ID,
      e.DISCORD_MANAGER_CHANNEL_ID,
      e.DISCORD_QUESTIONS_CHANNEL_ID,
      e.DISCORD_TASKS_CHANNEL_ID,
      e.DISCORD_COMPLETED_CHANNEL_ID,
      e.DISCORD_ERRORS_CHANNEL_ID,
      e.DISCORD_SERVER_CHANNEL_ID,
      e.DISCORD_USAGE_CHANNEL_ID,
      e.DISCORD_DAILY_REPORT_CHANNEL_ID,
    ].filter((id): id is string => id !== undefined),
  );
  return {
    discord: {
      token: e.DISCORD_BOT_TOKEN,
      applicationId: e.DISCORD_APPLICATION_ID,
      guildId: e.DISCORD_GUILD_ID,
      ownerId: e.DISCORD_OWNER_ID,
      approvalsChannelId: e.DISCORD_APPROVALS_CHANNEL_ID,
      channelIds,
    },
    cezar: {
      apiUrl: e.CEZAR_API_URL.replace(/\/+$/, ''),
      publicUrl: e.CEZAR_PUBLIC_URL?.replace(/\/+$/, ''),
      managerId: e.CEZAR_MANAGER_ID,
      timeoutMs: e.CEZAR_TIMEOUT_MS,
      decisionTimeoutMs: e.CEZAR_DECISION_TIMEOUT_MS,
    },
    dbPath: e.BOT_DB_PATH ?? defaultDbPath(env),
    logLevel: e.BOT_LOG_LEVEL,
    reconcileIntervalMs: e.BOT_RECONCILE_INTERVAL_SECONDS * 1000,
    approvalMaxAgeMs: e.BOT_APPROVAL_MAX_AGE_HOURS * 3_600_000,
    historyPages: e.BOT_HISTORY_PAGES,
  };
}
