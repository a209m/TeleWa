import { MongoClient } from 'mongodb';

/**
 * Connect to MongoDB Atlas with bounded pooling and ensure required indexes.
 * @param {string} mongoUri
 */
export async function connectDb(mongoUri) {
  const client = new MongoClient(mongoUri, {
    maxPoolSize: 5,
    minPoolSize: 0,
    serverSelectionTimeoutMS: 10000,
  });

  await client.connect();

  const hasDbPath = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^/?]+)/.test(mongoUri);
  const db = client.db(hasDbPath ? undefined : 'telewa');

  const accounts = db.collection('accounts');
  const waAuth = db.collection('wa_auth');
  const topics = db.collection('topics');

  await Promise.all([
    waAuth.createIndex({ phone: 1 }),
    waAuth.createIndex({ phone: 1, type: 1 }),
    topics.createIndex({ phone: 1 }),
  ]);

  return {
    client,
    db,
    accounts,
    waAuth,
    topics,
    close: () => client.close(),
  };
}
