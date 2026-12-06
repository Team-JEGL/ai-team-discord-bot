/**
 * Integration: the runtime against a real HTTP SSE endpoint shaped like
 * `GET /api/v1/workspace/events?slim=1` (event: manager-message / manager-change / ping),
 * with the REST side served by the in-memory FakeCezar.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalRuntime, resolveManagerId } from '../src/app.js';
import { SseParser } from '../src/cezar/events.js';
import type { BotConfig } from '../src/config.js';
import { BotStore } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { FakeCezar, FakePresenter, MANAGER_ID, card, testConfig } from './helpers.js';

let server: http.Server;
let port = 0;
let clients: http.ServerResponse[] = [];
let connections = 0;
let refuse = false;

function send(event: string, data: unknown): void {
  for (const c of clients) c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function dropAll(): void {
  for (const c of clients) c.destroy();
  clients = [];
}

async function until(cond: () => boolean, ms = 4_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function config(): BotConfig {
  const c = testConfig({ apiUrl: `http://127.0.0.1:${port}` });
  return { ...c, historyPages: 3 };
}

beforeEach(async () => {
  clients = [];
  connections = 0;
  refuse = false;
  server = http.createServer((req, res) => {
    if (req.url !== '/api/v1/workspace/events?slim=1') {
      res.writeHead(404).end();
      return;
    }
    if (refuse) {
      res.writeHead(503).end();
      return;
    }
    connections++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: ping\ndata: {}\n\n');
    clients.push(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  dropAll();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

function runtime(cezar: FakeCezar, presenter = new FakePresenter()) {
  const rt = new ApprovalRuntime({ config: config(), cezar, store: new BotStore(':memory:'), presenter, logger: silentLogger, managerId: MANAGER_ID, streamBackoffMs: { min: 50, max: 200 } });
  return { rt, presenter };
}

describe('SSE parser', () => {
  it('preserves event, id and data at every split of mixed line endings', () => {
    const frames = 'event: run\r\nid: 7\r\ndata: first\r\ndata: second\r\n\r\nevent: ping\rdata: {}\r\r';
    const expected = [
      { event: 'run', id: '7', data: 'first\nsecond' },
      { event: 'ping', id: '7', data: '{}' },
    ];
    for (let split = 0; split <= frames.length; split++) {
      const parser = new SseParser();
      expect([...parser.push(frames.slice(0, split)), ...parser.push(''), ...parser.push(frames.slice(split))]).toEqual(expected);
    }
    const parser = new SseParser();
    expect([...frames].flatMap((ch) => parser.push(ch))).toEqual(expected);
  });

  it('handles split chunks, CRLF, comments and multi-line data', () => {
    const p = new SseParser();
    expect(p.push('event: manager-mes')).toEqual([]);
    expect(p.push('sage\r\ndata: {"a":\r\ndata: 1}\r\n\r\n: comment\n\nevent: ping\ndata: {}\n\n')).toEqual([
      { event: 'manager-message', data: '{"a":\n1}' },
      { event: 'ping', data: '{}' },
    ]);
  });
});

describe('approval runtime', () => {
  it('reconciles on connect, follows SSE updates and ignores duplicate frames', async () => {
    const cezar = new FakeCezar();
    const c = cezar.add(card());
    const { rt, presenter } = runtime(cezar);
    rt.start();
    await until(() => presenter.posts.length === 1);
    const decided = { ...c, status: 'rejected', result: 'Rejected' };
    send('manager-message', { managerId: MANAGER_ID, message: decided });
    send('manager-message', { managerId: MANAGER_ID, message: decided });
    await until(() => presenter.last(c.id)?.statusLabel === '거절됨');
    const updates = presenter.updates.filter((u) => u.key.actionId === c.id).length;
    send('manager-message', { managerId: MANAGER_ID, message: decided });
    await new Promise((r) => setTimeout(r, 100));
    expect(presenter.updates.filter((u) => u.key.actionId === c.id).length).toBe(updates);
    expect(presenter.posts).toHaveLength(1);
    await rt.stop();
  });

  it('posts a new card announced over SSE', async () => {
    const cezar = new FakeCezar();
    const { rt, presenter } = runtime(cezar);
    rt.start();
    await until(() => rt.stream.isConnected);
    const c = cezar.add(card());
    send('manager-message', { managerId: MANAGER_ID, message: c });
    await until(() => presenter.posts.length === 1);
    await rt.stop();
  });

  it('recovers events missed while the stream was down (Cezar restart)', async () => {
    const cezar = new FakeCezar();
    const a = cezar.add(card());
    const { rt, presenter } = runtime(cezar);
    rt.start();
    await until(() => presenter.posts.length === 1);
    refuse = true;
    dropAll();
    await until(() => !rt.stream.isConnected);
    // While down: the web approves `a` and the manager proposes `b`. No SSE frames reach the bot.
    a.status = 'done';
    a.result = 'Merged';
    const b = cezar.add(card());
    await new Promise((r) => setTimeout(r, 150));
    refuse = false;
    await until(() => connections >= 2);
    await until(() => presenter.posts.length === 2 && presenter.last(a.id)?.statusLabel.includes('병합 완료') === true);
    expect(presenter.last(b.id)!.buttonsEnabled).toBe(true);
    await rt.stop();
  });

  it('reconciles when the manager pending count changes (missed frame)', async () => {
    const cezar = new FakeCezar();
    const { rt, presenter } = runtime(cezar);
    rt.start();
    await until(() => rt.stream.isConnected);
    await rt.requestReconcile('test');
    cezar.add(card());
    send('manager-change', { id: MANAGER_ID, manager: { id: MANAGER_ID, name: 'Engineering Manager', pendingActions: 1, pendingQuestions: 0 } });
    await until(() => presenter.posts.length === 1);
    await rt.stop();
  });
});

describe('manager resolution', () => {
  it('uses the configured existing manager, or the only one, and never invents one', async () => {
    const cezar = new FakeCezar();
    expect(await resolveManagerId(cezar, undefined)).toBe(MANAGER_ID);
    expect(await resolveManagerId(cezar, MANAGER_ID)).toBe(MANAGER_ID);
    await expect(resolveManagerId(cezar, 'other')).rejects.toThrow();
    cezar.managers.push({ id: 'second', name: 'Second' });
    await expect(resolveManagerId(cezar, undefined)).rejects.toThrow(/exactly one/);
  });
});
