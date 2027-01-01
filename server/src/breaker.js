// Loss-rate circuit breaker (docs/BREAKER.md): when the ledger shows money leaving faster than the owner expects, or the
// agent failing or being refused over and over, Leeway pulls the stop switch by itself (a `spend_stop` entry by
// `breaker`, policy.js) and tells the owner. Only the owner resumes, exactly as for any other stop (docs/STOP.md).
//
// Off by default (LEEWAY_BREAKER=off). Four signals, each a count or amount inside a window of minutes (counts in the
// window, never "in a row": what happens between the events does not reset them; red team R1 A-2):
//   outflow          more than LEEWAY_BREAKER_OUTFLOW_PCT % of the daily limit (or LEEWAY_BREAKER_OUTFLOW_USD, the lower)
//                    paid within LEEWAY_BREAKER_OUTFLOW_MIN minutes, counting what the agent spent without an owner
//                    approval (on its own, or under a grant, session or mandate). A spend the owner approved one by one
//                    is not counted: the owner saw it. All agents together. A spend written late (a lapsed hold booked
//                    afterwards, a journalled spend) counts at the time it was written (`bookedAt`), not its own time.
//   denials          LEEWAY_BREAKER_DENIALS refused attempts within LEEWAY_BREAKER_DENIALS_MIN minutes: a looping or
//                    prompt-injected agent hammering the limits. Refusals caused by a stop are not counted. In
//                    multi-agent mode each agent is counted on its own (one agent cannot freeze the others by being refused).
//   new_payees       LEEWAY_BREAKER_NEW_PAYEES paid spends to counterparties never paid before (in this ledger), that the
//                    agent made on its own (no owner approval, grant, session or mandate named them, not in the owner's
//                    allowlist or counterparty budgets), within LEEWAY_BREAKER_NEW_PAYEES_MIN minutes: the drain pattern.
//                    Only a paid (>$0) or owner-covered spend makes a counterparty "paid before": a $0 entry never does.
//   failed_payments  LEEWAY_BREAKER_FAILED_PAYMENTS paid requests (x402 or MPP) to one merchant whose authorization was
//                    sent but the merchant failed (HTTP error, redirect or no answer), within
//                    LEEWAY_BREAKER_FAILED_PAYMENTS_MIN minutes. Read from the entry's `outcome: "failed"`, which
//                    execute.js sets from the protocol result, never from merchant text, and from x402_client_failed
//                    entries (a payment for the agent's own HTTP client whose merchant did not answer 2xx, as that
//                    client reported it: a report can only add failures). Per merchant (and per agent in multi-agent mode).
// LEEWAY_BREAKER_SIGNALS narrows which signals may trip it (default: all four).
//
// Cost: the policy.js ledger cache folds each entry, once, as it is ingested (entries of other processes too, so every
// process sees the same window), into per-minute buckets (amount or count, a few evidence seqs) and a list of first-time
// payees; nothing is evicted by count, so dust cannot push evidence out (A-3), only age does. A check after a spend or a
// refusal reads the buckets of the windows. No ledger scan, no file read, no signing path: the breaker only writes a stop.
// Windows are counted in whole minutes, rounded up (a minute bucket that overlaps the window counts): never looser.
//
// Evidence cutoff: buckets are kept per "epoch", the ledger seq of the last spend_resume entry before them. The check
// counts only epochs from the owner's last verified resume that lifted a breaker stop (policy.js; red team A-8), so a
// resume of another stop (the CLI's, the agent's self-stop) does not forget evidence the owner never saw.
//
// This module holds no state of its own (the ledger cache does) and imports nothing from policy.js.
import './configfile.js'; // the config file is merged into process.env before the settings below are read
import { configErrors } from './config.js';

