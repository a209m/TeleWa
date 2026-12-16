import {
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto,
} from '@whiskeysockets/baileys';
import { BoundedLRU } from './utils.js';

/**
 * MongoDB-backed Baileys AuthenticationState with bounded key caching.
 * @param {import('mongodb').Collection} waAuthCol
 * @param {string} phone
 * @param {import('pino').Logger} [logger]
 */
export async function useMongoAuthState(waAuthCol, phone, logger) {
  const credsId = `${phone}:creds`;
  const credsDoc = await waAuthCol.findOne({ _id: credsId });
  const creds = credsDoc?.data
    ? JSON.parse(credsDoc.data, BufferJSON.reviver)
    : initAuthCreds();

  let credsWriteChain = Promise.resolve();
  const saveCreds = () => {
    const serialized = JSON.stringify(creds, BufferJSON.replacer);
    credsWriteChain = credsWriteChain
      .catch(() => {})
      .then(() =>
        waAuthCol.replaceOne(
          { _id: credsId },
          {
            _id: credsId,
            phone,
            type: 'creds',
            data: serialized,
            updatedAt: new Date(),
          },
          { upsert: true },
        ),
      );
    return credsWriteChain;
  };

  /** @type {import('@whiskeysockets/baileys').SignalKeyStore} */
  const rawKeys = {
    async get(type, ids) {
      const data = {};
      if (!ids.length) return data;

      const prefixedIds = ids.map((id) => `${phone}:keys:${type}:${id}`);
      const docs = await waAuthCol
        .find({ _id: { $in: prefixedIds } })
        .toArray();

      const prefixLen = `${phone}:keys:${type}:`.length;
      for (const doc of docs) {
        if (!doc?.data) continue;
        const keyId = doc.keyId ?? String(doc._id).slice(prefixLen);
        let value = JSON.parse(doc.data, BufferJSON.reviver);
        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        data[keyId] = value;
      }
      return data;
    },

    async set(data) {
      const ops = [];
      const now = new Date();
      for (const type of Object.keys(data)) {
        const entries = data[type];
        if (!entries) continue;
        for (const id of Object.keys(entries)) {
          const value = entries[id];
          const _id = `${phone}:keys:${type}:${id}`;
          if (value === null || value === undefined) {
            ops.push({ deleteOne: { filter: { _id } } });
          } else {
            ops.push({
              replaceOne: {
                filter: { _id },
                replacement: {
                  _id,
                  phone,
                  type,
                  keyId: id,
                  data: JSON.stringify(value, BufferJSON.replacer),
                  updatedAt: now,
                },
                upsert: true,
              },
            });
          }
        }
      }
      if (ops.length > 0) {
        await waAuthCol.bulkWrite(ops, { ordered: false });
      }
    },

    async clear() {
      await waAuthCol.deleteMany({ phone, type: { $ne: 'creds' } });
    },

    async *listIds(type) {
      const cursor = waAuthCol.find(
        { phone, type },
        { projection: { keyId: 1, _id: 0 } },
      );
      for await (const doc of cursor) {
        if (doc.keyId) yield doc.keyId;
      }
    },
  };

  const keyCache = new BoundedLRU({ maxSize: 1000, ttlMs: 5 * 60 * 1000 });
  const keys = makeCacheableSignalKeyStore(rawKeys, logger, keyCache);

  return {
    state: { creds, keys },
    saveCreds,
  };
}
