// Leeway Guard · background. Runs every check locally with the same core as the Leeway MCP
// server, keeps counters in local storage, owns the "Scan with Leeway" context menu.
import { simulateTx } from './lib/onchain.js';
import { ctx, chainName } from './lib/chains.js';
import { analyzeTypedData, analyzeMessage, scanAddress, signatureTargets } from './lib/analyze.js';
import { counterparty, checkRecipient, recordRecipient, withRecipientCheck, worstCheck } from './lib/poison.js';
import { decodeCall, callFacts, assessCall, rejudge, worst, RANK, PERMIT2 } from './lib/calls.js';
import { innerCalls, labelOn, MAX_INNER } from './lib/wrappers.js';
import { listStatus, screenCalls, screenPayload, screenAddresses, revokesConfirmed, withScreening, isSanctioned } from './lib/screen.js';
import { SLUG_RE, fetchProfile, verifyBadge, NO_PROFILE } from './lib/badge.js';
import { analyzeDelegation, preimageOf, typedDelegation, analyzePermissions } from './lib/delegation.js';
import { isSetCodeType } from './lib/eip7702-core.js';

const api = globalThis.browser ?? globalThis.chrome;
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
async function rememberRecipients(addresses) {
  let list = await recipients();
  for (const a of addresses) list = recordRecipient(list, a);
  await api.storage.local.set({ recipients: list });
}

const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const INCOMPLETE = 'Could not decode all inner calls · review carefully';
const UNCONFIRMED = 'could not confirm your allowance changes';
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
  const calls = await Promise.all(entries.map(async (e) => {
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
    return c;
  }));
  const steps = list.map(step);
  const last = steps[steps.length - 1];
  let r;
  try {
    // the core reports "node unreachable / rate-limited" as status 'unavailable', never as a revert:
    // here that becomes "Could not check" (unless a local check already says Do not sign)
    const unchecked = (x) => { if (x.status === 'unavailable') throw new Error(`could not simulate: ${x.error}`); return x; };
    r = unchecked(await simulateTx(ctx, { chain, from, ...last, preCalls: steps.slice(0, -1) }));
    if (steps.length > 1 && !r.simulated_with?.startsWith('eth_simulateV1')) { // old node: no in-block sequencing
      const each = (await Promise.all(steps.map((s) => simulateTx(ctx, { chain, from, ...s })))).map(unchecked);
      r = { ...each[each.length - 1], status: each.some((x) => x.status === 'reverted') ? 'reverted' : 'success',
        steps: each.map((x, i) => ({ step: i + 1, status: x.status })), asset_changes: each.flatMap((x) => x.asset_changes), approvals: each.flatMap((x) => x.approvals),
        warnings: [{ severity: 'medium', message: 'this node cannot simulate the batch in one block: each call was simulated on its own, without the effects of the calls before it' }, ...each.flatMap((x) => x.warnings)] };
      r.verdict = rejudge(r);
    }
  } catch (e) { // the local checks still stand when the simulation cannot run
    if (!hits.length && !calls.some((c) => c.check?.level === 'lookalike' || c.verdict === 'DO_NOT_SIGN')) throw e;
    r = { verdict: 'DO_NOT_SIGN', method: calls[0].label.split(' ')[0], asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: `simulation unavailable: ${e.message}` }] };
  }
  r = { ...r, kind: 'tx', verdict: r.verdict === 'NEEDS_APPROVAL' ? 'REVIEW' : r.verdict };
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
    if (hits.length && screenCalls([c.tx])?.sanctioned.some((h) => hits.some((x) => x.address === h.address))) { c.verdict = 'DO_NOT_SIGN'; c.note = 'names a sanctioned address'; }
    else if (c.check?.level === 'lookalike') { c.verdict = 'DO_NOT_SIGN'; c.note = 'look-alike of an address you used before'; }
    else if (c.check?.level === 'suffix') c.verdict = worst(c.verdict, 'REVIEW');
  });
  r.verdict = worst(r.verdict, calls.map((c) => c.verdict));
  r.summary = calls.find((c) => c.summary)?.summary ?? r.summary;
  const wrapped = wraps.some(Boolean);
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
  r = withScreening(r, hits);
  r.warnings = r.warnings.filter((w, i, all) => all.findIndex((x) => x.message === w.message) === i);
  const row = (c) => ({ index: c.top + 1, ref: c.ref, label: c.label, verdict: c.verdict, note: c.note, ...(c.inner && { inner: true, depth: c.inner.depth }) });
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
      calls: calls.map(row),
      summary: r.summary || `A batch of ${plural(list.length, 'call')}${atomic ? ' that run together or not at all' : ''}, simulated in order. The verdict is the worst of the calls.` };
  } else if (wrapped) {
    // the popup history shows the method: name the wrapper and how many inner calls it runs
    r = { ...r, method: `${wraps[0].name} · ${plural(wraps[0].count, 'inner call')}${problems.length ? ' · not fully decoded' : ''}`, calls: calls.filter((c) => c.inner).map(row) };
  }
  // remembered only once you continue, and never a flagged look-alike or a sanctioned address; an inner call counts
  // only when it runs as you or your Safe (a Multicall3 inner call runs as Multicall3: not a counterparty you used)
  const keep = [...new Set(calls.filter((c) => (!c.inner || c.inner.runsAs) && c.cp && c.cp.address !== from && c.check?.level !== 'lookalike' && !isSanctioned(c.cp.address)).map((c) => c.cp.address))];
  return keep.length ? { ...r, counterparties: keep } : r;
}

