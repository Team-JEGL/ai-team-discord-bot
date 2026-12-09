/**
 * `/usage`, `/agents` and change notifications to #usage — from official Cezar
 * data only: `GET /providers/status`, run records (`usageLimitHolds`,
 * `autoResumeAt`/`autoResumeReason`, `liveUsage.limits`) and the manager's
 * `resumeAt`. Token counts and remaining quota are not exposed by Cezar 0.20.0
 * and are never computed or guessed here.
 */
import type { APIEmbed } from 'discord.js';
import { safeText } from '../../discord/render.js';
import type { SseEvent } from '../../cezar/events.js';
import type { BotReply, Feature, FeatureContext } from '../types.js';
import { NOT_EXPOSED, runRecordSchema, runTitle, type ProviderStatus, type RunRecord } from './contract.js';
import {
  LIVE_STATUSES,
  readActiveRuns,
  readManagerResumeAt,
  readProviders,
  readRunsIndex,
  settle,
  TEAM_PROVIDERS,
  usageRelevant,
  type ActiveRun,
  type Ctx,
} from './data.js';
import { formatIso } from './schedule.js';
import {
  defaultSubscriptionCollector,
  fitEmbeds,
  renderSubscriptionEmbeds,
  subscriptionFailureEmbed,
  SubscriptionUsageSource,
  type SubscriptionCollector,
} from './subscription.js';

export interface LimitState {
  active: boolean;
  /** The latest resume/hold-until time Cezar states (never computed). */
  until: string | undefined;
  /** What says so, e.g. `자동 재개(usage_limit)` / `계정 보류 acct-1`. */
  sources: string[];
}

export interface UsageWindowView {
  window: string;
  /** Percent as Cezar reports it (utilization × 100). */
  usedPct: number;
  resetsAt: string;
  at: string | undefined;
}

export interface AgentUsage {
  provider: string;
  /** `undefined` when `/providers/status` could not be read or does not list the provider. */
  status: string | undefined;
  enabled: boolean | undefined;
  hint: string | undefined;
  limit: LimitState;
  windows: UsageWindowView[];
  running: ActiveRun[];
}

export interface UsageSnapshot {
  at: Date;
  providersOk: boolean;
  runsOk: boolean;
  /** Every relevant run record was read (none failed, none skipped): "no limit" is then conclusive. */
  complete: boolean;
  skipped: number;
  agents: AgentUsage[];
  manager: { ok: boolean; resumeAt: string | undefined };
}

const later = (a: string | undefined, b: string) => (a === undefined || Date.parse(b) > Date.parse(a) ? b : a);

/** A run's usage-limit state as Cezar records it; only future times count as active. */
export function runLimit(r: RunRecord, now: Date): LimitState {
  const t = now.getTime();
  let until: string | undefined;
  const sources: string[] = [];
  if (r.autoResumeReason === 'usage_limit' && r.autoResumeAt && Date.parse(r.autoResumeAt) > t) {
    until = later(until, r.autoResumeAt);
    sources.push('자동 재개 대기(usage_limit)');
  }
  for (const h of r.usageLimitHolds ?? []) {
    if (Date.parse(h.until) > t) {
      until = later(until, h.until);
      sources.push(`계정 보류 ${h.account}`);
    }
  }
  return { active: sources.length > 0, until, sources };
}

