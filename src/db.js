import dns from 'node:dns';
import { MongoClient } from 'mongodb';

const CLIENT_OPTIONS = {
  maxPoolSize: 5,
  minPoolSize: 0,
  serverSelectionTimeoutMS: 10000,
};
const FALLBACK_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];

function isSrvDnsRefused(err) {
  return err?.code === 'ECONNREFUSED' && (err?.syscall === 'querySrv' || err?.syscall === 'queryTxt');
}

async function connectClient(mongoUri) {
  const client = new MongoClient(mongoUri, CLIENT_OPTIONS);
  try {
    await client.connect();
    return client;
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

/**
 * Connect to MongoDB Atlas with bounded pooling and ensure required indexes.
 * @param {string} mongoUri
 */
export async function connectDb(mongoUri) {
  let client;
  try {
    client = await connectClient(mongoUri);
  } catch (err) {
    if (!isSrvDnsRefused(err)) throw err;
    // Windows c-ares defaults to 127.0.0.1 on some setups and refuses SRV/TXT lookups.
    dns.setServers(FALLBACK_DNS_SERVERS);
    client = await connectClient(mongoUri);
  }

  const hasDbPath = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^/?]+)/.test(mongoUri);
  const db = client.db(hasDbPath ? undefined : 'telewa');

  const accounts = db.collection('accounts');
  const waAuth = db.collection('wa_auth');
  const topics = db.collection('topics');
  const contacts = db.collection('contacts');

  await Promise.all([
    waAuth.createIndex({ phone: 1 }),
    waAuth.createIndex({ phone: 1, type: 1 }),
    topics.createIndex({ phone: 1 }),
    contacts.createIndex({ phone: 1, lid: 1 }),
    contacts.createIndex({ phone: 1, pn: 1 }),
  ]);

  return {
    client,
    db,
    accounts,
    waAuth,
    topics,
    contacts,
    close: () => client.close(),
  };
}
