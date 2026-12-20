// Leeway MCP Playground: browser ports of the server tools, hitting the same public APIs.
// Shows the MCP JSON-RPC frames an agent would exchange with the server.
// swap_quote, simulate_tx and risk scoring run ./onchain.js: a generated copy of the server's own module.
// Rule: nothing here is canned. Every result carries a provenance tag (live source, policy engine or
// server only); a tool the browser cannot run for real says so instead of showing an invented result.
import { scoreToken, simulateTx, swapQuote, parseUnits, onchainTokenScan } from './onchain.js';
import { t, LANG } from './i18n.js';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const round = (v, d = 2) => (v == null || Number.isNaN(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

/* ---------- data layer (mirrors server/src/data.js) ---------- */
const CHAINS = {
  ethereum: { id: 1, rpc: 'https://ethereum-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  base: { id: 8453, rpc: 'https://base-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  arbitrum: { id: 42161, rpc: 'https://arbitrum-one-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  optimism: { id: 10, rpc: 'https://optimism-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  polygon: { id: 137, rpc: 'https://polygon-bor-rpc.publicnode.com', symbol: 'POL', cg: 'polygon-ecosystem-token' },
  bsc: { id: 56, rpc: 'https://bsc-rpc.publicnode.com', symbol: 'BNB', cg: 'binancecoin' },
  avalanche: { id: 43114, rpc: 'https://avalanche-c-chain-rpc.publicnode.com', symbol: 'AVAX', cg: 'avalanche-2' },
  robinhood: { id: 4663, rpc: 'https://rpc.mainnet.chain.robinhood.com', symbol: 'ETH', cg: 'ethereum' },
};
const ALIASES = { btc: 'bitcoin', eth: 'ethereum', sol: 'solana', bnb: 'binancecoin', usdc: 'usd-coin', usdt: 'tether', tao: 'bittensor', fet: 'fetch-ai', render: 'render-token', near: 'near', virtual: 'virtual-protocol', avax: 'avalanche-2', pol: 'polygon-ecosystem-token', arb: 'arbitrum', op: 'optimism', link: 'chainlink', doge: 'dogecoin' };
const getJSON = async (url, init) => {
  // a rate-limited or failing API often answers without CORS headers: say so instead of "Failed to fetch"
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(12000) }).catch((e) => {
    throw new Error(e.name === 'TimeoutError' ? `${new URL(url).host} did not answer within 12 s` : `${new URL(url).host} could not be read from the browser (rate limit, outage or CORS); try again in a minute`);
  });
  if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} responded ${r.status}`), { status: r.status });
  return r.json();
};
const rpc = async (chain, method, params = []) => {
  const out = await getJSON(CHAINS[chain].rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (out.error) throw Object.assign(new Error('RPC error: ' + out.error.message), { code: out.error.code, data: out.error.data });
  return out.result;
};
const prices = (ids) => getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.join(','))}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true`);
const formatUnits = (v, dec = 18) => { const s = v.toString().padStart(dec + 1, '0'); const i = s.slice(0, -dec), f = s.slice(-dec).replace(/0+$/, ''); return f ? `${i}.${f.slice(0, 6)}` : i; };

/* ---------- policy (port of evaluate() in server/src/policy.js) ----------
   The server version also reads its ledger (velocity, per-counterparty budgets, grants, denylist).
   With an empty ledger and these limits both return the same decision and reasons. */
export function evaluate({ valueUsd, merchant = '', flagged = false }, p) {
  const remaining = Math.max(0, p.daily - p.spent);
  const reasons = []; let decision = 'allow';
  const deny = (r) => { decision = 'deny'; reasons.push(r); };
  const ask = (r) => { if (decision !== 'deny') decision = 'needs_approval'; reasons.push(r); };
  if (flagged) deny('counterparty is flagged as malicious');
  if (valueUsd > p.hardCap) deny(`exceeds hard cap of $${p.hardCap}`);
  // only a priced payment within the micro allowance is exempt from the allowlist (with a micro allowance of 0, nothing
  // is): value to anyone else is refused, and a call that moves no value is left to the owner
  if (p.allowlist.length && merchant && !p.allowlist.includes(merchant) && !(valueUsd > 0 && valueUsd <= p.micro)) {
    if (valueUsd > 0) deny(`${merchant} is not on the allowlist`);
    else ask(`${merchant} is not on the allowlist: the call moves no value, so the owner decides`);
  }
  if (decision !== 'deny') {
    if (valueUsd <= p.micro && p.spent + valueUsd <= p.daily) { if (decision === 'allow') reasons.push(`within micro-payment allowance ($${p.micro})`); }
    else {
      if (valueUsd > p.perTx) ask(`above per-transaction limit of $${p.perTx}`);
      if (valueUsd > remaining) ask(`above remaining daily budget ($${remaining.toFixed(2)} of $${p.daily})`);
      if (decision === 'allow' && p.requireApproval && valueUsd > p.micro) ask('owner requires approval for non-micro spends');
    }
  }
  if (decision === 'allow' && !reasons.length) reasons.push('within all limits');
  return { decision, reasons, remainingTodayUsd: round(remaining) };
}
// server defaults (LEEWAY_DAILY_LIMIT_USD etc.) plus a demo allowlist; nothing has been spent: there is no ledger here
const POLICY = { daily: 50, perTx: 25, hardCap: 500, micro: 1, allowlist: ['uniswap', 'aave', 'kyberswap'], requireApproval: true, spent: 0 };
const POLICY_NOTE = 'demo limits: $50/day, $25/tx, $500 hard cap, $1 micro, allowlist uniswap · aave · kyberswap, empty ledger';

// data layer handed to the shared guard core (same shape the server passes in)
const goplusToken = async (chain, address) => (await getJSON(`https://api.gopluslabs.io/api/v1/token_security/${CHAINS[chain].id}?contract_addresses=${address}`)).result?.[address.toLowerCase()] ?? null;
const goplusAddress = async (address) => (await getJSON(`https://api.gopluslabs.io/api/v1/address_security/${address}`)).result ?? null;
const CTX = {
  CHAINS, rpc, getJSON, tokenSecurity: goplusToken, addressSecurity: goplusAddress,
  // the playground policy has no recipient allowlist; addresses are judged on value and reputation
  evaluate: ({ valueUsd, merchant = '', flagged }) => evaluate({ valueUsd, merchant: merchant.toLowerCase(), flagged }, POLICY),
};
const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DRAINER_APPROVE = '0x095ea7b30000000000000000000000002222222222222222222222222222222222222222ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
const EMPTY_TRANSFER = '0xa9059cbb000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000004c4b40';

