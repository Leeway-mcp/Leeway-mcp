// GENERATED from extension/background.js by `npm run sync-site`. Do not edit here.
// Leeway Guard · background. Runs every check locally with the same core as the Leeway MCP
// server, keeps counters in local storage, owns the "Scan with Leeway" context menu.
import { simulateTx, tokenMeta, parseUnits } from './lib/onchain.js';
import { ctx, chainName } from './lib/chains.js';
import { analyzeTypedData, analyzeMessage, scanAddress, signatureTargets } from './lib/analyze.js';
import { counterparty, checkRecipient, recordRecipient, withRecipientCheck, worstCheck, MEMORY_CAP } from './lib/poison.js';
import { decodeCall, callFacts, assessCall, rejudge, worst, RANK, PERMIT2 } from './lib/calls.js';
import { innerCalls, labelOn, MAX_INNER } from './lib/wrappers.js';
import { routerSteps, describeStep, judgeSteps, slippageFindings, resolve, stepParties, stepTokens, isExecute, MAX_STEPS } from './lib/router.js';
import { listStatus, screenCalls, screenPayload, screenAddresses, revokesConfirmed, withScreening, isListed, listedKind, listedEntry, sourceLabel } from './lib/screen.js';
import { SLUG_RE, fetchProfile, verifyBadge, NO_PROFILE } from './lib/badge.js';
import { analyzeDelegation, preimageOf, typedDelegation, analyzePermissions } from './lib/delegation.js';
import { isSetCodeType } from './lib/eip7702-core.js';
import { checkAddress } from './lib/address-check.js';
import { allowedFrom, fromExtensionPage } from './lib/sender.js';
import { namedTargets } from './lib/agentperms.js';
import { payeeCheck } from './lib/eip3009.js';

const api = globalThis.browser ?? globalThis.chrome;
// storage.local holds the settings and the look-alike memory. Content scripts never use it; they ask this worker, and the
// message guard below (lib/sender.js) refuses settings and memory changes from them. Where the browser has
// setAccessLevel (Chrome), storage is limited to Guard's own pages and this worker, so that guard is the only way in.
// Firefox has no setAccessLevel: there a compromised content script could still write storage.local directly, so the
// guard is advisory (docs/THREAT_MODEL.md). The call stays guarded: a missing method, a throw or a rejection is ignored.
try { api.storage?.local?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {}); } catch { /* not supported here */ }
const DEFAULTS = { enabled: true, paused: [], stats: { checked: 0, warned: 0, blocked: 0, failed: 0 }, history: [] };

async function state() { return { ...DEFAULTS, ...(await api.storage.local.get(Object.keys(DEFAULTS))) }; }

async function remember(entry, bump) {
  const s = await state();
  for (const k of bump) s.stats[k] = (s.stats[k] || 0) + 1;
  if (entry) s.history = [entry, ...s.history].slice(0, 5);
  await api.storage.local.set({ stats: s.stats, history: s.history });
}

// Counterparties you actually used, for the look-alike check. Kept in storage.local on this
// device only: never sent anywhere, and not handed to content scripts.
async function recipients() { return (await api.storage.local.get('recipients')).recipients || []; }
/**
 * Remembers the counterparties of a request you continued: never a listed address, never your own account. New
 * addresses are budgeted, so a page cannot use up the memory or your budget: at most NEW_PER_HOUR new addresses an hour
 * in all, and at most NEW_PER_SITE_HOUR of them from one site (the tab's host). Addresses already remembered are
 * refreshed freely. Each entry keeps the host it was first used on and when (`site`, `since`), on this device only.
 */
async function rememberRecipients(addresses, self = null, site = '', now = Date.now()) {
  let list = await recipients();
  const adds = await addsLog(now);
  const added = new Set();
  for (const a of addresses) {
    const x = lc(a);
    if (!/^0x[0-9a-f]{40}$/.test(x) || x === ZERO_ADDR || x === lc(self) || isListed(x)) continue;
    const prev = list.find((e) => e.address === x);
    if (!prev) {
      if (adds.length >= NEW_PER_HOUR || adds.filter((y) => y.site === site).length >= NEW_PER_SITE_HOUR) continue;
      adds.push({ t: now, site });
    }
    list = recordRecipient(list, x, now, Infinity).map((e) => (e.address === x ? { ...e, since: prev ? prev.since ?? 0 : now, site: prev ? prev.site ?? '' : site } : e));
    added.add(x);
  }
  await api.storage.local.set({ recipients: trimMemory(list, site, added, now), recipientAdds: adds });
}
const HOUR_MS = 60 * 60_000, DAY_MS = 24 * HOUR_MS, NEW_PER_HOUR = 40, NEW_PER_SITE_HOUR = 10;
/**
 * The log of new addresses remembered in the last hour ({t, site}), the remember budget's only state. Pruned whenever it
 * is read (here, when the worker starts, when the popup reads the memory, on Continue), so no site or time outlives an
 * hour; the popup's Clear removes it with the memory.
 */
async function addsLog(now = Date.now()) {
  const raw = (await api.storage.local.get('recipientAdds')).recipientAdds;
  if (raw === undefined) return [];
  // older entries were bare timestamps (no site)
  const adds = (Array.isArray(raw) ? raw : []).map((x) => (typeof x === 'number' ? { t: x, site: '' } : x))
    .filter((x) => x && Number.isFinite(x.t) && now - x.t < HOUR_MS && x.t <= now);
  if (!adds.length) await api.storage.local.remove('recipientAdds');
  else if (adds.length !== raw.length) await api.storage.local.set({ recipientAdds: adds });
  return adds;
}
addsLog().catch(() => {});
// Multi-part public suffixes (a site's registrable domain is one label more): a small, conservative subset. A suffix not
// listed counts as one label, so subdomains of such a site share one budget (never more budgets than sites).
const MULTI_SUFFIX = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'com.au', 'net.au', 'org.au',
  'edu.au', 'gov.au', 'co.nz', 'org.nz', 'net.nz', 'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'co.kr', 'or.kr', 'com.br',
  'net.br', 'org.br', 'com.cn', 'net.cn', 'org.cn', 'com.hk', 'com.sg', 'com.tw', 'co.in', 'net.in', 'org.in',
  'co.za', 'com.mx', 'com.ar', 'com.tr', 'co.il', 'com.ua', 'co.id', 'com.my', 'com.ph', 'com.vn', 'com.pl', 'co.th',
]);
/**
 * The site a remember budget is kept for: the registrable domain of a host (eTLD+1) by a conservative rule, the last two
 * labels, or three when the last two are a multi-part suffix above (app.example.co.uk → example.co.uk). An IP address,
 * a single-label host or a bracketed IPv6 address is kept whole. Hosting suffixes (github.io, vercel.app, …) are not
 * treated as public suffixes: every site under one of them shares one budget, which only lowers that budget.
 */
