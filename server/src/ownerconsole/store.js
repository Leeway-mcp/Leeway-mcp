// Owner Console (PREVIEW) local state: the machine keys, the enrolled devices, the seen-nonce store, the pending pairing
// and the link lease, all under LEEWAY_CONSOLE_DIR (default ~/.leeway-mcp/console), files mode 600. Nothing here is
// created unless LEEWAY_CONSOLE=preview and a console command or the link needs it.
//
// What counts is never only these files: a device approves only while its record carries a valid owner signature AND the
// ledger records its enrollment with the same key AND no revocation (ledgerConsole). Restoring an older devices.json does
// not bring a revoked device back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock } from '../lockfile.js';
import { newKeyPair, rawPublic, b64u, idOf, privateToB64, privateFromB64, publicFromB64u, keyHashOf, ID_RE } from './wire.js';
import { ownerKeyConfigured, verifyProof } from '../owner.js';
import { ledgerConsole } from '../policy.js';

const env = process.env;
/** True when the Owner Console preview is on (environment only). */
export const consolePreview = () => String(env.LEEWAY_CONSOLE ?? '').trim() === 'preview';
/** Why LEEWAY_CONSOLE has a value that leaves the console off, or null. */
export function consoleSettingError() {
  const v = String(env.LEEWAY_CONSOLE ?? '').trim();
  return v && v !== 'preview' && v !== 'off' ? `LEEWAY_CONSOLE=${v.slice(0, 20)} is neither "preview" nor "off": the Owner Console stays off` : null;
}
export const consoleDir = () => env.LEEWAY_CONSOLE_DIR || path.join(os.homedir(), '.leeway-mcp', 'console');
const f = (name) => path.join(consoleDir(), name);
export const MAX_DEVICES = 8;
export const PIN_TRIES = 5;

/** The relay base URL: https, or http on a loopback address (tests). { url } or { error }. */
export function relaySetting(v = env.LEEWAY_CONSOLE_RELAY) {
  const s = String(v ?? '').trim().replace(/\/+$/, '');
  if (!s) return { error: 'LEEWAY_CONSOLE_RELAY is not set (the relay base URL, https://...)' };
  let u;
  try { u = new URL(s); } catch { return { error: 'LEEWAY_CONSOLE_RELAY is not a URL' }; }
  if (u.username || u.password) return { error: 'LEEWAY_CONSOLE_RELAY carries credentials' };
  if (u.search || u.hash) return { error: 'LEEWAY_CONSOLE_RELAY has a query or fragment' };
  const loop = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol === 'https:' || (u.protocol === 'http:' && loop)) return { url: s };
  return { error: 'LEEWAY_CONSOLE_RELAY must be https (http only on a loopback address)' };
}
/**
 * The approve rule the owner signed into a device's enrollment record (red team RT-C1): `approve` ('full' | 'deny-only')
 * and `maxCents` (an integer, or null for no cap). The environment alone cannot loosen it: an agent that edits the MCP
 * client config env and restarts the server could otherwise switch deny-only back to full or raise the cap. A record
 * without the fields, or with values Leeway never writes, counts as deny-only. Changing it means pairing again (a new
 * device id: the old one is revoked in the ledger, so an older devices.json cannot bring a looser record back).
 */
export function anchoredApprove(record) {
  const mode = record?.approve === 'full' ? 'full' : 'deny-only';
  const c = record?.maxCents;
  if (c != null && !(Number.isSafeInteger(c) && c >= 0)) return { mode: 'deny-only', maxUsd: null };
  return { mode, maxUsd: c == null ? null : c / 100 };
}
/** The fields an approve rule { mode, maxUsd } adds to an enrollment record. */
export const approveFields = ({ mode, maxUsd }) => ({ approve: mode === 'full' ? 'full' : 'deny-only', maxCents: maxUsd == null ? null : Math.max(0, Math.floor(Number(maxUsd) * 100)) });
/**
 * What console approvals may do: { mode: 'full'|'deny-only', maxUsd: number|null, errors: [] }. Pinned per call (env).
 * With a device `entry` (store entry or record; null: none): the stricter of the environment and the rule the owner signed
 * into that device's enrollment (anchoredApprove); `env` and `anchored` say which is which. The environment only tightens.
 */
