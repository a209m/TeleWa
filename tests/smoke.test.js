import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import { Bot } from 'grammy';
import { useMongoAuthState } from '../src/authStore.js';
import {
  TOPIC_COLOR_DM,
  TOPIC_COLOR_GROUP,
  TOPIC_COLOR_STICKERS,
  createBridge,
  extractPhoneNumber,
  formatPersonLabel,
  formatTopicTitle,
  shouldRenameTopic,
} from '../src/bridge.js';
import { createKeepAliveServer } from '../src/index.js';
import {
  MAX_TG_FILE_BYTES,
  MAX_TG_PHOTO_BYTES,
  createMediaUploader,
  extractMediaInfo,
  formatMediaHeaderHtml,
} from '../src/media.js';
import { createTgBot } from '../src/tgBot.js';
import {
  AsyncFifoQueue,
  BoundedLRU,
  QueueFullError,
  Semaphore,
  escapeHtml,
  sanitizePhone,
} from '../src/utils.js';

function createMockCollection() {
  const store = new Map();

  function matchesFilter(doc, filter = {}) {
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or' && Array.isArray(v)) {
        if (!v.some((sub) => matchesFilter(doc, sub))) return false;
      } else if (v && typeof v === 'object' && '$in' in v) {
        if (!v.$in.includes(doc[k])) return false;
      } else if (v && typeof v === 'object' && '$ne' in v) {
        if (doc[k] === v.$ne) return false;
      } else if (doc[k] !== v) {
        return false;
      }
    }
    return true;
  }

  return {
    store,
    async findOne(filter) {
      for (const doc of store.values()) {
        if (matchesFilter(doc, filter)) return structuredClone(doc);
      }
      return null;
    },
    find(filter = {}) {
      const results = [];
      for (const doc of store.values()) {
        if (matchesFilter(doc, filter)) results.push(structuredClone(doc));
      }
      return {
        sort() {
          return this;
        },
        async toArray() {
          return results;
        },
        async *[Symbol.asyncIterator]() {
          for (const item of results) yield item;
        },
      };
    },
    async replaceOne(filter, replacement) {
      store.set(filter._id, structuredClone(replacement));
      return { acknowledged: true };
    },
    async updateOne(filter, update, opts = {}) {
      const existing = await this.findOne(filter);
      if (!existing && !opts.upsert) return { acknowledged: true };
      const next = existing ? { ...existing } : { _id: filter._id };
      if (!existing && update.$setOnInsert) Object.assign(next, update.$setOnInsert);
      if (update.$set) Object.assign(next, update.$set);
      store.set(next._id, structuredClone(next));
      return { acknowledged: true };
    },
    async deleteOne(filter) {
      for (const [id, doc] of store.entries()) {
        if (matchesFilter(doc, filter)) {
          store.delete(id);
          break;
        }
      }
      return { acknowledged: true };
    },
    async deleteMany(filter) {
      for (const [id, doc] of store.entries()) {
        if (matchesFilter(doc, filter)) store.delete(id);
      }
      return { acknowledged: true };
    },
    async bulkWrite(ops) {
      for (const op of ops) {
        if (op.replaceOne) {
          await this.replaceOne(op.replaceOne.filter, op.replaceOne.replacement);
        } else if (op.updateOne) {
          await this.updateOne(op.updateOne.filter, op.updateOne.update, {
            upsert: Boolean(op.updateOne.upsert),
          });
        } else if (op.deleteOne) {
          await this.deleteOne(op.deleteOne.filter);
        }
      }
      return { acknowledged: true };
    },
  };
}

function createMockDb() {
  return {
    accounts: createMockCollection(),
    waAuth: createMockCollection(),
    topics: createMockCollection(),
    contacts: createMockCollection(),
  };
}

