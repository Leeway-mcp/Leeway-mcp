// @LeewayProBot chat guard: safety features for the Leeway community group (community/probot/README.md, "Chat guard").
// Shared like the buy feed: the bot-only runner (probot/bot.mjs) and the Crew Pass runner (crew/server.mjs -> crew/bot.mjs,
// through the front door's group handler) load this one module, so taking the token over changes nothing in the group.
//
// OFF BY DEFAULT. It acts only in the group chats listed in PROBOT_GUARD_CHATS (negative ids). Everything it sends goes
// through one gate (out()): a configured group chat, or, for notices, the owner's own chat (CREW_OWNER_ID).
// It never messages a member privately.
//
// Who is the sender: a member (msg.from), or, for a post sent "as a channel", that channel (msg.sender_chat). Real bots
// are skipped; an anonymous admin (sender_chat = the group), the linked channel's automatic forwards, the linked channel
// itself and PROBOT_GUARD_STAFF ids (members or channels) are trusted.
//
// What it does in a configured group:
//   seed phrase / private key  deletes the message (needs the "Delete messages" right; without it, a warning only) and
//                              posts "Never share a seed phrase or private key. Admins never DM first.", removed after
//                              about 60 s. A seed is a 12/15/18/21/24-word BIP-39 run (or an Electrum seed) with a valid
//                              checksum; a key is a base58check WIF / xprv, a Solana secret key (the ed25519 pair checks
//                              out), a 64-byte key array, or a 64-hex key. A 64-hex from an admin, staff or the linked
//                              channel gets a warning instead (release checksums), and so does a bare 0x… 64-hex or a
//                              seed with one word wrong or missing.
//   fake contract address      a 0x address that is not $LEEWAY, with CA / contract / token / buy wording: a reply with
//                              the real contract (the /ca text). Never deletes. Edits count. Once per address per 2
//                              minutes, at most 6 a 10 minutes per group.
//   impersonation              a new member (or a channel posting) whose name looks like staff (Leeway, admin, support,
//                              mod, team, official; homoglyphs, bidi and spacing folded), not in PROBOT_GUARD_STAFF: a
//                              warning and an owner notice. A long-time member who posts with "Leeway + a staff word" gets
//                              the same. PROBOT_GUARD_RESTRICT=1 also mutes, for 24 h or until an admin taps Approve, but
//                              only "Leeway + a staff word" or a near copy of an official username, and only once the
//                              warning with the Approve button is in the chat. /guard muted lists who is muted.
//   scam links                 links of members who joined less than 24 h ago (and of channels) matching a built-in
//                              pattern set (claim/airdrop look-alikes of leeway.icu, drainer hosts, fake support accounts
//                              on t.me / tg:, wallet lures; for new members also shorteners, raw IPs, IPFS gateways and
//                              Leeway-branded hosts) or PROBOT_GUARD_DENY; buttons and hidden links count.
//                              PROBOT_GUARD_LINKS=new-strict deletes every link of a new member except the official ones.
//   welcome                    one short welcome per 5 minutes per group at most (joins in between are batched).
//   admin commands             /guard status | muted | on | off, /warn as a reply. Group admins (the runner checks); off
//                              needs the owner or an admin with "Delete messages" or "Ban users", tells the owner, and
//                              turns itself back on after 60 minutes.
//
// Privacy: message text is never logged or stored; logs carry a keyed hash (random key per process) of the text and of
// user ids. With a data dir (PROBOT_DATA_DIR / CREW_DATA_DIR) it keeps chatguard.json there: keyed hashes of (chat,
// member) with the join time (24 h), keyed hashes of the members it muted with the mute's end (24 h), and the ids of its
// own warnings still to delete. Raw user ids of muted members are kept in memory only (for /guard muted).
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import { TOKEN } from '../burns/snapshot.mjs';
import { escapeHtml as esc } from '../contest/lib.mjs';
import { BIP39_ENGLISH } from './bip39-english.mjs';

export const GUARD_LIMITS = Object.freeze({
  welcomeEveryMs: 5 * 60_000, // one welcome per group per 5 minutes; joins in between are batched into the next one
  caPerAddressMs: 2 * 60_000, // fake-contract replies: once per address per group in this time
  ca: { max: 6, windowMs: 10 * 60_000 }, // fake-contract replies per group, all addresses
  secretWarnEveryMs: 30_000, // the seed/key warning per group (every such message is still deleted)
  linkNoteEveryMs: 60_000, // the "removed a scam link" note per group
  nameWarn: { max: 5, windowMs: 10 * 60_000 }, // one-by-one impersonation warnings per group; the rest are batched
  nameBatchEveryMs: 60_000, // one batched impersonation warning per group per minute (up to 10 members each)
  ownerNotice: { max: 10, windowMs: 60 * 60_000 }, // one-by-one notices to the owner; the rest go into a digest
  ownerDigestEveryMs: 5 * 60_000, // the owner digest ("+N more") at most this often
  toggleNotice: { max: 6, windowMs: 60 * 60_000 }, // /guard off|on notices to the owner (own budget)
  sends: { max: 30, windowMs: 60_000 }, // everything the guard sends, in all
  warningTtlMs: 60_000, // the seed/key warning and the link note are deleted after this
  staleSec: 15 * 60, // older messages (a backlog after a restart) get no warning or reply; a secret is still deleted
  rightsTtlMs: 10 * 60_000, // the bot's own rights in a group (getChatMember), cached
  adminTtlMs: 5 * 60_000, // "this sender is not a group admin", cached (keyed hash)
  adminYesTtlMs: 60_000, // "this sender is a group admin", cached shorter (a demotion also clears it at once)
  joinDedupMs: 60_000, // a join seen as a service message and as a chat_member update counts once
  muteSec: 24 * 3600, // a guard mute ends by itself after this (until_date)
  offMs: 60 * 60_000, // /guard off lasts this long, then the guard turns itself back on
  maxScheduled: 500,
  maxQueue: 200, // batched name warnings per group and owner digest lines
});

const flag = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
const offFlag = (v) => /^(0|false|no|off)$/i.test(String(v ?? '').trim());
const list = (v) => String(v || '').split(/[\s,;]+/).filter(Boolean);
const LINK_MODES = ['new', 'new-strict', 'all', 'off'];

/**
 * The guard's settings from the environment. Off (enabled: false) unless PROBOT_GUARD_CHATS names a group chat. Only
 * negative ids are accepted as chats; staff are user ids or channel ids (-100…). Bad values are reported in `errors`.
 *   PROBOT_GUARD_CHATS     group chat ids (negative), comma-separated: the only chats it acts in
 *   PROBOT_GUARD_STAFF     Telegram user ids, or channel ids (-100…), allowed to have staff-like names (and trusted with
 *                          links / addresses / checksums)
 *   PROBOT_GUARD_RESTRICT  1 = mute (24 h) a "Leeway + staff word" new member until an admin approves (default: warn)
 *   PROBOT_GUARD_LINKS     new (default) | new-strict (every link of a new member but the official ones) | all | off
 *   PROBOT_GUARD_NEW_HOURS 24 (1 to 720)
 *   PROBOT_GUARD_DENY      extra domains to delete links to (the domain and its subdomains)
 *   PROBOT_GUARD_WELCOME=0 no welcome;  PROBOT_GUARD_CA=0 no fake-contract replies;  PROBOT_GUARD_NAMES=0 no name check
 *   CREW_OWNER_ID          the owner's numeric Telegram id: impersonation notices, /guard off notices (optional)
 */
export function parseGuardConfig(env = {}) {
  const errors = [];
  const chats = [];
  for (const raw of list(env.PROBOT_GUARD_CHATS)) {
    if (/^-\d{5,16}$/.test(raw)) { if (!chats.includes(raw)) chats.push(raw); } else errors.push(`PROBOT_GUARD_CHATS: "${raw.slice(0, 24)}" is not a group chat id (a negative number such as -1001234567890); ignored`);
  }
  const staff = new Set();
  for (const raw of list(env.PROBOT_GUARD_STAFF)) {
    if (/^\d{1,15}$/.test(raw) || /^-100\d{6,13}$/.test(raw)) staff.add(raw); else errors.push(`PROBOT_GUARD_STAFF: "${raw.slice(0, 24)}" is not a Telegram user id (digits) or channel id (-100…); ignored`);
  }
  let links = String(env.PROBOT_GUARD_LINKS || 'new').trim().toLowerCase();
  if (!LINK_MODES.includes(links)) { errors.push(`PROBOT_GUARD_LINKS: "${links.slice(0, 12)}" is not new, new-strict, all or off; using new`); links = 'new'; }
  let newHours = 24;
  if (env.PROBOT_GUARD_NEW_HOURS !== undefined && env.PROBOT_GUARD_NEW_HOURS !== '') {
    const n = Number(env.PROBOT_GUARD_NEW_HOURS);
    if (Number.isInteger(n) && n >= 1 && n <= 720) newHours = n; else errors.push(`PROBOT_GUARD_NEW_HOURS: "${String(env.PROBOT_GUARD_NEW_HOURS).slice(0, 12)}" is not a whole number from 1 to 720; using 24`);
  }
  const deny = [];
  for (const raw of list(env.PROBOT_GUARD_DENY)) {
    const d = raw.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '').replace(/\.$/, '');
    if (/^(?:[a-z0-9-]+\.)+[a-z0-9-]{2,}$/.test(d) && !isOfficialHost(d)) { if (!deny.includes(d)) deny.push(d); } else errors.push(`PROBOT_GUARD_DENY: "${raw.slice(0, 40)}" is not a domain (or is leeway.icu); ignored`);
  }
  const owner = String(env.CREW_OWNER_ID ?? '').trim();
  return {
    enabled: chats.length > 0,
    chats,
    staff,
    restrict: flag(env.PROBOT_GUARD_RESTRICT),
    links,
    newMemberMs: newHours * 3_600_000,
    deny,
    welcome: !offFlag(env.PROBOT_GUARD_WELCOME),
    ca: !offFlag(env.PROBOT_GUARD_CA),
    names: !offFlag(env.PROBOT_GUARD_NAMES),
    ownerId: /^\d{1,15}$/.test(owner) ? owner : '',
    errors,
  };
}

/* ---------- confusables (shared by names, seeds and contract wording) ---------- */

// The Latin-target subset of Unicode TR39 confusables.txt for the scripts scammers use in names (Cyrillic, Greek,
// Armenian, Cherokee, Lisu, Latin small capitals and IPA letters), upper and lower case, plus a few visual extras the
// list does not carry (Greek Δ as D, Armenian ե as e, Cherokee Ꮖ as I). Applied BEFORE lower-casing: Greek capital Μ is
// an M, its lower case μ is not.
const LETTERS = {
  // Cyrillic
  А: 'A', В: 'B', Е: 'E', Ѐ: 'E', Ё: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X', І: 'I', Ї: 'I', Ј: 'J',
  Ѕ: 'S', Ԁ: 'D', Ӏ: 'I', Ԛ: 'Q', Ԝ: 'W', Ү: 'Y', Һ: 'H', Ь: 'b', Ꙅ: 'S',
  а: 'a', в: 'b', е: 'e', ѐ: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j',
  ѕ: 's', ԁ: 'd', ӏ: 'l', ԛ: 'q', ԝ: 'w', ү: 'y', һ: 'h', ɡ: 'g', ь: 'b',
  // Greek
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X', Ϲ: 'C', Ϳ: 'J', Δ: 'D',
  α: 'a', β: 'b', γ: 'y', δ: 'd', ε: 'e', η: 'n', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w', μ: 'u', ς: 's', σ: 'o', ϲ: 'c', ϳ: 'j',
  // Armenian
  Օ: 'O', Ս: 'U', Տ: 'S', Լ: 'L', Ց: 'G', օ: 'o', ս: 'u', ո: 'n', հ: 'h', զ: 'q', ց: 'g', ք: 'p', ե: 'e', ւ: 'L',
  // Cherokee
  Ꭺ: 'A', Ᏼ: 'B', Ꮯ: 'C', Ꭰ: 'D', Ꭼ: 'E', Ꮐ: 'G', Ꮋ: 'H', Ꭵ: 'i', Ꭻ: 'J', Ꮶ: 'K', Ꮮ: 'L', Ꮇ: 'M', Ꮲ: 'P', Ꮪ: 'S', Ꭲ: 'T',
  Ꮩ: 'V', Ꮤ: 'W', Ꮃ: 'W', Ꮍ: 'Y', Ꮓ: 'Z', Ꮢ: 'R', Ꮖ: 'I', Ꮟ: 'b', Ꭹ: 'y',
  // Lisu
  ꓐ: 'B', ꓑ: 'P', ꓒ: 'd', ꓓ: 'D', ꓔ: 'T', ꓖ: 'G', ꓗ: 'K', ꓙ: 'J', ꓚ: 'C', ꓜ: 'Z', ꓝ: 'F', ꓟ: 'M', ꓠ: 'N', ꓡ: 'L', ꓢ: 'S',
  ꓣ: 'R', ꓦ: 'V', ꓧ: 'H', ꓪ: 'W', ꓫ: 'X', ꓬ: 'Y', ꓮ: 'A', ꓰ: 'E', ꓲ: 'I', ꓳ: 'O', ꓴ: 'U',
  // Latin letters NFKC keeps: IPA, small capitals, barred / dotless forms
  ɑ: 'a', ɛ: 'e', ɩ: 'i', ɪ: 'i', ı: 'i', ł: 'l', ŀ: 'l', ƚ: 'l', ʟ: 'l', Ɩ: 'l', ǀ: 'l', ȷ: 'j', ø: 'o', ð: 'd', đ: 'd', ß: 'ss', ʋ: 'u',
  ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ғ: 'f', ɢ: 'g', ʜ: 'h', ᴊ: 'j', ᴋ: 'k', ᴍ: 'm', ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ǫ: 'q', ʀ: 'r',
  ꜱ: 's', ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ʏ: 'y', ᴢ: 'z',
};
// digits and symbols used as letters (names and domains only)
const SYMBOLS = { 0: 'o', 1: 'l', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '|': 'l', '!': 'l', '€': 'e', '£': 'l' };
const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
const foldLetters = (t) => { let o = ''; for (const c of t) o += LETTERS[c] ?? c; return o; };
const noInvisible = (t) => String(t ?? '').normalize('NFKC').replace(/\p{Cf}+/gu, '');

