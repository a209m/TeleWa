import { extractMediaInfo } from './media.js';
import { AsyncFifoQueue, BoundedLRU, QueueFullError } from './utils.js';

/**
 * Strip WhatsApp multi-device suffix (e.g. `2010:4@s.whatsapp.net` -> `2010@s.whatsapp.net`).
 * @param {string | null | undefined} jid
 * @returns {string}
 */
export function normalizeJidBase(jid) {
  const raw = String(jid ?? '').trim();
  if (!raw) return '';
  const atIdx = raw.indexOf('@');
  if (atIdx === -1) return raw;
  const user = raw.slice(0, atIdx).split(':')[0];
  const domain = raw.slice(atIdx + 1);
  return `${user}@${domain}`;
}

function isPnJid(jid) {
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@hosted');
}

function isLidJid(jid) {
  return jid.endsWith('@lid');
}

/**
 * Extract E.164 `+digits` only from real phone-number JIDs (never from `@lid` or `@g.us`).
 * @param {string | null | undefined} jid
 * @returns {string | null}
 */
export function extractPhoneNumber(jid) {
  const base = normalizeJidBase(jid);
  if (!base || !isPnJid(base)) return null;
  const user = base.slice(0, base.indexOf('@'));
  return /^\d{7,15}$/.test(user) ? `+${user}` : null;
}

/**
 * Format sender/topic display label prioritizing contact name + phone number, then username/pushName.
 */
export function formatPersonLabel({
  contactName,
  phoneNumber,
  username,
  pushName,
} = {}) {
  const cleanContact = contactName?.trim() || null;
  const cleanPhone = phoneNumber?.trim() || null;
  const rawUsername = username?.trim();
  const cleanUser = rawUsername
    ? rawUsername.startsWith('@')
      ? rawUsername
      : `@${rawUsername}`
    : pushName?.trim() || null;

  if (cleanContact) {
    if (cleanPhone && cleanPhone !== cleanContact) {
      return `${cleanContact} (${cleanPhone})`;
    }
    if (cleanUser && cleanUser.toLowerCase() !== cleanContact.toLowerCase()) {
      return `${cleanContact} (${cleanUser})`;
    }
    return cleanContact;
  }
  return cleanPhone || cleanUser || 'Unknown';
}

