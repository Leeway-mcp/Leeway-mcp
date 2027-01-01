#!/usr/bin/env node
// Leeway MCP · gives AI agents safe, policy-guarded access to on-chain value.
//
//   leeway-mcp                       MCP over stdio (Claude Desktop, Cursor, Claude Code…)
//   leeway-mcp http [--port 3333]    MCP over Streamable HTTP for remote agents
//   leeway-mcp proxy --upstream <rpc-url> [--port 8545] [--chain base] [--host 127.0.0.1]
//                                    Leeway Firewall: a JSON-RPC proxy that runs the policy in front of any wallet
//   leeway-mcp gateway               MCP spend firewall (preview): an MCP server over stdio in front of the upstream MCP
//                                    servers in upstreams.json; money-moving tool calls go through the policy first
//   leeway-mcp upstream list | add <name> ... | remove <name> | adopt [<name>] | test [<name>] | presets [list|show|apply] | report   its upstreams and tool
//                                    mappings (docs/design/mcp-spend-firewall.md)
//   leeway-mcp init-wallet           create the agent hot wallet (in the OS keystore with LEEWAY_AGENT_KEY_STORE=os)
//   leeway-mcp key status | import --from-file <path> [--delete-source] | export --to-file <path> | remove
//                                    the agent key in the OS keystore: DPAPI, Keychain, Secret Service (docs/KEYSTORE.md)
//   leeway-mcp approvals [<id>]      list approval requests (<id>: one request, an MCP call's arguments in full)
//   leeway-mcp approve <id> | deny <id>
//   leeway-mcp grants                list spend grants
//   leeway-mcp grant <counterparty> <usd> <hours> [--per-tx <usd>]   (swaps: kyberswap:<chain>:<sellToken>)
//   leeway-mcp revoke-grant <id>
//   leeway-mcp session start --budget <usd> --per-payment <usd> --merchant <host> --hours <h> [--max-payments <n>] [--template <name>]
//   leeway-mcp session list | end <id> | templates | suggest     x402 budget sessions (suggest: read-only, from the ledger)
//   leeway-mcp grant propose <counterparty> <usd> <hours> | session propose ... | grant approve|deny|withdraw|revoke <id> | grant proposals
//                                    --as <approver> [--server <url>]   distributed-team grants (LEEWAY_TEAM_GRANTS=preview)
//   leeway-mcp radar [--days 7] [--json]   spend radar: analytics and anomaly alerts from the verified ledger
//   leeway-mcp digest preview [--json] | send-now [--force]   the weekly owner digest in Telegram (docs/DIGEST.md)
//   leeway-mcp stop [--reason <text>] [--for 30m|2h|1d] | stop --status [--json] | resume   the stop switch: anyone may stop
//                                    every spend in every process on this ledger; only the owner resumes (docs/STOP.md)
//   leeway-mcp watch [--json] [--since 2h|today|all] [--no-color] [--no-follow]   live, read-only view of the decisions
//                                    (paid, parked, denied, stopped), today's budget and the stop state (docs/WATCH.md)
//   leeway-mcp allowances [--chain <name|id>] [--address 0x..] [--json]   allowance watchdog: open ERC-20 and Permit2
//                                    allowances read from the chain, risk per row, the exact revoke (read-only; exit 3 on REVOKE)
//   leeway-mcp intent list | show <id> | approve <id> [--as <approver>] | deny <id> [--as <approver>] | end <id>     intent mandates (agent proposes, owner decides)
//   leeway-mcp doctor [--health [--probe <loopback url>]]   check config, RPC, approval channel and ledger (exit 1 on a
//                                    problem); --health: offline checks + this server's /health (Docker HEALTHCHECK)
//   leeway-mcp owner-key init|show   owner approval key: approvals and grants must then be signed with it
//   leeway-mcp decision-secret init|show   secret that signs decision links (Slack, Discord, email)
//   leeway-mcp decisions [--port 3334] [--host 127.0.0.1]   serve decision links only (/decide)
//   leeway-mcp try [--yes | --no] [--json] [--keep]   60-second guided demo: a scripted agent against the real policy
//                                    engine and tools, offline, on a throwaway state folder (docs/TRY.md)
//   leeway-mcp try --scenario <name>|list [--json] [--keep]   an attack on a trading bot through the Leeway Firewall
//                                    (injection, drain, approve, lookalike-swap) or a cited public incident (freysa,
//                                    otp-self-raise, x402-overcharge, aixbt-dashboard), offline on synthetic fixtures
//                                    (tryscenario.js); try --list lists them
//   leeway-mcp try --gateway [--fast] [--json] [--keep]   one budget across two wallets: a scripted agent splits
//                                    payments over two wallet MCP servers behind the MCP gateway, then a stop freezes
//                                    both; offline, throwaway state folder and owner key (trygateway.js, docs/TRY.md)
//   leeway-mcp init                  interactive setup wizard: writes ~/.leeway-mcp/config.env, prints client configs
//   leeway-mcp init --template <name>   the same file from an agent template (sane limits for a kind of agent, below)
//   leeway-mcp template list | show <name> | apply <name> [--dry-run] [--yes] [--loosen]   agent templates: config.env
//                                    settings for a kind of agent; shown as a diff first, they only tighten unless --loosen
//                                    (then held until the owner key confirms it; docs/TEMPLATES.md)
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
//   leeway-mcp merchant init|sign|keys|verify   for sellers: a merchant key and a signed merchant statement for
//                                    /.well-known/leeway-merchant.json (merchant.js; no Leeway configuration needed)
//                                    Leeway Verified: signed policy statement, per-payment attestations, key document (docs/VERIFIED.md)
//   leeway-mcp mandate issue --budget <usd> --period day|week|month|total --per-payment <usd> --payee <host|0x..>
//                    --rail x402,mpp,paid-mcp,onchain [--chain base-sepolia] [--asset USD|USDC] [--expires 7d] [--purpose ".."]
//                    [--agent <id>] [--out <file>]     owner-signed portable mandate (LEEWAY_MANDATES=preview, docs/specs/leeway-mandate-v1.md)
//   leeway-mcp mandate list [--json] | show <id> [--json] | revoke <id> | verify <file> [--key K] [--ledger F] [--json]
//   leeway-mcp ledger acknowledge-rewind   owner, on a terminal: accept a ledger that went backwards (README)
//   leeway-mcp ledger anchor [--seq N] [--chain base-sepolia] [--to 0x..] [--json] | --record | --tx <hash> | --send [--mainnet] [--approval <id>]
//                                    publish the ledger head in a transaction (dry run by default; testnet by default)
//   leeway-mcp ledger verify [--json]      recompute the hash chain and check the head marker (same as the MCP tool verify_ledger)
//   leeway-mcp ledger rotate [--json]      seal the active ledger file into the next segment (docs/LEDGER-SCALE.md)
//   leeway-mcp ledger join --out <file> [--force] [--json]
//                                    the rotated ledger as one file, for going back to a version without rotation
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
// scan.js is even loaded, `replay` before scan.js, `scan` before new.js, and `new` before merchant.js; for every other
// command they load only Node built-ins (scan embeds its BIP-39 word list and loads no npm package at all) and the
// isomorphic cores merchant.js signs with, never a Leeway module that reads settings or state.
// test/early-dispatch.js checks all this.
import './trylaunch.js'; // `leeway-mcp try`: the demo in a child process with an allow-listed environment (try.js)
import './replay-early.js'; // `leeway-mcp replay`: offline, each case in its own scratch environment (replay.js)
import './scan-entry.js'; // `leeway-mcp scan`: read-only and offline, without loading the server (scan.js)
import './new-entry.js'; // `leeway-mcp new`: copy a starter template, offline, writing only inside the new folder (new.js)
import './merchant-entry.js'; // `leeway-mcp merchant`: a seller's key and signed statement, offline except verify <https URL> (merchant.js)
import './load-config.js'; // first: the config file fills process.env before any module reads it
import http from 'node:http';
import { mcpRequestProblem, hookTokenSetting, logFirstRefusal, HOOK_TOKEN_TOOLS } from './httpguard.js';
import { x402ClientOn } from './x402client.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, postArgSelfCheck } from './tools.js';
import { initWallet, loadAccount, execution, keyFile, keyStore, signerSettings } from './wallet.js';
import { decide, listApprovals, olderPendingApprovals, OLDER_PENDING_ORDER, getApproval, approvalArguments } from './approvals.js';
import { screeningOffWarning } from './sanctions.js';
import { createGrant, revokeGrant, listGrants, unsignedWithoutKeyCount, createSession, endSession, listSessions, sessionTemplates, policy, ledgerRewind, acknowledgeRewind, verifyLedger, verifyLedgerFull, rewindProtectionOff, bookLapsedReservations } from './policy.js';
import { startTelegramPolling, notifyOwnerChange, notifyKeyConfirm, notifyLoosening } from './telegram.js';
// owner trust (1.9.0): confirmed / unconfirmed / self-declared, and probation for an owner key nobody confirmed. Imported
// here, not lazily: it checks LEEWAY_OWNER when it loads (configErrors)
import { applyOwnerStateWithTrust, selfDeclared, markSeen, ownerTrust, alertDue, noteAlerted, keyTag, probationMayConfirm, probationEffective, trustView, recordLimitsInForce } from './ownertrust.js';
import { resumeAdvice } from './stopadvice.js';
import { onProbation, ownerTrustNow, PROBATION_WHY, PROBATION_HOW, PROBATION_RESUME, probationRosterSignProblem, probationVetoOffProblem, probationGrantProblem } from './probation.js';
import { anchorConfigured, checkAnchor, publishAnchor, startAnchor } from './tganchor.js';
import { startOlderWatch } from './olderwatch.js';
import { evaluateOwnerState, newKeyOutlook, heldLine, heldAdvice, watchOwnerKeyFile, decideChange, heldChange, allHeld, describe as describeOwnerState, ownerStateFile, resetOwnerState, refuseOwnerKeyFor, acceptOwnerReset, unpinnedCustomLedger, otherOwnerStatesBefore, historyOwnerKeys, setupAckView, setupRecordsOf, acknowledgeSetupRecords, olderAckView, olderAckRefusal, olderAckRecords, olderAckRuns, olderReviewFrom, olderReviewWhy, acknowledgeOlderRecord, olderRunsLine, resetRunsText, fold as foldOwnerState, cancelLoosening, waitingLoosenings, pendingLine, identityWaits, identityWaitLine, noteLooseningsApplied, nextLooseningEta, setLooseningListener, addPolicyLock, extendPolicyLock, policyLocksView } from './ownerstate.js';
import { formatDelay, whenText } from './ownersafety-core.js';
import { notifyOwner } from './notify.js';
import { doctor, serveDashboard, ownerAuthGate, notIsolatedLines } from './console.js';
import { ownerKeySource, ownerKeyConfigured, ownerKeyFile, ownerPublicKeyB64, initOwnerKeyInteractive, ownerKeyFingerprint, unlockOwnerKey, unlockKeyFile, initOwnerKey, promptPassphrase, requireOwnerKey, unkeyedOwnerActions, unkeyedActionWarning, ownerProofRequired, unkeyedOptOutSet, NO_OWNER_KEY_WARNING, OWNER_KEY_HINT, UNKEYED_ENV, UNKEYED_VALUE } from './owner.js';
import { linkCanApprove } from './team.js';
import { teamEnabled, teamErrors, listApprovers, addApprover, disableApprover, approverKeyFile, quorumRules, formatQuorum, registrySource as approverSource, DEFAULT_APPROVERS_FILE, fingerprint as approverFingerprint, APPROVER_ID_RE, rosterState, initRoster, rosterToSign, signRoster, nothingApprovedText, rosterStartWarning, teamNeedsOwnerKey, TEAM_NO_KEY_HINT, vetoText, vetoStartWarning, recordDenyVeto, rosterLegacyNote, rosterToRebind, walkDenyVeto } from './team.js';
import { recordApproverEvent, ledgerSnapshot, ensureRosterCutover, rotateLedger, joinLedger, ledgerOwnerSafetyTag } from './policy.js';
import { rulesText, LOCKABLE, parseUntil } from './policylock.js';
import { handleTeamHttp, proposeRoster, defaultTeamServer, saveTeamServer, fetchServerKey, teamServerKey, remotePending, remoteVote, remoteRoster, remotePropose } from './teamhttp.js';
import { readTeamLog, formatTeamLog, parseLedger, exitCodeOf, printable, printableText, terminalJson } from './teamlog.js';
// What the 1.6-1.8 commands (upstream, gateway, ledger anchor, mandate) print: text from the ledger, upstreams.json, a
// mandate file or an upstream server, every line made printable (teamlog.js printableText; review 180c, P3-1)
const printOut = (s) => console.log(printableText(s));
const printErr = (s) => console.error(printableText(s));
import { teamGrantsEnabled, proposeTeamGrant, voteTeamGrant, revokeTeamGrant, listTeamGrantProposals, teamGrantInfo, termsProblem, normalizedTerms, TEAM_GRANT_ID_RE } from './teamgrants.js';
import { remoteGrantVote, remoteGrantPropose, remoteGrantRevoke, remoteGrantWithdraw, remoteGrantProposals, revokeReport, recordedReport, UNCONFIRMED_EXIT } from './teamhttp.js';
import { configErrors, mcpAppsSetting, ledgerRotateSetting, LEDGER_ROTATE_FIX } from './config.js';
import { unknownOption } from './cliopts.js';
import { reduceSummary, exitsOf as reduceExitsOf } from './reduceonly.js';
// the exits a reduce-only stop lets through here (1.15): the anchored owner state's list, else this process's own
const reduceExitCount = () => { const t = ownerEval?.effective?.limits?.reduce; return t ? reduceExitsOf(t).entries.size : reduceSummary().exits; };
import { elicitSetting, elicitStartupProblem } from './elicit.js';
import { activeTools } from './profiles.js';
import { startRadar, formatRadar, analyze, radarAlerts } from './radar.js';
import { startDigest } from './digest.js';
import { startResumeNotifier } from './resumenotify.js';
import { startBreakerAlerts } from './breakeralert.js';
import { startAllowanceAlerts } from './allowancealerts.js';
import { listIntents, getIntent, decideIntent, endIntent } from './intents.js';
import { agentsEnabled, authenticate, stdioAgent, singleAgent, tokenIsAgentToken, listAgents, addAgent, rotateAgent, disableAgent, registryErrors, registrySource, DEFAULT_AGENTS_FILE, registryNeedsOwnerKey, REGISTRY_NO_KEY_HINT } from './agents.js';
import { passkeyPreview, passkeySettingError, beginEnrollment, awaitRegistration, confirmEnrollment, listPasskeys, revokePasskey, passkeyRevocations } from './passkeys.js';
import { consolePreview, consoleSettingError, relaySetting, approveSetting, listDevices, storedDevices } from './ownerconsole/store.js';
import { handleDecision, handlePasskeyEnroll, startDecisionServer, initDecisionSecret, decisionSecretFile, decisionSecretLoaded, decisionLinksEnabled, decisionBaseUrl, checkDecisionPage, setDecisionTransport, decisionHostWarning, decisionBindHint } from './decisions.js';
import { enabledChannels, refusedChannels } from './notify.js';
import { approvalLines, formats, valueText, BODY_LABEL } from './content.js';
import { startOtel, otelActive, otelSettings, otelSourceEnv } from './otel.js';

