import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import type { CardView } from '../approvals/view.js';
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

export function renderApprovalMessage(view: CardView, actionId: string) {
  const embed = new EmbedBuilder()
    .setTitle(clip(`병합 승인 요청 · ${neutralize(view.title)}`, 256))
    .setColor(COLORS[view.statusTone])
    .addFields(
      { name: '상태', value: view.statusLabel, inline: true },
      { name: '프로젝트', value: clip(`\`${view.projectId}\``, 1024), inline: true },
      { name: 'PR', value: view.prUrl ? `[#${view.prNumber}](${view.prUrl})` : `#${view.prNumber}`, inline: true },
      { name: '제안 head', value: view.headSha ? `\`${view.headSha.slice(0, 12)}\`` : '없음', inline: true },
      { name: '병합 방식', value: view.method ?? '기본값', inline: true },
    )
    .setFooter({ text: `action ${actionId}` })
    .setTimestamp(new Date(view.proposedAt));
  if (view.reason) embed.setDescription(clip(neutralize(view.reason), 2000));
  if (view.note) embed.addFields({ name: '안내', value: clip(neutralize(view.note), 1024) });
  if (view.decidedBy) embed.addFields({ name: '결정자', value: `<@${view.decidedBy}>`, inline: true });
  if (view.cezarUrl) embed.addFields({ name: 'Cezar', value: `[웹에서 열기](${view.cezarUrl})`, inline: true });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(approvalCustomId('approve', actionId)).setLabel('승인').setStyle(ButtonStyle.Success).setDisabled(!view.buttonsEnabled),
    new ButtonBuilder().setCustomId(approvalCustomId('reject', actionId)).setLabel('거절').setStyle(ButtonStyle.Danger).setDisabled(!view.buttonsEnabled),
    new ButtonBuilder().setCustomId(approvalCustomId('detail', actionId)).setLabel('상세 보기').setStyle(ButtonStyle.Secondary).setDisabled(false),
  );
  // allowedMentions: none — the card itself never pings anyone.
  return { embeds: [embed], components: [row], allowedMentions: { parse: [] as never[] } };
}