export const SIGNALS = ['outflow', 'denials', 'new_payees', 'failed_payments'];
const MIN = 60_000;
// the highest count threshold (LEEWAY_BREAKER_DENIALS, _NEW_PAYEES, _FAILED_PAYMENTS): above it is a config error (A-4).
// The first-time payee list keeps PAYEES_MAX entries (newest; a payee is new once, so only more new payees can push one
// out, and they count too)
export const LIST_MAX = 2000;
const PAYEES_MAX = 4 * LIST_MAX;
// buckets older than this are dropped (the longest window, 1440 min, and an hour for entries booked late)
const KEEP_MS = (1440 + 60) * MIN;
// [env name, default, min, max, integer]. Recommended values (the owner decides the defaults: docs/BREAKER.md).
const NUMS = {
  outflowPct: ['LEEWAY_BREAKER_OUTFLOW_PCT', 50, 1, 100, false],
  outflowUsd: ['LEEWAY_BREAKER_OUTFLOW_USD', null, 0.000001, 1e9, false], // null: none (the share of the daily limit decides)
  outflowMin: ['LEEWAY_BREAKER_OUTFLOW_MIN', 15, 1, 1440, true],
  denials: ['LEEWAY_BREAKER_DENIALS', 15, 2, LIST_MAX, true],
  denialsMin: ['LEEWAY_BREAKER_DENIALS_MIN', 10, 1, 1440, true],
  newPayees: ['LEEWAY_BREAKER_NEW_PAYEES', 3, 1, LIST_MAX, true],
  newPayeesMin: ['LEEWAY_BREAKER_NEW_PAYEES_MIN', 60, 1, 1440, true],
  failedPayments: ['LEEWAY_BREAKER_FAILED_PAYMENTS', 3, 1, LIST_MAX, true],
  failedPaymentsMin: ['LEEWAY_BREAKER_FAILED_PAYMENTS_MIN', 30, 1, 1440, true],
};
/** The breaker's setting names (configfile.js classifies them; doctor and the docs list them). */
export const BREAKER_KEYS = ['LEEWAY_BREAKER', 'LEEWAY_BREAKER_SIGNALS', ...Object.values(NUMS).map((n) => n[0])];
const NUM_RE = /^[+]?(\d+(\.\d*)?|\.\d+)$/;
const isSet = (env, k) => env[k] != null && String(env[k]).trim() !== '';

/**
 * Breaker settings from `env`. Never throws: an invalid value is an error (the server refuses to start) and the setting
 * keeps its default.
 * @returns {{cfg: object, errors: string[]}}
 */
export function loadBreakerConfig(env = process.env) {
  const errors = [], cfg = {};
  const onoff = String(env.LEEWAY_BREAKER ?? '').trim().toLowerCase();
  if (['', 'off', 'false', '0', 'no'].includes(onoff)) cfg.enabled = false;
  else if (['on', 'true', '1', 'yes'].includes(onoff)) cfg.enabled = true;
  else { errors.push(`LEEWAY_BREAKER="${env.LEEWAY_BREAKER}" is invalid: expected on or off`); cfg.enabled = true; } // fails closed
  for (const [k, [name, def, min, max, int]] of Object.entries(NUMS)) {
    cfg[k] = def;
    if (!isSet(env, name)) continue;
    const s = String(env[name]).trim(), n = NUM_RE.test(s) ? Number(s) : NaN;
    if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) errors.push(`${name}="${env[name]}" is invalid: expected ${int ? 'a whole number' : 'a number'} from ${min} up to ${max}`);
    else cfg[k] = n;
  }
  cfg.signals = [...SIGNALS];
  if (isSet(env, 'LEEWAY_BREAKER_SIGNALS')) {
    const list = [];
    for (const r of String(env.LEEWAY_BREAKER_SIGNALS).split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (r === 'all') { list.push(...SIGNALS); continue; }
      if (!SIGNALS.includes(r)) errors.push(`LEEWAY_BREAKER_SIGNALS has an unknown signal "${r}" (valid: ${SIGNALS.join(', ')}, or all)`);
      else list.push(r);
    }
    if (list.length) cfg.signals = SIGNALS.filter((s) => list.includes(s));
  }
  return { cfg, errors };
}
const loaded = loadBreakerConfig();
configErrors.push(...loaded.errors);
/** The settings of this process (read once at start, after the config file was applied). */
export const breakerConfig = loaded.cfg;
/**
 * The settings as this process's environment and config file configure them, before the owner state applied anything
 * (applyBreakerState may make breakerConfig stricter: the anchored breaker). The owner state compares this one.
 */
