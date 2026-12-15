// Out-of-band ledger head anchor in the Telegram owner chat (1.5.2). When a Telegram owner chat is configured, the server
// keeps one pinned message there that names the ledger's head (entry seq and hash), with an HMAC keyed from the bot token:
//   - at start it reads the pinned message (getChat -> pinned_message) before it serves anything, and hands the head it
//     names to policy.js (setTelegramAnchor): a ledger shorter than it, or different at its entry, is a rewind (kind
//     `telegram`), handled like the head copies outside the state folder (spending stops until the owner runs
//     `leeway-mcp ledger acknowledge-rewind`);
//   - then, and after ledger writes (at most once a minute), it edits that message to the current head (or posts and pins
//     one), never to an earlier head (only an acknowledged rewind moves it back).
// Telegram unreachable at start: the server does not wait for it (a timeout), checks against the local head copies only,
// says so (WARNING, doctor), and tries again every 5 minutes; a later read that shows a rewind stops spending from then.
//
// What this adds: an agent running as the server's OS user can rewrite the ledger, ledger.head.json and the head copies
// outside the state folder, but not a message the bot pinned in the owner's chat, unless it can use the bot token. What it
// does not: an agent that reads the bot token (the server's environment, the MCP client config) can edit or unpin the
// message too. Keep the token where the agent cannot read it (docs/AGENT_PROOF.md). Writes between the last pin update
// and a rewind (up to a minute of entries) are not covered. One anchor per bot and chat: use one bot per install.
import crypto from 'node:crypto';
import path from 'node:path';
import { onLedgerAppend, ledgerChainState, ledgerRewind, setTelegramAnchor, telegramAnchor, ledgerLogFile } from './policy.js';
import { telegramTrustedNow, ownerTrustTag, ownerChainNow } from './owner.js';

const env = process.env;
const token = () => String(env.LEEWAY_TELEGRAM_BOT_TOKEN ?? '').trim();
const chatId = () => String(env.LEEWAY_TELEGRAM_CHAT_ID ?? '').trim();
/** True when a Telegram owner chat is configured (bot token and chat id). */
export const anchorConfigured = () => Boolean(token() && chatId());
/** At most one pin update per this many ms (the first after a quiet minute goes out at once). */
export const MIN_INTERVAL_MS = 60_000;
/** How long the start waits for Telegram before it goes on with the local head copies only. */
export const START_TIMEOUT_MS = 5_000;
const RETRY_MS = 5 * 60_000;
// the anchor line: ledger id, entry seq, entry hash, time, who could make owner decisions when it was pinned
// (owner.js ownerTrustTag), `o` + 16 hex of the owner state chain head then (ownerstate.js; default ledger path), MAC
const LINE_RE = /^LWA1 ([0-9a-f]{16}) (\d{1,15}) ([0-9a-f]{64}) (\S{1,40})(?: (k[0-9a-f]{16}|u|n))?(?: o([0-9a-f]{16}))? ([A-Za-z0-9_-]{43})$/m;

