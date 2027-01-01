// Policy locks (1.15, docs/POLICY_LOCK.md): an owner-signed, append-only commitment that a setting cannot be loosened
// before a date, not even by the owner. "LEEWAY_PER_TX_LIMIT_USD stays at most $25 until 2027-03-01": a teammate, a
// merchant or a fund can check it, in `doctor` and in a Leeway Verified statement.
//
// A lock is an `owner_policy_lock` ledger entry (an owner_* kind: a non-spend for every version) carrying the signed
// payload {t: 'leeway-policy-lock', v: 1, lock, op, rules, until, at} and the owner key's signature:
//   - `add` creates lock `pl_<16 hex>` with its rules and date; `extend` moves the date later, with the same rules;
//   - a lock counts when its signature verifies under `key` and that key is an owner key of the owner-state history;
//     the date in force is the latest `until` of its valid entries (an `extend` to an earlier date changes nothing, one
//     with other rules is ignored and listed as a problem);
//   - enforcement is a clamp on the state in force (ownerstate.js evaluateOwnerState, after held changes and delay
//     floors): nothing locked goes past its ceiling before the date, whatever the owner state says; and a held change
//     that would loosen a locked setting is refused outright (decideChange), with the owner key too.
// No imports from ownerstate.js (it imports this module).
import crypto from 'node:crypto';
import { tradingStricter, tradingStateInvalid, lossStopOf, parseRouters, parseTokenCaps, formatRouters, formatTokenCaps } from './trading-core.js';
import { parseExits, formatExits, intersectExits, reduceStateOf, exitsOf, baseOf } from './reduceonly-core.js';
import { parseDelay, delayOf, formatDelay, DELAY_MIN_SECONDS, DELAY_MAX_SECONDS, CLOCK_SKEW_MS } from './ownersafety-core.js';

export const LOCK_KIND = 'owner_policy_lock';
export const LOCK_ID_RE = /^pl_[0-9a-f]{16}$/;
export const LOCK_MAX_DAYS = 366;
const DAY_MS = 86_400_000;
const NUMS = { perTxLimitUsd: 'LEEWAY_PER_TX_LIMIT_USD', dailyLimitUsd: 'LEEWAY_DAILY_LIMIT_USD', hardCapUsd: 'LEEWAY_HARD_CAP_USD', microAllowanceUsd: 'LEEWAY_MICRO_ALLOWANCE_USD', maxTxPerHour: 'LEEWAY_MAX_TX_PER_HOUR' };
const TRADE = { routers: 'LEEWAY_TRADE_ROUTERS', tokens: 'LEEWAY_TRADE_TOKEN_CAPS', maxLossPct: 'LEEWAY_TRADE_MAX_LOSS_PCT', dailyLossUsd: 'LEEWAY_TRADE_DAILY_LOSS_USD' };
/** The settings a lock can hold, by their environment names. */
export const LOCKABLE = [...Object.values(NUMS), 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_EXECUTION_CHAINS', ...Object.values(TRADE), 'LEEWAY_LOOSEN_DELAY', 'LEEWAY_REDUCE_EXITS'];
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
export const canonical = (v) => (isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v ?? null));

/**
 * Why `r` is not a rules object Leeway writes, or null. Rules: {perTxLimitUsd, dailyLimitUsd, hardCapUsd,
 * microAllowanceUsd, maxTxPerHour: ceilings; requireApproval: true; execution: {enabled, chains}; trading: a partial
 * trading state (each part a ceiling); loosenDelaySeconds: a floor; reduceExits: the exit list text ('none': no exit)}.
 */
