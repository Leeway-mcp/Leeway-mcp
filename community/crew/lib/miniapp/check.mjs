// "Check before you pay" for the Leeway Mini App: POST /app-api/check {input, known?} -> a verdict card (ok / careful /
// stop) with reasons in plain words, made from leeway-mcp's own checks:
//
//   recipient screening  server/src/sanctions.js loadSanctions (bundled OFAC SDN + malicious-address lists, pinned),
//                        sanctionedEntry, screenReasonsDetail
//   reputation           server/src/data.js addressSecurity (GoPlus, its spacing and 10-minute cache), read like the
//                        check_address tool and x402_pay; tokenSecurity + server/src/onchain.js scoreToken (scan_token)
//   look-alikes          server/src/lookalike-core.js lookalikeIndex / findLookalike / showDiff (4 + 4 hex characters)
//   your counterparties  server/src/counterparty-index.js: the Transfer history of the user's linked wallets (look-alikes
//                        of addresses they really paid or were paid by, poison dust), on the chain a check names or
//                        every probed chain
//   what the address is  eth_getCode through server/src/data.js rpc on the chains' default public RPCs (wallet, contract,
//                        EIP-7702 delegated, as community/crew/lib/watch/reputation.mjs reads it); curated tokens from
//                        server/src/onchain.js TOKENS and the x402 pins in server/src/data.js X402_USDC
//   x402 URLs            one unpaid GET through server/src/outbound.js guardedFetch (public https only, every address
//                        of the name checked and connected to, no redirects, 8 s, 64 KB), read by the copied x402 code of
//                        execute.js (lib/miniapp/x402-core.gen.mjs: readPaymentRequired, schemeRefusal, optionProblem,
//                        noOptionReason, redirectProblem); the decision under default limits from lib/miniapp/limits.mjs
//
// Outbound requests go only to: the default RPC hosts of the probed chains (data.js RPC_DEFAULTS), api.gopluslabs.io,
// and, for an x402 URL, that URL once (no payment header is ever sent; nothing is signed). Results are cached.
// Auth: the Mini App session (agent "miniapp-crew": lib/miniapp/auth.mjs requireSession); until it is wired the route
// answers 503. Rate limits per Telegram user and per network.
import * as data from '../../../../server/src/data.js';
import { TOKENS, scoreToken } from '../../../../server/src/onchain.js';
import { loadSanctions, screenReasonsDetail, sanctionedEntry } from '../../../../server/src/sanctions.js';
import { lookalikeIndex, findLookalike, showDiff, normAddress, LOOKALIKE_PREFIX, LOOKALIKE_SUFFIX } from '../../../../server/src/lookalike-core.js';
import { createCounterpartyIndexer, knownTokensFrom } from '../../../../server/src/counterparty-index.js';
import { guardedFetch, urlVerdict } from '../../../../server/src/outbound.js';
import * as X from './x402-core.gen.mjs';
import { defaultDecision, DEFAULT_LIMITS } from './limits.mjs';
import { classify, shortAddr, MAX_INPUT } from './check-input.mjs';
import { limiter } from '../../../ops/lib/net.mjs';
import { rateKey } from '../../../ops/lib/ip.mjs';

export const CHECK_VERSION = 1;
export const PROBE_CHAINS = Object.freeze(['base', 'ethereum', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'robinhood']);
export const GOPLUS_HOST = 'api.gopluslabs.io';
export const MERCHANT = Object.freeze({ timeoutMs: 8000, maxBytes: 64 * 1024, userAgent: 'leeway-check/1 (+https://leeway.icu/app/)' });
export const CHECK_LIMITS = Object.freeze({
  perUserMinute: 12, perUserDay: 300, perNetworkMinute: 30, globalMinute: 600,
  maxBody: 8 * 1024, maxKnown: 200, rpcTimeoutMs: 5000, cacheMs: 10 * 60_000, urlCacheMs: 2 * 60_000, cacheMax: 2000,
});
// The linked wallets' recent counterparties (counterparty-index.js): at most `maxWallets` wallets a check, each chain
// scanned within the indexer's caps (requests, logs, per-request timeout), everything within `deadlineMs`, cached per
// wallet and chain (10 minutes; 1 minute for a partial scan; failures not cached).
export const COUNTERPARTY = Object.freeze({ maxWallets: 3, deadlineMs: 6000, timeoutMs: 4000, maxRequests: 16, days: 7 });
const lc = (s) => String(s ?? '').toLowerCase();
// refused destinations (outbound.js classes): said the same way whatever the address, never naming a setting
const ADDRESS_CLASSES = ['loopback', 'metadata', 'private', 'reserved'];
const NETWORK_HINT = 'never requested';
const PRIVATE_TEXT = 'it does not point to a public internet address';
const ADDR = /^0x[0-9a-f]{40}$/;

/** The hosts outbound requests may go to, besides the one x402 URL a check names. */
export function allowedHosts(chains = PROBE_CHAINS) {
  return new Set([GOPLUS_HOST, ...chains.filter((c) => data.RPC_DEFAULTS[c]).map((c) => new URL(data.RPC_DEFAULTS[c]).host)]);
}

// Curated tokens and x402 pins: an address that is one of them is named; one that imitates one is a look-alike.
const KNOWN_TOKENS = new Map();
for (const [chain, list] of Object.entries(TOKENS)) for (const [symbol, [address]] of Object.entries(list)) KNOWN_TOKENS.set(`${chain}:${lc(address)}`, { chain, symbol });
for (const [chain, pin] of Object.entries(data.X402_USDC)) KNOWN_TOKENS.set(`${chain}:${lc(pin.address)}`, { chain, symbol: data.pinSymbol(pin) });
const knownTokenOn = (a) => [...KNOWN_TOKENS].filter(([k]) => k.endsWith(`:${a}`)).map(([, v]) => v);
const PUBLIC_INDEX = lookalikeIndex();
for (const k of KNOWN_TOKENS.keys()) PUBLIC_INDEX.add(k.split(':')[1]);
// the tokens whose transfers count as evidence of a real counterparty (curated, x402 pins, EIP-7708 native)
const CP_TOKENS = knownTokensFrom({ TOKENS, X402_USDC: data.X402_USDC, CHAINS: data.CHAINS });

