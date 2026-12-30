// Agent Passport screen model: what this device keeps, and the verify call. No DOM.
//   - localStorage 'leeway.passport.v1': { v: 1, mine: {token, id, label, agent, expires_at, fingerprint, saved_at} | null,
//     pins: [{fp, label, at}] } (at most 20 pins). The token is the passport; the rest is what the Home card shows
//     before the screen verifies it again.
//   - sessionStorage 'lw:passport:console': { v: 1, machine_id, policy_hash | null, at }, written by bridge.js from the
//     Owner Console's live state: the policy hash the paired machine reports now, for the stale check.
import * as core from './passport-core.js';
import { CONSOLE_KEY } from './bridge.js';

export const STORE_KEY = 'leeway.passport.v1';
export { CONSOLE_KEY };
export const MAX_PINS = 20;
const CONSOLE_FRESH_MS = 10 * 60_000;

const read = (storage, key) => { try { return JSON.parse(storage?.getItem(key) ?? 'null'); } catch { return null; } };
const write = (storage, key, v) => { try { storage?.setItem(key, JSON.stringify(v)); return true; } catch { return false; } };
const isFp = (s) => typeof s === 'string' && /^[0-9A-F]{64}$/.test(s);

/** This device's passport store, cleaned (anything malformed is dropped). */
export function readStore(storage) {
  const d = read(storage, STORE_KEY);
  const out = { v: 1, mine: null, pins: [] };
  if (!d || d.v !== 1) return out;
  const m = d.mine;
  if (m && typeof m.token === 'string' && m.token.startsWith(core.TOKEN_PREFIX) && m.token.length <= core.MAX_TOKEN) {
    out.mine = { token: m.token, id: String(m.id ?? '').slice(0, 24), label: m.label == null ? null : core.cleanLabel(m.label) || null, agent: core.cleanText(m.agent, 64), expires_at: typeof m.expires_at === 'string' ? m.expires_at.slice(0, 20) : null, fingerprint: core.normFingerprint(m.fingerprint), saved_at: Number(m.saved_at) || 0 };
  }
  if (Array.isArray(d.pins)) {
    const seen = new Set();
    for (const p of d.pins) {
      const fp = core.normFingerprint(p?.fp);
      if (!isFp(fp) || seen.has(fp)) continue;
      seen.add(fp);
      out.pins.push({ fp, label: p.label == null ? null : core.cleanLabel(p.label) || null, at: Number(p.at) || 0 });
      if (out.pins.length >= MAX_PINS) break;
    }
  }
  return out;
}
const save = (storage, s) => write(storage, STORE_KEY, s);

/** Keeps a verified passport as this device's own (valid or stale only: its signature checked out). */
export function keepMine(storage, r, now = Date.now()) {
  if (!r || !r.payload || !r.token || !['valid', 'stale'].includes(r.verdict)) return false;
  const s = readStore(storage);
  s.mine = { token: r.token, id: r.payload.id, label: r.payload.agent.label, agent: r.payload.agent.id, expires_at: r.payload.expires_at, fingerprint: core.normFingerprint(r.fingerprint), saved_at: now };
  return save(storage, s);
}
export function forgetMine(storage) { const s = readStore(storage); s.mine = null; return save(storage, s); }

/** Pins an owner key fingerprint on this device (newest first). */
export function pin(storage, fingerprint, label = null, now = Date.now()) {
  const fp = core.normFingerprint(fingerprint);
  if (!isFp(fp)) return false;
  const s = readStore(storage);
  s.pins = [{ fp, label: label == null ? null : core.cleanLabel(label) || null, at: now }, ...s.pins.filter((p) => p.fp !== fp)].slice(0, MAX_PINS);
  return save(storage, s);
}
export function unpin(storage, fingerprint) {
  const fp = core.normFingerprint(fingerprint);
  const s = readStore(storage);
  s.pins = s.pins.filter((p) => p.fp !== fp);
  return save(storage, s);
}
export const isPinned = (storage, fingerprint) => readStore(storage).pins.some((p) => p.fp === core.normFingerprint(fingerprint));

/**
 * What the Owner Console reported last in this tab: { machine_id, policy_hash, at } or null. Older than 10 minutes
 * counts as no report (the policy may have changed since).
 */
