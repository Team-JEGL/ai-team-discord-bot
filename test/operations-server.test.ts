import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BotStore } from '../src/db.js';
import { createServerFeature, evaluate } from '../src/features/operations/server.js';
import {
  ALLOWED_COMMANDS,
  cpuPercent,
  execFileRunner,
  parseMeminfo,
  parseProcStat,
  pickCpuTemperature,
  readCpu,
  readCpuTemperature,
  serviceState,
} from '../src/features/operations/system.js';
import { CHANNELS, FakeSink, testConfig } from './helpers.js';
import { HOST_USAGE, healthyHost, opsWorld, FakeFs } from './fixtures/operations/world.js';

const AT = '2026-12-07T03:00:00.000Z';
const MIN = 60_000;

function serverWorld(o: { store?: BotStore; sink?: FakeSink } = {}) {
  const w = opsWorld({ at: AT, ...o });
  w.http.on('GET', '/workspace/host-usage', HOST_USAGE);
  const host = healthyHost();
  const feature = createServerFeature(w.ctx, host.deps);
  const alerts = () => w.sink.in(CHANNELS.server).filter((m) => !(m.message.embeds?.length));
  return { ...w, host, feature, alerts };
}

describe('execFile allowlist', () => {
  it('only ever runs the fixed systemctl argv arrays — no shell, no other program', async () => {
    const { feature, host } = serverWorld();
    await feature.check();
    await feature.onCommand!({ name: 'server', subcommand: null, userId: 'u', channelId: CHANNELS.server, string: () => null, integer: () => null, boolean: () => null });
    const allowed = Object.values(ALLOWED_COMMANDS).map((a) => JSON.stringify(a));
    expect(host.runner.calls.length).toBeGreaterThan(0);
    for (const c of host.runner.calls) {
      expect(allowed).toContain(JSON.stringify([c.file, ...c.args]));
      expect(c.timeoutMs).toBeGreaterThan(0);
      expect(c.timeoutMs).toBeLessThanOrEqual(10_000);
    }
    expect(new Set(host.runner.calls.map((c) => c.args.at(-1)))).toEqual(
      new Set(['docker.service', 'cezar.service', 'ssh-agent.service', 'ai-team-discord-bot.service', 'cloudflared.service']),
    );
  });

  it('pins user vs system units exactly', () => {
    expect(ALLOWED_COMMANDS.cezar).toEqual(['systemctl', '--user', 'is-active', 'cezar.service']);
    expect(ALLOWED_COMMANDS['ssh-agent']).toEqual(['systemctl', '--user', 'is-active', 'ssh-agent.service']);
    expect(ALLOWED_COMMANDS['ai-team-discord-bot']).toEqual(['systemctl', '--user', 'is-active', 'ai-team-discord-bot.service']);
    expect(ALLOWED_COMMANDS.cloudflared).toEqual(['systemctl', 'is-active', 'cloudflared.service']);
    expect(ALLOWED_COMMANDS.docker).toEqual(['systemctl', 'is-active', 'docker.service']);
  });

  it('refuses ids outside the allowlist and maps odd output / failures to unknown', async () => {
    const calls: string[][] = [];
    const runner = async (file: string, args: readonly string[]) => {
      calls.push([file, ...args]);
      return { stdout: 'rm -rf /\n', code: 0 };
    };
    expect(await serviceState('docker; rm -rf /' as never, runner)).toBe('unknown');
    expect(calls).toHaveLength(0);
    expect(await serviceState('docker', runner)).toBe('unknown');
    expect(await serviceState('docker', async () => { throw new Error('ENOENT'); })).toBe('unknown');
    expect(await serviceState('docker', async () => ({ stdout: 'inactive\n', code: 3 }))).toBe('inactive');
  });

  it('the real runner uses execFile without a shell (metacharacters are inert) and honours the timeout', async () => {
    const r = await execFileRunner(process.execPath, ['-e', 'process.stdout.write(process.argv[1] ?? "")', '$(echo pwned);`id`'], { timeoutMs: 5000 });
    expect(r).toEqual({ stdout: '$(echo pwned);`id`', code: 0 });
    const slow = await execFileRunner(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { timeoutMs: 100 });
    expect(slow.code).toBeNull();
    const missing = await execFileRunner('/nonexistent/systemctl', ['is-active', 'x'], { timeoutMs: 1000 });
    expect(missing.code).toBeNull();
  });
});