export const breakerConfigured = Object.freeze({ ...loaded.cfg, signals: Object.freeze([...loaded.cfg.signals]) });

/* ---------------- the owner state's part (1.11, ownerstate.js) ---------------- */
// Since 1.11 the breaker is part of the owner state (docs/BREAKER.md "Owner-protected"): an agent with a shell that edits
// config.env (or the MCP client config) can tighten it, but turning it off, raising a count or amount, shortening a
// window or dropping a signal is held until the owner confirms it with the owner key. The owner state holds the breaker
// as `limits.breaker` only while it is on (off is the default, and the loosest: an owner state anchored by 1.10 or
// earlier has no such field and reads as off), with every threshold, so the comparison never depends on this version's
// defaults. `outflowUsd` null: no USD cap (the share of the daily limit decides).
const LOWER_IS_STRICTER = ['outflowPct', 'outflowUsd', 'denials', 'newPayees', 'failedPayments'];
const LONGER_IS_STRICTER = ['outflowMin', 'denialsMin', 'newPayeesMin', 'failedPaymentsMin'];
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** The owner state's form of breaker settings `cfg`: null when the breaker is off, else every threshold and the signals. */
export function breakerStateOf(cfg = breakerConfigured) {
  if (!cfg?.enabled) return null;
  const s = { on: true };
  for (const k of Object.keys(NUMS)) s[k] = cfg[k] ?? null;
  s.signals = SIGNALS.filter((x) => (cfg.signals ?? SIGNALS).includes(x));
  return s;
}
/**
 * Why an anchored breaker value is not one Leeway writes (`limits.breaker` of a record), or null: anything but an object
 * with on: true, every threshold this version knows a number inside the breaker's own range (an integer where the setting
 * is one; the USD amount may be null), and a non-empty list of distinct signal names. A record with one is never accepted
 * (ownerstate.js invalidSetting), as for every other anchored setting.
 *
 * Forward compatibility (red team 1.11 RT-7): a field or a signal this version does not know is not a reason to set the
 * record aside. It is ignored for every decision here (breakerKnown), so it never makes the breaker looser or stricter
 * than what this version can read, and the strictness it does know holds. A recording start carries such fields over
 * into what it writes (breakerCarry), so this version never drops a later version's setting.
 *
 * RULE for every later version (red team 1.11 round 2): NEVER add a setting inside `limits.breaker`. Its shape is frozen
 * as this version writes it (`on`, the thresholds of NUMS, `signals`). Unknown fields there are carried forward by
 * breakerCarry, and anything running as the OS user can write one into a tightening record (it needs no owner), so a
 * later version that gave such a field a meaning would read an agent-written value as one the owner set. A new breaker
 * setting goes in its own owner state field (e.g. `limits.breakerVelocity`) with its own `knows` entry (ownerstate.js
 * KNOWS), which every version already handles: inherited, compared and shown as the owner state does for every field.
 */
const SIGNAL_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
export function breakerStateInvalid(b) {
  if (!isObj(b)) return 'not an object';
  if (b.on !== true) return 'on is not true';
  for (const [k, [, , min, max, int]] of Object.entries(NUMS)) {
    const v = b[k];
    if (k === 'outflowUsd' && v === null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) return k;
  }
  if (!Array.isArray(b.signals) || !b.signals.length || !b.signals.every((x) => typeof x === 'string' && SIGNAL_NAME_RE.test(x)) || new Set(b.signals).size !== b.signals.length) return 'signals';
  const extra = Object.keys(b).filter((k) => k !== 'on' && k !== 'signals' && !(k in NUMS));
  if (extra.length > 16 || extra.some((k) => !FIELD_NAME_RE.test(k))) return 'unknown fields';
  return null;
}
/**
 * The part of anchored breaker `b` this version knows (owner state form), or null when `b` is not a valid one: every
 * threshold, and the signals this version knows. When none of its signals is one this version knows, every signal
 * counts (it fails closed: a later version's breaker is never read as one that watches nothing).
 */
