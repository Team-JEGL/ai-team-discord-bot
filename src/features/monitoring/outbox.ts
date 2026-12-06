import { randomBytes } from 'node:crypto';
import type { APIEmbed } from 'discord.js';
import { safeText } from '../../discord/render.js';
import { redact, redactField } from '../../log.js';
import { hidePaths } from './format.js';
import type { FeatureContext } from '../types.js';

const RETRY_MS = 60_000;

interface PendingPost {
  key: string;
  request: string;
  queued_at: number;
  nonce: string;
}

export interface MonitoringPost {
  channelId: string | undefined;
  content?: string;
  embed?: APIEmbed;
  cooldownMs?: number;
}

/** Store only the rendered message in the same transaction as its state change. */
export class MonitoringOutbox {
  private flushing: Promise<number> | undefined;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly source: 'run' | 'attention',
    migrate: (legacy: unknown) => MonitoringPost,
  ) {
    const db = ctx.store.db;
    db.exec('PRAGMA secure_delete = ON; BEGIN IMMEDIATE');
    let rewritten = false;
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mon_outbox (
          key TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          request TEXT NOT NULL,
          queued_at INTEGER NOT NULL,
          next_attempt INTEGER NOT NULL,
          nonce TEXT
        );
        CREATE INDEX IF NOT EXISTS mon_outbox_due ON mon_outbox (source, next_attempt);
      `);
      if (!db.prepare('PRAGMA table_info(mon_outbox)').all().some((column) => column.name === 'nonce')) {
        db.exec('ALTER TABLE mon_outbox ADD COLUMN nonce TEXT');
      }
      const rows = db.prepare('SELECT key, request FROM mon_outbox WHERE source = ? AND nonce IS NULL').all(source) as Array<Pick<PendingPost, 'key' | 'request'>>;
      const update = db.prepare('UPDATE mon_outbox SET request = ?, nonce = ? WHERE key = ?');
      for (const row of rows) {
        update.run(this.encode(migrate(JSON.parse(row.request))), this.nonce(), row.key);
      }
      rewritten = rows.length > 0;
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (rewritten) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  private nonce(): string {
    return randomBytes(16).toString('base64url');
  }

  private encode(post: MonitoringPost): string {
    return JSON.stringify({
      channelId: post.channelId,
      content: post.content === undefined ? undefined : safeText(hidePaths(redact(post.content)), 1900),
      embed: post.embed,
      cooldownMs: post.cooldownMs,
    }, redactField);
  }

  enqueue(key: string, post: MonitoringPost): void {
    if (!post.channelId) return;
    const now = this.ctx.now().getTime();
    this.ctx.store.db.prepare(
      'INSERT INTO mon_outbox (key, source, request, queued_at, next_attempt, nonce) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO NOTHING',
    ).run(key, this.source, this.encode(post), now, now, this.nonce());
  }

  flush(): Promise<number> {
    if (!this.ctx.config.features.taskNotifications) return Promise.resolve(0);
    this.flushing ??= this.deliver().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private async deliver(): Promise<number> {
    const db = this.ctx.store.db;
    const next = db.prepare('SELECT key, request, queued_at, nonce FROM mon_outbox WHERE source = ? AND next_attempt <= ? ORDER BY next_attempt, rowid LIMIT 1');
    const remove = db.prepare('DELETE FROM mon_outbox WHERE key = ? AND nonce = ?');
    const defer = db.prepare('UPDATE mon_outbox SET next_attempt = ? WHERE key = ? AND nonce = ?');
    let sent = 0;
    for (;;) {
      const row = next.get(this.source, this.ctx.now().getTime()) as PendingPost | undefined;
      if (!row) return sent;
      try {
        const { channelId, content, embed, cooldownMs } = JSON.parse(row.request) as MonitoringPost;
        // A cooldown key can be reused by a later alert, but this intent may
        // already have succeeded before a crash between acknowledgement and cleanup.
        const lastSentAt = cooldownMs === undefined ? null : this.ctx.notifier.get(row.key)?.lastSentAt;
        if (lastSentAt && Date.parse(lastSentAt) >= row.queued_at) {
          remove.run(row.key, row.nonce);
          continue;
        }
        const result = await this.ctx.notifier.post({
          channelId, key: row.key, nonce: row.nonce,
          ...(cooldownMs === undefined ? {} : { cooldownMs }),
          message: embed ? { embeds: [embed] } : { content: content ?? "" },
        });
        if (result.status !== 'failed' && result.status !== 'rate-limited') {
          remove.run(row.key, row.nonce);
          if (result.status === 'sent') sent += 1;
          continue;
        }
      } catch (err) {
        this.ctx.logger.warn('monitoring delivery failed', { key: row.key, err });
      }
      defer.run(this.ctx.now().getTime() + RETRY_MS, row.key, row.nonce);
    }
  }
}
