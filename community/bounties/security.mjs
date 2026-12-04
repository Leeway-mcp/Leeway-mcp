#!/usr/bin/env node
// Break Leeway: security bounty tooling (bounty type "security", severity tiers). The owner sends every payout by hand
// from the program's payout wallet; this tool never holds a key and never sends anything. It only:
//   1. records an award (report, tier, currency, researcher wallet) with the amount taken from program.json,
//   2. prepares the payout list the owner sends from,
//   3. verifies afterwards, on chain, that the transfer happened exactly as listed, and records the tx.
//
//   node bounties/security.mjs show                                         program, tiers, awards (owner terminal)
//   node bounties/security.mjs award <id> --report <GHSA-…|ref> --tier <critical|high|medium|low>
//                                    --currency <LEEWAY|USDC> --wallet 0x… [--researcher <@handle>] [--fixed-in <version>]
//   node bounties/security.mjs payout <id>[,<id>…] [--out file]             payout list for the owner (sends nothing)
//   node bounties/security.mjs verify <id> --tx 0x…                         checks the receipt on chain, marks it paid
//
// Options: --program <program.json> --awards <security-awards.json> --data-dir <dir> --rpc <url>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { GENESIS, TRANSFER_TOPIC, canonical, fmtUnits, isAddr, isMain, lc, parseArgs, sha256, stableJson, toUnits, withManifest, writeFileAtomic } from '../rewards/lib.mjs';
import { excludedSet, readJson } from '../contest/lib.mjs';

export const SHERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROGRAM = path.join(SHERE, 'program.json');
export const DEFAULT_SAWARDS = path.join(SHERE, 'security-awards.json');
export const DEFAULT_SDATA = path.join(SHERE, 'data');
export const TIERS = Object.freeze(['critical', 'high', 'medium', 'low']);
export const CURRENCIES = Object.freeze(['LEEWAY', 'USDC']);
export const LEEWAY_TOKEN = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
export const CHAIN_ID = 4663;
export const AWARD_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A GitHub advisory id (GHSA-xxxx-xxxx-xxxx) or a short private reference for an email report. */
export const REPORT_REF = /^(?:GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}|[A-Za-z0-9][A-Za-z0-9._:-]{2,59})$/;
export const SAWARDS_README = 'Public record of every Break Leeway award (community/bounties/README.md, section "Break Leeway"). Written by security.mjs award/verify; commit it with every change. Amounts always come from program.json. Duplicates get credit only and have no entry here.';

const stripMeta = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith('_')));
const amountOk = (v) => v === null || (typeof v === 'string' && /^[1-9]\d{0,29}$/.test(v));

/* ---------- program ---------- */

export function loadProgram(file = DEFAULT_PROGRAM) {
  return { ...normalizeProgram(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(path.resolve(file))), file: path.resolve(file) };
}

/** Validates program.json. Amounts may all be null (pre-launch); any amount requires the payout wallet. */
export function normalizeProgram(raw, baseDir = SHERE) {
  const r = stripMeta(raw);
  if (r.chainId !== CHAIN_ID) throw new Error(`program: chainId must be ${CHAIN_ID} (Robinhood Chain)`);
  const cur = stripMeta(r.currencies);
  const currencies = {};
  for (const c of CURRENCIES) {
    const x = stripMeta(cur[c]);
    if (!x || !Number.isInteger(x.decimals) || x.decimals < 0 || x.decimals > 36) throw new Error(`program: currencies.${c}.decimals must be an integer`);
    if (x.token !== null && !isAddr(x.token)) throw new Error(`program: currencies.${c}.token must be an address or null`);
    currencies[c] = { token: x.token ? getAddress(lc(x.token)) : null, decimals: x.decimals };
  }
  if (lc(currencies.LEEWAY.token) !== LEEWAY_TOKEN || currencies.LEEWAY.decimals !== 18) throw new Error('program: currencies.LEEWAY must be the $LEEWAY token with 18 decimals');
  const tiersRaw = stripMeta(r.tiers);
  const keys = Object.keys(tiersRaw).sort();
  if (keys.join() !== [...TIERS].sort().join()) throw new Error(`program: tiers must be exactly ${TIERS.join(', ')}`);
  const tiers = {};
  let anyAmount = false;
  for (const t of TIERS) {
    const x = stripMeta(tiersRaw[t]);
    tiers[t] = {};
    for (const c of CURRENCIES) {
      const v = x[c] === undefined ? null : x[c];
      if (!amountOk(v)) throw new Error(`program: tiers.${t}.${c} must be null or a whole number of tokens as a string`);
      if (v !== null && !currencies[c].token) throw new Error(`program: tiers.${t}.${c} is set but currencies.${c}.token is not`);
      tiers[t][c] = v;
      if (v !== null) anyAmount = true;
    }
  }
  const poolRaw = stripMeta(r.pool);
  const pool = {};
  for (const c of CURRENCIES) {
    const v = poolRaw[c] === undefined ? null : poolRaw[c];
    if (!amountOk(v)) throw new Error(`program: pool.${c} must be null or a whole number of tokens as a string`);
    pool[c] = v;
    if (v !== null) anyAmount = true;
  }
  if (r.payoutWallet !== null && !isAddr(r.payoutWallet)) throw new Error('program: payoutWallet must be an address or null');
  if (anyAmount && !r.payoutWallet) throw new Error('program: an amount is set but payoutWallet is not; set the payout wallet first');
  return {
    program: String(r.program || 'break-leeway'), chainId: r.chainId, rpc: r.rpc || 'https://rpc.mainnet.chain.robinhood.com',
    explorer: r.explorer || 'https://robinhoodchain.blockscout.com', currencies, tiers, pool,
    payoutWallet: r.payoutWallet ? getAddress(lc(r.payoutWallet)) : null, pledges: { enabled: stripMeta(r.pledges).enabled === true },
    disclosureDays: r.disclosureDays, launched: anyAmount,
    excludedAddresses: (r.excludedAddresses || []).map(lc), exclusionsFile: r.exclusionsFile ? path.resolve(baseDir, r.exclusionsFile) : null, baseDir,
  };
}

