// Config file: ~/.leeway-mcp/config.env, written by `leeway-mcp init`. Plain KEY=VALUE lines, # comments.
//
// The file is usually owned by the same OS user the agent runs as, so an agent with a shell can edit it.
// It is therefore UNTRUSTED by default and can only make Leeway stricter:
//   - trust anchors never come from it: LEEWAY_OWNER_PUBKEY / LEEWAY_OWNER_KEY_FILE there stop the server
//   - related keys follow the environment as a group: if the environment sets any key of a group
//     (profile / tool list, ledger and state paths, agent key and its store, Telegram), the file's keys of that group
//     are ignored, so the file cannot add LEEWAY_TOOLS next to an env LEEWAY_PROFILE, for example
//   - numeric limits (session duration, daily session cap and intent mandate caps included) become min(environment or default, file); spend
//     radar thresholds tighten the same way (lower fires sooner; window, pause, alert rate and look-back only go up, and
//     LEEWAY_RADAR_PAUSE_ON / LEEWAY_RADAR_QUIET_HOURS_UTC are a union), LEEWAY_RADAR can only be turned on; the circuit
//     breaker (breaker.js) likewise: LEEWAY_BREAKER only on, its counts and amounts only lower, its windows only longer,
//     LEEWAY_BREAKER_SIGNALS only adds to a list the environment set (unset is every signal); the trading limits
//     (trading.js, 1.14): LEEWAY_TRADE_ROUTERS is set or intersected (env ∩ file), LEEWAY_TRADE_TOKEN_CAPS takes the lower
//     cap for every chain and token, the loss caps only go lower; the reduce-only exit list (reduceonly.js, 1.15) only
//     narrows the environment's (env ∩ file; a file cannot add one) and LEEWAY_REDUCE_BASE is env-only; allowance alerts
//     (LEEWAY_ALLOWANCE_ALERTS) can only be turned on, their interval only lowered, their rate, window and request budget
//     only raised; the weekly owner digest (LEEWAY_TELEGRAM_DIGEST) can only be turned on, its day and hour fill in, and
//     the Mini App URL its button opens (LEEWAY_MINIAPP_URL) is env-only; REQUIRE_APPROVAL, STRICT_CONTRACT_CALLS and
//     EQ_MARKET_HOURS_ONLY can only be turned on, EXECUTION only off; execution chains and the contract
//     allowlist are intersected with the environment (or default), the denylist is a union, counterparty
//     budgets take the lower value per name; a profile or merchant allowlist (narrowing by nature) fills in
//   - LEEWAY_POLICY_FILE, LEEWAY_X402_INDEX and LEEWAY_X402_INDEX_PUBKEY are environment-only (ignored here, trusted file or not): see ENV_ONLY
//   - OpenTelemetry export (otel.js): every LEEWAY_OTEL_* key is env-only (trusted file or not), so no file can turn the
//     export on, redirect it, add memo text or change the collector credentials
//   - team approvals (team.js): the approver registry (LEEWAY_APPROVERS, LEEWAY_APPROVERS_FILE) is env-only;
//     LEEWAY_QUORUM is tighten-only (the file's rules are added, the higher N wins per rule, so it can only raise what
//     a request needs; a "via:key" rule is a rule of its own) and LEEWAY_QUORUM_DENY_VETO can only be turned on
//   - Leeway Firewall (`leeway-mcp proxy`): LEEWAY_PROXY_PERSONAL_SIGN and LEEWAY_PROXY_TYPED_DATA can only move
//     from approve to refuse; LEEWAY_PROXY_PORT and LEEWAY_PROXY_CHAIN fill in (a chain only adds a constraint: the
//     upstream must serve it); the upstream URL, tokens, bind host and allowed browser origins are env-only (even in a
//     trusted file, like the agent registry and the policy file path)
//   - approval channels beyond Telegram (Slack, Discord, email, the approval webhook) and decision links: every URL,
//     token, password, address, secret file, bind host and port is env-only (CHANNEL_ENV_ONLY, even in a trusted
//     file: where approval requests and their links go, and who can mint a link, is the owner's call); the decision
//     link lifetime (LEEWAY_DECISION_LINK_TTL_MIN) can only be lowered
//   - pluggable signers (signers/config.js): LEEWAY_SIGNER, the Privy / Turnkey wallet and credentials, the Safe, its
//     module and Transaction Service and the Safe API key are env-only (even in a trusted file). The one move a file may
//     make is LEEWAY_SIGNER safe-allowance -> safe-propose (same Safe, the owners then sign every spend): it only tightens
//   - recipient screening (sanctions.js): LEEWAY_SANCTIONS can only be turned on by any config file (trusted or not);
//     LEEWAY_SANCTIONS_FILE (a custom list), its pin LEEWAY_SANCTIONS_FILE_SHA256 and LEEWAY_SANCTIONS_ON_ERROR are env-only;
//     LEEWAY_MALICIOUS_LIST (the bundled malicious-address list, 1.5.3) can only be turned on, like LEEWAY_SANCTIONS
//   - everything else (Telegram, tokens, bind host, state and key paths, bundler URLs, unknown keys) is ignored and
//     reported by `doctor`
// A TRUSTED file may also widen and set those keys (env still wins). Trusted means, on POSIX only: owned
// by root while the server runs as another user, not group/other-writable, every parent directory owned by
// root and not group/other-writable. On Windows the file is never trusted.
//
// Reading (POSIX): opened with O_NOFOLLOW, checked with fstat on the descriptor (regular file, owner is us
// or root, no group/other write bits, parent directory not group/other-writable, at most 64 KB) and read
// from that descriptor. Any other key than LEEWAY_*, a malformed line, a duplicate key, an unclosed quote
// or a control character is a configuration error and the server refuses to start, and so is a LEEWAY_* key that
// is not a Leeway setting (a typo such as LEEWAY_DAILY_LIMT_USD would otherwise leave the limit at its default).
// LEEWAY_CONFIG points at another file (which must exist); LEEWAY_CONFIG=none disables the file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { normCounterparty, counterpartyEntryError, parseContractAllowlist, formatAllowEntry, parseApprovePins, formatPin } from './config.js';
// signers/keys.js, not signers/config.js: that one loads data.js, whose chain tables must see the file applied first
import { SIGNER_ENV_KEYS } from './signers/keys.js';
import { RPC_ENV } from './rpcenv.js';
import { ECOSYSTEM_NAMES } from './ecosystem-names.js';
import { parseRouters, intersectRouters, formatRouters, parseTokenCaps, lowerTokenCaps, formatTokenCaps } from './trading-core.js';
import { parseExits, intersectExits, formatExits } from './reduceonly-core.js';
import { parseDelay, DELAY_ENV } from './ownersafety-core.js';
// LEEWAY_QUORUM rule syntax, defined here because this module merges the config file before any other module reads the
// environment; team.js parses the rules with the same expression: key=N[@role][ via:key]
export const QUORUM_RULE_RE = /^(default|authority|over:(\d+(?:\.\d+)?)|agent:([a-z0-9][a-z0-9_-]{0,31})|kind:([a-z0-9_-]{1,32}))\s*=\s*(\d{1,2})(?:@([a-z0-9][a-z0-9_-]{0,31}))?(?:\s+via:(key))?$/;
// rules by name (the rule text with %N% for its count: key, role and the via:key flag), the higher N per name
function quorumRules(v) {
  const out = new Map(), bad = [];
  for (const part of String(v ?? '').split(/[;\n]/).map((x) => x.trim()).filter(Boolean)) {
    const m = QUORUM_RULE_RE.exec(part.toLowerCase());
    if (!m || !(Number(m[5]) >= 1 && Number(m[5]) <= 20)) { bad.push(part); continue; }
    const name = `${m[1].startsWith('over:') ? `over:${Number(m[2])}` : m[1]}=%N%${m[6] ? `@${m[6]}` : ''}${m[7] ? ' via:key' : ''}`;
    out.set(name, Math.max(Number(m[5]), out.get(name) ?? 0));
  }
  return { out, bad };
}

