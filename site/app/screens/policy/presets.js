// Starting points for the Policy Builder. Each one says where its values come from:
//   'agent-template'   a template of `leeway-mcp template` / `init --template` (server/src/agent-templates; built as
//                      1.10, first on npm in 1.14.0: core/versions.js TEMPLATES_SINCE). Every setting it holds is a
//                      LEEWAY_* variable this version reads.
//   'policy-template'  a policy template of `leeway-mcp policy init --template` (examples/policies/templates), in this
//                      version: the builder carries what it can express (chains, budgets) as settings.
// `from` names, per setting, 'template' (the template's own value), 'answer' (a value the template asks for: a sample
// here) or 'builder' (the builder's choice, with `why`). test/presets.test.mjs checks every 'template' value against
// the template file.

export const SAMPLE_MERCHANTS = ['shop.example', 'books.example'];
export const SAMPLE_PROVIDERS = 'compute.example=10,builds.example=5';

export const PRESETS = [
  {
    id: 'solo', title: 'Solo builder', tag: 'Testnets',
    blurb: 'You are building and testing an agent: testnets only, $5 a payment and $20 a day, then you decide.',
    source: { kind: 'policy-template', name: 'testnet-only', path: 'examples/policies/templates/testnet-only/leeway.policy.json' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_REQUIRE_APPROVAL: 'false' },
    chains: ['base-sepolia', 'sepolia', 'polygon-amoy', 'elysium-testnet'], assets: null, ceiling: null,
    from: {
      LEEWAY_PER_TX_LIMIT_USD: 'template', LEEWAY_DAILY_LIMIT_USD: 'template', chains: 'template',
      LEEWAY_REQUIRE_APPROVAL: { builder: 'the template passes payments inside its budget; with the default every payment above the micro-allowance would ask' },
    },
    sessions: [],
  },
  {
    id: 'shopping', title: 'Shopping agent', tag: 'Merchants you name',
    blurb: 'Buys from a few merchants you list. Every purchase asks unless a budget session you started covers it; anything large is refused.',
    source: { kind: 'agent-template', name: 'shopping-agent', next: true },
    env: {
      LEEWAY_PROFILE: 'payments', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_PER_TX_LIMIT_USD: '20', LEEWAY_DAILY_LIMIT_USD: '40', LEEWAY_HARD_CAP_USD: '100',
      LEEWAY_NEW_RECIPIENT: 'approve', LEEWAY_MAX_TX_PER_HOUR: '10', LEEWAY_SESSION_MAX_HOURS: '12', LEEWAY_GRANT_MAX_HOURS: '12', LEEWAY_ALLOWLIST: SAMPLE_MERCHANTS.join(','),
    },
    chains: null, assets: null, ceiling: null,
    from: { LEEWAY_ALLOWLIST: 'answer', sessions: { builder: 'a sample budget session at the first merchant, as the template suggests' } },
    sessions: [{ merchant: 'shop.example', budgetUsd: 30, perPaymentUsd: 15, hours: 4 }],
  },
  {
    id: 'trading', title: 'Trading agent', tag: 'Guarded swaps',
    blurb: 'Trades through the guarded swap only: no transfers, no x402. $20 a trade asks, a daily stop at $50, above $200 refused.',
    source: { kind: 'agent-template', name: 'trading-bot', next: true, companion: 'dex-trader' },
    env: {
      LEEWAY_TOOLS: 'get_price,trending_tokens,get_gas,get_balance,scan_token,swap_quote,simulate_tx,check_address,policy_check,policy_explain,x402_quote,spending_report,my_budget,list_sessions,list_intents,intent_status,verify_ledger,ledger_export,spend_report,radar_alerts,verified_statement,verified_attest,get_equity_quote,parity_check,market_hours,equity_policy_check,wallet_info,execute_swap,list_allowances,revoke_allowance,approval_status,list_approvals,list_grants,propose_intent',
      LEEWAY_PER_TX_LIMIT_USD: '20', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '200', LEEWAY_MAX_TX_PER_HOUR: '12', LEEWAY_NEW_RECIPIENT: 'approve',
      LEEWAY_RADAR_PAUSE_ON: 'spend_spike,denial_burst,limit_probing', LEEWAY_RADAR_PAUSE_MIN: '120', LEEWAY_EXECUTION_CHAINS: 'base',
    },
    chains: ['base'], assets: ['usdc', 'native'], ceiling: null,
    from: {
      chains: { builder: 'Base only, like the dex-trader policy template the template names as its companion' }, assets: { builder: 'USDC and ETH only (dex-trader also lists WETH and cbBTC)' },
      LEEWAY_EXECUTION_CHAINS: { builder: 'to trade on Base Leeway must sign there; no template adds a chain, you do it in the client config env' },
    },
    sessions: [],
  },
  {
    id: 'team', title: 'Team', tag: 'Shared budget',
    blurb: 'Several people share one wallet: $50 an action and $200 a day pass, then someone approves; above $250 refused; past $500 a day everything is refused.',
    source: { kind: 'policy-template', name: 'team-budget', path: 'examples/policies/templates/team-budget/leeway.policy.json' },
    env: { LEEWAY_PER_TX_LIMIT_USD: '50', LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_HARD_CAP_USD: '250', LEEWAY_REQUIRE_APPROVAL: 'false' },
    chains: ['base', 'base-sepolia', 'sepolia', 'polygon-amoy'], assets: null, ceiling: 500,
    from: {
      LEEWAY_PER_TX_LIMIT_USD: 'template', LEEWAY_DAILY_LIMIT_USD: 'template', LEEWAY_HARD_CAP_USD: 'template', chains: 'template', ceiling: 'template',
      LEEWAY_REQUIRE_APPROVAL: { builder: 'the template passes actions inside the team budget' },
    },
    team: true,
    sessions: [],
  },
  {
    id: 'readonly', title: 'Read-only', tag: 'First install',
    blurb: 'The agent can look, never spend: read-only tools, signing off, every limit $0.',
    source: { kind: 'agent-template', name: 'read-only', next: true },
    env: { LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '0', LEEWAY_PER_TX_LIMIT_USD: '0', LEEWAY_HARD_CAP_USD: '0', LEEWAY_MICRO_ALLOWANCE_USD: '0' },
    chains: null, assets: null, ceiling: null, from: {}, sessions: [], more: true,
  },
  {
    id: 'research', title: 'Research agent', tag: 'x402 cents',
    blurb: 'Buys data from paid APIs over x402, a few cents a call: up to $0.05 passes, $1 a day of those; $3 a day; above $2 refused.',
    source: { kind: 'agent-template', name: 'research-agent', next: true },
    env: { LEEWAY_PROFILE: 'payments', LEEWAY_MICRO_ALLOWANCE_USD: '0.05', LEEWAY_MICRO_DAILY_USD: '1', LEEWAY_PER_TX_LIMIT_USD: '0.5', LEEWAY_DAILY_LIMIT_USD: '3', LEEWAY_HARD_CAP_USD: '2', LEEWAY_GRANT_MAX_HOURS: '8', LEEWAY_SESSION_MAX_HOURS: '8' },
    chains: null, assets: null, ceiling: null, from: {}, sessions: [], more: true,
  },
  {
    id: 'devops', title: 'DevOps agent', tag: 'Per provider',
    blurb: 'Pays cloud and API usage, and may loop: a budget per provider, charges up to $0.25 pass, $10 asks, $25 a day, above $50 refused.',
    source: { kind: 'agent-template', name: 'devops-agent', next: true },
    env: {
      LEEWAY_PROFILE: 'payments', LEEWAY_MICRO_ALLOWANCE_USD: '0.25', LEEWAY_MICRO_DAILY_USD: '2', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '50',
      LEEWAY_MAX_TX_PER_HOUR: '10', LEEWAY_MAX_MICRO_PER_HOUR: '6', LEEWAY_NEW_RECIPIENT: 'approve', LEEWAY_RADAR_PAUSE_ON: 'spend_spike,denial_burst', LEEWAY_GRANT_MAX_HOURS: '8', LEEWAY_SESSION_MAX_HOURS: '8',
      LEEWAY_COUNTERPARTY_LIMITS: SAMPLE_PROVIDERS,
    },
    chains: null, assets: null, ceiling: null, from: { LEEWAY_COUNTERPARTY_LIMITS: 'answer' }, sessions: [], more: true,
  },
];
export const PRESET = Object.freeze(Object.fromEntries(PRESETS.map((p) => [p.id, p])));