/** Amount for one tier and currency: { tokens, units, token, decimals } or throws with the reason. */
export function tierAmount(prog, tier, currency) {
  if (!TIERS.includes(tier)) throw new Error(`unknown tier "${tier}" (use ${TIERS.join(', ')})`);
  if (!CURRENCIES.includes(currency)) throw new Error(`unknown currency "${currency}" (use ${CURRENCIES.join(' or ')})`);
  const tokens = prog.tiers[tier][currency];
  if (tokens === null) throw new Error(`program.json has no ${currency} amount for the ${tier} tier yet (amounts are announced at launch)`);
  const c = prog.currencies[currency];
  if (!c.token) throw new Error(`program.json has no ${currency} token address`);
  return { tokens, units: toUnits(tokens, c.decimals), token: c.token, decimals: c.decimals };
}

/** Never paid: zero, dEaD, both tokens, excludedAddresses, rewards exclusions + treasury, the payout wallet. */
export function securityExcluded(prog) {
  const set = excludedSet({ token: LEEWAY_TOKEN, excludedAddresses: prog.excludedAddresses, exclusionsFile: prog.exclusionsFile }, prog.baseDir || SHERE);
  set.add('0x000000000000000000000000000000000000dead');
  if (prog.currencies.USDC.token) set.add(lc(prog.currencies.USDC.token));
  if (prog.payoutWallet) set.add(lc(prog.payoutWallet));
  return set;
}

/* ---------- awards (public, committed) ---------- */

export const readSecurityAwards = (file = DEFAULT_SAWARDS) => { const a = readJson(file, { awards: {} }); return { awards: a.awards || {} }; };
export const writeSecurityAwards = (file, doc) => writeFileAtomic(file, stableJson({ _README: SAWARDS_README, awards: doc.awards || {} }));

/**
 * Record an award. One report = one award (first valid report wins; duplicates get credit only, no award).
 * The amount is copied from program.json at award time and re-checked against program.json at payout time.
 * @returns {{ok:boolean, message:string, award?:object}}
 */
export function awardSecurity({ prog, doc, id, report, tier, currency, wallet, researcher = null, fixedIn = null, now = Date.now }) {
  const no = (message) => ({ ok: false, message });
  if (!AWARD_ID.test(String(id || ''))) return no(`award id must match ${AWARD_ID}`);
  if (doc.awards[id]) return no(`award ${id} already exists`);
  if (!REPORT_REF.test(String(report || ''))) return no('--report must be the GitHub advisory id (GHSA-xxxx-xxxx-xxxx) or a short private reference');
  const dup = Object.entries(doc.awards).find(([, a]) => lc(a.report) === lc(report));
  if (dup) return no(`report ${report} is already awarded as ${dup[0]}: one report per issue, duplicates get credit only`);
  if (!prog.payoutWallet) return no('program.json has no payoutWallet: set it before awarding');
  let amt;
  try { amt = tierAmount(prog, tier, currency); } catch (e) { return no(e.message); }
  if (!isAddr(wallet)) return no('--wallet must be a 0x address');
  if (securityExcluded(prog).has(lc(wallet))) return no(`wallet ${wallet} is excluded (team, treasury, payout wallet, token, burn)`);
  if (researcher !== null && !/^@?[A-Za-z0-9_.-]{1,39}$/.test(String(researcher))) return no('--researcher must be a public handle such as @name');
  if (fixedIn !== null && !/^\d+\.\d+\.\d+$/.test(String(fixedIn))) return no('--fixed-in must be a version such as 0.7.5');
  const award = {
    report: String(report), tier, currency, tokens: amt.tokens, wallet: getAddress(lc(wallet)), researcher: researcher === null ? null : String(researcher),
    fixedIn: fixedIn === null ? null : String(fixedIn), awardedAt: new Date(now()).toISOString(), paid: null,
  };
  doc.awards[id] = award;
  return { ok: true, award, message: `award ${id}: ${tier}, ${amt.tokens} ${currency} → ${award.wallet} (report ${award.report}). Commit security-awards.json, then run payout ${id}.` };
}

