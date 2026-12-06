/**
 * Who may do what. Pure functions over plain ids, re-evaluated on every slash
 * command and every button press — nothing is cached from an earlier check.
 */
export interface Actor {
  userId: string;
  isBot: boolean;
  guildId: string | null;
  channelId: string | null;
}

export interface AccessPolicy {
  guildId: string;
  ownerId: string;
  /** Channels where slash commands are accepted. */
  commandChannelIds: ReadonlySet<string>;
  approvalsChannelId: string;
}

export type AccessResult = { ok: true } | { ok: false; reason: string };

function base(actor: Actor, policy: AccessPolicy): AccessResult {
  if (actor.isBot) return { ok: false, reason: 'Bot 계정의 요청은 처리하지 않습니다.' };
  if (actor.guildId !== policy.guildId) return { ok: false, reason: '등록된 Discord 서버에서만 사용할 수 있습니다.' };
  if (actor.userId !== policy.ownerId) return { ok: false, reason: '등록된 운영자만 사용할 수 있습니다.' };
  return { ok: true };
}

export function canRunCommand(actor: Actor, policy: AccessPolicy): AccessResult {
  const b = base(actor, policy);
  if (!b.ok) return b;
  if (!actor.channelId || !policy.commandChannelIds.has(actor.channelId)) return { ok: false, reason: '등록된 AI Team 채널에서만 사용할 수 있습니다.' };
  return { ok: true };
}

export function canDecide(actor: Actor, policy: AccessPolicy, messageChannelId: string | null): AccessResult {
  const b = base(actor, policy);
  if (!b.ok) return b;
  if (actor.channelId !== policy.approvalsChannelId || messageChannelId !== policy.approvalsChannelId) {
    return { ok: false, reason: '승인 채널의 카드에서만 결정할 수 있습니다.' };
  }
  return { ok: true };
}

/**
 * Buttons, selects and modal submits of feature modules: owner, guild, not a bot,
 * pressed in a registered channel on a message of that same channel, and — when the
 * module pins one — only in its own channel. Re-evaluated on every interaction.
 */
export function canUseComponent(actor: Actor, policy: AccessPolicy, messageChannelId: string | null, requiredChannelId: string | undefined | null): AccessResult {
  const b = base(actor, policy);
  if (!b.ok) return b;
  if (!actor.channelId || !policy.commandChannelIds.has(actor.channelId)) return { ok: false, reason: '등록된 AI Team 채널에서만 사용할 수 있습니다.' };
  if (messageChannelId !== null && messageChannelId !== actor.channelId) return { ok: false, reason: '이 채널의 메시지에서만 사용할 수 있습니다.' };
  if (requiredChannelId === null) return { ok: false, reason: '이 기능의 채널이 설정되지 않았습니다.' };
  if (requiredChannelId !== undefined && actor.channelId !== requiredChannelId) return { ok: false, reason: '이 기능의 전용 채널에서만 사용할 수 있습니다.' };
  return { ok: true };
}

/** Button custom ids: `appr:v1:<op>:<actionId>`. The manager id comes from config, never from the button. */
export type ApprovalOp = 'approve' | 'reject' | 'detail';
const PREFIX = 'appr:v1:';

export function approvalCustomId(op: ApprovalOp, actionId: string): string {
  const id = `${PREFIX}${op}:${actionId}`;
  if (id.length > 100) throw new Error('custom id too long');
  return id;
}

export function parseApprovalCustomId(customId: string): { op: ApprovalOp; actionId: string } | undefined {
  if (!customId.startsWith(PREFIX)) return undefined;
  const rest = customId.slice(PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep === -1) return undefined;
  const op = rest.slice(0, sep);
  const actionId = rest.slice(sep + 1);
  if (op !== 'approve' && op !== 'reject' && op !== 'detail') return undefined;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(actionId)) return undefined;
  return { op, actionId };
}
