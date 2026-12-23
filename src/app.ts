import { ApprovalService, type ApprovalPresenter } from './approvals/service.js';
import type { CezarApi } from './cezar/client.js';
import { managerChangeEventSchema, managerMessageEventSchema } from './cezar/contract.js';
import { EventStream, type SseEvent } from './cezar/events.js';
import type { BotConfig } from './config.js';
import type { BotStore } from './db.js';
import type { Logger } from './log.js';

/**
 * Pick the existing manager: the configured id if set (and it must exist), else
 * the single manager Cezar has. The bot never creates a manager.
 */
export async function resolveManagerId(cezar: CezarApi, configured: string | undefined): Promise<string> {
  const managers = await cezar.listManagers();
  if (configured) {
    if (!managers.some((m) => m.id === configured)) throw new Error('CEZAR_MANAGER_ID does not name an existing Cezar manager');
    return configured;
  }
  if (managers.length !== 1) throw new Error(`expected exactly one Cezar manager, found ${managers.length}; set CEZAR_MANAGER_ID`);
  return managers[0]!.id;
}

export interface ApprovalRuntimeOptions {
  config: BotConfig;
  cezar: CezarApi;
  store: BotStore;
  presenter: ApprovalPresenter;
  logger: Logger;
  managerId: string;
  fetchImpl?: typeof fetch;
  streamBackoffMs?: { min: number; max: number };
  /** Clock for approval expiry; defaults to the real clock (tests pin it). */
  now?: () => Date;
  /** Feature modules that also consume the workspace stream (one shared SSE connection). */
  listeners?: () => readonly StreamListener[];
}

export interface StreamListener {
  onEvent?(ev: SseEvent): void;
  onConnected?(): void;
}

/**
 * Wires the approval service to the Cezar workspace event stream plus a slow
 * reconcile timer. SSE is the fast path; reconcile is the source of truth after
 * any gap (bot restart, Cezar restart, network loss, duplicate frames).
 */
export class ApprovalRuntime {
  readonly service: ApprovalService;
  readonly stream: EventStream;
  private timer: NodeJS.Timeout | undefined;
  private reconciling: Promise<unknown> | undefined;
  private reconcileAgain = false;
  private lastPendingActions: number | undefined;

  constructor(private readonly o: ApprovalRuntimeOptions) {
    this.service = new ApprovalService({
      store: o.store,
      cezar: o.cezar,
      presenter: o.presenter,
      logger: o.logger.child({ component: 'approvals' }),
      managerId: o.managerId,
      cezarPublicUrl: o.config.cezar.publicUrl,
      maxAgeMs: o.config.approvalMaxAgeMs,
      historyPages: o.config.historyPages,
      ...(o.now ? { now: o.now } : {}),
    });
    this.stream = new EventStream({
      url: `${o.config.cezar.apiUrl}/api/v1/workspace/events?slim=1`,
      logger: o.logger.child({ component: 'cezar-events' }),
      onEvent: (ev) => this.onEvent(ev),
      onConnected: () => {
        void this.requestReconcile('stream-connected');
        for (const l of this.listeners()) {
          try {
            l.onConnected?.();
          } catch (err) {
            o.logger.error('stream listener failed on connect', { err });
          }
        }
      },
      onDisconnected: (reason) => o.logger.warn('cezar event stream lost', { reason }),
      ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
      ...(o.streamBackoffMs ? { minBackoffMs: o.streamBackoffMs.min, maxBackoffMs: o.streamBackoffMs.max } : {}),
    });
  }

  start(): void {
    this.stream.start();
    this.timer = setInterval(() => this.requestReconcile('timer'), this.o.config.reconcileIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.stream.stop();
    await this.reconciling;
  }

  /** Coalesces overlapping requests into one running reconcile plus at most one follow-up. */
  requestReconcile(why: string): Promise<unknown> {
    if (this.reconciling) {
      this.reconcileAgain = true;
      return this.reconciling;
    }
    const run = async (): Promise<void> => {
      do {
        this.reconcileAgain = false;
        try {
          const r = await this.service.reconcile();
          this.o.logger.debug('reconciled with cezar', { why, ...r });
        } catch (err) {
          this.o.logger.warn('reconcile failed; will retry', { why, err });
        }
      } while (this.reconcileAgain);
    };
    this.reconciling = run().finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  private listeners(): readonly StreamListener[] {
    return this.o.listeners?.() ?? [];
  }

  private onEvent(ev: SseEvent): void {
    for (const l of this.listeners()) {
      try {
        l.onEvent?.(ev);
      } catch (err) {
        this.o.logger.error('stream listener failed', { err, event: ev.event });
      }
    }
    if (ev.event === 'manager-message') {
      const parsed = managerMessageEventSchema.safeParse(safeJson(ev.data));
      if (!parsed.success) return;
      void this.service.onManagerMessage(parsed.data.managerId, parsed.data.message).catch((err: unknown) => this.o.logger.error('manager-message handling failed', { err }));
    } else if (ev.event === 'manager-change') {
      const parsed = managerChangeEventSchema.safeParse(safeJson(ev.data));
      // A changed pending-action count on our manager means a card was added or settled; re-read in case a frame was missed.
      if (!parsed.success || parsed.data.id !== this.o.managerId) return;
      const count = parsed.data.manager.pendingActions;
      if (count !== undefined && count !== this.lastPendingActions) {
        this.lastPendingActions = count;
        void this.requestReconcile('manager-change');
      }
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
