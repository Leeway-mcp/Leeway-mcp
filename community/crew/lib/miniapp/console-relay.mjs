// Owner Console relay (Mini App "next", agent console-ui): store-and-forward of OPAQUE envelopes between an owner's
// Leeway (leeway-mcp on the owner's own machine, which connects OUTBOUND here) and the owner's phone (the Telegram Mini
// App). Contract: owner-console/PROTOCOL.md section 3 (console-core). Mounted by community/crew/server.mjs.
//
// The relay is untrusted by design (owner-console/THREAT-MODEL.md): every envelope is signed end to end (ECDSA P-256)
// and its body encrypted end to end (ECDH P-256 + AES-256-GCM), so the relay can delay, drop or replay ciphertext but
// never read or forge a decision. It authenticates only *who may use a mailbox*, so strangers cannot fill one. What it
// sees is metadata: mailbox ids, the Telegram user (kept as an HMAC), envelope kinds (header field), sizes and times.
// It never logs an envelope, a token, a pairing id, a mailbox id or a Telegram id.
//
// Machine side (Leeway), base LEEWAY_CONSOLE_RELAY = https://<host>/app-api/console/v1 (no Origin; never CORS):
//   GET    v1/health                                             -> {ok, service, v}   no auth: `leeway-mcp doctor` tells this relay
//                                                                    apart from any web server answering 200
//   POST   v1/pair/open            {pair, mbox, tokenHash, exp}  -> {ok}       no auth, rate-limited per network
//   GET    v1/m/{mbox}/inbox?after=&wait=                         -> {items:[{cursor, env}], cursor}   Bearer tok
//   PUT    v1/m/{mbox}/state        {env}                         -> {ok}       latest only            Bearer tok
//   POST   v1/m/{mbox}/outbox       {env}                         -> {ok}       result envelopes       Bearer tok
//   DELETE v1/m/{mbox}                                             -> {ok}       `console revoke`       Bearer tok
// Device side (Mini App), /app-api/console/..., Authorization: Bearer <Mini App session> (lib/miniapp/auth.mjs):
//   GET    health                                                 -> {ok, v}    no auth (the "relay down" state)
//   POST   pair/claim              {pair, env}                    -> {mbox}     binds the mailbox to this Telegram user
//   GET    pairings                                               -> {items:[{mbox, created_at, last_state_at, machine_seen_at, online}]}
//   GET    m/{mbox}/state                                         -> {env | null, received_at}
//   GET    m/{mbox}/outbox?after=&wait=&state_after=              -> {items, cursor, state_at, online}
//          (extension: wait <= 25 s long-polls; it also returns early when a state newer than state_after arrives)
//   POST   m/{mbox}/send           {env}                          -> {cursor}   into the machine inbox
//   DELETE m/{mbox}                                               -> {ok}       forgets the pairing (mailbox dropped)
// Errors: HTTP status + {error: "<short code>", message}. 429 carries Retry-After.
//
// Cursors are "<relay epoch>.<n>", increasing within one relay process; a cursor of an earlier process counts as absent
// (oldest kept). Queues and states are memory only (Leeway pushes state again); mailboxes, their token hashes and the
// user binding are kept in CREW_DATA_DIR/console-relay.json (0600). A cursor acknowledges: items at or below it are
// dropped. Retention (PROTOCOL 3.2): inbox 15 min / 100 items, outbox 1 h / 50 items, state latest only. A `stop`
// envelope is never refused for a full inbox (a few extra places of its own). Long-poll, not WebSocket: zero
// dependencies, and the edge already speaks plain HTTP.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { limiter as windowLimiter } from '../../../ops/lib/net.mjs';
import { cleanStaleTemps, writeFileAtomic } from '../obs/atomic.mjs';