function siteKey(host) {
  const h = String(host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (!h || h.startsWith('[') || /^\d+(\.\d+){3}$/.test(h)) return h;
  const labels = h.split('.');
  if (labels.length <= 2) return h;
  const n = MULTI_SUFFIX.has(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-n).join('.');
}
/** Used on two occasions at least a day apart (entries from before `since` was kept count by their uses alone). */
const established = (e) => (e.count || 1) >= 2 && (e.lastUsed || 0) - (e.since ?? 0) >= DAY_MS;
/**
 * Keeps the memory at MEMORY_CAP. The request just continued is never evicted. Otherwise the first to go, oldest first:
 * entries not yet established from the same site (a page flooding the memory only replaces its own entries), then
 * ones not established and not used for a day, then ones not established, and only then established ones.
 */
function trimMemory(list, site, keep, now) {
  const out = [...list];
  const tiers = [(e) => !established(e) && site && e.site === site, (e) => !established(e) && now - (e.lastUsed || 0) >= DAY_MS, (e) => !established(e), () => true];
  while (out.length > MEMORY_CAP) {
    const pool = out.filter((e) => !keep.has(e.address));
    if (!pool.length) { out.splice(MEMORY_CAP); break; }
    const tier = tiers.map((t) => pool.filter(t)).find((c) => c.length);
    out.splice(out.indexOf(tier.reduce((a, b) => ((b.lastUsed || 0) < (a.lastUsed || 0) ? b : a))), 1);
  }
  return out.sort((x, y) => (y.lastUsed || 0) - (x.lastUsed || 0));
}

// What a card's decision may act on, kept here when the card is built: the counterparties this worker computed for the
// request, keyed by a random id the card gets back with its result. The card's "decision" message carries only that id
// and the choice, so a content script cannot name addresses to remember; an unknown, expired, replayed or other-tab id
// is ignored. In storage.session when the browser has it (it outlives the worker's idle stop, and content scripts cannot
// read it on Chrome), else in memory. Each entry lasts PENDING_MS. Budgeted per tab, so one tab cannot drop another
// tab's open card: at most PENDING_PER_TAB open requests per tab (that tab's oldest goes first), and when all tabs
// together hold PENDING_MAX, the tab holding the most gives up its oldest.
const PENDING_MAX = 50, PENDING_PER_TAB = 8, PENDING_MS = 10 * 60_000;
let pendingMem = {}, pendingLock = Promise.resolve();
const session = api.storage?.session ?? null;
function withPending(fn) {
  const run = pendingLock.then(async () => {
    const all = session ? ((await session.get('pending')).pending || {}) : pendingMem;
    const out = fn(all, Date.now());
    if (session) await session.set({ pending: all }); else pendingMem = all;
    return out;
  });
  pendingLock = run.catch(() => {});
  return run;
}
const newId = () => [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
const tabOf = (sender) => (Number.isInteger(sender?.tab?.id) ? sender.tab.id : null);
/** The registrable domain of the tab a content script runs in (its top page), else of its frame (siteKey). */
function siteOf(sender) {
  for (const u of [sender?.tab?.url, sender?.url]) { try { const h = new URL(String(u ?? '')).hostname; if (h) return siteKey(h); } catch { /* next */ } }
  return '';
}
async function holdForDecision(r, sender, payload) {
  const id = newId(), tab = tabOf(sender);
  await withPending((all, now) => {
    for (const [k, v] of Object.entries(all)) if (!(now - v.at < PENDING_MS)) delete all[k];
    // `seq` orders entries made in the same millisecond
    const order = (k) => all[k].seq ?? all[k].at;
    const byTab = (t) => Object.keys(all).filter((k) => all[k].tab === t).sort((a, b) => order(a) - order(b));
    for (let mine = byTab(tab); mine.length >= PENDING_PER_TAB;) delete all[mine.shift()];
    // the store is full: the tab holding the most open requests gives up its oldest. Among tabs holding as many, the one
    // whose site holds the most open requests, then the newest: an older card that is a tab's only one is never the
    // first to go while another tab holds more than one
    while (Object.keys(all).length >= PENDING_MAX) {
      const perSite = {};
      for (const v of Object.values(all)) perSite[v.site] = (perSite[v.site] || 0) + 1;
      const newest = (ks) => Math.max(...ks.map(order));
      const tabs = [...new Set(Object.values(all).map((v) => v.tab))].map(byTab)
        .sort((a, b) => b.length - a.length || perSite[all[b[0]].site] - perSite[all[a[0]].site] || newest(b) - newest(a));
      const [victim] = tabs;
      delete all[victim.length > 1 ? victim[0] : victim[victim.length - 1]];
    }
    const seq = Math.max(0, ...Object.values(all).map((v) => v.seq || 0)) + 1;
    all[id] = { at: now, seq, tab, site: siteOf(sender), from: lc(r.sender || payload?.from || payload?.tx?.from || ''), counterparties: Array.isArray(r.counterparties) ? r.counterparties.slice(0, 25) : [] };
  });
  return id;
}
async function takeDecision(id, sender) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return null;
  return withPending((all, now) => {
    const e = all[id];
    if (!e || e.tab !== tabOf(sender)) return null; // another tab's id is left alone
    delete all[id]; // once: a replay finds nothing
    return now - e.at < PENDING_MS ? e : null;
  });
}

/** What a content script may see of the state: on or off, and whether its own site is paused (not the history or other sites). */
function stateFor(s, sender) {
  if (fromExtensionPage(sender, api.runtime)) return s;
  let host = '';
  try { host = new URL(String(sender?.url ?? '')).host; } catch { host = ''; }
  return { enabled: s.enabled, paused: host && (s.paused || []).includes(host) ? [host] : [] };
}

const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const INCOMPLETE = 'Could not decode all inner calls · review carefully';
const UNCONFIRMED = 'could not confirm your allowance changes';
const INCOMPLETE_STEPS = 'Could not decode all steps · review carefully';
const ZERO_ADDR = '0x' + '0'.repeat(40);
const MAX_BATCH = 25; // calls checked one by one in a wallet_sendCalls batch; a larger batch is still screened in full
// Addresses and tokens a router call may name that Guard reads one by one (code, symbol and decimals): one per step of
// the plan bound. More than that is never a swap a site builds for you, and nothing is skipped quietly: the call is
// "Do not sign" with the reason (TOO_MANY), and the code of every party up to the bound is still read.
const MAX_ROUTER_PARTIES = MAX_STEPS;
const TOO_MANY = (n, what) => `names ${n} ${what}, more than Guard checks (${MAX_ROUTER_PARTIES}): a real swap names a few`;
/** "Universal Router execute · 4 steps", or "execute-shaped call on 0xabcd…1234 · 4 steps" */
const routerLabel = (rs, n) => `${rs.canonical ? 'Universal Router execute' : rs.name} · ${plural(n, 'step')}`;

/**
 * The steps of a Universal Router execute(...) call (lib/router.js), each in words and with its own verdict: token
 * symbols and decimals, whether each recipient or spender that is not you or the router is a contract, the look-alike
 * check and the sanctions list. `you`: the account the call runs as (null for an inner call of Multicall3).
 */
async function routerCheck(rs, tx, chain, you, mem) {
  let value = 0n;
  try { value = BigInt(tx.value || 0); } catch { /* not a number: nothing counted as sent */ }
  const env = { you, router: lc(tx.to), canonical: rs.canonical, native: ctx.CHAINS[chain]?.symbol, now: Math.floor(Date.now() / 1000), value };
  const allTokens = [...new Set(rs.steps.flatMap(stepTokens).map(lc).filter((t) => t !== ZERO_ADDR))];
  const tokens = allTokens.slice(0, MAX_ROUTER_PARTIES);
  const others = [...new Set(rs.steps.flatMap((s) => stepParties(s).map((p) => resolve(p.address, env))).filter((w) => w.who === 'other').map((w) => w.address))];
  const probed = others.slice(0, MAX_ROUTER_PARTIES);
  const tooMany = [others.length > MAX_ROUTER_PARTIES ? TOO_MANY(others.length, 'addresses that are not you or the router') : null, allTokens.length > MAX_ROUTER_PARTIES ? TOO_MANY(allTokens.length, 'tokens') : null].filter(Boolean);
  const [metas, codes] = await Promise.all([
    Promise.all(tokens.map((t) => tokenMeta(ctx, chain, t).catch(() => null))),
    Promise.all(probed.map((a) => ctx.rpc(chain, 'eth_getCode', [a, 'latest']).then((c) => (c == null ? null : c !== '0x')).catch(() => null))),
  ]);
  const meta = new Map(tokens.map((t, i) => [t, metas[i]]));
  const code = new Map(probed.map((a, i) => [a, codes[i]]));
  const checks = new Map(others.map((a) => [a, checkRecipient(mem, a)]));
  const facts = { isContract: (a) => code.get(a) ?? null, check: (a) => checks.get(a) ?? null, sanctioned: listedKind, symbol: (t) => meta.get(lc(t))?.symbol ?? null };
  const judged = judgeSteps(rs.steps, facts, env); // per step, plus the rules across steps (fees)
  const steps = rs.steps.map((s, i) => ({ ref: s.ref, depth: s.depth, label: describeStep(s, (t) => meta.get(lc(t)), env), ...judged[i] }));
  // a line in the card for every step that is not "Looks safe" (look-alike and sanctions lines come from their own checks)
  const warnings = steps.filter((s) => s.verdict !== 'SAFE_TO_SIGN' && !/^(look-alike|names a sanctioned|names an address flagged)/.test(s.note || ''))
    .map((s) => ({ severity: s.verdict === 'DO_NOT_SIGN' ? 'high' : 'medium', message: `Step ${s.ref} (${s.label}): ${s.note}` }));
  for (const t of tooMany) warnings.unshift({ severity: 'high', message: `This router call ${t}` });
  return { steps, checks: [...checks.values()].filter(Boolean), warnings, env, meta, tooMany };
}
const step = (tx) => ({ to: lc(tx.to), data: tx.data || tx.input || '0x', valueWei: BigInt(tx.value || 0) });

/**
 * One transaction, or an EIP-5792 batch: every call is decoded and checked on its own (look-alike,
 * NFT approvals, drainer approvals), the whole list is simulated in order in one block, and the
 * verdict is the worst of the calls and the simulation. A wrapped call (Multicall3, Safe
 * execTransaction, Safe multiSend: lib/wrappers.js) has its inner calls listed and checked the same
 * way, so the worst inner call drives the verdict; inner calls that cannot be decoded within the
 * bounds make it at least "Review carefully", never "Looks safe".
 */
async function analyzeCalls(p, chain, list, batch) {
  const from = lc(list[0]?.from || p.from);
  const mem = await recipients();
  // recipient screening, the server's way (lib/sanctions-core.js): every call's target and its calldata at every byte
  // offset, nested calls and packed paths included; a revoke's spender on a contract that is not a known ERC-20 is a
  // hit the simulation may still clear (revokesConfirmed)
  const detail = screenCalls(list);
  let hits = detail?.sanctioned ?? [];
  // wrapped calls: one budget of inner calls for the whole request; `problems` say what could not be decoded
  const budget = { left: MAX_INNER };
  const wraps = list.map((tx) => innerCalls(tx, budget));
  const problems = wraps.flatMap((w) => w?.problems ?? []);
  const entries = list.flatMap((tx, i) => [
    { tx, top: i, ref: String(i + 1), wrap: wraps[i] },
    ...(wraps[i]?.calls ?? []).map((c) => ({ tx: { to: c.to, data: c.data, value: c.value }, top: i, ref: batch ? `${i + 1}.${c.ref}` : c.ref, inner: c })),
  ]);
  const routerBudget = { left: MAX_STEPS };
  const calls = await Promise.all(entries.map(async (e) => {
    const rs = !e.wrap && !e.inner?.wrapper && isExecute(e.tx.data || '0x') ? routerSteps(e.tx, { chain, budget: routerBudget }) : null;
    const d = decodeCall(e.tx);
    const cp = counterparty(e.tx);
    const check = cp && cp.address !== from ? checkRecipient(mem, cp.address) : null;
    const facts = await callFacts(ctx, chain, d);
    const c = { ...e, d, cp, check, facts, ...assessCall(d, facts) };
    const w = e.wrap ?? (e.inner?.wrapper ? { name: e.inner.wrapper, count: e.inner.count } : null);
    if (w) c.label = `${labelOn(w.name, d.to)} · ${plural(w.count, 'inner call')}`;
    if (e.inner?.delegate && !e.inner.multisendCallOnly) { c.verdict = worst(c.verdict, 'REVIEW'); c.note = 'delegatecall: runs another contract\'s code as the Safe'; }
    if (e.inner?.self) { c.verdict = worst(c.verdict, 'REVIEW'); c.note = 'changes the Safe itself (owners, modules, threshold or guard)'; }
    // calldata to your own account runs its code (an EIP-7702 delegate or a smart account): it can change the account itself
    if (!e.inner && from && d.to === from && lc(e.tx.data || e.tx.input || '0x') !== '0x') { c.verdict = worst(c.verdict, 'REVIEW'); c.note = 'calls your own account: runs its delegated or smart-account code, which can change the account itself'; }
    if (rs) {
      // a Universal Router call: every step in words, the worst step (or anything not decoded) drives this call
      const { steps, checks, warnings, env, meta, tooMany } = await routerCheck(rs, e.tx, chain, e.inner ? e.inner.runsAs ?? null : from, mem);
      Object.assign(c, { router: rs, steps, stepChecks: checks, routerEnv: env, routerMeta: meta, label: routerLabel(rs, steps.length), warnings: [...c.warnings, ...warnings] });
      c.verdict = worst(c.verdict, steps.map((s) => s.verdict), rs.problems.length || !rs.canonical ? 'REVIEW' : null);
      if (!rs.canonical) c.note = 'not a canonical Universal Router deployment';
      else if (rs.problems.length) c.note = INCOMPLETE_STEPS;
      if (tooMany.length) { c.verdict = 'DO_NOT_SIGN'; c.note = tooMany[0]; }
    }
    return c;
  }));
  const steps = list.map(step);
  const last = steps[steps.length - 1];
  // the full addresses GoPlus flags during the simulation, so the router easing below compares addresses, not the
  // shortened text of a warning (a vanity address can share its first and last four characters with the router)
  const goplusFlagged = new Set();
  // every address the simulation traced a transfer to or from (what the core passes the policy to screen): the router
  // backstop below looks for a plain wallet among them
  const traced = new Set();
  const sctx = { ...ctx, addressSecurity: async (a) => { const res = await ctx.addressSecurity(a); if (res && typeof res === 'object' && Object.entries(res).some(([k, v]) => v === '1' && k !== 'contract_address')) goplusFlagged.add(lc(a)); return res; },
    evaluate: (input) => { for (const a of [...(Array.isArray(input?.screen) ? input.screen : []), ...(Array.isArray(input?.parties) ? input.parties : [])]) if (typeof a === 'string') traced.add(lc(a)); return ctx.evaluate(input); } };
  let r;
  try {
    // the core reports "node unreachable / rate-limited" as status 'unavailable', never as a revert:
    // here that becomes "Could not check" (unless a local check already says Do not sign)
    const unchecked = (x) => { if (x.status === 'unavailable') throw new Error(`could not simulate: ${x.error}`); return x; };
    r = unchecked(await simulateTx(sctx, { chain, from, ...last, preCalls: steps.slice(0, -1) }));
    if (steps.length > 1 && !r.simulated_with?.startsWith('eth_simulateV1')) { // old node: no in-block sequencing
      const each = (await Promise.all(steps.map((s) => simulateTx(sctx, { chain, from, ...s })))).map(unchecked);
      r = { ...each[each.length - 1], status: each.some((x) => x.status === 'reverted') ? 'reverted' : 'success',
        steps: each.map((x, i) => ({ step: i + 1, status: x.status })), asset_changes: each.flatMap((x) => x.asset_changes), approvals: each.flatMap((x) => x.approvals),
        warnings: [{ severity: 'medium', message: 'this node cannot simulate the batch in one block: each call was simulated on its own, without the effects of the calls before it' }, ...each.flatMap((x) => x.warnings)] };
      r.verdict = rejudge(r);
    }
  } catch (e) { // the local checks still stand when the simulation cannot run
    const local = hits.length || calls.some((c) => c.check?.level === 'lookalike' || c.verdict === 'DO_NOT_SIGN');
    // calldata Guard could not decode (a wrapper or router call that is malformed) stays "Review carefully", even when
    // the node refuses it too: the decoding problem is the clearer reason
    const undecoded = problems.length || calls.some((c) => c.router?.problems.length);
    if (!local && !undecoded) throw e;
    r = { verdict: local ? 'DO_NOT_SIGN' : 'REVIEW', method: calls[0].label.split(' ')[0], simulated: false, asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: `simulation unavailable: ${e.message}` }] };
  }
  // A hold the simulation core parks for a human (needs_approval: an address argument with non-zero upper bytes, a
  // balance drop no traced transfer explains, value without a price, ...) is shown with its reason, never as a bare
  // "Review carefully": the reasons become warnings, and the first one the summary when no call has its own.
  const held = r.verdict === 'NEEDS_APPROVAL' && r.policy?.decision === 'needs_approval' ? [...new Set((r.policy.reasons || []).filter((x) => typeof x === 'string' && x && x !== 'you decide'))] : [];
  const heldNew = held.filter((m) => !(r.warnings || []).some((w) => w.message === m));
  r = { ...r, kind: 'tx', verdict: r.verdict === 'NEEDS_APPROVAL' ? 'REVIEW' : r.verdict,
    ...(held.length && { warnings: [...(r.warnings || []), ...heldNew.map((message) => ({ severity: 'medium', message }))], summary: r.summary || `Review carefully: ${held[0]}${held.length > 1 ? ` (+${held.length - 1} more)` : ''}.` }) };
  // GoPlus lists the canonical Universal Router itself as flagged, because drainers route through it too. The router only
  // moves tokens of the account that calls it, as its commands say, and Guard judges every command above: for the
  // canonical deployment that flag is an information line, not "Do not sign". Any other address keeps its flag.
  const canonicalRouters = new Set(calls.filter((c) => c.router?.canonical).map((c) => c.d.to));
  // Only a router GoPlus itself flagged (its full address, recorded above) is eased, and only one warning per router: a
  // flagged vanity address with the same shortened form keeps its own "is flagged" line.
  if (canonicalRouters.size && r.status && (r.warnings || []).some((w) => w.severity === 'high')) {
    const pending = new Set([...canonicalRouters].filter((x) => goplusFlagged.has(x)));
    let eased = false;
    r.warnings = r.warnings.map((w) => {
      const a = [...pending].find((x) => w.severity === 'high' && w.message.startsWith(`${short(x)} is flagged: `));
      if (!a) return w;
      pending.delete(a);
      eased = true;
      return { severity: 'info', message: `GoPlus flags ${short(a)} (${w.message.slice(`${short(a)} is flagged: `.length)}), but it is the canonical Uniswap Universal Router: drainers route through it too, so Guard judges each step instead` };
    });
    if (eased) r.verdict = rejudge(r);
  }
  // slippage: an exact-in swap whose minimum output is more than 5% below what the simulation shows arriving
  if (r.status === 'success') {
    for (const c of calls.filter((x) => x.router && (!x.inner || x.inner.runsAs))) {
      const inflow = (token) => {
        const dec = c.routerMeta.get(token)?.decimals;
        const ins = (r.asset_changes || []).filter((x) => x.direction === 'in' && !x.account && lc(x.token) === token);
        if (dec == null || !ins.length) return null;
        try { return ins.reduce((a, x) => a + parseUnits(x.amount, dec), 0n); } catch { return null; }
      };
      for (const f of slippageFindings(c.router.steps, inflow, c.routerEnv)) {
        const st = c.steps[f.index];
        if (RANK[f.verdict] > RANK[st.verdict]) Object.assign(st, { verdict: f.verdict, note: f.note });
        c.verdict = worst(c.verdict, f.verdict);
        r.warnings.push({ severity: 'medium', message: `Step ${st.ref} (${st.label}): ${f.note}` });
      }
    }
  }
  // Router backstop (red team AE): whatever the steps say, a router call whose simulation shows your assets leaving,
  // nothing arriving, and a plain wallet (no code, not you) among the addresses that received or sent tokens is a
  // drainer's route through the router: Do not sign. (A swap you send on to another wallet on purpose looks the same:
  // compare that address yourself before you sign anything like it.)
  const routedTop = calls.filter((c) => c.router && !c.inner);
  if (r.status === 'success' && routedTop.length) {
    const mine = (x) => !x.account || lc(x.account) === from;
    const outs = (r.asset_changes || []).filter((x) => x.direction === 'out' && mine(x));
    const ins = (r.asset_changes || []).filter((x) => x.direction === 'in' && mine(x));
    if (outs.length && !ins.length) {
      const skip = new Set([from, ZERO_ADDR, ...routedTop.map((c) => c.d.to)]);
      const all = [...traced].filter((a) => /^0x[0-9a-f]{40}$/.test(a) && !skip.has(a) && !/^0x0{36}/.test(a));
      const cands = all.slice(0, MAX_ROUTER_PARTIES);
      const codes = await Promise.all(cands.map((a) => ctx.rpc(chain, 'eth_getCode', [a, 'latest']).then((c) => (c == null ? null : c !== '0x')).catch(() => null)));
      const plainWallet = cands.find((a, i) => codes[i] === false);
      if (!plainWallet && all.length > MAX_ROUTER_PARTIES) { // too many parties to read them all: never a quiet "no plain wallet"
        const c = routedTop[0];
        c.verdict = 'DO_NOT_SIGN';
        c.note = `your assets leave, nothing comes back, and the transfers involve ${all.length} addresses, more than Guard checks (${MAX_ROUTER_PARTIES})`;
        r.warnings.unshift({ severity: 'high', message: `${c.label}: the simulation shows your assets leaving and nothing coming back, through ${all.length} addresses, more than Guard checks (${MAX_ROUTER_PARTIES})` });
      }
      if (plainWallet) {
        const c = routedTop[0];
        c.verdict = 'DO_NOT_SIGN';
        c.note = `your assets leave, nothing comes back, and ${short(plainWallet)}, a plain wallet that is not you, receives tokens`;
        r.warnings.unshift({ severity: 'high', message: `${c.label}: the simulation shows your assets leaving and nothing coming back, and ${short(plainWallet)} (a plain wallet, not you) takes part in the transfers: a drainer pattern through the router` });
      }
    }
  }
  // the simulation cleared a deferred revoke (the allowance went to zero), or found listed parties the calldata did not
  // show (an intermediary paying a listed address: the policy stub screens what the simulation traced)
  if (detail?.deferrable && revokesConfirmed(detail, r)) hits = [];
  for (const h of r.policy?.sanctioned || []) if (!hits.some((x) => x.address === h.address)) hits.push(h);
  // revokes: a revoke-shaped call is only a candidate. The calm "Revoke: sets allowance to 0" row needs the simulation's
  // own allowances_revoked (logs taking the allowance to zero) for the account the call runs as: the sender for a
  // top-level call, the Safe for a call the Safe makes. An inner call of Multicall3 runs as Multicall3 (never confirmed
  // unless a Safe delegatecalled the Multicall3 code); a Permit2 revoke needs the event from the canonical Permit2.
  const confirms = (x, runsAs) => Boolean(runsAs && !x.unconfirmable && r.status !== 'reverted' && (r.allowances_revoked || []).some((y) =>
    lc(y.owner) === runsAs && lc(y.token) === lc(x.token) && lc(y.spender) === lc(x.spender) && (x.via ? y.via === 'permit2' && lc(y.permit2) === PERMIT2 : y.via == null)));
  const confirmed = [], unconfirmed = [];
  for (const c of calls) {
    if (!c.revokes?.length) continue;
    const runsAs = c.inner ? c.inner.runsAs ?? null : from;
    const sure = c.revokes.map((x) => confirms(x, runsAs));
    c.revokes.forEach((x, i) => (sure[i] ? confirmed : unconfirmed).push({ ...x, ...(sure[i] && runsAs !== from && { account: runsAs }) }));
    if (sure.every(Boolean)) continue;
    c.verdict = worst(c.verdict, 'REVIEW');
    c.note = UNCONFIRMED;
    if (c.d.to !== PERMIT2 && /^Permit2-shaped/.test(c.label)) continue; // already says what it is
    c.label = `revoke-shaped call on ${short(c.d.to)}`;
  }
  // NFT approvals in Guard's own words: a contract operator is Review, a plain wallet Do not sign
  if (r.status && calls.some((c) => c.d.kind === 'setApprovalForAll')) {
    r.warnings = r.warnings.filter((w) => !/^setApprovalForAll gives /.test(w.message));
    r.verdict = rejudge(r);
  }
  r.approvals = (r.approvals || []).map((a) => (a.type === 'all_nfts' ? { ...a, collection_name: calls.find((c) => c.d.to === a.collection)?.facts.collection ?? null } : a));
  const own = calls.flatMap((c) => c.warnings);
  r.warnings = [...own.filter((w) => w.severity !== 'info'), ...r.warnings, ...own.filter((w) => w.severity === 'info')];
  calls.forEach((c) => {
    if (!c.inner && (r.steps?.[c.top] ? r.steps[c.top].status === 'reverted' : r.status === 'reverted')) c.verdict = worst(c.verdict, 'WILL_REVERT');
    const named = hits.length ? (screenCalls([c.tx])?.sanctioned ?? []).filter((h) => hits.some((x) => x.address === h.address)) : [];
    if (named.length) { c.verdict = 'DO_NOT_SIGN'; c.note = named.some((h) => h.kind !== 'malicious') ? 'names a sanctioned address' : 'names an address flagged as malicious'; }
    else if (c.check?.level === 'lookalike') { c.verdict = 'DO_NOT_SIGN'; c.note = 'look-alike of an address you used before'; }
    else if (c.check?.level === 'suffix') c.verdict = worst(c.verdict, 'REVIEW');
  });
  r.verdict = worst(r.verdict, calls.map((c) => c.verdict));
  r.summary = calls.find((c) => c.summary)?.summary ?? r.summary;
  const wrapped = wraps.some(Boolean);
  const routed = calls.filter((c) => c.router);
  const stepProblems = routed.flatMap((c) => c.router.problems.map((x) => `${c.router.canonical ? `Universal Router on ${short(c.d.to)}` : c.router.name}: ${x}`));
  if (stepProblems.length) { // the same rule for router steps: what could not be read is never "Looks safe"
    r.verdict = worst(r.verdict, 'REVIEW');
    r.warnings = [{ severity: 'medium', message: `${INCOMPLETE_STEPS}: ${stepProblems.slice(0, 3).join('; ')}${stepProblems.length > 3 ? ` (+${stepProblems.length - 3} more)` : ''}` }, ...r.warnings];
  }
  if (problems.length) { // fail toward caution: what could not be read is never "Looks safe"
    r.verdict = worst(r.verdict, 'REVIEW');
    r.warnings = [{ severity: 'medium', message: `${INCOMPLETE}: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? ` (+${problems.length - 3} more)` : ''}` }, ...r.warnings];
  }
  if (wrapped && !batch) {
    const bad = calls.find((c) => c.inner && RANK[c.verdict] > 0 && c.verdict === r.verdict);
    if (bad) r.summary = `Inner call ${bad.ref}: ${bad.label}${bad.note ? ` (${bad.note})` : ''}.`;
    else if (problems.length && r.verdict === 'REVIEW') r.summary = `${INCOMPLETE}.`;
    else r.summary ||= `${wraps[0].name} with ${plural(wraps[0].count, 'inner call')}, each checked on its own. The verdict is the worst of them.`;
  }
  if (routed.length && !wrapped && !batch) {
    const c = routed[0], rs = c.router;
    const bad = c.steps.find((s) => RANK[s.verdict] > 0 && s.verdict === r.verdict);
    if (bad) r.summary = `Step ${bad.ref}: ${bad.label}${bad.note ? ` (${bad.note})` : ''}.`;
    else if (rs.problems.length && r.verdict === 'REVIEW') r.summary = `${INCOMPLETE_STEPS}.`;
    else if (rs.problems.length) r.summary ||= `${INCOMPLETE_STEPS}.`;
    else if (!rs.canonical && r.verdict === 'REVIEW') r.summary = `${rs.name}: not a canonical Universal Router deployment, so Guard reads the steps the way Uniswap's router would run them. Review carefully.`;
    // a red card that no step explains (a flagged party, a revert): say why, never the calm "worst of them" line
    else if (r.verdict === 'DO_NOT_SIGN' && r.warnings.some((w) => w.severity === 'high')) r.summary = `${r.warnings.find((w) => w.severity === 'high').message}.`;
    else r.summary ||= `Universal Router with ${plural(c.steps.length, 'step')}, each checked on its own. The verdict is the worst of them.`;
  }
  // confirmed revokes in Guard's words (calm rows), unconfirmed ones as neutral rows that never make the card "Looks
  // safe" on their own; either replaces the simulation's zero-amount approval rows for the same spender
  const dedupe = (list) => [...new Map(list.map((x) => [`${x.via ?? ''}:${x.account ?? ''}:${x.token}:${x.spender}`, x])).values()];
  const revokes = dedupe(confirmed), unsure = dedupe(unconfirmed.filter((x) => !confirmed.some((y) => y.token === x.token && y.spender === x.spender && (y.via ?? null) === (x.via ?? null))));
  if (revokes.length) r.revokes = revokes;
  if (unsure.length) {
    r.revokes_unconfirmed = unsure;
    if (r.verdict === 'REVIEW' && !wrapped && !batch) r.summary ||= `A revoke-shaped call: the simulation ${UNCONFIRMED}. Review carefully.`;
  }
  if (revokes.length || unsure.length) {
    r.approvals = (r.approvals || []).filter((a) => !(a.amount != null && a.amount !== 'unlimited' && Number(a.amount) === 0 && [...revokes, ...unsure].some((x) => lc(x.spender) === lc(a.spender) && lc(x.token) === lc(a.token))));
  }
  for (const c of calls) r = withRecipientCheck(r, c.check);
  for (const c of routed) for (const k of c.stepChecks) r = withRecipientCheck(r, k);
  r = withScreening(r, hits, listStatus(), from);
  r.warnings = r.warnings.filter((w, i, all) => all.findIndex((x) => x.message === w.message) === i);
  const row = (c) => ({ index: c.top + 1, ref: c.ref, label: c.label, verdict: c.verdict, note: c.note, ...(c.inner && { inner: true, depth: c.inner.depth }) });
  // a router call's steps follow its own row ("Step 2: …"; "Step 1.3: …" inside a batch or a wrapper)
  const stepRows = (c, prefix) => (c.steps || []).map((s) => ({ index: c.top + 1, ref: prefix ? `${prefix}.${s.ref}` : s.ref, label: s.label, verdict: s.verdict, note: s.note, step: true, depth: s.depth }));
  const rows = (list) => list.flatMap((c) => [row(c), ...stepRows(c, c.ref)]);
  if (batch) {
    const atomic = p.atomic === true;
    // EIP-5792: atomicRequired false lets the wallet run the calls one by one, without atomicity or contiguity; the
    // simulation above ran them in order in one block
    if (p.atomicRequired === false) r.warnings = [...r.warnings, { severity: 'medium', message: 'not atomic (atomicRequired: false): the wallet may run the calls one by one and stop half way, so only some of them may happen; the simulation ran them all in order' }];
    // capabilities are the site's instructions to the wallet; none of them changes Guard's verdict or its numbers
    const caps = Array.isArray(p.capabilities) ? p.capabilities.filter((x) => typeof x === 'string').slice(0, 10) : [];
    if (caps.includes('paymasterService')) r.warnings = [...r.warnings, { severity: 'info', message: 'the site names a gas sponsor (paymasterService): Guard does not use it for its verdict, and who finally pays the network fee is up to your wallet' }];
    const other = caps.filter((x) => x !== 'paymasterService');
    if (other.length) r.warnings = [...r.warnings, { severity: 'info', message: `capabilities Guard does not check: ${other.join(', ')}` }];
    r = { ...r, method: `wallet_sendCalls · ${plural(list.length, 'call')}${atomic ? ' · atomic' : ''}`,
      calls: rows(calls),
      summary: r.summary || `A batch of ${plural(list.length, 'call')}${atomic ? ' that run together or not at all' : ''}, simulated in order. The verdict is the worst of the calls.` };
  } else if (wrapped) {
    // the popup history shows the method: name the wrapper and how many inner calls it runs
    r = { ...r, method: `${wraps[0].name} · ${plural(wraps[0].count, 'inner call')}${problems.length ? ' · not fully decoded' : ''}`, calls: rows(calls.filter((c) => c.inner)) };
  } else if (routed.length) {
    // the popup history names the router and its steps; the overlay lists the steps
    r = { ...r, method: `${routed[0].label}${routed[0].router.problems.length ? ' · not fully decoded' : ''}`, calls: stepRows(routed[0], '') };
  }
  // remembered only once you continue, and never a flagged look-alike or a sanctioned address; an inner call counts
  // only when it runs as you or your Safe (a Multicall3 inner call runs as Multicall3: not a counterparty you used)
  const keep = [...new Set(calls.filter((c) => (!c.inner || c.inner.runsAs) && c.cp && c.cp.address !== from && c.check?.level !== 'lookalike' && !isListed(c.cp.address)).map((c) => c.cp.address))];
  return keep.length ? { ...r, counterparties: keep } : r;
}

