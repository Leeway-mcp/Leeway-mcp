#!/usr/bin/env node
// @LeewayProBot, bot-only mode: the public commands (probot/commands.mjs) on Telegram long polling, without the Crew Pass
// service. docs/OPS-DEPLOY.md part 2a runs it as a container; when the Crew Pass service starts later it takes over the
// same token (it serves the same commands), and this service is stopped first: one poller per token.
//
//   PROBOT_TOKEN=<secret> node probot/bot.mjs           run (the token from the environment only; never printed or logged)
//   node probot/bot.mjs --health                         exit 0 when the running bot polled Telegram in the last 3 minutes
//
// Env: PROBOT_TOKEN (required), PROBOT_USERNAME (default LeewayProBot: refuses to run a token of another bot),
// PROBOT_DATA_DIR (keeps the polling offset; default: memory only), PROBOT_HEARTBEAT (file touched after each poll),
// PROBOT_SET_MENU=0 (do not replace the command menu at start), PROBOT_RPC_URL (Robinhood Chain RPC), the buy feed's
// PROBOT_BUY_* settings (probot/buys.mjs; off unless PROBOT_BUY_CHATS lists group chat ids), and the chat guard's
// PROBOT_GUARD_* settings (probot/chatguard.mjs; off unless PROBOT_GUARD_CHATS lists group chat ids; CREW_OWNER_ID gets
// its impersonation notices).
//
// Behaviour:
//   private chats: every command; other text gets a short pointer to /help (and a warning when it looks like a seed
//                  phrase or a private key; the text itself is never logged or stored).
//   groups:        commands only (/cmd or /cmd@LeewayProBot; /cmd@OtherBot is ignored), and a short hello when the bot is
//                  mentioned. Nothing else, no greetings on join, no replies to old messages after a restart.
//                  /chatid answers group admins only (the id to put in PROBOT_BUY_CHATS); /buys exists only in the chats
//                  of PROBOT_BUY_CHATS.
//   never first:   every reply goes to the chat the update came from, as an answer to it. No broadcast, no DM. The
//                  exceptions are the buy feed, which posts only to the group chats listed in PROBOT_BUY_CHATS, and the
//                  chat guard, which acts only in the group chats of PROBOT_GUARD_CHATS (and may notify CREW_OWNER_ID).
//   chat guard:    in PROBOT_GUARD_CHATS only (probot/chatguard.mjs): every group message is checked first (seed phrases
//                  and keys deleted, fake contract addresses answered with /ca, scam links of new members deleted, staff-
//                  like names of new members flagged, a batched welcome); /guard status|muted|on|off and /warn for group admins.
//   rate limits:   per user, per group, per group and command (a repeat within 30 s is dropped), and overall.
//   language:      every answer is in the language of the user it answers (Telegram's from.language_code: zh* -> Simplified
//                  Chinese, ko* -> Korean, else English; probot/i18n.mjs), read from each update: nothing is stored.
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from '../rewards/lib.mjs';
import { makeTelegram, readJson, writeJsonAtomic } from '../contest/lib.mjs';
import { limiter } from '../ops/lib/net.mjs';
import { createSources } from './sources.mjs';
import { CA_ALIASES, CREW_ONLY, PUBLIC_MENUS, createPublicCommands, isCaTrigger } from './commands.mjs';
import { langOfUser, tr } from './i18n.mjs';
import { BOT_USERNAME, redact } from './lib.mjs';
import { BIP39_ENGLISH } from './bip39-english.mjs';
import { createBuyFeedFromEnv } from './buys.mjs';
import { createAnimationSender, makeTelegramUpload } from './animations.mjs';
import { createChatGuardFromEnv } from './chatguard.mjs';