export const RELAY_VERSION = 1;
export const RELAY_PREFIX = '/app-api/console/';
export const MACHINE_PREFIX = '/app-api/console/v1/';
/** What v1/health names itself, so a client can tell the Leeway relay from any server that answers 200. */
export const RELAY_SERVICE = 'leeway-console-relay';
export const CONSOLE_LIMITS = Object.freeze({
  maxBody: 72 * 1024, maxStateBody: 264 * 1024, // one request: an envelope is at most 64 KiB, a state 256 KiB (PROTOCOL 1.1)
  maxEnv: 64 * 1024, maxStateEnv: 256 * 1024,
  inboxItems: 100, inboxTtlMs: 15 * 60_000, stopExtra: 8,
  outboxItems: 50, outboxTtlMs: 60 * 60_000,
  pairMaxMs: 10 * 60_000, pairsOpen: 2000,
  mailboxesPerUser: 8, mailboxesTotal: 50_000,
  // long-polls waiting at once. Each holds one socket and a timer (a few KiB); above this a poll is answered 429 with
  // Retry-After (never an empty 200 at once, which both clients would take as "poll again now"). The service's
  // connection cap (server.mjs CREW_MAX_CONNECTIONS) must stay above this plus the ordinary traffic.
  pollWaitMaxMs: 25_000, pollsGlobal: 2048, pollsPerMailbox: 2, pollsPerUser: 4, pollItems: 50, pollBusyRetryS: 5,
  // memory: envelopes and states are kept in memory only, so they have byte budgets. Over the global budget a push or
  // a state is refused (503 relay_full, Retry-After) except a STOP; one mailbox holds at most boxBytes in its queues,
  // a mailbox nobody has claimed yet unclaimedBytes (queues and state together).
  queueBytes: 64 * 1024 * 1024, stateBytes: 128 * 1024 * 1024, boxBytes: 1024 * 1024, unclaimedBytes: 128 * 1024,
  saveDelayMs: 0, // > 0: writes of console-relay.json are coalesced (server.mjs: 1 s); close() writes what is pending
  machinePerMinute: 600, devicePerMinute: 240, openPerNetworkMinute: 10, claimsPerUserWindow: 6, claimWindowMs: 10 * 60_000,
  onlineMs: 60_000,
});

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-robots-tag': 'noindex' };
const B64U = /^[A-Za-z0-9_-]+$/;
const ID16 = /^[A-Za-z0-9_-]{22}$/; // 16 bytes, base64url without padding
const HEX64 = /^[0-9a-f]{64}$/;
// pairing v2 (PROTOCOL changelog 2026-12-24, red team RT-C9): the phone's commitment comes with the claim, its reveal
// through send; the machine's nonce goes out through the outbox. A v1 hello is refused (400), so an old Mini App fails closed
const KINDS = { claim: ['pair-commit'], send: ['pair-reveal', 'pair-confirm', 'decision', 'stop', 'ping'], state: ['state'], outbox: ['pair-nonce', 'result'] };

