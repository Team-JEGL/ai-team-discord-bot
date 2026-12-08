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
import { cliVersion, execCapture, jsonRpcRead, QueryError } from './proc.js';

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
}

export type FetchResult = Pick<ToolUsage, 'source' | 'plan' | 'usageAllowed' | 'limits' | 'notes'> & { status: 'OK' | 'N/A' };

// --- Codex ---------------------------------------------------------------

export const CODEX_METHOD = 'account/rateLimits/read';
/** The only JSON-RPC methods the collector may send to `codex app-server`. */
export const CODEX_ALLOWED: ReadonlySet<string> = new Set(['initialize', 'initialized', CODEX_METHOD]);
export const CODEX_SOURCE = { interface: `codex app-server · ${CODEX_METHOD}`, official: true, note: 'OpenAI Codex 공식 app-server 프로토콜(CLI 표기 experimental), 읽기 전용' };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/** Whitelisted parse of `GetAccountRateLimitsResponse`. Throws `QueryError` when no usage window is present. */
export function parseCodexRateLimits(result: unknown): FetchResult {
  if (!isObj(result)) throw new QueryError(`${CODEX_METHOD} 응답 형식 오류`);
  const byId = isObj(result.rateLimitsByLimitId) ? Object.entries(result.rateLimitsByLimitId) : [];
  const snapshots: Array<[string, unknown]> = byId.length > 0 ? byId : [[str(isObj(result.rateLimits) ? result.rateLimits.limitId : null) ?? 'codex', result.rateLimits]];
  const limits: LimitWindow[] = [];
  const notes: string[] = [];
  let plan: string | null = null;
  for (const [key, snap] of snapshots.sort(([a], [b]) => (a === 'codex' ? -1 : b === 'codex' ? 1 : a.localeCompare(b)))) {
    if (!isObj(snap)) continue;
    const limitId = str(snap.limitId) ?? key;
    const account = limitId === 'codex';
    const model = str(snap.normalModelSlug);
    const scope = account ? '계정 전체' : (str(snap.limitName) ?? model ?? limitId);
    if (account || plan === null) plan = str(snap.planType) ?? plan;
    for (const slot of ['primary', 'secondary'] as const) {
      const w = snap[slot];
      if (!isObj(w)) continue;
      const minutes = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : null;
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
    const reached = str(snap.rateLimitReachedType);
    if (reached) notes.push(`${scope}: 한도 도달 표시 (${reached})`);
    if (snap.spendControlReached === true) notes.push(`${scope}: 지출 한도 도달`);
  }
  if (limits.length === 0) throw new QueryError(`${CODEX_METHOD} 응답에 사용률 창 없음`);
  const allowed = typeof result.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null;
  return { status: 'OK', source: CODEX_SOURCE, plan, usageAllowed: allowed, limits, notes };
}

// --- Antigravity (agy) ---------------------------------------------------

export const AGY_ARGS = ['usage', '--json'] as const;
export const AGY_SOURCE = { interface: 'agy usage --json', official: true, note: 'Antigravity CLI 공식 명령 (모델 호출 없음, 0 토큰)' };

/** `Models within this group: A, B` → `[A, B]`. */
export function groupModels(description: unknown): string[] {
  const d = str(description);
  const m = d ? /Models within this group:\s*(.+)$/i.exec(d.trim()) : null;
  return m ? m[1]!.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

export function parseAgyUsage(json: unknown): FetchResult {
  if (!isObj(json)) throw new QueryError('agy usage 출력 형식 오류');
  if (json.status !== undefined && json.status !== 'SUCCESS') throw new QueryError(`agy usage 상태 ${String(json.status).slice(0, 40)}`);
  const data = isObj(json.command) && isObj(json.command.data) ? json.command.data : undefined;
  const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
  if (!groups) throw new QueryError('agy usage 출력에 groups 없음');
  const limits: LimitWindow[] = [];
  for (const g of groups) {
    if (!isObj(g)) continue;
    const scope = str(g.name) ?? 'models';
    const models = groupModels(g.description);
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      if (!isObj(b)) continue;
      const win = str(b.window);
      const k = win === 'weekly' ? { window: 'weekly' as const, label: '주간', minutes: 10_080 } : win === 'five_hour' || win === '5h' ? { window: 'five_hour' as const, label: '5시간', minutes: 300 } : { window: 'other' as const, label: win ?? '기간 미확인', minutes: null };
      limits.push(
        fromRemainingFraction(typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null, {
          id: `agy:${str(b.id) ?? `${scope}:${k.label}`}`,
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
  if (usage && typeof usage.total_tokens === 'number' && usage.total_tokens !== 0) notes.push(`조회 응답이 토큰 ${usage.total_tokens}개를 보고함`);
  return { status: 'OK', source: AGY_SOURCE, plan: null, usageAllowed: null, limits, notes };
}

// --- Claude Code -----------------------------------------------------------

export const CLAUDE_SOURCE = {
  interface: '없음',
  official: false,
  note: '공식 비대화형 조회 인터페이스 없음: /usage는 세션 안의 대화형 명령, statusline rate_limits는 실행 중 세션의 상태줄 스크립트에만 전달됨',
};

export function claudeNotAvailable(): FetchResult {
  return {
    status: 'N/A',
    source: CLAUDE_SOURCE,
    plan: null,
    usageAllowed: null,
    limits: [],
    notes: ['추론 토큰 없이 5시간·주간 사용률을 얻는 공식 방법이 없어 N/A로 표시 (Cezar가 기록한 한도 도달·재개 시각은 기존 섹션 참고)'],
  };
}

// --- Dispatch --------------------------------------------------------------

export async function fetchTool(tool: ToolId, deps: ToolDeps): Promise<FetchResult> {
  switch (tool) {
    case 'codex': {
      const raw = deps.codexRead ? await deps.codexRead() : await jsonRpcRead(deps.codexBin, ['app-server'], CODEX_METHOD, CODEX_ALLOWED, deps.timeoutMs);
      return parseCodexRateLimits(raw);
    }
    case 'agy': {
      let raw = deps.agyRead ? await deps.agyRead() : undefined;
      if (!deps.agyRead) {
        const r = await execCapture(deps.agyBin, AGY_ARGS, deps.timeoutMs);
        try {
          raw = JSON.parse(r.stdout);
        } catch {
          throw new QueryError(`agy usage --json 출력 해석 실패 (exit ${r.code ?? '?'})`);
        }
      }
      return parseAgyUsage(raw);
    }
    case 'claude':
      return claudeNotAvailable();
  }
}

export function toolVersion(tool: ToolId, deps: ToolDeps): Promise<string | null> {
  if (deps.version) return deps.version(tool);
  return cliVersion(tool === 'codex' ? deps.codexBin : tool === 'agy' ? deps.agyBin : deps.claudeBin);
}

export const displayName = (t: ToolId) => TOOL_NAMES[t];
