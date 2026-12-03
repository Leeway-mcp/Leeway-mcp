#!/usr/bin/env node
// Leeway contest bot: Telegram long polling, private chats only.
//   CONTEST_BOT_TOKEN=<secret> CONTEST_OWNER_CHAT_ID=<owner user id> node contest/bot.mjs
// The token is read from env only and is never printed, logged or written.
// Storage (gitignored): data/<id>/entries.json (atomic writes), state.json (polling offset, early close),
// events.jsonl (append-only, hash-chained audit log). Telegram ids and usernames stay local, never published.
// Public: site/contest/status.json (written on start and on /close) for the site and its "enter" button.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { getAddress, isAddress, zeroAddress } from 'viem';
import {
  HERE, appendEvent, buildPublicList, dataDirFor, escapeHtml as esc, excludedSet, isChannelMember as memberCheck, listHashOf, loadConfig,
  makeTelegram, readJson, shortAddr, writeJsonAtomic, writeStatus,
} from './lib.mjs';

export const DEFAULT_SITE_DIR = path.resolve(HERE, '..', '..', 'site', 'contest');
export const RATE_LIMIT = { max: 5, windowMs: 60_000 };

const fmtLeft = (ms) => {
  if (ms <= 0) return 'closed';
  const m = Math.floor(ms / 60000); const d = Math.floor(m / 1440); const h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${Math.max(1, m)}m`;
};
const fmtTime = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/**
 * @param {object} o
 * @param {object} o.cfg       loaded config (loadConfig)
 * @param {string} o.dataDir   where entries/state/events live
 * @param {string} o.token     bot token (only used to build the API URL; never logged)
 * @param {Function} [o.fetchImpl]  injectable fetch (tests use a fake Telegram API)
 * @param {Function} [o.now]   injectable clock, ms
 * @param {string|null} [o.siteDir] where site/contest/status.json is written (null = do not write)
 * @param {Function} [o.log]   logger (never receives the token)
 */
export function createBot({ cfg, dataDir, token, siteDir = DEFAULT_SITE_DIR, fetchImpl = globalThis.fetch, now = Date.now, log = console.log }) {
  const files = {
    entries: path.join(dataDir, 'entries.json'),
    state: path.join(dataDir, 'state.json'),
    events: path.join(dataDir, 'events.jsonl'),
    publicList: path.join(dataDir, 'entries-public.json'),
    commit: path.join(dataDir, 'commit.json'),
  };
  const owner = String(cfg.ownerChatId ?? '');
  let botUrl = null;
  const hits = new Map(); // userId -> [timestamps]; in memory, resets on restart (fine for a soft limit)

  const loadEntries = () => readJson(files.entries, { contest: cfg.id, entries: {} });
  const loadState = () => readJson(files.state, { offset: 0, closedAt: null });
  const saveState = (s) => writeJsonAtomic(files.state, s);

  const api = makeTelegram(token, fetchImpl);
  const reply = (chatId, html) => api('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true })
    .catch((e) => log(`reply failed: ${e.message}`));

  /** Effective close time: early close by the owner, else config.closesAt. */
  const closedAtIso = (state = loadState()) => state.closedAt || new Date(Date.parse(cfg.closesAt)).toISOString();
  const isOpen = (t = now()) => t >= Date.parse(cfg.opensAt) && t < Date.parse(closedAtIso()) && !fs.existsSync(files.commit);
  const publishStatus = () => writeStatus(siteDir, cfg, { closesAt: closedAtIso(), ...(botUrl && { botUrl }) });

  const rateLimited = (userId, t) => {
    const xs = (hits.get(userId) || []).filter((x) => t - x < RATE_LIMIT.windowMs);
    xs.push(t); hits.set(userId, xs);
    return xs.length > RATE_LIMIT.max ? xs.length : 0;
  };

  const isChannelMember = (userId) => memberCheck(api, cfg.channel, userId);

  const rulesText = () => [
    '<b>Leeway · first $LEEWAY tokens giveaway</b>',
    '',
    `${esc(cfg.winners)} winners get <b>${esc(cfg.prizeTokens)} $LEEWAY</b> each, sent on Robinhood Chain.`,
    `Open: ${esc(fmtTime(new Date(cfg.opensAt).toISOString()))} → ${esc(fmtTime(closedAtIso()))}`,
    '',
    '<b>How to enter</b>',
    `1. Join the channel ${esc(cfg.channel)} and stay until entries close (membership is checked again then)`,
    '2. Send <code>/enter 0xYourWalletAddress</code> here (a wallet you control on Robinhood Chain)',
    '3. Check with /status. You can change your wallet until the contest closes.',
    '',
    'One entry per person. No purchase necessary. Winners are drawn with a public, verifiable method from a future block hash.',
    '',
    '⚠️ The team never DMs you first and never asks for a seed phrase, private key or payment.',
    cfg.rulesUrl ? `\nFull rules: ${esc(cfg.rulesUrl)}` : '',
  ].join('\n');

  async function cmdEnter(msg, arg) {
    // The window uses Telegram's send time (msg.date), so a message sent before the close still counts
    // if the bot processes it a little later (backlog, restart).
    const userId = msg.from.id; const t = Number.isFinite(msg.date) ? msg.date * 1000 : now();
    if (t < Date.parse(cfg.opensAt)) return `The contest opens ${esc(fmtTime(new Date(cfg.opensAt).toISOString()))}.`;
    if (!isOpen(t)) return 'The contest is closed. No new entries or changes.';
    if (!arg) return 'Send your wallet like this: <code>/enter 0xYourWalletAddress</code>';
    let wallet;
    const raw = arg.trim();
    try { if (!isAddress(raw, { strict: true })) throw new Error('bad'); wallet = getAddress(raw); } catch { return 'That is not a valid EVM address. Send <code>/enter 0x…</code> with your 42-character wallet address.'; }
    if (wallet === zeroAddress) return 'The zero address cannot receive tokens. Send your own wallet.';
    if (wallet.toLowerCase() === cfg.token.toLowerCase()) return 'That is the $LEEWAY token contract, not a wallet. Send your own wallet.';
    if (excludedSet(cfg).has(wallet.toLowerCase())) return 'That address cannot take part (burn, pool or project address). Send your own wallet.';

    let member;
    try { member = await isChannelMember(userId); } catch (e) {
      log(`membership check failed: ${e.message}`);
      return 'I could not check your channel membership right now. Please try again in a minute.';
    }
    if (!member) return `Please join ${esc(cfg.channel)} first, then send /enter again.`;

    const store = loadEntries(); const key = String(userId); const lower = wallet.toLowerCase();
    const holder = Object.values(store.entries).find((e) => e.wallet.toLowerCase() === lower);
    if (holder && String(holder.userId) !== key) return 'That wallet is already registered by another participant. Use a wallet of your own.';
    const prev = store.entries[key];
    if (prev && prev.wallet.toLowerCase() === lower) return `You are already entered with <code>${esc(shortAddr(wallet))}</code>. Good luck!`;
    const at = new Date(t).toISOString();
    store.entries[key] = { userId, username: msg.from.username ?? null, wallet, enteredAt: prev?.enteredAt ?? at, updatedAt: at };
    writeJsonAtomic(files.entries, store);
    appendEvent(files.events, { at, type: prev ? 'change' : 'enter', userId, wallet, ...(prev && { from: prev.wallet }) });
    return prev
      ? `Wallet updated to <code>${esc(shortAddr(wallet))}</code>. Your original entry time is kept.`
      : `You are in! Entry wallet: <code>${esc(shortAddr(wallet))}</code>\nCheck any time with /status. Good luck!`;
  }

  function cmdStatus(msg) {
    const e = loadEntries().entries[String(msg.from.id)];
    const left = Date.parse(closedAtIso()) - now();
    const timeLine = now() < Date.parse(cfg.opensAt) ? `Opens ${esc(fmtTime(new Date(cfg.opensAt).toISOString()))}.` : left > 0 ? `Time left: ${esc(fmtLeft(left))}.` : 'The contest is closed.';
    if (!e) return `You have not entered yet. Send <code>/enter 0xYourWalletAddress</code>.\n${timeLine}`;
    return `Your entry: <code>${esc(shortAddr(e.wallet))}</code>, entered ${esc(fmtTime(e.enteredAt))}.\n${timeLine}`;
  }

  function cmdOwner(cmd) {
    const store = loadEntries(); const n = Object.keys(store.entries).length;
    if (cmd === '/stats') return `Entries: <b>${n}</b>. ${isOpen() ? `Open, closes ${esc(fmtTime(closedAtIso()))}.` : 'Closed.'}`;
    if (cmd === '/close') {
      const state = loadState();
      if (!isOpen()) return `Already closed at ${esc(fmtTime(closedAtIso(state)))}.`;
      state.closedAt = new Date(now()).toISOString(); saveState(state);
      appendEvent(files.events, { at: state.closedAt, type: 'close', entries: n });
      try { publishStatus(); } catch (e) { log(`status.json write failed: ${e.message}`); }
      return `Closed early at ${esc(fmtTime(state.closedAt))} with <b>${n}</b> entries. Next: <code>node contest/draw.mjs recheck</code>, then <code>commit</code>.`;
    }
    if (cmd === '/export') {
      if (fs.existsSync(files.commit)) return 'Already committed: entries-public.json is frozen and was not touched.';
      const open = isOpen();
      const list = buildPublicList(cfg, store.entries, open ? null : closedAtIso());
      writeJsonAtomic(files.publicList, list);
      const h = listHashOf(list);
      appendEvent(files.events, { at: new Date(now()).toISOString(), type: 'export', count: list.count, sha256: h });
      return `Wrote entries-public.json (${list.count} wallets${open ? ', contest still open: preview only' : ''}).\nList SHA-256: <code>${h}</code>\n(Preview only: the recheck before commit may still remove non-members.)`;
    }
    return null;
  }

  /** Handles one Telegram update. Returns the reply HTML (or null when ignored). */
  async function handleUpdate(update) {
    const msg = update.message;
    if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot || typeof msg.text !== 'string') return null;
    const t = now();
    const n = rateLimited(msg.from.id, t);
    if (n) {
      if (n === RATE_LIMIT.max + 1) await reply(msg.chat.id, 'Too many messages. Please wait a minute and try again.');
      return null; // stay silent after the first warning
    }
    const m = msg.text.trim().match(/^(\/[a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    const cmd = m ? m[1].toLowerCase() : null; const arg = m?.[2]?.trim() || '';
    let html;
    if (cmd === '/start' || cmd === '/rules' || cmd === '/help') html = rulesText();
    else if (cmd === '/enter') html = await cmdEnter(msg, arg);
    else if (cmd === '/status') html = cmdStatus(msg);
    else if (['/stats', '/close', '/export'].includes(cmd)) html = owner && String(msg.from.id) === owner ? cmdOwner(cmd) : 'That command is for the contest owner only.';
    else html = 'I only understand /rules, /enter, /status.';
    await reply(msg.chat.id, html);
    return html;
  }

  /** One long-poll round. The offset is persisted after each update, so a restart never replays or skips. */
  async function pollOnce({ timeout = 30 } = {}) {
    const state = loadState();
    const updates = await api('getUpdates', { offset: state.offset || undefined, timeout, allowed_updates: ['message'] });
    for (const u of updates) {
      try { await handleUpdate(u); } catch (e) { log(`update ${u.update_id} failed: ${e.message}`); }
      const s = loadState(); s.offset = u.update_id + 1; saveState(s);
    }
    return updates.length;
  }

  /** getMe, then publish site/contest/status.json with botUrl and the effective close time. */
  async function start() {
    const me = await api('getMe', {});
    if (me?.username) botUrl = `https://t.me/${me.username}`;
    try { publishStatus(); } catch (e) { log(`status.json write failed: ${e.message}`); }
    log(`contest bot @${me.username} running for "${cfg.id}" (${cfg.channel}); owner ${owner ? 'set' : 'NOT set'}`);
    return me;
  }

  async function run({ signal } = {}) {
    await start();
    let backoff = 1000;
    while (!signal?.aborted) {
      try { await pollOnce(); backoff = 1000; } catch (e) {
        log(`poll error: ${e.message}; retrying in ${backoff / 1000}s`);
        await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  return { handleUpdate, pollOnce, start, run, api, isOpen, files, loadEntries, loadState };
}

// CLI entry point
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.CONTEST_BOT_TOKEN;
  if (!token) { console.error('Set CONTEST_BOT_TOKEN (the bot token is read from env only).'); process.exit(1); }
  const cfg = loadConfig(process.env.CONTEST_CONFIG || undefined);
  if (!/^\d+$/.test(String(cfg.ownerChatId))) console.error('warning: CONTEST_OWNER_CHAT_ID is not set; owner commands are disabled.');
  const siteDir = process.env.CONTEST_SITE_DIR === 'none' ? null : process.env.CONTEST_SITE_DIR || DEFAULT_SITE_DIR;
  const bot = createBot({ cfg, dataDir: process.env.CONTEST_DATA_DIR || dataDirFor(cfg), token, siteDir });
  const ac = new AbortController();
  process.on('SIGINT', () => { ac.abort(); process.exit(0); });
  process.on('SIGTERM', () => { ac.abort(); process.exit(0); });
  bot.run({ signal: ac.signal }).catch((e) => { console.error(e.message); process.exit(1); });
}