export class RelayError extends Error { constructor(status, code, msg, retryMs = 0) { super(msg); this.status = status; this.code = code; this.retryMs = retryMs; } }
const bad = (code, msg) => new RelayError(400, code, msg);
export const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > max) { reject(new RelayError(413, 'too_large', 'Request too large.')); req.resume(); return; }
    const chunks = []; let n = 0; let done = false;
    req.on('data', (c) => { n += c.length; if (n > max) { if (!done) { done = true; reject(new RelayError(413, 'too_large', 'Request too large.')); } req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

/**
 * The shape check the relay does on an envelope (it never decrypts or verifies one: that is the two ends' job).
 * -> the envelope as JSON text (what is stored and handed on, byte for byte as received inside the request).
 */
function envelopeText(env, kinds, max) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw bad('bad_env', 'env must be an envelope object.');
  if (env.t !== 'leeway-console' || env.v !== 1 || !kinds.includes(env.kind)) throw bad('bad_env', `env: t "leeway-console", v 1, kind ${kinds.join(' | ')}.`);
  for (const k of ['from', 'to', 'n', 'epk', 'iv', 'ct', 'sig']) if (typeof env[k] !== 'string' || !B64U.test(env[k]) || (k !== 'ct' && env[k].length > 200)) throw bad('bad_env', `env.${k} must be base64url.`);
  for (const k of ['seq', 'iat', 'exp']) if (!Number.isSafeInteger(env[k]) || env[k] < 0) throw bad('bad_env', `env.${k} must be a whole number.`);
  const text = JSON.stringify(env);
  if (text.length > max) throw new RelayError(413, 'too_large', `An envelope of this kind is at most ${Math.round(max / 1024)} KiB.`);
  return text;
}

/**
 * @param {object} o
 * @param {Function} o.authUser         async (req) -> {userId} | null: the Mini App session (/app-api/auth). Required.
 * @param {string|null} [o.file]        persistence file (console-relay.json); null keeps everything in memory
 * @param {Buffer|string} [o.userKey]   HMAC key for Telegram user ids (32+ bytes, hex); default a random key kept in <file>.key
 * @param {Function} [o.allowedOrigin]  (origin) -> bool, for device routes (the Mini App is same-origin; others are refused)
 * @param {Function} [o.networkKey]     (req) -> network key for the pair/open limit (the crew API's trusted-proxy rule)
 * @param {Function} [o.now], [o.log], [o.limits]
 */
export function createConsoleRelay(o) {
  if (typeof o?.authUser !== 'function') throw new Error('console relay: authUser(req) is required (the Mini App session check)');
  const L = { ...CONSOLE_LIMITS, ...(o.limits || {}) };
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[console-relay] ${m}`));
  const allowedOrigin = o.allowedOrigin || (() => false);
  const networkKey = o.networkKey || ((req) => String(req.socket?.remoteAddress || 'unknown'));
  const file = o.file || null;
  const epoch = crypto.randomBytes(4).toString('hex');
  const userSecret = loadUserKey(o.userKey, file);
  const userOf = (id) => crypto.createHmac('sha256', userSecret).update(`tg:${String(id)}`).digest('base64url').slice(0, 27);

  /** mailboxes: mbox -> {mbox, tokenHash, user, createdAt, claimedAt, seen (machine), inbox, outbox, state} */
  const boxes = new Map();
  const byUser = new Map(); // user -> Set(mbox): pairings and the per-user cap without a scan of every mailbox
  const pairs = new Map(); // pair -> {mbox, exp, claimed}
  const bytes = { queued: 0, state: 0 };
  const refused = { busy: 0, full: 0 };
  const index = (b) => { if (!b.user) return; let s = byUser.get(b.user); if (!s) { s = new Set(); byUser.set(b.user, s); } s.add(b.mbox); };
  const unindex = (b) => { const s = b.user && byUser.get(b.user); if (s) { s.delete(b.mbox); if (!s.size) byUser.delete(b.user); } };
  const listBytes = (xs) => { let n = 0; for (const x of xs) n += x.text.length; return n; };
  /** replaces one queue of a mailbox, keeping the byte counts right */
  const setList = (b, which, xs) => { if (xs.length === b[which].length) return; const before = listBytes(b[which]); const after = listBytes(xs); b[which] = xs; bytes.queued += after - before; };
  const boxQueued = (b) => listBytes(b.inbox) + listBytes(b.outbox);
  function removeBox(b) {
    if (boxes.get(b.mbox) !== b) return;
    boxes.delete(b.mbox); unindex(b);
    bytes.queued -= boxQueued(b); bytes.state -= b.state?.text.length || 0;
  }
  const waiters = new Map(); // `${side}:${mbox}` -> Set(fn)
  const polls = { global: 0, box: new Map(), user: new Map() };
  const lim = {
    machine: windowLimiter(L.machinePerMinute, 60_000, now),
    device: windowLimiter(L.devicePerMinute, 60_000, now),
    open: windowLimiter(L.openPerNetworkMinute, 60_000, now),
    claim: windowLimiter(L.claimsPerUserWindow, L.claimWindowMs, now),
  };
  let n = 0;
  const nextCursor = () => `${epoch}.${++n}`;
  const cursorNum = (c) => { const m = /^([0-9a-f]{8})\.(\d{1,15})$/.exec(String(c ?? '')); return m && m[1] === epoch ? Number(m[2]) : 0; };
  const newBox = (mbox, tokenHash, extra = {}) => ({ mbox, tokenHash, user: null, createdAt: now(), claimedAt: null, seen: 0, inbox: [], outbox: [], state: null, ...extra });
  let dirty = false; let saveTimer = null;
  if (file) cleanStaleTemps(file);
  load();

  function load() {
    if (!file) return;
    let db;
    try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') { log(`state file unreadable (${e.code || 'parse'}): starting empty, the old file is kept as .bad`); try { fs.renameSync(file, `${file}.bad`); } catch { /* best effort */ } }
      return;
    }
    for (const b of Array.isArray(db?.boxes) ? db.boxes : []) {
      if (!ID16.test(b?.mbox) || !HEX64.test(b.tokenHash) || typeof b.user !== 'string') continue; // unclaimed mailboxes are not kept
      const box = newBox(b.mbox, b.tokenHash, { user: b.user, createdAt: Number(b.createdAt) || now(), claimedAt: Number(b.claimedAt) || null });
      boxes.set(b.mbox, box); index(box);
    }
  }
  /** Writes the bindings (atomic: temp file, fsync, rename). With saveDelayMs > 0 the writes of one burst are one. */
  function save({ now: atOnce = false } = {}) {
    if (!file || !dirty) return;
    if (L.saveDelayMs > 0 && !atOnce) { if (!saveTimer) { saveTimer = setTimeout(() => { saveTimer = null; save({ now: true }); }, L.saveDelayMs); saveTimer.unref?.(); } return; }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    dirty = false;
    const db = { v: 1, boxes: [...boxes.values()].filter((b) => b.user).map((b) => ({ mbox: b.mbox, tokenHash: b.tokenHash, user: b.user, createdAt: b.createdAt, claimedAt: b.claimedAt })) };
    try { writeFileAtomic(file, JSON.stringify(db), { mode: 0o600 }); } catch (e) { dirty = true; log(`state write failed: ${e.code || 'error'}`); }
  }

  // ---- queues and long-poll ---------------------------------------------------------------------------------------
  const prune = (b, t = now()) => { setList(b, 'inbox', b.inbox.filter((x) => x.exp > t)); setList(b, 'outbox', b.outbox.filter((x) => x.exp > t)); };
  const ack = (list, after) => list.filter((x) => x.n > after);
  function wake(key) { const s = waiters.get(key); if (!s) return; waiters.delete(key); for (const f of s) f(); }
  function waitFor(key, ms, req, slots) {
    if (polls.global >= L.pollsGlobal) { refused.busy++; return Promise.reject(new RelayError(429, 'busy', 'The relay is busy. Trying again in a few seconds.', (L.pollBusyRetryS + Math.floor(Math.random() * L.pollBusyRetryS)) * 1000)); }
    for (const [m, k, max] of slots) if ((m.get(k) || 0) >= max) return Promise.resolve();
    polls.global++; for (const [m, k] of slots) m.set(k, (m.get(k) || 0) + 1);
    return new Promise((resolve) => {
      let done = false;
      const fin = () => {
        if (done) return; done = true; clearTimeout(timer); req.off?.('close', fin);
        waiters.get(key)?.delete(fin);
        polls.global--; for (const [m, k] of slots) { const v = (m.get(k) || 1) - 1; if (v) m.set(k, v); else m.delete(k); }
        resolve();
      };
      const timer = setTimeout(fin, ms); timer.unref?.();
      let s = waiters.get(key); if (!s) { s = new Set(); waiters.set(key, s); } s.add(fin);
      req.on?.('close', fin);
    });
  }
  const waitMs = (url) => Math.min(L.pollWaitMaxMs, Math.max(0, Math.floor(Number(url.searchParams.get('wait')) || 0) * 1000));
  // One page, oldest first. A STOP that would fall beyond this page (a flooded inbox) is moved into it, so a stop
  // never waits behind other commands. It is handed out again in every page until the cursor (the machine's
  // acknowledgement) moves past it: a page whose response is lost (timeout, crash, network) does not lose the STOP
  // (hands-on review F7); Leeway answers a copy it already carried out by its nonce. The page's cursor stays the last
  // in-order item, so nothing is skipped, and at most half a page is pulled forward, so the cursor always moves on.
  const page = (list, after) => {
    const fresh = list.filter((x) => x.n > after);
    let inOrder = fresh.slice(0, L.pollItems);
    const late = fresh.slice(L.pollItems).filter((x) => x.urgent).slice(0, Math.floor(L.pollItems / 2));
    if (late.length) inOrder = inOrder.slice(0, L.pollItems - late.length);
    const last = inOrder.at(-1) ?? null;
    return { items: [...late, ...inOrder].map((x) => ({ cursor: x.cursor, env: JSON.parse(x.text) })), cursor: last ? last.cursor : (after ? `${epoch}.${after}` : null) };
  };
  function push(b, which, text, { ttl, cap, urgent = false }) {
    prune(b);
    const list = b[which];
    const full = new RelayError(429, 'mailbox_full', which === 'inbox' ? 'Your Leeway has not picked up its messages yet. Is it running?' : 'The phone has not picked up its messages yet.');
    if (list.length >= cap + (urgent ? L.stopExtra : 0)) throw full;
    if (!urgent) {
      // byte budgets (a STOP is never refused for them: it is small, and bounded by its few extra places)
      const mine = boxQueued(b) + text.length + (b.user ? 0 : b.state?.text.length || 0);
      if (mine > (b.user ? L.boxBytes : L.unclaimedBytes)) throw full;
      if (bytes.queued + text.length > L.queueBytes) { refused.full++; throw new RelayError(503, 'relay_full', 'The relay is full right now. Try again in a minute.', 30_000); }
    }
    const cursor = nextCursor();
    list.push({ cursor, n: n, text, exp: now() + ttl, ...(urgent && { urgent: true }) });
    bytes.queued += text.length;
    wake(`${which}:${b.mbox}`);
    return cursor;
  }
  function dropBox(b, why) {
    removeBox(b);
    for (const [p, x] of pairs) if (x.mbox === b.mbox) pairs.delete(p);
    wake(`inbox:${b.mbox}`); wake(`outbox:${b.mbox}`);
    if (b.user) { dirty = true; save(); }
    log(`mailbox dropped (${why})`);
  }

  // ---- helpers -----------------------------------------------------------------------------------------------------
  function json(raw) {
    let v; try { v = JSON.parse(raw || ''); } catch { throw bad('bad_json', 'Invalid JSON.'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('bad_json', 'Send a JSON object.');
    return v;
  }
  const only = (b, keys) => { for (const k of Object.keys(b)) if (!keys.includes(k)) throw bad('bad_field', `Unknown field "${String(k).slice(0, 30)}".`); return b; };
  const online = (b) => now() - b.seen < L.onlineMs;
  function machineBox(req, mbox) {
    const m = /^Bearer ([A-Za-z0-9_-]{16,200})$/.exec(String(req.headers.authorization || ''));
    const b = ID16.test(mbox) ? boxes.get(mbox) : null;
    // the same answer for an unknown mailbox and a wrong token: the relay does not confirm which mailboxes exist
    if (!m || !b || !hexEqual(sha256hex(m[1]), b.tokenHash)) throw new RelayError(401, 'unauthorized', 'Unknown mailbox or wrong token.');
    if (lim.machine.hit(mbox)) throw new RelayError(429, 'rate_limited', 'Too many requests for this mailbox.', lim.machine.retryMs(mbox));
    b.seen = now();
    return b;
  }
  async function deviceUser(req) {
    let u = null;
    try { u = await o.authUser(req); } catch { u = null; }
    if (!u || u.userId == null || String(u.userId) === '') throw new RelayError(401, 'auth', 'Open the Leeway app from Telegram to sign in.');
    const user = userOf(u.userId);
    if (lim.device.hit(user)) throw new RelayError(429, 'rate_limited', 'Too many requests. Please wait a minute.', lim.device.retryMs(user));
    return user;
  }
  const userBox = (user, mbox) => { const b = ID16.test(mbox) ? boxes.get(mbox) : null; if (!b || b.user !== user) throw new RelayError(404, 'pairing_gone', 'This pairing is not on your account (forgotten, or revoked on your Leeway).'); return b; };

  // ---- machine routes ----------------------------------------------------------------------------------------------
  async function machineRoute(rest, req, url) {
    if (rest === 'health') { if (req.method !== 'GET') throw new RelayError(405, 'method', 'Method not allowed.'); return [200, { ok: true, service: RELAY_SERVICE, v: RELAY_VERSION }]; }
    if (rest === 'pair/open' && req.method === 'POST') {
      const key = networkKey(req);
      if (lim.open.hit(key)) throw new RelayError(429, 'rate_limited', 'Too many pairings from your network. Wait a minute.', lim.open.retryMs(key));
      const b = only(json(await readRaw(req, 4096)), ['pair', 'mbox', 'tokenHash', 'exp']);
      if (!ID16.test(b.pair) || !ID16.test(b.mbox) || !HEX64.test(b.tokenHash) || !Number.isSafeInteger(b.exp)) throw bad('bad_pair', 'pair and mbox: 16 bytes base64url; tokenHash: 64 hex; exp: ms.');
      if (b.exp <= now() || b.exp > now() + L.pairMaxMs) throw bad('bad_exp', 'exp must be within the next 10 minutes.');
      if (pairs.has(b.pair) || boxes.has(b.mbox)) throw new RelayError(409, 'exists', 'This pairing or mailbox is already known.');
      gc();
      if (pairs.size >= L.pairsOpen || boxes.size >= L.mailboxesTotal) throw new RelayError(503, 'relay_full', 'The relay is full right now. Try again later.');
      pairs.set(b.pair, { mbox: b.mbox, exp: b.exp, claimed: false });
      const box = newBox(b.mbox, b.tokenHash, { pairExp: b.exp }); box.seen = now();
      boxes.set(b.mbox, box);
      return [200, { ok: true }];
    }
    const m = /^m\/([A-Za-z0-9_-]{22})(?:\/(inbox|state|outbox))?$/.exec(rest);
    if (!m) throw new RelayError(404, 'not_found', 'Not found.');
    const b = machineBox(req, m[1]);
    const what = m[2] || '';
    if (what === 'inbox' && req.method === 'GET') {
      prune(b);
      const after = cursorNum(url.searchParams.get('after'));
      setList(b, 'inbox', ack(b.inbox, after));
      const ms = waitMs(url);
      if (!b.inbox.length && ms > 0) await waitFor(`inbox:${b.mbox}`, ms, req, [[polls.box, b.mbox, L.pollsPerMailbox]]);
      if (!boxes.has(b.mbox)) throw new RelayError(401, 'unauthorized', 'Unknown mailbox or wrong token.');
      prune(b); b.seen = now();
      return [200, page(b.inbox, after)];
    }
    if (what === 'state' && req.method === 'PUT') {
      const body = only(json(await readRaw(req, L.maxStateBody)), ['env']);
      const text = envelopeText(body.env, KINDS.state, L.maxStateEnv);
      const delta = text.length - (b.state?.text.length || 0);
      if (!b.user && text.length + boxQueued(b) > L.unclaimedBytes) throw new RelayError(413, 'too_large', 'A mailbox nobody has claimed yet takes small states only.');
      if (delta > 0 && bytes.state + delta > L.stateBytes) { refused.full++; throw new RelayError(503, 'relay_full', 'The relay is full right now. Try again in a minute.', 30_000); }
      b.state = { text, at: now() }; bytes.state += delta;
      wake(`outbox:${b.mbox}`);
      return [200, { ok: true }];
    }
    if (what === 'outbox' && req.method === 'POST') {
      const body = only(json(await readRaw(req, L.maxBody)), ['env']);
      push(b, 'outbox', envelopeText(body.env, KINDS.outbox, L.maxEnv), { ttl: L.outboxTtlMs, cap: L.outboxItems });
      return [200, { ok: true }];
    }
    if (what === '' && req.method === 'DELETE') { dropBox(b, 'machine'); return [200, { ok: true }]; }
    throw new RelayError(405, 'method', 'Method not allowed.');
  }

  // ---- device routes -----------------------------------------------------------------------------------------------
  async function deviceRoute(rest, req, url) {
    const user = await deviceUser(req);
    if (rest === 'pair/claim' && req.method === 'POST') {
      if (lim.claim.hit(user)) throw new RelayError(429, 'rate_limited', 'Too many pairing attempts. Wait ten minutes, then run `leeway-mcp console pair` again.', lim.claim.retryMs(user));
      const body = only(json(await readRaw(req, L.maxBody)), ['pair', 'env']);
      const p = ID16.test(String(body.pair || '')) ? pairs.get(body.pair) : null;
      const b = p && boxes.get(p.mbox);
      if (!p || !b || p.exp <= now()) throw new RelayError(404, 'pair_unknown', 'This pairing is unknown or expired. Run `leeway-mcp console pair` again.');
      if (p.claimed) throw new RelayError(409, 'pair_claimed', 'This pairing was already used. Run `leeway-mcp console pair` again.');
      if ((byUser.get(user)?.size || 0) >= L.mailboxesPerUser) throw new RelayError(409, 'too_many', `At most ${L.mailboxesPerUser} pairings per account: forget one first.`);
      const text = envelopeText(body.env, KINDS.claim, L.maxEnv);
      p.claimed = true; pairs.delete(body.pair);
      b.user = user; b.claimedAt = now(); delete b.pairExp; index(b); dirty = true; save();
      push(b, 'inbox', text, { ttl: L.inboxTtlMs, cap: L.inboxItems });
      log('pairing claimed');
      return [200, { mbox: b.mbox }];
    }
    if (rest === 'pairings' && req.method === 'GET') {
      return [200, { items: [...(byUser.get(user) || [])].map((x) => boxes.get(x)).filter((b) => b && b.user === user).map((b) => ({ mbox: b.mbox, created_at: b.claimedAt || b.createdAt, last_state_at: b.state?.at ?? null, machine_seen_at: b.seen || null, online: online(b) })) }];
    }
    const m = /^m\/([A-Za-z0-9_-]{22})(?:\/(state|outbox|send))?$/.exec(rest);
    if (!m) throw new RelayError(404, 'not_found', 'Not found.');
    const b = userBox(user, m[1]);
    const what = m[2] || '';
    if (what === 'state' && req.method === 'GET') return [200, { env: b.state ? JSON.parse(b.state.text) : null, received_at: b.state?.at ?? null, online: online(b) }];
    if (what === 'outbox' && req.method === 'GET') {
      prune(b);
      const after = cursorNum(url.searchParams.get('after'));
      setList(b, 'outbox', ack(b.outbox, after));
      const stateAfter = Number(url.searchParams.get('state_after')) || 0;
      const ms = waitMs(url);
      const fresh = () => b.outbox.length || (b.state && b.state.at > stateAfter);
      if (!fresh() && ms > 0) await waitFor(`outbox:${b.mbox}`, ms, req, [[polls.box, `d${b.mbox}`, L.pollsPerMailbox], [polls.user, user, L.pollsPerUser]]);
      if (!boxes.has(b.mbox)) throw new RelayError(404, 'pairing_gone', 'This pairing is not on your account (forgotten, or revoked on your Leeway).');
      prune(b);
      return [200, { ...page(b.outbox, after), state_at: b.state?.at ?? null, online: online(b) }];
    }
    if (what === 'send' && req.method === 'POST') {
      const body = only(json(await readRaw(req, L.maxBody)), ['env']);
      const text = envelopeText(body.env, KINDS.send, L.maxEnv);
      const cursor = push(b, 'inbox', text, { ttl: L.inboxTtlMs, cap: L.inboxItems, urgent: body.env.kind === 'stop' });
      return [200, { cursor, online: online(b) }];
    }
    if (what === '' && req.method === 'DELETE') { dropBox(b, 'device'); return [200, { ok: true }]; }
    throw new RelayError(405, 'method', 'Method not allowed.');
  }

  /** -> true when the request was for the relay (and has been answered). */
  async function handle(req, res, url = new URL(req.url, 'http://local')) {
    if (!url.pathname.startsWith(RELAY_PREFIX)) return false;
    const origin = req.headers.origin || '';
    const machine = url.pathname.startsWith(MACHINE_PREFIX);
    const cors = !machine && origin && allowedOrigin(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : { vary: 'Origin' };
    const send = (status, body, extra = {}) => { if (res.headersSent || res.destroyed) return; res.writeHead(status, { ...JSON_HEADERS, ...cors, ...extra }); res.end(body == null ? undefined : JSON.stringify(body)); };
    try {
      if (req.method === 'OPTIONS') {
        if (machine || !origin || !allowedOrigin(origin)) { send(403, null); return true; }
        send(204, null, { 'access-control-allow-methods': 'GET, POST, DELETE', 'access-control-allow-headers': 'content-type, authorization', 'access-control-max-age': '600' });
        return true;
      }
      if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) throw new RelayError(405, 'method', 'Method not allowed.');
      if ((req.method === 'POST' || req.method === 'PUT') && !/^(application\/json|text\/plain)\b/i.test(String(req.headers['content-type'] || ''))) throw new RelayError(415, 'bad_content_type', 'Send JSON.');
      let out;
      if (machine) {
        if (origin) throw new RelayError(403, 'origin', 'Machine routes are not for browsers.');
        out = await machineRoute(url.pathname.slice(MACHINE_PREFIX.length), req, url);
      } else {
        const rest = url.pathname.slice(RELAY_PREFIX.length);
        if (origin && !allowedOrigin(origin)) throw new RelayError(403, 'origin', 'Origin not allowed.');
        if (rest === 'health' && req.method === 'GET') out = [200, { ok: true, v: RELAY_VERSION }];
        else out = await deviceRoute(rest, req, url);
      }
      send(out[0], out[1]);
    } catch (e) {
      if (e instanceof RelayError) send(e.status, { error: e.code, message: e.message }, e.status === 429 || e.retryMs ? { 'retry-after': String(Math.max(1, Math.ceil((e.retryMs || 60_000) / 1000))) } : {});
      else { log(`error ${req.method}: ${String(e?.code || e?.name || 'error').slice(0, 40)}`); send(500, { error: 'internal', message: 'Something went wrong. Please try again.' }); }
    }
    return true;
  }

  function gc() {
    const t = now();
    for (const [p, x] of pairs) if (x.exp <= t) { pairs.delete(p); const b = boxes.get(x.mbox); if (b && !b.user) removeBox(b); }
    for (const b of [...boxes.values()]) { prune(b, t); if (!b.user && b.pairExp && b.pairExp <= t) removeBox(b); }
    save();
  }
  const timer = setInterval(gc, 30_000); timer.unref?.();

  return {
    handle, epoch, gc,
    close() { clearInterval(timer); for (const k of [...waiters.keys()]) wake(k); save({ now: true }); },
    /** Answers every waiting long-poll now (shutdown: the clients come back to the next process). */
    wakeAll() { for (const k of [...waiters.keys()]) wake(k); },
    /**
     * Metadata for the Mini App home feed (lib/miniapp/home.mjs, agent miniapp-home): counts and times only, never an
     * envelope, a mailbox id or a token. userId: the session's Telegram id (kept as the same HMAC as everywhere here).
     */
    summaryFor(userId) {
      const user = userOf(userId), t = now();
      const mine = [...boxes.values()].filter((b) => b.user === user);
      for (const b of mine) prune(b, t);
      const latest = (xs) => xs.reduce((m, x) => (Number.isFinite(x) && x > m ? x : m), 0) || null;
      return {
        paired: mine.length,
        online: mine.length ? mine.some((b) => online(b)) : null,
        lastStateAt: latest(mine.map((b) => b.state?.at)),
        machineSeenAt: latest(mine.map((b) => b.seen)),
        stopQueued: mine.length ? mine.some((b) => b.inbox.some((x) => x.urgent)) : null,
      };
    },
    /** Counts only: no id, no user, no envelope. */
    stats: () => {
      let queued = 0; let claimed = 0;
      for (const b of boxes.values()) { queued += b.inbox.length + b.outbox.length; if (b.user) claimed++; }
      return { mailboxes: boxes.size, claimed, users: byUser.size, pairsOpen: pairs.size, queued, queuedBytes: bytes.queued, stateBytes: bytes.state, polls: polls.global, pollsMax: L.pollsGlobal, refusedBusy: refused.busy, refusedFull: refused.full };
    },
  };
}

function loadUserKey(given, file) {
  if (given) { const k = Buffer.isBuffer(given) ? given : Buffer.from(String(given), 'hex'); if (k.length < 32) throw new Error('console relay: CREW_CONSOLE_KEY must be 64+ hex characters'); return k; }
  if (!file) return crypto.randomBytes(32);
  const kf = `${file}.key`;
  try { const k = Buffer.from(fs.readFileSync(kf, 'utf8').trim(), 'hex'); if (k.length >= 32) return k; } catch { /* below */ }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(kf), { recursive: true });
  fs.writeFileSync(kf, `${k.toString('hex')}\n`, { mode: 0o600 });
  return k;
}
