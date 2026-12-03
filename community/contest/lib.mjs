// Shared helpers for the contest bot and the draw: canonical JSON + SHA-256 (same convention as
// server/src/policy.js), atomic file writes, the hash-chained audit log, config loading, the public
// entry list, a tiny JSON-RPC client and the provably fair draw math.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress, parseUnits, zeroAddress } from 'viem';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GENESIS = '0'.repeat(64);

/* ---------- hashing ---------- */

// Canonical JSON: keys sorted recursively, no whitespace.
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
export const hashOf = (obj) => sha256Hex(canonical(obj));

/* ---------- files ---------- */

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (fallback !== undefined && e.code === 'ENOENT') return fallback;
    throw e;
  }
}

/** Write temp file + rename, so a crash never leaves a half-written JSON file. */
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Append-only audit log: every line carries seq, prev (hash of the previous line) and its own hash. */
export function appendEvent(file, event) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let last = null;
  if (fs.existsSync(file)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length) last = JSON.parse(lines[lines.length - 1]);
  }
  const entry = { seq: (last?.seq ?? 0) + 1, ...event, prev: last?.hash ?? GENESIS };
  entry.hash = hashOf(entry);
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  return entry;
}

/** Recompute the chain. Any edited, removed, reordered or inserted line breaks it. */
export function verifyEvents(file) {
  if (!fs.existsSync(file)) return { ok: true, entries: 0, head: GENESIS };
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { return { ok: false, entries: lines.length, badLine: i + 1, error: 'not JSON' }; }
    const { hash, ...rest } = e;
    const why = e.seq !== i + 1 ? 'seq out of order' : e.prev !== prev ? 'prev mismatch' : hash !== hashOf(rest) ? 'hash mismatch' : null;
    if (why) return { ok: false, entries: lines.length, badLine: i + 1, error: why };
    prev = hash;
  }
  return { ok: true, entries: lines.length, head: prev };
}

/* ---------- config ---------- */

export function loadConfig(file = path.join(HERE, 'config.json'), env = process.env) {
  const raw = readJson(file);
  const cfg = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')));
  if (env.CONTEST_OWNER_CHAT_ID) cfg.ownerChatId = env.CONTEST_OWNER_CHAT_ID;
  for (const k of ['id', 'channel', 'opensAt', 'closesAt', 'winners', 'prizeTokens', 'token', 'chainId', 'rpc', 'decimals']) {
    if (cfg[k] === undefined || cfg[k] === '') throw new Error(`config: missing ${k}`);
  }
  if (!/^[a-z0-9-]+$/.test(cfg.id)) throw new Error('config: id must be [a-z0-9-]');
  if (Number.isNaN(Date.parse(cfg.opensAt)) || Number.isNaN(Date.parse(cfg.closesAt))) throw new Error('config: bad dates');
  cfg.token = getAddress(cfg.token);
  cfg.draw = { delaySeconds: 3900, sampleBlocks: 100000, confirmations: 100, blocks: null, ...(cfg.draw || {}) };
  return cfg;
}

export const dataDirFor = (cfg, base = path.join(HERE, 'data')) => path.join(base, cfg.id);

/* ---------- small formatting helpers ---------- */

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const prizeWei = (cfg) => parseUnits(String(cfg.prizeTokens), Number(cfg.decimals));

/* ---------- public entry list ---------- */

/** Public list: no Telegram data, only sorted lowercase unique wallets. */
export function buildPublicList(cfg, entries, closedAt) {
  const wallets = [...new Set(Object.values(entries).map((e) => e.wallet.toLowerCase()))].sort();
  return { contest: cfg.id, closedAt, count: wallets.length, wallets };
}
// listHash: SHA-256 of the canonical public list. (The published commitHash also binds the draw parameters, see commitmentOf.)
export const listHashOf = (publicList) => hashOf(publicList);

/* ---------- JSON-RPC (read only) ---------- */

