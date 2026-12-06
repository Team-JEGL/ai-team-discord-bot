import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CezarHttpError, CezarUnreachableError } from '../src/cezar/client.js';
import { BotStore } from '../src/db.js';
import { communicationModules } from '../src/features/communication/index.js';
import {
  chatPageSchema,
  managersSchema,
  runSchema,
  runsIndexSchema,
  snapshotSchema,
} from '../src/features/communication/contract.js';
import { convertMarkers, formatAskAnswer, taskLink, uuidV5 } from '../src/features/communication/format.js';
import { ManagerFeature, managerModule, mirrorText } from '../src/features/communication/manager.js';
import { layoutOf, managerQuestions, QuestionsFeature, questionsModule, runAskKey } from '../src/features/communication/questions.js';
import { assertDisjoint } from '../src/features/index.js';
import type { CommandInvocation, ComponentInvocation, ComponentResult } from '../src/features/types.js';
import { ChatCezar, fixture, makeCtx } from './fixtures/communication/harness.js';
import { CHANNELS, FakeSink, MANAGER_ID } from './helpers.js';

const PUBLIC = 'https://cezar.example.com';

function cmd(subcommand: string | null, opts: Record<string, string | number | boolean> = {}, channelId = CHANNELS.manager): CommandInvocation {
  return {
    name: 'x',
    subcommand,
    userId: '100000000000000003',
    channelId,
    string: (n) => (typeof opts[n] === 'string' ? (opts[n] as string) : null),
    integer: (n) => (typeof opts[n] === 'number' ? (opts[n] as number) : null),
    boolean: (n) => (typeof opts[n] === 'boolean' ? (opts[n] as boolean) : null),
  };
}

function click(customId: string, values: string[] = []): ComponentInvocation {
  return { customId, values, userId: '100000000000000003', channelId: CHANNELS.questions, messageId: 'm', messageChannelId: CHANNELS.questions };
}

async function run(result: ComponentResult) {
  if (!('work' in result)) throw new Error('expected work');
  return result.work();
}

function seeded(): ChatCezar {
  const c = new ChatCezar();
  for (const m of fixture<{ messages: Array<{ id: string; seq: number; kind: string }> }>('manager-messages.json').messages) c.add(m);
  return c;
}

function customIds(msg: { components?: Array<{ components: Array<{ custom_id?: string }> }> } | undefined): string[] {
  return (msg?.components ?? []).flatMap((r) => r.components.map((c) => c.custom_id ?? ''));
}

describe('communication — API contract (real-shaped 0.20.0 fixtures)', () => {
  it('parses manager messages, snapshot, managers, a waiting run and the runs index', () => {
    const page = chatPageSchema.parse(fixture('manager-messages.json'));
    expect(page.messages).toHaveLength(9);
    const open = page.messages.filter((m) => m.ask && m.askAnswer === undefined);
    expect(open.map((m) => m.id)).toEqual(['ask-208']);
    expect(snapshotSchema.parse(fixture('snapshot.json')).projects[0]?.tasks[0]?.status).toBe('running');
    expect(managersSchema.parse(fixture('managers.json')).managers[0]?.status).toBe('working');
    const run = runSchema.parse(fixture('run-waiting.json'));
    expect(run.attentionRequest?.requestId).toBe('req-1');
    expect(runsIndexSchema.parse(fixture('runs-index.json')).runs.filter((r) => r.status === 'waiting')).toHaveLength(1);
  });

  it('registers /manager and /questions with disjoint prefixes and channel-bound components', () => {
    expect(communicationModules.map((m) => m.name)).toEqual(['manager', 'questions']);
    expect(() => assertDisjoint(communicationModules, { commands: ['help', 'status'], prefixes: ['appr:'] })).not.toThrow();
    expect(managerModule.componentChannel).toBe('manager');
    expect(questionsModule.componentChannel).toBe('questions');
    expect(managerModule.help.join('\n')).toContain('MessageContent');
  });
});