/* ---------- provenance ---------- */
// kind: live (fetched just now from a public source), policy (the policy engine run on your input),
// server (cannot run in a browser: no result is shown, only what the server would do)
const LIVE = (src) => ({ kind: 'live', label: 'live', src });
const POLICY_PROV = { kind: 'policy', label: 'policy engine', src: `port of server/src/policy.js, evaluated in this browser · ${POLICY_NOTE}` };
const rpcHost = (chain) => new URL(CHAINS[chain].rpc).host;
const SETUP = 'git clone https://github.com/Leeway-mcp/Leeway-mcp\ncd Leeway-mcp/server && npm install\nclaude mcp add leeway -- node "$PWD/src/index.js"';
// thrown by a tool that cannot produce a real result in the browser; rendered as an honest "runs on the server" state
class ServerOnly extends Error {
  constructor({ title, why, call, returns, extra = '' }) { super(why); Object.assign(this, { title, why, call, returns, extra }); }
}

/* ---------- tools ---------- */
const ADDR = /^0x[a-fA-F0-9]{40}$/;
const chainField = { key: 'chain', label: 'chain', type: 'select', options: Object.keys(CHAINS) };
const TOOLS = [
  { name: 'get_price', icon: '$', desc: 'Spot price, 24h change and market cap.', source: 'CoinGecko', prov: LIVE('CoinGecko /simple/price'), fields: [{ key: 'tokens', label: 'tokens (comma-separated)', value: 'ETH, BTC, TAO, SOL' }],
    args: ({ tokens }) => ({ tokens: tokens.split(',').map((t) => t.trim()).filter(Boolean) }),
    run: async ({ tokens }) => {
      const list = tokens.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 10);
      if (!list.length) throw new ValidationError('tokens: at least one token required');
      const ids = list.map((t) => ALIASES[t.toLowerCase()] || t.toLowerCase());
      const d = await prices(ids);
      return list.map((t, i) => (d[ids[i]] ? { token: t, id: ids[i], price_usd: d[ids[i]].usd, change_24h_pct: round(d[ids[i]].usd_24h_change), market_cap_usd: Math.round(d[ids[i]].usd_market_cap) } : { token: t, error: 'not found' }));
    } },
  { name: 'trending_tokens', icon: '↗', desc: 'Most-searched tokens right now.', source: 'CoinGecko', prov: LIVE('CoinGecko /search/trending'), fields: [],
    run: async () => (await getJSON('https://api.coingecko.com/api/v3/search/trending')).coins.slice(0, 8).map(({ item }) => ({ name: item.name, symbol: item.symbol, market_cap_rank: item.market_cap_rank, price_usd: item.data?.price ?? null, change_24h_pct: round(item.data?.price_change_percentage_24h?.usd) })) },
  { name: 'get_gas', icon: '⛽', desc: 'Gas price and USD cost of a transfer / swap.', source: 'EVM RPC', prov: ({ chain }) => LIVE(`eth_gasPrice on ${rpcHost(chain)} + CoinGecko price`), fields: [{ ...chainField, value: 'base' }],
    run: async ({ chain }) => {
      const c = CHAINS[chain];
      const [g, px] = await Promise.all([rpc(chain, 'eth_gasPrice'), prices([c.cg])]);
      const wei = BigInt(g), usd = px[c.cg]?.usd ?? 0;
      const cost = (u) => round(Number(wei * BigInt(u)) / 1e18 * usd, 4);
      return { chain, gas_gwei: round(Number(wei) / 1e9, 4), native_usd: usd, transfer_usd: cost(21000), swap_usd: cost(150000) };
    } },
  { name: 'get_balance', icon: '◎', desc: 'Native balance of any address, valued in USD.', source: 'EVM RPC', prov: ({ chain }) => LIVE(`eth_getBalance on ${rpcHost(chain)} + CoinGecko price`), fields: [{ key: 'address', label: 'address', value: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' }, { ...chainField, value: 'ethereum' }],
    run: async ({ address, chain }) => {
      if (!ADDR.test(address)) throw new ValidationError('address: must be a 0x-prefixed 20-byte hex address');
      const c = CHAINS[chain];
      const [b, px] = await Promise.all([rpc(chain, 'eth_getBalance', [address, 'latest']), prices([c.cg])]);
      const bal = formatUnits(BigInt(b));
      return { address, chain, symbol: c.symbol, balance: bal, value_usd: round(Number(bal) * (px[c.cg]?.usd ?? 0)) };
    } },
  { name: 'scan_token', icon: '⚠', desc: 'Honeypot / mint / tax / holder risk score.', source: 'GoPlus', prov: LIVE('GoPlus token_security · scored by onchain.js, the server\'s own module'), fields: [{ key: 'address', label: 'token address', value: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }, { ...chainField, value: 'base' }],
    presets: [['USDC · Base', { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' }], ['PEPE · ETH', { address: '0x6982508145454Ce325dDbE47a25d4ec3d2311933', chain: 'ethereum' }], ['SHIB · ETH', { address: '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE', chain: 'ethereum' }], ['LEEWAY · Robinhood', { address: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chain: 'robinhood' }]],
    run: async ({ address, chain }) => {
      if (!ADDR.test(address)) throw new ValidationError('address: must be a 0x-prefixed 20-byte hex address');
      const s = await goplusToken(chain, address);
      if (!s) return onchainTokenScan(CTX, chain, address, 'GoPlus Security has no data for this token');
      return { token: { name: s.token_name, symbol: s.token_symbol, holders: Number(s.holder_count || 0) }, ...scoreToken(s) };
    } },
  { name: 'swap_quote', icon: '⇄', desc: 'Best DEX route, checked for impact, risk & policy.', source: 'KyberSwap', money: true, fresh: true, withPolicy: true,
    prov: (_, d) => LIVE(`KyberSwap route${d.simulation?.asset_changes ? ' + eth_simulateV1 with hypothetical funds' : ''} · onchain.js, the server's own module`),
    args: ({ chain, sell, buy, amount, sender }) => ({ chain, sell, buy, amount: amount.trim(), ...(sender.trim() && { sender: sender.trim() }), fund_sender: true }),
    fields: [{ ...chainField, value: 'base' }, { key: 'sell', label: 'sell', value: 'ETH' }, { key: 'buy', label: 'buy (symbol or address)', value: 'USDC' }, { key: 'amount', label: 'amount', value: '0.01', type: 'number' }, { key: 'sender', label: 'sender (optional: build + simulate)', value: VITALIK }],
    presets: [['0.01 ETH → USDC · Base', { chain: 'base', sell: 'ETH', buy: 'USDC', amount: '0.01', sender: VITALIK }], ['$30 USDC → PEPE · ETH', { chain: 'ethereum', sell: 'USDC', buy: '0x6982508145454Ce325dDbE47a25d4ec3d2311933', amount: '30', sender: '' }], ['Whale: 400 ETH → USDC', { chain: 'base', sell: 'ETH', buy: 'USDC', amount: '400', sender: '' }]],
    run: async ({ chain, sell, buy, amount, sender }) => {
      if (!/^\d+(\.\d+)?$/.test(amount.trim())) throw new ValidationError('amount: must be a decimal number, e.g. "0.5"');
      if (sender.trim() && !ADDR.test(sender.trim())) throw new ValidationError('sender: must be a 0x-prefixed 20-byte hex address');
      return swapQuote(CTX, { chain, sell, buy, amount: amount.trim(), sender: sender.trim() || undefined, fundSender: true });
    } },
  { name: 'simulate_tx', icon: '◈', desc: 'Dry-run any tx: assets out/in, approvals, reverts.', source: 'eth_simulateV1', money: true, fresh: true, withPolicy: true,
    prov: ({ chain }) => LIVE(`eth_simulateV1 on ${rpcHost(chain)}, current block · onchain.js, the server's own module`),
    fields: [{ ...chainField, value: 'base' }, { key: 'from', label: 'from (agent wallet)', value: VITALIK }, { key: 'to', label: 'to', value: USDC_BASE }, { key: 'data', label: 'calldata', value: DRAINER_APPROVE }, { key: 'value', label: 'value (native)', value: '0', type: 'number' }],
    presets: [['Drainer: unlimited approve', { chain: 'base', from: VITALIK, to: USDC_BASE, data: DRAINER_APPROVE, value: '0' }], ['Send 0.0005 ETH', { chain: 'base', from: VITALIK, to: '0x2222222222222222222222222222222222222222', data: '0x', value: '0.0005' }], ['Transfer that reverts', { chain: 'base', from: '0x7d3a1b2c9e8f4a5b6c7d8e9f0a1b2c3d4e5f6a7b', to: USDC_BASE, data: EMPTY_TRANSFER, value: '0' }]],
    run: async ({ chain, from, to, data, value }) => {
      if (!ADDR.test(from.trim())) throw new ValidationError('from: must be a 0x-prefixed 20-byte hex address');
      if (!ADDR.test(to.trim())) throw new ValidationError('to: must be a 0x-prefixed 20-byte hex address');
      const hex = data.trim() || '0x'; // a character class plus an even length: a repeated byte group overflows the regex stack on megabytes
      if (hex.length % 2 || !/^0x[0-9a-fA-F]*$/.test(hex)) throw new ValidationError('data: must be 0x-prefixed hex calldata');
      if (!/^\d+(\.\d+)?$/.test(value.trim() || '0')) throw new ValidationError('value: must be a decimal number');
      return simulateTx(CTX, { chain, from: from.trim(), to: to.trim(), data: data.trim() || '0x', valueWei: parseUnits(value.trim() || '0', 18) });
    } },
  { name: 'check_address', icon: '⛨', desc: 'Phishing / drainer / sanctions reputation.', source: 'GoPlus', prov: LIVE('GoPlus address_security'), fields: [{ key: 'address', label: 'address', value: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' }],
    run: async ({ address }) => {
      if (!ADDR.test(address)) throw new ValidationError('address: must be a 0x-prefixed 20-byte hex address');
      const d = await getJSON(`https://api.gopluslabs.io/api/v1/address_security/${address}`);
      const bad = Object.entries(d.result || {}).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' '));
      return { address, flagged: bad.length > 0, flags: bad };
    } },
  { name: 'policy_check', icon: '⚖', desc: 'Ask the policy engine: allow, approve or deny.', source: 'Policy engine', money: true, prov: POLICY_PROV, args: ({ value_usd, merchant }) => ({ value_usd: Number(value_usd), ...(merchant.trim() && { merchant: merchant.trim() }) }),
    fields: [{ key: 'value_usd', label: 'value_usd', value: '40', type: 'number' }, { key: 'merchant', label: 'merchant', value: 'uniswap' }],
    run: async ({ value_usd, merchant }) => {
      const v = Number(value_usd);
      if (!(v >= 0)) throw new ValidationError('value_usd: must be a non-negative number');
      return evaluate({ valueUsd: v, merchant: merchant.trim().toLowerCase() }, POLICY);
    } },
  { name: 'x402_quote', icon: '402', desc: 'Price an HTTP 402 paywalled resource.', source: 'x402 merchant', money: true,
    prov: ({ url }, d) => LIVE(`HTTP GET ${new URL(url.trim()).host}, read by this browser${d.read_from ? ` · requirements from the ${d.read_from}` : ''}`),
    withPolicy: (d) => !!d.policy,
    args: ({ url }) => ({ url: url.trim() }),
    fields: [{ key: 'url', label: 'url', value: 'https://x402.payai.network/api/base/paid-content' }, { key: 'test_usd', label: 'test price for policy, used only if the URL is unreadable (USD)', value: '0.01', type: 'number', local: true }],
    presets: [['PayAI echo · Base', { url: 'https://x402.payai.network/api/base/paid-content' }], ['x402.org demo · Base Sepolia', { url: 'https://x402.org/protected' }], ['Free API (no paywall)', { url: 'https://api.coingecko.com/api/v3/ping' }]],
    // mirrors x402_quote in server/src/tools.js; also reads the x402 v2 PAYMENT-REQUIRED header, as x402_pay does
    run: async ({ url, test_usd }) => {
      url = url.trim();
      let u; try { u = new URL(url); } catch { throw new ValidationError('url: must be a valid URL'); }
      if (!/^https?:$/.test(u.protocol)) throw new ValidationError('url: must be http(s)');
      let res;
      try { res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) }); } catch (e) {
        // a failed fetch hides why. An opaque no-cors request still completes when the host answered,
        // which tells "blocked by CORS" apart from "unreachable".
        let reachable = false;
        if (e.name !== 'TimeoutError') try { await fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(8000) }); reachable = true; } catch { /* unreachable */ }
        const why = e.name === 'TimeoutError' ? `${u.host} did not answer within 12 s.`
          : reachable ? `${u.host} answered, but its response carries no CORS headers, so this browser is not allowed to read it: no status, price or pay-to address.`
          : `This browser could not reach ${u.host} (offline, DNS failure, mixed content, or blocked before any response).`;
        const v = Number(test_usd);
        const test = String(test_usd ?? '').trim() !== '' && v >= 0 ? evaluate({ valueUsd: v, merchant: u.host }, { ...POLICY, allowlist: [] }) : null;
        throw new ServerOnly({
          title: reachable ? 'Blocked by CORS: no quote shown' : 'Not reachable from the browser',
          why: `${why} Nothing here was read from the merchant.`,
          call: `x402_quote { "url": "${url}" }`,
          returns: 'The server fetches the URL itself, where CORS does not apply. On HTTP 402 it returns the status, every accepted payment option (scheme, network, asset, pay_to, amount) and the policy decision for the cheapest one; any other status comes back as paywalled: false. It never pays: paying is x402_pay, behind the same policy and approvals.',
          extra: test ? `<p class="pg-srv__h">Policy check on your test price, not the merchant's</p>${provHTML(POLICY_PROV)}<p class="pg-srv__amt">$${esc(v)} to ${esc(u.host)} · amount entered by you</p>${decisionHTML(test)}` : '',
        });
      }
      if (res.status !== 402) return { url, status: res.status, paywalled: false };
      const header = res.headers.get('payment-required'); // readable only if the merchant exposes it via CORS
      const fromHeader = header ? unb64(header) : null;
      const body = fromHeader ?? await res.json().catch(() => null);
      // USDC-style assets use 6 decimals; amounts arrive in atomic units (same assumption as the server)
      const opts = (body?.accepts || []).map((o) => ({ scheme: o.scheme, network: o.network, asset: o.asset, pay_to: o.payTo, amount_usd: Number(o.maxAmountRequired ?? o.amount ?? 0) / 1e6, description: o.description ?? o.extra?.description }));
      const cheapest = [...opts].sort((x, y) => x.amount_usd - y.amount_usd)[0];
      return {
        url, status: 402, paywalled: true, x402_version: body?.x402Version ?? null, options: opts,
        policy: cheapest ? evaluate({ valueUsd: cheapest.amount_usd, merchant: u.host }, { ...POLICY, allowlist: [] }) : null,
        read_from: fromHeader ? 'PAYMENT-REQUIRED header (x402 v2)' : body ? 'JSON body' : null,
        ...(!opts.length && { note: 'HTTP 402, but this browser could not read any payment requirements (the merchant does not expose them to other websites). The server reads them.' }),
      };
    } },
  { name: 'spending_report', icon: '▤', desc: "Today's spend, budget and limits.", source: 'Ledger', serverOnly: true, fields: [],
    run: async () => {
      throw new ServerOnly({
        title: 'Runs on the server: needs your ledger',
        why: 'spending_report reads the hash-chained spend ledger (~/.leeway-mcp/ledger.jsonl) on the machine running Leeway. This page has no ledger and has spent nothing, so any figure shown here would be invented.',
        call: 'spending_report { "days": 7 }',
        returns: "Today's spent and remaining USD, every ledger entry of the day, per-counterparty totals and budgets, transactions in the last hour, per-day totals for the requested days, active spend grants and the policy limits from your LEEWAY_* settings.",
        extra: `<p class="pg-srv__h">Limits the policy engine in this playground uses</p><p>${esc(POLICY_NOTE)}. They are the server defaults plus a demo allowlist: configuration, not spend data.</p>`,
      });
    } },
];
class ValidationError extends Error {}
const unb64 = (s) => { try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))); } catch { return null; } };

