// Policy as code: leeway.policy.json, a reviewed file of named rules that runs as the LAST layer of every policy
// decision. It can only restrict.
//
//   { "version": 1, "description": "...", "rules": [
//       { "name": "no-weekend-swaps", "when": { "action": "swap", "days": ["sat", "sun"] }, "effect": "deny" },
//       { "name": "data-apis", "when": { "action": "x402", "counterparty": "*.example.com" }, "effect": "allow",
//         "budget": { "per_tx_usd": 0.1, "daily_usd": 2, "over": "needs_approval" } } ] }
//
// Security invariant (every file, trusted or not): the file can only ADD restrictions on top of the environment and
// the defaults. A matching rule's effect is combined with the decision the environment policy already reached by
// taking the stricter of the two (deny > needs_approval > allow); "allow" is therefore a no-op that only shows up in
// the trace, and a budget can only park or deny more. Nothing in here can turn a deny into anything else, turn
// needs_approval into allow, raise a limit, add a grant or a session, or widen a list. Why not let a trusted file
// widen, like config.env? The file is meant to be reviewed like code and often lives in a repository checkout the
// agent can write; the only channel the agent cannot write is the MCP client config env, and that is where loosening
// stays. A monotone layer is also what makes `policy test` and `policy replay` meaningful: any file can be dropped
// in, tested and replayed without a review of whether it opens something up.
//
// Reading: LEEWAY_POLICY_FILE (environment only: config.env cannot set or redirect it), opened like config.env
// (O_NOFOLLOW, fstat on the descriptor, regular file, owner us or root, no group/other write bits, at most 64 KB)
// and parsed by a strict JSON parser: duplicate keys, unknown keys, trailing data, deep nesting, empty lists, unknown
// chains or action types, wildcards over public suffixes and malformed hosts, selectors or numbers are errors, and an
// error stops the server (fail closed). JSON only: YAML's implicit typing (no, on, 0x...) is a poor fit for a
// security file, and a hand-written strict subset would be one more parser to get wrong.
//
// Versions: "version": 1 files load exactly as before (same canonical form, same sha256). "version": 2 adds list
// membership ({ "in": [...], "not_in": [...] } on every list condition), the merchant and agent conditions, local
// time windows (hours + tz, IANA names through Intl, DST included) and weekly / monthly budgets (calendar or rolling,
// per counterparty or per agent), and the recipient condition ("recipient": "new" or "known": whether the counterparty
// and the recipients the agent named are known to the owner, policy.js recipientKnown; the same test as
// LEEWAY_NEW_RECIPIENT, so a file can refuse or park first payments without the environment setting). A version 1 file
// that uses any of them is refused with the reason, and an engine
// older than version 2 refuses a version 2 file ("version" must be 1): never a silent partial read.
//
// The engine itself (parser, schema, matching, budgets, the decision) is policy-core.js: isomorphic, so the site's
// policy playground runs the same file. This module builds it over the server's platform (viem selectors, node:crypto
// sha256, node:url hosts and the vendored Public Suffix List) and adds what only the server does: reading the file.
import crypto from 'node:crypto';
import { toFunctionSelector } from 'viem';
import { CHAINS, LATE_CHAINS } from './data.js';
import { canonCounterparty, counterpartyEntryError } from './config.js';
import { normSessionMerchant, sessionMerchantMatches } from './hosts.js';
import { readConfigFile, MAX_CONFIG_BYTES } from './configfile.js';
import { createPolicyCore } from './policy-core.js';

export {
  POLICY_VERSION, POLICY_VERSIONS, MAX_RULES, SINGLE_AGENT, ACTIONS, X402_INDEX_BOOL, X402_INDEX_RANGE, X402_INDEX_KEYS, X402_INDEX_FLAGS,
  EFFECTS, DAYS, stricter, rank, parseStrictJson, PROTOCOLS, HTTP_METHODS, LIST_CONDITIONS, BUDGET_WINDOWS, BUDGET_PER, canonTz, normIndexFacts, canonicalJson,
  normAgentId, localTime, calendarKey, calendarRange, historyDays, BUDGET_LIMITS, describeRule, ASSET_MAX, RECIPIENT_STATES,
} from './policy-core.js';

const core = createPolicyCore({
  chains: Object.keys(CHAINS), lateChains: LATE_CHAINS, canonCounterparty, counterpartyEntryError, normSessionMerchant, sessionMerchantMatches, toFunctionSelector,
  sha256Hex: (text) => crypto.createHash('sha256').update(text).digest('hex'), maxBytes: MAX_CONFIG_BYTES,
});
/** validatePolicy, parsePolicy, normAction, matchRule, applyRules, entryContext, methodSelector: see policy-core.js. */
export const { validatePolicy, parsePolicy, normAction, matchRule, applyRules, entryContext, methodSelector, fixtureInput, checkCase, unknownLateChains } = core;

/**
 * Reads and validates a policy file with the config file's safety checks. A path that does not exist is an error:
 * a configured policy that silently disappeared would drop its restrictions.
 * @returns {{file: string, doc: object|null, errors: string[], warnings: string[], mode: number|null}}
 */
export function loadPolicyFile(file, { platform = process.platform } = {}) {
  const out = { file, doc: null, errors: [], warnings: [], mode: null };
  if (/\.ya?ml$/i.test(file)) { out.errors.push(`${file}: the policy file is JSON only (see docs/POLICY.md)`); return out; }
  const r = readConfigFile(file, { platform, what: 'policy file' });
  out.mode = r.mode;
  out.warnings.push(...r.warnings.map((w) => w.replace('an untrusted file can only tighten settings', 'the policy file can only tighten settings')));
  if (!r.exists) { out.errors.push(`LEEWAY_POLICY_FILE: ${file} does not exist`); return out; }
  if (r.errors.length) { out.errors.push(...r.errors); return out; }
  const p = parsePolicy(r.text, file);
  return Object.assign(out, { doc: p.doc, errors: [...out.errors, ...p.errors], warnings: [...out.warnings, ...p.warnings] });
}

/** The policy file of this environment (LEEWAY_POLICY_FILE), or none. */
export function policyFileFromEnv(env = process.env) {
  const f = String(env.LEEWAY_POLICY_FILE ?? '').trim();
  if (!f) return { file: null, doc: null, errors: [], warnings: [], mode: null };
  const p = loadPolicyFile(f);
  p.warnings.push(...indexWarnings(p.doc, env));
  return p;
}
/** A restricting rule on x402_index while LEEWAY_X402_INDEX is unset: every fact is unknown, so it always applies. */
export function indexWarnings(doc, env = process.env) {
  const off = ['', 'off', 'none', 'false', '0', 'no'].includes(String(env.LEEWAY_X402_INDEX ?? '').trim().toLowerCase());
  const uses = (doc?.rules ?? []).filter((r) => r.when.x402_index && r.effect !== 'allow').map((r) => `"${r.name}"`);
  if (!off || !uses.length) return [];
  return [`rule${uses.length > 1 ? 's' : ''} ${uses.join(', ')} test${uses.length > 1 ? '' : 's'} x402_index but LEEWAY_X402_INDEX is not set: every fact is unknown, so ${uses.length > 1 ? 'they apply' : 'it applies'} to every x402 payment (fail closed)`];
}