/* ---------- detection (pure) ---------- */

const BIP39_INDEX = new Map(BIP39_ENGLISH.map((w, i) => [w, i]));
const BIP39_PREFIX4 = new Map(BIP39_ENGLISH.filter((w) => w.length > 4).map((w) => [w.slice(0, 4), w])); // unique in BIP-39
const SEED_SIZES = [12, 15, 18, 21, 24];

/** True when the words are a BIP-39 English mnemonic of 12/15/18/21/24 words with a valid checksum. */
export function validMnemonic(words) {
  const n = words.length;
  if (!SEED_SIZES.includes(n) || !words.every((w) => BIP39_INDEX.has(w))) return false;
  let bits = 0n;
  for (const w of words) bits = (bits << 11n) | BigInt(BIP39_INDEX.get(w));
  const cs = (n * 11) / 33; // checksum bits: 4 (12 words) to 8 (24 words)
  const entBits = n * 11 - cs;
  const entropy = Buffer.from((bits >> BigInt(cs)).toString(16).padStart(entBits / 4, '0'), 'hex');
  const first = createHash('sha256').update(entropy).digest()[0];
  return BigInt(first >> (8 - cs)) === (bits & ((1n << BigInt(cs)) - 1n));
}
/** True when 12 English words are an Electrum (v2) seed: standard, segwit or 2FA version prefix. */
export function electrumSeed(words) {
  if (words.length !== 12) return false;
  const v = createHmac('sha512', 'Seed version').update(words.join(' ')).digest('hex');
  return v.startsWith('01') || v.startsWith('100') || v.startsWith('101') || v.startsWith('102');
}

// words that introduce a seed ("…this seed phrase legal winner …"); only the BIP-39 ones matter inside a run
const SEED_LABELS = new Set(['seed', 'phrase', 'word', 'secret', 'key', 'private', 'this']);
/** How strongly a separator splits two words: 0 spaces / dashes, 1 comma / numbering, 2 line break or . ! ? : ;, 3 blank line. */
const sepStrength = (sep) => (/\n[^\S\n]*\n/.test(sep) ? 3 : /[\n.!?:;]/.test(sep) ? 2 : /[,\d)\]]/.test(sep) ? 1 : 0);
const MAX_SEED_TOKENS = 1500;
/** Tokens of a text for the seed check: letters only, homoglyphs folded, lower case, with the separator strength before each. */
function seedTokens(text) {
  const t = foldLetters(noInvisible(text)).toLowerCase();
  const out = []; let last = 0;
  for (const m of t.matchAll(/[a-z]+/g)) {
    out.push({ w: m[0], sep: out.length ? sepStrength(t.slice(last, m.index)) : 0 });
    last = m.index + m[0].length;
    if (out.length >= MAX_SEED_TOKENS) break;
  }
  return out;
}
/**
 * May the window words[i..j] of a run be a pasted seed? The whole run, a run at most 2 words longer, a window at the run's
 * start (or right after a label word such as "seed phrase") with at most 4 words after it, a window at the run's end with
 * at most 4 words before it, or a window set off from the rest by stronger separators (line breaks, numbering,
 * punctuation) than the ones inside it. Anything else (a window in the middle of a long run of dictionary words) is not
 * accepted, so long word lists do not trip the 4-to-8-bit checksum by chance.
 */
function acceptWindow(words, seps, i, j) {
  const L = words.length; const s = j - i + 1;
  if (L - s <= 2) return true;
  const atStart = i === 0; const atEnd = j === L - 1;
  const label = !atStart && SEED_LABELS.has(words[i - 1]);
  if ((atStart || label) && L - 1 - j <= 4) return true;
  if (atEnd && i <= 4) return true;
  let inner = 0; for (let k = i + 1; k <= j; k++) inner = Math.max(inner, seps[k]);
  const startOK = atStart || label || seps[i] > inner;
  const endOK = atEnd || seps[j + 1] > inner;
  return startOK && endOK;
}
function runsOf(tokens, mapWord) {
  const runs = []; let words = []; let seps = [];
  const flush = () => { if (words.length) runs.push({ words, seps }); words = []; seps = []; };
  for (const t of tokens) {
    const w = mapWord(t.w);
    if (!w) { flush(); continue; }
    seps.push(words.length ? t.sep : 0); words.push(w);
  }
  flush();
  return runs;
}
function runHasSeed({ words, seps }) {
  for (const s of SEED_SIZES) {
    if (s > words.length) break;
    for (let i = 0; i + s <= words.length; i++) {
      if (!acceptWindow(words, seps, i, i + s - 1)) continue;
      const win = words.slice(i, i + s);
      if (validMnemonic(win) || electrumSeed(win)) return true;
    }
  }
  return false;
}
const fullWord = (w) => (BIP39_INDEX.has(w) ? w : null);
const abbrevWord = (w) => (w.length > 4 ? null : BIP39_INDEX.has(w) ? w : w.length === 4 ? BIP39_PREFIX4.get(w) || null : null);
/**
 * A pasted seed phrase: the text normalised (NFKC, homoglyphs folded, lower case; numbering, punctuation and line breaks
 * are separators), then every run of consecutive BIP-39 words is checked at every offset and every seed size, under the
 * window rules above (acceptWindow), for a valid BIP-39 checksum or an Electrum seed version. A second pass reads words
 * written as their first 4 letters (unique in BIP-39), in a run where every word has at most 4 letters.
 */
export function hasMnemonic(text) {
  const tokens = seedTokens(text);
  if (tokens.length < 12) return false;
  return runsOf(tokens, fullWord).some(runHasSeed) || runsOf(tokens, abbrevWord).some(runHasSeed);
}
const SEED_TALK = /\b(?:seed|mnemonic|recovery|phrase|passphrase|backup|secret\s+words|1[2-8]\s+words|2[14]\s+words)\b/i;
/**
 * A near miss: the message talks about a seed and has 11 or 23 dictionary words in a row, or 12 words in a row of which
 * one is not in the list (a typo). Warned about, never deleted.
 */
export function seedNearMiss(text) {
  if (!SEED_TALK.test(noInvisible(text))) return false;
  const tokens = seedTokens(text);
  for (const run of runsOf(tokens, fullWord)) {
    let k = 0; while (k < run.words.length && SEED_LABELS.has(run.words[k])) k++;
    const n = run.words.length - k;
    if (n === 11 || n === 23) return true;
  }
  const ws = tokens.map((t) => t.w);
  for (let i = 0; i + 12 <= ws.length; i++) {
    const win = ws.slice(i, i + 12);
    const off = win.filter((w) => !BIP39_INDEX.has(w));
    if (off.length === 1 && off[0].length >= 3 && off[0].length <= 8 && !SEED_LABELS.has(win[0])) return true;
  }
  return false;
}