/* ---------- payout list (the owner sends it) ---------- */

/** Payout list for the owner. Each amount is re-derived from program.json; a mismatch with the award refuses. */
export function buildSecurityPayout(prog, doc, ids) {
  const uniq = [...new Set(ids.map(String))].sort();
  if (!uniq.length) throw new Error('no award ids given');
  if (!prog.payoutWallet) throw new Error('program.json has no payoutWallet');
  const excluded = securityExcluded(prog);
  const transfers = uniq.map((id) => {
    const a = doc.awards[id];
    if (!a) throw new Error(`award ${id} does not exist`);
    if (a.paid) throw new Error(`award ${id} is already paid (${a.paid.txHash})`);
    const amt = tierAmount(prog, a.tier, a.currency);
    if (amt.tokens !== a.tokens) throw new Error(`award ${id}: recorded ${a.tokens} ${a.currency} but program.json now says ${amt.tokens} for ${a.tier}; resolve by hand`);
    if (excluded.has(lc(a.wallet))) throw new Error(`award ${id}: wallet ${a.wallet} is excluded`);
    return { award: id, report: a.report, tier: a.tier, currency: a.currency, token: amt.token, decimals: amt.decimals, to: getAddress(lc(a.wallet)), tokens: amt.tokens, amount: amt.units.toString() };
  });
  const id = uniq.length === 1 ? uniq[0] : `batch-${sha256(canonical(uniq)).slice(0, 12)}`;
  return withManifest({
    kind: 'security', program: prog.program, id, chainId: prog.chainId, from: prog.payoutWallet, transfers,
    note: 'Send each transfer by hand from the payout wallet, then run: security.mjs verify <award> --tx <hash>. This file sends nothing.',
    prevManifest: GENESIS,
  });
}

/* ---------- on-chain verification ---------- */

