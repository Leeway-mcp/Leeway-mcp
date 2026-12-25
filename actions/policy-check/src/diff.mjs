// What a change to a policy file does to spending, rule by rule, from the canonical forms the engine prints
// (`leeway-mcp policy check --json`): keys sorted, lists sorted and de-duplicated, hosts canonical, methods as selectors,
// day names short, `{ "in": [...] }` stored as the plain list, UTC dropped as a default. A textual diff of the file would
// call a reformat, a reorder or a respelt host a change; this compares what the rules mean.
//
// Every rule of a policy file restricts (docs/POLICY.md, "Why the file can only restrict"): a matching rule parks or
// refuses, or carries a budget that parks or refuses above it. So for one rule:
//   - matching MORE actions (a condition removed, a list grown, a range widened, an allow-list shortened) tightens,
//     matching FEWER loosens: a budget rule's budget then counts fewer spends, too;
//   - a stricter effect (allow < needs_approval < deny) tightens; a budget lowered, added or made to refuse tightens;
//   - an `allow` rule without a budget changes nothing, before or after;
//   - except the one rule that loosens (1.11, "Pay from code"): an `allow` rule that names `via: sdk` and a merchant
//     list lifts the owner hold on payments from the agent's own HTTP client for those merchants (liftsHold below, the
//     engine's liftsClientHold). Adding one loosens, removing one tightens, changing one is gated like a loosening.
// Each change becomes one finding: loosen, tighten, review (the direction depends on the actions: a time zone moved, a
// calendar window made rolling; gated like a loosening) or info (no effect on any decision: a rename, a reorder, a
// description). The comparison is per rule and conservative: another rule may already cover what one rule stopped
// covering. `policy test` and `policy replay` show the effect on real actions.

export const RANK = { allow: 0, needs_approval: 1, deny: 2 };
export const LIST_KEYS = ['action', 'chain', 'asset', 'counterparty', 'merchant', 'agent', 'contract', 'method', 'protocol', 'http_method', 'via'];
const HOST_KEYS = new Set(['counterparty', 'merchant']);
const AMOUNTS = [['per_tx_usd', 'per-transaction'], ['daily_usd', 'daily'], ['weekly_usd', 'weekly'], ['monthly_usd', 'monthly']];
const KIND_ORDER = { loosen: 0, review: 1, tighten: 2, info: 3 };

/** Canonical JSON: keys sorted, no whitespace, undefined dropped (the engine's canonicalJson). */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

// $2, $1.20, $0.005 (the engine's format)
export const usd = (n) => { const s = String(Number(Number(n).toFixed(6))); const [i, d] = s.split('.'); return '$' + (d == null ? i : `${i}.${d.padEnd(2, '0')}`); };
// policy-core.js liftsClientHold, on the canonical form (a plain list for `in`): an allow rule that names via sdk and a
// merchant list, and whose http_method (if any) leaves POST in (the method of a payment from code is only declared)
const parts = (c) => (Array.isArray(c) ? { in: c } : c && typeof c === 'object' ? c : typeof c === 'string' ? { in: [c] } : {});
export function liftsHold(r) {
  if (!r || r.effect !== 'allow' || !r.when) return false;
  const via = parts(r.when.via), merchant = parts(r.when.merchant), low = (xs) => (Array.isArray(xs) ? xs.map((x) => String(x).toLowerCase()) : null);
  if (!low(via.in)?.includes('sdk') || low(via.not_in)?.includes('sdk') || !Array.isArray(merchant.in) || !merchant.in.length) return false;
  if (r.when.http_method != null) {
    const hm = parts(r.when.http_method), up = (xs) => (Array.isArray(xs) ? xs.map((x) => String(x).toUpperCase()) : null);
    if ((hm.in && !up(hm.in).includes('POST')) || up(hm.not_in)?.includes('POST')) return false;
  }
  return true;
}
const LIFTS = 'lifts the owner hold on payments from the agent\'s own HTTP client (via sdk)';
const isNoop = (r) => r.effect === 'allow' && !r.budget && !liftsHold(r);
const body = (r) => canonicalJson({ when: r.when ?? {}, effect: r.effect, budget: r.budget });
const listParts = (c) => (Array.isArray(c) ? { in: c } : c ?? {});
const list = (xs) => xs.join(', ');

