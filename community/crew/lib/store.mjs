// Leeway Crew Pass storage: one SQLite file (node:sqlite, built into Node >= 22.13; no native addon).
// Tables: members, wallets, wallet_moves, codes, nonces, watches, alerts, watch_state, holding_logs, holding_ranges,
// audit, meta; agent alerts (M4): alert_feeds, alert_outbox, alert_seen, alert_pay_codes; agent profiles (M5): profiles.
//
// Privacy by construction:
//   - a member is known by a random opaque id (members.id). Logs and the audit table only ever use that id: never the
//     Telegram id, never a wallet address;
//   - join codes are stored as SHA-256 hashes only, with the Telegram @username or first name the join page shows
//     (kept only with the code, deleted with it);
//   - the holding check's per-wallet Transfer-log cache (holding_logs) lives here too: wallets nobody links any more
//     are dropped from it at unlink, move and /delete;
//   - erasure is real: PRAGMA secure_delete=ON zeroes deleted records, and deleteMember() ends with VACUUM and a
//     wal_checkpoint(TRUNCATE), so a deleted member's Telegram id, wallets and watches are not left readable in free
//     pages or in the -wal file (the test suite byte-scans the files to prove it, like Leeway Ops);
//   - Wallet Watch keeps its poller state (balance snapshots, counterparty memory) in this file too (watchState), so
//     the same erasure covers it: an address nobody watches any more is pruned from it by /delete and /unwatch.
//
// Wallet Watch runs in the same process with this same store object (server.mjs) and uses listActiveWatches /
// recordAlert / memberChat / watchState / watchedAddresses / setBotBlocked; the contract is in community/crew/README.md.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CHAINS, CrewError, ZERO, chainKeyOf, isAddr, isOpen, lc } from './config.mjs';
import { HOLDING_SCHEMA, migrateHolding } from './holding.mjs';

export const DAY = 24 * 3600_000;
// Join codes and nonces: a code works for codeTtlMinutes (10), a nonce never outlives its code, and the hourly job
// deletes both codeKeepMs after they expired (or were used), so nothing of a join link is older than
// 10 + 45 + 60 minutes < 2 hours ("deleted within two hours" on privacy.html; checked by crew-claims).
export const RETENTION = Object.freeze({ alertDays: 7, auditDays: 365, codeKeepMs: 45 * 60_000, nonceKeepMs: 45 * 60_000 });
/** server.mjs runs runRetention() this often; alert text is cut early by this much so it never outlives alertDays. */
export const RETENTION_EVERY_MS = 3600_000;
export const PASS_STATES = Object.freeze(['none', 'pending', 'active', 'grace', 'paused']);
/** States in which crew perks are on (grace keeps them on until graceEnds, checked whenever perks are read). */
export const CREW_STATES = new Set(['active', 'grace']);
/** Watch ids are random (6 digits), so an id says nothing about how many watches exist. */
export const WATCH_ID_RANGE = Object.freeze([100_000, 1_000_000]);
const STMT_CACHE_MAX = 300;
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members(
  id TEXT PRIMARY KEY, tg_user_id TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL, created INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'none', state_since INTEGER, grace_ends INTEGER, held_since INTEGER,
  window_min TEXT, current TEXT, checked_at INTEGER, checked_block INTEGER, ever_active INTEGER NOT NULL DEFAULT 0,
  removal_pending INTEGER NOT NULL DEFAULT 0, bot_blocked_at INTEGER, eligible_since INTEGER);
CREATE TABLE IF NOT EXISTS wallets(
  address TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, linked_at INTEGER NOT NULL, via_username INTEGER);
CREATE INDEX IF NOT EXISTS wallets_member ON wallets(member_id);
CREATE TABLE IF NOT EXISTS wallet_moves(
  address TEXT PRIMARY KEY, from_member TEXT NOT NULL, to_member TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, requested_at INTEGER NOT NULL, effective_at INTEGER NOT NULL, via_username INTEGER);