export function approveSetting(entry = undefined) {
  const own = envApproveSetting();
  if (entry === undefined) return own;
  const anchored = anchoredApprove(entry?.record ?? entry);
  const caps = [own.maxUsd, anchored.maxUsd].filter((x) => x != null);
  return { mode: own.mode === 'full' && anchored.mode === 'full' ? 'full' : 'deny-only', maxUsd: caps.length ? Math.min(...caps) : null, errors: own.errors, env: own, anchored };
}
function envApproveSetting() {
  const errors = [];
  const m = String(env.LEEWAY_CONSOLE_APPROVE ?? '').trim() || 'full';
  if (m !== 'full' && m !== 'deny-only') errors.push(`LEEWAY_CONSOLE_APPROVE=${m.slice(0, 20)} is neither "full" nor "deny-only": console approvals are off (deny-only)`);
  const raw = String(env.LEEWAY_CONSOLE_APPROVE_MAX_USD ?? '').trim();
  let maxUsd = null;
  if (raw) { const n = Number(raw); if (Number.isFinite(n) && n >= 0) maxUsd = n; else { errors.push(`LEEWAY_CONSOLE_APPROVE_MAX_USD=${raw.slice(0, 20)} is not a number: console approvals are off (deny-only)`); } }
  // a setting that cannot be read fails closed: deny-only
  return { mode: errors.length ? 'deny-only' : m, maxUsd, errors };
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`${file} cannot be read: ${e.message}`); } }
function writeJson(file, d) {
  memo?.delete(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  for (let i = 0; ; i++) { try { fs.renameSync(tmp, file); return; } catch (e) { if (i > 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } throw e; } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } }
}
const locked = (name, fn) => { fs.mkdirSync(consoleDir(), { recursive: true, mode: 0o700 }); return withFileLock(fn, `${f(name)}.lock`); };

/* ---------------- machine keys ---------------- */

// Files read on every envelope or state are cached by their stat (mtime, size, inode): a hostile relay that hands over
// many envelopes per poll costs a stat each, not a parse of the file and of its keys (hands-on review F2). Any write by
// any process changes the stat, so a cached value is never older than the file.
const statOf = (file) => { try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch (e) { return e.code === 'ENOENT' ? 'none' : null; } };
// within one poll's batch (link.js runLink, statMemo) a file is stat'ed once, not once per envelope: a write by this process
// drops the memo of that file; one by another process during the batch (at most the poll's budget) is seen next batch
let memo = null;
const statKey = (file) => { if (!memo) return statOf(file); if (!memo.has(file)) memo.set(file, statOf(file)); return memo.get(file); };
/** link.js: memoize the stats of the console files for one batch of envelopes (on), or stop (off). */
export const statMemo = (on) => { memo = on ? new Map() : null; };
const statCache = new Map();
function cachedRead(name, parse) {
  const file = f(name), k = statKey(file);
  const hit = statCache.get(file);
  if (k && hit && hit.k === k) return hit.v;
  const v = parse(readJson(file));
  if (k) statCache.set(file, { k, v });
  return v;
}
/** Drops the stat caches (tests that rewrite a file within the same mtime tick). */
export const dropStoreCaches = () => statCache.clear();
const machineOf = (m) => {
  if (!m) return null;
  const signPriv = privateFromB64(m.signPriv), boxPriv = privateFromB64(m.boxPriv);
  const signPub = b64u(rawPublic(signPriv)), boxPub = b64u(rawPublic(boxPriv));
  return Object.freeze({ id: idOf(signPub), signPriv, boxPriv, signPub, boxPub, label: typeof m.label === 'string' ? m.label : os.hostname().slice(0, 40) });
};

/** The machine's keys, created on first use (`create`), else null when there are none. */
export function machine({ create = false } = {}) {
  const m = cachedRead('machine.json', machineOf);
  if (m) return m;
  if (!create) return null;
  return locked('machine.json', () => {
    if (readJson(f('machine.json'))) return machineOf(readJson(f('machine.json')));
    const s = newKeyPair(), b = newKeyPair();
    writeJson(f('machine.json'), { v: 1, signPriv: privateToB64(s.privateKey), boxPriv: privateToB64(b.privateKey), label: os.hostname().replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 40) || 'leeway', createdAt: new Date().toISOString() });
    return machineOf(readJson(f('machine.json')));
  });
}
// Outgoing seq numbers (strictly increasing per device, persisted): reserved in blocks, so a busy link writes seq.json
// once per SEQ_BLOCK messages, not once per message (hands-on review F2). A block a process did not use up is skipped
// (gaps are allowed; only order matters, PROTOCOL 1.1). Every reservation reads the file under its lock and starts after
// the highest value any process reserved, so two processes never hand out the same number.
const SEQ_BLOCK = 64;
const seqBlocks = new Map(); // `${dir}\0${dev}` -> { next, end }
/** The next outgoing seq to device `dev` (strictly increasing, persisted in blocks). */
export function nextSeq(dev) {
  const key = `${consoleDir()}\0${dev}`;
  let b = seqBlocks.get(key);
  if (!b || b.next > b.end) {
    b = locked('seq.json', () => {
      const d = readJson(f('seq.json')) ?? {};
      const from = (Number.isSafeInteger(d[dev]) ? d[dev] : 0) + 1;
      d[dev] = from + SEQ_BLOCK - 1;
      writeJson(f('seq.json'), d);
      return { next: from, end: from + SEQ_BLOCK - 1 };
    });
    seqBlocks.set(key, b);
  }
  return b.next++;
}