// GoPlus address_security fields, in plain words (unknown fields are shown by name)
const FLAG_WORDS = {
  'phishing activities': 'linked to phishing', 'stealing attack': 'linked to wallet-draining attacks', sanctioned: 'on a sanctions list (GoPlus)',
  mixer: 'linked to a coin mixer', 'blackmail activities': 'linked to blackmail', 'money laundering': 'linked to money laundering', cybercrime: 'linked to cybercrime',
  'financial crime': 'linked to financial crime', 'darkweb transactions': 'linked to darkweb trading', 'fake kyc': 'linked to fake KYC', 'malicious mining activities': 'linked to malicious mining',
  'honeypot related address': 'linked to honeypot tokens', 'blacklist doubt': 'suspected by blocklists', 'fake token': 'linked to fake tokens', 'fake standard interface': 'contract fakes a token standard',
  'gas abuse': 'linked to gas abuse', reinit: 'contract can be redeployed with new code',
};
const flagWords = (flags) => flags.map((f) => FLAG_WORDS[f] ?? f);

/**
 * The check engine. Every dependency can be replaced (tests: no network).
 * @param {object} [o]
 * @param {Function} [o.addressSecurity]  (address) -> GoPlus result; throws when unavailable
 * @param {Function} [o.tokenSecurity]    (chain, address) -> GoPlus token result or null
 * @param {Function} [o.rpc]              (chain, method, params) -> result
 * @param {Function} [o.fetchImpl]        replaces the guarded merchant fetch (tests); the URL is still checked first
 * @param {Function} [o.lookup]           dns.lookup replacement for the guarded fetch (tests)
 * @param {object|false} [o.counterparties] a counterparty-index.js indexer (tests), or false: no history scan
 * @param {string[]} [o.counterpartyChains] the chains scanned when a check names none (default: the probed chains)
 */
