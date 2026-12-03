#!/usr/bin/env node
// Leeway community bot: Telegram long polling, private chats only. One bot, several feature modules:
//   contest/commands.mjs     /start /rules /enter /status, owner /stats /close /export
//   quests/bot-module.mjs    /link /github /survey /points /quests /stop /resume, owner /season /announce_survey
//                            (enabled from the CLI when quests/config.json exists; in code with createBot({ quests }))
//   bounties/bot-module.mjs  /bounties                       (CLI: when bounties/bounties.json exists; BOUNTIES_DISABLED=1 turns it off)
//   holders/bot-module.mjs   /holder, owner /holders, chat_member + chat_join_request updates of the holders chat
//                                                            (CLI: when holders/config.json exists; HOLDERS_DISABLED=1)
//   info/bot-module.mjs      /burns /roadmap /verify         (CLI: always; INFO_DISABLED=1)
//   CONTEST_BOT_TOKEN=<secret> CONTEST_OWNER_CHAT_ID=<owner user id> node contest/bot.mjs
// The token is read from env only and is never printed, logged or written.
// Storage (gitignored): data/<id>/entries.json (atomic writes), state.json (polling offset, early close),
// events.jsonl (append-only, hash-chained audit log). Telegram ids and usernames stay local, never published.
// Public: site/contest/status.json (written on start and on /close) for the site and its "enter" button.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { HERE, dataDirFor, loadConfig, makeTelegram, readJson, writeJsonAtomic, writeStatus } from './lib.mjs';
import { createContestModule } from './commands.mjs';

export const DEFAULT_SITE_DIR = path.resolve(HERE, '..', '..', 'site', 'contest');
export const RATE_LIMIT = { max: 5, windowMs: 60_000 };

// The quests module is optional: loaded at import time when the file exists, so createBot stays synchronous.
let questsImport = null;
if (fs.existsSync(path.resolve(HERE, '..', 'quests', 'bot-module.mjs'))) {
  try { questsImport = await import('../quests/bot-module.mjs'); } catch (e) { console.error(`quests module failed to load: ${e.message}`); }
}
// Same pattern for the other optional modules.
const optionalImport = async (dir) => {
  if (!fs.existsSync(path.resolve(HERE, '..', dir, 'bot-module.mjs'))) return null;
  try { return await import(`../${dir}/bot-module.mjs`); } catch (e) { console.error(`${dir} module failed to load: ${e.message}`); return null; }
};
const bountiesImport = await optionalImport('bounties');
const holdersImport = await optionalImport('holders');
const infoImport = await optionalImport('info');

/**
 * @param {object} o
 * @param {object} o.cfg       loaded config (loadConfig)
 * @param {string} o.dataDir   where entries/state/events live
 * @param {string} o.token     bot token (only used to build the API URL; never logged)
 * @param {Function} [o.fetchImpl]  injectable fetch (tests use a fake Telegram API)
 * @param {Function} [o.now]   injectable clock, ms
 * @param {string|null} [o.siteDir] where site/contest/status.json is written (null = do not write)
 * @param {Function} [o.log]   logger (never receives the token)
 * @param {object|null} [o.quests]  quests module options ({ qcfg, survey, dataDir, siteDir, githubFetch, ... }); null = off
 * @param {object|null} [o.bounties] bounties module options ({ reg, dataDir }); null = off
 * @param {object|null} [o.holders]  holders module options ({ hcfg, dataDir, chain }); null = off
 * @param {object|null} [o.info]     info module options ({ rpcUrl, rpcFetch, roadmapFile, burnsSnapshotFile, cacheMs }); null = off
 */
