import type { Logger } from '../log.js';

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/** Incremental `text/event-stream` parser (WHATWG rules for event/data/id fields). */
export class SseParser {
  private buffer = '';
  private skipLeadingLf = false;
  private eventName = '';
  private dataLines: string[] = [];
  private lastId: string | undefined;

  push(chunk: string): SseEvent[] {
    if (chunk.length === 0) return [];
    this.buffer += this.skipLeadingLf && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
    this.skipLeadingLf = false;
    const out: SseEvent[] = [];
    let idx: number;
    while ((idx = this.buffer.search(/\r\n|\r|\n/)) !== -1) {
      const line = this.buffer.slice(0, idx);
      const sepLen = this.buffer.startsWith('\r\n', idx) ? 2 : 1;
      // CR already ends the line. A following LF, even in the next chunk, belongs to it.
      this.skipLeadingLf = this.buffer[idx] === '\r' && idx === this.buffer.length - 1;
      this.buffer = this.buffer.slice(idx + sepLen);
      if (line === '') {
        if (this.dataLines.length > 0) {
          const ev: SseEvent = { event: this.eventName || 'message', data: this.dataLines.join('\n') };
          if (this.lastId !== undefined) ev.id = this.lastId;
          out.push(ev);
        }
        this.eventName = '';
        this.dataLines = [];
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') this.eventName = value;
      else if (field === 'data') this.dataLines.push(value);
      else if (field === 'id') this.lastId = value;
    }
    return out;
  }
}

export interface EventStreamOptions {
  url: string;
  logger: Logger;
  onEvent: (event: SseEvent) => void;
  /** Called after every successful (re)connect, before events flow — the reconcile hook. */
  onConnected: () => void;
  onDisconnected: (reason: string) => void;
  fetchImpl?: typeof fetch;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** No byte (Cezar sends `ping`s) for this long → treat the stream as dead and reconnect. */
  idleTimeoutMs?: number;
}

/**
 * Long-lived subscription to `GET /api/v1/workspace/events?slim=1` with
 * exponential-backoff reconnect. The workspace stream has no durable replay
 * cursor in 0.20.0, so every (re)connect triggers `onConnected`, which the
 * caller uses to re-read the official pending/history lists.
 */
export class EventStream {
  private controller: AbortController | undefined;
  private stopped = false;
  private connected = false;
  private loop: Promise<void> | undefined;
  private wakeSleep: (() => void) | undefined;

  constructor(private readonly opts: EventStreamOptions) {}

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    if (this.loop) return;
    this.stopped = false;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.controller?.abort();
    this.wakeSleep?.();
    await this.loop;
    this.loop = undefined;
  }

  private async run(): Promise<void> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const min = this.opts.minBackoffMs ?? 1_000;
    const max = this.opts.maxBackoffMs ?? 60_000;
    const idle = this.opts.idleTimeoutMs ?? 90_000;
    let backoff = min;
    while (!this.stopped) {
      const controller = new AbortController();
      this.controller = controller;
      let reason = 'stream ended';
      let idleTimer: NodeJS.Timeout | undefined;
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => controller.abort(new Error('idle timeout')), idle);
      };
      try {
        armIdle();
        const res = await fetchImpl(this.opts.url, { headers: { accept: 'text/event-stream' }, signal: controller.signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        this.connected = true;
        backoff = min;
        this.opts.logger.info('cezar event stream connected');
        this.opts.onConnected();
        const parser = new SseParser();
        const decoder = new TextDecoder();
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          armIdle();
          for (const ev of parser.push(decoder.decode(chunk, { stream: true }))) {
            try {
              this.opts.onEvent(ev);
            } catch (err) {
              this.opts.logger.error('event handler failed', { err, event: ev.event });
            }
          }
        }
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err);
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
      const wasConnected = this.connected;
      this.connected = false;
      if (this.stopped) break;
      if (wasConnected) this.opts.onDisconnected(reason);
      this.opts.logger.warn('cezar event stream down; reconnecting', { reason, backoffMs: backoff });
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          this.wakeSleep = undefined;
          resolve();
        }, backoff);
        this.wakeSleep = () => {
          clearTimeout(t);
          this.wakeSleep = undefined;
          resolve();
        };
      });
      backoff = Math.min(max, backoff * 2);
    }
  }
}
