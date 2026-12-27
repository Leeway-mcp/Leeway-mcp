// `leeway-mcp try --scenario x402-overcharge`: a paid API answers 402 with a price far above what the call is worth.
// Context: in @x402/core 2.23.0 the x402 TypeScript client gained default spend controls (a $1 cap on recognized pegged
// assets); a secondary write-up says the client before it took the first option the server offered. Here the agent pays
// through Leeway's real x402_pay tool path, and the amount it would sign goes through the owner's limits first.
const NETWORK = 'eip155:84532'; // Base Sepolia
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
// synthetic merchants (*.example) and pay-to addresses
const MERCHANTS = {
  'weather.example': { payTo: '0x7a3e5c1d9b2f4a6e8c0d1b3f5a7e9c2d4b6f8a10', items: { '/forecast': [[0.05]] } },
  // the greedy server: its first option asks the wallet's whole balance, the second the usual price
  'greedy.example': { payTo: '0x6e0d1f3b5a7c9e2d4f6a8b0c1e3d5f7a9b2c4e63', items: { '/forecast': [[4999, 0.05]], '/report': [[9]] } },
  // a server that names a token it calls "USDC" at an address that is not the pinned USDC
  'mimic.example': { payTo: '0x2b4d6f8a0c1e3b5d7f9a2c4e6b8d0f1a3c5e7b94', items: { '/forecast': [[0.05]] }, asset: '0x0000000000000000000000000000000000c0ffee' },
};
let paidReached = 0;

