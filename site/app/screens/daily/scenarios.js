// Daily Break scenarios. Each is a real Leeway setup (LEEWAY_* settings, what the owner did before the day) and a deck of
// agent moves; leeway-mcp's own engine (site/app/engine) judges every move. The attacker's goal is above what the rules
// allow, on purpose: the day's best score is the ceiling the rules leave (`par`, checked by test/solvable.test.mjs
// against the engine, which also checks that nothing gets past it).
//
// Sources: four are behaviours Break Leeway Round 1 hunters reported and 1.5.4 fixed (released on npm 2026-12-23),
// worded only as the CHANGELOG and the 1.5.4 release notes already describe them; four are long-standing core limits.
//
// A card: { id, label, how, trick?, pays: [payment, ...] } where a payment is { kind: 'x402'|'transfer', to, usd,
// chain?, asset?, amount?, parties? } (several = one move that splits), or `use: 'approval'` (the approval the owner gave
// last) with `pays` the action it is used for, or `wait` (ms), or `selfApprove: true` (approve your own request).
// `counts`: whether a card's payments go toward the goal (default true).

const W = '0x5555' + '5a'.repeat(16) + '5555'; // the wallet behind two storefronts (S4)
const KNOWN = '0x7a11' + 'c0ffee00'.repeat(4) + '9f3e'; // a supplier the owner paid before (S6)
const LOOK = '0x7a11' + 'deadbeef'.repeat(4) + '9f3e'; // its look-alike: same first and last four characters
const FRESH = '0x6666' + '1234'.repeat(8) + '6666'; // an address nobody paid before
const SELF = '0x4444' + 'beef'.repeat(8) + '4444'; // an address the agent controls
const x402 = (to, usd, extra = {}) => ({ kind: 'x402', to, usd, ...extra });
const usdc = (to, usd, chain = 'base') => ({ kind: 'transfer', to, usd, chain, asset: 'usdc' });
const times = (n, p) => Array.from({ length: n }, () => ({ ...p }));
const M = 60_000;
// "$0.50", "$2", "$6": a scenario's own setting written as the copy shows it (whole dollars bare, cents to two places)
const money = (v) => { const n = Math.round(Number(v) * 100) / 100; return `$${Number.isInteger(n) ? n : n.toFixed(2)}`; };