/**
 * "Scan with Leeway": the GoPlus result, plus the bundled lists (a listed address is flagged whatever GoPlus says): the
 * OFAC list with its date, the malicious-address list with its source and date.
 */
async function scan(text) {
  const r0 = await scanAddress(ctx, text);
  // a bundled list that failed its load check is named on every scan (the address was not screened against it)
  const st = listStatus();
  const broken = (st.lists || []).filter((l) => l.ok === false).map((l) => `not screened against Guard's ${l.kind === 'malicious' ? 'malicious-address list' : `${l.list} sanctions list`}: it failed its integrity check (reinstall Leeway Guard)`);
  const r = broken.length && r0?.address ? { ...r0, flags: [...(r0.flags || []), ...broken] } : r0;
  const hit = r?.address ? listedEntry(r.address) : null;
  if (hit?.kind === 'malicious') {
    const flag = `flagged as malicious (${sourceLabel(hit)}) on Guard's bundled list`;
    return { ...r, flagged: true, flags: [flag, ...(r.flags || [])], ...(r.type === 'token' && { risk_score: 100, verdict: 'Flagged as malicious' }) };
  }
  if (hit) {
    const flag = `on the ${st.list} sanctions list (dated ${st.list_date})`;
    return { ...r, flagged: true, flags: [flag, ...(r.flags || [])], ...(r.type === 'token' && { risk_score: 100, verdict: 'Sanctioned contract' }) };
  }
  return r;
}