export function breakerKnown(b) {
  if (breakerStateInvalid(b)) return null;
  const s = { on: true };
  for (const k of Object.keys(NUMS)) s[k] = b[k] ?? null;
  const known = SIGNALS.filter((x) => b.signals.includes(x));
  s.signals = known.length ? known : [...SIGNALS];
  return s;
}
/**
 * Breaker `cur` (what this process would write) with the fields and signals of anchored breaker `acc` that this
 * version does not know carried over, when `cur` is on and keeps every part this version knows the same or stricter.
 * Otherwise `cur` as it is (an off or looser breaker is held for the owner anyway, and the owner sees what changes).
 */
export function breakerCarry(acc, cur) {
  if (!isObj(cur) || breakerStateInvalid(acc)) return cur;
  const extra = Object.keys(acc).filter((k) => k !== 'on' && k !== 'signals' && !(k in NUMS));
  const extraSignals = acc.signals.filter((x) => !SIGNALS.includes(x));
  if (!extra.length && !extraSignals.length) return cur;
  if (breakerLooser(breakerKnown(acc), cur).length) return cur;
  const out = { ...Object.fromEntries(extra.map((k) => [k, acc[k]])), ...cur };
  out.signals = [...(cur.signals ?? []), ...extraSignals.filter((x) => !(cur.signals ?? []).includes(x))];
  return out;
}
const nameOf = (k) => NUMS[k][0];
const val = (k, v) => (v == null ? 'none' : String(v));
const cap = (v) => (v == null ? Infinity : v); // the USD amount: none is the loosest
/**
 * How breaker `b` (owner state form, or null: off) is looser than `a`, as sentences (empty when the same or stricter in
 * every part): off after on, a count or amount raised, a window shortened, a signal dropped.
 */
export function breakerLooser(a, b) {
  if (!isObj(a)) return [];
  if (!isObj(b)) return ['LEEWAY_BREAKER on -> off (the circuit breaker turned off)'];
  a = breakerKnown(a) ?? a; b = breakerKnown(b) ?? b;
  const out = [];
  for (const k of LOWER_IS_STRICTER) if (cap(b[k]) > cap(a[k])) out.push(`${nameOf(k)} ${val(k, a[k])} -> ${val(k, b[k])}`);
  for (const k of LONGER_IS_STRICTER) if (b[k] < a[k]) out.push(`${nameOf(k)} ${a[k]} -> ${b[k]}`);
  const gone = (a.signals ?? []).filter((x) => !(b.signals ?? []).includes(x));
  if (gone.length) out.push(`LEEWAY_BREAKER_SIGNALS lost ${gone.join(', ')}`);
  return out;
}
/** The stricter of breakers `a` and `b` in every part (owner state form, null: off), or null when both are off. */
export function breakerStricter(a, b) {
  if (isObj(a)) a = breakerKnown(a) ?? a;
  if (isObj(b)) b = breakerKnown(b) ?? b;
  if (!isObj(a)) return isObj(b) ? { ...b, signals: [...(b.signals ?? SIGNALS)] } : null;
  if (!isObj(b)) return { ...a, signals: [...(a.signals ?? SIGNALS)] };
  const s = { on: true };
  for (const k of LOWER_IS_STRICTER) { const m = Math.min(cap(a[k]), cap(b[k])); s[k] = Number.isFinite(m) ? m : null; }
  for (const k of LONGER_IS_STRICTER) s[k] = Math.max(a[k], b[k]);
  s.signals = SIGNALS.filter((x) => (a.signals ?? []).includes(x) || (b.signals ?? []).includes(x));
  return s;
}
// Leeway's default breaker, on (the recommended thresholds, every signal)
const DEFAULT_ON = Object.freeze(breakerStateOf({ ...loadBreakerConfig({ LEEWAY_BREAKER: 'on' }).cfg }));
/**
 * Puts the breaker of the owner state in force (`b`, owner state form, or null) in this process: the stricter of it and
 * the configured settings (ownerstate.js applyOwnerState passes the state in force, which already is). An anchored value
 * Leeway never writes turns the breaker on at the stricter of Leeway's defaults and the configured thresholds (it fails
 * closed, and never at thresholds only this process's settings chose: red team 1.11 RT-8).
 */
