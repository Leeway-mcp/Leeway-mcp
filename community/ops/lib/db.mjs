// Leeway Ops storage: one SQLite file (node:sqlite, built into Node >= 22.13; no native addon, no npm dependency).
// Why SQLite and not append-only JSONL: the dashboard needs grouped counts (top pages, referrers, countries,
// distinct visitors per day), filtered ticket lists and ranged lookups by IP prefix, and retention must delete rows
// (raw events after 90 days, full ticket IPs after 14 days). JSONL would mean rewriting files to delete and scanning
// everything to count. The audit log stays append-only inside SQLite: a trigger refuses UPDATE on it.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DAY = 24 * 3600_000;
export const RETENTION = Object.freeze({
  rawEventsDays: 90, // then only the daily aggregates remain
  ticketFullIpDays: 14, // full IP on a ticket, for abuse handling only; the /24 or /48 prefix stays
  spamTicketDays: 30, // spam tickets are deleted
  closedTicketContactDays: 180, // contact erased this long after a ticket is resolved/wontfix (unless credited)
  closedTicketDays: 730, // closed tickets deleted after two years
  auditDays: 365,
  loginFailDays: 1,
});
export const KINDS = ['bug', 'review', 'error', 'question', 'security'];
export const STATUSES = ['new', 'triaged', 'in-progress', 'resolved', 'wontfix'];
export const DIMS = ['total', 'path', 'ref', 'campaign', 'country', 'asn_class', 'lang', 'bot'];
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, day TEXT NOT NULL, path TEXT NOT NULL, ref TEXT,
  utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, lang TEXT, screen TEXT,
  country TEXT, asn INTEGER, asn_class TEXT, visitor TEXT NOT NULL, bot INTEGER NOT NULL DEFAULT 0, bot_reason TEXT,
  ip_prefix TEXT);
CREATE INDEX IF NOT EXISTS events_day ON events(day);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS events_prefix ON events(ip_prefix, ts);
CREATE TABLE IF NOT EXISTS daily(day TEXT NOT NULL, dim TEXT NOT NULL, key TEXT NOT NULL, pageviews INTEGER NOT NULL, visitors INTEGER NOT NULL, PRIMARY KEY(day, dim, key)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS aggregated_days(day TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tickets(
  id TEXT PRIMARY KEY, created INTEGER NOT NULL, updated INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new',
  message TEXT NOT NULL, page TEXT, rating INTEGER, contact TEXT, client_ts INTEGER, restricted INTEGER NOT NULL DEFAULT 0,
  spam INTEGER NOT NULL DEFAULT 0, suspect TEXT, ip_full TEXT, ip_full_expires INTEGER, ip_prefix TEXT,
  credit_optin INTEGER NOT NULL DEFAULT 0, credit_name TEXT, closed_at INTEGER);
CREATE INDEX IF NOT EXISTS tickets_created ON tickets(created);
CREATE INDEX IF NOT EXISTS tickets_prefix ON tickets(ip_prefix, created);
CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, ticket_id TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS notes_ticket ON notes(ticket_id);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, target TEXT, detail TEXT, ip_prefix TEXT);
CREATE TRIGGER IF NOT EXISTS audit_append_only BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TABLE IF NOT EXISTS sessions(id_hash TEXT PRIMARY KEY, created INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires INTEGER NOT NULL, csrf TEXT NOT NULL, ip_prefix TEXT);
CREATE TABLE IF NOT EXISTS login_fail(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, ip_prefix TEXT);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;');
  db.exec(SCHEMA);
  if (file !== ':memory:') for (const f of [file, `${file}-wal`, `${file}-shm`]) try { fs.chmodSync(f, 0o600); } catch {}
  return createStore(db);
}