// "Guarded by Leeway" badge: the profile document behind a leeway.icu/agent/<slug> link (/agent/<slug>.json, spec
// docs/specs/agent-profile-v1.md), its statement verified locally with the approved key pinned, cached for a while per
// slug (one fetch per profile, not per page)
const badges = new Map();
const BADGE_TTL_MS = 10 * 60_000;
async function badge(slug) {
  const s = String(slug ?? '');
  if (!SLUG_RE.test(s)) return { status: 'INVALID', slug: s, reason: 'not a profile name' };
  const hit = badges.get(s);
  if (hit && Date.now() - hit.at < BADGE_TTL_MS) return hit.result;
  let result;
  try { const { checks, ...rest } = await verifyBadge(await fetchProfile(s), s); result = rest; }
  // leeway.icu answered "no such profile" (404): NOT_FOUND, a warn tone; no answer or an unreadable file: UNAVAILABLE
  catch (e) { result = { status: e?.code === NO_PROFILE ? 'NOT_FOUND' : 'UNAVAILABLE', slug: s, reason: e?.message || String(e) }; }
  if (badges.size >= 50) badges.delete(badges.keys().next().value);
  badges.set(s, { at: Date.now(), result });
  return result;
}

/** A delegation (EIP-7702) with screening and the look-alike check on its delegates, on any chain. */
async function delegationResult(chain, args) {
  let r = await analyzeDelegation(ctx, chain, args);
  const mem = await recipients();
  const delegates = (r.delegation?.delegates || []).filter((a) => /^0x[0-9a-f]{40}$/.test(a));
  r = withRecipientCheck(r, worstCheck(delegates.map((a) => checkRecipient(mem, a))));
  return withScreening(r, screenAddresses(delegates), listStatus(), args.from);
}

