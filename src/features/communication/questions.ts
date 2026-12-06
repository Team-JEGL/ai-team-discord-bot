/**
 * #questions: open questions of the manager (`CEZ:ASK` cards in its chat) and of tasks (a run
 * `waiting` with an `attentionRequest`), answerable from Discord without double answers.
 *
 * Every answer: atomic SQLite claim → re-read the authoritative state from Cezar → POST →
 * card closed with who answered. A manager send has no idempotency key, so a lost outcome is
 * never retried automatically (`unknown` until reconcile decides); a task answer carries a
 * deterministic idempotency key, so a retried click is deduplicated by Cezar.
 */
import { ButtonStyle, ComponentType, type APIActionRowComponent, type APIButtonComponentWithCustomId, type APIComponentInMessageActionRow, type APIEmbed } from 'discord.js';
import { CezarHttpError, CezarUnreachableError } from '../../cezar/client.js';
import { safeText } from '../../discord/render.js';
import type { OutboundMessage } from '../../notify/notifier.js';
import type { BotReply, CommandInvocation, ComponentInvocation, ComponentResult, Feature, FeatureContext, FeatureModule, ModalInvocation } from '../types.js';
import {
  chatPageSchema,
  managerMessageFrameSchema,
  runContinueResponseSchema,
  runFrameSchema,
  runMessageResponseSchema,
  runSchema,
  runsIndexSchema,
  sendResponseSchema,
  type AttentionRequest,
  type ChatMessage,
  type ManagerAsk,
  type RunRecord,
} from './contract.js';
import { clipText, convertMarkers, formatAskAnswer, managerLink, taskLink, uuidV5, type AskQuestionView, type QuestionAnswer } from './format.js';
import { messagesRoute } from './manager.js';
import { CommStore, type AnsweredVia, type QuestionRow } from './store.js';

export const QUESTIONS_PREFIX = 'q:v1:';
const PAGE = 100;
const MAX_RUN_READS = 20;
const CLAIM_MAX_AGE_MS = 120_000;
const ECHO_WINDOW_MS = 10 * 60_000;
const MAX_BUTTON_OPTIONS = 20;
const MAX_SELECT_QUESTIONS = 4;

type Row = APIActionRowComponent<APIComponentInMessageActionRow>;

export const managerAskKey = (messageId: string) => `q:mgr:${messageId}`;
export const runAskKey = (runId: string, requestId: string) => `q:run:${runId}:${requestId}`;

export function managerQuestions(ask: ManagerAsk): AskQuestionView[] {
  return ask.questions.map((q) => ({ header: q.header, question: q.question, multiSelect: q.multiSelect === true, options: q.options.map((o) => ({ label: o.label, description: o.description })) }));
}

/**
 * A task's ask (`attentionRequest`) has no header and no multi-select in 0.20.0. The answer
 * keeps the web's `Header: choice` line shape with the question itself as the header.
 */
export function runQuestions(req: AttentionRequest): AskQuestionView[] {
  return req.questions.map((q) => ({
    header: clipText(q.question.replace(/\s+/g, ' ').trim(), 80),
    question: q.question,
    multiSelect: false,
    options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
  }));
}

type Layout = 'buttons' | 'selects' | 'text';

/** One single-select question with few options → one-tap buttons; up to 4 questions with options → select menus + submit; else free text. */
export function layoutOf(questions: AskQuestionView[]): Layout {
  if (questions.length === 1) {
    const q = questions[0]!;
    if (!q.multiSelect && q.options.length >= 1 && q.options.length <= MAX_BUTTON_OPTIONS) return 'buttons';
  }
  if (questions.length >= 1 && questions.length <= MAX_SELECT_QUESTIONS && questions.every((q) => q.options.length >= 1 && q.options.length <= 25)) return 'selects';
  return 'text';
}

