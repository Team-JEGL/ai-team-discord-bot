import { ButtonStyle, ComponentType, type APIEmbed, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import { CezarHttpError, CezarUnreachableError } from '../../cezar/client.js';
import type { BotReply, CommandInvocation, ComponentInvocation, ComponentResult, FeatureContext } from '../types.js';
import { cancelResponseSchema, continueResponseSchema, RUN_STATUSES, runRecordSchema, runsIndexResponseSchema, type RunIndexEntry, type RunRecord } from './contract.js';
import { CONTINUABLE, STOPPABLE, age, clean, dayIn, runTitle, shortId, statusLabel } from './format.js';
import type { ProjectDirectory } from './projects.js';
import { renderRunDetail } from './render.js';
import type { ActionKind, ActionRow, MonitoringStore } from './store.js';

export const MON_PREFIX = 'mon:v1:';
const CONFIRM_TTL_MS = 10 * 60_000;
const MAX_RESUME_TEXT = 1800;

const STATUS_FILTERS = ['active', ...RUN_STATUSES, 'all'] as const;

export const monitoringCommands: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [
  { name: 'projects', description: 'Cezar 프로젝트 목록과 작업 현황', dm_permission: false },
  {
    name: 'tasks',
    dm_permission: false,
    description: '최근 작업 목록 (최근 활동 순)',
    options: [
      { type: 3, name: 'project', description: '프로젝트 ID', required: false, max_length: 100 },
      {
        type: 3,
        name: 'status',
        description: '상태 필터',
        required: false,
        choices: STATUS_FILTERS.map((s) => ({ name: s === 'active' ? 'active (진행 중 전체)' : s, value: s })),
      },
      { type: 4, name: 'limit', description: '최대 개수 (1-25, 기본 10)', required: false, min_value: 1, max_value: 25 },
    ],
  },
  {
    name: 'task',
    dm_permission: false,
    description: '작업 상세',
    options: [{ type: 3, name: 'id', description: '작업 ID 또는 앞 8자리', required: true, min_length: 4, max_length: 64 }],
  },
  {
    name: 'stop',
    dm_permission: false,
    description: '실행 중인 작업 중단 (확인 버튼)',
    options: [{ type: 3, name: 'id', description: '작업 ID 또는 앞 8자리', required: true, min_length: 4, max_length: 64 }],
  },
  {
    name: 'resume',
    dm_permission: false,
    description: '실패/중단/완료된 작업 이어서 실행 (확인 버튼)',
    options: [
      { type: 3, name: 'id', description: '작업 ID 또는 앞 8자리', required: true, min_length: 4, max_length: 64 },
      { type: 3, name: 'message', description: '에이전트에게 전달할 추가 지시 (선택)', required: false, max_length: MAX_RESUME_TEXT },
    ],
  },
];

export const monitoringHelp = [
  '• `/projects` · `/tasks [project] [status] [limit]` · `/task id` — 프로젝트·작업 현황 (작업 ID 앞 8자리 가능)',
  '• `/stop id` · `/resume id [message]` — 확인 버튼 후 중단/재개 (질문 대기 작업은 #questions에서 답변)',
  '• 작업 알림(#tasks/#completed/#errors)은 `BOT_TASK_NOTIFICATIONS=on`일 때만 (기본 off: Cezar Webhook 중복 방지). Cezar 연결 장애는 항상 #errors',
];

function errorText(err: unknown): string {
  if (err instanceof CezarUnreachableError) return 'Cezar에 연결할 수 없습니다. 잠시 후 다시 시도하십시오.';
  if (err instanceof CezarHttpError) return `Cezar 오류 (HTTP ${err.status})${err.serverMessage ? `: ${clean(err.serverMessage, 300)}` : ''}`;
  return '요청을 처리하지 못했습니다.';
}

function reply(content: string, extra: Omit<BotReply, 'content'> = {}): BotReply {
  return { content: content.slice(0, 1900), ...extra };
}

type Resolved = { ok: true; entry: RunIndexEntry } | { ok: false; message: string };

export class MonitoringCommands {
  constructor(
    private readonly ctx: FeatureContext,
    private readonly store: MonitoringStore,
    private readonly projects: ProjectDirectory,
  ) {}

  async onCommand(inv: CommandInvocation): Promise<BotReply> {
    try {
      switch (inv.name) {
        case 'projects':
          return await this.projectsCmd();
        case 'tasks':
          return await this.tasksCmd(inv);
        case 'task':
          return await this.taskCmd(inv.string('id') ?? '');
        case 'stop':
          return await this.prepare('stop', inv.string('id') ?? '', null, inv.userId);
        case 'resume':
          return await this.prepare('resume', inv.string('id') ?? '', inv.string('message'), inv.userId);
        default:
          return reply('지원하지 않는 명령입니다.');
      }
    } catch (err) {
      this.ctx.logger.warn('monitoring command failed', { command: inv.name, err });
      return reply(errorText(err));
    }
  }

  private async index(): Promise<RunIndexEntry[]> {
    return (await this.ctx.http.get('/workspace/runs-index', runsIndexResponseSchema)).runs;
  }

  private async projectsCmd(): Promise<BotReply> {
    const [projects, runs] = await Promise.all([this.projects.list(true), this.index()]);
    const today = dayIn(this.ctx.now(), this.ctx.config.features.dailyReport.timeZone);
    const lines = projects.map((p) => {
      const mine = runs.filter((r) => r.projectId === p.id && !r.archived);
      const n = (s: string) => mine.filter((r) => r.status === s).length;
      const failedToday = mine.filter((r) => r.status === 'failed' && r.finishedAt && dayIn(new Date(r.finishedAt), this.ctx.config.features.dailyReport.timeZone) === today).length;
      const health = p.status && p.status !== 'ok' ? ` ⚠️ ${clean(p.status, 30)}` : '';
      return `**${clean(p.name ?? p.id, 80)}** (\`${clean(p.id, 80)}\`)${health} — 실행 ${n('running')} · 대기열 ${n('queued')} · 응답 대기 ${n('waiting')} · 리뷰 ${n('review')} · 오늘 실패 ${failedToday}`;
    });
    if (lines.length === 0) return reply('등록된 프로젝트가 없습니다.');
    const embed: APIEmbed = { title: `프로젝트 ${projects.length}개`, description: lines.join('\n').slice(0, 4000), footer: { text: '최근 작업 기준 (runs-index, 프로젝트당 최대 200개)' } };
    return { embeds: [embed] };
  }

  private async tasksCmd(inv: CommandInvocation): Promise<BotReply> {
    const project = inv.string('project')?.trim() || undefined;
    const status = inv.string('status') ?? 'all';
    const limit = Math.min(25, Math.max(1, inv.integer('limit') ?? 10));
    let runs = (await this.index()).filter((r) => !r.archived);
    if (project) runs = runs.filter((r) => r.projectId === project);
    if (status === 'active') runs = runs.filter((r) => STOPPABLE.has(r.status));
    else if (status !== 'all') runs = runs.filter((r) => r.status === status);
    const key = (r: RunIndexEntry) => Date.parse(r.lastActivityAt ?? r.finishedAt ?? r.startedAt ?? r.createdAt) || 0;
    runs.sort((a, b) => key(b) - key(a));
    const total = runs.length;
    const now = this.ctx.now();
    const lines = runs.slice(0, limit).map((r) => {
      const runner = this.store.runnerOf(r.id);
      return `${statusLabel(r.status)} **${runTitle(r)}** · ${clean(r.projectId, 60)} · \`${shortId(r.id)}\`${runner ? ` · ${clean(runner, 30)}` : ''} · ${age(r.lastActivityAt ?? r.createdAt, now)}`;
    });
    if (lines.length === 0) return reply('조건에 맞는 작업이 없습니다.');
    return {
      embeds: [
        {
          title: `작업 ${Math.min(limit, total)}/${total}개${project ? ` · ${clean(project, 60)}` : ''}${status !== 'all' ? ` · ${status}` : ''}`,
          description: lines.join('\n').slice(0, 4000),
          footer: { text: '/task id 로 상세 확인 · 에이전트는 알림으로 확인된 경우에만 표시' },
        },
      ],
    };
  }

  /** Full id or a prefix (≥4 hex chars) → the runs-index entry. Input is validated before it reaches a route. */
  async resolve(raw: string): Promise<Resolved> {
    const id = raw.trim().toLowerCase();
    if (!/^[0-9a-f-]{4,64}$/.test(id)) return { ok: false, message: '작업 ID 형식이 아닙니다 (16진수 ID 또는 앞 8자리).' };
    const runs = await this.index();
    const exact = runs.find((r) => r.id === id);
    if (exact) return { ok: true, entry: exact };
    const matches = runs.filter((r) => r.id.startsWith(id));
    if (matches.length === 1) return { ok: true, entry: matches[0]! };
    if (matches.length === 0) return { ok: false, message: `\`${id}\` 작업을 찾을 수 없습니다 (최근 작업 목록 기준).` };
    return { ok: false, message: `여러 작업이 일치합니다. 더 긴 ID를 입력하십시오:\n${matches.slice(0, 5).map((r) => `\`${shortId(r.id)}…\` ${runTitle(r)}`).join('\n')}` };
  }

  private runRoute(projectId: string, runId: string): string {
    return `/p/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`;
  }

  async readRun(projectId: string, runId: string): Promise<RunRecord> {
    return this.ctx.http.get(this.runRoute(projectId, runId), runRecordSchema);
  }

  private async taskCmd(raw: string): Promise<BotReply> {
    const res = await this.resolve(raw);
    if (!res.ok) return reply(res.message);
    const run = await this.readRun(res.entry.projectId, res.entry.id);
    const project = await this.projects.find(res.entry.projectId);
    return { embeds: [renderRunDetail(run, { projectId: res.entry.projectId, project, publicUrl: this.ctx.config.cezar.publicUrl }, this.ctx.now())] };
  }

  /** Refusal text for `kind` on `run`, or undefined when the action is allowed. */
  private refusal(kind: ActionKind, run: RunRecord): string | undefined {
    if (kind === 'stop') {
      if (!STOPPABLE.has(run.status)) return `이 작업은 이미 ${statusLabel(run.status)} 상태라 중단할 수 없습니다.`;
      return undefined;
    }
    if (run.status === 'waiting' && (run.attentionRequest?.questions.length ?? 0) > 0)
      return '이 작업은 질문에 대한 답변을 기다리고 있습니다. #questions 채널에서 답변하십시오.';
    if (!CONTINUABLE.has(run.status)) return `${statusLabel(run.status)} 상태의 작업은 재개할 수 없습니다 (재개 가능: 실패·중단·완료·리뷰 대기).`;
    return undefined;
  }

  private async prepare(kind: ActionKind, raw: string, text: string | null, userId: string): Promise<BotReply> {
    const res = await this.resolve(raw);
    if (!res.ok) return reply(res.message);
    const run = await this.readRun(res.entry.projectId, res.entry.id);
    const refused = this.refusal(kind, run);
    if (refused) {
      this.store.audit({ at: this.ctx.now().toISOString(), userId, action: kind, projectId: res.entry.projectId, runId: run.id, outcome: 'refused', detail: `status=${run.status}` });
      return reply(refused);
    }
    const resumeText = text?.trim() ? text.trim().slice(0, MAX_RESUME_TEXT) : null;
    const action = this.store.createAction({ kind, projectId: res.entry.projectId, runId: run.id, text: resumeText, userId }, this.ctx.now(), CONFIRM_TTL_MS);
    this.store.pruneActions(new Date(this.ctx.now().getTime() - 24 * 3_600_000).toISOString());
    const what = kind === 'stop' ? '중단' : '재개';
    const lines = [
      `**${runTitle(run)}** (\`${shortId(run.id)}\`, ${clean(res.entry.projectId, 60)}) — 현재 ${statusLabel(run.status)}`,
      kind === 'stop' ? '이 작업과 하위(dispatch) 작업이 함께 중단됩니다.' : resumeText ? `추가 지시: ${clean(resumeText, 300)}` : '추가 지시 없이 같은 세션에서 이어서 실행합니다.',
      `${what}하시겠습니까? (10분 안에 확인)`,
    ];
    return {
      content: lines.join('\n'),
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            { type: ComponentType.Button, style: kind === 'stop' ? ButtonStyle.Danger : ButtonStyle.Primary, label: `${what} 확인`, custom_id: `${MON_PREFIX}ok:${action.token}` },
            { type: ComponentType.Button, style: ButtonStyle.Secondary, label: '취소', custom_id: `${MON_PREFIX}no:${action.token}` },
          ],
        },
      ],
    };
  }

  onComponent(inv: ComponentInvocation): ComponentResult {
    const m = /^mon:v1:(ok|no):([A-Za-z0-9_-]{8,40})$/.exec(inv.customId);
    return { work: () => (m ? this.confirm(m[1] as 'ok' | 'no', m[2]!, inv.userId) : Promise.resolve(reply('알 수 없는 버튼입니다.'))) };
  }

  private async confirm(choice: 'ok' | 'no', token: string, userId: string): Promise<BotReply> {
    const a = this.store.getAction(token);
    const at = () => this.ctx.now().toISOString();
    if (!a) return reply('만료되었거나 알 수 없는 요청입니다. 명령을 다시 실행하십시오.');
    if (a.state !== 'pending') return reply(a.state === 'claimed' ? '이미 처리 중입니다.' : `이미 처리된 요청입니다 (${a.state}${a.result ? `: ${clean(a.result, 200)}` : ''}).`);
    if (choice === 'no') {
      if (this.store.transitionAction(token, 'pending', 'cancelled', at())) this.store.audit({ at: at(), userId, action: a.kind, projectId: a.projectId, runId: a.runId, outcome: 'dismissed', detail: null });
      return reply('취소했습니다.');
    }
    if (Date.parse(a.expiresAt) < this.ctx.now().getTime()) {
      this.store.transitionAction(token, 'pending', 'cancelled', at(), 'expired');
      return reply('확인 시간이 지났습니다. 명령을 다시 실행하십시오.');
    }
    if (!this.store.transitionAction(token, 'pending', 'claimed', at())) return reply('이미 처리 중이거나 처리된 요청입니다.');
    return this.execute(a, userId);
  }

  private async execute(a: ActionRow, userId: string): Promise<BotReply> {
    const at = () => this.ctx.now().toISOString();
    const audit = (outcome: string, detail: string | null) => this.store.audit({ at: at(), userId, action: a.kind, projectId: a.projectId, runId: a.runId, outcome, detail });
    let run: RunRecord;
    try {
      // Re-read the authoritative state: the run may have moved since the command.
      run = await this.readRun(a.projectId, a.runId);
    } catch (err) {
      this.store.transitionAction(a.token, 'claimed', 'pending', at());
      audit('error', clean(String(err), 300));
      return reply(`${errorText(err)} 확인 버튼을 다시 누를 수 있습니다.`);
    }
    const refused = this.refusal(a.kind, run);
    if (refused) {
      this.store.transitionAction(a.token, 'claimed', 'refused', at(), `status=${run.status}`);
      audit('refused', `status=${run.status}`);
      return reply(refused);
    }
    try {
      if (a.kind === 'stop') {
        const res = await this.ctx.http.post(`${this.runRoute(a.projectId, a.runId)}/cancel`, cancelResponseSchema, {});
        const result = res.cancelled ? 'cancelled' : 'not-cancelled';
        this.store.transitionAction(a.token, 'claimed', 'done', at(), result);
        audit(result, null);
        return reply(res.cancelled ? `⏹️ **${runTitle(run)}** 작업을 중단했습니다.` : 'Cezar가 중단하지 않았습니다 (이미 종료되었거나 worktree 작업이 진행 중). /task 로 상태를 확인하십시오.');
      }
      const body: { text?: string; idempotencyKey: string } = { idempotencyKey: a.idempotencyKey };
      if (a.text) body.text = a.text;
      await this.ctx.http.post(`${this.runRoute(a.projectId, a.runId)}/continue`, continueResponseSchema, body);
      this.store.transitionAction(a.token, 'claimed', 'done', at(), 'continued');
      audit('continued', a.text ? `text(${a.text.length})` : null);
      return reply(`🔁 **${runTitle(run)}** 작업을 재개했습니다.`);
    } catch (err) {
      if (err instanceof CezarHttpError && err.status >= 400 && err.status < 500) {
        this.store.transitionAction(a.token, 'claimed', 'refused', at(), `http ${err.status}`);
        audit('rejected', clean(`${err.status} ${err.serverMessage ?? ''}`, 300));
        return reply(errorText(err));
      }
      // Unknown outcome: release the claim. A retry is safe — /continue dedups on the stored
      // idempotencyKey, and /cancel is re-checked against the run's status first.
      this.store.transitionAction(a.token, 'claimed', 'pending', at());
      audit('error', clean(String(err), 300));
      return reply(`${errorText(err)} 확인 버튼을 다시 누르면 안전하게 재시도합니다.`);
    }
  }
}