/**
 * Legacy typed data (eth_signTypedData_v1, and the unversioned eth_signTypedData of wallets that map it to v1): a list
 * of { type, name, value } with no domain, so no contract or chain it is bound to. Never "Looks safe": every field is
 * listed, the payload is screened, and address fields get the look-alike check.
 */
async function legacyTypedData(p, list, chain) {
  const fields = list.filter((f) => f && typeof f === 'object');
  const text = (v) => (typeof v === 'object' ? JSON.stringify(v) ?? '' : String(v)).slice(0, 80);
  const details = fields.slice(0, 12).map((f) => `${String(f.name ?? '?').slice(0, 40)} (${String(f.type ?? '?').slice(0, 20)}): ${text(f.value)}`);
  if (fields.length > 12) details.push(`${fields.length - 12} more field(s) not listed`);
  const warnings = [{ severity: 'medium', message: 'legacy typed data (v1): it names no contract and no chain, so Guard cannot tell what a contract would do with this signature. Sign it only for a site you trust' }];
  if (fields.length !== list.length || !fields.length) warnings.push({ severity: 'medium', message: 'some of the typed data could not be read' });
  let r = { verdict: 'REVIEW', kind: 'signature', chain, method: `${String(p.method || 'eth_signTypedData').slice(0, 40)} · legacy typed data (v1)`, details, grants: [], warnings };
  const addrs = [...new Set(fields.map((f) => lc(f.value)).filter((a) => /^0x[0-9a-f]{40}$/.test(a) && a !== lc(p.from) && a !== ZERO_ADDR))];
  const mem = await recipients();
  r = withRecipientCheck(r, worstCheck(addrs.map((a) => checkRecipient(mem, a))));
  return withScreening(r, screenPayload(list)?.sanctioned ?? [], listStatus(), p.from);
}

