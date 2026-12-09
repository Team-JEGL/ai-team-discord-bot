/**
 * The shared local record of Claude Code rate-limit observations.
 *
 * Two writers feed one JSON file, each into its own slot:
 * - `statusline` — the Claude Code status-line wrapper (interactive sessions), from the
 *   documented `rate_limits.{five_hour,seven_day}.{used_percentage,resets_at}` fields;
 * - `cezar-run` — the `liveUsage.limits` Cezar records on Claude runs (headless tasks;
 *   Cezar takes it from Claude Code's stream-json `rate_limit_event`).
 *
 * Writes take an exclusive lock file (`<file>.lock`, O_EXCL, stale after 10 s) and
 * replace the file atomically (temp file + rename), so concurrent sessions and the bot
 * never see or produce a torn file. A slot is only replaced by a newer observation.
 * Stores numbers, ISO times, the source, a directory-derived key and, for Cezar
 * observations, the verified profile ID. Session IDs, transcripts and credentials are omitted.
 *
 * Account key: a short SHA-256 of the Claude Code configuration directory the
 * numbers belong to (`CLAUDE_CONFIG_DIR`, default `~/.claude`) — one login per
 * directory. Observations are only compared within one account key and one
 * window kind (`five_hour` / `seven_day`). Plain Node (no zod): the status-line wrapper
 * loads this on every refresh and must stay fast.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLAUDE_STORE_VERSION = 1 as const;
export type ObservationSource = 'statusline' | 'cezar-run';
export const OBSERVATION_SOURCES: readonly ObservationSource[] = ['statusline', 'cezar-run'];
export type ClaudeWindowKey = 'five_hour' | 'seven_day';

export interface ObservedWindow {
  /** 0..100 */
  usedPercent: number;
  /** ISO-8601 UTC, or null when the source gave none. */
  resetsAt: string | null;
}

export interface ClaudeObservation {
  source: ObservationSource;
  /** See `claudeAccountKey`. */
  accountKey: string;
  /** Explicitly configured Cezar profile verified against the executed steps. */
  cezarProfile?: string;
  /** When the source saw these numbers (ISO). */
  observedAt: string;
  windows: Partial<Record<ClaudeWindowKey, ObservedWindow>>;
}

export interface ClaudeStoreFile {
  schemaVersion: typeof CLAUDE_STORE_VERSION;
  updatedAt: string;
  /** Keyed `<source>|<accountKey>`: one latest observation per source and account. */
  observations: Record<string, ClaudeObservation>;
}

/** The account key of a Claude Code configuration directory (`CLAUDE_CONFIG_DIR`, default `~/.claude`). */
export function claudeAccountKey(configDir?: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const dir = configDir ?? (env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() !== '' ? env.CLAUDE_CONFIG_DIR : path.join(os.homedir(), '.claude'));
  return createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
}

const slotKey = (o: Pick<ClaudeObservation, 'source' | 'accountKey'>) => `${o.source}|${o.accountKey}`;

export function defaultClaudeStorePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AI_USAGE_CLAUDE_STATE && env.AI_USAGE_CLAUDE_STATE.trim() !== '') return env.AI_USAGE_CLAUDE_STATE;
  const base = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim() !== '' ? env.XDG_STATE_HOME : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'ai-team-usage', 'claude-rate-limits.json');
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const roundPct = (n: number) => Math.round(n * 10) / 10;
export const isCezarProfile = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);

