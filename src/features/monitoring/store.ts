import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mon_runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,
  runner TEXT,
  seq INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mon_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mon_actions (
  token TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  text TEXT,
  idempotency_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mon_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT
);
`;

type SqlRow = Record<string, string | number | null>;

export interface RunState {
  runId: string;
  projectId: string;
  status: string;
  runner: string | null;
  seq: number;
  updatedAt: string;
}

export type ActionKind = 'stop' | 'resume';
/** `pending`: buttons live · `claimed`: one click in flight · `done`/`refused`/`cancelled`: closed. */
export type ActionState = 'pending' | 'claimed' | 'done' | 'refused' | 'cancelled';

export interface ActionRow {
  token: string;
  kind: ActionKind;
  projectId: string;
  runId: string;
  text: string | null;
  idempotencyKey: string;
  userId: string;
  state: ActionState;
  result: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface AuditRow {
  at: string;
  userId: string;
  action: string;
  projectId: string;
  runId: string;
  outcome: string;
  detail: string | null;
}

export class MonitoringStore {
  constructor(readonly db: DatabaseSync) {
    db.exec(SCHEMA);
  }

  getRun(runId: string): RunState | undefined {
    const r = this.db.prepare('SELECT * FROM mon_runs WHERE run_id = ?').get(runId) as SqlRow | undefined;
    if (!r) return undefined;
    return {
      runId: String(r.run_id),
      projectId: String(r.project_id),
      status: String(r.status),
      runner: r.runner === null ? null : String(r.runner),
      seq: Number(r.seq),
      updatedAt: String(r.updated_at),
    };
  }

  runnerOf(runId: string): string | null {
    return this.getRun(runId)?.runner ?? null;
  }

  /** Insert or update a run's last-known state. `runner: undefined` keeps the stored runner. */
  putRun(s: { runId: string; projectId: string; status: string; runner: string | undefined; seq: number }, at: string): void {
    this.db
      .prepare(
        `INSERT INTO mon_runs (run_id, project_id, status, runner, seq, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET project_id = excluded.project_id, status = excluded.status,
           runner = COALESCE(excluded.runner, mon_runs.runner), seq = excluded.seq, updated_at = excluded.updated_at`,
      )
      .run(s.runId, s.projectId, s.status, s.runner ?? null, s.seq, at, at);
  }

  deleteRun(runId: string): void {
    this.db.prepare('DELETE FROM mon_runs WHERE run_id = ?').run(runId);
  }

  countRuns(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM mon_runs').get() as SqlRow).n);
  }

  meta(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM mon_meta WHERE key = ?').get(key) as SqlRow | undefined;
    return r ? String(r.value) : undefined;
  }

  setMeta(key: string, value: string | undefined): void {
    if (value === undefined) this.db.prepare('DELETE FROM mon_meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO mon_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  createAction(a: { kind: ActionKind; projectId: string; runId: string; text: string | null; userId: string }, now: Date, ttlMs: number): ActionRow {
    const token = randomBytes(12).toString('base64url');
    const at = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const idempotencyKey = randomUUID();
    this.db
      .prepare(
        'INSERT INTO mon_actions (token, kind, project_id, run_id, text, idempotency_key, user_id, state, created_at, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(token, a.kind, a.projectId, a.runId, a.text, idempotencyKey, a.userId, 'pending', at, expiresAt, at);
    return this.getAction(token)!;
  }

  getAction(token: string): ActionRow | undefined {
    const r = this.db.prepare('SELECT * FROM mon_actions WHERE token = ?').get(token) as SqlRow | undefined;
    if (!r) return undefined;
    return {
      token: String(r.token),
      kind: String(r.kind) as ActionKind,
      projectId: String(r.project_id),
      runId: String(r.run_id),
      text: r.text === null ? null : String(r.text),
      idempotencyKey: String(r.idempotency_key),
      userId: String(r.user_id),
      state: String(r.state) as ActionState,
      result: r.result === null ? null : String(r.result),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
    };
  }

  /** Atomically move `from` → `to`; false when another click got there first. */
  transitionAction(token: string, from: ActionState, to: ActionState, at: string, result?: string): boolean {
    const res = this.db
      .prepare('UPDATE mon_actions SET state = ?, result = COALESCE(?, result), updated_at = ? WHERE token = ? AND state = ?')
      .run(to, result ?? null, at, token, from);
    return Number(res.changes) === 1;
  }

  audit(row: AuditRow): void {
    this.db
      .prepare('INSERT INTO mon_audit (at, user_id, action, project_id, run_id, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.at, row.userId, row.action, row.projectId, row.runId, row.outcome, row.detail);
  }

  auditLog(): AuditRow[] {
    return (this.db.prepare('SELECT * FROM mon_audit ORDER BY id').all() as SqlRow[]).map((r) => ({
      at: String(r.at),
      userId: String(r.user_id),
      action: String(r.action),
      projectId: String(r.project_id),
      runId: String(r.run_id),
      outcome: String(r.outcome),
      detail: r.detail === null ? null : String(r.detail),
    }));
  }

  pruneActions(before: string): void {
    this.db.prepare("DELETE FROM mon_actions WHERE expires_at < ? AND state != 'claimed'").run(before);
  }
}