export function createCheckEngine(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const chains = o.chains || PROBE_CHAINS;
  // every chain Leeway reads may be asked when a check names it (an EIP-681 link on gnosis); the rest probe `chains`
  const allow = allowedHosts(Object.keys(data.RPC_DEFAULTS).filter((c) => !data.CHAINS[c]?.testnet));
  const addressSecurity = o.addressSecurity || data.addressSecurity;
  const tokenSecurity = o.tokenSecurity || data.tokenSecurity;
  const rpcRaw = o.rpc || data.rpc;
  const screening = o.sanctions || loadSanctions({});
  const timeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} timed out`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };
  // only a probed chain's default public RPC (an LEEWAY_RPC_<CHAIN> override of the crew environment is not used)
  const rpc = (chain, method, params) => {
    const url = data.CHAINS[chain]?.rpc;
    if (!url || !allow.has(new URL(url).host) || url !== data.RPC_DEFAULTS[chain]) return Promise.reject(new Error(`chain ${chain} is not checked here`));
    return timeout(Promise.resolve().then(() => rpcRaw(chain, method, params)), CHECK_LIMITS.rpcTimeoutMs, `${chain} RPC`);
  };
  // the linked wallets' history goes through the same RPC rule (default public RPCs of known chains only)
  const counterparties = o.counterparties === false ? null : o.counterparties || createCounterpartyIndexer({ rpc, tokens: CP_TOKENS, limits: { deadlineMs: COUNTERPARTY.deadlineMs, timeoutMs: COUNTERPARTY.timeoutMs, maxRequests: COUNTERPARTY.maxRequests, days: COUNTERPARTY.days }, now });
  const cpChains = (o.counterpartyChains || chains).filter((c) => data.CHAINS[c]);
  const screeningInfo = { on: !!screening.enabled && !screening.broken, lists: (screening.lists || []).map((l) => ({ list: l.list, date: l.list_date, count: l.count })), ...(screening.malicious && { malicious: { date: screening.malicious.list_date, count: screening.malicious.count } }) };
  const cache = new Map();
  const cached = async (key, ms, fn) => {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ms) return hit.v;
    const v = await fn();
    if (v?.cacheable !== false) { cache.set(key, { at: now(), v }); if (cache.size > CHECK_LIMITS.cacheMax) cache.delete(cache.keys().next().value); }
    return v;
  };

  /* ---------------- per address (network parts, cached) ---------------- */
  async function reputationOf(a) {
    // x402_pay / check_address: every field "1" except contract_address is a flag; an error or malformed answer is "unavailable"
    try {
      const r = await addressSecurity(a);
      if (!r || typeof r !== 'object' || Array.isArray(r) || r.unavailable) return { status: 'unavailable', flags: [] };
      const flags = Object.entries(r).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' '));
      return { status: flags.length ? 'flagged' : 'clean', flags, contract: r.contract_address === '1' ? true : r.contract_address === '0' ? false : null };
    } catch (e) { log(`reputation unavailable: ${String(e?.message).slice(0, 80)}`); return { status: 'unavailable', flags: [] }; }
  }
  async function codeOn(chain, a) {
    try {
      const code = lc(await rpc(chain, 'eth_getCode', [a, 'latest']));
      if (code === '0x' || code === '') return 'wallet';
      if (code.startsWith('0xef0100') && code.length === 48) return 'delegated';
      return /^0x[0-9a-f]+$/.test(code) ? 'contract' : 'unknown';
    } catch { return 'unknown'; }
  }
  async function tokenScan(chain, a) {
    try {
      const s = await tokenSecurity(chain, a);
      if (!s) return { status: 'no_data' };
      const sc = scoreToken(s);
      return { status: 'scanned', name: X.cleanText(s.token_name ?? '', 40) || null, symbol: X.cleanText(s.token_symbol ?? '', 16) || null, risk: sc.risk_score, verdict: sc.verdict, flags: sc.flags };
    } catch { return { status: 'unavailable' }; }
  }
  const addressFacts = (a, hint) => cached(`a:${a}:${hint ?? ''}`, CHECK_LIMITS.cacheMs, async () => {
    const probe = [...new Set([...(hint && data.CHAINS[hint] ? [hint] : []), ...chains])];
    const [reputation, kinds] = await Promise.all([reputationOf(a), Promise.all(probe.map(async (c) => [c, await codeOn(c, a)]))]);
    const on = Object.fromEntries(kinds);
    const contractOn = kinds.filter(([, k]) => k === 'contract').map(([c]) => c);
    const delegatedOn = kinds.filter(([, k]) => k === 'delegated').map(([c]) => c);
    const answered = kinds.filter(([, k]) => k !== 'unknown').length;
    const tokens = knownTokenOn(a);
    const scanChain = !tokens.length ? (hint && contractOn.includes(hint) ? hint : contractOn[0]) : null;
    const token = scanChain ? { chain: scanChain, ...(await tokenScan(scanChain, a)) } : null;
    const v = { reputation, on, contractOn, delegatedOn, answered, probed: probe.length, tokens, token };
    // a lookup that could not be made is not cached (the next check tries again)
    return { ...v, cacheable: reputation.status !== 'unavailable' && answered === probe.length };
  });

  /* ---------------- the user's own addresses ---------------- */
  function knownIndexes(known = [], linked = []) {
    const yours = lookalikeIndex(), mine = lookalikeIndex();
    for (const k of known.slice(0, CHECK_LIMITS.maxKnown)) yours.add(k);
    for (const k of linked) mine.add(k);
    return [{ index: mine, source: 'linked' }, { index: yours, source: 'yours' }, { index: PUBLIC_INDEX, source: 'token' }];
  }

  /* ---------------- reasons ---------------- */
  function addressReasons(a, facts, sources, { role = 'address', chain = null } = {}) {
    const R = [];
    const who = role === 'pay_to' ? 'The address this payment goes to' : role === 'recipient' ? 'The recipient' : 'This address';
    const hit = sanctionedEntry(a, screening);
    if (screening.enabled && screening.broken) R.push({ level: 'careful', code: 'screening_unavailable', title: 'Sanctions list could not be read', detail: 'The bundled screening list did not pass its integrity check, so this address was not screened.', source: 'sanctions.js' });
    else if (hit) R.push({ level: 'stop', code: hit.kind === 'malicious' ? 'malicious_list' : 'sanctioned', title: hit.kind === 'malicious' ? 'On the malicious-address list' : 'On the OFAC sanctions list', detail: `${who} is on ${hit.list} (list dated ${hit.list_date}). Leeway refuses every payment to it, whatever the amount or approval.`, source: 'sanctions.js sanctionedEntry' });
    const rep = facts.reputation;
    if (rep.status === 'flagged') R.push({ level: 'stop', code: 'flagged', title: 'Flagged by GoPlus Security', detail: `${who} is ${flagWords(rep.flags).join(', ')}. Leeway refuses to pay a flagged counterparty.`, source: 'data.js addressSecurity (GoPlus)' });
    else if (rep.status === 'unavailable') R.push({ level: 'careful', code: 'reputation_unavailable', title: 'Reputation could not be read', detail: 'GoPlus Security did not answer. Unknown is not clean: Leeway would ask a human before paying.', source: 'data.js addressSecurity (GoPlus)' });
    const look = findLookalike(sources, a);
    const savedHere = sources.find((s) => s.index.has(a));
    if (look) {
      const what = look.source === 'linked' ? 'a wallet you linked to Crew Pass' : look.source === 'yours' ? 'an address you saved' : `the ${knownTokenOn(look.address).map((t) => `${t.symbol} contract on ${t.chain}`)[0] ?? 'a known token contract'}`;
      R.push({ level: 'careful', code: 'lookalike', title: 'Look-alike address', detail: `${who} starts and ends like ${what} but is a different address: ${showDiff(a, look.address)} vs ${showDiff(look.address, a)}. This is how address poisoning works. Compare every character.`, source: 'lookalike-core.js findLookalike', looksLike: look.address, from: look.source, pair: [a, look.address] });
    } else if (savedHere?.source === 'yours') R.push({ level: 'ok', code: 'saved', title: 'An address you saved', detail: 'Exactly the address in your saved list.', source: 'your saved addresses' });
    else if (savedHere?.source === 'linked') R.push({ level: 'ok', code: 'linked', title: 'Your linked wallet', detail: 'Exactly a wallet you linked to Crew Pass.', source: 'Crew Pass' });
    // what it is
    if (facts.tokens.length) {
      const t = facts.tokens.find((x) => !chain || x.chain === chain) ?? facts.tokens[0];
      R.push({ level: role === 'address' ? 'info' : 'careful', code: 'known_token', title: `${t.symbol} token contract on ${t.chain}`, detail: role === 'address' ? `A token Leeway knows (its curated list). If someone asked you to send money to this address, do not: it is a token contract, not a wallet.` : `${who} is the ${t.symbol} token contract itself, not a person's wallet. Money sent there is usually lost.`, source: 'onchain.js TOKENS' });
    } else if (facts.token?.status === 'scanned') {
      const lvl = facts.token.risk >= 60 ? 'stop' : facts.token.risk >= 30 ? 'careful' : 'info';
      R.push({ level: lvl, code: 'token_scan', title: `Token ${facts.token.symbol ?? 'contract'} on ${facts.token.chain}: risk ${facts.token.risk}/100`, detail: `${facts.token.verdict}.${facts.token.flags.length ? ` ${facts.token.flags.join('; ')}.` : ''}`, source: 'data.js tokenSecurity + onchain.js scoreToken' });
    } else if (facts.contractOn.length) {
      R.push({ level: role === 'address' ? 'info' : 'careful', code: 'contract', title: `A contract on ${facts.contractOn.join(', ')}`, detail: role === 'address' ? 'Not a plain wallet: code runs when it receives funds.' : `${who} is a contract, not a plain wallet. Make sure that is what you expect.`, source: 'eth_getCode' });
    }
    if (facts.delegatedOn.length) R.push({ level: 'careful', code: 'delegated', title: 'Wallet delegated to contract code', detail: `On ${facts.delegatedOn.join(', ')} this wallet runs contract code (EIP-7702). Smart wallets do this, and so do sweeper scams that empty whatever arrives.`, source: 'eth_getCode' });
    if (!facts.contractOn.length && !facts.delegatedOn.length && !facts.tokens.length && facts.answered > 0) R.push({ level: 'info', code: 'wallet', title: 'A plain wallet', detail: `No contract code on the ${facts.answered} chain${facts.answered === 1 ? '' : 's'} checked.`, source: 'eth_getCode' });
    if (facts.answered === 0) R.push({ level: 'careful', code: 'chains_unavailable', title: 'Chains could not be read', detail: 'No chain answered, so it is unknown whether this is a wallet or a contract.', source: 'data.js rpc' });
    return R;
  }

  /* ---------------- the linked wallets' counterparties ---------------- */
  // what the history says about `a`, in plain words: [reasons], plus what was covered (for "How Leeway checked")
  async function counterpartyReasons(a, sources, { linked = [], chain = null, role = 'address' } = {}) {
    const wallets = [...new Set(linked.map(lc).filter((w) => ADDR.test(w)))].slice(0, COUNTERPARTY.maxWallets);
    if (!counterparties || !wallets.length) return { reasons: [], coverage: null };
    const scan = chain && data.CHAINS[chain] ? [chain] : cpChains;
    // an address the user saved or linked is theirs: it silences a plain look-alike finding, never poison dust
    const isKnown = (x) => sources.some((s) => s.source !== 'token' && s.index.has(x));
    let r;
    try { r = await counterparties.check({ targets: [a], wallets, chains: scan, isKnown }); } catch (e) { log(`counterparties unavailable: ${String(e?.message).slice(0, 80)}`); return { reasons: [], coverage: { wallets: wallets.length, chains: [], complete: false, failed: scan.length * wallets.length } }; }
    const who = role === 'pay_to' ? 'The address this payment goes to' : role === 'recipient' ? 'The recipient' : 'This address';
    const yours = (f) => (wallets.length > 1 ? `your wallet ${shortAddr(f.wallet)}` : 'your wallet');
    const did = (ev) => (ev?.sent > 0 ? 'paid' : 'received money from');
    const pair = (f, other) => `${showDiff(f.address, other)} vs ${showDiff(other, f.address)}`;
    const SRC = 'counterparty-index.js (the Transfer history of your linked wallets)';
    const R = [];
    const seen = new Set();
    for (const f of r.findings) {
      if (seen.has(f.code) || R.length >= 3) continue;
      seen.add(f.code);
      const on = `on ${f.chain}`;
      if (f.code === 'poison_dust') R.push({ level: 'stop', code: 'poison_dust', title: 'Address poisoning', detail: `${who} sent ${yours(f)} only zero-value, dust or unknown-token transfers ${on}, and it starts and ends like an address ${yours(f)} ${did(f.imitated)}: ${pair(f, f.imitates)}. That is how address poisoning works. Never copy an address from your history.`, source: SRC, looksLike: f.imitates, pair: [f.address, f.imitates] });
      else if (f.code === 'lookalike_payer') R.push({ level: 'stop', code: 'lookalike_payer', title: 'Look-alike of your counterparty', detail: `${who} sent ${yours(f)} a small payment ${on}, and it starts and ends like an address ${yours(f)} ${did(f.imitated)}: ${pair(f, f.imitates)}. Poisoners pay small real amounts to look familiar. Compare every character.`, source: SRC, looksLike: f.imitates, pair: [f.address, f.imitates] });
      else if (f.code === 'paid_lookalike') R.push({ level: 'stop', code: 'paid_lookalike', title: 'You may have paid a poisoner before', detail: `${who} sent ${yours(f)} dust ${on} and was then paid by it, and it starts and ends like an address ${yours(f)} ${did(f.imitated)}: ${pair(f, f.imitates)}. An earlier payment may have gone to a poisoner. Check it.`, source: SRC, looksLike: f.imitates, pair: [f.address, f.imitates] });
      else if (f.code === 'counterparty_clash') R.push({ level: 'careful', code: 'counterparty_clash', title: 'Two of your counterparties look alike', detail: `${yours(f)[0].toUpperCase()}${yours(f).slice(1)} dealt ${on} with two addresses that start and end the same: ${pair(f, f.others[0])}. One of them may be a poisoner. Compare every character.`, source: SRC, looksLike: f.others[0], pair: [f.address, f.others[0]] });
      else if (f.code === 'counterparty_lookalike') R.push({ level: 'careful', code: 'counterparty_lookalike', title: 'Look-alike of an address your wallet used', detail: `${who} starts and ends like an address ${yours(f)} ${did(f.imitated)} ${on} in the last ${COUNTERPARTY.days} days, but it is a different address: ${pair(f, f.imitates)}. This is how address poisoning works. Compare every character.`, source: SRC, looksLike: f.imitates, pair: [f.address, f.imitates] });
      else if (f.code === 'dust_sender') R.push({ level: 'careful', code: 'dust_sender', title: 'Only ever sent you dust', detail: `${who} has only sent ${yours(f)} zero-value or unknown-token transfers ${on}. Poisoners and spammers do this.`, source: SRC });
      else if (f.code === 'counterparty') R.push({ level: 'ok', code: 'counterparty', title: 'An address your wallet used', detail: `Exactly an address ${yours(f)} ${f.evidence?.sent > 0 ? `paid ${f.evidence.sent} time${f.evidence.sent === 1 ? '' : 's'}` : `received ${f.evidence?.received} payment${f.evidence?.received === 1 ? '' : 's'} from`} ${on} in the last ${COUNTERPARTY.days} days.`, source: SRC });
    }
    const coverage = { wallets: wallets.length, chains: [...new Set(r.coverage.map((c) => c.chain))], days: COUNTERPARTY.days, complete: r.failures.length === 0 && r.coverage.every((c) => c.complete), failed: r.failures.length };
    return { reasons: R, coverage };
  }

  const verdictOf = (reasons) => (reasons.some((r) => r.level === 'stop') ? 'stop' : reasons.some((r) => r.level === 'careful') ? 'careful' : 'ok');
  const card = (kind, reasons, extra) => ({ ok: true, v: CHECK_VERSION, kind, verdict: verdictOf(reasons), reasons: order(reasons), checkedAt: new Date(now()).toISOString(), screening: screeningInfo, ...extra });
  const RANK = { stop: 0, careful: 1, ok: 2, info: 3 };
  const order = (rs) => rs.map((r, i) => [r, i]).sort((x, y) => RANK[x[0].level] - RANK[y[0].level] || x[1] - y[1]).map(([r]) => r);

  /* ---------------- x402 ---------------- */
  async function merchant(url) {
    const init = { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': MERCHANT.userAgent }, redirect: 'manual' };
    if (o.fetchImpl) return o.fetchImpl(url, { ...init, signal: AbortSignal.timeout(MERCHANT.timeoutMs) });
    return guardedFetch(url, { ...init, timeout: MERCHANT.timeoutMs, maxBytes: MERCHANT.maxBytes, allowLoopback: false, allowPrivate: false, label: 'merchant', neutral: true, hint: NETWORK_HINT, lookup: o.lookup });
  }
  /** Why a URL is not requested at all, or null: public https only (outbound.js urlVerdict), port 443, no fragment games. */
  function urlProblem(raw) {
    const v = urlVerdict(raw, { allowLoopback: false, allowPrivate: false, hint: NETWORK_HINT });
    if (v) return ADDRESS_CLASSES.includes(v.cls) ? PRIVATE_TEXT : v.why;
    const u = new URL(raw);
    if (u.port && u.port !== '443') return `port ${u.port} is not checked here (only https on the standard port)`;
    if (raw.length > MAX_INPUT) return 'the URL is too long';
    return null;
  }
  const quote = (url) => cached(`u:${url}`, CHECK_LIMITS.urlCacheMs, async () => {
    const refused = urlProblem(url);
    if (refused) return { status: 'refused', reason: refused };
    let res;
    try { res = await merchant(url); } catch (e) {
      // one text for every refused name (outbound.js `neutral`): which internal names exist is never told
      if (e?.code === 'ELEEWAYSSRF') return { status: 'refused', reason: PRIVATE_TEXT };
      return { status: 'unreachable', reason: e?.code === 'ETIMEDOUT' || e?.name === 'TimeoutError' ? 'the server did not answer in time' : 'the server could not be reached', cacheable: false };
    }
    const moved = X.redirectProblem(url, res);
    if (moved) { X.discard(res); return { status: 'redirect', http: res.status, reason: moved }; }
    if (res.status !== 402) { X.discard(res); return { status: 'not_paywalled', http: res.status }; }
    const mpp = /(^|,)\s*payment\b/i.test(res.headers.get('www-authenticate') ?? '');
    const req = await X.readPaymentRequired(res).catch(() => null);
    if (!req) return { status: 'no_requirements', http: 402, mpp, reason: X.NO_REQUIREMENTS };
    const version = X.x402VersionOf(req);
    const accepts = req.accepts.filter((a) => a && typeof a === 'object').slice(0, 20);
    const options = accepts.map((a) => {
      const problem = X.schemeRefusal(a.scheme) ?? (X.settleable(a) ? X.optionProblem(a, version) : null);
      const priced = X.settleable(a) && !problem;
      const pin = X.pinOf(a);
      return {
        scheme: X.merchantText(a.scheme, 32) ?? null, network: X.merchantText(a.network, 64) ?? null, chain: X.x402Chain(a.network),
        asset: X.merchantText(a.asset, 100) ?? null, assetSymbol: pin && lc(a.asset) === pin.address ? data.pinSymbol(pin) : null,
        payTo: X.merchantText(a.payTo, 100) ?? null, amountAtomic: /^\d+$/.test(String(X.atomicAmount(a) ?? '')) ? String(X.atomicAmount(a)) : null,
        amountUsd: priced ? X.usdOf(a) : null, ...(a.scheme === 'upto' && { amountIs: 'maximum' }),
        payable: priced, problem: problem ?? (X.settleable(a) ? null : X.schemeRefusal(a.scheme) ? null : 'not an asset and network Leeway pays'),
        description: X.merchantText(a.description ?? req.resource?.description, 160) ?? null,
      };
    });
    // x402_quote pickOption: the first option Leeway can pay, in the merchant's order (no signer here: chainReady is
    // false for every chain, so pickOption's fallback, the first supported option, is the one)
    const settle = accepts.find(X.supportedOption(version)) ?? null;
    return {
      status: 'paywalled', http: 402, x402Version: version ?? null, mpp, options,
      settles: settle ? { index: accepts.indexOf(settle), scheme: settle.scheme, chain: X.x402Chain(settle.network), payTo: lc(settle.payTo), amountUsd: X.usdOf(settle), symbol: data.pinSymbol(X.pinOf(settle)) } : null,
      noOption: !settle && accepts.length ? X.noOptionReason(req, version) : null,
    };
  });

  /* ---------------- entry ---------------- */
  /** input: the pasted text. known: addresses the user saved (lowercase 0x). linked: their Crew Pass wallets. */
  async function run({ input, known = [], linked = [] }) {
    const c = classify(input);
    const sources = knownIndexes(known.filter((k) => ADDR.test(lc(k))).map(lc), linked.map(lc));
    if (c.kind === 'unknown') return { ok: false, code: 'unrecognised', message: c.why === 'embedded' ? 'Paste only the address (0x…), the payment link or the URL.' : 'Paste an address (0x…), a payment link (ethereum:…) or a paid URL (https://…).' };
    if (c.kind === 'address' || c.kind === 'payment_link') {
      const a = c.kind === 'address' ? c.address : c.recipient;
      if (!normAddress(a)) return { ok: false, code: 'zero_address', message: 'That is the zero address: nothing sent there can ever be spent again.' };
      const role = c.kind === 'address' ? 'address' : 'recipient';
      const [facts, cp] = await Promise.all([addressFacts(a, c.chain), counterpartyReasons(a, sources, { linked, chain: c.chain, role })]);
      const reasons = [...addressReasons(a, facts, sources, { role, chain: c.chain }), ...cp.reasons];
      let token = null;
      if (c.kind === 'payment_link' && c.token) {
        const tf = await addressFacts(c.token, c.chain);
        const known = tf.tokens.find((t) => !c.chain || t.chain === c.chain);
        token = { address: c.token, symbol: known?.symbol ?? tf.token?.symbol ?? null, known: !!known };
        const tr = addressReasons(c.token, tf, sources, { role: 'token', chain: c.chain }).filter((r) => r.code !== 'known_token' && r.code !== 'contract' && r.code !== 'wallet' && r.code !== 'saved');
        for (const r of tr) reasons.push({ ...r, title: `Token: ${r.title}` });
        if (!known && !tf.contractOn.includes(c.chain ?? '')) reasons.push({ level: 'careful', code: 'token_unknown', title: 'Token Leeway does not know', detail: `The link pays in ${shortAddr(c.token)}, which is not on Leeway's curated token list${c.chain ? ` for ${c.chain}` : ''}. Check the token as well.`, source: 'onchain.js TOKENS' });
      }
      if (c.kind === 'payment_link' && !c.chain) reasons.push({ level: 'careful', code: 'chain_unknown', title: 'Unknown chain', detail: `The link names chain id ${c.chainId}, which Leeway does not know.`, source: 'data.js CHAINS' });
      return card(c.kind, reasons, {
        address: { address: a, contractOn: facts.contractOn, delegatedOn: facts.delegatedOn, chainsChecked: facts.answered, tokens: facts.tokens, token: facts.token ?? null, reputation: facts.reputation.status },
        ...(cp.coverage && { counterparties: cp.coverage }),
        ...(c.kind === 'payment_link' && { link: { chain: c.chain, chainId: c.chainId, recipient: a, token, amountRaw: c.amountRaw, standard: c.standard } }),
      });
    }
    // an x402 URL
    const q = await quote(c.url);
    const host = c.host;
    const reasons = [];
    const x402 = { url: c.url, host, status: q.status, http: q.http ?? null, x402Version: q.x402Version ?? null, options: q.options ?? [], settles: q.settles ?? null, mpp: !!q.mpp };
    if (q.status === 'refused') reasons.push({ level: 'careful', code: 'url_refused', title: 'Not requested', detail: `Leeway did not request this URL: ${q.reason}.`, source: 'outbound.js urlVerdict / guardedFetch' });
    else if (q.status === 'unreachable') reasons.push({ level: 'careful', code: 'unreachable', title: 'No answer', detail: `${q.reason[0].toUpperCase()}${q.reason.slice(1)}, so nothing could be checked.`, source: 'outbound.js guardedFetch' });
    else if (q.status === 'redirect') reasons.push({ level: 'careful', code: 'redirect', title: 'The URL redirects', detail: `Leeway never follows redirects for payments (a redirect could change who gets paid): ${q.reason}.`, source: 'execute.js redirectProblem' });
    else if (q.status === 'not_paywalled') reasons.push({ level: 'info', code: 'not_paywalled', title: 'Does not ask for payment', detail: `The URL answered HTTP ${q.http}, not 402 Payment Required. If someone asks you to pay for it another way, check that address instead.`, source: 'x402_quote' });
    else if (q.status === 'no_requirements') reasons.push({ level: 'careful', code: 'no_requirements', title: 'Unreadable payment request', detail: `It answered 402 but ${q.reason.replace(/^the 402 response /, '')}.${q.mpp ? ' It offers MPP challenges, which leeway-mcp pays only with LEEWAY_MPP=preview (off by default).' : ''}`, source: 'execute.js readPaymentRequired' });
    let decision = null, payTo = null, cpCoverage = null;
    if (q.status === 'paywalled') {
      if (q.settles) {
        const s = q.settles;
        payTo = s.payTo;
        const [facts, cp] = await Promise.all([addressFacts(payTo, s.chain), counterpartyReasons(payTo, sources, { linked, chain: s.chain, role: 'pay_to' })]);
        const ar = addressReasons(payTo, facts, sources, { role: 'pay_to', chain: s.chain }).filter((r) => r.code !== 'contract' || !facts.tokens.length);
        reasons.push(...ar, ...cp.reasons);
        if (cp.coverage) cpCoverage = cp.coverage;
        // the decision x402_pay takes under default limits: merchant and pay-to screened, pay-to reputation, look-alikes
        const screened = screenReasonsDetail([host.toLowerCase(), payTo], screening).reasons;
        const look = ar.find((r) => r.code === 'lookalike');
        decision = defaultDecision({
          valueUsd: s.amountUsd, flagged: facts.reputation.status === 'flagged', reputationUnavailable: facts.reputation.status === 'unavailable', screened,
          lookalikes: look ? [`look-alike address: ${showDiff(payTo, look.looksLike)} looks like a counterparty known to the owner (${showDiff(look.looksLike, payTo)}; same first ${LOOKALIKE_PREFIX} and last ${LOOKALIKE_SUFFIX} hex characters, a different address); possible address poisoning, so the owner must compare the full address (no micro-allowance, grant, session or mandate covers it)`] : [],
        });
        const amount = `${fmtUsd(s.amountUsd)} ${s.symbol}${s.scheme === 'upto' ? ' at most' : ''} on ${s.chain}`;
        if (decision.decision === 'allow') reasons.push({ level: 'ok', code: 'would_pay', title: 'Leeway would pay this on its own', detail: `${amount}, within the default ${fmtUsd(DEFAULT_LIMITS.microAllowanceUsd)} micro-payment allowance.`, engine: decision.reasons, source: 'policy.js evaluate (default limits)' });
        else if (decision.decision === 'needs_approval') reasons.push({ level: decision.reasons.every(limitReason) ? 'info' : 'careful', code: 'would_hold', title: 'Leeway would ask you first', detail: `${amount}. Under default limits an agent's payment like this waits for your approval.`, engine: decision.reasons, source: 'policy.js evaluate (default limits)' });
        else reasons.push({ level: 'stop', code: 'would_refuse', title: 'Leeway would refuse to pay', detail: `${amount}. Under default limits an agent's payment like this is refused, and no approval covers it.`, engine: decision.reasons, source: 'policy.js evaluate (default limits)' });
      } else {
        reasons.push({ level: 'careful', code: 'not_payable', title: 'Leeway would not pay any option', detail: plainNoOption(q), source: 'execute.js noOptionReason' });
      }
      // every other pay-to the 402 names, screened (cheap: the bundled lists only)
      for (const op of q.options) {
        const p = lc(op.payTo);
        if (!ADDR.test(p) || p === payTo) continue;
        const hit = sanctionedEntry(p, screening);
        if (hit) reasons.push({ level: 'stop', code: 'option_sanctioned', title: 'An option pays a listed address', detail: `One payment option goes to ${shortAddr(p)}, which is on ${hit.list} (list dated ${hit.list_date}).`, source: 'sanctions.js sanctionedEntry' });
      }
      if (q.mpp) reasons.push({ level: 'info', code: 'mpp', title: 'Also offers MPP', detail: 'leeway-mcp pays MPP challenges only with LEEWAY_MPP=preview (off by default); they were not checked here.', source: 'x402_quote' });
    }
    return card('x402', reasons, { x402: { ...x402, decision }, ...(cpCoverage && { counterparties: cpCoverage }) });
  }
  return { run, quote, cacheSize: () => cache.size, screening };
}