export async function collectUsage(ctx: Ctx): Promise<UsageSnapshot> {
  const now = ctx.now();
  const [providers, index, manager] = await Promise.all([settle(readProviders(ctx)), settle(readRunsIndex(ctx)), settle(readManagerResumeAt(ctx))]);
  let runs: ActiveRun[] = [];
  let skipped = 0;
  if (index.ok) {
    const r = await readActiveRuns(ctx, index.value, usageRelevant(now));
    runs = r.runs;
    skipped = r.skipped;
  }
  const names = new Set<string>(TEAM_PROVIDERS);
  const pmap = new Map<string, ProviderStatus>();
  if (providers.ok) {
    for (const p of providers.value) {
      pmap.set(p.provider, p);
      if (p.status === 'connected') names.add(p.provider);
    }
  }
  for (const r of runs) if (r.record?.runner && LIVE_STATUSES.has(r.record.status)) names.add(r.record.runner);

  const agents: AgentUsage[] = [...names].map((provider) => {
    const mine = runs.filter((r) => r.record?.runner === provider);
    const limit: LimitState = { active: false, until: undefined, sources: [] };
    const windows = new Map<string, UsageWindowView>();
    for (const r of mine) {
      const l = runLimit(r.record!, now);
      if (l.active) {
        limit.active = true;
        if (l.until) limit.until = later(limit.until, l.until);
        for (const s of l.sources) if (!limit.sources.includes(s)) limit.sources.push(s);
      }
      if (r.record!.status !== 'running') continue;
      for (const w of r.record!.liveUsage?.limits ?? []) {
        const prev = windows.get(w.window);
        const at = r.record!.liveUsage?.at;
        if (!prev || (at !== undefined && (prev.at === undefined || Date.parse(at) > Date.parse(prev.at)))) {
          windows.set(w.window, { window: w.window, usedPct: Math.round(w.utilization * 1000) / 10, resetsAt: w.resetsAt, at });
        }
      }
    }
    const p = pmap.get(provider);
    return {
      provider,
      status: p?.status,
      enabled: p?.enabled,
      hint: p?.hint,
      limit,
      windows: [...windows.values()],
      running: mine.filter((r) => r.record?.status === 'running'),
    };
  });
  return {
    at: now,
    providersOk: providers.ok,
    runsOk: index.ok,
    complete: index.ok && skipped === 0 && runs.every((r) => r.record !== undefined),
    skipped,
    agents,
    manager: manager.ok ? { ok: true, resumeAt: manager.value } : { ok: false, resumeAt: undefined },
  };
}

function availability(a: AgentUsage, s: UsageSnapshot): string {
  if (!s.providersOk) return '확인 실패 (/providers/status 응답 없음)';
  if (a.status === undefined) return '확인 불가 (Cezar 제공자 목록에 없음)';
  const en = a.enabled === false ? ' · 비활성화됨' : '';
  return `${a.status === 'connected' ? '🟢' : '⚪'} ${a.status}${en}`;
}

function limitLine(a: AgentUsage, s: UsageSnapshot, tz: string): string {
  if (a.limit.active) return `🔴 한도 도달 — ${a.limit.until ? `해제/재개 예정 ${formatIso(a.limit.until, tz)} (Cezar 표시)` : '해제 시각 확인 불가'} · ${a.limit.sources.join(', ')}`;
  if (!s.runsOk) return '확인 실패 (태스크 목록 응답 없음)';
  return s.complete ? 'Cezar가 보고한 한도 없음' : 'Cezar가 보고한 한도 없음 (일부 태스크 미확인)';
}

function windowLines(a: AgentUsage, tz: string): string {
  if (a.windows.length === 0) return '사용률 창: 확인 불가 (실행 중 태스크의 Cezar liveUsage 없음)';
  return a.windows.map((w) => `사용률 창 ${w.window}: ${w.usedPct}% · 초기화 ${formatIso(w.resetsAt, tz)} (Cezar liveUsage)`).join('\n');
}

export function renderUsage(s: UsageSnapshot, tz: string): APIEmbed {
  const fields = s.agents.map((a) => ({
    name: safeText(a.provider, 256),
    value: safeText(
      [`연결: ${availability(a, s)}`, `사용 한도: ${limitLine(a, s, tz)}`, windowLines(a, tz), `토큰 사용량 · 잔여 한도: ${NOT_EXPOSED}`].join('\n'),
      1024,
    ),
  }));
  fields.push({
    name: '매니저 세션',
    value: !s.manager.ok
      ? '확인 실패 (매니저 메시지 응답 없음)'
      : s.manager.resumeAt
        ? `🔴 사용 한도로 일시 중지 — 재개 예정 ${formatIso(s.manager.resumeAt, tz)} (Cezar 표시)`
        : '사용 한도 중지 없음 (최근 메시지 기준)',
  });
  return {
    title: '에이전트 사용량 · 한도',
    color: s.agents.some((a) => a.limit.active) || s.manager.resumeAt ? 0xe74c3c : 0x3498db,
    fields: fields.slice(0, 25),
    footer: {
      text: safeText(
        `출처: GET /providers/status · 태스크 기록(usageLimitHolds, autoResumeAt, liveUsage.limits) · 매니저 메시지 resumeAt. 잔여 한도는 계산하지 않습니다.${s.skipped > 0 ? ` 최근 태스크 외 ${s.skipped}건 미확인.` : ''}`,
        2048,
      ),
    },
    timestamp: s.at.toISOString(),
  };
}