// real links only (a scheme, www., or a host with a path); "key/<hex>" is not a link
const REAL_URL = /\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+|(?<![\w@.-])(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}\/[^\s<>"']*/gi;
const STRONG_KEY = /priv(?:ate)?[\s_-]*key|privkey|secret[\s_-]*key|\bpk\b|wallet[\s_-]*key|key\s*export|\bapi[\s_-]*key/i;
const PUBLIC_KEY = /\bpub(?:lic)?[\s_-]*key\b|\bpubkey\b|\bnpub|\bnostr\b|\bxpub\b/i;
const TX_WORDS = /\b(?:tx|txs|txid|txids|txn|txhash|hash|hashes|hashed|transaction|transactions|block|blocks|blockhash|explorer|pool|pools|commit|commits|sha-?256|sha-?512|sha-?3|sha256sum|sha512sum|shasum|checksum|checksums|digest|digests|merkle|salt|nonce|keccak|keccak256|bytes32|mempool|utxo|topic|topics|fingerprint|integrity|confirm\w*|pending|stuck|swap\w*|bought|sold|sent|received|deposit\w*|withdr\w*|bridg\w*|transfer\w*|etherscan|basescan|blockscout|solscan)\b/i;
// "sha256sum" output: <64 hex>, two spaces (or " *"), a file name with an extension or a path
const SUM_LINE = /^[^\S\n]*(?:0x)?[0-9a-f]{64}(?: {2}| \*)[^\s]*(?:\.[a-z0-9]{1,8}|\/[^\s]*)[^\S\n]*$/gim;
const HEX64 = /(?<![0-9a-z])(0x)?([0-9a-f]{64})(?![0-9a-z])/gi;
const keyWords = (t) => STRONG_KEY.test(t) || (/\bkey\b/i.test(t) && !PUBLIC_KEY.test(t));
/**
 * A 64-hex key standing alone (not inside a real URL, not a "sha256sum" line): 'key', 'maybe' or null. Without 0x it is
 * a key unless the message talks about a tx, hash, block, checksum, digest, salt, a transfer, a public key and the like
 * (and does not say "key" / "private key");
 * with 0x (how tx hashes are shown) only next to "private key" / "key", or 'maybe' when the message is nothing but it.
 * A real key has both digits and letters.
 */
export function hexKeyLevel(text) {
  const t = noInvisible(text).replace(SUM_LINE, ' ').replace(REAL_URL, ' ');
  const keyWord = keyWords(t);
  const txWord = TX_WORDS.test(t) || PUBLIC_KEY.test(t); // a public key (nostr, x-only) is not a secret
  let level = null;
  for (const m of t.matchAll(HEX64)) {
    const hex = m[2];
    if (!/[0-9]/.test(hex) || !/[a-f]/i.test(hex)) continue;
    if (m[1]) {
      if (keyWord) return 'key';
      if (!/[a-z]{2,}/i.test(t.replace(HEX64, ' '))) level = 'maybe';
      continue;
    }
    if (keyWord || !txWord) return 'key';
  }
  return level;
}
/** A 64-hex private key, or what may be one (a bare 0x… 64-hex): see hexKeyLevel. */
export const hasHexKey = (text) => hexKeyLevel(text) !== null;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = `0${hex}`;
  let lead = 0; while (s[lead] === '1') lead++;
  return Buffer.concat([Buffer.alloc(lead), n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex')]);
}
const sha256d = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
function b58check(s) {
  const b = b58decode(s);
  if (!b || b.length < 5) return null;
  const p = b.subarray(0, -4);
  return sha256d(p).subarray(0, 4).equals(b.subarray(-4)) ? p : null;
}
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
/** 64 bytes = an ed25519 secret key (32-byte seed) followed by its own public key: how Solana stores a keypair. */
function ed25519Pair(b) {
  if (b.length !== 64) return false;
  try {
    const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, b.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
    return createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32).equals(b.subarray(32));
  } catch { return false; }
}
/**
 * A private key in a format with its own check, so it cannot misfire on ordinary text: a Bitcoin WIF (base58check,
 * version 0x80/0xef, 32 bytes + optional 0x01), a BIP-32 extended private key (xprv/yprv/zprv/tprv…, base58check, 78
 * bytes), a Solana secret key (base58 of 64 bytes whose second half is the ed25519 public key of the first), or a
 * 64-number byte array (Solana's id.json) that is such a pair or comes with "private key" wording.
 * -> 'wif' | 'xprv' | 'solana' | 'key-array' | null
 */
export function keyFormat(text) {
  const t = noInvisible(text);
  for (const m of t.matchAll(/(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{50,112}(?![1-9A-HJ-NP-Za-km-z])/g)) {
    const s = m[0];
    if (/^[5KL9c]/.test(s) && (s.length === 51 || s.length === 52)) {
      const p = b58check(s);
      if (p && (p[0] === 0x80 || p[0] === 0xef) && (p.length === 33 || (p.length === 34 && p[33] === 1))) return 'wif';
    }
    if (/^[xyztuvYZ]prv/.test(s) && s.length >= 107) { const p = b58check(s); if (p && p.length === 78) return 'xprv'; }
    if (s.length >= 85 && s.length <= 90) { const b = b58decode(s); if (b && b.length === 64 && ed25519Pair(b)) return 'solana'; }
  }
  for (const m of t.matchAll(/\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g)) {
    const nums = m[0].slice(1, -1).split(',').map((x) => Number(x.trim()));
    if (nums.length !== 64 || nums.some((n) => !Number.isInteger(n) || n > 255)) continue;
    if (ed25519Pair(Buffer.from(nums)) || STRONG_KEY.test(t)) return 'key-array';
  }
  return null;
}
/** The text with code / pre entities blanked out (a hash in a code block is not a pasted key). */
function withoutCode(text, entities) {
  if (!Array.isArray(entities) || !entities.length) return text;
  let t = text;
  for (const e of entities) {
    if ((e?.type !== 'code' && e?.type !== 'pre') || !Number.isInteger(e.offset) || !Number.isInteger(e.length)) continue;
    t = t.slice(0, e.offset) + ' '.repeat(Math.max(0, Math.min(e.length, t.length - e.offset))) + t.slice(e.offset + e.length);
  }
  return t;
}
/**
 * What kind of secret a text holds: { kind: 'seed' | 'key' | 'maybe', hex } or null. 'key' with hex: true is a 64-hex
 * (from an admin, staff or the linked channel a warning instead of a delete); 'maybe' is warned about only.
 * opts.entities: the message's entities (code / pre blocks are not read for 64-hex).
 */
export function secretInfo(text, { entities } = {}) {
  const raw = String(text ?? '');
  if (!raw) return null;
  const format = keyFormat(raw);
  if (format) return { kind: 'key', hex: false, format };
  const hx = hexKeyLevel(withoutCode(raw, entities));
  if (hx === 'key') return { kind: 'key', hex: true };
  if (hasMnemonic(raw)) return { kind: 'seed', hex: false };
  if (hx === 'maybe') return { kind: 'maybe', hex: true };
  if (seedNearMiss(raw)) return { kind: 'maybe', hex: false };
  return null;
}
/** 'seed' | 'key' | 'maybe' | null */
export const detectSecret = (text, opts) => secretInfo(text, opts)?.kind ?? null;

const ADDR = /(?<![0-9a-z])0x[0-9a-f]{40}(?![0-9a-z])/gi;
const CA_STRONG = /\b(?:ca|contract|contracts|migrat\w*|relaunch\w*|v2|v3)\b/i;
const CA_WEAK = /\b(?:token|tokens|buy|buying|ape|aping|address|addr|presale|launch|launched|leeway)\b/i;
const WALLETISH = /\b(?:my|your|his|her|our)\s+(?:cold\s+|hot\s+)?(?:wallet|address|addy)\b|\b(?:sent|received|deposit\w*|withdr\w*|refund\w*)\b/i;
const digitFold = (t) => t.replace(/[a-z0-9]+/gi, (w) => (/[a-z]/i.test(w) && /\d/.test(w) ? w.replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't') : w));
/**
 * The 0x addresses of a message that are not $LEEWAY, when it uses contract wording outside of links: CA / contract /
 * migration / v2 always; token / buy / ape / address / Leeway unless it talks about someone's own wallet or a transfer.
 * Wording is read with homoglyphs folded ("СА" in Cyrillic, "c0ntract", "C A"), invisible characters removed (also
 * inside an address), and an address broken by a line break joined. Addresses inside links count.
 */
export function fakeContractAddresses(text, token = TOKEN) {
  let t = noInvisible(text);
  t = t.replace(/0x[0-9a-f](?:[0-9a-f]|\s+(?=[0-9a-f])){39,80}/gi, (m) => { const c = m.replace(/\s+/g, ''); return c.length === 42 ? c : m; });
  const real = String(token).toLowerCase();
  const fakes = [...new Set([...t.matchAll(ADDR)].map((m) => m[0].toLowerCase()))].filter((a) => a !== real);
  if (!fakes.length) return [];
  const words = t.replace(REAL_URL, ' ').replace(ADDR, ' ');
  const folded = foldLetters(words).replace(/\bc[\s.]{1,2}a\b/gi, 'ca');
  const df = digitFold(folded);
  const strong = CA_STRONG.test(folded) || CA_STRONG.test(df) || /контракт/i.test(words);
  const weak = CA_WEAK.test(folded) || CA_WEAK.test(df) || /токен|адрес|купи/i.test(words);
  return strong || (weak && !WALLETISH.test(folded)) ? fakes : [];
}
/** A message that names a 0x address other than $LEEWAY with contract wording (fakeContractAddresses). */
export const fakeContractMention = (text, token = TOKEN) => fakeContractAddresses(text, token).length > 0;

/* ---------- names: case, homoglyph and bidi folding ---------- */

/** The folding shared by names and domains: NFKC, no invisible marks, confusables mapped (before lower case), camelCase split (optional), lower case, no accents, symbols mapped, then i→l, rn→m, vv→w. */
function fold(s, { camel = false } = {}) {
  let t = foldLetters(noInvisible(s));
  if (camel) t = t.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  t = foldLetters(t.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, ''));
  t = [...t].map((c) => SYMBOLS[c] ?? c).join('');
  return t.replace(/i/g, 'l').replace(/rn/g, 'm').replace(/vv/g, 'w');
}
/** Letters only, folded: "Lее wаy_Аdm1n" -> "leewayadmln". The same fold applied to both sides makes the terms match. */
export const skeleton = (s) => fold(s).replace(/[^a-z]+/g, '');
/** Folded words: "LeewaySupport_team" -> ["leeway", "support", "team"]. */
export const foldTokens = (s) => fold(s, { camel: true }).split(/[^a-z]+/).filter(Boolean);

const BRAND = skeleton('leeway');
/** Edit distance at most 1 (and not equal). */
function near1(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}
const brandish = (tokens, joined) => joined.includes(BRAND) || tokens.some((t) => t.length >= 5 && near1(t, BRAND));

const EDGE_TERMS = ['admin', 'support', 'official', 'moderator', 'helpdesk'].map(skeleton); // a word starting or ending with it
const EDGE_EXCEPT = ['supporter', 'supporters', 'supportive', 'supporting', 'unsupported', 'unofficial', 'nonofficial', 'unofficially'].map(skeleton);
const EDGE_TAIL_OK = ['', 's', 'l', 'ls']; // after a term at the start of a word: nothing, a plural, a 1 (folded to l)
const STAFFISH = ['leeway', 'team', 'desk', 'bot', 'help', 'center', 'centre', 'service', 'official', 'staff', 'chat', 'group', 'mcp', 'support', 'admin', 'mod', 'care', 'dev'].map(skeleton);
const RU_TERMS = /админ|поддержк|модератор|официальн/;
const WORD_TERMS = ['mod', 'mods', 'team', 'staff'].map(skeleton); // a whole word only ("Modern" and "steam" are fine)
const SUPPORTISH = ['support', 'admin', 'help', 'official', 'mod', 'team', 'desk', 'care', 'service', 'claim', 'airdrop', 'reward', 'bonus', 'gift', 'wallet', 'connect', 'verify', 'staff', 'dev', 'moderator', 'ceo', 'founder'].map(skeleton);
function edgeTerm(t) {
  if (EDGE_EXCEPT.includes(t)) return null;
  for (const x of EDGE_TERMS) {
    if (t.endsWith(x)) return x; // "chatadmin", "leewaysupport"
    if (t.startsWith(x)) { const rest = t.slice(x.length); if (EDGE_TAIL_OK.includes(rest) || STAFFISH.some((w) => rest.startsWith(w))) return x; } // not "Supportov"
  }
  return null;
}
/** Runs of 1-2 letter fragments ("L e e w a y", "Lee w a y"), joined, and joined with the word before and after them. */
function fragmentJoins(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i].length > 2) continue;
    let j = i; while (j + 1 < words.length && words[j + 1].length <= 2) j++;
    const run = words.slice(i, j + 1).join('');
    out.push({ run, n: j - i + 1, joined: (words[i - 1] || '') + run + (words[j + 1] || '') });
    i = j;
  }
  return out;
}
/** A name as it reads on screen: with a right-to-left override, also the reversed text ("\u202Etroppus yaweeL"). */
const readings = (s) => (BIDI.test(s) ? [s, [...s.replace(/\p{Cf}+/gu, '')].reverse().join('')] : [s]);
/** The official accounts' names folded, for "a near copy of an official username". */
const OFFICIAL_SK = () => OFFICIAL_TG.map(skeleton);
/**
 * What a display name / username / channel title says about staff:
 *   { term, brand, staff, strong }
 * term: the staff-like term ("leeway", "admin", "team", …) or null. "Leeway" in a word (and one-letter misspellings, and
 * fragments joined: "L e e w a y"); admin / support / official / moderator at the start or end of a word ("LeewayAdmin",
 * "admin_desk", not "badminton", "unofficial" or "Supportov"); mod / team / staff as whole words; Russian staff words.
 * strong: "Leeway" together with a staff word (support, admin, team, mod, help, official, …), or a near copy of an
 * official username: the only names PROBOT_GUARD_RESTRICT mutes and the only ones checked for long-time members.
 */
export function nameInfo(...names) {
  let brand = false; let staff = null; let supportish = false; let nearOfficial = false;
  for (const name of names) {
    if (!name) continue;
    for (const v of readings(String(name))) {
      const words = fold(v).split(/[^a-z]+/).filter(Boolean);
      const tokens = fold(v, { camel: true }).split(/[^a-z]+/).filter(Boolean);
      const frags = fragmentJoins(words);
      const b = words.some((w) => w.includes(BRAND)) || [...words, ...tokens].some((t) => t.length >= 5 && near1(t, BRAND)) || frags.some((f) => f.joined.includes(BRAND));
      brand = brand || b;
      if (!staff) for (const t of tokens) { staff = edgeTerm(t) || (WORD_TERMS.includes(t) ? t : null); if (staff) break; }
      if (!staff) for (const w of words) { staff = edgeTerm(w); if (staff) break; }
      if (!staff) for (const f of frags) { if (f.n < 3) continue; const hit = EDGE_TERMS.find((x) => f.run.includes(x)); if (hit) { staff = hit; break; } }
      if (!staff) { const ru = v.normalize('NFKC').toLowerCase().match(RU_TERMS); if (ru) staff = ru[0]; }
      const sk = words.join('');
      if (sk.includes(BRAND) && SUPPORTISH.some((w) => sk.replace(BRAND, ' ').includes(w))) supportish = true;
      if (sk.length >= 8 && OFFICIAL_SK().some((o) => sk === o || near1(sk, o))) nearOfficial = true;
    }
  }
  const term = brand ? 'leeway' : staff;
  return { term, brand, staff, strong: (brand && (!!staff || supportish)) || nearOfficial };
}
/** The staff-like term a display name or username contains, or null (nameInfo().term). */
export const staffTerm = (...names) => nameInfo(...names).term;
const displayName = (u) => [u?.first_name, u?.last_name].filter((x) => typeof x === 'string' && x).join(' ');

/* ---------- links ---------- */

