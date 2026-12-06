import { ApprovalRuntime, resolveManagerId } from './app.js';
import { HttpCezarClient } from './cezar/client.js';
import { ConfigError, loadConfig } from './config.js';
import { BotStore } from './db.js';
import { statusText } from './discord/commands.js';
import { DiscordBot } from './discord/bot.js';
import { createLogger, redact, registerSecret } from './log.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // Variable names and rules only; values are never echoed.
    process.stderr.write(`${err instanceof ConfigError ? err.message : 'configuration failed'}\n`);
    process.exit(78); // EX_CONFIG: systemd will not hot-loop on a bad environment (see RestartPreventExitStatus).
  }
  registerSecret(config.discord.token);
  const logger = createLogger(config.logLevel, { service: 'ai-team-discord-bot' });
  const startedAt = new Date();
  const store = new BotStore(config.dbPath);
  const cezar = new HttpCezarClient({ baseUrl: config.cezar.apiUrl, timeoutMs: config.cezar.timeoutMs, decisionTimeoutMs: config.cezar.decisionTimeoutMs });

  let runtime: ApprovalRuntime | undefined;
  let managerId: string | undefined;
  const bot: DiscordBot = new DiscordBot({
    token: config.discord.token,
    applicationId: config.discord.applicationId,
    policy: {
      guildId: config.discord.guildId,
      ownerId: config.discord.ownerId,
      commandChannelIds: config.discord.channelIds,
      approvalsChannelId: config.discord.approvalsChannelId,
    },
    logger: logger.child({ component: 'discord' }),
    service: () => runtime?.service,
    status: (): Promise<string> =>
      managerId
        ? statusText({
            cezar,
            store,
            managerId,
            eventStreamConnected: () => runtime?.stream.isConnected ?? false,
            lastReconcile: () => runtime?.service.lastReconcile,
            discordPingMs: (): number => bot.pingMs(),
            startedAt,
          })
        : Promise.resolve('Bot이 아직 Cezar 매니저를 확인하는 중입니다 (Cezar API 연결 대기).'),
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    await runtime?.stop().catch(() => undefined);
    await bot.stop().catch(() => undefined);
    store.shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => logger.error('unhandled rejection', { err }));

  await bot.start();

  // Cezar may still be starting after a reboot: wait for it rather than crash-looping.
  let delay = 2_000;
  while (!stopping && !managerId) {
    try {
      managerId = await resolveManagerId(cezar, config.cezar.managerId);
    } catch (err) {
      logger.warn('waiting for cezar manager', { err, retryMs: delay });
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(60_000, delay * 2);
    }
  }
  if (stopping || !managerId) return;
  logger.info('using existing cezar manager', { managerId });
  runtime = new ApprovalRuntime({ config, cezar, store, presenter: bot.presenter(), logger, managerId });
  runtime.start();
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${redact(err instanceof Error ? err.message : String(err))}\n`);
  process.exit(1);
});
