// Tool profiles: expose only the tools a deployment needs. Every tool an agent can see is context it
// spends and attack surface it carries (OWASP MCP Top 10: excessive tool exposure), so a first install
// should start with `readonly`.
//
//   LEEWAY_PROFILE=readonly   the 26 read-only tools: market, risk, simulation, policy, sessions, budget, ledger export, spend radar, intents, Leeway Verified, equity reads
//   LEEWAY_PROFILE=payments   readonly + x402_pay, wallet_info, approval / grant status and propose_intent
//   LEEWAY_PROFILE=full       all 36 tools (the default, for compatibility)
//   LEEWAY_TOOLS=a,b,c        an explicit list of tool names; replaces the profile
//
// LEEWAY_AGENT_SELF_STOP=1 adds stop_spending (the agent freezes its own spending; only the owner resumes) to every
// profile, readonly included. Off by default: then no profile has it and naming it in LEEWAY_TOOLS is a configuration error.
//
// 0.8 on-chain limits (LEEWAY_ONCHAIN_LIMITS=spend-permissions) add two tools, and only while the flag is on:
// onchain_limits (read-only status) in every profile, revoke_onchain_permission (the agent's kill switch: it
// signs a revokeAsSpender transaction) in payments and full, never in readonly. With the flag off they are not
// in any profile, and naming them in LEEWAY_TOOLS is a configuration error.
//
// An unknown profile or tool name is a configuration error: the server refuses to start (fail closed),
// it never falls back to exposing everything. Profiles only hide tools: the policy engine, strict
// contract calls, owner key and velocity limits apply exactly as before to whatever stays visible.
import { configErrors } from './config.js';

/**
 * Read-only market, risk, simulation, policy, budget, ledger, spend radar and intent tools (README "Read-only (22)"). `my_budget`
 * reads the calling agent's own remaining budget (multi-agent mode, agents.js; the global one otherwise), so every profile
 * has it. `list_intents` and `intent_status` only read intent mandates (the owner approves and ends them). `list_sessions` only reads
 * budget sessions: no tool can create, extend or end one (that takes the owner, through the CLI or
 * Telegram), so it belongs here and is visible in every profile. A future tool that creates or ends a
 * session goes in SESSION_WRITE_TOOLS instead: only in profiles that may pay (payments, full), never readonly.
 * `verified_statement` (Leeway Verified) returns the owner-signed policy statement so the agent can present it; it signs
 * nothing and only the owner can issue a statement. `verified_attest` returns a per-payment attestation built from the
 * ledger alone and signed with the issuer key; it writes nothing and in multi-agent mode covers the agent's own entries only.
 */
export const READ_TOOLS = ['get_price', 'trending_tokens', 'get_gas', 'get_balance', 'scan_token', 'swap_quote', 'simulate_tx', 'check_address', 'policy_check', 'policy_explain', 'x402_quote', 'spending_report', 'my_budget', 'list_sessions', 'list_intents', 'intent_status', 'verify_ledger', 'ledger_export', 'spend_report', 'radar_alerts', 'verified_statement', 'verified_attest'];
/** Equity Rails, all read-only. */
export const EQUITY_TOOLS = ['get_equity_quote', 'parity_check', 'market_hours', 'equity_policy_check'];
/** Execution and approvals: the only tools that can sign, plus approval / grant / wallet status. */
export const EXECUTION_TOOLS = ['wallet_info', 'send_transaction', 'execute_swap', 'x402_pay', 'list_allowances', 'revoke_allowance', 'approval_status', 'list_approvals', 'list_grants'];
/** Tools that create or end a budget session (none today: sessions are started and ended by the owner only). */
export const SESSION_WRITE_TOOLS = [];
/**
 * Tools that ask the owner for an intent mandate. `propose_intent` signs nothing and approves nothing (only the owner
 * approves, in Telegram or the CLI), but it writes a request the owner is notified about, so it is only in profiles that
 * may pay. `list_intents` and `intent_status` only read and are in READ_TOOLS.
 */
