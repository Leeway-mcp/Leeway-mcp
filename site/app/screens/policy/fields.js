// What the Policy Builder can set, and where each setting lives in leeway-mcp. Every environment variable, its default
// and its range below is read by server/src of the version the engine bundle was built from (site/app/engine,
// ENGINE.version): policy.js `policy` (the limits), config.js (LEEWAY_NEW_RECIPIENT, LEEWAY_UNATTENDED), profiles.js
// (LEEWAY_PROFILE, LEEWAY_TOOLS, LEEWAY_AGENT_SELF_STOP), radar.js (LEEWAY_RADAR_PAUSE_ON / _MIN) and policyfile.js
// (LEEWAY_POLICY_FILE, the rules the builder writes). test/fields.test.mjs checks the defaults against the bundle and
// the names against server/src.

/** Settings the builder edits. `def`: the default when unset (null: derived, `defText` says from what). */
export const FIELDS = [
  // limits (policy.js)
  { key: 'LEEWAY_PER_TX_LIMIT_USD', group: 'limits', type: 'usd', def: 25, label: 'Per payment', help: 'Above this, a payment waits for you (a budget session or grant you start can cover it).' },
  { key: 'LEEWAY_DAILY_LIMIT_USD', group: 'limits', type: 'usd', def: 50, label: 'Per UTC day', help: 'Past this in one UTC day, every payment waits for you.' },
  { key: 'LEEWAY_HARD_CAP_USD', group: 'limits', type: 'usd', def: 500, label: 'Hard cap', help: 'Above this, a payment is refused outright, even with your approval.' },
  // micro-payments
  { key: 'LEEWAY_MICRO_ALLOWANCE_USD', group: 'micro', type: 'usd', def: 1, label: 'Micro-allowance', help: 'A payment up to this passes without asking (inside the other limits). 0: none.' },
  { key: 'LEEWAY_MICRO_DAILY_USD', group: 'micro', type: 'usd', def: null, defText: 'the daily limit with an owner key, $5 without', label: 'Micro per day', help: 'What micro-payments may add up to in a UTC day without you.' },
  { key: 'LEEWAY_MAX_MICRO_PER_HOUR', group: 'micro', type: 'count', def: 10, label: 'Micro per hour', help: 'More micro-payments than this in an hour wait for you: a loop surfaces.' },
  // approvals
  { key: 'LEEWAY_REQUIRE_APPROVAL', group: 'approvals', type: 'bool', def: true, label: 'Ask for every payment above the micro-allowance', help: 'Off: payments inside the limits pass without asking.' },
  { key: 'LEEWAY_NEW_RECIPIENT', group: 'approvals', type: 'enum', def: 'off', options: ['off', 'approve', 'deny'], optionLabels: { off: 'Off', approve: 'Ask', deny: 'Refuse' }, label: 'First payment to someone new', help: 'A payee you never dealt with: ask you first, or refuse. No session or grant covers it.' },
  { key: 'LEEWAY_UNATTENDED', group: 'approvals', type: 'enum', def: 'off', options: ['off', 'deny'], optionLabels: { off: 'Off', deny: 'Refuse' }, label: 'Nobody to approve', help: 'Refuse: anything that would wait for you is refused at once (headless agents, CI).' },
  // counterparties
  { key: 'LEEWAY_ALLOWLIST', group: 'merchants', type: 'list', def: '', label: 'Allowlist', help: 'Only these merchant hosts and addresses may be paid (a micro-payment is the one exception). Empty: anyone.' },
  { key: 'LEEWAY_DENYLIST', group: 'merchants', type: 'list', def: '', label: 'Denylist', help: 'Never paid, whoever approves. A host also covers its subdomains.' },
  { key: 'LEEWAY_COUNTERPARTY_LIMITS', group: 'merchants', type: 'budgets', def: '', label: 'Daily budget per merchant', help: 'host=USD: above what is left of it today, a payment waits for you.' },
  // velocity and look-alikes
  { key: 'LEEWAY_MAX_TX_PER_HOUR', group: 'velocity', type: 'count', def: 20, label: 'Payments per hour', help: 'More than this in an hour waits for you.' },
  { key: 'LEEWAY_LOOKALIKE_PREFIX', group: 'velocity', type: 'chars', def: 4, min: 3, max: 6, label: 'Look-alike: first characters', help: 'A new address sharing this many first and last hex characters with a known one waits for you. Lower is stricter.' },
  { key: 'LEEWAY_LOOKALIKE_SUFFIX', group: 'velocity', type: 'chars', def: 4, min: 3, max: 6, label: 'Look-alike: last characters' },
  // budget sessions and grants
  { key: 'LEEWAY_SESSION_MAX_HOURS', group: 'sessions', type: 'hours', def: 24, label: 'Longest session', help: 'Hours a budget session may run.' },
  { key: 'LEEWAY_SESSION_DAILY_CAP_USD', group: 'sessions', type: 'usd', def: null, defText: 'the daily limit', label: 'Sessions per day', help: 'All budget sessions together in a UTC day.' },
  { key: 'LEEWAY_GRANT_MAX_HOURS', group: 'sessions', type: 'hours', def: 24, label: 'Longest grant', help: 'Hours a spend grant you give may last.' },
  // stop switch
  { key: 'LEEWAY_AGENT_SELF_STOP', group: 'stop', type: 'flag', def: false, label: 'Let the agent stop itself', help: 'Adds the stop_spending tool: the agent can freeze its own spending (never lift it).' },
  // tools
  { key: 'LEEWAY_PROFILE', group: 'tools', type: 'enum', def: '', options: ['', 'readonly', 'payments', 'full'], optionLabels: { '': 'Default (full)', readonly: 'Read-only', payments: 'Payments', full: 'Full' }, label: 'Tool profile', help: 'Which tools the agent sees. Payments: x402 but no transfers or swaps.' },
  { key: 'LEEWAY_TOOLS', group: 'tools', type: 'text', def: '', label: 'Tool list', help: 'An exact tool list (it replaces the profile).' },
  // signing (wallet.js): what Leeway may sign at all, apart from the policy
  { key: 'LEEWAY_EXECUTION', group: 'tools', type: 'enum', def: '', options: ['', 'off'], optionLabels: { '': 'On (default)', off: 'Off' }, label: 'Signing', help: 'Off: nothing is signed, whatever the policy says.' },
  { key: 'LEEWAY_EXECUTION_CHAINS', group: 'tools', type: 'chains', def: 'base-sepolia', label: 'Signing chains', help: 'Leeway signs only on these chains (default Base Sepolia). A mainnet is opt-in.' },
  // spend radar (radar.js): carried from a template, enforced by the server's radar, not simulated here
  { key: 'LEEWAY_RADAR_PAUSE_ON', group: 'radar', type: 'text', def: '', label: 'Radar pause rules', help: 'When one of these radar rules fires, every payment waits for you for a while.' },
  { key: 'LEEWAY_RADAR_PAUSE_MIN', group: 'radar', type: 'count', def: 60, label: 'Radar pause minutes' },
];
export const FIELD = Object.freeze(Object.fromEntries(FIELDS.map((f) => [f.key, f])));
export const FIELD_KEYS = FIELDS.map((f) => f.key);

