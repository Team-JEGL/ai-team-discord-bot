/**
 * Local host probes for `/server`: /proc, /sys, statfs and a FIXED allowlist of
 * `systemctl is-active` calls. Nothing here takes Discord input; commands run via
 * `execFile` (no shell) with a timeout, and only argv arrays from `ALLOWED_COMMANDS`.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';

/** Every external command the bot may run — nothing else, never with user input. */
export const ALLOWED_COMMANDS = {
  docker: ['systemctl', 'is-active', 'docker.service'],
  cezar: ['systemctl', '--user', 'is-active', 'cezar.service'],
  'ssh-agent': ['systemctl', '--user', 'is-active', 'ssh-agent.service'],
  'ai-team-discord-bot': ['systemctl', '--user', 'is-active', 'ai-team-discord-bot.service'],
  cloudflared: ['systemctl', 'is-active', 'cloudflared.service'],
} as const satisfies Record<string, readonly [string, ...string[]]>;

export type ServiceId = keyof typeof ALLOWED_COMMANDS;
export const SERVICE_IDS = Object.keys(ALLOWED_COMMANDS) as ServiceId[];

/** Display names, matching the unit each id checks. */
export const SERVICE_LABELS: Record<ServiceId, string> = {
  docker: 'Docker (docker.service)',
  cezar: 'Cezar (user cezar.service)',
  'ssh-agent': 'ssh-agent (user ssh-agent.service)',
  'ai-team-discord-bot': 'Discord Bot (user ai-team-discord-bot.service)',
  cloudflared: 'Cloudflare Tunnel (cloudflared.service)',
};

export interface CommandResult {
  stdout: string;
  /** Exit code; `null` when the process could not start or was killed by the timeout. */
  code: number | null;
}

/** Runs one fixed argv without a shell. Injected in tests. */
export type CommandRunner = (file: string, args: readonly string[], opts: { timeoutMs: number }) => Promise<CommandResult>;

export const execFileRunner: CommandRunner = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: opts.timeoutMs, shell: false, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (!err) return resolve({ stdout: String(stdout), code: 0 });
      const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null;
      resolve({ stdout: String(stdout ?? ''), code });
    });
  });

/** `systemctl is-active` states; `unknown` = could not be determined (no systemctl, timeout, unexpected output). */
export type ServiceState = 'active' | 'inactive' | 'failed' | 'activating' | 'deactivating' | 'reloading' | 'unknown';
const KNOWN_STATES = new Set<ServiceState>(['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading']);