export const INTENT_WRITE_TOOLS = ['propose_intent'];
/** 0.8 on-chain limits, only with LEEWAY_ONCHAIN_LIMITS on: the read-only status and the agent's kill switch (signs). */
export const ONCHAIN_LIMIT_READ_TOOLS = ['onchain_limits'];
export const ONCHAIN_LIMIT_WRITE_TOOLS = ['revoke_onchain_permission'];
export const ONCHAIN_LIMIT_TOOLS = [...ONCHAIN_LIMIT_READ_TOOLS, ...ONCHAIN_LIMIT_WRITE_TOOLS];
/** Paid MCP tools (paidmcp.js), only with LEEWAY_PAID_MCP=preview: signs an x402 payment, so only where the agent may pay. */
export const PAID_MCP_TOOLS = ['x402_mcp_pay'];
/** x402 payments for the agent's own HTTP client (x402client.js), only with LEEWAY_X402_CLIENT=preview: signs an x402 payment, so only where the agent may pay. */
export const X402_CLIENT_TOOLS = ['x402_authorize', 'x402_authorize_outcome'];
/**
 * Portable owner-signed mandates (mandates.js), only with LEEWAY_MANDATES=preview: `list_mandates` only reads (the owner
 * issues and revokes mandates in a terminal, with the owner key), so it is in every profile while the flag is on.
 */
export const MANDATE_READ_TOOLS = ['list_mandates'];
/**
 * The agent's own stop (selfstop.js), only with LEEWAY_AGENT_SELF_STOP=1: `stop_spending` freezes every spend until the owner
 * resumes. It can only tighten (no tool resumes, shortens or lifts a stop), so it is in every profile while the flag is on,
 * readonly included: an agent that only reads can still be the one that notices a prompt injection.
 */
export const SELF_STOP_TOOLS = ['stop_spending'];
/** Every tool name tools.js can register, whatever the flags (the catalogue the drift test compares against). */
export const KNOWN_TOOLS = [...READ_TOOLS, ...EQUITY_TOOLS, ...EXECUTION_TOOLS, ...SESSION_WRITE_TOOLS, ...INTENT_WRITE_TOOLS, ...ONCHAIN_LIMIT_TOOLS, ...PAID_MCP_TOOLS, ...X402_CLIENT_TOOLS, ...MANDATE_READ_TOOLS, ...SELF_STOP_TOOLS];

/** True when LEEWAY_ONCHAIN_LIMITS turns the 0.8 on-chain limits on (same reading as onchainLimits.js; an unsupported value is reported there). */
export const onchainLimitsOn = (env = process.env) => !['', 'off', 'false', '0'].includes(String(env.LEEWAY_ONCHAIN_LIMITS ?? 'off').trim().toLowerCase());
/** True when LEEWAY_PAID_MCP=preview (same reading as paidmcp.js; an invalid value is reported there and counts as off). */
export const paidMcpPreview = (env = process.env) => String(env.LEEWAY_PAID_MCP ?? '').trim().toLowerCase() === 'preview';
/** True when LEEWAY_X402_CLIENT=preview (same reading as x402client.js; an invalid value is reported there and counts as off). */
export const x402ClientPreview = (env = process.env) => String(env.LEEWAY_X402_CLIENT ?? '').trim().toLowerCase() === 'preview';
/** True when LEEWAY_MANDATES=preview (same reading as mandates.js; an invalid value is reported there and counts as off). */
export const mandatesOn = (env = process.env) => String(env.LEEWAY_MANDATES ?? '').trim().toLowerCase() === 'preview';
/** True when LEEWAY_AGENT_SELF_STOP turns the agent's own stop tool on (1, on or true; anything else is off). */
export const agentSelfStopOn = (env = process.env) => ['1', 'on', 'true'].includes(String(env.LEEWAY_AGENT_SELF_STOP ?? '').trim().toLowerCase());

/**
 * The flags that add tools (on-chain limits, paid MCP, mandates, the agent's own stop), taken from `env`: what a per-agent
 * tool list or profile (agents.js) must be resolved with, so a registry agent sees the same flag-gated tools as the server.
 */
