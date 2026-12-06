/**
 * #manager: two-way chat with the EXISTING Cezar manager (the same session the web shows).
 *
 * - `/manager message|history|status|stop` (slash commands only: plain channel messages would
 *   need the privileged MessageContent intent, which this bot deliberately does not request).
 * - Mirror: settled assistant replies (chat/job turns), important watch messages and user
 *   messages are posted to #manager once each (`mgr:msg:<id>` through the Notifier), across
 *   duplicate frames, reconnects and restarts; nothing older than the bot's first start.
 */
import { ButtonStyle, ComponentType, type APIActionRowComponent, type APIComponentInMessageActionRow } from 'discord.js';
import { CezarHttpError, CezarUnreachableError } from '../../cezar/client.js';
import type { BotReply, CommandInvocation, ComponentInvocation, ComponentResult, Feature, FeatureContext, FeatureModule } from '../types.js';
import { chatPageSchema, managerMessageFrameSchema, managersSchema, okSchema, sendResponseSchema, snapshotSchema, type ChatMessage } from './contract.js';
import { clipText, convertMarkers, discordTime, managerLink, taskLink } from './format.js';
import { CommStore } from './store.js';

export const MANAGER_PREFIX = 'mgr:v1:';
const PAGE = 100;
/** Messages re-posted after a reconnect at most (older ones are skipped and logged). */
export const MIRROR_BACKFILL_MAX = 20;
const ECHO_WINDOW_MS = 10 * 60_000;
const STOP_TTL_MS = 5 * 60_000;
const MAX_ASSISTANT_CHARS = 3_800;
const MAX_WATCH_CHARS = 1_500;
const MAX_USER_CHARS = 1_500;
export const KV_START_SEQ = 'mirror.startSeq';
export const KV_HWM = 'mirror.hwm';

export const messagesRoute = (managerId: string, q: { limit: number; before?: number }) =>
  `/workspace/managers/${encodeURIComponent(managerId)}/messages?${q.before !== undefined ? `before=${q.before}&` : ''}limit=${q.limit}`;

/** Assistant/user chat messages only, settled: what history and the mirror show. */
function isChat(m: ChatMessage): boolean {
  return (m.kind === 'user' || m.kind === 'assistant') && m.streaming !== true;
}

/** What the mirror posts for `m`, or `undefined` when it is not mirrored. */
export function mirrorText(m: ChatMessage, publicUrl: string | undefined, fromDiscord: boolean): string | undefined {
  if (m.kind === 'user') {
    const text = (m.text ?? '').trim();
    if (!text) return undefined;
    return `${fromDiscord ? '🧑 Discord' : '🧑 웹'}: ${clipText(text, MAX_USER_CHARS)}`;
  }
  if (m.kind !== 'assistant' || m.streaming !== false) return undefined;
  const watch = m.turn === 'watch';
  if (watch && m.important !== true) return undefined;
  if (m.turn === undefined) return undefined;
  const body = convertMarkers((m.text ?? '').trim(), publicUrl);
  const lines: string[] = [];
  const label = watch ? '👀 매니저 알림' : m.turn === 'job' ? `🤖 매니저 (작업${m.jobName ? `: ${m.jobName}` : ''})` : '🤖 매니저';
  if (body) lines.push(`${label}: ${clipText(body, watch ? MAX_WATCH_CHARS : MAX_ASSISTANT_CHARS)}`);
  if (m.ask) lines.push('❓ 답변이 필요한 질문이 있습니다 — #questions 에서 답변하십시오.');
  if (m.stopped) lines.push('⏹ 이 턴은 중단되었습니다.');
  if (m.error) lines.push(`⚠️ 오류: ${clipText(m.error, 300)}`);
  if (m.resumeAt) lines.push(`⏸ 사용량 한도 — ${discordTime(m.resumeAt)} 재개 예정`);
  if (lines.length === 0) return undefined;
  if (!body) lines.unshift(label);
  return lines.join('\n');
}

function errorText(err: unknown): string {
  if (err instanceof CezarHttpError) return `Cezar가 요청을 거부했습니다 (HTTP ${err.status}${err.serverMessage ? `: ${err.serverMessage}` : ''}).`;
  if (err instanceof CezarUnreachableError) return 'Cezar에 연결할 수 없습니다.';
  return '요청을 처리하지 못했습니다.';
}

type Row = APIActionRowComponent<APIComponentInMessageActionRow>;

