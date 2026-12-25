// x402 Radar, the store: a compact history of what each index endpoint answered to Radar's unpaid probes, in one JSON
// file (written atomically: a temporary file, then a rename; mode 600). No SQLite, no third-party package. Capped:
// at most `maxSamples` samples and `historyDays` days per endpoint, `maxTerms` distinct advertised terms per endpoint,
// `eventsKept` change events over `eventDays` days, and endpoints the index has not listed for `historyDays` days are
// dropped. With the defaults (200 endpoints, a probe every 30 minutes) the file stays around 3 MB.
//
//   endpoints[key] = { host, path, terms: [{ fp, v, o, s, no, first, last }], samples: [[t, k, s, ms, fpOrWhy]], fails,
//                      lastValidFp, down, listedAt }
//     t      seconds since the epoch; k a KINDS letter (radar-probe.mjs); s the HTTP status (0: none); ms the time to
//            the response headers (-1: none); the last field is the terms fingerprint of a valid 402, else a short reason
//   events = [{ t, host, key, path, type: 'terms' | 'down' | 'back', from?, to?, diff? }]
//   cycles = [{ start, end, probed, valid, failed, skipped, paused? }]
import fs from 'node:fs';
import path from 'node:path';

export const STORE_LIMITS = Object.freeze({ historyDays: 8, maxSamples: 400, maxTerms: 16, eventsKept: 2000, eventDays: 30, cyclesKept: 48, downAfter: 2 });
const DAY = 86_400;
const sec = (ms) => Math.floor(ms / 1000);

/**
 * Differences between two terms (radar-probe.mjs termsOf): options matched by scheme, network and asset; a cost change
 * only for an option in an asset Leeway values (the others float with the market).
 */
const slim = (o) => ({ sc: o.sc, n: o.n, a: o.a, ch: o.ch, sy: o.sy, up: o.up, ok: o.ok });
export function diffTerms(a, b) {
  const keyOf = (o) => `${o.sc}|${o.n}|${o.a}`;
  const A = new Map((a?.o ?? []).map((o) => [keyOf(o), o])), B = new Map((b?.o ?? []).map((o) => [keyOf(o), o]));
  const out = [];
  for (const [k, n] of B) {
    const p = A.get(k);
    if (!p) { out.push({ kind: 'added', option: slim(n), to: { m: n.m, u: n.u } }); continue; }
    if (p.m !== n.m && (p.u != null || n.u != null)) out.push({ kind: 'cost', option: slim(n), from: { m: p.m, u: p.u }, to: { m: n.m, u: n.u }, dir: p.m != null && n.m != null ? (BigInt(n.m) > BigInt(p.m) ? 'up' : 'down') : null });
    if (p.to !== n.to) out.push({ kind: 'pay_to', option: slim(n), from: p.to, to: n.to });
  }
  for (const [k, p] of A) if (!B.has(k)) out.push({ kind: 'removed', option: slim(p), from: { m: p.m, u: p.u } });
  const payA = (a?.s ?? -1) >= 0, payB = (b?.s ?? -1) >= 0;
  if (payA !== payB) out.push({ kind: 'leeway_pays', from: payA, to: payB });
  if ((a?.v ?? null) !== (b?.v ?? null)) out.push({ kind: 'version', from: a?.v ?? null, to: b?.v ?? null });
  return out;
}

/**
 * @param {object} [o]
 * @param {string} [o.file]   the JSON file (memory only when omitted)
 * @param {Function} [o.now]
 * @param {Function} [o.log]
 */