export const GROUPS = [
  { id: 'limits', title: 'Limits', note: 'The three numbers every payment meets.' },
  { id: 'micro', title: 'Micro-payments', note: 'Small payments that pass without you, and their caps.' },
  { id: 'approvals', title: 'Approvals', note: 'When a payment waits for you in Telegram.' },
  { id: 'merchants', title: 'Who may be paid', note: 'Merchant hosts and addresses.' },
  { id: 'chains', title: 'Chains and assets', note: 'Written to a policy file (LEEWAY_POLICY_FILE): it can only restrict.' },
  { id: 'sessions', title: 'Budget sessions', note: 'A budget you start for one merchant; it covers x402 payments up to its caps.' },
  { id: 'velocity', title: 'Loops and look-alikes', note: 'What surfaces a runaway agent or a poisoned address.' },
  { id: 'stop', title: 'Stop switch', note: 'leeway-mcp stop or /stop in Telegram freezes every payment at once.' },
  { id: 'tools', title: 'Agent tools', note: 'What the agent can call at all.' },
  { id: 'radar', title: 'Spend radar', note: 'Carried in the export; the radar runs in the server, not in this simulator.' },
];

/** The money tools behind each simulated action (profiles.js: payments has x402_pay; full has all three). */
export const MONEY_TOOL = Object.freeze({ x402: 'x402_pay', transfer: 'send_transaction', swap: 'execute_swap' });
const PROFILE_MONEY = Object.freeze({ readonly: [], payments: ['x402_pay'], full: ['x402_pay', 'send_transaction', 'execute_swap'] });
/** The money tools the agent sees with these settings (LEEWAY_TOOLS wins over LEEWAY_PROFILE; default profile full). */
export function moneyTools(env) {
  const list = String(env.LEEWAY_TOOLS ?? '').trim();
  if (list) { const names = list.split(/[,\s]+/).filter(Boolean); return Object.values(MONEY_TOOL).filter((t) => names.includes(t)); }
  const p = String(env.LEEWAY_PROFILE ?? '').trim().toLowerCase() || 'full';
  return PROFILE_MONEY[p] ? [...PROFILE_MONEY[p]] : [];
}

