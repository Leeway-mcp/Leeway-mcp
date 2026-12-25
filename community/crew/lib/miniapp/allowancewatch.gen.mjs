// GENERATED from server/src/allowancewatch.js by community/crew/scripts/sync-miniapp-allowances.mjs.
// Do not edit here: change leeway-mcp and regenerate. Everything below the import lines is copied byte for byte; the
// imports differ only in where they resolve from (viem from community/node_modules, logscan.js, if any, from server/src).
// Allowance watchdog (`leeway-mcp allowances`): which token allowances a wallet still has open, read from the chain
// alone, and which of them to revoke. Read-only: it signs nothing and writes nothing.
//
// Where the candidates come from (each source fails soft, the report says what was covered):
//   1. Approval events naming the wallet as owner: ERC-20 Approval(owner, spender, value) and Permit2's
//      Approval(owner, token, spender, amount, expiration) / Permit(...), read with eth_getLogs newest first in chunks
//      that adapt to the RPC's limits (a range limit it names is used as is; otherwise the chunk halves). Public RPCs
//      often refuse log queries without an address filter: the scan then filters on the candidate tokens below plus
//      Permit2. A node that keeps only recent logs ("archive" errors) ends the scan there and the report says how far
//      back it got.
//   2. Pairs checked directly, whatever the logs say: every candidate token (Leeway's curated tokens and x402 USDC for
//      the chain, tokens the agent used in the ledger, --token) against the spenders Leeway itself knows (Permit2, the
//      pinned KyberSwap router, the x402 upto proxy, LEEWAY_CONTRACT_ALLOWLIST, LEEWAY_APPROVE_ALLOW pins).
// Every candidate is then read live: ERC-20 allowance(owner, spender) and Permit2 allowance(owner, token, spender).
// The live value decides; events only nominate. A revoked (0) allowance and an expired Permit2 allowance are not shown.
//
// Events can be emitted by any contract, so a junk "token" can nominate itself and answer allowance() with anything:
// rows on tokens Leeway does not know say so (token.known = false), and the candidate count is capped.
//
// Risk per row (the highest wins): critical = spender on LEEWAY_DENYLIST or on a screening list (OFAC / the bundled
// malicious-address list); high = unlimited to a wallet (EOA) or to a spender Leeway does not know; medium = any
// allowance to a wallet, unlimited to a known spender; low = a spender Leeway does not know, unlimited to Permit2 (the
// standard Permit2 setup), an approval older than the stale age, a Permit2 allowance valid for months. critical and
// high are REVOKE, medium and low REVIEW, none OK.
//
// Each row names the exact revoke: ERC-20 approve(spender, 0) through the MCP tool revoke_allowance, Permit2
// approve(token, spender, 0, 0) through send_transaction. Both run Leeway's normal gate (simulation, policy, owner
// approval when the policy asks); this module never signs. docs/ALLOWANCES.md.
import { encodeFunctionData, keccak256, toBytes, formatUnits, hexToString } from 'viem';

export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;
const topic = (sig) => keccak256(toBytes(sig));
export const TOPICS = Object.freeze({
  approval: topic('Approval(address,address,uint256)'), // ERC-20 (3 topics); ERC-721 has the same signature with 4
  p2Approval: topic('Approval(address,address,address,uint160,uint48)'),
  p2Permit: topic('Permit(address,address,address,uint160,uint48,uint48)'),
});
const ERC20 = [
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
];
const P2 = [
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint160' }, { type: 'uint48' }], outputs: [] },
];
export const erc20RevokeData = (spender) => encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [spender, 0n] });
export const permit2RevokeData = (token, spender) => encodeFunctionData({ abi: P2, functionName: 'approve', args: [token, spender, 0n, 0] });

// "unlimited": 2^96-1 or more. UNI and COMP store uint96 and answer 2^96-1 for an infinite approval, and an "infinite"
// approval below 2^256-1 (2^160-1, as Permit2 flows grant) shrinks with every transferFrom on tokens like WETH9, so
// only a threshold catches it; 2^96 base units is more than any real balance of a token with up to 18 decimals
export const UNLIMITED_FROM = (1n << 96n) - 1n;
export const isUnlimited = (raw) => raw != null && raw >= UNLIMITED_FROM;