export const LIMITS = Object.freeze({
  user: { max: 6, windowMs: 60_000 }, // commands + button presses per Telegram user
  group: { max: 10, windowMs: 60_000 }, // replies per group chat
  groupRepeatMs: 30_000, // the same command (or button) in the same group
  global: { max: 600, windowMs: 60_000 }, // replies in all (Telegram allows about 30 a second)
  staleGroupSec: 15 * 60, // group messages older than this (a backlog after a restart) are not answered
});
export const HEALTH_MAX_AGE_MS = 3 * 60_000;

const BIP39 = new Set(BIP39_ENGLISH);
/**
 * Looks like a seed phrase or a private key: a 64-hex string, or a run of at least 12 BIP-39 words in a row. The text
 * is normalised first (NFKC, lower case; numbering, punctuation, dashes and line breaks become spaces), so "1. abandon
 * 2. ability …", "my seed: …", a trailing period or words joined by dashes are caught too (red team AO P3-2).
 */
export const looksSecret = (s) => {
  const t = String(s).normalize('NFKC').trim();
  if (/(^|[^0-9a-f])(0x)?[0-9a-f]{64}([^0-9a-f]|$)/i.test(t)) return true;
  let run = 0;
  for (const w of t.toLowerCase().split(/[^a-z]+/)) {
    if (!w) continue;
    run = BIP39.has(w) ? run + 1 : 0;
    if (run >= 12) return true;
  }
  return false;
};

/**
 * @param {object} o
 * @param {string} o.token          bot token (only used in API URLs; redacted from every log line)
 * @param {object} [o.front]        createPublicCommands() (default: built from createSources(o.sources))
 * @param {object} [o.sources]      createSources() options when front is not given
 * @param {Function} [o.fetchImpl]  Telegram fetch (tests: a fake Bot API)
 * @param {Function} [o.now], [o.log]
 * @param {string} [o.username]     expected bot username (default LeewayProBot); getMe must match
 * @param {string|null} [o.stateFile]   polling offset file (null = memory)
 * @param {string|null} [o.heartbeatFile]
 * @param {boolean} [o.setMenu]     setMyCommands at start (default true)
 * @param {object} [o.buys]         the buy feed (probot/buys.mjs), default front.buys; null = off (/buys does not exist)
 * @param {object|false} [o.animations] the buy posts' animation sender (probot/animations.mjs); default one built on this
 *                                  token and fetch, caching Telegram file_ids in o.animationCacheFile; false = text only
 * @param {string|null} [o.animationCacheFile]
 * @param {object|null} [o.chatGuard] the chat guard (probot/chatguard.mjs), default front.chatGuard; null/absent = off
 */