/** Minimal read-only RPC: chain id and transaction receipt. */
export function makeReceiptRpc(url, fetchImpl = globalThis.fetch) {
  let n = 0;
  const call = async (method, params = []) => {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`rpc ${method}: HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`rpc ${method}: ${j.error.message || 'error'}`);
    return j.result;
  };
  return { chainId: async () => Number(BigInt(await call('eth_chainId'))), receipt: (hash) => call('eth_getTransactionReceipt', [hash]) };
}

const topicAddr = (t) => '0x' + lc(t).slice(26);

/**
 * Check that tx `txHash` is a successful transaction on Robinhood Chain containing a Transfer of exactly the awarded
 * amount of the awarded token, from the payout wallet to the awarded wallet, and that no other award already uses it.
 * On success the award is marked paid in `doc` (caller writes the file). Returns {ok, message}.
 */
export async function verifySecurityPayment({ prog, doc, id, txHash, rpc, now = Date.now }) {
  const no = (message) => ({ ok: false, message });
  const a = doc.awards[id];
  if (!a) return no(`award ${id} does not exist`);
  if (a.paid) return no(`award ${id} is already marked paid (${a.paid.txHash})`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash || ''))) return no('--tx must be a 32-byte transaction hash');
  const used = Object.entries(doc.awards).find(([k, x]) => k !== id && x.paid && lc(x.paid.txHash) === lc(txHash));
  if (used) return no(`transaction ${txHash} already pays award ${used[0]}`);
  if (!prog.payoutWallet) return no('program.json has no payoutWallet');
  let amt;
  try { amt = tierAmount(prog, a.tier, a.currency); } catch (e) { return no(e.message); }
  if (amt.tokens !== a.tokens) return no(`award ${id}: recorded ${a.tokens} ${a.currency} but program.json now says ${amt.tokens}; resolve by hand`);
  const cid = await rpc.chainId();
  if (cid !== prog.chainId) return no(`RPC chain id ${cid} is not ${prog.chainId}`);
  const rc = await rpc.receipt(txHash);
  if (!rc) return no(`transaction ${txHash} has no receipt yet (not mined, or wrong chain)`);
  if (BigInt(rc.status) !== 1n) return no(`transaction ${txHash} failed on chain`);
  const hits = (rc.logs || []).filter((l) => lc(l.address) === lc(amt.token) && lc(l.topics?.[0]) === TRANSFER_TOPIC && l.topics.length === 3
    && topicAddr(l.topics[1]) === lc(prog.payoutWallet) && topicAddr(l.topics[2]) === lc(a.wallet));
  if (!hits.length) return no(`transaction ${txHash} has no ${a.currency} transfer from the payout wallet ${prog.payoutWallet} to ${a.wallet}`);
  const exact = hits.find((l) => BigInt(l.data === '0x' ? 0 : l.data) === amt.units);
  if (!exact) return no(`transaction ${txHash} sends ${hits.map((l) => fmtUnits(BigInt(l.data), amt.decimals, 2)).join(', ')} ${a.currency}, not the awarded ${a.tokens}`);
  a.paid = { txHash: lc(txHash), block: Number(BigInt(rc.blockNumber)), at: new Date(now()).toISOString() };
  return { ok: true, message: `award ${id} paid: ${a.tokens} ${a.currency} → ${a.wallet} in ${a.paid.txHash} (block ${a.paid.block}). Commit security-awards.json.` };
}

/* ---------- CLI ---------- */

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, arg] = args._;
  const say = (s) => console.log(s);
  try {
    const prog = loadProgram(args.program || DEFAULT_PROGRAM);
    const awardsFile = args.awards || DEFAULT_SAWARDS;
    const doc = readSecurityAwards(awardsFile);
    if (cmd === 'show') {
      say(`program ${prog.program} on chain ${prog.chainId}, ${prog.launched ? 'amounts set' : 'pre-launch: amounts are announced at launch'}`);
      say(`  payout wallet ${prog.payoutWallet || 'not set'} · pledges ${prog.pledges.enabled ? 'on' : 'coming at launch'}`);
      for (const t of TIERS) say(`  ${t.padEnd(9)} ${CURRENCIES.map((c) => `${prog.tiers[t][c] ?? '-'} ${c}`).join(' · ')}`);
      say(`  pool      ${CURRENCIES.map((c) => `${prog.pool[c] ?? '-'} ${c}`).join(' · ')}`);
      for (const [id, a] of Object.entries(doc.awards)) say(`  award ${id.padEnd(20)} ${a.tier.padEnd(8)} ${a.tokens} ${a.currency} → ${a.wallet} ${a.paid ? `paid ${a.paid.txHash}` : 'unpaid'}`);
    } else if (cmd === 'award') {
      const r = awardSecurity({ prog, doc, id: arg, report: args.report, tier: args.tier, currency: args.currency, wallet: args.wallet, researcher: typeof args.researcher === 'string' ? args.researcher : null, fixedIn: typeof args['fixed-in'] === 'string' ? args['fixed-in'] : null });
      if (r.ok) writeSecurityAwards(awardsFile, doc);
      say(`${r.ok ? '✓' : '✕'} ${r.message}`);
      process.exit(r.ok ? 0 : 1);
    } else if (cmd === 'payout') {
      if (!arg) throw new Error('usage: payout <id>[,<id>…] [--out file]');
      const p = buildSecurityPayout(prog, doc, String(arg).split(','));
      const file = typeof args.out === 'string' ? args.out : path.join(args['data-dir'] || DEFAULT_SDATA, 'payouts', `security-${p.id}.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, stableJson(p));
      say(`✓ payout list ${p.id}: ${p.transfers.length} transfer(s) from ${p.from} on chain ${p.chainId}. This tool sends nothing.`);
      for (const t of p.transfers) say(`  ${t.award.padEnd(20)} ${t.tier.padEnd(8)} ${t.tokens} ${t.currency} (${t.amount} base units of ${t.token}) → ${t.to}`);
      say(`  file     ${file}\n  manifest ${p.manifest}`);
      say('next: send each transfer from the payout wallet yourself, then: node bounties/security.mjs verify <award> --tx <hash>');
    } else if (cmd === 'verify') {
      if (!arg || typeof args.tx !== 'string') throw new Error('usage: verify <id> --tx 0x…');
      const r = await verifySecurityPayment({ prog, doc, id: arg, txHash: args.tx, rpc: makeReceiptRpc(args.rpc || prog.rpc) });
      if (r.ok) writeSecurityAwards(awardsFile, doc);
      say(`${r.ok ? '✓' : '✕'} ${r.message}`);
      process.exit(r.ok ? 0 : 1);
    } else {
      console.error('usage: node bounties/security.mjs show | award <id> --report … --tier … --currency … --wallet … | payout <id>[,<id>…] | verify <id> --tx 0x…');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✕ ${String(e.message).split('\n')[0]}`);
    process.exit(1);
  }
}
