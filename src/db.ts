import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { ManagerActionStatus, MergePrCard } from './cezar/contract.js';

/** `open`: buttons live · `claimed`: one decision in flight · `closed`: buttons disabled for good. */
export type ApprovalPhase = 'open' | 'claimed' | 'closed';
export type CardStatus = ManagerActionStatus | 'unknown';

export interface ApprovalRow {
  managerId: string;
  actionId: string;
  seq: number;
  proposedAt: string;
  projectId: string;
  prNumber: number;
  title: string | null;
  method: string | null;
  headSha: string | null;
  reason: string | null;
  cezarStatus: CardStatus;
  result: string | null;
  phase: ApprovalPhase;
  closeReason: string | null;
  claimId: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  decision: 'approve' | 'reject' | null;
  decidedBy: string | null;
  decidedAt: string | null;
  discordChannelId: string | null;
  discordMessageId: string | null;
  prUrl: string | null;
  claimOwner: string | null;
  /** Bumped by a trigger in the same statement as any displayed-state change. */
  renderVersion: number;
  /** Highest version known to have been drawn in Discord. */
  renderedVersion: number;
  needsRedraw: boolean;
  updatedAt: string;
}

export interface ApprovalKey {
  managerId: string;
  actionId: string;
}

/** Card statuses only move forward: pending → running → done | failed | rejected. */
const RANK: Record<CardStatus, number> = { pending: 0, running: 1, unknown: 1, done: 2, failed: 2, rejected: 2 };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS approvals (
  manager_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  proposed_at TEXT NOT NULL,
  project_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  title TEXT,
  method TEXT,
  head_sha TEXT,
  reason TEXT,
  cezar_status TEXT NOT NULL,
  result TEXT,
  phase TEXT NOT NULL DEFAULT 'open',
  close_reason TEXT,
  claim_id TEXT,
  claimed_by TEXT,
  claimed_at TEXT,
  decision TEXT,
  decided_by TEXT,
  decided_at TEXT,
  discord_channel_id TEXT,
  discord_message_id TEXT,
  pr_url TEXT,
  claim_owner TEXT,
  render_version INTEGER NOT NULL DEFAULT 0,
  rendered_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (manager_id, action_id)
);
CREATE INDEX IF NOT EXISTS approvals_phase ON approvals(phase);
CREATE TABLE IF NOT EXISTS approval_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS approval_audit_key ON approval_audit(manager_id, action_id);
CREATE TABLE IF NOT EXISTS render_edits (
  token TEXT PRIMARY KEY,
  manager_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  started_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS render_edits_key ON render_edits(manager_id, action_id);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

type SqlRow = Record<string, string | number | null>;

function toRow(r: SqlRow): ApprovalRow {
  const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    managerId: String(r.manager_id),
    actionId: String(r.action_id),
    seq: Number(r.seq),
    proposedAt: String(r.proposed_at),
    projectId: String(r.project_id),
    prNumber: Number(r.pr_number),
    title: s('title'),
    method: s('method'),
    headSha: s('head_sha'),
    reason: s('reason'),
    cezarStatus: String(r.cezar_status) as CardStatus,
    result: s('result'),
    phase: String(r.phase) as ApprovalPhase,
    closeReason: s('close_reason'),
    claimId: s('claim_id'),
    claimedBy: s('claimed_by'),
    claimedAt: s('claimed_at'),
    decision: s('decision') as ApprovalRow['decision'],
    decidedBy: s('decided_by'),
    decidedAt: s('decided_at'),
    discordChannelId: s('discord_channel_id'),
    discordMessageId: s('discord_message_id'),
    prUrl: s('pr_url'),
    claimOwner: s('claim_owner'),
    renderVersion: Number(r.render_version),
    renderedVersion: Number(r.rendered_version),
    needsRedraw: Number(r.render_version) > Number(r.rendered_version),
    updatedAt: String(r.updated_at),
  };
}

