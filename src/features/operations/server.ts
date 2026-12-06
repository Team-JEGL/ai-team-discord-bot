/**
 * `/server` and the periodic host check posting threshold alerts (and one
 * recovery message per episode) to #server.
 */
import type { APIEmbed } from 'discord.js';
import { CezarHttpError } from '../../cezar/client.js';
import { safeText } from '../../discord/render.js';
import type { Notifier } from '../../notify/notifier.js';
import type { BotReply, Feature, FeatureContext } from '../types.js';
import { hostUsageSchema } from './contract.js';
import { formatDuration, formatLocal, localDate } from './schedule.js';
import {
  diskUsage,
  parseMeminfo,
  readCpu,
  readCpuTemperature,
  SERVICE_IDS,
  SERVICE_LABELS,
  serviceState,
  type CpuFacts,
  type DiskFacts,
  type ServiceId,
  type ServiceState,
  type SystemDeps,
  type Temperature,
} from './system.js';

export interface MemoryReading {
  totalBytes: number;
  usedBytes: number;
  source: string;
}

export interface ServerSnapshot {
  at: Date;
  cpu: CpuFacts | undefined;
  loadAvg: number[];
  mem: MemoryReading | undefined;
  swap: MemoryReading | undefined;
  disks: Array<{ label: string; path: string; facts: DiskFacts | undefined; sameAsRoot: boolean }>;
  temp: Temperature | undefined;
  uptimeSec: number;
  services: Record<ServiceId, ServiceState>;
  /** `ok`, or why `GET /workspace/host-usage` failed. */
  cezarApi: 'ok' | 'unreachable' | 'error';
}

export async function collectServer(ctx: Pick<FeatureContext, 'http' | 'now'>, d: SystemDeps): Promise<ServerSnapshot> {
  const at = ctx.now();
  const [cpu, hostUsage, meminfoText, root, home, temp, services] = await Promise.all([
    readCpu(d).catch(() => undefined),
    ctx.http.get('/workspace/host-usage', hostUsageSchema).then(
      (v) => ({ ok: true as const, v }),
      (err: unknown) => ({ ok: false as const, kind: err instanceof CezarHttpError ? ('error' as const) : ('unreachable' as const) }),
    ),
    d.fs.readFile('/proc/meminfo').catch(() => ''),
    diskUsage('/', d.fs),
    diskUsage(d.homeDir, d.fs),
    readCpuTemperature(d.fs).catch(() => undefined),
    Promise.all(SERVICE_IDS.map(async (id) => [id, await serviceState(id, d.run)] as const)),
  ]);
  let mem: MemoryReading | undefined;
  let swap: MemoryReading | undefined;
  if (hostUsage.ok) {
    const h = hostUsage.v;
    mem = { totalBytes: h.memTotalBytes, usedBytes: h.memUsedBytes, source: 'Cezar host-usage' };
    swap = { totalBytes: h.swapTotalBytes, usedBytes: h.swapUsedBytes, source: 'Cezar host-usage' };
  } else {
    const m = parseMeminfo(meminfoText);
    if (m) {
      mem = { totalBytes: m.totalBytes, usedBytes: m.usedBytes, source: '/proc/meminfo' };
      swap = { totalBytes: m.swapTotalBytes, usedBytes: m.swapUsedBytes, source: '/proc/meminfo' };
    }
  }
  const sameAsRoot = root !== undefined && home !== undefined && root.totalBytes === home.totalBytes && root.usedBytes === home.usedBytes;
  return {
    at,
    cpu,
    loadAvg: d.loadavg(),
    mem,
    swap,
    disks: [
      { label: '/', path: '/', facts: root, sameAsRoot: false },
      { label: '$HOME', path: d.homeDir, facts: home, sameAsRoot },
    ],
    temp,
    uptimeSec: d.uptimeSec(),
    services: Object.fromEntries(services) as Record<ServiceId, ServiceState>,
    cezarApi: hostUsage.ok ? 'ok' : hostUsage.kind,
  };
}

export interface Thresholds {
  cpuPct: number;
  memPct: number;
  swapPct: number;
  diskPct: number;
  tempC: number;
}

/** One alertable condition. `breached: undefined` = could not be measured: state is left as is. */
export interface Condition {
  key: string;
  label: string;
  breached: boolean | undefined;
  detail: string;
}

