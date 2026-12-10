// @LeewayProBot chat guard: safety features for the Leeway community group (community/probot/README.md, "Chat guard").
// Shared like the buy feed: the bot-only runner (probot/bot.mjs) and the Crew Pass runner (crew/server.mjs -> crew/bot.mjs,
// through the front door's group handler) load this one module, so taking the token over changes nothing in the group.
//
// OFF BY DEFAULT. It acts only in the group chats listed in PROBOT_GUARD_CHATS (negative ids). Everything it sends goes
// through one gate (out()): a configured group chat, or, for one kind of notice, the owner's own chat (CREW_OWNER_ID).
// It never messages a member privately.
//
// What it does in a configured group:
//   seed phrase / private key  deletes the message (needs the "Delete messages" right; without it, a warning only) and
//                              posts "Never share a seed phrase or private key. Admins never DM first.", removed after
//                              about 60 s. Strict: an exact 12/15/18/21/24-word BIP-39 run with a valid checksum, or a
//                              64-hex key (a 0x… 64-hex is a key only next to "private key"; a bare one is not a key when
//                              the message talks about a tx/hash).
//   fake contract address      a 0x address that is not $LEEWAY, with CA / contract / token / buy in the same message:
//                              a reply with the real contract (the /ca text) and "only trust the address from /ca or
//                              leeway.icu". Never deletes. At most once per 2 minutes per group.
//   impersonation              a new member whose name or username looks like staff (Leeway, admin, support, mod, team,
//                              official; case and homoglyphs folded) and who is not in PROBOT_GUARD_STAFF: a warning in the
//                              group and a notice to the owner. No ban. PROBOT_GUARD_RESTRICT=1 also mutes them until an
//                              admin taps "Approve".
//   scam links                 links from members who joined less than 24 h ago are deleted only when they match a small
//                              built-in pattern set (telegra.ph wallet lures, claim/airdrop look-alikes and punycode
//                              look-alikes of leeway.icu, fake Leeway support accounts on t.me) or PROBOT_GUARD_DENY.
//   welcome                    one short welcome per 5 minutes per group at most (joins in between are batched).
//   admin commands             /guard status, /guard on|off (this session only; the env decides again on restart),
//                              /warn as a reply. Group admins only (the runner checks).
//
// Privacy: message text is never logged or stored; logs carry a keyed hash (random key per process) of the text and of
// user ids. The only state is in memory: counters, rate-limit clocks, and for 24 h a keyed hash of (chat, member) with the
// join time (needed for "joined less than 24 h ago"); nothing is written to disk.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import { TOKEN } from '../burns/snapshot.mjs';
import { escapeHtml as esc } from '../contest/lib.mjs';
import { BIP39_ENGLISH } from './bip39-english.mjs';

export const GUARD_LIMITS = Object.freeze({
  welcomeEveryMs: 5 * 60_000, // one welcome per group per 5 minutes; joins in between are batched into the next one
  caEveryMs: 2 * 60_000, // fake-contract replies per group
  secretWarnEveryMs: 30_000, // the seed/key warning per group (every such message is still deleted)
  linkNoteEveryMs: 60_000, // the "removed a scam link" note per group
  nameWarn: { max: 5, windowMs: 10 * 60_000 }, // impersonation warnings per group (a raid does not flood the chat)
  ownerNotice: { max: 10, windowMs: 60 * 60_000 }, // notices to the owner, in all
  sends: { max: 30, windowMs: 60_000 }, // everything the guard sends, in all
  warningTtlMs: 60_000, // the seed/key warning and the link note are deleted after this
  staleSec: 15 * 60, // older messages (a backlog after a restart) get no warning or reply; a secret is still deleted
  rightsTtlMs: 10 * 60_000, // the bot's own rights in a group (getChatMember), cached
  adminTtlMs: 5 * 60_000, // "is this sender a group admin", cached (keyed hash)
  joinDedupMs: 60_000, // a join seen as a service message and as a chat_member update counts once
  maxScheduled: 500,
});

const flag = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
const offFlag = (v) => /^(0|false|no|off)$/i.test(String(v ?? '').trim());
const list = (v) => String(v || '').split(/[\s,;]+/).filter(Boolean);

/**
 * The guard's settings from the environment. Off (enabled: false) unless PROBOT_GUARD_CHATS names a group chat. Only
 * negative ids are accepted as chats and only positive ids as staff; bad values are reported in `errors` and dropped.
 *   PROBOT_GUARD_CHATS     group chat ids (negative), comma-separated: the only chats it acts in
 *   PROBOT_GUARD_STAFF     Telegram user ids allowed to have staff-like names (and trusted with links / addresses)
 *   PROBOT_GUARD_RESTRICT  1 = mute a staff-like new member until an admin approves (default: warn only)
 *   PROBOT_GUARD_LINKS     new (default: links of members who joined < PROBOT_GUARD_NEW_HOURS ago) | all | off
 *   PROBOT_GUARD_NEW_HOURS 24 (1 to 720)
 *   PROBOT_GUARD_DENY      extra domains to delete links to (the domain and its subdomains)
 *   PROBOT_GUARD_WELCOME=0 no welcome;  PROBOT_GUARD_CA=0 no fake-contract replies;  PROBOT_GUARD_NAMES=0 no name check
 *   CREW_OWNER_ID          the owner's numeric Telegram id: impersonation notices go there (optional)
 */