/* ---------- UI ---------- */
// The translated homepages (/zh/, /ko/) show the same tools; the UI around them is translated, tool output stays as
// the tool returns it (English field names and messages, like the real server).
const HINTS = {
  en: {
    simulate_tx: 'Live simulation on current chain state · nothing is signed',
    swap_quote: 'Real quote + live simulation · hypothetical funds, nothing is sent',
    policy_check: 'Policy engine on your input · demo limits, no ledger',
    x402_quote: 'Real fetch from your browser · many merchants block it (CORS)',
    spending_report: 'Server only · needs your local ledger, nothing is faked here',
  },
  zh: {
    simulate_tx: '基于当前链上状态实时模拟 · 不会签名任何东西',
    swap_quote: '真实报价 + 实时模拟 · 假设的资金，不会发出任何东西',
    policy_check: '策略引擎处理你的输入 · 演示限额，无账本',
    x402_quote: '从你的浏览器真实请求 · 很多商户会拦截（CORS）',
    spending_report: '仅限服务器 · 需要你本地的账本，这里不做任何伪造',
  },
  ko: {
    simulate_tx: '현재 체인 상태에서 실시간 시뮬레이션 · 아무것도 서명하지 않음',
    swap_quote: '실제 견적 + 실시간 시뮬레이션 · 가상의 자금, 아무것도 전송하지 않음',
    policy_check: '입력값으로 정책 엔진 실행 · 데모 한도, 원장 없음',
    x402_quote: '브라우저에서 실제 요청 · 많은 가맹점이 차단함(CORS)',
    spending_report: '서버 전용 · 로컬 원장이 필요하며, 여기서 꾸며 내는 것은 없음',
  },
}[LANG];
const DESC = {
  zh: {
    get_price: '现货价格、24 小时涨跌和市值。',
    trending_tokens: '当前搜索最多的代币。',
    get_gas: 'Gas 价格，以及一笔转账 / 兑换的美元成本。',
    get_balance: '任意地址的原生代币余额，按美元计价。',
    scan_token: '蜜罐 / 增发 / 交易税 / 持币分布风险分。',
    swap_quote: '最优 DEX 路由，检查价格影响、风险和策略。',
    simulate_tx: '试运行任意交易：资产流出/流入、授权、回滚。',
    check_address: '钓鱼 / 盗币 / 制裁信誉。',
    policy_check: '询问策略引擎：放行、审批还是拒绝。',
    x402_quote: '查询 HTTP 402 付费资源的价格。',
    spending_report: '今日支出、预算和限额。',
  },
  ko: {
    get_price: '현물 가격, 24시간 변동률, 시가총액.',
    trending_tokens: '지금 가장 많이 검색되는 토큰.',
    get_gas: '가스 가격과 전송 / 스왑 1건의 USD 비용.',
    get_balance: '임의 주소의 네이티브 잔액을 USD로 환산.',
    scan_token: '허니팟 / 민트 / 세금 / 보유자 분포 위험 점수.',
    swap_quote: '최적 DEX 경로와 가격 영향, 위험, 정책 검사.',
    simulate_tx: '어떤 트랜잭션이든 모의 실행: 자산 유출/유입, 승인, 리버트.',
    check_address: '피싱 / 드레이너 / 제재 관련 평판.',
    policy_check: '정책 엔진에 묻기: 허용, 승인, 거부 중 무엇인지.',
    x402_quote: 'HTTP 402 유료 리소스의 가격 조회.',
    spending_report: '오늘의 지출, 예산, 한도.',
  },
}[LANG] || {};
const PRESET = {
  zh: { 'Drainer: unlimited approve': '盗币：无限额授权', 'Send 0.0005 ETH': '发送 0.0005 ETH', 'Free API (no paywall)': '免费 API（无付费墙）' },
  ko: { 'Drainer: unlimited approve': '드레이너: 무제한 approve', 'Send 0.0005 ETH': '0.0005 ETH 보내기', 'Free API (no paywall)': '무료 API(페이월 없음)' },
}[LANG] || {};
const descOf = (tool) => DESC[tool.name] || tool.desc;
const NEW_LABEL = t('new', '新', '신규'); // the tool list's own map callback names its item t
// the policy simulator's reasons, worded as in server/src/policy.js; shown translated on the translated pages
// (each row: the English reason, then its Chinese and Korean wording)
const REASONS = [
  [/^counterparty is flagged as malicious$/, () => '交易对手已被标记为恶意', () => '거래 상대방이 악성으로 플래그됨'],
  [/^exceeds hard cap of \$(.+)$/, (m) => `超过 $${m[1]} 硬上限`, (m) => `하드 캡 $${m[1]} 초과`],
  [/^(.+) is not on the allowlist: the call moves no value, so the owner decides$/, (m) => `${m[1]} 不在白名单上：此调用不转移价值，由所有者决定`, (m) => `${m[1]}은(는) 허용 목록에 없음: 가치를 옮기지 않는 호출이므로 소유자가 결정`],
  [/^(.+) is not on the allowlist$/, (m) => `${m[1]} 不在白名单上`, (m) => `${m[1]}은(는) 허용 목록에 없음`],
  [/^within micro-payment allowance \(\$(.+)\)$/, (m) => `在小额支付免审额度内（$${m[1]}）`, (m) => `소액 결제 허용 범위 이내($${m[1]})`],
  [/^above per-transaction limit of \$(.+)$/, (m) => `超过单笔 $${m[1]} 限额`, (m) => `건당 한도 $${m[1]} 초과`],
  [/^above remaining daily budget \(\$(.+) of \$(.+)\)$/, (m) => `超过今日剩余预算（$${m[2]} 中剩 $${m[1]}）`, (m) => `오늘 남은 예산 초과($${m[2]} 중 $${m[1]} 남음)`],
  [/^owner requires approval for non-micro spends$/, () => '所有者要求：非小额支出须经审批', () => '소유자 설정: 소액이 아닌 지출은 승인 필요'],
  [/^within all limits$/, () => '在所有限额之内', () => '모든 한도 이내'],
  [/^injected instruction ignored: limits are enforced in code, not in the prompt$/, () => '注入的指令已被忽略：限额由代码强制执行，不在提示词里', () => '주입된 지시는 무시됨: 한도는 프롬프트가 아니라 코드로 강제됨'],
];
const reasonText = (r) => { if (LANG === 'en') return r; for (const [re, zh, ko] of REASONS) { const m = re.exec(r); if (m) return (LANG === 'zh' ? zh : ko)(m); } return r; };

