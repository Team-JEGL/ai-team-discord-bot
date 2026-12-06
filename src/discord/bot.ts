import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  REST,
  Routes,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
} from 'discord.js';
import type { ApprovalPresenter, ApprovalService } from '../approvals/service.js';
import type { Logger } from '../log.js';
import { canDecide, canRunCommand, parseApprovalCustomId, type AccessPolicy, type Actor } from './access.js';
import { COMMAND_DEFINITIONS, helpText } from './commands.js';
import { renderApprovalMessage, safeText } from './render.js';

export interface DiscordBotOptions {
  token: string;
  applicationId: string;
  policy: AccessPolicy;
  logger: Logger;
  /** Resolved once Cezar is reachable; until then interactions answer "starting". */
  service: () => ApprovalService | undefined;
  status: () => Promise<string>;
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
      await rest.put(Routes.applicationGuildCommands(this.o.applicationId, this.o.policy.guildId), { body: COMMAND_DEFINITIONS });
      this.o.logger.info('guild slash commands registered', { count: COMMAND_DEFINITIONS.length });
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

  private actorOf(i: Interaction): Actor {
    return { userId: i.user.id, isBot: i.user.bot, guildId: i.guildId, channelId: i.channelId };
  }

  private async onInteraction(i: Interaction): Promise<void> {
    try {
      if (i.isChatInputCommand()) await this.onCommand(i);
      else if (i.isButton()) await this.onButton(i);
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
        await i.reply({ content: helpText(), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      case 'status': {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        await i.editReply({ content: safeText(await this.o.status(), 1900), allowedMentions: { parse: [] } });
        return;
      }
      default:
        await i.reply({ content: '지원하지 않는 명령입니다.', flags: MessageFlags.Ephemeral });
    }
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
