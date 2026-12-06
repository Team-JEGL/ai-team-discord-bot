/** Bounded reads of the official Cezar routes shared by /usage, /agents and /report. */
import type { FeatureContext } from '../types.js';
import {
  managerMessagesLooseSchema,
  providersStatusSchema,
  runPath,
  runRecordSchema,
  runsIndexSchema,
  type ProviderStatus,
  type RunIndexEntry,
  type RunRecord,
} from './contract.js';

/** Per-run record reads per refresh; anything beyond is reported as "외 N건" rather than read. */
export const MAX_RECORD_READS = 25;
export const PROVIDERS_TIMEOUT_MS = 20_000;
/** The agents this team runs; always listed, others only when Cezar reports them connected. */
export const TEAM_PROVIDERS = ['claude', 'codex', 'antigravity'] as const;

export type Ctx = Pick<FeatureContext, 'http' | 'cezar' | 'managerId' | 'now' | 'logger' | 'config'>;

export async function readRunsIndex(ctx: Ctx): Promise<RunIndexEntry[]> {
  return (await ctx.http.get('/workspace/runs-index', runsIndexSchema)).runs;
}

export async function readProviders(ctx: Ctx): Promise<ProviderStatus[]> {
  return (await ctx.http.get('/providers/status', providersStatusSchema, { timeoutMs: PROVIDERS_TIMEOUT_MS })).providers;
}

export interface ActiveRun {
  entry: RunIndexEntry;
  record: RunRecord | undefined;
}

const byActivity = (a: RunIndexEntry, b: RunIndexEntry) => Date.parse(b.lastActivityAt ?? b.createdAt) - Date.parse(a.lastActivityAt ?? a.createdAt);

export const LIVE_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'waiting', 'review']);

/**
 * Runs that can carry usage-limit state: live ones, plus runs that failed in the
 * last 24 h (Cezar arms its usage-limit auto-resume on a failed run).
 */
export function usageRelevant(now: Date) {
  return (r: RunIndexEntry) =>
    LIVE_STATUSES.has(r.status) || (r.status === 'failed' && Date.parse(r.finishedAt ?? r.lastActivityAt ?? r.createdAt) >= now.getTime() - 86_400_000);
}

/**
 * Full records (runner, usage-limit holds, live usage, questions) of the most
 * recently active runs matching `pick`, at most `MAX_RECORD_READS` reads.
 */
export async function readActiveRuns(ctx: Ctx, index: RunIndexEntry[], pick: (r: RunIndexEntry) => boolean): Promise<{ runs: ActiveRun[]; skipped: number }> {
  const list = index.filter((r) => pick(r) && r.archived !== true).sort(byActivity);
  const head = list.slice(0, MAX_RECORD_READS);
  const runs = await Promise.all(
    head.map(async (entry) => {
      try {
        return { entry, record: await ctx.http.get(runPath(entry.projectId, entry.id), runRecordSchema) };
      } catch (err) {
        ctx.logger.debug('run record read failed', { runId: entry.id, err });
        return { entry, record: undefined };
      }
    }),
  );
  return { runs, skipped: list.length - head.length };
}

/** The manager's own usage-limit pause: the newest message that states `resumeAt` in the future. */
export async function readManagerResumeAt(ctx: Ctx): Promise<string | undefined> {
  const res = await ctx.http.get(`/workspace/managers/${encodeURIComponent(ctx.managerId)}/messages?limit=20`, managerMessagesLooseSchema);
  const newest = [...res.messages].sort((a, b) => b.seq - a.seq).find((m) => m.resumeAt !== undefined);
  if (!newest?.resumeAt) return undefined;
  const t = Date.parse(newest.resumeAt);
  return Number.isFinite(t) && t > ctx.now().getTime() ? newest.resumeAt : undefined;
}

/** Settles a promise into ok/err so one failing source never sinks a whole reply. */
export async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await p };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.name : 'error' };
  }
}
