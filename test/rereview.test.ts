/** Regression tests for the second review round: migration, render versions, link/SHA safety. */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApprovalService, shortSha } from '../src/approvals/service.js';
import type { CardView } from '../src/approvals/view.js';
import { buildCardView } from '../src/approvals/view.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { BotStore, type ApprovalKey } from '../src/db.js';
import { renderApprovalMessage } from '../src/discord/render.js';
import { registerSecret, silentLogger } from '../src/log.js';
import { FakeCezar, MANAGER_ID, NOW, card } from './helpers.js';

const OWNER = '111111111111111111';

/** One Discord channel shared by several presenters: the last completed edit wins, like the real API. */
class SharedChannel {
  shown = new Map<string, CardView>();
}
class GatedPresenter {
  gate: Promise<void> | undefined;
  constructor(private readonly ch: SharedChannel) {}
  async post(view: CardView, key: ApprovalKey) {
    this.ch.shown.set(key.actionId, view);
    return { channelId: 'approvals', messageId: `m-${key.actionId}` };
  }
  async update(view: CardView, key: ApprovalKey) {
    if (this.gate) {
      const g = this.gate;
      this.gate = undefined;
      await g;
    }
    this.ch.shown.set(key.actionId, view);
  }
}

function svc(store: BotStore, cezar: FakeCezar, presenter: GatedPresenter | { post: GatedPresenter['post']; update: GatedPresenter['update'] }, now = NOW) {
  return new ApprovalService({ store, cezar, presenter, logger: silentLogger, managerId: MANAGER_ID, cezarPublicUrl: undefined, maxAgeMs: 72 * 3_600_000, historyPages: 3, now: () => now });
}

describe('schema migration', () => {
  it('upgrades a database created by the first build without losing rows or sent markers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mig-'));
    const file = path.join(dir, 'bot.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE approvals (
      manager_id TEXT NOT NULL, action_id TEXT NOT NULL, seq INTEGER NOT NULL, proposed_at TEXT NOT NULL, project_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL, title TEXT, method TEXT, head_sha TEXT, reason TEXT, cezar_status TEXT NOT NULL, result TEXT,
      phase TEXT NOT NULL DEFAULT 'open', close_reason TEXT, claim_id TEXT, claimed_by TEXT, claimed_at TEXT, decision TEXT,
      decided_by TEXT, decided_at TEXT, discord_channel_id TEXT, discord_message_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (manager_id, action_id));
      INSERT INTO approvals VALUES ('${MANAGER_ID}','a1',1,'2026-12-06T11:00:00Z','p',7,'t','squash','${'a'.repeat(40)}',NULL,'pending',NULL,
        'claimed',NULL,'c1','u','2026-12-06T11:00:00Z','approve','u','2026-12-06T11:00:01Z','approvals','m1','x','x');`);
    old.close();
    const store = new BotStore(file);
    const row = store.get({ managerId: MANAGER_ID, actionId: 'a1' })!;
    expect(row.decidedAt).toBe('2026-12-06T11:00:01Z');
    expect(row.discordMessageId).toBe('m1');
    expect(row.claimOwner).toBeNull();
    // A sent claim survives the upgrade and still cannot be released.
    expect(store.releaseStaleClaim(row, NOW.toISOString(), NOW.toISOString(), 'new')).toBe(false);
    store.closeCard(row, 'outcome-unknown', NOW.toISOString());
    expect(store.get(row)!.needsRedraw).toBe(true);
    store.shutdown();
    new BotStore(file).shutdown(); // re-running the migration is a no-op
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('render versions', () => {
  it('bumps the render version in the same statement as the state change (crash window)', async () => {
    const cezar = new FakeCezar();
    const ch = new SharedChannel();
    const store = new BotStore(':memory:');
    const s = svc(store, cezar, new GatedPresenter(ch));
    const c = cezar.add(card());
    await s.reconcile();
    // Crash after persisting the close, before any redraw:
    store.closeCard({ managerId: MANAGER_ID, actionId: c.id }, 'expired', NOW.toISOString());
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.needsRedraw).toBe(true);
    await svc(store, cezar, new GatedPresenter(ch)).reconcile();
    expect(ch.shown.get(c.id)!.buttonsEnabled).toBe(false);
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.needsRedraw).toBe(false);
  });

  it('a stale edit that lands last is overwritten with the newer state (two processes)', async () => {
    const cezar = new FakeCezar();
    const ch = new SharedChannel();
    const store = new BotStore(':memory:');
    const pa = new GatedPresenter(ch);
    const a = svc(store, cezar, pa);
    const b = svc(store, cezar, new GatedPresenter(ch));
    const c = cezar.add(card());
    await a.reconcile();
    let open!: () => void;
    pa.gate = new Promise<void>((r) => (open = r));
    // A starts drawing "claimed" (buttons off, still pending) and stalls.
    const stalled = a.decide(c.id, 'approve', OWNER);
    await new Promise((r) => setTimeout(r, 10));
    // Meanwhile B learns the web rejected it and draws that successfully.
    await b.onManagerMessage(MANAGER_ID, { ...c, status: 'rejected', result: 'Rejected' });
    c.status = 'rejected';
    expect(ch.shown.get(c.id)!.statusLabel).toBe('거절됨');
    open();
    await stalled;
    expect(ch.shown.get(c.id)!.statusLabel).toBe('거절됨');
    expect(ch.shown.get(c.id)!.buttonsEnabled).toBe(false);
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.needsRedraw).toBe(false);
    expect(cezar.decideCalls).toHaveLength(0);
  });
});

describe('links and SHAs', () => {
  it.each(['https://user:pw@cezar.example.test', 'https://cezar.example.test/?token=abc', 'https://cezar.example.test/#k'])('refuses an unsafe public Cezar URL %s', (url) => {
    expect(() =>
      loadConfig({
        DISCORD_BOT_TOKEN: 'x'.repeat(30), DISCORD_APPLICATION_ID: '100000000000000001', DISCORD_GUILD_ID: '100000000000000002',
        DISCORD_OWNER_ID: '100000000000000003', DISCORD_APPROVALS_CHANNEL_ID: '100000000000000004', CEZAR_API_URL: 'http://127.0.0.1:4321', CEZAR_PUBLIC_URL: url,
      }),
    ).toThrow(ConfigError);
  });

  it('never echoes a non-hex SHA prefix or an unsafe link into the embed', () => {
    const secret = 'Zsecretvalue0123456789';
    registerSecret(secret);
    expect(shortSha(secret)).toBe('형식 오류');
    expect(shortSha('0123456789abcdef0123')).toBe('0123456789ab');
    const store = new BotStore(':memory:');
    const c = card({ action: { headSha: secret } });
    store.upsertCard(MANAGER_ID, c, NOW.toISOString());
    const view = { ...buildCardView(store.get({ managerId: MANAGER_ID, actionId: c.id })!, undefined), cezarUrl: `https://cezar.example.test/?k=${secret}`, prUrl: `https://evil.test/${secret}` };
    const json = JSON.stringify(renderApprovalMessage(view, c.id).embeds[0]!.toJSON());
    expect(json).not.toContain('Zsecret');
    expect(json).not.toContain('evil.test');
  });
});