export function readConsoleReport(session, now = Date.now()) {
  const d = read(session, CONSOLE_KEY);
  if (!d || d.v !== 1 || typeof d.machine_id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(d.machine_id) || !Number.isFinite(d.at) || now - d.at > CONSOLE_FRESH_MS || d.at - now > 60_000) return null;
  return { machine_id: d.machine_id, policy_hash: typeof d.policy_hash === 'string' && /^[0-9a-f]{64}$/.test(d.policy_hash) ? d.policy_hash : null, at: d.at };
}

/**
 * Verifies what was pasted, scanned or opened, with this device's pins and the Owner Console's last report.
 * Returns the core result plus { consoleNote }: why the machine check could not run, when it could not.
 */
export async function verify(input, { adapters, storage = null, session = null, now = Date.now(), expectKey = null } = {}) {
  const pins = readStore(storage).pins.map((p) => p.fp);
  const rep = readConsoleReport(session, now);
  const machine = rep && rep.policy_hash ? { id: rep.machine_id, policy_hash: rep.policy_hash, source: 'your Owner Console' } : null;
  const r = await core.verifyPassport(input, { now, verifyEd25519: adapters.verifyEd25519, sha256Hex: adapters.sha256Hex, pinned: pins, machine, expectKey });
  let consoleNote = null;
  const compared = r.checks.some((c) => c.id === 'machine' && c.status !== 'skip');
  if (r.payload && !compared && r.checks.some((c) => c.id === 'machine')) {
    if (!r.payload.machine) consoleNote = 'This passport names no Owner Console machine, so this phone cannot ask whether the policy changed since.';
    else if (!rep) consoleNote = 'Open the Console tab paired with this machine to check whether the policy changed since.';
    else if (rep.machine_id !== r.payload.machine.id) consoleNote = 'Your Owner Console is paired with another machine: the policy is not compared.';
    else consoleNote = 'Your Owner Console does not report a policy hash (it needs a newer Leeway): the policy is not compared.';
  }
  return { ...r, consoleNote, via: adapters.via ?? null };
}

/** "6d 23h", "5h 12m", "12m 40s", "expired". */
export function leftText(ms) {
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'expired';
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

/** The verdict as the screen names it: word, tone (the design system's), one line. */
export const VERDICTS = Object.freeze({
  valid: { word: 'Valid', tone: 'ok', line: 'Signed by this owner key, within its dates.' },
  stale: { word: 'Stale', tone: 'hold', line: 'The owner has changed the policy since this passport was issued.' },
  expired: { word: 'Expired', tone: 'hold', line: 'Past its expiry: ask the owner for a new one.' },
  'not-yet-valid': { word: 'Not yet valid', tone: 'hold', line: 'Issued in the future: check this device\u2019s clock.' },
  invalid: { word: 'Invalid', tone: 'no', line: 'This is not a passport this owner key signed as it stands.' },
});

/** A passport-like MRZ line pair for the card, from signed fields only. */
export function mrzOf(p, fingerprint) {
  const fp = String(fingerprint ?? '').replace(/:/g, '');
  const pad = (s, n) => (String(s).toUpperCase().replace(/[^A-Z0-9]/g, '<') + '<'.repeat(n)).slice(0, n);
  const ymd = (iso) => String(iso).slice(2, 10).replace(/-/g, '');
  return [`P<LEEWAY<<${pad(p.agent.label || p.agent.id, 18)}<<${pad(p.id.slice(3), 16)}`, `${fp.slice(0, 20)}<<${ymd(p.issued_at)}<${ymd(p.expires_at)}<<${pad(p.setup.isolation, 8)}`];
}

/** The four headline limits on the card. */
export function headline(L) {
  const usd = (n) => (Number.isInteger(n) ? `$${n.toLocaleString('en-US')}` : `$${Number(n).toFixed(2)}`);
  return [
    { k: 'Per payment', v: usd(L.per_payment_usd) },
    { k: 'Per day', v: usd(L.daily_usd) },
    { k: 'Approval above', v: usd(L.approval.above_usd) },
    { k: 'Refused above', v: usd(L.hard_cap_usd) },
  ];
}
