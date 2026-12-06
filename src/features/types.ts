/**
 * The contract between the Discord layer and a feature module (manager chat,
 * questions, task monitoring, operations …). A module owns its slash commands,
 * its button/modal custom-id prefixes, its SQLite tables and its Cezar routes;
 * the Discord layer owns access control, deferral and sanitising the replies.
 *
 * Access control is NOT a feature concern: before any handler runs, the Discord
 * layer has re-checked the owner, the guild, that the user is not a bot and that
 * the channel is a registered AI Team channel (and, for components/modals, the
 * module's `componentChannel`).
 */
import type { APIActionRowComponent, APIComponentInMessageActionRow, APIEmbed, RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import type { CezarApi, CezarHttp } from '../cezar/client.js';
import type { SseEvent } from '../cezar/events.js';
import type { BotConfig, ChannelKey } from '../config.js';
import type { BotStore } from '../db.js';
import type { Logger } from '../log.js';
import type { Notifier } from '../notify/notifier.js';

export interface FeatureContext {
  config: BotConfig;
  /** The approval-era typed client (health, managers, manager messages, merge-state). */
  cezar: CezarApi;
  /** Generic loopback access to the official `/api/v1` routes, validated by the caller's zod schema. */
  http: CezarHttp;
  store: BotStore;
  notifier: Notifier;
  logger: Logger;
  /** The existing Cezar manager (never created by the bot). */
  managerId: string;
  now: () => Date;
  /** Live process facts for status-type replies. */
  runtime: {
    startedAt: Date;
    eventStreamConnected: () => boolean;
    discordPingMs: () => number;
  };
}

/** A reply to the invoking user. Ephemeral unless `ephemeral: false`. */
export interface BotReply {
  content?: string;
  embeds?: APIEmbed[];
  components?: APIActionRowComponent<APIComponentInMessageActionRow>[];
  ephemeral?: boolean;
}

export interface ModalInput {
  id: string;
  label: string;
  style: 'short' | 'paragraph';
  required: boolean;
  maxLength: number;
  placeholder?: string;
}

export interface ModalSpec {
  customId: string;
  title: string;
  inputs: ModalInput[];
}

export interface Invoker {
  userId: string;
  channelId: string | null;
}

export interface CommandInvocation extends Invoker {
  name: string;
  subcommand: string | null;
  string(name: string): string | null;
  integer(name: string): number | null;
  boolean(name: string): boolean | null;
}

export interface ComponentInvocation extends Invoker {
  customId: string;
  /** Selected values of a select menu; empty for a button. */
  values: string[];
  messageId: string;
  messageChannelId: string;
}

export interface ModalInvocation extends Invoker {
  customId: string;
  fields: Record<string, string>;
}

/**
 * A component either opens a modal (decided synchronously, no I/O: Discord gives
 * 3 s and a modal cannot follow a deferral) or does work behind a deferred
 * ephemeral reply.
 */
export type ComponentResult = { modal: ModalSpec } | { work: () => Promise<BotReply> };

export interface Feature {
  onCommand?(inv: CommandInvocation): Promise<BotReply>;
  onComponent?(inv: ComponentInvocation): ComponentResult;
  onModal?(inv: ModalInvocation): Promise<BotReply>;
  /** Every frame of `GET /api/v1/workspace/events?slim=1` (manager-message, manager-change, run, …). Must not throw. */
  onEvent?(ev: SseEvent): void;
  /** The event stream (re)connected: frames may have been missed, re-read what matters. */
  onConnected?(): void;
  start?(): void;
  stop?(): Promise<void>;
}

export interface FeatureModule {
  name: string;
  /** Guild slash commands this module answers (registered at startup). */
  commands: RESTPostAPIChatInputApplicationCommandsJSONBody[];
  /** Lines for `/help`. */
  help: string[];
  /** Custom-id prefixes (buttons, selects, modals) routed to this module, e.g. `q:v1:`. */
  componentPrefixes: string[];
  /** When set, components and modals of this module are accepted only in this channel. */
  componentChannel?: ChannelKey;
  create(ctx: FeatureContext): Feature;
}