export class ManagerFeature implements Feature {
  private readonly comm: CommStore;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: FeatureContext) {
    this.comm = new CommStore(ctx.store, ctx.now);
  }

  private get managerId(): string {
    return this.ctx.managerId;
  }

  private get publicUrl(): string | undefined {
    return this.ctx.config.cezar.publicUrl;
  }

  /** Serialises mirror work so frames are posted in arrival order. Resolves when idle. */
  private enqueue(job: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(job).catch((err: unknown) => this.ctx.logger.warn('manager mirror failed', { err }));
    return this.chain;
  }

  /** Test hook: wait for queued mirror work. */
  idle(): Promise<void> {
    return this.chain;
  }

  // ---- commands -------------------------------------------------------------------------

  async onCommand(inv: CommandInvocation): Promise<BotReply> {
    try {
      switch (inv.subcommand) {
        case 'message':
          return await this.message(inv.string('text') ?? '', inv.boolean('force') === true);
        case 'history':
          return await this.history(inv.integer('count') ?? 10);
        case 'status':
          return await this.status();
        case 'stop':
          return this.stopPrompt(inv);
        default:
          return { content: '지원하지 않는 하위 명령입니다.' };
      }
    } catch (err) {
      this.ctx.logger.warn('manager command failed', { sub: inv.subcommand, err });
      return { content: errorText(err) };
    }
  }

  private async lastPage(limit = PAGE): Promise<ChatMessage[]> {
    return (await this.ctx.http.get(messagesRoute(this.managerId, { limit }), chatPageSchema)).messages;
  }

  private async message(raw: string, force: boolean): Promise<BotReply> {
    const text = raw.trim();
    if (!text) return { content: '보낼 메시지가 비어 있습니다.' };
    if (text.length > 4000) return { content: '메시지는 4000자 이하여야 합니다.' };
    // engine.send: a message WITHOUT askId closes every open ask card with this text as its answer.
    const openAsks = (await this.lastPage()).filter((m) => m.kind === 'assistant' && m.ask !== undefined && m.askAnswer === undefined);
    if (openAsks.length > 0 && !force) {
      return {
        content: [
          `⚠️ 매니저에게 답변을 기다리는 질문이 ${openAsks.length}개 있습니다.`,
          '지금 메시지를 보내면 Cezar가 열린 질문 카드를 모두 이 메시지로 답한 것으로 처리합니다.',
          '질문에는 #questions 의 카드로 답하거나, 그래도 보내려면 `force:true` 를 지정하십시오.',
        ].join('\n'),
      };
    }
    try {
      await this.ctx.http.post(`/workspace/managers/${encodeURIComponent(this.managerId)}/messages`, sendResponseSchema, { text });
    } catch (err) {
      if (err instanceof CezarUnreachableError) {
        // No idempotency key on this route: never resend automatically.
        this.comm.recordOutbound(this.managerId, text);
        return { content: '⚠️ 전달 여부를 확인할 수 없습니다 (연결 끊김). 중복을 피하려고 자동 재전송하지 않습니다. `/manager history` 또는 웹에서 확인하십시오.' };
      }
      throw err;
    }
    this.comm.recordOutbound(this.managerId, text);
    const link = managerLink(this.publicUrl, this.managerId);
    return { content: `전달됨${openAsks.length > 0 ? ' (열린 질문 카드도 이 메시지로 닫혔습니다)' : ''}.${link ? `\nCezar 웹: <${link}>` : ''}` };
  }

  private async history(count: number): Promise<BotReply> {
    const n = Math.min(30, Math.max(1, Math.trunc(count)));
    const msgs = (await this.lastPage()).filter(isChat).slice(-n);
    if (msgs.length === 0) return { content: '최근 대화가 없습니다.' };
    const lines = msgs.map((m) => {
      const who = m.kind === 'user' ? '🧑' : m.turn === 'watch' ? '👀' : '🤖';
      const body = convertMarkers((m.text ?? '').replace(/\s+/g, ' ').trim(), undefined) || (m.error ? `(오류: ${m.error})` : '(내용 없음)');
      return `${who} ${discordTime(m.at)} ${clipText(body, 280)}`;
    });
    // One ephemeral reply holds 2000 characters: keep the newest lines that fit.
    const out: string[] = [];
    let size = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (size + l.length + 1 > 1850) break;
      out.unshift(l);
      size += l.length + 1;
    }
    const dropped = lines.length - out.length;
    return { content: `${dropped > 0 ? `(길이 제한으로 오래된 ${dropped}개 생략)\n` : ''}${out.join('\n')}` };
  }

  private async status(): Promise<BotReply> {
    const [managers, snap] = await Promise.all([
      this.ctx.http.get('/workspace/managers', managersSchema),
      this.ctx.http.get(`/workspace/managers/${encodeURIComponent(this.managerId)}/snapshot`, snapshotSchema, { timeoutMs: 30_000 }),
    ]);
    const me = managers.managers.find((m) => m.id === this.managerId);
    const lines: string[] = [];
    if (me) {
      const state = me.status === 'working' ? '🟢 턴 실행 중' : me.status === 'error' ? '🔴 오류' : '⚪ 대기';
      lines.push(`**${me.name}** — ${state}`);
      lines.push(`대기 중인 승인 ${me.pendingActions ?? 0}개 · 질문 ${me.pendingQuestions ?? 0}개${me.lastActivityAt ? ` · 마지막 활동 ${discordTime(me.lastActivityAt)}` : ''}${me.nextCheckAt ? ` · 다음 점검 ${discordTime(me.nextCheckAt)}` : ''}`);
      if (me.headline) lines.push(`> ${clipText(me.headline.replace(/\s+/g, ' '), 200)}`);
    }
    const active = new Set(['queued', 'running', 'waiting', 'review']);
    for (const p of snap.projects) {
      const tasks = p.tasks.filter((t) => active.has(t.status));
      if (tasks.length === 0 && p.prs.length === 0) continue;
      lines.push(`\n**${p.name}**${p.available ? '' : ' (사용 불가)'}`);
      for (const t of tasks.slice(0, 8)) {
        const link = taskLink(this.publicUrl, p.projectId, t.runId);
        const title = clipText(t.title.replace(/\s+/g, ' '), 70);
        lines.push(`• [${t.status}] ${link ? `[${title}](<${link}>)` : `${title} \`${t.runId.slice(0, 8)}\``}`);
      }
      if (tasks.length > 8) lines.push(`• … 외 ${tasks.length - 8}개`);
      for (const pr of p.prs.slice(0, 5)) lines.push(`• PR #${pr.number} ${clipText(pr.title, 70)}${pr.draft ? ' (draft)' : ''}`);
      if (p.prsUnavailable) lines.push(`• PR 정보 확인 불가: ${clipText(p.prsUnavailable, 100)}`);
    }
    if (snap.attention.length > 0) lines.push(`\n주의 필요 ${snap.attention.length}건: ${snap.attention.slice(0, 5).map((a) => clipText(a.title, 50)).join(' · ')}`);
    if (lines.length === 0) lines.push('진행 중인 작업이 없습니다.');
    let content = lines.join('\n');
    if (content.length > 1900) content = `${content.slice(0, 1880)}\n…`;
    return { content };
  }

  private stopPrompt(inv: CommandInvocation): BotReply {
    if (inv.channelId !== this.ctx.config.discord.channels.manager) return { content: '`/manager stop` 은 #manager 채널에서 실행하십시오 (확인 버튼이 그 채널에서만 동작합니다).' };
    const token = this.comm.createStopToken(inv.userId, STOP_TTL_MS);
    const row: Row = {
      type: ComponentType.ActionRow,
      components: [
        { type: ComponentType.Button, style: ButtonStyle.Danger, custom_id: `${MANAGER_PREFIX}stop:${token}`, label: '현재 턴 중단' },
        { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: `${MANAGER_PREFIX}keep:${token}`, label: '취소' },
      ],
    };
    return { content: '매니저의 현재 턴을 중단할까요? (대기 중인 메시지는 그대로 실행되고, 사용량 한도 후 자동 재개는 취소됩니다.) 5분 안에 확인하십시오.', components: [row] };
  }

  onComponent(inv: ComponentInvocation): ComponentResult {
    const m = /^mgr:v1:(stop|keep):([a-f0-9]{16})$/.exec(inv.customId);
    return {
      work: async () => {
        if (!m) return { content: '알 수 없는 버튼입니다.' };
        const verdict = this.comm.consumeStopToken(m[2]!);
        if (verdict === 'used') return { content: '이미 처리된 확인 버튼입니다.' };
        if (verdict !== 'ok') return { content: '확인 버튼이 만료되었습니다. `/manager stop` 을 다시 실행하십시오.' };
        if (m[1] === 'keep') return { content: '취소했습니다.' };
        try {
          // The manager id is never taken from the custom id: always the configured manager.
          await this.ctx.http.post(`/workspace/managers/${encodeURIComponent(this.managerId)}/stop`, okSchema, {});
          this.ctx.logger.info('manager turn stopped from discord', { user: inv.userId });
          return { content: '⏹ 매니저의 현재 턴을 중단했습니다.' };
        } catch (err) {
          return { content: `중단하지 못했습니다: ${errorText(err)}` };
        }
      },
    };
  }

  // ---- mirror ---------------------------------------------------------------------------

  private startSeq(): number | undefined {
    const v = this.comm.getKv(`${KV_START_SEQ}:${this.managerId}`);
    return v === undefined ? undefined : Number(v);
  }

  onEvent(ev: { event: string; data: string }): void {
    if (!this.ctx.config.features.managerMirror || ev.event !== 'manager-message') return;
    let frame;
    try {
      frame = managerMessageFrameSchema.safeParse(JSON.parse(ev.data));
    } catch {
      return;
    }
    if (!frame.success || frame.data.managerId !== this.managerId) return;
    const msg = frame.data.message;
    void this.enqueue(async () => {
      const start = this.startSeq();
      // Until the start watermark exists (first connect), nothing is mirrored.
      if (start === undefined || msg.seq <= start) return;
      await this.mirror(msg);
    });
  }

  onConnected(): void {
    if (!this.ctx.config.features.managerMirror) return;
    void this.enqueue(() => this.backfill());
  }

  /** Re-read the last page and post what was missed; the first run only sets the start watermark. */
  async backfill(): Promise<void> {
    const page = await this.lastPage(50);
    const newest = page.reduce((max, m) => Math.max(max, m.seq), 0);
    const startKey = `${KV_START_SEQ}:${this.managerId}`;
    if (this.comm.getKv(startKey) === undefined) {
      // First start: never dump the existing history into #manager.
      this.comm.initKv(startKey, String(newest));
      this.comm.setKv(`${KV_HWM}:${this.managerId}`, String(newest));
      this.ctx.logger.info('manager mirror start watermark set', { seq: newest });
      return;
    }
    const start = Number(this.comm.getKv(startKey));
    const candidates = page
      .filter((m) => m.seq > start && isChat(m))
      .sort((a, b) => a.seq - b.seq)
      .filter((m) => !this.ctx.notifier.has(`mgr:msg:${m.id}`));
    const eligible = candidates.filter((m) => mirrorText(m, this.publicUrl, false) !== undefined);
    const skipped = eligible.length - MIRROR_BACKFILL_MAX;
    if (skipped > 0) this.ctx.logger.warn('manager mirror backfill bounded; older messages skipped', { skipped });
    for (const m of eligible.slice(-MIRROR_BACKFILL_MAX)) await this.mirror(m);
  }

  private async mirror(m: ChatMessage): Promise<void> {
    const key = `mgr:msg:${m.id}`;
    if (this.ctx.notifier.has(key)) return;
    const fromDiscord = m.kind === 'user' && this.comm.matchOutbound(this.managerId, m.id, (m.text ?? '').trim(), ECHO_WINDOW_MS);
    const text = mirrorText(m, this.publicUrl, fromDiscord);
    if (text === undefined) return;
    const r = await this.ctx.notifier.post({ channelId: this.ctx.config.discord.channels.manager, key, text });
    if (r.status === 'sent') {
      const hwmKey = `${KV_HWM}:${this.managerId}`;
      if (Number(this.comm.getKv(hwmKey) ?? 0) < m.seq) this.comm.setKv(hwmKey, String(m.seq));
    }
  }
}