export function rulesInvalid(r) {
  if (!isObj(r) || !Object.keys(r).length) return 'no rule';
  for (const k of Object.keys(r)) if (!(k in NUMS) && !['requireApproval', 'execution', 'trading', 'loosenDelaySeconds', 'reduceExits'].includes(k)) return `unknown rule ${k.slice(0, 40)}`;
  for (const k of Object.keys(NUMS)) if (k in r && !num(r[k])) return k;
  if ('requireApproval' in r && r.requireApproval !== true) return 'requireApproval';
  if ('execution' in r && !(isObj(r.execution) && typeof r.execution.enabled === 'boolean' && Array.isArray(r.execution.chains) && r.execution.chains.every((c) => typeof c === 'string' && /^[a-z0-9-]{1,40}$/.test(c)))) return 'execution';
  if ('trading' in r && (tradingStateInvalid(r.trading) || Object.keys(r.trading).some((k) => !(k in TRADE) && k !== 'lossStop'))) return 'trading';
  if ('loosenDelaySeconds' in r && !(Number.isInteger(r.loosenDelaySeconds) && r.loosenDelaySeconds >= DELAY_MIN_SECONDS && r.loosenDelaySeconds <= DELAY_MAX_SECONDS)) return 'loosenDelaySeconds';
  if ('reduceExits' in r) { const x = parseExits(r.reduceExits === 'none' ? 'none' : r.reduceExits); if (typeof r.reduceExits !== 'string' || !x.set || x.errors.length || formatExits(x) !== r.reduceExits) return 'reduceExits'; }
  return null;
}

/**
 * The rules for `wanted` ([{name, value}]: a setting alone locks the value of `s` in force now; NAME=<value> sets the
 * ceiling, or the floor for the delay) against state `s`. Throws on a setting that cannot be locked or a value that
 * does not parse. `all` locks every lockable setting that is set, at its value now.
 */
export function rulesFor(wanted, s) {
  const l = s?.limits ?? {}, ex = s?.execution ?? { enabled: false, chains: [] };
  const out = {};
  const list = [];
  for (const w of wanted) {
    if (String(w.name).toLowerCase() === 'all') { for (const n of LOCKABLE) if (!list.some((x) => x.name === n)) list.push({ name: n, value: null, all: true }); continue; }
    list.push({ name: String(w.name).toUpperCase(), value: w.value ?? null });
  }
  for (const { name, value, all } of list) {
    const nk = Object.keys(NUMS).find((k) => NUMS[k] === name);
    const tk = Object.keys(TRADE).find((k) => TRADE[k] === name);
    if (nk) {
      const v = value == null ? l[nk] : Number(value);
      if (!num(v) || (value != null && !/^\d+(\.\d+)?$/.test(String(value).trim()))) { if (all) continue; throw new Error(`${name}: ${value == null ? 'no value in force to lock' : `"${value}" is not a number from 0`}`); }
      if (nk === 'maxTxPerHour' && !Number.isInteger(v)) throw new Error(`${name}: a whole number`);
      out[nk] = out[nk] == null ? v : Math.min(out[nk], v);
    } else if (name === 'LEEWAY_REQUIRE_APPROVAL') {
      if (value != null && !['true', 'on'].includes(String(value).trim().toLowerCase())) throw new Error(`${name}: a lock keeps it on (${name}=true or ${name} alone)`);
      if (value == null && l.requireApproval === false && !all) throw new Error(`${name} is off now: lock it with ${name}=true (it is turned on now and stays on)`);
      if (value != null || l.requireApproval !== false) out.requireApproval = true;
    } else if (name === 'LEEWAY_EXECUTION_CHAINS') {
      if (value != null) throw new Error(`${name}: locks the chains in force now (no value): no chain can be added, and execution cannot be turned on if it is off`);
      out.execution = { enabled: ex.enabled === true, chains: [...new Set(ex.chains ?? [])].filter((c) => typeof c === 'string').sort() };
    } else if (tk) {
      const cur = isObj(l.trading) ? l.trading : {};
      let v;
      if (value == null) { v = cur[tk]; if (v == null) { if (all) continue; throw new Error(`${name} is not set: nothing to lock (set ${name}=<value>)`); } }
      else if (tk === 'routers') { const p = parseRouters(String(value)); if (p.all || p.errors.length) throw new Error(`${name}: ${p.errors[0] ?? 'a router list'}`); v = formatRouters(p); }
      else if (tk === 'tokens') { const p = parseTokenCaps(String(value)); if (p.all || p.errors.length) throw new Error(`${name}: ${p.errors[0] ?? 'a token cap list'}`); v = formatTokenCaps(p); }
      else { v = Number(value); if (!num(v) || !/^\d+(\.\d+)?$/.test(String(value).trim())) throw new Error(`${name}: "${value}" is not a number from 0`); }
      // the daily loss limit is locked with the mode of its stop in force (LEEWAY_TRADE_LOSS_STOP, 1.15): a full stop
      // stays full until the date
      const part = { [tk]: v, ...(tk === 'dailyLossUsd' && lossStopOf(cur) === 'reduce' && { lossStop: 'reduce' }) };
      out.trading = tradingStricter(out.trading ?? null, part) ?? part;
    } else if (name === 'LEEWAY_LOOSEN_DELAY') {
      const v = value == null ? delayOf(l) : parseDelay(String(value)).seconds;
      if (value != null && parseDelay(String(value)).error) throw new Error(parseDelay(String(value)).error);
      if (!v) { if (all) continue; throw new Error(`${name} is off: nothing to lock (lock ${name}=6h, for example: the delay is at least that until the date)`); }
      out.loosenDelaySeconds = Math.max(out.loosenDelaySeconds ?? 0, v);
    } else if (name === 'LEEWAY_REDUCE_EXITS') {
      if (value != null) throw new Error(`${name}: locks the exit list in force now (no value): no exit can be added`);
      const t = exitsOf(l.reduce);
      out.reduceExits = t.set ? formatExits(t) : 'none';
    } else throw new Error(`${name} cannot be locked: lockable settings are ${LOCKABLE.join(', ')} (or all)`);
  }
  const why = rulesInvalid(out);
  if (why) throw new Error(`these rules cannot be locked (${why})`);
  return out;
}

