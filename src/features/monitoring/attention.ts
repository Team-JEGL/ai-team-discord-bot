import { z } from 'zod';
import type { FeatureContext } from '../types.js';
import { clean, isGithubPrUrl } from './format.js';
import { attentionProblemKey, monitoringDeliveryKey } from './keys.js';
import { MonitoringOutbox } from './outbox.js';

/**
 * PR CI failures, failing automations and GitHub being unavailable for a project,
 * as derived by Cezar itself in `GET /workspace/managers/:id/snapshot`
 * (dist/managers/snapshot.js: attention kinds `pr-checks-failing`,
 * `automation-failing`; per-project `prsUnavailable`). Nothing else is inferred:
 * deploy failures and GitHub auth errors as such are not exposed by Cezar 0.20.0.
 *
 * Each problem is an episode: announced once when it appears (never on the first
 * poll after start — no backfill), forgotten when it disappears, announced again
 * if it comes back. Episodes are persisted, so a restart does not re-announce.
 */

const WATCHED_KINDS = new Set(['pr-checks-failing', 'automation-failing']);

const snapshotSchema = z.object({
  projects: z
    .array(z.object({ projectId: z.string(), name: z.string().optional().catch(undefined), prsUnavailable: z.string().optional().catch(undefined) }))
    .catch([]),
  attention: z
    .array(
      z.object({
        key: z.string(),
        kind: z.string(),
        projectId: z.string(),
        title: z.string().optional().catch(undefined),
        detail: z.string().optional().catch(undefined),
        number: z.number().optional().catch(undefined),
        url: z.string().optional().catch(undefined),
      }),
    )
    .catch([]),
});
export type ManagerSnapshot = z.infer<typeof snapshotSchema>;
export { snapshotSchema };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mon_attention (
  key TEXT PRIMARY KEY,
  active INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
`;

interface Problem {
  key: string;
  text: string;
}

function problems(s: ManagerSnapshot): Problem[] {
  const out: Problem[] = [];
  for (const a of s.attention) {
    if (!WATCHED_KINDS.has(a.kind)) continue;
    const what = a.kind === 'pr-checks-failing' ? `🔴 CI 실패: PR #${a.number ?? '?'}` : '🔴 자동화 실패';
    const link = isGithubPrUrl(a.url) ? `\n${a.url}` : '';
    out.push({ key: a.key, text: `${what} — ${clean(a.title, 200)} (${clean(a.projectId, 60)})${a.detail ? `\n${clean(a.detail, 400)}` : ''}${link}` });
  }
  for (const p of s.projects) {
    if (!p.prsUnavailable) continue;
    out.push({ key: `github-unavailable:${p.projectId}`, text: `⚠️ GitHub 조회 불가 (${clean(p.name ?? p.projectId, 60)}): ${clean(p.prsUnavailable, 300)}` });
  }
  return out;
}

export class AttentionWatcher {
  private readonly outbox: MonitoringOutbox;

  constructor(private readonly ctx: FeatureContext) {
    ctx.store.db.exec(SCHEMA);
    this.outbox = new MonitoringOutbox(ctx, 'attention', (legacy) => ({
      channelId: ctx.config.discord.channels.errors,
      content: z.object({ text: z.string() }).parse(legacy).text,
    }));
  }

  private get seeded(): boolean {
    return (this.ctx.store.db.prepare("SELECT 1 AS x FROM mon_attention WHERE key = '__seeded__'").get() as unknown) !== undefined;
  }

  async poll(): Promise<number> {
    const snap = await this.ctx.http.get(`/workspace/managers/${encodeURIComponent(this.ctx.managerId)}/snapshot`, snapshotSchema, { timeoutMs: 20_000 });
    const db = this.ctx.store.db;
    const at = this.ctx.now().toISOString();
    const current = problems(snap);
    db.exec('BEGIN IMMEDIATE');
    try {
      const channelId = this.ctx.config.discord.channels.errors;
      const notify = this.seeded && this.ctx.config.features.taskNotifications && channelId !== undefined;
      const keys = new Set(current.map((p) => attentionProblemKey(p.key)));
      for (const row of db.prepare("SELECT key FROM mon_attention WHERE active = 1 AND key != '__seeded__'").all() as Array<{ key: string }>) {
        if (!keys.has(row.key)) db.prepare('UPDATE mon_attention SET active = 0, updated_at = ? WHERE key = ?').run(at, row.key);
      }
      for (const p of current) {
        const problemKey = attentionProblemKey(p.key);
        const row = db.prepare('SELECT active, seq FROM mon_attention WHERE key = ?').get(problemKey) as { active: number; seq: number } | undefined;
        if (row?.active === 1) continue;
        const seq = (row?.seq ?? 0) + 1;
        db.prepare('INSERT INTO mon_attention (key, active, seq, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(key) DO UPDATE SET active = 1, seq = excluded.seq, updated_at = excluded.updated_at').run(
          problemKey,
          seq,
          at,
        );
        if (notify) {
          const key = monitoringDeliveryKey(`mon:attn:${p.key}:${seq}`);
          this.outbox.enqueue(key, { channelId, content: p.text });
        }
      }
      db.prepare("INSERT INTO mon_attention (key, active, seq, updated_at) VALUES ('__seeded__', 0, 0, ?) ON CONFLICT(key) DO NOTHING").run(at);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return this.retry();
  }

  retry(): Promise<number> {
    return this.outbox.flush();
  }
}