const limitReason = (r) => /^(above per-transaction limit|above remaining daily budget|owner requires approval)/.test(r);
const fmtUsd = (n) => (Number.isFinite(n) ? `$${n >= 1 ? n.toFixed(2).replace(/\.00$/, '') : String(Number(n.toFixed(6)))}` : '$?');
function plainNoOption(q) {
  const t = String(q.noOption ?? 'no payment option Leeway pays');
  return `${t.length > 400 ? `${t.slice(0, 399)}…` : t}.`;
}

/* ---------------- HTTP route ---------------- */
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-robots-tag': 'noindex' };
export const CHECK_PATH = '/app-api/check';

/**
 * POST /app-api/check. o.requireSession(req) -> { sub } or throws { status, code, message } (lib/miniapp/auth.mjs);
 * without one the route answers 503 (sign-in not wired yet). clientIp(req) -> the client address and
 * allowedOrigin(origin) -> boolean come from server.mjs (createCrewApi passes its own to handle()), or from `o`.
 * o.walletsFor(sub) -> the user's linked Crew Pass wallets (optional, used only to spot look-alikes of them).
 */
// errors carry both "error" (the Mini App API's key, lib/miniapp/index.mjs) and "code" (the screen's ctx.api)
const failBody = (code, message) => ({ ok: false, error: code, code, message });