export function renderAgents(s: UsageSnapshot): APIEmbed {
  const fields = s.agents.map((a) => {
    const runs = a.running.slice(0, 8).map((r) => `• ${runTitle(r.entry)} — \`${r.entry.projectId}\``);
    if (a.running.length > 8) runs.push(`… 외 ${a.running.length - 8}건`);
    return {
      name: safeText(a.provider, 256),
      value: safeText([`연결: ${availability(a, s)}`, `실행 중 태스크 ${a.running.length}건`, ...runs].join('\n'), 1024),
    };
  });
  return {
    title: '에이전트',
    color: 0x3498db,
    fields: fields.slice(0, 25),
    footer: {
      text: safeText(
        `출처: GET /providers/status · 실행 중 태스크의 runner.${s.runsOk ? '' : ' 태스크 목록 확인 실패.'}${s.skipped > 0 ? ` 최근 태스크 외 ${s.skipped}건 미확인.` : ''}`,
        2048,
      ),
    },
    timestamp: s.at.toISOString(),
  };
}

const STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS ops_usage_state (
  entity TEXT PRIMARY KEY,
  signature TEXT NOT NULL,
  seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
`;

interface Change {
  entity: string;
  signature: string;
  /** Post on the very first observation too (a limit that is already active). */
  announceInitial: boolean;
  /** May this observation replace the stored one? (false = data incomplete, keep the old state) */
  conclusive: boolean;
  text: (previous: string | undefined) => string | undefined;
}

/** Diffs official usage state against the last persisted state; posts only on change, keyed per change. */
export class UsageWatch {
  constructor(
    private readonly ctx: Pick<FeatureContext, 'store' | 'notifier' | 'now' | 'config'>,
  ) {
    ctx.store.db.exec(STATE_SCHEMA);
  }

  private get(entity: string): { signature: string; seq: number } | undefined {
    const r = this.ctx.store.db.prepare('SELECT signature, seq FROM ops_usage_state WHERE entity = ?').get(entity) as { signature: string; seq: number } | undefined;
    return r ? { signature: String(r.signature), seq: Number(r.seq) } : undefined;
  }

  private set(entity: string, signature: string, seq: number): void {
    this.ctx.store.db
      .prepare(
        'INSERT INTO ops_usage_state (entity, signature, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(entity) DO UPDATE SET signature = excluded.signature, seq = excluded.seq, updated_at = excluded.updated_at',
      )
      .run(entity, signature, seq, this.ctx.now().toISOString());
  }

  changes(s: UsageSnapshot): Change[] {
    const tz = this.ctx.config.features.dailyReport.timeZone;
    const out: Change[] = [];
    if (s.providersOk) {
      for (const a of s.agents) {
        if (a.status === undefined) continue;
        const sig = `${a.status}|${a.enabled === false ? 'disabled' : 'enabled'}`;
        out.push({
          entity: `provider:${a.provider}`,
          signature: sig,
          announceInitial: false,
          conclusive: true,
          text: (prev) => {
            const [ps] = (prev ?? '').split('|');
            const relevant = (TEAM_PROVIDERS as readonly string[]).includes(a.provider) || ps === 'connected' || a.status === 'connected';
            if (!relevant) return undefined;
            return `🔄 **에이전트 상태 변경 · ${a.provider}**\n${prev ?? '?'} → ${sig}${a.hint ? `\n안내: ${a.hint}` : ''}`;
          },
        });
      }
    }
    if (s.runsOk) {
      for (const a of s.agents) {
        out.push({
          entity: `limit:${a.provider}`,
          signature: a.limit.active ? 'active' : 'none',
          announceInitial: a.limit.active,
          // "No limit" is only trusted when every relevant run record was read.
          conclusive: a.limit.active || s.complete,
          text: () =>
            a.limit.active
              ? `🔴 **사용 한도 도달 · ${a.provider}**\n${a.limit.until ? `해제/재개 예정: ${formatIso(a.limit.until, tz)} (Cezar 표시)` : '해제 시각: 확인 불가'}\n근거: ${a.limit.sources.join(', ')}`
              : `🟢 **사용 한도 해제 · ${a.provider}**\nCezar 태스크 기록에 진행 중인 한도가 더 이상 없습니다.`,
        });
      }
    }
    if (s.manager.ok) {
      out.push({
        entity: 'limit:manager',
        signature: s.manager.resumeAt ? 'active' : 'none',
        announceInitial: s.manager.resumeAt !== undefined,
        conclusive: true,
        text: () =>
          s.manager.resumeAt
            ? `🔴 **매니저 세션 사용 한도** — 재개 예정 ${formatIso(s.manager.resumeAt, tz)} (Cezar 표시)`
            : '🟢 **매니저 세션 사용 한도 해제** — 최근 메시지에 재개 대기 표시가 없습니다.',
      });
    }
    return out;
  }

  /** Posts every change once (key `ops:usage:<entity>:<seq>`); a failed post is retried on the next check. */
  async apply(s: UsageSnapshot): Promise<string[]> {
    const channelId = this.ctx.config.discord.channels.usage;
    const posted: string[] = [];
    for (const c of this.changes(s)) {
      const prev = this.get(c.entity);
      if (prev?.signature === c.signature || !c.conclusive) continue;
      const seq = (prev?.seq ?? 0) + 1;
      const text = prev === undefined && !c.announceInitial ? undefined : c.text(prev?.signature);
      if (text !== undefined) {
        const key = `ops:usage:${c.entity}:${seq}`;
        const r = await this.ctx.notifier.post({ channelId, key, text });
        if (r.status === 'failed' || r.status === 'rate-limited') continue;
        if (r.status === 'sent') posted.push(key);
      }
      this.set(c.entity, c.signature, seq);
    }
    return posted;
  }
}

export interface UsageFeature extends Feature {
  check(): Promise<string[]>;
}

/** A `run` frame that could change usage-limit state soon triggers a (debounced) check. */
function mentionsLimit(data: string): boolean {
  if (!data.includes('usageLimitHolds') && !data.includes('usage_limit')) return false;
  try {
    const parsed = runRecordSchema.safeParse(JSON.parse(data));
    return parsed.success && (parsed.data.usageLimitHolds !== undefined || parsed.data.autoResumeReason === 'usage_limit');
  } catch {
    return false;
  }
}

export interface UsageFeatureDeps {
  /** Overrides the subscription collector (tests); default runs the read-only CLI queries. */
  subscription?: SubscriptionCollector;
}

export function createUsageFeature(ctx: FeatureContext, deps: UsageFeatureDeps = {}): UsageFeature {
  const watch = new UsageWatch(ctx);
  const sub = ctx.config.features.subscriptionUsage;
  const subscription = sub.enabled || deps.subscription
    ? new SubscriptionUsageSource(ctx.store.db, deps.subscription ?? defaultSubscriptionCollector(sub, ctx.config.cezar.apiUrl), ctx.now)
    : undefined;
  const tz = ctx.config.features.dailyReport.timeZone;
  const log = ctx.logger.child({ component: 'ops-usage' });
  const channelId = ctx.config.discord.channels.usage;
  let timer: NodeJS.Timeout | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;

  const check = async () => watch.apply(await collectUsage(ctx));
  const tick = () => {
    if (running) return;
    running = check()
      .catch((err: unknown) => log.warn('usage check failed', { err }))
      .finally(() => {
        running = undefined;
      });
  };
  const watching = channelId !== undefined;

  return {
    check,
    async onCommand(inv): Promise<BotReply> {
      if (inv.name === 'agents') return { embeds: [renderAgents(await collectUsage(ctx))] };
      // The Cezar view and the subscription query run side by side; neither can fail the other.
      const [s, limits] = await Promise.all([
        collectUsage(ctx),
        subscription?.get().then(
          (r) => renderSubscriptionEmbeds(r, ctx.now()),
          (err: unknown) => {
            log.warn('subscription usage query failed', { err: err instanceof Error ? err.name : 'error' });
            return [subscriptionFailureEmbed(ctx.now())];
          },
        ),
      ]);
      return { embeds: fitEmbeds([renderUsage(s, tz), ...(limits ?? [])]) };
    },
    onEvent(ev: SseEvent) {
      if (!watching || ev.event !== 'run' || !mentionsLimit(ev.data)) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(tick, 5_000);
      debounce.unref?.();
    },
    start() {
      if (!watching) return;
      timer = setInterval(tick, ctx.config.features.usageIntervalMs);
      timer.unref?.();
      debounce = setTimeout(tick, 15_000);
      debounce.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      if (debounce) clearTimeout(debounce);
      await running;
    },
  };
}
