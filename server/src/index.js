#!/usr/bin/env node
// Leeway MCP · gives AI agents safe, policy-guarded access to on-chain value.
//
//   leeway-mcp                       MCP over stdio (Claude Desktop, Cursor, Claude Code…)
//   leeway-mcp http [--port 3333]    MCP over Streamable HTTP for remote agents
//   leeway-mcp proxy --upstream <rpc-url> [--port 8545] [--chain base] [--host 127.0.0.1]
//                                    Leeway Firewall: a JSON-RPC proxy that runs the policy in front of any wallet
//   leeway-mcp init-wallet           create the agent hot wallet
//   leeway-mcp approvals             list approval requests
//   leeway-mcp approve <id> | deny <id>
//   leeway-mcp grants                list spend grants
//   leeway-mcp grant <counterparty> <usd> <hours> [--per-tx <usd>]   (swaps: kyberswap:<chain>:<sellToken>)
//   leeway-mcp revoke-grant <id>
//   leeway-mcp session start --budget <usd> --per-payment <usd> --merchant <host> --hours <h> [--max-payments <n>] [--template <name>]
//   leeway-mcp session list | end <id> | templates | suggest     x402 budget sessions (suggest: read-only, from the ledger)
//   leeway-mcp grant propose <counterparty> <usd> <hours> | session propose ... | grant approve|deny|withdraw|revoke <id> | grant proposals
//                                    --as <approver> [--server <url>]   distributed-team grants (LEEWAY_TEAM_GRANTS=preview)
//   leeway-mcp radar [--days 7] [--json]   spend radar: analytics and anomaly alerts from the verified ledger
//   leeway-mcp intent list | show <id> | approve <id> [--as <approver>] | deny <id> [--as <approver>] | end <id>     intent mandates (agent proposes, owner decides)
//   leeway-mcp doctor [--health [--probe <loopback url>]]   check config, RPC, approval channel and ledger (exit 1 on a
//                                    problem); --health: offline checks + this server's /health (Docker HEALTHCHECK)
//   leeway-mcp owner-key init|show   owner approval key: approvals and grants must then be signed with it
//   leeway-mcp decision-secret init|show   secret that signs decision links (Slack, Discord, email)
//   leeway-mcp decisions [--port 3334] [--host 127.0.0.1]   serve decision links only (/decide)
//   leeway-mcp try [--yes | --no] [--json] [--keep]   60-second guided demo: a scripted agent against the real policy
//                                    engine and tools, offline, on a throwaway state folder (docs/TRY.md)
//   leeway-mcp init                  interactive setup wizard: writes ~/.leeway-mcp/config.env, prints client configs
//   leeway-mcp policy check | test <dir> | replay [--since 7d] [--policy file]   policy as code (LEEWAY_POLICY_FILE)
//   leeway-mcp policy templates | init --template <name>   starting-point policies (examples/policies/templates)
//   leeway-mcp replay <incident> [--case <id>] [--json] | replay --list [--json]   re-run a public AI-agent money-loss
//                                    incident offline through the policy, under stated configurations (docs/REPLAY.md)
//   leeway-mcp agents add <id> [--name N] [--profile P | --tools a,b] [--daily USD] [--per-tx USD] [--hard-cap USD]
//                    [--max-tx-per-hour N] [--max-micro-per-hour N] [--allowlist h1,h2] [--chains c1,c2]
//   leeway-mcp agents list | rotate <id> | disable <id>     multi-agent mode (docs/MULTI_AGENT.md)
//   leeway-mcp approver-key init <id> | show <id>          an approver's own Ed25519 key (team approvals)
//   leeway-mcp approvers list | add <id> --public-key K [--name N] [--telegram <user id>] [--roles a,b] | disable <id>
//                                    0.9 registries only: once `team init` anchored the roster, changes go through `team`
//   leeway-mcp approve <id> --as <approver>   team approvals: one signed vote per approver (docs/TEAM_APPROVALS.md)
//   leeway-mcp approve <id> --as <approver> --server https://leeway.example.com   vote from your own machine: the vote is
//                                    signed here and sent over HTTPS; the key never leaves (docs/TEAM.md)
//   leeway-mcp team init [--quorum "default=2"] [--approver <id>=<public key>]...   the first roster, anchored in the ledger
//   leeway-mcp team sign                 owner: signs the roster again with the owner key when its chain does not verify
//   leeway-mcp team join <id> [--server <url> [--server-key <key>]]   an approver's own key on their machine, the server they
//                                    vote on and that server's team key (pinned: it signs the team grant receipts)
//   leeway-mcp team add <id> --public-key K [--name N] [--telegram <user id>] [--roles a,b] [--as <approver>] [--ttl <min>]
//   leeway-mcp team remove <id> [--as <approver>] | quorum "<rules>" [--as <approver>]   roster changes: requests of kind
//                                    roster that the current roster approves (key-signed votes, every rule in force)
//   leeway-mcp team show | log [--json] [--limit N] | log verify <ledger.jsonl> [--owner-key K]   who may approve, who voted
//   leeway-mcp verified issue [--expires 7d] [--disclose onchain,policy,lists,wallet] [--agent <id>]
//   leeway-mcp verified show [--agent <id>] [--json] | verify <file|url> [--key K] [--keys F] [--ledger F] [--statement F] [--wallet 0x..] [--offline]
//   leeway-mcp verified attest <seq> [--expires 30d] [--disclose counterparty] [--agent <id>] [--json]
//   leeway-mcp verified issuer init|rotate|revoke <fingerprint>|show | keys [--json] | keys sign
//                                    Leeway Verified: signed policy statement, per-payment attestations, key document (docs/VERIFIED.md)
//   leeway-mcp ledger acknowledge-rewind   owner, on a terminal: accept a ledger that went backwards (README)
//   leeway-mcp ledger verify [--json]      recompute the hash chain and check the head marker (same as the MCP tool verify_ledger)
//   leeway-mcp ledger export --format csv|json|ndjson|pdf [--since|--from 7d|YYYY-MM-DD] [--until|--to YYYY-MM-DD] [--agent <id>] [--spends] [--out <file> [--force]] [--manifest <file>] [--sign auto|owner|issuer|none] [--allow-rewound] [--allow-broken]
//                                    ledger export for accounting and audit, from a verified ledger only (--allow-broken: a
//                                    marked forensic copy), with a signed manifest next to --out (docs/LEDGER_EXPORT.md)
//   leeway-mcp ledger verify-export <file> [--manifest <file>] [--key <owner key|fingerprint>] [--keys <key document>] [--ledger <ledger.jsonl>] [--allow-unpinned] [--json]
//                                    check an export against its manifest (file hash, signature, signer, ledger head); needs no configuration
//   leeway-mcp sanctions status | check <address> | update --out <file> [--from <SDN.XML>] [--allow-older]
//                                    recipient screening (OFAC SDN digital currency addresses, docs/SCREENING.md)
//   leeway-mcp safe-proposals [--json]   LEEWAY_SIGNER=safe-propose: settle executed proposals, list the open ones
//   leeway-mcp scan [--json] [--project <dir> | --no-project]   which AI tools on this machine can spend money: MCP configs and
//                                    skills of Claude, Cursor, VS Code, Windsurf, Cline, Zed, Codex (offline, read-only, docs/SCAN.md)
//   leeway-mcp scan --repo <dir> [--format text|json|sarif] [--sarif <file>] [--fail-on <severity>] [--allow-incomplete]
//                                    agent payment risk in one repository, for CI (SARIF 2.1.0; reads that folder only,
//                                    follows no symlink; exit 3 when incomplete)
//   leeway-mcp scan --suggest [--profile readonly|payments]   prints (never writes) a config diff that puts Leeway in
//                                    front of the servers that can move money; no secret is ever part of it
//   leeway-mcp new [<template>] [<dir>]   list the starter templates, or copy one into a new or empty folder (offline,
//                                    writes only inside that folder, pins leeway-mcp to this version; docs/tutorials)
//   leeway-mcp --version
//
// Settings: environment variables, then ~/.leeway-mcp/config.env for anything the environment leaves unset.
// LEEWAY_PROFILE (readonly | payments | full) or LEEWAY_TOOLS (comma list) choose the tools the agent sees.
// Early commands, first of all and in this order. Each module acts only when argv[2] is exactly its own command and then
// exits; for any other command it does nothing. ESM evaluates them one after the other, so `try` exits before replay.js or
// scan.js is even loaded, `replay` before scan.js, and `scan` before new.js; for every other command they load only Node
// built-ins (scan embeds its BIP-39 word list and loads no npm package at all), never a Leeway module that reads settings
// or state.
// test/early-dispatch.js checks all this.
import './trylaunch.js'; // `leeway-mcp try`: the demo in a child process with an allow-listed environment (try.js)
import './replay-early.js'; // `leeway-mcp replay`: offline, each case in its own scratch environment (replay.js)
import './scan-entry.js'; // `leeway-mcp scan`: read-only and offline, without loading the server (scan.js)
import './new-entry.js'; // `leeway-mcp new`: copy a starter template, offline, writing only inside the new folder (new.js)
import './load-config.js'; // first: the config file fills process.env before any module reads it
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './tools.js';
import { initWallet, loadAccount, execution, keyFile, signerSettings } from './wallet.js';
import { decide, listApprovals, getApproval } from './approvals.js';
import { screeningOffWarning } from './sanctions.js';
import { createGrant, revokeGrant, listGrants, unsignedWithoutKeyCount, createSession, endSession, listSessions, sessionTemplates, policy, ledgerRewind, acknowledgeRewind, verifyLedger, verifyLedgerFull, rewindProtectionOff } from './policy.js';
import { startTelegramPolling, notifyOwnerChange } from './telegram.js';
import { anchorConfigured, checkAnchor, publishAnchor, startAnchor } from './tganchor.js';
import { evaluateOwnerState, applyOwnerState, heldLine, watchOwnerKeyFile, decideChange, heldChange, allHeld, describe as describeOwnerState, ownerStateFile, resetOwnerState, refuseOwnerKeyFor, acceptOwnerReset, unpinnedCustomLedger, unshownRefusal, historyOwnerKeys } from './ownerstate.js';
import { notifyOwner } from './notify.js';
import { doctor, serveDashboard, ownerAuthGate, notIsolatedLines } from './console.js';
import { ownerKeySource, ownerKeyConfigured, ownerKeyFile, ownerPublicKeyB64, initOwnerKeyInteractive, ownerKeyFingerprint, unlockOwnerKey, unlockKeyFile, initOwnerKey, promptPassphrase, requireOwnerKey, unkeyedOwnerActions, unkeyedActionWarning, ownerProofRequired, unkeyedOptOutSet, NO_OWNER_KEY_WARNING, OWNER_KEY_HINT, UNKEYED_ENV, UNKEYED_VALUE } from './owner.js';
import { linkCanApprove } from './team.js';
import { teamEnabled, teamErrors, listApprovers, addApprover, disableApprover, approverKeyFile, quorumRules, formatQuorum, registrySource as approverSource, DEFAULT_APPROVERS_FILE, fingerprint as approverFingerprint, APPROVER_ID_RE, rosterState, initRoster, rosterToSign, signRoster, nothingApprovedText, rosterStartWarning, teamNeedsOwnerKey, TEAM_NO_KEY_HINT, vetoText, vetoStartWarning, recordDenyVeto, rosterLegacyNote, rosterToRebind, walkDenyVeto } from './team.js';
import { recordApproverEvent, ledgerSnapshot, ensureRosterCutover } from './policy.js';
import { handleTeamHttp, proposeRoster, defaultTeamServer, saveTeamServer, fetchServerKey, teamServerKey, remotePending, remoteVote, remoteRoster, remotePropose } from './teamhttp.js';
import { readTeamLog, formatTeamLog, parseLedger, exitCodeOf, printable, printableText, terminalJson } from './teamlog.js';
import { teamGrantsEnabled, proposeTeamGrant, voteTeamGrant, revokeTeamGrant, listTeamGrantProposals, teamGrantInfo, termsProblem, normalizedTerms, TEAM_GRANT_ID_RE } from './teamgrants.js';
import { remoteGrantVote, remoteGrantPropose, remoteGrantRevoke, remoteGrantWithdraw, remoteGrantProposals, revokeReport, recordedReport, UNCONFIRMED_EXIT } from './teamhttp.js';
import { configErrors, mcpAppsSetting } from './config.js';
import { elicitSetting, elicitStartupProblem } from './elicit.js';
import { activeTools } from './profiles.js';
import { startRadar, formatRadar, analyze, radarAlerts } from './radar.js';
import { listIntents, getIntent, decideIntent, endIntent } from './intents.js';
import { agentsEnabled, authenticate, stdioAgent, singleAgent, tokenIsAgentToken, listAgents, addAgent, rotateAgent, disableAgent, registryErrors, registrySource, DEFAULT_AGENTS_FILE, registryNeedsOwnerKey, REGISTRY_NO_KEY_HINT } from './agents.js';
import { passkeyPreview, passkeySettingError, beginEnrollment, awaitRegistration, confirmEnrollment, listPasskeys, revokePasskey, passkeyRevocations } from './passkeys.js';
import { handleDecision, handlePasskeyEnroll, startDecisionServer, initDecisionSecret, decisionSecretFile, decisionSecretLoaded, decisionLinksEnabled, decisionBaseUrl, checkDecisionPage, setDecisionTransport, decisionHostWarning, decisionBindHint } from './decisions.js';
import { enabledChannels, refusedChannels } from './notify.js';
import { approvalLines, formats } from './content.js';
import { startOtel, otelActive, otelSettings, otelSourceEnv } from './otel.js';

const VERSION = '1.5.3';
const argv = process.argv.slice(2);
// `<command> --help` (or `help <command>`) prints that command's usage; --help alone, the whole list
const helpFor = (argv.includes('--help') || argv.includes('-h')) && argv[0] && !argv[0].startsWith('-') && argv[0] !== 'help' ? argv[0] : argv[0] === 'help' ? argv[1] ?? null : null;
const cmd = argv.includes('--help') || argv.includes('-h') ? 'help' : argv[0] === '--version' || argv[0] === '-v' ? 'version' : argv[0] && !argv[0].startsWith('-') ? argv[0] : argv.includes('--http') ? 'http' : 'stdio';
const USAGE_BASE = 'usage: leeway-mcp [http [--port 3333] [--host 127.0.0.1] | proxy --upstream <rpc-url> [--port 8545] [--chain <name>] [--host 127.0.0.1] | try [--yes|--no] [--json] [--keep] | init | init-wallet | approvals | approve <id> | deny <id> | grants | grant <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>] | revoke-grant <id> | session start|list|end <id>|templates|suggest [--agent <id>] | intent list|show|approve|deny|end <id> | agents add|list|rotate|disable | approvers list|add|disable | approver-key init|show <id> | radar [--days 7] [--json] | owner-key init [--rotate --out <file>]|show|changes|confirm <change id> [--key-file <file>] | owner-state reset|accept-reset [--key-file <file>] | decision-secret init|show | decisions [--port 3334] [--host 127.0.0.1] | policy check|test <dir>|replay|templates|init --template <name> | replay <incident> [--case <id>] [--json]|--list [--json] | ledger acknowledge-rewind|verify [--json]|export --format csv|json|ndjson|pdf [--since|--from 7d|YYYY-MM-DD] [--until|--to YYYY-MM-DD] [--agent <id>] [--spends] [--out <file> [--force]] [--manifest <file>] [--sign auto|owner|issuer|none] [--allow-rewound] [--allow-broken]|verify-export <file> [--manifest <file>] [--key K] [--keys F] [--ledger F] [--allow-unpinned] [--json] | sanctions status [--json]|check <address>|update --out <file> [--from <SDN.XML>] [--allow-older] | doctor [--health] | onchain-limits <command> | safe-proposals [--json] | scan [--json] [--project <dir>|--no-project] [--home <dir>] [--platform win32|darwin|linux] [--verbose] | scan --repo <dir> [--format text|json|sarif] [--sarif <file> [--force]] [--fail-on critical|high|medium|low|none] | scan --suggest [--profile readonly|payments] | new [<template>] [<dir>] | team init [--replace]|sign [--rebind]|veto on|off|join <id>|add <id>|remove <id>|quorum <rules>|show|log [verify <file>] | verified issue|show|attest|issuer|keys|verify | --version]';
const TEAM_SIGN_USAGE = [
  'usage: leeway-mcp team sign [--entry <ledger entry>]',
  '  owner only, in your own terminal: when the team roster chain does not verify (`leeway-mcp team log`, `doctor`), records',
  '  a roster you checked as the next version, signed with the owner key in force. By default (Enter) the last approved',
  '  roster: the last one that verifies under the owner key in force. Every later version is listed as UNAPPROVED with what',
  '  it changes (approvers added or removed, key fingerprints old -> new, the quorum); you pick one only by typing its ledger',
  '  entry (or --entry). After an owner key rotation, when your first owner key arrives after a team set up without one, or',
  '  after an owner-state reset, no roster is approved by the key in force: this one signature is expected. team sign then',
  '  shows the roster the team\'s own chain leads to, as UNAPPROVED, and you type its ledger entry once you have checked it.',
  'docs: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/TEAM_APPROVALS.md',
].join('\n');
// distributed-team grants (preview): their subcommands are listed only with LEEWAY_TEAM_GRANTS=preview
const TEAM_GRANT_USAGE = {
  grant: 'grant propose <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>] --as <approver> [--server <url>] [--ttl <minutes>] | grant approve|deny|withdraw|revoke <id> --as <approver> [--server <url>] | grant proposals [--as <approver> --server <url>]',
  session: 'session propose --budget <usd> --per-payment <usd> --merchant <host> --hours <h> [--max-payments <n>] [--agent <id>] --as <approver> [--server <url>] [--ttl <minutes>] | session approve|deny|withdraw|revoke <id> --as <approver> [--server <url>] | session proposals [--as <approver> --server <url>]',
};
const USAGE_TEAM = teamGrantsEnabled() ? USAGE_BASE
  .replace(' | revoke-grant <id> |', ` | ${TEAM_GRANT_USAGE.grant} | revoke-grant <id> |`)
  .replace(' | intent list|', ` | ${TEAM_GRANT_USAGE.session} | intent list|`) : USAGE_BASE;