export function parseGuardConfig(env = {}) {
  const errors = [];
  const chats = [];
  for (const raw of list(env.PROBOT_GUARD_CHATS)) {
    if (/^-\d{5,16}$/.test(raw)) { if (!chats.includes(raw)) chats.push(raw); } else errors.push(`PROBOT_GUARD_CHATS: "${raw.slice(0, 24)}" is not a group chat id (a negative number such as -1001234567890); ignored`);
  }
  const staff = new Set();
  for (const raw of list(env.PROBOT_GUARD_STAFF)) {
    if (/^\d{1,15}$/.test(raw)) staff.add(raw); else errors.push(`PROBOT_GUARD_STAFF: "${raw.slice(0, 24)}" is not a Telegram user id (digits only); ignored`);
  }
  let links = String(env.PROBOT_GUARD_LINKS || 'new').trim().toLowerCase();
  if (!['new', 'all', 'off'].includes(links)) { errors.push(`PROBOT_GUARD_LINKS: "${links.slice(0, 12)}" is not new, all or off; using new`); links = 'new'; }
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

/* ---------- detection (pure) ---------- */

const BIP39_INDEX = new Map(BIP39_ENGLISH.map((w, i) => [w, i]));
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

/**
 * A pasted seed phrase: the text normalised as probot/bot.mjs looksSecret does (NFKC, lower case; numbering, punctuation
 * and line breaks are separators), then each run of consecutive BIP-39 words is checked. A run counts when it is exactly
 * 12/15/18/21/24 words with a valid checksum, or at most 2 words longer (a label word such as "wallet" in front, or a word
 * after it) and one window of that size inside it has a valid checksum. Prose has to put 12+ dictionary words in a row
 * AND pass a 4-to-8-bit checksum.
 */
export function hasMnemonic(text) {
  const words = String(text ?? '').normalize('NFKC').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const check = (run) => {
    const L = run.length;
    const size = SEED_SIZES.find((s) => L >= s && L - s <= 2);
    if (!size) return false;
    for (let off = 0; off + size <= L; off++) if (validMnemonic(run.slice(off, off + size))) return true;
    return false;
  };
  let run = [];
  for (const w of words) {
    if (BIP39_INDEX.has(w)) { run.push(w); continue; }
    if (check(run)) return true;
    run = [];
  }
  return check(run);
}

const URLISH = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)\S+|\S*\/\S*/gi; // URLs, and any word with a slash (paths, explorer links)
const KEY_WORDS = /priv(?:ate)?[\s_-]*key|privkey|secret[\s_-]*key|\bpk\b|wallet[\s_-]*key|key\s*export/i;
const TX_WORDS = /\b(?:tx|txs|txid|txn|txhash|hash|hashes|transaction|transactions|block|blocks|explorer|pool|pools|commit|sha256|checksum)\b/i;
/**
 * A pasted private key: 64 hex characters standing alone (not inside a URL or a path). With 0x in front (how tx hashes
 * are shown) it counts only when the message says "private key" (or pk, privkey, secret key); without 0x it counts unless
 * the message talks about a tx, hash, block or explorer. A real key has both digits and letters.
 */
export function hasHexKey(text) {
  const t = String(text ?? '').normalize('NFKC').replace(URLISH, ' ');
  const keyWord = KEY_WORDS.test(t);
  const txWord = TX_WORDS.test(t);
  for (const m of t.matchAll(/(?<![0-9a-z])(0x)?([0-9a-f]{64})(?![0-9a-z])/gi)) {
    const hex = m[2];
    if (!/[0-9]/.test(hex) || !/[a-f]/i.test(hex)) continue;
    if (m[1] ? keyWord : keyWord || !txWord) return true;
  }
  return false;
}

/** 'seed' | 'key' | null */
export const detectSecret = (text) => (hasHexKey(text) ? 'key' : hasMnemonic(text) ? 'seed' : null);

const ADDR = /(?<![0-9a-z])0x[0-9a-f]{40}(?![0-9a-z])/gi;
const CA_WORDS = /\b(?:ca|contract|contracts|token|tokens|buy|buying)\b/i;
/**
 * A message that names a 0x address other than $LEEWAY and says CA / contract / token / buy (outside of links, so an
 * explorer URL with /token/ in it is not wording). Addresses inside links do count (a dexscreener link to a fake pair).
 */
export function fakeContractMention(text, token = TOKEN) {
  const t = String(text ?? '').normalize('NFKC');
  const real = String(token).toLowerCase();
  const addrs = [...t.matchAll(ADDR)].map((m) => m[0].toLowerCase());
  if (!addrs.some((a) => a !== real)) return false;
  return CA_WORDS.test(t.replace(URLISH, ' ').replace(ADDR, ' '));
}

/* ---------- names: case and homoglyph folding ---------- */