export function makeRpc(url, fetchImpl = globalThis.fetch) {
  let id = 0;
  const call = async (method, params = []) => {
    const r = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) throw new Error(`rpc ${method}: HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`rpc ${method}: ${j.error.message || 'error'}`);
    return j.result;
  };
  return {
    chainId: async () => Number(BigInt(await call('eth_chainId'))),
    blockNumber: async () => Number(BigInt(await call('eth_blockNumber'))),
    /** @returns {{number:number, hash:string, timestamp:number}|null} */
    getBlock: async (n) => {
      const b = await call('eth_getBlockByNumber', [`0x${BigInt(n).toString(16)}`, false]);
      return b ? { number: Number(BigInt(b.number)), hash: b.hash.toLowerCase(), timestamp: Number(BigInt(b.timestamp)) } : null;
    },
  };
}

/* ---------- draw math ---------- */

const hex32 = (h, what) => {
  const s = String(h).toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error(`${what} must be 32 bytes of hex`);
  return Buffer.from(s, 'hex');
};

/** seed = SHA-256( 32 raw bytes of commitHash || 32 raw bytes of blockHash ), hex. */
export const computeSeed = (commitHash, blockHash) =>
  sha256Hex(Buffer.concat([hex32(commitHash, 'commitHash'), hex32(blockHash, 'blockHash')]));

/**
 * SHA-256 counter-mode PRNG. Block i = SHA-256( seed bytes || uint64 big-endian i ), i = 0, 1, 2 …
 * The byte stream is consumed 4 bytes at a time as big-endian uint32.
 * below(n) uses rejection sampling: draws u in [0, 2^32), rejects u >= floor(2^32 / n) * n, returns u mod n.
 * Every value in [0, n) is then exactly equally likely (no modulo bias).
 */
export function makePrng(seedHex) {
  const seed = hex32(seedHex, 'seed');
  let counter = 0n; let buf = Buffer.alloc(0); let pos = 0;
  const stats = { rejections: 0, draws: 0 };
  const u32 = () => {
    if (pos + 4 > buf.length) {
      const c = Buffer.alloc(8); c.writeBigUInt64BE(counter++);
      buf = createHash('sha256').update(Buffer.concat([seed, c])).digest(); pos = 0;
    }
    const v = buf.readUInt32BE(pos); pos += 4; return v;
  };
  const below = (n) => {
    if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) throw new Error('below(n): n must be an integer in [1, 2^32]');
    const limit = Math.floor(2 ** 32 / n) * n;
    for (;;) {
      const u = u32(); stats.draws++;
      if (u < limit) return u % n;
      stats.rejections++;
    }
  };
  return { u32, below, stats };
}

/** Fisher–Yates (Durstenfeld): for i = n-1 down to 1, j = below(i+1), swap a[i] and a[j]. Returns a new array. */
export function shuffle(list, seedHex) {
  const a = [...list]; const rng = makePrng(seedHex);
  for (let i = a.length - 1; i > 0; i--) { const j = rng.below(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Winners = the first min(k, n) wallets of the shuffled sorted public list. */
export function pickWinners(wallets, seedHex, k) {
  const sorted = [...wallets].map((w) => w.toLowerCase()).sort();
  return shuffle(sorted, seedHex).slice(0, Math.min(k, sorted.length));
}

/** Payout manifest in the shared schema (community/rewards accepts it). manifest = SHA-256(canonical(object without manifest)). */
export function buildPayout(cfg, { commitHash, drawBlock, blockHash, seed, entries, winners }) {
  const amount = prizeWei(cfg);
  const recipients = winners.map((w) => ({ address: getAddress(w), amount: amount.toString() }));
  const body = {
    kind: 'contest', id: cfg.id, token: getAddress(cfg.token), chainId: Number(cfg.chainId), decimals: Number(cfg.decimals),
    total: (amount * BigInt(recipients.length)).toString(), recipients,
    // prizeWei / winners / drawBlock are required by community/rewards/pay.mjs (total must equal prizeWei x recipients;
    // it scans treasury Transfer logs from drawBlock).
    meta: { commitHash, drawBlock, blockHash, seed, entries, winners: recipients.length, prizeWei: amount.toString() },
    prevManifest: GENESIS,
  };
  return { ...body, manifest: hashOf(body) };
}

/** Public winners file for the site (no Telegram data). */
export function buildPublicWinners(cfg, { commitHash, drawBlock, blockHash, seed, entries, winners, manifest }) {
  return {
    contest: cfg.id, chainId: Number(cfg.chainId), token: getAddress(cfg.token), commitHash, drawBlock, blockHash, seed, entries,
    prizeTokens: String(cfg.prizeTokens), prizeWei: prizeWei(cfg).toString(),
    winners: winners.map((w, i) => ({ rank: i + 1, address: getAddress(w) })),
    manifest,
  };
}

/* ---------- Telegram (shared by the bot and draw.mjs recheck) ---------- */

/** Minimal Bot API client. The token only goes into the request URL; errors never include it. */
export function makeTelegram(token, fetchImpl = globalThis.fetch) {
  return async function api(method, body) {
    let r;
    try {
      r = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(40_000),
      });
    } catch (e) { throw new Error(`telegram ${method}: network error (${e.name})`); }
    let j;
    try { j = await r.json(); } catch { throw new Error(`telegram ${method}: HTTP ${r.status}`); }
    if (!j.ok) throw new Error(`telegram ${method}: ${String(j.description || r.status).slice(0, 200)}`);
    return j.result;
  };
}
const MEMBER_STATUSES = new Set(['member', 'administrator', 'creator']);
/** true/false from getChatMember; throws when the check itself fails (callers must not treat that as "not a member"). */
export async function isChannelMember(api, channel, userId) {
  const m = await api('getChatMember', { chat_id: channel, user_id: userId });
  return MEMBER_STATUSES.has(m?.status) || (m?.status === 'restricted' && m?.is_member === true);
}

/* ---------- excluded wallets ---------- */

/**
 * Lowercase set of addresses that can never enter: zero, the token itself, config.excludedAddresses
 * (0x…dEaD, the Pons pool, …) and config.exclusionsFile: community/rewards/config.json (its exclude[] list and
 * treasury), or any other file, from which every 0x address is extracted. A missing file is skipped.
 */
export function excludedSet(cfg, baseDir = HERE) {
  const set = new Set(['0x0000000000000000000000000000000000000000', cfg.token.toLowerCase()]);
  for (const a of cfg.excludedAddresses || []) set.add(String(a).toLowerCase());
  if (cfg.exclusionsFile) {
    try {
      const text = fs.readFileSync(path.resolve(baseDir, cfg.exclusionsFile), 'utf8');
      let json = null; try { json = JSON.parse(text); } catch { /* plain text list */ }
      const ADDR = /^0x[0-9a-fA-F]{40}$/;
      if (json && Array.isArray(json.exclude)) {
        // community/rewards/config.json: exclude[] ({address, reason} or plain strings) plus the treasury
        for (const x of json.exclude) { const a = typeof x === 'string' ? x : x?.address; if (ADDR.test(String(a))) set.add(a.toLowerCase()); }
        if (ADDR.test(String(json.treasury))) set.add(json.treasury.toLowerCase());
      } else {
        for (const a of text.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) || []) set.add(a.toLowerCase());
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return set;
}

/**
 * Shared wallet validation for every command that takes a wallet (/enter, /link).
 * Returns { wallet } (checksummed) or { error: 'invalid' | 'zero' | 'token' | 'excluded' }.
 */
export function checkWallet(raw, cfg, excluded = excludedSet(cfg)) {
  let wallet;
  try { if (!isAddress(String(raw).trim(), { strict: true })) throw new Error('bad'); wallet = getAddress(String(raw).trim()); } catch { return { error: 'invalid' }; }
  if (wallet === zeroAddress) return { error: 'zero' };
  if (wallet.toLowerCase() === String(cfg.token).toLowerCase()) return { error: 'token' };
  if (excluded.has(wallet.toLowerCase())) return { error: 'excluded' };
  return { wallet };
}

/* ---------- site status ---------- */

/**
 * site/contest/status.json, read by the site and the "enter" button:
 * { id, opensAt, closesAt (effective), winners, prizeTokens, botUrl, commitHash?, drawBlock?, drawnAt? }.
 * Merges with the existing file so the bot, commit and draw each add what they know.
 */
export function writeStatus(siteDir, cfg, patch = {}) {
  if (!siteDir) return null;
  const file = path.join(siteDir, 'status.json');
  const prev = readJson(file, {});
  const botUrl = patch.botUrl || prev.botUrl || (cfg.botUsername ? `https://t.me/${String(cfg.botUsername).replace(/^@/, '')}` : null);
  const status = {
    ...prev, ...patch, id: cfg.id, opensAt: new Date(Date.parse(cfg.opensAt)).toISOString(),
    closesAt: patch.closesAt || prev.closesAt || new Date(Date.parse(cfg.closesAt)).toISOString(),
    winners: Number(cfg.winners), prizeTokens: String(cfg.prizeTokens), botUrl,
  };
  for (const k of Object.keys(status)) if (status[k] === undefined) delete status[k];
  writeJsonAtomic(file, status);
  return status;
}

/* ---------- commitment ---------- */

/**
 * The published commitment binds the frozen list AND every draw parameter:
 * commitHash = SHA-256(canonical({ contest, listHash, drawBlock, confirmations, winners, prizeTokens, token, decimals, chainId }))
 * where listHash = SHA-256(canonical(entries-public.json)). Changing the block, the number of winners or the prize
 * changes commitHash, so a re-roll can never reuse an announced hash.
 */
export const COMMITMENT_FIELDS = ['contest', 'listHash', 'drawBlock', 'confirmations', 'winners', 'prizeTokens', 'token', 'decimals', 'chainId'];
export const commitmentOf = (commit) => Object.fromEntries(COMMITMENT_FIELDS.map((k) => [k, commit[k]]));
export const commitHashFromCommit = (commit) => hashOf(commitmentOf(commit));