/** Runs the allowlisted check for `id` (and only that argv). */
export async function serviceState(id: ServiceId, runner: CommandRunner, timeoutMs = 5000): Promise<ServiceState> {
  const argv = ALLOWED_COMMANDS[id];
  if (!argv) return 'unknown';
  try {
    const r = await runner(argv[0], argv.slice(1), { timeoutMs });
    const word = r.stdout.trim().split(/\s+/)[0] ?? '';
    return KNOWN_STATES.has(word as ServiceState) ? (word as ServiceState) : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Filesystem access used by the probes; injected in tests. */
export interface HostFs {
  readFile(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  statfs(path: string): Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;
}

export const nodeHostFs: HostFs = {
  readFile: (p) => fs.readFile(p, 'utf8'),
  readdir: (p) => fs.readdir(p),
  statfs: async (p) => {
    const s = await fs.statfs(p);
    return { bsize: Number(s.bsize), blocks: Number(s.blocks), bfree: Number(s.bfree), bavail: Number(s.bavail) };
  },
};

// ── CPU ────────────────────────────────────────────────────────────────

export interface CpuTimes {
  idle: number;
  total: number;
}

/** The aggregate `cpu` line of /proc/stat. */
export function parseProcStat(text: string): CpuTimes | undefined {
  const line = text.split('\n').find((l) => /^cpu\s/.test(l));
  if (!line) return undefined;
  const v = line.trim().split(/\s+/).slice(1).map(Number);
  if (v.length < 4 || v.some((n) => !Number.isFinite(n))) return undefined;
  // user nice system idle iowait irq softirq steal (guest* are already in user/nice)
  const idle = (v[3] ?? 0) + (v[4] ?? 0);
  const total = v.slice(0, 8).reduce((a, b) => a + b, 0);
  return { idle, total };
}

/** Busy share (0–100) between two /proc/stat samples; undefined when nothing elapsed. */
export function cpuPercent(a: CpuTimes, b: CpuTimes): number | undefined {
  const dt = b.total - a.total;
  if (dt <= 0) return undefined;
  return Math.min(100, Math.max(0, ((dt - (b.idle - a.idle)) / dt) * 100));
}

// ── Memory ─────────────────────────────────────────────────────────────

export interface MemoryFacts {
  totalBytes: number;
  usedBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
}

/** /proc/meminfo → used = total − available (the kernel's own estimate). */
export function parseMeminfo(text: string): MemoryFacts | undefined {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, 'm').exec(text);
    return m ? Number(m[1]) * 1024 : undefined;
  };
  const total = kb('MemTotal');
  const avail = kb('MemAvailable');
  const swapTotal = kb('SwapTotal');
  const swapFree = kb('SwapFree');
  if (total === undefined || avail === undefined) return undefined;
  return { totalBytes: total, usedBytes: total - avail, swapTotalBytes: swapTotal ?? 0, swapUsedBytes: (swapTotal ?? 0) - (swapFree ?? 0) };
}

// ── Disk ───────────────────────────────────────────────────────────────

export interface DiskFacts {
  path: string;
  totalBytes: number;
  usedBytes: number;
  /** Like `df`: used / (used + available to unprivileged users). */
  usedPct: number;
}

export async function diskUsage(path: string, hfs: HostFs): Promise<DiskFacts | undefined> {
  try {
    const s = await hfs.statfs(path);
    const used = (s.blocks - s.bfree) * s.bsize;
    const avail = s.bavail * s.bsize;
    if (used + avail <= 0) return undefined;
    return { path, totalBytes: s.blocks * s.bsize, usedBytes: used, usedPct: (used / (used + avail)) * 100 };
  } catch {
    return undefined;
  }
}

// ── Temperature ────────────────────────────────────────────────────────

export interface ThermalZone {
  type: string;
  /** Raw `temp` file content (millidegrees C). */
  temp: string;
}

export interface HwmonChip {
  name: string;
  /** Raw `temp*_input` contents (millidegrees C). */
  inputs: string[];
}

export interface Temperature {
  celsius: number;
  source: string;
}

const CPU_ZONE_TYPES = /^(x86_pkg_temp|cpu[-_]?thermal|cpu|soc_thermal)$/i;
const CPU_HWMON_NAMES = new Set(['coretemp', 'k10temp', 'zenpower', 'cpu_thermal']);

function milli(raw: string): number | undefined {
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || raw.trim() === '') return undefined;
  const c = n / 1000;
  // Plausibility window: drops sentinel/garbage values (e.g. -273, 0 from a missing sensor, absurd highs).
  return c > 0 && c < 150 ? c : undefined;
}

/**
 * The CPU temperature: a CPU thermal zone (x86_pkg_temp / cpu) first, else the
 * hottest input of a CPU hwmon chip (coretemp / k10temp / zenpower). Generic zones
 * such as `acpitz` or NVMe/Wi-Fi sensors are deliberately ignored.
 */
export function pickCpuTemperature(zones: ThermalZone[], chips: HwmonChip[]): Temperature | undefined {
  for (const z of zones) {
    if (!CPU_ZONE_TYPES.test(z.type.trim())) continue;
    const c = milli(z.temp);
    if (c !== undefined) return { celsius: c, source: `thermal_zone (${z.type.trim()})` };
  }
  for (const chip of chips) {
    const name = chip.name.trim();
    if (!CPU_HWMON_NAMES.has(name)) continue;
    const values = chip.inputs.map(milli).filter((c): c is number => c !== undefined);
    if (values.length > 0) return { celsius: Math.max(...values), source: `hwmon (${name})` };
  }
  return undefined;
}