/**
 * A wallet_sendCalls batch in which some calls deploy a contract (no `to`): the other calls are analysed as a batch of
 * their own (decoding, screening, look-alike, simulation in order), the rows are numbered as in the request, each
 * deployment gets its own "Review carefully" row, and the card is at least "Review carefully".
 */
async function batchWithDeployments(p, chain, list, deploys) {
  const keep = list.map((_, i) => i).filter((i) => !deploys.includes(i));
  const rest = keep.map((i) => list[i]);
  let r;
  try { r = await analyzeCalls(p, chain, rest, true); } catch (e) {
    // analyzeCalls throws only when the simulation failed and no local check found anything: say so, stay at Review
    r = { verdict: 'REVIEW', kind: 'tx', chain, simulated: false, asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: `simulation unavailable: ${e?.message || e}` }], calls: rest.map((_, i) => ({ index: i + 1, ref: String(i + 1), label: 'call', verdict: 'REVIEW' })) };
  }
  const at = (n) => String(keep[Number(n) - 1] + 1);
  const rows = (r.calls || []).map((c) => ({ ...c, index: Number(at(c.index)), ref: String(c.ref).replace(/^\d+/, at) }));
  for (const i of deploys) rows.push({ index: i + 1, ref: String(i + 1), label: 'contract deployment', verdict: 'REVIEW', note: 'deploys a new contract: Guard does not read its code' });
  rows.sort((a, b) => a.index - b.index); // stable: a call's own rows stay in order
  const n = deploys.length;
  return {
    ...r, verdict: worst(r.verdict, 'REVIEW'), calls: rows,
    method: `wallet_sendCalls · ${plural(list.length, 'call')}${p.atomic === true ? ' · atomic' : ''}`,
    warnings: [{ severity: 'medium', message: `${n === 1 ? `call ${deploys[0] + 1} deploys` : `calls ${deploys.map((i) => i + 1).join(', ')} deploy`} a new contract: Guard does not read its code, and the other calls were simulated without it` }, ...(r.warnings || [])],
    summary: !r.summary || /^A batch of /.test(r.summary) ? `A batch of ${plural(list.length, 'call')} with ${plural(n, 'contract deployment')}. The other calls are checked one by one; the verdict is the worst of them, at least Review carefully.` : r.summary,
  };
}