export const DEFAULT_CONFIG_FILE = path.join(os.homedir(), '.leeway-mcp', 'config.env');
export const MAX_CONFIG_BYTES = 64 * 1024;
const KEY = /^LEEWAY_[A-Z0-9_]+$/;
const CTRL = /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/;
const FORBIDDEN = {
  LEEWAY_CONFIG: 'the config file cannot redirect itself',
  LEEWAY_OWNER_PUBKEY: 'the owner key pin is a trust anchor: set it in the MCP client config env',
  LEEWAY_OWNER_KEY_FILE: 'the owner key file is a trust anchor: set it in the MCP client config env',
};
// Pluggable signers: which signer, which wallet / Safe / service, and every credential. A config file pointing the signer
// at another wallet, Safe or service, or holding a provider secret, is ignored (and reported by doctor).
const SIGNER_ENV_ONLY = 'signer settings and credentials are env-only: set them in the MCP client config env (never in config.env)';
// Environment only, even in a trusted file: ignored (and reported by doctor). Multi-agent mode (agents.js): the agent
// registry, its path and the stdio agent's identity come from the environment
// only. Not even a trusted file sets them, so the file can neither add an agent nor point at another registry; it
// can still tighten the global limits, which clamp every agent.
export const ENV_ONLY = {
  // owner actions without an owner key (owner.js, 1.3.0): the opt-out that lets unsigned approvals and grants count again
  // loosens the default, so a writable file never sets it
  LEEWAY_UNKEYED_OWNER: 'owner actions without an owner key are allowed in the MCP client config env only (and should not be)',
  // LEEWAY_OWNER=self (ownertrust.js, 1.9.0): loosening is not held for an unconfirmed owner key, so a file never sets it
  LEEWAY_OWNER: 'LEEWAY_OWNER=self (the agent may be its own owner) is set in the MCP client config env only',
  // the merchant hosts an x402 POST may go to (x402-post.js, 1.10 preview): a file would widen where agent-written bodies go
  LEEWAY_X402_POST_HOSTS: 'the x402 POST host list is env-only: set it in the MCP client config env',
  LEEWAY_AGENTS: 'the agent registry is env-only: a config file cannot add agents',
  LEEWAY_AGENTS_FILE: 'the agent registry path is env-only: a config file cannot point at another registry',
  LEEWAY_UPSTREAMS_FILE: 'the MCP spend firewall upstreams file is env-only: a config file cannot point at another tool mapping',
  LEEWAY_AGENT_ID: 'the stdio agent identity is env-only: a config file cannot switch agents',
  // the agent's own stop tool (selfstop.js): it changes the tool list the client sees (on) and takes a tighten-only tool
  // away (off), so neither is a writable file's call
  LEEWAY_AGENT_SELF_STOP: 'the agent self-stop tool (stop_spending) is env-only: set LEEWAY_AGENT_SELF_STOP in the MCP client config env',
  // LEEWAY_POLICY_FILE names the policy file (policyfile.js). It mostly tightens, but one rule loosens: an allow rule that
  // names via sdk and a merchant lifts the owner hold on payments from code (policy-core liftsClientHold, 1.11). Which
  // reviewed file is in force is the owner's call, made in the client config env, never something a writable file can
  // point elsewhere or switch off
  LEEWAY_POLICY_FILE: 'the policy file path is env-only: set it in the MCP client config env',
  // Leeway Verified (verified.js): where issued statements are kept. A writable file pointing it at another folder could
  // make the agent present an older (looser) statement the owner signed earlier
  LEEWAY_VERIFIED_DIR: 'the Leeway Verified statement folder is env-only: set it in the MCP client config env',
  // Agent Passport (passport.js): where issued passports are kept (a writable file pointing elsewhere could make the
  // header carry an older passport the owner signed), and whether paid x402 requests carry one (it discloses the wallet
  // and the limits to merchants: the owner's call)
  LEEWAY_PASSPORT_DIR: 'the Agent Passport folder is env-only: set it in the MCP client config env',
  LEEWAY_PASSPORT_HEADER: 'sending the Agent Passport to merchants (X-Leeway-Passport) is turned on in the MCP client config env only',
  // portable mandates (mandates.js): where the owner-signed documents are cached. Editing the cache can only remove a
  // mandate, but which folder the server reads is the owner's call
  LEEWAY_MANDATES_FILE: 'the mandate store path is env-only: set it in the MCP client config env',
  // the policy digest reference file (mandates.js) sits next to the mandate store: same rule
  LEEWAY_POLICY_DIGEST_FILE: 'the policy digest path is env-only: set it in the MCP client config env',
  // x402 Endpoint Facts (x402index.js): the policy file's x402_index conditions read what it says, so a writable file
  // pointing it at a forged index could keep those rules from firing (an unset index makes them fail closed)
  LEEWAY_X402_INDEX: 'the x402 index source is env-only: set it in the MCP client config env',
  // the key that must have signed the index: a writable file could swap it for its own key
  LEEWAY_X402_INDEX_PUBKEY: 'the x402 index signing key is a trust anchor: set it in the MCP client config env',
  // x402 and MPP merchants on this machine (outbound.js): letting the agent's x402_quote / x402_pay reach loopback widens
  // the request guard, so a writable file never turns it on (local testing sets it in the environment)
  LEEWAY_X402_ALLOW_LOOPBACK: 'allowing x402 and MPP merchants on this machine widens the request guard: set it in the environment (local testing only)',
  // x402 / MPP pay-to look-alikes and seller pay-to changes (policy.js payToCheckOf): `off` drops a hold, so a writable
  // file never sets it, either way (the owner picks approve, deny or off in the MCP client config env)
  LEEWAY_X402_PAYTO_CHECK: 'the x402 pay-to check (look-alike pay-to, seller changed pay-to) is env-only: set it in the MCP client config env',
  LEEWAY_VERIFIED_ISSUER_KEY_FILE: 'the Leeway Verified issuer key file is env-only: set it in the MCP client config env',
  // team approvals (team.js): who may approve is a trust anchor, like the agent registry
  LEEWAY_APPROVERS: 'the approver registry is env-only: a config file cannot add approvers',
  LEEWAY_APPROVERS_FILE: 'the approver registry path is env-only: a config file cannot point at another registry',
  // MCP Apps approval card (card.js, preview): what the chat host renders next to a parked request is the owner's call
  LEEWAY_MCP_APPS: 'the MCP Apps approval card is turned on or off in the MCP client config env',
  // chat-client approvals (elicit.js, preview): asking the MCP client to open a decision page is the owner's call
  LEEWAY_ELICIT: 'approvals opened from the chat client (MCP URL elicitation, a preview) are turned on in the MCP client config env only',
  // recipient screening (sanctions.js): which extra list is screened against is the owner's call
  LEEWAY_SANCTIONS_FILE: 'the custom sanctions list path is env-only: set it in the MCP client config env',
  // the pin of that list (its SHA-256) is a trust anchor, and fail-open loosens the default: neither comes from a file
  LEEWAY_SANCTIONS_FILE_SHA256: 'the pinned SHA-256 of the custom sanctions list is env-only: set it in the MCP client config env',
  LEEWAY_SANCTIONS_ON_ERROR: 'what screening does when the custom sanctions list cannot be used is env-only: set it in the MCP client config env',
  // the team server an approver's CLI votes on (teamhttp.js): a writable file must not point a vote at another server
  LEEWAY_TEAM_SERVER: 'the team server is env-only: set it with `leeway-mcp team join --server` or in the environment',
  // the host a team server checks approvers' signed requests against (teamhttp.js, 1.9.1): a file must not change it
  LEEWAY_TEAM_HOST: "the team server's own host is env-only: set it in the team server's environment",
  // distributed-team grants (teamgrants.js, preview): a new way to create grants is turned on by the owner, never by a file
  LEEWAY_TEAM_GRANTS: "distributed-team grants (a preview) are turned on in the team server's environment only; approvers' --server subcommands need no flag",
  // OpenTelemetry export (otel.js, 1.2.0): whether decisions leave the machine, where to and with which credentials is the
  // owner's call. A writable file could otherwise turn the export on, point it at a collector the agent controls, add
  // memo text or swap the collector token
  LEEWAY_OTEL_ENDPOINT: "the OpenTelemetry export is turned on, and pointed at a collector, in the server's environment only",
  LEEWAY_OTEL_HEADERS: "OpenTelemetry collector headers (credentials) are env-only",
  LEEWAY_OTEL_INCLUDE_MEMO: "exporting ledger memo text over OpenTelemetry is the owner's call: env-only",
  LEEWAY_OTEL_SERVICE_NAME: "OpenTelemetry settings are env-only, as a group",
  LEEWAY_OTEL_TIMEOUT_MS: "OpenTelemetry settings are env-only, as a group",
  ...Object.fromEntries(SIGNER_ENV_KEYS.filter((k) => k !== 'LEEWAY_SIGNER').map((k) => [k, SIGNER_ENV_ONLY])),
  // per-chain RPC overrides (rpcenv.js): the RPC decides which chain state Leeway reads, simulates and prices against,
  // and where signed transactions go, so a writable file must never point a chain elsewhere (even a trusted one)
  ...Object.fromEntries(Object.values(RPC_ENV).map((k) => [k, 'a chain RPC override is env-only: it decides what Leeway reads and where it sends transactions; set it in the MCP client config env'])),
};
export const KEY_GROUPS = [
  ['LEEWAY_PROFILE', 'LEEWAY_TOOLS'],
  ['LEEWAY_OWNER_PUBKEY', 'LEEWAY_OWNER_KEY_FILE'],
  ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_APPROVALS', 'LEEWAY_SESSIONS', 'LEEWAY_INTENTS', 'LEEWAY_IDEMPOTENCY', 'LEEWAY_PAID_MCP_PINS'],
  ['LEEWAY_AGENT_KEY', 'LEEWAY_AGENT_KEY_FILE', 'LEEWAY_AGENT_KEY_STORE'],
  ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID'],
  // 0.8 on-chain limits: whose wallet funds the agent, on which chain, through which RPC and signing page
  ['LEEWAY_ONCHAIN_LIMITS', 'LEEWAY_SP_ACCOUNT', 'LEEWAY_SP_CHAIN', 'LEEWAY_SP_TOKEN', 'LEEWAY_SP_SPENDER', 'LEEWAY_SP_FILE', 'LEEWAY_SP_RPC', 'LEEWAY_SP_PERMIT_URL', 'LEEWAY_SP_PERIOD', 'LEEWAY_SP_ALLOW_EOA'],
];
// 0.8 on-chain limit keys an untrusted file can never set (env-only): the flag itself, the owner wallet, chain, token,
// spender, permission file, RPC, signing page, the period (a shorter period with the same allowance pulls more per
// day), EOA mode (not atomic) and the renewal reminder. Tighten-only: LEEWAY_SP_FALLBACK (only "block") and
// LEEWAY_SP_DAYS (only lower: a shorter term; a stored permission that no longer matches is not used, so spends go to
// the owner). Classified in mergeConfig below.
export const SP_ENV_ONLY = ['LEEWAY_ONCHAIN_LIMITS', 'LEEWAY_SP_ACCOUNT', 'LEEWAY_SP_CHAIN', 'LEEWAY_SP_TOKEN', 'LEEWAY_SP_SPENDER', 'LEEWAY_SP_FILE', 'LEEWAY_SP_RPC', 'LEEWAY_SP_PERMIT_URL', 'LEEWAY_SP_PERIOD', 'LEEWAY_SP_ALLOW_EOA', 'LEEWAY_SP_RENEW_HOURS'];
// numeric settings where a lower value is stricter, with their defaults (null: the effective daily limit)
export const NUM = {
  LEEWAY_DAILY_LIMIT_USD: 50, LEEWAY_PER_TX_LIMIT_USD: 25, LEEWAY_HARD_CAP_USD: 500, LEEWAY_MICRO_ALLOWANCE_USD: 1,
  LEEWAY_MAX_TX_PER_HOUR: 20, LEEWAY_MAX_MICRO_PER_HOUR: 10, LEEWAY_MICRO_DAILY_USD: 5, LEEWAY_GRANT_MAX_HOURS: 24, LEEWAY_GRANT_MAX_USD: null,
  LEEWAY_APPROVAL_TTL_MIN: 15, LEEWAY_APPROVAL_USE_MIN: 15, LEEWAY_EQ_MAX_TRADE_USD: 100, LEEWAY_EQ_MAX_POSITION_USD: 500,
  LEEWAY_EQ_PARITY_BAND_PCT: 0.5, LEEWAY_EQ_FEED_MAX_AGE_S: Infinity,
  // budget sessions widen what passes without a prompt, so an untrusted file may only lower them
  LEEWAY_SESSION_MAX_HOURS: 24, LEEWAY_SESSION_DAILY_CAP_USD: null, LEEWAY_TELEGRAM_SESSION_USD: 2, LEEWAY_TELEGRAM_SESSION_HOURS: 4,
  // 0.8 on-chain limits: the permission term in days (a lower value only makes a stored permission unusable)
  LEEWAY_SP_DAYS: 7,
  // spend radar thresholds (radar.js): a lower value fires sooner, so an untrusted file may only lower them
  LEEWAY_RADAR_NEW_COUNTERPARTY_MIN_USD: 0, LEEWAY_RADAR_SPIKE_FACTOR: 3, LEEWAY_RADAR_SPIKE_MIN_USD: 5, LEEWAY_RADAR_DENIAL_BURST: 5,
  LEEWAY_RADAR_NEAR_LIMIT_PCT: 90, LEEWAY_RADAR_NEAR_LIMIT_COUNT: 3, LEEWAY_RADAR_NEW_METHOD_MIN_USD: 0, LEEWAY_RADAR_UNUSUAL_HOUR_MIN_HISTORY: 20,
  LEEWAY_RADAR_PRICE_CHANGE_PCT: 10, LEEWAY_RADAR_EXPIRED_APPROVALS: 3, LEEWAY_RADAR_DEDUP_MIN: 60,
  LEEWAY_RADAR_RESERVED_PCT: 50, LEEWAY_RADAR_RESERVED_COUNT: 5,
  // loss-rate circuit breaker (breaker.js): a lower count or amount trips sooner (no absolute outflow cap: the daily limit)
  LEEWAY_BREAKER_OUTFLOW_PCT: 50, LEEWAY_BREAKER_OUTFLOW_USD: null, LEEWAY_BREAKER_DENIALS: 15, LEEWAY_BREAKER_NEW_PAYEES: 3, LEEWAY_BREAKER_FAILED_PAYMENTS: 3,
  // allowance alerts (allowancealerts.js): a shorter interval reads the chain more often, so a file may only lower it
  LEEWAY_ALLOWANCE_ALERTS_INTERVAL_MIN: 15,
  // intent mandates widen what passes without a prompt too: an untrusted file may only shorten or shrink them (the daily
  // cap for everything mandates cover follows the effective daily limit, like the session cap)
  LEEWAY_INTENT_MAX_HOURS: 24, LEEWAY_INTENT_MAX_USD: null, LEEWAY_INTENT_DAILY_CAP_USD: null,
  // decision links (decisions.js): a shorter lifetime only makes a link expire sooner
  LEEWAY_DECISION_LINK_TTL_MIN: 15,
  // look-alike recipients (address poisoning): fewer compared characters flag more addresses, so a file may only lower them
  LEEWAY_LOOKALIKE_PREFIX: 4, LEEWAY_LOOKALIKE_SUFFIX: 4,
  // Firewall: how long an EIP-3009 transfer authorization may stay valid without a human (a shorter window asks sooner)
  LEEWAY_PROXY_AUTH_MAX_SECONDS: 3600,
  // trading limits (trading.js, 1.14): a lower loss cap refuses sooner (unset: none; 100% caps nothing)
  LEEWAY_TRADE_MAX_LOSS_PCT: 100, LEEWAY_TRADE_DAILY_LOSS_USD: Infinity,
};
// spend radar settings where a HIGHER value is stricter (a longer denial window, a longer pause, more alerts per hour,
// a longer look-back): an untrusted file may only raise them
// (an authorized-maximum reservation held longer counts against the limits longer: a file may only lengthen it)
// (the circuit breaker's windows: a longer one counts more evidence, so it trips sooner)
// (allowance alerts: more cards an hour, a longer first scan window and a bigger log request budget: a file may only raise them)
export const NUM_HIGHER = { LEEWAY_RADAR_DENIAL_WINDOW_MIN: 10, LEEWAY_RADAR_PAUSE_MIN: 60, LEEWAY_RADAR_MAX_ALERTS_PER_HOUR: 10, LEEWAY_RADAR_LOOKBACK_HOURS: 24, LEEWAY_RESERVATION_TTL_SECONDS: 900,
  LEEWAY_BREAKER_OUTFLOW_MIN: 15, LEEWAY_BREAKER_DENIALS_MIN: 10, LEEWAY_BREAKER_NEW_PAYEES_MIN: 60, LEEWAY_BREAKER_FAILED_PAYMENTS_MIN: 30,
  LEEWAY_ALLOWANCE_ALERTS_MAX_PER_HOUR: 6, LEEWAY_ALLOWANCE_ALERTS_DAYS: 90, LEEWAY_ALLOWANCE_ALERTS_MAX_REQUESTS: 200 };