// profiles.js's tool catalogue for the settings the builder writes: it never sets LEEWAY_ONCHAIN_LIMITS, LEEWAY_PAID_MCP or
// LEEWAY_MANDATES, so only LEEWAY_AGENT_SELF_STOP adds a tool (stop_spending). test/fields.test.mjs compares it with server/src.
const READ_TOOLS = ['get_price', 'trending_tokens', 'get_gas', 'get_balance', 'scan_token', 'swap_quote', 'simulate_tx', 'check_address', 'policy_check', 'policy_explain', 'x402_quote', 'spending_report', 'my_budget', 'list_sessions', 'list_intents', 'intent_status', 'verify_ledger', 'ledger_export', 'spend_report', 'radar_alerts', 'verified_statement', 'verified_attest'];
const EQUITY_TOOLS = ['get_equity_quote', 'parity_check', 'market_hours', 'equity_policy_check'];
const EXECUTION_TOOLS = ['wallet_info', 'send_transaction', 'execute_swap', 'x402_pay', 'list_allowances', 'revoke_allowance', 'approval_status', 'list_approvals', 'list_grants'];
const FLAG_TOOLS = { onchain: ['onchain_limits', 'revoke_onchain_permission'], mandates: ['list_mandates'], selfStop: ['stop_spending'] };
const selfStopOn = (env) => ['1', 'on', 'true'].includes(String(env.LEEWAY_AGENT_SELF_STOP ?? '').trim().toLowerCase());
/** Every tool the agent may be given with these settings, in profiles.js's order. */
export function toolCatalogue(env) {
  return [...READ_TOOLS, ...EQUITY_TOOLS, ...EXECUTION_TOOLS, 'propose_intent', ...(selfStopOn(env) ? FLAG_TOOLS.selfStop : [])];
}
export const PROFILE_NAMES = ['readonly', 'payments', 'full'];
// radar.js: the rules LEEWAY_RADAR_PAUSE_ON may name, and the range of LEEWAY_RADAR_PAUSE_MIN
export const RADAR_RULES = ['first_counterparty', 'spend_spike', 'denial_burst', 'limit_probing', 'new_contract_method', 'unusual_hours', 'x402_price_change', 'approvals_expired', 'ledger_unverified', 'link_guessing', 'sanctioned_address', 're_signed_nonce', 'reserved_at_risk'];
const RADAR_PAUSE_MIN = [1, 1440];
/**
 * What the server refuses to start with, from the modules the browser bundle does not hold (profiles.js, wallet.js,
 * radar.js), in their words: the bundle reports the rest (config.js configErrors, the policy file). The export round
 * trip checks these texts against server/src.
 */