/** One rule as a line of text, close to `policy check`. */
export function describeRule(r) {
  const w = r.when ?? {}, parts = [];
  for (const k of LIST_KEYS) {
    if (!w[k]) continue;
    const { in: inc, not_in: exc } = listParts(w[k]);
    if (inc) parts.push(`${k} ${inc.join('|')}`);
    if (exc) parts.push(`${k} not in ${exc.join('|')}`);
  }
  if (w.usd) parts.push(`usd ${w.usd.min ?? 0}..${w.usd.max ?? '∞'}`);
  if (w.slippage_bps) parts.push(`slippage ${w.slippage_bps.min ?? 0}..${w.slippage_bps.max ?? '∞'} bps`);
  if (w.utc_hours) parts.push(`${String(w.utc_hours.from).padStart(2, '0')}:00-${String(w.utc_hours.to).padStart(2, '0')}:00 UTC`);
  if (w.hours) parts.push(`${w.hours.from}-${w.hours.to} ${w.tz ?? 'UTC'}`);
  if (w.days) parts.push(`on ${w.days.join(',')}${w.tz && !w.hours ? ` (${w.tz})` : ''}`);
  if (w.recipient) parts.push(`recipient ${w.recipient}`);
  if (w.x402_index) parts.push(`x402 index ${Object.entries(w.x402_index).map(([k, c]) => (typeof c === 'boolean' ? `${k}=${c}` : Array.isArray(c) ? `${k} ${c.join('|')}` : `${k} ${c.min ?? 0}..${c.max ?? '∞'}`)).join(', ')}`);
  return `${parts.length ? `when ${parts.join(' and ')}` : 'always'} → ${r.effect}${r.budget ? ` · budget ${describeBudget(r.budget)}` : ''}`;
}
export function describeBudget(b) {
  const roll = b.window === 'rolling';
  const amounts = [b.per_tx_usd != null && `${usd(b.per_tx_usd)}/tx`, b.daily_usd != null && `${usd(b.daily_usd)}/day`, b.weekly_usd != null && `${usd(b.weekly_usd)}/${roll ? '7 days' : 'week'}`, b.monthly_usd != null && `${usd(b.monthly_usd)}/${roll ? '30 days' : 'month'}`].filter(Boolean);
  return `${amounts.join(' ')}${b.per ? ` per ${b.per.join(' and ')}` : ''}${b.tz ? ` (${b.tz})` : ''}, then ${b.over ?? 'needs_approval'}`;
}

/* ---------------- condition comparison ---------------- */
// `*.example.com` covers every subdomain (and every narrower wildcard), never example.com itself (the engine's rule)
const covers = (key, p, e) => p === e || (HOST_KEYS.has(key) && p.startsWith('*.') && e.endsWith(p.slice(1)));
const coveredBy = (key, e, xs) => xs.some((p) => covers(key, p, e));
/** Entries of `a` that no entry of `b` covers. */
const notCovered = (key, a, b) => a.filter((e) => !coveredBy(key, e, b));
const addrLike = (x) => /^0x[0-9a-f]{40}$/.test(x) || x === 'native';

/**
 * Findings of one list condition (or `days`, or x402 `flags`). `in` (the plain list) matches an action with a listed
 * value: entries added match more (tighten), entries removed match fewer (loosen). `not_in` matches an action with a
 * value outside the list: entries added to that allow-list match fewer (loosen), entries removed match more (tighten).
 */
