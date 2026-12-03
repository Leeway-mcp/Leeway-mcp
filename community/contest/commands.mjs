// Contest command handlers (/start /rules /enter /status, owner /stats /close /export), as a bot module.
// bot.mjs is only the transport (Telegram, rate limit, dispatch, polling); every feature is a module like this
// one: { commands, ownerCommands, help, observe?, onText?, onCallback? }. See quests/bot-module.mjs for the other.
import fs from 'node:fs';
import {
  appendEvent, buildPublicList, checkWallet, escapeHtml as esc, isChannelMember as memberCheck, listHashOf, readJson,
  shortAddr, writeJsonAtomic,
} from './lib.mjs';

export const fmtLeft = (ms) => {
  if (ms <= 0) return 'closed';
  const m = Math.floor(ms / 60000); const d = Math.floor(m / 1440); const h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${Math.max(1, m)}m`;
};
export const fmtTime = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/** Telegram send time (msg.date) in ms, falling back to the clock. */
export const sentAt = (msg, now) => (Number.isFinite(msg?.date) ? msg.date * 1000 : now());

/**
 * @param {object} ctx  { cfg, files, api, now, log, loadState, saveState, publishStatus }
 */
export function createContestModule(ctx) {
  const { cfg, files, api, now, log, loadState, saveState, publishStatus } = ctx;
  const loadEntries = () => readJson(files.entries, { contest: cfg.id, entries: {} });
  const closedAtIso = (state = loadState()) => state.closedAt || new Date(Date.parse(cfg.closesAt)).toISOString();
  const isOpen = (t = now()) => t >= Date.parse(cfg.opensAt) && t < Date.parse(closedAtIso()) && !fs.existsSync(files.commit);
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
    const userId = msg.from.id; const t = sentAt(msg, now);
    if (t < Date.parse(cfg.opensAt)) return `The contest opens ${esc(fmtTime(new Date(cfg.opensAt).toISOString()))}.`;
    if (!isOpen(t)) return 'The contest is closed. No new entries or changes.';
    if (!arg) return 'Send your wallet like this: <code>/enter 0xYourWalletAddress</code>';
    const chk = checkWallet(arg, cfg);
    if (chk.error === 'invalid') return 'That is not a valid EVM address. Send <code>/enter 0x…</code> with your 42-character wallet address.';
    if (chk.error === 'zero') return 'The zero address cannot receive tokens. Send your own wallet.';
    if (chk.error === 'token') return 'That is the $LEEWAY token contract, not a wallet. Send your own wallet.';
    if (chk.error === 'excluded') return 'That address cannot take part (burn, pool or project address). Send your own wallet.';
    const { wallet } = chk;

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

  function cmdStats() {
    const n = Object.keys(loadEntries().entries).length;
    return `Entries: <b>${n}</b>. ${isOpen() ? `Open, closes ${esc(fmtTime(closedAtIso()))}.` : 'Closed.'}`;
  }
  function cmdClose() {
    const n = Object.keys(loadEntries().entries).length;
    const state = loadState();
    if (!isOpen()) return `Already closed at ${esc(fmtTime(closedAtIso(state)))}.`;
    state.closedAt = new Date(now()).toISOString(); saveState(state);
    appendEvent(files.events, { at: state.closedAt, type: 'close', entries: n });
    try { publishStatus(); } catch (e) { log(`status.json write failed: ${e.message}`); }
    return `Closed early at ${esc(fmtTime(state.closedAt))} with <b>${n}</b> entries. Next: <code>node contest/draw.mjs recheck</code>, then <code>commit</code>.`;
  }
  function cmdExport() {
    if (fs.existsSync(files.commit)) return 'Already committed: entries-public.json is frozen and was not touched.';
    const open = isOpen();
    const list = buildPublicList(cfg, loadEntries().entries, open ? null : closedAtIso());
    writeJsonAtomic(files.publicList, list);
    const h = listHashOf(list);
    appendEvent(files.events, { at: new Date(now()).toISOString(), type: 'export', count: list.count, sha256: h });
    return `Wrote entries-public.json (${list.count} wallets${open ? ', contest still open: preview only' : ''}).\nList SHA-256: <code>${h}</code>\n(Preview only: the recheck before commit may still remove non-members.)`;
  }

  return {
    name: 'contest',
    help: ['/rules', '/enter', '/status'],
    commands: { '/start': rulesText, '/rules': rulesText, '/help': rulesText, '/enter': cmdEnter, '/status': cmdStatus },
    ownerCommands: { '/stats': cmdStats, '/close': cmdClose, '/export': cmdExport },
    isOpen, loadEntries, closedAtIso,
  };
}