/* ---------------- devices ---------------- */

/** The enrollment record the owner key signs. */
// `approve` / `maxCents`: the approve rule the owner signed (anchoredApprove); left out of the payload only when the record
// has none (then the device is deny-only). `pairing`: the pairing exchange the device was paired with (3: both codes,
// hands-on review F1; absent: an older one-way pairing, shown as such by `console list`)
export const deviceRecordPayload = (r) => ({ t: 'leeway-console-device', v: 1, dev: r.dev, machine: r.machine, signPub: r.signPub, boxPub: r.boxPub, label: r.label, mbox: r.mbox, createdAt: r.createdAt, ...(r.approve !== undefined && { approve: r.approve }), ...(r.maxCents !== undefined && { maxCents: r.maxCents }), ...(r.pairing !== undefined && { pairing: r.pairing }) });
const devicesOf = (d) => ({ v: 1, devices: Array.isArray(d?.devices) ? d.devices.filter((x) => x && typeof x === 'object' && x.record && typeof x.record === 'object') : [] });
// a fresh copy for read-modify-write (updateDevices); readers that only look use the cached one
const readDevices = () => devicesOf(readJson(f('devices.json')));
const cachedDevices = () => cachedRead('devices.json', (d) => { const v = devicesOf(d); return { ...v, keys: deviceKeyIndex(v.devices) }; });
// device id -> { signKey (node key), mbox, boxPub } from the stored records, before any owner-signature or ledger check:
// what the link needs to drop an envelope that is not signed by a stored device key without any further work (F2)
function deviceKeyIndex(devices) {
  const m = new Map();
  for (const x of devices) {
    const r = x.record;
    if (typeof r?.dev !== 'string' || !ID_RE.test(r.dev) || m.has(r.dev)) continue;
    try { if (idOf(r.signPub) !== r.dev) continue; m.set(r.dev, Object.freeze({ signKey: publicFromB64u(r.signPub), mbox: String(r.mbox ?? ''), boxPub: String(r.boxPub ?? '') })); } catch { /* malformed: never matches */ }
  }
  return m;
}
/** The stored signing key (and mailbox, box key) of device `dev`, or null. No owner-signature or ledger check: routing only. */
export const deviceKeyOf = (dev) => cachedDevices().keys.get(dev) ?? null;
/** Every stored device (raw entries), for listing. */
export const storedDevices = () => cachedDevices().devices;
export function updateDevices(fn) { return locked('devices.json', () => { const d = readDevices(); const r = fn(d); writeJson(f('devices.json'), d); return r; }); }

/**
 * Why stored device entry `x` cannot act on this machine, or null. `led`: ledgerConsole(); `m`: machine().
 * `forStop`: the checks a stop (and the answer or state sent back to the device) needs: the same, except that a ledger
 * failing verification or gone backwards does not refuse it. A stop only takes power away, the terminal's `leeway-mcp
 * stop` works on such a ledger too, and that is when the owner most needs it (red team RT-C7). A revocation counts from
 * any line, and the record must carry the owner signature in force. The enrollment line is read from verified lines only;
 * for a stop, a record whose enrollment line is not among them (the break lies before it: hands-on review F6) still
 * counts: the owner signature over the record is the authority, and the device can only stop. An enrollment line that
 * names another key still refuses it.
 */
