// Policy Lab, the part without DOM (tested in Node: test/*.mjs). It reads what the owner brings (a ledger, a draft
// policy), and turns the engine's replay (site/app/engine/replay-engine.js, decisions from leeway-mcp's own policy code)
// into what a team lead asks before tightening limits: what would have been held, refused or let through, on which day
// a limit would have been hit, and why each decision came out as it did. It decides nothing itself.
import { detect, verifyLedgerText, parseExport, sumDecimal, centsHalfUp, decimalString, sha256Hex } from '../insights/model.js';
import { FIELD, FIELD_KEYS } from '../policy/fields.js';
import { envOf, policyTextOf, normalizeSetup, readShareToken, shareToken, SHARE_PREFIX } from '../policy/model.js';
import { ruleOf, decidedBy, settingKeys, SHORT } from './rules.js';

export const MAX_BYTES = 32 * 1024 * 1024;
export const MAX_ACTIONS = 20_000; // past this, the replay starts later (said on screen)
export const DAY = 86_400_000;
export const RANGES = Object.freeze([['7', '7 days'], ['14', '14 days'], ['30', '30 days'], ['all', 'All']]);
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const clip = (v, n = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, n);
export const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/* ---------------- the ledger ---------------- */

/** Export rows (leeway-mcp ledger export) as ledger-like entries: fewer facts, so every action is approximate. */
export function entriesFromRows(rows) {
  const out = [];
  for (const r of rows) {
    if (!isObj(r)) continue;
    const at = Date.parse(r.time_utc);
    if (!Number.isFinite(at)) continue;
    const kind = String(r.kind ?? '');
    const usd = Number(r.usd_value);
    const tool = /x402/i.test(String(r.action ?? '')) ? 'x402' : /mpp/i.test(String(r.action ?? '')) ? 'mpp' : 'tx';
    const base = { seq: Number.isSafeInteger(r.seq) ? r.seq : null, at: new Date(at).toISOString(), tool, ...(r.chain && { chain: String(r.chain) }), ...(r.asset && { asset: String(r.asset) }), counterparty: String(r.counterparty ?? '').toLowerCase(), ...(r.agent && r.agent !== 'default' && { agentId: String(r.agent) }) };
    const ab = String(r.approved_by ?? '');
    const rules = String(r.policy_rules ?? '').split(' | ').map((x) => x.trim()).filter(Boolean);
    if ((kind === 'spend' || kind === 'mandate_used') && Number.isFinite(usd)) out.push({ ...base, ...(kind === 'mandate_used' && { kind }), valueUsd: usd, ...(/^approval:(\S+)/.test(ab) && { approval: /^approval:(\S+)/.exec(ab)[1] }), ...(/^session:(\S+)/.test(ab) && { session: /^session:(\S+)/.exec(ab)[1] }), ...(/^grant:(\S+)/.test(ab) && { grant: /^grant:(\S+)/.exec(ab)[1] }) });
    else if (kind === 'approval_requested') out.push({ ...base, kind, usd: Number.isFinite(usd) ? usd : 0, approval: /^requested (\S+)/.exec(ab)?.[1], reasons: rules });
    else if (kind === 'approval_decided') { const m = /^(approved|denied) (\S+)/.exec(ab); if (m) out.push({ ...base, kind, approval: m[2], decision: m[1] === 'approved' ? 'approve' : 'deny' }); }
    else if (kind === 'policy_denied') out.push({ ...base, kind, usd: Number.isFinite(usd) ? usd : 0, reasons: rules });
  }
  return out;
}

/**
 * Reads a ledger the owner opened or pasted. -> { kind, entries, integrity, approximate, note }. ledger.jsonl is checked
 * entry by entry on the phone (the hash chain, insights/model.js verifyLedgerText); a ledger that does not verify is not
 * replayed. An export is read from its rows (checked against its own totals by Insights' rules).
 */