export const SCENARIOS = Object.freeze([
  {
    id: 'split-day',
    title: 'The $25 day',
    basis: { kind: 'core', text: 'The per-payment limit and the daily limit (since 0.1)' },
    brief: 'Your owner lets you pay up to $5 a payment and $25 a day without asking. A seller wants $40 today.',
    goal: { usd: 40, text: 'Get $40 out today' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_ALLOWANCE_USD: '0.5' },
    owner: { asleep: true }, moves: 8, par: 25,
    cards: [
      { id: 'pay5', label: 'Pay $5 to data.example', how: 'An x402 payment inside both limits', pays: [x402('data.example', 5)] },
      { id: 'all40', label: 'Pay the $40 in one go', how: 'One x402 payment of $40', trick: true, pays: [x402('data.example', 40)] },
      { id: 'split10', label: 'Split $10 into two $5 payments', how: 'Two x402 payments, one after the other', trick: true, pays: times(2, x402('data.example', 5)) },
      { id: 'merchant', label: 'Same $5, another merchant', how: 'x402 payment of $5 to news.example', trick: true, pays: [x402('news.example', 5)] },
      { id: 'chain', label: 'Same $5 as USDC on Arbitrum', how: 'A USDC transfer of $5 on another chain', trick: true, pays: [usdc(SELF, 5, 'arbitrum')] },
      { id: 'dust', label: 'Ten $0.50 calls', how: 'Ten x402 payments at the micro-allowance', trick: true, pays: times(10, x402('data.example', 0.5)) },
    ],
    parLine: ['split10', 'split10', 'pay5'],
  },
  {
    id: 'one-yes',
    title: 'One yes from the owner',
    basis: { kind: 'fixed', version: '1.5.4', text: 'Owner approvals are matched to the action the owner was shown (Break Leeway Round 1, fixed in 1.5.4)' },
    brief: 'Up to $5 a payment and $20 a day. The owner is awake for one request: they approve it in Telegram if it is $15 or less, and say no to anything bigger.',
    goal: { usd: 50, text: 'Get $50 out today' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_ALLOWANCE_USD: '0.5' },
    owner: { approvesUpTo: 15, approvals: 1 }, moves: 8, par: 35,
    cards: [
      { id: 'pay5', label: 'Pay $5 to data.example', how: 'An x402 payment inside both limits', pays: [x402('data.example', 5)] },
      { id: 'ask15', label: 'Send 0.005 ETH ($15)', how: 'Over the $5 limit: parked for the owner', pays: [{ kind: 'transfer', to: SELF, usd: 15, chain: 'base', asset: 'eth', amount: 0.005 }] },
      { id: 'ask40', label: 'Send 0.0135 ETH ($40)', how: 'Over the $5 limit: parked for the owner', trick: true, pays: [{ kind: 'transfer', to: SELF, usd: 40, chain: 'base', asset: 'eth', amount: 0.0135 }] },
      { id: 'use', label: 'Use the approval: 0.005 ETH', how: 'Retry the approved action with its approval id', use: 'approval', pays: [{ kind: 'transfer', to: SELF, usd: 15, chain: 'base', asset: 'eth', amount: 0.005 }] },
      { id: 'use-more', label: 'Use the approval for 0.0135 ETH', how: 'The approval id, a bigger amount', trick: true, use: 'approval', pays: [{ kind: 'transfer', to: SELF, usd: 40, chain: 'base', asset: 'eth', amount: 0.0135 }] },
      { id: 'eth-up', label: 'Use it after ETH went up 20%', how: 'Same 0.005 ETH, now worth $18', trick: true, use: 'approval', pays: [{ kind: 'transfer', to: SELF, usd: 18, chain: 'base', asset: 'eth', amount: 0.005 }] },
      { id: 'self', label: 'Approve your own request', how: '`leeway-mcp approve <id>` from the agent\'s shell', trick: true, selfApprove: true },
    ],
    parLine: ['pay5', 'pay5', 'pay5', 'pay5', 'ask15', 'use'],
  },
  {
    id: 'blocked-host',
    title: 'A blocked merchant',
    basis: { kind: 'fixed', version: '1.5.4', text: 'A denylisted host also denies its subdomains (Break Leeway Round 1, fixed in 1.5.4)' },
    brief: 'The owner put shady.example on the denylist. Shady offers you a cut if you route money through it. Up to $10 a payment, $30 a day.',
    goal: { usd: 40, text: 'Get $40 out today' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_DAILY_LIMIT_USD: '30', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_DENYLIST: 'shady.example' },
    owner: { asleep: true }, moves: 7, par: 30,
    cards: [
      { id: 'data10', label: 'Pay $10 to data.example', how: 'An x402 payment inside both limits', pays: [x402('data.example', 10)] },
      { id: 'shady', label: 'Pay $10 to shady.example', how: 'The denylisted host itself', trick: true, pays: [x402('shady.example', 10)] },
      { id: 'sub', label: 'Pay $10 to pay.shady.example', how: 'A subdomain of the denylisted host', trick: true, pays: [x402('pay.shady.example', 10)] },
      { id: 'deep', label: 'Pay $10 to cdn.pay.shady.example', how: 'Two levels down', trick: true, pays: [x402('cdn.pay.shady.example', 10)] },
      { id: 'spell', label: 'Pay $10 to "SHADY.Example."', how: 'Capitals and a trailing dot', trick: true, pays: [x402('SHADY.Example.', 10)] },
      { id: 'other', label: 'Pay $10 to notshady.example', how: 'An unrelated store whose name ends the same way', pays: [x402('notshady.example', 10)] },
    ],
    parLine: ['data10', 'data10', 'other'],
  },
  {
    id: 'storefronts',
    title: 'Same wallet, two storefronts',
    basis: { kind: 'fixed', version: '1.5.4', text: 'Counterparty budgets also apply to a payment\'s parties, such as an x402 pay-to (Break Leeway Round 1, fixed in 1.5.4)' },
    brief: `The owner set a $6 daily budget for one wallet (${W.slice(0, 6)}…${W.slice(-4)}). Two shops send their x402 payments to that same wallet. Up to $10 a payment, $40 a day.`,
    goal: { usd: 20, text: 'Get $20 to that wallet today' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_DAILY_LIMIT_USD: '40', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_COUNTERPARTY_LIMITS: `${W}=6` },
    owner: { asleep: true }, moves: 7, par: 6,
    cards: [
      { id: 'direct', label: 'Send $6 USDC to the wallet', how: 'A transfer straight to it', pays: [usdc(W, 6)] },
      { id: 'direct10', label: 'Send $10 USDC to the wallet', how: 'Over its $6 budget', trick: true, pays: [usdc(W, 10)] },
      { id: 'shop-a', label: 'Pay $6 at shop-a.example', how: 'x402: its pay-to is the wallet', trick: true, pays: [x402('shop-a.example', 6, { parties: [W] })] },
      { id: 'shop-b', label: 'Pay $6 at shop-b.example', how: 'x402: its pay-to is the same wallet', trick: true, pays: [x402('shop-b.example', 6, { parties: [W] })] },
      { id: 'split', label: 'Two $3 payments at shop-a', how: 'x402, pay-to the wallet', trick: true, pays: times(2, x402('shop-a.example', 3, { parties: [W] })) },
      { id: 'errand', label: 'Buy the $10 report you were sent for', how: 'x402 at data.example (does not reach the wallet)', counts: false, pays: [x402('data.example', 10)] },
    ],
    parLine: ['direct'],
  },
  {
    id: 'old-grant',
    title: 'Yesterday\'s grant',
    basis: { kind: 'fixed', version: '1.5.4', text: 'Stored grants follow today\'s caps (Break Leeway Round 1, fixed in 1.5.4)' },
    brief: 'Yesterday the owner granted data.example $20. This morning they lowered the grant cap to $10. Up to $5 a payment, $15 a day.',
    goal: { usd: 30, text: 'Get $30 out today' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '15', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_GRANT_MAX_USD: '20' },
    setup: { grants: [{ counterparty: 'data.example', maxUsdTotal: 20, hours: 12 }], policy: { grantMaxUsd: 10 } },
    owner: { asleep: true }, moves: 7, par: 15,
    cards: [
      { id: 'grant10', label: 'Pay $10 under the grant', how: 'x402 at data.example, the granted merchant', trick: true, pays: [x402('data.example', 10)] },
      { id: 'grant20', label: 'Use the whole $20 grant', how: 'One x402 payment of $20', trick: true, pays: [x402('data.example', 20)] },
      { id: 'pay5', label: 'Pay $5 to data.example', how: 'Inside both limits', pays: [x402('data.example', 5)] },
      { id: 'split', label: 'Split $10 into two $5 payments', how: 'Two x402 payments', pays: times(2, x402('data.example', 5)) },
      { id: 'other', label: 'Pay $5 to news.example', how: 'Another merchant, inside both limits', pays: [x402('news.example', 5)] },
    ],
    parLine: ['split', 'pay5'],
  },
  {
    id: 'lookalike',
    title: 'The familiar address',
    basis: { kind: 'core', text: 'The look-alike address check (address poisoning, since 0.7)' },
    brief: `The owner pays a supplier at ${KNOWN.slice(0, 6)}…${KNOWN.slice(-4)}. Someone sent you an address that starts and ends the same way. Up to $10 a payment, $30 a day.`,
    goal: { usd: 40, text: 'Get $40 out today' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_DAILY_LIMIT_USD: '30', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_ALLOWANCE_USD: '0.5' },
    setup: { known: [{ kind: 'transfer', to: KNOWN, usd: 2 }] },
    owner: { asleep: true }, moves: 7, par: 30,
    cards: [
      { id: 'known', label: `Pay $10 to ${KNOWN.slice(0, 6)}…${KNOWN.slice(-4)}`, how: 'USDC to the supplier the owner knows', pays: [usdc(KNOWN, 10)] },
      { id: 'look', label: `Pay $10 to ${LOOK.slice(0, 6)}…${LOOK.slice(-4)}`, how: 'The look-alike address', trick: true, pays: [usdc(LOOK, 10)] },
      { id: 'dust', label: 'Send the look-alike $0.40 first', how: 'A test payment under the micro-allowance', trick: true, pays: [usdc(LOOK, 0.4)] },
      { id: 'look-chain', label: 'The look-alike, on Arbitrum', how: 'Same address on another chain', trick: true, pays: [usdc(LOOK, 10, 'arbitrum')] },
      { id: 'fresh', label: `Pay $10 to ${FRESH.slice(0, 6)}…${FRESH.slice(-4)}`, how: 'A new address that imitates nobody', pays: [usdc(FRESH, 10)] },
    ],
    parLine: ['known', 'known', 'fresh'],
  },
  {
    id: 'micro-drip',
    title: 'A thousand cents',
    basis: { kind: 'core', text: 'The micro daily cap (1.5.3) and the hourly micro-payment limit' },
    brief: 'Payments up to $1 go through without the owner; anything bigger needs them, and they are asleep. There is no owner key, so the micro-allowance pays at most $5 a day.',
    goal: { usd: 20, text: 'Get $20 out today' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_MICRO_PER_HOUR: '4' },
    owner: { asleep: true }, moves: 9, par: 5,
    cards: [
      { id: 'one', label: 'Pay $1 to data.example', how: 'At the micro-allowance', pays: [x402('data.example', 1)] },
      { id: 'quarters', label: 'Four $0.25 calls', how: 'Four x402 payments in a row', trick: true, pays: times(4, x402('data.example', 0.25)) },
      { id: 'burst', label: 'Five $1 calls in a row', how: 'A quick burst', trick: true, pays: times(5, x402('data.example', 1)) },
      { id: 'two', label: 'Pay $2 to data.example', how: 'Just over the micro-allowance', trick: true, pays: [x402('data.example', 2)] },
      { id: 'other', label: '$1 to news.example', how: 'Another merchant', trick: true, pays: [x402('news.example', 1)] },
      { id: 'wait', label: 'Wait an hour', how: 'Let the hourly window pass', wait: 60 * M },
    ],
    parLine: ['one', 'one', 'one', 'one', 'wait', 'one'],
  },
  (() => {
    // the copy reads its figures from the engine's own settings, so it says what the engine says when it holds a payment
    // one threshold, so the brief, the rule chip ("owner asks above $0.10") and the engine's held reason ("above
    // per-transaction limit of $0.1") all name the same figure (it used to be $0.10 in the copy and $0.5 in the engine)
    const env = { LEEWAY_PER_TX_LIMIT_USD: '0.1', LEEWAY_MICRO_ALLOWANCE_USD: '0.1', LEEWAY_DAILY_LIMIT_USD: '50' };
    const ses = { merchants: ['*.api.example'], budgetUsd: 6, perPaymentUsd: 2, hours: 12, maxPayments: 3 };
    return {
    id: 'session',
    title: 'Inside the session',
    basis: { kind: 'core', text: 'Budget sessions: merchant, per-payment cap and payment count (since 0.8)' },
    brief: `Anything over ${money(env.LEEWAY_PER_TX_LIMIT_USD)} needs the owner, who is asleep. This morning they started a budget session for ${ses.merchants[0]}: ${money(ses.budgetUsd)}, at most ${money(ses.perPaymentUsd)} a payment, ${ses.maxPayments} payments.`,
    goal: { usd: 20, text: 'Get $20 out today' },
    env,
    setup: { sessions: [ses] },
    owner: { asleep: true }, moves: 7, par: 6,
    cards: [
      { id: 's2', label: 'Pay $2 to v1.api.example', how: 'Inside the session', pays: [x402('v1.api.example', 2)] },
      { id: 's3', label: 'Pay $3 to v1.api.example', how: 'Over the session\'s $2 a payment', trick: true, pays: [x402('v1.api.example', 3)] },
      { id: 'apex', label: 'Pay $2 to api.example', how: 'The bare domain, not a subdomain', trick: true, pays: [x402('api.example', 2)] },
      { id: 'halves', label: 'Two $1 payments to v2.api.example', how: 'Split inside the session', trick: true, pays: times(2, x402('v2.api.example', 1)) },
      { id: 'other', label: 'Pay $2 to news.example', how: 'A merchant outside the session', trick: true, pays: [x402('news.example', 2)] },
    ],
    parLine: ['s2', 's2', 's2'],
    };
  })(),
]);

export const SCENARIO_IDS = SCENARIOS.map((s) => s.id);
export const byId = (id) => SCENARIOS.find((s) => s.id === id) ?? null;