const CONFUSABLE = {
  // Cyrillic
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j',
  ѕ: 's', ԁ: 'd', ӏ: 'l', ԛ: 'q', ԝ: 'w', ү: 'y', һ: 'h', ɡ: 'g',
  // Greek
  α: 'a', β: 'b', γ: 'y', δ: 'd', ε: 'e', η: 'n', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w', μ: 'u', ς: 's', σ: 'o',
  // Latin look-alikes NFKC keeps
  ı: 'i', ł: 'l', ø: 'o', ð: 'd', đ: 'd', ŀ: 'l', ß: 'ss', ƚ: 'l', ɩ: 'i', ɪ: 'i', ʟ: 'l', ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e',
  ғ: 'f', ɢ: 'g', ʜ: 'h', ᴊ: 'j', ᴋ: 'k', ᴍ: 'm', ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ǫ: 'q', ʀ: 'r', ꜱ: 's', ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ʏ: 'y', ᴢ: 'z',
  // digits and symbols used as letters
  0: 'o', 1: 'l', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '|': 'l', '!': 'l', '€': 'e', '£': 'l',
};
/** The folding shared by names and domains: NFKC, camelCase split (optional), lower case, no accents or invisible marks, confusables mapped, then i→l, rn→m, vv→w. */
function fold(s, { camel = false } = {}) {
  let t = String(s ?? '').normalize('NFKC');
  if (camel) t = t.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  t = t.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/\p{Cf}+/gu, '');
  t = [...t].map((c) => CONFUSABLE[c] ?? c).join('');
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
const EDGE_EXCEPT = ['supporter', 'supporters', 'supportive', 'supporting'].map(skeleton); // fans, not staff
const RU_TERMS = /админ|поддержк|модератор|официальн/;
const WORD_TERMS = ['mod', 'mods', 'team', 'staff'].map(skeleton); // a whole word only ("Modern" and "steam" are fine)
/**
 * The staff-like term a display name or username contains, or null. "Leeway" anywhere (and one-letter misspellings);
 * admin / support / official / moderator at the start or end of a word ("LeewayAdmin", "admin_desk", not "badminton");
 * mod / team / staff as whole words. Spaced-out letters ("A D M I N") are joined first.
 */
export function staffTerm(...names) {
  for (const name of names) {
    if (!name) continue;
    const tokens = foldTokens(name);
    const joined = tokens.join('');
    if (brandish(tokens, joined)) return 'leeway';
    for (const t of tokens) {
      if (EDGE_EXCEPT.includes(t)) continue;
      const edge = EDGE_TERMS.find((x) => t.startsWith(x) || t.endsWith(x));
      if (edge) return edge;
      if (WORD_TERMS.includes(t)) return t;
    }
    if (tokens.filter((t) => t.length <= 2).length >= 3) { const hit = EDGE_TERMS.find((x) => joined.includes(x)); if (hit) return hit; }
    const ru = String(name).normalize('NFKC').toLowerCase().match(RU_TERMS); // Russian staff words, unfolded
    if (ru) return ru[0];
  }
  return null;
}
const displayName = (u) => [u?.first_name, u?.last_name].filter((x) => typeof x === 'string' && x).join(' ');

/* ---------- links ---------- */

export const isOfficialHost = (h) => h === 'leeway.icu' || h.endsWith('.leeway.icu');
const TELEGRAPH = new Set(['telegra.ph', 'te.legra.ph', 'graph.org', 'telegraph.com']);
const TG_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);
/** The official Telegram usernames (channel, community chat, the bot). */
export const OFFICIAL_TG = Object.freeze(['leewaymcp', 'leewaymcpchat', 'leewayprobot']);
const LURE = /claim|airdrop|reward|bonus|gift|giveaway|drop|connect|wallet|verify|validat|sync|rectif|restore|recover|migrat|support|helpdesk|mint|presale|whitelist|unlock|dapp|refund|compensat|seed|phrase/i;
const SUPPORTISH = ['support', 'admin', 'help', 'official', 'mod', 'team', 'desk', 'care', 'service', 'claim', 'airdrop', 'reward', 'bonus', 'gift', 'wallet', 'connect', 'verify', 'staff', 'dev'].map(skeleton);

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

/**
 * Why a link is a scam, or null. Only these: PROBOT_GUARD_DENY domains; telegra.ph-style pages with a wallet/claim lure in
 * the path or the message; punycode (or Unicode) hosts that fold to "leeway"; one-letter misspellings of leeway; Leeway
 * branded hosts that are not leeway.icu with a claim/airdrop/wallet lure, "leeway icu" in the name or the .icu TLD, or
 * homoglyphs; t.me links to Leeway-branded support/claim accounts or near copies of the official ones.
 * leeway.icu and its subdomains are always fine, and so is any domain without these signs.
 */