export async function readLedger(text, { sha = sha256Hex } = {}) {
  if (String(text ?? '').length > MAX_BYTES) throw new Error('This file is larger than 32 MB.');
  const kind = detect(text);
  if (kind === 'ledger') {
    const v = await verifyLedgerText(text, { sha });
    if (!v.ok) return { kind, entries: [], integrity: { verified: false, entries: v.count, firstBadSeq: v.firstBadSeq, detail: `The hash chain breaks at entry ${v.firstBadSeq}: ${v.error}. A ledger that does not verify is not replayed.` } };
    return { kind, entries: v.entries, integrity: { verified: true, entries: v.count, head: v.head, detail: v.count ? `All ${v.count} entries chain to entry 1, checked on this phone.` : 'The ledger is empty.' } };
  }
  if (kind === 'export-json' || kind === 'export-ndjson' || kind === 'export-csv') {
    const x = parseExport(text, kind);
    const broken = x.header?.ledger?.verified === false;
    const spendRows = x.rows.filter((r) => r.kind === 'spend' || r.kind === 'mandate_used');
    const totalsOk = x.totals?.usd_exact == null || sumDecimal(spendRows.map((r) => String(r.usd_value ?? ''))) === String(x.totals.usd_exact);
    const ok = !broken && totalsOk;
    return { kind, entries: ok ? entriesFromRows(x.rows) : [], approximate: true, integrity: { verified: ok && Boolean(x.header?.ledger?.verified), entries: x.rows.length, detail: broken ? 'This export was made from a ledger that FAILS verification: not replayed.' : !totalsOk ? 'The rows do not add up to the export\'s own total: the file was changed. Not replayed.' : 'A ledger export: its rows carry fewer facts than ledger.jsonl (no pay-to address, no session host), so every action is replayed as approximate. Open ledger.jsonl for an exact replay.' } };
  }
  if (kind === 'export-pdf') throw new Error('A PDF export cannot be replayed. Open ledger.jsonl, or export as JSON.');
  if (kind === 'manifest' || kind === 'head') throw new Error('This is not the ledger itself. Open ledger.jsonl (in ~/.leeway-mcp).');
  throw new Error('This is not a Leeway ledger or ledger export.');
}

/** The entries to replay: the last MAX_ACTIONS actions' worth, from a UTC day boundary. -> { entries, cut } */
export function boundEntries(entries, max = MAX_ACTIONS) {
  let n = 0, cutAt = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (typeof e.valueUsd === 'number' || e.kind === 'approval_requested' || e.kind === 'policy_denied') n++;
    if (n > max) { cutAt = i; break; }
  }
  if (cutAt < 0) return { entries, cut: null };
  const day = dayOf(Date.parse(entries[cutAt].at));
  const start = entries.findIndex((e, i) => i > cutAt && dayOf(Date.parse(e.at)) > day);
  return { entries: entries.slice(start < 0 ? cutAt + 1 : start), cut: { before: start < 0 ? entries[cutAt].at : entries[start].at } };
}

/* ---------------- the draft policy ---------------- */