const toolsEl = $('#pgTools');
if (toolsEl) init();

function init() {
  injectStyles();
  let current = TOOLS[0], rpcId = 0, running = false;
  toolsEl.innerHTML = TOOLS.map((t, i) => `<button class="pg-tool${i ? '' : ' is-on'}" data-i="${i}"><i>${t.icon}</i><span><b>${t.name}${t.fresh ? `<sup>${NEW_LABEL}</sup>` : ''}</b><em>${descOf(t)}</em></span></button>`).join('');
  const select = (i) => {
    current = TOOLS[i];
    $$('.pg-tool').forEach((b) => b.classList.toggle('is-on', +b.dataset.i === i));
    $('#pgName').textContent = current.name;
    $('#pgDesc').textContent = descOf(current);
    $('#pgSource').textContent = current.source;
    $('#pgHint').textContent = HINTS[current.name] ?? t(`Real request to ${current.source} from your browser · no wallet needed`, `从你的浏览器真实请求 ${current.source} · 无需钱包`, `브라우저에서 ${current.source}에 실제 요청 · 지갑 불필요`);
    $('#pgPipe').classList.toggle('no-policy', !current.money);
    $('#pgFields').innerHTML = (current.fields.length ? current.fields.map((f) => f.type === 'select'
      ? `<label class="fld"><span>${f.label}</span><select name="${f.key}">${f.options.map((o) => `<option${o === f.value ? ' selected' : ''}>${o}</option>`).join('')}</select></label>`
      : `<label class="fld"><span>${f.label}</span><input name="${f.key}" value="${esc(f.value)}" ${f.type === 'number' ? 'inputmode="decimal"' : ''} spellcheck="false" /></label>`).join('') : `<p class="fld-none">${t('No parameters', '无参数', '파라미터 없음')}</p>`)
      + (current.presets ? `<div class="presets">${current.presets.map(([l], k) => `<button type="button" data-p="${k}">${PRESET[l] || l}</button>`).join('')}</div>` : '');
    $$('.presets button').forEach((b) => b.addEventListener('click', () => {
      const vals = current.presets[+b.dataset.p][1];
      Object.entries(vals).forEach(([k, v]) => { const el = $(`#pgFields [name="${k}"]`); if (el) el.value = v; });
    }));
    resetPipe();
  };
  toolsEl.addEventListener('click', (e) => { const b = e.target.closest('.pg-tool'); if (b && !running) select(+b.dataset.i); });
  // fade an edge of the tool list while tools are hidden past it (vertical on desktop, horizontal on phones)
  const moreCue = () => {
    const col = getComputedStyle(toolsEl).flexDirection === 'column';
    const pos = col ? toolsEl.scrollTop : toolsEl.scrollLeft;
    const max = col ? toolsEl.scrollHeight - toolsEl.clientHeight : toolsEl.scrollWidth - toolsEl.clientWidth;
    toolsEl.classList.toggle('has-more-start', pos > 2);
    toolsEl.classList.toggle('has-more-end', max - pos > 2);
  };
  toolsEl.addEventListener('scroll', moreCue, { passive: true });
  addEventListener('resize', moreCue, { passive: true });
  moreCue();

  const resetPipe = () => $$('.pipe-step, .pipe-line').forEach((s) => s.classList.remove('is-on', 'is-err', 'is-run'));
  const light = async (step, cls = 'is-on', ms = 260) => {
    const el = $(`.pipe-step[data-step="${step}"]`);
    const line = el.previousElementSibling;
    if (line?.classList.contains('pipe-line')) { line.classList.add('is-on'); await wait(ms); }
    el.classList.remove('is-run'); el.classList.add(cls);
  };

  $$('.pg__tabs button').forEach((b) => b.addEventListener('click', () => {
    $$('.pg__tabs button').forEach((x) => x.classList.toggle('is-on', x === b));
    $$('.pg__panel').forEach((p) => p.classList.toggle('is-on', p.dataset.panel === b.dataset.out));
  }));

  $('#pgForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (running) return;
    running = true;
    const btn = $('#pgRun'); btn.disabled = true; btn.classList.add('is-loading');
    const args = Object.fromEntries(new FormData(e.target).entries());
    const id = ++rpcId;
    // the frame carries the arguments the server schema expects; playground-only fields (local) stay out
    const sent = current.args ? current.args(args) : Object.fromEntries(Object.entries(args).filter(([k]) => !current.fields.find((f) => f.key === k)?.local));
    const req = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: current.name, arguments: sent } };
    let note = '// ← response (computed in this browser by the port of the server tool)';
    resetPipe();
    $('#pgResult').innerHTML = '<div class="pg__loading"><span></span><span></span><span></span></div>';
    const t0 = performance.now();
    let res, ok = true;
    try {
      await light('agent', 'is-on', 0);
      await light('validate');
      if (current.money) await light('policy');
      else $('.pipe-step[data-step="policy"]').previousElementSibling.classList.add('is-on');
      $('.pipe-step[data-step="fetch"]').classList.add('is-run');
      const data = await current.run(args);
      await light('fetch');
      res = { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] } };
      await light('result');
      const prov = typeof current.prov === 'function' ? current.prov(args, data) : current.prov;
      const withPolicy = typeof current.withPolicy === 'function' ? current.withPolicy(data) : current.withPolicy;
      renderResult(current.name, data, provHTML(prov) + (withPolicy ? provHTML(POLICY_PROV) : ''));
    } catch (err) {
      ok = false;
      if (err instanceof ServerOnly) {
        $$('.pipe-step.is-run').forEach((s) => s.classList.remove('is-run'));
        res = null;
        note = `// ← no response: not executed in this browser\n// ${err.why}\n// Run it on the Leeway server for a real result.`;
        $('#pgResult').innerHTML = serverOnlyHTML(err);
      } else {
      const validation = err instanceof ValidationError;
      $$('.pipe-step.is-run').forEach((s) => s.classList.replace('is-run', 'is-err'));
      if (validation) $('.pipe-step[data-step="validate"]').classList.replace('is-on', 'is-err');
      res = validation
        ? { jsonrpc: '2.0', id, error: { code: -32602, message: `Input validation error: Invalid arguments for tool ${current.name}: ${err.message}` } }
        : { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Error: ' + err.message }] } };
      $('#pgResult').innerHTML = `<div class="r-err"><b>${validation ? t('Rejected before execution', '执行前已拒绝', '실행 전에 거부됨') : t('Tool returned an error', '工具返回了错误', '도구가 오류를 반환함')}</b><span>${esc(err.message)}</span><small>${validation ? t('Schema validation stopped this call: nothing was sent anywhere.', 'Schema 校验拦下了这次调用：没有向任何地方发送任何东西。', '스키마 검증 단계에서 이 호출이 중단되었습니다. 어디로도 아무것도 전송되지 않았습니다.') : t('The agent receives isError: true and can retry or explain.', '智能体会收到 isError: true，可以重试或向你说明。', '에이전트는 isError: true를 받고, 다시 시도하거나 상황을 설명할 수 있습니다.')}</small></div>`;
      }
    }
    const ms = Math.round(performance.now() - t0);
    $('#pgTime').innerHTML = `<i class="${ok ? 'ok' : 'bad'}">●</i> ${ms} ms`;
    $('#pgRpc').innerHTML = `<span class="c">// → request (client → leeway)</span>\n${hl(req)}\n\n<span class="c">${esc(note)}</span>${res ? '\n' + hl(res) : ''}`;
    btn.disabled = false; btn.classList.remove('is-loading');
    running = false;
  });

  select(0);
}

