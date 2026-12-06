/**
 * `/report` and the scheduled daily report to #daily-report
 * (config.features.dailyReport.time in its IANA zone, default 22:00 Asia/Seoul).
 */
import type { APIEmbed } from 'discord.js';
import type { MergePrCard } from '../../cezar/contract.js';
import { safeText } from '../../discord/render.js';
import type { BotReply, Feature, FeatureContext } from '../types.js';
import { projectsSchema, runPath, runRecordSchema, runTitle, type ProviderStatus, type RunIndexEntry } from './contract.js';
import { readActiveRuns, readProviders, readRunsIndex, settle, TEAM_PROVIDERS, type Ctx } from './data.js';
import { formatIso, formatLocal, localDate, nextFireTime, zonedTimeToUtc } from './schedule.js';

const DAY_MS = 86_400_000;

type Section<T> = { ok: true; value: T } | { ok: false; error: string };

export interface DailyReport {
  date: string;
  windowStart: Date;
  windowEnd: Date;
  timeZone: string;
  runs: Section<{ done: RunIndexEntry[]; failed: RunIndexEntry[]; cancelled: RunIndexEntry[]; inProgress: RunIndexEntry[]; queued: RunIndexEntry[] }>;
  errors: Array<{ entry: RunIndexEntry; error: string | undefined }>;
  prsCreated: Section<Array<{ projectId: string; number: number; url: string | undefined; run: string }>>;
  prsMerged: Section<MergePrCard[]>;
  approvals: Section<{ cards: MergePrCard[]; pendingActions: number | undefined }>;
  questions: Section<{ managerPending: number | undefined; runs: Array<{ entry: RunIndexEntry; question: string | undefined }> }>;
  projects: Section<Array<{ id: string; name: string; done: number; failed: number; active: number }>>;
  agents: Section<ProviderStatus[]>;
}

const inWindow = (iso: string | undefined, a: Date, b: Date) => {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= a.getTime() && t <= b.getTime();
};