/** State `s` with every rule of `rulesList` applied as a ceiling (a floor for the delay): never looser than any of them. */
export function clampState(s, rulesList) {
  if (!rulesList?.length) return s;
  const lim = { ...(s.limits ?? {}) };
  let ex = { enabled: s.execution?.enabled === true, chains: [...(s.execution?.chains ?? [])] };
  for (const r of rulesList) {
    for (const k of Object.keys(NUMS)) if (num(r[k])) lim[k] = num(lim[k]) ? Math.min(lim[k], r[k]) : r[k];
    if (r.requireApproval === true) lim.requireApproval = true;
    if (isObj(r.execution)) ex = { enabled: ex.enabled && r.execution.enabled === true, chains: ex.chains.filter((c) => r.execution.chains.includes(c)) };
    if (isObj(r.trading)) { const t = tradingStricter(r.trading, lim.trading ?? null); if (t) lim.trading = t; }
    if (Number.isInteger(r.loosenDelaySeconds)) lim.loosenDelaySeconds = Math.max(delayOf(lim), r.loosenDelaySeconds);
    if (typeof r.reduceExits === 'string') {
      const x = intersectExits(parseExits(r.reduceExits), exitsOf(lim.reduce));
      const red = reduceStateOf({ exits: x.set ? x : null, base: baseOf(lim.reduce) });
      if (red) lim.reduce = red; else delete lim.reduce;
    }
  }
  return { ...s, limits: lim, execution: ex };
}

/** The fields of the state a rules object holds, for lockedItems. */
function overlay(acc, s, r) {
  const la = { ...(acc.limits ?? {}) }, ls = s.limits ?? {};
  for (const k of Object.keys(NUMS)) if (k in r) { if (k in ls) la[k] = ls[k]; else delete la[k]; }
  if ('requireApproval' in r) la.requireApproval = ls.requireApproval;
  if ('loosenDelaySeconds' in r) { if ('loosenDelaySeconds' in ls) la.loosenDelaySeconds = ls.loosenDelaySeconds; else delete la.loosenDelaySeconds; }
  if ('trading' in r) {
    const t = { ...(isObj(la.trading) ? la.trading : {}) };
    for (const k of [...Object.keys(r.trading), ...('dailyLossUsd' in r.trading ? ['lossStop'] : [])]) { if (isObj(ls.trading) && k in ls.trading) t[k] = ls.trading[k]; else delete t[k]; }
    if (Object.keys(t).length) la.trading = t; else delete la.trading;
  }
  if ('reduceExits' in r) {
    const red = reduceStateOf({ exits: exitsOf(ls.reduce).set ? exitsOf(ls.reduce) : null, base: baseOf(la.reduce) });
    if (red) la.reduce = red; else delete la.reduce;
  }
  return { ...acc, limits: la, execution: 'execution' in r ? s.execution : acc.execution };
}
const nameOf = (item) => String(item).split(' ')[0];
/**
 * The locks in force that a change from `acc` to `s` loosens past (`looser`: ownerstate.js looser): [{lock, until,
 * items}]. A setting counts when the change loosens it AND its value would go past the lock's ceiling; a change that
 * leaves a locked setting as it is (even above a ceiling set below it, which the clamp handles) is not refused.
 */
