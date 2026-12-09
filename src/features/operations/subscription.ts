/**
 * `/usage` — subscription usage limits (Codex / Claude Code / agy) as Discord
 * embeds. Collection lives in `src/usage-limits` (no Discord dependency); this
 * file persists the last report in SQLite and renders fresh collection results.
 */
import type { APIEmbed, APIEmbedField } from 'discord.js';
import type { DatabaseSync } from 'node:sqlite';
import { safeText } from '../../discord/render.js';
import { collectSubscriptionUsage, expireIfReset } from '../../usage-limits/collect.js';
import type { LimitWindow, ToolUsage, UsageReport } from '../../usage-limits/schema.js';
import { formatDuration, formatLocal } from './schedule.js';

/** Reset times are always shown in KST, as the operators asked. */
export const KST = 'Asia/Seoul';

const CACHE_SCHEMA = `
CREATE TABLE IF NOT EXISTS ops_subscription_usage_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  report TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export type SubscriptionCollector = () => Promise<UsageReport>;

export function defaultSubscriptionCollector(
  cfg: { codexBin: string; agyBin: string; claudeBin: string; timeoutMs: number; claudeStateFile?: string | undefined; claudeConfigDir?: string | undefined },
  cezarUrl?: string,
): SubscriptionCollector {
  return () =>
    collectSubscriptionUsage({
      codexBin: cfg.codexBin,
      agyBin: cfg.agyBin,
      claudeBin: cfg.claudeBin,
      timeoutMs: cfg.timeoutMs,
      claudeStoreFile: cfg.claudeStateFile,
      claudeConfigDir: cfg.claudeConfigDir,
      cezarUrl,
    });
}

/**
 * Serves the latest report: a fresh query at most every `minIntervalMs` (concurrent
 * callers share one in-flight query), the previous report persisted as the cache.
 */
export class SubscriptionUsageSource {
  private last: UsageReport | undefined;
  private lastAt = 0;
  private inflight: Promise<UsageReport> | undefined;

  constructor(
    private readonly db: DatabaseSync,
    private readonly collect: SubscriptionCollector,
    private readonly now: () => Date,
    private readonly minIntervalMs = 30_000,
  ) {
    db.exec(CACHE_SCHEMA);
  }

  get(): Promise<UsageReport> {
    const now = this.now();
    if (this.last && now.getTime() - this.lastAt < this.minIntervalMs) {
      return Promise.resolve({
        ...this.last,
        tools: this.last.tools.map((tool) => {
          const limits = tool.limits.map((w) => expireIfReset(w, now));
          if (tool.status === 'OK' && limits.every((w) => w.usedPercent === null)) {
            return { ...tool, limits, status: 'UNKNOWN', error: 'USAGE_WINDOW_EXPIRED' };
          }
          return { ...tool, limits };
        }),
      });
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.collect()
      .then((r) => {
        this.last = r;
        this.lastAt = this.now().getTime();
        this.db
          .prepare('INSERT INTO ops_subscription_usage_cache (id, report, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET report = excluded.report, updated_at = excluded.updated_at')
          .run(JSON.stringify(r), r.generatedAt);
        return r;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }
}

// --- Rendering -------------------------------------------------------------

const BAR_CELLS = 10;

/** `███████░░░` for a used percentage; `null` → N/A. */
export function progressBar(usedPercent: number | null): string {
  if (usedPercent === null) return '`' + '·'.repeat(BAR_CELLS) + '`';
  const filled = Math.min(BAR_CELLS, Math.max(0, Math.round(usedPercent / (100 / BAR_CELLS))));
  return '`' + '█'.repeat(filled) + '░'.repeat(BAR_CELLS - filled) + '`';
}

const pct = (n: number | null) => (n === null ? 'N/A' : `${Number.isInteger(n) ? n : n.toFixed(1)}%`);
const kst = (iso: string) => `${formatLocal(new Date(iso), KST)} KST`;

export function resetLine(resetsAt: string | null, now: Date): string {
  if (resetsAt === null) return '초기화: N/A';
  const t = Date.parse(resetsAt);
  if (!Number.isFinite(t)) return '초기화: N/A';
  const left = t - now.getTime();
  return left > 0 ? `초기화: ${kst(resetsAt)} · ${formatDuration(left)} 후` : `초기화: ${kst(resetsAt)} · 시각 지남 (재조회 필요)`;
}

function windowField(w: LimitWindow, now: Date): APIEmbedField {
  const scope = w.scopeKind === 'account' ? w.scope : `${w.scope}${w.models.length > 0 ? ` (${w.models.join(', ')})` : ''}`;
  const reached = w.limitReached === true ? ' 🔴 한도 도달' : w.usedPercent !== null && w.usedPercent >= 80 ? ' 🟡' : '';
  const absolute = w.used !== null && w.limit !== null ? `${w.used} / ${w.limit}${w.unit ? ` ${w.unit}` : ''}` : 'N/A';
  const observed = w.observedAt ? observedLine(w, now) : undefined;
  if (w.expired) {
    return {
      name: safeText(`${w.label} · ${scope} · ⏱ 만료`, 256),
      value: safeText([`${progressBar(null)} 만료 — 초기화 이후 새 관측 없음 (이전 수치는 현재 값이 아님)`, resetLine(w.resetsAt, now), observed].filter(Boolean).join('\n'), 1024),
    };
  }
  return {
    name: safeText(`${w.label} · ${scope}`, 256),
    value: safeText(
      [`${progressBar(w.usedPercent)} ${w.usedPercent === null ? 'UNKNOWN' : pct(w.usedPercent)}${reached}`, `사용 ${pct(w.usedPercent)} · 잔여 ${pct(w.remainingPercent)}`, `사용량 / 한도: ${absolute}`, resetLine(w.resetsAt, now), observed]
        .filter(Boolean)
        .join('\n'),
      1024,
    ),
  };
}

/** `관측: 2026-12-09 08:36 KST (12분 전) · Cezar 태스크 기록 · 유효` */
export function observedLine(w: LimitWindow, now: Date): string {
  const at = w.observedAt!;
  const age = Math.max(0, now.getTime() - Date.parse(at));
  return `관측: ${kst(at)} (${formatDuration(age)} 전) · ${w.observedSource ?? '출처 미상'} · ${w.expired ? '만료' : '유효'}`;
}

function color(t: ToolUsage): number {
  if (t.status === 'N/A') return 0x95a5a6;
  if (t.status === 'UNKNOWN') return 0xe67e22;
  if (t.limits.some((l) => l.limitReached === true)) return 0xe74c3c;
  if (t.limits.some((l) => (l.usedPercent ?? 0) >= 80)) return 0xf1c40f;
  return 0x2ecc71;
}

function statusLine(t: ToolUsage): string {
  switch (t.status) {
    case 'OK': {
      const how = t.limits.some((l) => l.observedAt) ? '유효한 최근 관측값' : '실시간 조회 성공';
      return t.limits.some((l) => l.limitReached === true) ? `🔴 **OK** · ${how} · 한도 도달 항목 있음` : `🟢 **OK** · ${how}`;
    }
    case 'N/A':
      return t.tool === 'claude' ? '⚪ **N/A** · 유효한 관측값 없음' : `⚪ **N/A** · ${t.source.note ?? '조회 인터페이스 없음'}`;
    case 'UNKNOWN':
      return [
        `🟠 **UNKNOWN** · 조회 실패: ${t.error ?? '원인 미상'}`,
        t.fromCache && t.lastSuccessAt ? `⚠️ 아래 수치는 **캐시** — 마지막 성공 조회 ${kst(t.lastSuccessAt)} 기준 (현재 값 아님)` : t.limits.length === 0 ? '캐시 없음 — 표시할 수치 없음' : null,
      ].filter(Boolean).join('\n');
  }
}

export function renderToolEmbed(t: ToolUsage, now: Date): APIEmbed {
  const meta = [
    t.plan ? `요금제: ${t.plan}` : undefined,
    t.usageAllowed === null ? undefined : `현재 사용 가능: ${t.usageAllowed ? '예' : '아니오'}`,
    `CLI ${t.cliVersion ?? '버전 확인 불가'}`,
    t.tool === 'claude'
      ? `출처: ${t.source.interface} — rate_limit_event는 Claude Code 공식 문서에 없는 필드(비공식), statusline rate_limits는 공식 문서 필드`
      : `출처: ${t.source.interface}${t.status === 'N/A' ? '' : t.source.official ? ' (공식)' : ' (비공식)'}`,
  ].filter((x): x is string => x !== undefined);
  const fields: APIEmbedField[] = t.limits.map((w) => windowField(w, now));
  // Always say something about the 5-hour and weekly windows, even when not reported.
  for (const [kind, label] of [['five_hour', '5시간'], ['weekly', '주간']] as const) {
    if (!t.limits.some((l) => l.window === kind)) fields.push({ name: `${label} · N/A`, value: t.status === 'UNKNOWN' && !t.fromCache ? '조회 실패 (UNKNOWN)' : '제공되지 않음' });
  }
  if (t.notes.length > 0) fields.push({ name: '참고', value: safeText(t.notes.map((n) => `• ${n}`).join('\n'), 1024) });
  const lastOk = t.lastSuccessAt ? kst(t.lastSuccessAt) : '없음';
  const observed = t.limits.some((l) => l.observedAt);
  return {
    title: safeText(`${t.displayName} · 구독 사용 한도`, 256),
    description: safeText([statusLine(t), meta.join(' · ')].join('\n'), 4096),
    color: color(t),
    fields: fields.slice(0, 25),
    footer: { text: safeText(observed ? `마지막 조회 ${kst(t.fetchedAt)} · 마지막 유효 수집 ${lastOk}` : `마지막 조회 ${kst(t.fetchedAt)} · 마지막 성공 조회 ${lastOk}`, 2048) },
    timestamp: t.fetchedAt,
  };
}

export function renderSubscriptionEmbeds(r: UsageReport, now: Date): APIEmbed[] {
  return r.tools.map((t) => renderToolEmbed(t, now));
}

/** When the whole collector is unavailable (should not happen: tools are isolated). */
export function subscriptionFailureEmbed(now: Date): APIEmbed {
  return {
    title: '구독 사용 한도',
    description: '🟠 **UNKNOWN** · 사용량 수집기를 실행하지 못했습니다.',
    color: 0xe67e22,
    footer: { text: `마지막 조회 ${formatLocal(now, KST)} KST` },
    timestamp: now.toISOString(),
  };
}

/** Characters Discord counts toward the 6000-per-message embed total. */
export function embedSize(e: APIEmbed): number {
  return (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0) + (e.author?.name.length ?? 0) + (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
}

const TRIMMED = '\n… 일부 항목 생략 (Discord 길이 제한)';

/**
 * Keeps a reply within Discord's 10-embed / 6000-character limit so the whole
 * reply is never rejected: the first `keep` embeds are untouched; fields of the
 * later ones are dropped from the end (with a marker), then whole embeds.
 */
export function fitEmbeds(embeds: APIEmbed[], keep = 1, max = 5_900): APIEmbed[] {
  const out: APIEmbed[] = embeds.slice(0, 10).map((e) => (e.fields ? { ...e, fields: [...e.fields] } : { ...e }));
  const total = () => out.reduce((n, e) => n + embedSize(e), 0);
  while (total() > max && out.length > keep) {
    const last = out[out.length - 1]!;
    if (last.fields && last.fields.length > 0) {
      last.fields.pop();
      if (!last.description?.endsWith(TRIMMED)) last.description = `${last.description ?? ''}${TRIMMED}`;
    } else out.pop();
  }
  return out;
}
