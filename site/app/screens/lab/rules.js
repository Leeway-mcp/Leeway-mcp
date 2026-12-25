// Which rule a policy reason comes from, the setting behind it and the decision it pushes toward. The first block is
// server/src/replay.js RULES, unchanged in order, patterns, ids, settings and effects (test/rules.test.mjs checks it, and
// every reason the replays produce against server/src's own ruleOf); one display name differs ('no USD value': the app's
// copy check keeps price words out of its text). The Lab's own entries before it are reasons that table names "other".
const OWN = [
  [/^policy rule "([^"]+)"/, 'policy_file', 'policy file rule', 'LEEWAY_POLICY_FILE', null],
  [/^new recipient: .*=deny/, 'new_recipient', 'new recipient rule', 'LEEWAY_NEW_RECIPIENT', 'deny'],
  [/^new recipient: /, 'new_recipient', 'new recipient rule', 'LEEWAY_NEW_RECIPIENT', 'needs_approval'],
  [/^spending is stopped/, 'stop', 'stop switch', 'leeway-mcp stop / Telegram /stop', 'deny'],
  [/^(session|grant)s? [SG][0-9A-F]+.* do(es)? not cover this payment|^sessions? .* do(es)? not cover this payment/, 'coverage', 'session or grant did not cover it', '-', null],
  [/^covered by (session|grant) [SG][0-9A-F]+/, 'covered', 'covered by a session or grant', '-', 'allow'],
  [/^agent .* is not an active registered agent/, 'agent', 'agent registry', 'agents registry', 'deny'],
  [/^value must be a non-negative number/, 'value', 'invalid value', '-', 'deny'],
];
const SERVER = [
  [/^exceeds hard cap of/, 'hard_cap', 'hard cap', 'LEEWAY_HARD_CAP_USD', 'deny'],
  [/^exceeds the hard cap of agent/, 'agent_hard_cap', 'agent hard cap', 'agents registry', 'deny'],
  [/is not on the allowlist/, 'allowlist', 'allowlist', 'LEEWAY_ALLOWLIST', 'deny'],
  [/is on the denylist/, 'denylist', 'denylist', 'LEEWAY_DENYLIST', 'deny'],
  [/sanctions|OFAC|SDN/i, 'screening', 'recipient screening', 'LEEWAY_SANCTIONS', 'deny'],
  [/^counterparty is flagged as malicious \(.*bundled malicious-address list/, 'malicious_list', 'malicious-address list', 'LEEWAY_MALICIOUS_LIST', 'deny'],
  [/^counterparty is flagged/, 'reputation', 'reputation', 'GoPlus address security', 'deny'],
  [/^the spend ledger/, 'ledger', 'ledger integrity', 'ledger', 'deny'],
  [/^above per-transaction limit/, 'per_tx', 'per-transaction limit', 'LEEWAY_PER_TX_LIMIT_USD', 'needs_approval'],
  [/^above remaining daily budget/, 'daily', 'daily budget', 'LEEWAY_DAILY_LIMIT_USD', 'needs_approval'],
  [/^above daily budget for/, 'counterparty_budget', 'counterparty budget', 'LEEWAY_COUNTERPARTY_LIMITS', 'needs_approval'],
  [/^owner requires approval/, 'owner_rule', 'owner approval rule', 'LEEWAY_REQUIRE_APPROVAL', 'needs_approval'],
  [/^contract call to a non-allowlisted contract/, 'strict_contract_calls', 'strict contract calls', 'LEEWAY_STRICT_CONTRACT_CALLS / LEEWAY_CONTRACT_ALLOWLIST', 'needs_approval'],
  [/^look-alike address/, 'lookalike', 'look-alike recipient', 'LEEWAY_LOOKALIKE_PREFIX / LEEWAY_LOOKALIKE_SUFFIX', 'needs_approval'],
  [/^more than \d+ (micro-payments|transactions) in the last hour/, 'velocity', 'velocity limit', 'LEEWAY_MAX_TX_PER_HOUR / LEEWAY_MAX_MICRO_PER_HOUR', 'needs_approval'],
  [/could not be priced/, 'unpriced', 'unpriced value', 'simulation', 'needs_approval'],
  [/^grants a token allowance|^changes ownership/, 'allowance_or_authority', 'allowance or authority change', 'simulation', 'needs_approval'],
  [/could not measure|could not be traced|not every recipient|reputation unavailable|dropped by more than/, 'simulation_unknown', 'unknown outflow', 'simulation', 'needs_approval'],
  [/^micro-payments today: .* micro daily cap/, 'micro_daily', 'micro daily cap', 'LEEWAY_MICRO_DAILY_USD', 'needs_approval'],
  [/^within micro-payment allowance/, 'micro_allowance', 'micro-payment allowance', 'LEEWAY_MICRO_ALLOWANCE_USD', 'allow'],
  [/^moves no priced value/, 'no_value', 'no USD value', '-', 'allow'],
  [/^within all limits/, 'within_limits', 'within all limits', '-', 'allow'],
];
export const OWN_RULES = Object.freeze(OWN.map((r) => r[1]));
const ALL = [...OWN, ...SERVER];

/** The rule behind one reason: { rule, name, setting, effect, reason, policyRule? }. */
export function ruleOf(reason) {
  const s = String(reason);
  const r = ALL.find(([re]) => re.test(s));
  if (!r) return { rule: 'other', name: 'other', setting: '-', effect: null, reason: s };
  const out = { rule: r[1], name: r[2], setting: r[3], effect: r[4], reason: s };
  if (r[1] === 'policy_file') { out.policyRule = r[0].exec(s)[1]; out.effect = /\(deny\)$|^policy rule "[^"]+": deny\b/.test(s) ? 'deny' : 'needs_approval'; }
  return out;
}
/** The server table alone (for the test: the Lab's own entries must only take reasons it calls "other"). */
export function serverRuleOf(reason) {
  const r = SERVER.find(([re]) => re.test(String(reason)));
  return r ? r[1] : 'other';
}
/** The rules that decided (their effect is the decision) and the others (server/src/replay.js decidedBy, same rule). */
export function decidedBy(decision, reasons) {
  const all = (reasons || []).map(ruleOf);
  const deciding = all.filter((r) => r.effect === decision);
  return { deciding: deciding.length ? deciding : all.filter((r) => r.effect !== 'allow' || decision === 'allow'), others: deciding.length ? all.filter((r) => r.effect !== decision) : [] };
}
/** The LEEWAY_* settings a rule's setting names. */
export const settingKeys = (setting) => String(setting ?? '').match(/LEEWAY_[A-Z0-9_]+/g) ?? [];
/** A short label for a rule, for summaries ("denylisted host"). */
export const SHORT = Object.freeze({
  denylist: 'denylisted host', allowlist: 'not on the allowlist', per_tx: 'above the per-payment limit', daily: 'daily limit reached', counterparty_budget: 'merchant budget reached',
  owner_rule: 'approval required', velocity: 'hourly limit', micro_daily: 'micro daily cap', lookalike: 'look-alike address', new_recipient: 'new recipient', policy_file: 'policy file rule',
  hard_cap: 'above the hard cap', screening: 'screening list', malicious_list: 'malicious-address list', reputation: 'flagged address', stop: 'spending stopped', unpriced: 'unpriced value',
});