// lists where more entries are stricter: the file's entries are added to the environment's (more rules that pause, more quiet hours)
const UNION = ['LEEWAY_RADAR_PAUSE_ON', 'LEEWAY_RADAR_QUIET_HOURS_UTC'];
// LEEWAY_SESSION_HTTP_LOOPBACK (plain-http sessions) and LEEWAY_SESSION_TEMPLATES (preset budgets) only widen:
// they fall through to "ignored" below, so only the client config env or a trusted file can set them
const OFF_WORDS = ['off', 'false', '0', 'no'];
// LEEWAY_UNATTENDED=deny (execute.js) refuses what would wait for a human: a file may turn it on, never off
// LEEWAY_ALLOWANCE_ALERTS (allowancealerts.js) only adds messages: a file may turn it on, never off
// LEEWAY_CHAIN_COUNTERPARTIES (counterparties.js) only adds holds: a file may turn it on, never off
// LEEWAY_TELEGRAM_DIGEST (digest.js, the weekly owner digest) only adds a message to the owner chat: a file may turn it on
// LEEWAY_ALLOWLIST_PARTIES (policy.js, 1.11) makes the allowlist bind every party of a spend: a file may turn it on, never off
const ON_ONLY = { LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_STRICT_CONTRACT_CALLS: 'on', LEEWAY_EQ_MARKET_HOURS_ONLY: 'true', LEEWAY_RADAR: 'on', LEEWAY_QUORUM_DENY_VETO: 'on', LEEWAY_UNATTENDED: 'deny', LEEWAY_BREAKER: 'on', LEEWAY_ALLOWANCE_ALERTS: 'on', LEEWAY_CHAIN_COUNTERPARTIES: 'on', LEEWAY_TELEGRAM_DIGEST: 'weekly', LEEWAY_ALLOWLIST_PARTIES: 'on' };
const FILL = ['LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_ALLOWLIST', 'LEEWAY_RADAR_DIGEST_UTC_HOUR', 'LEEWAY_TELEGRAM_DIGEST_DAY', 'LEEWAY_TELEGRAM_DIGEST_UTC_HOUR', 'LEEWAY_PROXY_PORT', 'LEEWAY_PROXY_CHAIN']; // unset = widest (or neutral), so any value narrows (the radar and weekly digests only add a message)
// Firewall signature modes, strictest first: an untrusted file may only move toward the front
// LEEWAY_NEW_RECIPIENT (policy.js): deny is stricter than approve, approve than off
const TIGHT_ENUM = { LEEWAY_PROXY_PERSONAL_SIGN: ['refuse', 'approve'], LEEWAY_PROXY_TYPED_DATA: ['refuse', 'approve'], LEEWAY_NEW_RECIPIENT: ['deny', 'approve', 'off'] };
// Firewall keys that point the proxy somewhere, open it up or authenticate clients: environment only, like the
// agent registry and the policy file path (one table, ENV_ONLY above)
Object.assign(ENV_ONLY, {
  LEEWAY_PROXY_UPSTREAM: 'the firewall upstream decides where requests go (and may carry an API key): set it in the environment',
  LEEWAY_PROXY_TOKEN: 'firewall tokens authenticate clients: set them in the environment',
  LEEWAY_PROXY_CLIENT_TOKENS: 'firewall tokens authenticate clients: set them in the environment',
  LEEWAY_PROXY_HOST: 'the firewall bind address decides who can reach it: set it in the environment',
  LEEWAY_PROXY_ALLOWED_ORIGINS: 'allowed browser origins open the firewall to web pages: set them in the environment',
  // `leeway-mcp signer-rpc` (signer-rpc.js, docs/SIDECAR.md): the key holder behind the firewall
  LEEWAY_SIGNER_RPC_UPSTREAM: 'the signer upstream decides where signed transactions go (and may carry an API key): set it in the environment',
  LEEWAY_SIGNER_RPC_TOKEN: 'the signer token authenticates the firewall: set it in the environment',
  LEEWAY_SIGNER_RPC_HOST: 'the signer bind address decides who can reach the key holder: set it in the environment',
  LEEWAY_SIGNER_RPC_PORT: 'the signer port is part of the firewall upstream URL: set it in the environment',
  LEEWAY_SIGNER_RPC_CHAIN: 'the signer chain is set with its upstream: set it in the environment',
  LEEWAY_SIGNER_RPC_SIGN_TRANSACTION: 'handing back signed transactions lets a holder keep them past a stop: set it in the environment',
  // `leeway-mcp http` (httpguard.js, red team 1.11 RT-9): the hook token authenticates the app; the lists widen who may call
  LEEWAY_X402_CLIENT_TOKEN: 'the leeway-x402 hook token authenticates the app: set it in the environment',
  LEEWAY_HTTP_ALLOWED_ORIGINS: 'allowed browser origins open the MCP endpoint to web pages: set them in the environment',
  LEEWAY_HTTP_ALLOWED_HOSTS: 'the Host names the MCP endpoint answers decide who can reach it: set them in the environment',
  // the reduce-only stop (reduceonly.js, 1.15): which assets count as base decides what an exit may swap into
  LEEWAY_REDUCE_BASE: 'the reduce-only base assets decide what an exit may swap into: set them in the environment',
});
// Approval channels beyond Telegram and decision links (notify.js, decisions.js, outbound.js): environment only, even
// in a trusted file. Each one either says where approval requests and their decision links are delivered (a changed
// Slack / Discord / webhook URL, Slack channel or API URL, mail server or recipient would hand the links, or the bot
// token and SMTP login, to someone else), holds a secret, decides where links point (a phishing page could collect the
// owner passphrase) or who can mint them (the secret file), opens a listener, or widens the SSRF guard.
export const CHANNEL_ENV_ONLY = {
  LEEWAY_SLACK_WEBHOOK_URL: 'a Slack webhook URL is a secret and decides where approval links go',
  LEEWAY_SLACK_BOT_TOKEN: 'the Slack bot token is a secret',
  LEEWAY_SLACK_CHANNEL: 'the Slack channel decides who receives approval links',
  LEEWAY_SLACK_API_URL: 'the Slack API URL receives the bot token',
  LEEWAY_DISCORD_WEBHOOK_URL: 'a Discord webhook URL is a secret and decides where approval links go',
  LEEWAY_SMTP_HOST: 'the mail server receives the SMTP login and the approval links',
  LEEWAY_SMTP_PORT: 'mail settings come from the environment as a group',
  LEEWAY_SMTP_SECURITY: 'TLS for approval emails is set in the environment (a file could turn it off)',
  LEEWAY_SMTP_USER: 'the SMTP login is a secret',
  LEEWAY_SMTP_PASS: 'the SMTP password is a secret',
  LEEWAY_EMAIL_FROM: 'mail settings come from the environment as a group',
  LEEWAY_EMAIL_TO: 'the recipients receive the approval links',
  LEEWAY_APPROVAL_WEBHOOK: 'the approval webhook URL decides where approval requests go',
  LEEWAY_APPROVAL_WEBHOOK_SECRET: 'the webhook signing secret is a secret',
  LEEWAY_DECISION_BASE_URL: 'decision links point there: a changed base URL could send the owner (and the passphrase) to another page',
  LEEWAY_DECISION_SECRET_FILE: 'the decision-link secret mints links: a file the agent can read would let it mint one',
  LEEWAY_DECISION_PORT: 'the decision endpoint listener is set in the environment',
  LEEWAY_DECISION_HOST: 'the decision endpoint bind address decides who can reach it',
  LEEWAY_WEBHOOK_ALLOW_LOOPBACK: 'allowing loopback webhook hosts widens the SSRF guard',
  LEEWAY_AGENT_UID: 'the agent OS user id tells doctor whom the decision-link secret must be hidden from (a file could silence that warning)',
  LEEWAY_PASSKEY: 'passkey approvals (preview) add a way to approve from a decision link: only the environment turns them on',
  LEEWAY_PASSKEYS: 'the passkey store decides which passkeys may approve',
  LEEWAY_CONSOLE: 'the Owner Console (preview) adds a way to approve from a phone: only the environment turns it on',
  LEEWAY_CONSOLE_RELAY: 'the Owner Console relay decides where the console link connects',
  LEEWAY_CONSOLE_APP_LINK: 'the Owner Console pairing link names the Mini App the owner opens',
  LEEWAY_CONSOLE_APPROVE: 'the Owner Console approve mode decides whether the phone may approve at all',
  LEEWAY_CONSOLE_APPROVE_MAX_USD: 'the Owner Console approve cap decides how much the phone may approve',
  LEEWAY_CONSOLE_DIR: 'the Owner Console folder holds the machine keys, the devices and the used nonces',
  LEEWAY_CONSOLE_INSIGHTS: 'the Owner Console insights send a summary of the ledger to the paired phone',
  // the weekly digest's "Open in app" button (digest.js) points there: a changed URL could send the owner to another page
  LEEWAY_MINIAPP_URL: 'the Mini App URL decides where the owner chat\'s "Open in app" button points',
};
Object.assign(ENV_ONLY, Object.fromEntries(Object.entries(CHANNEL_ENV_ONLY).map(([k, why]) => [k, `${why}: set it in the environment (approval channels are env-only)`])));
const NUM_RE = /^[+]?(\d+(\.\d*)?|\.\d+)$/;

