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
const executable = (fallback: string) =>
  z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .trim()
      .regex(/^(?:[A-Za-z0-9._-]+|\/[^\0\s]+)$/, 'must be a command name or an absolute path')
      .default(fallback),
  );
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
  /**
   * Task lifecycle notifications (#tasks / #completed / #errors). Off by default: the existing
   * Cezar Discord webhook (preset `all`) already sends task events, and both on at once would
   * double every notification. Turn this on together with narrowing/disabling that webhook.
   */
  BOT_TASK_NOTIFICATIONS: z.enum(['on', 'off']).default('off'),
  /** Mirror the existing manager conversation (web + Discord) into #manager. */
  BOT_MANAGER_MIRROR: z.enum(['on', 'off']).default('on'),
  /** Daily report time `HH:MM` in `BOT_DAILY_REPORT_TZ`. */
  BOT_DAILY_REPORT_TIME: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24h)')
    .default('22:00'),
  BOT_DAILY_REPORT_TZ: z
    .string()
    .trim()
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'must be an IANA time zone')
    .default('Asia/Seoul'),
  BOT_SERVER_CHECK_INTERVAL_SECONDS: positiveInt(300, 30, 86_400),
  BOT_SERVER_CPU_PCT: positiveInt(90, 1, 100),
  BOT_SERVER_MEM_PCT: positiveInt(90, 1, 100),
  BOT_SERVER_SWAP_PCT: positiveInt(80, 1, 100),
  BOT_SERVER_DISK_PCT: positiveInt(90, 1, 100),
  BOT_SERVER_TEMP_C: positiveInt(85, 30, 120),
  BOT_USAGE_CHECK_INTERVAL_SECONDS: positiveInt(600, 60, 86_400),
  /** `/usage` subscription limits read from the Codex / agy CLIs (read-only, no model request). */
  BOT_SUBSCRIPTION_USAGE: z.enum(['on', 'off']).default('on'),
  /** Executables for the subscription query: a bare command name (looked up on PATH) or an absolute path. */
  BOT_USAGE_CODEX_BIN: executable('codex'),
  BOT_USAGE_AGY_BIN: executable('agy'),
  BOT_USAGE_CLAUDE_BIN: executable('claude'),
  BOT_USAGE_QUERY_TIMEOUT_SECONDS: positiveInt(30, 5, 120),
  /** Shared Claude Code observation file (status-line wrapper + Cezar task records). */
  BOT_USAGE_CLAUDE_STATE_FILE: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().regex(/^\/[^\0]+$/, 'must be an absolute path').optional()),
  /** Claude Code config directory of the account Cezar runs Claude with (default `~/.claude`). */
  BOT_USAGE_CLAUDE_CONFIG_DIR: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().regex(/^\/[^\0]+$/, 'must be an absolute path').optional()),
  /** The same alert (same dedup key) is not re-sent within this window. */
  BOT_ALERT_COOLDOWN_MINUTES: positiveInt(60, 1, 24 * 60),
  /** Per-channel ceiling on bot-initiated messages; excess notifications are dropped and logged. */
  BOT_CHANNEL_MAX_PER_MINUTE: positiveInt(20, 1, 120),
});

/** The nine AI Team channels. Only `approvals` is mandatory; a missing channel disables its feed. */
export type ChannelKey = 'manager' | 'approvals' | 'questions' | 'tasks' | 'completed' | 'errors' | 'server' | 'usage' | 'dailyReport';

export interface BotConfig {
  discord: {
    token: string;
    applicationId: string;
    guildId: string;
    ownerId: string;
    approvalsChannelId: string;
    /** Every configured channel; slash commands are accepted only in these. */
    channelIds: ReadonlySet<string>;
    /** Channel id per role (`undefined` = not configured). */
    channels: Readonly<Record<ChannelKey, string | undefined>>;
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
  features: FeatureConfig;
}

export interface FeatureConfig {
  taskNotifications: boolean;
  managerMirror: boolean;
  dailyReport: { time: string; timeZone: string };
  server: { intervalMs: number; cpuPct: number; memPct: number; swapPct: number; diskPct: number; tempC: number };
  usageIntervalMs: number;
  /** Subscription usage limits shown by `/usage` (see src/usage-limits). */
  subscriptionUsage: {
    enabled: boolean;
    codexBin: string;
    agyBin: string;
    claudeBin: string;
    timeoutMs: number;
    claudeStateFile?: string | undefined;
    claudeConfigDir?: string | undefined;
  };
  alertCooldownMs: number;
  channelMaxPerMinute: number;
}

/** Defaults for every feature knob — what `loadConfig` yields for an environment that sets none. */
export const DEFAULT_FEATURE_CONFIG: FeatureConfig = {
  taskNotifications: false,
  managerMirror: true,
  dailyReport: { time: '22:00', timeZone: 'Asia/Seoul' },
  server: { intervalMs: 300_000, cpuPct: 90, memPct: 90, swapPct: 80, diskPct: 90, tempC: 85 },
  usageIntervalMs: 600_000,
  subscriptionUsage: { enabled: true, codexBin: 'codex', agyBin: 'agy', claudeBin: 'claude', timeoutMs: 30_000 },
  alertCooldownMs: 3_600_000,
  channelMaxPerMinute: 20,
};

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
      channels: {
        manager: e.DISCORD_MANAGER_CHANNEL_ID,
        approvals: e.DISCORD_APPROVALS_CHANNEL_ID,
        questions: e.DISCORD_QUESTIONS_CHANNEL_ID,
        tasks: e.DISCORD_TASKS_CHANNEL_ID,
        completed: e.DISCORD_COMPLETED_CHANNEL_ID,
        errors: e.DISCORD_ERRORS_CHANNEL_ID,
        server: e.DISCORD_SERVER_CHANNEL_ID,
        usage: e.DISCORD_USAGE_CHANNEL_ID,
        dailyReport: e.DISCORD_DAILY_REPORT_CHANNEL_ID,
      },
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
    features: {
      taskNotifications: e.BOT_TASK_NOTIFICATIONS === 'on',
      managerMirror: e.BOT_MANAGER_MIRROR === 'on',
      dailyReport: { time: e.BOT_DAILY_REPORT_TIME, timeZone: e.BOT_DAILY_REPORT_TZ },
      server: {
        intervalMs: e.BOT_SERVER_CHECK_INTERVAL_SECONDS * 1000,
        cpuPct: e.BOT_SERVER_CPU_PCT,
        memPct: e.BOT_SERVER_MEM_PCT,
        swapPct: e.BOT_SERVER_SWAP_PCT,
        diskPct: e.BOT_SERVER_DISK_PCT,
        tempC: e.BOT_SERVER_TEMP_C,
      },
      usageIntervalMs: e.BOT_USAGE_CHECK_INTERVAL_SECONDS * 1000,
      subscriptionUsage: {
        enabled: e.BOT_SUBSCRIPTION_USAGE === 'on',
        codexBin: e.BOT_USAGE_CODEX_BIN,
        agyBin: e.BOT_USAGE_AGY_BIN,
        claudeBin: e.BOT_USAGE_CLAUDE_BIN,
        timeoutMs: e.BOT_USAGE_QUERY_TIMEOUT_SECONDS * 1000,
        claudeStateFile: e.BOT_USAGE_CLAUDE_STATE_FILE,
        claudeConfigDir: e.BOT_USAGE_CLAUDE_CONFIG_DIR,
      },
      alertCooldownMs: e.BOT_ALERT_COOLDOWN_MINUTES * 60_000,
      channelMaxPerMinute: e.BOT_CHANNEL_MAX_PER_MINUTE,
    },
  };
}