function compareList(key, label, oldC, newC, push) {
  const o = listParts(oldC), n = listParts(newC);
  if (o.in && !n.in) push('tighten', `${label}: no longer limited to ${list(o.in)} (matches any ${label})`);
  else if (!o.in && n.in) push('loosen', `${label}: now only ${list(n.in)} (matches fewer actions)`);
  else if (o.in && n.in) {
    const added = notCovered(key, n.in, o.in), removed = notCovered(key, o.in, n.in);
    if (removed.length) push('loosen', `${label}: no longer matches ${list(removed)}`);
    if (added.length) push('tighten', `${label}: now also matches ${list(added)}`);
  }
  if (key === 'asset') return compareAssetAllowList(label, o.not_in, n.not_in, push);
  if (o.not_in && !n.not_in) push('tighten', `${label}: allow-list removed (was: everything outside ${list(o.not_in)}); the rule now applies to every ${label}`);
  else if (!o.not_in && n.not_in) push('loosen', `${label}: allow-list added, the rule now applies only outside ${list(n.not_in)}`);
  else if (o.not_in && n.not_in) {
    const added = notCovered(key, n.not_in, o.not_in), removed = notCovered(key, o.not_in, n.not_in);
    if (added.length) push('loosen', `${label}: allow-list widened, + ${list(added)}`);
    if (removed.length) push('tighten', `${label}: allow-list narrowed, - ${list(removed)}`);
  }
}
// An asset allow-list is two lists in one: addresses (and native) are compared with the addresses an action names,
// symbols with its symbols, and a kind that starts being listed also refuses actions that name none of that kind
// (fail closed). So a kind's first entry tightens, its last entry removed loosens; in between, as any allow-list.
function compareAssetAllowList(label, o, n, push) {
  if (o && !n) return push('tighten', `${label}: allow-list removed (was: everything outside ${list(o)}); the rule now applies to every ${label}`);
  if (!o && n) return push('loosen', `${label}: allow-list added, the rule now applies only outside ${list(n)}`);
  if (!o || !n) return;
  for (const [kind, f] of [['addresses', addrLike], ['symbols', (x) => !addrLike(x)]]) {
    const ok = o.filter(f), nk = n.filter(f);
    if (!ok.length && nk.length) push('tighten', `${label}: allow-list now also checks token ${kind} (${list(nk)})`);
    else if (ok.length && !nk.length) push('loosen', `${label}: allow-list no longer checks token ${kind} (was ${list(ok)})`);
    else {
      const added = nk.filter((x) => !ok.includes(x)), removed = ok.filter((x) => !nk.includes(x));
      if (added.length) push('loosen', `${label}: allow-list widened, + ${list(added)}`);
      if (removed.length) push('tighten', `${label}: allow-list narrowed, - ${list(removed)}`);
    }
  }
}
/** A range condition ({min, max}, both inclusive): a range that grows matches more. */
function compareRange(label, o, n, push, fmt = String) {
  const oMin = o.min ?? 0, nMin = n.min ?? 0, oMax = o.max ?? Infinity, nMax = n.max ?? Infinity;
  const show = (v) => (v === Infinity ? 'none' : fmt(v));
  if (nMin > oMin) push('loosen', `${label}: minimum raised ${show(oMin)} → ${show(nMin)} (matches fewer actions)`);
  if (nMin < oMin) push('tighten', `${label}: minimum lowered ${show(oMin)} → ${show(nMin)} (matches more actions)`);
  if (nMax < oMax) push('loosen', `${label}: maximum lowered ${show(oMax)} → ${show(nMax)} (matches fewer actions)`);
  if (nMax > oMax) push('tighten', `${label}: maximum raised ${show(oMax)} → ${show(nMax)} (matches more actions)`);
}
// a time window as the set of minutes of the day it covers (from inclusive, to exclusive, may wrap past midnight)
const toMin = (v) => (typeof v === 'number' ? v * 60 : Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5)));
function minutes(win) {
  const f = toMin(win.from), t = toMin(win.to), s = new Uint8Array(1440);
  for (let m = 0; m < 1440; m++) s[m] = (f < t ? m >= f && m < t : m >= f || m < t) ? 1 : 0;
  return s;
}
function compareWindow(label, o, n, push, show) {
  const a = minutes(o), b = minutes(n);
  let lost = 0, gained = 0;
  for (let m = 0; m < 1440; m++) { if (a[m] && !b[m]) lost++; if (!a[m] && b[m]) gained++; }
  if (lost) push('loosen', `${label}: ${show(o)} → ${show(n)}, ${hrs(lost)} of the day no longer covered`);
  if (gained) push('tighten', `${label}: ${show(o)} → ${show(n)}, ${hrs(gained)} of the day newly covered`);
}
const hrs = (m) => (m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);
const fmtUtc = (w) => `${String(w.from).padStart(2, '0')}:00-${String(w.to).padStart(2, '0')}:00 UTC`;

