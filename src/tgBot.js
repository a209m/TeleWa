import { autoRetry } from '@grammyjs/auto-retry';
import { Bot, InlineKeyboard } from 'grammy';
import { escapeHtml, formatPairingCode, sanitizePhone } from './utils.js';

const STATUS_BADGE = {
  connected: '✅ Connected',
  reconnecting: '🔄 Reconnecting...',
  pairing: '🔑 Waiting for code...',
  connecting: '⏳ Connecting...',
  logged_out: '🔴 Needs Re-link',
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
  let pendingInput = null;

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

  function replyTarget(ctx, text, extra = {}) {
    if (ctx.chat?.id) {
      return ctx.reply(text, extra);
    }
    return bot.api.sendMessage(adminId, text, extra);
  }

  function sendMainMenu(ctx) {
    const keyboard = new InlineKeyboard()
      .text('➕ Add WhatsApp Account', 'menu:add')
      .row()
      .text('🔗 Connect Backup Group', 'menu:link')
      .row()
      .text('📱 My Accounts', 'menu:accounts')
      .text('❓ Setup Guide', 'menu:help');

    return replyTarget(
      ctx,
      '<b>TeleWa Media Backup</b>\n' +
        'Save WhatsApp photos, videos, voice notes, stickers &amp; files straight into Telegram.\n\n' +
        '<b>Quick Setup (2 Steps):</b>\n' +
        '1. Tap <b>Add WhatsApp Account</b> to pair your phone.\n' +
        '2. Create a Telegram group with <b>Topics</b> ON, add this bot as Admin, and send <code>/link</code> inside it.',
      { parse_mode: 'HTML', reply_markup: keyboard },
    );
  }

  function sendHelpGuide(ctx) {
    return replyTarget(
      ctx,
      '<b>How to Set Up TeleWa</b>\n\n' +
        '<b>Step 1 — Pair WhatsApp</b>\n' +
        '• Tap <b>Add WhatsApp Account</b> (or send <code>/add</code>) and type your phone number with country code.\n' +
        '• On WhatsApp: <b>Linked Devices → Link a Device → Link with phone number instead</b>, then enter the 8-digit code.\n\n' +
        '<b>Step 2 — Connect Backup Group</b>\n' +
        '• Create a Telegram group → tap title → <b>Edit (pencil)</b> → turn <b>Topics</b> ON.\n' +
        '• Under <b>Administrators</b>, add this bot and turn ON <b>Manage Topics</b>.\n' +
        '• Send <code>/link</code> inside that group.\n\n' +
        '<b>Good to know</b>\n' +
        '• Media-only: plain text messages are skipped; photos, videos, voice notes, stickers &amp; documents (&le;50 MB) are saved.\n' +
        '• Manage accounts anytime with <code>/accounts</code>.',
      {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().text('🏠 Main Menu', 'menu:home'),
      },
    );
  }

  function promptForPhone(ctx) {
    pendingInput = { type: 'add_phone' };
    return replyTarget(
      ctx,
      '📱 <b>Send your WhatsApp phone number</b>\n' +
        'Include your country code (for example: <code>201012345678</code> or <code>+20 101 234 5678</code>).',
      {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().text('❌ Cancel', 'menu:cancel'),
      },
    );
  }

  function sendLinkGuide(ctx) {
    return replyTarget(
      ctx,
      '🔗 <b>How to Connect a Backup Group</b>\n\n' +
        '1. Create a new Telegram group (or open an existing one).\n' +
        '2. Tap group title → <b>Edit (pencil)</b> → turn <b>Topics</b> ON → <b>Save</b>.\n' +
        '3. Tap <b>Administrators</b> → add this bot and enable <b>Manage Topics</b>.\n' +
        '4. Open the group chat and send <code>/link</code> inside it.\n\n' +
        '<i>No need to hunt for chat IDs — TeleWa detects the group automatically.</i>',
      {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().text('🏠 Main Menu', 'menu:home'),
      },
    );
  }

  async function startPairing(ctx, phone) {
    await replyTarget(
      ctx,
      `🔑 Requesting 8-digit pairing code for <code>+${phone}</code>...`,
      { parse_mode: 'HTML' },
    );
    await waManager.startSession(phone, { pairingMode: true });
  }

  async function sendAccountsList(ctx) {
    const accounts = await waManager.listStatuses();
    if (!accounts.length) {
      const keyboard = new InlineKeyboard()
        .text('➕ Add WhatsApp Account', 'menu:add')
        .row()
        .text('🏠 Main Menu', 'menu:home');
      await replyTarget(
        ctx,
        'No WhatsApp accounts linked yet.\nTap below to add your first account!',
        { reply_markup: keyboard },
      );
      return;
    }

    const lines = ['<b>Your WhatsApp Accounts</b>\n'];
    const keyboard = new InlineKeyboard();
    for (const acc of accounts) {
      const badge = STATUS_BADGE[acc.liveStatus] || acc.liveStatus;
      const groupInfo = acc.tgGroupChatId
        ? `✅ Linked (<code>${acc.tgGroupChatId}</code>)`
        : '⚠️ <i>Not connected yet</i>';
      lines.push(`• <code>+${acc.phone}</code> — ${badge}\n  Backup group: ${groupInfo}`);
      keyboard
        .text(`🔄 Re-link +${acc.phone}`, `relink:${acc.phone}`)
        .text(`🗑 Remove +${acc.phone}`, `del:${acc.phone}`)
        .row();
    }
    keyboard
      .text('➕ Add Account', 'menu:add')
      .text('🔗 Link Group', 'menu:link')
      .text('🔄 Refresh', 'menu:accounts');

    await replyTarget(ctx, lines.join('\n'), {
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
  }

  async function bindGroupToAccount({ ctx, phone, chatId }) {
    const account = await db.accounts.findOne({ _id: phone });
    if (!account) {
      await replyTarget(
        ctx,
        `Account +${phone} was not found. Tap Add WhatsApp Account first.`,
      );
      return;
    }

    let chat;
    try {
      chat = await bot.api.getChat(chatId);
    } catch (err) {
      await replyTarget(
        ctx,
        `Cannot inspect chat ${chatId}: ${err?.description || err?.message}\n` +
          'Make sure this bot is added to the group first.',
      );
      return;
    }

    if (chat.type !== 'supergroup' || !chat.is_forum) {
      await replyTarget(
        ctx,
        'Group must be a Telegram Supergroup with Forum Topics enabled.\n\n' +
          '<b>How to turn Topics ON:</b>\n' +
          '1. Tap group title → <b>Edit (pencil)</b>.\n' +
          '2. Turn <b>Topics</b> ON → tap <b>Save</b>.\n' +
          '3. Send <code>/link</code> in the group again.',
        { parse_mode: 'HTML' },
      );
      return;
    }

    const botId = bot.botInfo?.id ?? (await bot.api.getMe()).id;
    const member = await bot.api.getChatMember(chatId, botId);
    const canManage =
      member.status === 'creator' ||
      (member.status === 'administrator' && member.can_manage_topics === true);

    if (!canManage) {
      await replyTarget(
        ctx,
        'Bot must be an Administrator in that group with "Manage Topics" permission.\n\n' +
          '<b>How to fix:</b>\n' +
          '1. Tap group title → <b>Edit (pencil)</b> → <b>Administrators</b>.\n' +
          '2. Select this bot and turn ON <b>Manage Topics</b>.\n' +
          '3. Send <code>/link</code> in the group again.',
        { parse_mode: 'HTML' },
      );
      return;
    }

    await db.accounts.updateOne(
      { _id: phone },
      { $set: { tgGroupChatId: chatId, updatedAt: new Date() } },
    );
    bridge.setGroupCache(phone, chatId);

    await replyTarget(
      ctx,
      `✅ <b>Backup group connected!</b>\n` +
        `WhatsApp: <code>+${phone}</code>\n` +
        `Group: <b>${escapeHtml(chat.title || String(chatId))}</b> (<code>${chatId}</code>)\n\n` +
        `All photos, videos, voice notes, stickers &amp; files from +${phone} will now save here automatically.`,
      { parse_mode: 'HTML' },
    );
  }

  bot.command('start', async (ctx) => {
    pendingInput = null;
    await sendMainMenu(ctx);
  });

  bot.command('help', async (ctx) => {
    await sendHelpGuide(ctx);
  });

  bot.command('cancel', async (ctx) => {
    pendingInput = null;
    await ctx.reply('Cancelled.', {
      reply_markup: new InlineKeyboard().text('🏠 Main Menu', 'menu:home'),
    });
  });

  bot.command('add', async (ctx) => {
    const raw = String(ctx.match ?? '').trim();
    if (!raw) {
      await promptForPhone(ctx);
      return;
    }
    const phone = sanitizePhone(raw);
    if (!phone) {
      await ctx.reply(
        'Please send a valid phone number with country code (7–15 digits, e.g. <code>/add 201012345678</code>).',
        { parse_mode: 'HTML' },
      );
      return;
    }
    pendingInput = null;
    await startPairing(ctx, phone);
  });

  bot.command('link', async (ctx) => {
    if (ctx.chat?.type !== 'group' && ctx.chat?.type !== 'supergroup') {
      await sendLinkGuide(ctx);
      return;
    }

    const raw = String(ctx.match ?? '').trim();
    if (raw) {
      const phone = sanitizePhone(raw);
      if (!phone) {
        await ctx.reply(
          'Usage: send <code>/link</code> inside your backup group (or <code>/link 201012345678</code>).',
          { parse_mode: 'HTML' },
        );
        return;
      }
      await bindGroupToAccount({ ctx, phone, chatId: ctx.chat.id });
      return;
    }

    const accounts = await waManager.listStatuses();
    if (!accounts.length) {
      await ctx.reply(
        'No WhatsApp accounts linked yet.\nOpen a private chat with me and tap <b>Add WhatsApp Account</b> first.',
        { parse_mode: 'HTML' },
      );
      return;
    }

    if (accounts.length === 1) {
      await bindGroupToAccount({
        ctx,
        phone: accounts[0].phone,
        chatId: ctx.chat.id,
      });
      return;
    }

    const keyboard = new InlineKeyboard();
    for (const acc of accounts) {
      keyboard.text(`📱 +${acc.phone}`, `bind:${acc.phone}:${ctx.chat.id}`).row();
    }
    keyboard.text('❌ Cancel', 'menu:cancel');

    await ctx.reply(
      'Choose which WhatsApp account should save its media into this group:',
      { reply_markup: keyboard },
    );
  });

  bot.command('setgroup', async (ctx) => {
    const parts = String(ctx.match ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const phone = sanitizePhone(parts[0]);
    const chatId = Number(parts[1]);

    if (!phone || !parts[1] || !Number.isSafeInteger(chatId) || chatId >= 0) {
      await ctx.reply(
        'Usage: /setgroup <phone_number> <supergroup_chat_id>\n' +
          'Tip: just open your backup group and send /link instead!',
      );
      return;
    }

    await bindGroupToAccount({ ctx, phone, chatId });
  });

  bot.command('accounts', async (ctx) => {
    await sendAccountsList(ctx);
  });

  bot.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const data = ctx.callbackQuery.data;

    if (data === 'menu:home') {
      pendingInput = null;
      await sendMainMenu(ctx);
      return;
    }
    if (data === 'menu:add') {
      await promptForPhone(ctx);
      return;
    }
    if (data === 'menu:link') {
      pendingInput = null;
      await sendLinkGuide(ctx);
      return;
    }
    if (data === 'menu:accounts') {
      pendingInput = null;
      await sendAccountsList(ctx);
      return;
    }
    if (data === 'menu:help') {
      pendingInput = null;
      await sendHelpGuide(ctx);
      return;
    }
    if (data === 'menu:cancel') {
      pendingInput = null;
      await replyTarget(ctx, 'Cancelled.', {
        reply_markup: new InlineKeyboard().text('🏠 Main Menu', 'menu:home'),
      });
      return;
    }
    if (data === 'cancel_del') {
      await replyTarget(ctx, 'Removal cancelled.');
      return;
    }

    const [action, rawPhone, rawChatId] = data.split(':');
    const phone = sanitizePhone(rawPhone);
    if (!phone) return;

    if (action === 'bind') {
      const chatId = Number(rawChatId);
      if (!Number.isSafeInteger(chatId) || chatId >= 0) return;
      await bindGroupToAccount({ ctx, phone, chatId });
      return;
    }

    if (action === 'relink') {
      pendingInput = null;
      await replyTarget(
        ctx,
        `🔑 Generating new pairing code for <code>+${phone}</code>...`,
        { parse_mode: 'HTML' },
      );
      await waManager.startSession(phone, { pairingMode: true });
      return;
    }

    if (action === 'del') {
      const confirmKb = new InlineKeyboard()
        .text(`✅ Confirm Remove +${phone}`, `confirm_del:${phone}`)
        .text('Cancel', 'cancel_del');
      await replyTarget(
        ctx,
        `Remove +${phone}?\nThis disconnects WhatsApp and deletes saved session & topic links from the database.`,
        { reply_markup: confirmKb },
      );
      return;
    }

    if (action === 'confirm_del') {
      await waManager.deleteSession(phone);
      bridge.clearAccountCache(phone);
      await replyTarget(
        ctx,
        `🗑 Removed <code>+${phone}</code> and cleared its saved session.`,
        { parse_mode: 'HTML' },
      );
    }
  });

  // Registered after all commands so slash commands still route normally.
  bot.on('message:text', async (ctx) => {
    if (ctx.chat?.type !== 'private' || pendingInput?.type !== 'add_phone') return;
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    const phone = sanitizePhone(text);
    if (!phone) {
      await ctx.reply(
        'That does not look like a valid phone number.\nPlease send 7–15 digits with country code (for example: <code>201012345678</code>).',
        {
          parse_mode: 'HTML',
          reply_markup: new InlineKeyboard().text('❌ Cancel', 'menu:cancel'),
        },
      );
      return;
    }

    pendingInput = null;
    await startPairing(ctx, phone);
  });

  function notifyAdmin(phone, event) {
    let text;
    let reply_markup;

    switch (event.type) {
      case 'pairing_code':
        text =
          `<b>🔑 WhatsApp Pairing Code (+${phone})</b>\n` +
          `Code: <code>${escapeHtml(formatPairingCode(event.code))}</code> <i>(tap to copy)</i>\n\n` +
          `<b>On your phone:</b>\n` +
          `1. Open WhatsApp → <b>Linked Devices</b> → <b>Link a Device</b>\n` +
          `2. Tap <b>Link with phone number instead</b>\n` +
          `3. Enter the code above (expires in 2 minutes)`;
        break;
      case 'linked':
        text =
          `✅ <b>WhatsApp +${phone} is connected!</b>\n` +
          `Next: if you haven't yet, add me to your Topics group as Admin and send <code>/link</code> inside it.`;
        reply_markup = new InlineKeyboard()
          .text('🔗 Connect Backup Group', 'menu:link')
          .text('📱 My Accounts', 'menu:accounts');
        break;
      case 'pairing_timeout':
        text = `⏱ Pairing timed out for <code>+${phone}</code>. Tap below to get a new code.`;
        reply_markup = new InlineKeyboard().text(`🔄 Try Again +${phone}`, `relink:${phone}`);
        break;
      case 'pairing_error':
        text = `❌ Could not pair <code>+${phone}</code>: ${escapeHtml(event.error)}`;
        break;
      case 'logged_out':
        text = `🔴 <code>+${phone}</code> was logged out on your phone (code ${event.statusCode}). Tap below to re-link.`;
        reply_markup = new InlineKeyboard().text(`🔄 Re-link +${phone}`, `relink:${phone}`);
        break;
      case 'replaced':
        text = `⚠️ <code>+${phone}</code> session was replaced by another connection (440). Auto-reconnect paused for safety.`;
        break;
      case 'bad_session':
        text = `⚠️ <code>+${phone}</code> needs re-linking (${event.statusCode}). Tap below to generate a new code.`;
        reply_markup = new InlineKeyboard().text(`🔄 Re-link +${phone}`, `relink:${phone}`);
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

  async function registerCommands() {
    await bot.api.setMyCommands([
      { command: 'start', description: 'Open main menu' },
      { command: 'add', description: 'Connect a WhatsApp account' },
      { command: 'link', description: 'Connect this group as backup target' },
      { command: 'accounts', description: 'View or manage WhatsApp accounts' },
      { command: 'help', description: 'Step-by-step setup guide' },
    ]);
  }

  return { bot, notifyAdmin, registerCommands };
}
