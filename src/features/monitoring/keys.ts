import { createHash } from 'node:crypto';
import type { MonitoringStore } from './store.js';

function opaqueKey(scope: 'problem' | 'delivery', value: string): string {
  const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return `mon:v1:${scope}:${digest}`;
}

export const attentionProblemKey = (key: string): string => opaqueKey('problem', key);
export const monitoringDeliveryKey = (legacyKey: string): string => opaqueKey('delivery', legacyKey);

/** Rewrite the three tables together, including sent rows that no longer have an outbox entry. */
export function migrateMonitoringKeys(store: MonitoringStore): void {
  const marker = 'opaque-keys-v1';
  if (store.meta(marker)) return;
  const db = store.db;
  db.exec('PRAGMA secure_delete = ON');
  const changed = store.transaction(() => {
    if (store.meta(marker)) return false;
    const problems = db.prepare("SELECT key, active, seq, updated_at FROM mon_attention WHERE key != '__seeded__'").all() as Array<{
      key: string; active: number; seq: number; updated_at: string;
    }>;
    const queue = db.prepare('SELECT key FROM mon_outbox').all() as Array<{ key: string }>;
    const insertProblem = db.prepare('INSERT INTO mon_attention (key, active, seq, updated_at) VALUES (?, ?, ?, ?)');
    const updateQueue = db.prepare('UPDATE mon_outbox SET key = ? WHERE key = ?');
    const hasNotifications = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'notifications'").get();
    const history = hasNotifications
      ? db.prepare("SELECT dedup_key AS key FROM notifications WHERE dedup_key GLOB 'mon:attn:*' OR dedup_key GLOB 'mon:run:*'").all() as Array<{ key: string }>
      : [];
    db.exec("DELETE FROM mon_attention WHERE key != '__seeded__'");
    for (const row of problems) insertProblem.run(attentionProblemKey(row.key), row.active, row.seq, row.updated_at);
    for (const row of queue) updateQueue.run(monitoringDeliveryKey(row.key), row.key);
    if (hasNotifications) {
      const updateHistory = db.prepare('UPDATE notifications SET dedup_key = ? WHERE dedup_key = ?');
      for (const key of new Set([...queue, ...history].map((row) => row.key))) {
        updateHistory.run(monitoringDeliveryKey(key), key);
      }
    }
    store.setMeta(marker, '1');
    return problems.length + queue.length + history.length > 0;
  });
  if (changed) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}
