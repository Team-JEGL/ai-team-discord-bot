import { randomUUID } from 'node:crypto';
import type { APIActionRowComponent, APIComponentInMessageActionRow, APIEmbed } from 'discord.js';
import type { BotStore } from '../db.js';
import type { Logger } from '../log.js';
import { safeText } from '../discord/render.js';
import { DISCORD_CHUNK, splitMessage } from './split.js';

/** A bot-initiated message. Mentions are always disabled by the sink. */
export interface OutboundMessage {
  content?: string;
  embeds?: APIEmbed[];
  components?: APIActionRowComponent<APIComponentInMessageActionRow>[];
}

/** Where messages go. Implemented over discord.js in src/discord/bot.ts, faked in tests. */
export interface DiscordSink {
  send(channelId: string, message: OutboundMessage, nonce?: string): Promise<string>;
  edit(channelId: string, messageId: string, message: OutboundMessage): Promise<void>;
}

export type PostStatus = 'sent' | 'duplicate' | 'no-channel' | 'rate-limited' | 'failed';

export interface PostRequest {
  /** Target channel id; `undefined` (channel not configured) skips the post. */
  channelId: string | undefined;
  /**
   * Stable identity of the notification (e.g. `run:<id>:status:done`). The same key is
   * suppressed once recorded as sent, unless `cooldownMs` permits a new delivery.
   */
  key: string;
  /** Plain text, split into several messages when longer than one Discord message. */
  text?: string;
  /** A structured message (embeds/buttons); sent as one message. */
  message?: OutboundMessage;
  cooldownMs?: number;
  /** Stable Discord nonce for retries of one structured outbox message. */
  nonce?: string;
}

export interface PostResult {
  status: PostStatus;
  messageIds: string[];
}

