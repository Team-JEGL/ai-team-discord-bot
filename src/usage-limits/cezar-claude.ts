/**
 * Primary Claude Code source: the `liveUsage` Cezar records on Claude runs. Cezar fills it
 * from Claude Code's stream-json `rate_limit_event` (`unifiedWindows`), which its headless
 * tasks emit anyway — reading it costs no model request. The record keeps it after a run
 * ends. Read-only: two kinds of GET on the loopback Cezar API, nothing else.
 */
import { QueryError } from './proc.js';
import { fromCezarLiveUsage, type ClaudeObservation } from './claude-store.js';

export interface CezarReadOptions {
  /** e.g. `http://127.0.0.1:4321` (with or without `/api/v1`). Loopback only. */
  baseUrl: string;
  accountKey: string;
  timeoutMs?: number;
  /** How many most recently active runs to inspect. */
  maxRuns?: number;
  fetchImpl?: typeof fetch;
}

function apiBase(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new QueryError('Cezar 주소 형식 오류');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!(host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host))) throw new QueryError('Cezar 주소는 루프백만 허용');
  const trimmed = url.origin + url.pathname.replace(/\/+$/, '');
  return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`;
}

async function getJson(f: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await f(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  } catch {
    throw new QueryError('Cezar API 응답 없음');
  }
  if (!res.ok) throw new QueryError(`Cezar API HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new QueryError('Cezar API 응답 형식 오류');
  }
}

/** The newest Claude observation among the most recently active Cezar runs, or `null` when none carries one. */
export async function readCezarClaudeObservation(o: CezarReadOptions): Promise<ClaudeObservation | null> {
  const f = o.fetchImpl ?? fetch;
  const base = apiBase(o.baseUrl);
  const timeoutMs = o.timeoutMs ?? 10_000;
  const index = await getJson(f, `${base}/workspace/runs-index`, timeoutMs);
  const runs = typeof index === 'object' && index !== null && Array.isArray((index as { runs?: unknown }).runs) ? (index as { runs: unknown[] }).runs : undefined;
  if (!runs) throw new QueryError('Cezar runs-index 형식 오류');
  const recent = runs
    .filter((r): r is { projectId: string; id: string; lastActivityAt?: unknown } => typeof r === 'object' && r !== null && typeof (r as { projectId?: unknown }).projectId === 'string' && typeof (r as { id?: unknown }).id === 'string')
    .filter((r) => /^[\w.-]+$/.test(r.projectId) && /^[\w-]+$/.test(r.id))
    .sort((a, b) => String(b.lastActivityAt ?? '').localeCompare(String(a.lastActivityAt ?? '')))
    .slice(0, o.maxRuns ?? 12);
  let best: ClaudeObservation | null = null;
  let failures = 0;
  await Promise.all(
    recent.map(async (r) => {
      let rec: unknown;
      try {
        rec = await getJson(f, `${base}/p/${encodeURIComponent(r.projectId)}/runs/${encodeURIComponent(r.id)}`, timeoutMs);
      } catch {
        failures++;
        return;
      }
      if (typeof rec !== 'object' || rec === null || (rec as { runner?: unknown }).runner !== 'claude') return;
      const obs = fromCezarLiveUsage((rec as { liveUsage?: unknown }).liveUsage, o.accountKey);
      if (obs && (!best || Date.parse(obs.observedAt) > Date.parse(best.observedAt))) best = obs;
    }),
  );
  if (!best && recent.length > 0 && failures === recent.length) throw new QueryError('Cezar 태스크 기록을 읽지 못함');
  return best;
}