/** The check itself, shared by the module (index.mjs) and the standalone route: rate limits, the body, the engine. */
function checkCore(o) {
  const engine = o.engine || createCheckEngine(o);
  const now = o.now || Date.now;
  const lim = {
    user: limiter(CHECK_LIMITS.perUserMinute, 60_000, now), day: limiter(CHECK_LIMITS.perUserDay, 86_400_000, now),
    net: limiter(CHECK_LIMITS.perNetworkMinute, 60_000, now), all: limiter(CHECK_LIMITS.globalMinute, 60_000, now),
  };
  const reply = (status, body, headers) => ({ status, body, headers: headers || {} });
  const fail = (status, code, message, headers) => reply(status, failBody(code, message), headers);
  /** null, or the 401/429 answer. netKey is null when the caller limits networks itself (index.mjs limits sign-ins). */
  function gate(session, netKey) {
    const sub = String(session?.sub ?? '');
    if (!/^[1-9]\d{0,15}$/.test(sub)) return fail(401, 'no_session', 'Please sign in again.');
    const over = (l, k) => (l.hit(k) ? l.retryMs(k) : 0);
    const wait = over(lim.user, sub) || over(lim.day, sub) || (netKey ? over(lim.net, netKey) : 0) || over(lim.all, 'g');
    return wait ? fail(429, 'rate_limited', 'Too many checks. Please wait a moment.', { 'retry-after': String(Math.max(1, Math.ceil(wait / 1000))) }) : null;
  }
  async function answer(session, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'bad_json', 'Send a JSON object.');
    for (const k of Object.keys(body)) if (!CHECK_FIELDS.includes(k)) return fail(400, 'bad_field', `Unknown field "${String(k).slice(0, 30)}".`);
    if (typeof body.input !== 'string' || !body.input.trim() || body.input.length > MAX_INPUT) return fail(400, 'bad_input', 'Paste an address, a payment link or a URL.');
    const known = body.known == null ? [] : body.known;
    if (!Array.isArray(known) || known.length > CHECK_LIMITS.maxKnown || !known.every((k) => typeof k === 'string' && ADDR.test(k.toLowerCase()))) return fail(400, 'bad_known', `Saved addresses: at most ${CHECK_LIMITS.maxKnown} 0x addresses.`);
    let linked = [];
    try { linked = o.walletsFor ? (await o.walletsFor(String(session.sub))) || [] : []; } catch { linked = []; }
    const out = await engine.run({ input: body.input, known, linked });
    return out.ok ? reply(200, out) : reply(422, { ...out, ...failBody(out.code || 'bad_input', out.message || 'Paste an address, a payment link or a URL.') });
  }
  return { engine, gate, answer, fail };
}

