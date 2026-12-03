// Policy engine: the guardrail between an AI agent and money.
// Enforced server-side, so nothing in a prompt can change these limits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const env = process.env;
const list = (v) => (v ? v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : []);
// "api.example.com=5,0xabc...=20" -> { 'api.example.com': 5, '0xabc...': 20 }
const budgets = (v) => Object.fromEntries(list(v).map((p) => {
  const i = p.lastIndexOf('=');
  return [p.slice(0, i).trim(), i > 0 ? Number(p.slice(i + 1)) : NaN];
}).filter(([k, n]) => k && Number.isFinite(n) && n >= 0));

export const policy = {
  dailyLimitUsd: Number(env.LEEWAY_DAILY_LIMIT_USD ?? 50),
  perTxLimitUsd: Number(env.LEEWAY_PER_TX_LIMIT_USD ?? 25),
  hardCapUsd: Number(env.LEEWAY_HARD_CAP_USD ?? 500),
  microAllowanceUsd: Number(env.LEEWAY_MICRO_ALLOWANCE_USD ?? 1),
  maxTxPerHour: Number(env.LEEWAY_MAX_TX_PER_HOUR ?? 20),
  maxMicroPerHour: Number(env.LEEWAY_MAX_MICRO_PER_HOUR ?? 10),
  counterpartyLimits: budgets(env.LEEWAY_COUNTERPARTY_LIMITS),
  allowlist: list(env.LEEWAY_ALLOWLIST),
  denylist: list(env.LEEWAY_DENYLIST),
  requireApproval: (env.LEEWAY_REQUIRE_APPROVAL ?? 'true') !== 'false',
};

// Proof ledger: an append-only JSONL file, one spend per line, each line hash-chained to the one
// before it, so history survives day changes and any edit is caught by verifyLedger().
// LEEWAY_LEDGER is the pre-0.6 daily JSON ledger: only read, once, to import today's entries.
const ledgerFile = env.LEEWAY_LEDGER || path.join(os.homedir(), '.leeway-mcp', 'ledger.json');
const logFile = env.LEEWAY_LEDGER_LOG || path.join(path.dirname(ledgerFile), path.basename(ledgerFile, path.extname(ledgerFile)) + '.jsonl');
const GENESIS = '0'.repeat(64);
const HOUR_MS = 60 * 60 * 1000;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const round = (n) => Number(n.toFixed(6));

// Canonical JSON: keys sorted, no whitespace. The hash covers every field except `hash`.
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');

function readLines() {
  try { return fs.readFileSync(logFile, 'utf8').split('\n').filter((s) => s.trim()); } catch { return []; }
}