/** Merge-pr cards marked done whose proposal falls in the window (Cezar records no decision time). */
async function readMerged(ctx: Ctx, start: Date, end: Date): Promise<MergePrCard[]> {
  const out: MergePrCard[] = [];
  let before: number | undefined;
  for (let page = 0; page < ctx.config.historyPages; page += 1) {
    const res = await ctx.cezar.listMessages(ctx.managerId, before === undefined ? { limit: 100 } : { limit: 100, before });
    for (const c of res.cards) if (c.status === 'done' && inWindow(c.at, start, end)) out.push(c);
    const oldestCard = res.cards.reduce<number | undefined>((m, c) => (m === undefined ? Date.parse(c.at) : Math.min(m, Date.parse(c.at))), undefined);
    if (!res.hasMore || res.oldestSeq === undefined || (oldestCard !== undefined && oldestCard < start.getTime())) break;
    before = res.oldestSeq;
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export async function buildDailyReport(ctx: Ctx, date?: string): Promise<DailyReport> {
  const end = ctx.now();
  const start = new Date(end.getTime() - DAY_MS);
  const tz = ctx.config.features.dailyReport.timeZone;
  const [index, providers, projects, merged, pending, managers] = await Promise.all([
    settle(readRunsIndex(ctx)),
    settle(readProviders(ctx)),
    settle(ctx.http.get('/projects', projectsSchema)),
    settle(readMerged(ctx, start, end)),
    settle(ctx.cezar.listMessages(ctx.managerId, { pending: true, limit: 100 })),
    settle(ctx.cezar.listManagers()),
  ]);
  const manager = managers.ok ? managers.value.find((m) => m.id === ctx.managerId) : undefined;

  const report: DailyReport = {
    date: date ?? localDate(end, tz),
    windowStart: start,
    windowEnd: end,
    timeZone: tz,
    runs: { ok: false, error: 'runs-index' },
    errors: [],
    prsCreated: { ok: false, error: 'runs-index' },
    prsMerged: merged.ok ? { ok: true, value: merged.value } : merged,
    approvals: pending.ok ? { ok: true, value: { cards: pending.value.cards, pendingActions: manager?.pendingActions } } : pending,
    questions: { ok: false, error: 'runs-index' },
    projects: { ok: false, error: 'runs-index' },
    agents: providers.ok ? { ok: true, value: providers.value.filter((p) => (TEAM_PROVIDERS as readonly string[]).includes(p.provider) || p.status === 'connected') } : providers,
  };
  if (!index.ok) return report;

  const runs = index.value.filter((r) => r.archived !== true);
  const finished = (status: string) => runs.filter((r) => r.status === status && inWindow(r.finishedAt ?? r.lastActivityAt, start, end));
  const done = finished('done');
  const failed = finished('failed');
  const cancelled = finished('cancelled');
  const inProgress = runs.filter((r) => r.status === 'running' || r.status === 'waiting' || r.status === 'review');
  const queued = runs.filter((r) => r.status === 'queued');
  report.runs = { ok: true, value: { done, failed, cancelled, inProgress, queued } };

  report.prsCreated = {
    ok: true,
    value: runs.flatMap((r) =>
      (r.prRefs ?? []).filter((p) => p.origin === 'created' && inWindow(p.at, start, end)).map((p) => ({ projectId: r.projectId, number: p.number, url: p.url, run: runTitle(r) })),
    ),
  };

  // Failed-run error lines (bounded), and open run questions.
  const [errorRecords, waiting] = await Promise.all([
    Promise.all(
      failed.slice(0, 5).map(async (entry) => {
        const rec = await settle(ctx.http.get(runPath(entry.projectId, entry.id), runRecordSchema));
        return { entry, error: rec.ok ? rec.value.error : undefined };
      }),
    ),
    readActiveRuns(ctx, runs, (r) => r.status === 'waiting' || (r.awaitingAnswerSince !== undefined && r.status !== 'done' && r.status !== 'cancelled')),
  ]);
  report.errors = errorRecords;
  report.questions = {
    ok: true,
    value: {
      managerPending: manager?.pendingQuestions,
      runs: waiting.runs
        .filter((r) => r.record?.attentionRequest !== undefined || r.entry.awaitingAnswerSince !== undefined)
        .map((r) => ({ entry: r.entry, question: r.record?.attentionRequest?.questions[0]?.question })),
    },
  };

  const names = new Map<string, string>(projects.ok ? projects.value.projects.map((p) => [p.id, p.name ?? p.id]) : []);
  const ids = new Set<string>([...done, ...failed, ...inProgress, ...queued].map((r) => r.projectId));
  report.projects = {
    ok: true,
    value: [...ids].sort().map((id) => ({
      id,
      name: names.get(id) ?? id,
      done: done.filter((r) => r.projectId === id).length,
      failed: failed.filter((r) => r.projectId === id).length,
      active: [...inProgress, ...queued].filter((r) => r.projectId === id).length,
    })),
  };
  return report;
}

const FAIL = '조회 실패 (Cezar 응답 없음)';
const MAX_LINES = 6;

function listValue(lines: string[], empty: string): string {
  if (lines.length === 0) return empty;
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) shown.push(`… 외 ${lines.length - MAX_LINES}건`);
  return safeText(shown.join('\n'), 480);
}

const runLine = (r: RunIndexEntry) => `• ${runTitle(r)} — \`${r.projectId}\``;

export function renderDailyReport(r: DailyReport): APIEmbed {
  const tz = r.timeZone;
  const fields: Array<{ name: string; value: string }> = [];
  const add = (name: string, value: string) => fields.push({ name, value: value || '없음' });
  const runs = r.runs.ok ? r.runs.value : undefined;

  add(`✅ 완료 태스크 (${runs ? runs.done.length : '?'})`, runs ? listValue(runs.done.map(runLine), '없음') : FAIL);
  add(
    `🔄 진행 중 (${runs ? runs.inProgress.length : '?'})`,
    runs ? listValue(runs.inProgress.map((x) => `${runLine(x)} · ${x.status}`), '없음') : FAIL,
  );
  add(
    `❌ 실패 · 주요 오류 (${runs ? runs.failed.length : '?'})`,
    runs
      ? listValue(
          runs.failed.map((x) => {
            const e = r.errors.find((y) => y.entry.id === x.id)?.error;
            return `${runLine(x)}${e ? ` — ${e.split('\n')[0]!.slice(0, 120)}` : ''}`;
          }),
          '없음',
        )
      : FAIL,
  );
  add(
    `🔀 생성된 PR (${r.prsCreated.ok ? r.prsCreated.value.length : '?'})`,
    r.prsCreated.ok ? listValue(r.prsCreated.value.map((p) => `• \`${p.projectId}\` #${p.number} — ${p.run}`), '없음') : FAIL,
  );
  add(
    `🟣 병합된 PR (${r.prsMerged.ok ? r.prsMerged.value.length : '?'})`,
    r.prsMerged.ok
      ? listValue(r.prsMerged.value.map((c) => `• \`${c.action.projectId}\` #${c.action.number}${c.action.title ? ` — ${c.action.title}` : ''}`), '없음') +
          '\n(매니저 merge-pr 카드 기준 · 제안 시각으로 집계, 결정 시각은 Cezar 미제공)'
      : FAIL,
  );
  add(
    `🗳️ 승인 대기 (${r.approvals.ok ? (r.approvals.value.pendingActions ?? r.approvals.value.cards.length) : '?'})`,
    r.approvals.ok ? listValue(r.approvals.value.cards.map((c) => `• \`${c.action.projectId}\` #${c.action.number}${c.action.title ? ` — ${c.action.title}` : ''}`), '없음') : FAIL,
  );
  if (r.questions.ok) {
    const q = r.questions.value;
    const lines = [
      `매니저 미답변 질문: ${q.managerPending ?? '확인 불가'}건`,
      ...q.runs.map((x) => `• ${runTitle(x.entry)} — \`${x.entry.projectId}\`${x.question ? `: ${x.question.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`),
    ];
    add(`❓ 미답변 질문 (${(q.managerPending ?? 0) + q.runs.length})`, listValue(lines, '없음'));
  } else add('❓ 미답변 질문', FAIL);
  add(
    '📁 프로젝트별 진행',
    r.projects.ok ? listValue(r.projects.value.map((p) => `• ${p.name}: 완료 ${p.done} · 실패 ${p.failed} · 진행/대기 ${p.active}`), '최근 24시간 활동 없음') : FAIL,
  );
  add(
    '🤖 에이전트 상태',
    r.agents.ok ? listValue(r.agents.value.map((p) => `• ${p.provider}: ${p.status}${p.enabled === false ? ' (비활성화)' : ''}`), '없음') : FAIL,
  );
  add(
    '📋 다음 계획',
    runs && runs.queued.length > 0 ? listValue(['대기열(queued) 태스크:', ...runs.queued.map(runLine)], '') : '확인 불가 (Cezar에 계획 데이터 없음 · 대기열 태스크 없음)',
  );

  const summary = runs
    ? `완료 ${runs.done.length} · 진행 ${runs.inProgress.length} · 실패 ${runs.failed.length} · 취소 ${runs.cancelled.length} · 대기열 ${runs.queued.length}`
    : '태스크 목록 조회 실패';
  return {
    title: safeText(`일일 보고 · ${r.date}`, 256),
    description: safeText(`집계 구간: ${formatLocal(r.windowStart, tz)} ~ ${formatLocal(r.windowEnd, tz)} (${tz})\n${summary}`, 1000),
    color: 0x9b59b6,
    fields: fields.map((f) => ({ name: safeText(f.name, 256), value: f.value })),
    footer: { text: '출처: Cezar runs-index · 태스크 기록 · 매니저 메시지/승인 카드 · providers/status · projects. 토큰 사용량은 Cezar 0.20.0 API 미제공.' },
    timestamp: r.windowEnd.toISOString(),
  };
}

const REPORT_SCHEMA = `
CREATE TABLE IF NOT EXISTS ops_report_log (
  report_date TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  sent_at TEXT NOT NULL
);
`;

export type TickResult = 'not-yet' | 'already' | 'no-channel' | 'sent' | 'failed';

export interface ReportFeature extends Feature {
  /** Sends today's scheduled report once when the configured time has passed. */
  tick(): Promise<TickResult>;
  lastReportDate(): string | undefined;
}

export function createReportFeature(ctx: FeatureContext): ReportFeature {
  const { time, timeZone } = ctx.config.features.dailyReport;
  const channelId = ctx.config.discord.channels.dailyReport;
  const log = ctx.logger.child({ component: 'ops-report' });
  ctx.store.db.exec(REPORT_SCHEMA);
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running: Promise<TickResult> | undefined;

  const lastReportDate = () => {
    const r = ctx.store.db.prepare("SELECT report_date FROM ops_report_log WHERE status = 'sent' ORDER BY report_date DESC LIMIT 1").get() as
      | { report_date: string }
      | undefined;
    return r ? String(r.report_date) : undefined;
  };

  async function tickOnce(): Promise<TickResult> {
    if (!channelId) return 'no-channel';
    const now = ctx.now();
    const today = localDate(now, timeZone);
    // Fires once per local day, any time after the configured time — a bot that was down at
    // 22:00 and comes back later the same day still sends; after midnight that day is gone.
    if (now.getTime() < zonedTimeToUtc(today, time, timeZone).getTime()) return 'not-yet';
    const key = `report:${today}`;
    if (ctx.notifier.has(key)) return 'already';
    const report = await buildDailyReport(ctx, today);
    const r = await ctx.notifier.post({ channelId, key, message: { embeds: [renderDailyReport(report)] } });
    if (r.status === 'sent' || r.status === 'duplicate') {
      ctx.store.db
        .prepare('INSERT INTO ops_report_log (report_date, status, sent_at) VALUES (?, ?, ?) ON CONFLICT(report_date) DO NOTHING')
        .run(today, 'sent', ctx.now().toISOString());
      return r.status === 'sent' ? 'sent' : 'already';
    }
    return r.status === 'no-channel' ? 'no-channel' : 'failed';
  }

  const tick = (): Promise<TickResult> => {
    if (!running) {
      running = tickOnce()
        .catch((err: unknown) => {
          log.warn('daily report failed; will retry', { err });
          return 'failed' as const;
        })
        .finally(() => {
          running = undefined;
        });
    }
    return running;
  };

  const arm = (afterFailure: boolean) => {
    if (stopped) return;
    const now = ctx.now();
    const wait = afterFailure ? 60_000 : Math.min(Math.max(1_000, nextFireTime(now, time, timeZone).getTime() - now.getTime()), 10 * 60_000);
    timer = setTimeout(() => {
      void tick().then((r) => arm(r === 'failed'));
    }, wait);
    timer.unref?.();
  };

  return {
    tick,
    lastReportDate,
    async onCommand(): Promise<BotReply> {
      const report = await buildDailyReport(ctx);
      const next = channelId ? `다음 정기 보고: ${formatIso(nextFireTime(ctx.now(), time, timeZone).toISOString(), timeZone)} (${timeZone})` : '정기 보고 채널 미설정';
      return { content: next, embeds: [renderDailyReport(report)] };
    },
    start() {
      if (!channelId) {
        log.info('#daily-report channel not configured; scheduled report disabled');
        return;
      }
      stopped = false;
      void tick().then((r) => arm(r === 'failed'));
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