export function openRadarStore(o = {}) {
  const L = { ...STORE_LIMITS, ...(o.limits || {}) };
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  let db = { v: 1, endpoints: {}, events: [], cycles: [] };
  if (o.file) {
    try {
      const j = JSON.parse(fs.readFileSync(o.file, 'utf8'));
      if (j && j.v === 1 && j.endpoints && typeof j.endpoints === 'object' && Array.isArray(j.events) && Array.isArray(j.cycles)) db = { v: 1, endpoints: Object.assign(Object.create(null), j.endpoints), events: j.events, cycles: j.cycles };
      else throw Object.assign(new Error('not a radar store'), { code: 'shape' });
    } catch (e) {
      if (e.code !== 'ENOENT') { log(`store unreadable (${e.code || 'parse'}): starting empty, the old file is kept as .bad`); try { fs.renameSync(o.file, `${o.file}.bad`); } catch { /* best effort */ } }
    }
  }
  if (Object.getPrototypeOf(db.endpoints) !== null) db.endpoints = Object.assign(Object.create(null), db.endpoints);

  function save() {
    if (!o.file) return true;
    const tmp = `${o.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(o.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
      fs.renameSync(tmp, o.file);
      return true;
    } catch (e) { log(`store write failed: ${e.code || 'error'}`); try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } return false; }
  }

  const ep = (key) => (Object.hasOwn(db.endpoints, key) ? db.endpoints[key] : null);
  function ensure(target) {
    let e = ep(target.key);
    if (!e) { e = { host: target.host, path: target.path, terms: [], samples: [], fails: 0, lastValidFp: null, down: false, listedAt: sec(now()) }; db.endpoints[target.key] = e; }
    e.listedAt = sec(now());
    return e;
  }
  /** The index still lists these keys (their listedAt moves on); those not listed for historyDays are dropped. */
  function touchListed(targets) {
    for (const t of targets) ensure(t);
    const cut = sec(now()) - L.historyDays * DAY;
    for (const [k, e] of Object.entries(db.endpoints)) if ((e.listedAt ?? 0) < cut) delete db.endpoints[k];
  }
  const pushEvent = (ev) => {
    db.events.push(ev);
    const cut = sec(now()) - L.eventDays * DAY;
    if (db.events.length > L.eventsKept || (db.events[0] && db.events[0].t < cut)) db.events = db.events.filter((x) => x.t >= cut).slice(-L.eventsKept);
  };

  /** Records one probe sample (radar-probe.mjs). Returns the change events it caused. */
  function record(target, sample) {
    const e = ensure(target);
    const t = sec(sample.t);
    const events = [];
    let tag = sample.why ?? null;
    if (sample.terms) {
      const tm = sample.terms;
      let rec = e.terms.find((x) => x.fp === tm.fp);
      if (!rec) { rec = { fp: tm.fp, v: tm.v, o: tm.o, s: tm.s, no: tm.no, first: t, last: t }; e.terms.push(rec); }
      rec.last = t; rec.o = tm.o; rec.s = tm.s; rec.no = tm.no; // the latest amounts of options outside the fingerprint
      if (e.terms.length > L.maxTerms) { e.terms.sort((x, y) => x.last - y.last); e.terms.splice(0, e.terms.length - L.maxTerms); }
      if (sample.k === 'v') tag = tm.fp;
    }
    e.samples.push([t, sample.k, sample.s | 0, Number.isFinite(sample.ms) ? Math.round(sample.ms) : -1, tag == null ? null : String(tag).slice(0, 140)]);
    const cut = t - L.historyDays * DAY;
    if (e.samples.length > L.maxSamples || e.samples[0][0] < cut) e.samples = e.samples.filter((x) => x[0] >= cut).slice(-L.maxSamples);
    const base = { t, host: e.host, key: target.key, path: e.path };
    if (sample.k === 'v') {
      e.fails = 0;
      if (e.lastValidFp && e.lastValidFp !== sample.terms.fp) {
        const from = e.terms.find((x) => x.fp === e.lastValidFp) ?? null;
        const diff = diffTerms(from, sample.terms);
        if (diff.length) events.push({ ...base, type: 'terms', from: e.lastValidFp, to: sample.terms.fp, diff });
      }
      if (e.down) { e.down = false; events.push({ ...base, type: 'back' }); }
      e.lastValidFp = sample.terms.fp;
    } else if (sample.k !== 'b') {
      e.fails = (e.fails | 0) + 1;
      if (!e.down && e.lastValidFp && e.fails >= L.downAfter) { e.down = true; events.push({ ...base, type: 'down', kind: sample.k, why: tag }); }
    }
    for (const ev of events) pushEvent(ev);
    return events;
  }
  function cycle(c) { db.cycles.push(c); if (db.cycles.length > L.cyclesKept) db.cycles.splice(0, db.cycles.length - L.cyclesKept); }

  return {
    record, cycle, touchListed, save, ensure,
    endpoint: ep,
    endpoints: () => Object.entries(db.endpoints),
    events: (sinceSec = 0) => db.events.filter((x) => x.t >= sinceSec),
    cycles: () => db.cycles.slice(),
    lastCycle: () => db.cycles[db.cycles.length - 1] ?? null,
    termsOf: (key, fp) => ep(key)?.terms.find((x) => x.fp === fp) ?? null,
    bytes: () => JSON.stringify(db).length,
    raw: () => db,
  };
}

/**
 * The Watch list (who wants a Telegram alert when a merchant's terms change), its own small JSON file, so the history
 * above holds no Telegram id. users[sub] = { hosts: { host: since }, alerts, blocked, sent: [t...], last: { at, result } }.
 */
export const WATCH_LIMITS = Object.freeze({ perUser: 20, users: 50_000, alertsPerDay: 20 });
export function openWatchStore(o = {}) {
  const L = { ...WATCH_LIMITS, ...(o.limits || {}) };
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  let users = Object.create(null);
  if (o.file) {
    try {
      const j = JSON.parse(fs.readFileSync(o.file, 'utf8'));
      if (j && j.v === 1 && j.users && typeof j.users === 'object') users = Object.assign(Object.create(null), j.users);
    } catch (e) { if (e.code !== 'ENOENT') { log(`watch list unreadable (${e.code || 'parse'}): starting empty, the old file is kept as .bad`); try { fs.renameSync(o.file, `${o.file}.bad`); } catch { /* best effort */ } } }
  }
  function save() {
    if (!o.file) return true;
    const tmp = `${o.file}.${process.pid}.tmp`;
    try { fs.mkdirSync(path.dirname(o.file), { recursive: true }); fs.writeFileSync(tmp, JSON.stringify({ v: 1, users }), { mode: 0o600 }); fs.renameSync(tmp, o.file); return true; } catch (e) { log(`watch list write failed: ${e.code || 'error'}`); return false; }
  }
  const get = (sub) => (Object.hasOwn(users, sub) ? users[sub] : null);
  return {
    get,
    hostsOf: (sub) => Object.keys(get(sub)?.hosts ?? {}).sort(),
    /** -> 'added' | 'already' | 'limit' | 'full' */
    add(sub, host) {
      let u = get(sub);
      if (!u) { if (Object.keys(users).length >= L.users) return 'full'; u = users[sub] = { hosts: {}, alerts: true, blocked: false, sent: [], last: null }; }
      if (Object.hasOwn(u.hosts, host)) { if (u.blocked) { u.blocked = false; save(); } return 'already'; }
      if (Object.keys(u.hosts).length >= L.perUser) return 'limit';
      u.hosts[host] = Math.floor(now() / 1000);
      u.blocked = false; // watching again after Telegram refused delivery: try again
      save();
      return 'added';
    },
    remove(sub, host) { const u = get(sub); if (!u || !Object.hasOwn(u.hosts, host)) return false; delete u.hosts[host]; if (!Object.keys(u.hosts).length) delete users[sub]; save(); return true; },
    setAlerts(sub, on) { const u = get(sub); if (!u) return false; u.alerts = !!on; if (on) u.blocked = false; save(); return true; },
    /** Every account: /delete in the bot, or "Stop watching everything" in the app. */
    forget(sub) { if (!get(sub)) return false; delete users[sub]; save(); return true; },
    watchersOf(host) { return Object.entries(users).filter(([, u]) => Object.hasOwn(u.hosts, host)).map(([sub, u]) => ({ sub, u })); },
    /** Whether one more alert fits today's cap (rolling 24 h). */
    canSend(sub) { const u = get(sub); if (!u) return false; const cut = now() - 86_400_000; u.sent = (u.sent || []).filter((x) => x > cut); return u.sent.length < L.alertsPerDay; },
    sent(sub, result) { const u = get(sub); if (!u) return; if (result === 'sent') u.sent.push(now()); if (result === 'blocked') u.blocked = true; u.last = { at: now(), result }; save(); },
    count: () => Object.keys(users).length,
    save,
  };
}