describe('format', () => {
  it('formats answers exactly like the Cezar web ask card (Header: a, b — one line per question)', () => {
    const qs = managerQuestions(fixture<{ messages: Array<{ id: string; ask?: never }> }>('manager-messages.json').messages.find((m) => m.id === 'ask-208')!.ask!);
    expect(formatAskAnswer(qs, [{ labels: ['지금'] }, { labels: ['#tasks', '#errors'], other: '  plus\n #usage ' }])).toBe('배포: 지금\n채널: #tasks, #errors, plus #usage');
  });

  it('converts [[task:…]] / [[pr:…]] markers to readable text with verified deep links', () => {
    const t = convertMarkers('see [[task:proj/41cb25ef-cf9f-4070-bc11-fc9535b51c37]] and [[pr:proj/12]]', PUBLIC);
    expect(t).toBe(`see [작업 proj/41cb25ef](<${PUBLIC}/p/proj/tasks/41cb25ef-cf9f-4070-bc11-fc9535b51c37>) and PR proj#12`);
    expect(convertMarkers('[[task:proj/abc]]', undefined)).toBe('작업 proj/abc');
    expect(taskLink('http://insecure', 'p', 'r')).toBeUndefined();
  });

  it('derives a stable RFC 4122 v5 idempotency key', () => {
    const a = uuidV5('run-1:req-1');
    expect(a).toBe(uuidV5('run-1:req-1'));
    expect(a).not.toBe(uuidV5('run-1:req-2'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('/manager message', () => {
  it('refuses to send while an ask is open unless force:true (a plain send closes every open ask)', async () => {
    const cz = seeded();
    const { ctx } = makeCtx({ http: cz, publicUrl: PUBLIC });
    const f = new ManagerFeature(ctx);
    const warn = await f.onCommand(cmd('message', { text: '배포 진행해' }));
    expect(warn.content).toContain('force:true');
    expect(cz.postsTo(/messages$/)).toHaveLength(0);

    const sent = await f.onCommand(cmd('message', { text: '배포 진행해', force: true }));
    expect(sent.content).toContain('전달됨');
    expect(sent.content).toContain(`${PUBLIC}/manager/${MANAGER_ID}`);
    expect(cz.postsTo(/messages$/)[0]?.body).toEqual({ text: '배포 진행해' });
  });

  it('sends the text verbatim when no ask is open, and never auto-resends a lost send', async () => {
    const cz = new ChatCezar();
    const { ctx } = makeCtx({ http: cz });
    const f = new ManagerFeature(ctx);
    expect((await f.onCommand(cmd('message', { text: '  hello  ' }))).content).toMatch(/^전달됨/);
    expect(cz.postsTo(/messages$/)[0]?.body).toEqual({ text: 'hello' });
    cz.failPost = { match: /messages$/, error: new CezarUnreachableError('x', new Error('timeout')), after: true };
    const r = await f.onCommand(cmd('message', { text: 'again' }));
    expect(r.content).toContain('자동 재전송하지 않습니다');
    expect(cz.postsTo(/messages$/)).toHaveLength(2);
  });
});

describe('/manager history, status, stop', () => {
  it('history shows settled user/assistant messages only, under 2000 chars', async () => {
    const cz = seeded();
    for (let i = 0; i < 40; i++) cz.add({ id: `x-${i}`, seq: 300 + i, at: '2026-12-06T11:00:00.000Z', kind: 'assistant', text: 'y'.repeat(400), turn: 'chat', streaming: false, commands: [] });
    const f = new ManagerFeature(makeCtx({ http: cz }).ctx);
    const r = await f.onCommand(cmd('history', { count: 30 }));
    expect(r.content!.length).toBeLessThan(2000);
    expect(r.content).toContain('생략');
    const short = await new ManagerFeature(makeCtx({ http: seeded() }).ctx).onCommand(cmd('history', { count: 30 }));
    expect(short.content).not.toContain('작성 중'); // streaming skipped
    expect(short.content).not.toContain('Manager restarted'); // notices skipped
  });

  it('status lists active tasks with deep links and PRs from the snapshot', async () => {
    const f = new ManagerFeature(makeCtx({ http: seeded(), publicUrl: PUBLIC }).ctx);
    const r = await f.onCommand(cmd('status'));
    expect(r.content).toContain('턴 실행 중');
    expect(r.content).toContain(`${PUBLIC}/p/example-project/tasks/41cb25ef-cf9f-4070-bc11-fc9535b51c37`);
    expect(r.content).toContain('PR #12');
    expect(r.content).not.toContain('old done');
  });

  it('stop needs a one-use confirm button; the manager id never comes from the custom id', async () => {
    const cz = new ChatCezar();
    const f = new ManagerFeature(makeCtx({ http: cz }).ctx);
    expect((await f.onCommand(cmd('stop', {}, CHANNELS.questions))).content).toContain('#manager');
    const prompt = await f.onCommand(cmd('stop'));
    const stopId = customIds(prompt as never).find((id) => id.startsWith('mgr:v1:stop:'))!;
    expect(stopId.length).toBeLessThanOrEqual(100);
    expect(stopId).not.toContain(MANAGER_ID);
    expect(cz.stops).toBe(0);
    expect((await run(f.onComponent(click(stopId)))).content).toContain('중단했습니다');
    expect((await run(f.onComponent(click(stopId)))).content).toContain('이미 처리된');
    expect(cz.stops).toBe(1);
    expect(cz.postsTo(/\/stop$/)[0]?.route).toBe(`/workspace/managers/${MANAGER_ID}/stop`);
    expect((await run(f.onComponent(click('mgr:v1:stop:0123456789abcdef')))).content).toContain('만료');
  });
});

describe('#manager mirror', () => {
  it('first start sets a watermark and does not dump history', async () => {
    const cz = seeded();
    const { ctx, sink } = makeCtx({ http: cz });
    const f = new ManagerFeature(ctx);
    f.onConnected();
    await f.idle();
    expect(sink.sent).toHaveLength(0);
    f.onEvent(cz.frame('a-202')); // old message replayed by a frame: below the watermark
    await f.idle();
    expect(sink.sent).toHaveLength(0);
  });

  it('posts each new message once across duplicate frames and a restart (file DB), and skips streaming/noise', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-'));
    const file = path.join(dir, 'bot.db');
    const cz = seeded();
    const sink = new FakeSink();
    const a = makeCtx({ http: cz, store: new BotStore(file), sink });
    const f = new ManagerFeature(a.ctx);
    f.onConnected();
    await f.idle();

    cz.add({ id: 'a-300', seq: 300, at: '2026-12-06T12:00:00.000Z', kind: 'assistant', text: '[[pr:proj/3]] 병합 준비', turn: 'chat', streaming: true, commands: [] });
    f.onEvent(cz.frame('a-300'));
    await f.idle();
    expect(sink.sent).toHaveLength(0); // still streaming
    cz.messages.find((m) => m.id === 'a-300')!.streaming = false;
    f.onEvent(cz.frame('a-300'));
    f.onEvent(cz.frame('a-300'));
    cz.add({ id: 'w-301', seq: 301, at: '2026-12-06T12:00:00.000Z', kind: 'assistant', text: 'quiet', turn: 'watch', streaming: false, commands: [] });
    f.onEvent(cz.frame('w-301'));
    cz.add({ id: 'u-302', seq: 302, at: '2026-12-06T12:00:00.000Z', kind: 'user', text: 'web typed' });
    f.onEvent(cz.frame('u-302'));
    await f.idle();
    expect(sink.sent.map((s) => s.message.content)).toEqual(['🤖 매니저: PR proj#3 병합 준비', '🧑 웹: web typed']);
    expect(sink.sent.every((s) => s.channelId === CHANNELS.manager)).toBe(true);
    a.store.shutdown();

    // Restart: a new process on the same DB replays the last page — nothing twice.
    const b = makeCtx({ http: cz, store: new BotStore(file), sink });
    const g = new ManagerFeature(b.ctx);
    cz.add({ id: 'a-303', seq: 303, at: '2026-12-06T12:01:00.000Z', kind: 'assistant', text: 'missed while down', turn: 'job', jobName: 'daily', streaming: false, error: 'rate limited', resumeAt: '2026-12-06T13:00:00.000Z', commands: [] });
    g.onConnected();
    await g.idle();
    g.onEvent(cz.frame('a-300'));
    await g.idle();
    expect(sink.sent).toHaveLength(3);
    const last = sink.sent[2]!.message.content!;
    expect(last).toContain('missed while down');
    expect(last).toContain('⚠️ 오류');
    expect(last).toContain('재개 예정');
    b.store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('shows our own Discord message as "🧑 Discord" exactly once', async () => {
    const cz = new ChatCezar();
    const { ctx, sink } = makeCtx({ http: cz });
    const f = new ManagerFeature(ctx);
    f.onConnected();
    await f.idle();
    await f.onCommand(cmd('message', { text: 'from discord' }));
    const sent = cz.messages.at(-1)!;
    f.onEvent(cz.frame(sent.id));
    f.onEvent(cz.frame(sent.id));
    await f.idle();
    expect(sink.sent.map((s) => s.message.content)).toEqual(['🧑 Discord: from discord']);
  });

  it('bounds the reconnect backfill', async () => {
    const cz = new ChatCezar();
    const { ctx, sink } = makeCtx({ http: cz });
    const f = new ManagerFeature(ctx);
    f.onConnected();
    await f.idle();
    for (let i = 0; i < 30; i++) cz.add({ id: `b-${i}`, seq: 10 + i, at: '2026-12-06T12:00:00.000Z', kind: 'assistant', text: `m${i}`, turn: 'chat', streaming: false, commands: [] });
    f.onConnected();
    await f.idle();
    expect(sink.sent).toHaveLength(20);
    expect(sink.sent[0]?.message.content).toContain('m10');
  });

  it('is off when the mirror feature flag is off', async () => {
    const cz = new ChatCezar();
    const { ctx, sink } = makeCtx({ http: cz, mirror: false });
    const f = new ManagerFeature(ctx);
    f.onConnected();
    await f.idle();
    cz.add({ id: 'z', seq: 5, at: 'x', kind: 'user', text: 'hi' });
    f.onEvent(cz.frame('z'));
    await f.idle();
    expect(sink.sent).toHaveLength(0);
    expect(cz.calls).toHaveLength(0);
  });

  it('mirrorText ignores watch messages that are not important, and action/notice kinds', () => {
    expect(mirrorText({ id: 'a', seq: 1, at: '', kind: 'assistant', text: 'x', turn: 'watch', streaming: false }, undefined, false)).toBeUndefined();
    expect(mirrorText({ id: 'a', seq: 1, at: '', kind: 'action' }, undefined, false)).toBeUndefined();
    expect(mirrorText({ id: 'a', seq: 1, at: '', kind: 'assistant', text: 'n', turn: 'watch', important: true, streaming: false }, undefined, false)).toContain('매니저 알림');
  });
});

function questionsFeature(cz: ChatCezar, store?: BotStore, sink?: FakeSink) {
  const made = makeCtx({ http: cz, publicUrl: PUBLIC, ...(store ? { store } : {}), ...(sink ? { sink } : {}) });
  return { f: new QuestionsFeature(made.ctx), ...made };
}

function singleAsk(cz: ChatCezar, id = 'ask-1', seq = 400) {
  return cz.add({
    id,
    seq,
    at: '2026-12-06T12:00:00.000Z',
    kind: 'assistant',
    text: 'q',
    turn: 'chat',
    streaming: false,
    commands: [],
    ask: { questions: [{ header: '원격 설정', question: '바꿀까요?', multiSelect: false, options: [{ label: '적용' }, { label: '보류' }] }] },
  });
}

describe('#questions — manager asks', () => {
  it('posts an open ask once (SSE + reconcile) and skips answered ones', async () => {
    const cz = seeded();
    const { f, sink } = questionsFeature(cz);
    await f.reconcile();
    f.onEvent(cz.frame('ask-208'));
    await f.idle();
    expect(sink.in(CHANNELS.questions)).toHaveLength(1);
    const card = sink.sent[0]!.message;
    expect(card.embeds?.[0]?.description).toContain('언제 배포할까요?');
    expect(layoutOf(managerQuestions(cz.messages.find((m) => m.id === 'ask-208')!.ask as never))).toBe('selects');
    for (const id of customIds(card as never)) expect(id.length).toBeLessThanOrEqual(100);
  });

  it('option button sends the web-formatted answer with the right askId, then closes the card', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f, sink } = questionsFeature(cz);
    await f.reconcile();
    const ids = customIds(sink.sent[0]!.message as never);
    expect(ids).toEqual(['q:v1:o:1:0', 'q:v1:o:1:1', 'q:v1:m:1']);
    const r = await run(f.onComponent(click('q:v1:o:1:1')));
    expect(r.content).toContain('전달');
    expect(cz.postsTo(/messages$/)[0]?.body).toEqual({ text: '원격 설정: 보류', askId: 'ask-1' });
    const last = sink.edits.at(-1)!.message;
    expect(last.embeds?.[0]?.description).toContain('답변 완료 (Discord)');
    expect((last.components ?? []).flatMap((row) => row.components).every((c) => (c as { disabled?: boolean }).disabled === true)).toBe(true);
    // The SSE echo of our own answer does not flip it to "웹".
    f.onEvent(cz.frame('ask-1'));
    await f.idle();
    expect(sink.edits.at(-1)!.message.embeds?.[0]?.description).toContain('답변 완료 (Discord)');
  });

  it('two concurrent clicks send exactly one answer (atomic claim)', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f } = questionsFeature(cz);
    await f.reconcile();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    cz.onPost = () => gate;
    const a = run(f.onComponent(click('q:v1:o:1:0')));
    const b = run(f.onComponent(click('q:v1:o:1:1')));
    const rb = await b;
    release();
    const ra = await a;
    expect(cz.postsTo(/messages$/)).toHaveLength(1);
    expect(rb.content).toContain('전송 중');
    expect(ra.content).toContain('전달');
  });

  it('answered on the web: the click does not send and the card is closed', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f, sink } = questionsFeature(cz);
    await f.reconcile();
    cz.messages.find((m) => m.id === 'ask-1')!.askAnswer = '원격 설정: 적용';
    const r = await run(f.onComponent(click('q:v1:o:1:1')));
    expect(r.content).toContain('이미');
    expect(cz.postsTo(/messages$/)).toHaveLength(0);
    expect(sink.edits.at(-1)!.message.embeds?.[0]?.description).toContain('답변 완료 (웹)');
  });

  it('answered on the web is also picked up from the SSE frame', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f, sink, store } = questionsFeature(cz);
    await f.reconcile();
    cz.messages.find((m) => m.id === 'ask-1')!.askAnswer = '원격 설정: 적용';
    f.onEvent(cz.frame('ask-1'));
    await f.idle();
    expect(sink.edits.at(-1)!.message.embeds?.[0]?.description).toContain('원격 설정: 적용');
    expect(f.store.byId(1)?.state).toBe('answered');
    expect((await run(f.onComponent(click('q:v1:o:1:0')))).content).toContain('이미 답변된');
    store.shutdown();
  });

  it('multi-select: selections are stored, submit sends one line per question', async () => {
    const cz = seeded();
    const { f } = questionsFeature(cz);
    await f.reconcile();
    const row = f.store.byKey('q:mgr:ask-208')!;
    expect((await run(f.onComponent(click(`q:v1:sub:${row.id}`)))).content).toContain('아직 고르지 않은 질문');
    await run(f.onComponent(click(`q:v1:s:${row.id}:0`, ['1'])));
    expect((await run(f.onComponent(click(`q:v1:s:${row.id}:0`, ['0', '1'])))).content).toContain('올바르지'); // single-select
    await run(f.onComponent(click(`q:v1:s:${row.id}:1`, ['2', '0'])));
    await run(f.onComponent(click(`q:v1:sub:${row.id}`)));
    expect(cz.postsTo(/messages$/)[0]?.body).toEqual({ text: '배포: 내일\n채널: #tasks, #completed', askId: 'ask-208' });
  });

  it('"직접 입력" opens a modal synchronously; the free text is sent like the web\'s "Other"', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f } = questionsFeature(cz);
    await f.reconcile();
    const res = f.onComponent(click('q:v1:m:1'));
    expect('modal' in res && res.modal.customId).toBe('q:v1:mf:1');
    expect(cz.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    const r = await f.onModal({ customId: 'q:v1:mf:1', fields: { answer: '  내일 \n 다시 ' }, userId: 'u', channelId: CHANNELS.questions });
    expect(r.content).toContain('전달');
    expect(cz.postsTo(/messages$/)[0]?.body).toEqual({ text: '원격 설정: 내일 다시', askId: 'ask-1' });
    // A closed question opens no modal.
    expect('work' in f.onComponent(click('q:v1:m:1'))).toBe(true);
  });

  it('lost manager send: no retry, card marked unknown; reconcile resolves it from the authoritative state', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f, sink } = questionsFeature(cz);
    await f.reconcile();
    cz.failPost = { match: /messages$/, error: new CezarUnreachableError('x', new Error('timeout')), after: true };
    const r = await run(f.onComponent(click('q:v1:o:1:0')));
    expect(r.content).toContain('다시 보내지 않습니다');
    await f.reconcile();
    expect(cz.postsTo(/messages$/)).toHaveLength(1);
    expect(f.store.byId(1)?.state).toBe('answered');
    expect(f.store.byId(1)?.answeredVia).toBe('discord');
    expect(sink.edits.at(-1)!.message.embeds?.[0]?.description).toContain('답변 완료 (Discord)');
  });

  it('lost before applying: reconcile reopens the card so the user can answer again', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f } = questionsFeature(cz);
    await f.reconcile();
    cz.failPost = { match: /messages$/, error: new CezarUnreachableError('x', new Error('reset')), after: false };
    const r = await run(f.onComponent(click('q:v1:o:1:0')));
    expect(r.content).toContain('다시 보내지 않습니다');
    await f.reconcile(); // the reconcile the failure scheduled: the ask is still open in Cezar
    expect(f.store.byId(1)?.state).toBe('open');
    await run(f.onComponent(click('q:v1:o:1:0')));
    expect(cz.postsTo(/messages$/)).toHaveLength(2);
    expect(f.store.byId(1)?.state).toBe('answered');
  });

  it('while a send is unknown, clicks are refused until reconcile decides', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f } = questionsFeature(cz);
    await f.reconcile();
    cz.failPost = { match: /messages$/, error: new CezarUnreachableError('x', new Error('reset')), after: false };
    // Keep Cezar unreachable for the scheduled reconcile too.
    const origGet = cz.get.bind(cz);
    let blockGets = false;
    cz.get = (async (route: string, schema: never) => {
      if (blockGets) throw new CezarUnreachableError(route, new Error('down'));
      return origGet(route, schema);
    }) as typeof cz.get;
    cz.onPost = async () => {
      blockGets = true;
    };
    await run(f.onComponent(click('q:v1:o:1:0')));
    await f.reconcile();
    expect(f.store.byId(1)?.state).toBe('unknown');
    expect((await run(f.onComponent(click('q:v1:o:1:0')))).content).toContain('확인하는 중');
    expect(cz.postsTo(/messages$/)).toHaveLength(1);
  });

  it('never trusts a forged custom id: unknown rows and options are refused', async () => {
    const cz = new ChatCezar();
    singleAsk(cz);
    const { f } = questionsFeature(cz);
    await f.reconcile();
    expect((await run(f.onComponent(click('q:v1:o:99:0')))).content).toContain('찾을 수 없');
    expect((await run(f.onComponent(click('q:v1:o:1:7')))).content).toContain('찾을 수 없');
    expect((await run(f.onComponent(click(`q:v1:o:1:0:${MANAGER_ID}`)))).content).toContain('알 수 없는');
    expect(cz.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });
});