function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Status-line stdin → observation (documented fields only). `null` when it carries no rate limits. */
export function fromStatusline(input: unknown, now: Date, accountKey: string): ClaudeObservation | null {
  if (typeof input !== 'object' || input === null) return null;
  const rl = (input as { rate_limits?: unknown }).rate_limits;
  if (typeof rl !== 'object' || rl === null) return null;
  const windows: ClaudeObservation['windows'] = {};
  for (const key of ['five_hour', 'seven_day'] as const) {
    const w = (rl as Record<string, unknown>)[key];
    if (typeof w !== 'object' || w === null) continue;
    const used = num((w as Record<string, unknown>).used_percentage);
    const resets = num((w as Record<string, unknown>).resets_at);
    // Both fields are required: without a reset time the value could never be expired.
    if (used === null || used < 0 || used > 100 || resets === null || resets <= 0 || resets > 8.64e12) continue;
    windows[key] = { usedPercent: roundPct(used), resetsAt: new Date(resets * 1000).toISOString() };
  }
  return Object.keys(windows).length > 0 ? { source: 'statusline', accountKey, observedAt: now.toISOString(), windows } : null;
}

/**
 * Cezar run `liveUsage` (`{ at, limits: [{ window, utilization 0..1, resetsAt }] }`) → observation.
 * The upstream field (`rate_limit_event.unifiedWindows`) is not in Claude Code's public docs, so
 * anything off-shape is dropped rather than guessed: unknown window names, utilization outside
 * 0..1, a missing or unparsable reset time, a missing observation time.
 */
export function fromCezarLiveUsage(liveUsage: unknown, accountKey: string, cezarProfile: string): ClaudeObservation | null {
  if (!isCezarProfile(cezarProfile) || typeof liveUsage !== 'object' || liveUsage === null) return null;
  const lu = liveUsage as { at?: unknown; limits?: unknown };
  const at = isoOrNull(lu.at);
  if (!at || !Array.isArray(lu.limits)) return null;
  const windows: ClaudeObservation['windows'] = {};
  for (const l of lu.limits) {
    if (typeof l !== 'object' || l === null) continue;
    const { window, utilization, resetsAt } = l as Record<string, unknown>;
    if (window !== 'five_hour' && window !== 'seven_day') continue;
    const u = num(utilization);
    const r = isoOrNull(resetsAt);
    if (u === null || u < 0 || u > 1 || r === null) continue;
    windows[window] = { usedPercent: roundPct(u * 100), resetsAt: r };
  }
  return Object.keys(windows).length > 0 ? { source: 'cezar-run', accountKey, cezarProfile, observedAt: at, windows } : null;
}

function validObservation(o: unknown): ClaudeObservation | undefined {
  if (typeof o !== 'object' || o === null) return undefined;
  const x = o as { source?: unknown; cezarProfile?: unknown; accountKey?: unknown; observedAt?: unknown; windows?: unknown };
  const observedAt = isoOrNull(x.observedAt);
  const source = OBSERVATION_SOURCES.find((s) => s === x.source);
  if (!source || typeof x.accountKey !== 'string' || !/^[0-9a-f]{16}$/.test(x.accountKey) || !observedAt || typeof x.windows !== 'object' || x.windows === null) return undefined;
  const windows: ClaudeObservation['windows'] = {};
  for (const key of ['five_hour', 'seven_day'] as const) {
    const w = (x.windows as Record<string, unknown>)[key];
    if (typeof w !== 'object' || w === null) continue;
    const used = num((w as Record<string, unknown>).usedPercent);
    const r = isoOrNull((w as Record<string, unknown>).resetsAt);
    if (used === null || used < 0 || used > 100 || r === null) continue;
    windows[key] = { usedPercent: roundPct(used), resetsAt: r };
  }
  if (Object.keys(windows).length === 0) return undefined;
  if (source === 'cezar-run') {
    if (!isCezarProfile(x.cezarProfile)) return undefined;
    return { source, accountKey: x.accountKey, cezarProfile: x.cezarProfile, observedAt, windows };
  }
  return { source, accountKey: x.accountKey, observedAt, windows };
}

export class StoreCorruptError extends Error {}

