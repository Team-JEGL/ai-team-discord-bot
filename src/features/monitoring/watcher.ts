import type { SseEvent } from '../../cezar/events.js';
import type { FeatureContext } from '../types.js';
import { runRecordSchema, runsIndexResponseSchema, type RunRecord } from './contract.js';
import { monitoringDeliveryKey } from './keys.js';
import { MonitoringOutbox, type MonitoringPost } from './outbox.js';
import type { ProjectDirectory } from './projects.js';
import { renderTransition } from './render.js';
import type { MonitoringStore } from './store.js';
import { detectTransitions, type Transition } from './transitions.js';

/** A run first seen this long before the seed is old, not new (runs-index is capped per project). */
const CREATED_SLACK_MS = 2 * 60_000;

/**
 * Turns the workspace `run` SSE frames into lifecycle notifications.
 *
 * State per run lives in `mon_runs` and is updated synchronously on each frame,
 * before any await, so a storm of frames for one change yields one transition.
 * Notification keys carry the run's transition sequence, so replayed frames
 * share one delivery intent, while a genuine re-transition gets a new key. The first sync after every (re)connect
 * seeds state silently from `/workspace/runs-index`: no old transition is posted.
 */
export class RunWatcher {
  private seededAt: number | undefined;
  private seeding: Promise<void> | undefined;
  private readonly outbox: MonitoringOutbox;
  private delivery: Promise<void> | undefined;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly store: MonitoringStore,
    private readonly projects: ProjectDirectory,
  ) {
    this.outbox = new MonitoringOutbox(ctx, 'run', (legacy) => {
      const { transition, run, projectId } = legacy as { transition: Transition; run: RunRecord; projectId: string };
      return this.notification(transition, runRecordSchema.parse(run), projectId);
    });
  }

  private notification(transition: Transition, run: RunRecord, projectId: string): MonitoringPost {
    return {
      channelId: this.ctx.config.discord.channels[transition.channel],
      embed: renderTransition(transition, run, {
        projectId,
        project: this.projects.cached(projectId),
        publicUrl: this.ctx.config.cezar.publicUrl,
      }),
      ...(transition.kind === 'failed' ? { cooldownMs: this.ctx.config.features.alertCooldownMs } : {}),
    };
  }

  get enabled(): boolean {
    return this.ctx.config.features.taskNotifications;
  }

  get isSeeded(): boolean {
    return this.seededAt !== undefined;
  }

  /** Silent sync from runs-index. Concurrent calls share one request. */
  seed(): Promise<void> {
    this.seeding ??= this.doSeed().finally(() => {
      this.seeding = undefined;
    });
    return this.seeding;
  }

  private async doSeed(): Promise<void> {
    const startedAt = this.ctx.now().toISOString();
    const [index] = await Promise.all([
      this.ctx.http.get('/workspace/runs-index', runsIndexResponseSchema),
      this.enabled ? this.projects.list().catch(() => undefined) : undefined,
    ]);
    this.store.transaction(() => {
      for (const r of index.runs) {
        const prev = this.store.getRun(r.id);
        // A frame applied while the index was in flight is newer than the index.
        if (prev && prev.updatedAt > startedAt) continue;
        if (prev && prev.status === r.status) continue;
        this.store.putRun({ runId: r.id, projectId: r.projectId, status: r.status, runner: undefined, seq: prev?.seq ?? 0 }, startedAt);
      }
    });
    this.seededAt = Date.parse(startedAt);
    this.ctx.logger.info('task monitor seeded', { runs: index.runs.length });
  }

  /** Re-seed after a reconnect: missed frames are absorbed silently. */
  onConnected(): void {
    this.seededAt = undefined;
    this.seed().catch((err: unknown) => this.ctx.logger.warn('task monitor seed failed', { err }));
  }

  onEvent(ev: SseEvent): void {
    try {
      if (ev.event === 'run-deleted') {
        const id = (JSON.parse(ev.data) as { id?: unknown }).id;
        if (typeof id === 'string') this.store.deleteRun(id);
        return;
      }
      if (ev.event !== 'run') return;
      const parsed = runRecordSchema.safeParse(JSON.parse(ev.data));
      if (!parsed.success || !parsed.data.project) return;
      this.onRun(parsed.data, parsed.data.project);
    } catch (err) {
      this.ctx.logger.warn('task monitor could not handle a frame', { err });
    }
  }

  /** Apply one run frame; returns the transitions it produced (posted in the background). */
  onRun(run: RunRecord, projectId: string): Transition[] {
    if (run.archived) return [];
    const now = this.ctx.now();
    const at = now.toISOString();
    const transitions = this.store.transaction(() => {
      const prev = this.store.getRun(run.id);
      const changed = !prev || prev.status !== run.status || (run.runner !== undefined && prev.runner !== run.runner);
      if (!changed) return [];

      const created = run.createdAt ? Date.parse(run.createdAt) : Number.NaN;
      const isNew = this.seededAt !== undefined && created >= this.seededAt - CREATED_SLACK_MS;
      const transitions = this.seededAt !== undefined && (prev || isNew) ? detectTransitions(prev, run) : [];
      const seq = prev?.seq ?? 0;
      this.store.putRun({ runId: run.id, projectId, status: run.status, runner: run.runner, seq: seq + transitions.length }, at);
      if (this.enabled) {
        transitions.forEach((transition, i) => {
          if (!this.ctx.config.discord.channels[transition.channel]) return;
          // Keep one failure alert per run per cooldown window.
          const legacyKey = transition.kind === 'failed'
            ? `mon:run:${run.id}:failed`
            : `mon:run:${run.id}:${transition.kind}:${seq + i + 1}`;
          this.outbox.enqueue(monitoringDeliveryKey(legacyKey), this.notification(transition, run, projectId));
        });
      }
      return transitions;
    });
    if (transitions.length > 0) void this.retry();
    return transitions;
  }

  retry(): Promise<void> {
    this.delivery ??= this.outbox.flush()
      .then(() => undefined)
      .catch((err: unknown) => this.ctx.logger.warn('task notification retry failed', { err }))
      .finally(() => {
        this.delivery = undefined;
      });
    return this.delivery;
  }

  /** Wait for the current delivery pass (tests, shutdown). */
  async drain(): Promise<void> {
    await this.delivery;
  }
}
