import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import type { CardView } from '../approvals/view.js';
import { isGithubUrl, shortSha } from '../approvals/service.js';
import { isSafePublicLink } from '../config.js';
import { redact } from '../log.js';
import { approvalCustomId } from './access.js';

const COLORS: Record<CardView['statusTone'], number> = {
  pending: 0xf1c40f,
  working: 0x3498db,
  success: 0x2ecc71,
  danger: 0xe74c3c,
  muted: 0x95a5a6,
};

/** Discord embed limits: description 4096, field value 1024. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

/** Strip mass mentions so manager-written text can never ping @everyone/@here or roles. */
export function neutralize(text: string): string {
  return text.replace(/@(everyone|here)/g, '@​$1').replace(/<@&?\d+>/g, '[mention]');
}

/** Everything free-form that leaves the bot: secrets masked, mentions neutralised, length clipped. */
export function safeText(text: string, max: number): string {
  return clip(neutralize(redact(text)), max);
}

export function renderApprovalMessage(view: CardView, actionId: string) {
  const embed = new EmbedBuilder()
    .setTitle(safeText(`병합 승인 요청 · ${view.title}`, 256))
    .setColor(COLORS[view.statusTone])
    .addFields(
      { name: '상태', value: view.statusLabel, inline: true },
      { name: '프로젝트', value: safeText(`\`${view.projectId}\``, 200), inline: true },
      { name: 'PR', value: isGithubUrl(view.prUrl) ? `[#${view.prNumber}](${view.prUrl})` : `#${view.prNumber}`, inline: true },
      { name: '제안 head', value: view.headSha ? `\`${shortSha(view.headSha)}\`` : '없음', inline: true },
      { name: '병합 방식', value: view.method ? safeText(view.method, 20) : '미지정', inline: true },
    )
    .setFooter({ text: `action ${actionId}` })
    .setTimestamp(new Date(view.proposedAt));
  if (view.reason) embed.setDescription(safeText(view.reason, 2000));
  if (view.note) embed.addFields({ name: '안내', value: safeText(view.note, 1024) });
  if (view.decidedBy && /^\d{17,20}$/.test(view.decidedBy)) embed.addFields({ name: '결정자', value: `<@${view.decidedBy}>`, inline: true });
  if (isSafePublicLink(view.cezarUrl)) embed.addFields({ name: 'Cezar', value: `[웹에서 열기](${view.cezarUrl})`, inline: true });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(approvalCustomId('approve', actionId)).setLabel('승인').setStyle(ButtonStyle.Success).setDisabled(!view.buttonsEnabled),
    new ButtonBuilder().setCustomId(approvalCustomId('reject', actionId)).setLabel('거절').setStyle(ButtonStyle.Danger).setDisabled(!view.buttonsEnabled),
    new ButtonBuilder().setCustomId(approvalCustomId('detail', actionId)).setLabel('상세 보기').setStyle(ButtonStyle.Secondary).setDisabled(false),
  );
  // allowedMentions: none — the card itself never pings anyone.
  return { embeds: [embed], components: [row], allowedMentions: { parse: [] as never[] } };
}