export function lockedItems(acc, s, locks, looser) {
  const out = [];
  for (const l of locks) {
    const o = overlay(acc, s, l.rules);
    const past = new Set(looser(clampState(o, [l.rules]), o).map(nameOf));
    const items = looser(acc, o).filter((i) => past.has(nameOf(i)));
    if (items.length) out.push({ lock: l.id, until: l.until, items });
  }
  return out;
}

/** The payload an owner key signs for a lock entry. */
export const lockPayload = (x) => ({ t: 'leeway-policy-lock', v: 1, lock: x.lock, op: x.op, rules: x.rules, until: x.until, at: x.at });
/** The `until` of a lock from the CLI's --until (YYYY-MM-DD: the start of that day UTC; an ISO time; <N>d from now). */
export function parseUntil(v, now = Date.now()) {
  const s = String(v ?? '').trim();
  let t = NaN;
  if (/^\d{1,3}d$/.test(s)) t = now + Number(s.slice(0, -1)) * DAY_MS;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) t = Date.parse(`${s}T00:00:00Z`);
  else if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(s)) t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`--until "${s.slice(0, 40)}" is not a date: use YYYY-MM-DD (the start of that day, UTC), an ISO time with its zone, or <N>d`);
  if (t <= now + 60_000) throw new Error('--until must be in the future');
  if (t > now + LOCK_MAX_DAYS * DAY_MS) throw new Error(`--until is more than ${LOCK_MAX_DAYS} days ahead: a lock can be extended later, never shortened`);
  return new Date(t).toISOString();
}
/** A signed lock entry body (recordEvent's `policyLock`). */
export function signLock({ lock, op, rules, until, at }, signer) {
  const pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
  const p = lockPayload({ lock, op, rules, until, at });
  return { lock, op, rules, until, at, key: pub, sig: crypto.sign(null, Buffer.from(canonical(p)), signer).toString('base64') };
}
function verifies(e) {
  try { return crypto.verify(null, Buffer.from(canonical(lockPayload(e))), crypto.createPublicKey({ key: Buffer.from(e.key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(e.sig, 'base64')); } catch { return false; }
}
/**
 * The locks of the ledger's lock entries (oldest first) whose signatures verify under an owner key of `keys` (a Set of
 * base64 SPKI keys: the owner-state history). {locks: [{id, rules, until, at, key, extended, active}], problems: [{lock,
 * seq, why}]}. `active`: its date is after `now`. An entry's `ledgerAt` (policy.js noteOwnerSafety: the ledger clock at
 * its entry) bounds its signed dates, which the signer chooses (review 3, R3-M1): signed no later than that clock (with the
 * skew), and its date at most LOCK_MAX_DAYS after it, so no lock reaches more than a year past the ledger it is in.
 */
export function locksOf(entries, keys, now = Date.now()) {
  const byId = new Map(), problems = [];
  for (const e of entries ?? []) {
    const bad = (why) => problems.push({ lock: typeof e?.lock === 'string' ? e.lock.slice(0, 24) : null, seq: e?.seq ?? null, why });
    if (!isObj(e) || !LOCK_ID_RE.test(String(e.lock)) || !['add', 'extend'].includes(e.op) || typeof e.key !== 'string' || typeof e.sig !== 'string' || !Number.isFinite(Date.parse(e.until)) || !Number.isFinite(Date.parse(e.at))) { bad('not a lock entry Leeway writes'); continue; }
    const rw = rulesInvalid(e.rules);
    if (rw) { bad(`rules Leeway never writes (${rw})`); continue; }
    if (Date.parse(e.until) > Date.parse(e.at) + LOCK_MAX_DAYS * DAY_MS + 60_000) { bad(`a date more than ${LOCK_MAX_DAYS} days after it was signed`); continue; }
    const la = e.ledgerAt;
    if (Number.isFinite(la) && Date.parse(e.at) > la + CLOCK_SKEW_MS) { bad('signed at a time after the ledger clock at its entry (ignored)'); continue; }
    if (Number.isFinite(la) && Date.parse(e.until) > la + LOCK_MAX_DAYS * DAY_MS + 60_000) { bad(`a date more than ${LOCK_MAX_DAYS} days after the ledger clock at its entry (ignored)`); continue; }
    if (!keys.has(e.key)) { bad('not signed with an owner key of this owner state (ignored)'); continue; }
    if (!verifies(e)) { bad('the signature does not verify (ignored)'); continue; }
    const l = byId.get(e.lock);
    if (e.op === 'add') { if (l) bad('a second add for the same lock (ignored)'); else byId.set(e.lock, { id: e.lock, rules: e.rules, until: e.until, at: e.at, key: e.key, extended: 0 }); continue; }
    if (!l) { bad('an extend of a lock with no add before it (ignored)'); continue; }
    if (canonical(e.rules) !== canonical(l.rules)) { bad('an extend with other rules than the lock (ignored)'); continue; }
    if (Date.parse(e.until) > Date.parse(l.until)) { l.until = e.until; l.extended++; }
  }
  const locks = [...byId.values()].map((l) => ({ ...l, active: Date.parse(l.until) > now }));
  return { locks, problems };
}
/** What a lock holds, as one line: "LEEWAY_PER_TX_LIMIT_USD <= 25, LEEWAY_REQUIRE_APPROVAL on". */
export function rulesText(r) {
  const out = [];
  for (const [k, n] of Object.entries(NUMS)) if (k in r) out.push(`${n} <= ${r[k]}`);
  if (r.requireApproval) out.push('LEEWAY_REQUIRE_APPROVAL on');
  if (r.execution) out.push(r.execution.enabled ? `LEEWAY_EXECUTION_CHAINS within ${r.execution.chains.join(',') || 'none'}` : 'LEEWAY_EXECUTION off');
  if (r.trading) for (const [k, n] of Object.entries(TRADE)) if (k in r.trading) out.push(k === 'routers' || k === 'tokens' ? `${n} within ${r.trading[k]}` : `${n} <= ${r.trading[k]}`);
  if (r.trading && 'dailyLossUsd' in r.trading) out.push(`LEEWAY_TRADE_LOSS_STOP ${lossStopOf(r.trading) === 'reduce' ? 'reduce-only or full' : 'full'}`);
  if (r.loosenDelaySeconds) out.push(`LEEWAY_LOOSEN_DELAY >= ${formatDelay(r.loosenDelaySeconds)}`);
  if (typeof r.reduceExits === 'string') out.push(`LEEWAY_REDUCE_EXITS within ${r.reduceExits}`);
  return out.join(', ');
}
/**
 * The rules as a Leeway Verified statement shows them: environment names to values. A list that names addresses (the
 * routers, the token caps, the exit list) is shown only with `lists` (--disclose lists); otherwise as the SHA-256 of its
 * text (sha256:<hex>), so a verifier who knows the list can check it and nobody else learns the addresses.
 */
export function rulesForStatement(r, { lists = false } = {}) {
  const out = {};
  const listed = (t) => (lists ? t : `sha256:${crypto.createHash('sha256').update(String(t)).digest('hex')}`);
  for (const [k, n] of Object.entries(NUMS)) if (k in r) out[n] = r[k];
  if (r.requireApproval) out.LEEWAY_REQUIRE_APPROVAL = true;
  if (r.execution) out.LEEWAY_EXECUTION_CHAINS = r.execution.enabled ? r.execution.chains : [];
  if (r.trading) for (const [k, n] of Object.entries(TRADE)) if (k in r.trading) out[n] = k === 'routers' || k === 'tokens' ? listed(r.trading[k]) : r.trading[k];
  if (r.trading && 'dailyLossUsd' in r.trading) out.LEEWAY_TRADE_LOSS_STOP = lossStopOf(r.trading) === 'reduce' ? 'reduce-only' : 'full';
  if (r.loosenDelaySeconds) out.LEEWAY_LOOSEN_DELAY = formatDelay(r.loosenDelaySeconds);
  if (typeof r.reduceExits === 'string') out.LEEWAY_REDUCE_EXITS = r.reduceExits === 'none' ? 'none' : listed(r.reduceExits);
  return out;
}