export const CHECK_FIELDS = Object.freeze(['input', 'known']);

/**
 * The check as a Mini App API module (lib/miniapp/index.mjs, o.modules): POST /app-api/check. index.mjs has already
 * checked the origin, the session (auth.requireSession), the JSON content type, the 8 KB body and the field list.
 *   createMiniAppApi({ ..., modules: { check: createCheckModule({ walletsFor, log }) } })
 */
export function createCheckModule(o = {}) {
  const core = checkCore(o);
  async function route({ method, path, session, body }) {
    try {
      if (path !== '') return core.fail(404, 'not_found', 'Not found.');
      if (method !== 'POST') return core.fail(405, 'method', 'Method not allowed.', { allow: 'POST' });
      return core.gate(session, null) || await core.answer(session, body);
    } catch (e) {
      (o.log || (() => {}))(`check failed: ${String(e?.message).slice(0, 160)}`);
      return core.fail(500, 'internal', 'Something went wrong. Please try again.');
    }
  }
  return { route, fields: { '': [...CHECK_FIELDS] }, engine: core.engine };
}

/** The standalone route (dev pages and the screen's browser smoke; production uses createCheckModule through index.mjs): the same check behind its own origin, session and body checks. */
export function createCheckRoute(o = {}) {
  const core = checkCore(o);
  const send = (res, r) => { res.writeHead(r.status, { ...JSON_HEADERS, ...r.headers }); res.end(JSON.stringify(r.body)); };
  function readBody(req) {
    return new Promise((resolve, reject) => {
      if (Number(req.headers['content-length'] || 0) > CHECK_LIMITS.maxBody) { req.resume(); reject(Object.assign(new Error('Request too large.'), { status: 413, code: 'too_large' })); return; }
      const chunks = []; let n = 0; let done = false;
      req.on('data', (c) => { n += c.length; if (n > CHECK_LIMITS.maxBody) { if (!done) { done = true; reject(Object.assign(new Error('Request too large.'), { status: 413, code: 'too_large' })); } req.destroy(); } else chunks.push(c); });
      req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
      req.on('error', (e) => { if (!done) { done = true; reject(e); } });
    });
  }
  async function handle(req, res, env = {}) {
    const allowedOrigin = env.allowedOrigin ?? o.allowedOrigin, clientIp = env.clientIp ?? o.clientIp;
    try {
      if (req.method !== 'POST') return send(res, core.fail(405, 'method', 'Method not allowed.', { allow: 'POST' }));
      const origin = req.headers.origin || '';
      if (origin && allowedOrigin && !allowedOrigin(origin)) return send(res, core.fail(403, 'origin', 'Origin not allowed.'));
      if (!o.requireSession) return send(res, core.fail(503, 'auth_off', 'Sign-in is not available right now.'));
      let session;
      try { session = o.requireSession(req); } catch (e) { return send(res, core.fail(e?.status || 401, e?.code || 'no_session', e?.message || 'Please sign in again.')); }
      const ip = clientIp ? clientIp(req) : (req.socket?.remoteAddress || '0.0.0.0');
      const stop = core.gate(session, rateKey(ip) ?? 'unknown');
      if (stop) return send(res, stop);
      if (!/^(application\/json|text\/plain)\b/i.test(String(req.headers['content-type'] || ''))) return send(res, core.fail(415, 'bad_content_type', 'Send JSON.'));
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e?.status ? core.fail(e.status, e.code, e.message) : core.fail(400, 'bad_json', 'Invalid JSON.')); }
      return send(res, await core.answer(session, body));
    } catch (e) {
      (o.log || (() => {}))(`check failed: ${String(e?.message).slice(0, 160)}`);
      if (!res.headersSent) send(res, core.fail(500, 'internal', 'Something went wrong. Please try again.'));
    }
  }
  return { handle, engine: core.engine, path: CHECK_PATH };
}
