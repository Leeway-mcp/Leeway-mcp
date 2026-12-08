// The policy playground's model, without the DOM: the payment form as a `policy test` input, the history it implies,
// the decision (the engine's fixtureInput + applyRules, exactly as `leeway-mcp policy test` runs a case), the budget
// figures read from the engine's trace, and the share link (the policy and payment in the URL fragment, which a
// browser never sends to a server). server/test/policy-playground.js runs it in Node against server/src.

export const EMPTY_INDEX = { known: false, listed: '', pay_to_matches: '', uptime_7d: '', returned_402_7d: '', age_days: '', price_changes_30d: '', payers_24h: '', flags: '' };
export const EMPTY_FORM = {
  action: '', chain: '', amount: '', counterparty: '', agent: '', at: '', asset: '', protocol: '', contract: '', method: '', slippage: '',
  parties: '', index: { ...EMPTY_INDEX }, base: 'allow', spentToday: '', history: '',
};
// which form fields an action has (the rest are left out of the input, as execution never states them)
const FIELDS = {
  asset: ['', 'transfer', 'contract_call', 'revoke', 'swap', 'x402', 'permit'],
  contract: ['', 'contract_call', 'revoke'],
  method: ['', 'contract_call', 'revoke'],
  slippage: ['', 'swap'],
  protocol: ['x402'],
  index: ['x402'],
};
/** Whether the form shows `field` for `action` ('' is an action of unknown type: every field). */
export const hasField = (field, action) => !FIELDS[field] || FIELDS[field].includes(action ?? '');

const s = (v) => String(v ?? '').trim();
const list = (v) => s(v).split(/[\s,]+/).filter(Boolean);
const num = (v, what) => {
  const t = s(v);
  if (!/^[+]?(\d+(\.\d*)?|\.\d+)$/.test(t)) throw new Error(`${what}: enter a number from 0 (got "${t}")`);
  return Number(t);
};
const ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The payment form as a `policy test` input ({ action, chain, counterparty, parties, agent, value_usd, at, asset,
 * contract, method, slippage_bps, protocol, x402_index }). A field left empty is left out, so the engine treats it as
 * unknown, which fails closed for a restricting rule, as on the server. Throws an Error with a readable message.
 */
export function formInput(f) {
  const a = s(f.action);
  const out = {};
  if (a) out.action = a;
  if (s(f.chain)) out.chain = s(f.chain);
  if (s(f.counterparty)) out.counterparty = s(f.counterparty);
  const parties = list(f.parties);
  if (parties.length) out.parties = parties;
  if (s(f.agent)) out.agent = s(f.agent);
  if (s(f.amount) === '') throw new Error('Amount: enter the payment in USD (0 for an action that moves no value)');
  out.value_usd = num(f.amount, 'Amount (USD)');
  if (s(f.at)) {
    if (!ZONE_RE.test(s(f.at))) throw new Error(`Time: give an ISO time with its zone, like 2026-12-02T15:00:00Z (got "${s(f.at)}"); leave it empty for an unknown time`);
    out.at = s(f.at);
  }
  if (hasField('asset', a)) { const x = list(f.asset); if (x.length) out.asset = x.length === 1 ? x[0] : x; }
  if (hasField('contract', a) && s(f.contract)) out.contract = s(f.contract);
  if (hasField('method', a) && s(f.method)) out.method = s(f.method);
  if (hasField('slippage', a) && s(f.slippage)) out.slippage_bps = num(f.slippage, 'Slippage (bps)');
  if (hasField('protocol', a) && s(f.protocol)) out.protocol = s(f.protocol);
  if (hasField('index', a) && f.index?.known) {
    const ix = {};
    for (const k of ['listed', 'pay_to_matches']) if (f.index[k] === 'true' || f.index[k] === 'false') ix[k] = f.index[k] === 'true';
    for (const k of ['uptime_7d', 'returned_402_7d', 'age_days', 'price_changes_30d', 'payers_24h']) if (s(f.index[k])) ix[k] = num(f.index[k], `x402 index ${k}`);
    // flags: empty is unknown, "none" is a known empty list, else the pattern ids
    if (s(f.index.flags).toLowerCase() === 'none') ix.flags = [];
    else if (s(f.index.flags) !== '') ix.flags = list(f.index.flags);
    out.x402_index = ix;
  }
  return out;
}

/**
 * Earlier payments the budgets count, as `policy test` history inputs: the "Earlier payments" JSON list, then one
 * payment of `spentToday` USD like this one (same action, chain, counterparty, agent, assets) at the same time, so it
 * falls in the same day, week and month as the payment in every time zone.
 */