export const isOfficialHost = (h) => h === 'leeway.icu' || h.endsWith('.leeway.icu');
const TELEGRAPH = new Set(['telegra.ph', 'te.legra.ph', 'graph.org', 'telegraph.com']);
const TG_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);
/** The official Telegram usernames (channel, community chat, the bot). */
export const OFFICIAL_TG = Object.freeze(['leewaymcp', 'leewaymcpchat', 'leewayprobot']);
const OFFICIAL_INVITES = new Set(['+j7N96cmnZ24yMGQ1']);
const LURE = /claim|airdrop|reward|bonus|gift|giveaway|drop|connect|wallet|verify|validat|sync|rectif|restore|recover|migrat|support|helpdesk|mint|presale|whitelist|unlock|dapp|refund|compensat|seed|phrase/i;
const LURE_HOST_WORDS = ['claim', 'airdrop', 'reward', 'bonus', 'giveaway', 'connect', 'wallet', 'verify', 'validat', 'sync', 'rectif', 'restore', 'recover', 'migrat', 'unlock', 'dapp', 'refund', 'compensat', 'mint', 'presale', 'whitelist', 'support', 'helpdesk'];
const LURE_HOST_OK = ['walletconnect.com', 'walletconnect.org', 'walletconnect.network', 'reown.com', 'metamask.io', 'rabby.io', 'phantom.app', 'coinbase.com', 'binance.com', 'trezor.io', 'ledger.com', 'github.com', 'google.com', 'safe.global'];
const THROWAWAY_TLDS = new Set(['xyz', 'top', 'click', 'site', 'online', 'live', 'icu', 'buzz', 'cfd', 'sbs', 'cyou', 'rest', 'monster', 'quest', 'lat', 'bond', 'fun', 'pw', 'tk', 'ml', 'ga', 'cf', 'gq', 'link', 'support', 'claims', 'gift', 'app', 'pro', 'info', 'vip', 'win', 'shop']);
const FREE_HOSTING = ['pages.dev', 'vercel.app', 'netlify.app', 'web.app', 'firebaseapp.com', 'glitch.me', 'repl.co', 'replit.app', 'herokuapp.com', 'onrender.com', 'workers.dev', 'weebly.com', 'wixsite.com', 'webflow.io', 'framer.website', 'github.io', 'gitbook.io', 'surge.sh', 'fleek.co'];
const SHORTENERS = new Set(['bit.ly', 'bitly.com', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'v.gd', 'cutt.ly', 'rb.gy', 'ow.ly', 'buff.ly', 'rebrand.ly', 'shorturl.at', 'tiny.cc', 's.id', 't.ly', 'lnkd.in', 'qrco.de', 'surl.li', 'clck.ru', 'shorte.st', 'adf.ly', 'tr.im', 'bl.ink', 'short.io', 'u.to', 'x.gd', 'urlz.fr', 'gg.gg', 'linktr.ee']);
const IPFS_HOSTS = new Set(['ipfs.io', 'dweb.link', 'cloudflare-ipfs.com', 'gateway.pinata.cloud', 'nftstorage.link', 'w3s.link', 'ipfs.fleek.co', 'gateway.ipfs.io', '4everland.io', 'ipfs.infura.io']);
const endsWithHost = (host, d) => host === d || host.endsWith(`.${d}`);
// the links new-strict leaves to new members: leeway.icu, the official Telegram accounts, the repo, the npm package, X
const STRICT_OK = [/^https?:\/\/(?:www\.)?github\.com\/leeway-mcp(?:[/?#]|$)/i, /^https?:\/\/(?:www\.)?npmjs\.com\/package\/leeway-mcp(?:[/?#]|$)/i, /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/leewayicu(?:[/?#]|$)/i];

/** A Telegram username a scammer would use: Leeway-branded with a support/claim word, or a near copy of an official one. */
export function tgUsernameVerdict(name) {
  const n = String(name || '').toLowerCase().replace(/^@/, '');
  if (!/^[a-z0-9_]{4,32}$/.test(n) || OFFICIAL_TG.includes(n)) return null;
  const sk = skeleton(n);
  const tokens = foldTokens(n);
  if (brandish(tokens, sk) && SUPPORTISH.some((w) => sk.replace(BRAND, ' ').includes(w))) return 'fake-support';
  if (OFFICIAL_TG.some((o) => sk === skeleton(o) || near1(sk, skeleton(o)))) return 'tg-lookalike';
  return null;
}

const parseUrl = (href) => { try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[a-z0-9.-]+:\d/i.test(href) ? href : `http://${href}`); } catch { return null; } };
/**
 * Why a link is a scam, or null. tier says whose link it is:
 *   'all'    (a long-time member, PROBOT_GUARD_LINKS=all): PROBOT_GUARD_DENY domains; "leeway.icu@other.site"; telegra.ph
 *            pages with a wallet/claim lure; punycode / homoglyph / one-letter look-alikes of leeway.icu; Leeway-branded
 *            hosts with a lure, "leeway icu" or the .icu TLD; hosts made of two or more lure words (claim-airdrop-…);
 *            t.me and tg:// links to Leeway-branded support/claim accounts or near copies of the official ones; a
 *            redirect (google.com/url?q=…, any ?url=https://…) to any of these.
 *   'new'    (a member who joined < 24 h ago, a channel; the default) also: link shorteners, raw IP addresses, IPFS
 *            gateways, a lure word on a throwaway TLD or free hosting, any Leeway-branded host that is not leeway.icu,
 *            telegra.ph pages about Leeway.
 *   'strict' (PROBOT_GUARD_LINKS=new-strict, new members): everything but leeway.icu, the official Telegram accounts and
 *            invite, the GitHub repo, the npm package and the official X account.
 * leeway.icu and its subdomains are always fine.
 */
export function linkVerdict(href, text = '', deny = [], { tier = 'new', depth = 0 } = {}) {
  const u = parseUrl(String(href || '').trim());
  if (!u) return null;
  const extra = tier === 'new' || tier === 'strict';
  if (u.protocol === 'tg:') {
    const target = u.hostname || u.pathname.replace(/^\/+/, '').split(/[/?]/)[0];
    if (target === 'resolve') {
      const name = u.searchParams.get('domain') || '';
      const v = tgUsernameVerdict(name);
      if (v) return v;
      return tier === 'strict' && !OFFICIAL_TG.includes(name.toLowerCase()) ? 'new-strict' : null;
    }
    if (target === 'join' || target === 'addlist') return tier === 'strict' ? 'new-strict' : null;
    return null;
  }
  if (u.protocol === 'ipfs:' || u.protocol === 'ipns:') return extra ? 'ipfs' : null;
  if (!/^https?:$/.test(u.protocol)) return tier === 'strict' && u.hostname ? 'new-strict' : null;
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || isOfficialHost(host)) return null;
  // "https://leeway.icu@evil.example/…": everything before @ is a user name, the browser opens evil.example
  let userinfo = '';
  try { userinfo = decodeURIComponent(`${u.username}${u.password}`); } catch { userinfo = `${u.username}${u.password}`; }
  if (userinfo && skeleton(userinfo).includes(BRAND)) return 'userinfo-lookalike';
  if (deny.some((d) => host === d || host.endsWith(`.${d}`))) return 'denylist';
  let pathPart = '';
  try { pathPart = decodeURIComponent(u.pathname + u.search); } catch { pathPart = u.pathname + u.search; }
  // a redirect: the target inside the link is checked the same way
  if (depth < 2) {
    for (const v of u.searchParams.values()) {
      if (!/^(?:https?:\/\/|www\.)/i.test(v)) continue;
      const inner = linkVerdict(v, text, deny, { tier: tier === 'strict' ? 'new' : tier, depth: depth + 1 });
      if (inner) return `redirect:${inner}`;
    }
  }
  if (TELEGRAPH.has(host)) {
    if (LURE.test(pathPart) || LURE.test(String(text))) return 'telegraph-lure';
    if (extra && skeleton(pathPart).includes(BRAND)) return 'telegraph-brand';
    return tier === 'strict' ? 'new-strict' : null;
  }
  if (TG_HOSTS.has(host)) {
    const seg = u.pathname.split('/').filter(Boolean);
    const name = seg[0] === 's' ? seg[1] : seg[0];
    if (!name) return null;
    if (name.startsWith('+') || name === 'joinchat' || name === 'addlist') return tier === 'strict' && !OFFICIAL_INVITES.has(name) ? 'new-strict' : null;
    const v = tgUsernameVerdict(name);
    if (v) return v;
    return tier === 'strict' && !OFFICIAL_TG.includes(name.toLowerCase()) ? 'new-strict' : null;
  }
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  const uni = !isIp && host.split('.').some((l) => l.startsWith('xn--')) ? domainToUnicode(host) || host : host;
  const labels = uni.split('.');
  const tld = labels.at(-1);
  const parts = labels.slice(0, -1).flatMap((l) => l.split('-')).filter(Boolean);
  const partSk = parts.map(skeleton);
  const joined = partSk.join('');
  if (!isIp && brandish(partSk, joined)) {
    if (uni !== host || /[^\x00-\x7f]/.test(uni)) return 'punycode-lookalike';
    if (partSk.some((p) => p.length >= 5 && near1(p, BRAND))) return 'typosquat';
    if (parts.some((p, i) => partSk[i].includes(BRAND) && !p.toLowerCase().includes('leeway'))) return 'lookalike'; // 1eeway, ieeway
    if (tld === 'icu' || joined.includes(`${BRAND}lcu`) || LURE.test(labels.join('.') + pathPart)) return 'lookalike';
    if (extra && parts.some((p) => p.toLowerCase() === 'leeway')) return 'brand-host'; // leeway.app, leeway-mcp.org (not leewayhertz.com)
  }
  const lureOk = LURE_HOST_OK.some((d) => endsWithHost(host, d));
  const hostWords = labels.slice(0, -1).join('.');
  const lureCount = lureOk ? 0 : LURE_HOST_WORDS.filter((w) => hostWords.includes(w)).length;
  if (lureCount >= 2) return 'lure-host'; // claim-airdrop-rewards.xyz
  if (extra) {
    if (SHORTENERS.has(host.replace(/^www\./, ''))) return 'shortener';
    if (isIp) return 'raw-ip';
    if ([...IPFS_HOSTS].some((d) => endsWithHost(host, d)) || /(?:^|\.)ipfs\./.test(host) || /^\/ip[fn]s\//.test(u.pathname)) return 'ipfs';
    if (lureCount >= 1 && (THROWAWAY_TLDS.has(tld) || FREE_HOSTING.some((d) => endsWithHost(host, d)))) return 'lure-host';
  }
  if (tier === 'strict' && !STRICT_OK.some((re) => re.test(u.href))) return 'new-strict';
  return null;
}

const BARE_HOST = /(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,24}(?::\d{1,5})?(?:[/?#][^\s<>"']*)?/giu;
const TG_LINK = /\btg:\/\/[^\s<>"']+/gi;
const IPFS_LINK = /\bip[fn]s:\/\/[^\s<>"']+/gi;
/** "t[.]me/x", "t . me / x", "site(dot)com" -> "t.me/x", "site.com". */
const deobfuscate = (t) => t.replace(/\s*[[({]\s*(?:\.|dot)\s*[\])}]\s*/gi, '.').replace(/\b(t|telegram)\s*\.\s*me\s*\/\s*/gi, '$1.me/');
/** The texts of a message the guard reads: text or caption, a quote, a poll's question and options. */
function textsOf(msg) {
  const out = [];
  for (const x of [msg?.text, msg?.caption, msg?.quote?.text, msg?.poll?.question]) if (typeof x === 'string' && x) out.push(x);
  if (Array.isArray(msg?.poll?.options)) { const o = msg.poll.options.map((x) => (typeof x?.text === 'string' ? x.text : '')).filter(Boolean).join('\n'); if (o) out.push(o); }
  return out;
}
/** The inline keyboard buttons of a message: { text, url } (url, login_url and web_app links). */
function buttonsOf(msg) {
  const rows = msg?.reply_markup?.inline_keyboard;
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (const row of rows.slice(0, 20)) {
    if (!Array.isArray(row)) continue;
    for (const b of row.slice(0, 10)) {
      const url = typeof b?.url === 'string' ? b.url : typeof b?.login_url?.url === 'string' ? b.login_url.url : typeof b?.web_app?.url === 'string' ? b.web_app.url : null;
      if (url) out.push({ text: typeof b.text === 'string' ? b.text : '', url });
    }
  }
  return out;
}
/** Every link of a message: url / text_link entities, inline buttons, tg:// links, and anything that looks like a host in the text (also written as t[.]me). */
export function extractLinks(msg) {
  const out = new Set();
  for (const [text, ents] of [[msg?.text, msg?.entities], [msg?.caption, msg?.caption_entities]]) {
    if (typeof text !== 'string') continue;
    for (const e of Array.isArray(ents) ? ents : []) {
      if (e?.type === 'text_link' && typeof e.url === 'string') out.add(e.url);
      else if (e?.type === 'url' && Number.isInteger(e.offset) && Number.isInteger(e.length)) out.add(text.slice(e.offset, e.offset + e.length));
    }
  }
  for (const b of buttonsOf(msg)) out.add(b.url);
  for (const text of textsOf(msg)) {
    const t = text.normalize('NFKC');
    for (const re of [TG_LINK, IPFS_LINK, BARE_HOST]) for (const m of t.matchAll(re)) out.add(m[0]);
    const d = deobfuscate(t);
    if (d !== t) for (const m of d.matchAll(BARE_HOST)) out.add(m[0]);
  }
  return [...out];
}
const MENTION_CONTEXT = /\b(?:dm|pm|message|msg|contact|write|text|ask|reach|ping|telegram|tg)\b[\s:,-]{1,3}(?:me\s+)?(?:at\s+|on\s+)?@?\s?([a-z0-9_]{5,32})\b/gi;
/**
 * @usernames mentioned in a message: @word (also "@ word" and the fullwidth ＠), a username after "DM" / "contact" /
 * "message" / …, and words with an underscore that are a fake support name.
 */
export function extractMentions(msg) {
  const out = new Set();
  for (const raw of textsOf(msg)) {
    const text = raw.normalize('NFKC');
    for (const m of text.matchAll(/(?<![\w@])@\s{0,2}([a-z0-9_]{4,32})\b/gi)) out.add(m[1].toLowerCase());
    for (const m of text.matchAll(MENTION_CONTEXT)) out.add(m[1].toLowerCase());
    for (const m of text.matchAll(/(?<![\w@./])([a-z0-9]+_[a-z0-9_]+)\b/gi)) if (m[1].length <= 32 && tgUsernameVerdict(m[1]) === 'fake-support') out.add(m[1].toLowerCase());
  }
  return [...out];
}
const shownLeewayHost = (shown) => [...String(shown).normalize('NFKC').matchAll(BARE_HOST)].some((m) => skeleton(m[0].replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0]).includes(BRAND));
const hostOf = (href) => parseUrl(href)?.hostname?.toLowerCase() || '';
/** The first scam verdict among a message's links, buttons and @mentions: { reason, host } or null. opts.tier: see linkVerdict. */
export function scanMessageLinks(msg, deny = [], { tier = 'new' } = {}) {
  const text = textsOf(msg).join('\n');
  // a hidden link or a button whose visible text is a Leeway-looking address but which opens another site
  const masked = [];
  for (const [t, ents] of [[msg?.text, msg?.entities], [msg?.caption, msg?.caption_entities]]) {
    if (typeof t !== 'string' || !Array.isArray(ents)) continue;
    for (const e of ents) if (e?.type === 'text_link' && typeof e.url === 'string' && Number.isInteger(e.offset)) masked.push({ shown: t.slice(e.offset, e.offset + (e.length || 0)), url: e.url });
  }
  for (const b of buttonsOf(msg)) masked.push({ shown: b.text, url: b.url });
  for (const { shown, url } of masked) {
    const host = hostOf(url);
    if (shownLeewayHost(shown) && !isOfficialHost(host)) return { reason: 'masked-link', host };
  }
  for (const href of extractLinks(msg)) {
    const reason = linkVerdict(href, text, deny, { tier });
    if (reason) return { reason, host: hostOf(href) };
  }
  for (const name of extractMentions(msg)) { const reason = tgUsernameVerdict(name); if (reason) return { reason: `${reason} (mention)`, host: 't.me' }; }
  return null;
}

/* ---------- texts ---------- */

export const GUARD_TEXT = Object.freeze({
  secret: 'Never share a seed phrase or private key. Admins never DM first.',
  trustCa: 'Only trust the address from /ca or leeway.icu.',
  welcomeSafety: 'Admins never DM first. Leeway will never ask for your seed phrase.',
});
const mention = (user, label) => (user && /^\d{1,15}$/.test(String(user.id)) ? `<a href="tg://user?id=${user.id}">${esc(label)}</a>` : esc(label));

/** The welcome (one per 5 minutes per group at most). */
export function welcomeText() {
  return [
    '👋 <b>Welcome to the Leeway community!</b>',
    '',
    '📜 Contract: /ca · 🌐 <a href="https://leeway.icu">leeway.icu</a> · 📚 <a href="https://leeway.icu/docs.html">Docs</a>',
    '',
    `🔒 ${GUARD_TEXT.welcomeSafety}`,
  ].join('\n');
}

/* ---------- the guard ---------- */

const PERMS_NONE = Object.freeze({
  can_send_messages: false, can_send_audios: false, can_send_documents: false, can_send_photos: false, can_send_videos: false,
  can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false,
  can_add_web_page_previews: false, can_change_info: false, can_invite_users: false, can_pin_messages: false, can_manage_topics: false,
});
const PERMS_MEMBER = Object.freeze({
  can_send_messages: true, can_send_audios: true, can_send_documents: true, can_send_photos: true, can_send_videos: true,
  can_send_video_notes: true, can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true,
  can_add_web_page_previews: true, can_change_info: false, can_invite_users: true, can_pin_messages: false, can_manage_topics: false,
});
const GROUP_METHODS = new Set(['sendMessage', 'deleteMessage', 'getChatMember', 'restrictChatMember', 'getChat', 'editMessageReplyMarkup', 'editMessageText']);

function windowLimiter(max, windowMs, now) {
  const m = new Map();
  return {
    hit(key) {
      const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs);
      if (xs.length >= max) { m.set(key, xs); return true; }
      xs.push(t); m.set(key, xs); return false;
    },
  };
}
const utcClock = (ms) => new Date(ms).toISOString().slice(11, 16);

/**
 * @param {object} o
 * @param {object} o.cfg        parseGuardConfig()
 * @param {Function} [o.now]
 * @param {Function} [o.log]    one line per action; never message text (a keyed hash), never a raw user id
 * @param {string|null} [o.dataDir] where chatguard.json is kept (join times, mutes, pending warnings); null = memory only
 *
 * The runner passes `io` to each call: { api(method, body) (its Telegram client), botId (number), contract() (the /ca
 * text) }. Calls: onMessage(msg, io, { edited }), onChatMember(update, io), onCallback(cq, io) for data "cg:…",
 * command(msg, cmd, arg, io) for /guard status|muted|on|off and /warn (the runner has checked the sender is a group
 * admin), tick(io) every few seconds (batched welcome and warnings, the owner digest, deleting expired warnings, the
 * end of /guard off, saving the state file).
 */
export function createChatGuard({ cfg, now = Date.now, log = () => {}, dataDir = null }) {
  const salt = randomBytes(32);
  const h = (s) => createHmac('sha256', salt).update(String(s)).digest('hex').slice(0, 12);
  const chats = new Set(cfg.chats);
  const sessionOff = new Map(); // chat id -> when /guard off ends (ms)
  const state = new Map(); // chat id -> per-chat clocks and counters
  const joins = new Map(); // hp(chat|user) -> join time (ms), kept newMemberMs (persisted)
  const muted = new Map(); // hp(chat|user) -> { until (s), userId?, term?, at? } (persisted without userId / term)
  const admins = new Map(); // h(chat|user) -> { at, ttl, admin }
  const flagged = new Map(); // h(chat|sender) -> when a staff-like name was flagged (once per 24 h)
  const rights = new Map(); // chat id -> { at, ttl, admin, canDelete, canRestrict }
  const linked = new Map(); // chat id -> { at, id }: the group's linked channel (getChat), cached
  const caSeen = new Map(); // `${chat}|${address}` -> last reply (ms)
  const nameQueue = new Map(); // chat id -> [{ userId, restrict, term, at }]: warnings held back by the limit, batched
  const ownerQueue = []; let ownerOverflow = 0; let lastDigestAt = -Infinity;
  const scheduled = []; // { at, chat, messageId }: the guard's own warnings to delete (persisted)
  const nameLimit = windowLimiter(GUARD_LIMITS.nameWarn.max, GUARD_LIMITS.nameWarn.windowMs, now);
  const ownerLimit = windowLimiter(GUARD_LIMITS.ownerNotice.max, GUARD_LIMITS.ownerNotice.windowMs, now);
  const toggleLimit = windowLimiter(GUARD_LIMITS.toggleNotice.max, GUARD_LIMITS.toggleNotice.windowMs, now);
  const caLimit = windowLimiter(GUARD_LIMITS.ca.max, GUARD_LIMITS.ca.windowMs, now);
  const sendLimit = windowLimiter(GUARD_LIMITS.sends.max, GUARD_LIMITS.sends.windowMs, now);
  const stats = { secretsDeleted: 0, secretsWarnedOnly: 0, secretsTrustedWarned: 0, secretsMaybe: 0, caReplies: 0, caHeld: 0, namesFlagged: 0, namesBatched: 0, restricted: 0, approved: 0, linksDeleted: 0, linksWarnedOnly: 0, welcomes: 0, warns: 0, ownerNotices: 0, ownerDigested: 0, joins: 0, refused: 0, errors: 0 };
  const COUNTERS = Object.keys(stats);
  const noteLog = new Map(); // once-an-hour log lines (missing rights)
  const err = (m) => String(m?.message || m).slice(0, 140);

  /* ----- the state file: keyed hashes only (the key lives in the file, so hashes survive a restart) ----- */
  const stateFile = dataDir ? path.join(dataDir, 'chatguard.json') : null;
  let persistKey = randomBytes(32);
  let dirty = false;
  let loaded = null;
  if (stateFile) {
    try { loaded = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') log(`chat guard: state file unreadable, starting fresh: ${err(e)}`); }
    if (loaded?.v === 1 && /^[0-9a-f]{64}$/.test(String(loaded.key))) persistKey = Buffer.from(loaded.key, 'hex'); else { loaded = null; dirty = true; }
  }
  const hp = (s) => createHmac('sha256', persistKey).update(String(s)).digest('hex').slice(0, 32);
  if (loaded) {
    const t = now();
    for (const [k, at] of Object.entries(loaded.joins || {})) if (/^[0-9a-f]{32}$/.test(k) && Number.isFinite(at) && t - at < cfg.newMemberMs && at <= t + 60_000) joins.set(k, at);
    for (const [k, until] of Object.entries(loaded.muted || {})) if (/^[0-9a-f]{32}$/.test(k) && Number.isFinite(until) && until * 1000 > t) muted.set(k, { until });
    // the warnings an earlier run had posted and not yet removed: removed at the first tick
    for (const p of Array.isArray(loaded.pending) ? loaded.pending.slice(0, GUARD_LIMITS.maxScheduled) : []) if (p && chats.has(String(p.chat)) && Number.isInteger(p.messageId)) scheduled.push({ at: t, chat: String(p.chat), messageId: p.messageId });
    if (scheduled.length || joins.size || muted.size) log(`chat guard: state restored (${joins.size} join(s), ${muted.size} mute(s), ${scheduled.length} warning(s) to remove)`);
  }
  function saveState() {
    if (!stateFile || !dirty) return;
    dirty = false;
    const data = { v: 1, key: persistKey.toString('hex'), joins: Object.fromEntries(joins), muted: Object.fromEntries([...muted].map(([k, m]) => [k, m.until])), pending: scheduled.map(({ at, chat, messageId }) => ({ at, chat, messageId })) };
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmpFile = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmpFile, stateFile);
    } catch (e) { dirty = true; log(`chat guard: could not save its state: ${err(e)}`); }
  }

  const stateOf = (cid) => {
    let s = state.get(cid);
    if (!s) { s = { lastWelcomeAt: -Infinity, pendingWelcome: false, welcomeMsgId: null, lastSecretWarnAt: -Infinity, lastLinkNoteAt: -Infinity, lastNameBatchAt: -Infinity, n: Object.fromEntries(COUNTERS.map((k) => [k, 0])) }; state.set(cid, s); }
    return s;
  };
  const count = (cid, k) => { stats[k]++; stateOf(cid).n[k]++; };
  const isGuardChat = (id) => chats.has(String(id));
  const offUntil = (id) => { const u = sessionOff.get(String(id)); return u !== undefined && now() < u ? u : null; };
  const active = (id) => isGuardChat(id) && offUntil(id) === null;
  const once = (key, line) => { const t = now(); if (t - (noteLog.get(key) ?? -Infinity) >= 3_600_000) { noteLog.set(key, t); log(line); } };

  /**
   * The guard's only way out. Group methods only in a configured group chat (a negative id in PROBOT_GUARD_CHATS);
   * owner notices only as sendMessage to CREW_OWNER_ID. Anything else is refused and counted.
   */
  async function out(io, method, body, { owner = false } = {}) {
    const chat = String(body?.chat_id ?? '');
    const ok = owner
      ? method === 'sendMessage' && !!cfg.ownerId && chat === cfg.ownerId
      : GROUP_METHODS.has(method) && /^-\d+$/.test(chat) && isGuardChat(chat);
    if (!ok) { stats.refused++; throw new Error(`refused: ${method} outside the guard's chats`); }
    if ((method === 'sendMessage') && sendLimit.hit('all')) { once('sendcap', 'chat guard: send cap reached (30 a minute): holding guard messages for a minute'); throw new Error('guard send cap'); }
    return io.api(method, body);
  }
  async function send(io, cid, text, extra = {}) {
    try {
      const m = await out(io, 'sendMessage', { chat_id: cid, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });
      return m && typeof m === 'object' ? m : {};
    } catch (e) { if (!/guard send cap/.test(e.message)) { stats.errors++; log(`chat guard: send failed in ${cid}: ${err(e)}`); } return null; }
  }
  function scheduleDelete(cid, m, ms = GUARD_LIMITS.warningTtlMs) {
    if (!m || !Number.isInteger(m.message_id)) return;
    if (scheduled.length >= GUARD_LIMITS.maxScheduled) scheduled.shift();
    scheduled.push({ at: now() + ms, chat: cid, messageId: m.message_id });
    dirty = true;
  }
  async function ownerSend(io, text) {
    try { await out(io, 'sendMessage', { chat_id: cfg.ownerId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, { owner: true }); stats.ownerNotices++; return true; } catch (e) {
      if (!/guard send cap/.test(e.message)) { stats.errors++; log(`chat guard: owner notice failed: ${err(e)}`); }
      return false;
    }
  }
  /** A notice to the owner; over its hourly budget (or when it cannot be sent) it goes into the next digest ("+N more"). */
  async function notifyOwner(io, text, digestLine, limiter = ownerLimit) {
    if (!cfg.ownerId) return false;
    if (!limiter.hit('owner') && (await ownerSend(io, text))) return true;
    if (ownerQueue.length < GUARD_LIMITS.maxQueue) ownerQueue.push(digestLine); else ownerOverflow++;
    return false;
  }
  async function flushOwnerDigest(io) {
    if (!cfg.ownerId || (!ownerQueue.length && !ownerOverflow) || now() - lastDigestAt < GUARD_LIMITS.ownerDigestEveryMs) return false;
    lastDigestAt = now();
    const items = ownerQueue.splice(0, 15);
    const more = ownerQueue.length + ownerOverflow;
    const text = [`🛡 <b>Chat guard</b>: +${items.length + more} more notice(s) held back by the hourly limit`, '', ...items.map((l) => `• ${l}`), ...(more ? [`…and ${more} more (/guard status in the group)`] : [])].join('\n');
    if (await ownerSend(io, text)) { stats.ownerDigested += items.length + ownerOverflow; ownerOverflow = 0; return true; }
    ownerQueue.unshift(...items);
    return false;
  }

  /** The bot's rights in a guard chat (cached). A failed check counts as "no rights" for a minute. */
  async function botRights(cid, io) {
    const c = rights.get(cid);
    if (c && now() - c.at < c.ttl) return c;
    let r;
    try {
      const m = await out(io, 'getChatMember', { chat_id: cid, user_id: io.botId });
      const admin = m?.status === 'administrator' || m?.status === 'creator';
      r = { at: now(), ttl: GUARD_LIMITS.rightsTtlMs, admin, canDelete: admin && (m.status === 'creator' || m.can_delete_messages === true), canRestrict: admin && (m.status === 'creator' || m.can_restrict_members === true) };
    } catch (e) { r = { at: now(), ttl: 60_000, admin: false, canDelete: false, canRestrict: false, unknown: true }; log(`chat guard: rights check failed in ${cid}: ${err(e)}`); }
    rights.set(cid, r);
    if (!r.canDelete) once(`nodelete|${cid}`, `chat guard: no "Delete messages" right in ${cid}: secrets and scam links get a warning only (make the bot an admin with Delete messages)`);
    return r;
  }
  async function deleteMsg(cid, messageId, io) {
    if (!Number.isInteger(messageId)) return false;
    const r = await botRights(cid, io);
    if (!r.canDelete) return false;
    try { await out(io, 'deleteMessage', { chat_id: cid, message_id: messageId }); return true; } catch (e) {
      stats.errors++; rights.delete(cid); log(`chat guard: delete failed in ${cid}: ${err(e)}`); return false;
    }
  }
  /** A member's status in the group (fresh, never cached), or null when it cannot be read. */
  async function memberOf(cid, userId, io) {
    try { return await out(io, 'getChatMember', { chat_id: cid, user_id: userId }); } catch (e) { log(`chat guard: member check failed in ${cid}: ${err(e)}`); return null; }
  }
  /** A group admin (creator/administrator), cached by keyed hash. Errors count as "not an admin" (for a minute). */
  async function isAdmin(cid, userId, io, { fresh = false } = {}) {
    if (userId === undefined || userId === null || Number(userId) < 0) return false;
    const k = h(`${cid}|${userId}`);
    const c = admins.get(k);
    if (!fresh && c && now() - c.at < c.ttl) return c.admin;
    let admin = false; let ttl = GUARD_LIMITS.adminTtlMs;
    try { const m = await out(io, 'getChatMember', { chat_id: cid, user_id: userId }); admin = m?.status === 'creator' || m?.status === 'administrator'; } catch (e) { ttl = 60_000; log(`chat guard: admin check failed in ${cid}: ${err(e)}`); }
    if (admin) ttl = GUARD_LIMITS.adminYesTtlMs;
    admins.set(k, { at: now(), ttl, admin });
    return admin;
  }
  /** The group's linked channel (its posts and the posts admins send as it are trusted), cached for the rights TTL. */
  async function isLinkedChannel(cid, channelId, io) {
    let c = linked.get(cid);
    if (!c || now() - c.at >= GUARD_LIMITS.rightsTtlMs) {
      let id = null;
      try { const g = await out(io, 'getChat', { chat_id: cid }); if (Number.isSafeInteger(g?.linked_chat_id)) id = String(g.linked_chat_id); } catch (e) { log(`chat guard: getChat failed in ${cid}: ${err(e)}`); }
      c = { at: now(), id }; linked.set(cid, c);
    }
    return c.id !== null && c.id === String(channelId);
  }
  const isStaff = (id) => id !== undefined && id !== null && cfg.staff.has(String(id));
  const joinKey = (cid, userId) => hp(`${cid}|${userId}`);
  const isNew = (cid, userId) => { const at = joins.get(joinKey(cid, userId)); return at !== undefined && now() - at < cfg.newMemberMs; };

  function prune() {
    const t = now();
    for (const [k, at] of joins) if (t - at >= cfg.newMemberMs) { joins.delete(k); dirty = true; }
    for (const [k, m] of muted) if (m.until * 1000 <= t) { muted.delete(k); dirty = true; }
    for (const [k, c] of admins) if (t - c.at >= c.ttl) admins.delete(k);
    for (const [k, at] of flagged) if (t - at >= Math.max(cfg.newMemberMs, 24 * 3_600_000)) flagged.delete(k);
    for (const [k, at] of caSeen) if (t - at >= GUARD_LIMITS.caPerAddressMs) caSeen.delete(k);
    for (const [cid, q] of nameQueue) { const keep = q.filter((x) => t - x.at < 3_600_000); if (keep.length) nameQueue.set(cid, keep); else nameQueue.delete(cid); }
  }

  /* ----- welcome ----- */
  async function maybeWelcome(cid, io) {
    const st = stateOf(cid);
    if (!st.pendingWelcome || !active(cid) || now() - st.lastWelcomeAt < GUARD_LIMITS.welcomeEveryMs) return false;
    st.pendingWelcome = false; st.lastWelcomeAt = now();
    if (st.welcomeMsgId) { const old = st.welcomeMsgId; st.welcomeMsgId = null; await deleteMsg(cid, old, io); } // one welcome on screen
    const m = await send(io, cid, welcomeText());
    if (m) { count(cid, 'welcomes'); if (Number.isInteger(m.message_id)) st.welcomeMsgId = m.message_id; }
    return !!m;
  }

  /* ----- joins, names and mutes ----- */
  async function onJoin(cid, member, adder, joinMessageId, dateSec, io) {
    if (!member || member.id === undefined || member.id === io.botId) return null;
    const key = joinKey(cid, member.id);
    const prev = joins.get(key);
    const joinedAt = Number.isFinite(dateSec) ? Math.min(now(), dateSec * 1000) : now();
    if (prev !== undefined && Math.abs(joinedAt - prev) < GUARD_LIMITS.joinDedupMs) return null;
    joins.set(key, joinedAt); dirty = true;
    count(cid, 'joins');
    const stale = Number.isFinite(dateSec) && now() / 1000 - dateSec > GUARD_LIMITS.staleSec;
    if (stale) return 'stale';
    const st = stateOf(cid);
    let flaggedAs = null;
    if (cfg.names && !isStaff(member.id)) {
      const info = nameInfo(displayName(member), member.username);
      const addedByAdmin = adder && adder.id !== member.id && (isStaff(adder.id) || (await isAdmin(cid, adder.id, io)));
      if (info.term && !addedByAdmin) flaggedAs = await flagName(cid, member, info, joinMessageId, io);
    }
    if (cfg.welcome && !member.is_bot) { st.pendingWelcome = true; await maybeWelcome(cid, io); }
    return flaggedAs || 'join';
  }
  const approveButton = (userId, label = '✅ Approve (admins)') => ({ text: label, callback_data: `cg:ok:${userId}` });
  function nameWarnText(sender, { channel = false, newMember = true, mute = false } = {}) {
    const who = channel ? 'a member posting as a channel' : mention(sender, newMember ? 'this new member' : 'this member');
    const lines = [
      `⚠️ <b>Heads-up:</b> ${who} has a name that looks like Leeway staff, but is not on the team.`,
      'Admins never DM first. Ignore any DM offering support, airdrops or wallet help.',
    ];
    if (mute) lines.push('', 'They can read but not post until an admin approves (or for 24 h).');
    return lines.join('\n');
  }
  /** Mutes a member for GUARD_LIMITS.muteSec and remembers it (the Approve button and /guard muted need it). */
  async function muteMember(cid, userId, term, io) {
    const until = Math.floor(now() / 1000) + GUARD_LIMITS.muteSec;
    try {
      await out(io, 'restrictChatMember', { chat_id: cid, user_id: userId, permissions: PERMS_NONE, use_independent_chat_permissions: true, until_date: until });
    } catch (e) { stats.errors++; rights.delete(cid); log(`chat guard: restrict failed in ${cid}: ${err(e)}`); return false; }
    muted.set(joinKey(cid, userId), { until, userId, term, at: now() }); dirty = true;
    count(cid, 'restricted');
    return true;
  }
  function queueName(cid, entry) {
    const q = nameQueue.get(cid) || [];
    if (q.length < GUARD_LIMITS.maxQueue) q.push({ ...entry, at: now() });
    nameQueue.set(cid, q);
    count(cid, 'namesBatched');
  }
  /**
   * A staff-like name: a warning in the group and a notice to the owner. With PROBOT_GUARD_RESTRICT=1 and a strong name
   * (Leeway + a staff word, or a near copy of an official username) of a new member, the warning carries an Approve
   * button and the member is muted for 24 h only once that warning is in the chat (exempt from the warning limit; if it
   * cannot be sent now it goes into the next batched warning, and the mute follows that one). Warnings over the limit
   * are batched (tick), owner notices over theirs go into the digest.
   */
  async function flagName(cid, sender, info, replyToId, io, { channel = false, newMember = true } = {}) {
    flagged.set(h(`${cid}|${sender.id}`), now());
    count(cid, 'namesFlagged');
    const wantMute = cfg.restrict && info.strong && newMember && !channel;
    let canMute = false;
    if (wantMute) {
      const r = await botRights(cid, io);
      canMute = r.canRestrict;
      if (!canMute) once(`norestrict|${cid}`, `chat guard: PROBOT_GUARD_RESTRICT=1 but no "Ban users" (restrict) right in ${cid}: warning only`);
    }
    const reply = Number.isInteger(replyToId) ? { reply_parameters: { message_id: replyToId, allow_sending_without_reply: true } } : {};
    let restricted = false; let queued = false;
    if (canMute) {
      const m = await send(io, cid, nameWarnText(sender, { mute: true }), { ...reply, reply_markup: { inline_keyboard: [[approveButton(sender.id)]] } });
      if (m) {
        restricted = await muteMember(cid, sender.id, info.term, io);
        if (!restricted && Number.isInteger(m.message_id)) await out(io, 'editMessageText', { chat_id: cid, message_id: m.message_id, text: nameWarnText(sender), parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      } else { queueName(cid, { userId: sender.id, restrict: true, term: info.term }); queued = true; }
    } else if (!nameLimit.hit(cid)) {
      if (!(await send(io, cid, nameWarnText(sender, { channel, newMember }), reply))) { queueName(cid, { userId: sender.id, restrict: false, term: info.term, channel }); queued = true; }
    } else { queueName(cid, { userId: sender.id, restrict: false, term: info.term, channel }); queued = true; }
    log(`chat guard: staff-like name in ${cid} (${channel ? 'channel' : 'user'}#${h(sender.id)}, matched "${info.term}"${info.strong ? ', strong' : ''}${newMember ? '' : ', long-time member'})${restricted ? ', muted 24 h until an admin approves' : ''}${queued ? ', warning batched' : ''}`);
    if (cfg.ownerId) {
      const name = (channel ? String(sender.title || '') : displayName(sender)).slice(0, 64);
      const handle = sender.username ? ` · @${esc(String(sender.username).slice(0, 32))}` : '';
      const what = channel ? 'a post sent as a channel with a staff-like name' : newMember ? 'a new member with a staff-like name' : 'a long-time member posting with a staff-like name';
      const muteLine = restricted ? 'Muted until an admin taps Approve in the group (24 h at most).' : queued && wantMute && canMute ? 'Will be muted once the batched warning with its Approve button is in the chat.' : 'Not muted (warn only). Ban them in the group if needed.';
      const text = [
        `🛡 <b>Chat guard</b>: ${what}`,
        `Chat: <code>${esc(cid)}</code> · matched "${esc(info.term)}"`,
        `${channel ? 'Channel' : 'User'} id: <code>${esc(sender.id)}</code>${handle}${name ? ` · name: <code>${esc(name)}</code>` : ''}`,
        muteLine,
        `A real team member${channel ? ' channel' : ''}? Add the id to PROBOT_GUARD_STAFF.`,
      ].join('\n');
      await notifyOwner(io, text, `<code>${esc(cid)}</code> · ${channel ? 'channel' : 'user'} <code>${esc(sender.id)}</code>${handle} · matched "${esc(info.term)}"${restricted ? ' · muted' : ''}`);
    }
    return restricted ? 'name-restricted' : 'name';
  }
  /** The batched impersonation warning: up to 10 held-back members in one message, with Approve buttons for the mutes. */
  async function flushNameBatch(cid, io) {
    const q = nameQueue.get(cid);
    const st = stateOf(cid);
    if (!q?.length || now() - st.lastNameBatchAt < GUARD_LIMITS.nameBatchEveryMs) return false;
    const batch = q.slice(0, 10);
    const canMute = batch.some((b) => b.restrict) ? (await botRights(cid, io)).canRestrict : false;
    st.lastNameBatchAt = now();
    const lines = [
      `⚠️ <b>Heads-up:</b> ${batch.length} more ${batch.length === 1 ? 'member has a name' : 'members have names'} that look like Leeway staff, but ${batch.length === 1 ? 'is' : 'are'} not on the team:`,
      ...batch.map((b, i) => `${i + 1}. ${b.channel ? 'a member posting as a channel' : mention({ id: b.userId }, `member ${i + 1}`)}${b.restrict && canMute ? ' (muted until approved, 24 h at most)' : ''}`),
      '',
      'Admins never DM first. Ignore any DM offering support, airdrops or wallet help.',
    ];
    const buttons = batch.map((b, i) => (b.restrict && canMute ? approveButton(b.userId, `✅ Approve ${i + 1}`) : null)).filter(Boolean);
    const rows = []; for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
    const m = await send(io, cid, lines.join('\n'), rows.length ? { reply_markup: { inline_keyboard: rows } } : {});
    if (!m) return false;
    q.splice(0, batch.length);
    if (!q.length) nameQueue.delete(cid);
    for (const b of batch) if (b.restrict && canMute) await muteMember(cid, b.userId, b.term, io);
    log(`chat guard: batched name warning in ${cid} (${batch.length} member(s), ${buttons.length} muted)`);
    return true;
  }

  /* ----- messages ----- */
  async function onMessage(msg, io, { edited = false } = {}) {
    const chat = msg?.chat;
    if (!chat || !active(chat.id)) return null;
    const cid = String(chat.id);
    prune();
    if (!edited && Array.isArray(msg.new_chat_members) && msg.new_chat_members.length) {
      let last = null;
      for (const m of msg.new_chat_members.slice(0, 50)) last = (await onJoin(cid, m, msg.from, msg.message_id, msg.date, io)) || last;
      return { stop: true, action: last || 'join' };
    }
    const from = msg.from || null;
    if (from && from.id === io.botId) return null;
    const sc = msg.sender_chat && typeof msg.sender_chat === 'object' && Number.isSafeInteger(msg.sender_chat.id) ? msg.sender_chat : null;
    const anonAdmin = !!(sc && String(sc.id) === cid);
    const autoForward = msg.is_automatic_forward === true;
    const channel = sc && !anonAdmin && !autoForward ? sc : null; // a post sent as a channel: the channel is the sender
    const text = typeof msg.text === 'string' ? msg.text : typeof msg.caption === 'string' ? msg.caption : '';
    const entities = typeof msg.text === 'string' ? msg.entities : msg.caption_entities;
    const dateSec = edited ? (msg.edit_date ?? msg.date) : msg.date;
    const stale = Number.isFinite(dateSec) && now() / 1000 - dateSec > GUARD_LIMITS.staleSec;
    const st = stateOf(cid);
    // in a forum group, the guard's messages go to the topic the message was in
    const topic = msg.is_topic_message === true && Number.isInteger(msg.message_thread_id) ? { message_thread_id: msg.message_thread_id } : {};
    const replyTo = { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } };
    const senderId = channel ? channel.id : from?.id;
    // trusted without a Bot API call: an anonymous admin, the linked channel's automatic forward, PROBOT_GUARD_STAFF
    const cheapTrusted = anonAdmin || autoForward || isStaff(senderId);
    // the rest is asked only when the guard is about to act: the linked channel (getChat), a group admin (getChatMember)
    const senderIsAdmin = async () => (channel ? false : !!from && !from.is_bot && (await isAdmin(cid, from.id, io)));
    let trustedMemo = null;
    const trusted = async () => {
      if (trustedMemo === null) trustedMemo = cheapTrusted || (channel ? await isLinkedChannel(cid, channel.id, io) : await senderIsAdmin());
      return trustedMemo;
    };

    // 1. a seed phrase or private key: deleted from anyone (admins too); a 64-hex from an admin, staff or the linked
    //    channel (release checksums) and the "maybe" cases get a warning instead
    const others = textsOf(msg).filter((x) => x !== text);
    const scan = [text, ...others].filter(Boolean).join('\n');
    const secret = scan ? secretInfo(scan, { entities: text ? entities : null }) : null;
    if (secret && secret.kind !== 'maybe' && !(secret.hex && (await trusted()))) {
      const deleted = await deleteMsg(cid, msg.message_id, io);
      count(cid, deleted ? 'secretsDeleted' : 'secretsWarnedOnly');
      log(`chat guard: ${secret.kind === 'key' ? `private key${secret.format ? ` (${secret.format})` : ''}` : 'seed phrase'} in ${cid} (msg#${h(scan)}, ${channel ? 'channel' : 'user'}#${h(senderId ?? 'anon')}): ${deleted ? 'deleted' : 'NOT deleted (no right), warned'}`);
      if (!stale && now() - st.lastSecretWarnAt >= GUARD_LIMITS.secretWarnEveryMs) {
        st.lastSecretWarnAt = now();
        const lead = deleted
          ? `⚠️ ${channel ? 'Heads-up' : mention(from, 'Heads-up')}: I removed a message that looked like a seed phrase or private key. If it was real, move your funds to a new wallet now.`
          : '⚠️ That message looks like a seed phrase or private key: delete it now, and if it is real, move your funds to a new wallet.';
        const m = await send(io, cid, `${lead}\n\n<b>${GUARD_TEXT.secret}</b>`, deleted ? topic : { ...topic, ...replyTo });
        scheduleDelete(cid, m);
      }
      return { stop: true, action: deleted ? 'secret-deleted' : 'secret-warned' };
    }
    if (secret && !(secret.kind === 'maybe' && (await trusted()))) {
      const hexFromTrusted = secret.kind !== 'maybe';
      count(cid, hexFromTrusted ? 'secretsTrustedWarned' : 'secretsMaybe');
      log(`chat guard: ${hexFromTrusted ? '64-hex from an admin / staff / linked channel' : 'possible key or seed'} in ${cid} (msg#${h(scan)}): warned, not deleted`);
      if (!stale && now() - st.lastSecretWarnAt >= GUARD_LIMITS.secretWarnEveryMs) {
        st.lastSecretWarnAt = now();
        const lead = hexFromTrusted
          ? 'ℹ️ That looks like a 64-character hex key. If it is a checksum, a hash or a tx id, all good. If it is a private key, delete it now and move the funds to a new wallet.'
          : '⚠️ If that is a private key or a seed phrase (even with a word wrong or missing), delete it now and move your funds to a new wallet. If it is a tx hash, all good.';
        const m = await send(io, cid, `${lead}\n\n<b>${GUARD_TEXT.secret}</b>`, { ...topic, ...replyTo });
        scheduleDelete(cid, m);
      }
      return { stop: true, action: hexFromTrusted ? 'secret-trusted-warned' : 'secret-maybe' };
    }
    if (!channel && (!from || from.is_bot)) return null; // other bots (a channel's posts arrive from a bot account too)
    if (cheapTrusted || (channel && (await isLinkedChannel(cid, channel.id, io)))) return null;

    // 1b. names: a new member who joined as "Bob" and renamed to "Leeway Support" before posting (flagged once, like at
    //     the join); a channel posting with a staff-like title; a long-time member with "Leeway + a staff word" (warn only)
    const fkey = h(`${cid}|${senderId}`);
    if (cfg.names && !stale && !flagged.has(fkey)) {
      if (channel) {
        const info = nameInfo(channel.title, channel.username);
        if (info.term) await flagName(cid, channel, info, msg.message_id, io, { channel: true, newMember: false });
      } else if (!edited) {
        const info = nameInfo(displayName(from), from.username);
        const fresh = isNew(cid, from.id);
        if ((fresh ? info.term : info.strong) && !(await senderIsAdmin())) await flagName(cid, from, info, msg.message_id, io, { newMember: fresh });
      }
    }

    // 2. scam links (and fake support @mentions): members who joined < 24 h ago and channels; everyone with LINKS=all
    if (cfg.links !== 'off') {
      const fresh = !!channel || isNew(cid, from.id);
      const tier = fresh ? (cfg.links === 'new-strict' ? 'strict' : 'new') : cfg.links === 'all' ? 'all' : null;
      const bad = tier ? scanMessageLinks(msg, cfg.deny, { tier }) : null;
      if (bad && !(await senderIsAdmin())) {
        const deleted = await deleteMsg(cid, msg.message_id, io);
        count(cid, deleted ? 'linksDeleted' : 'linksWarnedOnly');
        log(`chat guard: scam link (${bad.reason}, host#${h(bad.host)}) in ${cid} (msg#${h(text)}, ${channel ? 'channel' : 'user'}#${h(senderId)}): ${deleted ? 'deleted' : 'NOT deleted (no right), warned'}`);
        if (!stale && now() - st.lastLinkNoteAt >= GUARD_LIMITS.linkNoteEveryMs) {
          st.lastLinkNoteAt = now();
          const strict = bad.reason === 'new-strict';
          const m = deleted
            ? await send(io, cid, strict ? '🚫 Removed a link from a new member: links are held back for the first day here. Admins never DM first.' : '🚫 Removed a link that looked like a scam. Admins never DM first, and Leeway never asks you to connect a wallet to claim anything.', topic)
            : await send(io, cid, '⚠️ Careful: the link above looks like a scam. Do not connect a wallet. Admins never DM first.', { ...topic, ...replyTo });
          scheduleDelete(cid, m);
        }
        return { stop: true, action: deleted ? 'link-deleted' : 'link-warned' };
      }
    }

    // 3. a fake contract address (edits too): a reply with the real one; once per address per 2 minutes, at most 6 a
    //    10 minutes per group; never deletes
    if (!stale && cfg.ca && text && !text.trim().startsWith('/')) {
      const fakes = fakeContractAddresses(text);
      const fresh = fakes.filter((a) => now() - (caSeen.get(`${cid}|${a}`) ?? -Infinity) >= GUARD_LIMITS.caPerAddressMs);
      if (fresh.length) {
        if (await senderIsAdmin()) return null;
        if (caLimit.hit(cid)) { count(cid, 'caHeld'); once(`cacap|${cid}`, `chat guard: contract replies capped in ${cid} (${GUARD_LIMITS.ca.max} per 10 minutes)`); return null; }
        for (const a of fakes) caSeen.set(`${cid}|${a}`, now());
        const real = typeof io.contract === 'function' ? io.contract() : `📜 <b>$LEEWAY contract</b>\n\n<code>${TOKEN}</code>`;
        const m = await send(io, cid, `ℹ️ That is not the $LEEWAY contract.\n\n${real}\n\n<b>${GUARD_TEXT.trustCa}</b>`, { ...topic, ...replyTo });
        if (m) count(cid, 'caReplies');
        log(`chat guard: other contract address with CA wording in ${cid} (msg#${h(text)}${edited ? ', edited' : ''}): ${m ? 'replied with /ca' : 'reply failed'}`);
        return { stop: true, action: 'ca' };
      }
    }
    return null;
  }

  /** chat_member updates: a member who was not in the chat and now is (joined, was added, or a join request approved). */
  async function onChatMember(u, io) {
    const chat = u?.chat;
    if (!chat || !isGuardChat(chat.id)) return null;
    const cid = String(chat.id);
    const was = u.old_chat_member; const is = u.new_chat_member;
    const userId = is?.user?.id ?? was?.user?.id;
    const adminish = (m) => m?.status === 'administrator' || m?.status === 'creator';
    // promoted, demoted or rights changed: forget the cached answer at once (a demoted admin is not exempt any more)
    if (userId !== undefined && (adminish(was) || adminish(is))) admins.delete(h(`${cid}|${userId}`));
    if (!active(cid)) return null;
    const inChat = (m) => !!m && (['member', 'administrator', 'creator'].includes(m.status) || (m.status === 'restricted' && m.is_member !== false));
    if (!is?.user || inChat(was) || !inChat(is) || adminish(is)) return null;
    prune();
    return onJoin(cid, is.user, u.from, null, u.date, io);
  }

  /**
   * The "✅ Approve" button: lifts a guard mute with the group's default permissions. Only for a member the guard muted
   * (and still muted), only by the owner or an admin with the "Ban users" right. -> { toast, alert }
   */
  async function onCallback(cq, io) {
    const chat = cq?.message?.chat;
    const m = /^cg:ok:(\d{1,15})$/.exec(String(cq?.data || ''));
    if (!chat || !m || !isGuardChat(chat.id) || !cq.from) return { toast: '' };
    const cid = String(chat.id);
    const target = Number(m[1]);
    const dropButton = async () => {
      if (!Number.isInteger(cq.message.message_id)) return;
      const rows = Array.isArray(cq.message.reply_markup?.inline_keyboard) ? cq.message.reply_markup.inline_keyboard.map((r) => (Array.isArray(r) ? r.filter((b) => b?.callback_data !== cq.data) : [])).filter((r) => r.length) : [];
      await out(io, 'editMessageReplyMarkup', { chat_id: cid, message_id: cq.message.message_id, reply_markup: { inline_keyboard: rows } }).catch(() => {});
    };
    const presser = await memberOf(cid, cq.from.id, io);
    const isAdm = presser?.status === 'creator' || presser?.status === 'administrator';
    if (!isAdm) return { toast: 'Only group admins can approve.', alert: true };
    if (presser.status !== 'creator' && presser.can_restrict_members !== true) return { toast: 'Only the owner or an admin with the "Ban users" right can approve.', alert: true };
    const key = joinKey(cid, target);
    const entry = muted.get(key);
    if (!entry || entry.until * 1000 <= now()) { await dropButton(); return { toast: 'Nothing to approve: the guard has not muted this member (or the mute has ended).', alert: true }; }
    const cur = await memberOf(cid, target, io);
    if (!cur || cur.status !== 'restricted' || cur.can_send_messages !== false) {
      muted.delete(key); dirty = true; await dropButton();
      return { toast: cur ? 'Nothing to lift: this member is no longer muted (or was removed by an admin).' : 'Could not read the member: try again in a minute.', alert: true };
    }
    let permissions = PERMS_MEMBER;
    try { const c = await out(io, 'getChat', { chat_id: cid }); if (c?.permissions && typeof c.permissions === 'object') permissions = c.permissions; } catch (e) { log(`chat guard: getChat failed in ${cid}: ${err(e)}`); }
    try {
      await out(io, 'restrictChatMember', { chat_id: cid, user_id: target, permissions, use_independent_chat_permissions: false });
    } catch (e) { stats.errors++; log(`chat guard: approve failed in ${cid}: ${err(e)}`); return { toast: 'Could not lift the mute: does the bot still have the "Ban users" right?', alert: true }; }
    muted.delete(key); dirty = true;
    count(cid, 'approved');
    log(`chat guard: approved user#${h(target)} in ${cid} (by admin#${h(cq.from.id)})`);
    await dropButton();
    return { toast: 'Approved: they can post now.' };
  }

  function mutedHere(cid) {
    const t = now(); const known = []; let unknown = 0;
    for (const [k, e] of muted) {
      if (e.until * 1000 <= t) continue;
      if (e.userId !== undefined && joinKey(cid, e.userId) === k) known.push(e); else if (e.userId === undefined) unknown++;
    }
    return { known: known.sort((a, b) => a.until - b.until), unknown };
  }
  function mutedText(cid) {
    const { known, unknown } = mutedHere(cid);
    const lines = ['🔇 <b>Muted by the chat guard</b> · this chat', ''];
    if (!known.length && !unknown) lines.push('Nobody is muted by the guard right now.');
    const shown = known.slice(0, 10);
    shown.forEach((e, i) => lines.push(`${i + 1}. ${mention({ id: e.userId }, `member ${i + 1}`)} · matched "${esc(e.term || '?')}" · ${Math.max(1, Math.round((e.until * 1000 - now()) / 3_600_000))} h left`));
    if (known.length > shown.length) lines.push(`…and ${known.length - shown.length} more.`);
    // a guard muted chat members it only knows by keyed hash after a restart (their user ids are not stored)
    if (unknown) lines.push('', `${unknown} muted before the last restart, in any guard chat: their Approve buttons in the chat still work, and each mute ends by itself within 24 h.`);
    if (known.length || unknown) lines.push('', 'Approve lifts the mute (owner or admins with "Ban users").');
    const buttons = shown.map((e, i) => approveButton(e.userId, `✅ Approve ${i + 1}`));
    const rows = []; for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
    return { text: lines.join('\n'), buttons: rows };
  }

  async function statusText(cid, io) {
    const id = esc(cid.replace(/[^0-9-]/g, ''));
    if (!isGuardChat(cid)) {
      return ['🛡 <b>Chat guard</b> · this chat', '', `Not enabled here. The server admin enables it by adding <code>${id}</code> to PROBOT_GUARD_CHATS (docs/OPS-DEPLOY.md, 2a.9). The bot does nothing in other chats.`].join('\n');
    }
    const r = await botRights(cid, io);
    const yes = (b) => (b ? '✅' : '❌');
    const n = stateOf(cid).n;
    const off = offUntil(cid);
    const { known, unknown } = mutedHere(cid);
    const linksLine = cfg.links === 'off' ? 'off' : cfg.links === 'all' ? 'everyone (more patterns for new members)' : `members who joined < ${Math.round(cfg.newMemberMs / 3_600_000)} h ago and channels${cfg.links === 'new-strict' ? ' (new-strict: every link but the official ones)' : ''}`;
    const lines = [
      '🛡 <b>Chat guard</b> · this chat',
      '',
      `State: <b>${off ? `off until ${utcClock(off)} UTC` : 'on'}</b>${off ? ' (/guard on turns it back on sooner)' : ''}`,
      `Bot rights: ${r.unknown ? 'could not be read' : r.admin ? `admin · delete messages ${yes(r.canDelete)} · restrict members ${yes(r.canRestrict)}` : 'not an admin: warnings only, nothing can be deleted'}`,
      '',
      '<b>Checks</b>',
      `• seed phrases and private keys: ${r.canDelete ? 'deleted' : 'warned (no delete right)'}, warning removed after 60 s; checksums from admins and staff: a note only`,
      `• fake contract addresses: ${cfg.ca ? 'a reply with /ca, once per address per 2 min' : 'off'}`,
      `• staff-like names: ${cfg.names ? `warn${cfg.restrict ? ' + mute 24 h until approved (Leeway + staff word only)' : ''}${cfg.ownerId ? ' + owner notice' : ''}` : 'off'} · ${cfg.staff.size} allowlisted${known.length + unknown ? ` · ${known.length + unknown} muted (/guard muted)` : ''}`,
      `• scam links: ${linksLine}${cfg.deny.length ? ` · +${cfg.deny.length} denied domain(s)` : ''}`,
      `• welcome: ${cfg.welcome ? 'once per 5 min at most' : 'off'}`,
      '',
      `Since start: ${n.secretsDeleted + n.secretsWarnedOnly} secret(s), ${n.secretsTrustedWarned + n.secretsMaybe} secret note(s), ${n.linksDeleted + n.linksWarnedOnly} scam link(s), ${n.caReplies} contract repl${n.caReplies === 1 ? 'y' : 'ies'}, ${n.namesFlagged} name warning(s), ${n.restricted} mute(s), ${n.welcomes} welcome(s), ${n.warns} /warn.`,
    ];
    return lines.join('\n');
  }

  /**
   * /guard status|muted|on|off and /warn from a group admin (the runner checked). -> { text, buttons? } to answer, or
   * null (nothing to answer: /warn did its job, or the chat is not a guard chat and /warn stays silent there).
   * /guard off: the owner or an admin with "Delete messages" or "Ban users" (checked here, fresh), for 60 minutes, and
   * the owner is told (CREW_OWNER_ID).
   */
  async function command(msg, cmd, arg, io) {
    const cid = String(msg?.chat?.id ?? '');
    if (cmd === '/warn') {
      if (!active(cid)) return null;
      const target = msg.reply_to_message;
      if (!target || !Number.isInteger(target.message_id) || target.from?.id === io.botId) return { text: 'Reply to the message you want to flag with /warn.' };
      const m = await send(io, cid, `⚠️ <b>Warning from the admins</b> about ${target.from && !target.from.is_bot ? mention(target.from, 'this message') : 'this message'}. Keep to the chat rules.\n\n${GUARD_TEXT.secret}`, { reply_parameters: { message_id: target.message_id, allow_sending_without_reply: true } });
      if (m) count(cid, 'warns');
      log(`chat guard: /warn in ${cid} (by admin#${h(msg.from?.id ?? 'anon')})`);
      await deleteMsg(cid, msg.message_id, io); // the /warn itself, when the bot may
      return null;
    }
    if (cmd !== '/guard') return null;
    const a = String(arg || '').trim().toLowerCase();
    const idText = esc(cid.replace(/[^0-9-]/g, ''));
    if (a === 'muted') {
      if (!isGuardChat(cid)) return { text: await statusText(cid, io) };
      return mutedText(cid);
    }
    if (a === 'on' || a === 'off') {
      if (!isGuardChat(cid)) return { text: `🛡 The chat guard can only run in chats listed in PROBOT_GUARD_CHATS; this chat (<code>${idText}</code>) is not, so it stays off here.` };
      const anon = !!(msg.sender_chat && String(msg.sender_chat.id) === cid);
      const who = anon ? 'an anonymous admin' : `admin <code>${esc(msg.from?.id ?? '?')}</code>`;
      if (a === 'off') {
        if (anon) return { text: '🛡 To turn the chat guard off, send /guard off as yourself (not anonymously): the bot has to see that you are the owner or an admin with "Delete messages" or "Ban users".' };
        const me = await memberOf(cid, msg.from?.id, io);
        const allowed = me?.status === 'creator' || (me?.status === 'administrator' && (me.can_delete_messages === true || me.can_restrict_members === true));
        if (!allowed) { log(`chat guard: /guard off refused in ${cid} (admin#${h(msg.from?.id ?? 'anon')} lacks the rights)`); return { text: '🛡 Only the group owner or an admin with the "Delete messages" or "Ban users" right can turn the chat guard off.' }; }
        const until = now() + GUARD_LIMITS.offMs;
        sessionOff.set(cid, until);
        log(`chat guard: off in ${cid} until ${utcClock(until)} UTC (by admin#${h(msg.from.id)})`);
        await notifyOwner(io, [`🛡 <b>Chat guard</b>: turned <b>off</b> in <code>${idText}</code> by ${who}${msg.from?.username ? ` (@${esc(String(msg.from.username).slice(0, 32))})` : ''}.`, `It turns itself back on at ${utcClock(until)} UTC; /guard on in the group turns it on sooner. Not you or your team? Check the group's admins.`].join('\n'), `<code>${idText}</code> · guard turned off by ${who}`, toggleLimit);
        return { text: `🛡 Chat guard is <b>off</b> in this chat until ${utcClock(until)} UTC (60 minutes; it turns itself back on, /guard on sooner). The owner has been told.` };
      }
      const wasOff = offUntil(cid) !== null;
      sessionOff.delete(cid);
      log(`chat guard: on in ${cid} (by admin#${h(msg.from?.id ?? 'anon')})`);
      if (wasOff) await notifyOwner(io, `🛡 <b>Chat guard</b>: turned back <b>on</b> in <code>${idText}</code> by ${who}.`, `<code>${idText}</code> · guard turned back on by ${who}`, toggleLimit);
      return { text: '🛡 Chat guard is <b>on</b> in this chat.' };
    }
    return { text: await statusText(cid, io) };
  }

  /** Every few seconds: the end of /guard off, the batched welcome and warnings, the owner digest, expired warnings, the state file. */
  async function tick(io) {
    for (const [cid, until] of [...sessionOff]) {
      if (now() < until) continue;
      sessionOff.delete(cid);
      log(`chat guard: back on in ${cid} (the 60 minutes of /guard off are over)`);
      await notifyOwner(io, `🛡 <b>Chat guard</b>: back <b>on</b> in <code>${esc(cid)}</code> (the 60 minutes of /guard off are over).`, `<code>${esc(cid)}</code> · guard back on by itself`, toggleLimit);
    }
    for (const cid of chats) await maybeWelcome(cid, io);
    for (const cid of chats) if (active(cid)) await flushNameBatch(cid, io);
    await flushOwnerDigest(io);
    const t = now();
    const due = [];
    for (let i = scheduled.length - 1; i >= 0; i--) if (scheduled[i].at <= t) due.push(...scheduled.splice(i, 1));
    if (due.length) dirty = true;
    for (const d of due) {
      try { await out(io, 'deleteMessage', { chat_id: d.chat, message_id: d.messageId }); } catch (e) { log(`chat guard: could not remove its warning in ${d.chat}: ${err(e)}`); }
    }
    prune();
    saveState();
    return due.length;
  }

  return {
    enabled: cfg.enabled,
    config: cfg,
    stats,
    isGuardChat,
    active,
    onMessage,
    onChatMember,
    onCallback,
    command,
    tick,
    /** Writes the state file now (shutdown, tests); tick does it every few seconds when something changed. */
    save: () => { saveState(); },
    /** The extra update types the runner asks Telegram for while the guard is on. */
    allowedUpdates: cfg.enabled ? ['edited_message', 'chat_member'] : [],
    /** Memory held (for tests and /guard status): sizes only. */
    memory: () => ({ joins: joins.size, admins: admins.size, flagged: flagged.size, muted: muted.size, scheduled: scheduled.length, chats: state.size, queued: [...nameQueue.values()].reduce((a, q) => a + q.length, 0) + ownerQueue.length }),
  };
}

/**
 * For the runners: the guard from the environment, or null when PROBOT_GUARD_CHATS is empty (the default: off).
 * Config problems are logged, never fatal. dataDir: where chatguard.json is kept (PROBOT_DATA_DIR / CREW_DATA_DIR).
 */
export function createChatGuardFromEnv({ env = process.env, now, log = () => {}, dataDir = null } = {}) {
  const cfg = parseGuardConfig(env);
  for (const e of cfg.errors) log(e);
  if (!cfg.enabled) return null;
  log(`chat guard on: ${cfg.chats.length} chat(s), ${cfg.staff.size} staff id(s), links ${cfg.links}, restrict ${cfg.restrict ? 'on' : 'off'}, welcome ${cfg.welcome ? 'on' : 'off'}, owner notices ${cfg.ownerId ? 'on' : 'off'}, state ${dataDir ? 'kept in the data dir' : 'in memory only'}`);
  return createChatGuard({ cfg, now, log, dataDir });
}