export function applyBreakerState(b) {
  const cfg = { ...breakerConfigured, signals: [...breakerConfigured.signals] };
  const s = b == null ? null : breakerStateInvalid(b) ? { ...DEFAULT_ON, signals: [...SIGNALS] } : breakerKnown(b);
  const eff = breakerStricter(s, breakerStateOf(cfg));
  if (eff) { cfg.enabled = true; for (const k of Object.keys(NUMS)) cfg[k] = eff[k]; cfg.signals = [...eff.signals]; }
  Object.assign(breakerConfig, cfg);
  return breakerConfig;
}

/* ---------------- the windows (folded by the policy.js ledger cache) ---------------- */

/** An empty breaker state (one per ledger cache). */
export const newBreakerState = () => ({ epoch: 0, maxT: -Infinity, outflow: new Map(), denials: new Map(), failed: new Map(), newPayees: [], seenCp: new Set() });
const EVIDENCE_PER_BUCKET = 10;
// one minute's bucket of a signal: `x` is the amount (outflow) or the count; `seqs` the last few entries that added to it
function addTo(map, key, fields, x, seq) {
  let b = map.get(key);
  if (!b) map.set(key, (b = { ...fields, x: 0, seqs: [] }));
  b.x += x;
  b.seqs.push(seq);
  if (b.seqs.length > EVIDENCE_PER_BUCKET) b.seqs.shift();
}
function prune(st, now) {
  const lo = now - KEEP_MS;
  for (const map of [st.outflow, st.denials, st.failed]) for (const [k, b] of map) if ((b.m + 1) * MIN <= lo) map.delete(k);
  while (st.newPayees.length && st.newPayees[0].t <= lo) st.newPayees.shift();
}
// owner-covered: an owner approval (Telegram, the CLI, a decision link, a team quorum), not the policy on its own and not
// a standing permission (grant, session, mandate) the agent spends under
const ownerApproved = (e) => (typeof e.approval === 'string' && e.approval !== '') || (typeof e.approvedBy === 'string' && e.approvedBy !== '' && e.approvedBy !== 'policy' && !/^(grant|session|mandate):/.test(e.approvedBy));
const ownerNamed = (e) => Boolean(e.grant || e.session || e.mandate);
const agentOf = (e) => (typeof e.agentId === 'string' && e.agentId ? e.agentId : '-');
const STOP_DENIAL = 'spending is stopped (';
/**
 * Folds one verified ledger entry into the breaker state `st`. Called by the ledger cache for every entry it ingests, in
 * ledger order, while the hash chain verifies.
 */