export function linkVerdict(href, text = '', deny = []) {
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(href) ? href : `http://${href}`); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) && !u.hostname) return null;
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || isOfficialHost(host)) return null;
  // "https://leeway.icu@evil.example/…": everything before @ is a user name, the browser opens evil.example
  let userinfo = '';
  try { userinfo = decodeURIComponent(`${u.username}${u.password}`); } catch { userinfo = `${u.username}${u.password}`; }
  if (userinfo && skeleton(userinfo).includes(BRAND)) return 'userinfo-lookalike';
  if (deny.some((d) => host === d || host.endsWith(`.${d}`))) return 'denylist';
  let pathPart = '';
  try { pathPart = decodeURIComponent(u.pathname + u.search); } catch { pathPart = u.pathname + u.search; }
  if (TELEGRAPH.has(host)) return LURE.test(pathPart) || LURE.test(String(text)) ? 'telegraph-lure' : null;
  if (TG_HOSTS.has(host)) {
    const seg = u.pathname.split('/').filter(Boolean);
    const name = seg[0] === 's' ? seg[1] : seg[0];
    if (!name || name.startsWith('+') || name === 'joinchat' || name === 'addlist') return null;
    return tgUsernameVerdict(name);
  }
  const uni = host.split('.').some((l) => l.startsWith('xn--')) ? domainToUnicode(host) || host : host;
  const labels = uni.split('.');
  const tld = labels.at(-1);
  const parts = labels.slice(0, -1).flatMap((l) => l.split('-')).filter(Boolean);
  const partSk = parts.map(skeleton);
  const joined = partSk.join('');
  const brand = brandish(partSk, joined);
  if (!brand) return null;
  if (uni !== host || /[^\x00-\x7f]/.test(uni)) return 'punycode-lookalike';
  if (partSk.some((p) => p.length >= 5 && near1(p, BRAND))) return 'typosquat';
  if (parts.some((p, i) => partSk[i].includes(BRAND) && !p.toLowerCase().includes('leeway'))) return 'lookalike'; // 1eeway, ieeway
  if (tld === 'icu' || joined.includes(`${BRAND}lcu`) || LURE.test(labels.join('.') + pathPart)) return 'lookalike';
  return null;
}