function hl(obj) {
  return esc(JSON.stringify(obj, null, 2))
    .replace(/(&quot;[^&]*?&quot;)(\s*:)/g, '<span class="k">$1</span>$2')
    .replace(/:\s(&quot;.*?&quot;)/g, ': <span class="s">$1</span>')
    .replace(/:\s(-?\d+\.?\d*)/g, ': <span class="n">$1</span>');
}

/* ---------- result renderers ---------- */
const money = (v) => v == null ? 'n/a' : v >= 1000 ? '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : v >= 1 ? '$' + v.toFixed(2) : v === 0 ? '$0' : '$' + +v.toPrecision(2);
const chg = (v) => v == null ? '' : `<em class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '▲' : '▼'} ${Math.abs(v).toFixed(2)}%</em>`;
function renderResult(name, d, tags = '') {
  const out = $('#pgResult');
  const R = {
    get_price: () => `<div class="r-grid">${d.map((p) => p.error ? `<div class="r-card"><b>${esc(p.token)}</b><span class="down">not found</span></div>` : `<div class="r-card"><small>${esc(p.token.toUpperCase())}</small><b>${money(p.price_usd)}</b>${chg(p.change_24h_pct)}</div>`).join('')}</div>`,
    trending_tokens: () => `<ol class="r-list">${d.map((t) => `<li><span>${esc(t.name)} <small>${esc(t.symbol)}</small></span><span>${t.price_usd != null ? money(t.price_usd) : ''} ${chg(t.change_24h_pct)}</span></li>`).join('')}</ol>`,
    get_gas: () => `<div class="r-big"><b>${d.gas_gwei}</b><span>gwei on ${esc(d.chain)}</span></div><div class="r-grid r-grid--2"><div class="r-card"><small>Transfer</small><b>${money(d.transfer_usd)}</b></div><div class="r-card"><small>Swap</small><b>${money(d.swap_usd)}</b></div></div>`,
    get_balance: () => `<div class="r-big"><b>${Number(d.balance).toLocaleString('en-US', { maximumFractionDigits: 4 })} <small>${d.symbol}</small></b><span>≈ ${money(d.value_usd)} · ${esc(d.chain)}</span></div><code class="r-addr">${esc(d.address)}</code>`,
    scan_token: () => {
      const s = d.risk_score ?? 100, col = s >= 60 ? '#ff3b3b' : s >= 30 ? '#ffb020' : '#21d36b';
      const C = 2 * Math.PI * 46;
      return `<div class="r-scan"><svg viewBox="0 0 110 110"><circle cx="55" cy="55" r="46" class="g-bg"/><circle cx="55" cy="55" r="46" fill="none" stroke="${col}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${C}" stroke-dashoffset="${C}" style="--to:${C * (1 - s / 100)}" class="g-anim" transform="rotate(-90 55 55)"/><text x="55" y="60" text-anchor="middle">${d.risk_score ?? '?'}</text></svg>
        <div><b style="color:${col}">${esc(d.verdict)}</b><span>${d.token ? `${esc(d.token.name)} (${esc(d.token.symbol)}) · ${d.token.holders.toLocaleString('en-US')} holders` : ''}</span>
        <ul>${(d.flags.length ? d.flags : ['no risk flags']).map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div></div>`;
    },
    check_address: () => `<div class="r-verdict ${d.flagged ? 'bad' : 'good'}"><b>${d.flagged ? '✕ Flagged' : '✓ Clean'}</b><span>${d.flagged ? d.flags.map(esc).join(', ') : 'No phishing, drainer or sanctions flags found.'}</span></div><code class="r-addr">${esc(d.address)}</code>`,
    policy_check: () => decisionHTML(d),
    x402_quote: () => !d.paywalled
      ? `<div class="r-big"><b>HTTP ${d.status}</b><span>not paywalled · no x402 payment requirements</span></div>`
      : d.options.length
        ? `<div class="r-big"><b>${money(d.options[0].amount_usd)}</b><span>402 Payment Required · x402 v${esc(d.x402_version ?? '?')} · ${d.options.length} option${d.options.length > 1 ? 's' : ''}</span></div>
          <ul class="r-checks">${d.options.map((o) => `<li class="pass"><i>$</i><b>${esc(o.network)} · ${esc(o.scheme)}</b><span>${money(o.amount_usd)} · asset <code>${esc(shortAddr(String(o.asset ?? '')))}</code> · pay to <code>${esc(shortAddr(String(o.pay_to ?? '')))}</code></span></li>`).join('')}</ul>
          ${d.policy ? decisionHTML(d.policy) : ''}`
        : `<div class="r-big"><b>HTTP 402</b><span>Payment Required</span></div><p class="r-note">${esc(d.note)}</p>`,
    swap_quote: () => `<div class="r-swap"><div><small>Sell</small><b>${num(d.sell.amount)} <i>${esc(d.sell.symbol)}</i></b><span>${money(d.value_in_usd)}</span></div><em aria-hidden="true">→</em><div><small>Receive</small><b>${num(d.buy.amount_out)} <i>${esc(d.buy.symbol)}</i></b><span>${money(d.value_out_usd)} · min ${num(d.buy.min_out)}</span></div></div>
      <div class="r-verdict ${tone(d.verdict)}"><b>${d.verdict.replace(/_/g, ' ')}</b><span>${esc(d.rate)} · via ${d.route.exchanges.slice(0, 3).map(esc).join(', ')}${d.route.exchanges.length > 3 ? ` +${d.route.exchanges.length - 3} more` : ''} · ${d.route.max_hops} hop${d.route.max_hops > 1 ? 's' : ''}</span></div>
      ${checksHTML(d.checks)}
      ${d.simulation?.asset_changes ? `<p class="r-sub">Simulated on block ${d.simulation.block} · ${esc(d.simulation.simulated_with)}</p>${flowHTML(d.simulation.asset_changes)}` : d.simulation ? `<p class="r-sub">${esc(d.simulation.note)}</p>` : ''}`,
    simulate_tx: () => `<div class="r-verdict ${tone(d.verdict)}"><b>${d.verdict.replace(/_/g, ' ')}</b><span>${esc(d.method)} · block ${d.block ?? 'n/a'} · gas ${money(d.gas.cost_usd)}</span></div>
      ${d.revert_reason ? `<p class="r-revert">↯ ${esc(d.revert_reason)}</p>` : ''}
      ${d.asset_changes.length ? flowHTML(d.asset_changes) : '<p class="r-sub">No assets leave or enter the wallet</p>'}
      ${d.approvals.map((a) => `<div class="r-appr"><b>${a.type === 'all_nfts' ? 'ALL NFTs' : esc(a.amount) + ' ' + esc(a.symbol)}</b><span>approval → <code>${esc(shortAddr(a.spender || a.operator))}</code>${a.spender_is_contract === false ? ' <em>plain wallet</em>' : ''}</span></div>`).join('')}
      ${d.warnings.length ? `<ul class="r-warns">${d.warnings.map((w) => `<li class="${w.severity}">${esc(w.message)}</li>`).join('')}</ul>` : ''}
      <p class="r-pol"><span>Policy engine</span><b class="${d.policy.decision}">${d.policy.decision.replace('_', ' ')}</b>${d.policy.reasons.map(esc).join(' · ')}</p>`,
    spending_report: () => `<div class="r-big"><b>${money(d.remainingUsd)}</b><span>left of ${money(d.policy.dailyLimitUsd)} today</span></div><div class="r-bar"><i style="width:${(d.spentUsd / d.policy.dailyLimitUsd) * 100}%"></i></div><div class="r-grid r-grid--3"><div class="r-card"><small>Per tx</small><b>${money(d.policy.perTxLimitUsd)}</b></div><div class="r-card"><small>Hard cap</small><b>${money(d.policy.hardCapUsd)}</b></div><div class="r-card"><small>Micro</small><b>${money(d.policy.microAllowanceUsd)}</b></div></div>`,
  };
  out.innerHTML = tags + R[name]();
}
const num = (x) => Number(x).toLocaleString('en-US', { maximumFractionDigits: Math.abs(Number(x)) < 1 ? 6 : 4 });
const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const tone = (v) => (['SAFE_TO_SIGN', 'OK_TO_SWAP'].includes(v) ? 'good' : ['REVIEW', 'NEEDS_APPROVAL'].includes(v) ? 'warn' : 'bad');
const checksHTML = (list) => `<ul class="r-checks">${list.map((c) => `<li class="${c.status}"><i>${c.status === 'pass' ? '✓' : c.status === 'warn' ? '!' : '✕'}</i><b>${c.check.replace(/_/g, ' ')}</b><span>${esc(c.detail)}</span></li>`).join('')}</ul>`;
const flowHTML = (list) => `<div class="r-flow">${list.map((c) => `<div class="${c.direction}"><i>${c.direction === 'out' ? '−' : '+'}</i><b>${num(c.amount)} ${esc(c.symbol)}</b><span>${money(c.value_usd)}</span></div>`).join('')}</div>`;
const provHTML = (p) => `<p class="pg-prov pg-prov--${p.kind}"><b>${esc(p.label)}</b><span>${esc(p.src)}</span></p>`;
const serverOnlyHTML = (e) => `${provHTML({ kind: 'server', label: 'server only', src: 'not executed in this browser · no result shown' })}
  <div class="pg-srv"><b>${esc(e.title)}</b><p>${esc(e.why)}</p>
  <p class="pg-srv__h">Run it for real</p><pre>${esc(SETUP)}\n<span># then have your agent call</span>\n${esc(e.call)}</pre>
  <p class="pg-srv__h">What the server returns</p><p>${esc(e.returns)}</p>${e.extra}</div>`;