export function formHistory(f, input, parseStrictJson) {
  const out = [];
  if (s(f.history)) {
    const p = parseStrictJson(f.history);
    if (p.error) throw new Error(`Earlier payments: ${p.error}`);
    if (!Array.isArray(p.value)) throw new Error('Earlier payments: expected a JSON list of payments ([{ "action": "x402", "value_usd": 1, "at": "..." }, ...])');
    out.push(...p.value);
  }
  if (s(f.spentToday)) {
    const v = num(f.spentToday, 'Spent today (USD)');
    if (v > 0) out.push({ ...input, value_usd: v });
  }
  return out;
}

/**
 * The decision for a form against a validated policy (doc), as `policy test` computes a case: fixtureInput on the
 * payment and on each history entry, then applyRules with the environment's decision as base.
 * @returns {{input: object, history: object[], res: {decision: string, matched: object[], trace: object[], reasons: string[]}}}
 */
export function decide(engine, doc, f) {
  const raw = formInput(f);
  const input = engine.fixtureInput(raw, 'payment');
  const history = formHistory(f, raw, engine.parseStrictJson).map((h, k) => engine.fixtureInput(h, `earlier payment ${k + 1}`));
  const base = ['allow', 'needs_approval', 'deny'].includes(f.base) ? f.base : 'allow';
  const res = engine.applyRules(doc, input, { base, history });
  return { raw, input, history, res };
}

const r6 = (n) => Number(Number(n).toFixed(6));
/**
 * The budget figures of every matched rule with a budget, from the engine's trace: the limit, what was spent in the
 * window before this payment, this payment, and what is left after it (negative: over by that much).
 */
export function budgetRows(res, valueUsd) {
  const rows = [];
  for (const t of res.trace) {
    if (!t.matched || !t.budget) continue;
    const b = t.budget;
    const per = b.per ? ` per ${b.per.join(' and ')}` : '';
    if (b.per_tx_usd != null) rows.push({ rule: t.rule, kind: 'per payment', limit: b.per_tx_usd, spent: null, value: valueUsd, left: r6(b.per_tx_usd - valueUsd), effect: t.effect });
    if (b.daily_usd != null) rows.push({ rule: t.rule, kind: `day${per}`, limit: b.daily_usd, spent: b.spent_today_usd, value: valueUsd, left: r6(b.daily_usd - b.spent_today_usd - valueUsd), effect: t.effect });
    for (const [k, kind] of [['weekly_usd', 'week'], ['monthly_usd', 'month']]) {
      if (b[k] == null) continue;
      const label = b.window === 'rolling' ? `last ${kind === 'week' ? 7 : 30} days` : kind;
      rows.push({ rule: t.rule, kind: `${label}${per}`, limit: b[k], spent: b[`spent_${kind}_usd`], value: valueUsd, left: r6(b[k] - b[`spent_${kind}_usd`] - valueUsd), effect: t.effect });
    }
  }
  return rows;
}

/** $2, $1.20, $0.005: the engine's own money format (cents always shown, sub-cent prices kept). */
export const usd = (n) => { const t = String(Number(Number(n).toFixed(6))); const [i, d] = t.split('.'); return (Number(n) < 0 ? '-$' + i.slice(1) : '$' + i) + (d == null ? '' : `.${d.padEnd(2, '0')}`); };

/** A form filled from a `policy test` case input (and its history), for the example payments of a template. */
export function formFromCase(c) {
  const i = c?.input ?? {};
  const f = { ...EMPTY_FORM, index: { ...EMPTY_INDEX } };
  f.action = i.action ?? '';
  f.chain = i.chain ?? '';
  f.counterparty = i.counterparty ?? '';
  f.parties = Array.isArray(i.parties) ? i.parties.join(', ') : (i.parties ?? '');
  f.agent = i.agent ?? '';
  f.amount = i.value_usd != null ? String(i.value_usd) : '';
  f.at = i.at ?? '';
  f.asset = Array.isArray(i.asset) ? i.asset.join(', ') : (i.asset ?? '');
  f.contract = i.contract ?? '';
  f.method = i.method ?? '';
  f.slippage = i.slippage_bps != null ? String(i.slippage_bps) : '';
  f.protocol = i.protocol ?? '';
  if (i.x402_index && typeof i.x402_index === 'object') {
    f.index.known = true;
    for (const [k, v] of Object.entries(i.x402_index)) f.index[k] = Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : String(v);
  }
  f.base = c?.base ?? 'allow';
  f.history = Array.isArray(c?.history) && c.history.length ? JSON.stringify(c.history, null, 1) : '';
  return f;
}

/**
 * The order "Try an example" walks a template's cases in: one case of each decision first (needs_approval, deny, allow,
 * then any other), so the first presses show different outcomes, then the rest; within a decision, file order.
 * @returns {number[]} indexes into `cases`, each once
 */
