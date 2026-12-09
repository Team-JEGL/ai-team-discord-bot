/**
 * Collects the subscription usage report: every tool is queried in parallel and
 * isolated. Failed queries withhold figures because the CLI account is unverified.
 */
import { QueryError } from './proc.js';
import { TOOL_IDS, TOOL_NAMES, USAGE_SCHEMA_VERSION, usageReportSchema, type LimitWindow, type ToolId, type ToolUsage, type UsageReport } from './schema.js';
import { CLAUDE_SOURCE, AGY_SOURCE, CODEX_SOURCE, fetchTool, toolVersion, type ToolDeps } from './tools.js';

export type CollectOptions = { [K in keyof ToolDeps]?: ToolDeps[K] | undefined } & {
  tools?: readonly ToolId[] | undefined;
};

const SOURCES = { codex: CODEX_SOURCE, agy: AGY_SOURCE, claude: CLAUDE_SOURCE } as const;

/** A cached window whose reset time has passed no longer describes current usage: its figures are withheld. */
export function expireIfReset(w: LimitWindow, now: Date): LimitWindow {
  if (w.resetsAt === null || Date.parse(w.resetsAt) > now.getTime()) return w;
  return { ...w, usedPercent: null, remainingPercent: null, used: null, limit: null, limitReached: null, expired: true };
}

/** A failure reason safe to show anywhere: our own fixed texts only, bounded. */
export function sanitizeError(err: unknown): string {
  if (err instanceof QueryError) return err.message.slice(0, 200);
  return '조회 중 예기치 않은 오류';
}

export function defaultDeps(o: CollectOptions = {}): ToolDeps {
  return {
    codexBin: o.codexBin ?? 'codex',
    agyBin: o.agyBin ?? 'agy',
    claudeBin: o.claudeBin ?? 'claude',
    timeoutMs: o.timeoutMs ?? 30_000,
    now: o.now ?? (() => new Date()),
    codexRead: o.codexRead,
    agyRead: o.agyRead,
    version: o.version,
    claudeStoreFile: o.claudeStoreFile,
    cezarUrl: o.cezarUrl,
    claudeConfigDir: o.claudeConfigDir,
    cezarRead: o.cezarRead,
    cezarClaudeProfile: o.cezarClaudeProfile ?? process.env.AI_USAGE_CEZAR_CLAUDE_PROFILE,
  };
}

async function collectTool(tool: ToolId, deps: ToolDeps): Promise<ToolUsage> {
  const [version, result] = await Promise.all([toolVersion(tool, deps).catch(() => null), fetchTool(tool, deps).then((r) => ({ ok: true as const, r }), (e: unknown) => ({ ok: false as const, e }))]);
  const fetchedAt = deps.now().toISOString();
  const base = { tool, displayName: TOOL_NAMES[tool], fetchedAt, cliVersion: version };
  if (result.ok) {
    const { lastSuccessAt, error, ...r } = result.r;
    return { ...base, ...r, lastSuccessAt: lastSuccessAt !== undefined ? lastSuccessAt : r.status === 'OK' ? fetchedAt : null, fromCache: false, error: error ?? null };
  }
  const error = sanitizeError(result.e);
  return { ...base, status: 'UNKNOWN', lastSuccessAt: null, fromCache: false, source: SOURCES[tool], plan: null, usageAllowed: null, limits: [], error, notes: [] };
}

export async function collectSubscriptionUsage(opts: CollectOptions = {}): Promise<UsageReport> {
  const deps = defaultDeps(opts);
  const tools = opts.tools ?? TOOL_IDS;
  const results = await Promise.all(
    tools.map((t) =>
      collectTool(t, deps).catch((e: unknown): ToolUsage => ({
        tool: t,
        displayName: TOOL_NAMES[t],
        status: 'UNKNOWN',
        fetchedAt: deps.now().toISOString(),
        lastSuccessAt: null,
        fromCache: false,
        cliVersion: null,
        source: SOURCES[t],
        plan: null,
        usageAllowed: null,
        limits: [],
        error: sanitizeError(e),
        notes: [],
      })),
    ),
  );
  return { schemaVersion: USAGE_SCHEMA_VERSION, generatedAt: deps.now().toISOString(), tools: results };
}

/** Parses a cached/serialized report; `undefined` when it does not match the current schema. */
export function parseReport(text: string | undefined | null): UsageReport | undefined {
  if (!text) return undefined;
  try {
    const r = usageReportSchema.safeParse(JSON.parse(text));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}