function createStore(db) {
  const q = (sql) => db.prepare(sql);
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const meta = {
    get: (k) => q('SELECT v FROM meta WHERE k = ?').get(k)?.v ?? null,
    set: (k, v) => q('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(k, String(v)),
  };

  /* ---------- events ---------- */
  const insEvent = q(`INSERT INTO events(ts, day, path, ref, utm_source, utm_medium, utm_campaign, lang, screen, country, asn, asn_class, visitor, bot, bot_reason, ip_prefix)
    VALUES (:ts, :day, :path, :ref, :utm_source, :utm_medium, :utm_campaign, :lang, :screen, :country, :asn, :asn_class, :visitor, :bot, :bot_reason, :ip_prefix)`);
  function addEvent(e) {
    const row = { ts: e.ts, day: dayOf(e.ts), path: e.path, ref: e.ref ?? null, utm_source: e.utm_source ?? null, utm_medium: e.utm_medium ?? null, utm_campaign: e.utm_campaign ?? null, lang: e.lang ?? null, screen: e.screen ?? null, country: e.country ?? null, asn: e.asn ?? null, asn_class: e.asn_class ?? null, visitor: e.visitor, bot: e.bot ? 1 : 0, bot_reason: e.bot_reason ?? null, ip_prefix: e.ip_prefix ?? null };
    insEvent.run(row);
  }

  /** Daily rows for one day computed from raw events: [{dim, key, pageviews, visitors}]. Humans only except dim "bot". */
  function rollupFromRaw(day, sinceTs = null) {
    const w = sinceTs === null ? 'day = :day' : 'ts >= :since';
    const p = sinceTs === null ? { day } : { since: sinceTs };
    const g = (dim, keyExpr, extra = '') => q(`SELECT '${dim}' AS dim, ${keyExpr} AS key, COUNT(*) AS pageviews, COUNT(DISTINCT visitor) AS visitors FROM events WHERE ${w} AND bot = 0 ${extra} GROUP BY 1, 2`).all(p);
    return [
      ...g('total', "''"),
      ...g('path', 'path'),
      ...g('ref', 'ref', 'AND ref IS NOT NULL'),
      ...g('campaign', "COALESCE(utm_source, '-') || ' / ' || COALESCE(utm_medium, '-') || ' / ' || COALESCE(utm_campaign, '-')", 'AND (utm_source IS NOT NULL OR utm_medium IS NOT NULL OR utm_campaign IS NOT NULL)'),
      ...g('country', "COALESCE(country, '??')"),
      ...g('asn_class', "COALESCE(asn_class, 'unknown')"),
      ...g('lang', "COALESCE(lang, '??')"),
      ...q(`SELECT 'bot' AS dim, COALESCE(bot_reason, 'other') AS key, COUNT(*) AS pageviews, COUNT(DISTINCT visitor) AS visitors FROM events WHERE ${w} AND bot = 1 GROUP BY 1, 2`).all(p),
    ].map((r) => ({ dim: r.dim, key: String(r.key), pageviews: Number(r.pageviews), visitors: Number(r.visitors) }));
  }

  /** Roll every completed UTC day that has raw events and no aggregate yet into `daily`. Idempotent. */
  function aggregateCompletedDays(now) {
    const today = dayOf(now);
    const days = q('SELECT DISTINCT day FROM events WHERE day < ? AND day NOT IN (SELECT day FROM aggregated_days) ORDER BY day').all(today).map((r) => r.day);
    const ins = q('INSERT OR REPLACE INTO daily VALUES (?, ?, ?, ?, ?)');
    for (const day of days) tx(() => {
      q('DELETE FROM daily WHERE day = ?').run(day);
      for (const r of rollupFromRaw(day)) ins.run(day, r.dim, r.key, r.pageviews, r.visitors);
      q('INSERT OR REPLACE INTO aggregated_days VALUES (?, ?)').run(day, now);
    });
    return days;
  }

  /** Per-day series for [fromDay, today]: aggregates for completed days, raw for today (and any day not yet rolled up). */
  function series(fromDay, now) {
    const today = dayOf(now);
    const agg = new Map(q("SELECT day, dim, key, pageviews, visitors FROM daily WHERE day >= ? AND dim IN ('total', 'bot')").all(fromDay).reduce((m, r) => {
      const o = m.get(r.day) || { day: r.day, pageviews: 0, visitors: 0, bots: 0 };
      if (r.dim === 'total') { o.pageviews = Number(r.pageviews); o.visitors = Number(r.visitors); } else o.bots += Number(r.pageviews);
      return m.set(r.day, o);
    }, new Map()));
    const rolled = new Set(q('SELECT day FROM aggregated_days WHERE day >= ?').all(fromDay).map((r) => r.day));
    for (const { day } of q('SELECT DISTINCT day FROM events WHERE day >= ?').all(fromDay)) {
      if (rolled.has(day) && day !== today) continue;
      const rows = rollupFromRaw(day);
      const t = rows.find((r) => r.dim === 'total');
      agg.set(day, { day, pageviews: t?.pageviews || 0, visitors: t?.visitors || 0, bots: rows.filter((r) => r.dim === 'bot').reduce((s, r) => s + r.pageviews, 0) });
    }
    const out = [];
    for (let t = Date.parse(fromDay + 'T00:00:00Z'); dayOf(t) <= today; t += DAY) out.push(agg.get(dayOf(t)) || { day: dayOf(t), pageviews: 0, visitors: 0, bots: 0 });
    return out;
  }

  /** Top keys of one dimension over [fromDay, today], by pageviews. visitors = sum of daily distinct visitors. */
  function top(dim, fromDay, now, limit = 20) {
    const today = dayOf(now);
    const m = new Map();
    const add = (k, pv, v) => { const o = m.get(k) || { key: k, pageviews: 0, visitors: 0 }; o.pageviews += pv; o.visitors += v; m.set(k, o); };
    for (const r of q('SELECT key, SUM(pageviews) AS pv, SUM(visitors) AS v FROM daily WHERE dim = ? AND day >= ? AND day < ? GROUP BY key').all(dim, fromDay, today)) add(r.key, Number(r.pv), Number(r.v));
    const rolled = new Set(q('SELECT day FROM aggregated_days WHERE day >= ?').all(fromDay).map((r) => r.day));
    for (const { day } of q('SELECT DISTINCT day FROM events WHERE day >= ?').all(fromDay)) {
      if (rolled.has(day) && day !== today) continue;
      for (const r of rollupFromRaw(day)) if (r.dim === dim) add(r.key, r.pageviews, r.visitors);
    }
    return [...m.values()].sort((a, b) => b.pageviews - a.pageviews || a.key.localeCompare(b.key)).slice(0, limit);
  }

  function live(now, minutes = 30) {
    const since = now - minutes * 60_000;
    const t = q('SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor) AS v FROM events WHERE ts >= ? AND bot = 0').get(since);
    // minutes ago (0 = the current minute); bins run oldest -> newest. CAST: node:sqlite binds JS numbers as REAL.
    const perMin = q('SELECT CAST((? - ts) / 60000 AS INTEGER) AS ago, COUNT(*) AS pv FROM events WHERE ts >= ? AND bot = 0 GROUP BY 1').all(now, since);
    const bins = Array(minutes).fill(0); for (const r of perMin) { const i = minutes - 1 - Math.min(Math.max(Number(r.ago), 0), minutes - 1); bins[i] += Number(r.pv); }
    return {
      pageviews: Number(t.pv), visitors: Number(t.v), perMinute: bins,
      bots: Number(q('SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND bot = 1').get(since).n),
      pages: q('SELECT path AS key, COUNT(*) AS pageviews, COUNT(DISTINCT visitor) AS visitors FROM events WHERE ts >= ? AND bot = 0 GROUP BY path ORDER BY pageviews DESC LIMIT 10').all(since).map((r) => ({ key: r.key, pageviews: Number(r.pageviews), visitors: Number(r.visitors) })),
    };
  }

  const eventsByPrefix = (prefix, limit = 30) => q('SELECT ts, path, ref, country, asn, asn_class, bot, bot_reason FROM events WHERE ip_prefix = ? ORDER BY ts DESC LIMIT ?').all(prefix, limit);
  const eventCountByPrefix = (prefix) => Number(q('SELECT COUNT(*) AS n FROM events WHERE ip_prefix = ?').get(prefix).n);

  /* ---------- tickets ---------- */
  const ticketExists = (id) => !!q('SELECT 1 AS x FROM tickets WHERE id = ?').get(id);
  function addTicket(t) {
    q(`INSERT INTO tickets(id, created, updated, kind, status, message, page, rating, contact, client_ts, restricted, suspect, ip_full, ip_full_expires, ip_prefix)
       VALUES (:id, :created, :created, :kind, 'new', :message, :page, :rating, :contact, :client_ts, :restricted, :suspect, :ip_full, :ip_full_expires, :ip_prefix)`).run({
      id: t.id, created: t.created, kind: t.kind, message: t.message, page: t.page ?? null, rating: t.rating ?? null, contact: t.contact ?? null,
      client_ts: t.client_ts ?? null, restricted: t.restricted ? 1 : 0, suspect: t.suspect ?? null, ip_full: t.ip_full ?? null, ip_full_expires: t.ip_full ? t.created + RETENTION.ticketFullIpDays * DAY : null, ip_prefix: t.ip_prefix ?? null,
    });
  }
  const countTicketsSince = (since, prefix = null) => Number((prefix === null
    ? q('SELECT COUNT(*) AS n FROM tickets WHERE created >= ?').get(since)
    : q('SELECT COUNT(*) AS n FROM tickets WHERE created >= ? AND ip_prefix = ?').get(since, prefix)).n);
  /** Creation time of the (n+1)-th oldest ticket since `since` (optionally from one prefix), or null. */
  const nthTicketSince = (since, n, prefix = null) => {
    const r = prefix === null
      ? q('SELECT created FROM tickets WHERE created >= ? ORDER BY created, id LIMIT 1 OFFSET ?').get(since, n)
      : q('SELECT created FROM tickets WHERE created >= ? AND ip_prefix = ? ORDER BY created, id LIMIT 1 OFFSET ?').get(since, prefix, n);
    return r ? Number(r.created) : null;
  };

  function listTickets(f = {}) {
    const w = []; const p = {};
    if (f.kind && KINDS.includes(f.kind)) { w.push('kind = :kind'); p.kind = f.kind; }
    if (f.status && STATUSES.includes(f.status)) { w.push('status = :status'); p.status = f.status; }
    if (f.contact === 'yes') w.push("contact IS NOT NULL AND contact <> ''");
    if (f.contact === 'no') w.push("(contact IS NULL OR contact = '')");
    w.push(f.spam ? 'spam = 1' : 'spam = 0');
    p.limit = Math.min(Math.max(Number(f.limit) || 200, 1), 500);
    return q(`SELECT id, created, updated, kind, status, substr(message, 1, 160) AS excerpt, page, rating, (contact IS NOT NULL AND contact <> '') AS has_contact, restricted, spam, suspect
      FROM tickets WHERE ${w.join(' AND ')} ORDER BY created DESC LIMIT :limit`).all(p);
  }
  const ticketCounts = () => q("SELECT status, COUNT(*) AS n FROM tickets WHERE spam = 0 GROUP BY status").all().reduce((o, r) => ({ ...o, [r.status]: Number(r.n) }), {});
  const getTicket = (id) => q('SELECT * FROM tickets WHERE id = ?').get(id) || null;
  const notesFor = (id) => q('SELECT at, body FROM notes WHERE ticket_id = ? ORDER BY at, id').all(id);
  function setStatus(id, status, now) {
    if (!STATUSES.includes(status)) throw new Error('bad status');
    const closed = status === 'resolved' || status === 'wontfix';
    return q('UPDATE tickets SET status = ?, updated = ?, closed_at = CASE WHEN ? THEN COALESCE(closed_at, ?) ELSE NULL END WHERE id = ?').run(status, now, closed ? 1 : 0, now, id).changes > 0;
  }
  const setSpam = (id, spam, now) => q('UPDATE tickets SET spam = ?, updated = ? WHERE id = ?').run(spam ? 1 : 0, now, id).changes > 0;
  const setCredit = (id, optin, name, now) => q('UPDATE tickets SET credit_optin = ?, credit_name = ?, updated = ? WHERE id = ?').run(optin ? 1 : 0, optin ? name : null, now, id).changes > 0;
  function addNote(id, body, now) { q('INSERT INTO notes(ticket_id, at, body) VALUES (?, ?, ?)').run(id, now, body); q('UPDATE tickets SET updated = ? WHERE id = ?').run(now, id); }
  const ticketsByPrefix = (prefix, limit = 30) => q('SELECT id, created, kind, status, spam, restricted FROM tickets WHERE ip_prefix = ? ORDER BY created DESC LIMIT ?').all(prefix, limit);
  /** Opt-in contributors: reporters with a contact whose tickets were resolved as valid (not spam, not wontfix). */
  const contributors = () => q(`SELECT credit_name AS name, COUNT(*) AS resolved, MAX(closed_at) AS last, GROUP_CONCAT(DISTINCT kind) AS kinds
    FROM tickets WHERE credit_optin = 1 AND credit_name IS NOT NULL AND status = 'resolved' AND spam = 0 AND contact IS NOT NULL AND contact <> ''
    GROUP BY lower(credit_name) ORDER BY resolved DESC, last ASC`).all();

  /* ---------- audit, sessions, login throttling ---------- */
  const audit = (at, action, target = null, detail = null, ipPrefix = null) => q('INSERT INTO audit(at, action, target, detail, ip_prefix) VALUES (?, ?, ?, ?, ?)').run(at, action, target, detail === null ? null : String(detail).slice(0, 500), ipPrefix);
  const auditList = (limit = 200) => q('SELECT at, action, target, detail, ip_prefix FROM audit ORDER BY id DESC LIMIT ?').all(limit);
  const sessions = {
    create: (s) => q('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(s.idHash, s.created, s.created, s.expires, s.csrf, s.ipPrefix ?? null),
    get: (idHash) => q('SELECT * FROM sessions WHERE id_hash = ?').get(idHash) || null,
    touch: (idHash, at) => q('UPDATE sessions SET last_seen = ? WHERE id_hash = ?').run(at, idHash),
    delete: (idHash) => q('DELETE FROM sessions WHERE id_hash = ?').run(idHash),
    deleteAll: () => q('DELETE FROM sessions').run(),
  };
  const loginFail = {
    add: (at, ipPrefix) => q('INSERT INTO login_fail(at, ip_prefix) VALUES (?, ?)').run(at, ipPrefix),
    count: (since, ipPrefix = null) => Number((ipPrefix === null ? q('SELECT COUNT(*) AS n FROM login_fail WHERE at >= ?').get(since) : q('SELECT COUNT(*) AS n FROM login_fail WHERE at >= ? AND ip_prefix = ?').get(since, ipPrefix)).n),
    clear: (ipPrefix) => q('DELETE FROM login_fail WHERE ip_prefix = ?').run(ipPrefix),
  };

  /* ---------- retention ---------- */
  /** Aggregate completed days, then delete what the retention policy says. Returns counts (for the log and tests). */
  function runRetention(now) {
    const aggregated = aggregateCompletedDays(now);
    const r = { aggregated: aggregated.length };
    r.rawEvents = q('DELETE FROM events WHERE ts < ? AND day IN (SELECT day FROM aggregated_days)').run(now - RETENTION.rawEventsDays * DAY).changes;
    r.ticketIps = q('UPDATE tickets SET ip_full = NULL, ip_full_expires = NULL WHERE ip_full IS NOT NULL AND (ip_full_expires <= ? OR created <= ?)').run(now, now - RETENTION.ticketFullIpDays * DAY).changes;
    r.spamTickets = q('DELETE FROM tickets WHERE spam = 1 AND updated < ?').run(now - RETENTION.spamTicketDays * DAY).changes;
    r.contacts = q("UPDATE tickets SET contact = NULL WHERE contact IS NOT NULL AND closed_at IS NOT NULL AND closed_at < ? AND credit_optin = 0").run(now - RETENTION.closedTicketContactDays * DAY).changes;
    const old = q('SELECT id FROM tickets WHERE closed_at IS NOT NULL AND closed_at < ?').all(now - RETENTION.closedTicketDays * DAY).map((x) => x.id);
    for (const id of old) { q('DELETE FROM notes WHERE ticket_id = ?').run(id); q('DELETE FROM tickets WHERE id = ?').run(id); }
    r.closedTickets = old.length;
    q('DELETE FROM notes WHERE ticket_id NOT IN (SELECT id FROM tickets)').run();
    r.audit = q('DELETE FROM audit WHERE at < ?').run(now - RETENTION.auditDays * DAY).changes;
    r.loginFail = q('DELETE FROM login_fail WHERE at < ?').run(now - RETENTION.loginFailDays * DAY).changes;
    r.sessions = q('DELETE FROM sessions WHERE expires < ?').run(now).changes;
    return r;
  }

  return {
    db, meta, tx, close: () => db.close(),
    addEvent, rollupFromRaw, aggregateCompletedDays, series, top, live, eventsByPrefix, eventCountByPrefix,
    ticketExists, addTicket, countTicketsSince, nthTicketSince, listTickets, ticketCounts, getTicket, notesFor, setStatus, setSpam, setCredit, addNote, ticketsByPrefix, contributors,
    audit, auditList, sessions, loginFail, runRetention,
  };
}