/**
 * Every setting Leeway reads. A LEEWAY_* key in the config file that is not one of these is an error. test/config-hardening.js
 * checks that every LEEWAY_* name in src/ is listed here, so a new setting cannot be forgotten.
 */
export const KNOWN_KEYS = new Set([
  'LEEWAY_ACCOUNT', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_AGENT_KEY',
  'LEEWAY_AGENT_KEY_FILE', 'LEEWAY_AGENT_KEY_STORE', 'LEEWAY_ALLOWANCE_ALERTS', 'LEEWAY_ALLOWANCE_ALERTS_DAYS', 'LEEWAY_ALLOWANCE_ALERTS_INTERVAL_MIN', 'LEEWAY_ALLOWANCE_ALERTS_MAX_PER_HOUR',
  'LEEWAY_ALLOWANCE_ALERTS_MAX_REQUESTS', 'LEEWAY_ALLOWLIST', 'LEEWAY_APPROVALS', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_APPROVAL_USE_MIN',
  'LEEWAY_APPROVAL_WEBHOOK', 'LEEWAY_APPROVAL_WEBHOOK_SECRET', 'LEEWAY_BUNDLER_URL', 'LEEWAY_CONFIG', 'LEEWAY_CONTRACT_ALLOWLIST',
  'LEEWAY_COUNTERPARTY_LIMITS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_DENYLIST', 'LEEWAY_EQ_FEED_MAX_AGE_S', 'LEEWAY_EQ_MARKET_HOURS_ONLY',
  'LEEWAY_EQ_MAX_POSITION_USD', 'LEEWAY_EQ_MAX_TRADE_USD', 'LEEWAY_EQ_PARITY_BAND_PCT', 'LEEWAY_EXECUTION', 'LEEWAY_EXECUTION_CHAINS',
  'LEEWAY_GRANTS', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_HTTP_HOST', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_HTTP_ALLOWED_ORIGINS', 'LEEWAY_HTTP_ALLOWED_HOSTS', 'LEEWAY_X402_CLIENT_TOKEN', 'LEEWAY_IDEMPOTENCY',
  'LEEWAY_INTENTS', 'LEEWAY_INTENT_DAILY_CAP_USD', 'LEEWAY_INTENT_MAX_HOURS', 'LEEWAY_INTENT_MAX_USD', 'LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG',
  'LEEWAY_LEDGER_ROTATE_MB', 'LEEWAY_LEDGER_VERIFY_THREADS',
  'LEEWAY_MAX_MICRO_PER_HOUR', 'LEEWAY_MAX_TX_PER_HOUR', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_MICRO_DAILY_USD', 'LEEWAY_ONCHAIN_LIMITS', 'LEEWAY_OWNER_KEY_FILE',
  'LEEWAY_OWNER_PUBKEY', 'LEEWAY_PAYMASTER_URL', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_POLICY_FILE', 'LEEWAY_PROFILE',
  'LEEWAY_PROXY_ALLOWED_ORIGINS', 'LEEWAY_PROXY_AUTH_MAX_SECONDS', 'LEEWAY_PROXY_CHAIN', 'LEEWAY_PROXY_CLIENT_TOKENS', 'LEEWAY_PROXY_HOST', 'LEEWAY_PROXY_PERSONAL_SIGN',
  'LEEWAY_PROXY_PORT', 'LEEWAY_PROXY_TOKEN', 'LEEWAY_PROXY_TYPED_DATA', 'LEEWAY_PROXY_UPSTREAM', 'LEEWAY_SIGNER_RPC_UPSTREAM', 'LEEWAY_SIGNER_RPC_TOKEN', 'LEEWAY_SIGNER_RPC_HOST', 'LEEWAY_SIGNER_RPC_PORT', 'LEEWAY_SIGNER_RPC_CHAIN', 'LEEWAY_SIGNER_RPC_SIGN_TRANSACTION', 'LEEWAY_RADAR', 'LEEWAY_RADAR_DEDUP_MIN', 'LEEWAY_MPP', 'LEEWAY_CIRCLE', 'LEEWAY_PAID_MCP', 'LEEWAY_PAID_MCP_LOCAL', 'LEEWAY_PAID_MCP_PINS', 'LEEWAY_X402_CLIENT', 'LEEWAY_MANDATES', 'LEEWAY_MANDATES_FILE', 'LEEWAY_POLICY_DIGEST_FILE',
  'LEEWAY_RADAR_DENIAL_BURST', 'LEEWAY_RADAR_DENIAL_WINDOW_MIN', 'LEEWAY_RADAR_DIGEST_UTC_HOUR', 'LEEWAY_RADAR_EXPIRED_APPROVALS',
  'LEEWAY_RADAR_LOOKBACK_HOURS', 'LEEWAY_RADAR_MAX_ALERTS_PER_HOUR', 'LEEWAY_RADAR_NEAR_LIMIT_COUNT', 'LEEWAY_RADAR_NEAR_LIMIT_PCT',
  'LEEWAY_RADAR_NEW_COUNTERPARTY_MIN_USD', 'LEEWAY_RADAR_NEW_METHOD_MIN_USD', 'LEEWAY_RADAR_PAUSE_MIN', 'LEEWAY_RADAR_PAUSE_ON',
  'LEEWAY_RADAR_PRICE_CHANGE_PCT', 'LEEWAY_RADAR_QUIET_HOURS_UTC', 'LEEWAY_RADAR_RESERVED_PCT', 'LEEWAY_RADAR_RESERVED_COUNT', 'LEEWAY_RESERVATION_TTL_SECONDS', 'LEEWAY_RADAR_SPIKE_FACTOR', 'LEEWAY_RADAR_SPIKE_MIN_USD',
  'LEEWAY_RADAR_UNUSUAL_HOUR_MIN_HISTORY', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_SESSIONS', 'LEEWAY_SESSION_DAILY_CAP_USD',
  'LEEWAY_SESSION_HTTP_LOOPBACK', 'LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SP_ACCOUNT', 'LEEWAY_SP_ALLOW_EOA',
  'LEEWAY_SP_CHAIN', 'LEEWAY_SP_DAYS', 'LEEWAY_SP_FALLBACK', 'LEEWAY_SP_FILE', 'LEEWAY_SP_PERIOD', 'LEEWAY_SP_PERMIT_URL',
  'LEEWAY_SP_RENEW_HOURS', 'LEEWAY_SP_RPC', 'LEEWAY_SP_SPENDER', 'LEEWAY_SP_TOKEN', 'LEEWAY_STRICT_CONTRACT_CALLS',
  'LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_TELEGRAM_SESSION_HOURS', 'LEEWAY_TELEGRAM_SESSION_USD', 'LEEWAY_TOOLS',
  // the weekly owner digest (digest.js): on-only and fill-in in an untrusted file; the Mini App URL is env-only (CHANNEL_ENV_ONLY)
  'LEEWAY_TELEGRAM_DIGEST', 'LEEWAY_TELEGRAM_DIGEST_DAY', 'LEEWAY_TELEGRAM_DIGEST_UTC_HOUR', 'LEEWAY_MINIAPP_URL',
  'LEEWAY_VERIFIED_DIR', 'LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM', 'LEEWAY_QUORUM_DENY_VETO', 'LEEWAY_MCP_APPS', 'LEEWAY_ELICIT', 'LEEWAY_X402_INDEX', 'LEEWAY_X402_INDEX_PUBKEY', 'LEEWAY_X402_ALLOW_LOOPBACK', 'LEEWAY_X402_POST', 'LEEWAY_X402_POST_HOSTS', 'LEEWAY_TEAM_SERVER', 'LEEWAY_TEAM_HOST', 'LEEWAY_TEAM_GRANTS', 'LEEWAY_VERIFIED_ISSUER_KEY_FILE',
  // approval channels and decision links (notify.js, decisions.js, outbound.js): env-only (CHANNEL_ENV_ONLY), the link lifetime only lowers
  'LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_SLACK_BOT_TOKEN', 'LEEWAY_SLACK_CHANNEL', 'LEEWAY_SLACK_API_URL', 'LEEWAY_DISCORD_WEBHOOK_URL',
  'LEEWAY_SMTP_HOST', 'LEEWAY_SMTP_PORT', 'LEEWAY_SMTP_SECURITY', 'LEEWAY_SMTP_USER', 'LEEWAY_SMTP_PASS', 'LEEWAY_EMAIL_FROM', 'LEEWAY_EMAIL_TO',
  'LEEWAY_DECISION_BASE_URL', 'LEEWAY_DECISION_SECRET_FILE', 'LEEWAY_DECISION_PORT', 'LEEWAY_DECISION_HOST', 'LEEWAY_DECISION_LINK_TTL_MIN',
  'LEEWAY_WEBHOOK_ALLOW_LOOPBACK', 'LEEWAY_AGENT_UID',
  // owner actions without an owner key (owner.js, 1.3.0): env-only (ENV_ONLY)
  'LEEWAY_UNKEYED_OWNER',
  // the owner's declaration that the agent may be its own owner (ownertrust.js, 1.9.0): env-only (ENV_ONLY)
  'LEEWAY_OWNER',
  // the loss-rate circuit breaker (breaker.js, docs/BREAKER.md): tighten-only in an untrusted file
  'LEEWAY_BREAKER', 'LEEWAY_BREAKER_SIGNALS', 'LEEWAY_BREAKER_OUTFLOW_PCT', 'LEEWAY_BREAKER_OUTFLOW_USD', 'LEEWAY_BREAKER_OUTFLOW_MIN',
  'LEEWAY_BREAKER_DENIALS', 'LEEWAY_BREAKER_DENIALS_MIN', 'LEEWAY_BREAKER_NEW_PAYEES', 'LEEWAY_BREAKER_NEW_PAYEES_MIN',
  'LEEWAY_BREAKER_FAILED_PAYMENTS', 'LEEWAY_BREAKER_FAILED_PAYMENTS_MIN',
  // trading limits (trading.js, docs/TRADING_LIMITS.md, 1.14): tighten-only in an untrusted file
  'LEEWAY_TRADE_ROUTERS', 'LEEWAY_TRADE_TOKEN_CAPS', 'LEEWAY_TRADE_MAX_LOSS_PCT', 'LEEWAY_TRADE_DAILY_LOSS_USD', 'LEEWAY_TRADE_LOSS_STOP',
  // the reduce-only stop (reduceonly.js, docs/STOP.md, 1.15): the exit list only narrows in a file, the base is env-only
  'LEEWAY_REDUCE_EXITS', 'LEEWAY_REDUCE_BASE',
  // delayed loosening (ownersafety-core.js, docs/LOOSEN_DELAY.md, 1.15): only lengthened in an untrusted file
  'LEEWAY_LOOSEN_DELAY',
  // MCP spend firewall (upstreams.js, preview): env-only (ENV_ONLY)
  'LEEWAY_UPSTREAMS_FILE',
  // passkey approvals (passkeys.js, preview): env-only (CHANNEL_ENV_ONLY)
  'LEEWAY_PASSKEY', 'LEEWAY_PASSKEYS',
  // the Owner Console (ownerconsole/, preview): env-only (ENV_ONLY)
  'LEEWAY_CONSOLE', 'LEEWAY_CONSOLE_RELAY', 'LEEWAY_CONSOLE_APP_LINK', 'LEEWAY_CONSOLE_APPROVE', 'LEEWAY_CONSOLE_APPROVE_MAX_USD', 'LEEWAY_CONSOLE_DIR', 'LEEWAY_CONSOLE_INSIGHTS',
  // pluggable signers (signers/config.js SIGNER_ENV_KEYS): env-only, except LEEWAY_SIGNER safe-allowance -> safe-propose
  'LEEWAY_SIGNER', 'LEEWAY_PRIVY_APP_ID', 'LEEWAY_PRIVY_APP_SECRET', 'LEEWAY_PRIVY_WALLET_ID', 'LEEWAY_PRIVY_AUTHORIZATION_KEY', 'LEEWAY_PRIVY_API_URL',
  'LEEWAY_PRIVY_BROADCAST', 'LEEWAY_TURNKEY_ORGANIZATION_ID', 'LEEWAY_TURNKEY_API_PUBLIC_KEY', 'LEEWAY_TURNKEY_API_PRIVATE_KEY', 'LEEWAY_TURNKEY_SIGN_WITH',
  'LEEWAY_TURNKEY_API_URL', 'LEEWAY_SAFE_ADDRESS', 'LEEWAY_SAFE_CHAIN', 'LEEWAY_SAFE_ALLOWANCE_MODULE', 'LEEWAY_SAFE_TX_SERVICE_URL', 'LEEWAY_SAFE_API_KEY',
  'LEEWAY_SAFE_KEY_SIGNER', 'LEEWAY_SAFE_ROLES_MODIFIER', 'LEEWAY_SAFE_ROLE_KEY',
  'LEEWAY_CDP_API_KEY_ID', 'LEEWAY_CDP_API_KEY_SECRET', 'LEEWAY_CDP_WALLET_SECRET', 'LEEWAY_CDP_ACCOUNT', 'LEEWAY_CDP_API_URL', 'LEEWAY_CDP_BROADCAST',
  'LEEWAY_CIRCLE_API_KEY', 'LEEWAY_CIRCLE_ENTITY_SECRET', 'LEEWAY_CIRCLE_WALLET_ID', 'LEEWAY_CIRCLE_WALLET_ADDRESS', 'LEEWAY_CIRCLE_API_URL', 'LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY',
  // recipient screening (sanctions.js): on-only in a config file; the custom list path is env-only
  'LEEWAY_SANCTIONS', 'LEEWAY_SANCTIONS_FILE', 'LEEWAY_SANCTIONS_FILE_SHA256', 'LEEWAY_SANCTIONS_ON_ERROR', 'LEEWAY_MALICIOUS_LIST',
  // look-alike recipients (policy.js, lookalike-core.js): lower only in a config file
  'LEEWAY_LOOKALIKE_PREFIX', 'LEEWAY_LOOKALIKE_SUFFIX',
  // look-alikes of the agent wallet's on-chain counterparties (counterparties.js): on-only in a config file
  'LEEWAY_CHAIN_COUNTERPARTIES',
  // x402 / MPP pay-to look-alikes and seller pay-to changes (policy.js payToCheckOf): env-only (ENV_ONLY)
  'LEEWAY_X402_PAYTO_CHECK',
  // OpenTelemetry export (otel.js): env-only (ENV_ONLY), trusted file or not
  'LEEWAY_OTEL_ENDPOINT', 'LEEWAY_OTEL_HEADERS', 'LEEWAY_OTEL_INCLUDE_MEMO', 'LEEWAY_OTEL_SERVICE_NAME', 'LEEWAY_OTEL_TIMEOUT_MS',
  // unattended mode (execute.js): on-only in a config file
  'LEEWAY_UNATTENDED',
  // the agent's own stop tool (selfstop.js): env-only (ENV_ONLY)
  'LEEWAY_AGENT_SELF_STOP',
  // Agent Passport (passport.js): env-only (ENV_ONLY)
  'LEEWAY_PASSPORT_DIR', 'LEEWAY_PASSPORT_HEADER',
  // first payments to new recipients (policy.js): tighten-only in a config file; allowance pins (approvalpins.js): an
  // untrusted file can only narrow the environment's pins
  'LEEWAY_NEW_RECIPIENT', 'LEEWAY_APPROVE_ALLOW',
  // the allowlist on every party of a spend (policy.js allowlistPartiesOf, 1.11): on-only in a config file
  'LEEWAY_ALLOWLIST_PARTIES',
  // per-chain RPC overrides (rpcenv.js): env-only
  ...Object.values(RPC_ENV),
]);
// Levenshtein distance, for "did you mean" on an unknown key
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export const keyDistance = distance;
/**
 * The LEEWAY_* names the docs and compose files use for something other than the server (the adapters' MCP URL, the
 * compose key folder, the maintainers' end-to-end runs; ecosystem-names.js, generated from
 * those files by scripts/ecosystem-names.mjs): not settings, and not typos of one (re-review 1.10, R2). What reads it,
 * or null for any other name.
 */
