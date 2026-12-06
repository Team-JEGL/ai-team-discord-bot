/**
 * Contract tests against a mock Cezar 0.20.0 HTTP server: the wire shapes in
 * test/fixtures mirror `@open-mercato/cezar@0.20.0` `contract/managers.d.ts`
 * and `contract/github.d.ts`, and the routes mirror `server/server.js`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CezarContractError, CezarHttpError, CezarUnreachableError, HttpCezarClient } from '../src/cezar/client.js';
import { asMergePrCard, mergeStateResponseSchema, mergeStateSchema } from '../src/cezar/contract.js';
import messagesFixture from './fixtures/manager-messages.0.20.0.json' with { type: 'json' };
import mergeStateFixture from './fixtures/merge-state.0.20.0.json' with { type: 'json' };

interface Seen {
  method: string;
  url: string;
  origin: string | undefined;
  body: string;
}

let server: http.Server;
let base = '';
const seen: Seen[] = [];
let decisionStatus = 200;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, origin: req.headers.origin, body });
      const url = new URL(req.url!, 'http://x');
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (url.pathname === '/api/v1/health') return json(200, { version: '0.20.0', runtimeId: 'r', repoRoot: 'ai-team' });
      if (url.pathname === '/api/v1/workspace/managers') return json(200, { managers: [{ id: 'm1', name: 'Engineering Manager', instructions: '', avatar: 1, pendingActions: 1, pendingQuestions: 0 }] });
      if (url.pathname === '/api/v1/workspace/managers/m1/messages') return json(200, messagesFixture);
      if (url.pathname === '/api/v1/workspace/managers/missing/messages') return json(404, { error: 'manager not found' });
      if (url.pathname === '/api/v1/workspace/managers/bad/messages') return json(200, { messages: 'nope' });
      if (url.pathname.endsWith('/decision')) {
        if (decisionStatus === 200) return json(200, { ok: true });
        return json(decisionStatus, { error: 'this action is already done' });
      }
      if (url.pathname === '/api/v1/p/ai-team-discord-bot/github/prs/7/merge-state') return json(200, mergeStateFixture);
      if (url.pathname === '/api/v1/p/plain/github/prs/1/merge-state') return json(200, { available: false, reason: 'GitHub merge state is unavailable' });
      if (url.pathname === '/slow/api/v1/health') return; // never answers
      json(404, { error: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const client = () => new HttpCezarClient({ baseUrl: base, timeoutMs: 2_000, decisionTimeoutMs: 2_000 });

describe('Cezar 0.20.0 contract', () => {
  it('fixtures parse with the bot schemas', () => {
    expect(mergeStateResponseSchema.safeParse(mergeStateFixture).success).toBe(true);
    expect(mergeStateSchema.safeParse(mergeStateFixture).success).toBe(false); // the bare object is not the wire shape
    const cards = messagesFixture.messages.map(asMergePrCard).filter(Boolean);
    expect(cards).toHaveLength(2); // the enable-automation card, chat and notice are ignored
  });

  it('reads health and managers', async () => {
    expect((await client().health()).version).toBe('0.20.0');
    expect(await client().listManagers()).toEqual([{ id: 'm1', name: 'Engineering Manager', pendingActions: 1, pendingQuestions: 0 }]);
  });

  it('lists messages with pending/before/limit and keeps only merge-pr cards', async () => {
    const page = await client().listMessages('m1', { pending: true, before: 900, limit: 1000 });
    const last = seen.at(-1)!;
    expect(last.url).toBe('/api/v1/workspace/managers/m1/messages?pending=1&before=900&limit=500');
    expect(page.cards.map((c) => c.action.number)).toEqual([7, 3]);
    expect(page.oldestSeq).toBe(10);
    expect(page.hasMore).toBe(true);
  });

  it('posts the decision body exactly as the contract defines, without an Origin header', async () => {
    decisionStatus = 200;
    await client().decide('m1', 'a/1', 'approve');
    const last = seen.at(-1)!;
    expect(last.method).toBe('POST');
    expect(last.url).toBe('/api/v1/workspace/managers/m1/actions/a%2F1/decision');
    expect(JSON.parse(last.body)).toEqual({ decision: 'approve' });
    expect(last.origin).toBeUndefined();
  });

  it('maps 409 and 404 to CezarHttpError with the server message', async () => {
    decisionStatus = 409;
    await expect(client().decide('m1', 'a1', 'reject')).rejects.toMatchObject({ name: 'CezarHttpError', status: 409, serverMessage: 'this action is already done' });
    await expect(client().listMessages('missing', {})).rejects.toBeInstanceOf(CezarHttpError);
    decisionStatus = 200;
  });

  it('rejects a body that breaks the contract', async () => {
    await expect(client().listMessages('bad', {})).rejects.toBeInstanceOf(CezarContractError);
  });

  it('reads merge-state on the project-scoped route, including the unavailable answer', async () => {
    const ms = await client().mergeState('ai-team-discord-bot', 7, true);
    expect(seen.at(-1)!.url).toBe('/api/v1/p/ai-team-discord-bot/github/prs/7/merge-state?refresh=1');
    expect(ms.available && ms.state.headSha).toBe(mergeStateFixture.mergeState.headSha);
    expect(await client().mergeState('plain', 1, false)).toEqual({ available: false, reason: 'GitHub merge state is unavailable' });
  });

  it('reports timeouts and refused connections as unreachable', async () => {
    const slow = new HttpCezarClient({ baseUrl: `${base}/slow`, timeoutMs: 200, decisionTimeoutMs: 200 });
    await expect(slow.health()).rejects.toBeInstanceOf(CezarUnreachableError);
    await expect(new HttpCezarClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500, decisionTimeoutMs: 500 }).health()).rejects.toBeInstanceOf(CezarUnreachableError);
  });
});