function mergeContactRecords(records) {
  const merged = {};
  for (const rec of records) {
    if (!rec) continue;
    for (const field of ['pn', 'lid', 'name', 'notify', 'username', 'verifiedName']) {
      if (rec[field]) merged[field] = rec[field];
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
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
  const contactCache = new BoundedLRU({ maxSize: 2000 });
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

  function cacheContact(phone, record, extraJids = []) {
    if (!record) return;
    const keys = new Set(extraJids.filter(Boolean));
    if (record.pn) keys.add(record.pn);
    if (record.lid) keys.add(record.lid);
    for (const jid of keys) {
      const existing = contactCache.get(`${phone}:${jid}`);
      contactCache.set(`${phone}:${jid}`, mergeContactRecords([existing, record]));
    }
  }

  /**
   * Persist and cache Baileys contact names, usernames, and LID-PN mappings without erasing saved fields.
   */
  async function upsertContacts(phone, contactList) {
    if (!Array.isArray(contactList) || contactList.length === 0) return;
    const ops = [];
    const now = new Date();

    for (const c of contactList) {
      if (!c || typeof c !== 'object') continue;
      const idNorm = normalizeJidBase(c.id);
      const pnRaw = normalizeJidBase(c.phoneNumber) || (isPnJid(idNorm) ? idNorm : '');
      const lidRaw = normalizeJidBase(c.lid) || (isLidJid(idNorm) ? idNorm : '');
      const pn = isPnJid(pnRaw) ? pnRaw : null;
      const lid = isLidJid(lidRaw) ? lidRaw : null;
      if (!pn && !lid) continue;

      const fields = { phone, updatedAt: now };
      if (pn) fields.pn = pn;
      if (lid) fields.lid = lid;
      for (const field of ['name', 'notify', 'username', 'verifiedName']) {
        const val = typeof c[field] === 'string' ? c[field].trim() : '';
        if (val) fields[field] = val;
      }

      const merged = mergeContactRecords([
        pn ? contactCache.get(`${phone}:${pn}`) : null,
        lid ? contactCache.get(`${phone}:${lid}`) : null,
        fields,
      ]);
      cacheContact(phone, merged, [pn, lid]);

      ops.push({
        updateOne: {
          filter: { _id: `${phone}:${pn || lid}` },
          update: { $set: fields },
          upsert: true,
        },
      });
    }

    if (db.contacts && ops.length > 0) {
      await db.contacts.bulkWrite(ops, { ordered: false });
    }
  }

  async function lookupContact(phone, candidateJids) {
    const jids = [...new Set(candidateJids.map(normalizeJidBase).filter(Boolean))];
    if (jids.length === 0) return null;

    const cached = jids.map((jid) => contactCache.get(`${phone}:${jid}`)).filter(Boolean);
    if (cached.length === jids.length) {
      return mergeContactRecords(cached);
    }

    if (!db.contacts) {
      return mergeContactRecords(cached);
    }

    const or = [];
    for (const jid of jids) {
      or.push({ _id: `${phone}:${jid}` });
      if (isPnJid(jid)) or.push({ pn: jid });
      if (isLidJid(jid)) or.push({ lid: jid });
    }

    const docs = await db.contacts.find({ phone, $or: or }).toArray();
    const merged = mergeContactRecords([...docs, ...cached]);
    if (merged) {
      cacheContact(phone, merged, jids);
    }
    return merged;
  }

  async function resolvePersonIdentity(phone, sock, { primaryJid, altJid, pushName }) {
    const j1 = normalizeJidBase(primaryJid);
    const j2 = normalizeJidBase(altJid);
    let pnJid = isPnJid(j1) ? j1 : isPnJid(j2) ? j2 : null;
    const lidJid = isLidJid(j1) ? j1 : isLidJid(j2) ? j2 : null;

    let contact = await lookupContact(phone, [pnJid, lidJid]);
    pnJid = pnJid || contact?.pn || null;

    if (!pnJid && lidJid) {
      try {
        const mapped = await sock?.signalRepository?.lidMapping?.getPNForLID?.(lidJid);
        const mappedNorm = normalizeJidBase(mapped);
        if (isPnJid(mappedNorm)) {
          pnJid = mappedNorm;
          const pnContact = await lookupContact(phone, [pnJid]);
          contact = mergeContactRecords([contact, pnContact]);
        }
      } catch {
        // Ignore LID lookup failures; fall back to username or pushName.
      }
    }

    const label = formatPersonLabel({
      contactName: contact?.name,
      phoneNumber: extractPhoneNumber(pnJid),
      username: contact?.username,
      pushName: pushName || contact?.notify || contact?.verifiedName,
    });

    return {
      canonicalJid: pnJid || lidJid || j1,
      label,
    };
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

    const isGroup = remoteJid.endsWith('@g.us');
    let canonicalJid = normalizeJidBase(remoteJid);
    let senderLabel = '[You]';
    let getTitle;

    if (isGroup) {
      if (!msg.key.fromMe) {
        const sender = await resolvePersonIdentity(phone, sock, {
          primaryJid: msg.key.participant || remoteJid,
          altJid: msg.key.participantAlt,
          pushName: msg.pushName,
        });
        senderLabel = sender.label;
      }
      getTitle = () => getGroupTitle(phone, sock, remoteJid);
    } else {
      const partner = await resolvePersonIdentity(phone, sock, {
        primaryJid: remoteJid,
        altJid: msg.key.remoteJidAlt,
        pushName: msg.key.fromMe ? null : msg.pushName,
      });
      canonicalJid = partner.canonicalJid;
      senderLabel = msg.key.fromMe ? '[You]' : partner.label;
      getTitle = () => partner.label;
    }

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
    contactCache.deletePrefix(`${phone}:`);
    groupTitleCache.deletePrefix(`${phone}:`);
  }

  return {
    handleIncomingMessage,
    upsertContacts,
    setGroupCache,
    clearAccountCache,
  };
}
