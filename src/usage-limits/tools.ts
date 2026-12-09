/**
 * Per-tool sources (verified 2026-12-09 on codex-cli 0.174.0, agy 1.5.26, Claude Code 2.1.337):
 *
 * - Codex: `codex app-server` (OpenAI's documented app-server protocol; the CLI marks
 *   the subcommand "[experimental]") — JSON-RPC `account/rateLimits/read`, the read-only
 *   call the Codex UI itself uses. No model turn. Only whitelisted fields are kept:
 *   `accountId`, reset-credit ids and upsell banners are dropped, and no credit-consuming
 *   method can be sent (see `CODEX_ALLOWED`).
 * - agy: `agy usage --json` ("Show account quota usage") — reports `num_turns: 0` and
 *   zero tokens.
 * - Claude Code: no documented non-interactive way to read the 5-hour / weekly usage
 *   without a model request (`/usage` is an in-session command; the status-line
 *   `rate_limits` field is only handed to a running session's status-line script).
 *   Reported as `N/A`; nothing is read or guessed.
 */
import {
  epochToIso,
  fromRemainingFraction,
  fromUsedPercent,
  isoOrNull,
  TOOL_NAMES,
  windowKind,
  type LimitWindow,
  type ToolId,
  type ToolUsage,
} from './schema.js';
import { cliVersion, execCapture, jsonRpcRead, QueryError, resolveExecutable } from './proc.js';
import { claudeAccountKey, defaultClaudeStorePath, mergeObservations, readClaudeStore, recordObservation, StoreCorruptError, type ClaudeObservation, type ClaudeStoreFile } from './claude-store.js';
import { readCezarClaudeObservation } from './cezar-claude.js';

export interface ToolDeps {
  codexBin: string;
  agyBin: string;
  claudeBin: string;
  timeoutMs: number;
  now: () => Date;
  /** Injectable for tests. */
  codexRead?: (() => Promise<unknown>) | undefined;
  agyRead?: (() => Promise<unknown>) | undefined;
  version?: ((tool: ToolId) => Promise<string | null>) | undefined;
  /** Shared Claude observation file (status-line wrapper + Cezar ingest). */
  claudeStoreFile?: string | undefined;
  /** Loopback Cezar API base for the primary Claude source; unset = skip it. */
  cezarUrl?: string | undefined;
  /** Claude Code config directory whose account the numbers must belong to (default `CLAUDE_CONFIG_DIR` / `~/.claude`). */
  claudeConfigDir?: string | undefined;
  /** Operator-confirmed Cezar profile for the Claude config directory. */
  cezarClaudeProfile?: string | undefined;
  cezarRead?: ((accountKey: string) => Promise<ClaudeObservation | null>) | undefined;
}

export type FetchResult = Pick<ToolUsage, 'source' | 'plan' | 'usageAllowed' | 'limits' | 'notes'> & {
  status: 'OK' | 'N/A' | 'UNKNOWN';
  error?: string;
  /** When the figures were obtained, if not "now" (observed sources). */
  lastSuccessAt?: string | null;
};

// --- Codex ---------------------------------------------------------------

export const CODEX_METHOD = 'account/rateLimits/read';
/** The only JSON-RPC methods the collector may send to `codex app-server`. */
export const CODEX_ALLOWED: ReadonlySet<string> = new Set(['initialize', 'initialized', CODEX_METHOD]);
export const CODEX_SOURCE = { interface: `codex app-server · ${CODEX_METHOD}`, official: true, note: 'OpenAI Codex 공식 app-server 프로토콜(CLI 표기 experimental), 읽기 전용' };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const allowedValue = (value: unknown, allowed: readonly string[]): string | null =>
  typeof value === 'string' && allowed.includes(value) ? value : null;