// Cross-process lock so two writers never chain onto the same head. A stale lock (crashed writer) expires.
function withLock(fn) {
  const lock = logFile + '.lock';
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true }); } catch { /* raced */ }
      if (i > 500) throw new Error(`ledger is locked: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

// Appends one entry as a single line. Callers hold the lock and pass the current lines.
function append(lines, { at, valueUsd, counterparty, memo }) {
  const last = lines.length ? JSON.parse(lines.at(-1)) : null;
  const entry = { seq: (last?.seq ?? 0) + 1, at, day: dayOf(at), valueUsd, counterparty: String(counterparty || '').toLowerCase(), memo: memo ?? '', prev: last?.hash ?? GENESIS };
  entry.hash = hashOf(entry);
  const line = JSON.stringify(entry);
  fs.appendFileSync(logFile, line + '\n');
  lines.push(line);
  return entry;
}

// Today's entries from a pre-0.6 ledger.json, imported once into an empty log.
function legacyEntries() {
  try {
    const old = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    return old?.day === dayOf(Date.now()) && Array.isArray(old.entries) ? old.entries : [];
  } catch { return []; }
}
function importLegacy(lines) {
  for (const e of legacyEntries()) append(lines, { at: e.at, valueUsd: Number(e.valueUsd) || 0, counterparty: e.counterparty, memo: e.memo });
}

function readLog() {
  let lines = readLines();
  if (!lines.length && legacyEntries().length) withLock(() => { lines = readLines(); if (!lines.length) importLegacy(lines); });
  return lines.map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter((e) => e && typeof e.valueUsd === 'number');
}

// Totals for the UTC day of `now`, per counterparty, and the rolling 60-minute window ending at `now`.
function stateAt(entries, now) {
  const t = new Date(now).getTime(), day = dayOf(t);
  const today = entries.filter((e) => e.day === day);
  const byCounterparty = {};
  for (const e of today) if (e.counterparty) byCounterparty[e.counterparty] = round((byCounterparty[e.counterparty] ?? 0) + e.valueUsd);
  const hour = entries.filter((e) => { const at = Date.parse(e.at); return at > t - HOUR_MS && at <= t; });
  return {
    day, today, byCounterparty,
    spentUsd: round(today.reduce((a, e) => a + e.valueUsd, 0)),
    lastHour: { transactions: hour.length, microPayments: hour.filter((e) => e.valueUsd <= policy.microAllowanceUsd).length },
  };
}

/**
 * Evaluate a proposed spend. `now` (Date or ms) is injectable for tests.
 * @returns {{decision: 'allow'|'needs_approval'|'deny', reasons: string[], remainingTodayUsd: number, counterparty: string, lastHour: {transactions: number, microPayments: number}}}
 */
export function evaluate({ valueUsd, recipient = '', merchant = '', flagged = false, now = Date.now() }) {
  const l = stateAt(readLog(), now);
  const remaining = Math.max(0, policy.dailyLimitUsd - l.spentUsd);
  const who = (merchant || recipient).toLowerCase();
  const reasons = [];
  let decision = 'allow';
  const deny = (r) => { decision = 'deny'; reasons.push(r); };
  const ask = (r) => { if (decision !== 'deny') decision = 'needs_approval'; reasons.push(r); };

  if (!(valueUsd >= 0)) deny('value must be a non-negative number');
  if (flagged) deny('counterparty is flagged as malicious');
  if (who && policy.denylist.includes(who)) deny(`${who} is on the denylist`);
  if (valueUsd > policy.hardCapUsd) deny(`exceeds hard cap of $${policy.hardCapUsd}`);
  if (policy.allowlist.length && who && !policy.allowlist.includes(who) && valueUsd > policy.microAllowanceUsd) {
    deny(`${who} is not on the allowlist`);
  }
  if (decision !== 'deny') {
    const micro = valueUsd <= policy.microAllowanceUsd;
    const microOk = micro && l.spentUsd + valueUsd <= policy.dailyLimitUsd;
    // velocity: a loop of small spends surfaces to a human instead of quietly draining the budget
    if (micro && l.lastHour.microPayments >= policy.maxMicroPerHour) ask(`more than ${policy.maxMicroPerHour} micro-payments in the last hour`);
    if (l.lastHour.transactions >= policy.maxTxPerHour) ask(`more than ${policy.maxTxPerHour} transactions in the last hour`);
    const cap = who ? policy.counterpartyLimits[who] : undefined;
    const spentWho = l.byCounterparty[who] ?? 0;
    if (cap != null && spentWho + valueUsd > cap) ask(`above daily budget for ${who} ($${spentWho.toFixed(2)} of $${cap})`);
    if (microOk && decision === 'allow') {
      reasons.push(`within micro-payment allowance ($${policy.microAllowanceUsd})`);
    } else if (!microOk) {
      if (valueUsd > policy.perTxLimitUsd) ask(`above per-transaction limit of $${policy.perTxLimitUsd}`);
      if (valueUsd > remaining) ask(`above remaining daily budget ($${remaining.toFixed(2)} of $${policy.dailyLimitUsd})`);
      if (decision === 'allow' && policy.requireApproval && valueUsd > policy.microAllowanceUsd) ask('owner requires approval for non-micro spends');
    }
  }
  if (decision === 'allow' && !reasons.length) reasons.push('within all limits');
  return { decision, reasons, remainingTodayUsd: Number(remaining.toFixed(2)), counterparty: who, lastHour: l.lastHour };
}

/** Append a spend to the proof ledger. `counterparty` is the merchant or recipient the policy evaluated. */
export function record({ valueUsd, counterparty = '', memo, now = Date.now() }) {
  const at = new Date(now).toISOString();
  return withLock(() => {
    const lines = readLines();
    if (!lines.length) importLegacy(lines);
    return append(lines, { at, valueUsd: Number(valueUsd) || 0, counterparty, memo });
  });
}

/**
 * Recompute the hash chain. Any edited, removed, reordered or inserted line breaks it.
 * @returns {{ok: boolean, entries: number, firstBadSeq?: number, error?: string, head: string, file: string}} head = hash of the last valid entry
 */
export function verifyLedger() {
  const lines = readLines();
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e = null;
    try { e = JSON.parse(lines[i]); } catch { /* reported below */ }
    const why = !e || typeof e !== 'object' ? 'line is not valid JSON'
      : e.seq !== i + 1 ? `expected seq ${i + 1}, found ${e.seq}`
      : e.prev !== prev ? 'prev does not match the hash of the previous entry'
      : e.hash !== hashOf(e) ? 'hash does not match the entry'
      : null;
    if (why) return { ok: false, entries: lines.length, firstBadSeq: i + 1, error: why, head: prev, file: logFile };
    prev = e.hash;
  }
  return { ok: true, entries: lines.length, head: prev, file: logFile };
}

/** Spend today (UTC day), per-day totals for the last `days` days (max 30), current hour counts and the active policy. */
export function report({ days = 1, now = Date.now() } = {}) {
  const all = readLog();
  const l = stateAt(all, now);
  const n = Math.min(30, Math.max(1, Math.floor(days) || 1));
  const history = Array.from({ length: n }, (_, i) => {
    const day = dayOf(new Date(now).getTime() - i * 24 * HOUR_MS);
    const es = all.filter((e) => e.day === day);
    return { day, spentUsd: round(es.reduce((a, e) => a + e.valueUsd, 0)), transactions: es.length };
  });
  const counterparties = Object.fromEntries(Object.entries(l.byCounterparty).map(([k, v]) => [k, { spentUsd: v, ...(policy.counterpartyLimits[k] != null && { limitUsd: policy.counterpartyLimits[k] }) }]));
  return {
    day: l.day, spentUsd: l.spentUsd, remainingUsd: Math.max(0, policy.dailyLimitUsd - l.spentUsd),
    entries: l.today.map(({ seq, at, valueUsd, counterparty, memo }) => ({ seq, at, valueUsd, counterparty, memo })),
    counterparties,
    lastHour: { ...l.lastHour, maxTransactions: policy.maxTxPerHour, maxMicroPayments: policy.maxMicroPerHour },
    history,
    ledger: { file: logFile, entries: all.length, head: all.at(-1)?.hash ?? GENESIS },
    policy,
  };
}
