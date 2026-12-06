import { SlashCommandBuilder } from 'discord.js';
import { CEZAR_CONTRACT_VERSION } from '../cezar/contract.js';
import type { CezarApi } from '../cezar/client.js';
import type { BotStore } from '../db.js';
import type { FeatureModule } from '../features/types.js';

/** The base commands; feature modules add theirs (see `allCommandDefinitions`). Nothing unimplemented is registered. */
export const COMMAND_DEFINITIONS = [
  new SlashCommandBuilder().setName('help').setDescription('AI Team Discord Bot에서 사용할 수 있는 기능 안내').setDMPermission(false),
  new SlashCommandBuilder().setName('status').setDescription('AI Team 전체 상태 (Cezar · 매니저 · 승인 대기)').setDMPermission(false),
  new SlashCommandBuilder().setName('approvals').setDescription('승인 대기 목록 (매니저가 제안한 PR 병합 등)').setDMPermission(false),
].map((c) => c.toJSON());

/** Every command the bot registers: the base pair plus each module's own. */
export function allCommandDefinitions(modules: readonly FeatureModule[]): Array<{ name: string }> {
  return [...COMMAND_DEFINITIONS, ...modules.flatMap((m) => m.commands)];
}

/** The full roadmap; anything no module registers is listed as unsupported, never faked. */
export const ROADMAP_COMMANDS = ['manager', 'approvals', 'questions', 'projects', 'tasks', 'task', 'agents', 'usage', 'server', 'report', 'stop', 'resume'] as const;

export function helpText(modules: readonly FeatureModule[] = []): string {
  const registered = new Set([...COMMAND_DEFINITIONS.map((c) => c.name), ...modules.flatMap((m) => m.commands.map((c) => c.name))]);
  const missing = ROADMAP_COMMANDS.filter((c) => !registered.has(c));
  const featureLines = modules.flatMap((m) => m.help);
  return [
    '**AI Team Discord Bot** — Cezar 공식 API만 사용합니다.',
    '',
    '**사용 가능**',
    '• `/help` — 이 안내',
    '• `/status` — Cezar 연결·버전, 매니저 대기 건수, Bot의 승인 카드 상태',
    '• `/approvals` — 승인 대기 목록과 #approvals 카드 링크',
    '• `#approvals` — 매니저가 제안한 PR 병합(`merge-pr`) 카드를 자동으로 전달합니다. **승인 / 거절 / 상세 보기** 버튼은 운영자만 사용할 수 있습니다.',
    '',
    '**승인 동작**',
    '• 결정 직전에 Cezar 원본 카드(대기 상태·프로젝트·PR 번호·head SHA)와 PR 상태(열림·동일 head·CI·리뷰·충돌)를 다시 확인합니다.',
    '• 승인은 Cezar의 매니저 결정 API로만 전달되며 GitHub에서 직접 병합하지 않습니다.',
    '• Cezar 웹에서 먼저 처리하면 Discord 카드의 버튼이 닫힙니다.',
    ...(featureLines.length > 0 ? ['', '**기능**', ...featureLines] : []),
    ...(missing.length > 0 ? ['', '**준비 중** (Cezar 계약 확인 후 단계별 제공)', missing.map((c) => `\`/${c}\``).join(' ')] : []),
  ].join('\n');
}

export interface StatusInputs {
  cezar: CezarApi;
  store: BotStore;
  managerId: string;
  eventStreamConnected: () => boolean;
  lastReconcile: () => string | undefined;
  discordPingMs: () => number;
  startedAt: Date;
  now?: () => Date;
}

