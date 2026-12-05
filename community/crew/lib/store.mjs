// Leeway Crew Pass storage: one SQLite file (node:sqlite, built into Node >= 22.13; no native addon).
// Tables: members, wallets, codes, nonces, watches, alerts, audit, meta.
//
// Privacy by construction:
//   - a member is known by a random opaque id (members.id). Logs and the audit table only ever use that id: never the
//     Telegram id, never a wallet address;
//   - join codes are stored as SHA-256 hashes only;
//   - erasure is real: PRAGMA secure_delete=ON zeroes deleted records, and deleteMember() ends with VACUUM and a
//     wal_checkpoint(TRUNCATE), so a deleted member's Telegram id, wallets and watches are not left readable in free
//     pages or in the -wal file (the test suite byte-scans the files to prove it, like Leeway Ops).
//
// Wallet Watch (M2) uses this module through listActiveWatches / addWatch / removeWatch / recordAlert / memberChat;
// the contract is documented in community/crew/README.md.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CHAINS, CrewError, ZERO, chainKeyOf, isAddr, isOpen, lc } from './config.mjs';

export const DAY = 24 * 3600_000;
export const RETENTION = Object.freeze({ alertDays: 7, auditDays: 365, codeKeepMs: 3600_000, nonceKeepMs: 3600_000 });
export const PASS_STATES = Object.freeze(['none', 'pending', 'active', 'grace', 'paused']);
/** States in which crew perks are on (grace keeps them on until it ends). */
export const CREW_STATES = new Set(['active', 'grace']);
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members(
  id TEXT PRIMARY KEY, tg_user_id TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL, created INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'none', state_since INTEGER, grace_ends INTEGER, held_since INTEGER,
  window_min TEXT, current TEXT, checked_at INTEGER, checked_block INTEGER, ever_active INTEGER NOT NULL DEFAULT 0,
  removal_pending INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS wallets(
  address TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, linked_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS wallets_member ON wallets(member_id);
CREATE TABLE IF NOT EXISTS codes(
  code_hash TEXT PRIMARY KEY, tg_user_id TEXT NOT NULL, chat_id TEXT NOT NULL, created INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0, nonces INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS codes_user ON codes(tg_user_id, created);
CREATE TABLE IF NOT EXISTS nonces(
  nonce TEXT PRIMARY KEY, code_hash TEXT NOT NULL, address TEXT, issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE INDEX IF NOT EXISTS nonces_code ON nonces(code_hash);
CREATE TABLE IF NOT EXISTS watches(
  id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  address TEXT NOT NULL, chain TEXT NOT NULL, rules TEXT NOT NULL, created INTEGER NOT NULL,
  UNIQUE(member_id, address, chain));
CREATE INDEX IF NOT EXISTS watches_chain ON watches(chain);
CREATE TABLE IF NOT EXISTS alerts(
  id INTEGER PRIMARY KEY, watch_id INTEGER NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, chain TEXT NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, summary TEXT,
  created INTEGER NOT NULL, UNIQUE(watch_id, tx_hash, log_index, kind));
CREATE INDEX IF NOT EXISTS alerts_created ON alerts(created);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, subject TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS audit_subject ON audit(subject);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
BEGIN SELECT RAISE(ABORT, 'audit rows are never changed (rows are only added, and deleted by retention or /delete)'); END;
`;

const TG_ID = /^\d{1,20}$/;
const CHAT_ID = /^-?\d{1,20}$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
const KIND_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
/** Defence in depth: the audit never keeps an address or a long number (Telegram id), whatever a caller passes. */
const scrubDetail = (s) => (s == null ? null : String(s).replace(/0x[0-9a-fA-F]{40,}/g, '[address]').replace(/\d{6,}/g, '[number]').slice(0, 300));
const newMemberId = () => randomBytes(8).toString('hex');

/**
 * @param {string} file   path of the database, or ':memory:'
 * @param {object} o
 * @param {object} o.cfg  normalised crew config (config.mjs)
 * @param {Function} [o.now]
 */
export function openStore(file, { cfg, now = Date.now } = {}) {
  if (!cfg) throw new Error('openStore: cfg is required');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // secure_delete is per connection: every connection that deletes must set it.
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;');
  db.exec(SCHEMA);
  if (!db.prepare("SELECT name FROM pragma_table_info('members')").all().some((r) => r.name === 'removal_pending')) db.exec('ALTER TABLE members ADD COLUMN removal_pending INTEGER NOT NULL DEFAULT 0');
  if (file !== ':memory:') for (const f of [file, `${file}-wal`, `${file}-shm`]) try { fs.chmodSync(f, 0o600); } catch { /* not on this OS */ }
  const q = (sql) => db.prepare(sql);
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const meta = { get: (k) => q('SELECT v FROM meta WHERE k = ?').get(k)?.v ?? null, set: (k, v) => q('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(k, String(v)) };
  const checkpoint = () => { const r = q('PRAGMA wal_checkpoint(TRUNCATE)').get() || {}; return { busy: Number(r.busy ?? 0), log: Number(r.log ?? 0) }; };

  /* ---------- audit ---------- */
  function audit(action, subject = null, detail = null) {
    q('INSERT INTO audit(at, action, subject, detail) VALUES (?, ?, ?, ?)').run(now(), String(action).slice(0, 60), subject, scrubDetail(detail));
  }
  const auditList = (limit = 200) => q('SELECT at, action, subject, detail FROM audit ORDER BY id DESC LIMIT ?').all(limit);

  /* ---------- members ---------- */
  const toMember = (r) => (r ? {
    id: r.id, tgUserId: r.tg_user_id, chatId: r.chat_id, created: r.created, state: r.state, stateSince: r.state_since,
    graceEnds: r.grace_ends, heldSince: r.held_since, windowMin: r.window_min === null ? null : BigInt(r.window_min),
    current: r.current === null ? null : BigInt(r.current), checkedAt: r.checked_at, checkedBlock: r.checked_block, everActive: !!r.ever_active, removalPending: Number(r.removal_pending),
  } : null);
  const getMember = (id) => toMember(q('SELECT * FROM members WHERE id = ?').get(String(id)));
  const getMemberByTg = (tgUserId) => toMember(q('SELECT * FROM members WHERE tg_user_id = ?').get(String(tgUserId)));
  function ensureMember(tgUserId, chatId) {
    const tg = String(tgUserId); const chat = String(chatId ?? tgUserId);
    if (!TG_ID.test(tg) || !CHAT_ID.test(chat)) throw new CrewError('INPUT', 'bad Telegram id');
    const m = getMemberByTg(tg);
    if (m) { if (m.chatId !== chat) q('UPDATE members SET chat_id = ? WHERE id = ?').run(chat, m.id); return { ...m, chatId: chat }; }
    let id; do id = newMemberId(); while (q('SELECT 1 FROM members WHERE id = ?').get(id));
    q('INSERT INTO members(id, tg_user_id, chat_id, created) VALUES (?, ?, ?, ?)').run(id, tg, chat, now());
    audit('member.create', id);
    return getMember(id);
  }
  /** p.removalSeen: how many wallet removals the caller's evaluation took into account (they are cleared; newer ones stay). */
  function setPass(memberId, p) {
    const cur = getMember(memberId); if (!cur) return false;
    const v = { ...cur, ...p };
    if (!PASS_STATES.includes(v.state)) throw new Error(`bad pass state ${v.state}`);
    q(`UPDATE members SET state = ?, state_since = ?, grace_ends = ?, held_since = ?, window_min = ?, current = ?, checked_at = ?, checked_block = ?, ever_active = ?, removal_pending = MAX(0, removal_pending - ?) WHERE id = ?`)
      .run(v.state, v.stateSince ?? null, v.graceEnds ?? null, v.heldSince ?? null, v.windowMin == null ? null : String(v.windowMin), v.current == null ? null : String(v.current), v.checkedAt ?? null, v.checkedBlock ?? null, v.everActive ? 1 : 0, Number(p.removalSeen || 0), memberId);
    return true;
  }
  /** Members the hourly re-check looks at: anyone with a linked wallet or a pass state other than none. */
  const membersForRecheck = () => q("SELECT * FROM members WHERE state <> 'none' OR id IN (SELECT member_id FROM wallets) ORDER BY created, id").all().map(toMember);
  /** Crew perks are on: Crew Pass is open (a threshold is set) and the pass is active or in grace. */
  const isCrew = (m) => !!m && isOpen(cfg) && CREW_STATES.has(m.state);

  /* ---------- wallets (linked by signature, back the pass) ---------- */
  const walletsOf = (memberId) => q('SELECT address, kind, linked_at FROM wallets WHERE member_id = ? ORDER BY linked_at, address').all(memberId).map((r) => ({ address: r.address, kind: r.kind, linkedAt: r.linked_at }));
  const walletOwner = (address) => q('SELECT member_id FROM wallets WHERE address = ?').get(lc(address))?.member_id ?? null;
  /**
   * Links a wallet after a verified signature, in one transaction with the join code: the code is marked used, the
   * member is created if needed, and a wallet that backed another member moves (one wallet backs one member).
   * -> { member, movedFrom: memberId|null, already: boolean }
   */
  function linkWallet({ codeHash, tgUserId, chatId, address, kind }) {
    const a = lc(address);
    if (!isAddr(a) || a === ZERO) throw new CrewError('ADDRESS', 'bad wallet address');
    return tx(() => {
      const used = q('UPDATE codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND revoked = 0').run(now(), codeHash).changes;
      if (!used) throw new CrewError('CODE', 'This join link was already used. Send /crew to the bot for a new one.');
      const m = ensureMember(tgUserId, chatId);
      const owner = walletOwner(a);
      if (owner === m.id) { audit('wallet.relink', m.id, 'same member'); return { member: m, movedFrom: null, already: true }; }
      const count = q('SELECT COUNT(*) AS n FROM wallets WHERE member_id = ?').get(m.id).n;
      if (count >= cfg.linkedWalletsMax) throw new CrewError('LIMIT', `You already linked ${cfg.linkedWalletsMax} wallets, the most one member can link. Unlink one first (/unlink 0x…).`);
      q('INSERT INTO wallets(address, member_id, kind, linked_at) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET member_id = excluded.member_id, kind = excluded.kind, linked_at = excluded.linked_at').run(a, m.id, kind, now());
      audit('wallet.link', m.id, `kind=${kind}${owner ? ' moved' : ''}`);
      // Persisted, so the member it left pauses at once (no grace) even if the service restarts before evaluating it.
      if (owner) { q('UPDATE members SET removal_pending = removal_pending + 1 WHERE id = ?').run(owner); audit('wallet.moved_away', owner, 'linked by another member with a fresh signature'); }
      return { member: m, movedFrom: owner, already: false };
    });
  }
  function unlinkWallet(memberId, address) {
    const n = q('DELETE FROM wallets WHERE member_id = ? AND address = ?').run(memberId, lc(address)).changes;
    if (n) { q('UPDATE members SET removal_pending = removal_pending + 1 WHERE id = ?').run(memberId); audit('wallet.unlink', memberId); }
    return n > 0;
  }

  /* ---------- join codes and sign-in nonces ---------- */
  /** Stores a new single-use join code (its hash only) for this Telegram user. Earlier unused codes of the user are revoked. */
  function createCode(tgUserId, chatId, codeHash) {
    const tg = String(tgUserId);
    if (!TG_ID.test(tg)) throw new CrewError('INPUT', 'bad Telegram id');
    const t = now();
    const recent = q('SELECT COUNT(*) AS n FROM codes WHERE tg_user_id = ? AND created > ?').get(tg, t - 3600_000).n;
    if (recent >= cfg.maxCodesPerHour) throw new CrewError('LIMIT', `You asked for ${cfg.maxCodesPerHour} join links in the last hour. Please try again later.`);
    return tx(() => {
      q('UPDATE codes SET revoked = 1 WHERE tg_user_id = ? AND used_at IS NULL AND revoked = 0').run(tg);
      q('INSERT INTO codes(code_hash, tg_user_id, chat_id, created, expires_at) VALUES (?, ?, ?, ?, ?)').run(String(codeHash), tg, String(chatId ?? tg), t, t + cfg.codeTtlMs);
      return { expiresAt: t + cfg.codeTtlMs };
    });
  }
  const getCode = (codeHash) => {
    const r = q('SELECT * FROM codes WHERE code_hash = ?').get(codeHash);
    return r ? { codeHash: r.code_hash, tgUserId: r.tg_user_id, chatId: r.chat_id, created: r.created, expiresAt: r.expires_at, usedAt: r.used_at, revoked: !!r.revoked, nonces: r.nonces } : null;
  };
  function addNonce({ nonce, codeHash, address, issuedAt, expiresAt }) {
    return tx(() => {
      const ok = q('UPDATE codes SET nonces = nonces + 1 WHERE code_hash = ? AND nonces < ?').run(codeHash, cfg.maxNoncesPerCode).changes;
      if (!ok) throw new CrewError('LIMIT', 'Too many sign-in requests for this join link. Send /crew to the bot for a new one.');
      q('INSERT INTO nonces(nonce, code_hash, address, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(nonce, codeHash, address ? lc(address) : null, issuedAt, expiresAt);
    });
  }
  const getNonce = (nonce) => {
    const r = q('SELECT * FROM nonces WHERE nonce = ?').get(String(nonce));
    return r ? { nonce: r.nonce, codeHash: r.code_hash, address: r.address, issuedAt: r.issued_at, expiresAt: r.expires_at, usedAt: r.used_at } : null;
  };
  /** Single use, atomic: true for exactly one caller. */
  const consumeNonce = (nonce) => q('UPDATE nonces SET used_at = ? WHERE nonce = ? AND used_at IS NULL').run(now(), String(nonce)).changes === 1;

  /* ---------- Wallet Watch: watches, allowance, alerts (the M2 interface) ---------- */
  const allowanceOf = (m) => (isCrew(m)
    ? { tier: 'crew', wallets: cfg.crewTier.wallets, chains: cfg.launchChains.length }
    : { tier: 'free', wallets: cfg.freeTier.wallets, chains: cfg.freeTier.chains });
  const toWatch = (r) => ({ watchId: Number(r.id), memberId: r.member_id, address: r.address, chain: r.chain, rules: JSON.parse(r.rules), created: r.created });
  /** The watches the allowance covers, oldest first: the rest stay stored but are not watched (never deleted). */
  function selectActive(watches, allowance) {
    const addrs = new Set(); const chains = new Set(); const out = [];
    for (const w of watches) {
      if (!cfg.launchChains.includes(w.chain)) continue;
      const na = addrs.size + (addrs.has(w.address) ? 0 : 1);
      const nc = chains.size + (chains.has(w.chain) ? 0 : 1);
      if (na > allowance.wallets || nc > allowance.chains) continue;
      addrs.add(w.address); chains.add(w.chain); out.push(w);
    }
    return out;
  }
  const memberWatches = (memberId) => q('SELECT * FROM watches WHERE member_id = ? ORDER BY created, id').all(memberId).map(toWatch);
  /** Every watch of a member, each with active: true|false (false = beyond the current allowance, kept for later). */
  function listWatches(memberId) {
    const m = getMember(memberId); if (!m) return [];
    const all = memberWatches(memberId);
    const on = new Set(selectActive(all, allowanceOf(m)).map((w) => w.watchId));
    return all.map((w) => ({ ...w, active: on.has(w.watchId) }));
  }
  /**
   * M2: the watches to poll on one chain, only within each member's allowance: crew members (active or grace) up to
   * crewTier.wallets on every launch chain, everyone else freeTier.wallets on freeTier.chains. Watches beyond the
   * allowance (a paused pass) are left out, not deleted.
   * -> [{ watchId, memberId, chatId, address, chain, rules: { largeOutflowUsd } }]
   */
  function listActiveWatches(chainKey) {
    const key = chainKeyOf(chainKey);
    if (!key || !cfg.launchChains.includes(key)) return [];
    const rows = q('SELECT w.*, m.chat_id, m.state FROM watches w JOIN members m ON m.id = w.member_id WHERE w.member_id IN (SELECT member_id FROM watches WHERE chain = ?) ORDER BY w.member_id, w.created, w.id').all(key);
    const by = new Map();
    for (const r of rows) { if (!by.has(r.member_id)) by.set(r.member_id, { m: { state: r.state }, chatId: r.chat_id, list: [] }); by.get(r.member_id).list.push(toWatch(r)); }
    const out = [];
    for (const [memberId, g] of by) {
      for (const w of selectActive(g.list, allowanceOf(g.m))) if (w.chain === key) out.push({ watchId: w.watchId, memberId, chatId: Number(g.chatId), address: w.address, chain: w.chain, rules: { largeOutflowUsd: w.rules.largeOutflowUsd } });
    }
    return out;
  }
  function validRules(rules) {
    const r = rules == null ? {} : rules;
    if (typeof r !== 'object' || Array.isArray(r)) throw new CrewError('RULES', 'rules must be an object');
    for (const k of Object.keys(r)) if (k !== 'largeOutflowUsd') throw new CrewError('RULES', `unknown rule "${k}" (supported: largeOutflowUsd)`);
    const usd = r.largeOutflowUsd ?? cfg.watchDefaults.largeOutflowUsd;
    if (!(typeof usd === 'number' && Number.isFinite(usd) && usd > 0 && usd <= 1e12)) throw new CrewError('RULES', 'largeOutflowUsd must be a positive number of USD');
    return { largeOutflowUsd: usd };
  }
  const chainList = () => cfg.launchChains.map((k) => CHAINS[k].name).join(' and ');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  /**
   * M2 / bot: watch `address` on `chain` for a member. Enforces the allowance with clear errors (CrewError.code):
   * ADDRESS, CHAIN, DUPLICATE, LIMIT, NOT_FOUND, RULES. -> { watchId, address, chain, rules }
   */
  function addWatch(memberId, address, chain, rules) {
    const m = getMember(memberId);
    if (!m) throw new CrewError('NOT_FOUND', 'Unknown member.');
    if (!isAddr(address) || lc(address) === ZERO) throw new CrewError('ADDRESS', 'That is not a valid wallet address (0x followed by 40 hex characters).');
    const key = chainKeyOf(chain);
    if (!key || !cfg.launchChains.includes(key)) throw new CrewError('CHAIN', `Unsupported chain "${String(chain).slice(0, 30)}". Supported now: ${cfg.launchChains.join(', ')}.`);
    const r = validRules(rules);
    const a = lc(address);
    return tx(() => {
      const all = memberWatches(memberId);
      if (all.some((w) => w.address === a && w.chain === key)) throw new CrewError('DUPLICATE', 'You already watch this wallet on that chain.');
      const al = allowanceOf(m);
      const addrs = new Set([...all.map((w) => w.address), a]); const chains = new Set([...all.map((w) => w.chain), key]);
      if (addrs.size > al.wallets || chains.size > al.chains) {
        const free = `The free tier covers ${plural(cfg.freeTier.wallets, 'wallet')} on ${plural(cfg.freeTier.chains, 'chain')}`;
        const crew = `Crew Pass covers up to ${plural(cfg.crewTier.wallets, 'wallet')} on ${chainList()}`;
        if (al.tier === 'crew') throw new CrewError('LIMIT', `${crew}, and you reached that. Remove one with /unwatch <id> first.`);
        const kept = all.length ? ' Your existing watches are kept; any beyond the free tier are paused, not deleted.' : '';
        throw new CrewError('LIMIT', `${free}. ${crew} (/crew).${kept}`);
      }
      const info = q('INSERT INTO watches(member_id, address, chain, rules, created) VALUES (?, ?, ?, ?, ?)').run(memberId, a, key, JSON.stringify(r), now());
      audit('watch.add', memberId, `chain=${key}`);
      return { watchId: Number(info.lastInsertRowid), address: a, chain: key, rules: r };
    });
  }
  /** M2 / bot: stop a watch. Throws CrewError NOT_FOUND unless it belongs to the member. -> true */
  function removeWatch(memberId, watchId) {
    const id = Number(watchId);
    if (!Number.isSafeInteger(id) || id < 1) throw new CrewError('NOT_FOUND', 'No watch with that id. See /watches.');
    const n = tx(() => { q('DELETE FROM alerts WHERE watch_id IN (SELECT id FROM watches WHERE id = ? AND member_id = ?)').run(id, memberId); return q('DELETE FROM watches WHERE id = ? AND member_id = ?').run(id, memberId).changes; });
    if (!n) throw new CrewError('NOT_FOUND', 'No watch with that id. See /watches.');
    audit('watch.remove', memberId);
    return true;
  }
  /**
   * M2: remember an alert before sending it. false = duplicate (same watchId + txHash + logIndex + kind) or the watch
   * no longer exists: do not send. logIndex null (an alert with no log, e.g. native value) is stored as -1.
   * Alert text is kept at most 7 days (runRetention).
   */
  function recordAlert({ watchId, kind, chain, txHash, logIndex = null, summary = '' } = {}) {
    const id = Number(watchId);
    if (!Number.isSafeInteger(id) || id < 1) throw new CrewError('INPUT', 'recordAlert: watchId must be a positive integer');
    if (!KIND_RE.test(String(kind))) throw new CrewError('INPUT', 'recordAlert: kind must be 1-40 characters a-z 0-9 _ . -');
    if (!TX_RE.test(String(txHash))) throw new CrewError('INPUT', 'recordAlert: txHash must be 0x + 64 hex');
    const li = logIndex === null || logIndex === undefined ? -1 : Number(logIndex);
    if (!Number.isSafeInteger(li) || li < -1) throw new CrewError('INPUT', 'recordAlert: logIndex must be an integer >= 0 (or null)');
    const key = chainKeyOf(chain);
    if (!key) throw new CrewError('CHAIN', 'recordAlert: unknown chain');
    const text = String(summary ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, 2000);
    if (!q('SELECT 1 FROM watches WHERE id = ?').get(id)) return false;
    return q('INSERT OR IGNORE INTO alerts(watch_id, kind, chain, tx_hash, log_index, summary, created) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, String(kind), key, lc(txHash), li, text, now()).changes === 1;
  }
  /** M2: the Telegram chat to send a member's alerts to (number), or null. */
  const memberChat = (memberId) => { const r = q('SELECT chat_id FROM members WHERE id = ?').get(String(memberId)); return r ? Number(r.chat_id) : null; };

  /* ---------- erasure and retention ---------- */
  /** VACUUM rewrites the file without free pages; the checkpoint then moves everything out of the -wal file. */
  function scrub() {
    try { db.exec('VACUUM'); } catch { /* another connection holds a lock: secure_delete already zeroed the rows */ }
    return checkpoint();
  }
  /**
   * /delete: the member, linked wallets, watches, alerts, join codes, nonces and the member's audit rows, at once.
   * Leaves one audit row "member.delete" with no subject. -> true when anything was stored for this Telegram user.
   */
  function deleteMemberByTg(tgUserId) {
    const tg = String(tgUserId);
    const m = getMemberByTg(tg);
    const hadCodes = q('SELECT COUNT(*) AS n FROM codes WHERE tg_user_id = ?').get(tg).n > 0;
    if (!m && !hadCodes) return false;
    tx(() => {
      q('DELETE FROM nonces WHERE code_hash IN (SELECT code_hash FROM codes WHERE tg_user_id = ?)').run(tg);
      q('DELETE FROM codes WHERE tg_user_id = ?').run(tg);
      if (m) {
        q('DELETE FROM alerts WHERE watch_id IN (SELECT id FROM watches WHERE member_id = ?)').run(m.id);
        q('DELETE FROM watches WHERE member_id = ?').run(m.id);
        q('DELETE FROM wallets WHERE member_id = ?').run(m.id);
        q('DELETE FROM audit WHERE subject = ?').run(m.id);
        q('DELETE FROM members WHERE id = ?').run(m.id);
      }
      q('INSERT INTO audit(at, action, subject, detail) VALUES (?, ?, NULL, NULL)').run(now(), 'member.delete');
    });
    scrub();
    return true;
  }
  /** Hourly: expired codes and nonces, alert text older than 7 days, audit rows older than a year. Daily VACUUM. */
  function runRetention(t = now()) {
    const r = {
      codes: q('DELETE FROM codes WHERE expires_at < ? AND (used_at IS NULL OR used_at < ?)').run(t - RETENTION.codeKeepMs, t - RETENTION.codeKeepMs).changes,
      nonces: q('DELETE FROM nonces WHERE expires_at < ?').run(t - RETENTION.nonceKeepMs).changes,
      alerts: q('DELETE FROM alerts WHERE created < ?').run(t - RETENTION.alertDays * DAY).changes,
      audit: q('DELETE FROM audit WHERE at < ?').run(t - RETENTION.auditDays * DAY).changes,
    };
    const today = new Date(t).toISOString().slice(0, 10);
    if (file !== ':memory:' && meta.get('vacuum_day') !== today) { try { db.exec('VACUUM'); meta.set('vacuum_day', today); r.vacuum = true; } catch (e) { r.vacuum = `failed: ${e.message}`; } }
    r.walCheckpoint = checkpoint();
    return r;
  }
  /** Counts only, never ids: for the owner and for public live numbers later. */
  function stats() {
    const by = Object.fromEntries(PASS_STATES.map((s) => [s, 0]));
    for (const r of q('SELECT state, COUNT(*) AS n FROM members GROUP BY state').all()) by[r.state] = Number(r.n);
    return {
      members: Object.values(by).reduce((a, b) => a + b, 0), states: by, crew: by.active + by.grace,
      linkedWallets: Number(q('SELECT COUNT(*) AS n FROM wallets').get().n),
      watchedWallets: Number(q('SELECT COUNT(DISTINCT address) AS n FROM watches').get().n),
    };
  }

  return {
    db, file, meta, tx, checkpoint, scrub, close: () => db.close(),
    audit, auditList,
    getMember, getMemberByTg, ensureMember, setPass, membersForRecheck, isCrew,
    walletsOf, walletOwner, linkWallet, unlinkWallet,
    createCode, getCode, addNonce, getNonce, consumeNonce,
    allowanceOf, listWatches, listActiveWatches, addWatch, removeWatch, recordAlert, memberChat,
    deleteMemberByTg, runRetention, stats,
  };
}