function components(row: QuestionRow, disabled: boolean): Row[] {
  const id = row.id;
  const layout = layoutOf(row.questions);
  const rows: Row[] = [];
  const free: APIButtonComponentWithCustomId = { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: `${QUESTIONS_PREFIX}m:${id}`, label: '직접 입력', disabled };
  if (layout === 'buttons') {
    const q = row.questions[0]!;
    let current: Row | undefined;
    q.options.forEach((o, oi) => {
      if (!current || current.components.length === 5) {
        current = { type: ComponentType.ActionRow, components: [] };
        rows.push(current);
      }
      current.components.push({ type: ComponentType.Button, style: oi === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary, custom_id: `${QUESTIONS_PREFIX}o:${id}:${oi}`, label: safeText(o.label, 80), disabled });
    });
    rows.push({ type: ComponentType.ActionRow, components: [free] });
  } else if (layout === 'selects') {
    row.questions.forEach((q, qi) => {
      const chosen = new Set(row.selections[String(qi)] ?? []);
      rows.push({
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: `${QUESTIONS_PREFIX}s:${id}:${qi}`,
            placeholder: safeText(`${q.header}${q.multiSelect ? ' (여러 개 선택)' : ''}`, 150),
            min_values: 1,
            max_values: q.multiSelect ? q.options.length : 1,
            disabled,
            options: q.options.map((o, oi) => ({
              label: safeText(o.label, 100),
              value: String(oi),
              ...(o.description ? { description: safeText(o.description, 100) } : {}),
              ...(chosen.has(oi) ? { default: true } : {}),
            })),
          },
        ],
      });
    });
    rows.push({
      type: ComponentType.ActionRow,
      components: [{ type: ComponentType.Button, style: ButtonStyle.Primary, custom_id: `${QUESTIONS_PREFIX}sub:${id}`, label: '선택 제출', disabled }, free],
    });
  } else {
    rows.push({ type: ComponentType.ActionRow, components: [free] });
  }
  return rows;
}

const COLOR = { open: 0xf1c40f, done: 0x2ecc71, pending: 0x3498db, muted: 0x95a5a6 };

export function renderQuestion(row: QuestionRow, publicUrl: string | undefined): OutboundMessage {
  const lines: string[] = [];
  row.questions.forEach((q, qi) => {
    if (row.questions.length > 1 || row.kind === 'manager') lines.push(`**${qi + 1}. ${q.header}**${q.multiSelect ? ' (복수 선택)' : ''}`);
    lines.push(convertMarkers(q.question, publicUrl));
    for (const o of q.options) lines.push(`• ${o.label}${o.description ? ` — ${o.description}` : ''}`);
    lines.push('');
  });
  const layout = layoutOf(row.questions);
  if (layout === 'text' && row.questions.length > 0) lines.push('_선택지를 버튼으로 표시할 수 없어 직접 입력 또는 웹에서 답변하십시오._');
  const final = row.state === 'answered' || row.state === 'closed';
  if (row.state === 'answered') lines.push(`✅ **답변 완료 (${row.answeredVia === 'discord' ? 'Discord' : '웹'})**${row.answer ? `\n> ${row.answer.split('\n').join('\n> ')}` : ''}`);
  else if (row.state === 'closed') lines.push('✅ **웹 또는 다른 경로에서 처리됨** — 더 이상 답변할 수 없습니다.');
  else if (row.state === 'unknown') lines.push('⏳ **전달 여부 확인 중** — Cezar 상태를 다시 확인한 뒤 카드를 갱신합니다.');
  else if (row.state === 'claimed') lines.push('⏳ 답변 전송 중…');
  const link = row.kind === 'manager' ? managerLink(publicUrl, row.managerId ?? '') : taskLink(publicUrl, row.projectId ?? '', row.runId ?? '');
  const title = row.kind === 'manager' ? '❓ 매니저 질문' : `❓ 작업 질문 — ${row.projectId ?? ''} / ${row.title ?? (row.runId ?? '').slice(0, 8)}`;
  const embed: APIEmbed = {
    title: safeText(title, 250),
    description: safeText(lines.join('\n').trim(), 4000),
    color: row.state === 'answered' ? COLOR.done : row.state === 'closed' ? COLOR.muted : row.state === 'open' ? COLOR.open : COLOR.pending,
    footer: { text: row.kind === 'manager' ? `manager ask ${row.messageId ?? ''}` : `task ${row.runId ?? ''} · request ${row.requestId ?? ''}` },
    timestamp: row.askedAt,
    ...(link ? { url: link } : {}),
  };
  return { embeds: [embed], components: components(row, final || row.state === 'unknown') };
}

function errorText(err: unknown): string {
  if (err instanceof CezarHttpError) return `Cezar가 거부했습니다 (HTTP ${err.status}${err.serverMessage ? `: ${safeText(err.serverMessage, 200)}` : ''}).`;
  if (err instanceof CezarUnreachableError) return 'Cezar에 연결할 수 없습니다.';
  return '처리하지 못했습니다.';
}

