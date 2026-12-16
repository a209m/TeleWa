import http from 'node:http';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import { createBridge } from './bridge.js';
import { connectDb } from './db.js';
import { createMediaUploader } from './media.js';
import { createTgBot } from './tgBot.js';
import { createWaManager } from './waManager.js';

/**
 * Create minimal HTTP server returning 200 "OK" for Render keep-alive pings.
 */
export function createKeepAliveServer() {
  return http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
  });
}

/**
 * Validate required runtime environment variables.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadConfig(env = process.env) {
  const mongoUri = env.MONGO_URI?.trim();
  const botToken = env.BOT_TOKEN?.trim();
  const adminId = Number(env.ADMIN_ID);
  const port = Number(env.PORT || env.SERVER_PORT) || 3000;

  if (!mongoUri) throw new Error('Missing MONGO_URI');
  if (!botToken) throw new Error('Missing BOT_TOKEN');
  if (!Number.isSafeInteger(adminId) || adminId <= 0) {
    throw new Error('Invalid ADMIN_ID (must be a positive Telegram numeric user ID)');
  }

  return { mongoUri, botToken, adminId, port };
}

async function main() {
  try {
    process.loadEnvFile?.();
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
  const config = loadConfig();

  const server = createKeepAliveServer();
  await new Promise((resolve) => server.listen(config.port, resolve));
  logger.info({ port: config.port }, 'Keep-alive HTTP server listening');

  const db = await connectDb(config.mongoUri);
  logger.info('Connected to MongoDB');

  let bridge;
  let tgBot;

  const waManager = createWaManager({
    db,
    logger,
    onMessage: (phone, sock, msg) => bridge.handleIncomingMessage(phone, sock, msg),
    onContactsUpdate: (phone, contacts) => bridge.upsertContacts(phone, contacts),
    onAdminNotify: (phone, event) => tgBot.notifyAdmin(phone, event),
  });

  tgBot = createTgBot({
    token: config.botToken,
    adminId: config.adminId,
    db,
    waManager,
    bridge: {
      setGroupCache: (phone, chatId) => bridge.setGroupCache(phone, chatId),
      clearAccountCache: (phone) => bridge.clearAccountCache(phone),
    },
    logger,
  });

  const mediaUploader = createMediaUploader({ bot: tgBot.bot });
  bridge = createBridge({ db, bot: tgBot.bot, mediaUploader, logger });

  tgBot
    .registerCommands()
    .catch((err) => logger.warn({ err }, 'Failed registering bot commands'));
  tgBot.bot
    .start({ drop_pending_updates: true })
    .catch((err) => logger.error({ err }, 'Telegram polling stopped with error'));

  await waManager.restoreAll();
  logger.info('TeleWa bridge started');

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    const forceExit = setTimeout(() => process.exit(0), 10_000);
    forceExit.unref();

    waManager.shutdownAll();
    await Promise.allSettled([
      tgBot.bot.stop(),
      new Promise((resolve) => server.close(resolve)),
      db.close(),
    ]);
    process.exit(0);
  }

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => {
    logger.error({ err }, 'Unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}