/** "Scan with Leeway": the GoPlus result, plus the bundled sanctions list (a listed address is flagged whatever GoPlus says). */
async function scan(text) {
  const r = await scanAddress(ctx, text);
  if (r?.address && isSanctioned(r.address)) {
    const st = listStatus();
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
  return withScreening(r, screenAddresses(delegates));
}

async function analyze(p) {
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
    return withScreening(r, screenPayload(p.request)?.sanctioned ?? []);
  }
  if (p.kind === 'tx' || p.kind === 'batch') {
    if (!chain) return { verdict: 'UNSUPPORTED', chainId: p.chainId };
    const list = p.kind === 'tx' ? [{ ...(p.tx || {}), from: p.tx?.from || p.from }] : (Array.isArray(p.calls) ? p.calls.map((c) => ({ ...c, from: p.from })) : []);
    if (!list.length) return { verdict: 'REVIEW', kind: 'tx', chain, method: 'wallet_sendCalls · empty batch', asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: 'the batch contains no calls' }] };
    if (list.length > 25) return { verdict: 'REVIEW', kind: 'tx', chain, method: `wallet_sendCalls · ${list.length} calls`, asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: `the batch has ${list.length} calls, too many to check one by one: read each call in your wallet` }] };
    if (list.some((tx) => !tx?.to)) return { verdict: 'REVIEW', kind: 'tx', chain, method: 'contract deployment', asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: 'this transaction deploys a new contract' }] };
    return analyzeCalls(p, chain, list, p.kind === 'batch');
  }
  if (p.kind === 'typed') {
    let typed = p.typed;
    if (typeof typed === 'string') typed = JSON.parse(typed);
    let r = await analyzeTypedData(ctx, { chainId: p.chainId, from: p.from, typed });
    if (!r.chain && !r.grants.length) r = { ...r, verdict: 'REVIEW' };
    // an ERC-7710 delegation, or typed data shaped like an EIP-7702 authorization: named, at least Review carefully
    const dlg = !r.grants.length ? typedDelegation(typed) : null;
    if (dlg) {
      const app = typed?.domain?.name ? ` · ${String(typed.domain.name).slice(0, 40)}` : '';
      r = { ...r, verdict: worst(r.verdict, dlg.verdict), method: dlg.method + app, warnings: [...dlg.warnings, ...r.warnings.filter((w) => !/^unrecognised signature type/.test(w.message))] };
      if (dlg.delegate) r = withRecipientCheck(r, checkRecipient(await recipients(), dlg.delegate));
    }
    // look-alike check on permit spenders and clearly named recipients; spenders are remembered on Continue
    const mem = await recipients();
    const targets = signatureTargets(typed).filter((t) => t.address !== lc(p.from)).map((t) => ({ ...t, check: checkRecipient(mem, t.address) }));
    r = withRecipientCheck(r, worstCheck(targets.map((t) => t.check)));
    // screening as the server's Firewall screens typed data: the spenders and recipients found above, and the whole
    // payload (strings with or without 0x at any offset, uint fields, 48 levels deep)
    r = withScreening(r, [...new Map([...screenAddresses(targets.map((t) => t.address)), ...(screenPayload({ domain: typed?.domain, message: typed?.message })?.sanctioned ?? [])].map((h) => [h.address, h])).values()]);
    const keep = targets.filter((t) => t.role === 'spender' && t.check?.level !== 'lookalike' && !isSanctioned(t.address)).map((t) => t.address);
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
    return withScreening(r, screenPayload([p.message, r.message])?.sanctioned ?? []);
  }
  throw new Error('unknown request');
}

const METHOD = { tx: 'transaction', batch: 'wallet_sendCalls', typed: 'typed signature', message: 'message signature', authorization: 'EIP-7702 authorization', permissions: 'permission request' };

api.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    if (msg?.type === 'state') return state();
    if (msg?.type === 'analyze') {
      let r;
      try { r = await analyze(msg.payload); } catch (e) {
        // "Could not check" (network error, rate limit, timeout): kept in the history, counted apart from checks
        r = { verdict: 'ERROR', kind: msg.payload?.kind, error: e?.message || String(e), method: METHOD[msg.payload?.kind] };
        await remember({ at: Date.now(), site: msg.payload?.origin, verdict: 'ERROR', method: r.method }, ['failed']);
        return r;
      }
      if (r.verdict !== 'UNSUPPORTED') {
        await remember({ at: Date.now(), site: msg.payload.origin, verdict: r.verdict, method: r.method }, ['checked', ...(['REVIEW', 'DO_NOT_SIGN', 'WILL_REVERT'].includes(r.verdict) ? ['warned'] : [])]);
      }
      return r;
    }
    if (msg?.type === 'decision') {
      if (msg.decision === 'reject') await remember(null, ['blocked']);
      else if (msg.decision === 'continue' && Array.isArray(msg.counterparties)) await rememberRecipients(msg.counterparties.slice(0, 20));
      return { ok: true };
    }
    if (msg?.type === 'recipients') return { count: (await recipients()).length };
    if (msg?.type === 'forget-recipients') { await api.storage.local.remove('recipients'); return { count: 0 }; }
    if (msg?.type === 'sanctions') return listStatus();
    if (msg?.type === 'badge') return badge(msg.slug);
    if (msg?.type === 'scan') return scan(msg.text); // also used as a test hook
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
api.runtime.onStartup?.addListener(menus);
api.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'leeway-scan' || !tab?.id) return;
  api.tabs.sendMessage(tab.id, { type: 'leeway-toast', pending: true }).catch(() => {});
  const result = await scan(info.selectionText).catch((e) => ({ error: e.message }));
  api.tabs.sendMessage(tab.id, { type: 'leeway-toast', result }).catch(() => {});
});