export function exampleOrder(cases) {
  const groups = { needs_approval: [], deny: [], allow: [], other: [] };
  cases.forEach((c, i) => { const d = c?.expect?.decision; (Object.hasOwn(groups, d) && d !== 'other' ? groups[d] : groups.other).push(i); });
  const out = [];
  const depth = Math.max(0, ...Object.values(groups).map((g) => g.length));
  for (let k = 0; k < depth; k++) for (const g of Object.values(groups)) if (k < g.length) out.push(g[k]);
  return out;
}

/* ---------------- template link: #t=<template>[&c=<case index>] ---------------- */
// Short, stable deep links for docs (docs/POLICY.md, the templates README; generated by server/scripts/sync-site.mjs):
// they name a shipped template, so they never go stale the way a link carrying the policy text would.
export const PLAYGROUND_URL = 'https://leeway.icu/playground.html';
/** The template (and case index) a fragment names, or null when it is not a template link. */
export function parseTemplateLink(fragment) {
  const m = /^#?t=([a-z0-9][a-z0-9-]{0,63})(?:&c=(\d{1,4}))?$/.exec(String(fragment ?? ''));
  return m ? { template: m[1], case: m[2] == null ? null : Number(m[2]) } : null;
}
/** The deep link that opens `template` (optionally at case `i`) in the playground. */
export const templateLink = (template, i = null, base = PLAYGROUND_URL) => `${base}#t=${template}${i == null ? '' : `&c=${i}`}`;

/* ---------------- share link: #p=<z|j>.<base64url> ---------------- */
const MAX_FRAGMENT = 300000;
/** A shared link inflates to at most this many bytes: decompression is read chunk by chunk and stops past it. */
export const MAX_SHARE_BYTES = 1024 * 1024;
/** The largest policy a shared link may carry: the server's limit for a policy file (64 KB, UTF-8 bytes). */
export const MAX_SHARED_POLICY = 64 * 1024;
const b64u = (bytes) => { let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (t) => { const bin = atob(t.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (t.length % 4)) % 4)); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
async function pipe(bytes, stream) {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}
const TOO_LARGE = Symbol('too large');
/** Inflates `bytes` (deflate-raw) chunk by chunk; throws TOO_LARGE as soon as the output passes `max` bytes. */
async function inflateBounded(bytes, max) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { reader.cancel().catch(() => {}); throw TOO_LARGE; }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}
/** The fragment (without "#") that carries the policy text and the form. Compressed when the browser can. */
export async function encodeShare(policy, form) {
  const json = new TextEncoder().encode(JSON.stringify({ v: 1, policy: String(policy), form }));
  if (typeof CompressionStream === 'function') {
    try { return `p=z.${b64u(await pipe(json, new CompressionStream('deflate-raw')))}`; } catch { /* plain below */ }
  }
  return `p=j.${b64u(json)}`;
}
/** The policy and form a fragment carries, or null when it carries none. Throws with a readable message when broken. */
export async function decodeShare(fragment) {
  const m = /^#?p=([zj])\.([A-Za-z0-9_-]+)$/.exec(String(fragment ?? ''));
  if (!m) return null;
  if (m[2].length > MAX_FRAGMENT) throw new Error('the shared link is too long');
  let bytes;
  try { bytes = unb64u(m[2]); } catch { throw new Error('the shared link is damaged (not base64url)'); }
  if (m[1] === 'z') {
    if (typeof DecompressionStream !== 'function') throw new Error('this browser cannot read compressed links (no DecompressionStream)');
    try { bytes = await inflateBounded(bytes, MAX_SHARE_BYTES); } catch (e) {
      if (e === TOO_LARGE) throw new Error(`the shared link is too large once decompressed (over ${MAX_SHARE_BYTES / 1024 / 1024} MB)`);
      throw new Error('the shared link is damaged (it does not decompress)');
    }
  }
  if (bytes.byteLength > MAX_SHARE_BYTES) throw new Error(`the shared link is too large (over ${MAX_SHARE_BYTES / 1024 / 1024} MB)`);
  let v;
  try { v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new Error('the shared link is damaged (not JSON)'); }
  if (!v || v.v !== 1 || typeof v.policy !== 'string' || !v.form || typeof v.form !== 'object') throw new Error('the shared link is not a policy playground link');
  const policyBytes = new TextEncoder().encode(v.policy).byteLength;
  if (policyBytes > MAX_SHARED_POLICY) throw new Error(`the shared policy is ${Math.ceil(policyBytes / 1024)} KB, above the 64 KB a policy file may have`);
  const form = { ...EMPTY_FORM, index: { ...EMPTY_INDEX } };
  for (const k of Object.keys(EMPTY_FORM)) if (k !== 'index' && v.form[k] != null) form[k] = String(v.form[k]);
  if (v.form.index && typeof v.form.index === 'object') for (const k of Object.keys(EMPTY_INDEX)) if (v.form.index[k] != null) form.index[k] = k === 'known' ? Boolean(v.form.index[k]) : String(v.form.index[k]);
  return { policy: v.policy, form };
}