export const TOOL_FLAG_KEYS = ['LEEWAY_ONCHAIN_LIMITS', 'LEEWAY_PAID_MCP', 'LEEWAY_X402_CLIENT', 'LEEWAY_MANDATES', 'LEEWAY_AGENT_SELF_STOP'];
export const toolFlagEnv = (env = process.env) => Object.fromEntries(TOOL_FLAG_KEYS.filter((k) => env[k] != null).map((k) => [k, env[k]]));
/** The tool catalogue and profiles for an environment (the on-chain limit tools exist only with the flag on). */
export function catalogue(env = process.env) {
  const ol = onchainLimitsOn(env);
  const pm = paidMcpPreview(env);
  const xc = x402ClientPreview(env) ? X402_CLIENT_TOOLS : [];
  const md = mandatesOn(env) ? MANDATE_READ_TOOLS : [];
  const ss = agentSelfStopOn(env) ? SELF_STOP_TOOLS : [];
  const all = [...READ_TOOLS, ...md, ...EQUITY_TOOLS, ...EXECUTION_TOOLS, ...SESSION_WRITE_TOOLS, ...INTENT_WRITE_TOOLS, ...(ol ? ONCHAIN_LIMIT_TOOLS : []), ...(pm ? PAID_MCP_TOOLS : []), ...xc, ...ss];
  return {
    all,
    profiles: {
      readonly: [...READ_TOOLS, ...md, ...EQUITY_TOOLS, ...(ol ? ONCHAIN_LIMIT_READ_TOOLS : []), ...ss],
      payments: [...READ_TOOLS, ...md, ...EQUITY_TOOLS, 'x402_pay', 'wallet_info', 'approval_status', 'list_approvals', 'list_grants', ...SESSION_WRITE_TOOLS, ...INTENT_WRITE_TOOLS, ...(ol ? ONCHAIN_LIMIT_TOOLS : []), ...(pm ? PAID_MCP_TOOLS : []), ...xc, ...ss],
      full: all,
    },
  };
}
const base = catalogue();
export const ALL_TOOLS = base.all;
export const PROFILES = base.profiles;
export const DEFAULT_PROFILE = 'full';

/**
 * Resolves the visible tool set from the environment. Never throws: errors are returned, and the
 * tool set is empty when there is any error (fail closed).
 * @returns {{profile: string, source: string, tools: string[], errors: string[]}}
 */
export function resolveTools(env = process.env) {
  const rawTools = String(env.LEEWAY_TOOLS ?? '').trim();
  const rawProfile = String(env.LEEWAY_PROFILE ?? '').trim().toLowerCase();
  const { all: ALL, profiles: PROF } = catalogue(env);
  const errors = [];
  // own keys only: "constructor", "__proto__" or "toString" are not profiles (Object.hasOwn, not PROFILES[name])
  if (rawProfile && !Object.hasOwn(PROF, rawProfile)) errors.push(`LEEWAY_PROFILE="${env.LEEWAY_PROFILE}" is invalid: expected ${Object.keys(PROF).join(', ')}`);
  if (rawTools) {
    const names = rawTools.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const off = names.filter((n) => !ALL.includes(n) && ONCHAIN_LIMIT_TOOLS.includes(n));
    const offMd = names.filter((n) => !ALL.includes(n) && MANDATE_READ_TOOLS.includes(n));
    const offSs = names.filter((n) => !ALL.includes(n) && SELF_STOP_TOOLS.includes(n));
    const unknown = names.filter((n) => !ALL.includes(n) && !ONCHAIN_LIMIT_TOOLS.includes(n) && !MANDATE_READ_TOOLS.includes(n) && !SELF_STOP_TOOLS.includes(n));
    if (off.length) errors.push(`LEEWAY_TOOLS names ${off.join(', ')}, which exist${off.length > 1 ? '' : 's'} only with LEEWAY_ONCHAIN_LIMITS=spend-permissions`);
    if (offMd.length) errors.push(`LEEWAY_TOOLS names ${offMd.join(', ')}, which exists only with LEEWAY_MANDATES=preview`);
    if (offSs.length) errors.push(`LEEWAY_TOOLS names ${offSs.join(', ')}, which exists only with LEEWAY_AGENT_SELF_STOP=1`);
    if (unknown.length) errors.push(`LEEWAY_TOOLS has unknown tool name${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (valid: ${ALL.join(', ')})`);
    if (!names.length) errors.push('LEEWAY_TOOLS is set but lists no tool');
    const tools = errors.length ? [] : ALL.filter((n) => names.includes(n));
    return { profile: 'custom', source: 'LEEWAY_TOOLS', tools, errors };
  }
  const profile = rawProfile || DEFAULT_PROFILE;
  return { profile, source: rawProfile ? 'LEEWAY_PROFILE' : 'default', tools: errors.length || !Object.hasOwn(PROF, profile) ? [] : [...PROF[profile]], errors };
}

/** The tool set of this process, read once at start (after the config file was applied by index.js). */
export const activeTools = resolveTools();
configErrors.push(...activeTools.errors);
