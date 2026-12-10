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
// PROBOT_SET_MENU=0 (do not replace the command menu at start), PROBOT_RPC_URL (Robinhood Chain RPC).
//
// Behaviour:
//   private chats: every command; other text gets a short pointer to /help (and a warning when it looks like a seed
//                  phrase or a private key; the text itself is never logged or stored).
//   groups:        commands only (/cmd or /cmd@LeewayProBot; /cmd@OtherBot is ignored), and a short hello when the bot is
//                  mentioned. Nothing else, no greetings on join, no replies to old messages after a restart.
//   never first:   every message goes to the chat the update came from, as an answer to it. No broadcast, no DM.
//   rate limits:   per user, per group, per group and command (a repeat within 30 s is dropped), and overall.
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from '../rewards/lib.mjs';
import { makeTelegram, readJson, writeJsonAtomic } from '../contest/lib.mjs';
import { limiter } from '../ops/lib/net.mjs';
import { createSources } from './sources.mjs';
import { CREW_ONLY, PUBLIC_MENU, createPublicCommands } from './commands.mjs';
import { BOT_USERNAME, redact } from './lib.mjs';
import { BIP39_ENGLISH } from './bip39-english.mjs';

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
 */
export function createProBot(o) {
  const now = o.now || Date.now;
  const token = String(o.token || '');
  const rawLog = o.log || ((m) => console.log(`[probot] ${m}`));
  const log = (m) => rawLog(redact(m, token));
  const front = o.front || createPublicCommands({ sources: createSources({ now, log, ...(o.sources || {}) }), now });
  const api = makeTelegram(token, o.fetchImpl || globalThis.fetch);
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

  /** The only way this bot sends a message: to the chat of the update it answers. */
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
    try { await api('sendMessage', body); stats.replies++; } catch (e) { log(`reply failed: ${String(e.message).slice(0, 160)}`); }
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
      await answer(chat, null, 'Too many messages. Please wait a minute and try again.');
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

  async function run(cmd, arg) {
    if (cmd === '/start') { const p = front.startPayload(arg); return p ? p() : front.start(); }
    if (front.commands[cmd]) return front.commands[cmd]();
    if (CREW_ONLY.includes(cmd)) return front.crewSoon();
    return null;
  }

  async function onMessage(msg) {
    const chat = msg.chat; const from = msg.from;
    if (!chat || !from || from.is_bot || typeof msg.text !== 'string') { stats.ignored++; return null; }
    const group = isGroup(chat);
    if (!group && chat.type !== 'private') { stats.ignored++; return null; } // channels
    if (group && Number.isInteger(msg.date) && now() / 1000 - msg.date > LIMITS.staleGroupSec) { stats.ignored++; return null; }
    const text = msg.text.trim();
    const m = text.match(/^(\/[a-z_]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/i);
    const me = (username || expected).toLowerCase();
    if (m) {
      if (m[2] && m[2].toLowerCase() !== me) { stats.ignored++; return null; } // a command for another bot
      const cmd = m[1].toLowerCase();
      const known = cmd === '/start' || front.commands[cmd] || CREW_ONLY.includes(cmd);
      if (group && !known) { stats.ignored++; return null; } // unknown commands in groups: silence
      if (await limitedUser(from, chat)) return null;
      if (limitedGroup(chat, cmd)) return null;
      let out;
      try { out = known ? await run(cmd, (m[3] || '').slice(0, 64)) : null; } catch (e) {
        log(`command ${cmd} failed: ${String(e.message).slice(0, 160)}`);
        out = 'Something went wrong on my side. Please try again in a minute.';
      }
      if (!out) out = `I don't know that command. Here is what I can do: /help`;
      return answer(chat, msg.message_id, out);
    }
    if (group) {
      const mentioned = text.toLowerCase().includes(`@${me}`)
        || (Array.isArray(msg.entities) && msg.entities.some((e) => e.type === 'mention' && text.slice(e.offset, e.offset + e.length).toLowerCase() === `@${me}`));
      if (!mentioned) { stats.ignored++; return null; }
      if (await limitedUser(from, chat)) return null;
      if (limitedGroup(chat, '@mention')) return null;
      return answer(chat, msg.message_id, '👋 Hi! I\'m the official Leeway bot. Try /burns, /bounty, /release, /guard or /faq, or /help for everything.');
    }
    if (await limitedUser(from, chat)) return null;
    if (looksSecret(text)) {
      return answer(chat, msg.message_id, '⚠️ <b>That looks like a seed phrase or a private key.</b> Never send it to anyone, including this bot and anyone claiming to be Leeway. Delete the message now, and if it is a real one, move your funds to a new wallet. I did not store or log it.');
    }
    return answer(chat, msg.message_id, 'I\'m a bot and I answer commands. Try /start or /help.');
  }

  async function onCallback(cq) {
    const reply = (text, alert = false) => api('answerCallbackQuery', { callback_query_id: cq.id, ...(text && { text, show_alert: alert }) }).catch((e) => log(`answerCallbackQuery failed: ${String(e.message).slice(0, 120)}`));
    const chat = cq.message?.chat;
    if (!cq.from || cq.from.is_bot || !chat || typeof cq.data !== 'string' || !(isGroup(chat) || chat.type === 'private')) { await reply(); stats.ignored++; return null; }
    if (userLimit.hit(String(cq.from.id))) { stats.dropped++; await reply('Too many taps. Please wait a minute.'); return null; }
    if (isGroup(chat) && limitedGroup(chat, cq.data)) { await reply('Just posted above ☝️'); return null; }
    let r = null;
    try { r = await front.onCallback(cq.data); } catch (e) { log(`button ${cq.data.slice(0, 20)} failed: ${String(e.message).slice(0, 160)}`); r = { toast: 'Something went wrong. Please try again in a minute.' }; }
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
    stats.ignored++;
    return null;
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
    const updates = await api('getUpdates', { offset: offset || undefined, timeout, allowed_updates: ['message', 'callback_query'] });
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
    if (o.setMenu !== false) {
      try { await api('setMyCommands', { commands: PUBLIC_MENU.map(([command, description]) => ({ command, description })) }); } catch (e) { log(`setMyCommands failed: ${String(e.message).slice(0, 120)}`); }
    }
    beat();
    log(`bot @${me.username} polling (bot-only mode: public commands; Crew Pass not served here)`);
    return me;
  }

  async function runLoop({ signal } = {}) {
    await start();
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

  return { handleUpdate, pollOnce, start, run: runLoop, api, stats, front };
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
  const bot = createProBot({
    token, username: env.PROBOT_USERNAME || BOT_USERNAME, stateFile: dataDir ? path.join(dataDir, 'state.json') : null, heartbeatFile,
    setMenu: env.PROBOT_SET_MENU !== '0', sources: { ...(env.PROBOT_RPC_URL && { rpcUrl: env.PROBOT_RPC_URL }) },
  });
  const ac = new AbortController();
  const stop = () => { ac.abort(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  bot.run({ signal: ac.signal }).catch((e) => { console.error(`[probot] ${redact(e.message, token)}`); process.exit(1); });
}