CREATE INDEX IF NOT EXISTS wallet_moves_from ON wallet_moves(from_member);
CREATE INDEX IF NOT EXISTS wallet_moves_to ON wallet_moves(to_member);
CREATE TABLE IF NOT EXISTS codes(
  code_hash TEXT PRIMARY KEY, tg_user_id TEXT NOT NULL, chat_id TEXT NOT NULL, created INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0, nonces INTEGER NOT NULL DEFAULT 0, tg_label TEXT, frozen INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS codes_user ON codes(tg_user_id, created);
CREATE TABLE IF NOT EXISTS nonces(
  nonce TEXT PRIMARY KEY, code_hash TEXT NOT NULL, address TEXT, issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE INDEX IF NOT EXISTS nonces_code ON nonces(code_hash);
CREATE TABLE IF NOT EXISTS watches(
  id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  address TEXT NOT NULL, chain TEXT NOT NULL, rules TEXT NOT NULL, created INTEGER NOT NULL, paused TEXT, seq INTEGER,
  UNIQUE(member_id, address, chain));
CREATE INDEX IF NOT EXISTS watches_chain ON watches(chain);
CREATE TABLE IF NOT EXISTS alerts(
  id INTEGER PRIMARY KEY, watch_id INTEGER NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, chain TEXT NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, summary TEXT,
  created INTEGER NOT NULL, UNIQUE(watch_id, tx_hash, log_index, kind));
CREATE INDEX IF NOT EXISTS alerts_created ON alerts(created);
CREATE TABLE IF NOT EXISTS watch_state(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, subject TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS audit_subject ON audit(subject);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS alert_feeds(
  id TEXT PRIMARY KEY, member_id TEXT NOT NULL UNIQUE REFERENCES members(id) ON DELETE CASCADE,
  salt TEXT NOT NULL, created INTEGER NOT NULL, notice_at INTEGER);
CREATE TABLE IF NOT EXISTS alert_outbox(
  id INTEGER PRIMARY KEY, feed_id TEXT NOT NULL REFERENCES alert_feeds(id) ON DELETE CASCADE,
  html TEXT NOT NULL, received_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS alert_outbox_feed ON alert_outbox(feed_id);
CREATE TABLE IF NOT EXISTS alert_seen(h TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS alert_seen_at ON alert_seen(at);
CREATE TABLE IF NOT EXISTS alert_pay_codes(
  id INTEGER PRIMARY KEY, code INTEGER NOT NULL, tg_user_id TEXT NOT NULL, chat_id TEXT NOT NULL, plan TEXT NOT NULL,
  issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, claim_until INTEGER NOT NULL, used_tx TEXT);
CREATE INDEX IF NOT EXISTS alert_pay_codes_user ON alert_pay_codes(tg_user_id);
CREATE TABLE IF NOT EXISTS profiles(
  slug TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, name TEXT NOT NULL,
  fingerprint TEXT NOT NULL, statement TEXT NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL,
  submitted_at INTEGER NOT NULL, published_at INTEGER, updated_at INTEGER,
  pending_statement TEXT, pending_expires_at INTEGER, pending_at INTEGER, reviewed_at INTEGER);
CREATE INDEX IF NOT EXISTS profiles_member ON profiles(member_id);
CREATE TABLE IF NOT EXISTS profile_ids(
  slug TEXT NOT NULL REFERENCES profiles(slug) ON DELETE CASCADE, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(slug, id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS profile_submits(h TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS profile_submits_h ON profile_submits(h, at);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
BEGIN SELECT RAISE(ABORT, 'audit rows are never changed (rows are only added, and deleted by retention or /delete)'); END;
${HOLDING_SCHEMA}`;

const TG_ID = /^\d{1,20}$/;
const CHAT_ID = /^-?\d{1,20}$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
/** Wallet Watch native outflows have no log: their dedup key is native:<chain>:<fromBlock>-<toBlock>, logIndex 0. */
const NATIVE_TX_RE = /^native:([a-z0-9-]{1,32}):(\d{1,15})-(\d{1,15})$/;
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
const LANG_OK = new Set(['en', 'zh', 'ko']);
export function openStore(file, { cfg, now = Date.now } = {}) {
  if (!cfg) throw new Error('openStore: cfg is required');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // secure_delete is per connection: every connection that deletes must set it.
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;');
  db.exec(SCHEMA);
  const memberCols = new Set(db.prepare("SELECT name FROM pragma_table_info('members')").all().map((r) => r.name));
  if (!memberCols.has('removal_pending')) db.exec('ALTER TABLE members ADD COLUMN removal_pending INTEGER NOT NULL DEFAULT 0');
  if (!memberCols.has('bot_blocked_at')) db.exec('ALTER TABLE members ADD COLUMN bot_blocked_at INTEGER');
  if (!memberCols.has('eligible_since')) db.exec('ALTER TABLE members ADD COLUMN eligible_since INTEGER');
  // the member's language (en, zh or ko) from Telegram's language_code, for the notices and alerts that answer no message
  if (!memberCols.has('lang')) db.exec('ALTER TABLE members ADD COLUMN lang TEXT');
  const colsOf = (t) => new Set(db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all().map((r) => r.name));
  if (!colsOf('codes').has('tg_label')) db.exec('ALTER TABLE codes ADD COLUMN tg_label TEXT');
  if (!colsOf('codes').has('frozen')) db.exec('ALTER TABLE codes ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0');
  if (!colsOf('codes').has('lang')) db.exec('ALTER TABLE codes ADD COLUMN lang TEXT');
  for (const t of ['wallets', 'wallet_moves']) if (!colsOf(t).has('via_username')) db.exec(`ALTER TABLE ${t} ADD COLUMN via_username INTEGER`);
  if (!colsOf('watches').has('paused')) db.exec('ALTER TABLE watches ADD COLUMN paused TEXT');
  // watch ids are random now: "oldest first" follows seq (older rows, with sequential ids, keep their order)
  if (!colsOf('watches').has('seq')) db.exec('ALTER TABLE watches ADD COLUMN seq INTEGER; UPDATE watches SET seq = id;');
  const profileCols = new Set(db.prepare("SELECT name FROM pragma_table_info('profiles')").all().map((r) => r.name));
  if (!profileCols.has('reviewed_at')) db.exec('ALTER TABLE profiles ADD COLUMN reviewed_at INTEGER');
  // a payment code carries its quote (price in wei as text, period, max periods): a later price change or a plan taken
  // off sale never turns a burn made for the code into an underpayment or a refusal
  const payCols = colsOf('alert_pay_codes');
  if (!payCols.has('price_wei')) db.exec('ALTER TABLE alert_pay_codes ADD COLUMN price_wei TEXT');
  if (!payCols.has('period_days')) db.exec('ALTER TABLE alert_pay_codes ADD COLUMN period_days INTEGER');
  if (!payCols.has('max_periods')) db.exec('ALTER TABLE alert_pay_codes ADD COLUMN max_periods INTEGER');
  // the quote's MAC (keyed from CREW_LEDGER_KEY): an edited crew.db row cannot change what a burn buys (red team AP-2)
  if (!payCols.has('quote_mac')) db.exec('ALTER TABLE alert_pay_codes ADD COLUMN quote_mac TEXT');
  migrateHolding(db);
  if (file !== ':memory:') for (const f of [file, `${file}-wal`, `${file}-shm`]) try { fs.chmodSync(f, 0o600); } catch { /* not on this OS */ }
  // prepared statements are kept (a Mini App open runs about ten of them: preparing each one every time cost more than
  // running it). Bounded: SQL text with values built in (IN lists) cannot grow the cache past STMT_CACHE_MAX.
  const stmts = new Map();
  const q = (sql) => {
    let st = stmts.get(sql);
    if (!st) { if (stmts.size >= STMT_CACHE_MAX) stmts.clear(); st = db.prepare(sql); stmts.set(sql, st); }
    return st;
  };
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
    botBlockedAt: r.bot_blocked_at ?? null, eligibleSince: r.eligible_since ?? null, lang: LANG_OK.has(r.lang) ? r.lang : 'en',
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
  /** After a failed reconciliation: the member needs a fresh pair of consistent reads before activation. */
  const clearEligible = (memberId) => q('UPDATE members SET eligible_since = NULL WHERE id = ?').run(String(memberId)).changes > 0;
  /** p.removalSeen: how many wallet removals the caller's evaluation took into account (they are cleared; newer ones stay). */
  function setPass(memberId, p) {
    const cur = getMember(memberId); if (!cur) return false;
    const v = { ...cur, ...p };
    if (!PASS_STATES.includes(v.state)) throw new Error(`bad pass state ${v.state}`);
    q(`UPDATE members SET state = ?, state_since = ?, grace_ends = ?, held_since = ?, window_min = ?, current = ?, checked_at = ?, checked_block = ?, ever_active = ?, removal_pending = MAX(0, removal_pending - ?), eligible_since = ? WHERE id = ?`)
      .run(v.state, v.stateSince ?? null, v.graceEnds ?? null, v.heldSince ?? null, v.windowMin == null ? null : String(v.windowMin), v.current == null ? null : String(v.current), v.checkedAt ?? null, v.checkedBlock ?? null, v.everActive ? 1 : 0, Number(p.removalSeen || 0), v.eligibleSince ?? null, memberId);
    return true;
  }
  /** Members the hourly re-check looks at: anyone with a linked wallet or a pass state other than none. */
  const membersForRecheck = () => q("SELECT * FROM members WHERE state <> 'none' OR id IN (SELECT member_id FROM wallets) ORDER BY created, id").all().map(toMember);
  /**
   * Crew perks are on: Crew Pass is open (a threshold is set) and the pass is active, or in grace and graceEnds is
   * still ahead. Enforced here, where perks are read, so a grace period ends on time even while re-checks fail.
   */
  const crewState = (state, graceEnds, t = now()) => state === 'active' || (state === 'grace' && graceEnds !== null && graceEnds !== undefined && Number(graceEnds) > t);
  const isCrew = (m) => !!m && isOpen(cfg) && CREW_STATES.has(m.state) && crewState(m.state, m.graceEnds);
  /**
   * Members whose pass may change now without a new transfer: a countdown that has run out, or a grace period that has
   * ended. The due sweep (server.mjs, every minute) evaluates them, so activation does not wait for the hourly re-check.
   */
  const confirmMs = () => cfg.activationConfirmMs ?? 15 * 60_000;
  const dueMembers = (t = now()) => q(`SELECT id FROM members WHERE (state IN ('pending', 'paused') AND held_since IS NOT NULL AND held_since + ? <= ? AND (checked_at IS NULL OR checked_at < held_since + ?))
    OR (state = 'grace' AND grace_ends IS NOT NULL AND grace_ends <= ?)
    OR (state <> 'active' AND eligible_since IS NOT NULL AND eligible_since + ? <= ? AND (checked_at IS NULL OR checked_at < eligible_since + ?)) ORDER BY id`).all(cfg.windowMs, t, cfg.windowMs, t, confirmMs(), t, confirmMs()).map((r) => r.id);
  /**
   * Telegram answered 403 for this member (they blocked @LeewayProBot): their watches are paused (left out of
   * listActiveWatches, kept) until they message the bot again, which calls this with false. -> true when it changed.
   */
  function setBotBlocked(memberId, blocked) {
    const n = blocked
      ? q('UPDATE members SET bot_blocked_at = ? WHERE id = ? AND bot_blocked_at IS NULL').run(now(), String(memberId)).changes
      : q('UPDATE members SET bot_blocked_at = NULL WHERE id = ? AND bot_blocked_at IS NOT NULL').run(String(memberId)).changes;
    if (n) audit(blocked ? 'watch.pause_bot_blocked' : 'watch.resume_bot_unblocked', String(memberId));
    return n > 0;
  }
  /** The same, by the private chat id a 403 came back for. -> true when it changed. */
  const setBotBlockedByChat = (chatId, blocked) => {
    const r = q('SELECT id FROM members WHERE chat_id = ?').get(String(chatId));
    return r ? setBotBlocked(r.id, blocked) : false;
  };

  /* ---------- wallets (linked by signature, back the pass) ---------- */
  const walletsOf = (memberId) => q('SELECT address, kind, linked_at FROM wallets WHERE member_id = ? ORDER BY linked_at, address').all(memberId).map((r) => ({ address: r.address, kind: r.kind, linkedAt: r.linked_at }));
  const walletOwner = (address) => q('SELECT member_id FROM wallets WHERE address = ?').get(lc(address))?.member_id ?? null;
  /**
   * Links a wallet after a verified signature, in one transaction with the join code: the code is marked used and the
   * member is created if needed. One wallet backs one member. A wallet that already backs ANOTHER member does not move
   * at once: a move is recorded and takes effect after a notice period as long as the holding window (moveNoticeMs),
   * so the member it would leave is told and can keep it (/keep). Until then it counts for that member only.
   * -> { member, movedFrom: null, pendingMove: null | { from, effectiveAt }, already: boolean, keptFrom: memberId|null }
   */
  function linkWallet({ codeHash, tgUserId, chatId, address, kind, viaUsername = null }) {
    const via = viaUsername === null || viaUsername === undefined ? null : viaUsername ? 1 : 0;
    const a = lc(address);
    if (!isAddr(a) || a === ZERO) throw new CrewError('ADDRESS', 'bad wallet address');
    return tx(() => {
      const used = q('UPDATE codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND revoked = 0 AND frozen = 0').run(now(), codeHash).changes;
      if (!used) throw new CrewError('CODE', 'This join link was already used. Send /crew to the bot for a new one.');
      let m = ensureMember(tgUserId, chatId);
      // the language of the account that asked for the join link (its Telegram app's), so the first notices are in it
      const codeLang = q('SELECT lang FROM codes WHERE code_hash = ?').get(codeHash)?.lang;
      if (LANG_OK.has(codeLang) && setMemberLang(m.id, codeLang)) m = { ...m, lang: codeLang };
      const owner = walletOwner(a);
      const move = getMove(a);
      if (owner === m.id) {
        // the member who holds the wallet signed again: that keeps it, and cancels a pending move away
        let keptFrom = null;
        if (move) { q('DELETE FROM wallet_moves WHERE address = ?').run(a); keptFrom = move.toMember; audit('wallet.move_cancelled', m.id, 'kept with a fresh signature'); }
        q('UPDATE wallets SET via_username = ? WHERE address = ?').run(via, a);
        audit('wallet.relink', m.id, 'same member');
        return { member: m, movedFrom: null, pendingMove: null, already: true, keptFrom };
      }
      if (move && move.toMember === m.id) return { member: m, movedFrom: null, pendingMove: { from: move.fromMember, effectiveAt: move.effectiveAt }, already: true, keptFrom: null };
      const count = q('SELECT COUNT(*) AS n FROM wallets WHERE member_id = ?').get(m.id).n + q('SELECT COUNT(*) AS n FROM wallet_moves WHERE to_member = ?').get(m.id).n;
      if (count >= cfg.linkedWalletsMax) throw new CrewError('LIMIT', `You already linked ${cfg.linkedWalletsMax} wallets, the most one member can link. Unlink one first (/unlink 0x…).`);
      if (owner) {
        if (move) throw new CrewError('PENDING', 'This wallet is already moving to another Telegram account. Try again after that move is done or cancelled.');
        const effectiveAt = now() + moveNoticeMs();
        q('INSERT INTO wallet_moves(address, from_member, to_member, kind, requested_at, effective_at, via_username) VALUES (?, ?, ?, ?, ?, ?, ?)').run(a, owner, m.id, kind, now(), effectiveAt, via);
        audit('wallet.move_requested', m.id, `kind=${kind}`);
        audit('wallet.move_notice', owner, 'another account signed for a wallet of this member');
        return { member: m, movedFrom: null, pendingMove: { from: owner, effectiveAt, signToKeep: walletVia(a) === 0 }, already: false, keptFrom: null };
      }
      q('INSERT INTO wallets(address, member_id, kind, linked_at, via_username) VALUES (?, ?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET member_id = excluded.member_id, kind = excluded.kind, linked_at = excluded.linked_at, via_username = excluded.via_username').run(a, m.id, kind, now(), via);
      if (move) q('DELETE FROM wallet_moves WHERE address = ?').run(a); // a stale move record of a wallet nobody holds
      audit('wallet.link', m.id, `kind=${kind}`);
      return { member: m, movedFrom: null, pendingMove: null, already: false, keptFrom: null };
    });
  }
  /* ---------- wallet moves: a wallet that backs one member, signed for by another account ---------- */
  const moveNoticeMs = () => cfg.moveNoticeMs ?? cfg.windowMs;
  const toMove = (r) => (r ? { address: r.address, fromMember: r.from_member, toMember: r.to_member, kind: r.kind, requestedAt: r.requested_at, effectiveAt: r.effective_at, viaUsername: r.via_username ?? null } : null);
  /** 1: linked through a join code of an account with a @username; 0: one without (first name only); null: older row. */
  const walletVia = (address) => { const r = q('SELECT via_username FROM wallets WHERE address = ?').get(lc(address)); return r ? (r.via_username ?? null) : null; };
  const getMove = (address) => toMove(q('SELECT * FROM wallet_moves WHERE address = ?').get(lc(address)));
  const movesFrom = (memberId) => q('SELECT * FROM wallet_moves WHERE from_member = ? ORDER BY effective_at').all(String(memberId)).map(toMove);
  const movesTo = (memberId) => q('SELECT * FROM wallet_moves WHERE to_member = ? ORDER BY effective_at').all(String(memberId)).map(toMove);
  /**
   * /keep: the member a wallet would leave cancels the move. -> the move (its toMember is told) or null. A wallet that
   * was linked through the join link of an account without a @username (whose join page could only show a first name,
   * red team AO P2-3) is not kept with /keep: only a fresh signature from the wallet keeps it (the holder signs in with
   * it again through /crew), so the move goes ahead otherwise. -> { refused: 'sign_to_keep', move } then.
   */
  function cancelMove(memberId, address) {
    const mv = getMove(address);
    if (!mv || mv.fromMember !== String(memberId)) return null;
    if (walletVia(mv.address) === 0) return { refused: 'sign_to_keep', move: mv };
    q('DELETE FROM wallet_moves WHERE address = ?').run(mv.address);
    audit('wallet.move_cancelled', String(memberId), 'kept with /keep');
    return mv;
  }
  /** Carries out one move (inside a transaction). -> { address, from, to } or null when it no longer applies. */
  function applyMove(mv) {
    q('DELETE FROM wallet_moves WHERE address = ?').run(mv.address);
    const owner = walletOwner(mv.address);
    if (owner && owner !== mv.fromMember) return null; // the wallet went elsewhere meanwhile
    if (!q('SELECT 1 FROM members WHERE id = ?').get(mv.toMember)) return null;
    if (q('SELECT COUNT(*) AS n FROM wallets WHERE member_id = ?').get(mv.toMember).n >= cfg.linkedWalletsMax) return null;
    q('INSERT INTO wallets(address, member_id, kind, linked_at, via_username) VALUES (?, ?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET member_id = excluded.member_id, kind = excluded.kind, linked_at = excluded.linked_at, via_username = excluded.via_username').run(mv.address, mv.toMember, mv.kind, now(), mv.viaUsername ?? null);
    audit('wallet.link', mv.toMember, `kind=${mv.kind} moved`);
    // Persisted, so the member it left pauses at once (no grace: they had the whole notice period) even after a restart.
    if (owner) { q('UPDATE members SET removal_pending = removal_pending + 1 WHERE id = ?').run(owner); audit('wallet.moved_away', owner, 'moved after the notice period'); }
    return { address: mv.address, from: owner || null, to: mv.toMember };
  }
  /** Moves whose notice period is over, or whose wallet its holder gave up meanwhile. -> [{ address, from, to }] */
  function processDueMoves(t = now()) {
    const due = q('SELECT * FROM wallet_moves WHERE effective_at <= ? OR address NOT IN (SELECT address FROM wallets) ORDER BY effective_at').all(t).map(toMove);
    const done = [];
    for (const mv of due) { const r = tx(() => applyMove(mv)); if (r) done.push(r); }
    if (due.length) pruneHolding();
    return done;
  }
  /** -> true when the wallet was linked to this member. A pending move of it to another account then applies at once. */
  function unlinkWallet(memberId, address) {
    const n = tx(() => {
      const k = q('DELETE FROM wallets WHERE member_id = ? AND address = ?').run(memberId, lc(address)).changes;
      if (k) { q('UPDATE members SET removal_pending = removal_pending + 1 WHERE id = ?').run(memberId); audit('wallet.unlink', memberId); }
      return k;
    });
    if (n) pruneHolding();
    return n > 0;
  }
  /** The holding cache keeps only wallets someone links (or is about to). -> wallets dropped */
  function pruneHolding() {
    const keep = 'SELECT address FROM wallets UNION SELECT address FROM wallet_moves';
    const n = q(`DELETE FROM holding_ranges WHERE wallet NOT IN (${keep})`).run().changes;
    q(`DELETE FROM holding_logs WHERE wallet NOT IN (${keep})`).run();
    return n;
  }
  /** Every wallet the hourly re-check reads in one batch (linked, or about to move in), lowercase. */
  const allLinkedWallets = () => q('SELECT address FROM wallets UNION SELECT address FROM wallet_moves ORDER BY 1').all().map((r) => r.address);

  /* ---------- join codes and sign-in nonces ---------- */
  /** Stores a new single-use join code (its hash only) for this Telegram user. Earlier unused codes of the user are revoked. */
  function createCode(tgUserId, chatId, codeHash, label = null, lang = null) {
    const tg = String(tgUserId);
    if (!TG_ID.test(tg)) throw new CrewError('INPUT', 'bad Telegram id');
    const t = now();
    const recent = q('SELECT COUNT(*) AS n FROM codes WHERE tg_user_id = ? AND created > ?').get(tg, t - 3600_000).n;
    if (recent >= cfg.maxCodesPerHour) throw new CrewError('LIMIT', `You asked for ${cfg.maxCodesPerHour} join links in the last hour. Please try again later.`, { key: 'err.codesPerHour', params: { max: String(cfg.maxCodesPerHour) } });
    return tx(() => {
      q('UPDATE codes SET revoked = 1 WHERE tg_user_id = ? AND used_at IS NULL AND revoked = 0').run(tg);
      q('INSERT INTO codes(code_hash, tg_user_id, chat_id, created, expires_at, tg_label, lang) VALUES (?, ?, ?, ?, ?, ?, ?)').run(String(codeHash), tg, String(chatId ?? tg), t, t + cfg.codeTtlMs, label === null || label === undefined ? null : String(label).slice(0, 80), LANG_OK.has(lang) && lang !== 'en' ? lang : null);
      return { expiresAt: t + cfg.codeTtlMs };
    });
  }
  /**
   * In the crew: a member who linked a wallet, has one moving in, or holds a pass state. A member row made only for a
   * burn-paid agent alerts period does not count (it never opens Crew Pass before its launch).
   */
  const CREW_TG_SQL = "SELECT m.tg_user_id FROM members m WHERE m.state <> 'none' OR EXISTS (SELECT 1 FROM wallets w WHERE w.member_id = m.id) OR EXISTS (SELECT 1 FROM wallet_moves v WHERE v.to_member = m.id)";
  const isCrewMemberTg = (tgUserId) => !!q(`SELECT 1 FROM (${CREW_TG_SQL}) WHERE tg_user_id = ?`).get(String(tgUserId));
  /**
   * The launch switch went (back) to false (red team AO P3-1): unused join codes of accounts that are not members are
   * frozen, except the owner's (soft launch). A frozen code never links (linkWallet and the linker refuse it) and the
   * join page reports it as no longer valid. -> codes frozen
   */
  function revokeOpenCodes({ exceptTg = '' } = {}) {
    const n = q(`UPDATE codes SET frozen = 1 WHERE used_at IS NULL AND revoked = 0 AND frozen = 0 AND tg_user_id <> ? AND tg_user_id NOT IN (${CREW_TG_SQL})`).run(String(exceptTg || '')).changes;
    if (n) audit('codes.frozen_unlaunched', null, `count=${n}`);
    return n;
  }
  const getCode = (codeHash) => {
    const r = q('SELECT * FROM codes WHERE code_hash = ?').get(codeHash);
    return r ? { codeHash: r.code_hash, tgUserId: r.tg_user_id, chatId: r.chat_id, created: r.created, expiresAt: r.expires_at, usedAt: r.used_at, revoked: !!r.revoked, frozen: !!r.frozen, nonces: r.nonces, label: r.tg_label ?? null } : null;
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
  /** A failed or refused sign-in: the nonce row stops naming the wallet that was tried. */
  const forgetNonceAddress = (nonce) => q('UPDATE nonces SET address = NULL WHERE nonce = ?').run(String(nonce)).changes === 1;

  /* ---------- Wallet Watch: watches, allowance, alerts (the M2 interface) ---------- */
  /**
   * Crew tier while the pass gives perks; otherwise the free tier, which (once Crew Pass is open) needs at least one
   * linked wallet (owner decision: a Telegram account alone does not get Wallet Watch). linked: the member's linked
   * wallet count when the caller already has it.
   */
  const allowanceOf = (m, linked = null) => {
    if (isCrew(m)) return { tier: 'crew', wallets: cfg.crewTier.wallets, chains: cfg.launchChains.length };
    const n = linked ?? (m ? Number(q('SELECT COUNT(*) AS n FROM wallets WHERE member_id = ?').get(m.id).n) : 0);
    if (isOpen(cfg) && n === 0) return { tier: 'free', wallets: 0, chains: 0, needsWallet: true };
    return { tier: 'free', wallets: cfg.freeTier.wallets, chains: cfg.freeTier.chains };
  };
  const toWatch = (r) => ({ watchId: Number(r.id), memberId: r.member_id, address: r.address, chain: r.chain, rules: JSON.parse(r.rules), created: r.created, paused: r.paused ?? null });
  /** The watches the allowance covers, oldest first: the rest stay stored but are not watched (never deleted). */
  function selectActive(watches, allowance) {
    const addrs = new Set(); const chains = new Set(); const out = [];
    for (const w of watches) {
      if (!cfg.launchChains.includes(w.chain) || w.paused) continue;
      const na = addrs.size + (addrs.has(w.address) ? 0 : 1);
      const nc = chains.size + (chains.has(w.chain) ? 0 : 1);
      if (na > allowance.wallets || nc > allowance.chains) continue;
      addrs.add(w.address); chains.add(w.chain); out.push(w);
    }
    return out;
  }
  const memberWatches = (memberId) => q('SELECT * FROM watches WHERE member_id = ? ORDER BY created, seq, id').all(memberId).map(toWatch);
  /**
   * Every watch of a member, each with active: true|false and pausedBy: null | 'busy' (the address had too many events
   * to watch) | 'wallet' (free tier without a linked wallet) | 'tier' (beyond the current allowance, kept for later)
   * | 'blocked' (Telegram said the member blocked the bot).
   */
  function listWatches(memberId) {
    const m = getMember(memberId); if (!m) return [];
    const all = memberWatches(memberId);
    const al = allowanceOf(m);
    const on = new Set(selectActive(all, al).map((w) => w.watchId));
    return all.map((w) => {
      const pausedBy = w.paused ? 'busy' : !on.has(w.watchId) ? (al.needsWallet ? 'wallet' : 'tier') : m.botBlockedAt ? 'blocked' : null;
      return { ...w, active: pausedBy === null, pausedBy };
    });
  }
  /**
   * Wallet Watch: the watches to poll on one chain, only within each member's allowance: crew members (active or
   * grace) up to crewTier.wallets on every launch chain, everyone else freeTier.wallets on freeTier.chains. Watches
   * beyond the allowance (a paused pass) and watches of members who blocked the bot are left out, not deleted.
   * -> [{ watchId, memberId, chatId, address, chain, rules: { largeOutflowUsd }, lang }] (lang: the member's language)
   */
  function listActiveWatches(chainKey) {
    const key = chainKeyOf(chainKey);
    if (!key || !cfg.launchChains.includes(key)) return [];
    const rows = q(`SELECT w.*, m.chat_id, m.state, m.grace_ends, m.lang, (SELECT COUNT(*) FROM wallets x WHERE x.member_id = m.id) AS linked FROM watches w JOIN members m ON m.id = w.member_id
      WHERE m.bot_blocked_at IS NULL AND w.member_id IN (SELECT member_id FROM watches WHERE chain = ?) ORDER BY w.member_id, w.created, w.seq, w.id`).all(key);
    const by = new Map();
    for (const r of rows) { if (!by.has(r.member_id)) by.set(r.member_id, { m: { id: r.member_id, state: r.state, graceEnds: r.grace_ends }, linked: Number(r.linked), chatId: r.chat_id, lang: r.lang, list: [] }); by.get(r.member_id).list.push(toWatch(r)); }
    const out = [];
    for (const [memberId, g] of by) {
      for (const w of selectActive(g.list, allowanceOf(g.m, g.linked))) if (w.chain === key) out.push({ watchId: w.watchId, memberId, chatId: Number(g.chatId), address: w.address, chain: w.chain, rules: { largeOutflowUsd: w.rules.largeOutflowUsd }, lang: LANG_OK.has(g.lang) ? g.lang : 'en' });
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
    if (!isAddr(address) || lc(address) === ZERO) throw new CrewError('ADDRESS', 'That is not a valid wallet address (0x followed by 40 hex characters).', { key: 'err.watchAddress' });
    const key = chainKeyOf(chain);
    if (!key || !cfg.launchChains.includes(key)) throw new CrewError('CHAIN', `Unsupported chain "${String(chain).slice(0, 30)}". Supported now: ${cfg.launchChains.join(', ')}.`, { key: 'err.watchChain', params: { chain: String(chain).slice(0, 30), chains: cfg.launchChains.join(', ') } });
    const r = validRules(rules);
    const a = lc(address);
    return tx(() => {
      const all = memberWatches(memberId);
      if (all.some((w) => w.address === a && w.chain === key)) throw new CrewError('DUPLICATE', 'You already watch this wallet on that chain.', { key: 'err.watchDuplicate' });
      const al = allowanceOf(m);
      if (al.needsWallet) throw new CrewError('WALLET', 'Not added. Wallet Watch needs one linked wallet first: send /crew and sign in with any wallet you own (no tokens needed for the free tier).', { key: 'cw.watch.needsWallet' });
      const addrs = new Set([...all.map((w) => w.address), a]); const chains = new Set([...all.map((w) => w.chain), key]);
      if (addrs.size > al.wallets || chains.size > al.chains) {
        if (al.tier === 'crew') throw new CrewError('LIMIT', `Not added. Crew Pass covers up to ${plural(cfg.crewTier.wallets, 'wallet')} on ${chainList()}, and you reached that. /unwatch <id> to swap.`, { key: 'err.watchCrewLimit', params: { wallets: (t) => t.n(cfg.crewTier.wallets, 'wallet'), chains: (t) => t.list(cfg.launchChains.map((k) => CHAINS[k].name)) } });
        throw new CrewError('LIMIT', `Not added. Free tier: ${plural(cfg.freeTier.wallets, 'wallet')} on ${plural(cfg.freeTier.chains, 'chain')}. /unwatch <id> to swap, or /crew.`, { key: 'err.watchFreeLimit', params: { wallets: (t) => t.n(cfg.freeTier.wallets, 'wallet'), chains: (t) => t.n(cfg.freeTier.chains, 'chain') } });
      }
      let id = null;
      for (let i = 0; i < 50 && id === null; i++) { const c = randomInt(WATCH_ID_RANGE[0], WATCH_ID_RANGE[1]); if (!q('SELECT 1 FROM watches WHERE id = ?').get(c)) id = c; }
      if (id === null) throw new CrewError('LIMIT', 'Could not add the watch right now. Please try again.', { key: 'err.watchBusy' });
      q('INSERT INTO watches(id, member_id, address, chain, rules, created, seq) VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM watches))').run(id, memberId, a, key, JSON.stringify(r), now());
      audit('watch.add', memberId, `chain=${key}`);
      return { watchId: id, address: a, chain: key, rules: r };
    });
  }
  /**
   * /threshold: the large-outflow alert threshold (USD) of one watch (watchId) or of all the member's watches (null).
   * -> number of watches changed. Throws CrewError RULES / NOT_FOUND.
   */
  function setOutflowThreshold(memberId, watchId, usd) {
    const r = validRules({ largeOutflowUsd: usd });
    const rows = memberWatches(memberId).filter((w) => watchId === null || w.watchId === Number(watchId));
    if (!rows.length) throw new CrewError('NOT_FOUND', watchId === null ? 'You watch no wallets yet. /watch 0x… first.' : 'No watch with that id. See /watches.', { key: watchId === null ? 'err.noWatches' : 'err.noWatchId' });
    tx(() => { for (const w of rows) q('UPDATE watches SET rules = ? WHERE id = ?').run(JSON.stringify({ ...w.rules, largeOutflowUsd: r.largeOutflowUsd }), w.watchId); });
    audit('watch.rules', memberId, `count=${rows.length}`);
    return rows.length;
  }
  /**
   * Wallet Watch: a watch whose address has far too many events (an exchange or router address) is paused, kept, and
   * stays paused until the member adds it again. -> { memberId, chatId, address, chain } when it changed, else null.
   */
  function pauseBusyWatch(watchId) {
    const r = q('SELECT w.member_id, w.address, w.chain, m.chat_id FROM watches w JOIN members m ON m.id = w.member_id WHERE w.id = ? AND w.paused IS NULL').get(Number(watchId));
    if (!r) return null;
    q("UPDATE watches SET paused = 'busy' WHERE id = ?").run(Number(watchId));
    audit('watch.pause_busy', r.member_id);
    return { memberId: r.member_id, chatId: Number(r.chat_id), address: r.address, chain: r.chain };
  }
  /**
   * Bot: stop a watch. Throws CrewError NOT_FOUND unless it belongs to the member. Its alerts go with it, and so does
   * Wallet Watch's state for the address when nobody else watches it. -> true
   */
  function removeWatch(memberId, watchId) {
    const id = Number(watchId);
    if (!Number.isSafeInteger(id) || id < 1) throw new CrewError('NOT_FOUND', 'No watch with that id. See /watches.', { key: 'err.noWatchId' });
    const gone = tx(() => {
      const w = q('SELECT address, chain FROM watches WHERE id = ? AND member_id = ?').get(id, memberId);
      if (!w) return null;
      q('DELETE FROM alerts WHERE watch_id = ?').run(id);
      q('DELETE FROM watches WHERE id = ?').run(id);
      pruneWatchState();
      return w;
    });
    if (!gone) throw new CrewError('NOT_FOUND', 'No watch with that id. See /watches.', { key: 'err.noWatchId' });
    audit('watch.remove', memberId);
    return true;
  }
  /**
   * Wallet Watch: remember an alert before sending it. false = duplicate (same watchId + txHash + logIndex + kind) or
   * the watch no longer exists: do not send. logIndex null is stored as -1. A native outflow has no transaction hash:
   * its key is "native:<chain>:<fromBlock>-<toBlock>" (the poll window of the balance drop) with logIndex 0.
   * Alert text is kept at most RETENTION.alertDays days (runRetention).
   */
  function recordAlert({ watchId, kind, chain, txHash, logIndex = null, summary = '' } = {}) {
    const id = Number(watchId);
    if (!Number.isSafeInteger(id) || id < 1) throw new CrewError('INPUT', 'recordAlert: watchId must be a positive integer');
    if (!KIND_RE.test(String(kind))) throw new CrewError('INPUT', 'recordAlert: kind must be 1-40 characters a-z 0-9 _ . -');
    const key = chainKeyOf(chain);
    if (!key) throw new CrewError('CHAIN', 'recordAlert: unknown chain');
    const li = logIndex === null || logIndex === undefined ? -1 : Number(logIndex);
    if (!Number.isSafeInteger(li) || li < -1) throw new CrewError('INPUT', 'recordAlert: logIndex must be an integer >= 0 (or null)');
    const native = NATIVE_TX_RE.exec(String(txHash));
    if (native) {
      if (String(kind) !== 'native_outflow') throw new CrewError('INPUT', 'recordAlert: a native:* key is only for kind native_outflow');
      if (native[1] !== key) throw new CrewError('INPUT', 'recordAlert: a native outflow key must name the same chain');
      if (!(Number(native[2]) < Number(native[3]))) throw new CrewError('INPUT', 'recordAlert: a native outflow key needs fromBlock < toBlock');
      if (li !== 0) throw new CrewError('INPUT', 'recordAlert: a native outflow uses logIndex 0');
    } else if (!TX_RE.test(String(txHash))) throw new CrewError('INPUT', 'recordAlert: txHash must be 0x + 64 hex, or native:<chain>:<fromBlock>-<toBlock>');
    const text = String(summary ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, 2000);
    if (!q('SELECT 1 FROM watches WHERE id = ?').get(id)) return false;
    return q('INSERT OR IGNORE INTO alerts(watch_id, kind, chain, tx_hash, log_index, summary, created) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, String(kind), key, lc(txHash), li, text, now()).changes === 1;
  }
  /** Wallet Watch: the Telegram chat to send a member's alerts to (number), or null. */
  const memberChat = (memberId) => { const r = q('SELECT chat_id FROM members WHERE id = ?').get(String(memberId)); return r ? Number(r.chat_id) : null; };
  /** The member's language for notices and alerts: 'en' (also unknown members), 'zh' or 'ko'. */
  const memberLang = (memberId) => { const r = q('SELECT lang FROM members WHERE id = ?').get(String(memberId)); return LANG_OK.has(r?.lang) ? r.lang : 'en'; };
  /**
   * Keeps the language of an existing member in step with their Telegram app (language_code of their last message).
   * Never makes a member row. English is stored as NULL. -> true when it changed.
   */
  function setMemberLang(memberId, lang) {
    const v = LANG_OK.has(lang) && lang !== 'en' ? lang : null;
    const r = q('SELECT lang FROM members WHERE id = ?').get(String(memberId));
    if (!r || (r.lang ?? null) === v) return false;
    q('UPDATE members SET lang = ? WHERE id = ?').run(v, String(memberId));
    return true;
  }

  /* ---------- Wallet Watch poller state, in this same file ---------- */
  /** Every address someone watches (any member, any chain, active or not), lowercase. */
  const watchedAddresses = () => new Set(q('SELECT DISTINCT address FROM watches').all().map((r) => r.address));
  const readState = (k) => { const r = q('SELECT v FROM watch_state WHERE k = ?').get(k); if (!r) return null; try { return JSON.parse(r.v); } catch { return null; } };
  const writeState = (k, v) => q('INSERT INTO watch_state(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
  const STATE_KEY = /^[a-z0-9-]{1,32}$/;
  /** The state.mjs interface (loadChain, saveChain, loadMemory, saveMemory), for createWatchEngine({ stateStore }). */
  const watchState = {
    loadChain: (key) => { if (!STATE_KEY.test(key)) throw new Error('bad chain key'); return readState(`chain:${key}`); },
    saveChain: (key, s) => { if (!STATE_KEY.test(key)) throw new Error('bad chain key'); writeState(`chain:${key}`, s); },
    loadMemory: () => readState('memory'),
    saveMemory: (m) => writeState('memory', m),
  };
  /** Drops balance snapshots and counterparty memory of addresses nobody watches any more. -> entries removed */
  function pruneWatchState() {
    const keep = watchedAddresses();
    let removed = 0;
    for (const { k } of q('SELECT k FROM watch_state').all()) {
      const v = readState(k);
      const map = k === 'memory' ? v?.byAddress : v?.balances;
      if (!map || typeof map !== 'object') continue;
      const before = Object.keys(map).length;
      for (const a of Object.keys(map)) if (!keep.has(a)) delete map[a];
      if (Object.keys(map).length !== before) { removed += before - Object.keys(map).length; writeState(k, v); }
    }
    return removed;
  }

  /* ---------- agent alerts (M4): feeds, outbox, replay hashes, burn payment codes (lib/alerts.mjs) ---------- */
  // A feed is a random id plus a random salt; its webhook secret is derived from the service's master key and never
  // stored. The outbox holds alert text until Telegram accepts it (then it is deleted), never longer than alertDays.
  // alert_seen keeps SHA-256 hashes of accepted bodies (feed id + body: no text) to refuse replays.
  const toFeed = (r) => (r ? { id: r.id, memberId: r.member_id, salt: r.salt, created: r.created, noticeAt: r.notice_at ?? null } : null);
  const getFeed = (id) => toFeed(q('SELECT * FROM alert_feeds WHERE id = ?').get(String(id)));
  const feedOfMember = (memberId) => toFeed(q('SELECT * FROM alert_feeds WHERE member_id = ?').get(String(memberId)));
  /** One feed per member: a new one replaces (revokes) the old one and drops its queued text. -> { replaced } */
  function setFeed(memberId, id, salt) {
    return tx(() => {
      const old = feedOfMember(memberId);
      if (old) { q('DELETE FROM alert_outbox WHERE feed_id = ?').run(old.id); q('DELETE FROM alert_feeds WHERE id = ?').run(old.id); }
      q('INSERT INTO alert_feeds(id, member_id, salt, created) VALUES (?, ?, ?, ?)').run(String(id), String(memberId), String(salt), now());
      audit(old ? 'alerts.feed_replaced' : 'alerts.feed_created', String(memberId));
      return { replaced: !!old };
    });
  }
  /** Deletes the member's feed and any alert text still queued for it. -> true when there was one */
  function deleteFeed(memberId) {
    const f = feedOfMember(memberId); if (!f) return false;
    tx(() => { q('DELETE FROM alert_outbox WHERE feed_id = ?').run(f.id); q('DELETE FROM alert_feeds WHERE id = ?').run(f.id); });
    audit('alerts.feed_revoked', String(memberId));
    return true;
  }
  const setFeedNotice = (id, t) => q('UPDATE alert_feeds SET notice_at = ? WHERE id = ?').run(t, String(id)).changes > 0;
  /**
   * Accepts one checked alert, atomically: 'duplicate' when the hash was seen (replay), 'full' when the feed already
   * has `cap` undelivered messages, otherwise 'queued' (hash remembered, text queued).
   */
  function queueAlert({ feedId, html, h, cap }) {
    return tx(() => {
      if (q('SELECT 1 FROM alert_seen WHERE h = ?').get(h)) return 'duplicate';
      if (Number(q('SELECT COUNT(*) AS n FROM alert_outbox WHERE feed_id = ?').get(String(feedId)).n) >= cap) return 'full';
      q('INSERT INTO alert_seen(h, at) VALUES (?, ?)').run(h, now());
      q('INSERT INTO alert_outbox(feed_id, html, received_at) VALUES (?, ?, ?)').run(String(feedId), String(html), now());
      return 'queued';
    });
  }
  const outboxItems = () => q('SELECT o.id, o.feed_id, o.html, o.received_at, o.attempts, f.member_id FROM alert_outbox o JOIN alert_feeds f ON f.id = o.feed_id ORDER BY o.id').all()
    .map((r) => ({ id: Number(r.id), feedId: r.feed_id, memberId: r.member_id, html: r.html, receivedAt: r.received_at, attempts: Number(r.attempts) }));
  const dropOutbox = (id) => q('DELETE FROM alert_outbox WHERE id = ?').run(Number(id)).changes > 0;
  const dropOutboxOfFeed = (feedId) => q('DELETE FROM alert_outbox WHERE feed_id = ?').run(String(feedId)).changes;
  const bumpOutbox = (id) => q('UPDATE alert_outbox SET attempts = attempts + 1 WHERE id = ?').run(Number(id));
  const queuedFor = (memberId) => Number(q('SELECT COUNT(*) AS n FROM alert_outbox WHERE feed_id IN (SELECT id FROM alert_feeds WHERE member_id = ?)').get(String(memberId)).n);
  /** Alert text older than textMs and replay hashes older than seenMs. -> { text, seen } */
  const pruneAlerts = (t, { textMs = RETENTION.alertDays * DAY, seenMs = RETENTION.alertDays * DAY } = {}) => ({
    text: q('DELETE FROM alert_outbox WHERE received_at <= ?').run(t - textMs).changes,
    seen: q('DELETE FROM alert_seen WHERE at <= ?').run(t - seenMs).changes,
  });
  const toPayCode = (r) => ({ id: Number(r.id), code: Number(r.code), tgUserId: r.tg_user_id, chatId: r.chat_id, plan: r.plan, issuedAt: r.issued_at, expiresAt: r.expires_at, claimUntil: r.claim_until, usedTx: r.used_tx ?? null, priceWei: r.price_wei ?? null, periodDays: r.period_days ?? null, maxPeriods: r.max_periods ?? null, quoteMac: r.quote_mac ?? null });
  const payCodesOf = (tgUserId) => q('SELECT * FROM alert_pay_codes WHERE tg_user_id = ? ORDER BY id').all(String(tgUserId)).map(toPayCode);
  /** Codes that can still be claimed (unused, claim window open): no two of them may carry the same digits. */
  const claimablePayCodes = (t = now()) => q('SELECT * FROM alert_pay_codes WHERE used_tx IS NULL AND claim_until >= ?').all(t).map(toPayCode);
  /**
   * Digits that may not be handed out now: every code whose claim window is open, used or not. A used code stays
   * reserved, so a second burn carrying it (a repeat, a wallet retry) can never be claimed by someone given the same
   * digits later.
   */
  const reservedPayCodes = (t = now()) => new Set(q('SELECT code FROM alert_pay_codes WHERE claim_until >= ?').all(t).map((r) => Number(r.code)));
  function addPayCode(c) {
    const info = q('INSERT INTO alert_pay_codes(code, tg_user_id, chat_id, plan, issued_at, expires_at, claim_until, price_wei, period_days, max_periods, quote_mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(Number(c.code), String(c.tgUserId), String(c.chatId), String(c.plan), c.issuedAt, c.expiresAt, c.claimUntil, c.priceWei == null ? null : String(c.priceWei), c.periodDays ?? null, c.maxPeriods ?? null, c.quoteMac ?? null);
    return { ...c, id: Number(info.lastInsertRowid), usedTx: null, priceWei: c.priceWei == null ? null : String(c.priceWei), periodDays: c.periodDays ?? null, maxPeriods: c.maxPeriods ?? null, quoteMac: c.quoteMac ?? null };
  }
  const usePayCode = (id, txHash) => q('UPDATE alert_pay_codes SET used_tx = ? WHERE id = ? AND used_tx IS NULL').run(lc(txHash), Number(id)).changes === 1;

  /* ---------- agent profiles (M5): Leeway Verified statements, moderation, published pages (lib/profiles.mjs) ---------- */
  // status 'pending' = waiting for the owner's first approval (nothing published); 'published' = live at
  // leeway.icu/agent/<slug>. A published profile can carry a pending_statement: an update waiting for the owner.
  const toProfile = (r) => (r ? {
    slug: r.slug, memberId: r.member_id, name: r.name, fingerprint: r.fingerprint, statement: r.statement, expiresAt: r.expires_at,
    status: r.status, submittedAt: r.submitted_at, publishedAt: r.published_at ?? null, updatedAt: r.updated_at ?? null,
    pendingStatement: r.pending_statement ?? null, pendingExpiresAt: r.pending_expires_at ?? null, pendingAt: r.pending_at ?? null,
    reviewedAt: r.reviewed_at ?? null,
  } : null);
  const getProfile = (slug) => toProfile(q('SELECT * FROM profiles WHERE slug = ?').get(String(slug)));
  const profilesOf = (memberId) => q('SELECT * FROM profiles WHERE member_id = ? ORDER BY submitted_at, slug').all(String(memberId)).map(toProfile);
  const allProfiles = () => q('SELECT * FROM profiles ORDER BY submitted_at, slug').all().map(toProfile);
  /** New profile, waiting for moderation. Enforces the per-member maximum and a free slug, in one transaction. */
  function insertProfile({ slug, memberId, name, fingerprint, statement, expiresAt, max }) {
    return tx(() => {
      if (q('SELECT 1 FROM profiles WHERE slug = ?').get(String(slug))) throw new CrewError('DUPLICATE', 'That name is taken. Pick another one.', { key: 'err.profileTaken' });
      if (Number(q('SELECT COUNT(*) AS n FROM profiles WHERE member_id = ?').get(String(memberId)).n) >= max) throw new CrewError('LIMIT', `A member can have at most ${max} agent profiles (pending ones count). Delete one first: /profile delete <name>.`);
      q("INSERT INTO profiles(slug, member_id, name, fingerprint, statement, expires_at, status, submitted_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)").run(String(slug), String(memberId), String(name), String(fingerprint), String(statement), expiresAt, now());
      audit('profile.submit', String(memberId));
      return getProfile(slug);
    });
  }
  /** Owner approval of a new profile (status -> published) or of a pending update (pending_statement -> statement). */
  function approveProfile(slug, { expect = null } = {}) {
    return tx(() => {
      const p = getProfile(slug); if (!p) return null;
      // bound to the exact statement the owner reviewed: refused when it changed meanwhile (red team AO P2-4)
      if (expect !== null && (p.status === 'pending' ? p.statement : p.pendingStatement) !== expect) return null;
      const t = now();
      if (p.status === 'pending') q("UPDATE profiles SET status = 'published', published_at = ?, updated_at = ?, reviewed_at = ? WHERE slug = ?").run(t, t, t, p.slug);
      else if (p.pendingStatement) q('UPDATE profiles SET statement = pending_statement, expires_at = pending_expires_at, pending_statement = NULL, pending_expires_at = NULL, pending_at = NULL, updated_at = ?, reviewed_at = ? WHERE slug = ?').run(t, t, p.slug);
      else return null;
      audit('profile.approve', p.memberId);
      return getProfile(slug);
    });
  }
  /** A renewed statement: goes live at once (auto) or waits for the owner (pending update). */
  function updateProfileStatement(slug, { statement, expiresAt, pending }) {
    const t = now();
    const n = pending
      ? q('UPDATE profiles SET pending_statement = ?, pending_expires_at = ?, pending_at = ? WHERE slug = ?').run(String(statement), expiresAt, t, String(slug)).changes
      : q("UPDATE profiles SET statement = ?, expires_at = ?, updated_at = ?, pending_statement = NULL, pending_expires_at = NULL, pending_at = NULL, submitted_at = CASE WHEN status = 'pending' THEN ? ELSE submitted_at END WHERE slug = ?").run(String(statement), expiresAt, t, t, String(slug)).changes;
    if (n) audit(pending ? 'profile.update_pending' : 'profile.update', getProfile(slug)?.memberId ?? null);
    return n > 0;
  }
  /** Statement ids a profile has carried (submitted, replaced, updated): a reused id is refused (red team AO P2-4). */
  const noteProfileId = (slug, id) => q('INSERT OR IGNORE INTO profile_ids(slug, id, at) VALUES (?, ?, ?)').run(String(slug), String(id), now()).changes > 0;
  const profileIdSeen = (slug, id) => !!q('SELECT 1 FROM profile_ids WHERE slug = ? AND id = ?').get(String(slug), String(id));
  const dropPendingUpdate = (slug) => q('UPDATE profiles SET pending_statement = NULL, pending_expires_at = NULL, pending_at = NULL WHERE slug = ?').run(String(slug)).changes > 0;
  /**
   * Daily limit on profile submissions, kept here so a restart does not reset it. h is a one-way hash of the Telegram
   * id (never the id itself); rows go after windowMs. -> true when a slot was taken, false when the limit is reached
   */
  function takeSubmitSlot(h, max, windowMs) {
    return tx(() => {
      const t = now();
      q('DELETE FROM profile_submits WHERE at <= ?').run(t - windowMs);
      if (Number(q('SELECT COUNT(*) AS n FROM profile_submits WHERE h = ?').get(String(h)).n) >= max) return false;
      q('INSERT INTO profile_submits(h, at) VALUES (?, ?)').run(String(h), t);
      return true;
    });
  }
  function deleteProfile(slug, action = 'profile.delete') {
    const p = getProfile(slug); if (!p) return false;
    q('DELETE FROM profile_ids WHERE slug = ?').run(p.slug);
    q('DELETE FROM profiles WHERE slug = ?').run(p.slug);
    audit(action, p.memberId);
    return true;
  }

  /* ---------- erasure and retention ---------- */
  /**
   * VACUUM rewrites the file without free pages; the checkpoint then moves everything out of the -wal file.
   * -> { vacuum: true | 'failed: …', busy, log }: a failed VACUUM is reported (secure_delete already zeroed the rows).
   */
  function scrub() {
    let vacuum = true;
    try { db.exec('VACUUM'); } catch (e) { vacuum = `failed: ${String(e.message).slice(0, 120)}`; }
    return { vacuum, ...checkpoint() };
  }
  /**
   * /delete: the member, linked wallets, watches, alerts, join codes, nonces, the agent alert feed with its queued
   * text, open burn payment codes, agent profiles (the caller removes their published files first), the member's audit
   * rows and Wallet Watch state for addresses nobody else watches, at once. Leaves one audit row "member.delete" with
   * no subject. Not touched: the burn payment record (lib/alerts-billing.mjs), kept as the record of a payment. A wallet
   * another account asked to move in goes to that account now (the member it would leave is gone); moves into this
   * member are dropped. -> false when nothing was stored for this Telegram user, else { moved: [{address, to}], scrub }.
   */
  function deleteMemberByTg(tgUserId) {
    const tg = String(tgUserId);
    const m = getMemberByTg(tg);
    const hadCodes = q('SELECT COUNT(*) AS n FROM codes WHERE tg_user_id = ?').get(tg).n > 0 || q("SELECT COUNT(*) AS n FROM alert_pay_codes WHERE tg_user_id = ?").get(tg).n > 0;
    if (!m && !hadCodes) return false;
    const moved = [];
    tx(() => {
      q('DELETE FROM nonces WHERE code_hash IN (SELECT code_hash FROM codes WHERE tg_user_id = ?)').run(tg);
      q('DELETE FROM codes WHERE tg_user_id = ?').run(tg);
      // payment codes: the Telegram id and chat go now, but the row (code digits and claim window only) stays until its
      // claim window ends, so its digits are never handed to someone else while a burn carrying them can be claimed
      // (red team AP-5). The retention job deletes it then.
      q("UPDATE alert_pay_codes SET tg_user_id = '', chat_id = '' WHERE tg_user_id = ?").run(tg);
      if (m) {
        for (const mv of movesFrom(m.id)) { const r = applyMove(mv); if (r) moved.push({ address: r.address, to: r.to }); }
        q('DELETE FROM wallet_moves WHERE from_member = ? OR to_member = ?').run(m.id, m.id);
        q('DELETE FROM alert_outbox WHERE feed_id IN (SELECT id FROM alert_feeds WHERE member_id = ?)').run(m.id);
        q('DELETE FROM alert_feeds WHERE member_id = ?').run(m.id);
        q('DELETE FROM profiles WHERE member_id = ?').run(m.id);
        q('DELETE FROM alerts WHERE watch_id IN (SELECT id FROM watches WHERE member_id = ?)').run(m.id);
        q('DELETE FROM watches WHERE member_id = ?').run(m.id);
        q('DELETE FROM wallets WHERE member_id = ?').run(m.id);
        q('DELETE FROM audit WHERE subject = ?').run(m.id);
        q('DELETE FROM members WHERE id = ?').run(m.id);
        pruneWatchState();
        pruneHolding();
      }
      q('INSERT INTO audit(at, action, subject, detail) VALUES (?, ?, NULL, NULL)').run(now(), 'member.delete');
    });
    return { moved, scrub: scrub() };
  }
  /**
   * Every RETENTION_EVERY_MS (hourly): expired codes and nonces, audit rows older than a year, and alert text that
   * would pass RETENTION.alertDays (7 days) before the next run, so no alert text is ever older than 7 days.
   * Daily VACUUM.
   */
  function runRetention(t = now()) {
    const r = {
      codes: q('DELETE FROM codes WHERE expires_at < ? AND (used_at IS NULL OR used_at < ?)').run(t - RETENTION.codeKeepMs, t - RETENTION.codeKeepMs).changes,
      nonces: q('DELETE FROM nonces WHERE expires_at < ? OR code_hash NOT IN (SELECT code_hash FROM codes)').run(t - RETENTION.nonceKeepMs).changes,
      alerts: q('DELETE FROM alerts WHERE created <= ?').run(t - RETENTION.alertDays * DAY + RETENTION_EVERY_MS).changes,
      audit: q('DELETE FROM audit WHERE at < ?').run(t - RETENTION.auditDays * DAY).changes,
      payCodes: q('DELETE FROM alert_pay_codes WHERE claim_until < ?').run(t).changes,
      profileSubmits: q('DELETE FROM profile_submits WHERE at <= ?').run(t - DAY).changes,
    };
    // agent alert text: cut early like Wallet Watch alerts, so it never passes alertDays; replay hashes (no text) are
    // kept the full alertDays, the longest freshness window a body can have (lib/alerts.mjs)
    const a = pruneAlerts(t, { textMs: RETENTION.alertDays * DAY - RETENTION_EVERY_MS, seenMs: RETENTION.alertDays * DAY });
    r.agentAlertText = a.text; r.agentAlertHashes = a.seen;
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
      botBlocked: Number(q('SELECT COUNT(*) AS n FROM members WHERE bot_blocked_at IS NOT NULL').get().n),
      pendingMoves: Number(q('SELECT COUNT(*) AS n FROM wallet_moves').get().n),
      busyWatches: Number(q('SELECT COUNT(*) AS n FROM watches WHERE paused IS NOT NULL').get().n),
      holdingLogs: Number(q('SELECT COUNT(*) AS n FROM holding_logs').get().n),
      alertFeeds: Number(q('SELECT COUNT(*) AS n FROM alert_feeds').get().n),
      alertsQueued: Number(q('SELECT COUNT(*) AS n FROM alert_outbox').get().n),
      profilesPublished: Number(q("SELECT COUNT(*) AS n FROM profiles WHERE status = 'published'").get().n),
      profilesPending: Number(q("SELECT COUNT(*) AS n FROM profiles WHERE status = 'pending' OR pending_statement IS NOT NULL").get().n),
    };
  }

  return {
    db, file, meta, tx, checkpoint, scrub, close: () => db.close(),
    audit, auditList,
    getMember, getMemberByTg, ensureMember, setPass, clearEligible, membersForRecheck, isCrew, dueMembers, setBotBlocked, setBotBlockedByChat,
    walletsOf, walletOwner, linkWallet, unlinkWallet, allLinkedWallets, pruneHolding,
    getMove, movesFrom, movesTo, cancelMove, processDueMoves,
    createCode, revokeOpenCodes, isCrewMemberTg, walletVia, getCode, addNonce, getNonce, consumeNonce, forgetNonceAddress,
    allowanceOf, listWatches, listActiveWatches, addWatch, removeWatch, setOutflowThreshold, pauseBusyWatch, recordAlert, memberChat, memberLang, setMemberLang,
    watchState, watchedAddresses, pruneWatchState,
    getFeed, feedOfMember, setFeed, deleteFeed, setFeedNotice, queueAlert, outboxItems, dropOutbox, dropOutboxOfFeed, bumpOutbox, queuedFor, pruneAlerts,
    payCodesOf, claimablePayCodes, reservedPayCodes, addPayCode, usePayCode,
    getProfile, profilesOf, allProfiles, insertProfile, approveProfile, updateProfileStatement, dropPendingUpdate, noteProfileId, profileIdSeen, deleteProfile, takeSubmitSlot,
    deleteMemberByTg, runRetention, stats,
  };
}