const CODEX_LIMITS = ['codex', 'codex_fast'];
const CODEX_MODELS = ['gpt-fast'];
const CODEX_NAMES = ['GPT-Fast'];
const CODEX_PLANS = ['free', 'go', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu'];
const AGY_GROUPS = ['Gemini Models'];
const AGY_MODELS = ['Gemini 4 Hydrogen', 'Gemini 4 Helium'];

function usageStatus(limits: LimitWindow[]): Pick<FetchResult, 'status' | 'error'> {
  return limits.some((w) => w.usedPercent === null)
    ? { status: 'UNKNOWN', error: 'USAGE_WINDOW_UNKNOWN' }
    : { status: 'OK' };
}

/** Whitelisted parse of `GetAccountRateLimitsResponse`. Throws `QueryError` when no usage window is present. */
export function parseCodexRateLimits(result: unknown): FetchResult {
  if (!isObj(result)) throw new QueryError(`${CODEX_METHOD} 응답 형식 오류`);
  const byId = isObj(result.rateLimitsByLimitId) ? Object.entries(result.rateLimitsByLimitId) : [];
  const snapshots: Array<[string, unknown]> = byId.length > 0 ? byId : [['codex', result.rateLimits]];
  const limits: LimitWindow[] = [];
  const notes: string[] = [];
  let plan: string | null = null;
  for (const [index, [key, snap]] of snapshots.sort(([a], [b]) => Number(b === 'codex') - Number(a === 'codex')).entries()) {
    if (!isObj(snap)) continue;
    const limitId = allowedValue(snap.limitId ?? key, CODEX_LIMITS) ?? `UNKNOWN_LIMIT_${index}`;
    const account = limitId === 'codex';
    const model = allowedValue(snap.normalModelSlug, CODEX_MODELS);
    const scope = account ? '계정 전체' : (allowedValue(snap.limitName, CODEX_NAMES) ?? model ?? 'UNKNOWN_MODEL');
    if (account || plan === null) plan = allowedValue(snap.planType, CODEX_PLANS) ?? plan;
    for (const slot of ['primary', 'secondary'] as const) {
      const w = snap[slot];
      if (!isObj(w)) continue;
      const minutes = typeof w.windowDurationMins === 'number' && Number.isSafeInteger(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : null;
      const k = windowKind(minutes);
      limits.push(
        fromUsedPercent(typeof w.usedPercent === 'number' ? w.usedPercent : null, {
          id: `codex:${limitId}:${k.window === 'other' ? `${slot}` : k.window}`,
          scopeKind: account ? 'account' : 'model',
          scope,
          models: model ? [model] : [],
          window: k.window,
          windowMinutes: minutes,
          label: k.label,
          resetsAt: epochToIso(w.resetsAt),
        }),
      );
    }
    const reached = allowedValue(snap.rateLimitReachedType, ['rate_limit_reached']);
    if (reached) notes.push(`${scope}: 한도 도달 표시 (${reached})`);
    if (snap.spendControlReached === true) notes.push(`${scope}: 지출 한도 도달`);
  }
  if (limits.length === 0) throw new QueryError(`${CODEX_METHOD} 응답에 사용률 창 없음`);
  const allowed = typeof result.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null;
  return { ...usageStatus(limits), source: CODEX_SOURCE, plan, usageAllowed: allowed, limits, notes };
}

// --- Antigravity (agy) ---------------------------------------------------

export const AGY_ARGS = ['usage', '--json'] as const;
export const AGY_SOURCE = { interface: 'agy usage --json', official: true, note: 'Antigravity CLI 공식 명령 (모델 호출 없음, 0 토큰)' };

/** `Models within this group: A, B` → `[A, B]`. */
export function groupModels(description: unknown): string[] {
  const d = typeof description === 'string' && description.length <= 256 ? description : null;
  const m = d ? /Models within this group:\s*(.+)$/i.exec(d.trim()) : null;
  return m ? m[1]!.split(',').map((s) => AGY_MODELS.includes(s.trim()) ? s.trim() : 'UNKNOWN_MODEL') : [];
}

export function parseAgyUsage(json: unknown): FetchResult {
  if (!isObj(json)) throw new QueryError('agy usage 출력 형식 오류');
  if (json.status !== undefined && json.status !== 'SUCCESS') throw new QueryError('AGY_STATUS_UNKNOWN');
  const data = isObj(json.command) && isObj(json.command.data) ? json.command.data : undefined;
  const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
  if (!groups) throw new QueryError('agy usage 출력에 groups 없음');
  const limits: LimitWindow[] = [];
  for (const [groupIndex, g] of groups.entries()) {
    if (!isObj(g)) continue;
    const scope = allowedValue(g.name, AGY_GROUPS) ?? 'UNKNOWN_GROUP';
    const models = groupModels(g.description);
    for (const [bucketIndex, b] of (Array.isArray(g.buckets) ? g.buckets : []).entries()) {
      if (!isObj(b)) continue;
      const win = b.window;
      const k = win === 'weekly' ? { window: 'weekly' as const, label: '주간', minutes: 10_080 } : win === 'five_hour' || win === '5h' ? { window: 'five_hour' as const, label: '5시간', minutes: 300 } : { window: 'other' as const, label: '기간 미확인', minutes: null };
      limits.push(
        fromRemainingFraction(typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null, {
          id: `agy:${allowedValue(b.id, ['gemini-weekly']) ?? `UNKNOWN_BUCKET_${groupIndex}_${bucketIndex}`}`,
          scopeKind: 'model-group',
          scope,
          models,
          window: k.window,
          windowMinutes: k.minutes,
          label: k.label,
          resetsAt: isoOrNull(b.reset_time),
        }),
      );
    }
  }
  if (limits.length === 0) throw new QueryError('agy usage 출력에 한도 항목 없음');
  const notes: string[] = [];
  if (!limits.some((l) => l.window === 'five_hour')) notes.push('agy는 5시간 한도를 제공하지 않음 (주간 한도만 보고)');
  const usage = isObj(json.usage) ? json.usage : undefined;
  if (usage && typeof usage.total_tokens === 'number' && Number.isSafeInteger(usage.total_tokens) && usage.total_tokens > 0) notes.push(`조회 응답이 토큰 ${usage.total_tokens}개를 보고함`);
  return { ...usageStatus(limits), source: AGY_SOURCE, plan: null, usageAllowed: null, limits, notes };
}

// --- Claude Code -----------------------------------------------------------

export const CLAUDE_SOURCE = {
  interface: 'Cezar 태스크 기록 liveUsage(rate_limit_event) + statusline rate_limits',
  official: false,
  note: '주 경로: Cezar가 Claude Code stream-json rate_limit_event(unifiedWindows)에서 기록한 값 — Claude Code 공식 문서에 없는 필드라 형식이 바뀌면 해당 값은 버림. 보조 경로: 공식 statusline rate_limits(대화형 세션). 추가 모델 호출 없음',
};

const CLAUDE_LABEL = { five_hour: { window: 'five_hour' as const, label: '5시간', minutes: 300 }, seven_day: { window: 'weekly' as const, label: '주간', minutes: 10_080 } };
const SOURCE_NAME: Record<ClaudeObservation['source'], string> = { 'cezar-run': 'Cezar 태스크 기록(rate_limit_event)', statusline: 'Claude Code statusline' };

export function claudeFromStore(store: ClaudeStoreFile | undefined, accountKey: string, now: Date, notes: string[], cezarProfile?: string): FetchResult {
  const merged = mergeObservations(store, accountKey, now, cezarProfile);
  const limits: LimitWindow[] = [];
  let newest: string | null = null;
  for (const key of ['five_hour', 'seven_day'] as const) {
    const m = merged[key];
    if (!m) continue;
    const k = CLAUDE_LABEL[key];
    const base = { id: `claude:account:${k.window}`, scopeKind: 'account' as const, scope: '계정 전체', models: [], window: k.window, windowMinutes: k.minutes, label: k.label, resetsAt: m.resetsAt };
    const w = fromUsedPercent(m.expired ? null : m.usedPercent, base);
    limits.push({ ...w, observedAt: m.observedAt, observedSource: SOURCE_NAME[m.source], expired: m.expired });
    if (!m.expired && (newest === null || Date.parse(m.observedAt) > Date.parse(newest))) newest = m.observedAt;
  }
  if (limits.length === 0) notes.push('저장된 관측값 없음 — Claude Code 작업이 실행되거나 대화형 세션의 상태줄이 갱신되면 수집됨');
  else if (newest === null) notes.push('모든 관측값의 초기화 시각이 지나 만료됨 — 새 관측 전까지 현재 수치를 표시하지 않음');
  return { status: newest === null ? 'N/A' : 'OK', source: CLAUDE_SOURCE, plan: null, usageAllowed: null, limits, notes, lastSuccessAt: newest };
}

/** Primary (Cezar) then the shared file; each source fails on its own. */
export async function fetchClaude(deps: ToolDeps): Promise<FetchResult> {
  const now = deps.now();
  const file = deps.claudeStoreFile ?? defaultClaudeStorePath();
  const accountKey = claudeAccountKey(deps.claudeConfigDir);
  const notes: string[] = [];
  let fresh: ClaudeObservation | null = null;
  let primaryFailed = false;
  if (deps.cezarClaudeProfile && (deps.cezarRead || deps.cezarUrl)) {
    try {
      fresh = deps.cezarRead ? await deps.cezarRead(accountKey) : await readCezarClaudeObservation({ baseUrl: deps.cezarUrl!, accountKey, claudeProfile: deps.cezarClaudeProfile, timeoutMs: deps.timeoutMs });
      if (fresh?.accountKey !== accountKey || fresh.cezarProfile !== deps.cezarClaudeProfile) fresh = null;
      if (fresh) await recordObservation(file, fresh, now).catch(() => notes.push('관측값 기록 실패 (파일 잠금/쓰기) — 이번 조회에만 반영'));
    } catch (err) {
      primaryFailed = true;
      notes.push(`주 경로(Cezar) 조회 실패: ${err instanceof QueryError ? err.message : '예기치 않은 오류'} — 저장된 관측값으로 표시`);
    }
  } else notes.push('주 경로(Cezar) 주소 또는 계정 프로필 미설정 — 상태줄 관측값만 사용');
  let store: ClaudeStoreFile | undefined;
  try {
    store = readClaudeStore(file);
  } catch (err) {
    if (!fresh) throw new QueryError(err instanceof StoreCorruptError ? `Claude 관측 ${err.message}` : 'Claude 관측 파일을 읽지 못함');
    notes.push('관측 파일을 읽지 못함 — 이번 Cezar 값만 사용');
  }
  if (fresh) {
    const k = `${fresh.source}|${fresh.accountKey}`;
    const prev = store?.observations[k];
    if (!prev || prev.cezarProfile !== fresh.cezarProfile || Date.parse(prev.observedAt) < Date.parse(fresh.observedAt)) {
      store = { schemaVersion: 1, updatedAt: now.toISOString(), observations: { ...(store?.observations ?? {}), [k]: fresh } };
    }
  }
  const r = claudeFromStore(store, accountKey, now, notes, deps.cezarRead || deps.cezarUrl ? deps.cezarClaudeProfile : undefined);
  if (primaryFailed && r.limits.length === 0) throw new QueryError('주 경로(Cezar) 조회 실패, 저장된 관측값 없음');
  return r;
}

// --- Dispatch --------------------------------------------------------------

export async function fetchTool(tool: ToolId, deps: ToolDeps): Promise<FetchResult> {
  switch (tool) {
    case 'codex': {
      const raw = deps.codexRead ? await deps.codexRead() : await jsonRpcRead(resolveExecutable(deps.codexBin), ['app-server'], CODEX_METHOD, CODEX_ALLOWED, deps.timeoutMs);
      return parseCodexRateLimits(raw);
    }
    case 'agy': {
      let raw = deps.agyRead ? await deps.agyRead() : undefined;
      if (!deps.agyRead) {
        const r = await execCapture(resolveExecutable(deps.agyBin), AGY_ARGS, deps.timeoutMs);
        try {
          raw = JSON.parse(r.stdout);
        } catch {
          throw new QueryError(`agy usage --json 출력 해석 실패 (exit ${r.code ?? '?'})`);
        }
      }
      return parseAgyUsage(raw);
    }
    case 'claude':
      return fetchClaude(deps);
  }
}

export function toolVersion(tool: ToolId, deps: ToolDeps): Promise<string | null> {
  if (deps.version) return deps.version(tool);
  return cliVersion(tool === 'codex' ? deps.codexBin : tool === 'agy' ? deps.agyBin : deps.claudeBin);
}

export const displayName = (t: ToolId) => TOOL_NAMES[t];
