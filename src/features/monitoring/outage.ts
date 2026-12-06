import type { FeatureContext } from '../types.js';
import type { MonitoringStore } from './store.js';

export interface OutageOptions {
  /** How long Cezar must be unreachable (or the event stream down) before #errors is alerted. */
  graceMs: number;
}

interface OutageState {
  since: string;
  alertedAt?: string;
}

const META_KEY = 'cezar-outage';

/**
 * Cezar API connection watch for #errors: unhealthy = `GET /health` fails or the
 * workspace event stream is disconnected. One alert per outage once it lasted
 * `graceMs` (re-alert only after `alertCooldownMs`), one recovery message when
 * Cezar is back. State is persisted so a restart mid-outage neither re-alerts
 * nor forgets to announce the recovery. Independent of `taskNotifications`: the
 * Cezar webhook cannot report its own outage, so nothing is duplicated.
 */
export class OutageMonitor {
  constructor(
    private readonly ctx: FeatureContext,
    private readonly store: MonitoringStore,
    private readonly o: OutageOptions,
  ) {}

  private state(): OutageState | undefined {
    const raw = this.store.meta(META_KEY);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as OutageState;
    } catch {
      return undefined;
    }
  }

  private save(s: OutageState | undefined): void {
    this.store.setMeta(META_KEY, s === undefined ? undefined : JSON.stringify(s));
  }

  private async healthy(): Promise<{ ok: boolean; why: string }> {
    try {
      await this.ctx.cezar.health();
    } catch {
      return { ok: false, why: 'Cezar API 응답 없음' };
    }
    if (!this.ctx.runtime.eventStreamConnected()) return { ok: false, why: '이벤트 스트림 연결 끊김' };
    return { ok: true, why: '' };
  }

  async check(): Promise<void> {
    const now = this.ctx.now();
    const h = await this.healthy();
    const s = this.state();
    const channelId = this.ctx.config.discord.channels.errors;
    if (!h.ok) {
      if (!s) {
        this.save({ since: now.toISOString() });
        return;
      }
      if (now.getTime() - Date.parse(s.since) < this.o.graceMs) return;
      const minutes = Math.round((now.getTime() - Date.parse(s.since)) / 60_000);
      const res = await this.ctx.notifier.post({
        channelId,
        key: 'mon:cezar:outage',
        cooldownMs: this.ctx.config.features.alertCooldownMs,
        text: `🚨 Cezar 연결 장애: ${h.why} (약 ${minutes}분째). 승인·질문·작업 알림이 지연될 수 있습니다.`,
      });
      if (res.status === 'sent') this.save({ ...s, alertedAt: now.toISOString() });
      return;
    }
    if (!s) return;
    this.save(undefined);
    if (!s.alertedAt) return;
    const minutes = Math.max(1, Math.round((now.getTime() - Date.parse(s.since)) / 60_000));
    await this.ctx.notifier.post({ channelId, key: `mon:cezar:recovered:${s.since}`, text: `✅ Cezar 연결 복구 (장애 약 ${minutes}분).` });
  }
}
