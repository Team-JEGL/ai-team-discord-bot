import type { Feature, FeatureContext, FeatureModule } from '../types.js';
import { AttentionWatcher } from './attention.js';
import { MON_PREFIX, MonitoringCommands, monitoringCommands, monitoringHelp } from './commands.js';
import { migrateMonitoringKeys } from './keys.js';
import { OutageMonitor } from './outage.js';
import { ProjectDirectory } from './projects.js';
import { MonitoringStore } from './store.js';
import { RunWatcher } from './watcher.js';

export interface MonitoringOptions {
  /** Cezar health poll interval. */
  healthIntervalMs: number;
  /** Outage length before #errors is alerted. */
  outageGraceMs: number;
  /** Manager snapshot poll for CI/automation failures (only with task notifications on). */
  attentionIntervalMs: number;
}

export const DEFAULT_MONITORING_OPTIONS: MonitoringOptions = { healthIntervalMs: 60_000, outageGraceMs: 3 * 60_000, attentionIntervalMs: 10 * 60_000 };

export interface MonitoringFeature extends Feature {
  readonly watcher: RunWatcher;
  readonly outage: OutageMonitor;
  readonly attention: AttentionWatcher;
  readonly commands: MonitoringCommands;
  readonly store: MonitoringStore;
}

/** Builds the monitoring feature; exported for tests (inject options, drive timers by hand). */
export function createMonitoring(ctx: FeatureContext, opts: MonitoringOptions = DEFAULT_MONITORING_OPTIONS): MonitoringFeature {
  const store = new MonitoringStore(ctx.store.db);
  const projects = new ProjectDirectory(ctx.http, ctx.now);
  const watcher = new RunWatcher(ctx, store, projects);
  const outage = new OutageMonitor(ctx, store, { graceMs: opts.outageGraceMs });
  const commands = new MonitoringCommands(ctx, store, projects);
  const attention = new AttentionWatcher(ctx);
  migrateMonitoringKeys(store);
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => void) => {
    const t = setInterval(fn, ms);
    t.unref();
    timers.push(t);
  };
  let polling: Promise<unknown> | undefined;
  const pollAttention = () => {
    polling ??= attention
      .poll()
      .catch((err: unknown) => ctx.logger.warn('manager snapshot poll failed', { err }))
      .finally(() => {
        polling = undefined;
      });
  };
  let checking = false;
  const tick = () => {
    if (checking) return;
    checking = true;
    outage
      .check()
      .catch((err: unknown) => ctx.logger.warn('cezar health check failed', { err }))
      .finally(() => {
        checking = false;
      });
  };
  let retrying: Promise<unknown> | undefined;
  const retry = () => {
    retrying ??= Promise.allSettled([
      watcher.retry(),
      attention.retry().catch((err: unknown) => ctx.logger.warn('attention notification retry failed', { err })),
    ]).finally(() => {
      retrying = undefined;
    });
  };
  return {
    watcher,
    outage,
    attention,
    commands,
    store,
    onCommand: (inv) => commands.onCommand(inv),
    onComponent: (inv) => commands.onComponent(inv),
    onEvent: (ev) => watcher.onEvent(ev),
    onConnected: () => watcher.onConnected(),
    start() {
      watcher.seed().catch((err: unknown) => ctx.logger.warn('task monitor seed failed', { err }));
      every(opts.healthIntervalMs, tick);
      if (ctx.config.features.taskNotifications) {
        retry();
        every(opts.healthIntervalMs, retry);
        pollAttention();
        every(opts.attentionIntervalMs, pollAttention);
      }
    },
    async stop() {
      for (const t of timers) clearInterval(t);
      await polling;
      await retrying;
      await watcher.drain();
    },
  };
}

export const monitoringModule: FeatureModule = {
  name: 'monitoring',
  commands: monitoringCommands,
  help: monitoringHelp,
  componentPrefixes: [MON_PREFIX],
  create: (ctx) => createMonitoring(ctx),
};

export const monitoringModules: FeatureModule[] = [monitoringModule];