/** Reads the file; `undefined` when it does not exist. Throws `StoreCorruptError` on an unreadable file. */
export function readClaudeStore(file: string): ClaudeStoreFile | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new StoreCorruptError('기록 파일을 읽을 수 없음');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new StoreCorruptError('기록 파일 형식 오류');
  }
  if (typeof raw !== 'object' || raw === null || (raw as { schemaVersion?: unknown }).schemaVersion !== CLAUDE_STORE_VERSION) throw new StoreCorruptError('기록 파일 버전 불일치');
  const obs = (raw as { observations?: unknown }).observations;
  const observations: ClaudeStoreFile['observations'] = {};
  if (typeof obs === 'object' && obs !== null) {
    for (const value of Object.values(obs)) {
      const v = validObservation(value);
      if (v) observations[slotKey(v)] = v;
    }
  }
  return { schemaVersion: CLAUDE_STORE_VERSION, updatedAt: isoOrNull((raw as { updatedAt?: unknown }).updatedAt) ?? new Date(0).toISOString(), observations };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `fn` holding `<file>.lock`. Gives up (returns `false`) after `waitMs`. */
export async function withLock(file: string, fn: () => void, waitMs = 1_000, staleMs = 10_000): Promise<boolean> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue; // released meanwhile
      }
      if (Date.now() >= deadline) return false;
      await sleep(20 + Math.floor(Math.random() * 30));
      continue;
    }
    try {
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      fn();
      return true;
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }
}

/**
 * Records an observation in its source slot, unless the slot already holds a newer one.
 * Returns `true` when written, `false` when skipped (older) or the lock was not obtained.
 */
export async function recordObservation(file: string, obs: ClaudeObservation, now: Date = new Date(), waitMs = 1_000): Promise<boolean> {
  const valid = validObservation(obs);
  if (!valid) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let written = false;
  const locked = await withLock(
    file,
    () => {
      let current: ClaudeStoreFile | undefined;
      try {
        current = readClaudeStore(file);
      } catch {
        current = undefined; // a corrupt file is replaced by a valid one
      }
      const prev = current?.observations[slotKey(valid)];
      if (prev && prev.cezarProfile === valid.cezarProfile && Date.parse(prev.observedAt) >= Date.parse(valid.observedAt)) return;
      const next: ClaudeStoreFile = {
        schemaVersion: CLAUDE_STORE_VERSION,
        updatedAt: now.toISOString(),
        observations: { ...(current?.observations ?? {}), [slotKey(valid)]: valid },
      };
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      written = true;
    },
    waitMs,
  );
  return locked && written;
}

export interface MergedWindow extends ObservedWindow {
  source: ObservationSource;
  observedAt: string;
  /** `resetsAt` has passed: the number is no longer the current usage. */
  expired: boolean;
}

/**
 * For one account, per window kind: the latest *valid* (reset time still ahead)
 * observation across sources; when none is valid, the latest expired one, flagged
 * `expired` so it is never shown as current usage. Other accounts are ignored.
 * Ties on observation time prefer the primary source (`cezar-run`).
 */
export function mergeObservations(store: ClaudeStoreFile | undefined, accountKey: string, now: Date, cezarProfile?: string): Partial<Record<ClaudeWindowKey, MergedWindow>> {
  const out: Partial<Record<ClaudeWindowKey, MergedWindow>> = {};
  const rank = (m: MergedWindow) => [m.expired ? 0 : 1, Date.parse(m.observedAt), m.source === 'cezar-run' ? 1 : 0] as const;
  const better = (a: MergedWindow, b: MergedWindow) => {
    const [x, y] = [rank(a), rank(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
    return false;
  };
  for (const o of Object.values(store?.observations ?? {})) {
    if (o.accountKey !== accountKey) continue;
    if (o.source === 'cezar-run' && (!cezarProfile || o.cezarProfile !== cezarProfile)) continue;
    for (const key of ['five_hour', 'seven_day'] as const) {
      const w = o.windows[key];
      if (!w) continue;
      const expired = w.resetsAt === null || Date.parse(w.resetsAt) <= now.getTime();
      const cand: MergedWindow = { ...w, source: o.source, observedAt: o.observedAt, expired };
      const prev = out[key];
      if (!prev || better(cand, prev)) out[key] = cand;
    }
  }
  return out;
}
