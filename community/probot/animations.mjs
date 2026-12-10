// @LeewayProBot buy-feed animations (community/probot/README.md, "Buy feed"). The feed asks for 'buy' (the gold BUY loop)
// or 'burn' (the ember BUY & BURN loop, for the team's buy-and-burn only); this module sends the matching silent MP4 with
// sendAnimation (Telegram shows it as a GIF) and the post's HTML as the caption.
//
// Rules:
// - The first post of each animation uploads the file (multipart); Telegram's file_id from that answer is cached in the
//   data dir (buys-media.json, keyed by the file's sha256), and every later post reuses it instead of uploading again.
//   A cached id Telegram no longer accepts is dropped and the file is uploaded once more.
// - A caption longer than Telegram's 1024 characters (counted as Telegram counts them: the text after the HTML tags are
//   parsed) is not sent as an animation: send() returns false and the runner posts the plain text message instead. Single
//   buys always fit (about 400 visible characters); a batch of a busy minute usually does not, and goes out as text.
// - Any other failure also returns false, so the runner falls back to the text message and a buy is never lost. The one
//   exception is a 429 (Too Many Requests): it is thrown, because a text message would hit the same limit; the feed keeps
//   the post queued and retries it.
// - This module only sends where the runner tells it to; the runner checks the chat (PROBOT_BUY_CHATS) first.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJsonAtomic } from '../contest/lib.mjs';

export const ASSETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets');
export const ANIMATIONS = Object.freeze({
  buy: Object.freeze({ file: 'buy.mp4', width: 640, height: 640, duration: 3 }),
  burn: Object.freeze({ file: 'burn.mp4', width: 640, height: 640, duration: 3 }),
});
export const CAPTION_MAX = 1024;

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
/** The caption length Telegram counts: HTML tags removed, entities decoded, in UTF-16 code units. */
export const captionLength = (html) => String(html).replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (m) => ENTITIES[m]).length;

const isRateLimit = (e) => /Too Many Requests|retry after|\b429\b/i.test(String(e?.message || ''));
const isBadFileId = (e) => /file|identifier|wrong remote|HTTP URL content|wrong type/i.test(String(e?.message || ''));

/** Multipart Bot API call (the first upload of a file). The token only goes into the URL; errors never include it. */
export function makeTelegramUpload(token, fetchImpl = globalThis.fetch) {
  return async function upload(method, fields, file) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) fd.append(k, String(v));
    fd.append(file.field, new Blob([file.bytes], { type: file.type }), file.name);
    let r;
    try { r = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body: fd, signal: AbortSignal.timeout(60_000) }); } catch (e) { throw new Error(`telegram ${method}: network error (${e.name})`); }
    let j;
    try { j = await r.json(); } catch { throw new Error(`telegram ${method}: HTTP ${r.status}`); }
    if (!j.ok) throw new Error(`telegram ${method}: ${String(j.description || r.status).slice(0, 200)}`);
    return j.result;
  };
}

/**
 * @param {object} o
 * @param {Function} o.api         JSON Bot API call (contest/lib.mjs makeTelegram)
 * @param {Function} o.upload      multipart Bot API call (makeTelegramUpload)
 * @param {string|null} [o.cacheFile]  where the file_ids are kept (null = memory)
 * @param {string} [o.assetsDir], [o.log]
 * @returns {{ send(chatId, html, kind): Promise<boolean>, cache(): object, stats: object }}
 */
export function createAnimationSender({ api, upload, cacheFile = null, assetsDir = ASSETS_DIR, log = () => {} }) {
  let cache = {};
  if (cacheFile) { try { cache = readJson(cacheFile, {}) || {}; } catch { cache = {}; } }
  const files = new Map(); // kind -> { bytes, sha } | null (unreadable)
  const stats = { animations: 0, uploads: 0, reused: 0, textFallbacks: 0 };
  const save = () => { if (cacheFile) { try { writeJsonAtomic(cacheFile, cache); } catch (e) { log(`animation cache write failed: ${String(e.message).slice(0, 120)}`); } } };

  function asset(kind) {
    if (!files.has(kind)) {
      try { const bytes = fs.readFileSync(path.join(assetsDir, ANIMATIONS[kind].file)); files.set(kind, { bytes, sha: crypto.createHash('sha256').update(bytes).digest('hex') }); } catch (e) { log(`animation ${kind} unreadable (${String(e.message).slice(0, 100)}): posting text`); files.set(kind, null); }
    }
    return files.get(kind);
  }

  /** -> true when the animation went out with the caption; false when the runner should post the text instead. */
  async function send(chatId, html, kind) {
    const spec = ANIMATIONS[kind];
    if (!spec) return false;
    if (captionLength(html) > CAPTION_MAX) { stats.textFallbacks++; return false; }
    const a = asset(kind);
    if (!a) { stats.textFallbacks++; return false; }
    const fields = { chat_id: String(chatId), caption: html, parse_mode: 'HTML', width: spec.width, height: spec.height, duration: spec.duration };
    const hit = cache[kind]?.sha256 === a.sha && typeof cache[kind]?.fileId === 'string' ? cache[kind].fileId : null;
    if (hit) {
      try { await api('sendAnimation', { ...fields, animation: hit }); stats.animations++; stats.reused++; return true; } catch (e) {
        if (isRateLimit(e)) throw e;
        if (!isBadFileId(e)) { log(`sendAnimation failed (${String(e.message).slice(0, 140)}): posting text`); stats.textFallbacks++; return false; }
        log(`cached ${kind} animation refused (${String(e.message).slice(0, 100)}): uploading it again`);
        delete cache[kind]; save();
      }
    }
    try {
      const m = await upload('sendAnimation', fields, { field: 'animation', name: spec.file, type: 'video/mp4', bytes: a.bytes });
      stats.animations++; stats.uploads++;
      const fileId = m?.animation?.file_id || m?.document?.file_id || m?.video?.file_id || null;
      if (typeof fileId === 'string' && fileId.length) { cache[kind] = { fileId, sha256: a.sha, savedAt: new Date().toISOString() }; save(); }
      return true;
    } catch (e) {
      if (isRateLimit(e)) throw e;
      log(`sendAnimation upload failed (${String(e.message).slice(0, 140)}): posting text`);
      stats.textFallbacks++; return false;
    }
  }

  return { send, cache: () => cache, stats };
}