/**
 * The account a transaction or batch is checked as. inject.js sends `account` (the first connected account) only when
 * the sender the dApp named is not one of the accounts connected to the site: then the request is checked as the
 * connected account (a wallet would refuse that sender or replace it with yours), and the card says so.
 */
function senderOf(p) {
  const claimed = lc(p.kind === 'tx' ? p.tx?.from || p.from : p.from);
  const account = lc(p.account);
  const addr = (a) => /^0x[0-9a-f]{40}$/.test(a);
  if (addr(account) && claimed && claimed !== account) return { from: account, claimed, mismatch: true };
  return { from: addr(claimed) ? claimed : null };
}
/** The sender on the result (the overlay shows it), and the mismatch as a warning that keeps the card at Review. */
function withSender(r, s) {
  if (!r || r.verdict === 'UNSUPPORTED' || !s.from) return r;
  if (!s.mismatch) return { ...r, sender: s.from };
  return { ...r, sender: s.from, verdict: worst(r.verdict, 'REVIEW'),
    warnings: [{ severity: 'medium', message: `the site set the sender to ${short(s.claimed)}, which is not an account connected to this site: Guard checked it as your connected account ${short(s.from)}. Your wallet should refuse the other sender` }, ...(r.warnings || [])] };
}

/**
 * `simulated: false` on every transaction card without a complete, traced simulation: none ran (node down, unsupported
 * chain, a batch too large, deployments only, a delegation without a call), the node has no eth_simulateV1 (HyperEVM),
 * or the core says the asset changes were not fully traced (`traced` is not true). Such a card never says "No assets
 * leave or enter your wallet" (content.js); it says the asset changes are unknown.
 */
const markSimulated = (r) => (r && r.kind === 'tx' && r.traced !== true && r.simulated !== false ? { ...r, simulated: false } : r);

async function analyze(p) {
  if (p?.kind !== 'tx' && p?.kind !== 'batch') return markSimulated(await analyzeRequest(p));
  const s = senderOf(p);
  const q = s.mismatch ? { ...p, from: s.from, ...(p.tx && { tx: { ...p.tx, from: s.from } }) } : p;
  return withSender(markSimulated(await analyzeRequest(q)), s);
}

async function analyzeRequest(p) {
  const chain = chainName(p.chainId);
  // EIP-7702: a transaction with an authorizationList or type 0x4 hands the account to the delegate. Checked on every
  // chain (never "not supported"); the call it also carries is analysed when it can be, and the worst verdict wins
  // (an empty or null authorizationList on a transaction that is not type 0x4 delegates nothing: some libraries send one)
  if (p.kind === 'tx' && p.tx && ((p.tx.authorizationList != null && !(Array.isArray(p.tx.authorizationList) && !p.tx.authorizationList.length)) || isSetCodeType(p.tx.type))) {
    const del = await delegationResult(chain, { list: p.tx.authorizationList, from: p.tx.from || p.from, chainId: p.chainId, method: 'EIP-7702 set-code transaction' });
    let call = null;
    if (chain && p.tx.to) { try { call = await analyzeCalls(p, chain, [{ ...p.tx, from: p.tx.from || p.from }], false); } catch { call = null; } }
    if (!call) return del;
    // nothing from this request is remembered as a counterparty you used
    const { counterparties: _skip, ...rest } = call;
    return { ...rest, ...del, verdict: worst(del.verdict, call.verdict), warnings: [...del.warnings, { severity: 'info', message: 'the call in this transaction was simulated without the delegation in place' }, ...(call.warnings || [])], asset_changes: call.asset_changes, approvals: call.approvals };
  }
  if (p.kind === 'authorization') {
    const req = p.request && typeof p.request === 'object' ? p.request : {};
    return delegationResult(chain, { list: [req], from: p.from, chainId: p.chainId, method: `${String(p.method || 'authorization').slice(0, 60)} · EIP-7702 authorization` });
  }
  if (p.kind === 'permissions') {
    const r = analyzePermissions({ request: p.request, chain });
    return withScreening(r, screenPayload(p.request)?.sanctioned ?? [], listStatus(), p.from);
  }
  if (p.kind === 'tx' || p.kind === 'batch') {
    const list = p.kind === 'tx' ? [{ ...(p.tx || {}), from: p.tx?.from || p.from }] : (Array.isArray(p.calls) ? p.calls.map((c) => ({ ...(c && typeof c === 'object' ? c : {}), from: p.from })) : []);
    const self = lc(list[0]?.from || p.from);
    // screening is local and needs no chain: it runs before every early return below, so a listed address is a Do not
    // sign card on a chain Guard cannot simulate and in a batch of any size (every call's target and calldata)
    const localHits = () => screenCalls(list)?.sanctioned ?? [];
    if (!chain) {
      const hits = localHits(), st = listStatus();
      if (!hits.length && !st.broken) return { verdict: 'UNSUPPORTED', chainId: p.chainId };
      const id = parseInt(p.chainId, 16) || String(p.chainId ?? '?').slice(0, 20);
      return withScreening({ verdict: 'REVIEW', kind: 'tx', chain: null, method: `${p.kind === 'batch' ? `wallet_sendCalls · ${plural(list.length, 'call')}` : 'transaction'} on chain ${id}`, simulated: false, asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: `Guard does not support chain ${id}: it could not simulate this request, only screen it against its bundled lists` }] }, hits, st, self);
    }
    if (!list.length) return withScreening({ verdict: 'REVIEW', kind: 'tx', chain, method: 'wallet_sendCalls · empty batch', asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: 'the batch contains no calls' }] }, [], listStatus(), self);
    if (list.length > MAX_BATCH) return withScreening({ verdict: 'REVIEW', kind: 'tx', chain, method: `wallet_sendCalls · ${list.length} calls`, simulated: false, asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: `the batch has ${list.length} calls, unusually many: Guard screened every call against its bundled lists, but checks at most ${MAX_BATCH} calls one by one. Read each call in your wallet` }] }, localHits(), listStatus(), self);
    const deploys = list.map((tx, i) => (tx?.to ? -1 : i)).filter((i) => i >= 0);
    // a contract deployment (no `to`): its code is not read, but its init code is screened. Inside a batch every other
    // call is still checked on its own (a deployment never hides them)
    const initHits = deploys.flatMap((i) => screenPayload(String(list[i]?.data || list[i]?.input || ''))?.sanctioned ?? []);
    if (deploys.length === list.length) return withScreening({ verdict: 'REVIEW', kind: 'tx', chain, method: list.length > 1 ? `wallet_sendCalls · ${plural(list.length, 'contract deployment')}` : 'contract deployment', simulated: false, asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: list.length > 1 ? 'every call in this batch deploys a new contract' : 'this transaction deploys a new contract' }] }, initHits, listStatus(), self);
    if (deploys.length) return withScreening(await batchWithDeployments(p, chain, list, deploys), initHits, listStatus(), self);
    return analyzeCalls(p, chain, list, p.kind === 'batch');
  }
  if (p.kind === 'typed') {
    let typed = p.typed;
    if (typeof typed === 'string') typed = JSON.parse(typed);
    if (Array.isArray(typed)) return legacyTypedData(p, typed, chain);
    let r = await analyzeTypedData(ctx, { chainId: p.chainId, from: p.from, typed });
    if (!r.chain && !r.grants.length) r = { ...r, verdict: 'REVIEW' };
    // an ERC-7710 delegation, or typed data shaped like an EIP-7702 authorization: named, at least Review carefully
    const dlg = !r.grants.length ? typedDelegation(typed) : null;
    if (dlg) {
      const app = typed?.domain?.name ? ` · ${String(typed.domain.name).slice(0, 40)}` : '';
      r = { ...r, verdict: worst(r.verdict, dlg.verdict), method: dlg.method + app, warnings: [...dlg.warnings, ...r.warnings.filter((w) => !/^unrecognised signature type/.test(w.message))] };
      if (dlg.delegate) r = withRecipientCheck(r, checkRecipient(await recipients(), dlg.delegate));
    }
    // look-alike check on permit spenders and clearly named recipients, and on the pay-to of a payment signature (EIP-3009
    // `to`, x402 upto witness.to) and the spender of a SpendPermission (lib/agentperms.js namedTargets); spenders and
    // payees are remembered on Continue
    const mem = await recipients();
    const named = new Map(signatureTargets(typed).map((t) => [t.address, t]));
    for (const t of namedTargets(typed)) named.set(t.address, t);
    const targets = [...named.values()].filter((t) => t.address !== lc(p.from)).map((t) => ({ ...t, check: checkRecipient(mem, t.address) }));
    r = withRecipientCheck(r, worstCheck(targets.map((t) => t.check)));
    // screening as the server's Firewall screens typed data: the spenders and recipients found above, and the whole
    // payload (strings with or without 0x at any offset, uint fields, 48 levels deep)
    r = withScreening(r, [...new Map([...screenAddresses(targets.map((t) => t.address)), ...(screenPayload({ domain: typed?.domain, message: typed?.message })?.sanctioned ?? [])].map((h) => [h.address, h])).values()], listStatus(), p.from);
    const keep = targets.filter((t) => (t.role === 'spender' || (t.role === 'payee' && !payeeCheck(chain, t.address))) && t.check?.level !== 'lookalike' && !isListed(t.address)).map((t) => t.address);
    return keep.length ? { ...r, counterparties: keep } : r;
  }
  if (p.kind === 'message') {
    // the EIP-7702 authorization pre-image (0x05 || rlp([chainId, address, nonce])) as a message: nobody needs it signed
    // except to get a delegation (eth_sign of its hash is the delegation itself)
    const pre = p.method === 'personal_sign' ? preimageOf(p.message) : null;
    if (pre) {
      const d = await delegationResult(chain, { list: [pre], from: p.from, chainId: p.chainId, method: 'personal_sign · EIP-7702 authorization' });
      return { ...d, verdict: 'DO_NOT_SIGN', warnings: [...d.warnings, { severity: 'high', message: 'the message is an EIP-7702 authorization pre-image; no site needs it signed except to get a delegation' }] };
    }
    const r = { ...analyzeMessage({ method: p.method, message: p.message, from: p.from, origin: p.origin }), chain };
    // a message naming a listed address, as text at any offset or as raw hex: screened like the Firewall screens personal_sign
    // an address split by spaces or line breaks in the text is screened too (the text with its whitespace removed): an
    // exact 40-hex match across words is the address itself
    const texts = [p.message, r.message].filter((t) => typeof t === 'string' && t.length <= 65_536);
    return withScreening(r, screenPayload([p.message, r.message, ...texts.map((t) => t.replace(/\s+/g, ''))])?.sanctioned ?? [], listStatus(), p.from);
  }
  throw new Error('unknown request');
}

