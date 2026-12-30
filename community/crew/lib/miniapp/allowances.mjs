// Allowance Guard for the Leeway Mini App: every open token approval of a wallet on the chains Leeway reads, which of
// them are dangerous, and the exact revoke transaction for each, which the user sends from their own wallet. Read-only:
// nothing here signs, holds a key or sends a transaction.
//
//   GET  /app-api/allowances/info   chains, scan windows, the member's linked wallets (masked, by reference), screening
//   POST /app-api/allowances/scan   { address | wallet, chain, days?, fresh? } -> one chain's report
//
// Made from leeway-mcp's own code, not a second implementation:
//   finding and rating      server/src/allowancewatch.js watchAllowances (lib/miniapp/allowancewatch.gen.mjs, a byte
//                           copy: see scripts/sync-miniapp-allowances.mjs) over server/src/logscan.js scanLogs: Approval
//                           and Permit2 events newest first in adaptive chunks, the candidate tiers that keep junk events
//                           from pushing real pairs out of view, live allowance() reads (the live value decides), assess()
//   candidates              the curated tokens and x402 USDC (server/src/onchain.js TOKENS, data.js X402_USDC) against
//                           the spenders Leeway knows (Permit2, the pinned KyberSwap router, the x402 upto proxy), as
//                           server/src/allowancescli.js chainInputs builds them (test: parity)
//   screening               server/src/sanctions.js (bundled OFAC SDN + malicious-address lists), the Wallet Watch
//                           blocklist (lib/watch/reputation.mjs), GoPlus address security through server/src/data.js
//                           addressSecurity (its spacing and 10-minute cache), read the way Wallet Watch reads it
//   look-alikes             server/src/lookalike-core.js (4 + 4 hex characters) against every spender and token Leeway knows
//   value at risk           curated tokens only: balanceOf, priced by lib/watch/meta.mjs makePricer (DefiLlama, then
//                           CoinGecko, the order of server/src/onchain.js usdPrices); any other token has no USD figure
//   revoke calls            allowancewatch.js erc20RevokeData / permit2RevokeData; setApprovalForAll(operator, false) for
//                           NFT approvals; each one is checked with server/src/sanctions-core.js revokeShape before it
//                           is shown
//
// Added here (allowancewatch.js reads no NFT approvals): ERC-721 / ERC-1155 ApprovalForAll. The same log scan carries
// the ApprovalForAll topic (one scan, no second pass), and each (collection, operator) is read live with
// isApprovedForAll and rated by the same assess() as an unlimited allowance.
//
// Outbound requests go only to the default public RPC of each chain (data.js RPC_DEFAULTS; an LEEWAY_RPC_* override in
// the crew environment is never used), api.gopluslabs.io (through data.js), coins.llama.fi and api.coingecko.com. No
// URL comes from the request. Auth: the Mini App session (index.mjs requireSession) for every route. A pasted address
// has stricter limits than the member's own linked wallets.
import * as data from '../../../../server/src/data.js';
import { TOKENS, pinnedRouter } from '../../../../server/src/onchain.js';
import { loadSanctions, sanctionedEntry } from '../../../../server/src/sanctions.js';
import { revokeShape } from '../../../../server/src/sanctions-core.js';
import { lookalikeIndex, findLookalike } from '../../../../server/src/lookalike-core.js';
import { watchAllowances, assess, PERMIT2, isUnlimited, erc20RevokeData, permit2RevokeData } from './allowancewatch.gen.mjs';
import { makePricer } from '../watch/meta.mjs';
import { fileBlocklist, goplusFlags } from '../watch/reputation.mjs';
import { limiter } from '../../../ops/lib/net.mjs';
import { maskAddr } from '../config.mjs';

export const GUARD_VERSION = 1;
export { PERMIT2 };
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;
const hex = (n) => `0x${BigInt(n).toString(16)}`;