/** The findings of every condition of a rule, as matching more (tighten) or fewer (loosen) actions. */
function compareWhen(o, n, push) {
  const keys = [...new Set([...Object.keys(o), ...Object.keys(n)])];
  const tzChanged = (o.tz ?? 'UTC') !== (n.tz ?? 'UTC');
  for (const k of keys) {
    const a = o[k], b = n[k];
    if (canonicalJson(a) === canonicalJson(b)) continue;
    if (k === 'tz') continue; // below, with hours and days
    if ((k === 'hours' || k === 'days') && tzChanged && a !== undefined && b !== undefined) continue;
    if (a === undefined) { push('loosen', `condition added: ${condText(k, b, n)} (the rule now matches fewer actions)`); continue; }
    if (b === undefined) { push('tighten', `condition removed: ${condText(k, a, o)} (the rule now matches more actions)`); continue; }
    if (LIST_KEYS.includes(k)) compareList(k, k, a, b, push);
    else if (k === 'days') compareList('days', 'days', a, b, push);
    else if (k === 'usd') compareRange('usd', a, b, push, usd);
    else if (k === 'slippage_bps') compareRange('slippage', a, b, push, (v) => `${v} bps`);
    else if (k === 'utc_hours') compareWindow('utc_hours', a, b, push, fmtUtc);
    else if (k === 'hours') compareWindow('hours', a, b, push, (w) => `${w.from}-${w.to} ${n.tz ?? 'UTC'}`);
    else if (k === 'x402_index') compareIndex(a, b, push);
    else push('review', `${k}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
  }
  if (tzChanged && (o.hours || o.days) && (n.hours || n.days)) push('review', `time zone ${o.tz ?? 'UTC'} → ${n.tz ?? 'UTC'}${o.hours && n.hours ? `, hours ${o.hours.from}-${o.hours.to} → ${n.hours.from}-${n.hours.to}` : ''}${o.days && n.days && canonicalJson(o.days) !== canonicalJson(n.days) ? `, days ${o.days.join(',')} → ${n.days.join(',')}` : ''}: the window moves, so some actions stop matching and others start`);
}
function compareIndex(o, n, push) {
  for (const k of [...new Set([...Object.keys(o), ...Object.keys(n)])]) {
    const a = o[k], b = n[k], label = `x402_index.${k}`;
    if (canonicalJson(a) === canonicalJson(b)) continue;
    if (a === undefined) push('loosen', `condition added: ${label} ${factText(b)} (the rule now matches fewer actions)`);
    else if (b === undefined) push('tighten', `condition removed: ${label} ${factText(a)} (the rule now matches more actions)`);
    else if (typeof a === 'boolean') { push('loosen', `${label}: no longer matches ${a}`); push('tighten', `${label}: now matches ${b}`); }
    else if (k === 'flags') compareFlags(label, a, b, push);
    else compareRange(label, a, b, push);
  }
}
function compareFlags(label, a, b, push) {
  const has = (xs, e) => xs.includes('any') || xs.includes(e);
  if (a.includes('any') && !b.includes('any')) return push('loosen', `${label}: any flag → ${list(b)}`);
  if (!a.includes('any') && b.includes('any')) return push('tighten', `${label}: ${list(a)} → any flag`);
  const removed = a.filter((x) => !has(b, x)), added = b.filter((x) => !has(a, x));
  if (removed.length) push('loosen', `${label}: no longer matches ${list(removed)}`);
  if (added.length) push('tighten', `${label}: now also matches ${list(added)}`);
}
const factText = (c) => (typeof c === 'boolean' ? `= ${c}` : Array.isArray(c) ? c.join('|') : `${c.min ?? 0}..${c.max ?? '∞'}`);
function condText(k, c, w) {
  if (LIST_KEYS.includes(k) || k === 'days') { const { in: inc, not_in: exc } = listParts(c); return [inc && `${k} ${inc.join('|')}`, exc && `${k} not in ${exc.join('|')}`].filter(Boolean).join(' and '); }
  if (k === 'usd') return `usd ${usd(c.min ?? 0)}..${c.max == null ? '∞' : usd(c.max)}`;
  if (k === 'slippage_bps') return `slippage ${c.min ?? 0}..${c.max ?? '∞'} bps`;
  if (k === 'utc_hours') return fmtUtc(c);
  if (k === 'hours') return `hours ${c.from}-${c.to} ${w.tz ?? 'UTC'}`;
  if (k === 'x402_index') return `x402 index ${Object.entries(c).map(([f, v]) => `${f} ${factText(v)}`).join(', ')}`;
  if (k === 'recipient') return `recipient ${c}`;
  return `${k} ${JSON.stringify(c)}`;
}

/* ---------------- budget comparison ---------------- */
// A budget only restricts when its `over` is stricter than the rule's effect (a deny rule's budget changes nothing).
const escalates = (r) => r.budget && RANK[r.budget.over ?? 'needs_approval'] > RANK[r.effect];
function compareBudget(o, n, push) {
  const ob = escalates(o) ? o.budget : null, nb = escalates(n) ? n.budget : null;
  if (ob && !nb) {
    if (RANK[n.effect] >= RANK[ob.over]) return; // the stricter effect already covers what the budget did (an effect finding)
    return push('loosen', n.budget ? `budget no longer applies (${describeBudget(ob)}; over ${n.budget.over} is not stricter than effect ${n.effect})` : `budget removed (was ${describeBudget(ob)})`);
  }
  if (!ob && nb) return push('tighten', `budget added: ${describeBudget(nb)}`);
  if (!ob || !nb) return;
  if (RANK[nb.over] < RANK[ob.over]) push('loosen', `above the budget: ${ob.over} → ${nb.over}`);
  if (RANK[nb.over] > RANK[ob.over]) push('tighten', `above the budget: ${ob.over} → ${nb.over}`);
  for (const [k, label] of AMOUNTS) {
    const a = ob[k], b = nb[k];
    if (a === b) continue;
    if (a == null) push('tighten', `${label} budget added: ${usd(b)}`);
    else if (b == null) push('loosen', `${label} budget removed (was ${usd(a)})`);
    else if (b > a) push('loosen', `${label} budget raised ${usd(a)} → ${usd(b)}`);
    else push('tighten', `${label} budget lowered ${usd(a)} → ${usd(b)}`);
  }
  const op = ob.per ?? [], np = nb.per ?? [];
  const perAdded = np.filter((x) => !op.includes(x)), perRemoved = op.filter((x) => !np.includes(x));
  if (perAdded.length) push('loosen', `budget now counted per ${list(perAdded)}: each gets its own budget instead of sharing one`);
  if (perRemoved.length) push('tighten', `budget no longer counted per ${list(perRemoved)}: one shared budget`);
  const multi = (b) => b.weekly_usd != null || b.monthly_usd != null;
  if (multi(ob) && multi(nb) && (ob.window ?? 'calendar') !== (nb.window ?? 'calendar')) push('review', `budget window ${ob.window ?? 'calendar'} → ${nb.window ?? 'calendar'}: a calendar week or month resets at its start, a rolling one never does, so neither is stricter for every history`);
  if ((ob.tz ?? 'UTC') !== (nb.tz ?? 'UTC')) push('review', `budget time zone ${ob.tz ?? 'UTC'} → ${nb.tz ?? 'UTC'}: the day, week or month starts at another instant`);
}

/* ---------------- one rule, then the file ---------------- */
function ruleChanges(o, n) {
  const out = [];
  const push = (kind, text) => out.push({ kind, text });
  // the rule that loosens: a change to what it lifts is gated like a loosening, whatever the direction of each condition
  if (liftsHold(o) && liftsHold(n)) { push('review', `still ${LIFTS}, for what it now matches: ${describeRule(n)} (was ${describeRule(o)})`); return out; }
  if (liftsHold(o)) push('tighten', `no longer ${LIFTS}: those payments ask the owner again (was ${describeRule(o)})`);
  if (liftsHold(n)) push('loosen', `now ${LIFTS}: ${describeRule(n)}`);
  const free = (r) => r.effect === 'allow' && !r.budget; // restricts nothing (a no-op, or only lifts the hold)
  if (free(o) && free(n)) { if (!out.length) push('info', 'conditions changed, but an allow rule without a budget changes nothing'); return out; }
  if (free(o)) { push('tighten', `now restricts (was allow without a budget): ${describeRule(n)}`); return out; }
  if (free(n)) { push('loosen', `no longer restricts (now allow without a budget; was ${describeRule(o)})`); return out; }
  if (RANK[n.effect] < RANK[o.effect]) push('loosen', `effect ${o.effect} → ${n.effect}`);
  if (RANK[n.effect] > RANK[o.effect]) push('tighten', `effect ${o.effect} → ${n.effect}`);
  compareBudget(o, n, push);
  compareWhen(o.when ?? {}, n.when ?? {}, push);
  return out;
}
const restrictLabel = (r) => (r.effect === 'allow' ? 'budget rule' : `${r.effect} rule`);

/**
 * Compares two canonical policy documents (the `policy` of `policy check --json`; null: no file).
 * @returns {{findings: {kind: string, rule: string|null, text: string}[], counts: object, loosens: boolean,
 *   tightens: boolean, changed: boolean, rules: {base: number, head: number}}}
 */
export function diffPolicies(base, head) {
  const findings = [];
  const add = (kind, rule, text) => findings.push({ kind, rule, text });
  const B = base?.rules ?? [], H = head?.rules ?? [];
  if (!base && head) add('info', null, 'new policy file');
  if (base && !head) add('loosen', null, 'policy file deleted: every rule below is removed');
  if (base && head && base.version !== head.version) add('info', null, `version ${base.version} → ${head.version} (a version alone changes no decision)`);
  if (base && head && (base.description ?? '') !== (head.description ?? '')) add('info', null, 'file description edited');

  const key = (r) => r.name.toLowerCase();
  const hByName = new Map(H.map((r) => [key(r), r]));
  const bByName = new Map(B.map((r) => [key(r), r]));
  const pairs = [];
  for (const r of B) if (hByName.has(key(r))) pairs.push([r, hByName.get(key(r))]);
  let removed = B.filter((r) => !hByName.has(key(r)));
  let added = H.filter((r) => !bByName.has(key(r)));
  // a rule renamed without any other change: same conditions, effect and budget
  const renames = [];
  for (const r of [...removed]) {
    const twin = added.find((a) => body(a) === body(r));
    if (!twin) continue;
    renames.push([r, twin]);
    removed = removed.filter((x) => x !== r);
    added = added.filter((x) => x !== twin);
  }
  for (const r of removed) {
    if (liftsHold(r)) add('tighten', r.name, `removed: payments from code to its merchants ask the owner again (it ${LIFTS}): ${describeRule(r)}`);
    else if (isNoop(r)) add('info', r.name, `removed (an allow rule without a budget, it changed nothing): ${describeRule(r)}`);
    else add('loosen', r.name, `${restrictLabel(r)} removed: ${describeRule(r)}`);
  }
  for (const r of added) {
    if (liftsHold(r)) add('loosen', r.name, `added: ${LIFTS} for its merchants, so those payments no longer ask the owner${r.budget ? ' up to its budget' : ''}: ${describeRule(r)}`);
    else if (isNoop(r)) add('info', r.name, `added, an allow rule without a budget (changes nothing): ${describeRule(r)}`);
    else add('tighten', r.name, `new ${restrictLabel(r)}: ${describeRule(r)}`);
  }
  for (const [o, n] of renames) add('info', n.name, `renamed from ${o.name} (same conditions, effect and budget; budgets keep counting, they match spends, not names)`);
  for (const [o, n] of pairs) {
    if (o.name !== n.name) add('info', n.name, `name respelt from ${o.name}`);
    if ((o.description ?? '') !== (n.description ?? '')) add('info', n.name, 'description edited');
    if (body(o) === body(n)) continue;
    for (const f of ruleChanges(o, n)) add(f.kind, n.name, f.text);
  }
  // order never matters: every matching rule applies and the strictest effect wins
  const order = (rules, map) => rules.map((r) => map(r)).filter(Boolean);
  const renamedTo = new Map(renames.map(([o, n]) => [key(o), key(n)]));
  const before = order(B, (r) => (hByName.has(key(r)) ? key(r) : renamedTo.get(key(r))));
  const after = order(H, (r) => (bByName.has(key(r)) || [...renamedTo.values()].includes(key(r)) ? key(r) : null));
  if (before.length === after.length && before.join('\u0000') !== after.join('\u0000')) add('info', null, 'rules reordered (the order of rules never changes a decision)');

  findings.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const counts = { loosen: 0, review: 0, tighten: 0, info: 0 };
  for (const f of findings) counts[f.kind]++;
  return {
    findings,
    counts,
    loosens: counts.loosen + counts.review > 0, // a change whose direction depends on the actions is gated like a loosening
    tightens: counts.tighten > 0,
    changed: canonicalJson(stripSha(base)) !== canonicalJson(stripSha(head)),
    rules: { base: B.length, head: H.length },
  };
}
const stripSha = (d) => (d ? { ...d, sha256: undefined } : null);