export function breakerFold(st, e) {
  if (!e || !Number.isInteger(e.seq)) return;
  // an epoch starts at every resume entry; policy.js decides at check time which resumes move the cutoff
  if (e.kind === 'spend_resume') { st.epoch = e.seq; return; }
  let t = Date.parse(e.at);
  if (!Number.isFinite(t)) return;
  // a spend written late (journal drain, a lapsed hold booked afterwards) counts when it was written (red team A-7)
  const booked = Date.parse(e.bookedAt);
  if (Number.isFinite(booked) && booked > t) t = booked;
  const m = Math.floor(t / MIN), ep = st.epoch;
  if (t > st.maxT) st.maxT = t;
  const isSpend = typeof e.valueUsd === 'number' && Number.isFinite(e.valueUsd) && e.valueUsd >= 0 && (!e.kind || e.kind === 'mandate_used');
  if (isSpend) {
    // the protocol result execute.js recorded (payX402, payMPP), never merchant text (red team A-6)
    if (e.outcome === 'failed' && (e.tool === 'x402' || e.tool === 'mpp')) {
      const payee = typeof e.counterparty === 'string' ? e.counterparty : '';
      addTo(st.failed, `${ep}|${agentOf(e)}|${payee}|${m}`, { ep, agent: agentOf(e), payee, m }, 1, e.seq);
    }
    if (e.valueUsd > 0 && !ownerApproved(e)) addTo(st.outflow, `${ep}|${m}`, { ep, m }, e.valueUsd, e.seq);
    const cp = typeof e.counterparty === 'string' ? e.counterparty : '';
    // only a paid or owner-covered spend makes a counterparty "paid before": a $0 entry never seeds it (red team A-1)
    if (cp && !st.seenCp.has(cp) && (e.valueUsd > 0 || ownerApproved(e) || ownerNamed(e))) {
      st.seenCp.add(cp);
      if (e.valueUsd > 0 && !ownerApproved(e) && !ownerNamed(e)) {
        st.newPayees.push({ t, seq: e.seq, cp, ep });
        if (st.newPayees.length > PAYEES_MAX) st.newPayees.splice(0, st.newPayees.length - PAYEES_MAX);
      }
    }
  } else if (e.kind === 'x402_client_failed') {
    // a payment for the agent's own HTTP client (x402_authorize) whose merchant did not answer 2xx (x402_authorize_outcome):
    // the same signal as an x402_pay spend with outcome "failed" (red team 1.11 RT-6)
    const payee = typeof e.counterparty === 'string' ? e.counterparty : '';
    addTo(st.failed, `${ep}|${agentOf(e)}|${payee}|${m}`, { ep, agent: agentOf(e), payee, m }, 1, e.seq);
  } else if (e.kind === 'policy_denied') {
    if (Array.isArray(e.reasons) && e.reasons.some((r) => typeof r === 'string' && r.startsWith(STOP_DENIAL))) return;
    // a call the simulation says would revert (execute.js verdictReason): refused and recorded, never a breaker signal
    if (e.verdict === 'WILL_REVERT') return;
    // an aggregate entry stands for the refusals the per-hour cap counted but did not write (policy.js recordEvent)
    const n = (e.aggregate ? 0 : 1) + (Number.isInteger(e.dropped) && e.dropped > 0 ? e.dropped : 0);
    if (n > 0) addTo(st.denials, `${ep}|${agentOf(e)}|${m}`, { ep, agent: agentOf(e), m }, n, e.seq);
  } else return;
  // a long ledger read from the start: old buckets go as the fold moves on
  if (st.outflow.size + st.denials.size + st.failed.size > 4096) prune(st, st.maxT);
}

const usd = (n) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
const micro = (n) => Math.round(n * 1e6);
/**
 * Whether the breaker trips at `now`: the first signal over its threshold, or null. Only epochs from ledger seq `cutoff`
 * on count (the owner's last resume of a breaker stop). `dailyLimitUsd` is the global daily limit; `known(cp)` says
 * whether the owner configured a counterparty (allowlist, counterparty budgets); `perAgent` (multi-agent mode) counts
 * refusals and failed payments per agent.
 * @returns {{signal: string, text: string, seqs: number[], agent?: string}|null}
 */