export const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const RANK = { critical: 0, high: 1, medium: 2, low: 3, none: 4 };
const verdictOf = (sev) => (sev === 'critical' || sev === 'high' ? 'REVOKE' : sev === 'none' ? 'OK' : 'REVIEW');
const DAY = 86_400;
const MAX_PAIRS = 300, MAX_META = 40, MAX_CODE = 100, MAX_TOKENS = 100;
// event pairs on a token Leeway does not know: at most this many per emitting contract in the first round, and at most
// MAX_LISTED_EVENTS pairs to a listed spender (red team R1 A-1: an Approval flood must not push real pairs out of view)
const PER_EMITTER = 5, MAX_LISTED_EVENTS = 50;
// event pairs on a token that is a candidate only because the agent used it (source "ledger": any token a swap or a
// transfer touched, the attacker's own included): at most this many go into the trusted tier, unlimited and newest
// first; the rest are ranked with the untrusted pairs (red team 1.9.0 pass 3, L-1: a token contract that once reached the
// ledger could otherwise emit any number of Approval events naming the wallet and have every one read, and carded, as
// trusted). Its pairs with the spenders Leeway knows are still always read
const LEDGER_TOKEN_EVENTS = 10;
// a token's symbol comes from the chain: printable ASCII only, short (it reaches a terminal and a chat)
const cleanSymbol = (s) => (typeof s === 'string' && s.trim() ? s.replace(/[^\x20-\x7e]/g, '?').trim().slice(0, 16) : null);
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (h, i) => h.slice(2 + i * 64, 2 + (i + 1) * 64);
const addrTopic = (a) => `0x${'0'.repeat(24)}${lc(a).slice(2)}`;
const topicAddr = (t) => (typeof t === 'string' && /^0x0{24}[0-9a-f]{40}$/i.test(t) ? `0x${lc(t).slice(26)}` : null);
const msg = (e) => String(e?.message ?? e).replace(/^RPC error: /, '').slice(0, 200);

/** What an RPC error from eth_getLogs means for the scan. */
export function classifyLogError(e) {
  const m = msg(e);
  const limit = /(?:maximum block range|block range (?:limit|is|of)|only|max(?:imum)? (?:range|blocks?)|up to|limited to)\D{0,24}(\d{3,9})/i.exec(m);
  if (limit && /range|block|span/i.test(m)) return { kind: 'range', limit: Number(limit[1]) };
  if (/specify an address|add an address|address (?:filter|is required|must)|requires? an? address/i.test(m)) return { kind: 'address_required' };
  // publicnode answers its archive limit with HTTP 403, and data.js rpc() keeps only the status: a 403 counts as that
  if (e?.status === 403 || /\b403\b|archive|pruned|missing trie|header not found|not available|history|too old|before.*(?:genesis|start)/i.test(m)) return { kind: 'archive' };
  if (e?.status === 429 || /\b429\b|rate.?limit|too many requests|capacity|throttl/i.test(m)) return { kind: 'rate_limited' };
  if (/range|too many|more than|result|limit|exceed|response size|timeout|timed out|aborted/i.test(m)) return { kind: 'range' };
  return { kind: 'other' };
}

/**
 * Approval logs of `owner`, newest first, from `latest` back to `fromBlock`. Never throws: what could not be read is in
 * `warnings`, and `oldest` is the oldest block actually covered without a gap reported.
 */