export class BotStore {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
    if (file !== ':memory:') {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* best effort */
      }
    }
  }

  shutdown(): void {
    this.db.close();
  }

  /**
   * Idempotent forward migration for databases created by an earlier build:
   * adds missing columns (existing rows, ids and sent markers are kept) and
   * (re)creates the render-version trigger.
   */
  private migrate(): void {
    const userVersion = Number((this.db.prepare('PRAGMA user_version').get() as SqlRow).user_version);
    if (userVersion < 2) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Re-read under the write lock: another connection may have migrated meanwhile.
        const locked = Number((this.db.prepare('PRAGMA user_version').get() as SqlRow).user_version);
        if (locked < 2) this.migrateToV2();
        this.db.exec('PRAGMA user_version = 2; COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS approvals_render_version
      AFTER UPDATE OF cezar_status, result, phase, close_reason, claim_id, decision, decided_by, decided_at, pr_url ON approvals
      FOR EACH ROW
      BEGIN
        UPDATE approvals SET render_version = OLD.render_version + 1 WHERE rowid = NEW.rowid;
      END;
    `);
  }

  /** v0/v1 → v2, inside one transaction; runs once per database. */
  private migrateToV2(): void {
    const have = new Set((this.db.prepare('PRAGMA table_info(approvals)').all() as SqlRow[]).map((r) => String(r.name)));
    const add: Array<[string, string]> = [
      ['pr_url', 'TEXT'],
      ['claim_owner', 'TEXT'],
      ['render_version', 'INTEGER NOT NULL DEFAULT 0'],
      ['rendered_version', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [name, type] of add) if (!have.has(name)) this.db.exec(`ALTER TABLE approvals ADD COLUMN ${name} ${type}`);
    if (have.has('needs_redraw')) this.db.exec('UPDATE approvals SET render_version = rendered_version + 1 WHERE needs_redraw = 1');
    this.db.exec('DROP TRIGGER IF EXISTS approvals_render_version');
  }

  get(key: ApprovalKey): ApprovalRow | undefined {
    const r = this.db.prepare('SELECT * FROM approvals WHERE manager_id = ? AND action_id = ?').get(key.managerId, key.actionId) as SqlRow | undefined;
    return r ? toRow(r) : undefined;
  }

  /**
   * Insert a newly seen card or advance a known one. A status never moves
   * backwards, so a late duplicate SSE frame cannot reopen a decided card.
   */
  upsertCard(managerId: string, card: MergePrCard, now: string): { row: ApprovalRow; isNew: boolean; statusChanged: boolean } {
    const existing = this.get({ managerId, actionId: card.id });
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO approvals (manager_id, action_id, seq, proposed_at, project_id, pr_number, title, method, head_sha, reason,
             cezar_status, result, phase, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(
          managerId,
          card.id,
          card.seq,
          card.at,
          card.action.projectId,
          card.action.number,
          card.action.title ?? null,
          card.action.method ?? null,
          card.action.headSha ?? null,
          card.reason ?? null,
          card.status,
          card.result ?? null,
          now,
          now,
        );
      this.audit({ managerId, actionId: card.id }, 'cezar', 'seen', `status=${card.status}`, now);
      return { row: this.get({ managerId, actionId: card.id })!, isNew: true, statusChanged: false };
    }
    const forward = RANK[card.status] > RANK[existing.cezarStatus] || (existing.cezarStatus === 'unknown' && card.status !== 'pending');
    const resultChanged = card.result !== undefined && card.result !== existing.result && RANK[card.status] >= RANK[existing.cezarStatus];
    if (!forward && !resultChanged) return { row: existing, isNew: false, statusChanged: false };
    const status = forward ? card.status : existing.cezarStatus;
    this.db
      .prepare('UPDATE approvals SET cezar_status = ?, result = ?, updated_at = ? WHERE manager_id = ? AND action_id = ?')
      .run(status, card.result ?? existing.result, now, managerId, card.id);
    if (forward) this.audit({ managerId, actionId: card.id }, 'cezar', 'status', `${existing.cezarStatus}->${status}`, now);
    return { row: this.get({ managerId, actionId: card.id })!, isNew: false, statusChanged: forward };
  }

  setCezarStatus(key: ApprovalKey, status: CardStatus, now: string): void {
    this.db.prepare('UPDATE approvals SET cezar_status = ?, updated_at = ? WHERE manager_id = ? AND action_id = ?').run(status, now, key.managerId, key.actionId);
  }

  setPrUrl(key: ApprovalKey, url: string, now: string): void {
    this.db.prepare('UPDATE approvals SET pr_url = ?, updated_at = ? WHERE manager_id = ? AND action_id = ?').run(url, now, key.managerId, key.actionId);
  }

  setDiscordMessage(key: ApprovalKey, channelId: string, messageId: string, now: string): void {
    this.db
      .prepare('UPDATE approvals SET discord_channel_id = ?, discord_message_id = ?, updated_at = ? WHERE manager_id = ? AND action_id = ?')
      .run(channelId, messageId, now, key.managerId, key.actionId);
  }

  /**
   * Atomically take the single decision slot. Only one caller can move a row
   * from `open` to `claimed`; a second click, a second process or a replayed
   * interaction gets `undefined`.
   */
  claim(key: ApprovalKey, actor: string, decision: 'approve' | 'reject', now: string, owner = 'unknown'): string | undefined {
    const claimId = randomUUID();
    const res = this.db
      .prepare(
        `UPDATE approvals SET phase = 'claimed', claim_id = ?, claim_owner = ?, claimed_by = ?, claimed_at = ?, decision = ?, updated_at = ?
         WHERE manager_id = ? AND action_id = ? AND phase = 'open' AND cezar_status = 'pending' AND decided_at IS NULL`,
      )
      .run(claimId, owner, actor, now, decision, now, key.managerId, key.actionId);
    if (Number(res.changes) !== 1) return undefined;
    this.audit(key, actor, 'claim', decision, now);
    return claimId;
  }

  /** Give the slot back (pre-checks refused before anything was sent to Cezar). */
  releaseClaim(key: ApprovalKey, claimId: string, now: string, why: string): void {
    const res = this.db
      .prepare(
        `UPDATE approvals SET phase = 'open', claim_id = NULL, claim_owner = NULL, claimed_by = NULL, claimed_at = NULL, decision = NULL, updated_at = ?
         WHERE manager_id = ? AND action_id = ? AND claim_id = ? AND phase = 'claimed' AND decided_at IS NULL`,
      )
      .run(now, key.managerId, key.actionId, claimId);
    if (Number(res.changes) === 1) this.audit(key, 'bot', 'release', why, now);
  }

  /**
   * Reopen a claim abandoned by a crashed process. Only claims that never
   * reached the send reservation (`decided_at IS NULL`), that belong to another
   * process instance and that are older than the lease are released; a claim
   * whose decision may have been sent is never reopened.
   */
  releaseStaleClaim(key: ApprovalKey, now: string, olderThan: string, currentOwner: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE approvals SET phase = 'open', claim_id = NULL, claim_owner = NULL, claimed_by = NULL, claimed_at = NULL, decision = NULL, updated_at = ?
         WHERE manager_id = ? AND action_id = ? AND phase = 'claimed' AND decided_at IS NULL
           AND claimed_at < ? AND (claim_owner IS NULL OR claim_owner != ?)`,
      )
      .run(now, key.managerId, key.actionId, olderThan, currentOwner);
    if (Number(res.changes) !== 1) return false;
    this.audit(key, 'bot', 'release', 'stale claim (lease expired, nothing sent); card still pending in Cezar', now);
    return true;
  }

  /**
   * Fence before the decision call: succeeds once, and only for the live claim.
   * After this the row can never return to `open`.
   */
  reserveSend(key: ApprovalKey, claimId: string, actor: string, decision: 'approve' | 'reject', now: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE approvals SET decided_by = ?, decided_at = ?, decision = ?, updated_at = ?
         WHERE manager_id = ? AND action_id = ? AND claim_id = ? AND phase = 'claimed' AND decided_at IS NULL`,
      )
      .run(actor, now, decision, now, key.managerId, key.actionId, claimId);
    if (Number(res.changes) !== 1) return false;
    this.audit(key, actor, 'decision-sent', decision, now);
    return true;
  }

  /**
   * Record the version of the edit that completed last. This deliberately may
   * move backwards: when a stale edit lands after a newer one, Discord really
   * shows the stale state, and the row must stay dirty until it is repaired
   * (by the writer's own loop, or by reconcile after a crash or failure).
   */
  markRendered(key: ApprovalKey, version: number): void {
    this.db.prepare('UPDATE approvals SET rendered_version = ? WHERE manager_id = ? AND action_id = ?').run(version, key.managerId, key.actionId);
  }

  /**
   * Persist that a Discord write is about to be attempted. The token survives a
   * crash, so an edit that may have landed without being accounted for is found
   * by `sweepAbandonedEdits` and the card is redrawn.
   */
  beginEdit(key: ApprovalKey, owner: string, now: string): string {
    const token = randomUUID();
    this.db.prepare('INSERT INTO render_edits (token, manager_id, action_id, owner, started_at) VALUES (?, ?, ?, ?, ?)').run(token, key.managerId, key.actionId, owner, now);
    return token;
  }

  /**
   * Close an edit. A failed or unanswered write leaves Discord in an unknown
   * state (rendered = -1). A successful write is accounted as `version` only if
   * no other write to the same card is still in flight — otherwise their landing
   * order is unknown and the card stays dirty.
   */
  finishEdit(key: ApprovalKey, token: string, version: number, ok: boolean): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM render_edits WHERE token = ?').run(token);
      const others = Number(
        (this.db.prepare('SELECT COUNT(*) AS n FROM render_edits WHERE manager_id = ? AND action_id = ?').get(key.managerId, key.actionId) as SqlRow).n,
      );
      this.markRendered(key, ok && others === 0 ? version : -1);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Edits left by a crashed (or another, stalled) process past the lease: forget them and mark the card unknown. */
  sweepAbandonedEdits(currentOwner: string, olderThan: string): number {
    // Select, mark dirty, then delete — in one write transaction, so an interruption never loses the repair.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare('SELECT token, manager_id, action_id FROM render_edits WHERE owner != ? AND started_at < ?')
        .all(currentOwner, olderThan) as SqlRow[];
      for (const r of rows) {
        this.markRendered({ managerId: String(r.manager_id), actionId: String(r.action_id) }, -1);
        this.db.prepare('DELETE FROM render_edits WHERE token = ?').run(String(r.token));
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listNeedsRedraw(managerId: string): ApprovalRow[] {
    return (
      this.db.prepare('SELECT * FROM approvals WHERE manager_id = ? AND render_version > rendered_version AND discord_message_id IS NOT NULL ORDER BY seq').all(managerId) as SqlRow[]
    ).map(toRow);
  }

  closeCard(key: ApprovalKey, reason: string, now: string): boolean {
    const res = this.db
      .prepare(`UPDATE approvals SET phase = 'closed', close_reason = ?, updated_at = ? WHERE manager_id = ? AND action_id = ? AND phase != 'closed'`)
      .run(reason, now, key.managerId, key.actionId);
    if (Number(res.changes) !== 1) return false;
    this.audit(key, 'bot', 'close', reason, now);
    return true;
  }

  listUnclosed(managerId: string): ApprovalRow[] {
    return (this.db.prepare(`SELECT * FROM approvals WHERE manager_id = ? AND phase != 'closed' ORDER BY seq`).all(managerId) as SqlRow[]).map(toRow);
  }

  /** Closed rows whose Discord card has not caught up with a later status (e.g. running → done). */
  listNonTerminal(managerId: string): ApprovalRow[] {
    return (
      this.db.prepare(`SELECT * FROM approvals WHERE manager_id = ? AND cezar_status IN ('pending','running','unknown') ORDER BY seq`).all(managerId) as SqlRow[]
    ).map(toRow);
  }

  countByPhase(): Record<ApprovalPhase, number> {
    const out: Record<ApprovalPhase, number> = { open: 0, claimed: 0, closed: 0 };
    for (const r of this.db.prepare('SELECT phase, COUNT(*) AS n FROM approvals GROUP BY phase').all() as SqlRow[]) out[String(r.phase) as ApprovalPhase] = Number(r.n);
    return out;
  }

  audit(key: ApprovalKey, actor: string, event: string, detail: string, now: string): void {
    this.db
      .prepare('INSERT INTO approval_audit (manager_id, action_id, at, actor, event, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(key.managerId, key.actionId, now, actor, event, detail);
  }

  auditTrail(key: ApprovalKey): Array<{ at: string; actor: string; event: string; detail: string | null }> {
    return (
      this.db.prepare('SELECT at, actor, event, detail FROM approval_audit WHERE manager_id = ? AND action_id = ? ORDER BY id').all(key.managerId, key.actionId) as SqlRow[]
    ).map((r) => ({ at: String(r.at), actor: String(r.actor), event: String(r.event), detail: r.detail === null ? null : String(r.detail) }));
  }

  getKv(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as SqlRow | undefined;
    return r ? String(r.value) : undefined;
  }

  setKv(key: string, value: string, now: string): void {
    this.db
      .prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, value, now);
  }
}