export function breakerTrip(st, { now = Date.now(), cfg = breakerConfig, cutoff = 0, dailyLimitUsd = 0, known = () => false, perAgent = false } = {}) {
  if (!cfg.enabled) return null;
  prune(st, now);
  const on = (s) => cfg.signals.includes(s);
  // the buckets of a window: from epoch `cutoff` on, overlapping (now - min, now] (future-dated ones count: stricter)
  const inWin = (map, min) => { const lo = now - min * MIN, out = []; for (const b of map.values()) if (b.ep >= cutoff && (b.m + 1) * MIN > lo) out.push(b); return out; };
  const evidence = (bs) => bs.flatMap((b) => b.seqs).sort((a, b) => a - b).slice(-10);
  const groups = (bs, keyOf) => { const g = new Map(); for (const b of bs) { const k = keyOf(b); if (!g.has(k)) g.set(k, []); g.get(k).push(b); } return g; };
  const total = (bs) => bs.reduce((a, b) => a + b.x, 0);
  const byAgent = (a) => (perAgent && a !== '-' ? ` by agent ${a}` : '');
  if (on('outflow')) {
    const byPct = dailyLimitUsd > 0 ? (dailyLimitUsd * cfg.outflowPct) / 100 : Infinity;
    const lim = Math.min(byPct, cfg.outflowUsd ?? Infinity);
    if (Number.isFinite(lim)) {
      const w = inWin(st.outflow, cfg.outflowMin);
      const sum = total(w);
      if (micro(sum) > micro(lim)) return { signal: 'outflow', text: `${usd(sum)} paid in ${cfg.outflowMin} min, above ${usd(lim)}${lim === byPct ? ` (${cfg.outflowPct}% of the ${usd(dailyLimitUsd)} daily limit)` : ' (LEEWAY_BREAKER_OUTFLOW_USD)'}`, seqs: evidence(w) };
    }
  }
  if (on('failed_payments')) {
    for (const [, w] of groups(inWin(st.failed, cfg.failedPaymentsMin), (b) => `${perAgent ? b.agent : '*'}|${b.payee}`)) {
      const n = total(w);
      if (n >= cfg.failedPayments) return { signal: 'failed_payments', text: `${n} paid requests to one merchant failed after the authorization was sent, within ${cfg.failedPaymentsMin} min${byAgent(w[0].agent)}`, seqs: evidence(w), ...(perAgent && { agent: w[0].agent }) };
    }
  }
  if (on('new_payees')) {
    const lo = now - cfg.newPayeesMin * MIN;
    const w = st.newPayees.filter((x) => x.ep >= cutoff && x.t > lo && !known(x.cp));
    if (w.length >= cfg.newPayees) return { signal: 'new_payees', text: `${w.length} payments to first-time payees within ${cfg.newPayeesMin} min, none approved by the owner`, seqs: w.slice(-10).map((x) => x.seq) };
  }
  if (on('denials')) {
    for (const [a, w] of groups(inWin(st.denials, cfg.denialsMin), (b) => (perAgent ? b.agent : '*'))) {
      const n = total(w);
      if (n >= cfg.denials) return { signal: 'denials', text: `${n} refused attempts within ${cfg.denialsMin} min${byAgent(a)}`, seqs: evidence(w), ...(perAgent && { agent: a }) };
    }
  }
  return null;
}

/** One line for doctor: what trips the breaker. */
export function breakerSummary(cfg = breakerConfig) {
  const parts = [];
  if (cfg.signals.includes('outflow')) parts.push(`>${cfg.outflowPct}% of the daily limit${cfg.outflowUsd != null ? ` or >$${cfg.outflowUsd}` : ''} in ${cfg.outflowMin} min`);
  if (cfg.signals.includes('failed_payments')) parts.push(`${cfg.failedPayments} failed paid requests to one merchant in ${cfg.failedPaymentsMin} min`);
  if (cfg.signals.includes('new_payees')) parts.push(`${cfg.newPayees} first-time payees in ${cfg.newPayeesMin} min`);
  if (cfg.signals.includes('denials')) parts.push(`${cfg.denials} refusals in ${cfg.denialsMin} min`);
  return parts.join(' · ');
}