export const managerModule: FeatureModule = {
  name: 'manager',
  commands: [
    {
      name: 'manager',
      description: '기존 Cezar 매니저와 대화합니다 (웹과 같은 세션).',
      options: [
        {
          type: 1,
          name: 'message',
          description: '매니저에게 메시지를 보냅니다.',
          options: [
            { type: 3, name: 'text', description: '보낼 내용 (최대 4000자)', required: true, max_length: 4000 },
            { type: 5, name: 'force', description: '열린 질문 카드가 있어도 보냅니다 (질문들이 이 메시지로 닫힙니다).', required: false },
          ],
        },
        {
          type: 1,
          name: 'history',
          description: '최근 대화를 봅니다.',
          options: [{ type: 4, name: 'count', description: '개수 (1-30, 기본 10)', required: false, min_value: 1, max_value: 30 }],
        },
        { type: 1, name: 'status', description: '매니저 상태와 진행 중인 작업·PR을 봅니다.' },
        { type: 1, name: 'stop', description: '매니저의 현재 턴을 중단합니다 (확인 버튼).' },
      ],
    },
  ],
  help: [
    '`/manager message text:<내용> [force]` — 기존 Cezar 매니저에게 메시지 전달 (열린 질문이 있으면 경고)',
    '`/manager history [count]` · `/manager status` · `/manager stop` — 최근 대화 · 진행 상황 · 현재 턴 중단',
    '#manager 에 매니저 응답과 웹 대화가 미러링됩니다. 일반 채팅 메시지는 지원하지 않습니다 (MessageContent 권한 미사용) — 슬래시 명령을 사용하십시오.',
  ],
  componentPrefixes: [MANAGER_PREFIX],
  componentChannel: 'manager',
  create: (ctx) => new ManagerFeature(ctx),
};