export function deviceProblem(x, led, m, { forStop = false } = {}) {
  const r = x?.record;
  if (!r || typeof r.dev !== 'string' || !ID_RE.test(r.dev) || typeof r.signPub !== 'string' || typeof r.boxPub !== 'string') return 'malformed entry';
  try { if (idOf(r.signPub) !== r.dev) return 'device id does not match its key'; publicFromB64u(r.signPub); publicFromB64u(r.boxPub); } catch { return 'malformed entry'; }
  if (!m || r.machine !== m.id) return 'enrolled for another machine key';
  if (!led) return 'the ledger cannot be read';
  if (led.revoked.has(r.dev)) return 'revoked';
  if (!led.ok && !forStop) return 'the ledger fails verification or went backwards';
  const enr = led.enrolled.get(r.dev);
  if (enr && enr.keyHash !== keyHashOf(r.signPub)) return 'recorded in the ledger with another key';
  if (!enr && !(forStop && !led.ok)) return 'not recorded in the ledger (console_enrolled)';
  if (!ownerKeyConfigured()) return 'no owner key (console devices need one)';
  if (!(x.proof?.via === 'owner' && verifyProof(deviceRecordPayload(r), x.proof))) return 'not signed with the owner key in force';
  return null;
}
/** The stored entry of device `dev` that can act now (with `.signKey`, `.boxKey` node keys), or { problem }. */
export function activeDevice(dev, { forStop = false } = {}) {
  const m = machine();
  let led = null;
  try { led = ledgerConsole(); } catch { led = null; }
  const all = cachedDevices().devices.filter((x) => x.record?.dev === dev);
  if (!all.length) return { problem: led?.revoked.has(dev) ? 'revoked' : 'unknown device' };
  let problem = null;
  for (const x of all) {
    const p = deviceProblem(x, led, m, { forStop });
    if (!p) return { entry: x, signKey: publicFromB64u(x.record.signPub), boxPub: x.record.boxPub, machine: m };
    problem ??= p;
  }
  return { problem };
}
/** Every device with why it cannot act (null: it can). */
export function listDevices() {
  const m = machine();
  let led = null;
  try { led = ledgerConsole(); } catch { led = null; }
  return cachedDevices().devices.map((x) => ({ dev: String(x.record?.dev ?? ''), label: String(x.record?.label ?? ''), mbox: String(x.record?.mbox ?? ''), createdAt: x.record?.createdAt ?? null, pinFails: Number(x.pinFails) || 0, approve: anchoredApprove(x.record), pairing: Number(x.record?.pairing) || 2, problem: deviceProblem(x, led, m), canStop: !deviceProblem(x, led, m, { forStop: true }) }));
}
/** Counts a wrong PIN; returns the number of wrong PINs in a row now. */
export const notePinFail = (dev) => updateDevices((d) => { let n = 0; for (const x of d.devices) if (x.record?.dev === dev) { x.pinFails = (Number(x.pinFails) || 0) + 1; n = Math.max(n, x.pinFails); } return n; });
export const notePinOk = (dev) => updateDevices((d) => { for (const x of d.devices) if (x.record?.dev === dev && x.pinFails) x.pinFails = 0; });

/* ---------------- seen nonces ---------------- */

const SEEN_PER_DEVICE = 2000;
const liveSeen = (d, dev, n, now) => { const t = d?.[dev]?.[n]; return t != null && Number(t) > now; };
/**
 * True when (dev, n) is already marked used: a read of seen.json (cached by its stat), no lock and no write. The link
 * asks this first, so a replay costs no disk write (hands-on review F2); claimNonce decides under the lock.
 */
export function nonceSeen(dev, n, now = Date.now()) {
  try { return liveSeen(cachedRead('seen.json', (d) => d ?? {}), dev, n, now); } catch { return false; }
}
/**
 * Marks (dev, n) used until `until` (ms). False when it was already seen (a replay). Persisted under a lock, so every Leeway
 * process on this console folder agrees; expired marks are dropped on write. Fails closed: a store that cannot be read
 * throws (the command is refused).
 */
export function claimNonce(dev, n, until, now = Date.now()) {
  return locked('seen.json', () => {
    const d = readJson(f('seen.json')) ?? {};
    const mine = d[dev] && typeof d[dev] === 'object' ? d[dev] : {};
    for (const [k, t] of Object.entries(mine)) if (!(Number(t) > now)) delete mine[k];
    if (Object.prototype.hasOwnProperty.call(mine, n)) return false;
    // full: refuse rather than forget a live nonce (the oldest live one could otherwise be replayed)
    if (Object.keys(mine).length >= SEEN_PER_DEVICE) return false;
    mine[n] = until;
    d[dev] = mine;
    writeJson(f('seen.json'), d);
    return true;
  });
}

/* ---------------- pairing ---------------- */

export const readPending = () => readJson(f('pair.json'));
export const writePending = (p) => writeJson(f('pair.json'), p);
export const clearPending = () => { try { fs.rmSync(f('pair.json'), { force: true }); } catch { /* gone */ } };

/* ---------------- link lease ---------------- */

const LEASE_MS = 30_000;
/** Takes or renews the link lease for this process (one link per console folder). True when this process holds it. */
export function takeLease(owner, now = Date.now()) {
  try {
    return locked('link.lease', () => {
      const l = readJson(f('link.lease'));
      // a lease dated further ahead than a holder ever writes is not one (red team RT-C6: one dated years ahead kept the
      // link, and so the phone's STOP, off for good)
      if (l && l.owner !== owner && Number(l.until) > now && Number(l.until) <= now + 2 * LEASE_MS) return false;
      writeJson(f('link.lease'), { owner, pid: process.pid, until: now + LEASE_MS });
      return true;
    });
  } catch { return false; }
}
export function dropLease(owner) {
  try { locked('link.lease', () => { const l = readJson(f('link.lease')); if (l?.owner === owner) fs.rmSync(f('link.lease'), { force: true }); }); } catch { /* best effort */ }
}
