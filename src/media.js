import { Transform } from 'node:stream';
import {
  downloadMediaMessage,
  extractMessageContent,
  getContentType,
} from '@whiskeysockets/baileys';
import { InputFile } from 'grammy';
import { Semaphore, escapeHtml, extFromMime } from './utils.js';

export const MAX_TG_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TG_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_TG_CAPTION_LEN = 1024;
export const MAX_TG_TEXT_LEN = 4096;

const MEDIA_TYPES = new Set([
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage',
]);

export class MediaTooLargeError extends Error {
  constructor(bytes) {
    super(`Media exceeds Telegram 50MB limit (${bytes} bytes)`);
    this.name = 'MediaTooLargeError';
    this.bytes = bytes;
  }
}

/**
 * Transform stream that aborts immediately if transferred bytes exceed maxBytes.
 * @param {number} [maxBytes]
 */
export function createByteLimitTransform(maxBytes = MAX_TG_FILE_BYTES) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, cb) {
      total += chunk.length;
      if (total > maxBytes) {
        cb(new MediaTooLargeError(total));
        return;
      }
      cb(null, chunk);
    },
  });
}

function deriveFileName(type, mediaObj, isPtt) {
  const mime = mediaObj.mimetype || '';
  if (type === 'documentMessage' && mediaObj.fileName) {
    return String(mediaObj.fileName);
  }
  if (type === 'audioMessage') {
    return isPtt ? 'voice.ogg' : `audio.${extFromMime(mime, 'mp3')}`;
  }
  if (type === 'imageMessage') return `image.${extFromMime(mime, 'jpg')}`;
  if (type === 'videoMessage') return `video.${extFromMime(mime, 'mp4')}`;
  if (type === 'stickerMessage') return `sticker.${extFromMime(mime, 'webp')}`;
  return `file.${extFromMime(mime, 'bin')}`;
}

/**
 * Extract normalized media metadata from a WhatsApp message, or null for non-media messages.
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 */
export function extractMediaInfo(msg) {
  if (!msg?.message) return null;

  let content = extractMessageContent(msg.message);
  if (content?.documentWithCaptionMessage?.message) {
    content = extractMessageContent(content.documentWithCaptionMessage.message);
  }

  const type = getContentType(content);
  if (!type || !MEDIA_TYPES.has(type)) return null;

  const mediaObj = content[type];
  if (!mediaObj || typeof mediaObj !== 'object') return null;

  const rawLen = Number(mediaObj.fileLength ?? 0);
  const fileLength = Number.isFinite(rawLen) && rawLen > 0 ? rawLen : 0;
  const isPtt = type === 'audioMessage' && Boolean(mediaObj.ptt);
  const caption = typeof mediaObj.caption === 'string' ? mediaObj.caption : '';

  return {
    type,
    fileLength,
    mimetype: mediaObj.mimetype || '',
    isPtt,
    caption,
    fileName: deriveFileName(type, mediaObj, isPtt),
    unwrappedMsg: { ...msg, message: content },
  };
}

/**
 * Split raw caption into an HTML-safe media caption (<= 1024 chars) and follow-up text chunks (<= 4096 chars).
 */
function splitCaptionParts(headerHtml, rawCaption) {
  if (!rawCaption) {
    return { mediaCaption: headerHtml, overflowTexts: [] };
  }

  const fullEscaped = `${headerHtml}\n${escapeHtml(rawCaption)}`;
  if (fullEscaped.length <= MAX_TG_CAPTION_LEN) {
    return { mediaCaption: fullEscaped, overflowTexts: [] };
  }

  // Fit as many raw characters as possible inside MAX_TG_CAPTION_LEN without cutting HTML entities.
  const prefix = `${headerHtml}\n`;
  const suffix = '...';
  let lo = 0;
  let hi = rawCaption.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${prefix}${escapeHtml(rawCaption.slice(0, mid))}${suffix}`;
    if (candidate.length <= MAX_TG_CAPTION_LEN) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const mediaCaption =
    lo > 0 ? `${prefix}${escapeHtml(rawCaption.slice(0, lo))}${suffix}` : headerHtml;
  const remainder = rawCaption.slice(lo);

  const overflowTexts = [];
  let idx = 0;
  while (idx < remainder.length) {
    let end = Math.min(idx + MAX_TG_TEXT_LEN, remainder.length);
    while (end > idx + 1 && escapeHtml(remainder.slice(idx, end)).length > MAX_TG_TEXT_LEN) {
      end -= Math.max(1, Math.floor((end - idx) / 8));
    }
    overflowTexts.push(escapeHtml(remainder.slice(idx, end)));
    idx = end;
  }

  return { mediaCaption, overflowTexts };
}

/**
 * Format timestamp as short 12-hour time (e.g. "5:47 PM") using optional TZ.
 * @param {number} timestampMs
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatShortTime(timestampMs, timeZone = process.env.TZ) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const date = new Date(timestampMs);
  const opts = { hour: 'numeric', minute: '2-digit', hour12: true };
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat('en-US', { ...opts, timeZone }).format(date);
    } catch {
      // Invalid TZ env value -> fall back to host timezone.
    }
  }
  return new Intl.DateTimeFormat('en-US', opts).format(date);
}

function resolveSenderDisplay(senderLabel, fromMe) {
  const isOutgoing = Boolean(fromMe) || senderLabel === '[You]';
  return {
    icon: isOutgoing ? '📤' : '📥',
    displayName: isOutgoing ? 'You' : senderLabel || 'Unknown',
  };
}

/**
 * Format clean Telegram HTML header showing direction icon, sender label, and short time.
 */
export function formatMediaHeaderHtml({
  senderLabel,
  fromMe = false,
  timestampMs,
  timeZone,
} = {}) {
  const { icon, displayName } = resolveSenderDisplay(senderLabel, fromMe);
  const timeStr = timestampMs ? formatShortTime(timestampMs, timeZone) : '';
  return timeStr
    ? `${icon} <b>${escapeHtml(displayName)}</b> · ${escapeHtml(timeStr)}`
    : `${icon} <b>${escapeHtml(displayName)}</b>`;
}

function buildSizeWarningHtml({ senderLabel, fromMe, timestampMs, mediaInfo }) {
  const { displayName } = resolveSenderDisplay(senderLabel, fromMe);
  const timeStr = timestampMs ? formatShortTime(timestampMs) : '';
  const who = timeStr
    ? `<b>${escapeHtml(displayName)}</b> (${escapeHtml(timeStr)})`
    : `<b>${escapeHtml(displayName)}</b>`;
  const sizeLabel =
    mediaInfo.fileLength > 0
      ? `${(mediaInfo.fileLength / (1024 * 1024)).toFixed(1)} MB`
      : '&gt;50 MB';
  let text =
    `⚠️ ${who} sent a file exceeding Telegram's 50 MB limit.\n` +
    `File: <code>${escapeHtml(mediaInfo.fileName)}</code> (${sizeLabel})`;
  if (mediaInfo.caption) {
    text += `\n\nCaption:\n${escapeHtml(mediaInfo.caption.slice(0, 3500))}`;
  }
  return text;
}

