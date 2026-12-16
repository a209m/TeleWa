import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { useMongoAuthState } from './authStore.js';

const LOGGED_OUT_CODES = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  405,
]);

const BAD_SESSION_CODES = new Set([
  DisconnectReason.badSession,
  DisconnectReason.multideviceMismatch,
]);

const PAIRING_TTL_MS = 120_000;
const STAGGER_BOOT_MS = 1500;

/**
 * Manage concurrent multi-account Baileys sockets and Mongo-persisted sessions.
 */
export function createWaManager({
  db,
  onMessage,
  onContactsUpdate,
  onAdminNotify,
  logger,
}) {
  const sessions = new Map();
  const silentLogger = pino({ level: 'silent' });
  let cachedVersion = null;
  let shutDown = false;

  async function getWaVersion() {
    if (cachedVersion) return cachedVersion;
    try {
      const { version } = await fetchLatestBaileysVersion();
      cachedVersion = version;
    } catch (err) {
      logger.warn({ err }, 'fetchLatestBaileysVersion failed, using Baileys default');
    }
    return cachedVersion;
  }

  function clearSessionTimers(session) {
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    if (session.pairingTimeout) {
      clearTimeout(session.pairingTimeout);
      session.pairingTimeout = null;
    }
  }

  function stopSessionSocket(phone) {
    const session = sessions.get(phone);
    if (!session) return;
    session.closing = true;
    clearSessionTimers(session);
    try {
      session.sock?.end(undefined);
    } catch {
      // Ignore socket close errors during teardown.
    }
  }

  function schedulePairingTimeout(session, ms = PAIRING_TTL_MS) {
    if (session.pairingTimeout) clearTimeout(session.pairingTimeout);
    session.pairingTimeout = setTimeout(async () => {
      if (session.closing || sessions.get(session.phone) !== session) return;
      stopSessionSocket(session.phone);
      sessions.delete(session.phone);
      await db.accounts
        .updateOne(
          { _id: session.phone, status: 'pairing' },
          { $set: { status: 'logged_out', updatedAt: new Date() } },
        )
        .catch(() => {});
      onAdminNotify(session.phone, { type: 'pairing_timeout' });
    }, ms);
  }

  async function startSession(
    phone,
    { pairingMode = false, attempt = 0, replacedCount = 0 } = {},
  ) {
    if (shutDown) return null;
    stopSessionSocket(phone);

    const session = {
      phone,
      sock: null,
      status: pairingMode ? 'pairing' : 'connecting',
      attempt,
      replacedCount,
      reconnectTimer: null,
      pairingTimeout: null,
      pairingMode,
      pairingRequested: false,
      closing: false,
    };
    sessions.set(phone, session);

    if (pairingMode) {
      await db.waAuth.deleteMany({ phone });
      await db.accounts.updateOne(
        { _id: phone },
        {
          $set: { status: 'pairing', updatedAt: new Date() },
          $setOnInsert: { tgGroupChatId: null, createdAt: new Date() },
        },
        { upsert: true },
      );
      schedulePairingTimeout(session, PAIRING_TTL_MS);
    }

    const version = await getWaVersion();
    if (session.closing || sessions.get(phone) !== session) return session;

    const { state, saveCreds } = await useMongoAuthState(
      db.waAuth,
      phone,
      silentLogger,
    );
    if (session.closing || sessions.get(phone) !== session) return session;

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      logger: silentLogger,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      getMessage: async () => undefined,
    });
    session.sock = sock;

    sock.ev.on('creds.update', () => {
      saveCreds().catch((err) =>
        logger.error({ err, phone }, 'Failed saving WA creds'),
      );
    });

    sock.ev.on('connection.update', async (update) => {
      if (session.closing || sessions.get(phone) !== session) return;

      const { connection, lastDisconnect, qr } = update;

      if (
        qr &&
        session.pairingMode &&
        !state.creds.registered &&
        !session.pairingRequested
      ) {
        session.pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(phone);
          if (session.closing || sessions.get(phone) !== session) return;
          schedulePairingTimeout(session, PAIRING_TTL_MS);
          onAdminNotify(phone, { type: 'pairing_code', code });
        } catch (err) {
          logger.error({ err, phone }, 'requestPairingCode failed');
          stopSessionSocket(phone);
          sessions.delete(phone);
          onAdminNotify(phone, {
            type: 'pairing_error',
            error: err?.message || 'Unknown error',
          });
        }
        return;
      }

      if (connection === 'open') {
        clearSessionTimers(session);
        const wasPairing = session.pairingMode;
        session.pairingMode = false;
        session.attempt = 0;
        session.replacedCount = 0;
        session.status = 'connected';
        await db.accounts
          .updateOne(
            { _id: phone },
            {
              $set: { status: 'active', updatedAt: new Date() },
              $setOnInsert: { tgGroupChatId: null, createdAt: new Date() },
            },
            { upsert: true },
          )
          .catch((err) => logger.error({ err, phone }, 'Failed updating account open status'));
        if (wasPairing) {
          onAdminNotify(phone, { type: 'linked' });
        }
        return;
      }

      if (connection === 'close') {
        clearSessionTimers(session);
        const statusCode = lastDisconnect?.error?.output?.statusCode;

        if (LOGGED_OUT_CODES.has(statusCode)) {
          await db.waAuth.deleteMany({ phone }).catch(() => {});
          await db.accounts
            .updateOne(
              { _id: phone },
              { $set: { status: 'logged_out', updatedAt: new Date() } },
            )
            .catch(() => {});
          sessions.delete(phone);
          onAdminNotify(phone, { type: 'logged_out', statusCode });
          return;
        }

        if (statusCode === DisconnectReason.restartRequired) {
          session.status = 'reconnecting';
          session.reconnectTimer = setTimeout(() => {
            startSession(phone, {
              pairingMode: false,
              attempt: 0,
              replacedCount: session.replacedCount,
            }).catch((err) =>
              logger.error({ err, phone }, 'Reconnect after 515 failed'),
            );
          }, 1000);
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          const nextReplaced = session.replacedCount + 1;
          if (nextReplaced <= 1) {
            session.status = 'reconnecting';
            session.reconnectTimer = setTimeout(() => {
              startSession(phone, {
                pairingMode: false,
                attempt: 0,
                replacedCount: nextReplaced,
              }).catch((err) =>
                logger.error({ err, phone }, 'Reconnect after 440 failed'),
              );
            }, 15_000);
          } else {
            session.status = 'disconnected';
            onAdminNotify(phone, { type: 'replaced' });
          }
          return;
        }

        if (BAD_SESSION_CODES.has(statusCode)) {
          session.status = 'disconnected';
          onAdminNotify(phone, { type: 'bad_session', statusCode });
          return;
        }

        const baseDelay = Math.min(2000 * 2 ** session.attempt, 60_000);
        const jittered = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
        const nextAttempt = session.attempt + 1;
        session.status = 'reconnecting';
        session.reconnectTimer = setTimeout(() => {
          startSession(phone, {
            pairingMode: false,
            attempt: nextAttempt,
            replacedCount: session.replacedCount,
          }).catch((err) =>
            logger.error({ err, phone }, 'Exponential backoff reconnect failed'),
          );
        }, jittered);
      }
    });

    if (onContactsUpdate) {
      const handleContacts = (items) => {
        if (session.closing || sessions.get(phone) !== session) return;
        Promise.resolve(onContactsUpdate(phone, items)).catch((err) =>
          logger.error({ err, phone }, 'Unhandled error in onContactsUpdate'),
        );
      };

      sock.ev.on('contacts.upsert', handleContacts);
      sock.ev.on('contacts.update', handleContacts);
      sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
        if (!lid && !pn) return;
        handleContacts([{ id: pn || lid, lid, phoneNumber: pn }]);
      });
    }

    sock.ev.on('messages.upsert', async (upsert) => {
      if (session.closing || sessions.get(phone) !== session) return;
      if (upsert.type !== 'notify') return;
      for (const msg of upsert.messages) {
        try {
          await onMessage(phone, sock, msg);
        } catch (err) {
          logger.error({ err, phone }, 'Unhandled error in onMessage');
        }
      }
    });

    return session;
  }

  async function restoreAll() {
    const activeAccounts = await db.accounts.find({ status: 'active' }).toArray();
    for (let i = 0; i < activeAccounts.length; i += 1) {
      if (shutDown) return;
      const phone = activeAccounts[i]._id;
      if (i > 0) {
        await new Promise((r) => setTimeout(r, STAGGER_BOOT_MS));
      }
      if (shutDown) return;
      startSession(phone, { pairingMode: false }).catch((err) =>
        logger.error({ err, phone }, 'Failed restoring WA session on boot'),
      );
    }
  }

  async function deleteSession(phone) {
    stopSessionSocket(phone);
    sessions.delete(phone);
    await Promise.all([
      db.waAuth.deleteMany({ phone }),
      db.topics.deleteMany({ phone }),
      db.contacts?.deleteMany({ phone }),
      db.accounts.deleteOne({ _id: phone }),
    ]);
  }

  async function listStatuses() {
    const docs = await db.accounts.find({}).sort({ createdAt: 1 }).toArray();
    return docs.map((doc) => {
      const live = sessions.get(doc._id);
      const liveStatus = live
        ? live.status
        : doc.status === 'logged_out'
          ? 'logged_out'
          : 'disconnected';
      return {
        phone: doc._id,
        tgGroupChatId: doc.tgGroupChatId ?? null,
        dbStatus: doc.status,
        liveStatus,
      };
    });
  }

  function shutdownAll() {
    shutDown = true;
    for (const phone of [...sessions.keys()]) {
      stopSessionSocket(phone);
    }
    sessions.clear();
  }

  return {
    sessions,
    startSession,
    restoreAll,
    deleteSession,
    listStatuses,
    shutdownAll,
  };
}