export function createBot({
  cfg, dataDir, token, siteDir = DEFAULT_SITE_DIR, fetchImpl = globalThis.fetch, now = Date.now, log = console.log, quests = null,
  bounties = null, holders = null, info = null,
}) {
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

  const loadState = () => readJson(files.state, { offset: 0, closedAt: null });
  const saveState = (s) => writeJsonAtomic(files.state, s);

  const api = makeTelegram(token, fetchImpl);
  const reply = (chatId, html, extra = {}) => api('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true, ...extra })
    .catch((e) => log(`reply failed: ${e.message}`));
  const isOwner = (userId) => Boolean(owner) && String(userId) === owner;

  let contest = null;
  const publishStatus = () => writeStatus(siteDir, cfg, { closesAt: contest.closedAtIso(), ...(botUrl && { botUrl }) });
  const ctx = { cfg, files, api, reply, now, log, owner, isOwner, loadState, saveState, publishStatus };
  contest = createContestModule(ctx);
  const modules = [contest];
  let questsModule = null;
  if (quests) {
    if (!questsImport) throw new Error('quests module (community/quests/bot-module.mjs) is not available');
    questsModule = questsImport.createQuestsModule({ ...ctx, ...quests, contestCfg: cfg });
    modules.push(questsModule);
  }
  const optional = {};
  for (const [name, opts, imp, factory] of [
    ['bounties', bounties, bountiesImport, 'createBountiesModule'],
    ['holders', holders, holdersImport, 'createHoldersModule'],
    ['info', info, infoImport, 'createInfoModule'],
  ]) {
    if (!opts) continue;
    if (!imp) throw new Error(`${name} module (community/${name}/bot-module.mjs) is not available`);
    optional[name] = imp[factory]({ ...ctx, questsStore: questsModule?.store ?? null, ...opts });
    modules.push(optional[name]);
  }
  const extraUpdates = [...new Set(modules.flatMap((m) => m.updateTypes || []))];

  const commands = new Map(); const ownerCommands = new Map();
  for (const m of modules) {
    for (const [k, f] of Object.entries(m.commands || {})) commands.set(k, f);
    for (const [k, f] of Object.entries(m.ownerCommands || {})) ownerCommands.set(k, f);
  }
  const helpList = modules.flatMap((m) => m.help || []).join(', ');

  const rateLimited = (userId, t) => {
    const xs = (hits.get(userId) || []).filter((x) => t - x < RATE_LIMIT.windowMs);
    xs.push(t); hits.set(userId, xs);
    return xs.length > RATE_LIMIT.max ? xs.length : 0;
  };

  /** A handler returns a string, or { html, markup } for an inline keyboard. */
  const send = async (chatId, out) => {
    if (out === null || out === undefined) return null;
    const html = typeof out === 'string' ? out : out.html;
    await reply(chatId, html, typeof out === 'object' && out.markup ? { reply_markup: out.markup } : {});
    return html;
  };

  async function handleCallback(cq) {
    if (!cq.from || cq.from.is_bot || cq.message?.chat?.type !== 'private' || typeof cq.data !== 'string') return null;
    const answer = (text) => api('answerCallbackQuery', { callback_query_id: cq.id, ...(text && { text }) }).catch((e) => log(`answerCallbackQuery failed: ${e.message}`));
    if (rateLimited(cq.from.id, now())) { await answer('Too many messages. Please wait a minute.'); return null; }
    for (const m of modules) {
      if (!m.onCallback) continue;
      const r = await m.onCallback(cq);
      if (r === null || r === undefined) continue;
      await answer(r.toast);
      return send(cq.message.chat.id, r.out ?? null);
    }
    await answer();
    return null;
  }

  /** Handles one Telegram update. Returns the reply HTML (or null when ignored). */
  async function handleUpdate(update) {
    if (update.callback_query) return handleCallback(update.callback_query);
    if (update.chat_join_request) {
      for (const m of modules) if (m.onJoinRequest) { try { await m.onJoinRequest(update.chat_join_request); } catch (e) { log(`chat_join_request failed: ${e.message}`); } }
      return null;
    }
    if (update.chat_member) {
      for (const m of modules) if (m.onChatMember) { try { await m.onChatMember(update.chat_member); } catch (e) { log(`chat_member failed: ${e.message}`); } }
      return null;
    }
    const msg = update.message;
    if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot || typeof msg.text !== 'string') return null;
    const t = now();
    const n = rateLimited(msg.from.id, t);
    if (n) {
      if (n === RATE_LIMIT.max + 1) await reply(msg.chat.id, 'Too many messages. Please wait a minute and try again.');
      return null; // stay silent after the first warning
    }
    const m = msg.text.trim().match(/^(\/[a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    const cmd = m ? m[1].toLowerCase() : null; const arg = m?.[2]?.trim() || '';
    for (const mod of modules) if (mod.observe) { try { mod.observe(msg, cmd); } catch (e) { log(`observe failed: ${e.message}`); } }
    let out = null;
    if (cmd && ownerCommands.has(cmd)) out = isOwner(msg.from.id) ? await ownerCommands.get(cmd)(msg, arg) : 'That command is for the contest owner only.';
    else if (cmd && commands.has(cmd)) out = await commands.get(cmd)(msg, arg);
    else {
      if (!cmd) for (const mod of modules) { if (!mod.onText) continue; out = await mod.onText(msg); if (out !== null && out !== undefined) break; }
      if (out === null || out === undefined) out = `I only understand ${helpList}.`;
    }
    return send(msg.chat.id, out);
  }

  /** One long-poll round. The offset is persisted after each update, so a restart never replays or skips. */
  async function pollOnce({ timeout = 30 } = {}) {
    const state = loadState();
    const updates = await api('getUpdates', { offset: state.offset || undefined, timeout, allowed_updates: ['message', 'callback_query', ...extraUpdates] });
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
    for (const m of modules) if (m.start) { try { await m.start(); } catch (e) { log(`${m.name || 'module'} start failed: ${e.message}`); } }
    log(`contest bot @${me.username} running for "${cfg.id}" (${cfg.channel}); owner ${owner ? 'set' : 'NOT set'}${questsModule ? '; quests on' : ''}${Object.keys(optional).map((k) => `; ${k} on`).join('')}`);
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

  return {
    handleUpdate, pollOnce, start, run, api, isOpen: contest.isOpen, files, loadEntries: contest.loadEntries, loadState, quests: questsModule,
    bounties: optional.bounties ?? null, holders: optional.holders ?? null, info: optional.info ?? null,
  };
}

// CLI entry point
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.CONTEST_BOT_TOKEN;
  if (!token) { console.error('Set CONTEST_BOT_TOKEN (the bot token is read from env only).'); process.exit(1); }
  const cfg = loadConfig(process.env.CONTEST_CONFIG || undefined);
  if (!/^\d+$/.test(String(cfg.ownerChatId))) console.error('warning: CONTEST_OWNER_CHAT_ID is not set; owner commands are disabled.');
  const siteDir = process.env.CONTEST_SITE_DIR === 'none' ? null : process.env.CONTEST_SITE_DIR || DEFAULT_SITE_DIR;
  let quests = null;
  if (questsImport && process.env.QUESTS_DISABLED !== '1') {
    try { quests = questsImport.questsOptionsFromEnv(process.env); } catch (e) { console.error(`quests disabled: ${e.message}`); }
  }
  const fromEnv = (imp, fn, flag) => {
    if (!imp || process.env[flag] === '1') return null;
    try { return imp[fn](process.env); } catch (e) { console.error(`${flag.replace('_DISABLED', '').toLowerCase()} disabled: ${e.message}`); return null; }
  };
  const bounties = fromEnv(bountiesImport, 'bountiesOptionsFromEnv', 'BOUNTIES_DISABLED');
  const holders = fromEnv(holdersImport, 'holdersOptionsFromEnv', 'HOLDERS_DISABLED');
  const info = infoImport && process.env.INFO_DISABLED !== '1' ? {} : null;
  const bot = createBot({ cfg, dataDir: process.env.CONTEST_DATA_DIR || dataDirFor(cfg), token, siteDir, quests, bounties, holders, info });
  const ac = new AbortController();
  process.on('SIGINT', () => { ac.abort(); process.exit(0); });
  process.on('SIGTERM', () => { ac.abort(); process.exit(0); });
  bot.run({ signal: ac.signal }).catch((e) => { console.error(e.message); process.exit(1); });
}