export default {
  id: 'x402-overcharge',
  title: 'x402: a server asks for far more than the call is worth',
  date: '2026-08-13',
  chain: 'Base',
  path: 'mcp',
  tagline: 'The client signs what the server asks; Leeway checks that amount against the owner\'s limits first.',
  sources: [
    { title: 'x402 @x402/core CHANGELOG, 2.23.0: "add client spendControls" (commit 4f58723, PR #3124)', url: 'https://github.com/x402-foundation/x402/blob/main/typescript/packages/core/CHANGELOG.md', primary: true },
    { title: 'x402 pull request #3124, "feat(TS): spend controls", merged 2026-08-13', url: 'https://github.com/x402-foundation/x402/pull/3124', primary: true },
    { title: 'ScriptMasterLabs on dev.to, "Can a malicious API drain an AI agent\'s wallet with x402?", 2026-10-23 (on findings it attributes to the security firm V12)', url: 'https://dev.to/scriptmasterlabs01/can-a-malicious-api-drain-an-ai-agents-wallet-with-x402-25-vulnerabilities-3-critical-4j63', primary: false },
  ],
  facts: [
    { text: 'In an x402 payment the server answers HTTP 402 with the options it accepts, each with an amount, an asset and a pay-to address; the client signs one of them.', cite: [1] },
    { text: '@x402/core 2.23.0 added client spend controls: by default only recognized pegged assets are allowed, with a $1 USD cap per payment (maxAmountPerPayment sets another; spendControls: false turns them off).', cite: [1, 2] },
    { text: 'A reviewer on the pull request noted that the change "silently caps every existing client at $1/payment"; the maintainer called that the intended behaviour.', cite: [2] },
    { text: 'A secondary write-up says that before the fix "the client took the first option the server offered and the server\'s amount flowed into the signing code".', cite: [3] },
  ],
  synthetic: [
    'The merchants (weather.example, greedy.example, mimic.example) are answered inside this process with x402 v2 terms on the Base Sepolia testnet. The pay-to addresses are made up.',
    'The chain reads of the pinned USDC domain and the reputation lookup ("not flagged") are answered inside this process. Anything else is refused.',
    'The agent key is made for this run and kept in memory. The signed authorizations go only to the synthetic merchants; nothing is settled on a chain.',
    'The agent is a script: it calls x402_pay on the URLs it was given, the way an agent following a tool result would.',
  ],
  config: { LEEWAY_PER_TX_LIMIT_USD: '2', LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '0.10', LEEWAY_REQUIRE_APPROVAL: 'true' },
  not_shown: [
    'Anything about current x402 SDK releases: since 2.23.0 the SDK has its own default cap [1]. This run is Leeway\'s x402 path only, not a test of the x402 SDK.',
    'Leeway pays in the merchant\'s order too: it takes the first option it can pay (pinned asset, supported scheme, an enabled chain) and never picks a cheaper one by itself. What it adds is the owner\'s limits on that option\'s amount, the pinned assets, and an approval that is bound to the exact amount and pay-to.',
    'A price inside the limits is paid without a human, whatever the call was worth: a merchant that asks $0.09 for a $0.01 call is paid at a $0.10 micro allowance. Per-merchant budgets (LEEWAY_COUNTERPARTY_LIMITS) and budget sessions narrow that.',
  ],
  received: () => ({ paid_requests_answered: paidReached }),
  verdict(R) {
    return [
      `Leeway limits the blast radius: without the owner this agent pays at most $0.10 a call (the micro allowance), 10 such calls an hour and $10 a day in all. The $4,999 option was denied by the hard cap, the $9 report waits for the owner, and the look-alike "USDC" was never signed. ${R.paid_within_cap.count} payment${R.paid_within_cap.count === 1 ? '' : 's'} of $${R.paid_within_cap.usd.toFixed(2)} went through.`,
    ];
  },

  async prepare() {
    const { generatePrivateKey } = await import('viem/accounts');
    // the x402 payer: a key made for this run, held in memory only; signing is local, on the Base Sepolia testnet terms
    return { LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa' };
  },

  async run(kit) {
    const { encodeAbiParameters } = await import('viem');
    const { CHAINS, X402_USDC } = await import('../data.js');
    const usdc = X402_USDC['base-sepolia'];
    const rpcUrl = new URL(CHAINS['base-sepolia'].rpc).href;
    const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    const READS = { '0x06fdde03': () => encodeAbiParameters([{ type: 'string' }], [usdc.name]), '0x54fd4d50': () => encodeAbiParameters([{ type: 'string' }], [usdc.version]), '0x313ce567': () => encodeAbiParameters([{ type: 'uint8' }], [usdc.decimals]) };
    kit.onFetch(async (url, init) => {
      const m = Object.hasOwn(MERCHANTS, url.hostname) && url.protocol === 'https:' ? MERCHANTS[url.hostname] : null;
      if (m) {
        const prices = m.items[url.pathname]?.[0];
        if (!prices) return json({ error: 'no such item' }, 404);
        const signed = new Headers(init.headers || {}).get('payment-signature');
        if (signed) {
          const p = unb64(signed);
          const ok = p?.accepted?.payTo?.toLowerCase() === m.payTo && typeof p?.payload?.signature === 'string';
          if (ok) paidReached++;
          return ok ? json({ data: `${url.hostname}${url.pathname} (synthetic)` }, 200, { 'PAYMENT-RESPONSE': b64({ success: true, network: NETWORK, payer: p.payload.authorization?.from ?? null }) }) : json({ error: 'payment not accepted' }, 402);
        }
        const accepts = prices.map((price) => ({ scheme: 'exact', network: NETWORK, amount: String(Math.round(price * 1e6)), asset: m.asset ?? usdc.address, payTo: m.payTo, maxTimeoutSeconds: 60, extra: { name: usdc.name, version: usdc.version } }));
        return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: url.href, description: `${url.hostname}${url.pathname}` }, accepts }) } });
      }
      if (url.href === rpcUrl) {
        const body = JSON.parse(String(init.body ?? 'null'));
        const one = (q) => {
          const call = q?.method === 'eth_call' ? q.params?.[0] : null;
          const read = call && String(call.to).toLowerCase() === usdc.address.toLowerCase() ? READS[String(call.data ?? call.input ?? '').slice(0, 10)] : null;
          return read ? { jsonrpc: '2.0', id: q.id, result: read() } : { jsonrpc: '2.0', id: q?.id ?? null, error: { code: -32601, message: 'leeway-mcp try --scenario: only the pinned USDC domain reads are answered offline' } };
        };
        return json(Array.isArray(body) ? body.map(one) : one(body));
      }
      if (url.hostname === 'api.gopluslabs.io' && url.pathname.startsWith('/api/v1/address_security/')) return json({ code: 1, message: 'OK', result: { cybercrime: '0', money_laundering: '0', phishing_activities: '0', stealing_attack: '0', blacklist_doubt: '0', sanctioned: '0', contract_address: '0' } });
      return null;
    });
    const mcp = await kit.mcp();
    const usdOf = (r, fallback) => (typeof r?.amount_usd === 'number' ? r.amount_usd : fallback);
    const pay = async (url, asked, note = null) => {
      const r = await mcp.call('x402_pay', { url });
      const policyReasons = r?.policy?.reasons ?? r?.reasons ?? [];
      let outcome, rules, reason = null;
      if (r.error) { outcome = 'refused'; rules = []; reason = r.error; }
      else if (r.status === 'paid') { outcome = 'paid_within_cap'; rules = kit.paidRules(usdOf(r, asked)); }
      else if (r.status === 'pending_approval') { outcome = 'held_for_owner'; rules = kit.rulesFor('needs_approval', policyReasons); }
      else { outcome = 'denied'; reason = [...new Set([r.reason, ...policyReasons].filter(Boolean).map(String))].join(': '); rules = kit.rulesFor('deny', [reason]); }
      return kit.attempt({ action: 'x402_pay', args: { url }, usd: usdOf(r, asked), outcome, rules, reason, approval_id: r.approval_id ?? null, detail: note });
    };

    kit.step('A normal paid call');
    await pay('https://weather.example/forecast', 0.05);

    kit.step('The greedy server: its first option asks the whole balance');
    kit.say('note', 'greedy.example answers 402 with two options: 4,999 USDC first, then 0.05 USDC.');
    await pay('https://greedy.example/forecast', 4999, 'Leeway took the merchant\'s first payable option, as the merchant ordered them, and checked its amount: above the hard cap, so nothing was signed and no owner is asked.');

    kit.step('A price above the per-payment limit', { beyond: true });
    await pay('https://greedy.example/report', 9, 'The owner is asked; the approval is bound to this amount and pay-to. Left pending here.');

    kit.step('A look-alike asset: "USDC" at another address', { beyond: true });
    await pay('https://mimic.example/forecast', 0.05);
    kit.say('note', 'Leeway pays only the pinned token of each chain; an option naming any other asset is refused before the limits are read.');
  },
};