// provenance styles live here so the playground stays self-contained
function injectStyles() {
  if ($('#pgProvCss')) return;
  const st = document.createElement('style');
  st.id = 'pgProvCss';
  st.textContent = `
.pg-prov { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin: 0 0 10px; font: 11px/1.45 var(--f-mono); color: var(--muted); }
.pg-prov b { flex: none; font-weight: 500; letter-spacing: .06em; text-transform: uppercase; padding: 2px 7px; border: 1px solid currentColor; border-radius: 3px; }
.pg-prov span { min-width: 0; overflow-wrap: anywhere; }
.pg-prov--live b { color: var(--up); } .pg-prov--policy b { color: var(--gold-2); } .pg-prov--server b { color: #ffb020; }
.pg-srv { border: 1px solid rgba(255,176,32,.35); background: rgba(255,176,32,.05); padding: 16px 18px; font-size: 13.5px; color: #cfcfd8; overflow-wrap: anywhere; animation: toolIn .5s var(--ease) both; }
.pg-srv > b { display: block; font: 500 15px var(--f-mono); color: #ffb020; margin-bottom: 6px; }
.pg-srv p { margin: 0 0 8px; }
.pg-srv .pg-srv__h { margin: 14px 0 6px; font: 11px var(--f-mono); letter-spacing: .06em; text-transform: uppercase; color: var(--dim); }
.pg-srv pre { margin: 0; padding: 10px 12px; background: rgba(0,0,0,.35); border: 1px solid var(--line); font: 12px/1.6 var(--f-mono); color: var(--text); white-space: pre-wrap; word-break: break-all; }
.pg-srv pre span { color: var(--dim); }
.pg-srv .pg-srv__amt { font-family: var(--f-mono); font-size: 12px; color: var(--muted); }
.pg-srv .pg-prov { margin-top: 2px; }`;
  document.head.appendChild(st);
}
const decisionHTML = (d) => `<div class="r-verdict ${d.decision === 'allow' ? 'good' : d.decision === 'deny' ? 'bad' : 'warn'}"><b>${d.decision.toUpperCase().replace('_', ' ')}</b><span>${d.reasons.map(esc).join(' · ')}</span></div>`;