export async function scanApprovalLogs({ rpc, chain, owner, latest, fromBlock, tokens = [], chunk = 50_000, minChunk = 500, maxRequests = 200, parallel = 4, sleep }) {
  const topics = [[TOPICS.approval, TOPICS.p2Approval, TOPICS.p2Permit], addrTopic(owner)];
  const filtered = [...new Set([...tokens.map(lc), PERMIT2])];
  let mode = 'open', size = Math.max(minChunk, chunk), to = latest, requests = 0, retries = 0, oldest = latest + 1, calibrated = false;
  const logs = [], warnings = [], gaps = [];
  let stop = null;
  const query = (from, upto) => rpc(chain, 'eth_getLogs', [{ ...(mode === 'tokens' && { address: filtered }), fromBlock: hex(from), toBlock: hex(upto), topics }])
    .then((out) => { if (!Array.isArray(out)) throw new Error('eth_getLogs returned no list'); return { out }; }, (e) => ({ e }));
  while (to >= fromBlock) {
    if (requests >= maxRequests) { stop = `stopped after ${requests} log requests (the request budget, --max-requests)`; break; }
    // newest first; once a chunk size worked, the next few ranges are asked in parallel and taken in order up to the
    // first failure (whatever came back after it is asked again with the adjusted size)
    const ranges = [];
    for (let t = to, n = calibrated ? Math.min(parallel, maxRequests - requests) : 1; n > 0 && t >= fromBlock; n--) { const f = Math.max(fromBlock, t - size + 1); ranges.push([f, t]); t = f - 1; }
    requests += ranges.length;
    const results = await Promise.all(ranges.map(([f, t]) => query(f, t)));
    let failed = null;
    for (let i = 0; i < results.length; i++) {
      if (results[i].e) { failed = { e: results[i].e, from: ranges[i][0], to: ranges[i][1] }; break; }
      logs.push(...results[i].out);
      oldest = ranges[i][0]; to = ranges[i][0] - 1; retries = 0; calibrated = true;
    }
    if (!failed) continue;
    const { e, from } = failed;
    {
      const c = classifyLogError(e);
      if (c.kind === 'address_required' && mode === 'open') {
        mode = 'tokens';
        warnings.push(`this RPC refuses log queries without an address: scanned only the ${filtered.length - 1} candidate token(s) and Permit2 (approvals on other tokens are not seen; point LEEWAY_RPC_${chain.toUpperCase().replace(/-/g, '_')} at a node that allows address-less log queries)`);
        continue;
      }
      if (c.kind === 'rate_limited' && retries < 2) { retries++; calibrated = false; await sleep(800 * retries); continue; }
      if ((c.kind === 'range' || c.kind === 'archive') && to - from + 1 > minChunk) {
        size = c.limit && c.limit < to - from + 1 ? Math.max(minChunk, c.limit) : Math.max(minChunk, Math.floor((to - from + 1) / 2));
        calibrated = false; // one at a time again until a range of the new size works
        continue;
      }
      if (c.kind === 'archive') { stop = `the RPC keeps no older logs (${msg(e)})`; break; }
      if (c.kind === 'rate_limited') { stop = `rate-limited by the RPC (${msg(e)})`; break; }
      // anything else: skip this range, say so, go on (three in a row: the RPC is not answering, stop)
      gaps.push({ from, to, error: msg(e) });
      to = from - 1; retries = 0;
      if (gaps.length >= 3 && gaps.slice(-3).every((g, i, a) => i === 0 || g.to === a[i - 1].from - 1)) { stop = `the RPC failed three ranges in a row (${msg(e)})`; break; }
    }
  }
  if (stop) warnings.push(`log scan incomplete: ${stop}; covered blocks ${oldest > latest ? 'none' : `${oldest}..${latest}`}`);
  for (const g of gaps.slice(0, 5)) warnings.push(`log scan skipped blocks ${g.from}..${g.to}: ${g.error}`);
  if (gaps.length > 5) warnings.push(`log scan skipped ${gaps.length - 5} more range(s)`);
  return { logs, warnings, requests, mode, oldest: oldest > latest ? null : oldest, complete: !stop && !gaps.length && oldest <= fromBlock };
}

/**
 * The (kind, token, spender) pairs a list of raw logs nominates, with the newest block each was seen in, the contract
 * that emitted the event and the amount the newest event named (a hint for ranking only: the live read decides).
 */
export function pairsFromLogs(logs, owner) {
  const out = new Map();
  const me = lc(owner);
  for (const l of logs) {
    const t = l?.topics;
    if (!Array.isArray(t) || topicAddr(t[1]) !== me) continue;
    const at = l.address, block = Number(BigInt(l.blockNumber ?? 0));
    let kind, token, spender;
    const w0 = typeof l.data === 'string' && /^0x[0-9a-f]{64}/i.test(l.data) ? BigInt(`0x${l.data.slice(2, 66)}`) : null;
    if (lc(t[0]) === TOPICS.approval && t.length === 3) { kind = 'erc20'; token = lc(at); spender = topicAddr(t[2]); }
    else if ((lc(t[0]) === TOPICS.p2Approval || lc(t[0]) === TOPICS.p2Permit) && t.length === 4 && lc(at) === PERMIT2) { kind = 'permit2'; token = topicAddr(t[2]); spender = topicAddr(t[3]); }
    else continue; // ERC-721 approvals (4 topics), a Permit2 event from another contract
    if (!ADDR.test(token ?? '') || !ADDR.test(spender ?? '')) continue;
    const k = `${kind}:${token}:${spender}`;
    if (!out.has(k) || out.get(k).block < block) out.set(k, { kind, token, spender, block, emitter: lc(at), value: w0 });
  }
  return [...out.values()];
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const j = i++; out[j] = await fn(items[j], j); } }));
  return out;
}

// a read the RPC rate-limited is asked again after a pause (three times at most)
async function patient(fn, sleep) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= 3 || classifyLogError(e).kind !== 'rate_limited') throw e;
      await sleep(1000 * (i + 1));
    }
  }
}

async function readPair(rpc, chain, owner, p) {
  try {
    if (p.kind === 'erc20') {
      const h = await rpc(chain, 'eth_call', [{ to: p.token, data: encodeFunctionData({ abi: ERC20, functionName: 'allowance', args: [owner, p.spender] }) }, 'latest']);
      if (typeof h !== 'string' || !/^0x[0-9a-f]{64}$/i.test(h)) return { error: h === '0x' ? 'no contract or not an ERC-20 (empty answer)' : 'malformed allowance() answer' };
      return { amount: BigInt(h) };
    }
    const h = await rpc(chain, 'eth_call', [{ to: PERMIT2, data: encodeFunctionData({ abi: P2, functionName: 'allowance', args: [owner, p.token, p.spender] }) }, 'latest']);
    if (typeof h !== 'string' || !/^0x[0-9a-f]{192}$/i.test(h)) return { error: h === '0x' ? 'Permit2 is not deployed on this chain' : 'malformed Permit2 allowance() answer' };
    return { amount: BigInt(`0x${word(h, 0)}`), expiration: Number(BigInt(`0x${word(h, 1)}`)) };
  } catch (e) { return { error: msg(e) }; }
}