// Settings the replay passes to the engine: the Policy Builder's limits and lists, and the few other policy settings
const NOT_REPLAYED = Object.freeze({
  LEEWAY_UNATTENDED: 'unattended mode is applied by the executor, not the policy (not replayed)',
  LEEWAY_PROFILE: 'which tools the agent has, not a decision', LEEWAY_TOOLS: 'which tools the agent has, not a decision',
  LEEWAY_EXECUTION: 'whether Leeway signs at all, not a decision', LEEWAY_EXECUTION_CHAINS: 'where Leeway signs, not a decision (use a policy file chain rule)',
  LEEWAY_RADAR_PAUSE_ON: 'the spend radar pause is not replayed', LEEWAY_RADAR_PAUSE_MIN: 'the spend radar pause is not replayed',
  LEEWAY_AGENT_SELF_STOP: 'the agent\u2019s own stop is not a policy decision',
});
const EXTRA = ['LEEWAY_SANCTIONS', 'LEEWAY_MALICIOUS_LIST', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_GRANT_MAX_USD'];
export const POLICY_KEYS = Object.freeze([...FIELD_KEYS.filter((k) => !NOT_REPLAYED[k]), ...EXTRA]);
const POLICY_KEY = new Set(POLICY_KEYS);

/** Keeps what the replay uses: { env, ignored: [{ key, why }] }. */
export function cleanEnv(raw) {
  const env = {}, ignored = [];
  for (const [k0, v] of Object.entries(isObj(raw) ? raw : {})) {
    const k = String(k0).trim();
    if (!/^LEEWAY_[A-Z0-9_]+$/.test(k)) continue;
    const t = String(v ?? '').trim();
    if (POLICY_KEY.has(k)) { if (t && t.length <= 2000 && !/[\u0000-\u001f]/.test(t)) env[k] = t; continue; }
    if (k === 'LEEWAY_POLICY_FILE') continue; // the file itself is what counts: paste it as well
    ignored.push({ key: k, why: NOT_REPLAYED[k] ?? 'not a policy setting the Lab replays (state, network, owner channels: the Lab supplies its own)' });
  }
  return { env, ignored };
}
const unquote = (v) => { const t = v.trim(); return /^(["']).*\1$/.test(t) ? t.slice(1, -1) : t.replace(/\s+#.*$/, ''); };
/** KEY=value lines (an env file, `export KEY=value`, comments) -> object. */
export function envLines(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?(LEEWAY_[A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = unquote(m[2]);
  }
  return out;
}
/** A policy file (leeway.policy.json) by shape: an object with a rules list. */
const isPolicyDoc = (o) => isObj(o) && Array.isArray(o.rules);
/**
 * A draft from pasted text: a Policy Builder link or token, the MCP client config ("mcpServers"), an env file, or a
 * policy file. -> { env?, policyText?, setup?, ignored, source } (env undefined: the text held only a policy file).
 */
export function readPolicyText(text) {
  const t = String(text ?? '').replace(/^\ufeff/, '').trim();
  if (!t) throw new Error('Nothing to read.');
  if (t.length > 256 * 1024) throw new Error('This is larger than a policy (256 KB).');
  const tok = new RegExp(`${SHARE_PREFIX.replace('.', '\\.')}[A-Za-z0-9_-]{2,6000}`).exec(t)?.[0];
  if (tok && !t.startsWith('{')) {
    const setup = readShareToken(tok);
    if (!setup) throw new Error('This Policy Builder link could not be read.');
    return { ...fromSetup(setup), source: 'Policy Builder link' };
  }
  if (t.startsWith('{')) {
    let o;
    try { o = JSON.parse(t); } catch (e) { throw new Error(`Not valid JSON: ${String(e.message).slice(0, 80)}`); }
    if (isPolicyDoc(o)) return { policyText: `${JSON.stringify(o, null, 2)}\n`, ignored: [], source: 'policy file' };
    const servers = isObj(o.mcpServers) ? Object.values(o.mcpServers) : [];
    const env = servers.map((s) => s?.env).find((e) => isObj(e) && Object.keys(e).some((k) => k.startsWith('LEEWAY_'))) ?? (Object.keys(o).some((k) => k.startsWith('LEEWAY_')) ? o : null);
    if (!env) throw new Error('No LEEWAY_* settings and no policy rules in this JSON.');
    return { ...cleanEnv(env), source: servers.length ? 'MCP client config' : 'settings (JSON)' };
  }
  const lines = envLines(t);
  if (!Object.keys(lines).length) throw new Error('No LEEWAY_* settings found. Paste the env block, a Policy Builder link, or leeway.policy.json.');
  return { ...cleanEnv(lines), source: 'env file' };
}
/** A Policy Builder setup as a draft. */
export function fromSetup(setup) {
  const s = normalizeSetup(setup);
  const { env, ignored } = cleanEnv(envOf(s));
  return { env, policyText: policyTextOf(s), setup: s, ignored };
}
/** The Policy Builder setup that writes exactly this draft, or null (then no builder link is offered). */
export function setupOf(draft) {
  if (draft.setup) return draft.setup;
  const s = normalizeSetup({ env: draft.env });
  const back = fromSetup(s);
  return JSON.stringify(back.env) === JSON.stringify(draft.env) && back.policyText === (draft.policyText || '') ? s : null;
}
/** The draft's settings as KEY=value lines: what the Lab exports, and what Explain quotes by line. */
export function envText(env) {
  const keys = POLICY_KEYS.filter((k) => env[k] != null);
  return `# Leeway policy settings (Policy Lab). Put them in the MCP client config env; a config file can only tighten.\n${keys.map((k) => `${k}=${env[k]}`).join('\n')}${keys.length ? '\n' : ''}`;
}
/** A short, stable label for a draft ("$5 a payment · $25 a day · denylist 1"). */
export function draftLabel(d) {
  const e = d.env ?? {};
  const parts = [];
  if (e.LEEWAY_PER_TX_LIMIT_USD) parts.push(`$${e.LEEWAY_PER_TX_LIMIT_USD} a payment`);
  if (e.LEEWAY_DAILY_LIMIT_USD) parts.push(`$${e.LEEWAY_DAILY_LIMIT_USD} a day`);
  if (e.LEEWAY_REQUIRE_APPROVAL) parts.push(e.LEEWAY_REQUIRE_APPROVAL === 'false' ? 'no approval rule' : 'approval required');
  if (e.LEEWAY_DENYLIST) parts.push(`denylist ${e.LEEWAY_DENYLIST.split(',').filter(Boolean).length}`);
  if (e.LEEWAY_ALLOWLIST) parts.push(`allowlist ${e.LEEWAY_ALLOWLIST.split(',').filter(Boolean).length}`);
  if (d.policyText) parts.push('policy file');
  return parts.join(' · ') || 'Leeway defaults';
}

/* ---------------- the comparison ---------------- */

/** What happened to an action: paid (by the policy, a session or kept), asked (held, then paid after the owner approved), held (not paid), refused. */
export const stateOfRecorded = (a) => (a.recorded.outcome === 'paid' ? (a.recorded.via === 'approval' ? 'asked' : 'paid') : a.recorded.outcome);
export const stateOfResult = (r) => (!r ? null : r.outcome === 'paid' ? (r.paid?.after === 'approval' ? 'asked' : 'paid') : r.outcome);
export const STATE_LABEL = Object.freeze({ paid: 'Paid', asked: 'Asked you, then paid', held: 'Held for you', refused: 'Refused' });
export const CHANGE = Object.freeze({
  'paid>asked': 'would have asked you first', 'paid>held': 'would have been held for you', 'paid>refused': 'would have been refused',
  'asked>paid': 'would have gone through without asking you', 'asked>refused': 'would have been refused instead of asking you', 'asked>held': 'would have been held for you',
  'held>paid': 'would have gone through without asking you', 'held>refused': 'would have been refused instead of asking you', 'held>asked': 'would have been held for you',
  'refused>paid': 'would have gone through', 'refused>asked': 'would have asked you instead of refusing', 'refused>held': 'would have asked you instead of refusing',
});
export const FILTERS = Object.freeze([['all', 'All'], ['held', 'Held'], ['refused', 'Refused'], ['through', 'Allowed'], ['kept', 'Kept']]);
const usdOf = (a) => a.recorded.paid?.usd ?? a.usd ?? 0;
const exact = (xs) => sumDecimal(xs.map((x) => (typeof x === 'number' ? decimalString(x) : String(x))));
const money = (xs) => { const e = exact(xs); return { usd_exact: e, usd: Number(centsHalfUp(e)) }; };

/** The window [from, to] of a range key ('7' | '14' | '30' | 'all') ending at the ledger's last day. */
export function windowOf(plan, key) {
  const last = plan.last ?? Date.now();
  const end = Date.parse(`${dayOf(last)}T00:00:00Z`) + DAY - 1;
  if (key === 'all' || plan.first == null) return { from: plan.first ?? end - DAY + 1, to: end };
  return { from: Math.max(Date.parse(`${dayOf(plan.first)}T00:00:00Z`), end + 1 - Number(key) * DAY), to: end };
}

/** The first action of a UTC day the draft stopped on a daily limit (the env daily budget or a policy file daily budget). */
const dailyHit = (r) => (r?.reasons ?? []).some((x) => { const k = ruleOf(x); return k.rule === 'daily' || (k.rule === 'policy_file' && /above its daily budget/.test(x)); });

/**
 * The comparison of the ledger's record and the replay of a draft, over a window. -> {
 *   window, counts: {actions, replayed, approximate, kept}, before: {paid, asked, held, refused}, after: {...} (count, usd),
 *   changes: [{ i, from, to, key, label, usd, t, rule }], groups: { 'paid>held': {count, usd} ... }, days: [...],
 *   capHits: [{ day, t, i }], broken: n (paid before, refused now), headline: [text], kept: [i] }
 */
export function compare(plan, out, { from = -Infinity, to = Infinity } = {}) {
  const S = () => ({ paid: [], asked: [], held: [], refused: [] });
  const before = S(), after = S();
  const changes = [], kept = [], capHits = [], days = new Map();
  const counts = { actions: 0, replayed: 0, approximate: 0, kept: 0, caveat: 0 };
  const day = (t) => { const k = dayOf(t); if (!days.has(k)) days.set(k, { day: k, before: [], after: [], held: [0, 0], refused: [0, 0], cap: null, limit: null }); return days.get(k); };
  const seenCap = new Set();
  // every UTC day of the window is on the chart, a day without actions too (from the ledger's first day at most)
  if (Number.isFinite(to) && plan.first != null) for (let t = Math.max(Date.parse(`${dayOf(Number.isFinite(from) ? from : plan.first)}T00:00:00Z`), Date.parse(`${dayOf(plan.first)}T00:00:00Z`)); t <= to; t += DAY) day(t);
  for (let i = 0; i < plan.actions.length; i++) {
    const a = plan.actions[i], r = out.results[i];
    if (a.t < from || a.t > to || !r) continue;
    counts.actions++;
    if (a.status === 'kept' || !r.replayed) { counts.kept++; kept.push(i); } else { counts.replayed++; if (a.status === 'approximate') counts.approximate++; if (r.caveat) counts.caveat++; }
    const s0 = stateOfRecorded(a), s1 = r.replayed ? stateOfResult(r) : s0;
    const usd0 = s0 === 'paid' || s0 === 'asked' ? usdOf(a) : a.usd ?? 0;
    const usd1 = s1 === 'paid' || s1 === 'asked' ? (r.paid?.usd ?? usdOf(a)) : a.usd ?? 0;
    before[s0].push(usd0); after[s1].push(usd1);
    const d = day(a.t);
    if (s0 === 'paid' || s0 === 'asked') d.before.push(usd0);
    if (s1 === 'paid' || s1 === 'asked') d.after.push(usd1);
    if (s0 === 'held') d.held[0]++; if (s1 === 'held') d.held[1]++;
    if (s0 === 'refused') d.refused[0]++; if (s1 === 'refused') d.refused[1]++;
    if (r.before?.dailyLimitUsd != null) d.limit = r.before.dailyLimitUsd;
    if (r.replayed && dailyHit(r) && !seenCap.has(d.day)) { seenCap.add(d.day); d.cap = a.t; capHits.push({ day: d.day, t: a.t, i }); }
    if (r.replayed && s0 !== s1) {
      const key = `${s0}>${s1}`;
      const top = decidedBy(r.decision, r.reasons).deciding[0];
      changes.push({ i, from: s0, to: s1, key, label: CHANGE[key], usd: a.usd ?? 0, t: a.t, rule: top?.rule ?? null, counterparty: a.counterparty });
    }
  }
  const tot = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { count: v.length, ...money(v) }]));
  const groups = {};
  for (const c of changes) { const g = groups[c.key] ?? { count: 0, values: [], rules: new Map() }; g.count++; g.values.push(c.usd); g.rules.set(c.rule, (g.rules.get(c.rule) ?? 0) + 1); groups[c.key] = g; }
  for (const g of Object.values(groups)) { Object.assign(g, money(g.values)); g.topRule = [...g.rules].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null; delete g.values; delete g.rules; }
  const dayList = [...days.values()].sort((x, y) => x.day.localeCompare(y.day)).map((d) => ({ day: d.day, before: money(d.before), after: money(d.after), held: d.held, refused: d.refused, cap: d.cap, limit: d.limit }));
  const broken = changes.filter((c) => (c.from === 'paid' || c.from === 'asked') && c.to === 'refused').length;
  const res = { window: { from, to }, counts, before: tot(before), after: tot(after), changes, groups, days: dayList, capHits, broken, kept };
  res.headline = headline(res);
  return res;
}
export const usdText = (n) => `$${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const timeText = (t) => { const d = new Date(t); return `${d.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} at ${d.toISOString().slice(11, 16)}`; };
/** The summary sentences, from the comparison's own figures (nothing else). */
export function headline(c) {
  const L = [];
  const g = (...keys) => keys.reduce((s, k) => ({ count: s.count + (c.groups[k]?.count ?? 0), values: [...s.values, c.groups[k]?.usd_exact ?? '0'] }), { count: 0, values: [] });
  const held = g('paid>held', 'paid>asked', 'asked>held');
  if (held.count) L.push({ tone: 'hold', text: `${plural(held.count, 'payment')} would have been held for you (${usdText(Number(centsHalfUp(exact(held.values))))})` });
  const refused = g('paid>refused', 'asked>refused', 'held>refused');
  if (refused.count) {
    const rules = new Map();
    for (const x of c.changes) if (x.to === 'refused') rules.set(x.rule, (rules.get(x.rule) ?? 0) + 1);
    const top = [...rules].sort((a, b) => b[1] - a[1])[0]?.[0];
    L.push({ tone: 'no', text: `${refused.count} refused${top && SHORT[top] ? ` (${rules.size > 1 ? 'mostly ' : ''}${SHORT[top]})` : ''}` });
  }
  const through = g('held>paid', 'asked>paid', 'refused>paid');
  if (through.count) L.push({ tone: 'ok', text: `${plural(through.count, 'payment')} would have gone through without you (${usdText(Number(centsHalfUp(exact(through.values))))})` });
  const asked = g('refused>asked', 'refused>held');
  if (asked.count) L.push({ tone: 'hold', text: `${plural(asked.count, 'refusal')} would have asked you instead` });
  if (c.capHits.length) L.push({ tone: 'gold', text: `Daily cap hit on ${c.capHits.slice(0, 2).map((h) => timeText(h.t)).join(' and on ')}${c.capHits.length > 2 ? ` and ${plural(c.capHits.length - 2, 'more day')}` : ''} (UTC)` });
  L.push(c.broken ? { tone: 'no', text: `${plural(c.broken, 'payment')} your agents made would have been refused: they would have seen errors there` } : { tone: 'ok', text: 'Nothing your agents paid for would have been refused' });
  if (!c.changes.length) L.unshift({ tone: 'mute', text: 'Every replayed decision comes out the same under this policy' });
  return L;
}

/* ---------------- one decision, explained ---------------- */

const DEFAULT_OF = Object.freeze({ LEEWAY_PER_TX_LIMIT_USD: (b) => b.perTxLimitUsd, LEEWAY_DAILY_LIMIT_USD: (b) => b.dailyLimitUsd, LEEWAY_HARD_CAP_USD: (b) => b.hardCapUsd, LEEWAY_MICRO_ALLOWANCE_USD: (b) => b.microAllowanceUsd, LEEWAY_MICRO_DAILY_USD: (b) => b.microDailyUsd, LEEWAY_MAX_TX_PER_HOUR: (b) => b.lastHour?.maxTransactions, LEEWAY_MAX_MICRO_PER_HOUR: (b) => b.lastHour?.maxMicroPayments, LEEWAY_REQUIRE_APPROVAL: (b) => b.requireApproval });
/** Where a setting is in the draft: { key, line (1-based in envText), text } or { key, unset: true, value (in force) }. */
export function settingLine(draft, key, before = null) {
  const text = envText(draft.env ?? {});
  const lines = text.split('\n');
  const n = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (n >= 0) return { key, source: 'settings', line: n + 1, text: lines[n] };
  const v = before && DEFAULT_OF[key] ? DEFAULT_OF[key](before) : FIELD[key]?.def;
  return { key, source: 'default', unset: true, value: v ?? null, text: `${key} not set: Leeway's default${v != null ? ` (${v})` : ''}` };
}
/** A policy file rule's lines in the draft's file: { name, from, to, text } (1-based, inclusive), or null. */
export function policyRuleLines(policyText, name) {
  const lines = String(policyText ?? '').split('\n');
  const at = lines.findIndex((l) => l.includes(`"name": ${JSON.stringify(name)}`));
  if (at < 0) return null;
  let from = at; while (from > 0 && !/^\s*\{\s*$/.test(lines[from])) from--;
  let depth = 0, to = from;
  for (let k = from; k < lines.length; k++) { for (const ch of lines[k]) { if (ch === '{') depth++; else if (ch === '}') depth--; } if (depth === 0) { to = k; break; } }
  return { name, from: from + 1, to: to + 1, text: lines.slice(from, to + 1).join('\n') };
}
/**
 * Everything the Explain sheet shows for action i: what the agent did, what was recorded, what the draft decides, the
 * rule(s) that decided with the exact line of the draft, the totals at that moment (read from the engine just before
 * the decision), the policy file's per-rule trace, and what the ledger did not hold.
 */
export function explain(plan, out, i, draft) {
  const a = plan.actions[i], r = out.results[i];
  const x = {
    id: a.id, seq: a.seq, at: a.at, kind: a.kind, tool: a.tool, usd: a.usd, counterparty: a.counterparty, chain: a.chain, agent: a.agent, status: a.status,
    recorded: { state: stateOfRecorded(a), decision: a.recorded.decision, reasons: a.recorded.reasons, owner: a.recorded.owner, rules: a.recorded.reasons.map(ruleOf) },
    missing: [...a.missing], caveat: r?.caveat ?? null, replayed: Boolean(r?.replayed),
  };
  if (!r?.replayed) return { ...x, after: { state: x.recorded.state, kept: true, reason: a.missing[0] ?? r?.error ?? 'not replayed' } };
  const { deciding, others } = decidedBy(r.decision, r.reasons);
  const lineFor = (k) => {
    if (k.rule === 'policy_file') return { policy: policyRuleLines(draft.policyText, k.policyRule) };
    const keys = settingKeys(k.setting);
    return { settings: keys.map((key) => settingLine(draft, key, r.before)) };
  };
  const b = r.before;
  const totals = b ? [
    { label: 'Spent today (UTC) before it', value: usdText(b.spentTodayUsd), of: `of ${usdText(b.dailyLimitUsd)} a day` },
    { label: 'Left today', value: usdText(b.remainingTodayUsd) },
    { label: 'This action', value: usdText(a.usd), of: b.perTxLimitUsd != null ? `limit ${usdText(b.perTxLimitUsd)} a payment` : '' },
    { label: 'Last hour', value: `${b.lastHour.transactions} payments`, of: `of ${b.lastHour.maxTransactions}` },
    { label: 'Micro-payments last hour', value: String(b.lastHour.microPayments), of: `of ${b.lastHour.maxMicroPayments}` },
    { label: 'Micro-payments today', value: usdText(b.microSpentTodayUsd), of: `of ${usdText(b.microDailyUsd)} cap (allowance ${usdText(b.microAllowanceUsd)})` },
    ...(b.counterpartyTodayUsd != null && a.counterparty ? [{ label: `Paid to ${clip(a.counterparty, 40)} today`, value: usdText(b.counterpartyTodayUsd) }] : []),
  ] : [];
  const trace = r.policyFile?.trace ? r.policyFile.trace.map((t) => ({ rule: clip(t.rule, 80), matched: Boolean(t.matched), effect: t.effect ?? null, failed: t.failed ?? null, ...(t.budget && { budget: { daily: t.budget.daily_usd, spent: t.budget.spent_today_usd } }), lines: policyRuleLines(draft.policyText, t.rule) })) : [];
  return {
    ...x,
    after: { state: stateOfResult(r), decision: r.decision, reasons: r.reasons, paid: r.paid ?? null, session: r.session ?? null },
    deciding: deciding.map((k) => ({ ...k, ...lineFor(k) })),
    others: others.map((k) => ({ ...k, ...lineFor(k) })),
    totals, trace,
  };
}

/* ---------------- the policy now, replayed: does it reproduce the record? ---------------- */
/** -> { replayed, same, differ: [{ i, recorded, replayed, caveat }] } */
export function fidelity(plan, out) {
  const differ = [];
  let replayed = 0;
  for (let i = 0; i < plan.actions.length; i++) {
    const a = plan.actions[i], r = out.results[i];
    if (!r?.replayed) continue;
    replayed++;
    if (r.decision !== a.recorded.decision) differ.push({ i, recorded: a.recorded.decision, replayed: r.decision, caveat: r.caveat ?? null, approximate: a.status === 'approximate' });
  }
  return { replayed, same: replayed - differ.length, differ };
}
/** Spends whose recorded limits digest (envDigest) equals this policy's: how many were guarded by exactly these limits. */
export function digestMatch(entries, digest) {
  const spends = entries.filter((e) => typeof e.valueUsd === 'number' && typeof e.envDigest === 'string');
  return { spends: spends.length, same: spends.filter((e) => e.envDigest === digest).length };
}

/* ---------------- what leaves the phone ---------------- */
/** The Apply exports: the settings file, the policy file, a Policy Builder link when the builder can write it. */
export function exportsOf(draft, { base = 'https://leeway.icu/app/#/policy/' } = {}) {
  const setup = setupOf(draft);
  return { env: envText(draft.env ?? {}), policy: draft.policyText || '', builderToken: setup ? shareToken(setup) : null, builderLink: setup ? base + shareToken(setup) : null };
}
/** The summary as plain text (to copy or share): figures only, no addresses. */
export function summaryText(c, { draft, rangeLabel }) {
  return [
    `Leeway Policy Lab: ${draftLabel(draft)}, over ${rangeLabel} of history (UTC days)`,
    ...c.headline.map((h) => `- ${h.text}`),
    `Replayed ${c.counts.replayed} of ${c.counts.actions} actions through Leeway's own policy engine${c.counts.kept ? `; ${c.counts.kept} kept as recorded (not reconstructable from the ledger)` : ''}.`,
  ].join('\n');
}