// passkey approvals (preview): the command is listed only with LEEWAY_PASSKEY=preview
const PASSKEY_USAGE = 'passkey add [--label <name>] | passkey list | passkey revoke <id or label> [--unsigned] | passkey revoke --resign <id>';
const USAGE = passkeyPreview() ? USAGE_TEAM.replace(' | decision-secret ', ` | ${PASSKEY_USAGE} | decision-secret `) : USAGE_TEAM;
// USAGE as one alternative per line, and the lines of one command
const USAGE_LINES = USAGE.replace(/^usage: leeway-mcp \[/, '').replace(/\]$/, '').split(' | ');
const usageFor = (c) => { const m = USAGE_LINES.filter((a) => a.split(/[ |]/)[0] === (c === 'firewall' ? 'proxy' : c === 'sessions' ? 'session' : c === 'intents' ? 'intent' : c)); return m.length ? m.map((a) => `usage: leeway-mcp ${a}`).join('\n') : null; };
const COMMANDS = ['stdio', 'http', 'proxy', 'firewall', 'init', 'init-wallet', 'approvals', 'approve', 'deny', 'grants', 'grant', 'revoke-grant', 'session', 'sessions', 'intent', 'intents', 'agents', 'approvers', 'approver-key', 'radar', 'owner-key', 'owner-state', 'decision-secret', 'decisions', 'passkey', 'policy', 'replay', 'verified', 'ledger', 'sanctions', 'doctor', 'onchain-limits', 'safe-proposals', 'scan', 'new', 'help', 'version', 'team'];
if (!COMMANDS.includes(cmd)) {
  console.error(`unknown command "${cmd}"\n${USAGE}`);
  process.exit(1);
}
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
// every value of a repeatable option: --merchant a.com --merchant b.com (each may also be a comma list)
const opts = (name) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? argv[i + 1].split(',') : [])).map((x) => x.trim()).filter(Boolean);
const log = (...a) => console.error('[leeway-mcp]', ...a);
// Fail closed on configuration: a limit, window or grant cap that is not a valid number stops every command
// (server and CLI) instead of silently disabling the check it controls.
// `policy` only reads (check, test, replay): it runs so that `policy check` can show what is wrong with the policy file
// `verified verify` checks someone else's statement and needs no local configuration at all
// `ledger verify-export` checks an export someone else made (an auditor's machine): no local configuration either
const verifyOnly = (cmd === 'verified' && argv[1] === 'verify') || (cmd === 'ledger' && argv[1] === 'verify-export');
// `approvers` and `approver-key` manage the team registry itself: they run while it is missing or cannot meet the quorum yet
if (configErrors.length && !verifyOnly && !['doctor', 'init', 'help', 'version', 'policy', 'approvers', 'approver-key', 'sanctions', 'team'].includes(cmd)) { // doctor, help and version still run (doctor lists them); init can rewrite the file; `sanctions` shows and refreshes a broken list
  console.error(`[leeway-mcp] refusing to start: invalid configuration\n  ${configErrors.map(printable).join('\n  ')}`);
  process.exit(1);
}
// Owner state (ownerstate.js, 1.5.2): the server compares its settings with the owner state anchored at its first start and
// holds anything looser (another owner key, the opt-out, Telegram changed, a limit raised) until the anchored owner key or
// the Telegram owner chat confirms it. A server that cannot read or write the owner state does not start (fail closed).
// Owner CLI commands read it too (the anchored owner key is the one they must sign with); they never write it.
const SERVER_CMDS = ['stdio', 'http', 'proxy', 'firewall'];
const OWNER_STATE_CLI = ['approve', 'deny', 'approvals', 'grant', 'grants', 'revoke-grant', 'session', 'sessions', 'intent', 'intents', 'agents', 'approvers', 'team', 'ledger', 'passkey', 'verified', 'owner-key', 'decisions'];
let ownerEval = null;
if (SERVER_CMDS.includes(cmd)) {
  // read only here: a server that then refuses to start on its own settings writes nothing (hands-on re-review P3-3);
  // commitOwnerState() records it once the server's settings passed their checks
  try { ownerEval = evaluateOwnerState(); applyOwnerState(ownerEval); } catch (e) {
    console.error(`[leeway-mcp] refusing to start: the owner state (${ownerStateFile}) cannot be verified, read or written: ${e.message}`);
    process.exit(1);
  }
} else if (OWNER_STATE_CLI.includes(cmd) && !verifyOnly) {
  // fail closed: an owner state that cannot be verified lets no key-signed owner action count (doctor reports it; the
  // server refuses to start)
  try { ownerEval = evaluateOwnerState(); applyOwnerState(ownerEval, { limits: false }); } catch (e) { refuseOwnerKeyFor(`the owner state cannot be verified: ${e.message}`); }
}
// The server's start, once its own settings passed their checks: anchors, records tightenings and held changes, withdraws
// held changes when it starts with the anchored settings. The firewall proxy (`follow`) only anchors a state folder nobody
// anchored yet and otherwise records nothing (hands-on re-review P2: its firewall.env must not hold changes for everyone).
function commitOwnerState(prefix = '[leeway-mcp]', { follow = false } = {}) {
  try { ownerEval = evaluateOwnerState({ write: true, follow }); applyOwnerState(ownerEval); } catch (e) {
    console.error(`${prefix} refusing to start: the owner state (${ownerStateFile}) cannot be verified, read or written: ${e.message}`);
    process.exit(1);
  }
  // the roster cut-over (1.5.3): the first start on a ledger records it, so that roster entries in the format of 1.5.2 and
  // earlier count only before it. Best effort: a ledger that fails verification or went backwards gets it at the next
  // write that can carry it (policy.js appendEntry), and is said at start anyway
  try { ensureRosterCutover(); } catch (e) { console.error(`${prefix} warning: the roster cut-over could not be recorded in the ledger now (${printable(e.message)}); the next write records it`); }
}
// The roster problems this process has sent to the owner's channels: each one once per process, so the owner is alerted at
// every start while the problem lasts. Nothing on disk decides it (a file the agent can write must never mute an alert)
const rosterAlerted = new Set();
// What the server says about the owner state at start, and the alerts it sends (held changes with Confirm buttons in Telegram)
function ownerStateStartup(logRaw) {
  // every line said here carries text from the ledger or the owner state: printed safely (teamlog.js printableText)
  const logf = (l) => logRaw(printableText(l));
  if (!ownerEval) return;
  // a ledger that went backwards is said at start too, not only per call and in doctor (hands-on re-review P3-4); the
  // Telegram kind is said by startAnchor
  const rw = ledgerRewind();
  if (rw.rewound && rw.kind !== 'telegram') logf(`WARNING: LEDGER WENT BACKWARDS: ${rw.detail}. Spending stops until this is resolved: ${rw.fix}`);
  for (const w of ownerEval.warnings) logf(`WARNING: ${w}`);
  for (const h of ownerEval.held) logf(`WARNING: ${heldLine(h)}`);
  for (const n of ownerEval.notes) logf(n);
  // a custom ledger path turns the rewind defense off (1.5.3, adversary emulation W1): said at every start, a `!` row in doctor.
  // Not sent to the owner channels on every start: the first start on a new state folder already alerts (owner state anchored)
  const rp = rewindProtectionOff();
  if (rp) logf(`WARNING: ${rp.text}. Fix: ${rp.fix}`);
  // a custom ledger path without the LEEWAY_OWNER_PUBKEY pin (1.5.3): said at every start, and a ✗ row in doctor
  const pin = unpinnedCustomLedger(ownerEval);
  if (pin) logf(`WARNING: ${pin.text}. Fix: ${pin.fix}`);
  // a bundled screening list turned off in the environment (1.5.3, review P3-7): not anchored, so said at every start
  const so = screeningOffWarning();
  if (so) logf(`WARNING: ${so}`);
  // team mode with a roster chain that does not verify (team.js rosterChain, 1.5.3): no approver's vote counts. Said at
  // every start and sent to the owner's channels (Telegram owner chat, webhooks), like the owner key alerts
  const rs = rosterStartWarning();
  if (rs) {
    logf(`WARNING: ${rs}`);
    // sent to the owner's channels at every start while the problem lasts (a security condition: repeats are acceptable)
    if (!rosterAlerted.has(rs)) { rosterAlerted.add(rs); notifyOwner({ html: `<b>Leeway · team roster</b>\n${printableText(rs).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [printableText(rs)] } }).catch(() => {}); }
  }
  // a roster in force that rests on 1.5.2-format entries written before the cut-over (team.js): a note at every start (not
  // a WARNING: an honest upgraded team), until the owner rebinds it with `team sign --rebind`; doctor shows it yellow
  const ln = rosterLegacyNote();
  if (ln) logf(`NOTE: ${ln}`);
  // LEEWAY_QUORUM_DENY_VETO=off that the owner has not confirmed (team.js): ignored, and said at every start
  const vw = vetoStartWarning();
  if (vw) logf(`WARNING: ${vw}`);
  // one alert per identical held change per 24 hours (1.5.3, N3): a held change re-recorded within that time (a second MCP
  // client without the owner key settings, restarted again and again) is said in the log and recorded in the ledger, but
  // not sent to the owner channels again
  const fresh = ownerEval.newlyHeld.filter((r) => r.alert !== false).map((r) => ownerEval.held.find((h) => h.nonce === r.nonce) ?? r);
  const alerts = [...ownerEval.warnings.filter((w) => !(ownerEval.muted ?? []).includes(w)), ...fresh.map((h) => heldLine({ ...h, rejected: false }))].map(printableText);
  if (alerts.length) {
    const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    notifyOwner({ html: `<b>Leeway · owner settings</b>\n${alerts.map(esc).join('\n\n')}`, webhook: { type: 'owner_alert', alerts } }).catch(() => {});
  }
  for (const h of ownerEval.follow ? [] : fresh) notifyOwnerChange(h).catch(() => {});
  watchOwnerKeyFile(ownerKeyFile, (t0) => {
    const t = printableText(t0);
    logf(`WARNING: ${t}`);
    notifyOwner({ html: `<b>Leeway · owner key</b>\n${t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [t] } }).catch(() => {});
  });
}
// The lines every channel shows for a request (content.js approvalLines: agent, value, Out / In, allowances, risk, why),
// for the CLI: the same facts as the notifications and the decision page.
const requestLines = (a) => approvalLines(a, formats.cli).slice(1).filter((l) => l !== '');
// Before a passphrase is typed (owner or approver), the request being signed is shown; only a pending one can be decided.
const showRequest = (id) => {
  const a = getApproval(id);
  if (!a) throw new Error(`no approval with id ${id}`);
  console.error(`${a.id}  ${a.status}\n  ${requestLines(a).map(printable).join('\n  ')}${a.quorum ? `\n  quorum: ${printable(a.quorum.progress)}` : ''}`);
  if (a.status !== 'pending') throw new Error(`approval ${a.id} is already ${a.status}`);
};
// With an owner key, approving and granting from the CLI needs the owner passphrase, typed in a terminal.
const ownerSigner = async () => (ownerKeyConfigured() ? unlockOwnerKey(await promptPassphrase('Owner passphrase (signs this decision): ')) : null);
// Without an owner key (1.3.0) an owner action that widens what the agent may spend is refused before anything is asked
// or written, with the one-line instruction; with LEEWAY_UNKEYED_OWNER=agent-can-approve it runs and says, every time,
// that nothing tells it apart from the agent. The server applies the same rule when the record is used (owner.js).
const ownerGate = (what) => { requireOwnerKey(what); if (unkeyedOwnerActions()) console.error(`[leeway-mcp] ${unkeyedActionWarning(what)}`); };
// Team approvals: every --as <approver> unlocks that approver's own key with that approver's passphrase (a terminal
// prompt each); --key-file overrides the key path when one approver signs.
const approverSigners = async () => {
  const ids = [...new Set(opts('as'))];
  const out = [];
  for (const id of ids) {
    if (!APPROVER_ID_RE.test(id)) throw new Error(`--as ${id}: not a valid approver id`);
    const file = ids.length === 1 && opt('key-file') ? opt('key-file') : approverKeyFile(id);
    out.push({ id, key: unlockKeyFile(await promptPassphrase(`Passphrase of approver ${id} (signs this decision): `), file) });
  }
  return out;
};
const needAs = (what) => { throw new Error(`team approvals are on: ${what} needs the approvers' signatures: add --as <approver> (repeat it, or a comma list, for each approver; each one types their own passphrase)`); };
// Voting from an approver's own machine (docs/TEAM.md): --server <url>, LEEWAY_TEAM_SERVER or the server saved by `team join`.
// The vote is signed here with the approver's key and sent to the server's /team API; --local forces the local store.
// A saved plain-http server (team join, LEEWAY_TEAM_SERVER) is refused: only --server on the command line may name one.
const teamServerArg = () => {
  if (argv.includes('--local')) return null;
  if (opt('server')) return opt('server');
  return defaultTeamServer();
};
const remoteServer = () => { try { return teamServerArg(); } catch (e) { console.error(e.message); process.exit(1); } };
const remoteSigner = async () => {
  const signers = await approverSigners();
  if (!signers.length) throw new Error(`voting on ${remoteServer()} needs --as <approver> (your approver id; your key stays on this machine)`);
  return signers;
};
// the request as the server shows it, before the passphrase is typed and the vote signed
const showRemote = (r) => { console.error(`${printable(r.id)}  ${printable(r.status)}\n  ${requestLines(r).map(printable).join('\n  ')}${r.quorum ? `\n  quorum: ${printable(r.quorum.progress)}` : ''}`); if (r.status !== 'pending') throw new Error(`approval ${r.id} is already ${r.status}`); };

// Distributed-team grants (LEEWAY_TEAM_GRANTS=preview, teamgrants.js): proposals, votes and revocations, each signed with
// the approver's own key, here (on the server) or on the approver's machine (--server). Only reached with the preview on.
const teamGrantLine = (subject, r) => (subject === 'grant'
  ? `grant: up to $${r.maxUsdTotal} to ${r.counterparty}${r.maxUsdPerTx != null ? ` (max $${r.maxUsdPerTx}/tx)` : ''}`
  : `session: x402 payments to ${r.merchants.join(', ')}, up to $${r.maxUsdTotal}, max $${r.maxUsdPerPayment}/payment${r.maxPayments != null ? `, at most ${r.maxPayments} payments` : ''}`)
  + `${r.agentId ? ` for agent ${r.agentId}` : ''}, from ${r.createdAt.slice(0, 16).replace('T', ' ')} to ${r.expiresAt.slice(0, 16).replace('T', ' ')} UTC`;