async function tokenMeta(rpc, chain, token) {
  const call = (fn) => rpc(chain, 'eth_call', [{ to: token, data: encodeFunctionData({ abi: ERC20, functionName: fn }) }, 'latest']).catch(() => null);
  const [d, s] = await Promise.all([call('decimals'), call('symbol')]);
  const decimals = typeof d === 'string' && /^0x[0-9a-f]{64}$/i.test(d) && BigInt(d) <= 77n ? Number(BigInt(d)) : null;
  let symbol = null;
  if (typeof s === 'string' && /^0x[0-9a-f]*$/i.test(s) && s.length >= 66) {
    try {
      if (s.length === 66) symbol = hexToString(s, { size: 32 }).replace(/\0+$/, ''); // bytes32 symbol (old tokens)
      else { const off = Number(BigInt(`0x${word(s, 0)}`)), len = Number(BigInt(`0x${s.slice(2 + off * 2, 2 + off * 2 + 64)}`)); if (len <= 64) symbol = Buffer.from(s.slice(2 + off * 2 + 64, 2 + off * 2 + 64 + len * 2), 'hex').toString('utf8'); }
    } catch { symbol = null; }
  }
  return { symbol: cleanSymbol(symbol), decimals };
}

async function blockTime(rpc, chain, latest) {
  const ts = async (n) => { const b = await rpc(chain, 'eth_getBlockByNumber', [hex(n), false]); return b && b.timestamp != null ? Number(BigInt(b.timestamp)) : null; };
  const span = Math.min(latest, 10_000);
  const [t1, t0] = await Promise.all([ts(latest).catch(() => null), span > 0 ? ts(latest - span).catch(() => null) : null]);
  return { latestAt: t1, secondsPerBlock: t1 != null && t0 != null && t1 > t0 ? (t1 - t0) / span : null };
}

/**
 * Severity and flags of one live allowance. `spender` facts: { label (known to Leeway), type 'contract'|'eoa'|null,
 * denylisted, listed ({list, kind}) }.
 */
export function assess({ kind, unlimited, spender, ageDays = null, ageAtLeast = false, staleDays = 60, expiresInDays = null }) {
  const flags = [];
  const add = (code, severity, text) => flags.push({ code, severity, text });
  if (spender.denylisted) add('denylisted', 'critical', 'spender is on LEEWAY_DENYLIST');
  if (spender.listed) add('screening_list', 'critical', spender.listed.kind === 'malicious' ? `spender is flagged as malicious (${spender.listed.list})` : `spender is on a sanctions list (${spender.listed.list})`);
  if (spender.type === 'eoa') add('spender_eoa', unlimited ? 'high' : 'medium', `${unlimited ? 'unlimited allowance' : 'allowance'} to a wallet (not a contract): a classic drainer pattern`);
  else if (!spender.label) add(unlimited ? 'unlimited_unknown_spender' : 'unknown_spender', unlimited ? 'high' : 'low', unlimited ? 'unlimited allowance to a spender Leeway does not know' : 'spender is not one Leeway knows (Permit2, pinned routers, your allowlists)');
  if (unlimited && spender.label && spender.type !== 'eoa') {
    if (kind === 'erc20' && lc(spender.address) === PERMIT2) add('unlimited_permit2', 'low', 'unlimited allowance to Permit2: the usual Permit2 setup; what Permit2 may move for each spender is listed as permit2 rows');
    else add('unlimited', 'medium', 'unlimited allowance: an exact amount is enough (Leeway itself approves exact amounts)');
  }
  if (ageDays != null && ageDays > staleDays) add('stale', 'low', ageAtLeast ? `no approval in the last ${Math.floor(ageDays)} days (more than ${staleDays}): revoke what you no longer use` : `last approved about ${Math.floor(ageDays)} days ago (more than ${staleDays}): revoke what you no longer use`);
  if (kind === 'permit2' && expiresInDays != null && expiresInDays > 30) add('long_expiry', 'low', `Permit2 allowance valid for ${Math.floor(expiresInDays)} more days`);
  const severity = flags.reduce((s, f) => (RANK[f.severity] < RANK[s] ? f.severity : s), 'none');
  return { severity, verdict: verdictOf(severity), flags: flags.sort((a, b) => RANK[a.severity] - RANK[b.severity]) };
}