const api = async (method, body, timeoutMs = 15_000) => {
  const r = await fetch(`https://api.telegram.org/bot${token()}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  return r.json();
};
const norm = (f) => (process.platform === 'win32' ? path.resolve(f).toLowerCase() : path.resolve(f));
/** The id of this ledger in the anchor line: 16 hex characters of the SHA-256 of its absolute path. */
export const ledgerId = (file = ledgerLogFile()) => crypto.createHash('sha256').update(norm(file)).digest('hex').slice(0, 16);
// the key: an HMAC of the bot token, apart from the one Telegram attestations use (owner.js)
const key = () => crypto.createHmac('sha256', 'leeway-ledger-anchor-v1').update(token()).digest();
const macOf = (body) => crypto.createHmac('sha256', key()).update(body).digest('base64url');
const lineBody = (a) => `LWA1 ${a.ledgerId} ${a.seq} ${a.hash} ${a.at}${a.owner ? ` ${a.owner}` : ''}${a.ownerHead ? ` o${a.ownerHead}` : ''}`;

/** The pinned message's text for head {ledgerId, seq, hash, at, owner}: a few words for the owner, then the anchor line. */
export function formatAnchor(a) {
  const body = lineBody(a);
  return [
    '📌 Leeway ledger anchor. Please keep this message pinned.',
    `Ledger entry ${a.seq} · head ${a.hash.slice(0, 12)}… · ${String(a.at).slice(0, 16).replace('T', ' ')} UTC`,
    'Leeway compares its ledger with this at every start: a ledger that went backwards stops spending until you check it.',
    `${body} ${macOf(body)}`,
  ].join('\n');
}
/** The anchor a message text carries ({ledgerId, seq, hash, at, owner, macOk}), or null when it holds none. */
export function parseAnchor(text) {
  const m = LINE_RE.exec(String(text ?? ''));
  if (!m) return null;
  const a = { ledgerId: m[1], seq: Number(m[2]), hash: m[3], at: m[4], owner: m[5] ?? null, ownerHead: m[6] ?? null };
  const want = macOf(lineBody(a));
  return { ...a, macOk: Number.isSafeInteger(a.seq) && want.length === m[7].length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[7])) };
}

// What the last check found: state is off | held | unreachable | none | unverified | foreign | checked | published |
// pin-failed. `messageId`: the pinned anchor message this process edits (null: post a new one).
let status = { state: 'off', detail: 'no Telegram owner chat configured', at: null, anchor: null, messageId: null };
const set = (s) => { status = { ...status, ...s, at: new Date().toISOString() }; return anchorStatus(); };
/** What the last read or write of the pinned anchor found (for doctor and the start). */
export const anchorStatus = () => ({ ...status, anchor: telegramAnchor() });

/**
 * Reads the pinned anchor from the owner chat and, when it verifies and names this ledger, hands its head to policy.js.
 * Never writes. Resolves to anchorStatus().
 */
export async function checkAnchor({ timeoutMs = START_TIMEOUT_MS } = {}) {
  if (!anchorConfigured()) return set({ state: 'off', detail: 'no Telegram owner chat configured', messageId: null });
  // a held Telegram change (ownerstate.js): the configured bot or chat is not the anchored one; its pins prove nothing
  if (!telegramTrustedNow()) return set({ state: 'held', detail: 'the Telegram bot or owner chat differs from the anchored one (a held owner change): its pinned message is not read', messageId: null });
  let r;
  try { r = await api('getChat', { chat_id: chatId() }, timeoutMs); } catch (e) { return set({ state: 'unreachable', detail: `api.telegram.org: ${e.name === 'TimeoutError' ? `no answer in ${timeoutMs} ms` : e.message}` }); }
  if (!r?.ok) return set({ state: 'unreachable', detail: `getChat: ${String(r?.description ?? 'refused').slice(0, 120)}` });
  const pin = r.result?.pinned_message;
  const a = pin ? parseAnchor(pin.text) : null;
  if (!a) return set({ state: 'none', detail: pin ? 'the pinned message is not a Leeway ledger anchor' : 'no message is pinned in the owner chat', messageId: null });
  const botId = token().split(':')[0];
  if (!a.macOk || String(pin.from?.id ?? '') !== botId) return set({ state: 'unverified', detail: `the pinned anchor ${a.macOk ? 'was not posted by this bot' : 'does not verify with this bot token'}`, messageId: null });
  if (a.ledgerId !== ledgerId()) return set({ state: 'foreign', detail: `the pinned anchor names another ledger (${a.ledgerId}; this one is ${ledgerId()}): another install uses this bot and chat, or the ledger moved`, messageId: null });
  setTelegramAnchor(a);
  pinnedOwnerHead = a.ownerHead;
  return set({ state: 'checked', detail: `entry ${a.seq} (${a.hash.slice(0, 12)}…) pinned ${a.at.slice(0, 16).replace('T', ' ')} UTC`, messageId: pin.message_id });
}

let publishing = null;
let pinnedOwnerHead = null; // the owner state chain head (16 hex) the pin this process read or wrote names
/**
 * Pins the ledger's current head in the owner chat: edits the anchor message this process knows, or posts and pins a new
 * one. Never while the ledger counts as rewound, never back to an earlier head, unless `force` (an acknowledged rewind).
 * Resolves to true when the owner chat holds the current head.
 */
export function publishAnchor({ force = false } = {}) {
  const run = async () => {
    if (!anchorConfigured() || !telegramTrustedNow()) return false;
    // not while unread, unreachable, foreign or held, nor after Telegram refused a pin (no new message every minute)
    if (!force && !['checked', 'none', 'unverified', 'published'].includes(status.state)) return false;
    if (!force && ledgerRewind().rewound) return false;
    const c = ledgerChainState();
    if (!c.chainOk || !c.lines) return false;
    const cur = telegramAnchor();
    const owner = ownerTrustTag(), ownerHead = ownerChainNow()?.head.slice(0, 16) ?? null;
    if (cur && cur.seq === c.lines && cur.hash === c.head && cur.owner === owner && pinnedOwnerHead === ownerHead && status.messageId) return true;
    if (!force && cur && c.lines < cur.seq) return false;
    const a = { ledgerId: ledgerId(), seq: c.lines, hash: c.head, at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), owner, ...(ownerHead && { ownerHead }) };
    const text = formatAnchor(a);
    try {
      let done = false;
      if (status.messageId) {
        const r = await api('editMessageText', { chat_id: chatId(), message_id: status.messageId, text });
        done = Boolean(r?.ok) || /not modified/i.test(String(r?.description ?? ''));
      }
      if (!done) {
        const r = await api('sendMessage', { chat_id: chatId(), text, disable_notification: true });
        if (!r?.ok) { set({ state: 'pin-failed', detail: `sendMessage: ${String(r?.description ?? 'refused').slice(0, 120)}` }); return false; }
        const p = await api('pinChatMessage', { chat_id: chatId(), message_id: r.result.message_id, disable_notification: true });
        if (!p?.ok) { set({ state: 'pin-failed', detail: `pinChatMessage: ${String(p?.description ?? 'refused').slice(0, 120)} (in a group the bot needs the right to pin messages)`, messageId: null }); return false; }
        status.messageId = r.result.message_id;
      }
      setTelegramAnchor(a);
      pinnedOwnerHead = a.ownerHead ?? null;
      status.error = null;
      set({ state: 'published', detail: `entry ${a.seq} (${a.hash.slice(0, 12)}…) pinned ${a.at.slice(0, 16).replace('T', ' ')} UTC` });
      return true;
    } catch (e) { status.error = `api.telegram.org: ${e.message}`; return false; } // a network error: the next write tries again
  };
  // one write at a time: a later call waits for the one in flight, then runs (it reads the head then)
  const p = (publishing ?? Promise.resolve()).then(run, run);
  const tail = p.catch(() => false);
  publishing = tail;
  tail.then(() => { if (publishing === tail) publishing = null; });
  return p;
}

const tagText = (t) => (t?.[0] === 'k' ? `owner key ${t.slice(1, 9)}…` : t === 'u' ? 'no owner key, the opt-out honoured' : 'no owner key');
// The pin names who could make owner decisions when it was written (owner.js ownerTrustTag). A different one now is
// normal after a confirmed owner key change or an owner-state reset, and is also what an owner state rewritten by an
// agent looks like: say so in the log and in the owner chat, once (the pin then moves to the current one).
// The pin also names the owner state chain head (default ledger path): an owner state whose history does not contain it was
// anchored anew since (an owner-state reset, or an owner state an agent rewrote and re-anchored with ledger entries of its
// own, under the same owner key too: hands-on re-review P1). Said the same way.
async function ownerTrustChanged(log) {
  const a = telegramAnchor(), now = ownerTrustTag(), chain = ownerChainNow();
  const what = [];
  if (a?.owner && a.owner !== now) what.push(`the owner key Leeway trusts changed since the ledger head was pinned (${tagText(a.owner)} -> ${tagText(now)})`);
  if (pinnedOwnerHead && chain && !chain.heads.some((h) => h.startsWith(pinnedOwnerHead))) what.push(`the owner settings were anchored anew since the ledger head was pinned (the pinned owner state ${pinnedOwnerHead.slice(0, 8)}… is not in the history of the one in force)`);
  if (!what.length) return;
  const text = what.join('; ');
  log(`WARNING: ${text}. If you did not confirm an owner key change or reset the owner state, the owner state may have been rewritten by something running as your OS user: stop the agent and run \`leeway-mcp doctor\``);
  try { await api('sendMessage', { chat_id: chatId(), text: `⚠️ Leeway: ${text}. If you did not change the owner key or reset the owner state yourself, stop the agent and run leeway-mcp doctor.` }, START_TIMEOUT_MS); } catch { /* the log says it */ }
}