const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);
const fmtPct = (n: number) => `${n.toFixed(1)}%`;
const gib = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GiB`;

export function evaluate(s: ServerSnapshot, t: Thresholds): Condition[] {
  const out: Condition[] = [];
  out.push({
    key: 'cpu',
    label: 'CPU 사용률',
    breached: s.cpu ? s.cpu.pct >= t.cpuPct : undefined,
    detail: s.cpu ? `${fmtPct(s.cpu.pct)} (임계 ${t.cpuPct}%, ${s.cpu.method})` : '확인 불가',
  });
  const memPct = s.mem ? pct(s.mem.usedBytes, s.mem.totalBytes) : undefined;
  out.push({
    key: 'mem',
    label: '메모리 사용률',
    breached: memPct === undefined ? undefined : memPct >= t.memPct,
    detail: memPct === undefined ? '확인 불가' : `${fmtPct(memPct)} (임계 ${t.memPct}%)`,
  });
  const swapPct = s.swap && s.swap.totalBytes > 0 ? pct(s.swap.usedBytes, s.swap.totalBytes) : undefined;
  out.push({
    key: 'swap',
    label: '스왑 사용률',
    breached: swapPct === undefined ? (s.swap ? false : undefined) : swapPct >= t.swapPct,
    detail: swapPct === undefined ? (s.swap ? '스왑 없음' : '확인 불가') : `${fmtPct(swapPct)} (임계 ${t.swapPct}%)`,
  });
  for (const disk of s.disks) {
    if (disk.sameAsRoot) continue;
    out.push({
      key: `disk:${disk.label}`,
      label: `디스크 ${disk.label}`,
      breached: disk.facts ? disk.facts.usedPct >= t.diskPct : undefined,
      detail: disk.facts ? `${fmtPct(disk.facts.usedPct)} (임계 ${t.diskPct}%)` : '확인 불가',
    });
  }
  out.push({
    key: 'temp',
    label: 'CPU 온도',
    breached: s.temp ? s.temp.celsius >= t.tempC : undefined,
    detail: s.temp ? `${s.temp.celsius.toFixed(1)}°C (임계 ${t.tempC}°C)` : '확인 불가',
  });
  for (const id of SERVICE_IDS) {
    const state = s.services[id];
    out.push({
      key: `service:${id}`,
      label: SERVICE_LABELS[id],
      breached: state === 'unknown' ? undefined : state !== 'active',
      detail: state === 'unknown' ? '확인 불가' : state,
    });
  }
  out.push({
    key: 'cezar-api',
    label: 'Cezar API',
    breached: s.cezarApi !== 'ok',
    detail: s.cezarApi === 'ok' ? '응답 정상' : s.cezarApi === 'unreachable' ? '응답 없음' : '오류 응답',
  });
  return out;
}

const ALERT_SCHEMA = `
CREATE TABLE IF NOT EXISTS ops_alerts (
  alert_key TEXT PRIMARY KEY,
  active INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  notified INTEGER NOT NULL DEFAULT 0,
  recovery_pending INTEGER NOT NULL DEFAULT 0,
  since TEXT NOT NULL,
  detail TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export interface AlertRow {
  key: string;
  active: boolean;
  episode: number;
  notified: boolean;
  recoveryPending: boolean;
  since: string;
  detail: string;
}

type SqlRow = Record<string, string | number | null>;

export interface AlertOutcome {
  key: string;
  event: 'alert' | 'reminder' | 'suppressed' | 'recovered' | 'none';
}

/**
 * Persistent alert state (`ops_alerts`). A breach starts an episode and posts
 * `ops:server:alert:<key>` with the alert cooldown — re-posted as a reminder only
 * after the cooldown while the breach lasts, and a flapping metric cannot spam.
 * Back to normal → exactly one `ops:server:recovered:<key>:<episode>`, and only
 * when that episode's alert was actually delivered. Restarts keep the state.
 */
export class AlertBook {
  constructor(
    private readonly db: FeatureContext['store']['db'],
    private readonly notifier: Notifier,
    private readonly channelId: string | undefined,
    private readonly cooldownMs: number,
    private readonly now: () => Date,
  ) {
    db.exec(ALERT_SCHEMA);
  }

  get(key: string): AlertRow | undefined {
    const r = this.db.prepare('SELECT * FROM ops_alerts WHERE alert_key = ?').get(key) as SqlRow | undefined;
    if (!r) return undefined;
    return {
      key: String(r.alert_key),
      active: Number(r.active) === 1,
      episode: Number(r.episode),
      notified: Number(r.notified) === 1,
      recoveryPending: Number(r.recovery_pending) === 1,
      since: String(r.since),
      detail: String(r.detail),
    };
  }

  active(): AlertRow[] {
    return (this.db.prepare('SELECT alert_key FROM ops_alerts WHERE active = 1 ORDER BY alert_key').all() as SqlRow[]).map((r) => this.get(String(r.alert_key))!);
  }

  private save(row: AlertRow): void {
    this.db
      .prepare(
        `INSERT INTO ops_alerts (alert_key, active, episode, notified, recovery_pending, since, detail, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(alert_key) DO UPDATE SET active = excluded.active, episode = excluded.episode, notified = excluded.notified,
           recovery_pending = excluded.recovery_pending, since = excluded.since, detail = excluded.detail, updated_at = excluded.updated_at`,
      )
      .run(row.key, row.active ? 1 : 0, row.episode, row.notified ? 1 : 0, row.recoveryPending ? 1 : 0, row.since, row.detail, this.now().toISOString());
  }

  async apply(c: Condition, tz: string): Promise<AlertOutcome> {
    if (c.breached === undefined) return { key: c.key, event: 'none' };
    let row = this.get(c.key);
    if (c.breached) {
      if (!row || !row.active) {
        row = { key: c.key, active: true, episode: (row?.episode ?? 0) + 1, notified: false, recoveryPending: false, since: this.now().toISOString(), detail: c.detail };
      } else {
        row = { ...row, detail: c.detail };
      }
      this.save(row);
      const text = [
        `⚠️ **서버 경고 · ${c.label}**`,
        `현재: ${c.detail}`,
        `발생: ${formatLocal(new Date(row.since), tz)}${row.notified ? ' (계속 초과 중 — 재알림)' : ''}`,
      ].join('\n');
      const r = await this.notifier.post({ channelId: this.channelId, key: `ops:server:alert:${c.key}`, text, cooldownMs: this.cooldownMs });
      if (r.status !== 'sent') return { key: c.key, event: 'suppressed' };
      const first = !row.notified;
      this.save({ ...row, notified: true });
      return { key: c.key, event: first ? 'alert' : 'reminder' };
    }
    if (!row) return { key: c.key, event: 'none' };
    if (row.active) {
      row = { ...row, active: false, recoveryPending: row.notified, detail: c.detail };
      this.save(row);
    }
    if (!row.recoveryPending) return { key: c.key, event: 'none' };
    const text = [`✅ **서버 정상화 · ${c.label}**`, `현재: ${c.detail}`, `경고 시작: ${formatLocal(new Date(row.since), tz)}`].join('\n');
    const r = await this.notifier.post({ channelId: this.channelId, key: `ops:server:recovered:${c.key}:${row.episode}`, text });
    if (r.status === 'sent' || r.status === 'duplicate' || r.status === 'no-channel') {
      this.save({ ...row, recoveryPending: false });
      return { key: c.key, event: r.status === 'sent' ? 'recovered' : 'none' };
    }
    return { key: c.key, event: 'none' };
  }
}

const ICON = (breached: boolean | undefined) => (breached === undefined ? '❔' : breached ? '⚠️' : '✅');

export function renderServer(s: ServerSnapshot, conditions: Condition[], ctx: Pick<FeatureContext, 'runtime' | 'config'>): APIEmbed {
  const tz = ctx.config.features.dailyReport.timeZone;
  const cond = (key: string) => conditions.find((c) => c.key === key);
  const line = (key: string, extra = '') => {
    const c = cond(key);
    return c ? `${ICON(c.breached)} ${c.detail}${extra}` : '확인 불가';
  };
  const memExtra = s.mem ? ` · ${gib(s.mem.usedBytes)} / ${gib(s.mem.totalBytes)}` : '';
  const swapExtra = s.swap && s.swap.totalBytes > 0 ? ` · ${gib(s.swap.usedBytes)} / ${gib(s.swap.totalBytes)}` : '';
  const diskLines = s.disks.map((d) => {
    if (d.sameAsRoot) return `${d.label}: /와 같은 파일시스템`;
    const extra = d.facts ? ` · ${gib(d.facts.usedBytes)} / ${gib(d.facts.totalBytes)}` : '';
    return `${d.label}: ${line(`disk:${d.label}`, extra)}`;
  });
  const services = SERVICE_IDS.map((id) => `${ICON(cond(`service:${id}`)?.breached)} ${SERVICE_LABELS[id]} — ${s.services[id] === 'unknown' ? '확인 불가' : s.services[id]}`);
  const load = s.loadAvg.length >= 3 ? s.loadAvg.slice(0, 3).map((n) => n.toFixed(2)).join(' / ') : '확인 불가';
  const bot = [
    `가동 ${formatDuration(s.at.getTime() - ctx.runtime.startedAt.getTime())}`,
    `Gateway ping ${Math.round(ctx.runtime.discordPingMs())}ms`,
    `Cezar 이벤트 스트림 ${ctx.runtime.eventStreamConnected() ? '연결됨' : '끊김'}`,
    `Cezar API ${line('cezar-api')}`,
  ];
  const anyBreach = conditions.some((c) => c.breached === true);
  return {
    title: '서버 상태',
    color: anyBreach ? 0xe74c3c : 0x2ecc71,
    fields: [
      { name: 'CPU', value: safeText(`${line('cpu')}\n부하 평균(1/5/15분): ${load}`, 1024) },
      { name: '메모리', value: safeText(line('mem', memExtra), 1024), inline: true },
      { name: '스왑', value: safeText(line('swap', swapExtra), 1024), inline: true },
      { name: '디스크', value: safeText(diskLines.join('\n'), 1024) },
      { name: 'CPU 온도', value: safeText(`${line('temp')}${s.temp ? ` · ${s.temp.source}` : ''}`, 1024), inline: true },
      { name: '서버 가동 시간', value: formatDuration(s.uptimeSec * 1000), inline: true },
      { name: '서비스', value: safeText(services.join('\n'), 1024) },
      { name: 'Bot', value: safeText(bot.join('\n'), 1024) },
    ],
    footer: {
      text: safeText(
        `출처: CPU ${s.cpu?.method ?? '확인 불가'} · 메모리/스왑 ${s.mem?.source ?? '확인 불가'} · 디스크 statfs · 온도 /sys · 서비스 systemctl is-active`,
        2048,
      ),
    },
    timestamp: s.at.toISOString(),
    description: `측정 ${formatLocal(s.at, tz)} (${tz})`,
  };
}

export interface ServerFeature extends Feature {
  /** One periodic check: collect, alert/recover, refresh today's status board. */
  check(): Promise<{ snapshot: ServerSnapshot; outcomes: AlertOutcome[] }>;
}

export function createServerFeature(ctx: FeatureContext, deps: SystemDeps): ServerFeature {
  const f = ctx.config.features;
  const tz = f.dailyReport.timeZone;
  const channelId = ctx.config.discord.channels.server;
  const alerts = new AlertBook(ctx.store.db, ctx.notifier, channelId, f.alertCooldownMs, ctx.now);
  const log = ctx.logger.child({ component: 'ops-server' });
  let timer: NodeJS.Timeout | undefined;
  let first: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;

  async function check() {
    const snapshot = await collectServer(ctx, deps);
    const conditions = evaluate(snapshot, f.server);
    const outcomes: AlertOutcome[] = [];
    for (const c of conditions) {
      try {
        outcomes.push(await alerts.apply(c, tz));
      } catch (err) {
        log.warn('server alert failed', { key: c.key, err });
      }
    }
    // One live status message per local day, edited in place by later checks.
    const boardKey = `ops:server:board:${localDate(snapshot.at, tz)}`;
    const board = { embeds: [renderServer(snapshot, conditions, ctx)] };
    try {
      if (ctx.notifier.has(boardKey)) await ctx.notifier.edit(boardKey, board);
      else await ctx.notifier.post({ channelId, key: boardKey, message: board });
    } catch (err) {
      log.warn('server status board update failed', { err });
    }
    return { snapshot, outcomes };
  }

  const tick = () => {
    if (running) return;
    running = check()
      .catch((err: unknown) => log.warn('server check failed', { err }))
      .finally(() => {
        running = undefined;
      });
  };

  return {
    check,
    async onCommand(): Promise<BotReply> {
      const snapshot = await collectServer(ctx, deps);
      const conditions = evaluate(snapshot, f.server);
      const active = alerts.active();
      const embed = renderServer(snapshot, conditions, ctx);
      const content = active.length > 0 ? safeText(`진행 중인 경고 ${active.length}건: ${active.map((a) => a.key).join(', ')}`, 1900) : undefined;
      return content === undefined ? { embeds: [embed] } : { content, embeds: [embed] };
    },
    start() {
      if (!channelId) {
        log.info('#server channel not configured; periodic server checks disabled');
        return;
      }
      timer = setInterval(tick, f.server.intervalMs);
      timer.unref?.();
      first = setTimeout(tick, 5_000);
      first.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      if (first) clearTimeout(first);
      await running;
    },
  };
}