describe('host probes', () => {
  it('computes CPU % from two /proc/stat samples', async () => {
    const a = parseProcStat('cpu  100 0 100 800 0 0 0 0 0 0\n')!;
    const b = parseProcStat('cpu  200 0 200 1400 200 0 0 0 0 0\n')!;
    expect(cpuPercent(a, b)).toBeCloseTo(20);
    expect(cpuPercent(a, a)).toBeUndefined();
    expect(parseProcStat('garbage')).toBeUndefined();
    const { deps, setCpu } = healthyHost();
    setCpu(50);
    expect((await readCpu(deps))?.pct).toBeCloseTo(50, 0);
  });

  it('labels the load-average fallback as an estimate', async () => {
    const { deps } = healthyHost();
    const fsNoStat = new FakeFs();
    const r = await readCpu({ ...deps, fs: fsNoStat, loadavg: () => [8, 1, 1], cpuCount: () => 16 });
    expect(r).toEqual({ pct: 50, method: expect.stringContaining('추정') });
  });

  it('parses /proc/meminfo with used = total − available', () => {
    expect(parseMeminfo('MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 100 kB\nSwapFree: 40 kB\n')).toEqual({
      totalBytes: 1000 * 1024,
      usedBytes: 750 * 1024,
      swapTotalBytes: 100 * 1024,
      swapUsedBytes: 60 * 1024,
    });
    expect(parseMeminfo('nothing')).toBeUndefined();
  });

  it('picks the CPU temperature: CPU thermal zone, else coretemp/k10temp hwmon; ignores acpitz/nvme', () => {
    expect(pickCpuTemperature([{ type: 'acpitz\n', temp: '27800' }, { type: 'x86_pkg_temp\n', temp: '61000\n' }], [])).toEqual({
      celsius: 61,
      source: 'thermal_zone (x86_pkg_temp)',
    });
    expect(pickCpuTemperature([{ type: 'acpitz', temp: '27800' }], [{ name: 'nvme', inputs: ['99000'] }, { name: 'coretemp\n', inputs: ['52000', '58500', 'bad'] }])).toEqual({
      celsius: 58.5,
      source: 'hwmon (coretemp)',
    });
    expect(pickCpuTemperature([{ type: 'cpu-thermal', temp: '-273000' }], [{ name: 'k10temp', inputs: ['0', ''] }])).toBeUndefined();
    expect(pickCpuTemperature([{ type: 'acpitz', temp: '40000' }], [{ name: 'iwlwifi_1', inputs: ['40000'] }])).toBeUndefined();
  });

  it('reads k10temp from /sys and reports 확인 불가 when no CPU sensor exists', async () => {
    const { deps } = healthyHost();
    expect(await readCpuTemperature(deps.fs)).toEqual({ celsius: 45, source: 'hwmon (k10temp)' });
    expect(await readCpuTemperature(new FakeFs())).toBeUndefined();
  });
});

describe('/server', () => {
  it('replies with every metric, the data source, and 확인 불가 for what cannot be read', async () => {
    const w = serverWorld();
    w.host.fs.dirs.delete('/sys/class/hwmon');
    w.host.runner.states.set('cloudflared.service', 'THROW');
    const reply = await w.feature.onCommand!({ name: 'server', subcommand: null, userId: 'u', channelId: CHANNELS.server, string: () => null, integer: () => null, boolean: () => null });
    const embed = reply.embeds![0]!;
    const text = JSON.stringify(embed);
    for (const label of ['CPU', '메모리', '스왑', '디스크', 'CPU 온도', '서버 가동 시간', '서비스', 'Bot']) expect(embed.fields!.map((f) => f.name)).toContain(label);
    expect(text).toContain('Cezar host-usage');
    expect(text).toContain('/proc/stat');
    expect(text).toContain('Gateway ping 42ms');
    expect(text).toContain('3일 1시간');
    expect(embed.fields!.find((f) => f.name === 'CPU 온도')!.value).toContain('확인 불가');
    expect(embed.fields!.find((f) => f.name === '서비스')!.value).toMatch(/cloudflared.*확인 불가/);
    expect(w.sink.sent).toHaveLength(0);
  });

  it('falls back to /proc/meminfo when Cezar is down and raises a Cezar API alert', async () => {
    const w = serverWorld();
    w.http.down = true;
    const { snapshot, outcomes } = await w.feature.check();
    expect(snapshot.mem?.source).toBe('/proc/meminfo');
    expect(snapshot.mem?.usedBytes).toBe(4_000_000 * 1024);
    expect(outcomes.find((o) => o.key === 'cezar-api')?.event).toBe('alert');
  });
});

