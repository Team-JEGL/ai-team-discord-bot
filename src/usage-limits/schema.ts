/**
 * Subscription usage-limit report — the fixed, versioned JSON contract shared by
 * the Discord bot and other consumers (e.g. the Cezar manager's task-assignment
 * policy). This module has no Discord or Cezar dependency.
 *
 * Status of a tool:
 * - `OK`      — the live query succeeded now; `limits` are fresh.
 * - `N/A`     — no supported read-only interface exists for these figures (never guessed).
 * - `UNKNOWN` — the query failed now; `limits` may hold the last successful result
 *               (`fromCache: true`, its time in `lastSuccessAt`) or be empty.
 *
 * A figure the source does not provide is `null` (rendered as N/A) — never computed.
 * The single exception is `remainingPercent` = 100 − `usedPercent` (or the reverse when
 * the source reports the remaining fraction), a direct complement of one reported value.
 */
import { z } from 'zod';

export const USAGE_SCHEMA_VERSION = 1 as const;

export const TOOL_IDS = ['codex', 'claude', 'agy'] as const;
export type ToolId = (typeof TOOL_IDS)[number];

export const TOOL_NAMES: Record<ToolId, string> = { codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity (agy)' };

export const limitWindowSchema = z.object({
  /** Stable key, e.g. `codex:codex:five_hour`, `agy:gemini-weekly`. */
  id: z.string(),
  /** `account` = the whole subscription; `model-group` / `model` = a limit shared by those models only. */
  scopeKind: z.enum(['account', 'model-group', 'model']),
  /** Human name of the scope (`계정 전체`, `Gemini Models`, a model slug …). */
  scope: z.string(),
  /** Models covered, when the source names them. */
  models: z.array(z.string()),
  window: z.enum(['five_hour', 'weekly', 'other']),
  windowMinutes: z.number().nullable(),
  /** Display label (`5시간`, `주간`, or the source's window name). */
  label: z.string(),
  usedPercent: z.number().nullable(),
  remainingPercent: z.number().nullable(),
  /** Absolute usage and limit — only when the source reports them (none of the current sources do). */
  used: z.number().nullable(),
  limit: z.number().nullable(),
  unit: z.string().nullable(),
  /** ISO-8601 UTC. */
  resetsAt: z.string().nullable(),
  /** `usedPercent >= 100` (or remaining 0); `null` when the percentage is unknown. */
  limitReached: z.boolean().nullable(),
  /** Observed (not queried live) values: when and where they were seen. Absent for live queries. */
  observedAt: z.string().nullable().optional(),
  observedSource: z.string().nullable().optional(),
  /** The reset time of the observed window has passed: the percentages are withheld (null). */
  expired: z.boolean().optional(),
});
export type LimitWindow = z.infer<typeof limitWindowSchema>;

export const toolUsageSchema = z.object({
  tool: z.enum(TOOL_IDS),
  displayName: z.string(),
  status: z.enum(['OK', 'N/A', 'UNKNOWN']),
  /** When this attempt ran (ISO). */
  fetchedAt: z.string(),
  /** When `limits` were obtained by a successful query (ISO); `null` = never. */
  lastSuccessAt: z.string().nullable(),
  /** `true` when the current attempt failed and `limits` come from `lastSuccessAt`. */
  fromCache: z.boolean(),
  cliVersion: z.string().nullable(),
  source: z.object({
    /** The interface used, e.g. `codex app-server · account/rateLimits/read`. */
    interface: z.string(),
    /** Documented by the vendor (CLI command / published protocol). */
    official: z.boolean(),
    note: z.string().nullable(),
  }),
  plan: z.string().nullable(),
  /** The vendor's own "may use included usage now" flag, when reported. */
  usageAllowed: z.boolean().nullable(),
  limits: z.array(limitWindowSchema),
  /** Sanitised failure reason (UNKNOWN) — never raw CLI output. */
  error: z.string().nullable(),
  notes: z.array(z.string()),
});
export type ToolUsage = z.infer<typeof toolUsageSchema>;

export const usageReportSchema = z.object({
  schemaVersion: z.literal(USAGE_SCHEMA_VERSION),
  generatedAt: z.string(),
  tools: z.array(toolUsageSchema),
});
export type UsageReport = z.infer<typeof usageReportSchema>;

const round1 = (n: number) => Math.round(n * 10) / 10;

export function windowKind(minutes: number | null | undefined): { window: LimitWindow['window']; label: string } {
  if (minutes === 300) return { window: 'five_hour', label: '5시간' };
  if (minutes === 10_080) return { window: 'weekly', label: '주간' };
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return { window: 'other', label: '기간 미확인' };
  return { window: 'other', label: minutes % 1440 === 0 ? `${minutes / 1440}일` : minutes % 60 === 0 ? `${minutes / 60}시간` : `${minutes}분` };
}

/** Builds a window from a reported used percentage. */
export function fromUsedPercent(used: number | null, base: Omit<LimitWindow, 'usedPercent' | 'remainingPercent' | 'limitReached' | 'used' | 'limit' | 'unit'>): LimitWindow {
  const ok = typeof used === 'number' && Number.isFinite(used);
  const u = ok ? round1(Math.min(100, Math.max(0, used))) : null;
  return { ...base, usedPercent: u, remainingPercent: u === null ? null : round1(100 - u), used: null, limit: null, unit: null, limitReached: u === null ? null : u >= 100 };
}

/** Builds a window from a reported remaining fraction (0..1). */
export function fromRemainingFraction(fraction: number | null, base: Omit<LimitWindow, 'usedPercent' | 'remainingPercent' | 'limitReached' | 'used' | 'limit' | 'unit'>): LimitWindow {
  const ok = typeof fraction === 'number' && Number.isFinite(fraction);
  const r = ok ? round1(Math.min(1, Math.max(0, fraction)) * 100) : null;
  return { ...base, usedPercent: r === null ? null : round1(100 - r), remainingPercent: r, used: null, limit: null, unit: null, limitReached: r === null ? null : r <= 0 };
}

/** Epoch seconds → ISO, or null. */
export function epochToIso(sec: unknown): string | null {
  return typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : null;
}

/** ISO string → normalised ISO, or null. */
export function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