const showTeamGrant = (p) => console.error(`${p.id}  ${p.status}  (proposed by ${p.proposed_by}, roster v${p.roster_version}, payload hash ${p.ref.hash.slice(0, 16)}…)\n  ${teamGrantLine(p.subject, p.record)}\n  quorum: ${p.quorum.progress}\n  never waived: deny lists, hard cap, velocity limits, unknown reputation; never covers tokenized-stock buys or token allowances`);
const doneLine = (p) => `${p.id} ${p.status}: ${teamGrantLine(p.subject, p.record)}  · quorum ${p.quorum.progress}${p.reason ? ` (${p.reason})` : ''}`;
const voteHint = (id) => `Other approvers vote with \`leeway-mcp grant approve ${id} --as <approver>\` (add --server <url> from their own machines)`;
export const TEAM_GRANT_SUBS = ['propose', 'approve', 'deny', 'withdraw', 'revoke', 'proposals'];
const TEAM_GRANTS_OFF = 'distributed-team grants are off on this machine (LEEWAY_TEAM_GRANTS=preview); to use a team server, add --server <url>';
// --server answers: printed as done only when every receipt verifies (the id, terms and status bound to it: teamhttp.js
// bindAnswer); otherwise only the warnings, exit 2
function reportRecorded(line, reports, hint = null) {
  if (reports.every((r) => r.ok)) { console.log([line, ...reports.map((r) => r.text), hint].filter(Boolean).join('\n')); return; }
  for (const r of reports) (r.ok ? console.log : console.error)(r.text);
  // the unverified answer's id, terms and status are not printed (Z-N1): only the warnings above
  process.exitCode = UNCONFIRMED_EXIT;
}
// `grant|session propose|approve|deny|withdraw|revoke|proposals`. On a team server (--server, LEEWAY_TEAM_SERVER or the
// server saved by `team join`) they run without the local flag: that server enforces the preview (404 when off). Here,
// without a server, they need LEEWAY_TEAM_GRANTS=preview on this machine and otherwise refuse and write nothing. Exit
// codes go through process.exitCode, never process.exit() after network or crypto work (on Windows that can abort in
// libuv while handles close, instead of exiting with the documented code).
async function runTeamGrantCli(subject, sub) {
  let server;
  try { server = teamServerArg(); } catch (e) { console.error(e.message); process.exitCode = 1; return; }
  if (!server && !teamGrantsEnabled()) { console.error(TEAM_GRANTS_OFF); process.exitCode = 1; return; }
  try { await teamGrantCli(subject, sub, server); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
async function teamGrantCli(subject, sub, server) {
  const signers = sub === 'proposals' && !server ? [] : await approverSigners();
  if (sub !== 'proposals' && !signers.length) needAs(`a team ${subject} ${sub}`);
  if (sub === 'proposals') {
    if (server && !signers.length) needAs('listing proposals on a server');
    const list = server ? (await remoteGrantProposals(server, signers[0])).pending : listTeamGrantProposals({ pendingOnly: true });
    if (!list.length) console.log('No pending team grant proposals.');
    for (const p of list) console.log(doneLine(p));
    return;
  }
  if (sub === 'propose') {
    const valued = ['--per-tx', '--agent', '--as', '--key-file', '--server', '--server-key', '--ttl', '--budget', '--per-payment', '--merchant', '--hours', '--max-payments', '--template'];
    const pos = argv.slice(2).filter((a, i, rest) => !a.startsWith('--') && !valued.includes(rest[i - 1]));
    const terms = subject === 'grant'
      ? { counterparty: pos[0], maxUsdTotal: pos[1], hours: pos[2], maxUsdPerTx: opt('per-tx') ?? null, agent: opt('agent') ?? null }
      : { merchants: opts('merchant'), budgetUsd: opt('budget'), perPaymentUsd: opt('per-payment'), hours: opt('hours'), maxPayments: opt('max-payments') ?? null, template: opt('template'), agent: opt('agent') ?? null };
    if (subject === 'grant' ? !pos[0] || !pos[1] || !pos[2] : !terms.merchants.length || !terms.budgetUsd || !terms.perPaymentUsd || !terms.hours) throw new Error(subject === 'grant' ? 'usage: leeway-mcp grant propose <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>] --as <approver> [--server <url>] [--ttl <minutes>]' : 'usage: leeway-mcp session propose --budget <usd> --per-payment <usd> --merchant <host> --hours <h> [--max-payments <n>] [--agent <id>] --as <approver> [--server <url>] [--ttl <minutes>]');
    const [me] = signers;
    if (server) {
      // two receipts: the proposal (team_grant_proposed) and the proposer's own vote (approval_vote)
      const p = await remoteGrantPropose(server, me, subject, terms, { ttlMin: opt('ttl'), serverKey: opt('server-key') ?? null });
      reportRecorded(doneLine(p), [recordedReport('proposal', p.proposal, p.id, server), recordedReport('vote', p, p.id, server)], voteHint(p.proposal.receiptId ?? p.id)); // p.id: the id the proposal receipt signs (teamhttp.js bindAnswer); the hint is printed only when both verify
      return;
    }
    // the same check as on an approver's machine: normalised terms, checked against the stored record before voting
    const asked = normalizedTerms(subject, terms);
    const p = proposeTeamGrant(subject, asked, { proposer: me.id, by: `cli:${me.id}`, ttlMin: opt('ttl') ?? null });
    const why = termsProblem(subject, asked, p.record);
    if (why) throw new Error(why);
    const v = voteTeamGrant(p.id, 'approve', { approver: me.id, signer: me.key, by: `cli:${me.id}` });
    console.log(`${doneLine(v)}\n${voteHint(p.id)}`);
    return;
  }
  const id = String(argv[2] ?? '').toUpperCase();
  if (!TEAM_GRANT_ID_RE.test(id)) throw new Error(`usage: leeway-mcp grant ${sub} <grant or session id> --as <approver> [--server <url>]`);
  if (sub === 'revoke') {
    // one approver is enough: revoking only takes permission away
    const [me] = signers;
    if (!server) { const g = revokeTeamGrant(id, { approver: me.id, signer: me.key, by: `cli:${me.id}` }); console.log(`${g.id} ${g.status}: $${g.spentUsd} of $${g.maxUsdTotal} was used`); return; }
    // on a server: "revoked" is printed only with a receipt signed by the team key pinned at `team join`
    const rep = revokeReport(await remoteGrantRevoke(server, me, id, { serverKey: opt('server-key') ?? null }), id, server);
    if (rep.ok) { console.log(rep.text); return; }
    console.error(rep.text);
    process.exitCode = UNCONFIRMED_EXIT;
    return;
  }
  if (sub === 'withdraw') {
    // one approver is enough: a withdrawal only ends a proposal
    const [me] = signers;
    if (!server) {
      const info = teamGrantInfo(id);
      if (!info?.proposal) throw new Error(`no team grant proposal ${id}`);
      showTeamGrant(info.proposal);
    }
    if (server) { const p = await remoteGrantWithdraw(server, me, id, { show: showTeamGrant, serverKey: opt('server-key') ?? null }); reportRecorded(doneLine(p), [recordedReport('withdrawal', p, id, server)]); return; }
    console.log(doneLine(voteTeamGrant(id, 'deny', { approver: me.id, signer: me.key, by: `cli:${me.id}`, withdraw: true })));
    return;
  }
  if (!server) {
    const info = teamGrantInfo(id);
    if (!info?.proposal) throw new Error(`no team grant proposal ${id}`);
    showTeamGrant(info.proposal);
    if (info.proposal.status !== 'pending') throw new Error(`proposal ${id} is already ${info.proposal.status}`);
  }
  let p = null;
  if (server) {
    const reports = [];
    for (const me of signers) { p = await remoteGrantVote(server, me, id, sub, { show: showTeamGrant, serverKey: opt('server-key') ?? null }); reports.push(recordedReport(signers.length > 1 ? `${me.id}'s vote` : 'vote', p, id, server)); }
    reportRecorded(doneLine(p), reports);
    return;
  }
  for (const me of signers) p = voteTeamGrant(id, sub, { approver: me.id, signer: me.key, by: `cli:${me.id}` });
  console.log(doneLine(p));
}

switch (cmd) {
  case 'init-wallet': {
    const w = initWallet();
    console.log(w.created ? 'Created a new agent wallet.' : 'An agent wallet already exists.');
    console.log(`  address   ${w.address}`);
    console.log(`  key file  ${w.keyFile}  (keep it private; it never leaves this machine)`);
    console.log(`  executes  ${execution.chains.join(', ') || 'nowhere'}  (LEEWAY_EXECUTION_CHAINS)`);
    console.log('\nFund it with a small amount only. For testing use Base Sepolia ETH and USDC from a faucet.');
    break;
  }
  case 'approvals': {
    // a request's summary and lines carry text the agent wrote (a roster change names the new approver): printed safely,
    // one line each (a line break in that text is shown as \u000a, never as a line of its own)
    const say = (l) => console.log(printable(l));
    if (remoteServer()) {
      try {
        const [me] = await remoteSigner();
        const r = await remotePending(remoteServer(), me);
        if (!r.pending.length) console.log(`No pending approval requests on ${remoteServer()}.`);
        for (const a of r.pending) { say(`${a.id}  ${a.status.padEnd(9)} $${String(a.value_usd ?? '?').padEnd(8)} ${a.agent_id ? `[${a.agent_name ?? a.agent_id}] ` : ''}${a.summary}${a.quorum ? `  · quorum ${a.quorum.progress}` : ''}`); for (const l of requestLines(a).slice(a.agent_id || a.agent_label ? 2 : 1)) say(`    ${l}`); }
      } catch (e) { console.error(e.message); process.exit(1); }
      break;
    }
    let items;
    // a damaged approvals.json is refused with a message that names it (hands-on review 1.5.0, P3-6): no stack trace
    try { items = listApprovals(); } catch (e) { console.error(e.message); process.exit(1); }
    if (!items.length) console.log('No approval requests.');
    for (const a of items) {
      say(`${a.id}  ${(a.effective_status === 'used' ? 'used' : a.status).padEnd(9)} $${String(a.value_usd ?? '?').padEnd(8)} ${a.agent_id ? `[${a.agent_name ?? a.agent_id}] ` : a.agent_label ? `[${a.agent_label}] ` : ''}${a.summary}`);
      if (a.not_usable) say(`    not usable: ${a.not_usable}`);
      // pending requests: the same detail lines as the notifications (Out / In, allowances, risk, why)
      if (a.status === 'pending') for (const l of requestLines(a).slice(a.agent_id || a.agent_label ? 2 : 1)) say(`    ${l}`);
    }
    break;
  }
  case 'approve':
  case 'deny': {
    if (!argv[1] || argv[1].startsWith('--')) { console.error(`usage: leeway-mcp ${cmd} <id>${teamEnabled() ? ' --as <approver>' : ''}`); process.exit(1); }
    try {
      if (remoteServer()) {
        // one signed vote per --as approver, each signed on this machine and sent to the team server
        let a = null;
        for (const me of await remoteSigner()) a = await remoteVote(remoteServer(), me, 'approvals', argv[1].toUpperCase(), cmd, { show: cmd === 'approve' ? showRemote : () => {} });
        console.log(printable(`${a.id} ${a.status}: ${a.summary}${a.quorum ? `  · quorum ${a.quorum.progress}` : ''}${a.status === 'approved' && a.use_by ? ` (use by ${a.use_by.slice(11, 16)} UTC)` : ''}`));
        break;
      }
      if (teamEnabled()) {
        // one signed vote per approver; the request is approved when its quorum is met. There is no owner override:
        // approving needs --as, and the owner key signs nothing here
        if (cmd === 'approve' && !opts('as').length) needAs('approving');
        if (cmd === 'approve') showRequest(argv[1]);
        // an approver who already voted on this request is told so before typing a passphrase
        const q = getApproval(argv[1])?.quorum;
        for (const id of new Set(opts('as'))) if (q && [...(q.approved_by ?? []), ...(q.denied_by ?? [])].includes(id)) throw new Error(`approver ${id} already voted on ${argv[1]} (${q.progress})`);
        const signers = await approverSigners();
        let a = null;
        if (!signers.length) a = decide(argv[1], cmd, 'cli', {});
        for (const s of signers) a = decide(argv[1], cmd, `cli:${s.id}`, { signer: s.key, approver: s.id });
        console.log(printable(`${a.id} ${a.status}: ${a.summary}${a.quorum ? `  · quorum ${a.quorum.progress}` : ''}${a.status === 'approved' && a.use_by ? ` (use by ${a.use_by.slice(11, 16)} UTC)` : ''}`));
        break;
      }
      if (cmd === 'approve') ownerGate('approve');
      // with an owner key, show what is being signed before asking for the passphrase
      if (cmd === 'approve' && ownerKeyConfigured()) showRequest(argv[1]);
      const signer = cmd === 'approve' ? await ownerSigner() : null;
      const a = decide(argv[1], cmd, 'cli', { signer });
      console.log(printable(`${a.id} ${a.status}: ${a.summary}${a.use_by ? ` (use by ${a.use_by.slice(11, 16)} UTC)` : ''}`));
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'grants': {
    const items = listGrants();
    if (!items.length) console.log('No spend grants.');
    for (const g of items) console.log(`${g.id}  ${g.status.padEnd(8)} ${g.agentId ? `[${g.agentId}] ` : ''}${g.counterparty}${g.status === 'unscoped' ? ' (pre-0.7.1 swap grant: covers nothing)' : ''}  $${g.remainingUsd} of $${g.maxUsdTotal} left${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''}  expires ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC${g.why ? `\n    ${g.why}` : ''}`);
    break;
  }
  case 'grant': {
    // the team subcommands: with the preview off on this machine and no team server they refuse and write nothing
    // (never fall through to an owner grant)
    if (TEAM_GRANT_SUBS.includes(argv[1])) { await runTeamGrantCli('grant', argv[1]); break; }
    // owner-only: the agent has no tool that creates or extends a grant
    const [who, usd, hours] = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !['--per-tx', '--agent', '--as', '--key-file'].includes(all[i - 1]));
    if (!who || !usd || !hours) { console.error(`usage: leeway-mcp grant <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>]   (counterparty: merchant host, 0x address or kyberswap:<chain>:<sellTokenAddress>; max $${Math.min(policy.grantMaxUsd, policy.hardCapUsd)}, ${policy.grantMaxHours}h)`); process.exit(1); }
    try {
      if (!teamEnabled()) ownerGate('grant');
      const team = teamEnabled() ? await approverSigners() : null;
      if (team && !team.length) needAs('a grant');
      const g = createGrant({ counterparty: who, maxUsdTotal: usd, hours, maxUsdPerTx: opt('per-tx'), agent: opt('agent'), createdVia: 'cli', ...(team ? { approvers: team } : { signer: await ownerSigner() }) });
      console.log(`${g.id} granted: up to $${g.maxUsdTotal} to ${g.counterparty}${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''} until ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC${g.agentId ? ` for agent ${g.agentId}` : ''}`);
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'revoke-grant': {
    if (!argv[1]) { console.error('usage: leeway-mcp revoke-grant <id>'); process.exit(1); }
    try {
      const g = revokeGrant(argv[1], 'cli');
      console.log(`${g.id} revoked: ${g.counterparty}, $${g.spentUsd} of $${g.maxUsdTotal} was used`);
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'sessions':
  case 'session': {
    // owner-only: the agent has no tool that starts, extends or ends a session
    // `sessions` is `session list` only: any other word after it is refused, not read as `list` (red team AR I-3)
    if (cmd === 'sessions' && argv[1] != null && argv[1] !== 'list' && !argv[1].startsWith('-')) { console.error(`leeway-mcp sessions only lists sessions: did you mean \`leeway-mcp session ${argv[1]}\`?`); process.exit(1); }
    const sub = cmd === 'sessions' ? 'list' : argv[1] || 'list';
    if (TEAM_GRANT_SUBS.includes(sub)) { await runTeamGrantCli('session', sub); break; }
    const when = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
    const line = (s) => `${s.id}  ${s.status.padEnd(8)} ${s.merchants.join(', ')}  ${s.left}  (max $${s.maxUsdPerPayment}/payment)  ${s.status === 'ended' ? `ended ${when(s.endedAt ?? s.expiresAt)}` : `expires ${when(s.expiresAt)}`}${s.template ? `  [${s.template}]` : ''}${s.why ? `\n    ${s.why}` : ''}`;
    const usage = () => `usage: leeway-mcp session start --budget <usd> --per-payment <usd> --merchant <host> [--merchant <host>...] --hours <h> [--max-payments <n>]\n       leeway-mcp session start --template <name> --merchant <host>   (templates: ${sessionTemplates().map((t) => t.name).join(', ')})\n       leeway-mcp session list | end <id> | templates | suggest [--days 14] [--hours 8] [--json]\nmerchant: api.example.com, api.example.com:8443 or *.api.example.com; max $${Math.min(policy.grantMaxUsd, policy.hardCapUsd)}, ${policy.sessionMaxHours}h`;
    try {
      if (sub === 'suggest') {
        // read-only: proposes sessions from the verified ledger and prints the commands; starts and writes nothing
        const { suggestSessions, formatSuggestions, ledgerRefusal, DEFAULT_DAYS, DEFAULT_HOURS } = await import('./sessionsuggest.js');
        // only --days <n>, --hours <n> and --json: anything else is refused before the ledger is read (red team AR I-3)
        const rest = argv.slice(2);
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === '--json') continue;
          if ((rest[i] === '--days' || rest[i] === '--hours') && rest[i + 1] != null && /^\d+(\.\d+)?$/.test(rest[i + 1])) { i++; continue; }
          throw new Error(`unexpected "${rest[i]}"\n${usage()}`);
        }
        const snap = ledgerSnapshot({ readOnly: true });
        const refused = ledgerRefusal(snap);
        if (refused) { console.error(`No suggestion: ${refused}.`); process.exit(1); }
        const days = Math.min(90, Math.max(1, Math.floor(Number(opt('days', DEFAULT_DAYS))) || DEFAULT_DAYS));
        const hours = Math.min(policy.sessionMaxHours, Math.max(1, Number(opt('hours', DEFAULT_HOURS)) || DEFAULT_HOURS));
        const recent = listSessions({ sinceHours: days * 24 });
        const active = recent.filter((s) => s.status === 'active');
        // hosts the look-alike check compares with: those a session the owner started names (not a hand-written record)
        const knownHosts = recent.filter((s) => ['active', 'used_up', 'expired', 'ended'].includes(s.status)).flatMap((s) => s.merchants);
        // an approval counts as the owner's only when the proof in its ledger entry verifies (red team AR-1)
        const { decisionPayload } = await import('./approvals.js');
        const { verifyProof } = await import('./owner.js');
        const verifyDecision = (d) => verifyProof(decisionPayload(d.approval, d.paramsHash, d.useBy), d.proof);
        // with an owner key, or without one under the 1.3.0 rule (no LEEWAY_UNKEYED_OWNER opt-out), only proofs that verify
        // count; without a key and under that rule `session start` is refused, so no command is offered as ready to run
        const { ownerProofRequired } = await import('./owner.js');
        const r = suggestSessions({ entries: snap.entries, days, hours, limits: { sessionMaxHours: policy.sessionMaxHours, maxUsd: Math.min(policy.grantMaxUsd, policy.hardCapUsd), denylist: policy.denylist, knownHosts }, activeSessions: active, verifyDecision, requireVerified: ownerProofRequired() });
        const startRefusal = !ownerKeyConfigured() && ownerProofRequired() ? 'Leeway refuses `session start` without an owner key: run `npx -y leeway-mcp owner-key init` in your own terminal first' : null;
        if (argv.includes('--json')) console.log(JSON.stringify({ ledger: { ok: true, entries: snap.count, head: snap.head }, ownerKey: ownerKeyConfigured(), startRefusal, ...r }, null, 2));
        else console.log(formatSuggestions(r, { ownerKey: ownerKeyConfigured(), startRefusal }).join('\n'));
        break;
      }
      if (sub === 'list') {
        const items = listSessions();
        if (!items.length) console.log('No budget sessions.');
        for (const s of items) console.log(line(s));
      } else if (sub === 'templates') {
        for (const t of sessionTemplates()) console.log(`${t.name.padEnd(12)} ${t.description}${t.merchants.length ? `  merchants: ${t.merchants.join(', ')}` : ''}`);
      } else if (sub === 'end') {
        if (!argv[2]) throw new Error('usage: leeway-mcp session end <id>');
        const s = endSession(argv[2], 'cli');
        console.log(`${s.id} ended: ${s.merchants.join(', ')}, $${s.spentUsd} of $${s.maxUsdTotal} was used in ${s.payments} payment(s)`);
      } else if (sub === 'start') {
        const template = opt('template');
        const merchants = opts('merchant');
        const tplMerchants = template ? sessionTemplates().find((t) => t.name === template.toLowerCase())?.merchants.length : 0;
        if (template ? !merchants.length && !tplMerchants : !merchants.length || !opt('budget') || !opt('per-payment') || !opt('hours')) throw new Error(usage());
        if (!teamEnabled()) ownerGate('session start');
        const team = teamEnabled() ? await approverSigners() : null;
        if (team && !team.length) needAs('a session');
        const s = createSession({ merchants: merchants.length ? merchants : undefined, budgetUsd: opt('budget'), perPaymentUsd: opt('per-payment'), hours: opt('hours'), maxPayments: opt('max-payments'), template, agent: opt('agent'), createdVia: 'cli', ...(team ? { approvers: team } : { signer: await ownerSigner() }) });
        console.log(`${s.id} started: x402 payments to ${s.merchants.join(', ')}, up to $${s.maxUsdTotal} in total, max $${s.maxUsdPerPayment} per payment${s.maxPayments != null ? `, at most ${s.maxPayments} payments` : ''}, until ${when(s.expiresAt)}${s.signed_via ? ` (signed: ${s.signed_via})` : ''}`);
      } else throw new Error(usage());
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'radar': {
    // owner view of the spend radar: computed only from a ledger whose hash chain verifies (exit 1 otherwise)
    const days = Math.min(365, Math.max(1, Math.floor(Number(opt('days', 7))) || 7));
    if (argv.includes('--json')) {
      const a = analyze({ days });
      console.log(JSON.stringify(a.ok ? { ...a, alerts: radarAlerts({ hours: days * 24 }).alerts } : a, null, 2));
      process.exitCode = a.ok ? 0 : 1;
    } else {
      const r = formatRadar({ days });
      process.stdout.write(r.text);
      process.exitCode = r.ok ? 0 : 1;
    }
    break;
  }
  case 'intents':
  case 'intent': {
    // the agent proposes (propose_intent); only the owner approves, denies or ends a mandate
    const sub = cmd === 'intents' ? 'list' : argv[1] || 'list';
    const when = (iso) => (iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '?');
    const line = (i) => `${i.id}  ${i.status.padEnd(12)} ${i.scope?.action ?? '?'} on ${i.scope?.chain ?? '?'}  $${i.remaining_usd ?? i.scope?.max_total_usd} of $${i.scope?.max_total_usd}${i.transactions_left != null ? `, ${i.transactions_left} of ${i.scope?.max_transactions} tx left` : ''}  ${i.valid_until ? `until ${when(i.valid_until)}` : `request expires ${when(i.expires_at)}`}  "${i.scope?.purpose ?? ''}"`;
    const show = (i) => {
      const s = i.scope;
      console.log(`${i.id}  ${i.status}  (scope hash ${i.scope_hash})`);
      console.log(`  purpose (written by the agent): ${s.purpose}`);
      console.log(`  action:     ${s.action} on ${s.chain}`);
      console.log(`  ${s.action === 'swap' ? 'sell:      ' : 'assets:    '} ${s.assets.map((a) => `${a.symbol ?? ''} ${a.asset}`.trim()).join(', ') || 'none may leave the wallet'}`);
      if (s.buy_assets) console.log(`  buy:        ${s.buy_assets.map((a) => `${a.symbol ?? ''} ${a.asset}`.trim()).join(', ')}`);
      if (s.max_slippage_bps != null) console.log(`  slippage:   at most ${s.max_slippage_bps} bps`);
      if (s.schemes) console.log(`  schemes:    ${s.schemes.join(', ')}${s.schemes.includes('upto') ? ' (upto is charged at its maximum)' : ''}`);
      if (s.protocols) console.log(`  protocols:  ${s.protocols.join(', ')}`);
      if (s.counterparties) console.log(`  ${s.action === 'x402' ? 'merchants: ' : 'recipients:'} ${s.counterparties.join(', ')}`);
      if (s.contract) console.log(`  contract:   ${s.contract}  methods ${s.methods.join(', ')}`);
      if (s.action === 'contract-call') console.log(`  allowances (charged to the budget): ${s.allowances ? s.allowances.map((x) => `${x.amount != null ? `${x.amount} ${x.symbol} (about $${x.value_usd}, ${x.amount_atomic} smallest units)` : `${x.amount_atomic} smallest units (no price: not coverable)`} of ${x.token} to ${x.spender}`).join('; ') : 'none'}`);
      console.log(`  budget:     $${s.max_total_usd} in total, at most $${s.max_per_tx_usd} per transaction, at most ${s.max_transactions} transactions`);
      console.log(`  validity:   ${s.hours}h from approval${i.valid_until ? ` (${when(i.valid_from)} to ${when(i.valid_until)})` : ''}`);
      if (i.spent_usd != null) console.log(`  used:       $${i.spent_usd} in ${i.transactions} transaction(s), $${i.remaining_usd} and ${i.transactions_left} transaction(s) left`);
      console.log('  never waived: deny lists, hard cap, velocity limits, counterparty budgets, unknown reputation, simulation warnings, authority changes');
    };
    try {
      if (sub === 'list') {
        const items = listIntents();
        if (!items.length) console.log('No intent mandates.');
        for (const i of items) console.log(line(i));
      } else if (['show', 'approve', 'deny', 'end'].includes(sub)) {
        if (!argv[2]) throw new Error(`usage: leeway-mcp intent ${sub} <id>`);
        const i = remoteServer() && ['approve', 'deny'].includes(sub) ? { id: argv[2] } : getIntent(argv[2]);
        if (!i) throw new Error(`no intent with id ${argv[2]}`);
        if (sub === 'show') show(i);
        else if (sub === 'end') { const v = endIntent(argv[2], 'cli'); console.log(`${v.id} ended: $${v.spent_usd} of $${v.scope.max_total_usd} was used in ${v.transactions} transaction(s)`); }
        else {
          // the owner sees the whole scope before deciding (and before typing the passphrase)
          if (sub === 'approve' && !remoteServer()) show(i);
          if (remoteServer()) {
            let v = null;
            for (const me of await remoteSigner()) v = await remoteVote(remoteServer(), me, 'intents', argv[2], sub, { show: (r) => { if (sub === 'approve') show(r); } });
            console.log(`${v.id} ${v.status}${v.valid_until ? `: valid until ${when(v.valid_until)}` : ''}${v.quorum ? `  · quorum ${v.quorum.progress}` : ''}`);
          } else if (teamEnabled()) {
            const signers = await approverSigners();
            if (!signers.length && sub === 'approve') needAs('approving a mandate');
            let v = signers.length ? null : decideIntent(argv[2], sub, 'cli');
            for (const s of signers) v = decideIntent(argv[2], sub, `cli:${s.id}`, { signer: s.key, approver: s.id });
            console.log(`${v.id} ${v.status}${v.valid_until ? `: valid until ${when(v.valid_until)}` : ''}${v.quorum ? `  · quorum ${v.quorum.progress}` : ''}`);
          } else {
            if (sub === 'approve') ownerGate('intent approve');
            const v = decideIntent(argv[2], sub, 'cli', { signer: sub === 'approve' ? await ownerSigner() : null });
            console.log(sub === 'approve' ? `${v.id} approved: valid until ${when(v.valid_until)}${v.signed_via ? ` (signed: ${v.signed_via})` : ''}` : `${v.id} denied`);
          }
        }
      } else throw new Error('usage: leeway-mcp intent list | show <id> | approve <id> | deny <id> | end <id>');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'doctor': {
    // exitCode, not exit(): a hard exit while fetch sockets close can abort on Windows
    process.exitCode = await doctor({ host: opt('host'), port: opt('port'), version: VERSION, health: argv.includes('--health'), probe: opt('probe') });
    break;
  }
  case 'owner-state': {
    // the owner's reset (hands-on review 1.5.2, P2-b): a terminal, a typed confirmation, and a loud ledger entry
    try {
      if (argv[1] === 'accept-reset') {
        // the owner accepts an owner-state reset the ledger records: until then every server start warns and alerts
        // (hands-on re-review P1: a reset an agent appended is never silent)
        if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('owner-state accept-reset is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
        const ev = evaluateOwnerState();
        if (!ev.reset) throw new Error('the ledger records no owner-state reset (or it uses a custom LEEWAY_LEDGER path): nothing to accept');
        if (ev.reset.accepted) throw new Error(`the owner-state reset at ledger entry ${ev.reset.seq} was accepted already`);
        const acc = ev.recorded?.accepted;
        console.error(`The owner state was reset at ${String(ev.reset.at ?? '').slice(0, 16).replace('T', ' ')} UTC (ledger entry ${ev.reset.seq}${ev.reset.by ? `, by ${ev.reset.by}` : ''}).`);
        console.error(`Anchored after it, and in force: ${acc ? describeOwnerState(acc) : 'nothing yet (start the server first)'}`);
        console.error('If you did not reset it yourself, or these are not your settings, press Ctrl+C: something running as your OS user (the agent?) did it (docs/AGENT_PROOF.md).');
        if (!acc) throw new Error('nothing is anchored since the reset: start the server once with your settings, then run this again');
        const answer = await promptLine('Type "accept reset" to go on: ');
        if (answer.trim().toLowerCase() !== 'accept reset') throw new Error('not accepted: nothing was changed');
        if (acc.owner.mode === 'key') {
          const keyFile = opt('key-file') || ownerKeyFile;
          const key = unlockKeyFile(await promptPassphrase(`Passphrase of the owner key anchored after the reset (${keyFile}): `), keyFile);
          const pubB64 = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
          if (pubB64 !== acc.owner.key) throw new Error(`this key (${ownerKeyFingerprint(pubB64).slice(0, 23)}) is not the owner key anchored after the reset (${ownerKeyFingerprint(acc.owner.key).slice(0, 23)}): if that is not your key, the agent anchored its own; see docs/AGENT_PROOF.md`);
        }
        const r = acceptOwnerReset({ by: 'cli' });
        const text = `the owner-state reset at ledger entry ${r.seq} was accepted with \`leeway-mcp owner-state accept-reset\`; in force: ${describeOwnerState(acc)}. If you did not do this, something running as your OS user (the agent?) did`;
        await Promise.race([notifyOwner({ html: `<b>Leeway · owner state reset accepted</b>\n${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [text] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        console.log(`Accepted: the reset at ledger entry ${r.seq} no longer warns at start (doctor keeps a row for it). Recorded in ${r.copies.join(' and ')} and in the ledger.`);
        break;
      }
      if (argv[1] !== 'reset') throw new Error('usage: leeway-mcp owner-state reset | accept-reset [--key-file <file>]   (reset: start over, the next server start anchors the settings it starts with; accept-reset: stop the start warning about a reset you made; `owner-key changes` shows the owner state)');
      if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('owner-state reset is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
      console.error(`This resets the owner state: ${ownerStateFile} is moved aside, and its copies outside the state folder (with the ledger head they keep) are cleared.`);
      console.error('The next server start anchors the settings it starts with (owner key, Telegram owner chat, limits, chains), with a WARNING. A held owner change is dropped, not applied.');
      console.error('The reset is recorded in the ledger and sent to the owner channels. If you did not mean to start over, press Ctrl+C.');
      const answer = await promptLine('Type "reset owner state" to go on: ');
      if (answer.trim().toLowerCase() !== 'reset owner state') throw new Error('not reset: nothing was changed');
      const r = resetOwnerState({ by: 'cli' });
      const text = `the owner state was reset with \`leeway-mcp owner-state reset\` (ledger entry ${r.entry.seq}). The next server start anchors the settings it starts with. If you did not do this, something running as your OS user (the agent?) did`;
      await Promise.race([notifyOwner({ html: `<b>Leeway · owner state reset</b>\n${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [text] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
      console.log(`Reset: ledger entry ${r.entry.seq} (owner_state_reset) records it.${r.moved ? ` The old owner state is in ${r.moved}.` : ''}${r.cleared.length ? ` Cleared: ${r.cleared.join(', ')}.` : ''}`);
      console.log('Restart your MCP client: the server anchors the settings it starts with. Create the owner key first if you want one (`leeway-mcp owner-key init`). Every start then warns about the reset until you run `leeway-mcp owner-state accept-reset`.');
      if (anchorConfigured()) console.log('The ledger head pinned in your Telegram owner chat is not reset (anything running as your OS user could run this command): if it names a later entry than this ledger has, or another owner key, unpin the "Leeway ledger anchor" message there yourself before you restart.');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'owner-key': {
    try {
      if (argv[1] === 'init' && argv.includes('--rotate')) {
        // a new owner key next to the anchored one (hands-on re-review P3-2): the switch is a held owner change, confirmed
        // with the OLD key or the Telegram owner chat; the old key stays trusted until then
        const out = opt('out');
        if (!out) throw new Error('usage: leeway-mcp owner-key init --rotate --out <new key file>   (a new file: the current key file stays, it confirms the switch)');
        if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('the owner passphrase is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
        const pass = await promptPassphrase('New owner passphrase (10+ chars): ');
        if (pass !== await promptPassphrase('Repeat it: ')) throw new Error('the passphrases differ');
        const k = initOwnerKey(pass, path.resolve(out));
        console.log(`New owner key created: ${k.file}`);
        console.log(`  public key ${k.publicKey}`);
        console.log(`  fingerprint ${ownerKeyFingerprint(k.publicKey)}`);
        console.log('To switch to it:');
        console.log(`  1. In EVERY MCP client config (and firewall.env / leeway.env): LEEWAY_OWNER_KEY_FILE=${k.file} and LEEWAY_OWNER_PUBKEY=${k.publicKey}`);
        console.log('  2. Restart: the server holds the key change (owner change C...; `leeway-mcp owner-key changes` lists it). Until it is confirmed, no owner key counts in a process with the new settings; Telegram buttons still work.');
        console.log(`  3. Confirm it with the OLD key: leeway-mcp owner-key confirm <id> --key-file ${ownerKeyFile}  (or the Confirm button in the Telegram owner chat), then restart.`);
        console.log('  4. Keep the old key file until the change is confirmed; then you may delete it.');
        console.log('  5. Team approvals: a team roster counts only when the owner key in force signed it, so after the confirmed switch the team refuses until you sign it once with the new key: run `leeway-mcp team sign` in your own terminal. It shows the roster the team\'s chain leads to (every approver with their key fingerprint, the quorum) and any later version as UNAPPROVED; check them and type the ledger entry it names, then the new passphrase.');
      } else if (argv[1] === 'init') {
        const k = await initOwnerKeyInteractive();
        console.log(`Owner key created: ${k.file}`);
        console.log(`  public key ${k.publicKey}`);
        console.log(`  fingerprint ${ownerKeyFingerprint(k.publicKey)}`);
        console.log('From the next server start, approvals and grants count only when signed with it (CLI, with your passphrase) or pressed in the Telegram owner chat. Keep the passphrase to yourself: it, not the terminal, is what tells you apart from the agent.');
        console.log('Pin it in the MCP client config env (not in config.env) so a changed key file is not trusted: LEEWAY_OWNER_PUBKEY=' + k.publicKey);
        console.log('Team approvals: a team roster set up before this key does not count once the key is in force (it is not signed with it). After the restart, check the approvers (`leeway-mcp team show`, `leeway-mcp doctor`) and sign the roster once: `leeway-mcp team sign` shows every approver with their key fingerprint and any version you did not approve before it asks for the passphrase.');
      } else if (argv[1] === 'confirm') {
        // a held owner change (ownerstate.js), signed with the ANCHORED owner key: --key-file names its file when the key
        // file in place is another one (a rotated key: keep the old file until the change is confirmed)
        const id = argv[2];
        if (!id) throw new Error('usage: leeway-mcp owner-key confirm <change id> [--key-file <anchored owner key file>]');
        const ev = evaluateOwnerState();
        const h = heldChange(ev, id);
        console.error(`owner change ${h.change} (held since ${String(h.at).slice(0, 16).replace('T', ' ')} UTC):\n  ${h.items.join('\n  ')}\nafter it: ${describeOwnerState(h.state)}`);
        // refused before the passphrase is asked: a change this version cannot show is never signed here (review r2, F3-1)
        if (h.unshown) throw new Error(unshownRefusal(h));
        const keyFile = opt('key-file') || ownerKeyFile;
        const key = unlockKeyFile(await promptPassphrase(`Passphrase of the anchored owner key (${keyFile}; signs this change): `), keyFile);
        const r = decideChange(h.change, { signer: key, by: 'cli', ev });
        console.log(`owner change ${r.change} confirmed (signed with the anchored owner key). Restart your MCP client so the server applies it.`);
      } else if (argv[1] === 'changes') {
        const ev = evaluateOwnerState();
        console.log(`owner state ${ev.file}\n  ${ev.anchoredNow ? 'not anchored yet (the server anchors it at its first start)' : `anchored ${String(ev.anchor?.at ?? '').slice(0, 16).replace('T', ' ')} UTC${ev.anchor?.onUsedLedger ? ' (on a ledger that already had entries)' : ''}`}\n  in force: ${describeOwnerState(ev.effective)}`);
        for (const w of ev.warnings) console.log(`  WARNING: ${w}`);
        for (const x of ev.history.slice(1)) console.log(`  ${String(x.at).slice(0, 16).replace('T', ' ')} UTC ${x.how}${x.change ? ` (${x.change})` : ''}`);
        for (const h of allHeld(ev)) console.log(`  HELD ${heldLine(h)}`);
        if (!allHeld(ev).length) console.log('  nothing is held: the settings this command sees match the anchored ones (the server compares its own settings at start)');
      } else if (argv[1] === 'show') {
        for (const h of ownerEval ? allHeld(ownerEval) : []) console.log(`HELD: ${heldLine(h)}`);
        console.log(ownerKeyConfigured() ? `owner key ${ownerPublicKeyB64()} (${ownerKeySource()})
  fingerprint ${ownerKeyFingerprint(ownerPublicKeyB64())} (SHA-256 of the public key)` : unkeyedOwnerActions()
          ? `${NO_OWNER_KEY_WARNING} (${UNKEYED_ENV}=${UNKEYED_VALUE} is set). Run \`leeway-mcp owner-key init\` in your own terminal.`
          : `${NO_OWNER_KEY_WARNING} by editing Leeway's settings and files. Approve, grant and session start are refused without one: ${OWNER_KEY_HINT}.`);
      } else throw new Error('usage: leeway-mcp owner-key init [--rotate --out <new key file>] | show | changes | confirm <change id> [--key-file <file>]');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'agents': {
    // owner-only: the agents have no tool that adds, rotates or disables an agent. With an owner key, add, rotate
    // and disable sign the registry entry with it (passphrase from a terminal, like approve).
    const sub = argv[1] || 'list';
    const money = (v) => `$${Number(v).toFixed(2)}`;
    const show = (a) => `${a.id.padEnd(16)} ${String(a.status).padEnd(9)} ${a.name !== a.id ? `"${a.name}" ` : ''}${a.profile} (${a.tools.length} tools)  daily ${money(a.limits.dailyLimitUsd)}  per-tx ${money(a.limits.perTxLimitUsd)}  hard cap ${money(a.limits.hardCapUsd)}  ${a.limits.maxTxPerHour} tx/h  chains ${a.chains.join(',') || 'none'}${a.limits.allowlist ? `  allowlist ${a.limits.allowlist.join(',') || '(empty)'}` : ''}`;
    try {
      if (sub === 'list') {
        const src = registrySource();
        if (!src.kind) console.log(`Multi-agent mode is off (single agent). Add one with "leeway-mcp agents add <id>", then set LEEWAY_AGENTS_FILE=${DEFAULT_AGENTS_FILE} in the server env.`);
        for (const e of registryErrors()) console.error(printable(`registry error: ${e}`));
        if (src.kind && registryNeedsOwnerKey()) console.error(`refused: ${REGISTRY_NO_KEY_HINT}`);
        const items = src.kind ? listAgents() : [];
        if (src.kind && !items.length) console.log('No agents registered.');
        for (const a of items) console.log(show(a) + (a.refusedBecause ? `  (refused: ${a.refusedBecause})` : ''));
      } else if (sub === 'add') {
        const id = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
        if (!id) throw new Error('usage: leeway-mcp agents add <id> [--name "Research bot"] [--profile readonly|payments|full | --tools a,b] [--daily USD] [--per-tx USD] [--hard-cap USD] [--max-tx-per-hour N] [--max-micro-per-hour N] [--allowlist host1,host2] [--chains base-sepolia]');
        ownerGate('agents add');
        const signer = await ownerSigner();
        const r = addAgent(id, { name: opt('name'), profile: opt('profile'), tools: opt('tools'), daily: opt('daily'), perTx: opt('per-tx'), hardCap: opt('hard-cap'), maxTxPerHour: opt('max-tx-per-hour'), maxMicroPerHour: opt('max-micro-per-hour'), allowlist: opt('allowlist'), chains: opt('chains') }, { signer });
        console.log(`Agent ${r.agent.id} added to ${r.file}. Its token (shown ONCE, only its SHA-256 is stored):\n\n  ${r.token}\n`);
        console.log(`Effective settings (clamped by the global limits): ${r.agent.profile}, ${r.agent.tools.length} tools, daily ${money(r.agent.limits.dailyLimitUsd)}, per-tx ${money(r.agent.limits.perTxLimitUsd)}, hard cap ${money(r.agent.limits.hardCapUsd)}`);
        console.log(`HTTP: the agent sends "Authorization: Bearer <token>". stdio: run the server with LEEWAY_AGENT_ID=${r.agent.id}.`);
        if (!registrySource().kind) console.log(`Turn multi-agent mode on: set LEEWAY_AGENTS_FILE=${r.file} in the server env (env only, never config.env).`);
      } else if (sub === 'rotate') {
        if (!argv[2]) throw new Error('usage: leeway-mcp agents rotate <id>');
        ownerGate('agents rotate');
        const r = rotateAgent(argv[2], { signer: await ownerSigner() });
        console.log(`Agent ${r.agent.id}: new token (shown ONCE; the old one is revoked now):\n\n  ${r.token}\n`);
      } else if (sub === 'disable') {
        if (!argv[2]) throw new Error('usage: leeway-mcp agents disable <id>');
        const r = disableAgent(argv[2], { signer: await ownerSigner() });
        console.log(`Agent ${r.agent.id} disabled: its token is refused from now on (recorded in the ledger).`);
      } else throw new Error('usage: leeway-mcp agents add <id> [options] | list | rotate <id> | disable <id>');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'ledger': {
    if (argv[1] === 'verify') {
      // the hash chain, recomputed, and the head marker (the MCP tool verify_ledger); exit 1 when either fails: a chain
      // that verifies but is shorter than ledger.head.json recorded is a truncated ledger, not an OK one. With a Telegram
      // owner chat, the head pinned there too (tganchor.js; read only)
      if (anchorConfigured()) { const a = await checkAnchor(); if (a.state !== 'checked' && !argv.includes('--json')) console.error(`[leeway-mcp] Telegram ledger anchor: ${a.state}: ${a.detail}${a.state === 'unreachable' ? ' (checked against the local head copies only)' : ''}`); }
      const v = verifyLedgerFull();
      if (argv.includes('--json')) console.log(JSON.stringify(v, null, 2));
      // a marker behind the ledger is said, as doctor says it, never as "matches" (hands-on review 1.5.0, P3-10)
      else if (v.ok) console.log(`ledger OK: ${v.entries} entries, hash chain intact, head ${v.head} (entry ${v.entries}), ${v.head_marker_behind > 0 ? `but ${v.warning}` : v.head_marker ? 'head marker matches' : 'no head marker yet (ledger.head.json is written with the next ledger entry)'}\n  ${v.file}`);
      else if (!v.chain_ok) console.error(`LEDGER FAILS VERIFICATION at entry ${v.firstBadSeq}: ${v.error}\n  ${v.file}\n  restore it from a backup; never edit it by hand`);
      else console.error(`LEDGER WENT BACKWARDS: ${v.rewind.detail}\n  ${v.file}\n  the chain of the ${v.entries} entries present verifies (head ${v.head}), but entries are missing or replaced.\n  ${v.rewind.fix ?? 'Restore the newest ledger.jsonl and ledger.head.json from a backup, or run `leeway-mcp ledger acknowledge-rewind` in a terminal'}\n  A truncated tail whose head marker was rewritten too is only detectable against a copy of the head kept elsewhere: compare with the head line you exported (docs/LEDGER_EXPORT.md)`);
      if (!v.ok) process.exitCode = 1;
      break;
    }
    if (argv[1] === 'export') {
      // ledger export (ledgerexport.js): CSV / JSON / NDJSON to stdout or --out, PDF to --out (or a pipe); verified ledger
      // only, a ledger that went backwards only with --allow-rewound, one that fails verification only with --allow-broken
      // (every row marked). --out never lands in the state directory, never replaces a file without --force, never
      // follows a symlink, and is written as a temporary file renamed into place; its manifest (--out f: f.manifest.json,
      // or --manifest) carries the file's SHA-256 and the ledger head, signed with the Verified issuer key or the owner key
      const usage = 'usage: leeway-mcp ledger export --format csv|json|ndjson|pdf [--since|--from 7d|YYYY-MM-DD] [--until|--to YYYY-MM-DD] [--agent <id>] [--spends] [--out <file> [--force]] [--manifest <file>] [--sign auto|owner|issuer|none] [--allow-rewound] [--allow-broken]';
      try {
        const X = await import('./ledgerexport.js');
        const format = String(opt('format', 'csv')).toLowerCase();
        if (!X.FORMATS.includes(format)) throw new Error(usage);
        if (opt('since') && opt('from')) throw new Error('--since and --from are the same option: give one');
        if (opt('until') && opt('to')) throw new Error('--until and --to are the same option: give one');
        const signMode = String(opt('sign', 'auto')).toLowerCase();
        if (!['auto', 'owner', 'issuer', 'none'].includes(signMode)) throw new Error(usage);
        const out = opt('out');
        const manifestOut = opt('manifest') ?? (out ? X.manifestPathFor(out) : null);
        if (format === 'pdf' && !out && process.stdout.isTTY) throw new Error('a PDF is binary: add --out <file.pdf> (or pipe the output to a file)');
        let r;
        try {
          r = X.exportLedger({ format, since: opt('since') ?? opt('from'), until: opt('until') ?? opt('to'), agent: opt('agent') ?? null, spendsOnly: argv.includes('--spends'), allowRewound: argv.includes('--allow-rewound'), allowBroken: argv.includes('--allow-broken') });
        } catch (e) {
          if (e.code === 'LEDGER_UNVERIFIED') throw new Error(`${e.message}\n  For a forensic copy of the ledger as it is, every row marked with its chain status, add --allow-broken (spending stays stopped)`);
          throw e;
        }
        const h = r.export.header;
        if (h.ledger.warning) console.error(`WARNING: ${h.ledger.warning}`);
        // the manifest's signer: --sign auto takes the Verified issuer key when there is one, else the owner key when a
        // terminal can ask for its passphrase, else writes the manifest unsigned and says so
        let signer = null, role = null;
        if (manifestOut && signMode !== 'none') {
          if (signMode === 'issuer' || signMode === 'auto') {
            const { loadIssuerKey } = await import('./verified.js');
            const k = loadIssuerKey();
            if (k) { signer = k.privateKey; role = 'issuer'; } else if (signMode === 'issuer') throw new Error('--sign issuer: there is no Leeway Verified issuer key (create one with `leeway-mcp verified issuer init`), or use --sign owner');
          }
          if (!signer && (signMode === 'owner' || (signMode === 'auto' && ownerKeyConfigured() && process.stdin.isTTY && process.stderr.isTTY))) {
            if (!ownerKeyConfigured()) throw new Error(`--sign owner: there is no owner key. ${OWNER_KEY_HINT}`);
            // since 1.5.0 --sign auto asks in a terminal: a wrong or empty answer stops the export (nothing written) and
            // says how to export without signing (hands-on review 1.5.0, P3-3)
            try { signer = unlockOwnerKey(await promptPassphrase('Owner passphrase (signs the export manifest; --sign none skips it): ')); } catch (e) {
              throw new Error(`${e.message}: nothing was exported. Try again, or add --sign none to write the export with an unsigned manifest`);
            }
            role = 'owner';
          }
        }
        // both files are checked before either is written: an existing manifest never leaves a fresh export without one,
        // and a refused path (state directory, a key, the policy, config.env, the sanctions list, the x402 index) for
        // either stops the command before anything is written
        for (const f of [out, manifestOut]) if (f) X.checkExportTarget(f);
        // the export itself first: "--out f" that exists is named as the export, not as its f.manifest.json
        if (out && !argv.includes('--force') && fs.existsSync(out)) throw new Error(`${out} already exists: choose another --out name, or add --force to replace it${manifestOut ? ' and its manifest' : ''}`);
        if (manifestOut && !argv.includes('--force') && fs.existsSync(manifestOut)) throw new Error(`${manifestOut} already exists${opt('manifest') ? '' : ` (the manifest of --out ${out})`}: choose another ${opt('manifest') ? '--manifest' : '--out (or --manifest)'} name, or add --force to replace it`);
        const manifest = manifestOut ? X.signManifest(X.buildManifest(r.export, r.data, { format, file: out ?? null }), signer, role ?? 'issuer') : null;
        // with --out the export is written first (a manifest never describes a file that is not there); to stdout, the
        // manifest is written first, so a refused --manifest path stops the command before anything is printed
        const writeManifest = () => {
          const m = X.writeExportFile(manifestOut, JSON.stringify(manifest, null, 2) + '\n', { force: argv.includes('--force') });
          console.error(`wrote ${m}: SHA-256 ${manifest.payload.export.sha256}, ${manifest.signature ? `signed with the ${role} key ${manifest.payload.signer.fingerprint}` : 'UNSIGNED'}`);
          if (!manifest.signature && signMode !== 'none') console.error('the manifest is UNSIGNED: there is no Verified issuer key, and no owner key or no terminal to ask for its passphrase (`leeway-mcp verified issuer init`, or --sign owner in a terminal)');
          console.error(`an auditor checks it with: leeway-mcp ledger verify-export ${out ?? '<file>'} --manifest ${m} --key <owner key fingerprint> [--keys <key document>] [--ledger <ledger.jsonl>]`);
        };
        if (out) {
          const written = X.writeExportFile(out, r.data, { force: argv.includes('--force') });
          // the exact total (what the file and the manifest carry) and, as 1.4.0 printed it, rounded to cents
          console.error(`wrote ${written}: ${h.rows} rows (${r.export.totals.spends} spends, total USD ${r.export.totals.usd_exact} exact, $${X.centsHalfUp(r.export.totals.usd_exact)} rounded to cents), ledger ${h.ledger.verified === false ? `BROKEN at entry ${h.ledger.broken.first_bad_seq}` : `head entry ${h.ledger.head_seq} ${h.ledger.head_hash}`}`);
          console.error('the export contains counterparties and amounts: share it like a bank statement');
          if (manifest) writeManifest();
        } else {
          if (manifest) writeManifest();
          process.stdout.write(r.data);
        }
      } catch (e) { console.error(e.message); process.exit(1); }
      break;
    }
    if (argv[1] === 'verify-export') {
      // checks an export against its manifest (ledgerexport.js verifyExportManifest): file hash and size, the Ed25519
      // signature, whose key signed it (--key pinned, or an issuer key in the owner's key document, --keys), and with
      // --ledger that a copy of the ledger holds the head the manifest names and that the file is exactly the export
      // rebuilt from that copy (every row, column and total). Exit 0 when valid, 1 when not. The signing key must be
      // anchored (--key, or --keys with the owner key pinned by --key); --allow-unpinned turns that into a warning
      try {
        const file = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
        if (!file) throw new Error('usage: leeway-mcp ledger verify-export <file> [--manifest <file>] [--key <owner key|fingerprint>] [--keys <key document>] [--ledger <ledger.jsonl>] [--allow-unpinned] [--json]');
        const X = await import('./ledgerexport.js');
        const mf = opt('manifest') ?? X.manifestPathFor(file);
        let envelope;
        try { envelope = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch (e) {
          // no manifest at all: an export made before 1.5.0, or to stdout without --manifest, never had one
          if (e.code === 'ENOENT') throw new Error(`there is no manifest at ${mf}. An export has one only when it was written by leeway-mcp 1.5.0 or later with --out (next to it, as <file>.manifest.json) or --manifest; an older export, or one printed to stdout without --manifest, has none and cannot be checked this way. If the manifest is elsewhere, pass --manifest <file>; otherwise ask the owner for a new export with --out (it describes the ledger as it is now)`);
          throw new Error(`cannot read the manifest ${mf} (${e.code ?? e.message})`);
        }
        const read = (f) => (f ? fs.readFileSync(f, 'utf8') : null);
        const allowUnpinned = argv.includes('--allow-unpinned');
        const v = await X.verifyExportManifest(envelope, fs.readFileSync(file), { key: opt('key') ?? null, keys: read(opt('keys')), ledger: read(opt('ledger')), allowUnpinned });
        if (argv.includes('--json')) console.log(JSON.stringify(v, null, 2));
        else {
          console.log(`${v.verdict.toUpperCase()}${v.ok && !v.anchored ? ' (UNPINNED)' : ''}: ${file} against ${mf}`);
          for (const c of v.checks) console.log(`  ${c.status.padEnd(4)} ${c.id}: ${c.detail}`);
          if (v.ok && !v.anchored) console.log('UNPINNED (--allow-unpinned): the signer was not checked against a key you trust, so this result does not show who made the export');
        }
        if (!v.ok) process.exitCode = 1;
      } catch (e) { console.error(e.message); process.exit(1); }
      break;
    }
    // owner-only recovery after the ledger went backwards: needs a terminal, and the owner passphrase when an owner key is set
    try {
      if (argv[1] !== 'acknowledge-rewind') throw new Error('usage: leeway-mcp ledger acknowledge-rewind | verify [--json] | export --format csv|json|ndjson|pdf [--since|--from] [--until|--to] [--agent <id>] [--spends] [--out <file> [--force]] [--manifest <file>] [--sign auto|owner|issuer|none] [--allow-rewound] [--allow-broken] | verify-export <file> [--manifest <file>] [--key K] [--keys F] [--ledger F] [--allow-unpinned]');
      if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('acknowledge-rewind is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
      // the head pinned in the Telegram owner chat counts too (tganchor.js): a rewind only it shows is acknowledged here
      if (anchorConfigured()) { const a = await checkAnchor(); if (a.state !== 'checked') console.error(`Telegram ledger anchor: ${a.state}: ${a.detail}${a.state === 'unreachable' ? ' (checked against the local head copies only)' : ''}`); }
      const rw = ledgerRewind();
      if (!rw.rewound) { console.log('The ledger has not gone backwards: nothing to acknowledge.'); break; }
      ownerGate('acknowledge-rewind');
      console.error(`The spend ledger went backwards: ${rw.detail}.`);
      console.error('Acknowledging accepts the ledger as it is now: spends, grant and session usage and used-approval records in the lost entries are gone for good.');
      console.error('If you have a backup of the newest ledger.jsonl and ledger.head.json, restore those instead (Ctrl+C to cancel).');
      const answer = await promptLine('Type "acknowledge" to accept the ledger as it is now: ');
      if (answer.trim().toLowerCase() !== 'acknowledge') throw new Error('not acknowledged: nothing was changed');
      const r = acknowledgeRewind({ by: 'cli', signer: await ownerSigner() });
      console.log(`Acknowledged: ledger entry ${r.seq} (rewind_acknowledged${r.signed_via ? `, signed: ${r.signed_via}` : ''}) records it, and the head marker now names it.`);
      if (anchorConfigured()) console.log(await publishAnchor({ force: true }) ? `The head pinned in the Telegram owner chat now names entry ${r.seq}.` : 'The Telegram owner chat could not be updated now: the server pins the new head at its next start (this acknowledgement names the old pin, so it is accepted until then).');
      console.log('Restart the server: a running server keeps refusing approvals until it restarts.');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'sanctions': {
    // recipient screening (sanctions.js): what is loaded, whether an address is listed, and the refresh
    const S = await import('./sanctions.js');
    const sub = argv[1] || 'status';
    try {
      if (sub === 'status') {
        const st = S.sanctionsStatus();
        if (argv.includes('--json')) { console.log(JSON.stringify(st, null, 2)); break; }
        console.log(`recipient screening: ${st.enabled ? (st.broken ? 'ON, FAILING CLOSED (every spend is refused)' : 'on') : 'off'} (${st.why})`);
        for (const l of st.lists) console.log(`  ${l.list}, list dated ${l.list_date}: ${l.count} addresses · ${l.label} ${l.file}${l.sha256 ? ` · source sha256 ${l.sha256.slice(0, 16)}...` : ''}\n    file sha256 ${l.file_sha256}${l.pinned ? ' (pinned by LEEWAY_SANCTIONS_FILE_SHA256)' : ''} · addresses sha256 ${l.addresses_sha256}${!l.pinned && l.label === 'LEEWAY_SANCTIONS_FILE' ? `\n    not pinned: set LEEWAY_SANCTIONS_FILE_SHA256=${l.file_sha256} in the MCP client config env (environment only), so another file at that path is refused` : ''}`);
        if (st.malicious) console.log(`  ${st.malicious.list}, snapshot ${st.malicious.list_date}: ${st.malicious.count} addresses flagged as malicious · ${st.malicious.file}\n    ${st.malicious.sources.map((x) => `${x.name} (${x.published}, ${x.count} addresses, ${x.license})`).join('; ')}\n    addresses sha256 ${st.malicious.addresses_sha256} · a hit is a deny (LEEWAY_MALICIOUS_LIST=off in the environment turns it off)`);
        else if (st.enabled) console.log('  malicious-address list: off (LEEWAY_MALICIOUS_LIST=off)');
        if (st.enabled) console.log(`  if the extra list cannot be used: ${st.onError === 'open' ? 'OPEN (LEEWAY_SANCTIONS_ON_ERROR=open: skipped, screening with the bundled list only)' : 'closed (the server refuses to start)'}; the bundled list always fails closed`);
        for (const x of st.skipped) console.log(`  SKIPPED: ${x.label} ${x.file}: ${S.skippedWhy(x)}`);
        for (const e of st.errors) console.log(`  error: ${e}`);
        if (st.stale) console.log(`  warning: the newest list is ${st.ageDays} days old (more than ${st.staleDays}): refresh it (docs/SCREENING.md)`);
        console.log('Screening is a convenience, not legal compliance advice. Lists change: refresh regularly.');
        if (st.broken) process.exitCode = 1;
      } else if (sub === 'check') {
        const a = String(argv[2] ?? '').trim();
        if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error('usage: leeway-mcp sanctions check <0x address>');
        if (!S.screeningOn()) { console.log('recipient screening is off (LEEWAY_SANCTIONS=off or no list): nothing checked'); break; }
        if (S.sanctions.broken) throw new Error(S.brokenReason());
        const h = S.sanctionedEntry(a);
        // LEEWAY_SANCTIONS_ON_ERROR=open skipped the extra list: "not listed" covers the bundled list only, so the
        // answer says which list was not checked and exits 2 (not 0): a script never reads it as a full check
        const skipped = S.sanctions.skipped ?? [];
        const skippedLines = skipped.map((x) => `extra list ${x.file} SKIPPED: LEEWAY_SANCTIONS_ON_ERROR=open (${S.skippedWhy(x)}); it was not checked`);
        if (h?.kind === 'malicious') { console.log(`LISTED: ${h.address} · flagged as malicious · ${h.list}, ${h.list_date} (the bundled malicious-address list)`); process.exitCode = 3; }
        else if (h) { console.log(`LISTED: ${h.address} · ${h.list}, list dated ${h.list_date}${h.types?.length ? ` · ${h.types.join(', ')}` : ''}${h.name ? ` · ${h.name}` : ''}${h.sdn_uid ? ` · SDN entry ${h.sdn_uid}` : ''}`); process.exitCode = 3; }
        else {
          console.log(`not listed: ${a.toLowerCase()} (${S.sanctions.map.size} addresses checked${skipped.length ? ', the bundled list only' : ''})`);
          if (skipped.length) process.exitCode = 2;
        }
        for (const l of skippedLines) console.log(l);
      } else if (sub === 'update') {
        const out = opt('out');
        if (!out) throw new Error('usage: leeway-mcp sanctions update --out <file> [--from <SDN.XML>] [--allow-older]  (then set LEEWAY_SANCTIONS_FILE=<file> in the MCP client config env; maintainers refresh the bundled list with npm run update-sanctions)');
        const { updateSanctions } = await import('./sanctions-update.js');
        const r = await updateSanctions({ out, from: opt('from'), allowOlder: argv.includes('--allow-older') });
        console.log(`wrote ${r.out}: ${r.count} addresses, OFAC SDN list dated ${r.list_date} (SDN.XML sha256 ${r.sha256}${r.digest_checked ? ', matches the server Digest header' : ''})${r.previous ? ` · replaced the list dated ${r.previous.list_date} (${r.previous.count} addresses)` : ''}`);
        console.log('Point LEEWAY_SANCTIONS_FILE at it in the MCP client config env and restart: its addresses are added to the bundled list.');
      } else throw new Error('usage: leeway-mcp sanctions status [--json] | check <address> | update --out <file> [--from <SDN.XML>] [--allow-older]');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'verified': {
    // Leeway Verified: issue is owner-only (owner key, passphrase from a terminal, like approve); show and
    // verify only read. The agent's MCP tool verified_statement returns the stored statement and cannot issue one.
    const sub = argv[1] || 'show';
    try {
      if (sub === 'verify') {
        const { verifyMain } = await import('./verified-verify.js');
        process.exitCode = await verifyMain(argv.slice(2));
      } else if (sub === 'issue') {
        const { issueStatement, buildStatement, parseExpires, parseDisclose } = await import('./verified.js');
        parseExpires(opt('expires', '7d')); parseDisclose(opt('disclose', ''));
        if (!ownerKeyConfigured()) throw new Error('Leeway Verified needs an owner key: run `leeway-mcp owner-key init` first (the statement is signed with it)');
        // the owner sees what will be signed before typing the passphrase
        const preview = await buildStatement({ agent: opt('agent'), expires: opt('expires', '7d'), disclose: opt('disclose', '') });
        const { summarize } = await import('./verified-core.js');
        console.log(`About to sign (statement for ${preview.payload.subject.agent_id}, valid until ${preview.payload.expires_at}):
  ${summarize(preview.payload)}
  disclosed: ${preview.payload.disclosed.join(', ') || 'nothing beyond the limits, approval rules, hashes and the ledger head'}`);
        for (const n of preview.notes) console.log(`  note: ${n}`);
        const signer = unlockOwnerKey(await promptPassphrase('Owner passphrase (signs this statement): '));
        const r = await issueStatement({ signer, agent: opt('agent'), expires: opt('expires', '7d'), disclose: opt('disclose', '') });
        console.log(`Issued ${r.envelope.payload.id}: ${r.file}`);
        console.log(`  recorded in the ledger: entry ${r.ledgerEntry} (verified_issued, right after the head it attests)`);
        console.log(`  owner key fingerprint ${r.envelope.payload.issuer.fingerprint} (publish it where merchants and auditors can compare it)`);
        console.log(`  verify: npx leeway-mcp verified verify ${r.file} --key ${r.envelope.payload.issuer.fingerprint.replace(/:/g, '')}`);
        console.log('  the agent can now present it with the verified_statement tool (it signs nothing and cannot change it)');
      } else if (sub === 'attest') {
        // from the ledger only, signed with the issuer key: no passphrase, nothing written (the MCP tool verified_attest does the same)
        const { attestForTool, parseAttestExpires, parseAttestDisclose } = await import('./verified.js');
        parseAttestExpires(opt('expires', '30d')); parseAttestDisclose(opt('disclose', ''));
        const seq = Number(argv[2]);
        if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('usage: leeway-mcp verified attest <ledger entry seq> [--expires 30d] [--disclose counterparty] [--agent <id>] [--json]');
        const r = await attestForTool({ seq, agent: opt('agent') ?? null, expires: opt('expires', '30d'), disclose: opt('disclose', '') });
        if (!r.present) throw new Error(r.error);
        if (argv.includes('--json')) console.log(JSON.stringify(r.attestation, null, 2));
        else {
          console.log(`${r.attestation.payload.id}  ${r.verdict.toUpperCase()}  (entry #${r.seq}, agent ${r.agent_id})`);
          console.log(`  ${r.summary}`);
          for (const c of r.checks) console.log(`  ${c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : '!'} ${c.id.padEnd(12)} ${c.detail}`);
          for (const n of r.notes) console.log(`  note: ${n}`);
          console.log(`  ${r.how_to_verify}`);
          console.log('  (--json prints the attestation itself)');
        }
        process.exitCode = r.verdict === 'invalid' ? 1 : 0;
      } else if (sub === 'issuer') {
        // owner only: the issuer key (signs attestations unattended) and the owner-signed key document that lists it
        const V = await import('./verified.js');
        const what = argv[2] || 'show';
        if (what === 'show') {
          const k = await V.currentKeys();
          if (argv.includes('--json')) console.log(JSON.stringify(k, null, 2));
          else {
            console.log(k.issuer ? `issuer key ${k.issuer.fingerprint}\n  created ${k.issuer.created_at} · ${k.issuer.file}` : `no issuer key${k.issuer_error ? ` (${k.issuer_error})` : ''}: run \`leeway-mcp verified issuer init\` (owner passphrase)`);
            if (k.keys) { console.log(`key document ${k.keys.verdict.toUpperCase()} · ${k.keys.file}\n  ${k.keys.summary ?? ''}`); for (const c of k.keys.checks) if (c.status !== 'skip') console.log(`  ${c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : '!'} ${c.id.padEnd(12)} ${c.detail}`); console.log(`  publish it at ${k.keys.document.payload.publish ?? k.publish_at} (leeway-mcp verified keys --json prints it)`); } else console.log('no key document yet: `leeway-mcp verified issuer init` writes one');
          }
        } else if (what === 'init' || what === 'rotate' || what === 'revoke') {
          if (!ownerKeyConfigured()) throw new Error('Leeway Verified needs an owner key: run `leeway-mcp owner-key init` first (the key document is signed with it)');
          const fp = argv[3];
          if (what === 'revoke' && (!fp || fp.startsWith('--'))) throw new Error('usage: leeway-mcp verified issuer revoke <key fingerprint> [--reason "..."]');
          console.log(what === 'init' ? 'About to create the issuer key and sign the key document that lists it.' : what === 'rotate' ? 'About to create a new issuer key; the current one is rotated out (what it signed before still verifies until it expires).' : `About to revoke ${fp}: nothing it signed counts any more, whenever it was signed.`);
          const signer = unlockOwnerKey(await promptPassphrase('Owner passphrase (signs the key document): '));
          const r = what === 'init' ? V.issuerInit({ signer, publish: opt('publish') }) : what === 'rotate' ? V.issuerRotate({ signer }) : V.issuerRevoke({ signer, fingerprint: fp, reason: opt('reason') });
          if (r.issuer) console.log(`issuer key ${r.issuer.fingerprint}: ${r.issuer.file}${r.rotatedOut ? `\n  rotated out: ${r.rotatedOut}` : ''}`);
          if (r.revoked) console.log(`revoked ${r.revoked}${r.removedIssuerKey ? ' (it was the current issuer key: its file was removed; run `verified issuer init` for a new one)' : ''}`);
          console.log(`key document signed: ${r.keys.file}\n  publish it at ${r.keys.envelope.payload.publish ?? 'https://<your site>/.well-known/leeway-verified.json'} (\`leeway-mcp verified keys --json\` prints it) and give verifiers your owner key fingerprint ${r.keys.envelope.payload.owner.fingerprint}`);
        } else throw new Error('usage: leeway-mcp verified issuer init [--publish <https url>] | rotate | revoke <fingerprint> [--reason "..."] | show [--json]');
      } else if (sub === 'keys') {
        const V = await import('./verified.js');
        if (argv[2] === 'sign') {
          if (!ownerKeyConfigured()) throw new Error('Leeway Verified needs an owner key: run `leeway-mcp owner-key init` first');
          const signer = unlockOwnerKey(await promptPassphrase('Owner passphrase (signs the key document): '));
          const r = V.keysSign({ signer, publish: opt('publish') });
          console.log(`key document signed by owner key ${r.keys.envelope.payload.owner.fingerprint}: ${r.keys.file}`);
        } else {
          const k = await V.currentKeys();
          if (!k.keys) throw new Error('no key document: run `leeway-mcp verified issuer init` (owner passphrase)');
          if (argv.includes('--json')) console.log(JSON.stringify(k.keys.document, null, 2));
          else { console.log(`${k.keys.verdict.toUpperCase()} · ${k.keys.summary}`); for (const x of k.keys.document.payload.keys) console.log(`  ${x.role.padEnd(6)} ${x.fingerprint}  from ${x.valid_from}${x.valid_until ? ` until ${x.valid_until}` : ''}`); for (const x of k.keys.document.payload.revoked) console.log(`  REVOKED ${x.fingerprint}  at ${x.revoked_at}${x.reason ? ` (${x.reason})` : ''}`); console.log(`  publish at ${k.keys.document.payload.publish ?? k.publish_at}; --json prints the document`); }
        }
      } else if (sub === 'show') {
        const { currentStatement } = await import('./verified.js');
        const s = await currentStatement({ agent: opt('agent') });
        if (argv.includes('--json')) console.log(JSON.stringify(s.present ? s.statement : s, null, 2));
        else if (!s.present) { console.log(s.error || s.note); process.exitCode = s.error ? 1 : 0; }
        else {
          console.log(`${s.statement.payload.id}  ${s.verdict.toUpperCase()}  (${s.agent_id})`);
          console.log(`  ${s.summary}`);
          for (const c of s.checks) console.log(`  ${c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : '!'} ${c.id.padEnd(12)} ${c.detail}`);
          console.log(`  ledger now: entry ${s.ledger_now.seq} (${s.ledger_now.entries_since_issue} since issue)${s.ledger_now.ok ? '' : ' · the ledger does NOT verify'}`);
          process.exitCode = s.verdict === 'invalid' ? 1 : 0;
        }
      } else throw new Error('usage: leeway-mcp verified issue [--expires 7d] [--disclose onchain,policy,lists,wallet] [--agent <id>] | show [--agent <id>] [--json] | attest <seq> [--expires 30d] [--disclose counterparty] [--agent <id>] [--json] | issuer init|rotate|revoke <fp>|show | keys [--json] | keys sign | verify <file|url> [--key K] [--keys F] [--ledger F] [--statement F] [--wallet 0x..] [--rpc URL] [--offline] [--json]');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'approver-key': {
    // an approver's own Ed25519 key, encrypted with that approver's passphrase (read from a terminal only)
    try {
      const id = argv[2];
      if (!['init', 'show'].includes(argv[1]) || !id || !APPROVER_ID_RE.test(id)) throw new Error('usage: leeway-mcp approver-key init <approver id> [--key-file <path>] | show <approver id> [--key-file <path>]');
      const file = opt('key-file') || approverKeyFile(id);
      if (argv[1] === 'init') {
        const pass = await promptPassphrase(`New passphrase for approver ${id} (10+ chars): `);
        if (pass !== await promptPassphrase('Repeat it: ')) throw new Error('the passphrases differ');
        const k = initOwnerKey(pass, file);
        console.log(`Approver key for ${id} created: ${k.file}\n  public key  ${k.publicKey}\n  fingerprint ${approverFingerprint(k.publicKey)}`);
        console.log(`The owner registers it with: leeway-mcp approvers add ${id} --public-key ${k.publicKey} [--name "..."] [--telegram <user id>] [--roles a,b]`);
      } else {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'));
        console.log(`approver ${id}: ${d.publicKey}  (fingerprint ${approverFingerprint(d.publicKey)}, ${file})`);
      }
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'approvers': {
    // owner-only: who may approve. With an owner key, add and disable sign the registry entry with it
    const sub = argv[1] || 'list';
    try {
      if (sub === 'list') {
        const src = approverSource();
        if (!src.kind) console.log(`Team approvals are off (single owner). Register approvers with "leeway-mcp approvers add <id> --public-key <key>", then set LEEWAY_APPROVERS_FILE=${DEFAULT_APPROVERS_FILE} in the server env.`);
        for (const e of teamErrors()) console.error(printable(`registry error: ${e}`));
        if (src.kind && teamNeedsOwnerKey()) console.error(`refused: ${TEAM_NO_KEY_HINT}`);
        for (const a of src.kind ? listApprovers() : []) console.log(printable(`${a.id.padEnd(16)} ${a.status.padEnd(9)} ${a.name !== a.id ? `"${a.name}" ` : ''}key ${a.fingerprint}${a.telegram ? `  telegram ${a.telegram}` : ''}${a.roles.length ? `  roles ${a.roles.join(',')}` : ''}`));
        if (src.kind) console.log(printable(`quorum: ${formatQuorum(quorumRules())}  · deny veto ${vetoText()}`));
      } else if (sub === 'add') {
        const id = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
        if (!id || !opt('public-key')) throw new Error('usage: leeway-mcp approvers add <id> --public-key <base64 SPKI> [--name "Alice"] [--telegram <user id>] [--roles treasurer,ops]');
        if (rosterState().anchored) throw new Error(`the roster is anchored in the ledger (v${rosterState().version}): adding an approver needs the team's quorum. Run \`leeway-mcp team add ${id} --public-key <key> --as <approver>\` and have the other approvers vote on it`);
        ownerGate('approvers add');
        const r = addApprover(id, { name: opt('name'), publicKey: opt('public-key'), telegram: opt('telegram'), roles: opt('roles') }, { signer: await ownerSigner() });
        console.log(`Approver ${r.approver.id} added to ${r.file}.`);
        if (!approverSource().kind) console.log(`Turn team approvals on: set LEEWAY_APPROVERS_FILE=${r.file} in the server env (env only, never config.env), and LEEWAY_QUORUM (for example default=2).`);
      } else if (sub === 'disable') {
        if (!argv[2]) throw new Error('usage: leeway-mcp approvers disable <id>');
        if (rosterState().anchored) throw new Error(`the roster is anchored in the ledger (v${rosterState().version}): removing an approver needs the team's quorum. Run \`leeway-mcp team remove ${argv[2]} --as <approver>\` and have the other approvers vote on it`);
        const r = disableApprover(argv[2], { signer: await ownerSigner(), record: (approverId) => recordApproverEvent('approver_disabled', { approverId }) });
        console.log(`Approver ${r.approver.id} disabled: their votes no longer count (recorded in the ledger).`);
      } else throw new Error('usage: leeway-mcp approvers list | add <id> --public-key <key> [options] | disable <id>');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'team': {
    // the roster and the team log (docs/TEAM.md). init is owner-only (the first roster); add, remove and quorum propose a
    // roster change the approvers vote on; join runs on an approver's own machine; log reads the ledger
    const sub = argv[1] || 'show';
    const approverArgs = () => opts('approver').map((x) => { const i = x.indexOf('='); if (i <= 0) throw new Error(`--approver ${x}: expected <id>=<public key>`); return { id: x.slice(0, i), publicKey: x.slice(i + 1) }; });
    const printRoster = (r) => {
      // the roster file and the ledger carry text anyone running as this OS user can write: printed safely
      const log = (l) => console.log(printable(l));
      if (r.errors?.length) for (const e of r.errors) console.error(printable(`roster error: ${e}`));
      log(`roster ${r.version != null ? `v${r.version}` : '(0.9 registry, not anchored)'}${r.hash ? `  ${r.hash.slice(0, 16)}…` : ''}${r.anchored ? `  anchored in the ledger (entry ${r.ledger?.seq})` : '  NOT anchored: run `leeway-mcp team init`'}`);
      log(`quorum: ${r.rules ?? r.quorum ?? '?'}${r.quorum && r.rules && r.quorum !== r.rules ? `  (roster: ${r.quorum}; the environment adds the rest)` : ''}  · deny veto ${vetoText()}`);
      for (const a of r.approvers ?? []) log(`  ${a.id.padEnd(16)} ${a.status.padEnd(9)} ${a.name !== a.id ? `"${a.name}" ` : ''}key ${a.fingerprint}${a.telegram ? `  telegram ${a.telegram}` : ''}${a.roles.length ? `  roles ${a.roles.join(',')}` : ''}`);
    };
    const proposeLocally = async (change) => {
      const signers = await approverSigners();
      const r = await proposeRoster(change, { by: signers.length ? `cli:${signers.map((x) => x.id).join(',')}` : 'cli', ttlMin: opt('ttl') });
      console.log(`Roster change ${printable(r.id)} proposed: ${printable(r.summary)}\n  needs: ${r.quorum?.progress ?? '?'}\n  notified: ${r.notified_via.join(', ')} · expires ${r.expires_at.slice(0, 16).replace('T', ' ')} UTC`);
      let a = r;
      for (const sg of signers) a = decide(r.id, 'approve', `cli:${sg.id}`, { signer: sg.key, approver: sg.id });
      if (a.status === 'approved') console.log(`Applied: roster v${a.roster?.version ?? '?'} (quorum ${a.quorum.progress})`);
      else console.log(`${a.status}: ${a.quorum?.progress ?? ''}. Other approvers vote with \`leeway-mcp approve ${a.id} --as <approver>\` (add --server <url> from their own machines)`);
    };
    const proposeRemotely = async (change) => {
      const [me, ...rest] = await remoteSigner();
      const r = await remotePropose(remoteServer(), me, change, opt('ttl'));
      console.log(`Roster change ${printable(r.id)} proposed on ${printable(remoteServer())}: ${printable(r.summary)}\n  needs: ${r.quorum?.progress ?? '?'}`);
      let a = r;
      for (const sg of [me, ...rest]) a = await remoteVote(remoteServer(), sg, 'approvals', r.id, 'approve');
      console.log(a.status === 'approved' ? `Applied: roster v${a.roster?.version ?? '?'}` : `${a.status}: ${a.quorum?.progress ?? ''}. Other approvers vote with \`leeway-mcp approve ${a.id} --as <approver> --server ${remoteServer()}\``);
    };
    try {
      if (sub === 'show') {
        if (remoteServer() && !teamEnabled()) { const [me] = await remoteSigner(); printRoster(await remoteRoster(remoteServer(), me)); break; }
        if (!teamEnabled()) { console.log(`Team approvals are off (single owner). Create the roster with \`leeway-mcp team init --quorum "default=2" --approver <id>=<public key>\`, then set LEEWAY_APPROVERS_FILE=${DEFAULT_APPROVERS_FILE} in the server env.`); break; }
        if (teamNeedsOwnerKey()) console.error(`refused: ${TEAM_NO_KEY_HINT}`);
        printRoster(rosterState());
        // the team key approvers pin at `team join --server` (it signs the team grant receipts; created on first use)
        if (teamGrantsEnabled()) { try { console.log(`team key: ${teamServerKey().fingerprint}  (approvers compare it with what \`team join --server\` prints)`); } catch (e) { console.error(`team key: ${e.message}`); } }
      } else if (sub === 'init') {
        ownerGate('team init');
        // before the passphrase: what the owner signs (every approver with their key fingerprint and roles, the quorum) and
        // the roster entries a --replace supersedes
        const args = { approvers: approverArgs(), quorum: opt('quorum'), replace: argv.includes('--replace') };
        if (ownerKeyConfigured()) {
          const pv = initRoster({ ...args, preview: true });
          const say = (l) => console.error(printable(l));
          say(`About to sign roster v${pv.version} (the first roster of this ledger) with the owner key in force:`);
          say(`    quorum ${pv.quorum}`);
          for (const a of pv.approvers) say(`    ${a.id.padEnd(16)} key ${approverFingerprint(a.publicKey)}${a.telegram ? `  telegram ${a.telegram}` : ''}  roles ${a.roles.length ? a.roles.join(',') : 'none'}  ${a.fromFile ? `FROM THE FILE ${pv.file}` : 'from --approver'}`);
          // approvers taken from an approver file already at the roster path (a 0.9 registry): anything running as your OS
          // user can have written it, so they are named
          const fromFile = pv.approvers.filter((a) => a.fromFile);
          if (fromFile.length) say(`${fromFile.length} approver(s) come from the approver file already at ${pv.file} (a 0.9 registry), not from --approver: ${fromFile.map((a) => a.id).join(', ')}. If you did not register them yourself, stop: remove that file (or the approver) first.`);
          if (pv.supersedes.length) say(`It supersedes ${pv.supersedes.length} roster entr${pv.supersedes.length === 1 ? 'y' : 'ies'} already in the ledger that no roster approved by your owner key leads to: ${pv.supersedes.map((x) => `v${x.version} (ledger entry ${x.seq})`).join(', ')}. Those never count again.`);
          say('Sign only if every approver is someone you add, with the key they gave you (compare the fingerprints with `leeway-mcp approver-key show <id>` on their machine).');
        }
        const r = initRoster({ ...args, signer: await ownerSigner(), by: 'cli' });
        console.log(printableText(`Roster v${r.version} created: ${r.file}\n  hash ${r.hash}\n  quorum ${r.quorum}\n  approvers ${r.approvers.map((a) => a.id).join(', ')}\n  ledger entry ${r.seq}${r.signed ? ' (owner-signed, bound to this ledger)' : ' (no owner key: not signed)'}${r.supersedes?.length ? `\n  supersedes ${r.supersedes.length} earlier roster entr${r.supersedes.length === 1 ? 'y' : 'ies'}` : ''}`));
        if (!approverSource().kind) console.log(`Turn team approvals on: set LEEWAY_APPROVERS_FILE=${r.file} in the server env (env only, never config.env). Changes from now on: leeway-mcp team add | remove | quorum ... --as <approver>.`);
      } else if (sub === 'sign') {
        // owner-only (1.5.3): a roster chain that does not verify is restored with the owner key in force. The owner sees,
        // before the passphrase, the last approved roster (the default) and every later version as UNAPPROVED with what it
        // changes; another version than the default is signed only when the owner types its ledger entry. When no roster
        // is approved by the owner key in force (a rotation, a first owner key, a reset), there is no default at all.
        // Every line shown carries ledger text: printed safely (teamlog.js printable)
        ownerGate('team sign');
        const otherKeys = historyOwnerKeys(ownerEval?.history, ownerPublicKeyB64());
        const say = (l) => console.error(printable(l));
        const fp = approverFingerprint;
        const showRoster = (r, origin = null) => { say(`    quorum ${r.quorum || '(none)'}`); for (const a of r.approvers) say(`    ${a.id.padEnd(16)} ${a.disabled ? 'disabled ' : 'active   '} key ${fp(a.publicKey)}${a.telegram ? `  telegram ${a.telegram}` : ''}  roles ${a.roles?.length ? a.roles.join(',') : 'none'}${origin ? `  · ${origin(a)}` : ''}`); };
        if (argv.includes('--rebind')) {
          // 1.5.3, review r8: the roster in force signed again, bound to this ledger. Shown in full before the passphrase:
          // every approver with key, roles and where they entered the chain, the quorum, and how each roster entry it rests
          // on counted (a 1.5.2-format entry cannot be told apart from one copied in from another ledger of yours before
          // the cut-over: that is what the owner checks here)
          if (opt('entry') != null) throw new Error('team sign --rebind signs the roster in force: --entry does not apply');
          const b = rosterToRebind({ otherKeys });
          const placeOf = (x) => `ledger entry ${x.seq}${x.at ? `, ${String(x.at).slice(0, 16).replace('T', ' ')} UTC` : ''}`;
          say(`The roster chain verifies. Roster in force: v${b.roster.version} (ledger entry ${b.roster.seq})${b.provenance.legacy ? ', resting on roster entries in the format of Leeway 1.5.2 or earlier' : ', already bound to this ledger'}:`);
          showRoster(b.roster, (a) => { const o = b.origins.get(a.id); return o ? `in the chain since roster v${o.version} (${placeOf(o)})${o.format === 1 ? ', 1.5.2 format' : ''}` : 'origin not found in the chain'; });
          say('Where it comes from (each roster entry it rests on, oldest first):');
          for (const x of b.provenance.entries) say(`    v${x.version} (${placeOf(x)}${x.by ? `, by ${x.by}` : ''}): ${x.how}`);
          say(b.cutover ? `Roster cut-over of this ledger: ledger entry ${b.cutover.seq}${b.cutover.at ? ` (${String(b.cutover.at).slice(0, 16).replace('T', ' ')} UTC)` : ''}, the first time leeway-mcp 1.5.3 ran on it. Entries in the 1.5.2 format count only before it; one of them copied in from another state folder of yours BEFORE that point would look exactly like yours.` : 'This ledger has no roster cut-over yet.');
          say(`About to sign roster v${b.nextVersion} with the owner key in force: the approvers and quorum above, bound to this ledger (it follows roster entry ${b.base.seq} and names ledger entry ${b.tip?.seq ?? '?'}, the last entry now). After it, no roster entry in the 1.5.2 format counts again on this ledger.`);
          say('Sign only if every approver is someone you added, with the key they gave you (compare the fingerprints with `leeway-mcp approver-key show <id>` on their machine), and the quorum is yours. If not, do not sign: stop the agent first (docs/AGENT_PROOF.md), then `leeway-mcp team sign --entry` or `team init --replace`.');
          const r = signRoster({ signer: await ownerSigner(), rebind: true, expectBase: b.base.seq, by: 'cli' });
          console.log(printableText(`Roster v${r.version} signed with the owner key, bound to this ledger (the approvers and quorum of v${r.from.version}): ${r.file}\n  hash ${r.hash}\n  quorum ${r.quorum}\n  approvers ${r.approvers.join(', ')}\n  ledger entry ${r.seq}. Restart the server.`));
          break;
        }
        const s = rosterToSign({ otherKeys });
        if (!s.problem) { console.log(`The roster chain verifies (roster v${s.base.version}): nothing to sign.${rosterLegacyNote() ? ' It rests on roster entries in the format of Leeway 1.5.2 or earlier: to check it and bind it to this ledger, run `leeway-mcp team sign --rebind`.' : ' To sign it again bound to this ledger anyway: `leeway-mcp team sign --rebind`.'}`); break; }
        // where a roster entry is against the team's last approved roster
        const where = (seq) => (!s.from ? `ledger entry ${seq}; no roster is approved by the owner key in force` : seq === s.from.seq ? `ledger entry ${seq}: the last approved roster` : `ledger entry ${seq}, ${seq > s.from.seq ? 'after' : 'before'} the last approved roster (ledger entry ${s.from.seq})`);
        const keyText = (k) => `${k.fingerprint}${k.how ? `, which entered your owner state as: ${k.how}` : ''}${k.at ? ` at ${String(k.at).slice(0, 16).replace('T', ' ')} UTC` : ''}`;
        say(`Why: ${s.problem.why} (roster v${s.problem.version}, ledger entry ${s.problem.seq})`);
        const ref = s.fromRoster ?? s.chain?.roster ?? null;
        if (s.from) {
          say(`Last approved roster: v${s.from.version} (ledger entry ${s.from.seq}), signed with the owner key in force or approved by the team after such a roster:`);
          showRoster(s.fromRoster);
        } else {
          const first = s.firstSig === 'none' ? 'NOT signed with an owner key: either the team was set up without one (before your owner key existed, or with the opt-out), or something running as your OS user (the agent?) wrote it'
            : s.firstSig === 'earlier' && s.firstKey ? `signed with an EARLIER owner key of your owner state, ${keyText(s.firstKey)}. If that is the key you replaced (a rotation, a first key), this one signature is expected; if you never made or confirmed that key, something running as your OS user (the agent?) did`
            : 'signed with an owner key that is NOT in your owner-state history (neither the key in force nor one it replaced): not yours, unless it was in force before an owner-state reset';
          say(`No roster is approved by the owner key in force: the first roster is ${first}. After an owner key rotation, when your first owner key arrives, or after an owner-state reset, this one signature is expected. There is no default: you type the ledger entry of the roster you sign.`);
          if (s.chain) {
            say(`UNAPPROVED roster v${s.chain.version} (ledger entry ${s.chain.seq}): the roster the team's own chain leads to (the first roster, the versions the team approved after it and the versions signed with an earlier owner key of your owner state):`);
            say(`    position: ${where(s.chain.seq)}`);
            showRoster(s.chain.roster);
          } else say('No chain of approved versions starts at the first roster entry (it fails its own checks).');
        }
        if (s.later.length) {
          say(`${s.later.length} ${ref ? 'later ' : ''}roster version(s) NOT approved (neither by the roster before them nor with the owner key in force):`);
          for (const l of s.later) {
            say(`  UNAPPROVED roster v${l.version} (ledger entry ${l.seq})${l.selectable ? '' : ', cannot be restored (its roster hash does not match)'}: ${l.why}`);
            say(`    position: ${where(l.seq)}`);
            say(`    ${ref ? `compared with v${ref.version} (ledger entry ${ref.seq})` : 'its approvers'}:${l.diff.length ? '' : ' same approvers and quorum'}`);
            for (const d of l.diff) say(`      ${d}`);
          }
        }
        const pickable = [...(s.chain ? [{ version: s.chain.version, seq: s.chain.seq, roster: s.chain.roster, selectable: true }] : []), ...s.later];
        let entry = opt('entry') != null ? Number(opt('entry')) : null;
        if (opt('entry') != null && !Number.isSafeInteger(entry)) throw new Error('--entry takes the ledger entry number of a roster version team sign lists');
        // nothing approved and nothing that can be restored: say so before any prompt
        if (!s.from && !pickable.some((l) => l.selectable)) throw new Error(nothingApprovedText(s));
        if (entry == null && (pickable.some((l) => l.selectable) || !s.from)) {
          const answer = String(await promptLine(s.from ? `Which roster do you sign? Press Enter for the last approved roster (v${s.from.version}, ledger entry ${s.from.seq}), or type the ledger entry of an UNAPPROVED version above: ` : `Type the ledger entry of the roster to sign, after checking its approvers and keys above${s.chain ? ` (the team's chain: ${s.chain.seq})` : ''}; Enter signs nothing: `)).trim();
          if (answer !== '') { entry = Number(answer); if (!Number.isSafeInteger(entry)) throw new Error(`"${printable(answer.slice(0, 20))}" is not a ledger entry number: nothing was signed`); }
          else if (!s.from) throw new Error(nothingApprovedText(s));
        }
        const picked = entry == null || entry === s.from?.seq ? null : pickable.find((l) => l.seq === entry);
        if (entry != null && entry !== s.from?.seq && !picked) throw new Error(`ledger entry ${entry} is not a roster version listed above: nothing was signed`);
        // the full roster that is signed, every approver with key, roles and quorum, its position, and the binding
        if (picked) say(`About to sign roster v${s.nextVersion} with the owner key in force: the approvers and quorum of UNAPPROVED roster v${picked.version} (${where(picked.seq)}):`);
        else say(`About to sign roster v${s.nextVersion} with the owner key in force: the approvers and quorum of roster v${s.from.version} (${where(s.from.seq)})${s.restores ? '; the later versions listed above are undone' : ''}:`);
        showRoster(picked ? picked.roster : s.fromRoster);
        say(`The signature is bound to this ledger: it follows roster entry ${s.base.seq} (the last roster entry) and names ledger entry ${s.tip?.seq ?? '?'} (the last entry now), so it counts here only, never on another ledger or appended again later.`);
        say('Sign only if every approver is someone you added, with the key they gave you (compare the fingerprints with `leeway-mcp approver-key show <id>` on their machine). If one is not, stop the agent first (docs/AGENT_PROOF.md).');
        const r = signRoster({ signer: await ownerSigner(), entry: picked ? picked.seq : null, expectBase: s.base.seq, by: 'cli' });
        console.log(printableText(`Roster v${r.version} signed with the owner key (the approvers and quorum of v${r.from.version}): ${r.file}\n  hash ${r.hash}\n  quorum ${r.quorum}\n  approvers ${r.approvers.join(', ')}\n  ledger entry ${r.seq}. Restart the server.`));
      } else if (sub === 'veto') {
        // owner-only (1.5.3): LEEWAY_QUORUM_DENY_VETO=off takes effect only once the owner confirms it in the ledger
        const v = argv[2];
        if (v !== 'on' && v !== 'off') throw new Error('usage: leeway-mcp team veto on|off   (owner: confirms LEEWAY_QUORUM_DENY_VETO=off, or takes that back)');
        ownerGate('team veto');
        console.error(v === 'off' ? 'About to sign: the deny veto may be turned off. With LEEWAY_QUORUM_DENY_VETO=off in the server env, one deny then no longer denies a request; a denier\'s own approve still does not count, and a request is denied once its quorum can no longer be met.' : 'About to sign: the deny veto stays on whatever LEEWAY_QUORUM_DENY_VETO says (one deny denies a request).');
        const r = recordDenyVeto({ veto: v, signer: await ownerSigner(), by: 'cli' });
        console.log(`Deny veto setting "${v}" signed with the owner key and recorded (ledger entry ${r.seq}). ${v === 'off' ? 'The veto is off where the server env sets LEEWAY_QUORUM_DENY_VETO=off, on elsewhere.' : 'The veto is on.'} Restart the server.`);
      } else if (sub === 'join') {
        const id = argv[2];
        if (!id || !APPROVER_ID_RE.test(id)) throw new Error('usage: leeway-mcp team join <your approver id> [--server https://leeway.example.com [--server-key <base64 key>]] [--key-file <path>]');
        const file = opt('key-file') || approverKeyFile(id);
        let pub;
        if (fs.existsSync(file)) { pub = JSON.parse(fs.readFileSync(file, 'utf8')).publicKey; console.log(`Approver key for ${id} already exists: ${file}`); } else {
          const pass = await promptPassphrase(`New passphrase for approver ${id} (10+ chars): `);
          if (pass !== await promptPassphrase('Repeat it: ')) throw new Error('the passphrases differ');
          const k = initOwnerKey(pass, file);
          pub = k.publicKey;
          console.log(`Approver key for ${id} created: ${k.file} (it never leaves this machine)`);
        }
        console.log(`  public key  ${pub}\n  fingerprint ${approverFingerprint(pub)}`);
        if (opt('server')) {
          // pin the server's team key (it signs the receipts of proposals, votes, withdrawals and revocations): fetched now, or given with --server-key (then it must match)
          let key = null;
          try {
            const k = await fetchServerKey(opt('server'));
            if (opt('server-key') && opt('server-key') !== k.public_key) throw new Error(`the server announces team key ${k.fingerprint}, not the --server-key you gave: nothing saved`);
            key = k;
          } catch (e) {
            if (/nothing saved/.test(e.message)) throw e;
            if (opt('server-key')) key = { public_key: opt('server-key'), fingerprint: approverFingerprint(opt('server-key')) };
            else console.error(`  could not read the server's team key (${e.message}): proposals, votes, withdrawals and revocations cannot be confirmed until you run \`team join\` again`);
          }
          console.log(`  team server ${opt('server')} saved to ${saveTeamServer(opt('server'), key?.public_key ?? null)}: \`leeway-mcp approve <id> --as ${id}\` votes there${/^http:/i.test(opt('server')) ? ' (plain http: give --server on every command)' : ''}`);
          if (key) console.log(`  team key    ${key.fingerprint} (pinned; compare it with the server owner's \`leeway-mcp team show\`)`);
        }
        console.log(`Give the public key to your team. First roster: \`leeway-mcp team init --approver ${id}=${pub} ...\`; an existing roster: \`leeway-mcp team add ${id} --public-key ${pub} --as <approver>\`, which the current approvers vote on.`);
      } else if (['add', 'remove', 'quorum'].includes(sub)) {
        const change = sub === 'add' ? { op: 'add', id: argv[2], publicKey: opt('public-key'), name: opt('name'), telegram: opt('telegram'), roles: opt('roles') }
          : sub === 'remove' ? { op: 'remove', id: argv[2] } : { op: 'quorum', quorum: argv[2] };
        if (!argv[2] || argv[2].startsWith('--') || (sub === 'add' && !opt('public-key'))) throw new Error(sub === 'add' ? 'usage: leeway-mcp team add <id> --public-key <base64 SPKI> [--name "Alice"] [--telegram <user id>] [--roles treasurer,ops] [--as <approver>] [--ttl <minutes>]' : sub === 'remove' ? 'usage: leeway-mcp team remove <id> [--as <approver>]' : 'usage: leeway-mcp team quorum "default=2;over:500=3" [--as <approver>]');
        if (remoteServer() && !teamEnabled()) await proposeRemotely(change); else await proposeLocally(change);
      } else if (sub === 'log') {
        if (argv[2] === 'verify') {
          if (!argv[3]) throw new Error('usage: leeway-mcp team log verify <ledger.jsonl> [--owner-key <base64 SPKI>] [--deny-veto on|off] [--json]');
          // the deny veto of each change is the owner's signed team_deny_veto record before it (checked with --owner-key);
          // --deny-veto only sets it for changes with no such record before them (a ledger without records: the server's
          // LEEWAY_QUORUM_DENY_VETO without an owner key), on by default
          const log = readTeamLog(parseLedger(fs.readFileSync(argv[3], 'utf8')), { ownerKey: opt('owner-key') || null, denyVeto: !['off', 'false', '0', 'no'].includes(String(opt('deny-veto', 'on')).toLowerCase()) });
          console.log(argv.includes('--json') ? terminalJson(log) : formatTeamLog(log, { limit: Number(opt('limit', 200)) || 200 }).join('\n'));
          process.exitCode = exitCodeOf(log); // 2: consistent but the genesis owner signature was not checked (no --owner-key)
          break;
        }
        const snap = ledgerSnapshot();
        if (!snap.ok) throw new Error(`the ledger fails verification at entry ${snap.firstBadSeq}: ${snap.error}`);
        const log = readTeamLog(snap.entries, { ownerKey: opt('owner-key') || ownerPublicKeyB64(), denyVeto: walkDenyVeto() });
        console.log(argv.includes('--json') ? terminalJson(log) : formatTeamLog(log, { limit: Number(opt('limit', 200)) || 200 }).join('\n'));
        if (snap.rewind?.rewound) console.error(`warning: the ledger went backwards (${snap.rewind.detail})`);
        // the server pins its own owner key; without one, an owner-signed genesis stays unverified (exit 2)
        process.exitCode = exitCodeOf(log);
      } else throw new Error('usage: leeway-mcp team show | init [--quorum <rules>] [--approver <id>=<key>]... [--replace] | sign [--entry <ledger entry> | --rebind] | veto on|off | join <id> [--server <url>] | add <id> --public-key <key> [options] | remove <id> | quorum <rules> | log [--json] | log verify <ledger.jsonl>');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'init': {
    const { wizardMain } = await import('./init.js');
    process.exitCode = await wizardMain();
    break;
  }
  case 'onchain-limits': {
    // 0.8 on-chain limits, loaded only here; grants nothing (a permission needs the owner's wallet signature)
    process.exitCode = await (await import('./onchainLimitsCli.js')).runCli(argv.slice(1));
    break;
  }
  case 'policy': {
    const { policyMain } = await import('./policycli.js');
    process.exitCode = await policyMain(argv);
    break;
  }
  case 'version':
    console.log(VERSION);
    break;
  case 'decision-secret': {
    try {
      if (argv[1] === 'init') {
        const f = initDecisionSecret();
        console.log(`Decision-link secret created: ${f} (mode 600)`);
        console.log('Keep it where the agent cannot read it (run the server as a separate OS user). Set LEEWAY_DECISION_BASE_URL to the address you open links on (e.g. http://127.0.0.1:3334), then run `leeway-mcp decisions` (or set LEEWAY_DECISION_PORT).');
      } else if (argv[1] === 'show') {
        if (!decisionSecretLoaded()) console.log(`no decision-link secret at ${decisionSecretFile}: run \`leeway-mcp decision-secret init\``);
        else console.log(`decision-link secret loaded from ${decisionSecretFile} · ${decisionBaseUrl() ? `links point to ${decisionBaseUrl()}/decide` : 'LEEWAY_DECISION_BASE_URL is not set, so messages carry no links'}`);
      } else throw new Error('usage: leeway-mcp decision-secret init | show');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'passkey': {
    // passkey approvals (preview, passkeys.js): owner-only, from a terminal. Enrolling and (since 1.5.0, red team N-1)
    // revoking need the owner passphrase when an owner key is configured: it signs the new passkey or the revocation.
    // `revoke --unsigned` is the emergency path without it (an unsigned entry, honoured; `revoke --resign <id>` signs it later)
    try {
      const sub = argv[1] || 'list';
      if (!passkeyPreview()) throw new Error(`passkey approvals are a preview and off: set LEEWAY_PASSKEY=preview in the environment of this command and of the server${passkeySettingError() ? ` (${passkeySettingError()})` : ''}`);
      const tty = () => { if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error(`passkey ${sub} is run from a terminal only (stdin is not a TTY): run this command yourself in a terminal`); };
      if (sub === 'list') {
        const all = listPasskeys();
        const revs = passkeyRevocations() ?? [];
        if (!all.length && !revs.length) { console.log('No passkeys. Add one with `leeway-mcp passkey add --label <name>` (a terminal on the server\'s machine).'); break; }
        for (const k of all) console.log(`${k.cred}  ${k.label || '-'}  ${k.alg}  ${k.synced}  added ${String(k.createdAt ?? '?').slice(0, 16).replace('T', ' ')} UTC  ${k.problem ? `CANNOT APPROVE: ${k.problem}` : 'can approve'}`);
        // revocations (red team N-1): owner-signed, unsigned (honoured), or with a signature that does not verify (ignored)
        const what = { signed: 'REVOKED (owner-signed)', unsigned: 'REVOKED (unsigned entry)', unchecked: 'REVOKED (signed, no owner key loaded to check it)', invalid: 'NOT REVOKED by this record (its owner signature does not verify)' };
        for (const x of revs) console.log(`${x.cred || '-'}  ${x.label || '-'}  ${x.skipped || x.unreadable ? 'IGNORED (cannot be read, or over the limit read)' : what[x.status]}${x.source === 'store' ? ' [copy in passkeys.json]' : ` [ledger entry ${x.seq}]`}  ${String(x.at ?? '?').slice(0, 16).replace('T', ' ')} UTC${x.note ? `  ! ${x.note}` : ''}`);
        break;
      }
      if (sub === 'add') {
        tty();
        // without an owner key a passkey proves nothing (its enrollment would be unsigned): it needs one, opt-out or not
        if (!ownerKeyConfigured()) throw new Error(`passkey add refused: passkey approvals need an owner key. ${OWNER_KEY_HINT[0].toUpperCase()}${OWNER_KEY_HINT.slice(1)}.`);
        const signer = ownerKeyConfigured() ? unlockOwnerKey(await promptPassphrase('Owner passphrase (signs the new passkey): ')) : null;
        const { url, token, exp } = beginEnrollment({ label: opt('label', 'passkey') });
        console.error(`Open this link on the device that will hold the passkey (works once, until ${new Date(exp).toISOString().slice(11, 16)} UTC):\n\n  ${url}\n\nThe decision endpoint must be running (leeway-mcp decisions, or http) with LEEWAY_PASSKEY=preview. Waiting...`);
        const reg = await awaitRegistration(token);
        console.error(`A passkey was created (${reg.alg === -8 ? 'EdDSA' : 'ES256'}, ${reg.be ? (reg.bs ? 'synced to a cloud account' : 'sync-capable') : 'device-bound'}).`);
        const code = await promptPassphrase('Type the code the page shows (XXXXX-XXXXX): ');
        const e = confirmEnrollment(token, { code, signer });
        console.log(`Passkey ${e.cred} (${e.label}) enrolled${ownerKeyConfigured() ? ', signed with the owner key' : ''}. It can approve on ${e.origin} decision pages while LEEWAY_PASSKEY=preview.`);
        break;
      }
      if (sub === 'revoke') {
        tty();
        const unsigned = argv.includes('--unsigned'), resign = argv.includes('--resign');
        const ref = resign ? opt('resign', null) : argv.slice(2).find((a) => !a.startsWith('--') && a !== opt('reason', null));
        const signer = ownerKeyConfigured() && !unsigned ? unlockOwnerKey(await promptPassphrase(`Owner passphrase (signs the revocation${resign ? '' : '; Ctrl+C and add --unsigned to revoke without it'}): `)) : null;
        const r = revokePasskey(ref, { reason: opt('reason', null), signer, unsigned, resign });
        // the ledger entry is the revocation; passkeys.json not updated (its lock held elsewhere) is reported, exit 0 (NF-3)
        if (r.storePending) console.error(`Note: passkeys.json was not updated (${r.storePending}). ${r.signed ? 'Its copy of the revocation will be added on the next write to it' : 'It still lists the passkey until the next passkey change'}; the ledger entry already counts.`);
        if (resign) console.log(`Passkey ${r.cred}${r.label ? ` (${r.label})` : ''}: its revocation is now signed with the owner key${r.storePending ? ' (ledger); the passkeys.json copy will be added on the next write' : ''}.`);
        else if (r.storePending) console.log(`Passkey ${r.cred}${r.label ? ` (${r.label})` : ''} revoked (ledger)${r.signed ? ', signed with the owner key' : ''}: it approves nothing from now on.${r.signed ? ' The passkeys.json copy will be added on the next write.' : ''}${ownerKeyConfigured() && !r.signed ? ' The revocation is unsigned: sign it later with `leeway-mcp passkey revoke --resign ' + r.cred + '` (owner passphrase).' : ''}`);
        else console.log(`Passkey ${r.cred}${r.label ? ` (${r.label})` : ''} revoked${r.signed ? ', signed with the owner key' : ''}: recorded in the ledger, it approves nothing from now on (approved requests it signed and not used yet are void too, with an owner key).${ownerKeyConfigured() && !r.signed ? ' The revocation is unsigned: sign it later with `leeway-mcp passkey revoke --resign ' + r.cred + '` (owner passphrase).' : ''}`);
        break;
      }
      throw new Error(`usage: leeway-mcp ${PASSKEY_USAGE.replace(/ \| passkey /g, ' | ')}`);
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'decisions': {
    if (!decisionSecretLoaded()) { log(`refusing to start: no decision-link secret at ${decisionSecretFile} (run \`leeway-mcp decision-secret init\`)`); process.exit(1); }
    startOtel({ log }); // OpenTelemetry (otel.js): only with LEEWAY_OTEL_ENDPOINT in the environment
    const dhost = opt('host', process.env.LEEWAY_DECISION_HOST || '127.0.0.1');
    const dsrv = await startDecisionServer({ port: opt('port', process.env.LEEWAY_DECISION_PORT || 3334), host: dhost, log });
    { const w = decisionHostWarning(dhost) || decisionBindHint(dhost, dsrv.address()); if (w) log(w); } // a bind the decision-page challenge cannot reach
    if (!decisionBaseUrl()) log('warning: LEEWAY_DECISION_BASE_URL is not set, so approval messages carry no links');
    if (!linkCanApprove()) log('team approvals are on: decision links can only deny. Approvers approve with `leeway-mcp approve <id> --as <approver>` (their own key) or their own Telegram button');
    else if (ownerKeyConfigured()) log('owner key on: approving from a link needs the owner passphrase on the confirmation page (https, or a loopback address on this machine)');
    if (passkeyPreview()) log('passkey approvals (preview) on: an enrolled passkey can approve on the confirmation page (`leeway-mcp passkey list`)');
    break;
  }
  case 'safe-proposals': {
    // LEEWAY_SIGNER=safe-propose: proposals the Safe executed become spends in the ledger (once), the rest stay open
    const { activeSigner, signerProblem } = await import('./signers/index.js');
    const s = activeSigner();
    const problem = s.name !== 'safe-propose' ? `safe-proposals needs LEEWAY_SIGNER=safe-propose (the signer is ${s.name})` : signerProblem(s);
    if (problem) { console.error(problem); process.exit(1); }
    const settled = await s.reconcile();
    const open = s.open();
    if (argv.includes('--json')) { console.log(JSON.stringify({ settled, open }, null, 2)); break; }
    for (const e of settled) console.log(e.kind === 'safe_settled' ? `settled  ${e.safeTxHash}  ${e.outcome} (not spent)` : `executed ${e.safeTx.hash}  $${e.valueUsd} to ${e.counterparty}  recorded as a spend (seq ${e.seq})`);
    if (!open.length) console.log(settled.length ? 'No open proposals.' : 'No open proposals; nothing to settle.');
    for (const p of open) console.log(`open     ${p.safeTxHash}  nonce ${p.nonce}  $${p.usd} to ${p.counterparty || '?'}  proposed ${p.at.slice(0, 16).replace('T', ' ')} UTC  (${p.decision})`);
    break;
  }
  case 'help':
    if (helpFor === 'team' && argv[1] === 'sign') { console.log(TEAM_SIGN_USAGE); break; }
    if (helpFor && usageFor(helpFor)) { console.log(usageFor(helpFor)); console.log('docs: https://github.com/Leeway-mcp/Leeway-mcp/tree/main/docs'); break; }
    console.log(['usage: leeway-mcp [command] [options]', '  leeway-mcp                 (no command: the MCP server over stdio)', ...USAGE_LINES.map((a) => `  leeway-mcp ${a}`), 'leeway-mcp <command> --help shows the usage of one command.'].join('\n'));
    console.log('settings: environment variables, then ~/.leeway-mcp/config.env (LEEWAY_CONFIG=<file> or none). Tools: LEEWAY_PROFILE=readonly|payments|full or LEEWAY_TOOLS=<comma list>. Policy as code: LEEWAY_POLICY_FILE=<leeway.policy.json> (env only, can only restrict). Approval channels (Slack, Discord, email, webhook) and decision links: environment only (docs/APPROVAL_CHANNELS.md)');
    break;
  case 'http':
    await serveHttp();
    break;
  case 'proxy':
  case 'firewall': {
    // Leeway Firewall (firewall.js): never holds a key, only forwards or refuses
    const { proxySettings, startProxy } = await import('./firewall.js');
    const s = proxySettings(process.env, { upstream: opt('upstream'), host: opt('host'), port: opt('port'), chain: opt('chain') });
    if (s.errors.length) { console.error(`[leeway-firewall] refusing to start:\n  ${s.errors.join('\n  ')}`); process.exit(1); }
    commitOwnerState('[leeway-firewall]', { follow: true });
    startOtel({ log }); // OpenTelemetry (otel.js): only with LEEWAY_OTEL_ENDPOINT in the environment
    await startAnchor({ log: (l) => console.error(`[leeway-firewall] ${l}`) }); // tganchor.js, before the first request
    try { await startProxy(s, { version: VERSION }); } catch (e) { console.error(`[leeway-firewall] refusing to start: ${e.message}`); process.exit(1); }
    startTelegramPolling();
    for (const l of noOwnerKeyLines()) console.error(`[leeway-firewall] ${l}`);
    ownerStateStartup((l) => console.error(`[leeway-firewall] ${l}`));
    break;
  }
  default: {
    // multi-agent mode: this stdio process is one registered agent (LEEWAY_AGENT_ID), with its own tools and limits
    let agent;
    try { agent = stdioAgent(); } catch (e) { console.error(`[leeway-mcp] refusing to start: ${e.message}`); process.exit(1); }
    commitOwnerState();
    startOtel({ log }); // OpenTelemetry (otel.js): only with LEEWAY_OTEL_ENDPOINT in the environment; before the tools are registered
    // elicit: chat-client approvals (preview, elicit.js) are a stdio-only feature; HTTP mode never sends them
    const server = createServer({ agent, elicit: true, log });
    await startAnchor({ log }); // the ledger head pinned in the Telegram owner chat, read before any tool call (tganchor.js)
    await server.connect(new StdioServerTransport());
    startTelegramPolling();
    startRadar();
    await startStdioDecisions();
    banner('stdio', agent);
    ownerStateStartup(log);
    if (elicitSetting().on) {
      const why = await elicitStartupProblem();
      log(why ? `LEEWAY_ELICIT=preview: no chat-client approval prompts will be sent: ${why}` : 'LEEWAY_ELICIT=preview: parked spends ask the MCP client (if it declares URL elicitation) to open your decision page; approving there needs your owner passphrase. Preview: not red-teamed yet.');
    }
  }
}

// One line from the controlling terminal (echoed). Refuses without a TTY, like the passphrase prompt.
function promptLine(question) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return Promise.reject(new Error('this answer is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal'));
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let s = '';
    process.stderr.write(question);
    input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    const done = (err) => { input.setRawMode(false); input.pause(); input.removeListener('data', on); process.stderr.write('\n'); err ? reject(err) : resolve(s); };
    const on = (ch) => {
      for (let i = 0; i < ch.length; i++) {
        const c = ch[i];
        // what follows the line (typed ahead, or pasted with it) stays for the next prompt
        if (c === '\r' || c === '\n') { const rest = ch.slice(i + (c === '\r' && ch[i + 1] === '\n' ? 2 : 1)); done(); if (rest) input.unshift(rest, 'utf8'); return; }
        if (c === '\u0003') return done(new Error('cancelled'));
        if (c === '\u007f' || c === '\b') { if (s) { s = s.slice(0, -1); process.stderr.write('\b \b'); } } else { s += c; process.stderr.write(c); }
      }
    };
    input.on('data', on);
  });
}

// stdio: serve decision links in-process when LEEWAY_DECISION_PORT is set. Several stdio servers can share
// one port: the first one listens, the others skip (they all share the approvals store). A process whose listener did
// not start offers no decision page on its MCP Apps cards (decisions.js decisionPageProblem).
async function startStdioDecisions() {
  const port = process.env.LEEWAY_DECISION_PORT;
  if (!port || !decisionSecretLoaded()) return;
  const host = process.env.LEEWAY_DECISION_HOST || '127.0.0.1';
  { const w = decisionHostWarning(host); if (w) log(w); } // a non-loopback bind answers no decision-page challenge
  // unref: the listener never keeps the process alive after the MCP client goes away
  try { const srv = await startDecisionServer({ port, host, log }); srv.unref(); const w = decisionBindHint(host, srv.address()); if (w) log(w); } catch (e) {
    log(e.code === 'EADDRINUSE' ? `decision port ${port} is in use (another Leeway process serves decision links)` : `decision links not served: ${e.code || 'error'}`);
  }
}

// The start-up warning without an owner key (1.3.0): the plain sentence, then what Leeway does about it in this setup.
function noOwnerKeyLines() {
  // multi-agent and team registries without an owner key and without the opt-out: nothing in them counts (1.3.0)
  const registries = [...(agentsEnabled() && registryNeedsOwnerKey() ? [`warning: ${REGISTRY_NO_KEY_HINT}.`] : []), ...(teamEnabled() && teamNeedsOwnerKey() ? [`warning: ${TEAM_NO_KEY_HINT}.`] : [])];
  // grants and sessions that would still count but are unsigned (made before 1.3.0, an upgrade from 1.0.x): say how many
  let stale = 0;
  try { stale = unsignedWithoutKeyCount(); } catch { /* a broken file is reported where it is read */ }
  // made by an earlier version (before 1.3.0), or by a command run with LEEWAY_UNKEYED_OWNER that this server's own settings
  // do not have (rehearsal 12-15: the old wording blamed an earlier version for a grant made a minute before)
  const staleLine = stale ? [`warning: ${stale} grants / sessions made without an owner key count for nothing here (made by a version before 1.3.0, or by a command run with ${UNKEYED_ENV}=${UNKEYED_VALUE}, which this server ${unkeyedOptOutSet() ? 'does not honour now (see the owner change rows)' : 'does not have in its settings'}): run \`leeway-mcp owner-key init\` in your own terminal, restart your MCP client, and start them again (\`leeway-mcp grants\`, \`leeway-mcp session list\`)`] : [];
  return [...noOwnerKeyLines0(), ...staleLine, ...registries];
}
function noOwnerKeyLines0() {
  if (ownerKeyConfigured()) return unkeyedOptOutSet() ? [`note: ${UNKEYED_ENV} is set but an owner key is configured: it changes nothing (remove it)`] : [];
  if (unkeyedOwnerActions()) return [`WARNING: ${NO_OWNER_KEY_WARNING}. ${UNKEYED_ENV}=${UNKEYED_VALUE} is set, so the CLI, the admin endpoint, decision links and the approvals file are trusted without any signature. Run \`leeway-mcp owner-key init\` in your own terminal and remove ${UNKEYED_ENV}, or run the agent in the Docker-isolated mode (docs/ISOLATION.md).`];
  return [`warning: ${NO_OWNER_KEY_WARNING} by editing Leeway's settings and files. Leeway refuses approve, grant and session start from the CLI and ignores unsigned approvals and grants, but only an owner key or OS isolation is a boundary: ${OWNER_KEY_HINT}. Telegram approvals still work.`];
}

function banner(mode, agent = null) {
  const a = loadAccount();
  const remote = !['local', 'smart'].includes(signerSettings.name) ? ` · signer ${signerSettings.name}` : '';
  const tools = agent?.bindId ? `agent ${agent.id} · tools ${agent.profile} (${agent.tools.length})` : agentsEnabled() ? `multi-agent (${listAgents().filter((x) => x.status === 'active').length} active agents)` : `tools ${activeTools.profile} (${activeTools.tools.length})`;
  // a URL channel the sender refuses is not listed (enabledChannels), and the owner is told why at start-up
  for (const r of refusedChannels()) log(`warning: approval channel refused, nothing is sent to it: ${r} (use an https URL on a public host; LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on allows this machine)`);
  log(`v${VERSION} ready over ${mode}${remote} · wallet ${remote ? 'remote (wallet_info shows it)' : a ? a.address : 'none (read-only)'} · execution ${!execution.enabled || !execution.chains.length ? 'off' : a || remote ? execution.chains.join(', ') : `${execution.chains.join(', ')} (no wallet yet: nothing can sign)`} · approvals ${[...enabledChannels(), ...(ownerKeyConfigured() || unkeyedOwnerActions() || teamEnabled() ? ['cli'] : [])].join(' + ') || 'none (no owner key: run leeway-mcp owner-key init)'}${decisionLinksEnabled() ? ' · decision links on' : ''}${ownerKeyConfigured() ? ' · owner key on' : ''}${otelActive() ? ` · otel → ${otelSettings(otelSourceEnv()).shown}` : ''} · ${tools}`);
  for (const l of noOwnerKeyLines()) log(l);
  // signing on a chain that is not a testnet with no isolation seen (no container, no separate OS user): loud, every start
  const ni = execution.enabled ? notIsolatedLines({ chains: execution.chains }) : null;
  if (ni && process.env.INVOCATION_ID) log(`warning: signing on ${execution.chains.join(', ')} (real funds), started by systemd: Leeway is isolated only if the unit runs as its own OS user (User=), not the agent's (docs/AGENT_PROOF.md)`);
  else if (ni) for (const l of ni) log(l);
  // an extra sanctions list skipped under LEEWAY_SANCTIONS_ON_ERROR=open (a pin mismatch means the file was replaced):
  // said at start-up too, not only by doctor, sanctions status/check and the ledger (hands-on review 1.5.0, P3-1)
  import('./sanctions.js').then((S) => { for (const w of S.sanctions.warnings ?? []) log(`warning: recipient screening: ${w}`); }).catch(() => {});
  if (mcpAppsSetting().preview) {
    // MCP Apps card with the decision-page button (preview since 1.5.0, card.js): say why no button will show, if so. The
    // same check the card makes (decisions.js checkDecisionPage), including the loopback challenge
    checkDecisionPage().catch(() => 'the check failed').then((why) => log(why ? `LEEWAY_MCP_APPS=preview: the approval card stays read-only (no decision-page button): ${why}` : 'LEEWAY_MCP_APPS=preview: approval cards link to your own decision page; opening it approves nothing, only your owner passphrase there does. Preview: tested against the SDK, not yet in Claude or ChatGPT.'));
  }
}

async function serveHttp() {
  // the owner's browser may be on another machine: the MCP Apps card offers a decision page on an https base URL only
  setDecisionTransport('http');
  const port = Number(opt('port', process.env.PORT || 3333));
  const host = opt('host', process.env.LEEWAY_HTTP_HOST || '127.0.0.1');
  const agentToken = process.env.LEEWAY_HTTP_TOKEN;
  const adminToken = process.env.LEEWAY_ADMIN_TOKEN;
  // multi-agent mode: every request authenticates as one registered agent; the single shared token is refused, so
  // no request can act without an identity of its own
  const multi = agentsEnabled();
  if (multi) {
    if (agentToken) { log('refusing to start: multi-agent mode (LEEWAY_AGENTS / LEEWAY_AGENTS_FILE) uses one token per agent; unset LEEWAY_HTTP_TOKEN'); process.exit(1); }
    if (adminToken && tokenIsAgentToken(adminToken)) { log('refusing to start: LEEWAY_ADMIN_TOKEN is also an agent token, so that agent could approve its own spends'); process.exit(1); }
  } else if (!agentToken || agentToken.length < 16) { log('refusing to start: set LEEWAY_HTTP_TOKEN (16+ chars) for agent access'); process.exit(1); }
  if (adminToken && agentToken && adminToken === agentToken) { log('refusing to start: LEEWAY_ADMIN_TOKEN must differ from LEEWAY_HTTP_TOKEN, or the agent could approve its own spends'); process.exit(1); }
  if (adminToken && adminToken.length < 16) { log('refusing to start: LEEWAY_ADMIN_TOKEN is shorter than 16 characters; use a long random token (openssl rand -hex 24) or unset it'); process.exit(1); }
  commitOwnerState();

  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((ok, bad) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 1e6) { bad(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : undefined); } catch (e) { bad(e); } });
  });

  startOtel({ log }); // OpenTelemetry (otel.js): only with LEEWAY_OTEL_ENDPOINT in the environment
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/health') return send(res, 200, { ok: true, name: 'leeway-mcp', version: VERSION });

      // decision links (Slack, Discord, email): authorised by the one-time link token alone, never by a
      // bearer token; GET only shows a confirmation page, POST decides (decisions.js)
      if (url.pathname === '/decide') return await handleDecision(req, res, url);
      // passkey enrollment (preview, LEEWAY_PASSKEY=preview; 404 otherwise): the one-time link from `leeway-mcp passkey add`
      if (url.pathname === '/passkey/enroll') return await handlePasskeyEnroll(req, res, url);

      // team approvals: approvers vote from their own machines with their own keys (teamhttp.js); no bearer token
      if (await handleTeamHttp(req, res, url, { send, body })) return;

      // owner-only: approve / deny. Uses a separate token the agent never sees.
      if (url.pathname.startsWith('/approvals')) {
        if (!adminToken) return send(res, 401, { error: 'admin token required' });
        // wrong tokens are throttled per address and globally (shared with the dashboard); the right token never is
        const auth = ownerAuthGate(req, same(bearer(req), adminToken));
        if (auth.status === 429) { res.setHeader('Retry-After', String(auth.wait)); return send(res, 429, { error: `too many failed owner-token attempts: retry in ${auth.wait}s` }); }
        if (auth.status !== 200) return send(res, 401, { error: 'admin token required' });
        if (req.method === 'GET' && url.pathname === '/approvals') return send(res, 200, listApprovals());
        const m = url.pathname.match(/^\/approvals\/([0-9A-Fa-f]{16}|[0-9A-Fa-f]{6})\/(approve|deny)$/);
        // with an owner key, approving needs the owner's signature: the admin endpoint can only deny
        if (req.method === 'POST' && m && m[2] === 'approve' && teamEnabled()) return send(res, 403, { error: 'team approvals are on: each approver approves with `leeway-mcp approve <id> --as <approver>` or their own button in the Telegram group. This endpoint can still deny.' });
        if (req.method === 'POST' && m && m[2] === 'approve' && ownerKeyConfigured()) return send(res, 403, { error: 'an owner key is configured: approve with `leeway-mcp approve <id>` in a terminal (owner passphrase) or in the Telegram owner chat. This endpoint can still deny.' });
        // no owner key and no opt-out (1.3.0): the admin token is in the server's environment, which the agent may read
        if (req.method === 'POST' && m && m[2] === 'approve' && ownerProofRequired()) return send(res, 403, { error: `approve refused: no owner key. ${OWNER_KEY_HINT[0].toUpperCase()}${OWNER_KEY_HINT.slice(1)}. Telegram approvals still work; this endpoint can still deny.` });
        if (req.method === 'POST' && m) return send(res, 200, decide(m[1], m[2], 'admin-http'));
        return send(res, 404, { error: 'not found' });
      }

      // owner console: read-only dashboard, same owner token, 404 when none is set
      if (['/dashboard', '/dashboard/data', '/dashboard/radar', '/dashboard/radar/data'].includes(url.pathname)) return await serveDashboard(req, res, url, adminToken, VERSION);

      if (url.pathname === '/mcp') {
        // multi-agent mode: the bearer token decides which agent this request is (constant-time, agents.js)
        let agent = null;
        if (multi) { const r = authenticate(bearer(req)); if (r.ok) agent = r.agent; }
        else if (same(bearer(req), agentToken)) agent = singleAgent();
        if (!agent) return send(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
        if (req.method !== 'POST') return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: stateless server, use POST' }, id: null });
        const payload = await body(req);
        const server = createServer({ agent });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => { transport.close(); server.close(); });
        await server.connect(transport);
        return transport.handleRequest(req, res, payload);
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: e.message });
    }
  });
  await startAnchor({ log }); // the ledger head pinned in the Telegram owner chat, read before any request (tganchor.js)
  await new Promise((ok) => srv.listen(port, host, ok));
  startTelegramPolling();
  startRadar();
  banner(`http://${host}:${port}/mcp`);
  ownerStateStartup(log);
  if (!adminToken) log('admin endpoint and dashboard disabled (set LEEWAY_ADMIN_TOKEN to approve over HTTP)');
  else log(`owner console: http://${host}:${port}/dashboard?token=<LEEWAY_ADMIN_TOKEN>`);
}
export { keyFile };
