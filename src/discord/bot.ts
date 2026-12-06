import {
  ActionRowBuilder,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  REST,
  Routes,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { ApprovalPresenter, ApprovalService } from '../approvals/service.js';
import type { ChannelKey } from '../config.js';
import type { BotReply, Feature, FeatureModule, ModalSpec } from '../features/types.js';
import type { Logger } from '../log.js';
import type { DiscordSink, OutboundMessage } from '../notify/notifier.js';
import { canDecide, canRunCommand, canUseComponent, parseApprovalCustomId, type AccessPolicy, type Actor } from './access.js';
import { allCommandDefinitions, helpText } from './commands.js';
import { renderApprovalMessage, safeText } from './render.js';

export interface DiscordBotOptions {
  token: string;
  applicationId: string;
  policy: AccessPolicy;
  logger: Logger;
  /** Resolved once Cezar is reachable; until then interactions answer "starting". */
  service: () => ApprovalService | undefined;
  status: () => Promise<string>;
  /** `/approvals` text; undefined until the Cezar manager is resolved. */
  approvals?: () => Promise<string> | undefined;
  /** Static module list (commands are registered before Cezar is reachable). */
  modules?: readonly FeatureModule[];
  /** Live module instances, available once the Cezar manager is resolved. */
  feature?: (name: string) => Feature | undefined;
  /** Channel id per role, for module-pinned components. */
  channels?: Readonly<Record<ChannelKey, string | undefined>>;
}

/** Discord refuses a reply with nothing in it; sanitise text and never ping anyone. */
export function toInteractionReply(reply: BotReply): {
  content: string;
  embeds: NonNullable<BotReply['embeds']>;
  components: NonNullable<BotReply['components']>;
  allowedMentions: { parse: [] };
} {
  const content = reply.content !== undefined ? safeText(reply.content, 1990) : reply.embeds?.length ? '' : '(내용 없음)';
  return { content, embeds: reply.embeds ?? [], components: reply.components ?? [], allowedMentions: { parse: [] } };
}

export function buildModal(spec: ModalSpec): ModalBuilder {
  const modal = new ModalBuilder().setCustomId(spec.customId).setTitle(safeText(spec.title, 45));
  for (const input of spec.inputs.slice(0, 5)) {
    const field = new TextInputBuilder()
      .setCustomId(input.id)
      .setLabel(safeText(input.label, 45))
      .setStyle(input.style === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(input.required)
      .setMaxLength(Math.min(4000, Math.max(1, input.maxLength)));
    if (input.placeholder) field.setPlaceholder(safeText(input.placeholder, 100));
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field));
  }
  return modal;
}

/** Gateway-only client: Guilds intent, no message content, no privileged intents. */
export class DiscordBot {
  readonly client: Client;

  constructor(private readonly o: DiscordBotOptions) {
    this.client = new Client({ intents: [GatewayIntentBits.Guilds] });
    this.client.once(Events.ClientReady, (c) => {
      o.logger.info('discord gateway ready', { user: c.user.id });
      void this.registerCommands();
    });
    this.client.on(Events.InteractionCreate, (i) => void this.onInteraction(i));
    this.client.on(Events.ShardDisconnect, (_e, shard) => o.logger.warn('discord shard disconnected', { shard }));
    this.client.on(Events.ShardResume, (shard) => o.logger.info('discord shard resumed', { shard }));
    this.client.on(Events.Error, (err) => o.logger.error('discord client error', { err }));
  }

  async start(): Promise<void> {
    await this.client.login(this.o.token);
  }

  async stop(): Promise<void> {
    await this.client.destroy();
  }

  pingMs(): number {
    return this.client.ws.ping;
  }

  private async registerCommands(): Promise<void> {
    try {
      const rest = new REST({ version: '10' }).setToken(this.o.token);
      const body = allCommandDefinitions(this.o.modules ?? []);
      await rest.put(Routes.applicationGuildCommands(this.o.applicationId, this.o.policy.guildId), { body });
      this.o.logger.info('guild slash commands registered', { count: body.length });
    } catch (err) {
      this.o.logger.error('registering slash commands failed', { err });
    }
  }