export function createProBot(o) {
  const now = o.now || Date.now;
  const token = String(o.token || '');
  const rawLog = o.log || ((m) => console.log(`[probot] ${m}`));
  const log = (m) => rawLog(redact(m, token));
  const front = o.front || createPublicCommands({ sources: createSources({ now, log, ...(o.sources || {}) }), now, buys: o.buys || null });
  const buys = o.buys || front.buys || null;
  const guard = o.chatGuard || front.chatGuard || null;
  const api = makeTelegram(token, o.fetchImpl || globalThis.fetch);
  /** What the chat guard gets from this runner: the Telegram client, the bot's own id, and the /ca text. */
  const guardIo = { api, botId: Number(token.split(':')[0]) || null, contract: (lang = 'en') => front.contract(lang).text };
  const animations = o.animations === false ? null : o.animations || createAnimationSender({ api, upload: makeTelegramUpload(token, o.fetchImpl || globalThis.fetch), cacheFile: o.animationCacheFile || null, log });
  let lastPollOkAt = null; let lastPollConflictAt = -Infinity;
  const expected = String(o.username || BOT_USERNAME).replace(/^@/, '');
  let username = o.username ? expected : null; // learned from getMe at start
  const userLimit = limiter(LIMITS.user.max, LIMITS.user.windowMs, now);
  const groupLimit = limiter(LIMITS.group.max, LIMITS.group.windowMs, now);
  const globalLimit = limiter(LIMITS.global.max, LIMITS.global.windowMs, now);
  const lastInGroup = new Map(); // `${chat}|${cmd}` -> ms
  const warned = new Map(); // user id -> when "too many" was last sent (private chats only)
  const stats = { updates: 0, replies: 0, dropped: 0, ignored: 0 };
  let offset = 0;
  if (o.stateFile) offset = Number(readJson(o.stateFile, { offset: 0 }).offset) || 0;
  let globalWarnedAt = -Infinity;

  const isGroup = (chat) => chat?.type === 'group' || chat?.type === 'supergroup';
  const markup = (buttons) => (buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {});

  /** The single sendMessage call of this module: used by answer() and by post() (the buy feed's configured chats). */
  const sendMessage = (body) => api('sendMessage', body);

  /**
   * The buy feed's only way out: a group chat listed in PROBOT_BUY_CHATS (checked here again), never a user, never another
   * chat. Throws on refusal or a Telegram error, so the feed keeps the post queued. With opts.animation ('buy' | 'burn')
   * the post goes out as that animation with the text as its caption; when that is not possible (caption over 1024
   * characters, any Telegram error but a 429) it falls back to the plain text message, so a buy is never lost.
   */
  async function post(chatId, text, opts = {}) {
    if (!buys || !buys.isBuyChat(chatId) || !/^-\d+$/.test(String(chatId))) throw new Error('refused: not a configured buy chat');
    if (opts?.animation && animations && (await animations.send(String(chatId), text, opts.animation))) { stats.posts = (stats.posts || 0) + 1; return; }
    await sendMessage({ chat_id: String(chatId), text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    stats.posts = (stats.posts || 0) + 1;
  }
  /** False while another process polls this token (409 in the last 2 minutes) or polling has not worked yet. */
  const pollHealthy = () => lastPollOkAt !== null && now() - lastPollConflictAt > 2 * 60_000 && now() - lastPollOkAt < HEALTH_MAX_AGE_MS;

  /** A group admin (creator or administrator), or an anonymous admin posting as the group itself. Errors count as no. */
  async function isGroupAdmin(msg) {
    if (msg.sender_chat && msg.sender_chat.id === msg.chat.id) return true;
    try {
      const m = await api('getChatMember', { chat_id: msg.chat.id, user_id: msg.from.id });
      return m?.status === 'creator' || m?.status === 'administrator';
    } catch (e) { log(`getChatMember failed: ${String(e.message).slice(0, 120)}`); return false; }
  }
  function chatIdReply(chat) {
    const on = buys?.isBuyChat(chat.id);
    return [
      '🆔 <b>This chat\'s id</b>',
      '',
      `<code>${String(chat.id).replace(/[^0-9-]/g, '')}</code>`,
      '',
      on ? 'Live $LEEWAY buy posts are on in this chat.' : 'Live $LEEWAY buy posts are off in this chat. The server admin turns them on by adding this id to PROBOT_BUY_CHATS (docs/OPS-DEPLOY.md, 2a.8).',
    ].join('\n');
  }

  /** The only way this bot answers: to the chat of the update it answers. */
  async function answer(chat, replyTo, out) {
    if (!out) return null;
    if (globalLimit.hit('all')) {
      stats.dropped++;
      if (now() - globalWarnedAt > LIMITS.global.windowMs) { globalWarnedAt = now(); log('overall reply limit reached: dropping replies for a minute'); }
      return null;
    }
    const text = typeof out === 'string' ? out : out.text;
    const body = {
      chat_id: chat.id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      ...(isGroup(chat) && replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      ...markup(typeof out === 'string' ? null : out.buttons),
    };
    try { await sendMessage(body); stats.replies++; } catch (e) { log(`reply failed: ${String(e.message).slice(0, 160)}`); }
    return text;
  }

  /** Per-user limit; over it a private chat gets one warning a minute, a group gets nothing. -> true when refused. */
  let prunedAt = -Infinity;
  /** The in-memory maps stay small: entries older than their window are dropped once a minute (red team AO P3-7). */
  function pruneMaps() {
    const t = now();
    if (t - prunedAt < 60_000) return;
    prunedAt = t;
    for (const [k, at] of warned) if (t - at >= LIMITS.user.windowMs) warned.delete(k);
    for (const [k, at] of lastInGroup) if (t - at >= LIMITS.groupRepeatMs) lastInGroup.delete(k);
  }
  async function limitedUser(from, chat) {
    if (!userLimit.hit(String(from.id))) return false;
    stats.dropped++;
    if (!isGroup(chat) && now() - (warned.get(from.id) ?? -Infinity) >= LIMITS.user.windowMs) {
      warned.set(from.id, now());
      await answer(chat, null, tr(langOfUser(from))('pb.tooMany'));
    }
    return true;
  }
  /** Group limits: replies per group, and the same command in the same group within 30 s. -> true when refused. */
  function limitedGroup(chat, key) {
    if (!isGroup(chat)) return false;
    const k = `${chat.id}|${key}`;
    const last = lastInGroup.get(k);
    if (last !== undefined && now() - last < LIMITS.groupRepeatMs) { stats.dropped++; return true; }
    if (groupLimit.hit(String(chat.id))) { stats.dropped++; return true; }
    lastInGroup.set(k, now());
    if (lastInGroup.size > 5000) for (const [kk, t] of lastInGroup) if (now() - t >= LIMITS.groupRepeatMs) lastInGroup.delete(kk);
    return false;
  }

  async function run(cmd, arg, lang = 'en') {
    if (cmd === '/start') { const p = front.startPayload(arg); return p ? p(lang) : front.start(lang); }
    if (front.commands[cmd]) return front.commands[cmd](lang);
    if (CREW_ONLY.includes(cmd)) return front.crewSoon(lang);
    return null;
  }

  /** The chat guard sees every message of its groups first; { stop } means it handled the message (nothing else runs). */
  async function guardMessage(msg, opts) {
    if (!guard || !isGroup(msg?.chat) || !guard.active(msg.chat.id)) return null;
    try { return await guard.onMessage(msg, guardIo, opts); } catch (e) { log(`chat guard failed: ${String(e.message).slice(0, 160)}`); return null; }
  }
  /** /guard status|muted|on|off and /warn in a group: group admins only (anyone else: /warn is silence, /guard is the extension info). */
  const guardCommand = (group, cmd, arg) => !!guard && group && (cmd === '/warn' || (cmd === '/guard' && /^(status|muted|on|off)$/i.test(String(arg || '').trim())));

  async function onMessage(msg, { edited = false } = {}) {
    const g = await guardMessage(msg, { edited });
    if (g?.stop || edited) { if (!g?.stop) stats.ignored++; return null; }
    const chat = msg.chat; const from = msg.from;
    // an anonymous group admin writes as the group itself (from = @GroupAnonymousBot, sender_chat = the group)
    const anonAdmin = !!(chat && msg.sender_chat && msg.sender_chat.id === chat.id);
    if (!chat || !from || (from.is_bot && !anonAdmin) || typeof msg.text !== 'string') { stats.ignored++; return null; }
    const group = isGroup(chat);
    const lang = langOfUser(from); const t = tr(lang); // in groups too: the language of the member who wrote
    if (!group && chat.type !== 'private') { stats.ignored++; return null; } // channels
    if (group && Number.isInteger(msg.date) && now() / 1000 - msg.date > LIMITS.staleGroupSec) { stats.ignored++; return null; }
    const text = msg.text.trim();
    const m = text.match(/^(\/[a-z_]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/i);
    const me = (username || expected).toLowerCase();
    if (m) {
      if (m[2] && m[2].toLowerCase() !== me) { stats.ignored++; return null; } // a command for another bot
      const cmd = m[1].toLowerCase();
      if (guardCommand(group, cmd, m[3])) {
        if (await limitedUser(from, chat)) return null;
        if (await isGroupAdmin(msg)) {
          let r = null;
          try { r = await guard.command(msg, cmd, String(m[3] || '').slice(0, 64), guardIo); } catch (e) { log(`chat guard command failed: ${String(e.message).slice(0, 160)}`); }
          return r?.text ? answer(chat, msg.message_id, r.buttons?.length ? { text: r.text, buttons: r.buttons } : r.text) : null;
        }
        if (cmd === '/warn') { stats.ignored++; return null; } // not an admin: silence
      }
      // group-only extras: /chatid (admins only, the id for PROBOT_BUY_CHATS) and /buys (only in the buy feed's chats)
      const extra = group && (cmd === '/chatid' || (cmd === '/buys' && !!buys?.isBuyChat(chat.id)));
      const known = cmd === '/start' || front.commands[cmd] || CREW_ONLY.includes(cmd) || extra;
      if (group && !known) { stats.ignored++; return null; } // unknown commands in groups: silence
      if (await limitedUser(from, chat)) return null;
      if (extra && cmd === '/chatid' && !(await isGroupAdmin(msg))) { stats.ignored++; return null; } // not an admin: silence
      if (limitedGroup(chat, CA_ALIASES.includes(cmd) ? '/ca' : cmd)) return null;
      let out;
      try {
        out = cmd === '/chatid' && extra ? chatIdReply(chat) : cmd === '/buys' && extra ? await buys.buysReply(chat.id) : known ? await run(cmd, (m[3] || '').slice(0, 64), lang) : null;
      } catch (e) {
        log(`command ${cmd} failed: ${String(e.message).slice(0, 160)}`);
        out = t('pb.failed');
      }
      if (!out) out = t('pb.unknown');
      return answer(chat, msg.message_id, out);
    }
    if (isCaTrigger(text)) { // a message that is exactly "ca": the contract address, like /ca (same group limit)
      if (await limitedUser(from, chat)) return null;
      if (limitedGroup(chat, '/ca')) return null;
      return answer(chat, msg.message_id, front.contract(lang));
    }
    if (group) {
      const mentioned = text.toLowerCase().includes(`@${me}`)
        || (Array.isArray(msg.entities) && msg.entities.some((e) => e.type === 'mention' && text.slice(e.offset, e.offset + e.length).toLowerCase() === `@${me}`));
      if (!mentioned) { stats.ignored++; return null; }
      if (await limitedUser(from, chat)) return null;
      if (limitedGroup(chat, '@mention')) return null;
      return answer(chat, msg.message_id, t('pb.mention'));
    }
    if (await limitedUser(from, chat)) return null;
    if (looksSecret(text)) {
      return answer(chat, msg.message_id, t('pb.secret'));
    }
    return answer(chat, msg.message_id, t('pb.notCommand'));
  }

  async function onCallback(cq) {
    const reply = (text, alert = false) => api('answerCallbackQuery', { callback_query_id: cq.id, ...(text && { text, show_alert: alert }) }).catch((e) => log(`answerCallbackQuery failed: ${String(e.message).slice(0, 120)}`));
    const chat = cq.message?.chat;
    if (!cq.from || cq.from.is_bot || !chat || typeof cq.data !== 'string' || !(isGroup(chat) || chat.type === 'private')) { await reply(); stats.ignored++; return null; }
    const lang = langOfUser(cq.from); const t = tr(lang);
    if (userLimit.hit(String(cq.from.id))) { stats.dropped++; await reply(t('pb.tooManyTaps')); return null; }
    if (cq.data.startsWith('cg:')) { // the chat guard's "Approve" button (group admins only, checked by the guard)
      let r = { toast: '' };
      if (guard && isGroup(chat)) { try { r = await guard.onCallback(cq, guardIo); } catch (e) { log(`chat guard button failed: ${String(e.message).slice(0, 160)}`); r = { toast: t('pb.failedShort') }; } }
      await reply(r.toast || undefined, !!r.alert);
      return r.toast || null;
    }
    if (isGroup(chat) && limitedGroup(chat, cq.data)) { await reply(t('pb.justPosted')); return null; }
    let r = null;
    try { r = await front.onCallback(cq.data, lang); } catch (e) { log(`button ${cq.data.slice(0, 20)} failed: ${String(e.message).slice(0, 160)}`); r = { toast: t('pb.failedShort') }; }
    if (!r) { await reply(); stats.ignored++; return null; }
    await reply(r.toast, !!r.alert);
    return r.out ? answer(chat, null, r.out) : (r.toast || null);
  }

  /** One update. Returns the reply text (or the popup text for a button), or null when nothing was sent. */
  async function handleUpdate(u) {
    stats.updates++;
    pruneMaps();
    if (u?.callback_query) return onCallback(u.callback_query);
    if (u?.message) return onMessage(u.message);
    if (u?.edited_message) return onMessage(u.edited_message, { edited: true }); // only the chat guard looks at edits
    if (u?.chat_member && guard && isGroup(u.chat_member.chat)) {
      try { return await guard.onChatMember(u.chat_member, guardIo); } catch (e) { log(`chat guard failed: ${String(e.message).slice(0, 160)}`); return null; }
    }
    stats.ignored++;
    return null;
  }

  /** Telegram update types: messages and buttons; with the chat guard on also edited messages and chat_member (joins). */
  const allowedUpdates = () => ['message', 'callback_query', ...(guard?.allowedUpdates || [])];
  /** The chat guard's clock (batched welcome, removing its warnings after a minute), every 5 s while polling. -> stop() */
  function startGuard({ signal } = {}) {
    if (!guard?.enabled) return () => {};
    const t = setInterval(() => { guard.tick(guardIo).catch((e) => log(`chat guard tick failed: ${String(e.message).slice(0, 120)}`)); }, 5000);
    t.unref?.();
    const stop = () => clearInterval(t);
    signal?.addEventListener?.('abort', stop, { once: true });
    return stop;
  }

  function saveOffset() {
    if (o.stateFile) { try { writeJsonAtomic(o.stateFile, { offset }); } catch (e) { log(`state write failed: ${String(e.message).slice(0, 120)}`); } }
  }
  function beat() {
    if (!o.heartbeatFile) return;
    try { fs.writeFileSync(o.heartbeatFile, String(now())); } catch (e) { log(`heartbeat write failed: ${String(e.message).slice(0, 120)}`); }
  }

  /** One long-poll round; the offset is saved after each update, so a restart never replays or skips one. */
  async function pollOnce({ timeout = 30 } = {}) {
    let updates;
    try { updates = await api('getUpdates', { offset: offset || undefined, timeout, allowed_updates: allowedUpdates() }); } catch (e) {
      if (/Conflict/i.test(String(e.message))) lastPollConflictAt = now();
      throw e;
    }
    lastPollOkAt = now();
    beat();
    for (const u of updates) {
      try { await handleUpdate(u); } catch (e) { log(`update failed: ${String(e.message).slice(0, 160)}`); }
      offset = u.update_id + 1; saveOffset();
    }
    return updates.length;
  }

  async function start() {
    const me = await api('getMe', {});
    if (String(me?.username || '').toLowerCase() !== expected.toLowerCase()) throw new Error(`this token belongs to @${me?.username}, not @${expected} (PROBOT_USERNAME)`);
    username = me.username;
    if (Number.isSafeInteger(me?.id)) guardIo.botId = me.id;
    if (o.setMenu !== false) {
      // the default menu (English), then the same commands for Telegram apps set to Chinese and to Korean
      for (const lang of ['en', 'zh', 'ko']) {
        const body = { commands: PUBLIC_MENUS[lang].map(([command, description]) => ({ command, description })), ...(lang === 'en' ? {} : { language_code: lang }) };
        try { await api('setMyCommands', body); } catch (e) { log(`setMyCommands${lang === 'en' ? '' : ` (${lang})`} failed: ${String(e.message).slice(0, 120)}`); }
      }
    }
    beat();
    log(`bot @${me.username} polling (bot-only mode: public commands; Crew Pass not served here)`);
    return me;
  }

  async function runLoop({ signal } = {}) {
    await start();
    startGuard({ signal });
    let backoff = 1000;
    while (!signal?.aborted) {
      try { await pollOnce(); backoff = 1000; } catch (e) {
        const msg = String(e.message);
        log(/Conflict/i.test(msg) ? 'poll error: 409 Conflict, another process polls this token (stop it: one poller per token)' : `poll error: ${msg.slice(0, 160)}`);
        log(`retrying in ${backoff / 1000}s`);
        await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  return { handleUpdate, pollOnce, start, run: runLoop, api, stats, front, buys, chatGuard: guard, post, pollHealthy, startGuard, allowedUpdates, guardTick: () => (guard ? guard.tick(guardIo) : Promise.resolve(0)) };
}

/** --health: the heartbeat file is younger than HEALTH_MAX_AGE_MS. */
export function healthy(file, nowMs = Date.now()) {
  try { return nowMs - Number(fs.readFileSync(file, 'utf8')) < HEALTH_MAX_AGE_MS; } catch { return false; }
}

if (isMain(import.meta.url)) {
  const env = process.env;
  const heartbeatFile = env.PROBOT_HEARTBEAT || null;
  if (process.argv.includes('--health')) {
    const ok = heartbeatFile && healthy(heartbeatFile);
    console.log(ok ? 'ok' : 'stale');
    process.exit(ok ? 0 : 1);
  }
  const token = env.PROBOT_TOKEN || '';
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) { console.error('[probot] Set PROBOT_TOKEN (the @LeewayProBot token, from the environment only).'); process.exit(1); }
  for (const k of ['RADAR_BOT_TOKEN', 'CONTEST_BOT_TOKEN', 'HOLDERS_BOT_TOKEN', 'OPS_TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_TOKEN']) {
    if (env[k] && String(env[k]).split(':')[0] === token.split(':')[0]) { console.error(`[probot] PROBOT_TOKEN is the same bot as ${k}: @LeewayProBot has its own token`); process.exit(1); }
  }
  const dataDir = env.PROBOT_DATA_DIR || null;
  if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
  // the buy feed (off unless PROBOT_BUY_CHATS is set): posts through bot.post(), only while this process holds the token
  let bot = null;
  const buys = createBuyFeedFromEnv({
    env, dataDir, send: (chatId, text, opts) => bot.post(chatId, text, opts), canPost: () => !!bot && bot.pollHealthy(),
    log: (m) => console.log(`[probot] buys: ${redact(m, token)}`),
  });
  // the chat guard (off unless PROBOT_GUARD_CHATS is set): acts only in those group chats
  const guard = createChatGuardFromEnv({ env, dataDir, log: (m) => console.log(`[probot] ${redact(m, token)}`) });
  bot = createProBot({
    token, username: env.PROBOT_USERNAME || BOT_USERNAME, chatGuard: guard, stateFile: dataDir ? path.join(dataDir, 'state.json') : null, heartbeatFile,
    animationCacheFile: dataDir ? path.join(dataDir, 'buys-media.json') : null,
    setMenu: env.PROBOT_SET_MENU !== '0', sources: { ...(env.PROBOT_RPC_URL && { rpcUrl: env.PROBOT_RPC_URL }) }, buys,
  });
  const ac = new AbortController();
  const stop = () => { ac.abort(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  bot.run({ signal: ac.signal }).catch((e) => { console.error(`[probot] ${redact(e.message, token)}`); process.exit(1); });
  if (buys) buys.run({ signal: ac.signal }).catch((e) => console.error(`[probot] buys stopped: ${redact(String(e.message), token)}`));
}