describe('#questions — task asks', () => {
  const RUN = '7bd925ba-2140-42d1-a68a-317e9e7df1de';

  function withRun() {
    const cz = new ChatCezar();
    cz.setRun('user-service', fixture('run-waiting.json'));
    return cz;
  }

  it('posts a waiting run\'s ask from the SSE run frame once, keyed by run and request', async () => {
    const cz = withRun();
    const { f, sink } = questionsFeature(cz);
    f.onEvent(cz.runFrame(RUN));
    f.onEvent(cz.runFrame(RUN));
    await f.idle();
    await f.reconcile();
    expect(sink.sent).toHaveLength(1);
    expect(f.store.byKey(runAskKey(RUN, 'req-1'))).toBeDefined();
    expect(sink.sent[0]!.message.embeds?.[0]?.url).toBe(`${PUBLIC}/p/user-service/tasks/${RUN}`);
  });

  it('rotates bounded recovery across waiting tasks and existing cards despite a failing run lookup', async () => {
    const cz = withRun();
    const { f } = questionsFeature(cz);
    await f.reconcile();
    expect(f.store.byKey(runAskKey(RUN, 'req-1'))?.state).toBe('open');
    cz.runs.delete(RUN); // Existing card now needs a 404 reconciliation.
    const waiting = fixture<{ id: string; status: string }>('run-waiting.json');
    const ids = Array.from({ length: 22 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    for (const id of ids) cz.setRun('user-service', { ...waiting, id });
    const get = cz.get.bind(cz);
    cz.get = (...args) => {
      if (args[0].endsWith(ids[0]!)) throw new CezarHttpError(503, 'unavailable', args[0]);
      return get(...args);
    };

    await f.reconcile();
    expect(f.store.byKey(runAskKey(ids[1]!, 'req-1'))?.state).toBe('open');
    expect(f.store.byKey(runAskKey(ids[21]!, 'req-1'))).toBeUndefined();
    await f.reconcile();
    expect(f.store.byKey(runAskKey(ids[21]!, 'req-1'))?.state).toBe('open');
    expect(f.store.byKey(runAskKey(RUN, 'req-1'))?.state).toBe('closed');
  });

  it('answers with a deterministic idempotency key that is stable across retries', async () => {
    const cz = withRun();
    const { f } = questionsFeature(cz);
    await f.reconcile();
    cz.failPost = { match: /\/messages$/, error: new CezarUnreachableError('x', new Error('timeout')), after: true };
    const first = await run(f.onComponent(click('q:v1:o:1:1')));
    expect(first.content).toContain('멱등');
    expect(f.store.byId(1)?.state).toBe('open');
    // The run already left waiting (the lost POST landed): re-read closes the card, no second send.
    const second = await run(f.onComponent(click('q:v1:o:1:1')));
    expect(second.content).toContain('이미');
    expect(cz.runMessages).toHaveLength(1);
    const keys = cz.postsTo(/\/messages$/).map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual([uuidV5(`${RUN}:req-1`)]);
  });

  it('a retried send after a lost response reuses the same key and Cezar deduplicates it', async () => {
    const cz = withRun();
    const { f } = questionsFeature(cz);
    await f.reconcile();
    cz.failPost = { match: /\/messages$/, error: new CezarUnreachableError('x', new Error('timeout')), after: false };
    await run(f.onComponent(click('q:v1:o:1:0')));
    await run(f.onComponent(click('q:v1:o:1:0')));
    const bodies = cz.postsTo(/\/messages$/).map((c) => c.body);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[0]).toEqual({ text: '프로필 기본 공개 범위를 무엇으로 할까요?: 전체 공개', idempotencyKey: uuidV5(`${RUN}:req-1`) });
    expect(cz.runMessages).toHaveLength(1);
  });

  it('a closed session is answered through /continue (the web\'s reopen path)', async () => {
    const cz = withRun();
    const { f } = questionsFeature(cz);
    await f.reconcile();
    cz.failPost = { match: /\/messages$/, error: new CezarHttpError(409, 'session closed', 'x'), after: false };
    const r = await run(f.onComponent(click('q:v1:o:1:0')));
    expect(r.content).toContain('전달');
    expect(cz.postsTo(/\/continue$/)).toHaveLength(1);
  });

  it('closes the card when the run leaves waiting or the request changes (answered on the web)', async () => {
    const cz = withRun();
    const { f, sink } = questionsFeature(cz);
    await f.reconcile();
    const r = cz.runs.get(RUN)!;
    r.run = { ...r.run, attentionRequest: { requestId: 'req-2', askedAt: '2026-12-06T12:30:00.000Z', questions: [{ question: '두 번째 질문?' }] } };
    f.onEvent(cz.runFrame(RUN));
    await f.idle();
    expect(f.store.byKey(runAskKey(RUN, 'req-1'))?.state).toBe('closed');
    const second = f.store.byKey(runAskKey(RUN, 'req-2'))!;
    expect(customIds(sink.sent[1]!.message as never)).toEqual([`q:v1:m:${second.id}`]); // no options → free text only
    r.run = { ...r.run, status: 'running' };
    delete r.run.attentionRequest;
    f.onEvent(cz.runFrame(RUN));
    await f.idle();
    expect(f.store.live()).toHaveLength(0);
    expect(sink.edits.at(-1)!.message.embeds?.[0]?.description).toContain('처리됨');
  });

  it('/questions lists open manager and task questions with card links', async () => {
    const cz = withRun();
    singleAsk(cz);
    const { f } = questionsFeature(cz);
    const r = await f.onCommand(cmd(null, {}, CHANNELS.questions));
    expect(r.content).toContain('열린 질문 2개');
    expect(r.content).toContain('https://discord.com/channels/');
    expect(r.content).toContain('작업 user-service/7bd925ba');
  });
});