/** The chains Allowance Guard reads: every mainnet in server/src/data.js CHAINS with its default public RPC. */
export const GUARD_CHAINS = Object.freeze(['ethereum', 'base', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'robinhood', 'gnosis', 'celo', 'mode'].filter((c) => data.RPC_DEFAULTS[c] && !data.CHAINS[c]?.testnet));
export const CHAIN_LABELS = Object.freeze({ ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum One', optimism: 'OP Mainnet', polygon: 'Polygon', bsc: 'BNB Chain', avalanche: 'Avalanche', robinhood: 'Robinhood Chain', gnosis: 'Gnosis', celo: 'Celo', mode: 'Mode' });
// DefiLlama / CoinGecko identifiers: server/src/onchain.js LLAMA_CHAIN and CG_PLATFORM (not exported there; the test
// reads onchain.js and checks these are the same)
export const LLAMA_CHAIN = Object.freeze({ ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum', optimism: 'optimism', polygon: 'polygon', bsc: 'bsc', avalanche: 'avax', gnosis: 'xdai', celo: 'celo', mode: 'mode' });
export const CG_PLATFORM = Object.freeze({ ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum-one', optimism: 'optimistic-ethereum', polygon: 'polygon-pos', bsc: 'binance-smart-chain', avalanche: 'avalanche', robinhood: 'robinhood', gnosis: 'xdai', celo: 'celo', mode: 'mode' });
export const PRICE_HOSTS = Object.freeze(['coins.llama.fi', 'api.coingecko.com']);
const STABLES = new Set(['USDC', 'USDT', 'DAI']);
// the x402 upto proxy (server/src/allowancescli.js UPTO_PROXY, execute.js UPTO_PROXY): the Permit2 spender of x402 "upto"
export const UPTO_PROXY = '0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002';

export const GUARD_LIMITS = Object.freeze({
  // a pasted address (anyone's wallet) vs the member's own linked wallets; one call = one chain
  pastedPerUserMinute: 24, pastedPerUserDay: 240, ownPerUserMinute: 48, ownPerUserDay: 600, globalMinute: 400,
  concurrentGlobal: 8, concurrentPerUser: 3,
  cacheMs: 3 * 60_000, freshAfterMs: 30_000, cacheMax: 500,
  rpcTimeoutMs: 6000, chainTimeoutMs: 45_000,
  days: Object.freeze([30, 90, 365]), defaultDays: 90, staleDays: 60,
  maxRequests: Object.freeze({ 30: 40, 90: 90, 365: 160 }),
  goplusPerScan: 10, balancesPerScan: 24, nftMax: 40, nftPerEmitter: 3, nftAgeReads: 12,
});
export const SCAN_FIELDS = Object.freeze(['address', 'wallet', 'chain', 'days', 'fresh']);

// ERC-721 / ERC-1155 ApprovalForAll(address indexed owner, address indexed operator, bool approved): keccak-256 of the
// signature (community/crew/lib/watch/topics.mjs computes the same with viem; the test compares)
export const TOPIC_APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
const SEL = Object.freeze({ isApprovedForAll: '0xe985e9c5', setApprovalForAll: '0xa22cb465', balanceOf: '0x70a08231', name: '0x06fdde03', lockdown: '0xcc53287f' });
const pad = (a) => lc(a).replace(/^0x/, '').padStart(64, '0');
/** setApprovalForAll(operator, false): the NFT revoke. */
export const nftRevokeData = (operator) => `${SEL.setApprovalForAll}${pad(operator)}${'0'.repeat(64)}`;
/** Permit2 lockdown((address token, address spender)[]): every listed Permit2 allowance to 0 in one transaction. */
export function permit2LockdownData(pairs) {
  if (!Array.isArray(pairs) || !pairs.length || pairs.length > 64) throw new Error('lockdown takes 1 to 64 pairs');
  return `${SEL.lockdown}${'0'.repeat(62)}20${pairs.length.toString(16).padStart(64, '0')}${pairs.map((p) => pad(p.token) + pad(p.spender)).join('')}`;
}

/* ---------------- candidates (allowancescli.js chainInputs, without the operator's own env pins) ---------------- */
/** Candidate tokens and known spenders for one chain: the curated list, x402 USDC, Permit2, the pinned router, upto proxy. */
export function chainInputs(chain) {
  const tokens = [];
  for (const [symbol, [address, decimals]] of Object.entries(TOKENS[chain] ?? {})) tokens.push({ address: lc(address), symbol, decimals, source: 'curated' });
  if (data.X402_USDC[chain]) tokens.push({ address: data.X402_USDC[chain].address, symbol: 'USDC', decimals: data.X402_USDC[chain].decimals, source: 'x402' });
  const spenders = [{ address: PERMIT2, label: 'Permit2', kinds: ['erc20'], source: 'pinned' }, { address: UPTO_PROXY, label: 'x402 upto proxy (pinned)', kinds: ['permit2'], source: 'pinned' }];
  if (pinnedRouter(chain)) spenders.push({ address: lc(pinnedRouter(chain)), label: 'KyberSwap router (pinned)', kinds: ['erc20'], source: 'pinned' });
  return { tokens, spenders, pairs: [] };
}

// every spender and token Leeway knows, on any chain: what a look-alike imitates
const KNOWN = new Map(); // address -> label
for (const chain of Object.keys(TOKENS)) {
  const { tokens, spenders } = chainInputs(chain);
  for (const s of spenders) if (!KNOWN.has(s.address)) KNOWN.set(s.address, s.label.replace(/ \(pinned\)$/, ''));
  for (const t of tokens) if (!KNOWN.has(lc(t.address))) KNOWN.set(lc(t.address), `${t.symbol} token`);
}
for (const [chain, pin] of Object.entries(data.X402_USDC)) if (!KNOWN.has(lc(pin.address))) KNOWN.set(lc(pin.address), `${data.pinSymbol(pin)} token (${chain})`);
const KNOWN_INDEX = lookalikeIndex();
for (const a of KNOWN.keys()) KNOWN_INDEX.add(a);
const curatedOf = (chain) => new Map(Object.entries(TOKENS[chain] ?? {}).map(([symbol, [address, decimals]]) => [lc(address), { symbol, decimals, stable: STABLES.has(symbol) }]));

/* ---------------- verdicts and plain words ---------------- */
const RANK = { critical: 0, high: 1, medium: 2, low: 3, none: 4 };
export const VERDICT = Object.freeze({ critical: 'revoke_now', high: 'revoke', medium: 'review', low: 'review', none: 'ok' });
const worst = (a, b) => (RANK[a] <= RANK[b] ? a : b);
// the watchdog's flag codes (allowancewatch.js assess) in words for people (its own text speaks to an agent's operator)
const WORDS = {
  denylisted: () => 'The spender is on the operator denylist.',
  screening_list: (r) => (r.spender.listed?.kind === 'malicious' ? `The spender is on a malicious-address list (${r.spender.listed.list}).` : `The spender is on a sanctions list (${r.spender.listed?.list ?? 'OFAC'}).`),
  spender_eoa: (r) => `${r.amount.unlimited ? 'Unlimited approval' : 'Approval'} to a plain wallet, not a contract. Apps never need this; drainers do.`,
  unlimited_unknown_spender: (r) => `Unlimited: this contract can move ${r.kind === 'nft' ? 'every NFT of the collection' : `all your ${r.token.symbol}`} at any time, and Leeway does not know it.`,
  unknown_spender: () => 'Leeway does not know this spender.',
  unlimited_permit2: () => 'Unlimited to Permit2: the usual Permit2 setup. What Permit2 lets each app move is listed as its own rows.',
  unlimited: (r) => `Unlimited ${r.kind === 'nft' ? 'access to the whole collection' : 'amount'}. An exact amount is enough for a payment.`,
  stale: (r) => (r.ageDays != null ? `Approved about ${Math.floor(r.ageDays)} days ago. Revoke what you no longer use.` : 'Approved more than 60 days ago. Revoke what you no longer use.'),
  long_expiry: (r) => `This Permit2 allowance stays valid until ${String(r.expiration ?? '').slice(0, 10)}.`,
};

/* ---------------- the engine ---------------- */
/**
 * @param {object} [o]
 * @param {Function} [o.rpc]              (chain, method, params) -> result (tests: recorded fixtures)
 * @param {Function} [o.addressSecurity]  (address) -> GoPlus result; throws when unavailable
 * @param {Function} [o.getJSON]          (url) -> JSON, for prices (only PRICE_HOSTS are ever asked)
 * @param {object}   [o.sanctions]        loadSanctions() result
 * @param {Function} [o.blocklist]        () -> Map(address -> {label}) (Wallet Watch blocklist)
 */
export function createAllowanceEngine(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const sleep = o.sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
  const rpcRaw = o.rpc || data.rpc;
  const addressSecurity = o.addressSecurity || data.addressSecurity;
  const screening = o.sanctions || loadSanctions({});
  const blocklist = o.blocklist || fileBlocklist(undefined, { log });
  const allowHosts = new Set(GUARD_CHAINS.map((c) => new URL(data.RPC_DEFAULTS[c]).host));
  const timeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} timed out`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };
  /** Only a Guard chain's default public RPC (never an override from the environment, never a URL from a request). */
  const rpc = (chain, method, params) => {
    const url = data.CHAINS[chain]?.rpc;
    if (!GUARD_CHAINS.includes(chain) || !url || url !== data.RPC_DEFAULTS[chain] || !allowHosts.has(new URL(url).host)) return Promise.reject(new Error(`chain ${chain} is not read here`));
    return timeout(Promise.resolve().then(() => rpcRaw(chain, method, params)), GUARD_LIMITS.rpcTimeoutMs, `${chain} RPC`);
  };
  const getJSONRaw = o.getJSON || data.getJSON;
  const getJSON = (url) => {
    let u;
    try { u = new URL(url); } catch { return Promise.reject(new Error('bad price URL')); }
    if (u.protocol !== 'https:' || !PRICE_HOSTS.includes(u.host)) return Promise.reject(new Error(`price host ${u.host} is not allowed`));
    return timeout(Promise.resolve().then(() => getJSONRaw(u.href)), 6000, 'price lookup');
  };
  const pricer = makePricer({ getJSON, now, log });
  const listed = (a) => { const h = sanctionedEntry(a, screening); return h ? { list: `${h.list}, ${h.list_date}`, kind: h.kind === 'malicious' ? 'malicious' : 'sanctions' } : null; };
  const screeningInfo = { on: !!screening.enabled && !screening.broken, lists: (screening.lists || []).map((l) => ({ list: l.list, date: l.list_date, count: l.count })), ...(screening.malicious && { malicious: { date: screening.malicious.list_date, count: screening.malicious.count } }) };

  async function reputation(a) {
    try {
      const flags = goplusFlags(await addressSecurity(a));
      return flags.length ? { status: 'flagged', flags } : { status: 'clean', flags: [] };
    } catch (e) { log(`reputation unavailable: ${String(e?.message).slice(0, 80)}`); return { status: 'unavailable', flags: [] }; }
  }
  const call = (chain, to, dataHex) => rpc(chain, 'eth_call', [{ to, data: dataHex }, 'latest']);
  const word = (h) => (typeof h === 'string' && /^0x[0-9a-f]{64}/i.test(h) ? BigInt(h.slice(0, 66)) : null);
  async function nameOf(chain, contract) {
    try {
      const s = lc(await call(chain, contract, SEL.name));
      if (!/^0x[0-9a-f]+$/.test(s) || s.length < 130) return null;
      const off = Number(BigInt(`0x${s.slice(2, 66)}`)) * 2, len = Number(BigInt(`0x${s.slice(2 + off, 2 + off + 64)}`));
      if (!Number.isSafeInteger(len) || len > 64) return null;
      const bytes = s.slice(2 + off + 64, 2 + off + 64 + len * 2).match(/../g) || [];
      const txt = String.fromCharCode(...bytes.map((b) => parseInt(b, 16))).replace(/[^\x20-\x7e]/g, '?').trim().slice(0, 24);
      return txt || null;
    } catch { return null; }
  }

  /**
   * One chain. Never throws for RPC trouble: what could not be read is in coverage.reasons and the report says
   * "partial" (or "failed" when not even the chain head could be read).
   */
  async function scanChain({ owner, chain, days = GUARD_LIMITS.defaultDays }) {
    owner = lc(owner);
    if (!ADDR.test(owner)) throw new Error('not an address');
    if (!GUARD_CHAINS.includes(chain)) throw new Error('chain not read here');
    const chainId = data.CHAINS[chain].id;
    const t0 = now();

    // one log scan for both: the ApprovalForAll topic rides along with the watchdog's Approval / Permit2 topics, and its
    // logs are kept here (the watchdog's pairsFromLogs skips any log that is not an ERC-20 or Permit2 approval)
    const nftLogs = [];
    let sawOpen = false, sawFiltered = false; // log queries over every contract / only over named contracts
    const scanRpc = async (c, method, params) => {
      if (method !== 'eth_getLogs') return rpc(c, method, params);
      const f = params[0] || {};
      const topics = Array.isArray(f.topics) ? [...f.topics] : [];
      const t0s = Array.isArray(topics[0]) ? topics[0] : topics[0] ? [topics[0]] : [];
      topics[0] = [...t0s, TOPIC_APPROVAL_FOR_ALL];
      const out = await rpc(c, method, [{ ...f, topics }]);
      if (Array.isArray(out)) {
        if (f.address) sawFiltered = true; else sawOpen = true;
        for (const l of out) if (lc(l?.topics?.[0]) === TOPIC_APPROVAL_FOR_ALL) nftLogs.push(l);
        return out.filter((l) => lc(l?.topics?.[0]) !== TOPIC_APPROVAL_FOR_ALL);
      }
      return out;
    };
    const inputs = chainInputs(chain);
    const r = await watchAllowances({
      chain, chainId, owner, rpc: scanRpc, now: t0, days, staleDays: GUARD_LIMITS.staleDays, ...inputs,
      denylist: [], listed, agentWallet: false, maxRequests: GUARD_LIMITS.maxRequests[days] ?? 60, parallel: 4, sleep,
    });
    const headRead = r.scanned.to_block != null;

    // NFT approvals: newest (collection, operator) first, a few per emitting contract, then read live
    const nftPairs = new Map();
    for (const l of [...nftLogs].sort((a, b) => Number(BigInt(b.blockNumber ?? 0) - BigInt(a.blockNumber ?? 0)))) {
      const t = (l.topics || []).map(lc);
      if (t.length !== 3 || !/^0x0{24}[0-9a-f]{40}$/.test(t[1] ?? '') || `0x${t[1].slice(26)}` !== owner || !/^0x0{24}[0-9a-f]{40}$/.test(t[2] ?? '')) continue;
      const contract = lc(l.address), operator = `0x${t[2].slice(26)}`;
      if (!ADDR.test(contract)) continue;
      const k = `${contract}:${operator}`;
      if (!nftPairs.has(k)) nftPairs.set(k, { contract, operator, block: Number(BigInt(l.blockNumber ?? 0)) });
    }
    const perEmitter = new Map(), nftCand = [];
    let nftSkipped = 0;
    for (const p of nftPairs.values()) {
      const n = perEmitter.get(p.contract) ?? 0;
      if (n >= GUARD_LIMITS.nftPerEmitter || nftCand.length >= GUARD_LIMITS.nftMax) { nftSkipped++; continue; }
      perEmitter.set(p.contract, n + 1); nftCand.push(p);
    }
    const nftActive = [];
    let nftUnreadable = 0;
    await pool(nftCand, 4, async (p) => {
      try {
        const w = word(await call(chain, p.contract, `${SEL.isApprovedForAll}${pad(owner)}${pad(p.operator)}`));
        if (w == null) { nftUnreadable++; return; }
        if (w === 1n) nftActive.push(p);
      } catch { nftUnreadable++; }
    });

    // spender facts for the NFT rows (the watchdog read the type of its own rows' spenders)
    const types = new Map(r.allowances.map((a) => [a.spender.address, a.spender.type]));
    await pool([...new Set(nftActive.map((p) => p.operator))].filter((s) => !types.has(s)), 4, async (s) => {
      try { const c = lc(await rpc(chain, 'eth_getCode', [s, 'latest'])); types.set(s, c === '0x' || c === '' || c.startsWith('0xef0100') ? 'eoa' : /^0x[0-9a-f]+$/.test(c) ? 'contract' : null); } catch { types.set(s, null); }
    });
    const blockTimes = new Map();
    await pool(nftActive.slice(0, GUARD_LIMITS.nftAgeReads), 4, async (p) => {
      try { const b = await rpc(chain, 'eth_getBlockByNumber', [hex(p.block), false]); if (b?.timestamp != null) blockTimes.set(p.block, Number(BigInt(b.timestamp))); } catch { /* age unknown */ }
    });
    const names = new Map();
    await pool([...new Set(nftActive.map((p) => p.contract))].slice(0, 12), 4, async (c) => { names.set(c, await nameOf(chain, c)); });

    // rows from the watchdog, and the NFT rows rated by the same assess()
    const known = new Map(inputs.spenders.map((s) => [s.address, s.label]));
    const rows = r.allowances.map((a) => ({
      kind: a.kind, base: a.severity, flags: a.flags,
      token: { address: a.token.address, symbol: a.token.symbol, decimals: a.token.decimals, known: a.token.known },
      spender: { address: a.spender.address, label: a.spender.label ?? null, type: a.spender.type ?? null, ...(a.spender.listed && { listed: a.spender.listed }) },
      amount: { raw: a.amount.raw, unlimited: a.amount.unlimited, human: a.amount.human },
      ...(a.expiration && { expiration: a.expiration }), ...(a.dormant && { dormant: true }),
      lastApproval: a.last_approval?.block != null ? { block: a.last_approval.block, date: a.last_approval.date ?? null, estimated: true } : null,
      ageDays: a.last_approval?.date ? Math.max(0, Math.floor((t0 - Date.parse(a.last_approval.date)) / 86_400_000)) : (a.flags.some((f) => f.code === 'stale') ? days : null),
      revoke: { to: lc(a.revoke.to), data: lc(a.revoke.data), call: a.kind === 'erc20' ? 'approve(spender, 0)' : 'Permit2 approve(token, spender, 0, 0)' },
    }));
    for (const p of nftActive) {
      const spender = { address: p.operator, label: known.get(p.operator) ?? null, type: types.get(p.operator) ?? null, denylisted: false, listed: listed(p.operator) };
      const at = blockTimes.get(p.block);
      const ageDays = at != null ? Math.max(0, (t0 / 1000 - at) / 86_400) : null;
      const v = assess({ kind: 'nft', unlimited: true, spender, ageDays, staleDays: GUARD_LIMITS.staleDays });
      rows.push({
        kind: 'nft', base: v.severity, flags: v.flags,
        token: { address: p.contract, symbol: names.get(p.contract) ?? 'NFT collection', decimals: null, known: false, collection: true },
        spender: { address: p.operator, label: spender.label, type: spender.type, ...(spender.listed && { listed: spender.listed }) },
        amount: { raw: null, unlimited: true, human: 'all items' },
        lastApproval: { block: p.block, date: at != null ? new Date(at * 1000).toISOString().slice(0, 10) : null, estimated: false },
        ageDays: ageDays != null ? Math.floor(ageDays) : null,
        revoke: { to: p.contract, data: nftRevokeData(p.operator), call: 'setApprovalForAll(operator, false)' },
      });
    }

    // look-alikes, the Wallet Watch blocklist, GoPlus (the riskiest spenders first, a few per scan)
    const bl = (() => { try { return blocklist(); } catch { return new Map(); } })();
    const spenders = [...new Set(rows.map((x) => x.spender.address))];
    const order = spenders.map((s) => ({ s, rows: rows.filter((x) => x.spender.address === s) }))
      .filter((x) => !known.has(x.s))
      .sort((a, b) => Math.min(...a.rows.map((x) => RANK[x.base])) - Math.min(...b.rows.map((x) => RANK[x.base])));
    const rep = new Map();
    await pool(order.slice(0, GUARD_LIMITS.goplusPerScan), 3, async ({ s }) => { rep.set(s, await reputation(s)); });
    let repSkipped = Math.max(0, order.length - GUARD_LIMITS.goplusPerScan);

    // value at risk: curated tokens only (an unknown token's price is whatever its deployer says)
    const curated = curatedOf(chain);
    const valued = [...new Set(rows.filter((x) => x.kind !== 'nft' && curated.has(x.token.address)).map((x) => x.token.address))].slice(0, GUARD_LIMITS.balancesPerScan);
    const balances = new Map();
    await pool(valued, 4, async (t) => { try { const w = word(await call(chain, t, `${SEL.balanceOf}${pad(owner)}`)); if (w != null) balances.set(t, w); } catch { /* unknown */ } });
    let prices = new Map();
    if (valued.length) {
      const c = { key: chain, tokens: curated, nativeCg: data.CHAINS[chain].cg, llamaChain: LLAMA_CHAIN[chain] ?? null, cgPlatform: CG_PLATFORM[chain] ?? null };
      try { prices = await pricer.prices(c, valued); } catch { prices = new Map(); }
    }
    const erc20ToPermit2 = new Map(rows.filter((x) => x.kind === 'erc20' && x.spender.address === PERMIT2).map((x) => [x.token.address, BigInt(x.amount.raw)]));

    const out = rows.map((x) => {
      const reasons = x.flags.map((f) => ({ code: f.code, severity: f.severity, text: (WORDS[f.code] || (() => f.text))(x) }));
      let sev = x.base;
      const add = (code, severity, text) => { reasons.push({ code, severity, text }); sev = worst(sev, severity); };
      const like = findLookalike([{ index: KNOWN_INDEX, source: 'known' }], x.spender.address);
      if (like) add('lookalike_spender', 'critical', `The spender imitates ${KNOWN.get(like.address)} (${like.address.slice(0, 6)}…${like.address.slice(-4)}): same first and last characters, a different address. A classic phishing trick.`);
      const tokLike = x.kind !== 'nft' ? findLookalike([{ index: KNOWN_INDEX, source: 'known' }], x.token.address) : null;
      if (tokLike) add('lookalike_token', 'low', `This token's address imitates ${KNOWN.get(tokLike.address)}. It is not the real one.`);
      const blk = bl.get(x.spender.address);
      if (blk) add('blocklisted', 'critical', `The spender is on the Leeway Wallet Watch blocklist (${String(blk.label).slice(0, 60)}).`);
      const g = rep.get(x.spender.address);
      if (g?.status === 'flagged') add('flagged_spender', 'critical', `GoPlus flags this spender: ${g.flags.slice(0, 4).join(', ')}.`);
      const spender = { ...x.spender, ...(like && { lookalikeOf: { address: like.address, label: KNOWN.get(like.address) } }), ...(blk && { blocklisted: true }), reputation: known.has(x.spender.address) ? { status: 'known', flags: [] } : g ?? { status: 'not_checked', flags: [] } };
      // what the approval can take now: the balance, capped by the allowance (Permit2: also by the token's ERC-20
      // allowance to Permit2, which every Permit2 transfer needs)
      let atRisk = { priced: false, usd: null, amount: null };
      const cur = curated.get(x.token.address);
      const bal = balances.get(x.token.address);
      if (x.kind !== 'nft' && cur && bal != null) {
        let cap = BigInt(x.amount.raw);
        if (x.kind === 'permit2') cap = x.dormant ? 0n : erc20ToPermit2.has(x.token.address) ? min(cap, erc20ToPermit2.get(x.token.address)) : cap;
        const exp = min(bal, cap);
        const px = prices.get(x.token.address);
        atRisk = { priced: px != null, usd: px != null ? Math.round(Number(formatFixed(exp, cur.decimals, 6)) * px * 100) / 100 : null, amount: formatFixed(exp, cur.decimals, 6), balance: formatFixed(bal, cur.decimals, 6) };
      }
      // the revoke is shown only in the exact shape Leeway's own screening recognises as a revoke
      const shape = revokeShape(x.revoke.to, x.revoke.data);
      const shapeOk = shape && (x.kind === 'erc20' ? shape.kind === 'approve0' && shape.spenders[0] === x.spender.address && shape.token === x.token.address
        : x.kind === 'permit2' ? shape.kind === 'permit2' && shape.token === x.token.address && shape.spenders[0] === x.spender.address && shape.permit2 === PERMIT2
          : shape.kind === 'approvalForAll' && shape.spenders[0] === x.spender.address);
      reasons.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
      return {
        id: `${x.kind}:${x.token.address}:${x.spender.address}`,
        kind: x.kind, severity: sev, verdict: VERDICT[sev],
        token: x.token, spender, amount: x.amount,
        ...(x.expiration && { expiration: x.expiration }), ...(x.dormant && { dormant: true }),
        lastApproval: x.lastApproval, ageDays: x.ageDays, atRisk, reasons,
        revoke: shapeOk ? { chainId, to: x.revoke.to, data: x.revoke.data, value: '0x0', call: x.revoke.call } : null,
      };
    }).sort((a, b) => RANK[a.severity] - RANK[b.severity] || (b.atRisk.usd ?? -1) - (a.atRisk.usd ?? -1) || Number(b.amount.unlimited) - Number(a.amount.unlimited));

    // coverage, said plainly
    const sc = r.scanned;
    const reasons = [];
    if (!headRead) reasons.push('The chain did not answer: nothing could be read. Try again in a minute.');
    else {
      if (sc.log_filter === 'candidate tokens and Permit2 only') reasons.push(`This chain's public node answers history queries only for named contracts: approvals of the tokens Leeway lists and of Permit2 were searched, others and NFT approvals were not.`);
      if (!sc.events_complete) reasons.push(sc.from_date ? `History was read back to about ${sc.from_date} only (the node's limit or the scan budget).` : 'Approval history could not be read in full.');
      if (sc.untrusted_skipped) reasons.push(`${sc.untrusted_skipped} approval(s) on tokens Leeway does not list were not read this time.`);
      if (r.unreadable?.length || nftUnreadable) reasons.push(`${(r.unreadable?.length ?? 0) + nftUnreadable} approval(s) could not be read live.`);
      if (nftSkipped) reasons.push(`${nftSkipped} NFT approval event(s) past the cap were not read.`);
      if (repSkipped) reasons.push(`Reputation was looked up for the ${GUARD_LIMITS.goplusPerScan} riskiest spenders only.`);
    }
    const nftScope = sawOpen && !sawFiltered ? 'scanned' : sawOpen ? 'partial' : 'not_scanned';
    const nftComplete = nftScope === 'scanned' && sc.events_complete && !nftSkipped && !nftUnreadable;
    const state = !headRead ? 'failed' : sc.complete && sc.log_filter === 'every contract' && nftComplete ? 'full' : 'partial';
    const count = (v) => out.filter((x) => x.verdict === v).length;
    // a balance can be taken only once: per token, the largest exposure of its open approvals (not their sum)
    const perToken = new Map();
    for (const x of out) if (x.severity !== 'none' && x.atRisk.usd != null) perToken.set(x.token.address, Math.max(perToken.get(x.token.address) ?? 0, x.atRisk.usd));
    const usd = [...perToken.values()].map((v) => ({ atRisk: { usd: v } }));
    return {
      ok: true, v: GUARD_VERSION, chain, chainId, name: CHAIN_LABELS[chain] ?? chain, explorer: data.CHAINS[chain].explorer ?? null, owner, at: new Date(t0).toISOString(), days,
      coverage: {
        state, reasons,
        window: { days, fromBlock: sc.from_block, toBlock: sc.to_block, fromDate: sc.from_date ?? null },
        logFilter: sc.log_filter === 'every contract' ? 'all' : sc.log_filter === 'candidate tokens and Permit2 only' ? 'listed' : 'none',
        nft: nftScope,
        alwaysRead: inputs.tokens.length * inputs.spenders.length,
        logRequests: sc.log_requests, pairsRead: sc.pairs_read + nftCand.length,
      },
      summary: {
        open: out.length, revokeNow: count('revoke_now'), revoke: count('revoke'), review: count('review'), ok: count('ok'),
        unlimited: out.filter((x) => x.amount.unlimited).length, nft: out.filter((x) => x.kind === 'nft').length,
        usdAtRisk: usd.length ? Math.round(usd.reduce((s, x) => s + x.atRisk.usd, 0) * 100) / 100 : null,
        revokedSeen: r.summary.revoked_seen, permit2Expired: r.summary.permit2_expired,
      },
      rows: out,
    };
  }
  return { scanChain, screening: screeningInfo };
}

const min = (a, b) => (a < b ? a : b);
/** Base units -> a decimal string with at most `frac` fraction digits (cut, never rounded up). */
export function formatFixed(v, decimals, frac = 6) {
  const neg = v < 0n; const x = neg ? -v : v;
  const s = x.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals) || '0', f = decimals ? s.slice(s.length - decimals).slice(0, frac).replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${int}${f ? `.${f}` : ''}`;
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const j = i++; await fn(items[j], j); } }));
}

/* ---------------- the Mini App API module ---------------- */
const failBody = (code, message) => ({ ok: false, error: code, code, message });
const WALLET_REF = /^l(\d{1,2})$/;

/**
 * The module for lib/miniapp/index.mjs (o.modules): index.mjs has checked the origin, the session, the JSON content
 * type, the 8 KB body and the field list.
 *   createMiniAppApi({ ..., modules: { allowances: createAllowancesModule({ store, cfg, log }) } })
 * @param {object} o
 * @param {object} [o.store]   the crew store (linked wallets); without it only pasted addresses are scanned
 * @param {object} [o.cfg]     the crew config (launchChains: where Wallet Watch can alert on new approvals)
 * @param {object} [o.engine]  createAllowanceEngine() (tests)
 */
export function createAllowancesModule(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const engine = o.engine || createAllowanceEngine({ ...o, now, log });
  const L = { ...GUARD_LIMITS, ...(o.limits || {}) }; // o.limits: tests only
  const lim = {
    pasted: limiter(L.pastedPerUserMinute, 60_000, now), pastedDay: limiter(L.pastedPerUserDay, 86_400_000, now),
    own: limiter(L.ownPerUserMinute, 60_000, now), ownDay: limiter(L.ownPerUserDay, 86_400_000, now),
    all: limiter(L.globalMinute, 60_000, now),
  };
  const cache = new Map(); // `${owner}:${chain}:${days}` -> { at, v }
  const running = new Map(); // same key -> promise (one scan per key at a time)
  let busy = 0; const busyBy = new Map();
  const reply = (status, body, headers) => ({ status, body, headers: headers || {} });
  const fail = (status, code, message, headers) => reply(status, failBody(code, message), headers);
  const wait = (ms) => ({ 'retry-after': String(Math.max(1, Math.ceil(ms / 1000))) });
  const linkedOf = (sub) => {
    try { const m = o.store?.getMemberByTg?.(sub); return m ? o.store.walletsOf(m.id).map((w) => ({ address: lc(w.address), kind: w.kind })) : []; } catch { return []; }
  };
  const watchChains = () => (Array.isArray(o.cfg?.launchChains) ? o.cfg.launchChains.filter((c) => GUARD_CHAINS.includes(c)) : []);

  function info(sub) {
    return reply(200, {
      ok: true, v: GUARD_VERSION, neverSigns: true,
      chains: GUARD_CHAINS.map((c) => ({ key: c, name: CHAIN_LABELS[c] ?? c, id: data.CHAINS[c].id, explorer: data.CHAINS[c].explorer ?? null, watch: watchChains().includes(c) })),
      days: [...L.days], defaultDays: L.defaultDays,
      linked: linkedOf(sub).slice(0, 20).map((w, i) => ({ ref: `l${i}`, wallet: maskAddr(w.address), kind: w.kind })),
      screening: engine.screening,
      limits: { pastedPerMinute: L.pastedPerUserMinute, ownPerMinute: L.ownPerUserMinute, concurrent: L.concurrentPerUser },
    });
  }

  async function scan(sub, body) {
    const b = body || {};
    const hasAddr = b.address != null, hasRef = b.wallet != null;
    if (hasAddr === hasRef) return fail(400, 'bad_input', 'Send either an address or one of your linked wallets.');
    let owner, own = false;
    if (hasAddr) {
      if (typeof b.address !== 'string' || !ADDR.test(lc(b.address.trim()))) return fail(400, 'bad_address', 'That is not a wallet address (0x followed by 40 hex characters).');
      owner = lc(b.address.trim());
      // a pasted address that is one of the member's own linked wallets counts as their own
      own = linkedOf(sub).some((w) => w.address === owner);
    } else {
      const m = typeof b.wallet === 'string' ? WALLET_REF.exec(b.wallet) : null;
      const w = m ? linkedOf(sub)[Number(m[1])] : null;
      if (!w) return fail(404, 'no_wallet', 'That linked wallet was not found. Link it in Crew first.');
      owner = w.address; own = true;
    }
    if (typeof b.chain !== 'string' || !GUARD_CHAINS.includes(b.chain)) return fail(400, 'bad_chain', `Pick a chain: ${GUARD_CHAINS.join(', ')}.`);
    const days = b.days == null ? L.defaultDays : b.days;
    if (!L.days.includes(days)) return fail(400, 'bad_days', `The history window is one of ${L.days.join(', ')} days.`);
    if (b.fresh != null && typeof b.fresh !== 'boolean') return fail(400, 'bad_fresh', '"fresh" is true or false.');
    const key = `${owner}:${b.chain}:${days}`;
    const hit = cache.get(key);
    const t = now();
    if (hit && t - hit.at < L.cacheMs && !(b.fresh && t - hit.at >= L.freshAfterMs)) return reply(200, { ...hit.v, cached: true, wallet: maskAddr(owner), own });
    // limits: per user (a pasted address is stricter than the member's own wallets), then everyone
    const over = (l, k) => (l.hit(k) ? l.retryMs(k) : 0);
    const ms = own ? over(lim.own, sub) || over(lim.ownDay, sub) : over(lim.pasted, sub) || over(lim.pastedDay, sub);
    if (ms) return fail(429, 'rate_limited', own ? 'Too many scans. Please wait a minute.' : 'Too many scans of pasted addresses. Please wait a minute, or scan your own linked wallets.', wait(ms));
    const g = over(lim.all, 'g');
    if (g) return fail(429, 'busy', 'Allowance Guard is busy. Please try again in a minute.', wait(g));
    if (running.has(key)) {
      const v = await running.get(key);
      return v.ok ? reply(200, { ...v, cached: true, wallet: maskAddr(owner), own }) : fail(502, v.error, v.message);
    }
    if (busy >= L.concurrentGlobal) return fail(503, 'busy', 'Allowance Guard is busy. Please try again in a few seconds.', wait(5000));
    if ((busyBy.get(sub) ?? 0) >= L.concurrentPerUser) return fail(429, 'too_many_at_once', 'Three chains are being read for you already. The next one starts when one finishes.', wait(3000));
    busy++; busyBy.set(sub, (busyBy.get(sub) ?? 0) + 1);
    const job = (async () => {
      let tm;
      try {
        const v = await Promise.race([engine.scanChain({ owner, chain: b.chain, days }), new Promise((_, no) => { tm = setTimeout(() => no(Object.assign(new Error('timeout'), { code: 'timeout' })), L.chainTimeoutMs); })]);
        cache.set(key, { at: now(), v });
        if (cache.size > L.cacheMax) cache.delete(cache.keys().next().value);
        return v;
      } catch (e) {
        if (e?.code === 'timeout') return { ok: false, error: 'timeout', message: `${CHAIN_LABELS[b.chain]} took too long to answer. Try this chain again.` };
        log(`allowances scan failed on ${b.chain}: ${String(e?.message).slice(0, 160)}`);
        return { ok: false, error: 'scan_failed', message: `${CHAIN_LABELS[b.chain]} could not be read. Try again in a minute.` };
      } finally { clearTimeout(tm); }
    })();
    running.set(key, job);
    try {
      const v = await job;
      return v.ok ? reply(200, { ...v, cached: false, wallet: maskAddr(owner), own }) : fail(502, v.error, v.message);
    } finally {
      running.delete(key);
      busy--; const n = (busyBy.get(sub) ?? 1) - 1; if (n > 0) busyBy.set(sub, n); else busyBy.delete(sub);
    }
  }

  async function route({ method, path, session, body }) {
    try {
      const sub = String(session?.sub ?? '');
      if (!/^[1-9]\d{0,15}$/.test(sub)) return fail(401, 'no_session', 'Please sign in again.');
      if (path === 'info') return method === 'GET' ? info(sub) : fail(405, 'method', 'Method not allowed.', { allow: 'GET' });
      if (path === 'scan') return method === 'POST' ? await scan(sub, body) : fail(405, 'method', 'Method not allowed.', { allow: 'POST' });
      return fail(404, 'not_found', 'Not found.');
    } catch (e) {
      log(`allowances failed: ${String(e?.message).slice(0, 160)}`);
      return fail(500, 'internal', 'Something went wrong. Please try again.');
    }
  }
  return { route, fields: { scan: [...SCAN_FIELDS] }, engine };
}