const VERSION = '1.9.1';
const argv = process.argv.slice(2);
// `<command> --help` (or `help <command>`) prints that command's usage; --help alone, the whole list
const helpFor = (argv.includes('--help') || argv.includes('-h')) && argv[0] && !argv[0].startsWith('-') && argv[0] !== 'help' ? argv[0] : argv[0] === 'help' ? argv[1] ?? null : null;
const cmd = argv.includes('--help') || argv.includes('-h') ? 'help' : argv[0] === '--version' || argv[0] === '-v' ? 'version' : argv[0] && !argv[0].startsWith('-') ? argv[0] : argv.includes('--http') ? 'http' : 'stdio';
const USAGE_BASE = 'usage: leeway-mcp [http [--port 3333] [--host 127.0.0.1] | proxy --upstream <rpc-url> [--port 8545] [--chain <name>] [--host 127.0.0.1] | signer-rpc [--upstream <rpc-url>] [--port 8546] [--chain <name>] [--host 127.0.0.1] [--health] | try [--yes|--no] [--json] [--keep] | try --gateway [--fast] [--json] [--keep] | try --scenario <name>|list [--json] [--keep] | setup [--project <dir>] | init [--template <name> [--dry-run] [--yes]] | template list [--json]|show <name> [--json]|apply <name> [--dry-run] [--yes] [--loosen] [--json] | init-wallet | key status [--json]|import --from-file <path> [--delete-source]|export --to-file <path>|remove | approvals [<id>] | approve <id> | deny <id> | grants | grant <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>] | revoke-grant <id> | session start|list|end <id>|templates|suggest [--agent <id>] | intent list|show|approve|deny|end <id> | agents add|list|rotate|disable | approvers list|add|disable | approver-key init|show <id> | radar [--days 7] [--json] | digest preview [--json]|send-now [--force] [--json] | stop [--reason <text>] [--for 30m|2h|1d]|--status [--json] | resume | watch [--json] [--since 2h|today|all] [--no-color] [--no-follow] | owner-key init [--rotate --out <file>]|show|changes|confirm <change id> [--key-file <file>] | owner-state reset|cancel <change id>|accept-reset [--key-file <file>]|acknowledge-setup [--key-file <file>]|acknowledge-older [--key-file <file>] | lock add <SETTING>[=<value>]...|all --until <YYYY-MM-DD|time|Nd> [--key-file <file>]|extend <id> --until <date> [--key-file <file>]|list [--json] | decision-secret init|show | decisions [--port 3334] [--host 127.0.0.1] | policy check|test <dir>|replay|templates|init --template <name> | replay <incident> [--case <id>] [--json]|--list [--json] | ledger acknowledge-rewind|verify [--json]|rotate [--json]|join --out <file> [--force] [--json]|anchor [--seq N] [--chain <name>] [--to 0x..] [--record|--tx <hash>|--send [--mainnet] [--approval <id>]] [--json]|export --format csv|json|ndjson|pdf [--since|--from 7d|YYYY-MM-DD] [--until|--to YYYY-MM-DD] [--agent <id>] [--spends] [--out <file> [--force]] [--manifest <file>] [--sign auto|owner|issuer|none] [--allow-rewound] [--allow-broken]|verify-export <file> [--manifest <file>] [--key K] [--keys F] [--ledger F] [--allow-unpinned] [--json] | sanctions status [--json]|check <address>|update --out <file> [--from <SDN.XML>] [--allow-older] | gateway | upstream list [--json]|add <name> (--command <cmd> [--arg <a>]... [--env-from A,B]|--url <url> [--bearer-env NAME]) (--preset <name>|--mapping <file.json>) [--agents a,b] [--require-idempotency-key] [--trust-read-only-hint] [--timeout-ms N] [--no-pin] [--replace]|remove <name>|adopt [<name>...]|test [<name>] [--json] [--stderr] [--accept-schema]|presets [list|show <name>|apply <name> [--name <upstream>] [--via stdio|http] [--replace [--confirm-unverified]]]|report [--days N] [--json] | doctor [--health] [--client <mcp config file> [--entry <name>]] | doctor --sidecar [--project <compose project>] [--accept <container>]... | isolate [--mode docker|user] [--client claude-code|cursor|vscode|windsurf] [--config <file>] [--name <entry>] [--port 3333] [--dir <dir>] [--image <ref>|--build [--i-know]] [--package <npm spec>] [--node <path>] [--carry-owner] [--force] [--dry-run] [--yes] | isolate --undo [--dry-run] [--yes] [--force] | allowances [--chain <name|id>[,...]] [--address 0x..] [--days 90] [--stale-days 60] [--token 0x..]... [--max-requests 200] [--json] | onchain-limits <command> | safe-proposals [--json] | scan [--json] [--project <dir>|--no-project] [--home <dir>] [--platform win32|darwin|linux] [--verbose] | scan --repo <dir> [--format text|json|sarif] [--sarif <file> [--force]] [--fail-on critical|high|medium|low|none] | scan --suggest [--profile readonly|payments] | new [<template>] [<dir>] | team init [--replace]|sign [--rebind]|veto on|off|join <id>|add <id>|remove <id>|quorum <rules>|show|log [verify <file>] | verified issue|show|attest|issuer|keys|verify | passport issue [--days 7] [--label <text>] [--agent <id>] [--out <file>]|show [--agent <id>] [--json] [--link]|verify <file|link|token> [--key <fingerprint>] [--local] [--json] | merchant init|sign|keys|verify | --version]';
// the first hour, in order, at the top of `leeway-mcp --help` (DX walkthrough 1.10: 50 lines of usage and no starting point)
const START_HERE = [
  'Start here (testnet first; docs: https://github.com/Leeway-mcp/Leeway-mcp#readme):',
  '  leeway-mcp try                 a 60-second demo on a throwaway ledger: nothing to set up',
  '  leeway-mcp setup               yourself, in your own terminal, before the agent has a shell: the owner key, its pin in your MCP client configs, doctor',
  '  leeway-mcp init-wallet         the agent wallet (Base Sepolia testnet by default), then restart your MCP client',
  '  leeway-mcp doctor              check everything, one fix per problem (--client <file>: as that MCP client starts Leeway)',
  '  leeway-mcp approvals           what the agent asked for and is waiting on you; approve <id> or deny <id>',
  '  leeway-mcp watch               every decision live; stop freezes every spend at once, resume lifts it (owner key)',
  '  leeway-mcp ledger verify       the hash-chained record of every spend; ledger export --format csv for your accountant',
  '  leeway-mcp template list       sane limits for a kind of agent (config.env, tighten only)',
  '',
  'Every command:',
];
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
const USAGE_PK0 = passkeyPreview() ? USAGE_TEAM.replace(' | decision-secret ', ` | ${PASSKEY_USAGE} | decision-secret `) : USAGE_TEAM;
// the Owner Console (preview): the command is listed only with LEEWAY_CONSOLE=preview
const CONSOLE_USAGE = 'console pair [--label <name>] [--no-qr] [--approve full|deny-only] [--max-usd <usd>|none] | console list | console revoke <device id or label> | console status | console run';
const USAGE_PK = consolePreview() ? USAGE_PK0.replace(' | decision-secret ', ` | ${CONSOLE_USAGE} | decision-secret `) : USAGE_PK0;
// portable owner-signed mandates (preview): issue, list, show and revoke are listed only with LEEWAY_MANDATES=preview;
// `mandate verify` checks someone else's mandate and is always there
const MANDATE_USAGE = 'mandate issue --budget <usd> --period day|week|month|total --per-payment <usd> --payee <host|0x..> --rail x402,mpp,paid-mcp,onchain [--chain <name>] [--asset USD|USDC] [--expires 7d] [--purpose <text>] [--agent <id>] [--out <file>] | mandate list [--json] | mandate show <id> [--json] | mandate revoke <id>';
const MANDATE_VERIFY_USAGE = 'mandate verify <file> [--key <owner key|fingerprint>] [--allow-unpinned] [--ledger <ledger.jsonl>] [--json]';
const mandatesFlag = String(process.env.LEEWAY_MANDATES ?? '').trim().toLowerCase() === 'preview';
const USAGE = USAGE_PK.replace(/ \| --version\]$/, ` | ${mandatesFlag ? `${MANDATE_USAGE} | ` : ''}${MANDATE_VERIFY_USAGE} | --version]`);
// USAGE as one alternative per line, and the lines of one command
const USAGE_LINES = USAGE.replace(/^usage: leeway-mcp \[/, '').replace(/\]$/, '').split(' | ');
const usageFor = (c) => { const m = USAGE_LINES.filter((a) => a.split(/[ |]/)[0] === (c === 'firewall' ? 'proxy' : c === 'sessions' ? 'session' : c === 'intents' ? 'intent' : c === 'mandates' ? 'mandate' : c)); return m.length ? m.map((a) => `usage: leeway-mcp ${a}`).join('\n') : null; };
// `session --help` (and `session start --help`) prints the subcommands and the start flags, as a malformed `session start` does (review 1.8.0, P4-3)
const sessionUsage = () => [
  'usage: leeway-mcp session start --budget <usd> --per-payment <usd> --merchant <host> [--merchant <host>...] --hours <h> [--max-payments <n>] [--agent <id>]',
  `       leeway-mcp session start --template <name> --merchant <host>   (templates: ${sessionTemplates().map((t) => t.name).join(', ')})`,
  '       leeway-mcp session list | end <id> | templates | suggest [--days 14] [--hours 8] [--json]',
  ...(teamGrantsEnabled() ? TEAM_GRANT_USAGE.session.split(' | ').map((a) => `       leeway-mcp ${a}`) : []),
  `merchant: api.example.com, api.example.com:8443 or *.api.example.com; max $${Math.min(policy.grantMaxUsd, policy.hardCapUsd)}, ${policy.sessionMaxHours}h`,
].join('\n');
// Exit codes, the same for every command (docs/EXIT_CODES.md): 0 done; 1 failed or refused; 2 a usage error (an
// unknown command, subcommand or option, an argument missing or malformed: the message carries a `usage: leeway-mcp`
// line). A few commands add codes of their own from 3 up (stop --status, sanctions check, allowances), and the read-only
// checks scan and allowances also use 2 when they reach no verdict (hands-on review 1.9.0, P4-4)
const USAGE_EXIT = 2;
const exitFor = (msg) => (/(^|\n)usage: leeway-mcp /.test(String(msg ?? '')) ? USAGE_EXIT : 1);
function failCli(msg, print = console.error) { print(msg); process.exit(exitFor(msg)); }
const COMMANDS = ['stdio', 'http', 'proxy', 'firewall', 'signer-rpc', 'setup', 'init', 'template', 'init-wallet', 'key', 'approvals', 'approve', 'deny', 'grants', 'grant', 'revoke-grant', 'session', 'sessions', 'intent', 'intents', 'agents', 'approvers', 'approver-key', 'radar', 'digest', 'stop', 'resume', 'watch', 'owner-key', 'owner-state', 'lock', 'decision-secret', 'decisions', 'passkey', 'console', 'policy', 'replay', 'verified', 'passport', 'mandate', 'mandates', 'ledger', 'sanctions', 'doctor', 'isolate', 'allowances', 'onchain-limits', 'safe-proposals', 'scan', 'new', 'merchant', 'help', 'version', 'team', 'gateway', 'upstream'];
if (!COMMANDS.includes(cmd)) {
  console.error(`unknown command "${cmd}"\n${USAGE}`);
  process.exit(USAGE_EXIT);
}
// an option the command does not know is a usage error before anything runs (cliopts.js; hands-on review 1.9.1, F1:
// `grant x 5 2 --pertx 0.5` created the grant without its cap). The server without a command (stdio) is not checked: an
// MCP client config may carry words for it that 1.9.1 ignored, and refusing them would stop the agent's server
// `stop` (not `stop --status`) is the exception the other way (hands-on review 1.10, F3): the panic button fails closed,
// so a mistyped option never keeps it from stopping. It records the stop, then warns about the option on stderr (exit 0;
// docs/EXIT_CODES.md). `stop --status` only reads and refuses an unknown option like every other command
const stopAction = cmd === 'stop' && !argv.includes('--status');
let stopOptionWarning = null;
{
  const bad = cmd === 'stdio' || cmd === 'help' ? null : unknownOption(cmd, argv.slice(1), stopAction ? { tail: 'it was ignored: the stop is recorded anyway', repeats: false } : undefined);
  if (bad && stopAction) stopOptionWarning = bad;
  else if (bad) {
    console.error(`${bad}\n${usageFor(cmd) ?? `usage: leeway-mcp ${cmd} (see leeway-mcp ${cmd} --help)`}`);
    process.exit(USAGE_EXIT);
  }
}
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
// every value of a repeatable option: --merchant a.com --merchant b.com (each may also be a comma list)
const opts = (name) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? argv[i + 1].split(',') : [])).map((x) => x.trim()).filter(Boolean);
const log = (...a) => console.error('[leeway-mcp]', ...a);
// the x402 POST argument check (tools.js postArgSelfCheck, re-review 1.10, R5): a warning at server start when the MCP SDK
// does not pass calls through it (then every x402 call that asks for POST is refused)
const postArgWarning = () => postArgSelfCheck().then((r) => { if (!r.ok) console.error(`[leeway-mcp] WARNING: the x402 POST argument check is not in the MCP SDK's call path (${r.why}): every x402 call that asks for POST is refused, and with LEEWAY_X402_POST off a method an agent passes cannot be seen (the call runs as a GET). Install the SDK version this release was built with (npm ci).`); }, () => {});
// The Owner Console link (preview, ownerconsole/link.js): with LEEWAY_CONSOLE=preview only (otherwise the link module is
// not even loaded). It connects once a paired device can act: at start, or when one is paired while the server runs (a
// file watch, no connection before). A stop and an approval from the phone are told on the owner's other channels
// (the Telegram owner chat), from this machine, so the relay cannot hide them
async function startOwnerConsole() {
  if (!consolePreview()) return;
  const { startConsoleLink } = await import('./ownerconsole/link.js');
  const { consoleAnnouncers } = await import('./ownerconsole/announce.js');
  const stop = startConsoleLink({ log: (l) => log(l), ...consoleAnnouncers(notifyOwner) });
  if (stop && !stop.waiting) log('owner console (preview): link to the relay started (outbound only); the phone can approve, deny and stop');
  else if (stop) log('owner console (preview): no paired device yet; the link starts by itself once `leeway-mcp console pair` completes (no restart needed)');
}
// Fail closed on configuration: a limit, window or grant cap that is not a valid number stops every command
// (server and CLI) instead of silently disabling the check it controls.
// `policy` only reads (check, test, replay): it runs so that `policy check` can show what is wrong with the policy file
// `verified verify` checks someone else's statement and needs no local configuration at all
// `ledger verify-export` checks an export someone else made (an auditor's machine): no local configuration either
// `mandate verify` checks an owner-signed mandate someone shows (a merchant's or auditor's machine): no configuration either
const verifyOnly = (cmd === 'verified' && argv[1] === 'verify') || (cmd === 'passport' && argv[1] === 'verify' && !argv.includes('--local')) || (cmd === 'ledger' && argv[1] === 'verify-export') || (cmd === 'mandate' && argv[1] === 'verify');
// `approvers` and `approver-key` manage the team registry itself: they run while it is missing or cannot meet the quorum yet
// `stop` (and `stop --status`) too: an agent that can write config.env must not be able to disable the owner's emergency
// stop with one bad line (red team R1 P2-3); the errors are printed after the stop is written. `resume` still refuses
if (configErrors.length && !verifyOnly && !['doctor', 'setup', 'init', 'help', 'version', 'policy', 'approvers', 'approver-key', 'sanctions', 'team', 'isolate', 'stop'].includes(cmd)) { // doctor, help and version still run (doctor lists them); init can rewrite the file; `sanctions` shows and refreshes a broken list; `isolate` reads only the client config and its own folder (isolate.js)
  console.error(`[leeway-mcp] refusing to start: invalid configuration\n  ${configErrors.map(printable).join('\n  ')}`);
  process.exit(1);
}
// Owner state (ownerstate.js, 1.5.2): the server compares its settings with the owner state anchored at its first start and
// holds anything looser (another owner key, the opt-out, Telegram changed, a limit raised) until the anchored owner key or
// the Telegram owner chat confirms it. A server that cannot read or write the owner state does not start (fail closed).
// Owner CLI commands read it too (the anchored owner key is the one they must sign with); they never write it.
// The MCP spend firewall (`gateway`, 1.6.0) is a server like the others: it spends through the same limits and records in the
// same ledger, so it anchors, holds and follows the owner state in full (not `follow` like the firewall proxy).
const SERVER_CMDS = ['stdio', 'http', 'proxy', 'firewall', 'gateway'];
// `mandate` (issue signs, revoke takes authority away; `mandate verify` stays verifyOnly) and `upstream` (add and remove sign
// upstreams.json) sign with the owner key: the anchored one, like the other owner commands
// `key` (export and remove ask the owner: the anchored owner key)
const OWNER_STATE_CLI = ['key', 'approve', 'deny', 'approvals', 'grant', 'grants', 'revoke-grant', 'session', 'sessions', 'intent', 'intents', 'agents', 'approvers', 'team', 'ledger', 'passkey', 'console', 'verified', 'passport', 'owner-key', 'decisions', 'mandate', 'mandates', 'upstream', 'stop', 'resume', 'digest'];
let ownerEval = null;
if (SERVER_CMDS.includes(cmd)) {
  // read only here: a server that then refuses to start on its own settings writes nothing (hands-on re-review P3-3);
  // commitOwnerState() records it once the server's settings passed their checks
  try { ownerEval = evaluateOwnerState(); applyOwnerStateWithTrust(ownerEval); } catch (e) {
    console.error(`[leeway-mcp] refusing to start: the owner state (${ownerStateFile}) cannot be verified, read or written: ${e.message}`);
    process.exit(1);
  }
} else if (OWNER_STATE_CLI.includes(cmd) && !verifyOnly) {
  // fail closed: an owner state that cannot be verified lets no key-signed owner action count (doctor reports it; the
  // server refuses to start)
  // `ledger anchor --send` signs and sends a transaction through the executor, as a server does: it runs with the owner
  // state in force in full (execution switch, limits, the circuit breaker), not with this terminal's settings
  const spends = cmd === 'ledger' && argv[1] === 'anchor' && argv.includes('--send');
  try { ownerEval = evaluateOwnerState(); applyOwnerStateWithTrust(ownerEval, { limits: spends }); } catch (e) {
    refuseOwnerKeyFor(`the owner state cannot be verified: ${e.message}`);
    if (spends) { console.error(`leeway-mcp: not sent: the owner state cannot be verified (${e.message}), so the limits in force are not known`); process.exit(1); }
  }
}
// The server's start, once its own settings passed their checks: anchors, records tightenings and held changes, withdraws
// held changes when it starts with the anchored settings. The firewall proxy (`follow`) only anchors a state folder nobody
// anchored yet and otherwise records nothing (hands-on re-review P2: its firewall.env must not hold changes for everyone).
let ownerTrustAtStart = null;
function commitOwnerState(prefix = '[leeway-mcp]', { follow = false } = {}) {
  // 1.9.0 records, once per ledger, the owner state head it found before its first start wrote anything (ownertrust.js
  // markSeen, a hash-chained ledger entry): an adoption after it is on probation even when an older version wrote it. It
  // is written after this start's own records, so the first start on a fresh state folder anchors on an empty ledger
  const before = ownerEval?.recorded?.head ?? null;
  try { ownerEval = evaluateOwnerState({ write: true, follow }); } catch (e) {
    console.error(`${prefix} refusing to start: the owner state (${ownerStateFile}) cannot be verified, read or written: ${e.message}`);
    process.exit(1);
  }
  try { markSeen(before); } catch (e) { console.error(`${prefix} WARNING: the owner trust ledger entry cannot be written (${e.message})`); }
  try { ownerTrustAtStart = applyOwnerStateWithTrust(ownerEval); } catch (e) {
    console.error(`${prefix} refusing to start: the owner trust cannot be applied: ${e.message}`);
    process.exit(1);
  }
  // the limits in force, recorded in the ledger when they changed: what bounds a state anchored after an owner-state reset
  if (!follow) { try { recordLimitsInForce(probationEffective(ownerTrustAtStart, ownerEval)); } catch { /* recorded at the next start */ } }
  // the roster cut-over (1.5.3): the first start on a ledger records it, so that roster entries in the format of 1.5.2 and
  // earlier count only before it. Best effort: a ledger that fails verification or went backwards gets it at the next
  // write that can carry it (policy.js appendEntry), and is said at start anyway
  try { ensureRosterCutover(); } catch (e) { console.error(`${prefix} warning: the roster cut-over could not be recorded in the ledger now (${printable(e.message)}); the next write records it`); }
}
// Delayed loosening (1.15, docs/LOOSEN_DELAY.md): a loosening the owner confirmed waits its delay. A server re-reads the
// owner state at the nearest ETA and applies it then, without a restart (the floor it ran with is lifted), records it once
// in the ledger (owner_loosen_applied) and tells the owner channels. A confirmation or a cancel made in this process
// reschedules it (setLooseningListener); one made by another process is seen at the next ETA or restart
// Policy locks (1.15, docs/POLICY_LOCK.md) the same way: a server re-reads the owner state when the ledger's lock, wait or
// cancel entries change (checked every minute by their content, not their number: a new ceiling below the value in force
// applies without a restart), when the last read could not read the locks (a read error keeps the locks read before:
// they are read again until it succeeds), and when a lock in force reaches its date. A new owner identity wait, whoever
// started it (another process, a script with the owner passphrase), sends its Cancel card to the owner channels
// A ledger that cannot be read (an open error other than a missing file) is said once when it starts and once when it
// ends; while it lasts the locks, waits and cancels read before stay in force (policy.js ownerReadable)
let looseningTimer = null, lockPoll = null, safetySeen = null, safetyReadError = null;
const waitsCarded = new Set();
// (the cache's running tag of the lock, wait and cancel entries: review 3, R3-L3, no serialisation of every entry)
const safetyDigest = () => ledgerOwnerSafetyTag();
function scheduleLoosenings(logf) {
  if (looseningTimer) { clearTimeout(looseningTimer); looseningTimer = null; }
  if (!lockPoll) {
    try { safetySeen = safetyDigest(); } catch (e) { safetySeen = null; safetyReadError = String(e?.message ?? e); } // said at start (locks unknown)
    for (const w of identityWaits(ownerEval)) waitsCarded.add(`${w.id}:${w.startedAt}`);
    lockPoll = setInterval(() => {
      let d = null;
      try { d = safetyDigest(); } catch (e) {
        if (safetyReadError == null) logf(`WARNING: the ledger's owner safety entries cannot be read now (${e?.message ?? e}): the policy locks, waits and cancels read before stay in force and owner confirmations are refused until it can be read; this server reads it again every minute (docs/POLICY_LOCK.md)`);
        safetyReadError = String(e?.message ?? e);
        return;
      }
      const cleared = safetyReadError != null;
      if (cleared) { safetyReadError = null; logf('the ledger\'s owner safety entries can be read again: the policy locks, waits and cancels are read from it again'); }
      if (cleared || d !== safetySeen || ownerEval?.locks?.unknown) { safetySeen = d; applyDueLoosenings(logf); cardNewWaits(logf); }
    }, 60_000);
    lockPoll.unref?.();
  }
  let at = null;
  try {
    const ev = evaluateOwnerState({ follow: ownerEval?.follow === true });
    const ends = (ev.locks?.locks ?? []).filter((l) => l.active).map((l) => Date.parse(l.until));
    at = [nextLooseningEta(ev), ...ends].filter((x) => Number.isFinite(x) && x > Date.now()).reduce((a, b) => (a == null || b < a ? b : a), null);
  } catch { at = null; }
  if (at == null) return;
  // setTimeout's limit is about 24.8 days: a later ETA is re-checked then
  const wait = Math.min(Math.max(at - Date.now() + 1000, 1000), 2 ** 31 - 1);
  looseningTimer = setTimeout(() => { looseningTimer = null; applyDueLoosenings(logf); }, wait);
  looseningTimer.unref?.();
}
function applyDueLoosenings(logf) {
  try {
    const follow = ownerEval?.follow === true;
    const ev = evaluateOwnerState({ follow });
    const t = applyOwnerStateWithTrust(ev);
    ownerEval = { ...ev, warnings: [], muted: [], newlyHeld: [] };
    if (!follow) {
      for (const p of noteLooseningsApplied(ev)) looseningInForce(p, logf);
      try { recordLimitsInForce(probationEffective(t, ev)); } catch { /* recorded at the next start */ }
    }
  } catch (e) { logf(`WARNING: the owner state could not be re-read at a queued loosening's time (${e.message}): the settings before it stay in force until the next start`); }
  scheduleLoosenings(logf);
}
// the Cancel card of each identity wait this server has not seen yet (one per wait)
function cardNewWaits(logf) {
  if (!ownerEval || ownerEval.follow) return;
  for (const w of identityWaits(ownerEval)) {
    const k = `${w.id}:${w.startedAt}`;
    if (waitsCarded.has(k)) continue;
    waitsCarded.add(k);
    logf(`WARNING: ${identityWaitLine(w)}`);
    notifyLoosening(w).then((ok) => { if (ok) { try { noteAlerted('loosening_queued', w.id); } catch { /* sent all the same */ } } }).catch(() => {});
  }
}
function looseningInForce(p, logf) {
  const text = `owner change ${p.change} is in force now: the loosen delay (${formatDelay(p.delay)}) passed at ${whenText(p.eta)}: ${p.items.join('; ')}`;
  logf(text);
  const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return notifyOwner({ html: `<b>Leeway · loosening in force</b>\n${esc(printableText(text))}`, webhook: { type: 'owner_alert', alerts: [printableText(text)] } }).catch(() => {});
}
// The roster problems this process has sent to the owner's channels: each one once per process, so the owner is alerted at
// every start while the problem lasts. Nothing on disk decides it (a file the agent can write must never mute an alert)
const rosterAlerted = new Set();
// the live older-version watch (olderwatch.js), started once per server process by ownerStateStartup
let olderWatch = null;
// What the server says about the owner state at start, and the alerts it sends (held changes with Confirm buttons in Telegram)
// Returns a promise that settles once the owner alerts were sent (or failed), for a start that exits right after
function ownerStateStartup(logRaw) {
  // every line said here carries text from the ledger or the owner state: printed safely (teamlog.js printableText)
  const logf = (l) => logRaw(printableText(l));
  if (!ownerEval) return Promise.resolve();
  const sends = [];
  // a ledger that went backwards is said at start too, not only per call and in doctor (hands-on re-review P3-4); the
  // Telegram kind is said by startAnchor
  const rw = ledgerRewind();
  if (rw.rewound && rw.kind !== 'telegram') logf(`WARNING: LEDGER WENT BACKWARDS: ${rw.detail}. Spending stops until this is resolved: ${rw.fix}`);
  for (const w of ownerEval.warnings) logf(`WARNING: ${w}`);
  for (const h of ownerEval.held) logf(`WARNING: ${heldLine(h)}`);
  for (const n of ownerEval.notes) logf(n);
  // the owner trust (1.9.0): an unconfirmed owner key is said at every start; the Telegram owner chat gets a Confirm
  // button for it at most once a day
  const t = ownerTrustAtStart;
  if (t?.selfDeclared) logf(`NOTE: owner ${t.text}`);
  else if (t?.key && t.basis === 'unconfirmed') logf(`WARNING: owner ${t.text}`);
  // a key "confirmed (first start)" on a state folder anchored while other owner states of this OS user existed: said at
  // every start, not only the anchoring one (hands-on review of the release head, P3-3 H2)
  { let oa = null; try { oa = otherOwnerStatesBefore(ownerEval, t); } catch { /* doctor says why */ } if (oa) logf(`WARNING: ${oa.text}. Fix: ${oa.fix}`); }
  if (t?.confirmable && !t.selfDeclared && !ownerEval.follow) {
    let due = false;
    try { due = alertDue('key_confirm', keyTag(t.key)); } catch { /* the ledger cannot be read: no message */ }
    // recorded only once the message went out, so a failed send is retried at the next start (P2-2)
    if (due) sends.push(notifyKeyConfirm(t).then((ok) => { if (ok) noteAlerted('key_confirm', keyTag(t.key)); }).catch(() => {}));
  }
  // an owner security event (1.9.0): an unconfirmed owner key, to every configured channel (Telegram, Slack, Discord,
  // email, the webhook as `owner_security`), at most once a day per key. Telegram gets the Confirm message above instead
  // when the key can be confirmed there
  if (t?.key && t.basis === 'unconfirmed' && !t.selfDeclared && !ownerEval.follow) {
    let due = false;
    try { due = alertDue('owner_security', keyTag(t.key)); } catch { /* the ledger cannot be read: said in the log only */ }
    if (due) {
      const text = `owner ${t.text}. ${t.confirmable ? 'If you created this key, confirm it in the Telegram owner chat' : 'If you created this key, nothing on this machine can confirm it'}; if you did not, stop the agent and see docs/AGENT_PROOF.md`;
      const html = `<b>Leeway · owner security</b>\n${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`;
      sends.push(notifyOwner({ html, webhook: { type: 'owner_security', event: 'owner_key_unconfirmed', owner: trustView(t), alerts: [text] }, telegram: !t.confirmable }).then((via) => { if (via?.length) noteAlerted('owner_security', keyTag(t.key)); }).catch(() => {}));
    }
  }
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
  // LEEWAY_LEDGER_ROTATE_MB above 0 and below 1 MB: ignored (no rotation), said at every start (hands-on review 1.10, F7)
  const rot = ledgerRotateSetting().warning;
  if (rot) logf(`WARNING: ${rot}. Fix: ${LEDGER_ROTATE_FIX}`);
  // team mode with a roster chain that does not verify (team.js rosterChain, 1.5.3): no approver's vote counts. Said at
  // every start and sent to the owner's channels (Telegram owner chat, webhooks), like the owner key alerts
  const rs = rosterStartWarning();
  if (rs) {
    logf(`WARNING: ${rs}`);
    // sent to the owner's channels at every start while the problem lasts (a security condition: repeats are acceptable)
    if (!rosterAlerted.has(rs)) { rosterAlerted.add(rs); sends.push(notifyOwner({ html: `<b>Leeway · team roster</b>\n${printableText(rs).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [printableText(rs)] } }).catch(() => {})); }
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
  // the first start's exempt anchoring (a ledger with setup records only: hands-on review 1.9.0c, P3) goes out with the
  // owner alert too, once: the start that anchored it
  const alerts = [...ownerEval.warnings.filter((w) => !(ownerEval.muted ?? []).includes(w)), ...fresh.map((h) => heldLine({ ...h, rejected: false })), ...(ownerEval.exemptAlert ? [ownerEval.exemptAlert] : [])].map(printableText);
  if (alerts.length) {
    const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    sends.push(notifyOwner({ html: `<b>Leeway · owner settings</b>\n${alerts.map(esc).join('\n\n')}`, webhook: { type: 'owner_alert', alerts } }).catch(() => {}));
  }
  for (const h of ownerEval.follow ? [] : fresh) sends.push(notifyOwnerChange(h, ownerEval.olderRecord).catch(() => {}));
  // delayed loosening (1.15): what waits is said at every start, and its card (with Cancel) goes out at every start while
  // its delay runs (review 2, R2-H1: a dedupe through the ledger can be forged: an owner_alert_sent entry is anything's to
  // append). One that no ledger entry dates (it waits until it is cancelled) keeps the once-a-day card
  for (const p of waitingLoosenings(ownerEval)) {
    logf(`WARNING: ${pendingLine(p)}`);
    let due = false;
    if (!ownerEval.follow) { try { due = p.status === 'pending' || alertDue('loosening_queued', p.id); } catch { due = p.status === 'pending'; } }
    if (due) sends.push(notifyLoosening(p).then((ok) => { if (ok) { try { noteAlerted('loosening_queued', p.id); } catch { /* sent all the same */ } } }).catch(() => {}));
  }
  // an owner identity change whose wait runs (1.15): said, and its card sent, at every start (no dedupe through the
  // ledger: review 2, R2-H1); the poll below then cards each new wait once (by change and start time)
  for (const w of identityWaits(ownerEval)) {
    logf(`WARNING: ${identityWaitLine(w)}`);
    if (!ownerEval.follow) sends.push(notifyLoosening(w).then((ok) => { if (ok) { try { noteAlerted('loosening_queued', w.id); } catch { /* sent all the same */ } } }).catch(() => {}));
  }
  if (ownerEval.locks?.unknown) logf(`WARNING: the policy locks cannot be read now (${ownerEval.locks.unknown}): owner confirmations are refused until they can be read, and this server reads them again every minute (docs/POLICY_LOCK.md)`);
  if (ownerEval.identityFloor) logf(`WARNING: the owner state records limits the owner identity in force did not decide (${ownerEval.identityFloor.items.slice(0, 4).join('; ')}): they are not in force, the limits before them are (docs/LOOSEN_DELAY.md)`);
  if (ownerEval.identityHeld) logf(`WARNING: owner change ${ownerEval.identityHeld.change ?? '?'} (${ownerEval.identityHeld.items.join('; ')}) is recorded in the owner state without the wait the loosen delay asks for: the owner key and Telegram owner chat before it stay in force (docs/LOOSEN_DELAY.md). If you did not make it, something with your owner passphrase or Telegram owner chat did: change the passphrase`);
  for (const p of ownerEval.follow ? [] : noteLooseningsApplied(ownerEval)) sends.push(looseningInForce(p, logf));
  scheduleLoosenings(logf);
  setLooseningListener(() => setImmediate(() => scheduleLoosenings(logf)));
  watchOwnerKeyFile(ownerKeyFile, (t0) => {
    const t = printableText(t0);
    logf(`WARNING: ${t}`);
    notifyOwner({ html: `<b>Leeway · owner key</b>\n${t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [t] } }).catch(() => {});
  });
  // 1.13: an older version deciding on this state folder while this server runs (olderwatch.js): the same warning, logged,
  // sent to the owner's channels once per incident, recorded for doctor; nothing changes a limit
  if (!olderWatch) {
    olderWatch = startOlderWatch({
      log: logf,
      baseline: ownerEval.olderRecord ?? null,
      notify: (t0) => {
        const t = printableText(t0);
        return notifyOwner({ html: `<b>Leeway · owner settings</b>\n${t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', event: 'older_version_live', alerts: [t] } });
      },
    });
  }
  return Promise.allSettled(sends);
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
// What lifts a stop on this install (P3-1, stopadvice.js): from the owner state this command read, and its environment
const stopAdvice = (until = null) => {
  const acc = ownerEval?.accepted ?? null;
  let telegram = Boolean(acc?.telegram);
  if (!telegram) { try { telegram = Boolean(String(process.env.LEEWAY_TELEGRAM_BOT_TOKEN ?? '').trim() && String(process.env.LEEWAY_TELEGRAM_CHAT_ID ?? '').trim()); } catch { /* none */ } }
  // what an owner key created now would get at the next start (ownerstate.js newKeyOutlook): on a state folder no server
  // has anchored yet (a stop given before the first start) it is confirmed, so `owner-key init` is a way out there
  return resumeAdvice({ keyed: ownerKeyConfigured(), probation: onProbation(), optOut: unkeyedOwnerActions(), telegram, newKey: newKeyOutlook(ownerEval), until });
};
const ownerGate = (what) => { requireOwnerKey(what); if (unkeyedOwnerActions()) console.error(`[leeway-mcp] ${unkeyedActionWarning(what)}`); };
// On probation (1.9.0), a grant or budget session above the per-transaction limit a server applies counts for nothing:
// refused before any passphrase is asked, as `team sign` is (hands-on review of the release head, P3-2). The limit is the
// stricter of this command's setting and the probation bound (ownertrust.js probationEffective), as a server applies it
const probationCap = () => {
  let bound = null;
  try { const t = ownerTrust({ records: ownerEval.records }); if (t?.shadow) bound = probationEffective(t, ownerEval).limits?.perTxLimitUsd ?? null; } catch { /* the setting alone */ }
  return Math.min(policy.perTxLimitUsd, Number.isFinite(bound) ? bound : Infinity);
};
const probationGate = (what, usd) => { if (!onProbation()) return; const why = probationGrantProblem(what, usd, probationCap()); if (why) throw new Error(why); };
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
const remoteServer = () => { try { return teamServerArg(); } catch (e) { failCli(e.message); } };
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
  try { server = teamServerArg(); } catch (e) { console.error(e.message); process.exitCode = exitFor(e.message); return; }
  if (!server && !teamGrantsEnabled()) { console.error(TEAM_GRANTS_OFF); process.exitCode = 1; return; }
  try { await teamGrantCli(subject, sub, server); } catch (e) { console.error(e.message); process.exitCode = exitFor(e.message); }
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

// agent templates: the CLI, with the environment Leeway started with (before the config file) and a read-only view of the
// anchored owner state (`--loosen` is offered only when the owner state can hold the change for the owner's confirmation)
async function runTemplateCli(args, { init = false } = {}) {
  const T = await import('./agenttemplates.js');
  const { loaded } = await import('./configfile.js');
  const OS = await import('./ownerstate.js');
  const TR = await import('./ownertrust.js');
  T.setOwnerStateReader(() => {
    const records = OS.readRecords().records;
    const f = OS.fold(records);
    if (!f.accepted) return { anchored: false, mode: null, telegram: null, held: 0, probation: false, telegramConfirms: false };
    // 1.9.0 probation (ownertrust.js): `owner-key confirm` refuses a loosening while the owner key is on probation; only a
    // Telegram owner chat anchored before that key can confirm one. Unreadable trust counts as probation (fail closed:
    // --loosen is then refused, never promised a confirmation that cannot happen)
    let t = null;
    try { t = TR.ownerTrust({ records }); } catch { t = null; }
    const probation = t ? Boolean(t.probation) : true;
    return { anchored: true, mode: f.accepted.owner?.mode ?? null, telegram: f.accepted.telegram ?? null, held: f.held.size, probation, telegramConfirms: probation && Boolean(t?.telegramCounts && t?.telegramAnchored) };
  });
  return T.templateCli(args, { envBefore: loaded.envBefore ?? process.env, init });
}

switch (cmd) {
  case 'init-wallet': {
    let w;
    try { w = initWallet({ force: argv.includes('--force') }); } catch (e) { console.error(`init-wallet: ${e.message}`); process.exitCode = 1; break; }
    console.log(w.created ? 'Created a new agent wallet.' : 'An agent wallet already exists.');
    console.log(`  address   ${w.address}`);
    if (w.keyStore) console.log(`  key       in the OS keystore: ${w.keyStore} (no plain key file; \`leeway-mcp key status\`)`);
    else console.log(`  key file  ${w.keyFile}  (keep it private; it never leaves this machine)`);
    console.log(`  executes  ${execution.chains.join(', ') || 'nowhere'}  (LEEWAY_EXECUTION_CHAINS)`);
    console.log('\nFund it with a small amount only. For testing use Base Sepolia ETH and USDC from a faucet.');
    break;
  }
  case 'key': {
    // the agent key in the OS keystore (keycli.js): export and remove are owner actions, asked in a terminal
    // an owner key on probation does not unlock them: Leeway cannot tell whether a person or the agent created that key, and
    // its passphrase would hand the agent key out in plain text (red team 1.9.0 pass 1, RT1-4); refused before anything is asked
    if (['export', 'remove'].includes(argv[1]) && ownerKeyConfigured() && onProbation()) {
      console.error(`key ${argv[1]} refused: ${PROBATION_WHY}. Exporting or removing the agent key is an owner action, and the passphrase of a key on probation does not show that the owner asks for it; nothing was changed. ${PROBATION_HOW}`);
      process.exitCode = 1;
      break;
    }
    const confirm = async (what, word) => {
      if (ownerKeyConfigured()) { unlockOwnerKey(await promptPassphrase(`Owner passphrase (${what}): `)); return; }
      ownerGate(what);
      if ((await promptPassphrase(`Type ${word} to ${what}: `)).trim() !== word) throw new Error('not confirmed: nothing was changed');
    };
    process.exitCode = await (await import('./keycli.js')).runKeyCli(argv.slice(1), { keyFile, keyStore, confirm });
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
        for (const a of r.pending) { say(`${a.id}  ${a.status.padEnd(9)} ${valueText(a).padEnd(9)} ${a.agent_id ? `[${a.agent_name ?? a.agent_id}] ` : ''}${a.summary}${a.quorum ? `  · quorum ${a.quorum.progress}` : ''}`); for (const l of requestLines(a).slice(a.agent_id || a.agent_label ? 2 : 1)) say(`    ${l}`); }
      } catch (e) { failCli(e.message); }
      break;
    }
    // one request: every line, and an MCP spend firewall call's arguments in full (the copy the record keeps of a call
    // longer than the channels show, up to 64 KiB; what is beyond it is counted)
    if (argv[1] && !argv[1].startsWith('--')) {
      let a;
      // a damaged approvals.json is refused with a message that names it (hands-on review 1.5.0, P3-6): no stack trace
      try { a = getApproval(argv[1]); } catch (e) { failCli(e.message); }
      if (!a) { console.error(`no approval with id ${argv[1]}`); process.exit(1); }
      say(`${a.id}  ${a.effective_status === 'used' ? 'used' : a.voided ? 'voided' : a.status}  ${valueText(a)}  ${a.summary}${a.quorum ? `  · quorum ${a.quorum.progress}` : ''}`);
      if (a.voided) say(`  voided ${a.voided.at ?? ''}: ${a.voided.reason === 'pins moved' ? 'a payment moved the pins it was asked against' : 'refused for other pins than it was asked against'} (${a.voided.reason}), settled unused`);
      for (const l of requestLines(a).filter((x) => !x.startsWith('Arguments: ') && !x.startsWith(`${BODY_LABEL}: `))) say(`  ${l}`);
      const d = a.details || {};
      if (typeof d.arguments === 'string') {
        // the kept copy of a long call, only when it matches the request (prefix, size and SHA-256 its details name);
        // otherwise the stored text the channels show, with a warning
        const kept = approvalArguments(a.id);
        if (kept && !kept.ok) say(`  WARNING: ${kept.why}: it is not shown as this request's arguments. Deny what you cannot read.`);
        const full = kept?.ok ? kept.text : d.arguments;
        const rest = Math.max(0, (Number.isSafeInteger(d.arguments_bytes) ? d.arguments_bytes : 0) - Buffer.byteLength(full));
        // an x402 POST body (1.13): the preview and the kept copy have secret-looking values hidden (x402-redact.js)
        const hid = d.request?.hidden > 0 ? `, ${d.request.hidden} secret-looking value${d.request.hidden === 1 ? '' : 's'} hidden; the bytes sent have sha256 ${d.request.body_sha256}` : '';
        console.log(`  ${d.request ? BODY_LABEL : 'Arguments'} (${rest ? `the first ${Buffer.byteLength(full)} bytes; the other ${rest} bytes are kept nowhere` : 'in full'}${hid}):`);
        say(full.replace(/[\r\n\t]+/g, ' '));
      }
      break;
    }
    let items, older;
    // a damaged approvals.json is refused with a message that names it (hands-on review 1.5.0, P3-6): no stack trace
    try { items = listApprovals(); older = olderPendingApprovals(); } catch (e) { failCli(e.message); }
    if (!items.length) console.log('No approval requests.');
    const show = (a) => {
      say(`${a.id}  ${(a.effective_status === 'used' ? 'used' : a.voided ? 'voided' : a.status).padEnd(9)} ${valueText(a).padEnd(9)} ${a.agent_id ? `[${a.agent_name ?? a.agent_id}] ` : a.agent_label ? `[${a.agent_label}] ` : ''}${a.summary}`);
      if (a.not_usable) say(`    not usable: ${a.not_usable}`);
      // pending requests: the same detail lines as the notifications (Out / In, allowances, risk, why)
      if (a.status === 'pending') for (const l of requestLines(a).slice(a.agent_id || a.agent_label ? 2 : 1)) say(`    ${l}`);
    };
    items.forEach(show);
    // every request still pending is listed, also one older than the 20 above (hands-on review v3 N2)
    if (older.length) { console.log(`\n${older.length} older ${older.length === 1 ? 'request is' : 'requests are'} still pending (${OLDER_PENDING_ORDER}):`); older.forEach(show); }
    break;
  }
  case 'approve':
  case 'deny': {
    if (!argv[1] || argv[1].startsWith('--')) { console.error(`usage: leeway-mcp ${cmd} <id>${teamEnabled() ? ' --as <approver>' : ''}`); process.exit(USAGE_EXIT); }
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
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'grants': {
    const items = listGrants();
    if (!items.length) console.log('No spend grants.');
    for (const g of items) console.log(`${g.id}  ${g.notCounted ? 'signed, not counted (probation)' : g.status.padEnd(8)} ${g.agentId ? `[${g.agentId}] ` : ''}${g.counterparty}${g.status === 'unscoped' ? ' (pre-0.7.1 swap grant: covers nothing)' : ''}  $${g.remainingUsd} of $${g.maxUsdTotal} left${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''}  expires ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC${g.why ? `\n    ${g.why}` : ''}`);
    break;
  }
  case 'grant': {
    // the team subcommands: with the preview off on this machine and no team server they refuse and write nothing
    // (never fall through to an owner grant)
    if (TEAM_GRANT_SUBS.includes(argv[1])) { await runTeamGrantCli('grant', argv[1]); break; }
    // owner-only: the agent has no tool that creates or extends a grant
    const [who, usd, hours] = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !['--per-tx', '--agent', '--as', '--key-file'].includes(all[i - 1]));
    if (!who || !usd || !hours) { console.error(`usage: leeway-mcp grant <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>]   (counterparty: merchant host, 0x address or kyberswap:<chain>:<sellTokenAddress>; max $${Math.min(policy.grantMaxUsd, policy.hardCapUsd)}, ${policy.grantMaxHours}h)`); process.exit(USAGE_EXIT); }
    try {
      if (!teamEnabled()) ownerGate('grant');
      probationGate('grant', usd);
      const team = teamEnabled() ? await approverSigners() : null;
      if (team && !team.length) needAs('a grant');
      const g = createGrant({ counterparty: who, maxUsdTotal: usd, hours, maxUsdPerTx: opt('per-tx'), agent: opt('agent'), createdVia: 'cli', ...(team ? { approvers: team } : { signer: await ownerSigner() }) });
      console.log(`${g.id} granted: up to $${g.maxUsdTotal} to ${g.counterparty}${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''} until ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC${g.agentId ? ` for agent ${g.agentId}` : ''}`);
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'revoke-grant': {
    if (!argv[1]) { console.error('usage: leeway-mcp revoke-grant <id>'); process.exit(USAGE_EXIT); }
    try {
      const g = revokeGrant(argv[1], 'cli');
      console.log(`${g.id} revoked: ${g.counterparty}, $${g.spentUsd} of $${g.maxUsdTotal} was used`);
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'sessions':
  case 'session': {
    // owner-only: the agent has no tool that starts, extends or ends a session
    // `sessions` is `session list` only: any other word after it is refused, not read as `list` (red team AR I-3)
    if (cmd === 'sessions' && argv[1] != null && argv[1] !== 'list' && !argv[1].startsWith('-')) { console.error(`leeway-mcp sessions only lists sessions: did you mean \`leeway-mcp session ${argv[1]}\`?`); process.exit(USAGE_EXIT); }
    const sub = cmd === 'sessions' ? 'list' : argv[1] || 'list';
    if (TEAM_GRANT_SUBS.includes(sub)) { await runTeamGrantCli('session', sub); break; }
    const when = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
    const line = (s) => `${s.id}  ${s.notCounted ? 'signed, not counted (probation)' : s.status.padEnd(8)} ${s.merchants.join(', ')}  ${s.left}  (max $${s.maxUsdPerPayment}/payment)  ${s.status === 'ended' ? `ended ${when(s.endedAt ?? s.expiresAt)}` : `expires ${when(s.expiresAt)}`}${s.template ? `  [${s.template}]` : ''}${s.why ? `\n    ${s.why}` : ''}`;
    const usage = sessionUsage;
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
        probationGate('session start', opt('budget') ?? (template ? sessionTemplates().find((t) => t.name === template.toLowerCase())?.budgetUsd : null));
        const team = teamEnabled() ? await approverSigners() : null;
        if (team && !team.length) needAs('a session');
        const s = createSession({ merchants: merchants.length ? merchants : undefined, budgetUsd: opt('budget'), perPaymentUsd: opt('per-payment'), hours: opt('hours'), maxPayments: opt('max-payments'), template, agent: opt('agent'), createdVia: 'cli', ...(team ? { approvers: team } : { signer: await ownerSigner() }) });
        console.log(`${s.id} started: x402 payments to ${s.merchants.join(', ')}, up to $${s.maxUsdTotal} in total, max $${s.maxUsdPerPayment} per payment${s.maxPayments != null ? `, at most ${s.maxPayments} payments` : ''}, until ${when(s.expiresAt)}${s.signed_via ? ` (signed: ${s.signed_via})` : ''}`);
      } else throw new Error(usage());
    } catch (e) { failCli(e.message); }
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
  case 'digest': {
    // the weekly owner digest, "Your agents this week" (digest.js, docs/DIGEST.md): preview prints the digest of the 7 whole UTC days before today, as the owner
    // chat would get it; send-now sends it to the Telegram owner chat at once (once per week: --force sends it again)
    const D = await import('./digest.js');
    const sub = argv[argv.indexOf('digest') + 1];
    if (configErrors.length) { console.error(`[leeway-mcp] the configuration is invalid:\n  ${configErrors.map(printable).join('\n  ')}`); process.exit(1); }
    if (sub === 'preview') {
      const d = D.composeDigest({ end: Date.now(), skipped: D.previousWeekGap(D.readDigestState(), D.weekEndingAt(Date.now())) });
      const r = D.renderDigest(d);
      if (argv.includes('--json')) console.log(JSON.stringify({ digest: d, html: r.html, keyboard: r.keyboard }, null, 2));
      else {
        process.stdout.write(`${D.plainDigest(r.html)}\n`);
        if (r.keyboard.length) console.log(`[button] ${r.keyboard[0][0].text} -> ${r.keyboard[0][0].url ?? r.keyboard[0][0].web_app?.url}`);
        console.log(`\n(preview only: nothing was sent. ${D.digestConfig.mode === 'weekly' ? `Sent ${D.digestConfig.dayName} ${String(D.digestConfig.hour).padStart(2, '0')}:00 UTC` : 'Weekly sending is off: LEEWAY_TELEGRAM_DIGEST=weekly turns it on'})`);
      }
      process.exitCode = d.ok ? 0 : 1;
    } else if (sub === 'send-now') {
      const { telegramEnabled } = await import('./telegram.js');
      if (!telegramEnabled) { console.error('no Telegram owner chat: set LEEWAY_TELEGRAM_BOT_TOKEN and LEEWAY_TELEGRAM_CHAT_ID (or run `leeway-mcp digest preview`)'); process.exit(1); }
      const r = await D.deliverWeek({ end: Date.now(), by: 'send-now', force: argv.includes('--force') });
      if (argv.includes('--json')) console.log(JSON.stringify({ status: r.status, key: r.key, ...(r.reason && { reason: r.reason }), ...(r.messageId && { messageId: r.messageId }) }));
      else console.log(r.status === 'sent' ? `sent: ${D.DIGEST_TITLE}, ${r.digest?.period?.label ?? r.key}, to the Telegram owner chat` : r.status === 'skipped' ? `not sent: ${r.reason} (--force sends it again)` : 'not sent: Telegram did not take the message (check the network, the bot token and the owner chat; `leeway-mcp doctor`)');
      process.exitCode = r.status === 'sent' ? 0 : r.status === 'skipped' ? 0 : 1;
    } else { console.error('usage: leeway-mcp digest preview [--json] | send-now [--force] [--json]'); process.exit(1); }
    break;
  }
  case 'stop': {
    // the stop switch (docs/STOP.md): anyone may stop (it only tightens), so no passphrase is asked; every process that
    // shares this ledger refuses every spend at its next decision. --status shows the stop in force (exit 3 while stopped)
    const { spendStop, stopSpending, STOP_REASON_MAX, stopReasonLabel, verifyLedgerFull, stopsSince } = await import('./policy.js');
    const cfgWarn = () => { if (configErrors.length) console.error(`[leeway-mcp] warning: the configuration is invalid (the stop works anyway; other commands refuse until it is fixed):\n  ${configErrors.map(printable).join('\n  ')}`); };
    const t16 = (t) => `${String(t).slice(0, 16).replace('T', ' ')} UTC`;
    const show = (s) => (s ? `STOPPED${s.mode === 'reduce' ? ' (REDUCE-ONLY: revokes and the exits on the owner\'s list, LEEWAY_REDUCE_EXITS, still pass)' : ''} since ${t16(s.since)} by ${s.by}${s.until ? `, lifts itself at ${t16(s.until)}` : ', until the owner resumes'}${s.count > 1 ? ` · ${s.count} stops in force` : ''}${s.reason ? `\n  ${printable(stopReasonLabel(s))}` : ''}` : 'not stopped: spending follows the limits and approvals as usual');
    // reduce-only (1.15, docs/STOP.md "Reduce-only stop"): blocks new exposure, lets the owner's exits through
    const reduceOnly = argv.includes('--reduce-only');
    if (argv.includes('--status')) {
      // exit codes (docs/STOP.md): 0 not stopped, 3 stopped, 4 stopped here but the ledger holds a resume of that stop this
      // process does not accept (another process may treat spending as resumed), 5 the ledger fails verification or went
      // backwards (every spend refused, stop state unknown; red team R1 P4-1, R2-7)
      const v = verifyLedgerFull();
      const s = v.ok ? spendStop() : null;
      const unv = s?.unverifiedResume ?? null;
      const code = !v.ok ? 5 : unv ? 4 : s ? 3 : 0;
      const ledgerWhy = v.ok ? null : v.chain_ok === false ? `fails verification: ${v.error ?? 'hash chain broken'} (entry ${v.firstBadSeq ?? '?'})` : `went backwards: ${v.rewind?.detail ?? v.error ?? 'the head copies name entries this ledger no longer has'}`;
      // stopped: every spend is refused here (a stop, or a ledger that fails); servers_may_pay: whether some Leeway process
      // may be paying (not stopped, or a resume this process does not accept; red team R2 I-5)
      // mode (1.15): 'full', 'reduce' (only revokes and exits are signed) or null when not stopped
      if (argv.includes('--json')) console.log(JSON.stringify({ stopped: Boolean(s) || !v.ok, mode: !v.ok ? 'full' : s ? s.mode ?? 'full' : null, servers_may_pay: v.ok && (Boolean(unv) || !s), ledger_ok: v.ok, ...(!v.ok && { ledger_error: ledgerWhy }), ...(s && { stop: s }), ...(unv && { unverified_resume: unv }) }, null, 2));
      else if (!v.ok) console.log(`LEDGER ${v.chain_ok === false ? 'FAILS VERIFICATION' : 'WENT BACKWARDS'} (${printable(ledgerWhy)}): every spend is refused by every Leeway process; the stop state is unknown. Run \`leeway-mcp ledger verify\`.`);
      else if (unv) console.log(`${show(s)}\nUNVERIFIED RESUME (${unv.via}, ledger entry ${unv.seq} at ${t16(unv.at)}, lifting stop ${unv.upTo}): this process does not accept it (${printable(unv.why ?? '')}). Other Leeway processes may treat spending as RESUMED and may be paying. If you did not resume, stop again from here: \`leeway-mcp stop\`.`);
      else console.log(show(s));
      cfgWarn();
      process.exitCode = code;
      break;
    }
    // fail closed (hands-on review 1.10, F3): an unknown option, a --for that is not a duration (`--for 30`, `--for 2q`,
    // `--for 0`) or an option without its value never keeps the stop from being recorded. A bad --for stops until the
    // owner resumes (the safe reading); every such problem is a warning on stderr after the stop, and the exit stays 0
    const STOP_USAGE = 'usage: leeway-mcp stop [--reduce-only] [--reason <text>] [--for <N>m|<N>h|<N>d]   (--for: the stop lifts itself after that time; --reduce-only: the exits on LEEWAY_REDUCE_EXITS still pass)';
    const stopWarnings = stopOptionWarning ? [stopOptionWarning] : [];
    const word = (name) => { const v = opt(name); return v == null || String(v).startsWith('--') ? null : v; };
    // every value given (re-review 1.10, R1: `stop --for 5m --for 30` lifted at 5m without a word)
    const words = (name) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] != null && !String(argv[i + 1]).startsWith('--') ? [argv[i + 1]] : []));
    const fors = words('for');
    const dur = word('for');
    const durMinutes = (d) => { const x = /^(\d{1,6})(m|h|d)$/.exec(String(d).trim()); return x ? Number(x[1]) * { m: 1, h: 60, d: 1440 }[x[2]] : null; };
    const m = dur == null ? null : /^(\d{1,6})(m|h|d)$/.exec(String(dur).trim());
    let minutes = m ? Number(m[1]) * { m: 1, h: 60, d: 1440 }[m[2]] : null;
    if (dur != null && !m) stopWarnings.push(`stop: --for ${printable(String(dur)).slice(0, 40)} is not a duration (<N>m, <N>h or <N>d): the stop is recorded without an end, until the owner resumes`);
    if (minutes === 0) { minutes = null; stopWarnings.push('stop: --for must be more than 0: the stop is recorded without an end, until the owner resumes'); }
    if (fors.length > 1) {
      // the safer reading: the longest stop, or none that ends if any of them is not a valid duration
      const all = fors.map(durMinutes);
      const valid = all.every((x) => x != null && x > 0);
      minutes = valid ? Math.max(...all) : null;
      stopWarnings.push(`stop: --for given ${fors.length} times (${fors.map((f) => printable(String(f)).slice(0, 16)).join(', ')}): ${valid ? `the longest, ${fors[all.indexOf(minutes)]}, is used` : 'one is not a duration, so the stop is recorded without an end, until the owner resumes'}`);
    }
    const reasons = words('reason');
    if (reasons.length > 1) stopWarnings.push(`stop: --reason given ${reasons.length} times: they are recorded together`);
    const reason = reasons.length > 1 ? reasons.map(String).join(' / ') : String(word('reason') ?? '');
    if (reason.length > STOP_REASON_MAX) console.error(`[leeway-mcp] the reason is cut to ${STOP_REASON_MAX} characters`);
    let r;
    try { r = stopSpending({ by: 'cli', reason, minutes, ...(reduceOnly && { mode: 'reduce' }) }); } catch (e) { console.error(`the stop could not be written to the ledger: ${e.message}`); process.exit(1); }
    cfgWarn();
    const s = spendStop();
    const reduceNote = !reduceOnly ? '' : s?.mode === 'reduce' ? ` Reduce-only: an exit on the owner's list (LEEWAY_REDUCE_EXITS, ${reduceExitCount()} entr${reduceExitCount() === 1 ? 'y' : 'ies'} in force here) is still signed when the simulation shows value coming back to the wallet.` : ' Reduce-only was asked, but a full stop is also in force, so the stricter one holds: nothing but revokes passes until it is resumed.';
    console.log(`${show(s)}\nledger entry ${r.seq}. Every Leeway process on this ledger (MCP server, HTTP, Firewall, gateway) refuses every ${s?.mode === 'reduce' ? 'new position' : 'spend'} from its next decision on; a small revoke (approve(spender, 0) on a token Leeway knows, docs/STOP.md) still passes.${reduceNote} ${stopAdvice(s?.until ?? r.until ?? null).text}`);
    if (stopWarnings.length) console.error(`[leeway-mcp] warning: ${stopWarnings.join('\n[leeway-mcp] warning: ')}\n${STOP_USAGE}`);
    const line = `Spending STOPPED${reduceOnly ? ' (reduce-only: exits on the owner\'s list still pass)' : ''} from the CLI${r.until ? ` (lifts itself at ${r.until.slice(0, 16).replace('T', ' ')} UTC)` : ''}. Only the owner can resume it.${r.reason ? ` ${stopReasonLabel({ by: 'cli', reason: r.reason })}` : ''}`;
    // rate-limited (red team R1): a loop of `leeway-mcp stop` must not flood the owner's channels and bury approval prompts.
    // Counted from the ledger, so it holds across processes: at most 3 stop notifications in any 10 minutes
    const recent = stopsSince(Date.now() - 10 * 60_000);
    if (recent > 3) { console.error(`[leeway-mcp] the owner was not notified again: ${recent} stops in the last 10 minutes (stop notifications are rate-limited)`); break; }
    await notifyOwner({ html: `<b>Leeway · stop</b>\n${printableText(line).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'spend_stop', alerts: [printableText(line)] } }).catch(() => {});
    break;
  }
  case 'watch': {
    // read-only (docs/WATCH.md): never writes, never takes the ledger lock. The limits shown are those a server on this
    // state folder holds: the owner state is read (never written) and applied in memory, as a server does at start, with
    // its trust (1.9.0): on probation the bound the server enforces, not the limits set in the environment
    try { applyOwnerStateWithTrust(evaluateOwnerState()); } catch { /* the limits from the environment; doctor reports the owner state */ }
    const { watchMain } = await import('./watch.js');
    process.exitCode = await watchMain(argv.slice(1));
    break;
  }
  case 'resume': {
    // owner only: the resume entry carries the owner key's signature (or, unkeyed, needs LEEWAY_UNKEYED_OWNER); the
    // Telegram owner chat resumes with /resume
    const { spendStop, resumeSpending } = await import('./policy.js');
    const s = spendStop();
    if (!s) { console.log('not stopped: nothing to resume'); break; }
    // --reduce-only (1.15): from a full stop to a reduce-only one, with the owner's proof (a reduce-only stop is written,
    // then the resume of the stops before it); refused when the stop in force is reduce-only already
    const toReduce = argv.includes('--reduce-only');
    if (toReduce && s.mode === 'reduce') { console.log('the stop in force is reduce-only already: nothing to change (`leeway-mcp resume` lifts it)'); break; }
    console.error(`stopped since ${s.since.slice(0, 16).replace('T', ' ')} UTC by ${s.by}${s.reason ? ` (${printable(s.reason)})` : ''}${s.count > 1 ? `; ${s.count} stops in force, the resume lifts all of them` : ''}`);
    // an owner key on probation lifts no stop (policy.js resumeSpending, RT1-1): said before the passphrase is asked, as
    // `key export` and `key remove` do (hands-on review 1.9.0, P4-4)
    if (ownerKeyConfigured() && onProbation()) { console.error(`not resumed: ${PROBATION_RESUME}. ${PROBATION_HOW}`); process.exit(1); }
    let r;
    try {
      if (!ownerKeyConfigured()) ownerGate('resume');
      const signer = await ownerSigner();
      r = resumeSpending({ signer, by: 'cli', ...(toReduce && { toReduce: true }) });
    } catch (e) {
      // unkeyed: what lifts this stop here (P3-1), not `owner-key init` when a key made now starts on probation
      const adv = ownerKeyConfigured() ? null : stopAdvice(s.until ?? null);
      const msg = adv?.dead && ownerEval?.accepted && ownerEval.accepted.owner?.mode !== 'key' ? 'resume refused: no owner key.' : e.message;
      console.error(`${msg}${adv ? `\n${adv.text}` : ''}`);
      process.exit(1);
    }
    if (toReduce) {
      if (!r.resumed) { console.error(`not moved to reduce-only: ${r.why ?? 'a full stop is still in force'} (the reduce-only stop, ledger entry ${r.reduceSeq ?? '?'}, is recorded: it holds once the other stops are lifted)`); process.exit(1); }
      console.log(`reduce-only: new positions stay refused; revokes and the ${reduceExitCount()} exit${reduceExitCount() === 1 ? '' : 's'} on the owner's list (LEEWAY_REDUCE_EXITS) are signed when the simulation shows value coming back (ledger entries ${r.reduceSeq} and ${r.seq}). \`leeway-mcp resume\` lifts it.`);
      await notifyOwner({ html: '<b>Leeway · reduce-only</b>\nThe owner moved the stop to reduce-only from the CLI: new positions stay refused, exits on the owner\'s list pass.', webhook: { type: 'spend_resume', alerts: ['The owner moved the stop to reduce-only from the CLI.'] } }).catch(() => {});
      break;
    }
    if (!r.resumed) { console.error(`not resumed: ${r.why ?? 'a stop is still in force'}`); process.exit(1); }
    console.log(`resumed: spending follows the limits and approvals again (ledger entry ${r.seq})`);
    await notifyOwner({ html: '<b>Leeway · resumed</b>\nSpending was resumed by the owner from the CLI.', webhook: { type: 'spend_resume', alerts: ['Spending was resumed by the owner from the CLI.'] } }).catch(() => {});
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
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'upstream': {
    // MCP spend firewall (preview, upstreams.js): the upstream MCP servers and how their tools are treated
    const U = await import('./upstreams.js');
    const sub = argv[1] || 'list';
    const name = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
    try {
      if (sub === 'list') {
        const u = U.loadUpstreams();
        if (argv.includes('--json')) { console.log(terminalJson({ file: u.file, errors: u.errors, refused: u.refused, ...(u.pending && { pending: true }), ...(u.unconfirmed.length && { unconfirmed: u.unconfirmed }), ...(u.ignored && { ignoredRecords: u.ignored }), upstreams: u.upstreams.map(({ proof, ...e }) => ({ ...e, signed: Boolean(proof) })) })); if (u.errors.length) process.exitCode = 1; break; }
        if (u.errors.length) { printErr(`${u.file}:\n  ${u.errors.join('\n  ')}`); process.exitCode = 1; break; }
        if (!u.exists) { printOut(`no upstreams (${u.file}). Add one: leeway-mcp upstream add <name> --command <cmd> --preset <name>`); break; }
        for (const e of u.upstreams) {
          const by = (c) => Object.entries(e.tools ?? {}).filter(([, x]) => x.class === c).map(([t]) => t);
          printOut(`${e.name}  ${e.url ? `url ${e.url.replace(/[?#].*$/, '')}` : `stdio ${e.command}${(e.args ?? []).length ? ` (${e.args.length} args)` : ''}`}${e.proof ? '  signed' : '  unsigned'}${u.unconfirmed.some((x) => x.name === e.name) ? `${e.updatedAt ? `  updated ${U.timeText(e.updatedAt)}` : ''}  ADOPTED, NOT CONFIRMED by the owner key` : ''}`);
          printOut(`  spend: ${by('spend').join(', ') || '-'}\n  read:  ${by('read').join(', ') || '-'}\n  hold:  ${by('hold').join(', ') || '-'} (every call waits for the owner)\n  deny:  ${by('deny').join(', ') || '-'}${by('execute').length ? `\n  execute: ${by('execute').join(', ')} (signs only an action that an earlier call prepared and Leeway allowed, once; any other waits for the owner)` : ''}\n  any other tool: ${e.unmapped === 'deny' ? 'refused (unmapped: deny)' : 'held for the owner'}${e.trust_read_only_hint && e.unmapped !== 'deny' ? ' (unless the upstream marks it readOnlyHint)' : ''}`);
        }
        for (const r of u.refused) printOut(`${r.name}  REFUSED: ${r.why}`);
        if (u.pending) printOut('note: these entries are not recorded in the ledger yet; the next `leeway-mcp gateway` start records them as they are now (once). From then on an older copy of an entry you replace or remove is refused. Check each first (an older signed copy put back now would be recorded too), then record them yourself, signed: `leeway-mcp upstream adopt`.');
        if (u.unconfirmed.length) printOut(`WARNING: ${U.unconfirmedText(u.unconfirmed)}.`);
        if (u.ignored) printOut(`note: ${U.ignoredText(u.ignored)}.`);
        break;
      }
      // the first add or remove on a ledger with no upstream record yet records the entries already in the file, as they are
      // (unsigned): said in a WARNING, as the gateway's first start says it (review 180b, P3-B, A7)
      const adoptedWarning = (r) => {
        if (!r.adopted?.length) return;
        printOut(`WARNING: the upstream entries already in ${r.file} were recorded in the ledger for the first time, as they are now: ${r.adopted.map((x) => `${x.name}${x.updatedAt ? ` (updated ${U.timeText(x.updatedAt)})` : ''}`).join(', ')}. From now on an older copy of an entry you replace or remove is refused.${ownerKeyConfigured() ? ' That record is not signed: check each (`leeway-mcp upstream list`), then confirm them with the owner key: `leeway-mcp upstream adopt`.' : ''}`);
      };
      // owner-only: validate, resolve script paths, sign, pin the input schemas as the upstream lists them now, write
      const install = async (entry, { presetNote = null } = {}) => {
        ownerGate('upstream add');
        // relative script paths are resolved against this terminal (the MCP client starts the gateway elsewhere)
        const launch = U.resolveLaunch(entry);
        Object.assign(entry, launch.entry);
        const errs = U.entryErrors(entry, 'upstream');
        if (errs.length) throw new Error(errs.join('\n'));
        if (!argv.includes('--replace') && U.upstreamExists(entry.name)) throw new Error(`an upstream named "${entry.name}" exists: use --replace to overwrite it`);
        const signer = await ownerSigner();
        // pin the input schema of every mapped read and spend tool as the upstream lists it now (signed with the entry):
        // a later change holds every call of that tool until the owner re-pins (upstream test <name> --accept-schema)
        let pinNote = `input schemas NOT pinned (--no-pin)${/^preset /.test(String(entry.description ?? '')) ? '; a call with an argument the preset does not document waits for you' : ''}`;
        const extraNotes = [];
        if (!argv.includes('--no-pin')) {
          const { testUpstream } = await import('./mcpgateway.js');
          const t = await testUpstream(entry);
          if (!t.ok) throw new Error(`could not reach upstream ${entry.name} to pin its tool schemas (${t.error}): fix the command or URL, or pass --no-pin (calls are then not checked for schema changes)`);
          // a spend tool of a preset whose live schema declares a field its sources do not document (a fee, a second payee
          // or amount, a destination) is not pinned: every call waits for the owner until they have read the schema and
          // accept it (upstream test <name> --accept-schema). Without a preset, such fields are named (red team 1.8.0, P3-1)
          const extra = Object.entries(t.unread ?? {});
          for (const [n, x] of extra) if (x.documented) delete t.pins[n];
          entry.schemas = t.pins;
          const unlisted = Object.entries(entry.tools ?? {}).filter(([n, x]) => U.pinnable(x) && !Object.hasOwn(t.pins, n) && !t.unread?.[n]?.documented && !t.missingFields?.[n]).map(([n]) => n);
          pinNote = `input schemas pinned for ${Object.keys(t.pins).length} mapped tool(s)${unlisted.length ? `; not listed by the upstream, so held until re-pinned: ${unlisted.join(', ')}` : ''}`;
          // a spend or execute tool whose mapping reads a field its live schema does not declare is never pinned (pinSchemas):
          // the mapping was written for another schema, so the server's real field is read by nobody (red team presets R1, M1)
          for (const [n, x] of Object.entries(t.missingFields ?? {})) {
            extraNotes.push(`ERROR: ${n}: ${U.fieldProblemsText(x.fields)} (its live input schema declares: ${x.declared.join(', ') || 'no fields'}). A share quantity next to a dollar amount, or a slippage, would go through unread. ${n} is NOT pinned, so every call of it waits for you. Fix the mapping (the field names the server uses, every size field in hold_if_present), then add it again with --replace`);
            process.exitCode = 1;
          }
          for (const [n, x] of extra) extraNotes.push(x.documented
            ? `WARNING: ${n} declares input fields the preset's sources do not document: ${x.fields.join(', ')}. Leeway does not read them, so a fee, a second payee or amount, or a destination there would go through unvalued and unscreened. Its schema is NOT pinned: every call of ${n} waits for you until you have checked those fields and run \`leeway-mcp upstream test ${entry.name} --accept-schema\``
            : `note: ${n} declares input fields that look like an amount or a payee the mapping does not read: ${x.fields.join(', ')}. The gateway forwards them as the agent wrote them, unvalued and unscreened: map them, or map the tool as hold`);
          // the upstream's own tool names, one line each (mcpgateway.js toolNameShown; review 180d, P3-A)
          const unmapped = t.tools.filter((x) => x.class === 'unmapped' || (x.class === 'deny' && x.via === 'default')).map((x) => printable(x.name));
          if (unmapped.length) pinNote += `; the upstream lists ${unmapped.length} tool(s) the mapping does not name (${entry.unmapped === 'deny' ? 'refused, never forwarded' : 'every call held for you'}): ${unmapped.slice(0, 8).join(', ')}${unmapped.length > 8 ? ', …' : ''}`;
        }
        const r = U.addUpstream(entry, { signer, replace: argv.includes('--replace') });
        adoptedWarning(r);
        printOut(`${r.replaced ? 'replaced' : 'added'} upstream ${entry.name} in ${r.file}${r.entry.proof ? ' (signed with the owner key)' : ''}; ${pinNote}. Check it: leeway-mcp upstream test ${entry.name}`);
        if (entry.agents) printOut(`  only these agents may use it: ${entry.agents.join(', ')}`);
        if (entry.require_idempotency_key === true) printOut('  calls that can move money need an idempotency key (_meta "leeway/idempotency_key")');
        for (const n of launch.notes) printOut(`  ${n}`);
        for (const n of extraNotes) printOut(`  ${n}`);
        if (presetNote) printOut(`note: ${presetNote}.`);
      };
      // the flags `add` and `presets apply` share: who may use the upstream, idempotency keys, timeout
      const extras = (m = {}) => {
        const agentsOpt = opts('agents');
        const agents = agentsOpt.length || m.agents !== undefined ? [...new Set([...(Array.isArray(m.agents) ? m.agents : m.agents !== undefined ? [m.agents] : []), ...agentsOpt])] : null;
        const requireKey = argv.includes('--require-idempotency-key') ? true : m.require_idempotency_key;
        const tmo = opt('timeout-ms');
        return { ...(tmo && { timeout_ms: Number(tmo) }), ...(agents && { agents }), ...(requireKey !== undefined && { require_idempotency_key: requireKey }) };
      };
      const cmdArgs = () => argv.flatMap((a, i) => (a === '--arg' && argv[i + 1] != null ? [argv[i + 1]] : []));
      if (sub === 'presets') {
        // upstream presets [list] [--json] | show <name> [--json] | apply <name> [...] | <name> (same as show)
        const PR = await import('./presets.js');
        const act = ['list', 'show', 'apply'].includes(name) ? name : name ? 'show' : 'list';
        const target = act === 'show' && name !== 'show' ? name : argv[3] && !argv[3].startsWith('--') ? argv[3] : null;
        if (act === 'list') {
          const all = U.listPresets().map((n) => U.readPreset(n).summary);
          if (argv.includes('--json')) { console.log(terminalJson({ presets: all })); break; }
          for (const x of all) {
            printOut(`${x.name}  ${x.product ? `${x.product} · ${x.category}` : x.label.split(':')[0]}`);
            printOut(`  ${PR.statusText(x)}`);
            printOut(`  ${x.classes.spend.length} spend · ${x.classes.read.length} read · ${x.classes.hold.length} hold · ${x.classes.deny.length} deny${x.classes.execute?.length ? ` · ${x.classes.execute.length} execute` : ''} · any other tool: ${x.unmapped === 'deny' ? 'refused' : 'held for you'}`);
          }
          printOut('Show one: leeway-mcp upstream presets show <name>. Put one in front of your agent: leeway-mcp upstream presets apply <name>');
          break;
        }
        if (!target) throw new Error(`usage: leeway-mcp upstream presets ${act} <name>${act === 'apply' ? ' [--name <upstream>] [--via stdio|http] [--command <cmd> [--arg <a>]...|--url <url>] [--env-from A,B] [--bearer-env NAME] [--agents a,b] [--require-idempotency-key] [--timeout-ms N] [--no-pin] [--replace]' : ' [--json]'}`);
        if (act === 'show') {
          const p = U.readPreset(target);
          const x = p.summary;
          if (argv.includes('--json')) { console.log(terminalJson({ ...x, tools: p.tools })); break; }
          printOut(`${x.name}: ${x.label}`);
          if (x.product) printOut(`server: ${x.product} (${x.category})`);
          printOut(`status: ${PR.statusText(x)}`);
          for (const src of x.sources) printOut(`  source (checked ${src.checked}): ${src.url} · ${src.what}`);
          for (const n of x.notes) printOut(`  note: ${n}`);
          if (x.connect?.stdio) printOut(`connect (stdio): ${[x.connect.stdio.command, ...(x.connect.stdio.args ?? [])].join(' ')}${x.connect.stdio.env_from?.length ? `  · passes ${x.connect.stdio.env_from.join(', ')} from Leeway's environment` : ''}`);
          if (x.connect?.http) printOut(`connect (http): ${x.connect.http.url}${x.connect.http.bearer_env ? `  · bearer token from ${x.connect.http.bearer_env}` : ''}`);
          const t = p.tools;
          for (const c of ['spend', 'read', 'hold', 'deny', 'execute']) {
            const names = Object.keys(t).filter((n) => t[n].class === c);
            if (!names.length) continue;
            printOut(`${c} (${c === 'spend' ? 'checked against your limits, then forwarded and recorded' : c === 'read' ? 'forwarded as is' : c === 'hold' ? 'every call waits for you' : c === 'execute' ? 'signs only an action ID a call Leeway decided returned, once; any other call waits for you' : 'never forwarded'}):`);
            for (const n of names) {
              const s = t[n];
              const where = c === 'spend' ? ` amount ${s.amount} (${s.unit ?? 'decimal'}${s.unit === 'atomic' ? `, ${s.decimals} decimals` : ''}), asset ${s.asset ?? `from ${s.asset_path}`}${s.payee ? `, payee ${s.payee}` : ''}${s.chain_path ? `, chain ${s.chain_path}` : s.chain ? `, chain ${s.chain}` : ''}${s.action === 'swap' ? `, a swap${s.asset_out_path ? ` (buys ${s.asset_out_path})` : ''}` : ''}${s.hold_if_present ? `; waits for you when it sets ${s.hold_if_present.join(', ')}` : ''}${s.max_slippage_bps != null ? `; waits for you when ${s.slippage_path} is above ${s.max_slippage_bps} bps` : ''}${Array.isArray(s.asset_out_tokens) ? `; a token address bought waits for you unless it is one of your ${s.asset_out_tokens.length} listed token(s)` : ''}` : c === 'execute' ? ` action ID ${s.id_path} from ${s.issued_by.join(', ')} (answer field ${s.result_id_path}, valid ${s.ttl_sec ?? 900}s)` : '';
              printOut(`  ${n}${where}${x.unverified.includes(n) ? '  [unverified mapping]' : ''}${s.note ? `  · ${s.note}` : ''}`);
            }
          }
          printOut(x.unmapped === 'deny' ? 'any other tool: refused, never forwarded (unmapped: deny)' : 'any other tool: every call waits for you');
          printOut(`apply: leeway-mcp upstream presets apply ${x.name}${x.connect && Object.keys(x.connect).length > 1 ? ` --via ${Object.keys(x.connect).join('|')}` : ''}`);
          break;
        }
        // apply: an upstream entry from the preset, connected as the preset documents it unless the owner names their own
        const { entry, preset } = U.presetEntry(target, {
          ...(opt('name') && { upstream: opt('name') }), ...(opt('via') && { via: opt('via') }),
          override: { ...(opt('command') && { command: opt('command'), args: cmdArgs() }), ...(opt('url') && { url: opt('url') }), ...(opts('env-from').length && { env_from: opts('env-from') }), ...(opt('bearer-env') && { bearer_env: opt('bearer-env') }) },
        });
        // --replace keeps who may use the upstream and its idempotency and timeout settings from the entry it replaces
        // (re-applying a preset to pick up a fixed mapping must not widen it to every agent; review 1.8.0, P3-4), and only
        // from a verified entry: when the entry in the file is not one the gateway would use, the values of the owner's
        // last signed record are kept instead, never the file's, and the owner confirms after seeing both (review 180b, P3-D)
        const base = argv.includes('--replace') ? U.replaceBase(entry.name) : null;
        const pickKept = (src) => (src ? { ...(src.agents !== undefined && { agents: src.agents }), ...(src.require_idempotency_key !== undefined && { require_idempotency_key: src.require_idempotency_key }), ...(src.timeout_ms !== undefined && !opt('timeout-ms') && { timeout_ms: src.timeout_ms }) } : {});
        const kept = base ? pickKept(base.verified ? base.entry : base.scope) : {};
        Object.assign(entry, extras(kept), kept.timeout_ms !== undefined && { timeout_ms: kept.timeout_ms });
        const showVal = (v) => (v === undefined ? '(not set)' : Array.isArray(v) ? v.join(', ') : String(v));
        if (base && !base.verified) {
          printOut(`the entry ${entry.name} in the file is NOT verified (${base.why.split('. ')[0]}): nothing is kept from it.`);
          if (base.unconfirmed) printOut(`  to keep its settings instead: check it (\`leeway-mcp upstream list\`), confirm it with \`leeway-mcp upstream adopt ${entry.name}\`, then apply again`);
          printOut(base.scope ? '  kept instead: the values of your last signed record of it in the ledger' : '  no signed record of yours holds its settings (an entry from before these records): nothing is kept');
          for (const k of U.SCOPE_KEYS) {
            const inFile = base.entry[k], signed = base.scope ? base.scope[k] : undefined, now = entry[k];
            const changed = base.scope && JSON.stringify(inFile) !== JSON.stringify(signed);
            printOut(`  ${k}: in the file ${showVal(inFile)}${changed ? ' (CHANGED without the owner key: dropped)' : base.scope ? '' : ' (dropped)'}; your signed record ${base.scope ? showVal(signed) : '(none)'}; new entry ${showVal(now)}${k === 'agents' && now === undefined ? ' (every agent may use it)' : ''}`);
          }
          if (!argv.includes('--confirm-unverified')) throw new Error(`not replaced: the entry it replaces is not verified. Check the lines above (a change you did not make means something running as your OS user wrote it: docs/AGENT_PROOF.md), then run the same command with --confirm-unverified to write the "new entry" values, or pass --agents, --require-idempotency-key and --timeout-ms yourself with it`);
        } else if (Object.keys(kept).length) printOut(`kept from the entry it replaces: ${[kept.agents !== undefined && `agents ${[].concat(kept.agents).join(', ')}`, kept.require_idempotency_key !== undefined && `require_idempotency_key ${kept.require_idempotency_key}`, kept.timeout_ms !== undefined && `timeout_ms ${kept.timeout_ms}`].filter(Boolean).join('; ')} (to change them: leeway-mcp upstream remove ${entry.name}, then apply again)`);
        const x = preset.summary;
        printOut(`preset ${x.name}: ${PR.statusText(x)}`);
        const uv = PR.unverifiedSplit(x);
        if (uv.held.length) printOut(`  unverified mapping, every call waits for you: ${uv.held.join(', ')}`);
        if (uv.denied.length) printOut(`  unverified mapping, refused (never forwarded): ${uv.denied.join(', ')}`);
        if (uv.read.length) printOut(`  unverified mapping, read by its description (forwarded, schema pinned): ${uv.read.join(', ')}`);
        if (uv.execute?.length) printOut(`  unverified mapping, signs only an action that an earlier call prepared and Leeway allowed (any other waits for you): ${uv.execute.join(', ')}`);
        if (entry.command === 'npx' && !(entry.args ?? []).some((a) => /^(@[^/]+\/)?[^@/-][^@]*@\d/.test(a))) printOut('  the package version is not pinned: an update can change what the server does (the schema pins catch a changed tool listing, not changed behaviour). Pin one with --command npx --arg -y --arg <package>@<version> ...');
        await install(entry, { presetNote: `${x.name}: the agent must reach this server only through \`leeway-mcp gateway\`; remove any direct entry for it from your MCP client, then run \`leeway-mcp scan --suggest\` to check` });
        break;
      }
      if (sub === 'report') {
        // one spend summary per day across every upstream and Leeway's own wallet, from the verified ledger (it writes only
        // the booking of lapsed Gateway holds, as export and Verified do)
        const PL = await import('./policy.js');
        const { summarize, renderSummary } = await import('./upstreamreport.js');
        // a Gateway hold past its time is booked as spent first, as every limit check books it (review 1.8.0, P3-5)
        PL.bookLapsedReservations();
        const snap = PL.ledgerSnapshot({ readOnly: true });
        if (!snap.ok) throw new Error(`the ledger does not verify (${snap.error ?? 'unreadable'}): no report. Run \`leeway-mcp ledger verify\``);
        const u = U.loadUpstreams();
        const days = Number(opt('days', '1'));
        if (!(Number.isInteger(days) && days >= 1 && days <= 30)) throw new Error('--days is a whole number from 1 to 30');
        const s = summarize(snap.entries, { days, upstreams: u.upstreams.map((e) => e.name) });
        let limits = null;
        try { const r = PL.report({ days: 1 }); limits = { dailyLimitUsd: r.policy.dailyLimitUsd, spentUsd: r.spentUsd, remainingUsd: r.remainingUsd }; } catch { /* limits not shown */ }
        if (argv.includes('--json')) console.log(terminalJson({ ...s, limits, ledger: { verified: true, entries: snap.count, head: snap.head }, note: 'amounts are read from the arguments the agent sent; the gateway does not see what an upstream actually moved' }));
        else process.stdout.write(renderSummary(s, { limits, ledger: { count: snap.count, head: snap.head } }));
        break;
      }
      if (sub === 'add') {
        if (!name) throw new Error('usage: leeway-mcp upstream add <name> (--command <cmd> [--arg <a>]... [--env-from A,B]|--url <url> [--bearer-env NAME]) (--preset <name>|--mapping <file.json>) [--agents a,b] [--require-idempotency-key] [--trust-read-only-hint] [--deny-unmapped] [--timeout-ms N] [--replace]');
        if (opt('preset') && opt('mapping')) throw new Error('use --preset or --mapping, not both');
        if (!opt('preset') && !opt('mapping')) throw new Error('a mapping is required: --preset <name> (see `leeway-mcp upstream presets`) or --mapping <file.json> ({"tools": {...}}); tools it does not name are held for the owner');
        let m;
        if (opt('preset')) m = U.readPreset(opt('preset'));
        else {
          let doc; try { doc = JSON.parse(fs.readFileSync(opt('mapping'), 'utf8')); } catch (e) { throw new Error(`--mapping ${opt('mapping')}: ${e.message}`); }
          // a mapping file may also name the agents that may use the upstream and require idempotency keys (both signed
          // with the entry); the flags add to it
          m = { tools: doc?.tools, trust_read_only_hint: doc?.trust_read_only_hint === true, ...(doc?.unmapped !== undefined && { unmapped: doc.unmapped }), ...(doc?.agents !== undefined && { agents: doc.agents }), ...(doc?.require_idempotency_key !== undefined && { require_idempotency_key: doc.require_idempotency_key }) };
        }
        const entry = {
          name, ...(opt('command') && { command: opt('command') }), ...(cmdArgs().length && { args: cmdArgs() }), ...(opt('url') && { url: opt('url') }),
          ...(opts('env-from').length && { env_from: opts('env-from') }), ...(opt('bearer-env') && { bearer_env: opt('bearer-env') }),
          ...((argv.includes('--trust-read-only-hint') || m.trust_read_only_hint) && { trust_read_only_hint: true }), ...((argv.includes('--deny-unmapped') || m.unmapped === 'deny') ? { unmapped: 'deny' } : m.unmapped !== undefined ? { unmapped: m.unmapped } : {}), tools: m.tools, ...extras(m),
        };
        await install(entry, { presetNote: opt('preset') ? m.label.split(':')[0] : null });
        break;
      }
      if (sub === 'remove') {
        if (!name) throw new Error('usage: leeway-mcp upstream remove <name>');
        ownerGate('upstream remove');
        // signed like every change, so a removal is never confused with one something else wrote (review 180b, P3-C)
        const signer = await ownerSigner();
        const r = U.removeUpstream(name, { signer });
        adoptedWarning(r);
        printOut(`removed upstream ${name} from ${r.file}${ownerKeyConfigured() ? ' (recorded, signed with the owner key)' : ''}`);
        break;
      }
      if (sub === 'adopt') {
        // the owner confirms entries recorded only by the unsigned adoption (or not recorded yet) as they are in the file,
        // each with a signed record (review 180b, P3-B). What is confirmed is shown before the passphrase is asked for
        ownerGate('upstream adopt');
        const names = argv.slice(2).filter((a) => !a.startsWith('--'));
        const plan = U.adoptPlan(names);
        for (const r of plan.refused) printOut(`${r.name}: not confirmed: ${r.why}${r.fix ? `\n  what to do: ${r.fix}` : ''}`);
        if (!plan.take.length) { printOut(names.length ? 'nothing to confirm' : 'nothing to confirm: every entry in the file is recorded by the owner (or refused: `leeway-mcp upstream list`; a refused entry is confirmed only by name)'); if (plan.refused.length) process.exitCode = 1; break; }
        printOut(`To confirm with the owner key, as they are in ${plan.file} now (an older copy restored by something else would look the same: check the date and the mapping):`);
        for (const { entry: e, state } of plan.take) {
          const by = (c) => Object.entries(e.tools ?? {}).filter(([, x]) => x.class === c).map(([t]) => t);
          printOut(`  ${e.name}  ${state} · updated ${e.updatedAt ? U.timeText(e.updatedAt) : '(no date)'} · ${e.url ? `url ${e.url.replace(/[?#].*$/, '')}` : `stdio ${e.command}`} · spend: ${by('spend').join(', ') || '-'} · read: ${by('read').join(', ') || '-'} · hold: ${by('hold').join(', ') || '-'} · deny: ${by('deny').join(', ') || '-'}${by('execute').length ? ` · execute: ${by('execute').join(', ')}` : ''}${e.agents ? ` · agents ${[].concat(e.agents).join(', ')}` : ''}${e.require_idempotency_key === true ? ' · idempotency key required' : ''}`);
        }
        const signer = await ownerSigner();
        const r = U.adoptUpstreams(plan.take.map((x) => x.entry.name), { signer });
        for (const x of r.recorded) printOut(`confirmed upstream ${x.name} (ledger entry ${x.seq}, signed with the owner key)`);
        break;
      }
      if (sub === 'test') {
        const { testUpstream } = await import('./mcpgateway.js');
        const u = U.loadUpstreams();
        if (u.errors.length) throw new Error(`${u.file}:\n  ${u.errors.join('\n  ')}`);
        const pick = u.upstreams.filter((e) => !name || e.name === name);
        const refused = u.refused.filter((r) => !name || r.name === name);
        if (!pick.length && !refused.length) throw new Error(name ? `no upstream named "${name}"` : `no upstreams (${u.file})`);
        const out = [];
        for (const e of pick) out.push({ name: e.name, ...(await testUpstream(e)) });
        if (argv.includes('--accept-schema')) {
          // re-pin: only a named entry that verifies now (a tampered entry is never re-signed), and only by the owner
          if (!name || pick.length !== 1) throw new Error(`--accept-schema re-pins one upstream: leeway-mcp upstream test <name> --accept-schema${refused.length ? ` (${name} is refused: ${refused[0].why})` : ''}`);
          const [e] = pick, [t] = out;
          if (!t.ok) throw new Error(`upstream ${name} is not reachable (${t.error}): nothing was re-pinned`);
          const before = e.schemas ?? {};
          const changed = [...new Set([...Object.keys(before), ...Object.keys(t.pins)])].filter((n) => before[n] !== t.pins[n]);
          // a tool whose mapping does not fit its schema is never pinned, whatever the owner accepts (red team presets R1, M1):
          // the command fails, also when that tool's pin changed below (red team presets R2, I4)
          for (const [n, x] of Object.entries(t.missingFields ?? {})) {
            process.exitCode = 1;
            if (changed.includes(n)) continue;
            printOut(`  ${n}: not pinned: ${U.fieldProblemsText(x.fields)} (it declares: ${x.declared.join(', ') || 'no fields'}); every call waits for you until the mapping is fixed (upstream add ${name} ... --replace)`);
          }
          if (e.schemas && !changed.length) { printOut(`upstream ${name}: every pinned schema matches, nothing to re-pin`); break; }
          for (const n of changed) printOut(`  ${n}: ${before[n] ? before[n].slice(0, 12) : '(no pin)'} -> ${t.pins[n] ? t.pins[n].slice(0, 12) : t.missingFields?.[n] ? `(not pinned: ${U.fieldProblemsText(t.missingFields[n].fields)}; fix the mapping. Calls held)` : '(not listed: no pin, calls held)'}${t.unread?.[n] ? `; you accept its fields ${t.unread[n].fields.join(', ')}, which the mapping does not read (forwarded unvalued and unscreened)` : ''}`);
          ownerGate('upstream test --accept-schema');
          const signer = await ownerSigner();
          const { proof, createdAt, updatedAt, ...rest } = e;
          const r = U.addUpstream({ ...rest, schemas: t.pins }, { signer, replace: true });
          printOut(`upstream ${name}: input schemas re-pinned for ${Object.keys(t.pins).length} mapped tool(s)${r.entry.proof ? ', signed with the owner key' : ''}`);
          break;
        }
        if (argv.includes('--json')) console.log(terminalJson({ upstreams: out.map(({ stderr, ...r }) => (argv.includes('--stderr') ? { ...r, stderr } : r)), refused }));
        else {
          for (const r of out) {
            printOut(`${r.name}: ${r.ok ? `up, ${r.tools.length} tool(s)` : `NOT REACHABLE: ${r.error}`}`);
            // t.name is the upstream's own text: one line (mcpgateway.js toolNameShown escapes a line break; review 180d, P3-A)
            for (const t of r.tools) printOut(`  ${t.class.padEnd(9)} ${printable(t.name)}${t.misfit ? '  (the mapping does not fit its input schema: every call held for the owner, see the ERROR below)' : t.schema_changed || t.via === 'schema_changed' ? '  (input schema changed since pinned: every call held for the owner)' : t.via === 'annotation' ? '  (upstream readOnlyHint, trusted for this upstream)' : t.class === 'unmapped' ? `  (held for the owner${t.readOnlyHint ? '; the upstream marks it readOnlyHint' : ''})` : t.class === 'deny' && t.via === 'default' ? '  (not in the mapping: refused, unmapped: deny)' : ''}`);
            if (r.missing.length) printOut(`  mapped but not listed by the upstream: ${r.missing.join(', ')}`);
            // spend tools with fields the mapping does not read (red team 1.8.0, P3-1)
            for (const [n, x] of Object.entries(r.missingFields ?? {})) printOut(`  ${n}: ERROR: ${U.fieldProblemsText(x.fields)} (it declares: ${x.declared.join(', ') || 'no fields'}): ${x.pinned ? 'pinned before, but every call waits for you now' : 'never pinned, every call waits for you'}; fix the mapping (the field names the server uses, every size field in hold_if_present, every field that cannot change what is bought, or who or how much is paid, in unread_ok), then add it again with --replace`);
            for (const [n, x] of Object.entries(r.unread ?? {})) printOut(`  ${n}: declares ${x.documented ? `fields the preset ${r.preset}'s sources do not document` : 'fields that look like an amount or a payee'}, which the mapping does not read: ${x.fields.join(', ')} (${x.held === 'used' ? `input schemas are not pinned (--no-pin): a call that sets one of them waits for you` : `forwarded unvalued and unscreened${x.held === 'all' ? `; every call held until you check them and accept the schema: leeway-mcp upstream test ${r.name} --accept-schema` : x.documented ? '; you accepted this schema' : ''}`})`);
            if (r.ok) printOut(r.pinned ? (r.drifted.length ? `  schemas: CHANGED since pinned for ${r.drifted.join(', ')}; check the upstream, then: leeway-mcp upstream test ${r.name} --accept-schema` : '  schemas: pinned, unchanged') : `  schemas: not pinned (pin them: leeway-mcp upstream test ${r.name} --accept-schema)`);
            if (argv.includes('--stderr') && r.stderr) printOut(`  upstream stderr (last lines):\n${r.stderr.split(/\r?\n/).slice(-10).map((l) => `    ${l}`).join('\n')}`);
          }
          for (const r of refused) printOut(`${r.name}: REFUSED: ${r.why}`);
        }
        if (out.some((r) => !r.ok || r.drifted.length || Object.keys(r.missingFields ?? {}).length) || refused.length) process.exitCode = 1;
        break;
      }
      throw new Error('usage: leeway-mcp upstream list [--json] | add <name> ... | remove <name> | adopt [<name>...] | test [<name>] [--json] [--stderr] | presets [list|show <name>|apply <name> ...] | report [--days N] [--json]');
    } catch (e) { failCli(e.message, printErr); }
    break;
  }
  case 'gateway': {
    // MCP spend firewall (preview, mcpgateway.js): this stdio process is an MCP server whose tools are the upstreams'
    const U = await import('./upstreams.js');
    // adopt: the first start after the upgrade records the entries in the file in the ledger, once (upstreams.js)
    const u = U.loadUpstreams(process.env, { adopt: true });
    if (u.errors.length) { printErr(`[leeway-gateway] refusing to start: ${u.file}:\n  ${u.errors.join('\n  ')}`); process.exit(1); }
    if (u.adopted.length) printErr(`[leeway-gateway] WARNING: upstream entries recorded in the ledger for the first time (first start that records them): ${u.adopted.join(', ')}, as they are in ${u.file} now. From now on an older copy of an entry the owner replaces or removes is refused. Check that each is the mapping you set: \`leeway-mcp upstream list\`${ownerKeyConfigured() ? ', then confirm them with the owner key: `leeway-mcp upstream adopt`' : ''}`);
    // used on the unsigned adoption record alone (any start until the owner confirms them; review 180b, P3-B)
    else if (u.unconfirmed.length) printErr(`[leeway-gateway] WARNING: upstream ${U.unconfirmedText(u.unconfirmed)}`);
    if (u.ignored) printErr(`[leeway-gateway] WARNING: ${U.ignoredText(u.ignored)}`);
    if (u.adoptError) printErr(`[leeway-gateway] WARNING: the upstream entries could not be recorded in the ledger (${u.adoptError}): an older copy of an entry is not noticed until they are`);
    for (const r of u.refused) printErr(`[leeway-gateway] ${r.ledger ? 'WARNING: ' : ''}upstream ${r.name} refused: ${r.why}`);
    // an older copy of a replaced or removed entry (or a ledger that cannot be checked): said to the owner's channels too
    const ledgerRefused = u.refused.filter((r) => r.ledger);
    const upstreamAlert = ledgerRefused.length ? notifyOwner({ html: `<b>Leeway · MCP spend firewall</b>\n${printableText(ledgerRefused.map((r) => `upstream ${r.name} refused: ${r.why}`).join('\n')).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: ledgerRefused.map((r) => printableText(`upstream ${r.name} refused: ${r.why}`)) } }).catch(() => {}) : null;
    if (!u.upstreams.length) {
      if (upstreamAlert) await Promise.race([upstreamAlert, new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
      // refused only because an owner key change is held in this process: record the held change (ledger entry, owner
      // alert) before exiting, as a start of any other server would (hands-on review of 1.6.0, P3-2)
      if (u.refused.length && u.refused.every((r) => r.keyHeld)) {
        commitOwnerState('[leeway-gateway]');
        await Promise.race([ownerStateStartup((l) => printErr(`[leeway-gateway] ${l}`)), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
      }
      const fixes = [...new Set(u.refused.map((r) => U.refusedFix(r)).filter(Boolean))];
      printErr(`[leeway-gateway] refusing to start: no usable upstream in ${u.file}${u.refused.some((r) => r.keyHeld) ? ' (an owner key change is held: see above)' : fixes.length ? `. What to do: ${fixes.join(' · ')}` : ' (leeway-mcp upstream add <name> ...)'}`);
      process.exit(1);
    }
    let agent;
    try { agent = stdioAgent(); } catch (e) { printErr(`[leeway-gateway] refusing to start: ${e.message}`); process.exit(1); }
    // the owner state in full, like the stdio server (1.5.2): a looser limit, key or Telegram pair in the gateway's client
    // config is held, and the gateway runs with the anchored (stricter) settings
    commitOwnerState('[leeway-gateway]');
    startOtel({ log });
    const { createGateway } = await import('./mcpgateway.js');
    // what createGateway, the anchor check and the start say can carry an upstream's tool names, error text and the
    // agent's arguments: printed safely
    const glog = (...a) => printErr(`[leeway-gateway] ${a.map(String).join(' ')}`);
    const gw = await createGateway({ upstreams: u.upstreams, agent, log: glog });
    await startAnchor({ log: glog }); // the ledger head pinned in the Telegram owner chat, read before any tool call (tganchor.js)
    await gw.server.connect(new StdioServerTransport());
    const st = await gw.start();
    for (const x of st) glog(`upstream ${x.name}: ${x.ok ? `up, ${x.tools} tool(s)` : `not reachable (${x.error}); retried on the next call`}`);
    // a Gateway hold that lapsed while no Leeway process ran is booked now, so the ledger has the spend the limits count
    bookLapsedReservations();
    startTelegramPolling(); startResumeNotifier();
    startRadar();
    startDigest(); // the weekly owner digest (digest.js): only with LEEWAY_TELEGRAM_DIGEST=weekly and a Telegram owner chat
    startBreakerAlerts(); // the circuit breaker's owner message (docs/BREAKER.md); nothing when LEEWAY_BREAKER is off
    startAllowanceAlerts(); // allowance alerts (allowancealerts.js): only with LEEWAY_ALLOWANCE_ALERTS=on
    await startOwnerConsole(); // Owner Console (preview): nothing unless LEEWAY_CONSOLE=preview and a paired device
    await startStdioDecisions();
    glog(`v${VERSION} MCP spend firewall (preview) ready over stdio · ${u.upstreams.length} upstream(s)`);
    for (const l of noOwnerKeyLines()) glog(l);
    ownerStateStartup(glog);
    const bye = () => { gw.close().finally(() => process.exit(0)); };
    process.stdin.on('end', bye);
    process.on('SIGTERM', bye);
    break;
  }
  case 'doctor': {
    // an unknown option or a missing value is a usage error (exit 2), not a doctor run that ignores it (final review
    // 1.9.0, N4): `doctor --heath` must not pass as a full doctor run. --host, --port and --probe take a value
    {
      const valued = new Set(['--host', '--port', '--probe', '--client', '--entry', '--project', '--accept']);
      let bad = null;
      for (let i = 1; i < argv.length && !bad; i++) {
        if (argv[i] === '--health' || argv[i] === '--sidecar') continue;
        if (valued.has(argv[i])) { if (argv[i + 1] == null || argv[i + 1].startsWith('--')) bad = `${argv[i]} needs a value`; i++; continue; }
        bad = argv[i].startsWith('-') ? `unknown option ${argv[i]}` : `unexpected "${argv[i]}"`;
      }
      if (bad) { console.error(`${String(bad).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?')}\n${usageFor('doctor')}`); process.exitCode = 2; break; }
    }
    // --sidecar (docs/SIDECAR.md): on the Docker host, is the bot's key behind Leeway? Reads the running sidecar with
    // docker inspect (sidecar.js); --project narrows it to one compose project
    if (argv.includes('--sidecar')) {
      if (opt('project') != null && !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(opt('project'))) { console.error(`--project must be a compose project name (lower-case letters, digits, _ and -)\n${usageFor('doctor')}`); process.exitCode = 2; break; }
      // --accept <container>, repeatable (sidecar review R2-3): an audited host-level agent the lock holds with
      const accept = argv.flatMap((a, i) => (a === '--accept' && argv[i + 1] != null ? [argv[i + 1]] : []));
      const badAccept = accept.find((a) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(a));
      if (badAccept != null) { console.error(`--accept takes a container name or id (letters, digits, _ . -)\n${usageFor('doctor')}`); process.exitCode = 2; break; }
      const { sidecarDoctor } = await import('./sidecar.js');
      process.exitCode = await sidecarDoctor({ project: opt('project') ?? null, accept, version: VERSION });
      break;
    }
    if (opt('project') != null || argv.includes('--accept')) { console.error(`${opt('project') != null ? '--project' : '--accept'} goes with --sidecar\n${usageFor('doctor')}`); process.exitCode = 2; break; }
    // --client <file>: doctor with the env block of the Leeway entry in that MCP client config, as the client starts
    // Leeway (DX walkthrough 1.10, F5: a doctor in a shell has the shell's environment, not the client's)
    if (opt('client') != null) { const { doctorForClient } = await import('./setup.js'); process.exitCode = await doctorForClient(opt('client'), opt('entry')); break; }
    // exitCode, not exit(): a hard exit while fetch sockets close can abort on Windows
    process.exitCode = await doctor({ host: opt('host'), port: opt('port'), version: VERSION, health: argv.includes('--health'), probe: opt('probe') });
    break;
  }
  case 'isolate': {
    // one-command isolation (docs/ISOLATE.md): prints the plan, --dry-run changes nothing; reads no Leeway state
    const { isolateMain } = await import('./isolate.js');
    process.exitCode = await isolateMain(argv.slice(1));
    break;
  }
  case 'lock': {
    // policy locks (1.15, docs/POLICY_LOCK.md): add and extend sign with the owner key, in a terminal; list is for everyone
    try {
      const sub = argv[1] || 'list';
      if (sub === 'list') {
        const v = policyLocksView();
        if (argv.includes('--json')) { console.log(JSON.stringify({ locks: v.locks.map((l) => ({ id: l.id, active: l.active, until: l.until, created: l.at, extended: l.extended, rules: l.rules, text: rulesText(l.rules) })), problems: v.problems }, null, 2)); break; }
        if (!v.locks.length) console.log('No policy lock. `leeway-mcp lock add <SETTING>[=<value>] --until <date>` creates one (owner key, docs/POLICY_LOCK.md).');
        for (const l of v.locks) console.log(`${l.active ? 'IN FORCE' : 'expired '} ${l.id} until ${whenText(Date.parse(l.until))}${l.extended ? ` (extended ${l.extended}x)` : ''}: ${rulesText(l.rules)}${l.unverifiedKey ? ' (its key cannot be checked: a ceiling only)' : ''}`);
        for (const p of v.problems) console.log(printableText(p.lock == null && p.seq == null ? `NOTE: ${p.why}` : `IGNORED ${p.lock ?? '(no id)'} (ledger entry ${p.seq}): ${p.why}`));
        break;
      }
      if (sub !== 'add' && sub !== 'extend') throw new Error(`usage: leeway-mcp lock add <SETTING>[=<value>]...|all --until <YYYY-MM-DD|ISO time|Nd> [--key-file <file>] | extend <id> --until <later date> [--key-file <file>] | list [--json]   (lockable: ${LOCKABLE.join(', ')})`);
      const until = opt('until');
      if (!until) throw new Error(`usage: leeway-mcp lock ${sub} ${sub === 'add' ? '<SETTING>[=<value>]...' : '<id>'} --until <YYYY-MM-DD|ISO time|Nd>`);
      if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error(`lock ${sub} is read from a terminal only (stdin is not a TTY): a lock cannot be undone, so run this command yourself in a terminal`);
      const keyFile = opt('key-file') || ownerKeyFile;
      if (sub === 'add') {
        const wanted = argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !(i > 0 && /^--(until|key-file)$/.test(all[i - 1]))).map((a) => { const i = a.indexOf('='); return i > 0 ? { name: a.slice(0, i), value: a.slice(i + 1) } : { name: a, value: null }; });
        if (!wanted.length) throw new Error(`name what to lock: ${LOCKABLE.join(', ')}, or all`);
        const u = parseUntil(until).slice(0, 10);
        console.error(`This creates a POLICY LOCK until ${u} (${until}). Before then the settings it holds cannot be loosened, not even with your owner key; you can only extend it. Settings: ${wanted.map((w) => (w.value == null ? w.name : `${w.name}=${w.value}`)).join(' ')}`);
        const answer = await promptLine(`Type "lock until ${u}" to go on: `);
        if (answer.trim() !== `lock until ${u}`) throw new Error('not locked: nothing was changed');
        const signer = unlockKeyFile(await promptPassphrase(`Owner passphrase (${keyFile}; signs this lock): `), keyFile);
        const r = addPolicyLock(wanted, { signer, until });
        const text = `policy lock ${r.lock} until ${whenText(Date.parse(r.until))}: ${rulesText(r.rules)} (ledger entry ${r.seq}, signed with the owner key)`;
        await Promise.race([notifyOwner({ html: `<b>Leeway · policy lock</b>\n${printableText(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [printableText(text)] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        console.log(`Locked: ${text}. A running server applies it within a minute.`);
      } else {
        const id = argv[2];
        if (!id || id.startsWith('--')) throw new Error('usage: leeway-mcp lock extend <id> --until <later date>');
        const signer = unlockKeyFile(await promptPassphrase(`Owner passphrase (${keyFile}; signs this extension): `), keyFile);
        const r = extendPolicyLock(id, { signer, until });
        console.log(`Extended: policy lock ${r.lock} now holds until ${whenText(Date.parse(r.until))} (was ${whenText(Date.parse(r.was))}): ${rulesText(r.rules)} (ledger entry ${r.seq})`);
      }
    } catch (e) { failCli(e.message); }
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
        const rr = resetRunsText(ev.olderRecord, ev.reset.seq);
        if (rr) console.error(printableText(rr.slice(2)));
        console.error('If you did not reset it yourself, or these are not your settings, press Ctrl+C: something running as your OS user (the agent?) did it (docs/AGENT_PROOF.md).');
        if (!acc) throw new Error('nothing is anchored since the reset: start the server once with your settings, then run this again');
        const answer = await promptLine('Type "accept reset" to go on: ');
        if (answer.trim().toLowerCase() !== 'accept reset') throw new Error('not accepted: nothing was changed');
        let resetKey = null;
        if (acc.owner.mode === 'key') {
          const keyFile = opt('key-file') || ownerKeyFile;
          const key = resetKey = unlockKeyFile(await promptPassphrase(`Passphrase of the owner key anchored after the reset (${keyFile}): `), keyFile);
          const pubB64 = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
          if (pubB64 !== acc.owner.key) throw new Error(`this key (${ownerKeyFingerprint(pubB64).slice(0, 23)}) is not the owner key anchored after the reset (${ownerKeyFingerprint(acc.owner.key).slice(0, 23)}): if that is not your key, the agent anchored its own; see docs/AGENT_PROOF.md`);
        }
        const r = acceptOwnerReset({ by: 'cli', signer: acc.owner.mode === 'key' ? resetKey : null });
        const text = `the owner-state reset at ledger entry ${r.seq} was accepted with \`leeway-mcp owner-state accept-reset\`; in force: ${describeOwnerState(acc)}. If you did not do this, something running as your OS user (the agent?) did`;
        await Promise.race([notifyOwner({ html: `<b>Leeway · owner state reset accepted</b>\n${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [text] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        console.log(`Accepted: the reset at ledger entry ${r.seq} no longer warns at start (doctor keeps a row for it). Recorded in ${r.copies.join(' and ')} and in the ledger.`);
        break;
      }
      if (argv[1] === 'acknowledge-setup') {
        // the owner acknowledges the setup records an exempt anchoring counted (a new keyed install: `owner-key init`,
        // `upstream add` / `agents add`, first start), so doctor's `! owner state` row for it becomes a ✓ (release 1.9.0):
        // a terminal, a typed confirmation and the owner passphrase; signed with the owner key in force, never on probation.
        // No MCP tool reaches it (ownerstate.js acknowledgeSetupRecords)
        if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('owner-state acknowledge-setup is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
        const ev = evaluateOwnerState();
        if (ev.anchoredNow) throw new Error('nothing is anchored yet: start the server once with your settings, then run this again');
        const trust = ownerTrust({ records: ev.records });
        const { x, status } = setupAckView(ev, trust);
        if (!x) { console.log('The ledger records no owner state anchored on a ledger of setup records only (or an owner-state reset came after it): nothing to acknowledge. `leeway-mcp doctor` shows the owner state.'); break; }
        if (status.ack) { console.log(`Already acknowledged: ledger entry ${status.ack.seq} (${String(status.ack.at).slice(0, 16).replace('T', ' ')} UTC, owner key ${status.ack.fingerprint}) acknowledges the setup records of the anchoring at ledger entry ${x.seq}. Nothing was changed.`); break; }
        const key = status.key;
        if (!key) throw new Error('no owner key is in force: the acknowledgement is signed with the owner key (`leeway-mcp owner-key show`)');
        if (trust.probation) throw new Error(`owner-state acknowledge-setup refused: ${PROBATION_WHY}, and an acknowledgement signed with it would hide the one trace of a ledger cut back to its setup records: the doctor row stays. ${PROBATION_HOW}`);
        // LEEWAY_OWNER_PUBKEY set to another key (hands-on review 1.9.0d, P3-1): only the pinned key acknowledges
        if (status.pinMismatch) throw new Error(`owner-state acknowledge-setup refused: LEEWAY_OWNER_PUBKEY pins owner key ${ownerKeyFingerprint(status.pin).slice(0, 23)}, not the owner key in force (${ownerKeyFingerprint(key).slice(0, 23)}): only the pinned key acknowledges the setup records. \`leeway-mcp doctor\` shows the \`owner key pin\` row`);
        const recs = setupRecordsOf(x, key);
        const at = String(x.at ?? '').slice(0, 16).replace('T', ' ');
        // the anchoring date, on a line of its own (hands-on review 1.9.0d, nit 1): a ledger cut back and anchored again by a
        // start carries that start's date, which only the owner can compare with when they set the install up
        console.error(`ANCHORED: ${at ? `${at} UTC` : 'at an unknown time'} (ledger entry ${x.seq}). A ledger cut back and re-anchored would show a recent date here: if you set this install up earlier than that, do not acknowledge (press Ctrl+C and see docs/AGENT_PROOF.md).`);
        console.error(`The owner state was anchored${at ? ` ${at} UTC` : ''} (ledger entry ${x.seq}) on a ledger that held only setup records, entries 1 to ${x.through}: ${[x.upstream && `${x.upstream} upstream record(s) signed with your owner key`, x.adopted && `${x.adopted} upstream adoption record(s)`, x.agents && `${x.agents} agent setup record(s)`].filter(Boolean).join(', ')}.`);
        for (const r of recs) console.error(`  ${String(r.seq).padStart(4)}  ${String(r.at ?? '').slice(0, 16).replace('T', ' ')} UTC  ${r.what}`);
        if (recs.length !== x.through) console.error(`  (the ledger now shows ${recs.length} of those ${x.through} entries: if you did not change the ledger, something running as your OS user did; press Ctrl+C and see docs/AGENT_PROOF.md)`);
        console.error('Acknowledge only if this is a new install and you ran these commands yourself before its first start (`owner-key init`, then `upstream add` / `presets apply` / `agents add`).');
        console.error('If it is not, a ledger cut back to these records looks the same: press Ctrl+C, compare the ledger with a backup and see docs/AGENT_PROOF.md.');
        console.error(`The acknowledgement is signed with the owner key in force (${ownerKeyFingerprint(key).slice(0, 23)}) and names ledger entry ${x.seq} only: an owner state anchored again later gets the doctor row back.`);
        if (!status.pin && ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG'].some((k) => String(process.env[k] ?? '').trim())) console.error('This is a custom ledger path and LEEWAY_OWNER_PUBKEY is not set: doctor keeps a `!` row for the acknowledgement (the owner key in force comes from the owner state file, which nothing checks there) until you set LEEWAY_OWNER_PUBKEY to your key.');
        const answer = await promptLine('Type "acknowledge setup" to go on: ');
        if (answer.trim().toLowerCase() !== 'acknowledge setup') throw new Error('not acknowledged: nothing was changed');
        const keyFile = opt('key-file') || ownerKeyFile;
        const signer = unlockKeyFile(await promptPassphrase(`Owner passphrase (${keyFile}; signs this acknowledgement): `), keyFile);
        const pubB64 = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
        if (pubB64 !== key) throw new Error(`this key (${ownerKeyFingerprint(pubB64).slice(0, 23)}) is not the owner key in force (${ownerKeyFingerprint(key).slice(0, 23)}): nothing was changed`);
        const r = acknowledgeSetupRecords({ signer, by: 'cli' });
        const text = `the setup records of the owner state anchoring at ledger entry ${x.seq} (entries 1 to ${x.through}) were acknowledged with \`leeway-mcp owner-state acknowledge-setup\` (ledger entry ${r.seq}, owner key ${r.fingerprint}). If you did not do this, something running as your OS user (the agent?) has your owner passphrase: see docs/AGENT_PROOF.md`;
        await Promise.race([notifyOwner({ html: `<b>Leeway · setup records acknowledged</b>\n${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [text] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        console.log(`Acknowledged: ledger entry ${r.seq} (owner_state_setup_acknowledged, signed with owner key ${r.fingerprint}) names the anchoring at ledger entry ${x.seq}. \`leeway-mcp doctor\` now shows the owner state row as ✓.`);
        break;
      }
      if (argv[1] === 'acknowledge-older') {
        // the owner acknowledges the records an older version (1.10 or earlier) wrote while LEEWAY_ALLOWLIST_PARTIES was on,
        // after reviewing what it decided: the start warning and doctor's `!` row for those records stop (1.11). A terminal,
        // a typed confirmation and the owner passphrase; signed with the owner key in force, never on probation, only the
        // pinned key with LEEWAY_OWNER_PUBKEY set. It signs exactly the records shown (`expect`: refused if they changed
        // meanwhile). No MCP tool reaches it (ownerstate.js acknowledgeOlderRecord)
        if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('owner-state acknowledge-older is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
        const ev = evaluateOwnerState();
        if (ev.anchoredNow) throw new Error('nothing is anchored yet: start the server once with your settings, then run this again');
        const trust = ownerTrust({ records: ev.records });
        const fileRecs = ev.records.filter((r) => !r.computedHere);
        const view = olderAckView(foldOwnerState(fileRecs), { records: fileRecs });
        if (!view.recs.length && !view.runs.length) {
          const last = view.status?.acks?.at(-1);
          console.log((view.pending.length || view.allRuns.length) && last ? `Already acknowledged: ledger entry ${last.seq} (${String(last.at).slice(0, 16).replace('T', ' ')} UTC, owner key ${last.fingerprint}) acknowledges the older-version records. Nothing was changed.` : 'Nothing to acknowledge: no owner state record of an older version (1.10 or earlier, which does not enforce LEEWAY_ALLOWLIST_PARTIES) and no range of decision entries without the ledger marker (an older version, 1.11 included) still warns. `leeway-mcp doctor` shows the allowlist parties row.');
          break;
        }
        // every check that needs no passphrase, before it is asked (red team N4-ack R6)
        const why = olderAckRefusal(view, trust);
        if (why) throw new Error(why.startsWith('acknowledge-older refused') ? `owner-state ${why}` : why);
        const key = view.status.key;
        const shown = olderAckRecords(view), shownRuns = olderAckRuns(view);
        const at = (a) => (a ? `${a.slice(0, 16).replace('T', ' ')} UTC` : 'an unknown time');
        const clean = (x) => printableText(String(x)).replace(/\n/g, ' ');
        if (view.recs.length) console.error(`OLDER VERSION: an older Leeway (1.10 or earlier) recorded the owner state while LEEWAY_ALLOWLIST_PARTIES was on, ${view.recs.length === 1 ? 'once' : `${view.recs.length} times`}, not acknowledged yet. That version does not enforce it: the spends it decided were checked against the allowlist by their counterparty only.`);
        for (const r of view.recs) console.error(clean(`  owner state head ${r.head.slice(0, 12)}…  ${at(r.shownAt)}${!r.shownAt ? ' (its time could not be validated: the ledger entry is what a Leeway start wrote)' : ''}  ${r.ledger ? `ledger entry ${r.ledger.seq}${r.ledger.at ? ` (${at(r.ledger.at)})` : ''}` : 'no ledger entry records it (written without a Leeway start?)'}`));
        // 1.12: decision entries without the ledger marker (every entry 1.12 and later writes carries it), named by range
        if (view.runs.length) {
          console.error(`OLDER VERSION: ${view.runs.length} range(s) of decision entries without the ledger marker (lw; this ledger's entries carry it from entry ${view.markFrom ?? view.markFirst ?? '?'} on), written while LEEWAY_ALLOWLIST_PARTIES was on, not acknowledged yet: an older Leeway decided them, or something running as your OS user wrote them. Leeway 1.10 and earlier do not enforce the switch; if the older version was 1.11, it enforced the switch: review and acknowledge these entries.${view.runs.length > shownRuns.length ? ` This acknowledgement names the oldest ${shownRuns.length}; run the command again for the other ${view.runs.length - shownRuns.length}.` : ''}`);
          for (const r of view.runs.slice(0, shownRuns.length)) console.error(clean(`  ledger entr${r.from === r.to ? `y ${r.from}` : `ies ${r.from}-${r.to}`}  ${r.n} decision(s)${r.spends ? `, ${r.spends} spend(s) for ${Number(Number(r.usd).toFixed(6))}` : ''}  ${r.firstAt ? at(r.firstAt) : 'an unknown time'}${r.lastAt && r.lastAt !== r.firstAt ? ` to ${at(r.lastAt)}` : ''}`));
        }
        console.error(clean(`Review the ledger from ${olderReviewFrom(view)} first (the ledger file, \`leeway-mcp ledger export\`, or the owner dashboard).${olderReviewWhy(view)} If you did not start an older version, something running as your OS user (the agent?) did: press Ctrl+C and see docs/AGENT_PROOF.md.`));
        console.error(`The acknowledgement is signed with the owner key in force (${ownerKeyFingerprint(key).slice(0, 23)}) and names ${[view.recs.length && (view.recs.length === 1 ? 'this record' : `these ${view.recs.length} records`), view.runs.length && `these ${view.runs.length} ledger range(s)`].filter(Boolean).join(' and ')} only: a later recording start of an older version writes a new record, and a later decision of an older version writes an entry without the marker; both warn again. An older start that decides nothing leaves no trace; what the marker does not prove: docs/AGENT_PROOF.md.`);
        if (!view.status.pin && ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG'].some((k) => String(process.env[k] ?? '').trim())) console.error('This is a custom ledger path and LEEWAY_OWNER_PUBKEY is not set: the acknowledgement does not count (the owner key in force comes from the owner state file, which nothing checks there) until you set LEEWAY_OWNER_PUBKEY to your key.');
        const answer = await promptLine('Type "acknowledge older" to go on: ');
        if (answer.trim().toLowerCase() !== 'acknowledge older') throw new Error('not acknowledged: nothing was changed');
        const keyFile = opt('key-file') || ownerKeyFile;
        const signer = unlockKeyFile(await promptPassphrase(`Owner passphrase (${keyFile}; signs this acknowledgement): `), keyFile);
        const pubB64 = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
        if (pubB64 !== key) throw new Error(`this key (${ownerKeyFingerprint(pubB64).slice(0, 23)}) is not the owner key in force (${ownerKeyFingerprint(key).slice(0, 23)}): nothing was changed`);
        const r = acknowledgeOlderRecord({ signer, by: 'cli', expect: { records: shown, runs: shownRuns } });
        const heads = r.records.map((x) => `${x.head.slice(0, 12)}…`).join(', ');
        const ranges = r.runs.map((x) => (x.from === x.to ? String(x.from) : `${x.from}-${x.to}`)).join(', ');
        const text = `${[r.records.length && `${r.records.length} older-version record${r.records.length === 1 ? '' : 's'} (owner state heads ${heads}; an older Leeway started while LEEWAY_ALLOWLIST_PARTIES was on)`, r.runs.length && `${r.runs.length} range(s) of ledger entries without the ledger marker (entries ${ranges}; an older Leeway decided while LEEWAY_ALLOWLIST_PARTIES was on)`].filter(Boolean).join(' and ')} ${r.records.length + r.runs.length === 1 ? 'was' : 'were'} acknowledged with \`leeway-mcp owner-state acknowledge-older\` (ledger entry ${r.seq}, owner key ${r.fingerprint}). If you did not do this, something running as your OS user (the agent?) has your owner passphrase: see docs/AGENT_PROOF.md`;
        await Promise.race([notifyOwner({ html: `<b>Leeway · older-version start acknowledged</b>\n${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [text] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        console.log(`Acknowledged: ledger entry ${r.seq} (owner_state_older_acknowledged, signed with owner key ${r.fingerprint}) names ${[r.records.length && `${r.records.length} older-version record${r.records.length === 1 ? '' : 's'}: ${r.records.map((x) => `${x.head.slice(0, 12)}… ${at(x.at)}`).join('; ')}`, r.runs.length && `${r.runs.length} range(s) of unmarked ledger entries: ${ranges}`].filter(Boolean).join(', and ')}. Starts no longer warn about them${view.runs.length > r.runs.length ? ` (${view.runs.length - r.runs.length} more range(s) wait: run \`leeway-mcp owner-state acknowledge-older\` again)` : ', and \`leeway-mcp doctor\` shows the allowlist parties row for them as ✓'}.`);
        break;
      }
      if (argv[1] === 'cancel') {
        // a queued loosening (1.15, docs/LOOSEN_DELAY.md): anyone may cancel one, no passphrase (it only tightens: the
        // state accepted before it stays in force)
        const id = argv[2];
        if (!id || id.startsWith('--')) throw new Error('usage: leeway-mcp owner-state cancel <change id>   (`leeway-mcp owner-key changes` lists the PENDING ones)');
        const r = cancelLoosening(id, { by: 'cli' });
        if (r.already) { console.log(`owner change ${r.change} was cancelled already: it is not in force`); break; }
        if (r.waitCancelled) {
          // an owner identity change whose wait ran (1.15): the wait is cancelled, the change stays held
          const text = `the wait of owner change ${r.change} was cancelled with \`leeway-mcp owner-state cancel\`: ${r.items.join('; ')}. It stays held and is not in force; confirming it again starts a new wait`;
          await Promise.race([notifyOwner({ html: `<b>Leeway · owner change wait cancelled</b>\n${printableText(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [printableText(text)] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
          console.log(`Cancelled: ${text}.`);
          break;
        }
        const text = `owner change ${r.change} was cancelled with \`leeway-mcp owner-state cancel\` before its loosen delay passed: ${r.items.join('; ')}. The settings before it stay in force; the client config still has the looser settings, so the next server start holds them again until you put them back`;
        await Promise.race([notifyOwner({ html: `<b>Leeway · queued loosening cancelled</b>\n${printableText(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [printableText(text)] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        console.log(`Cancelled: ${text}. Restart your MCP client if a server runs with it.`);
        if (r.stillHeld) console.log(`It was recorded without the wait the loosen delay asks for an owner identity change: the owner key and Telegram owner chat before it stay in force, and the limits before it stay the most that is in force. The cancel does not change that; a server start with the owner settings in force records the owner identity back where that is a tightening (docs/LOOSEN_DELAY.md).`);
        break;
      }
      if (argv[1] !== 'reset') throw new Error('usage: leeway-mcp owner-state reset | cancel <change id> | accept-reset [--key-file <file>] | acknowledge-setup [--key-file <file>] | acknowledge-older [--key-file <file>]   (reset: start over, the next server start anchors the settings it starts with; accept-reset: stop the start warning about a reset you made; acknowledge-setup: the last step of a new keyed install, it signs that the setup records before the first start were yours; acknowledge-older: stop the start warning about an older version that ran while LEEWAY_ALLOWLIST_PARTIES was on (an owner state record of 1.10 or earlier, or ledger ranges of decision entries without the ledger marker, 1.11 included), once you reviewed what it decided; `owner-key changes` shows the owner state)');
      if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('owner-state reset is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
      console.error(`This resets the owner state: ${ownerStateFile} is moved aside, and its copies outside the state folder (with the ledger head they keep) are cleared.`);
      console.error('The next server start anchors the settings it starts with (owner key, Telegram owner chat, limits, chains), with a WARNING. A held owner change is dropped, not applied.');
      console.error('Until probation is lifted, the limits, the chains and the circuit breaker in force stay bounded by the strictest the ledger recorded: a breaker that was on stays on (docs/AGENT_PROOF.md, "What lifts probation"; not with LEEWAY_OWNER=self).');
      console.error('The reset is recorded in the ledger and sent to the owner channels. If you did not mean to start over, press Ctrl+C.');
      const answer = await promptLine('Type "reset owner state" to go on: ');
      if (answer.trim().toLowerCase() !== 'reset owner state') throw new Error('not reset: nothing was changed');
      const r = resetOwnerState({ by: 'cli' });
      const text = `the owner state was reset with \`leeway-mcp owner-state reset\` (ledger entry ${r.entry.seq}). The next server start anchors the settings it starts with. If you did not do this, something running as your OS user (the agent?) did`;
      await Promise.race([notifyOwner({ html: `<b>Leeway · owner state reset</b>\n${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`, webhook: { type: 'owner_alert', alerts: [text] } }).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
      console.log(`Reset: ledger entry ${r.entry.seq} (owner_state_reset) records it.${r.moved ? ` The old owner state is in ${r.moved}.` : ''}${r.cleared.length ? ` Cleared: ${r.cleared.join(', ')}.` : ''}`);
      console.log('Restart your MCP client: the server anchors the settings it starts with. Create the owner key first if you want one (`leeway-mcp owner-key init`). Every start then warns about the reset until you run `leeway-mcp owner-state accept-reset`.');
      if (anchorConfigured()) console.log('The ledger head pinned in your Telegram owner chat is not reset (anything running as your OS user could run this command): if it names a later entry than this ledger has, or another owner key, unpin the "Leeway ledger anchor" message there yourself before you restart.');
    } catch (e) { failCli(e.message); }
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
        // Leeway already ran on this state folder without an owner key: this key is adopted on probation (P3-1). On a state
        // folder nothing anchored yet, `accepted` is only the anchor this command computed: the NOTE then says what the next
        // start does with this key, as doctor does (hands-on review 1.10.0, L1): a brand-new folder confirms it at its first
        // start; a ledger with entries, or an owner-state reset, puts it on probation. A check that fails keeps the NOTE
        // (ownerstate.js newKeyOutlook, shared with the stop advice and doctor)
        if (!selfDeclared() && newKeyOutlook(ownerEval, k.publicKey) === 'probation') console.log(`NOTE: probation. Leeway already ran on this state folder without an owner key, so this key starts UNCONFIRMED, on probation, at the next server start: it can approve and tighten, but it cannot loosen limits, chains, large grants or the micro daily cap, and it lifts no stop. ${PROBATION_HOW[0].toUpperCase()}${PROBATION_HOW.slice(1)}. \`leeway-mcp doctor\` shows the owner trust row.`);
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
        // the ledger-marker ranges waiting (review V1 F1): confirming with the owner key does not clear them
        const olderLine = olderRunsLine(ev.olderRecord);
        if (olderLine) console.error(printableText(`OLDER VERSION: ${olderLine}. Confirming this change does not clear them: review them and run \`leeway-mcp owner-state acknowledge-older\` in your own terminal.`));
        // probation (1.9.0): an unconfirmed owner key confirms only a new Telegram owner chat or another key, never a loosening
        // (decideChange checks it again, against the owner state as it is then)
        if (onProbation() && !probationMayConfirm(h)) throw new Error(`not confirmed: ${PROBATION_WHY}. A loosening is never confirmed with this key while it is on probation${ownerTrustNow()?.confirm_in === 'telegram' ? ': confirm it with the button in the Telegram owner chat (anchored before the key appeared), or press Confirm on the key message there first' : ''}. The change stays held; to undo it, set the old value back and restart. ${PROBATION_HOW}`);
        // a policy lock in force (1.15): refused before the passphrase is asked (decideChange refuses it too)
        if (h.locked?.length) throw new Error(`not confirmed: ${heldAdvice(h)}`);
        const keyFile = opt('key-file') || ownerKeyFile;
        const key = unlockKeyFile(await promptPassphrase(`Passphrase of the anchored owner key (${keyFile}; signs this change): `), keyFile);
        const r = decideChange(h.change, { signer: key, by: 'cli', ev });
        if (r.waiting) {
          // an owner identity change with the loosen delay (1.15): the first confirmation starts the wait, nothing is applied
          console.log(`owner change ${r.change} ${r.waiting.started ? 'confirmed once: the loosen delay' : 'still waits: the loosen delay'} (${formatDelay(r.waiting.delay)}) applies to owner identity changes (${r.waiting.items.join('; ')}), so it is NOT applied yet. Confirm it again from ${whenText(r.waiting.eta)}: leeway-mcp owner-key confirm ${r.change}${opt('key-file') ? ` --key-file ${opt('key-file')}` : ''}. Until then the owner key and Telegram owner chat in force stay; anyone can cancel the wait: leeway-mcp owner-state cancel ${r.change}`);
          if (r.waiting.started) await Promise.race([notifyLoosening(r.waiting).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        } else if (r.queued) {
          // the loosen delay (1.15): queued, and the card with Cancel goes to the Telegram owner chat
          console.log(`owner change ${r.change} confirmed (signed with the anchored owner key) and QUEUED: the loosen delay (${formatDelay(r.queued.delay)}) applies, so it is in force ${r.queued.eta ? `at ${whenText(r.queued.eta)}` : 'once a ledger entry dates it'}${r.queued.after ? `, and not while ${r.queued.after} waits` : ''}. Until then the settings before it stay in force; restart your MCP client, and a running server applies it at that time. To cancel it: leeway-mcp owner-state cancel ${r.change}`);
          await Promise.race([notifyLoosening(r.queued).catch(() => {}), new Promise((ok) => setTimeout(ok, 5000).unref?.())]);
        } else console.log(`owner change ${r.change} confirmed (signed with the anchored owner key). Restart your MCP client so the server applies it.`);
      } else if (argv[1] === 'changes') {
        const ev = evaluateOwnerState();
        let tr = null;
        try { tr = ownerTrust({ records: ev.records }); } catch { /* shown as unknown */ }
        console.log(`owner state ${ev.file}\n  ${ev.anchoredNow ? 'not anchored yet (the server anchors it at its first start)' : `anchored ${String(ev.anchor?.at ?? '').slice(0, 16).replace('T', ' ')} UTC${ev.anchor?.onUsedLedger ? ' (on a ledger that already had entries)' : ''}`}\n  in force: ${describeOwnerState(probationEffective(tr, ev))}`);
        console.log(`  owner: ${tr ? tr.text : 'unknown (the owner trust cannot be read)'}`);
        for (const w of ev.warnings) console.log(`  WARNING: ${w}`);
        for (const x of ev.history.slice(1)) console.log(`  ${String(x.at).slice(0, 16).replace('T', ' ')} UTC ${x.how}${x.change ? ` (${x.change})` : ''}`);
        { const ol = olderRunsLine(ev.olderRecord); if (ol) console.log(`  OLDER VERSION: ${printableText(ol)}. ${ev.olderRecord.keyed ? 'Confirming a change does not clear them: `leeway-mcp owner-state acknowledge-older`' : ev.olderRecord.optOut ? 'A later change this version records clears them (nothing is owner-protected)' : 'A change you confirm in the Telegram owner chat clears the ranges that ended before the start that held it: review them first'}.`); }
        for (const h of allHeld(ev)) console.log(`  HELD ${heldLine(h)}`);
        for (const p of waitingLoosenings(ev)) console.log(`  PENDING ${printableText(pendingLine(p))}`);
        for (const w of identityWaits(ev)) console.log(`  WAITING ${printableText(identityWaitLine(w))}`);
        if (ev.identityHeld) console.log(`  IDENTITY NOT IN FORCE: owner change ${ev.identityHeld.change ?? '?'} (${ev.identityHeld.items.join('; ')}) was recorded without its loosen delay wait: the owner key${ev.identityHeld.owner?.mode === 'key' ? ` ${ownerKeyFingerprint(ev.identityHeld.owner.key).slice(0, 23)}…` : ''} and Telegram owner chat before it stay in force`);
        if (!allHeld(ev).length) console.log('  nothing is held: the settings this command sees match the anchored ones (the server compares its own settings at start)');
      } else if (argv[1] === 'show') {
        for (const h of ownerEval ? allHeld(ownerEval) : []) console.log(`HELD: ${heldLine(h)}`);
        if (ownerEval) { try { const tr = ownerTrust({ records: ownerEval.records }); if (tr.key || tr.selfDeclared) console.log(`owner: ${tr.text}`); } catch { /* not shown */ } }
        console.log(ownerKeyConfigured() ? `owner key ${ownerPublicKeyB64()} (${ownerKeySource()})
  fingerprint ${ownerKeyFingerprint(ownerPublicKeyB64())} (SHA-256 of the public key)` : unkeyedOwnerActions()
          ? `${NO_OWNER_KEY_WARNING} (${UNKEYED_ENV}=${UNKEYED_VALUE} is set). Run \`leeway-mcp owner-key init\` in your own terminal.`
          : `${NO_OWNER_KEY_WARNING} by editing Leeway's settings and files. Approve, grant and session start are refused without one: ${OWNER_KEY_HINT}.`);
      } else throw new Error('usage: leeway-mcp owner-key init [--rotate --out <new key file>] | show | changes | confirm <change id> [--key-file <file>]');
    } catch (e) { failCli(e.message); }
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
    } catch (e) { failCli(e.message); }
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
      else if (v.ok) console.log(`ledger OK: ${v.entries} entries, hash chain intact, head ${v.head} (entry ${v.entries}), ${v.head_marker_behind > 0 ? `but ${v.warning}` : v.head_marker ? 'head marker matches' : 'no head marker yet (ledger.head.json is written with the next ledger entry)'}${v.segments ? `, ${v.segments} sealed segment${v.segments === 1 ? '' : 's'} (each matches its checksum)` : ''}\n  ${v.file}`);
      else if (!v.chain_ok) console.error(`LEDGER FAILS VERIFICATION at entry ${v.firstBadSeq}: ${v.error}\n  ${v.file}\n  restore it from a backup; never edit it by hand`);
      else console.error(`LEDGER WENT BACKWARDS: ${v.rewind.detail}\n  ${v.file}\n  the chain of the ${v.entries} entries present verifies (head ${v.head}), but entries are missing or replaced.\n  ${v.rewind.fix ?? 'Restore the newest ledger.jsonl and ledger.head.json from a backup, or run `leeway-mcp ledger acknowledge-rewind` in a terminal'}\n  A truncated tail whose head marker was rewritten too is only detectable against a copy of the head kept elsewhere: compare with the head line you exported (docs/LEDGER_EXPORT.md)`);
      if (!v.ok) process.exitCode = 1;
      break;
    }
    if (argv[1] === 'rotate') {
      // seal the active ledger file into the next segment now (docs/LEDGER-SCALE.md); the chain, the head marker and every
      // check stay as they were. No owner key needed: a rotation adds an entry that changes no state
      try {
        const r = rotateLedger({ by: 'cli' });
        if (argv.includes('--json')) console.log(JSON.stringify(r ? { rotated: true, entry: r.seq, segment: r.segment } : { rotated: false }, null, 2));
        else if (!r) console.log('Nothing to rotate: the active ledger file holds no entry since the last rotation.');
        else console.log(`Ledger rotated: entries ${r.segment.firstSeq} to ${r.segment.lastSeq} sealed in ${r.segment.name} (${r.segment.bytes} bytes, sha256 ${r.segment.sha256}); entry ${r.seq} records it.`);
      } catch (e) { console.error(e.message); process.exit(1); }
      break;
    }
    if (argv[1] === 'join') {
      // the rotated ledger as one file (for a version before rotation existed; docs/LEDGER-SCALE.md); the ledger is unchanged
      try {
        const out = opt('out');
        if (!out) throw new Error('usage: leeway-mcp ledger join --out <file> [--force] [--json]');
        const r = joinLedger(out, { force: argv.includes('--force') });
        if (argv.includes('--json')) console.log(JSON.stringify(r, null, 2));
        else console.log(`Wrote ${r.file}: ${r.entries} entries (${r.bytes} bytes) from ${r.segments} sealed segment${r.segments === 1 ? '' : 's'} and the active file, verified.\n  To use it with an older leeway-mcp: stop the server, put it in place of ledger.jsonl, and move the ledger.segments folder away.`);
      } catch (e) { console.error(e.message); process.exit(1); }
      break;
    }
    if (argv[1] === 'anchor') {
      // ledger head anchor (anchor.js): a dry run unless --record, --tx or --send says otherwise; --send goes through the
      // executor's normal policy and approval path from the agent wallet (testnet by default, a mainnet needs --mainnet)
      const usage = 'usage: leeway-mcp ledger anchor [--seq N] [--chain base-sepolia] [--to 0x..] [--json] | --record | --tx <hash> | --send [--mainnet] [--approval <id>]';
      try {
        const AN = await import('./anchor.js');
        const modes = ['--record', '--send', '--tx'].filter((m) => argv.includes(m));
        if (modes.length > 1) throw new Error(`${modes.join(' and ')}: give one\n${usage}`);
        const mode = argv.includes('--send') ? 'send' : argv.includes('--record') ? 'record' : argv.includes('--tx') ? 'external' : 'dry-run';
        const seqArg = opt('seq');
        if (seqArg != null && !/^\d+$/.test(seqArg)) throw new Error(`--seq must be a ledger entry number\n${usage}`);
        const o = { mode, seq: seqArg == null ? null : Number(seqArg), chain: opt('chain', AN.ANCHOR_DEFAULT_CHAIN), to: opt('to', AN.ANCHOR_SINK), mainnet: argv.includes('--mainnet'), txHash: opt('tx') ?? null, approvalId: opt('approval') };
        if (mode === 'send') {
          const { contextFor } = await import('./tools.js');
          const { executeTx } = await import('./execute.js');
          const c = contextFor(stdioAgent());
          o.send = (args) => executeTx(c, args);
        }
        const r = await AN.runAnchor(o);
        if (argv.includes('--json')) console.log(terminalJson(r.mode === 'dry-run' ? { mode: r.mode, ...r.plan } : r));
        else if (r.mode === 'dry-run') printOut(r.text);
        else if (r.mode === 'pending_approval') printOut(`The anchor transaction waits for the owner (approval ${r.approval_id}): ${r.reasons.join('; ')}\n  ${r.next}`);
        else if (r.mode === 'not_sent') { printErr(`Not sent (${r.status}): ${r.reason ?? 'see the policy decision'}. Nothing was recorded.`); process.exitCode = 1; }
        else printOut(`Anchored entry ${r.plan.anchor.seq} (head ${r.plan.anchor.head}) on ${r.plan.chain}: ledger entry ${r.entry} (ledger_anchor, ${r.mode})${r.tx_hash ? `\n  tx ${r.tx_hash}${r.explorer_url ? `\n  explorer: ${r.explorer_url}` : ''}` : '\n  no transaction: publish the calldata yourself and record it with --tx <hash>, or use --send'}`);
      } catch (e) { failCli(e.message, printErr); }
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
        bookLapsedReservations(); // a lapsed Gateway hold is in the export as the spend the limits count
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
        const manifest = manifestOut ? X.signManifest(X.buildManifest(r.export, r.data, { format, file: out ?? null, owner: ((t) => (t && t.label !== 'none' ? { label: t.label, ...(t.via && { via: t.via }), probation: Boolean(t.probation) } : null))(ownerTrustNow()) }), signer, role ?? 'issuer') : null;
        // with --out the export is written first (a manifest never describes a file that is not there); to stdout, the
        // manifest is written first, so a refused --manifest path stops the command before anything is printed
        const writeManifest = () => {
          const m = X.writeExportFile(manifestOut, JSON.stringify(manifest, null, 2) + '\n', { force: argv.includes('--force') });
          console.error(`wrote ${m}: SHA-256 ${manifest.payload.export.sha256}, ${manifest.signature ? `signed with the ${role} key ${manifest.payload.signer.fingerprint}` : 'UNSIGNED'}`);
          // the reason and the auditor's command match the manifest actually written (DX walkthrough 1.10: the hint named
          // --key for an unsigned manifest, and following it gave INVALID)
          if (!manifest.signature && signMode !== 'none') console.error(`the manifest is UNSIGNED: ${ownerKeyConfigured() ? 'there is no Verified issuer key, and this is not a terminal that can ask for your owner passphrase' : 'there is no Verified issuer key and no owner key'}. For a signed one, run the export yourself in a terminal (--sign owner), or create an issuer key (\`leeway-mcp verified issuer init\`)`);
          if (manifest.signature) console.error(`an auditor checks it with: leeway-mcp ledger verify-export ${out ?? '<file>'} --manifest ${m} --key ${manifest.payload.signer.fingerprint} [--ledger <a copy of ledger.jsonl>] (the key: the ${role} key fingerprint, which they get from you, not from this file)`);
          else console.error(`an unsigned manifest shows the file hash and the ledger head, not who made it: an auditor checks it against a copy of the ledger with leeway-mcp ledger verify-export ${out ?? '<file>'} --manifest ${m} --ledger <a copy of ledger.jsonl> --allow-unpinned`);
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
      } catch (e) { failCli(e.message); }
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
      } catch (e) { failCli(e.message); }
      break;
    }
    // owner-only recovery after the ledger went backwards: needs a terminal, and the owner passphrase when an owner key is set
    try {
      if (argv[1] !== 'acknowledge-rewind') throw new Error('usage: leeway-mcp ledger acknowledge-rewind | verify [--json] | rotate [--json] | join --out <file> [--force] [--json] | anchor [--seq N] [--record | --tx <hash> | --send] | export --format csv|json|ndjson|pdf [--since|--from] [--until|--to] [--agent <id>] [--spends] [--out <file> [--force]] [--manifest <file>] [--sign auto|owner|issuer|none] [--allow-rewound] [--allow-broken] | verify-export <file> [--manifest <file>] [--key K] [--keys F] [--ledger F] [--allow-unpinned]');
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
    } catch (e) { failCli(e.message); }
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
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'mandates':
  case 'mandate': {
    // Portable owner-signed mandates (mandates.js, preview): issue is owner-only (owner key, passphrase from a terminal);
    // list, show and verify only read; revoke only takes authority away. The agent's MCP tool list_mandates only reads.
    const sub = cmd === 'mandates' ? 'list' : argv[1] || 'list';
    const when = (iso) => (iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '?');
    const money = (n) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
    const line = (m) => m.status === 'malformed' ? `${m.id}  malformed` : `${m.id}  ${m.status.padEnd(14)} ${money(m.period.remaining_usd)} of ${money(m.budget.amount)} left ${m.budget.period === 'total' ? 'in total' : m.budget.period === 'day' ? 'today (UTC)' : `this ${m.budget.period}`} · ${m.rails.join(',')} on ${m.chains.join(',')} · ${m.payees.length} payee(s) · until ${when(m.expires_at)}${m.note ? `\n    ${m.note}` : ''}`;
    try {
      if (sub === 'verify') {
        const file = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
        if (!file) throw new Error(`usage: leeway-mcp ${MANDATE_VERIFY_USAGE}`);
        const M = await import('./mandates.js');
        const v = await M.verifyMandateFile(fs.readFileSync(file, 'utf8'), { key: opt('key') ?? null, ledger: opt('ledger') ? fs.readFileSync(opt('ledger'), 'utf8') : null });
        if (argv.includes('--json')) console.log(terminalJson({ ...v, key_pinned: Boolean(opt('key')) }));
        else {
          printOut(`${v.verdict.toUpperCase()}: ${file}${v.payload?.id ? ` (mandate ${v.payload.id})` : ''}`);
          if (v.summary) printOut(`  ${v.summary}`);
          if (v.digest) printOut(`  digest ${v.digest}`);
          for (const c of v.checks) printOut(`  ${c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : c.status === 'skip' ? '-' : '!'} ${c.id.padEnd(12)} ${c.detail}`);
          if (!opt('key')) printOut('  the signer was not compared with a key you trust: add --key <owner public key or fingerprint> (published by the owner)');
        }
        // a valid signature by a key nobody pinned proves only that someone signed: without --key the check fails unless
        // --allow-unpinned says the caller compares the fingerprint some other way
        const pinned = Boolean(opt('key')), allowUnpinned = argv.includes('--allow-unpinned');
        if (v.ok && !pinned && !argv.includes('--json')) printOut(allowUnpinned ? '  --allow-unpinned: exit 0 although the signer was not compared with a key you trust' : '  exit 1: a valid signature by an unpinned key; add --key, or --allow-unpinned if you compare the fingerprint yourself');
        process.exitCode = v.ok && (pinned || allowUnpinned) ? 0 : 1;
        break;
      }
      const M = await import('./mandates.js');
      if (sub === 'list') {
        const items = M.listMandates();
        if (argv.includes('--json')) console.log(terminalJson({ enabled: M.mandatesPreview(), mandates: items }));
        else {
          if (!M.mandatesPreview()) printOut(`note: ${M.MANDATES_OFF_NOTE}`);
          if (!items.length) printOut('No mandates.');
          for (const m of items) {
            printOut(line(m));
            // this terminal computes the status with its own LEEWAY_* values; the server published what it runs
            if (m.status === 'active' && m.mandate_policy) {
              const vs = M.policyVsServer(m.mandate_policy, m.mode === 'multi-agent' ? m.agent : null);
              if (vs.state === 'differs') printOut(`    ! the MCP server runs another policy (published ${vs.published.at ? `${vs.published.at.slice(0, 16).replace('T', ' ')} UTC` : 'at start'}): there this mandate is policy_changed and covers nothing`);
              else if (vs.state === 'unknown') printOut('    ? the MCP server has not published the policy it runs (it does at start with LEEWAY_MANDATES=preview): "active" is what this terminal computes');
            }
          }
        }
      } else if (sub === 'show') {
        if (!argv[2] || argv[2].startsWith('--')) throw new Error('usage: leeway-mcp mandate show <id> [--json]');
        const m = M.getMandate(argv[2]);
        if (!m) throw new Error(`no mandate with id ${argv[2]}`);
        if (argv.includes('--json')) console.log(terminalJson(m));
        else {
          const { summarizeMandate } = await import('./mandate-core.js');
          printOut(`${m.id}  ${m.status}${m.note ? ` (${m.note})` : ''}`);
          if (m.status !== 'malformed') {
            printOut(`  ${summarizeMandate(m.mandate.payload)}`);
            printOut(`  digest:   ${m.digest}${m.registered_seq ? ` (ledger entry ${m.registered_seq})` : ''}`);
            printOut(`  period:   ${when(m.period.start)} to ${when(m.period.end)}: ${money(m.period.spent_usd)} spent, ${money(m.period.remaining_usd)} left`);
            printOut(`  payments: ${m.payments} (${money(m.spent_total_usd)} in total)`);
            if (m.purpose) printOut(`  purpose:  ${m.purpose}`);
            printOut('  never waived: deny lists, the hard cap, velocity limits, counterparty budgets, unknown reputation, simulation holds, look-alikes, the policy file');
          }
        }
      } else if (sub === 'revoke') {
        if (!argv[2] || argv[2].startsWith('--')) throw new Error('usage: leeway-mcp mandate revoke <id>');
        const r = M.revokeMandate(argv[2], 'cli');
        printOut(`${r.id} revoked: ledger entry ${r.revoked_seq} (mandate_revoked). It covers nothing from now on, in this and every other process.`);
      } else if (sub === 'issue') {
        ownerGate('mandate issue');
        const terms = { agent: opt('agent') ?? null, amount: opt('budget'), asset: opt('asset', 'USD'), period: opt('period'), maxPerPayment: opt('per-payment'), payees: opts('payee'), rails: opts('rail'), chains: opts('chain').length ? opts('chain') : ['base-sepolia'], expires: opt('expires', '7d'), purpose: opt('purpose') ?? null };
        const out = opt('out');
        if (out && fs.existsSync(out) && !argv.includes('--force')) throw new Error(`${out} exists: add --force to replace it`);
        // the owner sees exactly what will be signed before typing the passphrase
        const preview = await M.buildMandate(terms);
        const { summarizeMandate } = await import('./mandate-core.js');
        printOut(`About to sign (mandate for ${preview.payload.agent.agent_id}, valid until ${preview.payload.expires_at}):\n  ${summarizeMandate(preview.payload)}`);
        for (const n of preview.notes) printOut(`  note: ${n}`);
        const signer = unlockOwnerKey(await promptPassphrase('Owner passphrase (signs this mandate): '));
        // sign exactly what was shown: the same id, nonce and times, refused if anything changed in between
        const r = await M.issueMandate({ signer, ...terms, expect: preview.payload });
        printOut(`Issued ${r.envelope.payload.id}: ${r.file}`);
        printOut(`  digest ${r.digest}`);
        printOut(`  recorded in the ledger: entry ${r.ledgerEntry} (mandate_issued, with the signed document)`);
        if (out) { fs.writeFileSync(out, JSON.stringify(r.envelope, null, 2) + '\n', { mode: 0o644 }); printOut(`  the signed mandate: ${out}`); }
        printOut(`  verify: npx leeway-mcp mandate verify ${out ?? '<file>'} --key ${r.envelope.payload.issuer.fingerprint.replace(/:/g, '')}`);
        printOut('  the agent sees it with the list_mandates tool (read-only: it can never create or widen one)');
      } else throw new Error(`usage: leeway-mcp ${MANDATE_USAGE} | ${MANDATE_VERIFY_USAGE}`);
    } catch (e) { failCli(e.message, printErr); }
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
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'passport': {
    // Agent Passport (passport.js, docs/PASSPORT.md): issue is owner-only (owner key, passphrase from a terminal, like
    // `verified issue`); show and verify only read. A passport says what the owner configured and signed, nothing more.
    const sub = argv[1] || 'show';
    const P = await import('./passport.js');
    const C = P.core;
    const mark = (st) => ({ pass: '✓', fail: '✗', warn: '!', skip: '·' }[st] ?? '·');
    const printChecks = (r) => { for (const c of r.checks) console.log(`  ${mark(c.status)} ${c.id.padEnd(13)} ${printable(c.detail)}`); };
    const printCard = (p) => { for (const x of [...C.setupRows(p), ...C.limitRows(p.limits)]) console.log(`  ${x.label.padEnd(22)} ${printable(x.value)}`); };
    const printHonesty = () => {
      console.log('  What this proves:'); for (const l of C.PROVEN) console.log(`    + ${l}`);
      console.log('  What it does not prove:'); for (const l of C.NOT_PROVEN) console.log(`    - ${l}`);
    };
    const result = (r) => {
      console.log(printable(C.verdictLine(r)));
      if (r.fingerprint) console.log(`  owner key ${r.fingerprint}`);
      printChecks(r);
      if (r.payload) printCard(r.payload);
      printHonesty();
    };
    try {
      if (sub === 'issue') {
        const days = P.parseDays(opt('days', String(C.DEFAULT_DAYS)));
        if (!ownerKeyConfigured()) throw new Error('an Agent Passport needs an owner key: run `leeway-mcp owner-key init` first (the passport is signed with it)');
        const label = argv.includes('--label') ? opt('label', '') : null;
        // the owner sees what will be signed before typing the passphrase
        const built = await P.buildPassport({ agent: opt('agent'), days, label });
        const p = built.payload;
        console.log(`About to sign an Agent Passport for ${p.agent.label ?? p.agent.id}, valid ${days} day${days === 1 ? '' : 's'} (until ${p.expires_at}):`);
        printCard(p);
        for (const n of built.notes) console.log(`  note: ${printable(n)}`);
        console.log('  It shows anyone you give it to what you configured, signed with your owner key. It does not prove that the');
        console.log('  limits hold against an agent that runs as your OS user (docs/AGENT_PROOF.md).');
        const signer = unlockOwnerKey(await promptPassphrase('Owner passphrase (signs this passport): '));
        const r = await P.issuePassport({ signer, built, out: opt('out') ?? null });
        console.log(`Issued ${r.envelope.passport.id}: ${r.file}${r.out ? ` (and ${r.out})` : ''}`);
        console.log(`  recorded in the ledger: entry ${r.ledgerEntry} (passport_issued)`);
        console.log(`  owner key fingerprint ${ownerKeyFingerprint(r.envelope.passport.owner.public_key)} (give it to whoever checks the passport, out of band)`);
        console.log(`  link (QR in the Mini App, verifies in any browser): ${r.link}`);
        console.log(`  verify: npx leeway-mcp passport verify ${r.file} --key ${ownerKeyFingerprint(r.envelope.passport.owner.public_key).replace(/:/g, '')}`);
      } else if (sub === 'show') {
        const s = await P.showPassport({ agent: opt('agent') });
        if (argv.includes('--json')) console.log(JSON.stringify(s.present ? { verdict: s.verdict, checks: s.checks, passport: s.payload, token: s.token, link: s.link, file: s.file } : s, null, 2));
        else if (!s.present) console.log(s.note);
        else if (argv.includes('--link')) console.log(s.link ?? '');
        else { result(s); if (s.link) console.log(`  link: ${s.link}`); }
        process.exitCode = s.present && s.verdict !== 'valid' ? 1 : 0;
      } else if (sub === 'verify') {
        const what = argv[2];
        if (!what || what.startsWith('--')) throw new Error('usage: leeway-mcp passport verify <file|link|token> [--key <fingerprint>] [--local] [--json]');
        let input = what;
        if (!what.startsWith(C.TOKEN_PREFIX) && !/^https?:/i.test(what)) {
          try { if (fs.statSync(what).size > 64 * 1024) throw new Error(`${what} is too large to be a passport`); input = fs.readFileSync(what, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
        const r = await P.verifyInput(input, { key: opt('key') ?? null, local: argv.includes('--local') });
        if (argv.includes('--json')) console.log(JSON.stringify({ verdict: r.verdict, ok: r.ok, fingerprint: r.fingerprint, checks: r.checks, passport: r.payload, proven: r.proven, not_proven: r.not_proven }, null, 2));
        else { result(r); if (!opt('key') && r.payload) console.log('  no --key given: compare the fingerprint above with one the owner gave you directly'); }
        process.exitCode = r.verdict === 'valid' ? 0 : 1;
      } else throw new Error('usage: leeway-mcp passport issue [--days 7] [--label <text>] [--agent <id>] [--out <file>] | show [--agent <id>] [--json] [--link] | verify <file|link|token> [--key <fingerprint>] [--local] [--json]');
    } catch (e) { console.error(printable(e.message)); process.exit(1); }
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
    } catch (e) { failCli(e.message); }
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
    } catch (e) { failCli(e.message); }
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
        // 1.9.0 probation: an owner key nobody confirmed signs no roster; said before anything is shown or asked
        { const why = probationRosterSignProblem(argv.includes('--rebind') ? 'team sign --rebind' : 'team sign'); if (why) throw new Error(why); }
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
        // 1.9.0 probation: turning the veto off is a loosening a key on probation cannot make; said before the passphrase
        if (v === 'off') { const why = probationVetoOffProblem(); if (why) throw new Error(why); }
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
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'setup': {
    // the owner-first setup (1.9.0, setup.js): the owner key, its pin written into the MCP client configs, then doctor
    const { setupMain } = await import('./setup.js');
    process.exitCode = await setupMain();
    break;
  }
  case 'init': {
    // `init --template <name>`: the config file from an agent template (agenttemplates.js), shown as a diff first
    if (argv.includes('--template')) {
      const i = argv.indexOf('--template');
      const name = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
      if (!name) { console.error('usage: leeway-mcp init --template <name> [--dry-run] [--yes]   (the templates: leeway-mcp template list)'); process.exitCode = 2; break; }
      process.exitCode = await runTemplateCli(['apply', name, ...argv.slice(1).filter((a, j) => j !== i - 1 && j !== i)], { init: true });
      break;
    }
    const { wizardMain } = await import('./init.js');
    process.exitCode = await wizardMain();
    break;
  }
  case 'template': {
    // agent templates (agenttemplates.js): list, show, apply to config.env (docs/TEMPLATES.md)
    process.exitCode = await runTemplateCli(argv.slice(1));
    break;
  }
  case 'allowances': {
    // allowance watchdog (allowancewatch.js): open ERC-20 and Permit2 allowances of the agent wallet (or --address), read
    // from the chain, with a risk per row and the exact revoke; read-only, signs and writes nothing (docs/ALLOWANCES.md)
    process.exitCode = await (await import('./allowancescli.js')).runAllowances(argv);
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
    } catch (e) { failCli(e.message); }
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
    } catch (e) { failCli(e.message); }
    break;
  }
  case 'console': {
    // the Owner Console (preview, ownerconsole/): pairing and revoking are owner-only, from a terminal. Pairing needs the owner
    // passphrase (it signs the device); revoking does not (it only takes power away). docs/OWNER_CONSOLE.md
    const sub = argv[1];
    try {
      if (!consolePreview()) throw new Error(`the Owner Console is a preview and off: set LEEWAY_CONSOLE=preview in the environment of this command and of the server${consoleSettingError() ? ` (${consoleSettingError()})` : ''}`);
      const link = await import('./ownerconsole/link.js');
      if (sub === 'list') {
        const all = listDevices();
        if (!all.length) { console.log('No console devices. Pair one with `leeway-mcp console pair` (your own terminal).'); break; }
        for (const d of all) console.log(`${d.dev}  ${printable(d.label)}  paired ${String(d.createdAt ?? '?').slice(0, 16).replace('T', ' ')} UTC  ${d.approve.mode === 'full' ? `approves${d.approve.maxUsd != null ? ` up to $${d.approve.maxUsd}` : ''}` : 'deny-only'}  ${d.problem ? `CANNOT ACT: ${printable(d.problem)}` : 'active'}${d.pairing === 3 ? '' : '  (paired one-way, before pairing v3: pair it again)'}${d.pinFails ? `  (${d.pinFails} wrong PIN${d.pinFails > 1 ? 's' : ''} in a row)` : ''}`);
        break;
      }
      if (sub === 'status') {
        const r = relaySetting(), a = approveSetting();
        console.log(`Owner Console (preview): relay ${r.error ? `NOT SET (${r.error})` : r.url}; approvals from the phone: as each device was paired (\`console list\`; a new pairing is deny-only unless \`--approve full\`), within this environment's ${a.mode}${a.maxUsd != null ? `, at most $${a.maxUsd}` : ''}${a.errors.length ? ` (${a.errors.join('; ')})` : ''}; owner key ${ownerKeyConfigured() ? 'on' : 'MISSING (pairing and approvals refused)'}; ${listDevices().filter((x) => !x.problem).length} active device(s). The link runs inside \`leeway-mcp\` (stdio) and \`leeway-mcp http\` (it starts by itself once a device is paired, no restart), or in the foreground with \`leeway-mcp console run\`.`);
        const { linkActivityLine } = await import('./ownerconsole/status.js');
        console.log(printable(linkActivityLine() ?? 'link: no Leeway process has run the link on this console folder yet'));
        break;
      }
      if (sub === 'revoke') {
        const ref = String(argv[2] ?? '').trim();
        if (!ref) throw new Error('usage: leeway-mcp console revoke <device id (or its first 6+ characters) or label>');
        const all = storedDevices().map((x) => x.record).filter(Boolean);
        let hit = all.filter((r) => r.dev === ref);
        if (!hit.length && ref.length >= 6) hit = all.filter((r) => String(r.dev).startsWith(ref));
        if (!hit.length) hit = all.filter((r) => r.label === ref);
        if (!hit.length && /^[A-Za-z0-9_-]{22}$/.test(ref)) hit = [{ dev: ref, label: '' }]; // known only to the ledger
        if (!hit.length) throw new Error(`no console device matches ${ref}`);
        if (hit.length > 1) throw new Error(`${hit.length} devices match ${ref}: use more of the id (\`leeway-mcp console list\`)`);
        const { revokeDevice } = await import('./ownerconsole/core.js');
        const r = revokeDevice(hit[0].dev, opt('reason', 'revoked by the owner'));
        const dropped = r.mbox && r.tok ? await link.dropMailbox(r.mbox, r.tok) : false;
        console.log(`Console device ${hit[0].dev}${hit[0].label ? ` (${printable(hit[0].label)})` : ''} revoked (ledger entry ${r.seq}): it approves, denies and stops nothing from now on, and approvals it gave that were not used yet are void.${dropped ? ' The relay dropped its mailbox.' : ' The relay could not be told (Leeway refuses that device anyway).'}`);
        break;
      }
      if (sub === 'run') {
        const r = relaySetting();
        if (r.error) throw new Error(r.error);
        // as the server's link: also a device that can only stop now (the ledger fails verification, red team RT-C7)
        if (!listDevices().some((x) => !x.problem || x.canStop)) throw new Error('no console device can act: pair one with `leeway-mcp console pair`');
        log(`owner console (preview): link to ${r.url} (outbound only). Ctrl-C to end.`);
        const ac = new AbortController();
        process.on('SIGINT', () => ac.abort());
        const { linkRecorder } = await import('./ownerconsole/status.js');
        const { consoleAnnouncers } = await import('./ownerconsole/announce.js');
        // the link's waits are unref'd timers (so the MCP server can exit); in this foreground command nothing else holds the
        // event loop, and the process would end at the first wait between polls. Keep it alive until the link ends (Ctrl-C)
        const keep = setInterval(() => {}, 1 << 30);
        try {
          await link.runLink({ relay: r, log: (l) => log(l), signal: ac.signal, fetchImpl: linkRecorder({ relayUrl: r.url }).fetch, ...consoleAnnouncers(notifyOwner) });
        } finally { clearInterval(keep); }
        break;
      }
      if (sub === 'pair') {
        if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('console pair is run from a terminal only (stdin is not a TTY): run this command yourself in a terminal');
        // the approve rule is signed into the device's enrollment (red team RT-C1). A new pairing is deny-only (the phone views,
        // denies and stops) unless the owner passes --approve full, optionally with --max-usd. The environment can tighten it
        // later, never loosen it; loosening means pairing again. Shown now and again before the passphrase that signs it
        const { pairingQr, afterPairing, pairingRule, ruleText } = await import('./ownerconsole/pairui.js');
        const envRule = approveSetting();
        const rule = pairingRule({ approve: opt('approve', null), maxUsd: opt('max-usd', null), envRule });
        console.error(`This pairing: ${ruleText(rule, envRule)}`);
        const o = await link.openPairing({ label: opt('label', null) });
        const qr = argv.includes('--no-qr') ? '' : pairingQr(o);
        if (qr) console.error(qr);
        const how = o.link ? `${qr ? 'Scan the QR code with your phone camera, or open' : 'Open'} this link on your phone:\n\n  ${o.link}\n\nor, in the Leeway Mini App, open the Owner Console and paste` : `In the Leeway Mini App on your phone, open the Owner Console and ${qr ? 'scan the QR code, or paste' : 'paste'}`;
        console.error(`Pair your phone with this machine (key ${o.machine.fingerprint}). ${how} this pairing string:\n\n  ${o.pairing}\n\nIt works once, until ${new Date(o.exp).toISOString().slice(11, 16)} UTC. Waiting for the phone...`);
        const hello = await link.awaitHello({ onCommit: () => console.error('\nA phone started the pairing; waiting for it to finish...') });
        console.error(`\nA phone answered: "${printable(hello.phoneLabel)}", device ${hello.dev}, key ${hello.fingerprint}.`);
        const code = await promptPassphrase('Type the code your phone shows (XXXXX-XXXXX; it is not echoed): ');
        // pairing exchange v3 (hands-on review F1): the other direction. The phone goes live, and sends its PIN key, only
        // after the owner typed this code into it: a phone that opened someone else's pairing link never gets it
        const code2 = link.confirmCode(hello, code);
        console.error(`\nThe phone's code matches. Now type this code into your phone:\n\n    ${code2}\n\nThe phone shows this machine as key ${hello.machineFingerprint}. Waiting for the phone to confirm...`);
        await link.awaitConfirm(hello);
        console.error('The phone confirmed this terminal\'s code.');
        console.error(`This device: ${ruleText(rule, envRule)} Your passphrase signs this rule: changing the environment later can only make it stricter; to loosen it, pair again.`);
        const signer = unlockOwnerKey(await promptPassphrase('Owner passphrase (signs this device and its rule): '));
        const rec = await link.completePairing(hello, { signer, approve: rule });
        console.log(`Paired: console device ${rec.dev} (${printable(rec.label)}). It can ${rule.mode === 'full' ? 'approve (with its PIN) and deny' : 'deny (not approve: deny-only)'} held requests and stop spending; it can never resume, grant, open a session or change a limit. Revoke it with \`leeway-mcp console revoke ${rec.dev.slice(0, 8)}\`.`);
        console.log(printable(await afterPairing({ pairedAt: Date.parse(rec.createdAt) })));
        break;
      }
      throw new Error(`usage: leeway-mcp ${CONSOLE_USAGE.replace(/ \| console /g, ' | leeway-mcp console ')}`);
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
    // one command: its usage lines, then what it does, its options, its exit codes and its page (clihelp.js; P4-4)
    if (!helpFor) console.log(START_HERE.join('\n'));
    if (helpFor === 'session' || helpFor === 'sessions') { console.log((await import('./clihelp.js')).helpBlock('session', sessionUsage())); break; }
    // a preview command's own usage lines, also while its setting is off (hands-on review 1.11, N3: `console --help`
    // printed the whole list); the list below then names it in one line
    { const one = helpFor && (usageFor(helpFor) ?? ({ console: CONSOLE_USAGE, passkey: PASSKEY_USAGE }[helpFor]?.split(' | ').map((a) => `usage: leeway-mcp ${a}`).join('\n') ?? null));
      if (one) { console.log((await import('./clihelp.js')).helpBlock(helpFor, one) ?? `${one}\ndocs: https://github.com/Leeway-mcp/Leeway-mcp/tree/main/docs`); break; } }
    console.log(['usage: leeway-mcp [command] [options]', '  leeway-mcp                 (no command: the MCP server over stdio)', ...USAGE_LINES.map((a) => `  leeway-mcp ${a}`),
      ...(consolePreview() ? [] : ['  leeway-mcp console pair | list | revoke | status | run   (preview, LEEWAY_CONSOLE=preview: the Owner Console; console --help)']),
      ...(passkeyPreview() ? [] : ['  leeway-mcp passkey add | list | revoke   (preview, LEEWAY_PASSKEY=preview: passkey approvals; passkey --help)']),
      '  leeway-mcp firewall ...    the same command as proxy (the Leeway Firewall)',
      'leeway-mcp <command> --help shows what one command does, its options and its exit codes.', 'exit codes: 0 done · 1 failed or refused · 2 a usage error · some commands add their own (docs/EXIT_CODES.md)'].join('\n'));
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
    startTelegramPolling(); startResumeNotifier();
    startBreakerAlerts(); // the circuit breaker's owner message (docs/BREAKER.md); nothing when LEEWAY_BREAKER is off
    for (const l of noOwnerKeyLines()) console.error(`[leeway-firewall] ${l}`);
    ownerStateStartup((l) => console.error(`[leeway-firewall] ${l}`));
    break;
  }
  case 'signer-rpc': {
    // the key holder behind the firewall (signer-rpc.js, docs/SIDECAR.md): signs only what the firewall forwards to it
    const { signerRpcSettings, startSignerRpc, signerRpcHealth } = await import('./signer-rpc.js');
    const s = signerRpcSettings(process.env, { upstream: opt('upstream'), host: opt('host'), port: opt('port'), chain: opt('chain') });
    if (argv.includes('--health')) { process.exitCode = s.port == null ? 1 : await signerRpcHealth(s); break; }
    if (s.errors.length) { console.error(`[leeway-signer] refusing to start:\n  ${s.errors.join('\n  ')}`); process.exit(1); }
    let account = null;
    try { account = loadAccount(); } catch (e) { console.error(`[leeway-signer] refusing to start: the agent key cannot be loaded: ${e.message}`); process.exit(1); }
    try { await startSignerRpc(s, { account, execution, version: VERSION }); } catch (e) { console.error(`[leeway-signer] refusing to start: ${e.message}`); process.exit(1); }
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
    postArgWarning(); // re-review 1.10, R5: the x402 POST argument check is in the SDK's call path, or a warning
    await startAnchor({ log }); // the ledger head pinned in the Telegram owner chat, read before any tool call (tganchor.js)
    await server.connect(new StdioServerTransport());
    // a Gateway hold that lapsed while no Leeway process ran is booked now, so the ledger has the spend the limits count
    bookLapsedReservations();
    startTelegramPolling(); startResumeNotifier();
    startRadar();
    startDigest(); // the weekly owner digest (digest.js): only with LEEWAY_TELEGRAM_DIGEST=weekly and a Telegram owner chat
    startBreakerAlerts(); // the circuit breaker's owner message (docs/BREAKER.md); nothing when LEEWAY_BREAKER is off
    startAllowanceAlerts(); // allowance alerts (allowancealerts.js): only with LEEWAY_ALLOWANCE_ALERTS=on
    await startOwnerConsole(); // Owner Console (preview): nothing unless LEEWAY_CONSOLE=preview and a paired device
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
  log(`v${VERSION} ready over ${mode}${remote} · wallet ${remote ? 'remote (wallet_info shows it)' : a ? a.address : 'none (read-only)'} · execution ${!execution.enabled || !execution.chains.length ? `off${execution.offBy ? ' (LEEWAY_EXECUTION is on, the owner state in force keeps it off: doctor says why)' : ''}` : a || remote ? execution.chains.join(', ') : `${execution.chains.join(', ')} (no wallet yet: nothing can sign)`} · approvals ${[...enabledChannels(), ...(ownerKeyConfigured() || unkeyedOwnerActions() || teamEnabled() ? ['cli'] : [])].join(' + ') || 'none (no owner key: run leeway-mcp owner-key init)'}${decisionLinksEnabled() ? ' · decision links on' : ''}${ownerKeyConfigured() ? ' · owner key on' : ''}${otelActive() ? ` · otel → ${otelSettings(otelSourceEnv()).shown}` : ''} · ${tools}`);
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
  // the leeway-x402 hook's own token (red team 1.11 RT-9, httpguard.js): x402_authorize, its outcome and approval_status only
  const hook = hookTokenSetting({ x402Client: x402ClientOn(), multi, others: [agentToken, adminToken] });
  if (hook.error) { log(`refusing to start: ${hook.error}`); process.exit(1); }
  const hookToken = hook.token;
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

      // local dashboard: read-only, same owner token, 404 when none is set
      if (['/dashboard', '/dashboard/data', '/dashboard/radar', '/dashboard/radar/data'].includes(url.pathname)) return await serveDashboard(req, res, url, adminToken, VERSION);

      if (url.pathname === '/mcp') {
        // multi-agent mode: the bearer token decides which agent this request is (constant-time, agents.js)
        let agent = null, hookOnly = false;
        if (multi) { const r = authenticate(bearer(req)); if (r.ok) agent = r.agent; }
        else if (same(bearer(req), agentToken)) agent = singleAgent();
        else if (hookToken && same(bearer(req), hookToken)) { agent = singleAgent(); hookOnly = true; }
        if (!agent) return send(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
        // Origin and Host, even with a valid token (red team 1.11 RT-9, httpguard.js)
        const why = mcpRequestProblem(req, { bindHost: host, port: srv.address()?.port ?? port });
        if (why) logFirstRefusal(req, why);
        if (why) return send(res, 403, { jsonrpc: '2.0', error: { code: -32001, message: `Forbidden: ${why}` }, id: null });
        if (req.method !== 'POST') return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: stateless server, use POST' }, id: null });
        const payload = await body(req);
        const server = createServer({ agent, ...(hookOnly && { hook: true, tools: (agent.tools ?? []).filter((t) => HOOK_TOKEN_TOOLS.includes(t)) }) });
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
  postArgWarning(); // re-review 1.10, R5
  bookLapsedReservations(); // as in stdio mode
  startTelegramPolling(); startResumeNotifier();
  startRadar();
  startDigest(); // the weekly owner digest (digest.js): only with LEEWAY_TELEGRAM_DIGEST=weekly and a Telegram owner chat
  startBreakerAlerts(); // the circuit breaker's owner message (docs/BREAKER.md); nothing when LEEWAY_BREAKER is off
  startAllowanceAlerts(); // allowance alerts (allowancealerts.js): only with LEEWAY_ALLOWANCE_ALERTS=on
  await startOwnerConsole(); // Owner Console (preview): nothing unless LEEWAY_CONSOLE=preview and a paired device
  banner(`http://${host}:${port}/mcp`);
  ownerStateStartup(log);
  if (!adminToken) log('admin endpoint and dashboard disabled (set LEEWAY_ADMIN_TOKEN to approve over HTTP)');
  else log(`local dashboard: http://${host}:${port}/dashboard?token=<LEEWAY_ADMIN_TOKEN>`);
}
export { keyFile };