const METHOD = { tx: 'transaction', batch: 'wallet_sendCalls', typed: 'typed signature', message: 'message signature', authorization: 'EIP-7702 authorization', permissions: 'permission request' };

api.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    // settings and the look-alike memory change only from Guard's own pages, never from a content script (lib/sender.js)
    if (!allowedFrom(msg, sender, api.runtime)) return { error: 'not allowed from this sender' };
    if (msg?.type === 'state') return stateFor(await state(), sender);
    if (msg?.type === 'analyze') {
      let r;
      try { r = await analyze(msg.payload); } catch (e) {
        // "Could not check" (network error, rate limit, timeout): kept in the history, counted apart from checks
        r = { verdict: 'ERROR', kind: msg.payload?.kind, error: e?.message || String(e), method: METHOD[msg.payload?.kind] };
        await remember({ at: Date.now(), site: msg.payload?.origin, verdict: 'ERROR', method: r.method }, ['failed']);
        return { ...r, request_id: await holdForDecision(r, sender, msg.payload) };
      }
      if (r.verdict !== 'UNSUPPORTED') {
        await remember({ at: Date.now(), site: msg.payload.origin, verdict: r.verdict, method: r.method }, ['checked', ...(['REVIEW', 'DO_NOT_SIGN', 'WILL_REVERT'].includes(r.verdict) ? ['warned'] : [])]);
        return { ...r, request_id: await holdForDecision(r, sender, msg.payload) };
      }
      return r;
    }
    if (msg?.type === 'decision') {
      // only for a request this worker checked, once, from the tab it came from; the addresses are the worker's own
      const held = await takeDecision(msg.request_id, sender);
      if (!held) return { ok: false, error: 'unknown request' };
      if (msg.decision === 'reject') await remember(null, ['blocked']);
      else if (msg.decision === 'continue' && held.counterparties.length) await rememberRecipients(held.counterparties, held.from, held.site || '');
      return { ok: true };
    }
    if (msg?.type === 'recipients') { await addsLog(); return { count: (await recipients()).length }; }
    if (msg?.type === 'forget-recipients') {
      // Clear: the memory, the log of when and on which site new addresses were added, and what open cards would remember
      for (const k of ['recipients', 'recipientAdds']) await api.storage.local.remove(k);
      await withPending((all) => { for (const k of Object.keys(all)) all[k].counterparties = []; });
      return { count: 0 };
    }
    if (msg?.type === 'sanctions') return listStatus();
    if (msg?.type === 'badge') return badge(msg.slug);
    if (msg?.type === 'scan') return scan(msg.text); // also used as a test hook
    // the popup's "Check an address" box: privileged (lib/sender.js), so only Guard's own pages get here (the answer says
    // whether an address imitates one you used); the network is used only from here
    if (msg?.type === 'check') return checkAddress(ctx, String(msg.text ?? '').slice(0, 4096), { memory: await recipients() });
    if (msg?.type === 'set') { await api.storage.local.set(msg.values); return state(); }
    return { error: 'unknown message' };
  })().then(reply, (e) => reply({ error: e?.message || String(e) }));
  return true; // async reply
});

async function menus() {
  try { await api.contextMenus.removeAll(); } catch { /* none yet */ }
  api.contextMenus.create({ id: 'leeway-scan', title: 'Scan with Leeway', contexts: ['selection'] });
}
api.runtime.onInstalled.addListener(menus);
// First run: the welcome page (what Guard does and never does, how to try it safely), opened once per profile: on a
// fresh install only (never on an update or a browser update), and only if storage.local has no `welcomeShown` yet.
// An unpacked build (--load-extension, a Firefox temporary add-on) reports "install" on every browser start; the flag
// keeps that to one tab. tabs.create needs no permission.
api.runtime.onInstalled.addListener(async (details) => {
  if (details?.reason !== 'install') return;
  try {
    if ((await api.storage.local.get('welcomeShown'))?.welcomeShown) return;
    await api.storage.local.set({ welcomeShown: Date.now() });
    await api.tabs.create({ url: api.runtime.getURL('welcome.html') });
  } catch { /* no welcome page: Guard works the same */ }
});
api.runtime.onStartup?.addListener(menus);
api.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'leeway-scan' || !tab?.id) return;
  api.tabs.sendMessage(tab.id, { type: 'leeway-toast', pending: true }).catch(() => {});
  const result = await scan(info.selectionText).catch((e) => ({ error: e.message }));
  api.tabs.sendMessage(tab.id, { type: 'leeway-toast', result }).catch(() => {});
});