/**
 * The watchdog for one chain. Never throws for RPC trouble (what could not be read is in `warnings` and `unreadable`,
 * and `complete` is false); throws only for bad arguments.
 *   tokens:   [{ address, symbol?, decimals?, source }]   candidate tokens (checked against every known spender)
 *   spenders: [{ address, label, kinds: ['erc20'|'permit2'], source }]   spenders Leeway knows
 *   pairs:    [{ kind, token, spender, source }]          extra exact pairs (LEEWAY_APPROVE_ALLOW pins)
 *   listed(address) -> { list, kind } | null              screening lists; denylist: addresses
 */
export async function watchAllowances({ chain, chainId = null, owner, rpc, now = Date.now(), days = 90, staleDays = 60, tokens = [], spenders = [], pairs = [], denylist = [], listed = () => null, agentWallet = true, maxRequests = 200, parallel = 4, chunk = 50_000, minChunk = 500, rotate = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  owner = lc(owner);
  if (!ADDR.test(owner)) throw new Error(`not an address: ${owner}`);
  const warnings = [];
  const nowS = Math.floor(now / 1000);
  const known = new Map(spenders.filter((s) => ADDR.test(lc(s.address))).map((s) => [lc(s.address), s]));
  const tokenInfo = new Map();
  for (const t of tokens) if (ADDR.test(lc(t.address)) && !tokenInfo.has(lc(t.address))) tokenInfo.set(lc(t.address), { address: lc(t.address), symbol: cleanSymbol(t.symbol), decimals: Number.isInteger(t.decimals) ? t.decimals : null, known: t.known !== false, source: t.source ?? null });
  const deny = new Set(denylist.map(lc).filter((a) => ADDR.test(a)));
  if (tokenInfo.size > MAX_TOKENS) { // the caller orders `tokens` by priority
    warnings.push(`${tokenInfo.size} candidate tokens: only the first ${MAX_TOKENS} are scanned and read`);
    for (const k of [...tokenInfo.keys()].slice(MAX_TOKENS)) tokenInfo.delete(k);
  }

  // 1. the chain head and its pace (for the scan window and the age of each approval)
  let latest = null;
  try { latest = Number(BigInt(await rpc(chain, 'eth_blockNumber', []))); } catch (e) { warnings.push(`could not read the chain head (${msg(e)}): events were not scanned`); }
  let spb = null, latestAt = null;
  if (latest != null) {
    const bt = await blockTime(rpc, chain, latest).catch(() => ({}));
    spb = bt.secondsPerBlock ?? null; latestAt = bt.latestAt ?? null;
    if (spb == null) warnings.push('could not measure the block time: the scan covers the last 50,000 blocks and approval ages are unknown');
  }
  const blockAge = (b) => (spb != null && latest != null ? ((latest - b) * spb) / DAY : null);
  const blockAt = (b) => (spb != null && latestAt != null ? new Date((latestAt - (latest - b) * spb) * 1000).toISOString().slice(0, 10) : null);

  // 2. events
  let scan = { logs: [], requests: 0, mode: 'none', oldest: null, complete: false, warnings: [] };
  if (latest != null) {
    const fromBlock = Math.max(0, spb != null ? latest - Math.ceil((days * DAY) / spb) : latest - 50_000);
    scan = await scanApprovalLogs({ rpc, chain, owner, latest, fromBlock, tokens: [...tokenInfo.keys()], chunk, minChunk, maxRequests, parallel, sleep });
    warnings.push(...scan.warnings);
  }
  const fromLogs = pairsFromLogs(scan.logs, owner);

  // 3. candidates, in three tiers (red team R1 A-1: anyone can emit Approval(owner = this wallet, ...) from any contract,
  // so events on unknown tokens must never push a real pair out of view):
  //   trusted:   event pairs on a candidate token (only that token's contract emits its Approval events, and Permit2's
  //              events count only from Permit2), the pins, every candidate token against every spender Leeway knows:
  //              always read
  //   listed:    event pairs to a denylisted or screening-listed spender on any other token (at most MAX_LISTED_EVENTS)
  //   untrusted: the other event pairs, unlimited amounts first, then newest, at most PER_EMITTER per emitting contract in
  //              the first round; what does not fit in MAX_PAIRS: half the room by rank, half from a window that moves
  //              with `rotate` (the alerts pass it, so every pair is read within a few passes)
  const cand = new Map();
  const put = (p, tier) => { const k = `${p.kind}:${lc(p.token)}:${lc(p.spender)}`; if (!cand.has(k)) cand.set(k, { ...p, token: lc(p.token), spender: lc(p.spender), tier }); else if (p.block != null) cand.get(k).block = Math.max(cand.get(k).block ?? 0, p.block); };
  const keyOf = (p) => `${p.kind}:${lc(p.token)}:${lc(p.spender)}`;
  const risky = (a) => deny.has(lc(a)) || Boolean(listed(lc(a)));
  const evs = fromLogs.sort((a, b) => b.block - a.block);
  const onTrusted = (p) => tokenInfo.has(lc(p.token));
  const ledgerOnly = (t) => tokenInfo.get(lc(t))?.source === 'ledger';
  const perLedgerToken = new Map();
  for (const p of [...evs].sort((a, b) => (Number(isUnlimited(b.value)) - Number(isUnlimited(a.value))) || b.block - a.block)) {
    if (!onTrusted(p)) continue;
    if (ledgerOnly(p.token)) { const n = perLedgerToken.get(lc(p.token)) ?? 0; perLedgerToken.set(lc(p.token), n + 1); if (n >= LEDGER_TOKEN_EVENTS) continue; }
    put({ ...p, source: 'events' }, 'trusted');
  }
  for (const p of pairs) if (ADDR.test(lc(p.token)) && ADDR.test(lc(p.spender))) put({ kind: p.kind ?? 'erc20', token: p.token, spender: p.spender, source: p.source ?? 'pin' }, 'trusted');
  for (const t of tokenInfo.keys()) for (const s of known.values()) for (const kind of s.kinds ?? ['erc20']) put({ kind, token: t, spender: s.address, source: 'known' }, 'trusted');
  const listedEv = evs.filter((p) => !onTrusted(p) && risky(p.spender));
  for (const p of listedEv.slice(0, MAX_LISTED_EVENTS)) put({ ...p, source: 'events' }, 'listed');
  // a Permit2 allowance only moves tokens while the token's ERC-20 allowance to Permit2 is open: read that too
  for (const p of [...cand.values()]) if (p.kind === 'permit2') put({ kind: 'erc20', token: p.token, spender: PERMIT2, source: 'permit2' }, p.tier);
  const rest = evs.filter((p) => !cand.has(keyOf(p))).sort((a, b) => (Number(isUnlimited(b.value)) - Number(isUnlimited(a.value))) || b.block - a.block);
  const perEmitter = new Map(), firstRound = [], overflow = [];
  for (const p of rest) { const n = perEmitter.get(p.emitter) ?? 0; perEmitter.set(p.emitter, n + 1); (n < PER_EMITTER ? firstRound : overflow).push(p); }
  const ranked = [...firstRound, ...overflow];
  const room = Math.max(0, MAX_PAIRS - cand.size);
  let taken = ranked;
  if (ranked.length > room) {
    const head = Math.ceil(room / 2), tail = ranked.slice(head);
    const off = tail.length ? (((Number(rotate) || 0) % tail.length) + tail.length) % tail.length : 0;
    taken = [...ranked.slice(0, head), ...[...tail.slice(off), ...tail.slice(0, off)].slice(0, room - head)];
  }
  for (const p of taken) {
    if (cand.size >= MAX_PAIRS) break;
    put({ ...p, source: 'events' }, 'untrusted');
    if (p.kind === 'permit2' && cand.size < MAX_PAIRS) put({ kind: 'erc20', token: p.token, spender: PERMIT2, source: 'permit2' }, 'untrusted');
  }
  const skipped = ranked.filter((p) => !cand.has(keyOf(p))).length;
  if (skipped) warnings.push(`${ranked.length} Approval event pair(s) on tokens Leeway does not know (or knows only from the ledger, past the first ${LEDGER_TOKEN_EVENTS} per token): ${skipped} not read this time (at most ${PER_EMITTER} per emitting contract first, ${MAX_PAIRS} pairs in all; allowance alerts rotate through the rest pass by pass). Every pair on a token Leeway lists, and with every spender it knows, was included.`);
  const list = [...cand.values()];

  // 4. live reads
  const slow = (c, m, params) => patient(() => rpc(c, m, params), sleep);
  const reads = await pool(list, 4, (p) => readPair(slow, chain, owner, p));
  const unreadable = [], active = [];
  let revoked = 0, expired = 0;
  const p2Gate = new Map(); // token -> live ERC-20 allowance to Permit2 (null if unknown)
  list.forEach((p, i) => { if (p.kind === 'erc20' && p.spender === PERMIT2) p2Gate.set(p.token, reads[i].error ? null : reads[i].amount); });
  list.forEach((p, i) => {
    const r = reads[i];
    if (r.error) { if (p.source !== 'known' || !/empty answer|not deployed/.test(r.error)) unreadable.push({ kind: p.kind, token: p.token, spender: p.spender, error: r.error, tier: p.tier }); return; }
    if (r.amount === 0n) { if (p.source !== 'known' && p.source !== 'permit2') revoked++; return; }
    if (p.kind === 'permit2' && r.expiration < nowS) { expired++; return; } // Permit2 refuses a transfer past its expiration
    active.push({ ...p, amount: r.amount, expiration: r.expiration });
  });
  if (unreadable.length) warnings.push(`${unreadable.length} allowance(s) could not be read (RPC error, or not a token): see unreadable`);

  // 5. facts about each spender and token of the active rows
  // trusted rows first, so junk rows cannot use up the spender-type and token-metadata reads
  const TIER = { trusted: 0, listed: 1, untrusted: 2 };
  active.sort((a, b) => (TIER[a.tier] ?? 2) - (TIER[b.tier] ?? 2));
  const spenderSet = [...new Set(active.map((a) => a.spender))];
  const codes = new Map();
  await pool(spenderSet.slice(0, MAX_CODE), 6, async (s) => {
    try { const c = await slow(chain, 'eth_getCode', [s, 'latest']); codes.set(s, typeof c !== 'string' ? null : c === '0x' ? 'eoa' : lc(c).startsWith('0xef0100') ? 'eoa' : 'contract'); } catch { codes.set(s, null); }
  });
  if (spenderSet.length > MAX_CODE) warnings.push(`spender type read for the first ${MAX_CODE} spenders only`);
  const metaNeeded = [...new Set(active.map((a) => a.token))].filter((t) => { const m = tokenInfo.get(t); return !m || m.symbol == null || m.decimals == null; });
  await pool(metaNeeded.slice(0, MAX_META), 6, async (t) => {
    const m = await tokenMeta(slow, chain, t);
    const was = tokenInfo.get(t);
    tokenInfo.set(t, { address: t, symbol: was?.symbol ?? m.symbol, decimals: was?.decimals ?? m.decimals, known: Boolean(was?.known), source: was?.source ?? 'events' });
  });

  // 6. verdicts
  const rows = active.map((a) => {
    const unlimited = isUnlimited(a.amount);
    const t = tokenInfo.get(a.token) ?? { address: a.token, symbol: null, decimals: null, known: false };
    const s = known.get(a.spender);
    const spender = { address: a.spender, label: s?.label ?? null, type: codes.get(a.spender) ?? null, denylisted: deny.has(a.spender), listed: listed(a.spender) };
    // no event in a window scanned in full: the last approval is older than the window
    const expiresInDays = a.kind === 'permit2' ? (a.expiration - nowS) / DAY : null;
    const ageAtLeast = a.block == null && scan.complete && days > staleDays;
    const ageDays = a.block != null ? blockAge(a.block) : ageAtLeast ? days : null;
    const v = assess({ kind: a.kind, unlimited, spender, ageDays, ageAtLeast, staleDays, expiresInDays });
    const revoke = a.kind === 'erc20'
      ? { tool: 'revoke_allowance', args: { chain, token: a.token, spender: a.spender }, to: a.token, data: erc20RevokeData(a.spender), call: 'approve(spender, 0)' }
      : { tool: 'send_transaction', args: { chain, to: PERMIT2, data: permit2RevokeData(a.token, a.spender), value: '0' }, to: PERMIT2, data: permit2RevokeData(a.token, a.spender), call: 'Permit2 approve(token, spender, 0, 0)' };
    const gate = a.kind === 'permit2' ? p2Gate.get(a.token) : undefined;
    return {
      severity: v.severity, verdict: v.verdict, kind: a.kind,
      token: { address: t.address, symbol: t.symbol ?? '???', decimals: t.decimals, known: Boolean(t.known), source: t.source ?? null },
      spender: { address: a.spender, ...(spender.label && { label: spender.label }), type: spender.type, ...(spender.denylisted && { denylisted: true }), ...(spender.listed && { listed: spender.listed }) },
      amount: { raw: a.amount.toString(), unlimited, human: unlimited ? 'unlimited' : t.decimals != null ? formatUnits(a.amount, t.decimals) : `${a.amount} (atomic)` },
      ...(a.kind === 'permit2' && { expiration: new Date(a.expiration * 1000).toISOString(), ...(gate === 0n && { dormant: 'no ERC-20 allowance to Permit2 for this token: it moves nothing until one is granted again' }) }),
      last_approval: a.block != null ? { block: a.block, ...(blockAt(a.block) && { date: blockAt(a.block), estimated: true }) } : { block: null, note: 'no approval event in the scanned window (older, or not scanned)' },
      flags: v.flags,
      source: a.source,
      revoke: { ...revoke, ...(!agentWallet && { note: 'not the agent wallet: send this call from the wallet that owns the allowance' }) },
    };
  }).sort((x, y) => RANK[x.severity] - RANK[y.severity] || (y.amount.unlimited - x.amount.unlimited));

  const count = (s) => rows.filter((r) => r.severity === s).length;
  const scanned = {
    days, from_block: scan.oldest, to_block: latest, ...(scan.oldest != null && blockAt(scan.oldest) && { from_date: blockAt(scan.oldest) }),
    log_requests: scan.requests, log_filter: scan.mode === 'tokens' ? 'candidate tokens and Permit2 only' : scan.mode === 'open' ? 'every contract' : 'not scanned',
    events: fromLogs.length, pairs_read: list.length,
    // events_complete: the whole window was scanned; reads_complete: every candidate was read live (exit code 2 if not)
    // trusted_complete: every pair on a token Leeway knows, every pin and known spender was read (junk events cannot clear it)
    events_complete: Boolean(scan.complete), reads_complete: latest != null && !unreadable.length && !skipped,
    trusted_complete: latest != null && !unreadable.some((u) => u.tier === 'trusted'),
    ...(skipped && { untrusted_skipped: skipped, rotate_next: (Number(rotate) || 0) + Math.max(1, room - Math.ceil(room / 2)) }),
  };
  scanned.complete = scanned.events_complete && scanned.reads_complete;
  return {
    chain, ...(chainId != null && { chain_id: chainId }), owner, agent_wallet: agentWallet, at: new Date(now).toISOString(),
    summary: { active: rows.length, critical: count('critical'), high: count('high'), medium: count('medium'), low: count('low'), ok: count('none'), revoke: rows.filter((r) => r.verdict === 'REVOKE').length, revoked_seen: revoked, permit2_expired: expired },
    scanned, allowances: rows,
    ...(unreadable.length && { unreadable: unreadable.map(({ tier, ...u }) => u) }),
    warnings,
  };
}

const SEV_LABEL = { critical: 'CRITICAL  ', high: 'HIGH      ', medium: 'MEDIUM    ', low: 'LOW       ', none: 'OK        ' };
/** The report as terminal text (the caller makes it printable). */
export function formatAllowanceReport(r) {
  const L = [];
  const s = r.summary, sc = r.scanned;
  L.push(`allowances of ${r.owner} on ${r.chain}${r.chain_id != null ? ` (chain ${r.chain_id})` : ''}${r.agent_wallet ? ' · the agent wallet' : ''}`);
  L.push(`  events: ${sc.from_block != null ? `blocks ${sc.from_block}..${sc.to_block}${sc.from_date ? ` (since about ${sc.from_date})` : ''}, ${sc.log_filter}, ${sc.log_requests} request(s), ${sc.events} pair(s) found${sc.events_complete ? '' : ' (window not covered in full)'}` : 'not scanned'}; ${sc.pairs_read} pair(s) read live${sc.untrusted_skipped ? ` · ${sc.untrusted_skipped} pair(s) on unknown tokens not read this time` : ''}${r.unreadable?.length ? ' · SOME READS FAILED' : ''}`);
  L.push(`  ${s.active} open: ${s.critical} critical, ${s.high} high, ${s.medium} medium, ${s.low} low, ${s.ok} ok${s.revoked_seen ? ` · ${s.revoked_seen} revoked (0) not shown` : ''}${s.permit2_expired ? ` · ${s.permit2_expired} expired Permit2 allowance(s) not shown` : ''}`);
  for (const a of r.allowances) {
    L.push('');
    L.push(`${SEV_LABEL[a.severity]}${a.kind === 'permit2' ? 'Permit2 ' : ''}${a.token.symbol} ${a.token.address}${a.token.known ? '' : ' (token not known to Leeway)'}`);
    L.push(`          spender ${a.spender.address}${a.spender.label ? ` (${a.spender.label})` : ''}${a.spender.type ? ` · ${a.spender.type === 'eoa' ? 'a wallet' : 'a contract'}` : ''} · amount ${a.amount.human}${a.expiration ? ` · expires ${a.expiration.slice(0, 10)}` : ''}${a.last_approval.date ? ` · approved about ${a.last_approval.date}` : ''}`);
    for (const f of a.flags) L.push(`          - ${f.text}`);
    if (a.dormant) L.push(`          note: ${a.dormant}`);
    if (a.verdict !== 'OK') {
      L.push(a.revoke.tool === 'revoke_allowance'
        ? `          revoke: revoke_allowance ${JSON.stringify(a.revoke.args)}  (${a.revoke.call} on the token, through the policy gate)`
        : `          revoke: send_transaction ${JSON.stringify(a.revoke.args)}  (${a.revoke.call}, through the policy gate)`);
      if (a.revoke.note) L.push(`          ${a.revoke.note}`);
    }
  }
  if (r.unreadable?.length) { L.push(''); for (const u of r.unreadable.slice(0, 10)) L.push(`unreadable: ${u.kind} ${u.token} -> ${u.spender}: ${u.error}`); }
  if (r.warnings.length) { L.push(''); for (const w of r.warnings) L.push(`warning: ${w}`); }
  return L.join('\n');
}