function isTooLargeError(err, tooLargeFlag) {
  return (
    Boolean(tooLargeFlag) ||
    err instanceof MediaTooLargeError ||
    err?.error instanceof MediaTooLargeError ||
    err?.cause instanceof MediaTooLargeError
  );
}

/**
 * Create concurrency-bounded media streamer for Telegram Forum Topics.
 */
export function createMediaUploader({
  bot,
  downloadFn = downloadMediaMessage,
  maxConcurrency = 1,
}) {
  const semaphore = new Semaphore(maxConcurrency);

  async function dispatchMedia(chatId, topicId, mediaInfo, inputFile, mediaCaption, signal) {
    const baseOpts = { message_thread_id: topicId };
    const captionedOpts = {
      ...baseOpts,
      caption: mediaCaption,
      parse_mode: 'HTML',
    };

    switch (mediaInfo.type) {
      case 'imageMessage':
        if (mediaInfo.fileLength > MAX_TG_PHOTO_BYTES) {
          return bot.api.sendDocument(chatId, inputFile, captionedOpts, signal);
        }
        return bot.api.sendPhoto(chatId, inputFile, captionedOpts, signal);
      case 'videoMessage':
        return bot.api.sendVideo(chatId, inputFile, captionedOpts, signal);
      case 'audioMessage':
        return mediaInfo.isPtt
          ? bot.api.sendVoice(chatId, inputFile, captionedOpts, signal)
          : bot.api.sendAudio(chatId, inputFile, captionedOpts, signal);
      case 'documentMessage':
        return bot.api.sendDocument(chatId, inputFile, captionedOpts, signal);
      case 'stickerMessage':
        try {
          return await bot.api.sendSticker(chatId, inputFile, baseOpts, signal);
        } catch (err) {
          const desc = err?.description || err?.message || '';
          if (err?.error_code === 400 && !/message thread not found/i.test(desc)) {
            return bot.api.sendDocument(chatId, inputFile, captionedOpts, signal);
          }
          throw err;
        }
      default:
        return bot.api.sendDocument(chatId, inputFile, captionedOpts, signal);
    }
  }

  async function sendMediaToTopic({
    chatId,
    topicId,
    mediaInfo,
    senderLabel,
    fromMe = false,
    timestampMs,
  }) {
    if (mediaInfo.fileLength > MAX_TG_FILE_BYTES) {
      await bot.api.sendMessage(
        chatId,
        buildSizeWarningHtml({ senderLabel, fromMe, timestampMs, mediaInfo }),
        { message_thread_id: topicId, parse_mode: 'HTML' },
      );
      return;
    }

    const headerHtml = formatMediaHeaderHtml({ senderLabel, fromMe, timestampMs });
    const { mediaCaption, overflowTexts } = splitCaptionParts(
      headerHtml,
      mediaInfo.caption,
    );

    await semaphore.run(async () => {
      let tooLargeErr = null;
      const abortController = new AbortController();

      async function* streamSupplier() {
        const rawStream = await downloadFn(mediaInfo.unwrappedMsg, 'stream', {});
        const limiter = createByteLimitTransform(MAX_TG_FILE_BYTES);
        rawStream.on('error', (err) => limiter.destroy(err));
        rawStream.pipe(limiter);
        try {
          for await (const chunk of limiter) {
            yield chunk;
          }
        } catch (err) {
          if (err instanceof MediaTooLargeError) {
            tooLargeErr = err;
            abortController.abort(err);
          }
          throw err;
        } finally {
          rawStream.destroy?.();
          limiter.destroy?.();
        }
      }

      const inputFile = new InputFile(streamSupplier, mediaInfo.fileName);

      try {
        await dispatchMedia(
          chatId,
          topicId,
          mediaInfo,
          inputFile,
          mediaCaption,
          abortController.signal,
        );
      } catch (err) {
        if (isTooLargeError(err, tooLargeErr)) {
          await bot.api.sendMessage(
            chatId,
            buildSizeWarningHtml({ senderLabel, fromMe, timestampMs, mediaInfo }),
            { message_thread_id: topicId, parse_mode: 'HTML' },
          );
          return;
        }
        throw err;
      }

      for (const chunk of overflowTexts) {
        await bot.api.sendMessage(chatId, chunk, {
          message_thread_id: topicId,
          parse_mode: 'HTML',
        });
      }
    });
  }

  return { sendMediaToTopic };
}