let started = false;
/**
 * The server's start: reads the pinned anchor (waits at most `timeoutMs`), says what it found through `log`, pins the
 * current head when the ledger is not rewound, then keeps the pin current after ledger writes (at most once per
 * `intervalMs`) and retries an unreachable Telegram every 5 minutes. Resolves to anchorStatus().
 */
export async function startAnchor({ log = (l) => console.error(`[leeway-mcp] ${l}`), timeoutMs = START_TIMEOUT_MS, intervalMs = MIN_INTERVAL_MS } = {}) {
  if (!anchorConfigured() || started) return anchorStatus();
  started = true;
  const settle = async (s) => {
    const rw = ledgerRewind();
    if (rw.rewound && rw.kind === 'telegram') log(`WARNING: LEDGER WENT BACKWARDS: ${rw.detail}. Spending stops until this is resolved: ${rw.fix}`);
    else if (s.state === 'held') log(`warning: Telegram ledger anchor not read: ${s.detail}; the ledger head is checked against the local copies only`);
    else if (s.state === 'foreign' || s.state === 'unverified') log(`warning: Telegram ledger anchor: ${s.detail}; the ledger head is checked against the local copies only${s.state === 'unverified' ? ' (a new anchor is pinned)' : ''}`);
    if (s.state === 'checked') await ownerTrustChanged(log);
    if (!rw.rewound && s.state !== 'foreign' && s.state !== 'held') {
      const ok = await publishAnchor();
      if (!ok && status.state === 'pin-failed') log(`warning: Telegram ledger anchor not pinned: ${status.detail}`);
    }
  };
  const s = await checkAnchor({ timeoutMs });
  if (s.state === 'unreachable') {
    log(`warning: Telegram ledger anchor not read (${s.detail}): the ledger head is checked against the local copies only until Telegram answers (retried every 5 minutes)`);
    const retry = setInterval(async () => {
      const r = await checkAnchor({ timeoutMs: 15_000 }).catch(() => null);
      if (r && r.state !== 'unreachable') { clearInterval(retry); await settle(r).catch(() => {}); }
    }, RETRY_MS);
    retry.unref?.();
  } else await settle(s);
  // keep the pin current: the first write after a quiet interval goes out at once, later ones at most once per interval
  let last = 0, timer = null;
  onLedgerAppend(() => {
    if (timer) return;
    const wait = Math.max(0, last + intervalMs - Date.now());
    timer = setTimeout(() => { timer = null; last = Date.now(); publishAnchor().catch(() => {}); }, wait);
    timer.unref?.();
  });
  return anchorStatus();
}