export interface NotificationRow {
  key: string;
  channelId: string;
  state: 'sending' | 'sent' | 'failed';
  messageIds: string[];
  firstAt: string;
  lastSentAt: string | null;
  suppressed: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS notifications (
  dedup_key TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  state TEXT NOT NULL,
  message_ids TEXT NOT NULL DEFAULT '[]',
  owner TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_sent_at TEXT,
  suppressed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`;

type SqlRow = Record<string, string | number | null>;

export interface NotifierOptions {
  store: BotStore;
  sink: DiscordSink;
  logger: Logger;
  maxPerMinute: number;
  now?: () => Date;
  /** Identifies this process; a `sending` row of another owner is treated as possibly delivered. */
  owner?: string;
}

/**
 * Durable, deduplicating outbox for bot-initiated messages.
 *
 * The key is reserved in SQLite before the Discord call. Ordinary posts
 * suppress an interrupted reservation because the message may have landed.
 * A durable single-message outbox can retry that reservation with its stable
 * nonce, subject to Discord’s deduplication window. Send errors and local rate
 * limits release the reservation for retry.
 */
export class Notifier {
  private readonly owner: string;
  private readonly recent = new Map<string, number[]>();

  constructor(private readonly o: NotifierOptions) {
    this.owner = o.owner ?? randomUUID();
    o.store.db.exec(SCHEMA);
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  get(key: string): NotificationRow | undefined {
    const r = this.o.store.db.prepare('SELECT * FROM notifications WHERE dedup_key = ?').get(key) as SqlRow | undefined;
    if (!r) return undefined;
    return {
      key: String(r.dedup_key),
      channelId: String(r.channel_id),
      state: String(r.state) as NotificationRow['state'],
      messageIds: JSON.parse(String(r.message_ids)) as string[],
      firstAt: String(r.first_at),
      lastSentAt: r.last_sent_at === null ? null : String(r.last_sent_at),
      suppressed: Number(r.suppressed),
    };
  }

  /** True when `key` was already delivered (or is being delivered). */
  has(key: string): boolean {
    const row = this.get(key);
    return row !== undefined && row.state !== 'failed';
  }

  private allowRate(channelId: string): boolean {
    const now = this.now().getTime();
    const list = (this.recent.get(channelId) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= this.o.maxPerMinute) {
      this.recent.set(channelId, list);
      return false;
    }
    list.push(now);
    this.recent.set(channelId, list);
    return true;
  }

  /** Atomically reserve `key` for this send. */
  private reserve(key: string, channelId: string, cooldownMs: number | undefined, replaySending: boolean): boolean {
    const db = this.o.store.db;
    const at = this.now().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.get(key);
      let ok = false;
      if (!row) {
        db.prepare('INSERT INTO notifications (dedup_key, channel_id, state, owner, first_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
          key,
          channelId,
          'sending',
          this.owner,
          at,
          at,
        );
        ok = true;
      } else if (row.state === 'failed' || (row.state === 'sending' && replaySending)) {
        ok = true;
      } else if (row.state === 'sent' && cooldownMs !== undefined && row.lastSentAt !== null && Date.parse(row.lastSentAt) + cooldownMs <= this.now().getTime()) {
        ok = true;
      }
      if (ok && row) {
        db.prepare("UPDATE notifications SET state = 'sending', channel_id = ?, owner = ?, updated_at = ? WHERE dedup_key = ?").run(channelId, this.owner, at, key);
      } else if (!ok) {
        db.prepare('UPDATE notifications SET suppressed = suppressed + 1, updated_at = ? WHERE dedup_key = ?').run(at, key);
      }
      db.exec('COMMIT');
      return ok;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  async post(req: PostRequest): Promise<PostResult> {
    if (!req.channelId) return { status: 'no-channel', messageIds: [] };
    if (req.nonce !== undefined && (req.text !== undefined || !req.message)) throw new Error('a nonce requires one structured message');
    if (!this.reserve(req.key, req.channelId, req.cooldownMs, req.nonce !== undefined)) return { status: 'duplicate', messageIds: this.get(req.key)?.messageIds ?? [] };
    if (!this.allowRate(req.channelId)) {
      // Released, not consumed: the next occurrence of the same key may still be delivered.
      this.o.store.db.prepare("UPDATE notifications SET state = 'failed', updated_at = ? WHERE dedup_key = ? AND state = 'sending' AND owner = ?").run(this.now().toISOString(), req.key, this.owner);
      this.o.logger.warn('notification dropped by channel rate limit', { key: req.key, channelId: req.channelId });
      return { status: 'rate-limited', messageIds: [] };
    }

    const parts: OutboundMessage[] = [];
    if (req.text !== undefined) for (const chunk of splitMessage(safeText(req.text, 200_000), DISCORD_CHUNK)) parts.push({ content: chunk });
    if (req.message) parts.push(req.message);
    const ids: string[] = [];
    try {
      for (const part of parts) ids.push(await this.o.sink.send(req.channelId, part, req.nonce));
    } catch (err) {
      const at = this.now().toISOString();
      if (ids.length === 0) {
        this.o.store.db.prepare("UPDATE notifications SET state = 'failed', updated_at = ? WHERE dedup_key = ? AND state = 'sending' AND owner = ?").run(at, req.key, this.owner);
        this.o.logger.warn('notification send failed; will retry on the next occurrence', { key: req.key, err });
        return { status: 'failed', messageIds: [] };
      }
      // Part of it is visible already: re-sending would duplicate those parts.
      this.o.store.db
        .prepare("UPDATE notifications SET state = 'sent', message_ids = ?, last_sent_at = ?, updated_at = ? WHERE dedup_key = ?")
        .run(JSON.stringify(ids), at, at, req.key);
      this.o.logger.error('notification partially delivered', { key: req.key, delivered: ids.length, total: parts.length, err });
      return { status: 'sent', messageIds: ids };
    }
    const at = this.now().toISOString();
    this.o.store.db
      .prepare("UPDATE notifications SET state = 'sent', message_ids = ?, last_sent_at = ?, updated_at = ? WHERE dedup_key = ?")
      .run(JSON.stringify(ids), at, at, req.key);
    return { status: 'sent', messageIds: ids };
  }

  /** Redraw the (first) message posted under `key`. Returns false when nothing was posted. */
  async edit(key: string, message: OutboundMessage): Promise<boolean> {
    const row = this.get(key);
    const id = row?.messageIds[0];
    if (!row || !id) return false;
    await this.o.sink.edit(row.channelId, id, message);
    return true;
  }
}