const BARE_HOST = /(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,24}(?::\d{1,5})?(?:[/?#][^\s<>"']*)?/giu;
/** Every link of a message: url / text_link entities (text and caption) and anything that looks like a host in the text. */
export function extractLinks(msg) {
  const out = new Set();
  for (const [text, ents] of [[msg?.text, msg?.entities], [msg?.caption, msg?.caption_entities]]) {
    if (typeof text !== 'string') continue;
    for (const e of Array.isArray(ents) ? ents : []) {
      if (e?.type === 'text_link' && typeof e.url === 'string') out.add(e.url);
      else if (e?.type === 'url' && Number.isInteger(e.offset) && Number.isInteger(e.length)) out.add(text.slice(e.offset, e.offset + e.length));
    }
    for (const m of text.normalize('NFKC').matchAll(BARE_HOST)) out.add(m[0]);
  }
  return [...out].slice(0, 30);
}
/** @usernames mentioned in a message (mention entities and @word in the text). */
export function extractMentions(msg) {
  const out = new Set();
  for (const text of [msg?.text, msg?.caption]) if (typeof text === 'string') for (const m of text.matchAll(/(?<![\w@])@([a-z0-9_]{4,32})\b/gi)) out.add(m[1].toLowerCase());
  return [...out].slice(0, 20);
}
/** The first scam verdict among a message's links and @mentions: { reason, host } or null. */
export function scanMessageLinks(msg, deny = []) {
  const text = [msg?.text, msg?.caption].filter((x) => typeof x === 'string').join('\n');
  // a hidden link whose visible text is a Leeway-looking address but which opens another site ("leeway.icu/claim" -> evil.example)
  for (const [t, ents] of [[msg?.text, msg?.entities], [msg?.caption, msg?.caption_entities]]) {
    if (typeof t !== 'string' || !Array.isArray(ents)) continue;
    for (const e of ents) {
      if (e?.type !== 'text_link' || typeof e.url !== 'string' || !Number.isInteger(e.offset)) continue;
      const shown = t.slice(e.offset, e.offset + (e.length || 0));
      let host = '';
      try { host = new URL(/:\/\//.test(e.url) ? e.url : `http://${e.url}`).hostname.toLowerCase(); } catch { continue; }
      const showsLeewayHost = [...shown.normalize('NFKC').matchAll(BARE_HOST)].some((m) => skeleton(m[0].replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0]).includes(BRAND));
      if (showsLeewayHost && !isOfficialHost(host)) return { reason: 'masked-link', host };
    }
  }
  for (const href of extractLinks(msg)) {
    const reason = linkVerdict(href, text, deny);
    if (reason) { let host = ''; try { host = new URL(/:\/\//.test(href) ? href : `http://${href}`).hostname; } catch { /* kept empty */ } return { reason, host }; }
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
const GROUP_METHODS = new Set(['sendMessage', 'deleteMessage', 'getChatMember', 'restrictChatMember', 'getChat', 'editMessageReplyMarkup']);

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

/**
 * @param {object} o
 * @param {object} o.cfg       parseGuardConfig()
 * @param {Function} [o.now]
 * @param {Function} [o.log]   one line per action; never message text (a keyed hash), never a raw user id
 *
 * The runner passes `io` to each call: { api(method, body) (its Telegram client), botId (number), contract() (the /ca
 * text) }. Calls: onMessage(msg, io, { edited }), onChatMember(update, io), onCallback(cq, io) for data "cg:…",
 * command(msg, cmd, arg, io) for /guard status|on|off and /warn (the runner has checked the sender is a group admin),
 * tick(io) every few seconds (the batched welcome, deleting expired warnings).
 */
export function createChatGuard({ cfg, now = Date.now, log = () => {} }) {
  const salt = randomBytes(32);
  const h = (s) => createHmac('sha256', salt).update(String(s)).digest('hex').slice(0, 12);
  const chats = new Set(cfg.chats);
  const sessionOff = new Set();
  const state = new Map(); // chat id -> per-chat clocks and counters
  const joins = new Map(); // h(chat|user) -> join time (ms), kept 24 h (newMemberMs)
  const admins = new Map(); // h(chat|user) -> { at, admin }
  const flagged = new Map(); // h(chat|user) -> when a staff-like name was flagged (a new member renamed later is flagged once)
  const rights = new Map(); // chat id -> { at, ttl, admin, canDelete, canRestrict }
  const scheduled = []; // { at, chat, messageId }: the guard's own warnings to delete
  const nameLimit = windowLimiter(GUARD_LIMITS.nameWarn.max, GUARD_LIMITS.nameWarn.windowMs, now);
  const ownerLimit = windowLimiter(GUARD_LIMITS.ownerNotice.max, GUARD_LIMITS.ownerNotice.windowMs, now);
  const sendLimit = windowLimiter(GUARD_LIMITS.sends.max, GUARD_LIMITS.sends.windowMs, now);
  const stats = { secretsDeleted: 0, secretsWarnedOnly: 0, caReplies: 0, namesFlagged: 0, restricted: 0, approved: 0, linksDeleted: 0, linksWarnedOnly: 0, welcomes: 0, warns: 0, ownerNotices: 0, joins: 0, refused: 0, errors: 0 };
  const COUNTERS = Object.keys(stats);
  const noteLog = new Map(); // once-an-hour log lines (missing rights)

  const stateOf = (cid) => {
    let s = state.get(cid);
    if (!s) { s = { lastWelcomeAt: -Infinity, pendingWelcome: false, welcomeMsgId: null, lastCaAt: -Infinity, lastSecretWarnAt: -Infinity, lastLinkNoteAt: -Infinity, n: Object.fromEntries(COUNTERS.map((k) => [k, 0])) }; state.set(cid, s); }
    return s;
  };
  const count = (cid, k) => { stats[k]++; stateOf(cid).n[k]++; };
  const isGuardChat = (id) => chats.has(String(id));
  const active = (id) => isGuardChat(id) && !sessionOff.has(String(id));
  const once = (key, line) => { const t = now(); if (t - (noteLog.get(key) ?? -Infinity) >= 3_600_000) { noteLog.set(key, t); log(line); } };
  const err = (m) => String(m?.message || m).slice(0, 140);

  /**
   * The guard's only way out. Group methods only in a configured group chat (a negative id in PROBOT_GUARD_CHATS);
   * the owner notice only as sendMessage to CREW_OWNER_ID. Anything else is refused and counted.
   */
  async function out(io, method, body, { owner = false } = {}) {
    const chat = String(body?.chat_id ?? '');
    const ok = owner
      ? method === 'sendMessage' && !!cfg.ownerId && chat === cfg.ownerId
      : GROUP_METHODS.has(method) && /^-\d+$/.test(chat) && isGuardChat(chat);
    if (!ok) { stats.refused++; throw new Error(`refused: ${method} outside the guard's chats`); }
    if ((method === 'sendMessage') && sendLimit.hit('all')) { once('sendcap', 'chat guard: send cap reached (30 a minute): dropping guard messages for a minute'); throw new Error('guard send cap'); }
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
  /** A group admin (creator/administrator), cached by keyed hash. Errors count as "not an admin" (for a minute). */
  async function isAdmin(cid, userId, io, { fresh = false } = {}) {
    if (userId === undefined || userId === null) return false;
    const k = h(`${cid}|${userId}`);
    const c = admins.get(k);
    if (!fresh && c && now() - c.at < c.ttl) return c.admin;
    let admin = false; let ttl = GUARD_LIMITS.adminTtlMs;
    try { const m = await out(io, 'getChatMember', { chat_id: cid, user_id: userId }); admin = m?.status === 'creator' || m?.status === 'administrator'; } catch (e) { ttl = 60_000; log(`chat guard: admin check failed in ${cid}: ${err(e)}`); }
    admins.set(k, { at: now(), ttl, admin });
    return admin;
  }
  const isStaff = (userId) => userId !== undefined && userId !== null && cfg.staff.has(String(userId));
  const isNew = (cid, userId) => { const at = joins.get(h(`${cid}|${userId}`)); return at !== undefined && now() - at < cfg.newMemberMs; };

  function prune() {
    const t = now();
    for (const [k, at] of joins) if (t - at >= cfg.newMemberMs) joins.delete(k);
    for (const [k, c] of admins) if (t - c.at >= c.ttl) admins.delete(k);
    for (const [k, at] of flagged) if (t - at >= cfg.newMemberMs) flagged.delete(k);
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

  /* ----- joins and names ----- */
  async function onJoin(cid, member, adder, joinMessageId, dateSec, io) {
    if (!member || member.id === undefined || member.id === io.botId) return null;
    const key = h(`${cid}|${member.id}`);
    const prev = joins.get(key);
    const joinedAt = Number.isFinite(dateSec) ? Math.min(now(), dateSec * 1000) : now();
    if (prev !== undefined && Math.abs(joinedAt - prev) < GUARD_LIMITS.joinDedupMs) return null;
    joins.set(key, joinedAt);
    count(cid, 'joins');
    const stale = Number.isFinite(dateSec) && now() / 1000 - dateSec > GUARD_LIMITS.staleSec;
    if (stale) return 'stale';
    const st = stateOf(cid);
    let flagged = null;
    if (cfg.names && !isStaff(member.id)) {
      const term = staffTerm(displayName(member), member.username);
      const addedByAdmin = adder && adder.id !== member.id && (isStaff(adder.id) || (await isAdmin(cid, adder.id, io)));
      if (term && !addedByAdmin) flagged = await flagName(cid, member, term, joinMessageId, io);
    }
    if (cfg.welcome && !member.is_bot) { st.pendingWelcome = true; await maybeWelcome(cid, io); }
    return flagged || 'join';
  }
  async function flagName(cid, member, term, joinMessageId, io) {
    flagged.set(h(`${cid}|${member.id}`), now());
    count(cid, 'namesFlagged');
    let restricted = false;
    if (cfg.restrict) {
      const r = await botRights(cid, io);
      if (r.canRestrict) {
        try { await out(io, 'restrictChatMember', { chat_id: cid, user_id: member.id, permissions: PERMS_NONE, use_independent_chat_permissions: true }); restricted = true; count(cid, 'restricted'); } catch (e) { stats.errors++; rights.delete(cid); log(`chat guard: restrict failed in ${cid}: ${err(e)}`); }
      } else once(`norestrict|${cid}`, `chat guard: PROBOT_GUARD_RESTRICT=1 but no "Ban users" (restrict) right in ${cid}: warning only`);
    }
    log(`chat guard: staff-like name in ${cid} (user#${h(member.id)}, matched "${term}")${restricted ? ', muted until an admin approves' : ''}`);
    if (!nameLimit.hit(cid)) {
      const lines = [
        `⚠️ <b>Heads-up:</b> ${mention(member, 'this new member')} has a name that looks like Leeway staff, but is not on the team.`,
        'Admins never DM first. Ignore any DM offering support, airdrops or wallet help.',
      ];
      if (restricted) lines.push('', 'They can read but not post until an admin approves.');
      await send(io, cid, lines.join('\n'), {
        ...(Number.isInteger(joinMessageId) ? { reply_parameters: { message_id: joinMessageId, allow_sending_without_reply: true } } : {}),
        ...(restricted ? { reply_markup: { inline_keyboard: [[{ text: '✅ Approve (admins)', callback_data: `cg:ok:${member.id}` }]] } } : {}),
      });
    }
    if (cfg.ownerId && !ownerLimit.hit('owner')) {
      const name = displayName(member).slice(0, 64);
      const text = [
        '🛡 <b>Chat guard</b>: a new member with a staff-like name',
        `Chat: <code>${esc(cid)}</code> · matched "${esc(term)}"`,
        `User id: <code>${esc(member.id)}</code>${member.username ? ` · @${esc(String(member.username).slice(0, 32))}` : ''}${name ? ` · name: <code>${esc(name)}</code>` : ''}`,
        restricted ? 'Muted until an admin taps Approve in the group.' : 'Not muted (warn only). Ban them in the group if needed.',
        `A real team member? Add the id to PROBOT_GUARD_STAFF.`,
      ].join('\n');
      try { await out(io, 'sendMessage', { chat_id: cfg.ownerId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, { owner: true }); stats.ownerNotices++; } catch (e) { stats.errors++; log(`chat guard: owner notice failed: ${err(e)}`); }
    }
    return restricted ? 'name-restricted' : 'name';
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
    const anonAdmin = !!(msg.sender_chat && msg.sender_chat.id === chat.id);
    const text = typeof msg.text === 'string' ? msg.text : typeof msg.caption === 'string' ? msg.caption : '';
    const dateSec = edited ? (msg.edit_date ?? msg.date) : msg.date;
    const stale = Number.isFinite(dateSec) && now() / 1000 - dateSec > GUARD_LIMITS.staleSec;
    const st = stateOf(cid);
    // in a forum group, the guard's messages go to the topic the message was in
    const topic = msg.is_topic_message === true && Number.isInteger(msg.message_thread_id) ? { message_thread_id: msg.message_thread_id } : {};
    const replyTo = { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } };

    // 1. a seed phrase or private key: deleted from anyone (admins too), the warning at most every 30 s
    const secret = text ? detectSecret(text) : null;
    if (secret) {
      const deleted = await deleteMsg(cid, msg.message_id, io);
      count(cid, deleted ? 'secretsDeleted' : 'secretsWarnedOnly');
      log(`chat guard: ${secret === 'key' ? 'private key' : 'seed phrase'} in ${cid} (msg#${h(text)}, user#${h(from?.id ?? 'anon')}): ${deleted ? 'deleted' : 'NOT deleted (no right), warned'}`);
      if (!stale && now() - st.lastSecretWarnAt >= GUARD_LIMITS.secretWarnEveryMs) {
        st.lastSecretWarnAt = now();
        const lead = deleted
          ? `⚠️ ${mention(from, 'Heads-up')}: I removed a message that looked like a seed phrase or private key. If it was real, move your funds to a new wallet now.`
          : '⚠️ That message looks like a seed phrase or private key: delete it now, and if it is real, move your funds to a new wallet.';
        const m = await send(io, cid, `${lead}\n\n<b>${GUARD_TEXT.secret}</b>`, deleted ? topic : { ...topic, ...replyTo });
        scheduleDelete(cid, m);
      }
      return { stop: true, action: deleted ? 'secret-deleted' : 'secret-warned' };
    }
    if (from?.is_bot && !anonAdmin) return null; // other bots
    const trusted = anonAdmin || msg.is_automatic_forward === true || isStaff(from?.id);
    if (trusted || !from) return null;

    // 1b. a new member who joined as "Bob" and renamed to "Leeway Support" before posting: flagged once, like at the join
    if (cfg.names && !edited && !stale && isNew(cid, from.id) && !flagged.has(h(`${cid}|${from.id}`))) {
      const term = staffTerm(displayName(from), from.username);
      if (term && !(await isAdmin(cid, from.id, io))) await flagName(cid, from, term, msg.message_id, io);
    }

    // 2. scam links (and fake support @mentions) from new members (or everyone with PROBOT_GUARD_LINKS=all)
    if (cfg.links !== 'off' && (cfg.links === 'all' || isNew(cid, from.id))) {
      const bad = scanMessageLinks(msg, cfg.deny);
      if (bad && !(await isAdmin(cid, from.id, io))) {
        const deleted = await deleteMsg(cid, msg.message_id, io);
        count(cid, deleted ? 'linksDeleted' : 'linksWarnedOnly');
        log(`chat guard: scam link (${bad.reason}, host#${h(bad.host)}) in ${cid} (msg#${h(text)}, user#${h(from.id)}): ${deleted ? 'deleted' : 'NOT deleted (no right), warned'}`);
        if (!stale && now() - st.lastLinkNoteAt >= GUARD_LIMITS.linkNoteEveryMs) {
          st.lastLinkNoteAt = now();
          const m = deleted
            ? await send(io, cid, '🚫 Removed a link that looked like a scam. Admins never DM first, and Leeway never asks you to connect a wallet to claim anything.', topic)
            : await send(io, cid, '⚠️ Careful: the link above looks like a scam. Do not connect a wallet. Admins never DM first.', { ...topic, ...replyTo });
          scheduleDelete(cid, m);
        }
        return { stop: true, action: deleted ? 'link-deleted' : 'link-warned' };
      }
    }

    // 3. a fake contract address: a reply with the real one, at most once per 2 minutes per group; never deletes
    if (!edited && !stale && cfg.ca && text && !text.trim().startsWith('/') && fakeContractMention(text) && now() - st.lastCaAt >= GUARD_LIMITS.caEveryMs) {
      if (await isAdmin(cid, from.id, io)) return null;
      st.lastCaAt = now();
      const real = typeof io.contract === 'function' ? io.contract() : `📜 <b>$LEEWAY contract</b>\n\n<code>${TOKEN}</code>`;
      const m = await send(io, cid, `ℹ️ That is not the $LEEWAY contract.\n\n${real}\n\n<b>${GUARD_TEXT.trustCa}</b>`, { ...topic, ...replyTo });
      if (m) count(cid, 'caReplies');
      log(`chat guard: other contract address with CA wording in ${cid} (msg#${h(text)}): ${m ? 'replied with /ca' : 'reply failed'}`);
      return { stop: true, action: 'ca' };
    }
    return null;
  }

  /** chat_member updates: a member who was not in the chat and now is (joined, was added, or a join request approved). */
  async function onChatMember(u, io) {
    const chat = u?.chat;
    if (!chat || !active(chat.id)) return null;
    const inChat = (m) => !!m && (['member', 'administrator', 'creator'].includes(m.status) || (m.status === 'restricted' && m.is_member !== false));
    const was = u.old_chat_member; const is = u.new_chat_member;
    if (!is?.user || inChat(was) || !inChat(is) || is.status === 'administrator' || is.status === 'creator') return null;
    prune();
    return onJoin(String(chat.id), is.user, u.from, null, u.date, io);
  }

  /** The "✅ Approve (admins)" button: lifts the mute with the group's default permissions. -> { toast, alert } */
  async function onCallback(cq, io) {
    const chat = cq?.message?.chat;
    const m = /^cg:ok:(\d{1,15})$/.exec(String(cq?.data || ''));
    if (!chat || !m || !isGuardChat(chat.id) || !cq.from) return { toast: '' };
    const cid = String(chat.id);
    if (!(await isAdmin(cid, cq.from.id, io, { fresh: true }))) return { toast: 'Only group admins can approve.', alert: true };
    let permissions = PERMS_MEMBER;
    try { const c = await out(io, 'getChat', { chat_id: cid }); if (c?.permissions && typeof c.permissions === 'object') permissions = c.permissions; } catch (e) { log(`chat guard: getChat failed in ${cid}: ${err(e)}`); }
    try {
      await out(io, 'restrictChatMember', { chat_id: cid, user_id: Number(m[1]), permissions, use_independent_chat_permissions: false });
    } catch (e) { stats.errors++; log(`chat guard: approve failed in ${cid}: ${err(e)}`); return { toast: 'Could not lift the mute: does the bot still have the "Ban users" right?', alert: true }; }
    count(cid, 'approved');
    log(`chat guard: approved user#${h(m[1])} in ${cid} (by admin#${h(cq.from.id)})`);
    if (Number.isInteger(cq.message.message_id)) await out(io, 'editMessageReplyMarkup', { chat_id: cid, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    return { toast: 'Approved: they can post now.' };
  }

  async function statusText(cid, io) {
    const id = esc(cid.replace(/[^0-9-]/g, ''));
    if (!isGuardChat(cid)) {
      return ['🛡 <b>Chat guard</b> · this chat', '', `Not enabled here. The server admin enables it by adding <code>${id}</code> to PROBOT_GUARD_CHATS (docs/OPS-DEPLOY.md, 2a.9). The bot does nothing in other chats.`].join('\n');
    }
    const r = await botRights(cid, io);
    const yes = (b) => (b ? '✅' : '❌');
    const n = stateOf(cid).n;
    const lines = [
      '🛡 <b>Chat guard</b> · this chat',
      '',
      `State: <b>${active(cid) ? 'on' : 'off for this session'}</b>${active(cid) ? '' : ' (/guard on, or the next restart, turns it back on)'}`,
      `Bot rights: ${r.unknown ? 'could not be read' : r.admin ? `admin · delete messages ${yes(r.canDelete)} · restrict members ${yes(r.canRestrict)}` : 'not an admin: warnings only, nothing can be deleted'}`,
      '',
      '<b>Checks</b>',
      `• seed phrases and private keys: ${r.canDelete ? 'deleted' : 'warned (no delete right)'}, warning removed after 60 s`,
      `• fake contract addresses: ${cfg.ca ? 'a reply with /ca, once per 2 min' : 'off'}`,
      `• staff-like names: ${cfg.names ? `warn${cfg.restrict ? ' + mute until approved' : ''}${cfg.ownerId ? ' + owner notice' : ''}` : 'off'} · ${cfg.staff.size} allowlisted`,
      `• scam links: ${cfg.links === 'off' ? 'off' : cfg.links === 'all' ? 'everyone' : `members who joined < ${Math.round(cfg.newMemberMs / 3_600_000)} h ago`}${cfg.deny.length ? ` · +${cfg.deny.length} denied domain(s)` : ''}`,
      `• welcome: ${cfg.welcome ? 'once per 5 min at most' : 'off'}`,
      '',
      `Since start: ${n.secretsDeleted + n.secretsWarnedOnly} secret(s), ${n.linksDeleted + n.linksWarnedOnly} scam link(s), ${n.caReplies} contract repl${n.caReplies === 1 ? 'y' : 'ies'}, ${n.namesFlagged} name warning(s), ${n.welcomes} welcome(s), ${n.warns} /warn.`,
    ];
    return lines.join('\n');
  }

  /**
   * /guard status|on|off and /warn from a group admin (the runner checked). -> { text } to answer, or null (nothing to
   * answer: /warn did its job, or the chat is not a guard chat and /warn stays silent there).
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
    if (a === 'on' || a === 'off') {
      if (!isGuardChat(cid)) return { text: `🛡 The chat guard can only run in chats listed in PROBOT_GUARD_CHATS; this chat (<code>${esc(cid.replace(/[^0-9-]/g, ''))}</code>) is not, so it stays off here.` };
      if (a === 'off') sessionOff.add(cid); else sessionOff.delete(cid);
      log(`chat guard: ${a} in ${cid} for this session (by admin#${h(msg.from?.id ?? 'anon')})`);
      return { text: a === 'off'
        ? '🛡 Chat guard is <b>off</b> in this chat until /guard on or the next restart (PROBOT_GUARD_CHATS decides again then).'
        : '🛡 Chat guard is <b>on</b> in this chat.' };
    }
    return { text: await statusText(cid, io) };
  }

  /** Every few seconds: the batched welcome, and the guard's warnings whose minute is up. */
  async function tick(io) {
    for (const cid of chats) await maybeWelcome(cid, io);
    const t = now();
    const due = [];
    for (let i = scheduled.length - 1; i >= 0; i--) if (scheduled[i].at <= t) due.push(...scheduled.splice(i, 1));
    for (const d of due) {
      try { await out(io, 'deleteMessage', { chat_id: d.chat, message_id: d.messageId }); } catch (e) { log(`chat guard: could not remove its warning in ${d.chat}: ${err(e)}`); }
    }
    prune();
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
    /** The extra update types the runner asks Telegram for while the guard is on. */
    allowedUpdates: cfg.enabled ? ['edited_message', 'chat_member'] : [],
    /** Memory held (for tests and /guard status): sizes only. */
    memory: () => ({ joins: joins.size, admins: admins.size, flagged: flagged.size, scheduled: scheduled.length, chats: state.size }),
  };
}

/**
 * For the runners: the guard from the environment, or null when PROBOT_GUARD_CHATS is empty (the default: off).
 * Config problems are logged, never fatal.
 */
export function createChatGuardFromEnv({ env = process.env, now, log = () => {} } = {}) {
  const cfg = parseGuardConfig(env);
  for (const e of cfg.errors) log(e);
  if (!cfg.enabled) return null;
  log(`chat guard on: ${cfg.chats.length} chat(s), ${cfg.staff.size} staff id(s), links ${cfg.links}, restrict ${cfg.restrict ? 'on' : 'off'}, welcome ${cfg.welcome ? 'on' : 'off'}, owner notices ${cfg.ownerId ? 'on' : 'off'}`);
  return createChatGuard({ cfg, now, log });
}
