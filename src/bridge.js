import { extractMediaInfo } from './media.js';
import { AsyncFifoQueue, BoundedLRU, QueueFullError } from './utils.js';

function jidDigits(jid) {
  return String(jid ?? '').split('@')[0].split(':')[0];
}

function isThreadNotFoundError(err) {
  const desc = err?.description || err?.message || '';
  return err?.error_code === 400 && /message thread not found/i.test(desc);
}

/**
 * Route media-only WhatsApp messages into dedicated Telegram supergroup Forum Topics.
 */
export function createBridge({ db, bot, mediaUploader, logger }) {
  const accountGroupCache = new Map();
  const topicCache = new BoundedLRU({ maxSize: 1000 });
  const topicLocks = new Map();
  const groupTitleCache = new BoundedLRU({ maxSize: 200, ttlMs: 30 * 60 * 1000 });
  const sendQueue = new AsyncFifoQueue({ maxPending: 200 });

  async function getAccountGroupId(phone) {
    if (accountGroupCache.has(phone)) {
      return accountGroupCache.get(phone);
    }
    const doc = await db.accounts.findOne(
      { _id: phone },
      { projection: { tgGroupChatId: 1 } },
    );
    const chatId = doc?.tgGroupChatId ?? null;
    accountGroupCache.set(phone, chatId);
    return chatId;
  }

  async function getGroupTitle(phone, sock, jid) {
    const cacheKey = `${phone}:${jid}`;
    const cached = groupTitleCache.get(cacheKey);
    if (cached) return cached;
    try {
      const meta = await sock.groupMetadata(jid);
      const title = meta?.subject || jid;
      groupTitleCache.set(cacheKey, title);
      return title;
    } catch {
      return jid;
    }
  }

  async function resolveTopic(phone, tgGroupChatId, canonicalJid, getTitle) {
    const key = `${phone}:${tgGroupChatId}:${canonicalJid}`;
    const cached = topicCache.get(key);
    if (cached) return cached;

    if (topicLocks.has(key)) {
      return topicLocks.get(key);
    }

    const promise = (async () => {
      const existing = await db.topics.findOne({ _id: key });
      if (existing?.tgTopicId) {
        topicCache.set(key, existing.tgTopicId);
        return existing.tgTopicId;
      }

      const rawTitle = await getTitle();
      const topicTitle = String(rawTitle || canonicalJid).slice(0, 128) || 'WhatsApp Chat';
      const created = await bot.api.createForumTopic(tgGroupChatId, topicTitle);
      const topicId = created.message_thread_id;

      await db.topics.updateOne(
        { _id: key },
        {
          $set: {
            phone,
            tgGroupChatId,
            waJid: canonicalJid,
            tgTopicId: topicId,
            title: topicTitle,
            updatedAt: new Date(),
          },
        },
        { upsert: true },
      );

      topicCache.set(key, topicId);
      return topicId;
    })().finally(() => {
      topicLocks.delete(key);
    });

    topicLocks.set(key, promise);
    return promise;
  }

  async function handleIncomingMessage(phone, sock, msg) {
    const remoteJid = msg?.key?.remoteJid;
    if (!msg?.message || !remoteJid) return;
    if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) return;

    // Media-Only Mode: skip text-only / non-media messages before touching topics.
    const mediaInfo = extractMediaInfo(msg);
    if (!mediaInfo) return;

    const tgGroupChatId = await getAccountGroupId(phone);
    if (!tgGroupChatId) return;

    const canonicalJid =
      remoteJid.endsWith('@lid') && msg.key.remoteJidAlt
        ? msg.key.remoteJidAlt
        : remoteJid;
    const isGroup = canonicalJid.endsWith('@g.us') || remoteJid.endsWith('@g.us');
    const senderJid = msg.key.participantAlt || msg.key.participant || canonicalJid;
    const senderLabel = msg.key.fromMe
      ? '[You]'
      : msg.pushName || jidDigits(senderJid) || 'Unknown';

    const getTitle = () =>
      isGroup
        ? getGroupTitle(phone, sock, remoteJid)
        : msg.key.fromMe
          ? jidDigits(canonicalJid)
          : msg.pushName || jidDigits(canonicalJid);

    const topicKey = `${phone}:${tgGroupChatId}:${canonicalJid}`;

    try {
      await sendQueue.enqueue(String(tgGroupChatId), async () => {
        let topicId = await resolveTopic(phone, tgGroupChatId, canonicalJid, getTitle);
        try {
          await mediaUploader.sendMediaToTopic({
            chatId: tgGroupChatId,
            topicId,
            mediaInfo,
            senderLabel,
          });
        } catch (err) {
          if (!isThreadNotFoundError(err)) throw err;
          topicCache.del(topicKey);
          await db.topics.deleteOne({ _id: topicKey });
          topicId = await resolveTopic(phone, tgGroupChatId, canonicalJid, getTitle);
          await mediaUploader.sendMediaToTopic({
            chatId: tgGroupChatId,
            topicId,
            mediaInfo,
            senderLabel,
          });
        }
      });
    } catch (err) {
      if (err instanceof QueueFullError) {
        logger?.warn({ phone, tgGroupChatId }, err.message);
        return;
      }
      logger?.error({ err, phone, canonicalJid }, 'Failed forwarding media message');
    }
  }

  function setGroupCache(phone, chatId) {
    accountGroupCache.set(phone, chatId ?? null);
  }

  function clearAccountCache(phone) {
    accountGroupCache.delete(phone);
    topicCache.deletePrefix(`${phone}:`);
    groupTitleCache.deletePrefix(`${phone}:`);
  }

  return {
    handleIncomingMessage,
    setGroupCache,
    clearAccountCache,
  };
}