function createMockBot(overrides = {}) {
  const calls = [];
  const api = {
    async createForumTopic(chatId, name, opts) {
      calls.push({ method: 'createForumTopic', chatId, name, opts });
      if (overrides.createForumTopic) return overrides.createForumTopic(chatId, name, opts);
      return { message_thread_id: 100 + calls.length, name };
    },
    async editForumTopic(chatId, topicId, opts) {
      calls.push({ method: 'editForumTopic', chatId, topicId, opts });
      if (overrides.editForumTopic) return overrides.editForumTopic(chatId, topicId, opts);
      return true;
    },
    async sendMessage(chatId, text, opts) {
      calls.push({ method: 'sendMessage', chatId, text, opts });
      if (overrides.sendMessage) return overrides.sendMessage(chatId, text, opts);
      return { message_id: calls.length };
    },
    async sendPhoto(chatId, file, opts, signal) {
      calls.push({ method: 'sendPhoto', chatId, file, opts, signal });
      if (overrides.sendPhoto) return overrides.sendPhoto(chatId, file, opts, signal);
      return { message_id: calls.length };
    },
    async sendVideo(chatId, file, opts, signal) {
      calls.push({ method: 'sendVideo', chatId, file, opts, signal });
      if (overrides.sendVideo) return overrides.sendVideo(chatId, file, opts, signal);
      return { message_id: calls.length };
    },
    async sendVoice(chatId, file, opts, signal) {
      calls.push({ method: 'sendVoice', chatId, file, opts, signal });
      if (overrides.sendVoice) return overrides.sendVoice(chatId, file, opts, signal);
      return { message_id: calls.length };
    },
    async sendAudio(chatId, file, opts, signal) {
      calls.push({ method: 'sendAudio', chatId, file, opts, signal });
      if (overrides.sendAudio) return overrides.sendAudio(chatId, file, opts, signal);
      return { message_id: calls.length };
    },
    async sendDocument(chatId, file, opts, signal) {
      calls.push({ method: 'sendDocument', chatId, file, opts, signal });
      if (overrides.sendDocument) return overrides.sendDocument(chatId, file, opts, signal);
      return { message_id: calls.length };
    },
    async sendSticker(chatId, file, opts, signal) {
      calls.push({ method: 'sendSticker', chatId, file, opts, signal });
      if (overrides.sendSticker) return overrides.sendSticker(chatId, file, opts, signal);
      return { message_id: calls.length };
    },
  };
  return { api, calls };
}

async function consumeInputFile(inputFile) {
  const raw = await inputFile.toRaw();
  const chunks = [];
  for await (const chunk of raw) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

test('utils: sanitizePhone, escapeHtml, BoundedLRU, AsyncFifoQueue, Semaphore', async () => {
  assert.equal(sanitizePhone('+20 101-234-5678'), '201012345678');
  assert.equal(sanitizePhone('123'), null);
  assert.equal(sanitizePhone('1234567890123456'), null);
  assert.equal(escapeHtml('<b>a & b</b>'), '&lt;b&gt;a &amp; b&lt;/b&gt;');

  const lru = new BoundedLRU({ maxSize: 2, ttlMs: 50 });
  lru.set('a', 1);
  lru.set('b', 2);
  assert.equal(lru.get('a'), 1); // refreshes 'a', so 'b' is oldest
  lru.set('c', 3);
  assert.equal(lru.get('b'), undefined);
  assert.equal(lru.get('a'), 1);
  await new Promise((r) => setTimeout(r, 65));
  assert.equal(lru.get('a'), undefined);

  lru.set('2010:1', 10);
  lru.set('2020:1', 20);
  lru.deletePrefix('2010:');
  assert.equal(lru.get('2010:1'), undefined);
  assert.equal(lru.get('2020:1'), 20);

  const queue = new AsyncFifoQueue({ maxPending: 2 });
  const order = [];
  const p1 = queue.enqueue('g1', async () => {
    await new Promise((r) => setTimeout(r, 20));
    order.push(1);
  });
  const p2 = queue.enqueue('g1', async () => {
    order.push(2);
  });
  await assert.rejects(() => queue.enqueue('g1', async () => {}), QueueFullError);
  await Promise.all([p1, p2]);
  assert.deepEqual(order, [1, 2]);
  assert.equal(queue.queues.size, 0);

  const sem = new Semaphore(1);
  let active = 0;
  let peak = 0;
  await Promise.all(
    [1, 2, 3].map(() =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
      }),
    ),
  );
  assert.equal(peak, 1);
});

