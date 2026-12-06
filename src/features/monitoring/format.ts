import { isSafePublicLink } from '../../config.js';
import { redact } from '../../log.js';
import { safeText } from '../../discord/render.js';
import type { RunIndexEntry, RunRecord } from './contract.js';

export const STATUS_LABEL: Record<string, string> = {
  queued: '대기열',
  running: '실행 중',
  waiting: '응답/조치 대기',
  review: '리뷰 대기',
  done: '완료',
  failed: '실패',
  cancelled: '중단됨',
};

export const STATUS_ICON: Record<string, string> = {
  queued: '⏳',
  running: '▶️',
  waiting: '❓',
  review: '👀',
  done: '✅',
  failed: '❌',
  cancelled: '⏹️',
};

export function statusLabel(status: string): string {
  return `${STATUS_ICON[status] ?? '•'} ${STATUS_LABEL[status] ?? status}`;
}

export const TERMINAL: ReadonlySet<string> = new Set(['done', 'failed', 'cancelled', 'review']);
/** Statuses `POST /runs/:id/cancel` acts on (queue removal or active run). */
export const STOPPABLE: ReadonlySet<string> = new Set(['queued', 'running', 'waiting']);
/** Cezar 0.20.0 `CONTINUABLE_STATUSES` (dist/workflows/run.js). */
export const CONTINUABLE: ReadonlySet<string> = new Set(['done', 'failed', 'cancelled', 'review']);

/**
 * Local filesystem paths never leave the host: home/system absolute paths and
 * Windows drive paths are replaced before any text is posted.
 */
export function hidePaths(text: string): string {
  return text
    .replace(/(?<![\w.:/~-])(?:~(?=\/)|\/(?:home|Users|root|tmp|var|opt|mnt|srv|etc|usr|private|media|snap|nix))(?:\/[^\s'"`<>()|,;]*)?/g, '[경로]')
    .replace(/(?<![\w])[A-Za-z]:\\[^\s'"`<>|]*/g, '[경로]');
}

/** Free text from Cezar for Discord: paths hidden, secrets masked, mentions neutralised, clipped. */
export function clean(text: string | undefined | null, max: number): string {
  if (!text) return '';
  return safeText(hidePaths(redact(text).replace(/\s+/g, ' ').trim()), max);
}

export function runTitle(r: Pick<RunRecord | RunIndexEntry, 'title' | 'titleSummary' | 'id'>): string {
  return clean(r.title || r.titleSummary || r.id.slice(0, 8), 120) || r.id.slice(0, 8);
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

export function age(iso: string | undefined, now: Date): string {
  if (!iso) return '?';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '?';
  const s = Math.max(0, Math.round((now.getTime() - t) / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86_400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86_400)}일 전`;
}

/** Absolute time for Discord, rendered in the reader's locale (`<t:…:f>`). */
export function when(iso: string | undefined): string {
  if (!iso) return '?';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '?' : `<t:${Math.floor(t / 1000)}:f>`;
}

export function diffStatText(d: { adds: number; dels: number; files: number } | undefined): string | undefined {
  return d ? `${d.files} files, +${d.adds} / -${d.dels}` : undefined;
}

const GITHUB_PR = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;

export function isGithubPrUrl(url: string | undefined): url is string {
  return typeof url === 'string' && GITHUB_PR.test(url) && isSafePublicLink(url);
}

/** `https://github.com/<owner>/<repo>` (no `.git`) when the project's repoUrl is one. */
export function githubRepoBase(repoUrl: string | undefined): string | undefined {
  if (!repoUrl) return undefined;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(repoUrl.trim());
  if (!m) return undefined;
  const base = `https://github.com/${m[1]}/${m[2]}`;
  return isSafePublicLink(base) ? base : undefined;
}

/** Every distinct GitHub PR link derivable from the run: pullRequestUrl, prRefs (url or repo + number). */
export function prLinks(r: Pick<RunRecord, 'pullRequestUrl' | 'prRefs' | 'prNumber'>, repoUrl: string | undefined): string[] {
  const out = new Set<string>();
  if (isGithubPrUrl(r.pullRequestUrl)) out.add(r.pullRequestUrl);
  const base = githubRepoBase(repoUrl);
  for (const ref of r.prRefs ?? []) {
    if (isGithubPrUrl(ref.url)) out.add(ref.url);
    else if (base) out.add(`${base}/pull/${ref.number}`);
  }
  if (out.size === 0 && base && r.prNumber !== undefined) out.add(`${base}/pull/${r.prNumber}`);
  return [...out].slice(0, 5);
}

/**
 * Cezar's own deep link (dist/webhooks/links.js: `/p/<project>/tasks/<id>` on the
 * public URL) — only when CEZAR_PUBLIC_URL is configured.
 */
export function cezarTaskLink(publicUrl: string | undefined, projectId: string, runId: string): string | undefined {
  if (!publicUrl || redact(publicUrl) !== publicUrl || redact(projectId) !== projectId || redact(runId) !== runId) return undefined;
  const link = `${publicUrl}/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(runId)}`;
  return isSafePublicLink(link) ? link : undefined;
}

export function isUsageLimitWait(r: Pick<RunRecord, 'autoResumeReason' | 'usageLimitHolds'>): boolean {
  return r.autoResumeReason === 'usage_limit' || (r.usageLimitHolds?.length ?? 0) > 0;
}

/** YYYY-MM-DD of `d` in `timeZone`. */
export function dayIn(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