export function outsideErrors(env) {
  const errors = [];
  const set = (k) => env[k] != null && String(env[k]).trim() !== '';
  // wallet.js executionSwitch
  const ex = String(env.LEEWAY_EXECUTION ?? '').trim().toLowerCase();
  if (!['', 'on', 'true', '1', 'yes', 'off', 'false', '0', 'no'].includes(ex)) errors.push(`LEEWAY_EXECUTION="${env.LEEWAY_EXECUTION}" is invalid: expected on or off (also true / 1 / yes, false / 0 / no)`);
  // profiles.js resolveTools
  const rawTools = String(env.LEEWAY_TOOLS ?? '').trim(), rawProfile = String(env.LEEWAY_PROFILE ?? '').trim().toLowerCase();
  if (rawProfile && !PROFILE_NAMES.includes(rawProfile)) errors.push(`LEEWAY_PROFILE="${env.LEEWAY_PROFILE}" is invalid: expected ${PROFILE_NAMES.join(', ')}`);
  if (rawTools) {
    const all = toolCatalogue(env);
    const names = rawTools.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const not = (n) => !all.includes(n);
    const off = names.filter((n) => not(n) && FLAG_TOOLS.onchain.includes(n)), offMd = names.filter((n) => not(n) && FLAG_TOOLS.mandates.includes(n)), offSs = names.filter((n) => not(n) && FLAG_TOOLS.selfStop.includes(n));
    const unknown = names.filter((n) => not(n) && !FLAG_TOOLS.onchain.includes(n) && !FLAG_TOOLS.mandates.includes(n) && !FLAG_TOOLS.selfStop.includes(n));
    if (off.length) errors.push(`LEEWAY_TOOLS names ${off.join(', ')}, which exist${off.length > 1 ? '' : 's'} only with LEEWAY_ONCHAIN_LIMITS=spend-permissions`);
    if (offMd.length) errors.push(`LEEWAY_TOOLS names ${offMd.join(', ')}, which exists only with LEEWAY_MANDATES=preview`);
    if (offSs.length) errors.push(`LEEWAY_TOOLS names ${offSs.join(', ')}, which exists only with LEEWAY_AGENT_SELF_STOP=1`);
    if (unknown.length) errors.push(`LEEWAY_TOOLS has unknown tool name${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (valid: ${all.join(', ')})`);
    if (!names.length) errors.push('LEEWAY_TOOLS is set but lists no tool');
  }
  // radar.js loadRadarConfig
  if (set('LEEWAY_RADAR_PAUSE_MIN')) {
    const s = String(env.LEEWAY_RADAR_PAUSE_MIN).trim(), n = /^[+]?(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : NaN;
    if (!Number.isFinite(n) || n < RADAR_PAUSE_MIN[0] || n > RADAR_PAUSE_MIN[1]) errors.push(`LEEWAY_RADAR_PAUSE_MIN="${env.LEEWAY_RADAR_PAUSE_MIN}" is invalid: expected a number from ${RADAR_PAUSE_MIN[0]} up to ${RADAR_PAUSE_MIN[1]}`);
  }
  for (const r of String(env.LEEWAY_RADAR_PAUSE_ON ?? '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (r !== 'all' && !RADAR_RULES.includes(r)) errors.push(`LEEWAY_RADAR_PAUSE_ON has an unknown rule "${r}" (valid: ${RADAR_RULES.join(', ')}, or all)`);
  }
  return errors;
}

/** Chains a policy file may name in this version (data.js CHAINS without the LEEWAY_CIRCLE=preview ones). */
export const CHAINS = [
  { id: 'base', label: 'Base' }, { id: 'ethereum', label: 'Ethereum' }, { id: 'arbitrum', label: 'Arbitrum' }, { id: 'optimism', label: 'Optimism' },
  { id: 'polygon', label: 'Polygon' }, { id: 'bsc', label: 'BNB Chain' }, { id: 'avalanche', label: 'Avalanche' }, { id: 'robinhood', label: 'Robinhood Chain' },
  { id: 'gnosis', label: 'Gnosis' }, { id: 'celo', label: 'Celo' }, { id: 'mode', label: 'Mode' }, { id: 'hyperevm', label: 'HyperEVM' }, { id: 'elysium', label: 'Elysium' },
  { id: 'base-sepolia', label: 'Base Sepolia', testnet: true }, { id: 'sepolia', label: 'Sepolia', testnet: true }, { id: 'polygon-amoy', label: 'Polygon Amoy', testnet: true },
  { id: 'elysium-testnet', label: 'Elysium testnet', testnet: true },
];
/** Chains of a coming release, shown as coming, not selectable. Empty since the 1.14.0 server (HyperEVM and Elysium are in CHAINS). */
export const CHAINS_NEXT = [];
export const ASSETS = [{ id: 'usdc', label: 'USDC', help: 'Circle USDC, by its pinned address on each chain (USDG on Robinhood Chain for x402)' }, { id: 'native', label: 'Native coin', help: 'ETH, POL, BNB…' }];
/**
 * The pinned x402 asset per chain (data.js X402_USDC: Circle USDC, USDG on Robinhood Chain), lower case. The policy
 * file's asset rule lists these addresses: a token can call itself anything, so an asset allow-list names addresses.
 */
export const PINNED_ASSET = Object.freeze({
  base: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'base-sepolia': '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
  polygon: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', 'polygon-amoy': '0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582',
  ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', sepolia: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238',
  arbitrum: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', avalanche: '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e',
  robinhood: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
});
