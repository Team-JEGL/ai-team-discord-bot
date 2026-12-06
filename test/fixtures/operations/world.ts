import { BotStore } from '../../../src/db.js';
import type { BotConfig } from '../../../src/config.js';
import type { FeatureContext } from '../../../src/features/types.js';
import { silentLogger } from '../../../src/log.js';
import { Notifier } from '../../../src/notify/notifier.js';
import type { CommandRunner, HostFs, SystemDeps } from '../../../src/features/operations/system.js';
import { FakeCezar, FakeHttp, FakeSink, MANAGER_ID, testConfig } from '../../helpers.js';

export interface OpsWorld {
  ctx: FeatureContext;
  clock: { t: number };
  sink: FakeSink;
  http: FakeHttp;
  cezar: FakeCezar;
  store: BotStore;
}

/** A FeatureContext over fakes; pass `store`/`sink` to simulate a restart on the same database. */
export function opsWorld(
  o: { at: string; config?: BotConfig; store?: BotStore; sink?: FakeSink; http?: FakeHttp; cezar?: FakeCezar; maxPerMinute?: number } = { at: '2026-12-07T03:00:00.000Z' },
): OpsWorld {
  const clock = { t: Date.parse(o.at) };
  const now = () => new Date(clock.t);
  const store = o.store ?? new BotStore(':memory:');
  const sink = o.sink ?? new FakeSink();
  const http = o.http ?? new FakeHttp();
  const cezar = o.cezar ?? new FakeCezar();
  const config = o.config ?? testConfig();
  const notifier = new Notifier({ store, sink, logger: silentLogger, maxPerMinute: o.maxPerMinute ?? 100, now });
  const ctx: FeatureContext = {
    config,
    cezar,
    http,
    store,
    notifier,
    logger: silentLogger,
    managerId: MANAGER_ID,
    now,
    runtime: { startedAt: new Date(clock.t - 3_600_000), eventStreamConnected: () => true, discordPingMs: () => 42 },
  };
  return { ctx, clock, sink, http, cezar, store };
}

/** In-memory /proc, /sys and statfs. */
export class FakeFs implements HostFs {
  files = new Map<string, string>();
  dirs = new Map<string, string[]>();
  disks = new Map<string, { bsize: number; blocks: number; bfree: number; bavail: number }>();
  /** Files whose content changes per read (e.g. /proc/stat). */
  dynamic = new Map<string, () => string>();
  reads: string[] = [];

  async readFile(p: string): Promise<string> {
    this.reads.push(p);
    const v = this.dynamic.get(p)?.() ?? this.files.get(p);
    if (v === undefined) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
    return v;
  }
  async readdir(p: string): Promise<string[]> {
    const v = this.dirs.get(p);
    if (!v) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
    return v;
  }
  async statfs(p: string) {
    const v = this.disks.get(p);
    if (!v) throw new Error(`ENOENT ${p}`);
    return v;
  }

  /** Disk `p` at `usedPct` of 100 GiB (no reserved blocks). */
  disk(p: string, usedPct: number): this {
    const blocks = 100 * 262_144;
    const free = Math.round(blocks * (1 - usedPct / 100));
    this.disks.set(p, { bsize: 4096, blocks, bfree: free, bavail: free });
    return this;
  }
}

/** Records every argv; answers per unit name. */
export class FakeRunner {
  calls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
  states = new Map<string, string>();
  run: CommandRunner = async (file, args, opts) => {
    this.calls.push({ file, args: [...args], timeoutMs: opts.timeoutMs });
    const unit = args[args.length - 1] ?? '';
    const state = this.states.get(unit) ?? 'active';
    if (state === 'THROW') throw new Error('spawn ENOENT');
    return { stdout: `${state}\n`, code: state === 'active' ? 0 : 3 };
  };
}

/** A healthy host: CPU ~25 %, k10temp 45 °C, disks at 40 %, all services active. */
export function healthyHost(): { fs: FakeFs; runner: FakeRunner; deps: SystemDeps; setCpu(pct: number): void } {
  const fs = new FakeFs();
  const runner = new FakeRunner();
  let busyShare = 0.25;
  let total = 0;
  let idle = 0;
  // Each read advances the counters by 1000 jiffies, `busyShare` of them busy.
  fs.dynamic.set('/proc/stat', () => {
    total += 1000;
    idle += Math.round(1000 * (1 - busyShare));
    return `cpu  ${total - idle} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\n`;
  });
  fs.files.set('/proc/meminfo', 'MemTotal:       16000000 kB\nMemAvailable:   12000000 kB\nSwapTotal:       4000000 kB\nSwapFree:        4000000 kB\n');
  fs.dirs.set('/sys/class/thermal', ['thermal_zone0', 'cooling_device0']);
  fs.files.set('/sys/class/thermal/thermal_zone0/type', 'acpitz\n');
  fs.files.set('/sys/class/thermal/thermal_zone0/temp', '27800\n');
  fs.dirs.set('/sys/class/hwmon', ['hwmon0', 'hwmon2']);
  fs.files.set('/sys/class/hwmon/hwmon0/name', 'nvme\n');
  fs.dirs.set('/sys/class/hwmon/hwmon0', ['temp1_input']);
  fs.files.set('/sys/class/hwmon/hwmon0/temp1_input', '99000\n');
  fs.files.set('/sys/class/hwmon/hwmon2/name', 'k10temp\n');
  fs.dirs.set('/sys/class/hwmon/hwmon2', ['name', 'temp1_input', 'temp1_label']);
  fs.files.set('/sys/class/hwmon/hwmon2/temp1_input', '45000\n');
  fs.disk('/', 40).disk('/home/tester', 41);
  const deps: SystemDeps = {
    fs,
    run: runner.run,
    uptimeSec: () => 3 * 86400 + 3600,
    loadavg: () => [1.2, 0.5, 0.2],
    cpuCount: () => 16,
    homeDir: '/home/tester',
    sleep: async () => {},
    cpuSampleMs: 1000,
  };
  return {
    fs,
    runner,
    deps,
    setCpu(pct: number) {
      busyShare = pct / 100;
    },
  };
}

export const HOST_USAGE = {
  sampledAt: '2026-12-07T03:00:00.000Z',
  cpuCount: 16,
  memTotalBytes: 16 * 1024 ** 3,
  memUsedBytes: 4 * 1024 ** 3,
  memAvailableBytes: 12 * 1024 ** 3,
  swapTotalBytes: 4 * 1024 ** 3,
  swapUsedBytes: 0,
  loadAvg: { one: 1.2, five: 0.5, fifteen: 0.2 },
};

export { MANAGER_ID };