test('authStore: BufferJSON round-trip, app-state-sync-key, bulkWrite, listIds, clear', async () => {
  const waAuth = createMockCollection();
  const { state, saveCreds } = await useMongoAuthState(waAuth, '201012345678');

  assert.ok(Buffer.isBuffer(state.creds.noiseKey.public) || state.creds.noiseKey.public instanceof Uint8Array);
  await saveCreds();

  const syncKey = proto.Message.AppStateSyncKeyData.create({
    keyData: Buffer.from('secret-sync-key'),
  });
  await state.keys.set({
    session: { '123@s.whatsapp.net': Buffer.from('session-bytes') },
    'app-state-sync-key': { k1: syncKey },
    'message-secret': { m1: { key: Buffer.from('ms') }, m2: { key: Buffer.from('ms2') } },
  });

  // Re-open store fresh from MongoDB to verify BufferJSON + fromObject deserialization.
  const reopened = await useMongoAuthState(waAuth, '201012345678');
  const got = await reopened.state.keys.get('session', ['123@s.whatsapp.net']);
  assert.equal(Buffer.from(got['123@s.whatsapp.net']).toString(), 'session-bytes');

  const gotSync = await reopened.state.keys.get('app-state-sync-key', ['k1']);
  assert.equal(Buffer.from(gotSync.k1.keyData).toString(), 'secret-sync-key');

  const ids = [];
  for await (const id of reopened.state.keys.listIds('message-secret')) {
    ids.push(id);
  }
  assert.deepEqual(ids.sort(), ['m1', 'm2']);

  await reopened.state.keys.set({ 'message-secret': { m1: null } });
  const idsAfterDelete = [];
  for await (const id of reopened.state.keys.listIds('message-secret')) {
    idsAfterDelete.push(id);
  }
  assert.deepEqual(idsAfterDelete, ['m2']);

  await reopened.state.keys.clear();
  assert.ok(await waAuth.findOne({ _id: '201012345678:creds' }));
  assert.equal(await waAuth.findOne({ _id: '201012345678:keys:message-secret:m2' }), null);
});