async function readOr(hfs: HostFs, p: string): Promise<string | undefined> {
  try {
    return await hfs.readFile(p);
  } catch {
    return undefined;
  }
}

async function listOr(hfs: HostFs, p: string): Promise<string[]> {
  try {
    return await hfs.readdir(p);
  } catch {
    return [];
  }
}

export async function readCpuTemperature(hfs: HostFs): Promise<Temperature | undefined> {
  const zones: ThermalZone[] = [];
  for (const z of (await listOr(hfs, '/sys/class/thermal')).filter((n) => /^thermal_zone\d+$/.test(n)).slice(0, 32)) {
    const type = await readOr(hfs, `/sys/class/thermal/${z}/type`);
    const temp = await readOr(hfs, `/sys/class/thermal/${z}/temp`);
    if (type !== undefined && temp !== undefined) zones.push({ type, temp });
  }
  const chips: HwmonChip[] = [];
  for (const h of (await listOr(hfs, '/sys/class/hwmon')).filter((n) => /^hwmon\d+$/.test(n)).slice(0, 32)) {
    const name = await readOr(hfs, `/sys/class/hwmon/${h}/name`);
    if (name === undefined || !CPU_HWMON_NAMES.has(name.trim())) continue;
    const inputs: string[] = [];
    for (const f of (await listOr(hfs, `/sys/class/hwmon/${h}`)).filter((n) => /^temp\d+_input$/.test(n)).slice(0, 64)) {
      const v = await readOr(hfs, `/sys/class/hwmon/${h}/${f}`);
      if (v !== undefined) inputs.push(v);
    }
    chips.push({ name, inputs });
  }
  return pickCpuTemperature(zones, chips);
}

/** Everything `/server` reads locally, injectable for tests. */
export interface SystemDeps {
  fs: HostFs;
  run: CommandRunner;
  uptimeSec: () => number;
  loadavg: () => number[];
  cpuCount: () => number;
  homeDir: string;
  sleep: (ms: number) => Promise<void>;
  /** Gap between the two /proc/stat samples. */
  cpuSampleMs: number;
}

export const defaultSystemDeps = (): SystemDeps => ({
  fs: nodeHostFs,
  run: execFileRunner,
  uptimeSec: () => os.uptime(),
  loadavg: () => os.loadavg(),
  cpuCount: () => os.availableParallelism?.() ?? os.cpus().length,
  homeDir: os.homedir(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  cpuSampleMs: 1000,
});

export interface CpuFacts {
  pct: number;
  /** How it was measured — shown verbatim so an estimate is never presented as a measurement. */
  method: string;
}

/** Two /proc/stat samples; falls back to the 1-min load average ÷ CPU count (labelled as an estimate). */
export async function readCpu(d: SystemDeps): Promise<CpuFacts | undefined> {
  const a = parseProcStat((await readOr(d.fs, '/proc/stat')) ?? '');
  if (a) {
    await d.sleep(d.cpuSampleMs);
    const b = parseProcStat((await readOr(d.fs, '/proc/stat')) ?? '');
    const pct = b ? cpuPercent(a, b) : undefined;
    if (pct !== undefined) return { pct, method: `/proc/stat ${Math.round(d.cpuSampleMs / 100) / 10}초 샘플` };
  }
  const load = d.loadavg()[0];
  const n = d.cpuCount();
  if (load === undefined || !Number.isFinite(load) || n <= 0) return undefined;
  return { pct: Math.min(100, (load / n) * 100), method: '1분 부하 평균 ÷ CPU 수 (추정치)' };
}