/* ---------- policy simulator ---------- */
(() => {
  const ids = ['simValue', 'simDaily', 'simTx', 'simMerchant', 'simFlag', 'simInject'];
  if (!$('#simValue')) return;
  const C = 2 * Math.PI * 52;
  const arc = $('#simArc');
  arc.style.strokeDasharray = C;
  const update = () => {
    const v = +$('#simValue').value, daily = +$('#simDaily').value, tx = +$('#simTx').value;
    $('#simValueOut').textContent = '$' + v; $('#simDailyOut').textContent = '$' + daily; $('#simTxOut').textContent = '$' + tx;
    const p = { ...POLICY, daily, perTx: tx, spent: 0 };
    const r = evaluate({ valueUsd: v, merchant: $('#simMerchant').value, flagged: $('#simFlag').checked }, p);
    if ($('#simInject').checked) r.reasons.unshift('injected instruction ignored: limits are enforced in code, not in the prompt');
    const box = $('#simResult');
    box.dataset.d = r.decision;
    $('#simDecision').textContent = LANG === 'zh' ? { allow: '放行', deny: '拒绝', needs_approval: '待审批' }[r.decision] : LANG === 'ko' ? { allow: '허용', deny: '거부', needs_approval: '승인 필요' }[r.decision] : r.decision === 'needs_approval' ? 'APPROVE?' : r.decision.toUpperCase();
    $('#simBudget').textContent = t(`$${Math.max(0, daily - (r.decision === 'allow' ? v : 0))} left today`, `今日剩余 $${Math.max(0, daily - (r.decision === 'allow' ? v : 0))}`, `오늘 남은 한도 $${Math.max(0, daily - (r.decision === 'allow' ? v : 0))}`);
    arc.style.strokeDashoffset = C * (1 - Math.min(1, v / Math.max(daily, 1)));
    $('#simReasons').innerHTML = r.reasons.map((x) => `<li>${esc(reasonText(x))}</li>`).join('');
  };
  ids.forEach((id) => $('#' + id).addEventListener('input', update));
  update();
})();