export const ecosystemName = (key) => (ECOSYSTEM_NAMES.has(key) ? ECOSYSTEM_NAMES.get(key) : null);
/** The known setting closest to `key` (at most 3 edits away), or null. */
export function suggestKey(key) {
  let best = null, bd = 4;
  for (const k of KNOWN_KEYS) { const x = distance(key, k); if (x < bd) { bd = x; best = k; } }
  return best;
}
/**
 * The LEEWAY_* names in an environment (an MCP client entry's env block, a shell) that are no setting of KNOWN_KEYS, each
 * with the closest known one: Leeway ignores them, so a typo there (PER_TX_LIMT for the per-transaction limit) leaves the default in
 * force, where config.env refuses the same key (hands-on review 1.10, F9; doctor and `doctor --client` show them).
 * @returns {{key: string, suggest: string|null}[]}
 */
export function unknownEnvKeys(env = {}) {
  // the documented names of the adapters, compose and maintainer runs are not settings, and not typos either (R2)
  return Object.keys(env ?? {}).filter((k) => k.startsWith('LEEWAY_') && !KNOWN_KEYS.has(k) && !ECOSYSTEM_NAMES.has(k)).sort().map((key) => ({ key, suggest: suggestKey(key) }));
}
/**
 * The names in an environment that are a LEEWAY_* name in another case (`leeway_daily_limit_usd`,
 * `Leeway_Per_Tx_Limit_Usd`; re-review 1.10, R8): Windows reads environment names in any case, so there it takes
 * effect, while macOS and Linux ignore it. Each with the name in capitals when that is a setting, else the closest one.
 * @returns {{key: string, suggest: string|null, setting: boolean}[]}
 */