test('bridge & media: media-only gate, broadcasts, wrapped media, LID, >10MB photo, >50MB guard, race lock, 400 recovery', async () => {
  const db = createMockDb();
  const phone = '201012345678';
  const groupId = -1001234567890;
  await db.accounts.updateOne(
    { _id: phone },
    { $set: { tgGroupChatId: groupId, status: 'active' } },
    { upsert: true },
  );

  let failThreadOnce = true;
  const bot = createMockBot({
    async sendPhoto(chatId, file, opts) {
      if (failThreadOnce && opts?.message_thread_id === 101) {
        failThreadOnce = false;
        const err = new Error('Bad Request: message thread not found');
        err.error_code = 400;
        err.description = 'Bad Request: message thread not found';
        throw err;
      }
      await consumeInputFile(file);
    },
    async sendVideo(_c, file) {
      await consumeInputFile(file);
    },
    async sendVoice(_c, file) {
      await consumeInputFile(file);
    },
    async sendDocument(_c, file) {
      await consumeInputFile(file);
    },
    async sendSticker(_c, file) {
      await consumeInputFile(file);
    },
  });

  let streamSizeToYield = 16;
  const mediaUploader = createMediaUploader({
    bot,
    downloadFn: async () => Readable.from([Buffer.alloc(streamSizeToYield, 65)]),
  });
  const bridge = createBridge({ db, bot, mediaUploader });
  const sock = { groupMetadata: async () => ({ subject: 'Friends Group' }) };

  // 0. Direct unit checks for extractPhoneNumber & formatPersonLabel.
  assert.equal(extractPhoneNumber('201012345678:4@s.whatsapp.net'), '+201012345678');
  assert.equal(extractPhoneNumber('999999999999@lid'), null);
  assert.equal(extractPhoneNumber('1203630123@g.us'), null);
  assert.equal(
    formatPersonLabel({ contactName: 'Mom', phoneNumber: '+201012345678', pushName: 'Mommy' }),
    'Mom (+201012345678)',
  );
  assert.equal(
    formatPersonLabel({ contactName: 'Bob', username: 'bob_99' }),
    'Bob (@bob_99)',
  );
  assert.equal(
    formatPersonLabel({ contactName: 'Mom', pushName: 'Mom' }),
    'Mom',
  );
  assert.equal(
    formatPersonLabel({ phoneNumber: '+201111111111', pushName: 'Alice' }),
    '+201111111111',
  );
  assert.equal(
    formatPersonLabel({ username: '@alice_w', pushName: 'Alice' }),
    '@alice_w',
  );
  assert.equal(formatPersonLabel({}), 'Unknown');
  assert.equal(formatTopicTitle('dm', '+201012345678'), '+201012345678');
  assert.equal(formatTopicTitle('group', 'Friends'), 'Friends');
  assert.equal(formatTopicTitle('stickers', 'anything'), 'Stickers');
  assert.equal(shouldRenameTopic('201122367291', 'Mahmoud (+201122367291)'), true);
  assert.equal(shouldRenameTopic('👤 Mahmoud (+2011)', 'Mahmoud (+2011)'), true);
  assert.equal(shouldRenameTopic('Mahmoud (+2011)', '+2011'), false);
  assert.equal(shouldRenameTopic('+2011', 'Unknown'), false);
  assert.equal(shouldRenameTopic('Mahmoud (+2011)', 'Mahmoud (+2011)'), false);
  assert.match(
    formatMediaHeaderHtml({
      senderLabel: 'Alice',
      fromMe: false,
      timestampMs: 1700000000000,
      timeZone: 'UTC',
    }),
    /^<b>Alice<\/b> · \d{1,2}:\d{2} (AM|PM)$/,
  );
  assert.match(
    formatMediaHeaderHtml({
      senderLabel: '[You]',
      fromMe: true,
      timestampMs: 1700000000000,
      timeZone: 'UTC',
    }),
    /^<b>You<\/b> · \d{1,2}:\d{2} (AM|PM)$/,
  );

  // 1. Text-only & reply-text messages must be ignored before creating any topic.
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201111111111@s.whatsapp.net', fromMe: false },
    pushName: 'Alice',
    message: { conversation: 'hello text' },
  });
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201111111111@s.whatsapp.net', fromMe: true },
    message: { extendedTextMessage: { text: 'reply text' } },
  });
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: 'status@broadcast', fromMe: false },
    message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 100 } },
  });
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '12345@newsletter', fromMe: false },
    message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 100 } },
  });
  assert.equal(bot.calls.length, 0);

  // 2. Unsaved DM with phone uses "+number" (blue) & clean name+time caption, recovers 400 thread-not-found.
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201111111111@s.whatsapp.net', fromMe: false },
    messageTimestamp: 1700000000,
    pushName: 'Alice',
    message: {
      viewOnceMessageV2: {
        message: {
          imageMessage: { mimetype: 'image/jpeg', fileLength: 16, caption: 'See this' },
        },
      },
    },
  });
  const topicsCreated = bot.calls.filter((c) => c.method === 'createForumTopic');
  assert.equal(topicsCreated.length, 2);
  assert.equal(topicsCreated[0].name, '+201111111111');
  assert.equal(topicsCreated[0].opts?.icon_color, TOPIC_COLOR_DM);
  const photoCall = bot.calls.find((c) => c.method === 'sendPhoto');
  assert.ok(photoCall);
  assert.match(photoCall.opts.caption, /^<b>\+201111111111<\/b> · .+\nSee this/);

  // 3. Saved contact burst: creates 1 DM topic (blue) + 1 shared "Stickers" topic (yellow), reuses Stickers.
  await bridge.upsertContacts(phone, [
    { id: '201555555555@s.whatsapp.net', lid: '99999999@lid', name: 'Bob Contact' },
  ]);
  await bridge.upsertContacts(phone, [
    { id: '201555555555@s.whatsapp.net', notify: 'Bobby' },
  ]);
  bot.calls.length = 0;
  await Promise.all([
    bridge.handleIncomingMessage(phone, sock, {
      key: {
        remoteJid: '99999999@lid',
        remoteJidAlt: '201555555555@s.whatsapp.net',
        fromMe: true,
      },
      messageTimestamp: 1700000000,
      message: {
        ephemeralMessage: {
          message: { videoMessage: { mimetype: 'video/mp4', fileLength: 16, caption: 'My vid' } },
        },
      },
    }),
    bridge.handleIncomingMessage(phone, sock, {
      key: {
        remoteJid: '99999999@lid',
        remoteJidAlt: '201555555555@s.whatsapp.net',
        fromMe: false,
      },
      messageTimestamp: 1700000000,
      pushName: 'Bob',
      message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, fileLength: 16 } },
    }),
    bridge.handleIncomingMessage(phone, sock, {
      key: {
        remoteJid: '99999999@lid',
        remoteJidAlt: '201555555555@s.whatsapp.net',
        fromMe: false,
      },
      messageTimestamp: 1700000000,
      pushName: 'Bob',
      message: {
        imageMessage: { mimetype: 'image/png', fileLength: MAX_TG_PHOTO_BYTES + 100 },
      },
    }),
    bridge.handleIncomingMessage(phone, sock, {
      key: {
        remoteJid: '99999999@lid',
        remoteJidAlt: '201555555555@s.whatsapp.net',
        fromMe: false,
      },
      messageTimestamp: 1700000000,
      pushName: 'Bob',
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: { mimetype: 'application/pdf', fileName: 'spec.pdf', fileLength: 16 },
          },
        },
      },
    }),
    bridge.handleIncomingMessage(phone, sock, {
      key: {
        remoteJid: '99999999@lid',
        remoteJidAlt: '201555555555@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Bob',
      message: { stickerMessage: { mimetype: 'image/webp', fileLength: 16 } },
    }),
  ]);

  const burstTopics = bot.calls.filter((c) => c.method === 'createForumTopic');
  assert.equal(burstTopics.length, 2);
  const dmBurstTopic = burstTopics.find((t) => t.name === 'Bob Contact (+201555555555)');
  const stickerTopic = burstTopics.find((t) => t.name === 'Stickers');
  assert.ok(dmBurstTopic);
  assert.equal(dmBurstTopic.opts?.icon_color, TOPIC_COLOR_DM);
  assert.ok(stickerTopic);
  assert.equal(stickerTopic.opts?.icon_color, TOPIC_COLOR_STICKERS);
  const videoCall = bot.calls.find((c) => c.method === 'sendVideo');
  assert.match(videoCall.opts.caption, /^<b>You<\/b> · /);
  const voiceCall = bot.calls.find((c) => c.method === 'sendVoice');
  assert.match(voiceCall.opts.caption, /^<b>Bob Contact \(\+201555555555\)<\/b> · /);
  assert.equal(bot.calls.filter((c) => c.method === 'sendDocument').length, 2); // >10MB image + PDF doc
  const stickerCall = bot.calls.find((c) => c.method === 'sendSticker');
  assert.equal(stickerCall.opts.caption, undefined);

  // Second sticker from another chat reuses shared "Stickers" topic (0 new topics).
  bot.calls.length = 0;
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201111111111@s.whatsapp.net', fromMe: false },
    message: { stickerMessage: { mimetype: 'image/webp', fileLength: 16 } },
  });
  assert.equal(bot.calls.filter((c) => c.method === 'createForumTopic').length, 0);
  assert.equal(bot.calls.filter((c) => c.method === 'sendSticker').length, 1);

  // Group message uses purple "Friends Group" topic + clean sender caption.
  bot.calls.length = 0;
  await bridge.handleIncomingMessage(phone, sock, {
    key: {
      remoteJid: '1203630123@g.us',
      participant: '201555555555@s.whatsapp.net',
      fromMe: false,
    },
    messageTimestamp: 1700000000,
    message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 16 } },
  });
  const grpTopic = bot.calls.find((c) => c.method === 'createForumTopic');
  assert.equal(grpTopic.name, 'Friends Group');
  assert.equal(grpTopic.opts?.icon_color, TOPIC_COLOR_GROUP);
  assert.match(
    bot.calls.find((c) => c.method === 'sendPhoto').opts.caption,
    /^<b>Bob Contact \(\+201555555555\)<\/b> · /,
  );

  // 3b. LID-only with no PN falls back to @username or pushName (never raw LID digits).
  await bridge.upsertContacts(phone, [{ id: '44444444@lid', username: 'lid_user' }]);
  bot.calls.length = 0;
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '44444444@lid', fromMe: false },
    pushName: 'Lid Display',
    message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 16 } },
  });
  assert.equal(bot.calls.find((c) => c.method === 'createForumTopic').name, '@lid_user');
  assert.match(bot.calls.find((c) => c.method === 'sendPhoto').opts.caption, /^<b>@lid_user<\/b> · /);

  // 3c. LID-only resolved via sock.signalRepository.lidMapping.getPNForLID matches saved PN contact.
  await bridge.upsertContacts(phone, [{ id: '201777777777@s.whatsapp.net', name: 'Sara' }]);
  const lidSock = {
    ...sock,
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) {
          return lid === '88888888@lid' ? '201777777777:3@s.whatsapp.net' : null;
        },
      },
    },
  };
  bot.calls.length = 0;
  await bridge.handleIncomingMessage(phone, lidSock, {
    key: { remoteJid: '88888888@lid', fromMe: false },
    pushName: 'S.',
    message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 16 } },
  });
  assert.equal(
    bot.calls.find((c) => c.method === 'createForumTopic').name,
    'Sara (+201777777777)',
  );
  assert.match(
    bot.calls.find((c) => c.method === 'sendPhoto').opts.caption,
    /^<b>Sara \(\+201777777777\)<\/b> · /,
  );

  // 3d. Auto-rename existing legacy topic once when better title becomes available.
  const legacyKey = `${phone}:${groupId}:201122367291@s.whatsapp.net`;
  await db.topics.updateOne(
    { _id: legacyKey },
    {
      $set: {
        phone,
        tgGroupChatId: groupId,
        waJid: '201122367291@s.whatsapp.net',
        tgTopicId: 777,
        title: '201122367291',
      },
    },
    { upsert: true },
  );
  await bridge.upsertContacts(phone, [{ id: '201122367291@s.whatsapp.net', name: 'Mahmoud' }]);
  bot.calls.length = 0;
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201122367291@s.whatsapp.net', fromMe: false },
    message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 16 } },
  });
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201122367291@s.whatsapp.net', fromMe: false },
    message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 16 } },
  });
  const renameCalls = bot.calls.filter((c) => c.method === 'editForumTopic');
  assert.equal(renameCalls.length, 1);
  assert.deepEqual(renameCalls[0], {
    method: 'editForumTopic',
    chatId: groupId,
    topicId: 777,
    opts: { name: 'Mahmoud (+201122367291)' },
  });
  assert.equal((await db.topics.findOne({ _id: legacyKey })).title, 'Mahmoud (+201122367291)');

  // 4. fileLength > 50MB skips download and sends warning text.
  bot.calls.length = 0;
  let downloaded = false;
  const noDownloadUploader = createMediaUploader({
    bot,
    downloadFn: async () => {
      downloaded = true;
      return Readable.from([]);
    },
  });
  const noDownloadBridge = createBridge({ db, bot, mediaUploader: noDownloadUploader });
  await noDownloadBridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201111111111@s.whatsapp.net', fromMe: false },
    pushName: 'Alice',
    message: {
      documentMessage: {
        fileName: 'huge.zip',
        mimetype: 'application/zip',
        fileLength: MAX_TG_FILE_BYTES + 1024,
      },
    },
  });
  assert.equal(downloaded, false);
  const warnMsg = bot.calls.find((c) => c.method === 'sendMessage');
  assert.match(warnMsg.text, /huge\.zip/);

  // 5. Missing fileLength streaming > 50MB aborts via createByteLimitTransform and sends warning.
  bot.calls.length = 0;
  streamSizeToYield = MAX_TG_FILE_BYTES + 512;
  await bridge.handleIncomingMessage(phone, sock, {
    key: { remoteJid: '201111111111@s.whatsapp.net', fromMe: false },
    pushName: 'Alice',
    message: { documentMessage: { fileName: 'sneaky.bin', mimetype: 'application/octet-stream' } },
  });
  const streamWarn = bot.calls.find((c) => c.method === 'sendMessage');
  assert.match(streamWarn.text, /sneaky\.bin/);

  // Verify extractMediaInfo returns null for plain text
  assert.equal(extractMediaInfo({ message: { conversation: 'hi' } }), null);
});

