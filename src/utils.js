const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['video/mp4', 'mp4'],
  ['video/quicktime', 'mov'],
  ['video/webm', 'webm'],
  ['audio/ogg', 'ogg'],
  ['audio/opus', 'opus'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp4', 'm4a'],
  ['audio/aac', 'aac'],
  ['application/pdf', 'pdf'],
  ['application/zip', 'zip'],
  ['text/plain', 'txt'],
]);

/**
 * Strip non-digits and validate E.164 length (7-15 digits).
 * @param {string} raw
 * @returns {string | null}
 */
export function sanitizePhone(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return /^\d{7,15}$/.test(digits) ? digits : null;
}

/**
 * Format 8-character Baileys pairing code as XXXX-XXXX.
 * @param {string} code
 * @returns {string}
 */
export function formatPairingCode(code) {
  const clean = String(code ?? '').trim();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

/**
 * Escape HTML special characters for Telegram HTML parse_mode.
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Resolve file extension from MIME type (ignoring codec parameters).
 * @param {string | undefined} mime
 * @param {string} [fallback='bin']
 * @returns {string}
 */
export function extFromMime(mime, fallback = 'bin') {
  if (!mime) return fallback;
  const base = String(mime).split(';')[0].trim().toLowerCase();
  if (MIME_EXTENSIONS.has(base)) return MIME_EXTENSIONS.get(base);
  const sub = base.split('/')[1];
  return sub && /^[a-z0-9]{1,8}$/.test(sub) ? sub : fallback;
}

/**
 * Bounded LRU cache compatible with Baileys CacheStore.
 */
// ponytail: in-memory Map LRU, swap for lru-cache if hit-rate metrics needed
export class BoundedLRU {
  /**
   * @param {{ maxSize?: number, ttlMs?: number }} [opts]
   */
  constructor({ maxSize = 1000, ttlMs = 0 } = {}) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    const expiresAt = this.ttlMs > 0 ? Date.now() + this.ttlMs : 0;
    this.map.set(key, { value, expiresAt });
  }

  del(key) {
    this.map.delete(key);
  }

  flushAll() {
    this.map.clear();
  }

  deletePrefix(prefix) {
    for (const key of this.map.keys()) {
      if (String(key).startsWith(prefix)) {
        this.map.delete(key);
      }
    }
  }
}

export class QueueFullError extends Error {
  constructor(key, maxPending) {
    super(`Queue overflow for ${key} (max ${maxPending})`);
    this.name = 'QueueFullError';
  }
}

/**
 * Per-key sequential FIFO queue with bounded pending depth.
 */
export class AsyncFifoQueue {
  /**
   * @param {{ maxPending?: number }} [opts]
   */
  constructor({ maxPending = 200 } = {}) {
    this.maxPending = maxPending;
    this.queues = new Map();
  }

  /**
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  enqueue(key, fn) {
    let state = this.queues.get(key);
    if (!state) {
      state = { tail: Promise.resolve(), pending: 0 };
      this.queues.set(key, state);
    }
    if (state.pending >= this.maxPending) {
      return Promise.reject(new QueueFullError(key, this.maxPending));
    }
    state.pending += 1;

    const run = state.tail.then(
      () => fn(),
      () => fn(),
    );
    const settled = run.finally(() => {
      state.pending -= 1;
      if (state.pending === 0 && this.queues.get(key) === state) {
        this.queues.delete(key);
      }
    });
    // Prevent unhandled rejection on internal tail chain while returning run's promise.
    state.tail = settled.catch(() => {});
    return settled;
  }
}

/**
 * Counting semaphore for bounding concurrent heavy operations (e.g. media transfers).
 */
export class Semaphore {
  /**
   * @param {number} [max=1]
   */
  constructor(max = 1) {
    this.max = max;
    this.active = 0;
    this.waiters = [];
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async run(fn) {
    if (this.active >= this.max) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}