describe('server alerts — threshold → one alert → cooldown → recovery', () => {
  it('alerts once, re-alerts only after the cooldown, recovers exactly once', async () => {
    const w = serverWorld();
    w.host.setCpu(97);
    const r1 = await w.feature.check();
    expect(r1.outcomes.find((o) => o.key === 'cpu')?.event).toBe('alert');
    expect(w.alerts()).toHaveLength(1);
    expect(w.alerts()[0]!.message.content).toContain('CPU 사용률');

    w.clock.t += 5 * MIN;
    await w.feature.check();
    w.clock.t += 5 * MIN;
    await w.feature.check();
    expect(w.alerts()).toHaveLength(1);

    w.clock.t += 61 * MIN;
    const r4 = await w.feature.check();
    expect(r4.outcomes.find((o) => o.key === 'cpu')?.event).toBe('reminder');
    expect(w.alerts()).toHaveLength(2);
    expect(w.alerts()[1]!.message.content).toContain('재알림');

    w.host.setCpu(10);
    w.clock.t += 5 * MIN;
    const r5 = await w.feature.check();
    expect(r5.outcomes.find((o) => o.key === 'cpu')?.event).toBe('recovered');
    w.clock.t += 5 * MIN;
    await w.feature.check();
    expect(w.alerts()).toHaveLength(3);
    expect(w.alerts()[2]!.message.content).toContain('서버 정상화');
  });

  it('a flapping metric inside the cooldown neither re-alerts nor sends an unpaired recovery', async () => {
    const w = serverWorld();
    w.host.setCpu(97);
    await w.feature.check(); // alert
    w.host.setCpu(10);
    w.clock.t += MIN;
    await w.feature.check(); // recovery (episode 1)
    w.host.setCpu(97);
    w.clock.t += MIN;
    const again = await w.feature.check(); // new episode within cooldown → suppressed
    expect(again.outcomes.find((o) => o.key === 'cpu')?.event).toBe('suppressed');
    w.host.setCpu(10);
    w.clock.t += MIN;
    await w.feature.check(); // no recovery: the episode was never announced
    expect(w.alerts().map((m) => m.message.content?.split('\n')[0])).toEqual(['⚠️ **서버 경고 · CPU 사용률**', '✅ **서버 정상화 · CPU 사용률**']);
  });

  it('alerts on an inactive service, a full disk and a hot CPU', async () => {
    const w = serverWorld();
    w.host.runner.states.set('cezar.service', 'failed');
    w.host.fs.disk('/', 95);
    w.host.fs.files.set('/sys/class/hwmon/hwmon2/temp1_input', '91000');
    const { outcomes } = await w.feature.check();
    const alerted = outcomes.filter((o) => o.event === 'alert').map((o) => o.key).sort();
    expect(alerted).toEqual(['disk:/', 'service:cezar', 'temp']);
    expect(w.alerts().map((m) => m.message.content).join('\n')).toContain('failed');
  });

  it('does not alert or recover on metrics that could not be measured', async () => {
    const w = serverWorld();
    w.host.fs.files.set('/sys/class/hwmon/hwmon2/temp1_input', '91000');
    await w.feature.check();
    w.host.fs.dirs.delete('/sys/class/hwmon');
    w.clock.t += MIN;
    const { outcomes } = await w.feature.check();
    expect(outcomes.find((o) => o.key === 'temp')?.event).toBe('none');
    expect(w.alerts()).toHaveLength(1);
  });

  it('retries an alert whose Discord send failed', async () => {
    const w = serverWorld();
    w.host.setCpu(97);
    w.sink.failSends = 1;
    // The first send (the alert) fails; the board post right after succeeds.
    const r1 = await w.feature.check();
    expect(r1.outcomes.find((o) => o.key === 'cpu')?.event).toBe('suppressed');
    w.clock.t += MIN;
    const r2 = await w.feature.check();
    expect(r2.outcomes.find((o) => o.key === 'cpu')?.event).toBe('alert');
  });

  it('keeps one status board per local day, edited in place', async () => {
    const w = serverWorld();
    await w.feature.check();
    w.clock.t += 5 * MIN;
    await w.feature.check();
    const boards = w.sink.in(CHANNELS.server).filter((m) => m.message.embeds?.length);
    expect(boards).toHaveLength(1);
    expect(w.sink.edits).toHaveLength(1);
    w.clock.t += 24 * 60 * MIN;
    await w.feature.check();
    expect(w.sink.in(CHANNELS.server).filter((m) => m.message.embeds?.length)).toHaveLength(2);
  });

  it('survives a restart: no re-alert inside the cooldown, and the recovery still comes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-server-'));
    const file = path.join(dir, 'bot.db');
    const sink = new FakeSink();
    const a = serverWorld({ store: new BotStore(file), sink });
    a.host.setCpu(97);
    await a.feature.check();
    a.store.shutdown();

    const b = serverWorld({ store: new BotStore(file), sink });
    b.clock.t = a.clock.t + 10 * MIN;
    b.host.setCpu(97);
    const r = await b.feature.check();
    expect(r.outcomes.find((o) => o.key === 'cpu')?.event).toBe('suppressed');
    expect(b.alerts()).toHaveLength(1);
    b.host.setCpu(5);
    b.clock.t += MIN;
    expect((await b.feature.check()).outcomes.find((o) => o.key === 'cpu')?.event).toBe('recovered');
    expect(b.alerts()).toHaveLength(2);
    b.store.shutdown();

    // A recovery is not repeated after yet another restart.
    const c = serverWorld({ store: new BotStore(file), sink });
    c.clock.t = b.clock.t + MIN;
    c.host.setCpu(5);
    await c.feature.check();
    expect(c.alerts()).toHaveLength(2);
    c.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not post anywhere when #server is not configured', async () => {
    const w = opsWorld({ at: AT, config: testConfig({ channels: { server: undefined } }) });
    w.http.on('GET', '/workspace/host-usage', HOST_USAGE);
    const host = healthyHost();
    host.setCpu(99);
    await createServerFeature(w.ctx, host.deps).check();
    expect(w.sink.sent).toHaveLength(0);
  });

  it('treats an absent swap as normal and skips $HOME when it shares the root filesystem', () => {
    const conditions = evaluate(
      {
        at: new Date(AT),
        cpu: { pct: 1, method: 'x' },
        loadAvg: [],
        mem: { totalBytes: 10, usedBytes: 1, source: 'x' },
        swap: { totalBytes: 0, usedBytes: 0, source: 'x' },
        disks: [
          { label: '/', path: '/', facts: { path: '/', totalBytes: 10, usedBytes: 1, usedPct: 10 }, sameAsRoot: false },
          { label: '$HOME', path: '/h', facts: { path: '/h', totalBytes: 10, usedBytes: 1, usedPct: 10 }, sameAsRoot: true },
        ],
        temp: undefined,
        uptimeSec: 1,
        services: { docker: 'active', cezar: 'active', 'ssh-agent': 'active', 'ai-team-discord-bot': 'active', cloudflared: 'active' },
        cezarApi: 'ok',
      },
      testConfig().features.server,
    );
    expect(conditions.find((c) => c.key === 'swap')).toMatchObject({ breached: false, detail: '스왑 없음' });
    expect(conditions.find((c) => c.key === 'disk:$HOME')).toBeUndefined();
    expect(conditions.find((c) => c.key === 'temp')).toMatchObject({ breached: undefined, detail: '확인 불가' });
  });
});