type Authoritative = { open: true } | { open: false; answer: string | null; via: AnsweredVia };

export class QuestionsFeature implements Feature {
  private readonly comm: CommStore;
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private reconciling: Promise<void> | undefined;
  private lastReadRunId: string | undefined;

  constructor(private readonly ctx: FeatureContext) {
    this.comm = new CommStore(ctx.store, ctx.now);
  }

  get store(): CommStore {
    return this.comm;
  }

  private get managerId(): string {
    return this.ctx.managerId;
  }

  private get publicUrl(): string | undefined {
    return this.ctx.config.cezar.publicUrl;
  }

  private get channelId(): string | undefined {
    return this.ctx.config.discord.channels.questions;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(job).catch((err: unknown) => this.ctx.logger.warn('questions update failed', { err }));
    return this.chain;
  }

  /** Test hook: wait for queued event work. */
  idle(): Promise<void> {
    return this.chain;
  }

  start(): void {
    this.timer = setInterval(() => void this.reconcile().catch(() => undefined), this.ctx.config.reconcileIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.chain;
    await this.reconciling?.catch(() => undefined);
  }

  // ---- cards ----------------------------------------------------------------------------

  private async ensureCard(row: QuestionRow): Promise<void> {
    if (row.state === 'answered' || row.state === 'closed') return;
    if (this.ctx.notifier.has(row.key)) return;
    await this.ctx.notifier.post({ channelId: this.channelId, key: row.key, message: renderQuestion(row, this.publicUrl) });
  }

  private async redraw(id: number): Promise<void> {
    const row = this.comm.byId(id);
    if (!row) return;
    try {
      await this.ctx.notifier.edit(row.key, renderQuestion(row, this.publicUrl));
    } catch (err) {
      this.ctx.logger.warn('question card redraw failed', { key: row.key, err });
    }
  }

  /** Cezar says the question is no longer open: close the card (unless our own claim is finishing it). */
  private async closedElsewhere(row: QuestionRow, answer: string | null, via: AnsweredVia): Promise<void> {
    if (row.state === 'claimed') return;
    // An `unknown` send of ours that landed: the answer Cezar recorded is ours.
    const ours = row.state === 'unknown' && (row.kind === 'run' || (answer !== null && answer === row.answer));
    const finalVia: AnsweredVia = ours ? 'discord' : via;
    const changed = this.comm.finish(row.id, answer !== null || ours ? 'answered' : 'closed', finalVia, answer ?? (ours ? row.answer : null));
    if (changed) await this.redraw(row.id);
  }

  // ---- manager asks ---------------------------------------------------------------------

  private async onManagerMessage(m: ChatMessage): Promise<void> {
    if (m.kind !== 'assistant' || !m.ask || m.streaming === true) return;
    const key = managerAskKey(m.id);
    if (m.askAnswer === undefined) {
      const row = this.comm.upsertQuestion({ key, kind: 'manager', managerId: this.managerId, messageId: m.id, messageSeq: m.seq, questions: managerQuestions(m.ask), askedAt: m.at });
      await this.ensureCard(row);
      return;
    }
    const row = this.comm.byKey(key);
    if (!row || row.state === 'answered' || row.state === 'closed') return;
    const via: AnsweredVia = this.comm.sentFromDiscord(this.managerId, m.askAnswer, ECHO_WINDOW_MS) ? 'discord' : 'web';
    await this.closedElsewhere(row, m.askAnswer, via);
  }

  /** Read one manager message by seq (`before=seq+1&limit=1`), falling back to the last page. */
  private async readManagerMessage(row: QuestionRow): Promise<ChatMessage | undefined> {
    const http = this.ctx.http;
    if (row.messageSeq !== null) {
      const page = await http.get(messagesRoute(this.managerId, { before: row.messageSeq + 1, limit: 1 }), chatPageSchema);
      const hit = page.messages.find((m) => m.id === row.messageId);
      if (hit) return hit;
    }
    return (await http.get(messagesRoute(this.managerId, { limit: PAGE }), chatPageSchema)).messages.find((m) => m.id === row.messageId);
  }

  // ---- task asks ------------------------------------------------------------------------

  private async onRun(projectId: string, run: RunRecord): Promise<void> {
    const req = run.status === 'waiting' ? run.attentionRequest : undefined;
    for (const row of this.comm.liveForRun(run.id)) {
      if (req && row.requestId === req.requestId) continue;
      await this.closedElsewhere(row, null, 'web');
    }
    if (!req) return;
    const row = this.comm.upsertQuestion({
      key: runAskKey(run.id, req.requestId),
      kind: 'run',
      projectId,
      runId: run.id,
      requestId: req.requestId,
      title: clipText((run.titleSummary ?? run.title ?? run.id).replace(/\s+/g, ' '), 120),
      questions: runQuestions(req),
      idempotencyKey: uuidV5(`${run.id}:${req.requestId}`),
      askedAt: req.askedAt,
    });
    if (row.state === 'unknown') {
      // Still waiting on the very request we may have answered: our send did not land.
      if (this.comm.reopen(row.id)) await this.redraw(row.id);
      return;
    }
    await this.ensureCard(row);
  }

  private async readRun(row: QuestionRow): Promise<RunRecord> {
    return this.ctx.http.get(`/p/${encodeURIComponent(row.projectId ?? '')}/runs/${encodeURIComponent(row.runId ?? '')}`, runSchema);
  }

  // ---- events / reconcile ---------------------------------------------------------------

  onEvent(ev: { event: string; data: string }): void {
    if (ev.event !== 'manager-message' && ev.event !== 'run') return;
    let json: unknown;
    try {
      json = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (ev.event === 'manager-message') {
      const f = managerMessageFrameSchema.safeParse(json);
      if (!f.success || f.data.managerId !== this.managerId) return;
      const m = f.data.message;
      void this.enqueue(() => this.onManagerMessage(m));
      return;
    }
    const r = runFrameSchema.safeParse(json);
    if (!r.success) return;
    const project = r.data.project ?? r.data.projectId;
    if (!project) return;
    // `run` frames are very frequent: only runs that ask, or that we hold a card for, cost anything.
    if (!(r.data.status === 'waiting' && r.data.attentionRequest) && this.comm.liveForRun(r.data.id).length === 0) return;
    const run = r.data;
    void this.enqueue(() => this.onRun(project, run));
  }

  onConnected(): void {
    void this.reconcile().catch(() => undefined);
  }

  /** Coalesced: concurrent callers share one pass. */
  reconcile(): Promise<void> {
    if (!this.reconciling) {
      this.reconciling = this.enqueue(() => this.reconcileOnce()).finally(() => {
        this.reconciling = undefined;
      });
    }
    return this.reconciling;
  }

  private async reconcileOnce(): Promise<void> {
    this.comm.expireClaims(CLAIM_MAX_AGE_MS);
    await this.reconcileManager().catch((err: unknown) => this.ctx.logger.warn('manager ask reconcile failed', { err }));
    await this.reconcileRuns().catch((err: unknown) => this.ctx.logger.warn('task ask reconcile failed', { err }));
  }

  private async reconcileManager(): Promise<void> {
    const seen = new Set<string>();
    let before: number | undefined;
    for (let page = 0; page < this.ctx.config.historyPages; page++) {
      const res = await this.ctx.http.get(messagesRoute(this.managerId, before === undefined ? { limit: PAGE } : { before, limit: PAGE }), chatPageSchema);
      for (const m of res.messages) {
        if (m.kind !== 'assistant' || !m.ask) continue;
        seen.add(m.id);
        await this.onManagerMessage(m);
        if (m.askAnswer === undefined) {
          const row = this.comm.byKey(managerAskKey(m.id));
          if (row?.state === 'unknown' && this.comm.reopen(row.id)) await this.redraw(row.id);
        }
      }
      if (!res.hasMore || res.messages.length === 0) break;
      before = Math.min(...res.messages.map((m) => m.seq));
    }
    for (const row of this.comm.live().filter((r) => r.kind === 'manager' && r.managerId === this.managerId && !seen.has(r.messageId ?? ''))) {
      const m = await this.readManagerMessage(row);
      if (!m) {
        await this.closedElsewhere(row, null, 'web');
        continue;
      }
      await this.onManagerMessage(m);
      if (m.askAnswer === undefined && row.state === 'unknown' && this.comm.reopen(row.id)) await this.redraw(row.id);
    }
  }

  private async reconcileRuns(): Promise<void> {
    const index = await this.ctx.http.get('/workspace/runs-index', runsIndexSchema);
    const byId = new Map(index.runs.map((r) => [r.id, r]));
    const liveRuns = new Map(
      this.comm.live().flatMap((row) => row.kind === 'run' && row.runId ? [[row.runId, row] as const] : []),
    );
    const candidates = new Set(liveRuns.keys());
    for (const entry of index.runs) if (entry.status === 'waiting') candidates.add(entry.id);
    const ids = [...candidates].sort();
    const cursor = this.lastReadRunId;
    const after = cursor === undefined ? 0 : ids.findIndex((id) => id > cursor);
    const start = Math.max(0, after);
    const batch = [...ids.slice(start), ...ids.slice(0, start)].slice(0, MAX_RUN_READS);
    for (const runId of batch) {
      this.lastReadRunId = runId;
      const row = liveRuns.get(runId);
      const projectId = byId.get(runId)?.projectId ?? row?.projectId;
      if (!projectId) continue;
      try {
        await this.reconcileRun(projectId, runId);
      } catch (err) {
        this.ctx.logger.warn('task question recovery failed', { runId, err });
      }
    }
  }

  private async reconcileRun(projectId: string, runId: string): Promise<void> {
    const run = await this.ctx.http.get(`/p/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`, runSchema).catch(async (err: unknown) => {
      if (!(err instanceof CezarHttpError) || err.status !== 404) throw err;
      for (const row of this.comm.liveForRun(runId)) await this.closedElsewhere(row, null, 'web');
      return undefined;
    });
    if (run) await this.onRun(projectId, run);
  }

  // ---- commands ----------------------------------------------------------------------------

  async onCommand(_inv: CommandInvocation): Promise<BotReply> {
    let note = '';
    try {
      await this.reconcile();
    } catch {
      note = '\n(Cezar 상태를 다시 읽지 못해 저장된 목록을 표시합니다.)';
    }
    const rows = this.comm.live();
    if (rows.length === 0) return { content: `열린 질문이 없습니다.${note}` };
    const guild = this.ctx.config.discord.guildId;
    const lines = rows.slice(0, 15).map((r) => {
      const posted = this.ctx.notifier.get(r.key);
      const card = posted?.messageIds[0] ? `https://discord.com/channels/${guild}/${posted.channelId}/${posted.messageIds[0]}` : undefined;
      const what = r.kind === 'manager' ? '매니저' : `작업 ${r.projectId}/${(r.runId ?? '').slice(0, 8)}`;
      const q = r.questions[0];
      const state = r.state === 'open' ? '' : r.state === 'unknown' ? ' (전달 확인 중)' : ' (전송 중)';
      const web = r.kind === 'run' ? taskLink(this.publicUrl, r.projectId ?? '', r.runId ?? '') : managerLink(this.publicUrl, r.managerId ?? '');
      return `• ${what}${state}: ${clipText((q?.header ?? '').replace(/\s+/g, ' '), 80)}${r.questions.length > 1 ? ` 외 ${r.questions.length - 1}개` : ''}${card ? ` — 카드: <${card}>` : ''}${web ? ` · 웹: <${web}>` : ''}`;
    });
    return { content: `열린 질문 ${rows.length}개${rows.length > 15 ? ' (최근 15개 표시)' : ''}:\n${lines.join('\n')}${note}` };
  }

  // ---- components -------------------------------------------------------------------------

  onComponent(inv: ComponentInvocation): ComponentResult {
    const m = /^q:v1:(o|s|sub|m):(\d{1,12})(?::(\d{1,3}))?(?::(\d{1,3}))?$/.exec(inv.customId);
    if (!m) return { work: async () => ({ content: '알 수 없는 버튼입니다.' }) };
    const action = m[1]!;
    const id = Number(m[2]);
    const row = this.comm.byId(id);
    if (action === 'm') {
      // Decided synchronously (no network): a modal cannot follow a deferral.
      if (!row || row.state !== 'open') return { work: async () => this.notOpenReply(row) };
      return {
        modal: {
          customId: `${QUESTIONS_PREFIX}mf:${id}`,
          title: row.kind === 'manager' ? '매니저 질문에 답변' : '작업 질문에 답변',
          inputs: [
            {
              id: 'answer',
              label: clipText(row.questions.length === 1 ? row.questions[0]!.header : '답변 (여러 질문이면 질문별로 적어 주십시오)', 45),
              style: 'paragraph',
              required: true,
              maxLength: 4000,
            },
          ],
        },
      };
    }
    return {
      work: async () => {
        if (!row) return { content: '이 질문을 찾을 수 없습니다.' };
        if (action === 'o') {
          const q = row.questions[0];
          const opt = q?.options[Number(m[3])];
          if (!q || !opt || layoutOf(row.questions) !== 'buttons') return { content: '선택지를 찾을 수 없습니다.' };
          return this.answer(row, formatAskAnswer(row.questions, [{ labels: [opt.label] }]));
        }
        if (action === 's') {
          if (row.state !== 'open') return this.notOpenReply(row);
          const qi = Number(m[3]);
          const q = row.questions[qi];
          if (!q) return { content: '질문을 찾을 수 없습니다.' };
          const picked = [...new Set(inv.values.map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n < q.options.length).sort((a, b) => a - b);
          if (picked.length === 0 || (!q.multiSelect && picked.length > 1)) return { content: '선택이 올바르지 않습니다.' };
          this.comm.setSelection(row.id, qi, picked);
          return { content: `선택 저장: ${q.header} → ${picked.map((i) => q.options[i]!.label).join(', ')}\n모든 질문을 고른 뒤 **선택 제출**을 누르십시오.` };
        }
        // sub
        const answers: QuestionAnswer[] = [];
        const missing: string[] = [];
        row.questions.forEach((q, qi) => {
          const sel = row.selections[String(qi)] ?? [];
          if (sel.length === 0) missing.push(q.header);
          answers.push({ labels: sel.map((i) => q.options[i]?.label).filter((l): l is string => l !== undefined) });
        });
        if (row.state !== 'open') return this.notOpenReply(row);
        if (missing.length > 0) return { content: `아직 고르지 않은 질문: ${missing.join(', ')}` };
        return this.answer(row, formatAskAnswer(row.questions, answers));
      },
    };
  }

  async onModal(inv: ModalInvocation): Promise<BotReply> {
    const m = /^q:v1:mf:(\d{1,12})$/.exec(inv.customId);
    if (!m) return { content: '알 수 없는 입력입니다.' };
    const row = this.comm.byId(Number(m[1]));
    if (!row) return { content: '이 질문을 찾을 수 없습니다.' };
    const raw = (inv.fields.answer ?? '').trim();
    if (!raw) return { content: '답변이 비어 있습니다.' };
    // One question: the web's "Other" answer (`Header: text`). Several: the text as written, like the web composer.
    const text = row.questions.length === 1 ? formatAskAnswer(row.questions, [{ labels: [], other: raw }]) : raw;
    return this.answer(row, text);
  }

  private notOpenReply(row: QuestionRow | undefined): BotReply {
    if (!row) return { content: '이 질문을 찾을 수 없습니다.' };
    if (row.state === 'answered') return { content: `이미 답변된 질문입니다 (${row.answeredVia === 'discord' ? 'Discord' : '웹'}).` };
    if (row.state === 'closed') return { content: '이미 다른 경로로 처리된 질문입니다.' };
    if (row.state === 'unknown') return { content: '이전 답변의 전달 여부를 확인하는 중입니다. 잠시 후 카드가 갱신됩니다.' };
    return { content: '다른 답변이 전송 중입니다.' };
  }

  /** Re-read the question in Cezar right before sending. */
  private async authoritative(row: QuestionRow): Promise<Authoritative> {
    if (row.kind === 'manager') {
      const m = await this.readManagerMessage(row);
      if (!m || !m.ask) return { open: false, answer: null, via: 'web' };
      return m.askAnswer === undefined ? { open: true } : { open: false, answer: m.askAnswer, via: 'web' };
    }
    const run = await this.readRun(row);
    return run.status === 'waiting' && run.attentionRequest?.requestId === row.requestId ? { open: true } : { open: false, answer: null, via: 'web' };
  }

  private async answer(row: QuestionRow, text: string): Promise<BotReply> {
    if (text.length > 4000) return { content: '답변은 4000자 이하여야 합니다.' };
    const claimId = this.comm.claim(row.id, text);
    if (!claimId) return this.notOpenReply(this.comm.byId(row.id));
    await this.redraw(row.id);
    let state: Authoritative;
    try {
      state = await this.authoritative(row);
    } catch (err) {
      this.comm.release(row.id, claimId);
      await this.redraw(row.id);
      return { content: `Cezar에서 질문 상태를 확인하지 못해 보내지 않았습니다: ${errorText(err)}` };
    }
    if (!state.open) {
      this.comm.finish(row.id, state.answer !== null ? 'answered' : 'closed', state.via, state.answer);
      await this.redraw(row.id);
      return { content: '이미 웹(또는 다른 경로)에서 답변된 질문입니다. 카드를 닫았습니다.' };
    }
    try {
      if (row.kind === 'manager') {
        // The manager id is never taken from the custom id.
        await this.ctx.http.post(`/workspace/managers/${encodeURIComponent(this.managerId)}/messages`, sendResponseSchema, { text, askId: row.messageId });
        this.comm.recordOutbound(this.managerId, text);
      } else {
        await this.sendRun(row, text);
      }
    } catch (err) {
      return this.sendFailed(row, claimId, text, err);
    }
    this.comm.finish(row.id, 'answered', 'discord', text);
    await this.redraw(row.id);
    this.ctx.logger.info('question answered from discord', { key: row.key });
    return { content: '✅ 답변을 전달했습니다.' };
  }

  private async sendRun(row: QuestionRow, text: string): Promise<void> {
    const base = `/p/${encodeURIComponent(row.projectId ?? '')}/runs/${encodeURIComponent(row.runId ?? '')}`;
    const key = row.idempotencyKey ?? uuidV5(`${row.runId}:${row.requestId}`);
    try {
      await this.ctx.http.post(`${base}/messages`, runMessageResponseSchema, { text, idempotencyKey: key });
    } catch (err) {
      // The session ended while the task waits: the web's answer reopens it (`continue`).
      if (err instanceof CezarHttpError && err.status === 409 && /session closed/i.test(err.serverMessage ?? '')) {
        await this.ctx.http.post(`${base}/continue`, runContinueResponseSchema, { text, idempotencyKey: uuidV5(`${row.runId}:${row.requestId}:continue`) });
        return;
      }
      throw err;
    }
  }

  private async sendFailed(row: QuestionRow, claimId: string, text: string, err: unknown): Promise<BotReply> {
    this.ctx.logger.warn('question answer failed', { key: row.key, err });
    if (err instanceof CezarUnreachableError) {
      if (row.kind === 'manager') {
        // No idempotency on manager sends: never resend automatically; reconcile decides.
        this.comm.recordOutbound(this.managerId, text);
        this.comm.markUnknown(row.id, claimId);
        await this.redraw(row.id);
        void this.reconcile().catch(() => undefined);
        return { content: '⚠️ 전달 여부를 확인할 수 없습니다. 중복을 피하려고 다시 보내지 않습니다. Cezar 상태를 확인한 뒤 카드를 갱신합니다.' };
      }
      // Task answers carry a stable idempotency key: a retry cannot double-send.
      this.comm.release(row.id, claimId);
      await this.redraw(row.id);
      return { content: '⚠️ Cezar 응답을 받지 못했습니다. 다시 누르면 같은 멱등 키로 전송되므로 중복되지 않습니다.' };
    }
    // Refused: maybe because it was answered meanwhile.
    this.comm.release(row.id, claimId);
    try {
      const state = await this.authoritative(row);
      if (!state.open) {
        this.comm.finish(row.id, state.answer !== null ? 'answered' : 'closed', state.via, state.answer);
        await this.redraw(row.id);
        return { content: '이미 다른 경로에서 답변된 질문입니다. 카드를 닫았습니다.' };
      }
    } catch {
      /* keep it open */
    }
    await this.redraw(row.id);
    return { content: `답변을 전달하지 못했습니다: ${errorText(err)}` };
  }
}

export const questionsModule: FeatureModule = {
  name: 'questions',
  commands: [{ name: 'questions', description: '답변을 기다리는 매니저·작업 질문 목록을 봅니다.' }],
  help: [
    '`/questions` — 열린 질문 목록 (매니저 질문 + 작업 질문). #questions 카드의 버튼·선택·직접 입력으로 답변합니다.',
  ],
  componentPrefixes: [QUESTIONS_PREFIX],
  componentChannel: 'questions',
  create: (ctx) => new QuestionsFeature(ctx),
};
