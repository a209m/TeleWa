import { autoRetry } from '@grammyjs/auto-retry';
import { Bot, InlineKeyboard } from 'grammy';
import { escapeHtml, formatPairingCode, sanitizePhone } from './utils.js';

const STATUS_BADGE = {
  connected: '🟢 Connected',
  reconnecting: '🟡 Reconnecting',
  pairing: '🔵 Pairing',
  connecting: '🟡 Connecting',
  logged_out: '🔴 Logged Out',
  disconnected: '⚪ Disconnected',
};

/**
 * Create Telegram admin control bot locked strictly to ADMIN_ID.
 */
export function createTgBot({
  token,
  bot: providedBot,
  adminId,
  db,
  waManager,
  bridge,
  logger,
}) {
  const bot = providedBot ?? new Bot(token);

  if (!providedBot) {
    bot.api.config.use(autoRetry({ maxRetryAttempts: 5, maxDelaySeconds: 60 }));
  }

  bot.catch((err) => {
    logger?.error(
      { err: err.error || err, updateId: err.ctx?.update?.update_id },
      'Telegram bot middleware error',
    );
  });

  // Security wall: silently drop every update not originating from ADMIN_ID.
  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== adminId) return;
    await next();
  });

  bot.command(['start', 'help'], async (ctx) => {
    await ctx.reply(
      '<b>TeleWa Media Bridge</b>\n' +
        '/add &lt;phone&gt; — Pair WhatsApp via 8-digit code\n' +
        '/setgroup &lt;phone&gt; &lt;chat_id&gt; — Bind forum supergroup\n' +
        '/accounts — Manage connected accounts',
      { parse_mode: 'HTML' },
    );
  });

  bot.command('add', async (ctx) => {
    const phone = sanitizePhone(ctx.match);
    if (!phone) {
      await ctx.reply('Usage: /add <phone_number> (e.g. /add 201012345678)');
      return;
    }
    await ctx.reply(`Requesting pairing code for +${phone}...`);
    await waManager.startSession(phone, { pairingMode: true });
  });

  bot.command('setgroup', async (ctx) => {
    const parts = String(ctx.match ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const phone = sanitizePhone(parts[0]);
    const chatId = Number(parts[1]);

    if (!phone || !parts[1] || !Number.isSafeInteger(chatId) || chatId >= 0) {
      await ctx.reply('Usage: /setgroup <phone_number> <supergroup_chat_id>');
      return;
    }

    const account = await db.accounts.findOne({ _id: phone });
    if (!account) {
      await ctx.reply(`Account +${phone} not found. Run /add ${phone} first.`);
      return;
    }

    let chat;
    try {
      chat = await bot.api.getChat(chatId);
    } catch (err) {
      await ctx.reply(`Cannot inspect chat ${chatId}: ${err?.description || err?.message}`);
      return;
    }

    if (chat.type !== 'supergroup' || !chat.is_forum) {
      await ctx.reply(
        'Group must be a Telegram Supergroup with Forum Topics enabled.',
      );
      return;
    }

    const botId = bot.botInfo?.id ?? (await bot.api.getMe()).id;
    const member = await bot.api.getChatMember(chatId, botId);
    const canManage =
      member.status === 'creator' ||
      (member.status === 'administrator' && member.can_manage_topics === true);

    if (!canManage) {
      await ctx.reply(
        'Bot must be an Administrator in that group with "Manage Topics" permission.',
      );
      return;
    }

    await db.accounts.updateOne(
      { _id: phone },
      { $set: { tgGroupChatId: chatId, updatedAt: new Date() } },
    );
    bridge.setGroupCache(phone, chatId);

    await ctx.reply(
      `Bound +${phone} -> <b>${escapeHtml(chat.title || String(chatId))}</b> (<code>${chatId}</code>)`,
      { parse_mode: 'HTML' },
    );
  });

  bot.command('accounts', async (ctx) => {
    const accounts = await waManager.listStatuses();
    if (!accounts.length) {
      await ctx.reply('No WhatsApp accounts registered. Use /add <phone_number>.');
      return;
    }

    const lines = [];
    const keyboard = new InlineKeyboard();
    for (const acc of accounts) {
      const badge = STATUS_BADGE[acc.liveStatus] || acc.liveStatus;
      const groupInfo = acc.tgGroupChatId
        ? `<code>${acc.tgGroupChatId}</code>`
        : '<i>no group</i>';
      lines.push(`• <code>+${acc.phone}</code> — ${badge} (${groupInfo})`);
      keyboard
        .text(`Re-link +${acc.phone}`, `relink:${acc.phone}`)
        .text(`Delete +${acc.phone}`, `del:${acc.phone}`)
        .row();
    }

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
  });

  function replyCallback(ctx, text, extra = {}) {
    if (ctx.chat?.id) {
      return ctx.reply(text, extra);
    }
    return bot.api.sendMessage(adminId, text, extra);
  }

  bot.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const data = ctx.callbackQuery.data;

    if (data === 'cancel_del') {
      await replyCallback(ctx, 'Deletion cancelled.');
      return;
    }

    const [action, rawPhone] = data.split(':');
    const phone = sanitizePhone(rawPhone);
    if (!phone) return;

    if (action === 'relink') {
      await replyCallback(ctx, `Generating new pairing code for +${phone}...`);
      await waManager.startSession(phone, { pairingMode: true });
      return;
    }

    if (action === 'del') {
      const confirmKb = new InlineKeyboard()
        .text(`Confirm Delete +${phone}`, `confirm_del:${phone}`)
        .text('Cancel', 'cancel_del');
      await replyCallback(
        ctx,
        `Delete session +${phone}? This removes WhatsApp auth and topic mappings from MongoDB.`,
        { reply_markup: confirmKb },
      );
      return;
    }

    if (action === 'confirm_del') {
      await waManager.deleteSession(phone);
      bridge.clearAccountCache(phone);
      await replyCallback(ctx, `Deleted +${phone} and wiped MongoDB session/topics.`);
    }
  });

  function notifyAdmin(phone, event) {
    let text;
    let reply_markup;

    switch (event.type) {
      case 'pairing_code':
        text =
          `<b>WhatsApp Pairing Code (+${phone})</b>\n` +
          `Code: <code>${escapeHtml(formatPairingCode(event.code))}</code>\n` +
          `Open WhatsApp → Linked Devices → Link with phone number (expires in 2m).`;
        break;
      case 'linked':
        text = `✅ WhatsApp <code>+${phone}</code> linked and active.`;
        break;
      case 'pairing_timeout':
        text = `⏱ Pairing timed out for <code>+${phone}</code>. Run /add ${phone} to retry.`;
        break;
      case 'pairing_error':
        text = `❌ Pairing failed for <code>+${phone}</code>: ${escapeHtml(event.error)}`;
        break;
      case 'logged_out':
        text = `🔴 <code>+${phone}</code> logged out (code ${event.statusCode}). Re-link required.`;
        reply_markup = new InlineKeyboard().text(`Re-link +${phone}`, `relink:${phone}`);
        break;
      case 'replaced':
        text = `⚠️ <code>+${phone}</code> session replaced elsewhere (440). Reconnect paused to avoid ban.`;
        break;
      case 'bad_session':
        text = `⚠️ <code>+${phone}</code> bad session (${event.statusCode}). Re-link required.`;
        reply_markup = new InlineKeyboard().text(`Re-link +${phone}`, `relink:${phone}`);
        break;
      default:
        return;
    }

    bot.api
      .sendMessage(adminId, text, {
        parse_mode: 'HTML',
        ...(reply_markup ? { reply_markup } : {}),
      })
      .catch((err) => logger?.error({ err, phone }, 'Failed notifying admin'));
  }

  return { bot, notifyAdmin };
}