  /** The presenter the approval service draws through. */
  presenter(): ApprovalPresenter {
    const channelId = this.o.policy.approvalsChannelId;
    const fetchChannel = async () => {
      const ch = await this.client.channels.fetch(channelId);
      if (!ch || ch.type !== ChannelType.GuildText || ch.guildId !== this.o.policy.guildId) throw new Error('approvals channel is not a text channel in the configured guild');
      return ch;
    };
    return {
      post: async (view, key) => {
        const ch = await fetchChannel();
        const msg = await ch.send(renderApprovalMessage(view, key.actionId));
        return { channelId: ch.id, messageId: msg.id };
      },
      update: async (view, key, at) => {
        if (at.channelId !== channelId) throw new Error('refusing to edit a card outside the approvals channel');
        const ch = await fetchChannel();
        const msg = await ch.messages.fetch(at.messageId);
        await msg.edit(renderApprovalMessage(view, key.actionId));
      },
    };
  }

  /** Bot-initiated posts into any configured AI Team channel of the configured guild. */
  sink(): DiscordSink {
    const fetchChannel = async (channelId: string) => {
      if (!this.o.policy.commandChannelIds.has(channelId)) throw new Error('refusing to write outside the configured AI Team channels');
      const ch = await this.client.channels.fetch(channelId);
      if (!ch || ch.type !== ChannelType.GuildText || ch.guildId !== this.o.policy.guildId) throw new Error('channel is not a text channel in the configured guild');
      return ch;
    };
    const payload = (m: OutboundMessage) => ({
      ...(m.content !== undefined ? { content: m.content } : {}),
      embeds: m.embeds ?? [],
      components: m.components ?? [],
      allowedMentions: { parse: [] as never[] },
    });
    return {
      send: async (channelId, message, nonce) => {
        const ch = await fetchChannel(channelId);
        return (await ch.send({ ...payload(message), ...(nonce === undefined ? {} : { nonce, enforceNonce: true }) })).id;
      },
      edit: async (channelId, messageId, message) => {
        const ch = await fetchChannel(channelId);
        const msg = await ch.messages.fetch(messageId);
        await msg.edit(payload(message));
      },
    };
  }

  private moduleFor(customId: string): FeatureModule | undefined {
    return (this.o.modules ?? []).find((m) => m.componentPrefixes.some((p) => customId.startsWith(p)));
  }

  private requiredChannel(m: FeatureModule): string | undefined | null {
    if (!m.componentChannel) return undefined;
    return this.o.channels?.[m.componentChannel] ?? null;
  }

  private actorOf(i: Interaction | MessageComponentInteraction): Actor {
    return { userId: i.user.id, isBot: i.user.bot, guildId: i.guildId, channelId: i.channelId };
  }

  private async onInteraction(i: Interaction): Promise<void> {
    try {
      if (i.isChatInputCommand()) await this.onCommand(i);
      else if (i.isButton() && parseApprovalCustomId(i.customId)) await this.onButton(i);
      else if (i.isMessageComponent()) await this.onComponent(i);
      else if (i.isModalSubmit()) await this.onModal(i);
    } catch (err) {
      this.o.logger.error('interaction failed', { err });
      if (i.isRepliable()) {
        const content = '요청을 처리하지 못했습니다. 로그를 확인하십시오.';
        await (i.deferred || i.replied ? i.editReply({ content }) : i.reply({ content, flags: MessageFlags.Ephemeral })).catch(() => undefined);
      }
    }
  }