describe('third review round', () => {
  it('a stale edit landing last whose repair fails stays dirty and reconcile repairs it', async () => {
    const cezar = new FakeCezar();
    const ch = new SharedChannel();
    const store = new BotStore(':memory:');
    const pa = new GatedPresenter(ch);
    const a = svc(store, cezar, pa);
    const c = cezar.add(card());
    await a.reconcile();
    let open!: () => void;
    pa.gate = new Promise<void>((r) => (open = r));
    const stalled = a.decide(c.id, 'approve', OWNER); // draws "claimed", stalls
    await new Promise((r) => setTimeout(r, 10));
    await svc(store, cezar, new GatedPresenter(ch)).onManagerMessage(MANAGER_ID, { ...c, status: 'rejected', result: 'Rejected' });
    c.status = 'rejected';
    // A's stale edit lands, then every further edit from A fails (e.g. process about to die).
    // The stalled call already holds the original method; every later edit from A fails.
    pa.update = async () => {
      throw new Error('discord down');
    };
    open();
    await stalled;
    expect(ch.shown.get(c.id)!.statusLabel).not.toBe('거절됨');
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.needsRedraw).toBe(true);
    await svc(store, cezar, new GatedPresenter(ch)).reconcile();
    expect(ch.shown.get(c.id)!.statusLabel).toBe('거절됨');
    expect(store.get({ managerId: MANAGER_ID, actionId: c.id })!.needsRedraw).toBe(false);
  });

  it('drops a public link or PR link whose path carries a registered secret, and never shortens a hex secret', () => {
    const secret = 'abcdef0123456789abcdef0123456789';
    registerSecret(secret);
    expect(shortSha(secret)).toBe('형식 오류');
    const store = new BotStore(':memory:');
    const c = card();
    store.upsertCard(MANAGER_ID, c, NOW.toISOString());
    const view = {
      ...buildCardView(store.get({ managerId: MANAGER_ID, actionId: c.id })!, undefined),
      cezarUrl: `https://cezar.example.test/${secret}`,
      prUrl: `https://github.com/${secret}/repo/pull/7`,
      headSha: secret,
    };
    const json = JSON.stringify(renderApprovalMessage(view, c.id).embeds[0]!.toJSON());
    expect(json).not.toContain('abcdef01');
  });

  it('migrates a legacy needs_redraw database once, not on every restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mig-'));
    const file = path.join(dir, 'bot.db');
    const s0 = new BotStore(file);
    const c = card();
    s0.upsertCard(MANAGER_ID, c, NOW.toISOString());
    s0.db.exec("ALTER TABLE approvals ADD COLUMN needs_redraw INTEGER NOT NULL DEFAULT 0; UPDATE approvals SET needs_redraw = 1; PRAGMA user_version = 0;");
    s0.shutdown();
    const s1 = new BotStore(file);
    const key = { managerId: MANAGER_ID, actionId: c.id };
    expect(s1.get(key)!.needsRedraw).toBe(true);
    s1.markRendered(key, s1.get(key)!.renderVersion);
    s1.shutdown();
    const s2 = new BotStore(file);
    expect(s2.get(key)!.needsRedraw).toBe(false);
    s2.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('fourth review round', () => {
  it('an edit that landed but whose answer was lost leaves the card dirty; reconcile repairs it', async () => {
    const cezar = new FakeCezar();
    const ch = new SharedChannel();
    const store = new BotStore(':memory:');
    const c = cezar.add(card());
    await svc(store, cezar, new GatedPresenter(ch)).reconcile();
    // A newer rejection is drawn successfully…
    await svc(store, cezar, new GatedPresenter(ch)).onManagerMessage(MANAGER_ID, { ...c, status: 'rejected', result: 'Rejected' });
    c.status = 'rejected';
    // …then a stale "pending" edit lands on Discord but its answer is lost.
    const key = { managerId: MANAGER_ID, actionId: c.id };
    const token = store.beginEdit(key, 'stale-writer', NOW.toISOString());
    ch.shown.set(c.id, { ...ch.shown.get(c.id)!, statusLabel: '승인 대기', buttonsEnabled: true });
    store.finishEdit(key, token, 0, false);
    expect(store.get(key)!.needsRedraw).toBe(true);
    await svc(store, cezar, new GatedPresenter(ch)).reconcile();
    expect(ch.shown.get(c.id)!.statusLabel).toBe('거절됨');
    expect(ch.shown.get(c.id)!.buttonsEnabled).toBe(false);
  });

  it('a writer that crashed mid-edit is detected after the lease and the card redrawn', async () => {
    const cezar = new FakeCezar();
    const ch = new SharedChannel();
    const store = new BotStore(':memory:');
    const c = cezar.add(card());
    await svc(store, cezar, new GatedPresenter(ch)).onManagerMessage(MANAGER_ID, c);
    await svc(store, cezar, new GatedPresenter(ch)).onManagerMessage(MANAGER_ID, { ...c, status: 'rejected', result: 'Rejected' });
    c.status = 'rejected';
    const key = { managerId: MANAGER_ID, actionId: c.id };
    // Crashed process: began an edit, its stale write landed, it never finished.
    store.beginEdit(key, 'crashed', NOW.toISOString());
    ch.shown.set(c.id, { ...ch.shown.get(c.id)!, statusLabel: '승인 대기', buttonsEnabled: true });
    // Within the lease nothing is assumed; after it, the card is redrawn.
    await svc(store, cezar, new GatedPresenter(ch), new Date(NOW.getTime() + 10 * 60_000)).reconcile();
    expect(ch.shown.get(c.id)!.statusLabel).toBe('거절됨');
    expect(store.get(key)!.needsRedraw).toBe(false);
  });

  it('a successful edit with another edit still in flight does not mark the card clean', () => {
    const store = new BotStore(':memory:');
    const c = card();
    store.upsertCard(MANAGER_ID, c, NOW.toISOString());
    const key = { managerId: MANAGER_ID, actionId: c.id };
    const a = store.beginEdit(key, 'p', NOW.toISOString());
    const b = store.beginEdit(key, 'p', NOW.toISOString());
    store.finishEdit(key, b, 0, true);
    expect(store.get(key)!.needsRedraw).toBe(true);
    store.finishEdit(key, a, 0, true);
    expect(store.get(key)!.needsRedraw).toBe(false);
  });

  it('rejects percent-encoded paths in the public link (an encoded secret is recoverable)', () => {
    const secret = 'Psecretvalue0123456789';
    registerSecret(secret);
    const encoded = `https://cezar.example.test/${encodeURIComponent(secret).replace(/[A-Za-z]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`)}`;
    const store = new BotStore(':memory:');
    const c = card();
    store.upsertCard(MANAGER_ID, c, NOW.toISOString());
    const view = { ...buildCardView(store.get({ managerId: MANAGER_ID, actionId: c.id })!, undefined), cezarUrl: encoded };
    const json = JSON.stringify(renderApprovalMessage(view, c.id).embeds[0]!.toJSON());
    expect(json).not.toContain('cezar.example.test');
    expect(decodeURIComponent(json)).not.toContain(secret);
  });
});

describe('fifth review round', () => {
  it('sweeping an abandoned edit is atomic: a failure mid-sweep keeps the token for the next sweep', () => {
    const store = new BotStore(':memory:');
    const c = card();
    store.upsertCard(MANAGER_ID, c, NOW.toISOString());
    const key = { managerId: MANAGER_ID, actionId: c.id };
    store.beginEdit(key, 'crashed', NOW.toISOString());
    const later = new Date(NOW.getTime() + 10 * 60_000).toISOString();
    const original = store.markRendered.bind(store);
    store.markRendered = () => {
      throw new Error('disk full');
    };
    expect(() => store.sweepAbandonedEdits('me', later)).toThrow('disk full');
    store.markRendered = original;
    expect(store.sweepAbandonedEdits('me', later)).toBe(1);
    expect(store.get(key)!.needsRedraw).toBe(true);
  });
});