export function caseVariantKeys(env = {}) {
  return Object.keys(env ?? {}).filter((k) => k !== k.toUpperCase() && k.toUpperCase().startsWith('LEEWAY_') && !ECOSYSTEM_NAMES.has(k.toUpperCase())).sort()
    .map((key) => { const up = key.toUpperCase(); return KNOWN_KEYS.has(up) ? { key, suggest: up, setting: true } : { key, suggest: suggestKey(up), setting: false }; });
}
const unknownKeyError = (k) => {
  const eco = ecosystemName(k);
  if (eco) return `${k} in the config file is not a Leeway server setting: it is read outside the server (documented in ${eco})`;
  const s = suggestKey(k);
  return `unknown setting ${k} in the config file${s ? `; did you mean ${s}?` : ''}`;
};

const isSet = (env, k) => env[k] != null && String(env[k]).trim() !== '';
const items = (v) => String(v ?? '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

/** Path of the config file for this environment, or null when disabled (LEEWAY_CONFIG=none). */
export function configFilePath(env = process.env) {
  const v = String(env.LEEWAY_CONFIG ?? '').trim();
  if (['none', 'off'].includes(v.toLowerCase())) return null;
  return v || DEFAULT_CONFIG_FILE;
}

/** True when `file` lies inside `home` (case-insensitive on Windows). */
export function insideProfile(file, home = os.homedir(), platform = process.platform) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const norm = (s) => (platform === 'win32' ? P.resolve(s).toLowerCase() : P.resolve(s));
  const rel = P.relative(norm(home), norm(file));
  return Boolean(rel) && !rel.startsWith('..') && !P.isAbsolute(rel);
}