  private async onCommand(i: ChatInputCommandInteraction): Promise<void> {
    const access = canRunCommand(this.actorOf(i), this.o.policy);
    if (!access.ok) {
      this.o.logger.warn('command refused', { command: i.commandName, user: i.user.id, reason: access.reason });
      await i.reply({ content: access.reason, flags: MessageFlags.Ephemeral });
      return;
    }
    this.o.logger.info('command', { command: i.commandName, user: i.user.id });
    switch (i.commandName) {
      case 'help':
        await i.reply({ content: safeText(helpText(this.o.modules ?? []), 1990), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      case 'status': {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        await i.editReply({ content: safeText(await this.o.status(), 1900), allowedMentions: { parse: [] } });
        return;
      }
      case 'approvals': {
        const text = this.o.approvals?.();
        if (!text) {
          await i.reply({ content: 'Bot이 아직 Cezar와 연결 중입니다. 잠시 후 다시 시도하십시오.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        await i.editReply({ content: safeText(await text, 1990), allowedMentions: { parse: [] } });
        return;
      }
      default: {
        const m = (this.o.modules ?? []).find((x) => x.commands.some((c) => c.name === i.commandName));
        if (!m) {
          await i.reply({ content: '지원하지 않는 명령입니다.', flags: MessageFlags.Ephemeral });
          return;
        }
        const feature = this.o.feature?.(m.name);
        if (!feature?.onCommand) {
          await i.reply({ content: 'Bot이 아직 Cezar와 연결 중입니다. 잠시 후 다시 시도하십시오.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        let sub: string | null = null;
        try {
          sub = i.options.getSubcommand(false);
        } catch {
          sub = null;
        }
        const reply = await feature.onCommand({
          name: i.commandName,
          subcommand: sub,
          userId: i.user.id,
          channelId: i.channelId,
          string: (n) => i.options.getString(n),
          integer: (n) => i.options.getInteger(n),
          boolean: (n) => i.options.getBoolean(n),
        });
        await this.answer(i, reply);
      }
    }
  }

  /** Deferred replies are ephemeral; a reply asking for `ephemeral: false` is posted as a follow-up in the channel. */
  private async answer(i: ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction, reply: BotReply): Promise<void> {
    const body = toInteractionReply(reply);
    if (reply.ephemeral === false) {
      await i.editReply({ content: '완료되었습니다.', allowedMentions: { parse: [] } });
      await i.followUp(body);
      return;
    }
    await i.editReply(body);
  }

  private async onComponent(i: MessageComponentInteraction): Promise<void> {
    const m = this.moduleFor(i.customId);
    if (!m) return;
    const access = canUseComponent(this.actorOf(i), this.o.policy, i.message.channelId, this.requiredChannel(m));
    if (!access.ok) {
      this.o.logger.warn('component refused', { module: m.name, user: i.user.id, reason: access.reason });
      await i.reply({ content: access.reason, flags: MessageFlags.Ephemeral });
      return;
    }
    const feature = this.o.feature?.(m.name);
    if (!feature?.onComponent) {
      await i.reply({ content: 'Bot이 아직 Cezar와 연결 중입니다. 잠시 후 다시 시도하십시오.', flags: MessageFlags.Ephemeral });
      return;
    }
    const result = feature.onComponent({
      customId: i.customId,
      values: i.isAnySelectMenu() ? [...i.values] : [],
      userId: i.user.id,
      channelId: i.channelId,
      messageId: i.message.id,
      messageChannelId: i.message.channelId,
    });
    if ('modal' in result) {
      await i.showModal(buildModal(result.modal));
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await this.answer(i, await result.work());
  }

  private async onModal(i: ModalSubmitInteraction): Promise<void> {
    const m = this.moduleFor(i.customId);
    if (!m) return;
    const access = canUseComponent(this.actorOf(i), this.o.policy, i.message?.channelId ?? null, this.requiredChannel(m));
    if (!access.ok) {
      this.o.logger.warn('modal refused', { module: m.name, user: i.user.id, reason: access.reason });
      await i.reply({ content: access.reason, flags: MessageFlags.Ephemeral });
      return;
    }
    const feature = this.o.feature?.(m.name);
    if (!feature?.onModal) {
      await i.reply({ content: 'Bot이 아직 Cezar와 연결 중입니다. 잠시 후 다시 시도하십시오.', flags: MessageFlags.Ephemeral });
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const fields: Record<string, string> = {};
    for (const [id, field] of i.fields.fields) if ('value' in field && typeof field.value === 'string') fields[id] = field.value;
    await this.answer(i, await feature.onModal({ customId: i.customId, fields, userId: i.user.id, channelId: i.channelId }));
  }

  private async onButton(i: ButtonInteraction): Promise<void> {
    const parsed = parseApprovalCustomId(i.customId);
    if (!parsed) return;
    const access = canDecide(this.actorOf(i), this.o.policy, i.message.channelId);
    if (!access.ok) {
      this.o.logger.warn('approval button refused', { op: parsed.op, user: i.user.id, reason: access.reason });
      await i.reply({ content: access.reason, flags: MessageFlags.Ephemeral });
      return;
    }
    const service = this.o.service();
    if (!service) {
      await i.reply({ content: 'Bot이 아직 Cezar와 연결 중입니다. 잠시 후 다시 시도하십시오.', flags: MessageFlags.Ephemeral });
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (parsed.op === 'detail') {
      await i.editReply({ content: safeText(await service.detail(parsed.actionId), 1900), allowedMentions: { parse: [] } });
      return;
    }
    this.o.logger.info('approval decision requested', { op: parsed.op, actionId: parsed.actionId, user: i.user.id });
    const outcome = await service.decide(parsed.actionId, parsed.op, i.user.id);
    this.o.logger.info('approval decision outcome', { op: parsed.op, actionId: parsed.actionId, kind: outcome.kind });
    await i.editReply({ content: safeText(outcome.message, 1900), allowedMentions: { parse: [] } });
  }
}