function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}일 ${h}시간` : h ? `${h}시간 ${m}분` : `${m}분`;
}

export async function statusText(i: StatusInputs): Promise<string> {
  const now = i.now?.() ?? new Date();
  const lines: string[] = ['**AI Team 상태**'];
  try {
    const health = await i.cezar.health();
    const match = health.version === CEZAR_CONTRACT_VERSION ? '' : ` ⚠️ Bot 계약 ${CEZAR_CONTRACT_VERSION}과 다름`;
    lines.push(`Cezar: 🟢 연결됨 · v${health.version}${match}`);
  } catch {
    lines.push('Cezar: 🔴 연결 실패 (로컬 API 응답 없음)');
  }
  lines.push(`Cezar 이벤트 스트림: ${i.eventStreamConnected() ? '🟢 수신 중' : '🟠 재연결 대기'}`);
  try {
    const managers = await i.cezar.listManagers();
    const m = managers.find((x) => x.id === i.managerId);
    if (m) lines.push(`매니저: ${m.name} · 승인 대기 ${m.pendingActions ?? '?'}건 · 질문 대기 ${m.pendingQuestions ?? '?'}건`);
    else lines.push('매니저: ⚠️ 설정된 매니저를 찾을 수 없음');
  } catch {
    lines.push('매니저: 조회 실패');
  }
  const c = i.store.countByPhase();
  lines.push(`Discord 승인 카드: 열림 ${c.open} · 처리 중 ${c.claimed} · 종료 ${c.closed}`);
  const last = i.lastReconcile();
  lines.push(`마지막 웹 상태 대조: ${last ? `<t:${Math.floor(Date.parse(last) / 1000)}:R>` : '아직 없음'}`);
  const ping = i.discordPingMs();
  lines.push(`Discord Gateway: ${ping >= 0 ? `${ping}ms` : '측정 전'} · Bot 가동 ${duration(now.getTime() - i.startedAt.getTime())}`);
  return lines.join('\n');
}

export interface ApprovalsListInputs {
  cezar: CezarApi;
  store: BotStore;
  managerId: string;
  guildId: string;
  maxAgeMs: number;
  now?: () => Date;
}

/**
 * Pending approvals, read from Cezar (the source of truth), joined with the Discord
 * card of each. Action types other than `merge-pr` cannot be decided from Discord;
 * they are only counted and sent to the web.
 */
export async function approvalsText(i: ApprovalsListInputs): Promise<string> {
  const now = (i.now?.() ?? new Date()).getTime();
  let page;
  let total: number | undefined;
  try {
    page = await i.cezar.listMessages(i.managerId, { pending: true, limit: 100 });
    total = (await i.cezar.listManagers()).find((m) => m.id === i.managerId)?.pendingActions;
  } catch {
    return '승인 대기 목록을 조회하지 못했습니다 (Cezar API 응답 없음). 잠시 후 다시 시도하십시오.';
  }
  const cards = page.cards.filter((c) => c.status === 'pending').sort((a, b) => a.seq - b.seq);
  const lines: string[] = [`**승인 대기** — PR 병합 ${cards.length}건${page.hasMore ? ' 이상' : ''}`];
  for (const c of cards.slice(0, 15)) {
    const row = i.store.get({ managerId: i.managerId, actionId: c.id });
    const link =
      row?.discordChannelId && row.discordMessageId ? ` · [카드](https://discord.com/channels/${i.guildId}/${row.discordChannelId}/${row.discordMessageId})` : ' · 카드 게시 대기';
    const expired = now - Date.parse(c.at) > i.maxAgeMs ? ' · ⏰ 만료(웹에서 처리)' : '';
    lines.push(`• \`${c.action.projectId}\` #${c.action.number} ${c.action.title ?? ''}${link}${expired}`);
  }
  if (cards.length > 15) lines.push(`… 외 ${cards.length - 15}건`);
  if (cards.length === 0) lines.push('대기 중인 PR 병합 요청이 없습니다.');
  const others = total !== undefined ? total - cards.length : 0;
  if (others > 0) lines.push(`그 밖의 승인 요청 ${others}건(자동화 활성화·작업 추가·커넥터 호출 등)은 Discord에서 결정할 수 없습니다 — Cezar 웹에서 처리하십시오.`);
  return lines.join('\n');
}