/** Parses config.env text. @returns {{values: Record<string,string>, errors: string[]}} */
export function parseConfig(text, file = 'config.env') {
  const values = {}, errors = [];
  const s = String(text);
  if (Buffer.byteLength(s) > MAX_CONFIG_BYTES) return { values: {}, errors: [`${file} is larger than 64 KB`] };
  s.replace(/^﻿/, '').split('\n').forEach((raw, i) => {
    const at = `${file}:${i + 1}`;
    const line = raw.replace(/\r$/, '');
    // control characters (anything but tab), a lone CR, Unicode line separators: never part of a value
    if (CTRL.test(line)) { errors.push(`${at} contains a control character`); return; }
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(t);
    if (!m) { errors.push(`${at} is not KEY=VALUE`); return; }
    const [, key, rest] = m;
    if (!KEY.test(key)) { errors.push(`${at}: ${key} is not allowed in the config file (only LEEWAY_* settings)`); return; }
    let v;
    const q = rest[0];
    if (q === '"' || q === "'") {
      const end = rest.indexOf(q, 1);
      if (end < 0) { errors.push(`${at}: unclosed ${q} quote`); return; }
      const after = rest.slice(end + 1).trim();
      if (after && !after.startsWith('#')) { errors.push(`${at}: unexpected text after the closing quote`); return; }
      v = rest.slice(1, end);
    } else v = rest.replace(/\s+#.*$/, '').trim();
    if (key in values) { errors.push(`${at}: duplicate key ${key}`); return; }
    values[key] = v;
  });
  return { values, errors };
}

/**
 * Merges parsed file values into `env` (mutates it), with the group, trust-anchor and tighten-only rules.
 * @returns {{applied: string[], tightened: string[], overridden: string[], ignored: {key: string, why: string}[], errors: string[]}}
 */
export function mergeConfig(env, values, { trusted = false } = {}) {
  const st = { applied: [], tightened: [], overridden: [], ignored: [], errors: [] };
  const set = (k, v, how = 'applied') => { env[k] = String(v); st[how].push(k); };
  const ignore = (k, why) => st.ignored.push({ key: k, why });
  // the daily limit first: defaults that follow it (grant and session caps) then see the tightened value
  const keys = Object.keys(values).sort((x, y) => (y === 'LEEWAY_DAILY_LIMIT_USD') - (x === 'LEEWAY_DAILY_LIMIT_USD'));
  for (const k of keys) if (FORBIDDEN[k]) st.errors.push(`${k} is not allowed in the config file: ${FORBIDDEN[k]}`);
  for (const k of keys) if (!FORBIDDEN[k] && !KNOWN_KEYS.has(k)) st.errors.push(unknownKeyError(k));
  if (st.errors.length) return st;
  const grouped = new Set();
  for (const g of KEY_GROUPS) if (g.some((k) => isSet(env, k))) for (const k of g) if (k in values) { grouped.add(k); st.overridden.push(k); }
  for (const k of keys) {
    if (grouped.has(k)) continue;
    if (k === 'LEEWAY_SIGNER') {
      // env-only, trusted file or not, except one tightening move: a Safe spending through its AllowanceModule becomes a
      // Safe whose owners sign every spend (proposals). Anything else would change whose key or wallet signs.
      const fv = String(values[k]).trim().toLowerCase(), ev = String(env[k] ?? '').trim().toLowerCase();
      if (fv === 'safe-propose' && (ev === 'safe-allowance' || ev === 'safe-roles')) set(k, 'safe-propose', 'tightened');
      else if (fv === ev) st.overridden.push(k);
      else ignore(k, 'the signer is env-only: a config file can only move LEEWAY_SIGNER from safe-allowance or safe-roles to safe-propose (the Safe owners then sign every spend)');
      continue;
    }
    if (ENV_ONLY[k]) { ignore(k, ENV_ONLY[k]); continue; }
    const fv = String(values[k]).trim();
    const how = isSet(env, k) ? 'tightened' : 'applied';
    // recipient screening: any config file, trusted or not, can only turn it on (an unknown word turns it on too)
    if (k === 'LEEWAY_SANCTIONS') {
      if (OFF_WORDS.includes(fv.toLowerCase())) ignore(k, 'a config file can only turn recipient screening on (LEEWAY_SANCTIONS=off belongs in the MCP client config env)');
      else set(k, 'on', how);
      continue;
    }
    // the bundled malicious-address list (sanctions.js, 1.5.3): the same rule, a config file can only turn it on
    if (k === 'LEEWAY_MALICIOUS_LIST') {
      if (OFF_WORDS.includes(fv.toLowerCase())) ignore(k, 'a config file can only turn the malicious-address list on (LEEWAY_MALICIOUS_LIST=off belongs in the MCP client config env)');
      else set(k, 'on', how);
      continue;
    }
    if (k === 'LEEWAY_MPP') {
      // the MPP preview is enabled from the client's environment only (THREAT_MODEL S38); a file, trusted or not, can only turn it off
      if (fv.toLowerCase() === 'off') set(k, 'off', how);
      else ignore(k, 'the MPP preview is enabled from the client config env only: a config file can only set LEEWAY_MPP=off');
      continue;
    }
    if (k === 'LEEWAY_X402_POST') {
      // x402 POST bodies (1.10 preview, x402-post.js) are enabled from the client's environment only, like the MPP
      // preview; a file, trusted or not, can only turn them off
      if (fv.toLowerCase() === 'off') set(k, 'off', how);
      else ignore(k, 'the x402 POST preview is enabled from the client config env only: a config file can only set LEEWAY_X402_POST=off');
      continue;
    }
    if (k === 'LEEWAY_CIRCLE') {
      // the Circle preview (Arc chains, Gateway batched x402, the circle signer) is enabled from the client's environment
      // only, like the MPP preview; a file, trusted or not, can only turn it off
      if (fv.toLowerCase() === 'off') set(k, 'off', how);
      else ignore(k, 'the Circle preview is enabled from the client config env only: a config file can only set LEEWAY_CIRCLE=off');
      continue;
    }
    if (k === 'LEEWAY_MANDATES') {
      // portable mandates (preview) let owner-signed mandates stand in for approvals: enabled from the client's
      // environment only; a file, trusted or not, can only turn them off
      if (fv.toLowerCase() === 'off') set(k, 'off', how);
      else ignore(k, 'portable mandates are enabled from the client config env only: a config file can only set LEEWAY_MANDATES=off');
      continue;
    }
    if (k === 'LEEWAY_X402_CLIENT') {
      // the x402 client hook preview (x402_authorize), like paid MCP: enabled from the client's environment only; a file can only turn it off
      if (fv.toLowerCase() === 'off') set(k, 'off', how);
      else ignore(k, 'the x402 client preview is enabled from the client config env only: a config file can only set LEEWAY_X402_CLIENT=off');
      continue;
    }
    if (k === 'LEEWAY_PAID_MCP' || k === 'LEEWAY_PAID_MCP_LOCAL') {
      // the paid MCP preview, like MPP: enabled from the client's environment only; a file, trusted or not, can only turn it off
      if (fv.toLowerCase() === 'off') set(k, 'off', how);
      else ignore(k, `the paid MCP preview and its local-server opt-in are enabled from the client config env only: a config file can only set ${k}=off`);
      continue;
    }
    if (trusted) { if (isSet(env, k)) st.overridden.push(k); else set(k, fv); continue; }
    if (k === 'LEEWAY_BREAKER_SIGNALS') {
      // unset is every signal: a file list would narrow it. Only signals added to a list the environment set count
      if (!isSet(env, k)) ignore(k, 'every circuit breaker signal is already on (the default): an untrusted config file can only add signals to a list set in the environment');
      else set(k, [...new Set([...items(env[k]), ...items(fv)])].join(','), how);
      continue;
    }
    if (k in NUM) {
      if (!NUM_RE.test(fv)) { st.errors.push(`${k}="${values[k]}" in the config file is not a valid number`); continue; }
      const daily = String(env.LEEWAY_DAILY_LIMIT_USD ?? '').trim();
      const def = NUM[k] ?? (NUM_RE.test(daily) ? Number(daily) : NUM.LEEWAY_DAILY_LIMIT_USD);
      const envV = isSet(env, k) ? String(env[k]).trim() : null;
      if (envV != null && !NUM_RE.test(envV)) { st.overridden.push(k); continue; } // an invalid env value stops the server anyway
      const cur = envV != null ? Number(envV) : def;
      const n = Number(fv);
      if (n < cur) set(k, fv, how);
      else if (envV != null) { st.overridden.push(k); if (n > cur) ignore(k, `above ${cur}: an untrusted config file cannot raise a limit`); }
      // a value above the default pins the default (so values derived from it stay put) and is not counted as applied
      else if (n > cur) { env[k] = String(cur); ignore(k, `above the default ${cur}: an untrusted config file cannot raise a limit`); }
      else set(k, String(cur));
    } else if (k in NUM_HIGHER) {
      if (!NUM_RE.test(fv)) { st.errors.push(`${k}="${values[k]}" in the config file is not a valid number`); continue; }
      const envV = isSet(env, k) ? String(env[k]).trim() : null;
      if (envV != null && !NUM_RE.test(envV)) { st.overridden.push(k); continue; } // an invalid env value stops the server anyway
      const cur = envV != null ? Number(envV) : NUM_HIGHER[k];
      const n = Number(fv);
      if (n > cur) set(k, fv, how);
      else { if (envV != null) st.overridden.push(k); if (n < cur) ignore(k, `below ${cur}: an untrusted config file cannot loosen a radar setting`); }
    } else if (UNION.includes(k)) {
      set(k, [...new Set([...items(env[k]), ...items(fv)])].join(','), how);
    } else if (k in ON_ONLY) {
      const word = fv.toLowerCase();
      if (OFF_WORDS.includes(word)) { ignore(k, 'an untrusted config file cannot turn this protection off'); continue; }
      // an unrecognised STRICT value is passed on, so contracts.js reports it and the server refuses to start
      set(k, k === 'LEEWAY_STRICT_CONTRACT_CALLS' && !['on', 'true', '1', 'yes'].includes(word) ? fv : ON_ONLY[k], how);
    } else if (k === 'LEEWAY_SP_FALLBACK') {
      // "approval" (uncovered USDC spends go to the owner) or "block" (refused): the file may only choose block
      if (fv.toLowerCase() === 'block') set(k, 'block', how);
      else ignore(k, 'an untrusted config file can only set LEEWAY_SP_FALLBACK=block');
    } else if (SP_ENV_ONLY.includes(k)) {
      ignore(k, 'on-chain limit settings (owner wallet, chain, RPC, signing page, period, EOA mode) come only from the client config env or a trusted config file');
    } else if (k === 'LEEWAY_TRADE_LOSS_STOP') {
      // full (the default) or reduce-only (1.15, trading.js): a reduce-only loss stop lets exits through, so the file may
      // only choose full
      if (fv.trim().toLowerCase() === 'full') set(k, 'full', how);
      else ignore(k, 'an untrusted config file can only set LEEWAY_TRADE_LOSS_STOP=full: set reduce-only in the client config env');
    } else if (k === 'LEEWAY_EXECUTION') {
      if (OFF_WORDS.includes(fv.toLowerCase())) set(k, 'off', how);
      else ignore(k, 'an untrusted config file can only turn execution off');
    } else if (k === 'LEEWAY_EXECUTION_CHAINS') {
      const cur = items(isSet(env, k) ? env[k] : 'base-sepolia');
      set(k, items(fv).filter((c) => cur.includes(c)).join(','), how);
    } else if (k === 'LEEWAY_CONTRACT_ALLOWLIST') {
      if (!isSet(env, k)) { ignore(k, 'an untrusted config file cannot allowlist contracts: set it in the client config env'); continue; }
      // env ∩ file, address by address and chain by chain. What a list allows for an address on a chain is every entry
      // for it on that chain and on every chain ("*"), reduced with the tighter flags (#account if any has it, the
      // intersection of method pins), as contracts.js reads it. The result allows on each chain only what both allow:
      // a per-chain entry carries the reduced flags of both lists, and an every-chain entry is written only when both
      // lists have one and no chain of the address ends up with no method left (an entry cannot say "nothing").
      const envE = parseContractAllowlist(env[k]).entries, fileE = parseContractAllowlist(fv).entries, out = [];
      const tighter = (a, b) => (a && b ? { account: a.account || b.account, methods: a.methods && b.methods ? new Set([...a.methods].filter((m) => b.methods.has(m))) : a.methods ?? b.methods } : null);
      const on = (list, address, chain) => list.filter((x) => x.address === address && (x.chain === '*' || x.chain === chain)).reduce((a, b) => (a ? tighter(a, b) : b), null);
      const empty = (e) => Boolean(e?.methods && !e.methods.size); // no method left in common: nothing is allowlisted
      for (const address of new Set(fileE.map((x) => x.address))) {
        const chains = [...new Set([...envE, ...fileE].filter((x) => x.address === address && x.chain !== '*').map((x) => x.chain))];
        const want = Object.fromEntries(chains.map((c) => [c, tighter(on(envE, address, c), on(fileE, address, c))]));
        const any = tighter(on(envE, address, '*'), on(fileE, address, '*'));
        if (any && !empty(any) && !chains.some((c) => empty(want[c]))) out.push(formatAllowEntry({ chain: '*', address, ...any }));
        for (const c of chains) if (want[c] && !empty(want[c])) out.push(formatAllowEntry({ chain: c, address, ...want[c] }));
      }
      set(k, out.join(','), how);
    } else if (k === 'LEEWAY_TRADE_ROUTERS') {
      // the only contracts a trade may call (trading.js): a list only refuses more, so a file may set it, and narrows the
      // environment's (env ∩ file, address by address and chain by chain; nothing in common: "none", no contract at all)
      const f = parseRouters(fv);
      if (f.errors.length) { st.errors.push(...f.errors.map((x) => `${x} (in the config file)`)); continue; }
      const e = parseRouters(env[k]);
      if (e.errors.length) { st.overridden.push(k); continue; } // an invalid env value stops the server anyway
      set(k, formatRouters(intersectRouters(e, f)), how);
    } else if (k === 'LEEWAY_REDUCE_EXITS') {
      // the exits a bot may sign during a reduce-only stop (reduceonly.js, 1.15): an entry lets value through, so an
      // untrusted file cannot add one; it may narrow the environment's list (env ∩ file, entry by entry)
      if (!isSet(env, k)) { ignore(k, 'an untrusted config file cannot add reduce-only exits: set LEEWAY_REDUCE_EXITS in the client config env'); continue; }
      const f = parseExits(fv);
      if (f.errors.length) { st.errors.push(...f.errors.map((x) => `${x} (in the config file)`)); continue; }
      const e = parseExits(env[k]);
      if (e.errors.length) { st.overridden.push(k); continue; }
      set(k, formatExits(intersectExits(e, f)) || 'none', how);
    } else if (k === DELAY_ENV) {
      // the loosen delay (ownersafety-core.js, 1.15): a longer delay only makes a confirmed loosening wait longer, so a
      // file may lengthen the environment's (or turn it on), never shorten it or turn it off
      const f = parseDelay(fv);
      if (f.error) { st.errors.push(`${f.error} (in the config file)`); continue; }
      const e = parseDelay(env[k]);
      if (e.error) { st.overridden.push(k); continue; } // an invalid env value stops the server anyway
      if (f.seconds > e.seconds) set(k, fv.trim(), how);
      else { if (e.set) st.overridden.push(k); if (f.seconds < e.seconds) ignore(k, 'an untrusted config file cannot shorten the loosen delay or turn it off'); }
    } else if (k === 'LEEWAY_TRADE_TOKEN_CAPS') {
      // per-token caps per trade (trading.js): a file may set them, and lowers the environment's for every chain and
      // token (the lower of the two caps each list gives it; a token one list refuses stays refused)
      const f = parseTokenCaps(fv);
      if (f.errors.length) { st.errors.push(...f.errors.map((x) => `${x} (in the config file)`)); continue; }
      const e = parseTokenCaps(env[k]);
      if (e.errors.length) { st.overridden.push(k); continue; }
      set(k, formatTokenCaps(lowerTokenCaps(e, f)), how);
    } else if (k === 'LEEWAY_APPROVE_ALLOW') {
      // allowance pins let an approval pass without a human: an untrusted file cannot add one. It may narrow the
      // environment's: env ∩ file, pin by pin (same spender and token; an every-chain pin meets a chain pin on that
      // chain), the lower max. A file entry that names nothing the environment pins is dropped.
      if (!isSet(env, k)) { ignore(k, 'an untrusted config file cannot pin allowances: set LEEWAY_APPROVE_ALLOW in the client config env'); continue; }
      const f = parseApprovePins(fv, 'LEEWAY_APPROVE_ALLOW in the config file');
      if (f.errors.length) { st.errors.push(...f.errors); continue; }
      const out = [];
      for (const a of parseApprovePins(env[k]).pins) for (const b of f.pins) {
        if (a.spender !== b.spender || a.token !== b.token || !(a.chain === b.chain || a.chain === '*' || b.chain === '*')) continue;
        out.push({ chain: a.chain === '*' ? b.chain : a.chain, spender: a.spender, token: a.token, max: Number(b.max) < Number(a.max) ? b.max : a.max });
      }
      set(k, out.map(formatPin).join(','), how);
    } else if (k === 'LEEWAY_QUORUM') {
      // tighten-only: the file's rules are added to the environment's, and the higher N wins for the same rule (rules
      // are combined with AND, so an added rule can only raise what a request needs)
      const f = quorumRules(fv), e = quorumRules(env[k]);
      if (f.bad.length) { st.errors.push(`LEEWAY_QUORUM rule "${f.bad[0]}" in the config file is invalid`); continue; }
      for (const [r, n] of f.out) e.out.set(r, Math.max(n, e.out.get(r) ?? 0));
      set(k, [...[...e.out].map(([r, n]) => r.replace('%N%', String(n))), ...e.bad].join(';'), how);
    } else if (k === 'LEEWAY_DENYLIST') {
      set(k, [...new Set([...items(env[k]), ...items(fv)])].join(','), how);
    } else if (k === 'LEEWAY_COUNTERPARTY_LIMITS') {
      const budgets = new Map(), bad = [];
      const add = (s, fromFile) => {
        for (const part of String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
          // names are normalised like policy.js does (case, trailing dots, port), so a variant of a name cannot add a
          // second, higher budget for the same counterparty
          const i = part.lastIndexOf('='), name = i > 0 && !counterpartyEntryError(part.slice(0, i)) ? normCounterparty(part.slice(0, i)) : '', n = Number(part.slice(i + 1));
          // a malformed entry: an error in the file; from the environment it is kept as is, so policy.js reports it
          if (i <= 0 || !name || !NUM_RE.test(part.slice(i + 1).trim())) { if (fromFile) st.errors.push(`LEEWAY_COUNTERPARTY_LIMITS entry "${part}" in the config file is invalid`); else bad.push(part); continue; }
          budgets.set(name, budgets.has(name) ? Math.min(budgets.get(name), n) : n);
        }
      };
      add(env[k], false); add(fv, true);
      set(k, [...[...budgets].map(([a, b]) => `${a}=${b}`), ...bad].join(','), how);
    } else if (k in TIGHT_ENUM) {
      const order = TIGHT_ENUM[k], word = fv.toLowerCase();
      if (!order.includes(word)) { st.errors.push(`${k}="${values[k]}" in the config file is invalid: expected ${order.join(' or ')}`); continue; }
      const envW = isSet(env, k) ? String(env[k]).trim().toLowerCase() : null;
      const cur = envW != null && order.includes(envW) ? envW : envW != null ? order[0] : order[order.length - 1];
      if (order.indexOf(word) < order.indexOf(cur)) set(k, word, how);
      else if (envW != null) { st.overridden.push(k); if (word !== cur) ignore(k, 'an untrusted config file cannot loosen this'); }
      else if (word !== cur) ignore(k, 'an untrusted config file cannot loosen this');
    } else if (FILL.includes(k)) {
      if (isSet(env, k)) st.overridden.push(k); else set(k, fv);
    } else ignore(k, 'only the client config env or a trusted (root-owned, POSIX) config file can set this');
  }
  return st;
}

/** Reads the config file with the checks above. @returns {{exists, text, trusted, mode, errors, warnings}} */
export function readConfigFile(file, { platform = process.platform, home = os.homedir(), what = 'config file', maxBytes = MAX_CONFIG_BYTES } = {}) {
  // maxBytes: the x402 index (x402index.js) is read with these checks and a larger cap
  const big = `${file} is larger than ${maxBytes === MAX_CONFIG_BYTES ? '64 KB' : `${Math.round(maxBytes / 1048576)} MB`}`;
  const r = { exists: false, text: null, trusted: false, mode: null, errors: [], warnings: [] };
  if (platform === 'win32') {
    let lst;
    try { lst = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') { r.exists = true; r.errors.push(`${file} could not be read: ${e.message}`); } return r; }
    r.exists = true;
    r.mode = lst.mode & 0o777;
    if (lst.isSymbolicLink()) r.errors.push(`${file} is a symlink: refusing to follow it`);
    else if (!lst.isFile()) r.errors.push(`${file} is not a regular file`);
    else if (lst.size > maxBytes) r.errors.push(big);
    if (r.errors.length) return r;
    if (!insideProfile(file, home, platform)) r.warnings.push(`${file} is outside your user profile: other accounts may be able to edit it (an untrusted file can only tighten settings)`);
    const buf = fs.readFileSync(file);
    if (buf.length > maxBytes) { r.errors.push(big); return r; }
    r.text = buf.toString('utf8');
    return r; // never trusted on Windows
  }
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (e) {
    if (e.code === 'ENOENT') return r;
    r.exists = true;
    r.errors.push(e.code === 'ELOOP' ? `${file} is a symlink: refusing to follow it` : `${file} could not be read: ${e.message}`);
    return r;
  }
  r.exists = true;
  try {
    const st = fs.fstatSync(fd);
    r.mode = st.mode & 0o777;
    const me = process.getuid?.() ?? -1;
    if (!st.isFile()) r.errors.push(`${file} is not a regular file`);
    else if (st.uid !== me && st.uid !== 0) r.errors.push(`${file} is owned by another user (uid ${st.uid})`);
    else if (st.mode & 0o022) r.errors.push(`${file} is writable by other users (mode ${r.mode.toString(8)}): run chmod 600 ${file}`);
    else if (st.size > maxBytes) r.errors.push(big);
    if (r.errors.length) return r;
    const dir = path.dirname(path.resolve(file));
    if (fs.statSync(dir).mode & 0o022) { r.errors.push(`${dir}: the directory holding the ${what} is writable by other users: run chmod 700 on it`); return r; }
    r.trusted = st.uid === 0 && me !== 0 && parentsTrusted(dir);
    const buf = Buffer.alloc(Math.min(st.size, maxBytes) + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > maxBytes) { r.errors.push(big); return r; }
    r.text = buf.subarray(0, n).toString('utf8');
    return r;
  } finally { fs.closeSync(fd); }
}

function parentsTrusted(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    try { const s = fs.lstatSync(d); if (s.isSymbolicLink() || s.uid !== 0 || s.mode & 0o022) return false; } catch { return false; }
    if (path.dirname(d) === d) return true;
  }
}

/**
 * Reads the config file and merges it into `env`.
 * @returns {{file, exists, trusted, mode, applied, tightened, overridden, ignored, errors, warnings}}
 */
export function applyConfigFile(env = process.env, { file = configFilePath(env), platform = process.platform } = {}) {
  const status = { file, exists: false, trusted: false, mode: null, applied: [], tightened: [], overridden: [], ignored: [], errors: [], warnings: [] };
  if (!file) return status;
  const r = readConfigFile(file, { platform });
  Object.assign(status, { exists: r.exists, trusted: r.trusted, mode: r.mode, errors: r.errors, warnings: r.warnings });
  // a file named explicitly must exist: a mistyped LEEWAY_CONFIG would otherwise drop every tightening it holds unnoticed
  if (!r.exists && !r.errors.length && String(env.LEEWAY_CONFIG ?? '').trim()) status.errors.push(`LEEWAY_CONFIG names ${file}, which does not exist: fix the path, create the file (\`leeway-mcp init\` writes it), or set LEEWAY_CONFIG=none to use no config file`);
  if (r.errors.length || r.text == null) return status;
  const { values, errors } = parseConfig(r.text, file);
  if (errors.length) { status.errors.push(...errors); return status; } // a half-applied file is worse than none
  const m = mergeConfig(env, values, { trusted: r.trusted });
  if (m.errors.length) { status.errors.push(...m.errors); return status; }
  return Object.assign(status, { applied: m.applied, tightened: m.tightened, overridden: m.overridden, ignored: m.ignored });
}

/** Splits settings into what an untrusted file applies unchanged (on a default environment) and what belongs in the client env. */
export function splitForUntrustedFile(values) {
  const file = {}, env = {};
  for (const [k, v] of Object.entries(values)) {
    if (v == null || v === '') continue;
    const e = {};
    const m = mergeConfig(e, { [k]: String(v) });
    if (!m.errors.length && !m.ignored.length && e[k] === String(v)) file[k] = String(v); else env[k] = String(v);
  }
  return { file, env };
}

/** Set by load-config.js when the entry point applied the file; null in library use. */
export const loaded = { status: null };

/** Serialises settings as config.env text. Throws on a value that cannot be written back unchanged. */
export function formatConfig(values, header = []) {
  const quote = (k, v) => {
    const s = String(v);
    if (CTRL.test(s)) throw new Error(`${k}: control characters (newline, CR, ...) cannot be written to the config file`);
    if (/^[^\s"'#]*$/.test(s)) return s;
    if (!s.includes('"')) return `"${s}"`;
    if (!s.includes("'")) return `'${s}'`;
    throw new Error(`${k}: a value with both quote kinds cannot be written to the config file`);
  };
  return [...header.map((h) => `# ${h}`), ...Object.entries(values).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${quote(k, v)}`), ''].join('\n');
}

/** Writes the config file atomically (temp file opened wx 0600, fsync, rename); directory 700 where supported. */
export function writeConfigFile(file, text) {
  const d = path.dirname(path.resolve(file));
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(d, 0o700); } catch { /* Windows: ACLs, not modes */ }
  const tmp = path.join(d, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); fs.closeSync(fd); }
  catch (e) { try { fs.closeSync(fd); } catch { /* closed */ } fs.rmSync(tmp, { force: true }); throw e; }
  try { fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  return file;
}
