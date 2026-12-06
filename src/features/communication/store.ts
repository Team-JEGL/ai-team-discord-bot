/**
 * SQLite state of the communication feature (tables prefixed `comm_`). Shares the bot's
 * database connection; every multi-step change runs in a `BEGIN IMMEDIATE` transaction or a
 * single conditional UPDATE, so two clicks (or two processes) never both win a claim.
 */
import { randomUUID } from 'node:crypto';
import type { BotStore } from '../../db.js';
import type { AskQuestionView } from './format.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS comm_kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comm_outbound (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id TEXT NOT NULL,
  text TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  matched_message_id TEXT
);
CREATE TABLE IF NOT EXISTS comm_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qkey TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  manager_id TEXT,
  message_id TEXT,
  message_seq INTEGER,
  project_id TEXT,
  run_id TEXT,
  request_id TEXT,
  title TEXT,
  questions TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  claim_id TEXT,
  claimed_at TEXT,
  answered_via TEXT,
  answer TEXT,
  selections TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  asked_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS comm_questions_run ON comm_questions(run_id);
CREATE TABLE IF NOT EXISTS comm_stop_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
`;

/** `open`: answerable · `claimed`: one answer in flight · `unknown`: a send whose outcome was lost · `answered` / `closed`: final. */
export type QuestionState = 'open' | 'claimed' | 'unknown' | 'answered' | 'closed';
export type AnsweredVia = 'discord' | 'web';

export interface QuestionRow {
  id: number;
  key: string;
  kind: 'manager' | 'run';
  managerId: string | null;
  messageId: string | null;
  messageSeq: number | null;
  projectId: string | null;
  runId: string | null;
  requestId: string | null;
  title: string | null;
  questions: AskQuestionView[];
  state: QuestionState;
  claimId: string | null;
  claimedAt: string | null;
  answeredVia: AnsweredVia | null;
  answer: string | null;
  /** Select-menu choices per question index (option indices). */
  selections: Record<string, number[]>;
  idempotencyKey: string | null;
  askedAt: string;
}

type SqlRow = Record<string, string | number | null>;

function toRow(r: SqlRow): QuestionRow {
  const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    id: Number(r.id),
    key: String(r.qkey),
    kind: String(r.kind) as QuestionRow['kind'],
    managerId: s('manager_id'),
    messageId: s('message_id'),
    messageSeq: r.message_seq === null ? null : Number(r.message_seq),
    projectId: s('project_id'),
    runId: s('run_id'),
    requestId: s('request_id'),
    title: s('title'),
    questions: JSON.parse(String(r.questions)) as AskQuestionView[],
    state: String(r.state) as QuestionState,
    claimId: s('claim_id'),
    claimedAt: s('claimed_at'),
    answeredVia: s('answered_via') as AnsweredVia | null,
    answer: s('answer'),
    selections: JSON.parse(String(r.selections)) as Record<string, number[]>,
    idempotencyKey: s('idempotency_key'),
    askedAt: String(r.asked_at),
  };
}

export interface NewQuestion {
  key: string;
  kind: 'manager' | 'run';
  managerId?: string;
  messageId?: string;
  messageSeq?: number;
  projectId?: string;
  runId?: string;
  requestId?: string;
  title?: string;
  questions: AskQuestionView[];
  idempotencyKey?: string;
  askedAt: string;
}

export class CommStore {
  constructor(
    private readonly store: BotStore,
    private readonly now: () => Date,
  ) {
    store.db.exec(SCHEMA);
  }

  private get db() {
    return this.store.db;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  // ---- key/value ------------------------------------------------------------------------

  getKv(k: string): string | undefined {
    const r = this.db.prepare('SELECT v FROM comm_kv WHERE k = ?').get(k) as SqlRow | undefined;
    return r ? String(r.v) : undefined;
  }

  setKv(k: string, v: string): void {
    this.db.prepare('INSERT INTO comm_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  /** Sets `k` only when absent; returns the stored value either way (first writer wins). */
  initKv(k: string, v: string): string {
    this.db.prepare('INSERT OR IGNORE INTO comm_kv (k, v) VALUES (?, ?)').run(k, v);
    return this.getKv(k) ?? v;
  }

  // ---- Discord-originated manager messages (mirror echo detection) -------------------------

  recordOutbound(managerId: string, text: string): void {
    this.db.prepare('INSERT INTO comm_outbound (manager_id, text, sent_at) VALUES (?, ?, ?)').run(managerId, text, this.iso());
    // Bounded: keep the last 200.
    this.db.prepare('DELETE FROM comm_outbound WHERE id NOT IN (SELECT id FROM comm_outbound ORDER BY id DESC LIMIT 200)').run();
  }

  /** Non-binding: was `text` sent from Discord recently (e.g. `/manager message force` closing an ask)? */
  sentFromDiscord(managerId: string, text: string, windowMs: number): boolean {
    const since = new Date(this.now().getTime() - windowMs).toISOString();
    return this.db.prepare('SELECT 1 FROM comm_outbound WHERE manager_id = ? AND text = ? AND sent_at >= ? LIMIT 1').get(managerId, text, since) !== undefined;
  }

  /**
   * True when `text` (a user message of the manager chat) was sent from Discord within
   * `windowMs`. The record is bound to the message id, so a later identical web message is
   * still shown as typed on the web; the same message id always gives the same answer.
   */
  matchOutbound(managerId: string, messageId: string, text: string, windowMs: number): boolean {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const bound = db.prepare('SELECT id FROM comm_outbound WHERE matched_message_id = ?').get(messageId) as SqlRow | undefined;
      let hit = bound !== undefined;
      if (!hit) {
        const since = new Date(this.now().getTime() - windowMs).toISOString();
        const r = db
          .prepare('SELECT id FROM comm_outbound WHERE manager_id = ? AND text = ? AND matched_message_id IS NULL AND sent_at >= ? ORDER BY id LIMIT 1')
          .get(managerId, text, since) as SqlRow | undefined;
        if (r) {
          db.prepare('UPDATE comm_outbound SET matched_message_id = ? WHERE id = ?').run(messageId, Number(r.id));
          hit = true;
        }
      }
      db.exec('COMMIT');
      return hit;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- questions ------------------------------------------------------------------------

  /** Insert the question if its key is new; returns the stored row. */
  upsertQuestion(q: NewQuestion): QuestionRow {
    const at = this.iso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO comm_questions (qkey, kind, manager_id, message_id, message_seq, project_id, run_id, request_id, title, questions, idempotency_key, asked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        q.key,
        q.kind,
        q.managerId ?? null,
        q.messageId ?? null,
        q.messageSeq ?? null,
        q.projectId ?? null,
        q.runId ?? null,
        q.requestId ?? null,
        q.title ?? null,
        JSON.stringify(q.questions),
        q.idempotencyKey ?? null,
        q.askedAt,
        at,
        at,
      );
    return this.byKey(q.key)!;
  }

  byKey(key: string): QuestionRow | undefined {
    const r = this.db.prepare('SELECT * FROM comm_questions WHERE qkey = ?').get(key) as SqlRow | undefined;
    return r ? toRow(r) : undefined;
  }

  byId(id: number): QuestionRow | undefined {
    const r = this.db.prepare('SELECT * FROM comm_questions WHERE id = ?').get(id) as SqlRow | undefined;
    return r ? toRow(r) : undefined;
  }

  /** Every question that is not final (open, claimed or unknown). */
  live(): QuestionRow[] {
    return (this.db.prepare("SELECT * FROM comm_questions WHERE state IN ('open', 'claimed', 'unknown') ORDER BY id").all() as SqlRow[]).map(toRow);
  }

  liveForRun(runId: string): QuestionRow[] {
    return (this.db.prepare("SELECT * FROM comm_questions WHERE run_id = ? AND state IN ('open', 'claimed', 'unknown') ORDER BY id").all(runId) as SqlRow[]).map(toRow);
  }

  /** Atomic claim: exactly one caller moves an `open` question to `claimed`, recording the answer it will send. */
  claim(id: number, answer: string): string | undefined {
    const claimId = randomUUID();
    const r = this.db
      .prepare("UPDATE comm_questions SET state = 'claimed', claim_id = ?, claimed_at = ?, answer = ?, updated_at = ? WHERE id = ? AND state = 'open'")
      .run(claimId, this.iso(), answer, this.iso(), id);
    return Number(r.changes) === 1 ? claimId : undefined;
  }

  /** Give a claim back (the send did not happen). Only the holder may release. */
  release(id: number, claimId: string): void {
    this.db.prepare("UPDATE comm_questions SET state = 'open', claim_id = NULL, answer = NULL, updated_at = ? WHERE id = ? AND claim_id = ? AND state = 'claimed'").run(this.iso(), id, claimId);
  }

  /** Claims left behind by a crash (older than `maxAgeMs`) become `unknown`, so reconcile decides them. */
  expireClaims(maxAgeMs: number): number {
    const cutoff = new Date(this.now().getTime() - maxAgeMs).toISOString();
    const r = this.db.prepare("UPDATE comm_questions SET state = 'unknown', updated_at = ? WHERE state = 'claimed' AND claimed_at < ?").run(this.iso(), cutoff);
    return Number(r.changes);
  }

  /** The send's outcome is unknown (lost connection): no automatic retry, reconcile decides. */
  markUnknown(id: number, claimId: string): void {
    this.db.prepare("UPDATE comm_questions SET state = 'unknown', updated_at = ? WHERE id = ? AND claim_id = ? AND state = 'claimed'").run(this.iso(), id, claimId);
  }

  /** An `unknown` question that reconcile found still open: answerable again. */
  reopen(id: number): boolean {
    const r = this.db.prepare("UPDATE comm_questions SET state = 'open', claim_id = NULL, answer = NULL, updated_at = ? WHERE id = ? AND state = 'unknown'").run(this.iso(), id);
    return Number(r.changes) === 1;
  }

  /** Final: answered (from Discord or the web) or closed without an answer we know. Returns false when already final. */
  finish(id: number, state: 'answered' | 'closed', via: AnsweredVia | null, answer: string | null): boolean {
    const r = this.db
      .prepare("UPDATE comm_questions SET state = ?, answered_via = ?, answer = ?, updated_at = ? WHERE id = ? AND state IN ('open', 'claimed', 'unknown')")
      .run(state, via, answer, this.iso(), id);
    return Number(r.changes) === 1;
  }

  setSelection(id: number, questionIndex: number, optionIndices: number[]): void {
    const row = this.byId(id);
    if (!row) return;
    const sel = { ...row.selections, [String(questionIndex)]: optionIndices };
    this.db.prepare('UPDATE comm_questions SET selections = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(sel), this.iso(), id);
  }

  // ---- /manager stop confirmation tokens ----------------------------------------------------

  createStopToken(userId: string, ttlMs: number): string {
    const token = randomUUID().replace(/-/g, '').slice(0, 16);
    this.db.prepare('DELETE FROM comm_stop_tokens WHERE expires_at < ?').run(this.iso());
    this.db.prepare('INSERT INTO comm_stop_tokens (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, new Date(this.now().getTime() + ttlMs).toISOString());
    return token;
  }

  /** One use, unexpired: a double click or a stale button stops nothing. */
  consumeStopToken(token: string): 'ok' | 'used' | 'expired' | 'unknown' {
    const r = this.db.prepare('SELECT * FROM comm_stop_tokens WHERE token = ?').get(token) as SqlRow | undefined;
    if (!r) return 'unknown';
    if (String(r.expires_at) < this.iso()) return 'expired';
    const u = this.db.prepare('UPDATE comm_stop_tokens SET used = 1 WHERE token = ? AND used = 0').run(token);
    return Number(u.changes) === 1 ? 'ok' : 'used';
  }
}