test('tgBot: admin-only guard, guided menu, /add prompt, /link, /setgroup, /accounts & delete callback', async () => {
  const db = createMockDb();
  const adminId = 555001;
  const tgApiCalls = [];
  const waCalls = [];
  const cacheCalls = [];

  const mockBot = new Bot('123:test', {
    botInfo: {
      id: 999,
      is_bot: true,
      first_name: 'TeleWa',
      username: 'telewa_bot',
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    },
  });

  let forumFlag = false;
  mockBot.api.config.use(async (_prev, method, payload) => {
    tgApiCalls.push({ method, payload });
    if (method === 'getChat') {
      return { ok: true, result: { id: payload.chat_id, type: 'supergroup', is_forum: forumFlag, title: 'WA Archive' } };
    }
    if (method === 'getChatMember') {
      return { ok: true, result: { status: 'administrator', can_manage_topics: true } };
    }
    return { ok: true, result: true };
  });

  const waManager = {
    async startSession(phone, opts) {
      waCalls.push({ action: 'start', phone, opts });
      await db.accounts.updateOne(
        { _id: phone },
        { $set: { status: 'pairing' }, $setOnInsert: { tgGroupChatId: null } },
        { upsert: true },
      );
    },
    async listStatuses() {
      const docs = await db.accounts.find({}).toArray();
      return docs.map((doc) => ({
        phone: doc._id,
        tgGroupChatId: doc.tgGroupChatId ?? null,
        dbStatus: doc.status,
        liveStatus: doc.status === 'active' ? 'connected' : doc.status,
      }));
    },
    async deleteSession(phone) {
      waCalls.push({ action: 'delete', phone });
    },
  };

  const bridge = {
    setGroupCache(phone, chatId) {
      cacheCalls.push({ action: 'set', phone, chatId });
    },
    clearAccountCache(phone) {
      cacheCalls.push({ action: 'clear', phone });
    },
  };

  createTgBot({ bot: mockBot, adminId, db, waManager, bridge });

  const makeMsgUpdate = (userId, text, chatId = userId, chatType = 'private') => ({
    update_id: tgApiCalls.length + 1,
    message: {
      message_id: tgApiCalls.length + 1,
      date: 1700000000,
      chat: { id: chatId, type: chatType },
      from: { id: userId, is_bot: false, first_name: 'User' },
      text,
      entities: text.startsWith('/')
        ? [{ offset: 0, length: text.split(' ')[0].length, type: 'bot_command' }]
        : [],
    },
  });

  // Non-admin user must be silently ignored.
  await mockBot.handleUpdate(makeMsgUpdate(111222, '/add 201012345678'));
  assert.equal(waCalls.length, 0);
  assert.equal(tgApiCalls.length, 0);

  // /start sends guided menu keyboard.
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/start'));
  assert.ok(tgApiCalls.at(-1).payload.reply_markup.inline_keyboard.length >= 2);

  // /add with no args prompts for phone, and subsequent plain text starts pairing.
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/add'));
  assert.match(tgApiCalls.at(-1).payload.text, /Send your WhatsApp phone number/);
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '+20 101 234 5678'));
  assert.deepEqual(waCalls[0], {
    action: 'start',
    phone: '201012345678',
    opts: { pairingMode: true },
  });

  // /link in non-forum group rejects with Topics instructions.
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/link', -100999, 'supergroup'));
  assert.match(tgApiCalls.at(-1).payload.text, /Forum Topics enabled/);

  // /link in forum group with 1 account binds automatically without chat ID.
  forumFlag = true;
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/link', -100999, 'supergroup'));
  assert.deepEqual(cacheCalls[0], { action: 'set', phone: '201012345678', chatId: -100999 });
  assert.equal((await db.accounts.findOne({ _id: '201012345678' })).tgGroupChatId, -100999);

  // /link in forum group with 2 accounts sends picker buttons, and bind callback binds selected account.
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/add 201099999999'));
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/link', -100888, 'supergroup'));
  const pickerMarkup = tgApiCalls.at(-1).payload.reply_markup.inline_keyboard;
  assert.equal(pickerMarkup[0][0].callback_data, 'bind:201012345678:-100888');
  assert.equal(pickerMarkup[1][0].callback_data, 'bind:201099999999:-100888');

  await mockBot.handleUpdate({
    update_id: 98,
    callback_query: {
      id: 'cb_bind',
      from: { id: adminId, is_bot: false, first_name: 'Admin' },
      chat_instance: 'ci',
      data: 'bind:201099999999:-100888',
    },
  });
  assert.equal((await db.accounts.findOne({ _id: '201099999999' })).tgGroupChatId, -100888);

  // Backward-compatible /setgroup still works.
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/setgroup 201012345678 -100777'));
  assert.equal((await db.accounts.findOne({ _id: '201012345678' })).tgGroupChatId, -100777);

  // /accounts sends inline keyboard, and confirm_del callback deletes session.
  await mockBot.handleUpdate(makeMsgUpdate(adminId, '/accounts'));
  assert.ok(tgApiCalls.at(-1).payload.reply_markup.inline_keyboard.length > 0);

  await mockBot.handleUpdate({
    update_id: 99,
    callback_query: {
      id: 'cb1',
      from: { id: adminId, is_bot: false, first_name: 'Admin' },
      chat_instance: 'ci',
      data: 'confirm_del:201012345678',
    },
  });
  assert.deepEqual(waCalls.at(-1), { action: 'delete', phone: '201012345678' });
  assert.deepEqual(cacheCalls.at(-1), { action: 'clear', phone: '201012345678' });
});

test('index: keep-alive HTTP server returns 200 OK', async () => {
  const server = createKeepAliveServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'OK');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
