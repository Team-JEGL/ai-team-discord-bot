import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCardView } from '../src/approvals/view.js';
import { BotStore } from '../src/db.js';
import { COMMAND_DEFINITIONS, helpText, statusText } from '../src/discord/commands.js';
import { renderApprovalMessage } from '../src/discord/render.js';
import { FakeCezar, MANAGER_ID, NOW, card } from './helpers.js';

describe('SQLite store', () => {
  it('lets exactly one of two connections claim a card (second process / replay)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-db-'));
    const file = path.join(dir, 'bot.db');
    const a = new BotStore(file);
    const b = new BotStore(file);
    const c = card();
    a.upsertCard(MANAGER_ID, c, NOW.toISOString());
    const key = { managerId: MANAGER_ID, actionId: c.id };
    const first = a.claim(key, 'u', 'approve', NOW.toISOString());
    const second = b.claim(key, 'u', 'approve', NOW.toISOString());
    expect(first).toBeTypeOf('string');
    expect(second).toBeUndefined();
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
    a.shutdown();
    b.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps statuses monotonic and records an audit trail', () => {
    const s = new BotStore(':memory:');
    const c = card();
    s.upsertCard(MANAGER_ID, c, NOW.toISOString());
    s.upsertCard(MANAGER_ID, { ...c, status: 'running' }, NOW.toISOString());
    s.upsertCard(MANAGER_ID, { ...c, status: 'pending' }, NOW.toISOString());
    s.upsertCard(MANAGER_ID, { ...c, status: 'done', result: 'Merged' }, NOW.toISOString());
    s.upsertCard(MANAGER_ID, { ...c, status: 'running' }, NOW.toISOString());
    const row = s.get({ managerId: MANAGER_ID, actionId: c.id })!;
    expect(row.cezarStatus).toBe('done');
    expect(row.result).toBe('Merged');
    expect(s.auditTrail(row).map((e) => e.detail)).toEqual(['status=pending', 'pending->running', 'running->done']);
  });

  it('a released claim can be retaken; a claim on a decided card cannot', () => {
    const s = new BotStore(':memory:');
    const c = card();
    s.upsertCard(MANAGER_ID, c, NOW.toISOString());
    const key = { managerId: MANAGER_ID, actionId: c.id };
    const id = s.claim(key, 'u', 'approve', NOW.toISOString())!;
    s.releaseClaim(key, id, NOW.toISOString(), 'CI pending');
    expect(s.claim(key, 'u', 'approve', NOW.toISOString())).toBeTypeOf('string');
    const d = card({ status: 'rejected' });
    s.upsertCard(MANAGER_ID, d, NOW.toISOString());
    expect(s.claim({ managerId: MANAGER_ID, actionId: d.id }, 'u', 'approve', NOW.toISOString())).toBeUndefined();
  });
});

describe('slash commands', () => {
  it('registers only working commands', () => {
    expect(COMMAND_DEFINITIONS.map((c) => c.name)).toEqual(['help', 'status', 'approvals']);
    expect(helpText()).toContain('/status');
    expect(helpText()).toContain('준비 중');
  });

  it('/status reports Cezar, manager and local approval state', async () => {
    const cezar = new FakeCezar();
    cezar.add(card());
    const store = new BotStore(':memory:');
    const text = await statusText({
      cezar,
      store,
      managerId: MANAGER_ID,
      eventStreamConnected: () => true,
      lastReconcile: () => NOW.toISOString(),
      discordPingMs: () => 42,
      startedAt: new Date(NOW.getTime() - 3_600_000 * 2),
      now: () => NOW,
    });
    expect(text).toContain('v0.20.0');
    expect(text).toContain('Engineering Manager · 승인 대기 1건');
    expect(text).toContain('수신 중');
    expect(text).toContain('42ms');
    expect(text).toContain('2시간');
  });

  it('/status degrades when Cezar is down and flags a version drift', async () => {
    const cezar = new FakeCezar();
    cezar.down = true;
    const store = new BotStore(':memory:');
    const inputs = { cezar, store, managerId: MANAGER_ID, eventStreamConnected: () => false, lastReconcile: () => undefined, discordPingMs: () => -1, startedAt: NOW, now: () => NOW };
    const down = await statusText(inputs);
    expect(down).toContain('연결 실패');
    expect(down).toContain('조회 실패');
    cezar.down = false;
    cezar.version = '0.21.0';
    expect(await statusText(inputs)).toContain('계약 0.20.0과 다름');
  });
});

describe('card rendering', () => {
  it('disables buttons on a closed card and never pings anyone', () => {
    const s = new BotStore(':memory:');
    const c = card({ reason: 'ok @everyone' });
    s.upsertCard(MANAGER_ID, c, NOW.toISOString());
    s.closeCard({ managerId: MANAGER_ID, actionId: c.id }, 'expired', NOW.toISOString());
    const msg = renderApprovalMessage(buildCardView(s.get({ managerId: MANAGER_ID, actionId: c.id })!, undefined), c.id);
    const json = msg.components[0]!.toJSON();
    expect(json.components.map((b) => ('disabled' in b ? b.disabled : undefined))).toEqual([true, true, false]);
    expect(msg.allowedMentions.parse).toEqual([]);
    expect(msg.embeds[0]!.toJSON().description).not.toContain('@everyone');
  });
});
