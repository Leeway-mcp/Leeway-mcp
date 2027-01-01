// Owner console: `leeway-mcp doctor` checks the local setup, and GET /dashboard on the HTTP transport
// shows limits, spend, ledger integrity and approvals behind the owner token (LEEWAY_ADMIN_TOKEN).
// Strictly read-only: nothing here can sign, change a limit or decide an approval, and no key or
// token is ever printed or returned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as ledger from './policy.js';
import { policy, report, verifyLedger, activePolicyFile } from './policy.js';
import { describeRule } from './policyfile.js';
import { liftsClientHold } from './policy-core.js';
import { indexSetting, indexPubkey, loadIndex, STALE_MS } from './x402index.js';
import { x402PostOn, postHosts, POST_BODY_MAX_BYTES } from './x402-post.js';
import { listApprovals, approvalsFile } from './approvals.js';
import { lockHolder } from './lockfile.js';
const LOCK_ROW_MS = 10_000; // doctor shows a lock held by another live process for longer than this
import { idempotencyHealth, idempotencyDir } from './idempotency.js';
import { loadAccount, agentAddress, accountMode, execution, keyFile, keyStore, keystoreMetaFile, keystoreRefUnused, keystoreRefText, KEYSTORE_SELECT } from './wallet.js';
import { createKeystore, KEYSTORE_ENV, KEYSTORE_DOCS } from './keystore.js';
import { activeSigner, signerProblem } from './signers/index.js';
import { CHAINS, CHAIN_NAMES, rpc, RPC_OVERRIDDEN, scrubRpcUrls, X402_USDC, pinSymbol } from './data.js';
import { RPC_ENV, rpcHost, maskKeyHost } from './rpcenv.js';
import { ownerKeyConfigured, ownerKeyFile, ownerPublicKeyB64, ownerKeyFingerprint, unkeyedOwnerActions, unkeyedOptOutSet, NO_OWNER_KEY_WARNING, UNKEYED_ENV, UNKEYED_VALUE } from './owner.js';
import { resumeAdvice } from './stopadvice.js';
import { configErrors, elicitSetting, mcpAppsSetting, ledgerRotateSetting, LEDGER_ROTATE_FIX } from './config.js';
import { checkDecisionPage } from './decisions.js';
import { teamHostSetting } from './teamhttp.js';
import { shownText } from './content.js';
import { activeTools, resolveTools, PROFILES } from './profiles.js';
import { loaded as configLoaded, readConfigFile, parseConfig, unknownEnvKeys, caseVariantKeys } from './configfile.js';
import { clientEnvs, effectiveEnv, readSetting, showSetting } from './agenttemplates.js';
import { strictContractCalls, contractAllowlistText } from './contracts.js';
import { approvePinsText } from './approvalpins.js';
import { radarConfig, radarDashboardData, RULES as RADAR_RULES } from './radar.js';
import { verifyThreadsSetting } from './ledgerverify.js';
import { digestDoctor } from './digest.js';
import { breakerConfig, breakerSummary, breakerStateOf, breakerLooser, breakerStricter } from './breaker.js';
import { tradingConfigured } from './trading.js';
import { tradingStateOf, tradingStricter, lossStopOf } from './trading-core.js';
import { reduceStateConfigured, reduceStricterOf, reduceLooserOf, exitsOf as reduceExitsOf, baseOf as reduceBaseOf, formatBase as formatReduceBase } from './reduceonly.js';
// the reduce-only exit list a server on this state folder keeps in force (doctor applies no owner state): the stricter of
// the anchored list and these settings; `held` when these settings add exits or change the base
function reduceInForce() {
  let acc;
  try { acc = evaluateOwnerState().accepted ?? null; } catch { acc = null; }
  const mine = reduceStateConfigured();
  const t = acc ? reduceStricterOf(acc.limits?.reduce ?? null, mine) : mine;
  const x = reduceExitsOf(t), b = reduceBaseOf(t);
  const kinds = [...new Set([...x.entries.values()].map((e) => e.kind))].join(', ');
  return { exits: x.entries.size, kinds, base: b.set ? formatReduceBase(b) : 'the known stablecoins of each chain (default)', held: Boolean(acc) && reduceLooserOf(acc.limits?.reduce ?? null, mine).length > 0 };
}
import { agentsEnabled, listAgents, registryErrors, registrySource, registryNeedsOwnerKey, REGISTRY_NO_KEY_HINT } from './agents.js';
import { teamEnabled, teamErrors, listApprovers, quorumRules, formatQuorum, vetoText, vetoOffIgnored, linkCanApprove, rosterState, teamNeedsOwnerKey, TEAM_NO_KEY_HINT, rosterLegacyNote } from './team.js';
import { printable } from './teamlog.js';
import { proxySettings, probeProxy, showUrl } from './firewall.js';
import { netTrustRisk, clientPins, setupTargets, claudeCodeEntries } from './setup.js';
import { urlError, loopbackAllowed, x402LoopbackAllowed } from './outbound.js';
import { ownerChannels, refusedChannels } from './notify.js';
import { smtpSecurity } from './smtp.js';
import { passkeyRp, listPasskeys, passkeyRevocations } from './passkeys.js';
import { ownerConsoleChecks, consoleSecrets } from './ownerconsole/doctor.js';
import { listIntents } from './intents.js';
import { waitingLoosenings, pendingLine, identityWaits, identityWaitLine } from './ownerstate.js';
import { rulesText } from './policylock.js';
import { delayOf, formatDelay } from './ownersafety-core.js';
import { ADOPTED_WARNING_RE, flagOn, olderAckRow, evaluateOwnerState, newKeyOutlook, breakerProtection, flagProtection, heldLine, heldAdvice, describe as describeOwnerState, unpinnedCustomLedger, otherOwnerStatesBefore, pinnedKeyMismatch, setupAckView, setupAckRow, USED_LEDGER_BOUND, USED_LEDGER_WAYS_OUT } from './ownerstate.js';
import { ownerTrust, probationEffective, PROBATION_EXECUTION_OFF, trustView } from './ownertrust.js';
import { setOwnerTrust, onProbation } from './probation.js';
import { unreadableAnchors } from './anchorstore.js';
import { sanctionsStatus, sanctionsConfigErrors } from './sanctions.js';
import { otelSettings, otelSourceEnv, otelStats, readOtelStatus, otelActiveSettings } from './otel.js';

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]', '::1'];

const list = (v) => (v ? v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : []);
// A token shorter than 16 characters is masked entirely: four characters of a short secret are too much of it.
const mask = (s) => (!s ? '(unset)' : String(s).length < 16 ? '(set, hidden)' : `${String(s).slice(0, 4)}…`);

/* ---------------- failed owner-token attempts ---------------- */
// The admin endpoint and the dashboard share one throttle, applied to wrong tokens only: after FAIL_MAX failed
// attempts from an address within FAIL_WINDOW_MS, further wrong tokens from it get 429 until the window has passed;
// past FAIL_GLOBAL failures from all addresses together, wrong tokens from every address get 429. The right token is
// never throttled, so a local process (the agent) that sends bad tokens cannot lock the owner out. Guessing stays
// impractical: the server refuses tokens under 16 characters at start, and the throttle slows a guesser down.
const FAIL_MAX = 10, FAIL_GLOBAL = 100, FAIL_WINDOW_MS = 15 * 60_000;
const failures = new Map(); // address -> timestamps of failed attempts
const failuresAll = [];
const prune = (xs, now) => { while (xs.length && now - xs[0] > FAIL_WINDOW_MS) xs.shift(); return xs; };
const peer = (req) => String(req?.socket?.remoteAddress ?? 'unknown');
/** Seconds until owner requests from `req`'s address are accepted again (0 = now). */
export function adminThrottled(req, now = Date.now()) {
  const mine = prune(failures.get(peer(req)) ?? [], now);
  prune(failuresAll, now);
  if (mine.length >= FAIL_MAX) return Math.max(1, Math.ceil((FAIL_WINDOW_MS - (now - mine[mine.length - FAIL_MAX])) / 1000));
  if (failuresAll.length >= FAIL_GLOBAL) return Math.max(1, Math.ceil((FAIL_WINDOW_MS - (now - failuresAll[failuresAll.length - FAIL_GLOBAL])) / 1000));
  return 0;
}
/** Records a failed owner-token attempt from `req`'s address. */
export function adminFailed(req, now = Date.now()) {
  const k = peer(req);
  const xs = prune(failures.get(k) ?? [], now);
  xs.push(now); failures.set(k, xs); failuresAll.push(now);
  if (failures.size > 10_000) for (const [a, ts] of failures) if (!prune(ts, now).length) failures.delete(a);
}
/**
 * Decides an owner-token request: the right token always passes (200); a wrong or missing one gets 401, or 429 with
 * `wait` seconds once its address (or all addresses together) are over the failure limit. Attempts made while
 * throttled are not recorded, so a flood cannot grow memory or extend the window without bound.
 * @returns {{status: 200|401|429, wait?: number}}
 */
export function ownerAuthGate(req, tokenOk, now = Date.now()) {
  if (tokenOk) return { status: 200 };
  const wait = adminThrottled(req, now);
  if (wait) return { status: 429, wait };
  adminFailed(req, now);
  return { status: 401 };
}
const usd = (n) => `$${Number(n || 0).toFixed(2)}`;
// 0.8 on-chain limits: extra doctor rows and a dashboard card, only when LEEWAY_ONCHAIN_LIMITS is on
// (the module is loaded lazily, so with the flag off nothing here changes)
const olOn = (env) => !['', 'off', 'false', '0'].includes(String(env.LEEWAY_ONCHAIN_LIMITS ?? 'off').trim().toLowerCase());
const olSummary = async (env) => (await (await import('./onchainFunding.js')).defaultFunding(env)).summary();
const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`timed out after ${ms / 1000}s`)), ms).unref())]);

/** Masks the userinfo and query string of every URL in `s` (API keys live there: bundler, paymaster, webhooks); `?token=<PLACEHOLDER>` stays readable. */
export const redactUrls = (s) => String(s).replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]*@)?([^\s/?#]*)([^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi, (m, scheme, user, host, p, q, h) => `${scheme}${user ? '…@' : ''}${maskKeyHost(host)}${p}${q ? (/^\?([\w-]+=<[A-Z_]+>&?)+$/.test(q) ? q : '?…') : ''}${h ? '#…' : ''}`);

/* ---------------- doctor ---------------- */

const ownerKeyError = (x) => /^LEEWAY_OWNER_PUBKEY is set|^owner key file /.test(x);

/**
 * Slack, Discord, email and decision links. Returns the configured channel names. Never prints a webhook path, token,
 * password or the secret; flags setups where a decision could be forged or sniffed. Webhook URLs get the checks the
 * sender applies (outbound.js): a URL the sender would refuse is a problem here.
 */
function channelChecks(env, { ok, warn, bad }, { cardPage = null } = {}) {
  const on = [];
  const allowLoopback = loopbackAllowed(env);
  const hookUrl = (label, key, hostRe) => {
    const why = urlError(env[key], { allowLoopback });
    if (why) { bad(label, why === 'not a valid URL' ? `${key} is not a valid URL` : / is not https$/.test(why) ? `${showUrl(env[key])} is not https` : `${showUrl(env[key])} refused: ${why}`, 'use the https webhook URL the service gave you (a public host, no credentials in it)'); return false; }
    const u = new URL(env[key]);
    if (hostRe && !hostRe.test(u.hostname) && !allowLoopback) warn(label, `${showUrl(u)} is not a ${label} host`, 'check the webhook URL; approval requests go wherever it points');
    return showUrl(u);
  };
  if (env.LEEWAY_SLACK_WEBHOOK_URL) { const s = hookUrl('slack', 'LEEWAY_SLACK_WEBHOOK_URL', /(^|\.)slack\.com$/); if (s) { ok('slack', `incoming webhook ${s}`); on.push('slack'); } }
  else if (env.LEEWAY_SLACK_BOT_TOKEN || env.LEEWAY_SLACK_CHANNEL) {
    if (!(env.LEEWAY_SLACK_BOT_TOKEN && env.LEEWAY_SLACK_CHANNEL)) bad('slack', 'needs both LEEWAY_SLACK_BOT_TOKEN and LEEWAY_SLACK_CHANNEL', 'set the missing one, or use LEEWAY_SLACK_WEBHOOK_URL instead');
    else if (env.LEEWAY_SLACK_API_URL && !hookUrl('slack', 'LEEWAY_SLACK_API_URL', /(^|\.)slack\.com$/)) { /* reported by hookUrl */ }
    else { ok('slack', `bot ${mask(env.LEEWAY_SLACK_BOT_TOKEN)} → ${env.LEEWAY_SLACK_CHANNEL}`); on.push('slack'); }
  }
  if (env.LEEWAY_DISCORD_WEBHOOK_URL) { const s = hookUrl('discord', 'LEEWAY_DISCORD_WEBHOOK_URL', /(^|\.)(discord\.com|discordapp\.com)$/); if (s) { ok('discord', `webhook ${s}`); on.push('discord'); } }
  const smtp = env.LEEWAY_SMTP_HOST, from = env.LEEWAY_EMAIL_FROM, to = env.LEEWAY_EMAIL_TO;
  if (smtp || from || to) {
    if (!(smtp && from && to)) bad('email', 'needs LEEWAY_SMTP_HOST, LEEWAY_EMAIL_FROM and LEEWAY_EMAIL_TO', 'set all three (and LEEWAY_SMTP_USER / LEEWAY_SMTP_PASS if your server needs a login)');
    else {
      // the reading sendMail uses (smtp.js smtpSecurity): case and spaces ignored, anything else refused
      const { security: sec, port, error: secError } = smtpSecurity(env);
      const local = LOOPBACK.includes(smtp.toLowerCase());
      if (secError) bad('email', `LEEWAY_SMTP_SECURITY="${env.LEEWAY_SMTP_SECURITY}" is not tls, starttls or none: Leeway refuses to start and sends no email`, 'use tls (port 465) or starttls (port 587)');
      else if (sec === 'none' && env.LEEWAY_SMTP_USER && !local) bad('email', `${smtp}:${port} without TLS but with a login: the password would travel in clear`, 'use LEEWAY_SMTP_SECURITY=tls or starttls (Leeway refuses to send the login)');
      else if (sec === 'none' && !local) warn('email', `${smtp}:${port} without TLS: approval links travel in clear`, 'use LEEWAY_SMTP_SECURITY=tls or starttls');
      else { ok('email', `${smtp}:${port} (${sec}) → ${to.split(',').length} recipient(s)`); on.push('email'); }
    }
  }
  if (allowLoopback && (on.length || env.LEEWAY_APPROVAL_WEBHOOK)) warn('webhooks', 'LEEWAY_WEBHOOK_ALLOW_LOOPBACK is on: webhook URLs may point at this machine, over plain http', 'unset it outside tests and local relays');

  // decision links: what lets Slack, Discord and email decide
  const base = env.LEEWAY_DECISION_BASE_URL;
  const file = env.LEEWAY_DECISION_SECRET_FILE || path.join(os.homedir(), '.leeway-mcp', 'decision-link.key');
  let st = null, valid = false;
  try { st = fs.statSync(file); valid = /^[0-9a-f]{64,}$/i.test(fs.readFileSync(file, 'utf8').trim()); } catch { /* missing or unreadable */ }
  if (base || on.length) {
    if (!base) warn('decision links', `off: ${on.join(', ')} messages say "run leeway-mcp approve" instead of carrying links`, 'run `leeway-mcp decision-secret init`, set LEEWAY_DECISION_BASE_URL and run `leeway-mcp decisions`');
    else {
      let u = null;
      try { u = new URL(base); } catch { bad('decision links', 'LEEWAY_DECISION_BASE_URL is not a valid URL', 'set it to the address you open links on, e.g. http://127.0.0.1:3334'); }
      if (u) {
        const local = LOOPBACK.includes(u.hostname.toLowerCase());
        const ttl = String(env.LEEWAY_DECISION_LINK_TTL_MIN ?? '').trim() || '15';
        if (!st) bad('decision links', `no secret file at ${file}`, 'run `leeway-mcp decision-secret init` as the user that runs the server');
        else if (!valid) bad('decision links', `${file} is not a 64+ hex char secret`, 'move it away and run `leeway-mcp decision-secret init`');
        else if (u.protocol !== 'https:' && !local) warn('decision links', `${showUrl(u)} is plain http on a non-local host: links${ownerKeyConfigured() ? '' : ' and decisions'} travel in clear and anyone on the path can use them`, 'put a TLS reverse proxy in front and use an https LEEWAY_DECISION_BASE_URL');
        // team mode (team.js linkCanApprove): a link carries no approver identity, so it can only deny, by design
        else ok('decision links', `${showUrl(u)}/decide · GET shows, POST decides (CSRF-checked) · links last ${ttl} min at most · ${!linkCanApprove(env) ? 'team mode: links can only deny (approvers approve with their own key, `approve <id> --as <approver>`, or their own Telegram button)' : ownerKeyConfigured() ? 'approving needs the owner passphrase' : 'approving needs the typed code only (no owner key)'}`);
        if (u.protocol !== 'https:' && local && on.includes('email')) warn('decision links', `${u.host} only opens on this machine`, 'links in email or chat work only in a browser on this machine; use an https address to decide from your phone');
        if (ownerKeyConfigured() && linkCanApprove(env) && u.protocol !== 'https:' && !local) warn('decision links', `with an owner key the confirmation page accepts the passphrase only when LEEWAY_DECISION_BASE_URL is https, or a loopback address opened on this machine: ${showUrl(u)} is neither, so approving from a link is refused (even through a reverse proxy on this host)`, 'use an https LEEWAY_DECISION_BASE_URL, or approve those requests in a terminal or in Telegram');
      }
      if (st) {
        // who can read the secret: whoever can read it can mint links (without an owner key: approve)
        if (process.platform !== 'win32' && (st.mode & 0o077)) warn('decision secret', `${file} is readable by group or others (mode ${(st.mode & 0o777).toString(8)})`, `chmod 600 ${file}`);
        const agentUid = env.LEEWAY_AGENT_UID != null && env.LEEWAY_AGENT_UID !== '' ? Number(env.LEEWAY_AGENT_UID) : null;
        if (process.platform !== 'win32' && agentUid != null && (st.uid === agentUid || (st.mode & 0o004))) warn('decision secret', `readable by the agent's user (uid ${agentUid}, LEEWAY_AGENT_UID)`, 'run the server as a separate OS user that owns the secret');
        let readable = false;
        try { fs.accessSync(file, fs.constants.R_OK); readable = true; } catch { /* not readable by this user */ }
        // in team mode a minted link can only deny (team.js linkCanApprove), with or without an owner key
        if (readable && !ownerKeyConfigured() && linkCanApprove(env)) warn('decision secret', 'readable by the user running doctor and there is no owner key: an agent running as this user could mint a link and approve', 'run the server as a separate OS user, or run `leeway-mcp owner-key init` (links then need the passphrase to approve)');
        else if (process.platform === 'win32') ok('decision secret', `${file} (Windows ACLs not checked: keep it out of the agent user's reach, e.g. icacls)`);
        else ok('decision secret', `${file}${!linkCanApprove(env) ? ' · team mode: a leaked secret could deny, never approve' : ownerKeyConfigured() ? ' · a leaked secret could deny, never approve (owner key on)' : ''}`);
      }
    }
  }
  passkeyChecks(env, { ok, warn, bad });
  elicitChecks(env, { ok, warn }, cardPage);
  cardPageChecks(env, { ok, warn }, cardPage);
  return on;
}

/**
 * The fix for a pinned extra list whose bytes changed (sanctions.js readListFile): check the new file, then pin its hash,
 * or put the pinned file back. Null when no error is a pin mismatch.
 */
function pinMismatchFix(errors) {
  for (const e of errors ?? []) {
    const m = /has SHA-256 ([0-9a-f]{64}), LEEWAY_SANCTIONS_FILE_SHA256 pins/.exec(String(e));
    if (m) return `LEEWAY_SANCTIONS_FILE is not the file you pinned. If you replaced it on purpose (a refresh with \`leeway-mcp sanctions update\`), check it, then pin it in the MCP client config env: LEEWAY_SANCTIONS_FILE_SHA256=${m[1]} (and restart); if you did not, put the pinned file back`;
  }
  return null;
}

/**
 * The decision-page button on the MCP Apps card (preview since 1.5.0, card.js). No row unless LEEWAY_MCP_APPS=preview.
 * `problem`: decisions.js checkDecisionPage, run by doctor (the card's own check; on a loopback base URL, the challenge
 * to whatever listens there now).
 */
function cardPageChecks(env, { ok, warn }, problem) {
  if (!mcpAppsSetting(env).preview) return; // `on` (read-only card) and invalid values are reported elsewhere
  if (problem) warn('approval card decision page (preview)', `on, but the card shows no decision-page button: ${problem}`, 'see "Decision page from the card" in the README (what the button needs, and why it is not shown); the card stays read-only and the other approval channels work as before');
  else ok('approval card decision page (preview)', `a pending approval card links to your own decision page; opening it approves nothing, only your owner passphrase on the page does${/^http:/i.test(String(env.LEEWAY_DECISION_BASE_URL ?? '').trim()) ? ' · loopback: Leeway answers there now; in HTTP mode (leeway-mcp http) the button needs an https base URL' : ''} · tested against the SDK, not yet in Claude or ChatGPT`);
}

/** Approvals opened from the chat client (preview, elicit.js). No row at all while LEEWAY_ELICIT is unset or off. */
function elicitChecks(env, { ok, warn }, problem) {
  const s = elicitSetting(env);
  if (!s.on) return; // an invalid value is a configuration error, listed with the others
  if (problem) warn('chat-client approvals (preview)', `on, but no prompt will be sent: ${problem}`, 'see docs/design/elicitation-approvals.md (settings); the other approval channels work as before');
  else ok('chat-client approvals (preview)', `stdio only: a parked request opens your decision page in a client that supports URL elicitation; accepting the prompt approves nothing, only your owner passphrase on the page does · guess budgets counted from the ledger too, so a restart resets nothing · preview: real-client run pending`);
}

/** Passkey approvals (preview, passkeys.js). No row at all while LEEWAY_PASSKEY is unset or off. */
function passkeyChecks(env, { ok, warn, bad }) {
  const v = String(env.LEEWAY_PASSKEY ?? '').trim();
  if (!v || v === 'off') return;
  if (v !== 'preview') { warn('passkeys', `LEEWAY_PASSKEY=${v.slice(0, 20)} is neither "preview" nor "off": passkey approvals stay off`, 'set LEEWAY_PASSKEY=preview to try them, or unset it'); return; }
  const rp = passkeyRp((env.LEEWAY_DECISION_BASE_URL || '').trim().replace(/\/+$/, ''));
  if (rp.error) { bad('passkeys (preview)', rp.error, 'set LEEWAY_DECISION_BASE_URL to https://<your domain> (or http://localhost:<port> on this machine)'); return; }
  if (!linkCanApprove(env)) warn('passkeys (preview)', 'team mode: decision links can only deny, so a passkey approves nothing', 'approvers approve with their own key (`approve <id> --as <approver>`) or their own Telegram button');
  // passkey state that cannot be read is an error row, not "no passkey" (red team AH-1.5 F1)
  let all = [], revs = [];
  try { all = listPasskeys(); revs = passkeyRevocations() ?? []; } catch (e) {
    bad('passkeys (preview)', `cannot read passkey state (${String(e?.message ?? e).replace(/[\u0000-\u001f]/g, ' ').slice(0, 160)})`, 'run `leeway-mcp ledger verify` and check passkeys.json; until this is fixed the decision page offers no passkey');
    return;
  }
  const usable = all.filter((k) => !k.problem);
  for (const k of all.filter((x) => !x.problem && x.flagsChanged)) warn('passkey', `${k.cred.slice(0, 12)} (${k.label || 'no label'}): ${k.flagsChanged}`, 'if you did not turn on syncing for it, revoke it (`leeway-mcp passkey revoke`) and enroll a new one');
  for (const k of all.filter((x) => x.problem)) warn('passkey', `${k.cred.slice(0, 12)} (${k.label || 'no label'}) cannot approve: ${k.problem}`, /^duplicate entry/.test(k.problem) ? `something other than \`passkey add\` wrote the extra copy: remove it from passkeys.json (only one copy counts); \`leeway-mcp passkey revoke ${k.cred}\` works either way` : /revoked/.test(k.problem) ? 'nothing to do (remove it from passkeys.json if you like)' : 'enroll it again with `leeway-mcp passkey add`, or revoke it');
  // revocations (red team N-1): an owner-signed one counts; an unsigned one counts too (written before 1.5.0, or without an
  // owner key) and is shown when an owner key is loaded; one whose owner signature does not verify counts for nothing
  for (const x of revs.filter((r) => r.note)) {
    const hint = x.status === 'invalid' ? 'if you did not write it, something with access to the ledger or passkeys.json did: run `leeway-mcp ledger verify`, and `leeway-mcp passkey revoke <id>` (owner passphrase) if that passkey should be revoked'
      : x.status === 'unsigned' ? `if you revoked it yourself (\`--unsigned\`, or before 1.5.0), sign it now: \`leeway-mcp passkey revoke --resign ${String(x.cred)}\` (owner passphrase); if not, something with access to the ledger did: a revoked passkey never comes back, enroll a new one`
        : 'compare the ledger with a copy kept off this machine (`leeway-mcp ledger verify`); the passkey stays revoked';
    warn('passkey revocation', `${x.cred ? `${String(x.cred).slice(0, 12)} (${x.label || 'no label'})` : 'passkeys.json'}: ${x.note}`, hint);
  }
  const signedRevs = new Set(revs.filter((r) => r.status === 'signed').map((r) => r.cred)).size;
  if (!usable.length) warn('passkeys (preview)', `on, but no passkey can approve on ${rp.origin} yet`, 'run `leeway-mcp passkey add --label <name>` in a terminal (the decision endpoint must be running)');
  else {
    const synced = usable.filter((k) => k.synced !== 'device-bound').length;
    ok('passkeys (preview)', `${usable.length} passkey(s) can approve on ${rp.origin} (RP ID ${rp.rpId}) · user verification required · challenge bound to the request id, parameters, use-by time and page text, single use${synced ? ` · ${synced} sync-capable or synced (whoever controls that cloud account can approve)` : ''}${signedRevs ? ` · ${signedRevs} revoked with an owner signature` : ''} · preview: one internal red team, re-check pending`);
  }
  if (!ownerKeyConfigured()) warn('passkeys (preview)', 'no owner key: a passkey replaces the typed code, but approvals.json and the CLI are still trusted (threat model L2)', 'run `leeway-mcp owner-key init`: passkeys are then signed at enrollment and verified again when an approval is used');
}

/**
 * Whether "/" is mounted read-only, from the text of /proc/self/mountinfo: true, false, or null when the table has no
 * entry for "/". The last entry for "/" is the one in effect (a later mount on the same point hides the earlier
 * ones); "ro" in its mount options or in the superblock options means read-only. Exported for tests.
 */
export function rootMountReadOnly(mountinfo) {
  let ro = null;
  for (const line of String(mountinfo ?? '').split('\n')) {
    const f = line.trim().split(' ');
    const sep = f.indexOf('-');
    if (sep < 6 || f[4] !== '/') continue;
    const opts = (f[5] || '').split(','), superOpts = (f[sep + 3] || '').split(',');
    ro = opts.includes('ro') || superOpts.includes('ro');
  }
  return ro;
}

/**
 * What this process can tell about its own isolation. Signals only, never a guarantee: a container
 * protects nothing if the agent can reach the Docker daemon, and doctor cannot see which user the
 * agent runs as. Used by doctor; exported for tests.
 */
export function isolationSignals({ env = process.env, exists = fs.existsSync, read = (f) => fs.readFileSync(f, 'utf8'), access = fs.accessSync } = {}) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let container = null;
  if (exists('/.dockerenv')) container = 'docker (/.dockerenv)';
  else if (exists('/run/.containerenv')) container = 'podman (/run/.containerenv)';
  else if (env.container) container = `${String(env.container).slice(0, 20)} ($container)`;
  else {
    try { const m = read('/proc/1/cgroup').match(/docker|kubepods|containerd|libpod|lxc/); if (m) container = `${m[0]} (/proc/1/cgroup)`; } catch { /* not Linux */ }
  }
  // The mount table first: `docker run --read-only` (compose read_only) bind-remounts "/" read-only, so the overlay
  // superblock stays read-write and access(2) checks permissions BEFORE the read-only mount. A non-root user (the
  // image runs as 65532) then gets EACCES, not EROFS, on "/" owned by root: only /proc/self/mountinfo tells a
  // read-only root from one this user merely cannot write. access(2) is the fallback where there is no mount table.
  let rootFs = 'unknown';
  if (container) {
    let ro = null;
    try { ro = rootMountReadOnly(read('/proc/self/mountinfo')); } catch { /* no mount table: not Linux, or no /proc */ }
    if (ro === true) rootFs = 'read-only';
    else {
      try { access('/', fs.constants.W_OK); rootFs = 'writable'; } catch (e) { rootFs = e.code === 'EROFS' ? 'read-only' : e.code === 'EACCES' || e.code === 'EPERM' ? 'not writable by this user' : 'unknown'; }
    }
  }
  const sudoUid = /^\d+$/.test(env.SUDO_UID ?? '') ? Number(env.SUDO_UID) : null;
  const separateUser = uid != null && sudoUid != null && sudoUid !== uid ? { uid, user: env.USER || env.LOGNAME || null, from: sudoUid, fromUser: env.SUDO_USER || null } : null;
  const dockerSocket = container ? ['/var/run/docker.sock', '/run/docker.sock'].find((f) => exists(f)) || null : null;
  return { uid, container, rootFs, separateUser, dockerSocket };
}

/**
 * The loud lines `init` and the server start show when Leeway would sign on a chain that is not a testnet while no
 * isolation signal is seen (no container, no separate OS user: isolationSignals), or null. HTTP mode alone does not count:
 * served as your own OS user, an agent with a shell still reaches Leeway's files and key (docs/AGENT_PROOF.md).
 */
export function notIsolatedLines({ chains = [], iso = isolationSignals() } = {}) {
  const mains = [...new Set(chains)].filter((c) => CHAINS[c]?.testnet !== true);
  if (!mains.length || iso?.container || iso?.separateUser) return null;
  const rule = '='.repeat(78);
  return [
    rule,
    `NOT ISOLATED: Leeway signs on ${mains.join(', ')} (real funds) as your OS user, the same user as your agent.`,
    rule,
    'No container and no separate OS user was detected. An agent with a shell or file tools as this user can read the',
    'agent wallet key and sign without Leeway, rewrite Leeway\'s files and settings, and restart it. An owner key stops',
    'forged approvals; it does not bound total spend against such an agent. Only isolation does. HTTP mode as your own',
    'user does not change that.',
    'Run Leeway where the agent cannot reach it: Docker in HTTP mode with the agent unable to use Docker, or a separate',
    'OS user. See docs/AGENT_PROOF.md (https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/AGENT_PROOF.md).',
    rule,
  ];
}

/**
 * Prints the checklist and resolves to the exit code: 0 when nothing is ✗, 1 otherwise.
 * `health` (`leeway-mcp doctor --health`, the Docker HEALTHCHECK): the same checks without anything that leaves the
 * machine (RPC, Telegram getMe, on-chain limits, smart account address), plus a probe of this server's own /health
 * when it serves HTTP (LEEWAY_HTTP_TOKEN or an agent registry; `probe` names another loopback URL, e.g. the firewall's
 * http://127.0.0.1:8545/health). Prints only the problems and the summary.
 */
// the Leeway entries `claude mcp add` wrote into ~/.claude.json that apply here: user scope, and local scope for this
// folder (DX walkthrough 1.10; setup never writes that file). label: the entry name and its scope
const samePath = (a, b) => { const x = path.resolve(String(a ?? '')), y = path.resolve(String(b ?? '')); return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y; };
function claudeCodeHere() {
  try { return claudeCodeEntries().filter((x) => x.scope === 'user' || samePath(x.project, process.cwd())).map((x) => ({ ...x, label: `${x.entry} (${x.scope === 'local' ? 'local scope' : 'user scope'}, claude mcp add)` })); } catch { return []; }
}
// the tools that sign or move value (the tool profile row, the execution row and the client config row)
const SIGNING_TOOLS = ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance', 'revoke_onchain_permission', 'x402_mcp_pay', 'x402_authorize'];
// the settings the client config row compares (what the agent can do and spend), DX walkthrough 1.10
const CLIENT_DIFF_KEYS = ['LEEWAY_PROFILE', 'LEEWAY_EXECUTION', 'LEEWAY_EXECUTION_CHAINS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_POLICY_FILE'];

export async function doctor({ env = process.env, out = console.log, host, port, version = '', health = false, probe = null } = {}) {
  const rows = [];
  const ok = (label, detail) => rows.push(['✓', label, detail]);
  const warn = (label, detail, fix) => rows.push(['!', label, detail, fix]);
  const bad = (label, detail, fix) => rows.push(['✗', label, detail, fix]);
  const p = policy;

  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj > 18 || (maj === 18 && min >= 17)) ok('node', `v${process.versions.node}`);
  else bad('node', `v${process.versions.node}`, 'install Node.js 18.17 or newer');

  // config file (`leeway-mcp init`) and tool profile
  const cf = configLoaded.status;
  if (!cf) ok('config file', 'not loaded (library use)');
  else if (!cf.file) ok('config file', 'disabled (LEEWAY_CONFIG=none)');
  else if (cf.errors.length) bad('config file', `${cf.file}: ${cf.exists ? 'not applied' : 'missing'}`, cf.errors.length > 1 ? cf.errors.join('; ') : cf.errors[0]);
  else if (!cf.exists) ok('config file', `none at ${cf.file} · environment only (run \`leeway-mcp init\` to create one)`);
  else {
    const n = cf.applied.length + cf.tightened.length;
    const detail = `${cf.file} · ${cf.trusted ? 'trusted (root-owned)' : 'untrusted: can only make settings stricter than the environment or the defaults'} · ${n} setting${n === 1 ? '' : 's'} applied${cf.tightened.length ? ` (stricter than the environment: ${cf.tightened.join(', ')})` : ''}${cf.overridden.length ? ` · overridden by the environment: ${cf.overridden.join(', ')}` : ''}`;
    if (process.platform !== 'win32' && cf.mode != null && cf.mode & 0o077) warn('config file', `${detail} · mode ${cf.mode.toString(8)}`, `chmod 600 ${cf.file}`);
    else ok('config file', detail);
    if (cf.ignored.length) warn('config file keys', `ignored: ${cf.ignored.map((x) => `${x.key} (${x.why})`).join('; ')}`, 'set these in the MCP client config env: the file can only make settings stricter, never looser, and cannot set channels, tokens or paths');
    for (const w of cf.warnings) warn('config file', w, 'keep the config file inside your user profile');
  }
  // LEEWAY_* names in this environment that are no setting (the central registry, configfile.js KNOWN_KEYS): ignored, so a
  // typo keeps the default. With `doctor --client` this environment is the client entry's env block (hands-on review
  // 1.10, F9). The names only, never their values
  const unknownText = (list) => list.map((x) => `${printable(x.key).slice(0, 60)}${x.suggest ? ` (did you mean ${x.suggest}?)` : ''}`).join(', ');
  {
    const u = unknownEnvKeys(env);
    // a setting name in another case (re-review 1.10, R8): Windows applies it, macOS and Linux do not
    const cv = caseVariantKeys(env);
    if (cv.length) warn('setting names in lower case', `${unknownText(cv)} ${cv.length === 1 ? 'is' : 'are'} not in capitals: Windows reads ${cv.length === 1 ? 'it' : 'them'} as the setting, macOS and Linux ignore ${cv.length === 1 ? 'it' : 'them'} (the default applies there)`, 'write each name in capitals (LEEWAY_...), in the MCP client config env or the shell, so it means the same on every system');
    if (u.length) warn('unknown settings', `${unknownText(u)} ${u.length === 1 ? 'is' : 'are'} in the environment but ${u.length === 1 ? 'is no Leeway setting' : 'are no Leeway settings'}: Leeway ignores ${u.length === 1 ? 'it' : 'them'}, so the default applies`, 'rename each to the setting you meant (in the MCP client config env, where `leeway-mcp setup` puts the limits), or remove it');
  }
  const tp = env === process.env ? activeTools : resolveTools(env);
  if (tp.errors.length) bad('tool profile', tp.errors.join('; '), `use LEEWAY_PROFILE=${Object.keys(PROFILES).join('|')} or a valid LEEWAY_TOOLS list; the server refuses to start until then`);
  else {
    const writes = tp.tools.filter((t) => SIGNING_TOOLS.includes(t));
    ok('tool profile', `${tp.profile} (${tp.source}) · ${tp.tools.length} tools · ${writes.length ? `can sign: ${writes.join(', ')}` : 'read-only: no tool can sign'}`);
    if (tp.source === 'LEEWAY_TOOLS' && String(env.LEEWAY_PROFILE ?? '').trim()) warn('tool profile', `LEEWAY_TOOLS replaces LEEWAY_PROFILE=${String(env.LEEWAY_PROFILE).trim()}: the profile is not applied`, 'unset one of them; LEEWAY_TOOLS wins whenever it is set');
  }
  // idempotency store (idempotency.js): a record that cannot be read refuses its key (fail closed); a key flagged
  // ledger_write_failed names a forwarded transaction the ledger does not hold
  if (env === process.env) {
    try {
      const h = idempotencyHealth();
      if (h.corrupt.length) bad('idempotency store', `${h.corrupt.length} unreadable record(s) or interrupted write(s) in ${h.dir}: their keys are refused (outcome unknown)`, `restore each record from its .bak (same name + .bak), or move the record and its .tmp / .bak away after checking the ledger and the chain: ${h.corrupt.slice(0, 3).join(', ')}`);
      if (h.fullScopes || h.storeFull || h.lastFull) warn('idempotency store', `full: new idempotency keys are refused (store_full)${h.fullScopes ? ` · ${h.fullScopes} agent scope(s) at the quota` : ''}${h.storeFull ? ` · ${h.records} records (cap reached)` : ''}${h.lastFull ? ` · last refusal ${h.lastFull.at}: ${h.lastFull.reason}` : ''}`, 'nothing is evicted for room (an evicted key could run again): finished records expire by themselves after 24 hours (7 days with a transaction or an unknown outcome). Look for an agent sending many keyed calls (ledger: idempotency_refused). Quota: 1 000 per agent scope; with 5 000 records in the store a scope over its share (5 000 / scopes) is refused too, but every scope keeps 50 keys');
      if (h.ledgerGaps.length) warn('idempotency store', `${h.ledgerGaps.length} forwarded transaction(s) missing from the ledger (ledger_write_failed): ${h.ledgerGaps.slice(0, 3).map((g) => `${g.tool} ${g.tx ?? ''} at ${g.finished_at}`).join('; ')}`, 'fix the ledger folder (disk, permissions), then reconcile these against the chain; the keys keep answering with the recorded hash');
      if (!h.corrupt.length && !h.fullScopes && !h.storeFull && !h.lastFull && !h.ledgerGaps.length) ok('idempotency store', `${h.dir} · ${h.records} record(s)${h.running ? ` · ${h.running} running (outcome unknown, oldest ${h.oldestRunning})` : ''}${h.parked ? ` · ${h.parked} parked` : ''}${process.platform !== 'win32' && h.mode != null && (h.mode & 0o077) ? ` · mode ${h.mode.toString(8)}: chmod 700 it` : ''}`);
    } catch (e) { warn('idempotency store', `could not be read: ${String(e?.message ?? e).split('\n')[0]}`, 'check LEEWAY_IDEMPOTENCY (a folder next to approvals.json)'); }
  }
  // multi-agent mode (agents.js)
  if (env === process.env && agentsEnabled()) {
    const src = registrySource();
    const errs = registryErrors();
    if (errs.length) bad('agents', `${src.kind === 'file' ? src.file : 'LEEWAY_AGENTS'}: ${errs[0]}`, 'fix the registry: no agent authenticates until then');
    else {
      const all = listAgents();
      const act = all.filter((a) => a.status === 'active');
      const off = all.filter((a) => a.status !== 'active');
      (act.length ? ok : warn)('agents', `multi-agent · ${src.kind === 'file' ? src.file : 'inline LEEWAY_AGENTS'} · ${act.length} active${act.length ? `: ${act.map((a) => `${a.id} (${a.profile}, $${a.limits.dailyLimitUsd}/day)`).join(', ')}` : ''}${off.length ? ` · not active: ${off.map((a) => `${a.id} (${a.status}${a.refusedBecause ? `: ${a.refusedBecause}` : ''})`).join(', ')}` : ''}`, act.length ? undefined : registryNeedsOwnerKey() ? 'needs an owner key (next row)' : 'add one with `leeway-mcp agents add <id>`');
      // 1.3.0: without an owner key and without the opt-out no entry counts (agents.js signedOk)
      if (registryNeedsOwnerKey()) bad('agents', `no owner key: every agent is refused. ${REGISTRY_NO_KEY_HINT}`);
      else if (!ownerKeyConfigured()) warn('agents', `registry entries are not signed (no owner key) and ${UNKEYED_ENV}=${UNKEYED_VALUE} is set: any process running as this OS user can add or widen an agent`, 'run `leeway-mcp owner-key init`, restart, then `leeway-mcp agents rotate <id>` for each agent (signs its entry) and remove the opt-out');
    }
  }
  // team approvals (team.js)
  if (env === process.env && teamEnabled()) {
    const errs = teamErrors();
    // a roster chain that does not verify (team.js rosterChain, 1.5.3): red, whatever the file says; no vote counts
    const chain = rosterState().chainProblem;
    if (chain) bad('roster', chain, 'check it with `leeway-mcp team log`; if the roster is yours, sign it with `leeway-mcp team sign` (owner)');
    const other = errs.filter((e) => e !== chain);
    if (other.length) bad('approvers', other[0], 'fix the approver registry: no vote counts until then');
    else if (chain) bad('approvers', 'team approvals refused: the roster chain does not verify (roster row)');
    else {
      const all = listApprovers(), act = all.filter((a) => a.status === 'active');
      (act.length ? ok : bad)('approvers', `team approvals · ${act.length} active${act.length ? `: ${act.map((a) => `${a.id}${a.telegram ? ' (telegram)' : ''}${a.roles.length ? ` [${a.roles.join(',')}]` : ''}`).join(', ')}` : ''}${all.length > act.length ? ` · not active: ${all.filter((a) => a.status !== 'active').map((a) => `${a.id} (${a.status})`).join(', ')}` : ''} · quorum ${formatQuorum(quorumRules())} · deny veto ${vetoText()}`, act.length ? undefined : teamNeedsOwnerKey() ? 'needs an owner key (next rows)' : 'register approvers with `leeway-mcp approvers add`');
      // the roster (1.0): anchored in the ledger, changes need the team's quorum; a 0.9 registry is still owner-managed
      const rs = rosterState();
      if (rs.anchored) ok('roster', `v${rs.version} ${String(rs.hash).slice(0, 16)}… anchored in the ledger (entry ${rs.ledger?.seq}) · changes need the quorum (\`leeway-mcp team add | remove | quorum --as\`) · \`leeway-mcp team log\` shows every vote`);
      else warn('roster', 'the approver registry is a 0.9 registry: not anchored in the ledger, changed by the owner alone', 'run `leeway-mcp team init` (owner) so that every roster change needs the team quorum and is recorded in the ledger');
      // 1.5.3: a roster in force that rests on 1.5.2-format entries (before the cut-over): yellow, a step the owner takes once
      const legacy = rs.anchored ? rosterLegacyNote() : null;
      if (legacy) warn('roster binding', legacy, 'run `leeway-mcp team sign --rebind` in your own terminal (owner passphrase) after checking what it shows');
      // 1.3.0: without an owner key and without the opt-out no approver counts, anchored or not (team.js signedOk)
      if (teamNeedsOwnerKey()) bad('approvers', `no owner key: no approver's vote counts. ${TEAM_NO_KEY_HINT}`);
      if (vetoOffIgnored()) warn('deny veto', 'LEEWAY_QUORUM_DENY_VETO=off is set in the environment but not confirmed by the owner: ignored, the deny veto stays on', 'if you want it off, run `leeway-mcp team veto off` in your own terminal (owner passphrase); if you did not set it, something running as your OS user (the agent?) did: see docs/TEAM_APPROVALS.md, "The deny veto"');
      if (teamNeedsOwnerKey()) { /* said above */ } else if (!ownerKeyConfigured()) warn('approvers', `no owner key and ${UNKEYED_ENV}=${UNKEYED_VALUE} is set: any process running as this OS user can add an approver or anchor a roster of its own`, 'run `leeway-mcp owner-key init`, restart and remove the opt-out (then sign the anchored roster with \`leeway-mcp team sign\`: a roster the owner key did not sign does not count)');
    }
    // the team server's own host (teamhttp.js, 1.9.1): version 2 approver requests are checked against it when it is set
    const th = teamHostSetting(env);
    const listener = String(host ?? env.LEEWAY_HTTP_HOST ?? '127.0.0.1').toLowerCase().replace(/^\[|\]$/g, '');
    const onLoopback = listener === 'localhost' || listener === '::1' || /^127(\.\d{1,3}){3}$/.test(listener);
    if (th.error) bad('team host', th.error, 'fix LEEWAY_TEAM_HOST in the server environment: until then every version 2 approver request is refused');
    else if (th.host) ok('team host', `${th.host} (LEEWAY_TEAM_HOST) · approver requests signed for another host are refused`);
    else if (!onLoopback) warn('team host', `LEEWAY_TEAM_HOST is unset and the HTTP listener is ${listener}: approver requests are not checked against this server's own name`, 'set LEEWAY_TEAM_HOST to the host or host:port approvers use (the one in `team join --server`)');
    // version 1 approver headers (bind no host, body or nonce): deprecated in 1.9.1, refused on every route from 1.10
    ok('approver signatures', 'version 2 only: a request signed with a version 1 header is refused on every team route (1.10); the server logs the approver id it names');
  }

  // policy
  const limits = { LEEWAY_DAILY_LIMIT_USD: p.dailyLimitUsd, LEEWAY_PER_TX_LIMIT_USD: p.perTxLimitUsd, LEEWAY_HARD_CAP_USD: p.hardCapUsd, LEEWAY_MICRO_ALLOWANCE_USD: p.microAllowanceUsd, LEEWAY_MAX_TX_PER_HOUR: p.maxTxPerHour, LEEWAY_MAX_MICRO_PER_HOUR: p.maxMicroPerHour };
  // invalid numeric settings (config.js): the server refuses to start with them
  const broken = [...new Set([...Object.keys(limits).filter((k) => !(limits[k] >= 0)), ...configErrors.map((e) => e.split('=')[0]).filter((k) => k in limits)])];
  for (const e of configErrors.filter((x) => !(x.split('=')[0] in limits) && !tp.errors.includes(x) && !(cf?.errors || []).includes(x) && !activePolicyFile().errors.includes(x) && !sanctionsConfigErrors.includes(x) && !ownerKeyError(x))) bad('settings', e, 'fix or unset it: the server refuses to start until then');
  // on probation (1.9.0) a server started with these settings applies the probation-bounded limits (ownertrust.js
  // probationEffective), as my_budget shows them: the rows say what is enforced, and the values set beside them (hands-on
  // review of the 1.9.0 release head, P3-1; the approval rule row too, 1.9.0 upgrade-path review)
  let bound = null;
  try { const ev0 = evaluateOwnerState(); const t0 = ownerTrust({ records: ev0.records }); if (t0?.probation && t0.shadow) bound = probationEffective(t0, ev0).limits ?? null; } catch { /* the owner state row says why */ }
  if (broken.length) bad('policy limits', `not a valid non-negative number: ${broken.join(', ')} (the server refuses to start)`, `set ${broken[0]} to a number, or unset it for the default`);
  else {
    const inForce = (k) => (bound && Number.isFinite(bound[k]) ? Math.min(bound[k], p[k]) : p[k]);
    const held = (names) => names.filter(([k]) => inForce(k) !== p[k]).map(([k, say]) => say(p[k]));
    const hm = held([['dailyLimitUsd', (v) => `daily ${usd(v)}`], ['perTxLimitUsd', (v) => `per-tx ${usd(v)}`], ['hardCapUsd', (v) => `hard cap ${usd(v)}`], ['microAllowanceUsd', (v) => `micro ${usd(v)}`]]);
    const hr = held([['maxTxPerHour', (v) => `${v} spends/h`], ['maxMicroPerHour', (v) => `${v} micro-payments/h`]]);
    const notApplied = (h) => (h.length ? ` · set: ${h.join(', ')}, not applied: the owner key is on probation` : '');
    const row = (h) => (h.length ? (l, d) => warn(l, d, 'see the owner trust row: nothing an unconfirmed owner key loosens or confirms applies while it is on probation') : ok);
    row(hm)('policy limits', `daily ${usd(inForce('dailyLimitUsd'))} · per-tx ${usd(inForce('perTxLimitUsd'))} · hard cap ${usd(inForce('hardCapUsd'))} · micro ${usd(inForce('microAllowanceUsd'))}${notApplied(hm)}`);
    row(hr)('velocity limits', `${inForce('maxTxPerHour')} spends/h · ${inForce('maxMicroPerHour')} micro-payments/h${notApplied(hr)}`);
    if (p.perTxLimitUsd > p.dailyLimitUsd) warn('per-tx limit', `${usd(p.perTxLimitUsd)} is above the daily limit ${usd(p.dailyLimitUsd)}`, 'lower LEEWAY_PER_TX_LIMIT_USD to at most LEEWAY_DAILY_LIMIT_USD');
  }
  const budgets = Object.entries(p.counterpartyLimits);
  const ignored = list(env.LEEWAY_COUNTERPARTY_LIMITS).length - budgets.length;
  if (ignored > 0) warn('counterparty budgets', `${ignored} malformed entr${ignored > 1 ? 'ies' : 'y'} ignored`, 'use name=usd pairs: LEEWAY_COUNTERPARTY_LIMITS="api.example.com=5,0xabc…=20"');
  ok('counterparty budgets', budgets.length ? budgets.map(([k, v]) => `${k} ${usd(v)}`).join(' · ') : 'none (LEEWAY_COUNTERPARTY_LIMITS)');
  ok('allow / deny lists', `${p.allowlist.length} allowed · ${p.denylist.length} denied`);
  // what the allowlist checks (LEEWAY_ALLOWLIST_PARTIES, 1.11, opt-in), in force: the anchored owner state (as a server
  // started now applies it), not this shell's environment; shown when an allowlist is set or the switch is on anywhere
  {
    const ap = allowlistPartiesInForce();
    const envOn = Boolean(p.allowlistParties);
    const empty = p.allowlist.length ? '' : ' · LEEWAY_ALLOWLIST is empty: it binds nothing until a list is set (or an agent has its own)';
    const where = ap.anchored ? 'anchored in the owner state' : ap.unreadable ? 'the owner state could not be read: this shell\'s setting' : 'not anchored yet: this shell\'s setting';
    // anchored on with no owner key, the Telegram owner chat alone confirms turning it off: `!`, as the circuit breaker
    // row (red team 1.11 owner state, F-5; RT-3)
    const tgOnly = ap.on && ap.anchored && ap.protectedBy === 'telegram';
    if (tgOnly) warn('allowlist parties', `in force: on (${where}${!envOn ? '; this shell does not set LEEWAY_ALLOWLIST_PARTIES' : ''}) · ${ap.note}. ${ALLOWLIST_PARTIES_COVERS}${empty}`, 'set an owner key (`leeway-mcp owner-key init`): then only the owner key turns it off (docs/POLICY.md)');
    // who turns it off (G-2: with an owner key, the owner key only; G-3: with nothing anchored that can confirm, say so)
    else if (ap.on) ok('allowlist parties', `in force: on (${where}${ap.anchored && !envOn ? `; this shell does not set LEEWAY_ALLOWLIST_PARTIES, and turning it off needs ${ap.protectedBy === 'owner_key' ? 'the owner key (a Telegram button does not)' : ap.protectedBy === 'probation' ? 'probation to be lifted first' : 'an owner confirmation'}` : ''}${ap.anchored && ap.protectedBy == null && ap.note && !/^not owner-protected/.test(ap.note) ? ` · ${ap.note}` : ''}). ${ALLOWLIST_PARTIES_COVERS}${empty}`);
    else if (envOn) warn('allowlist parties', `this shell sets LEEWAY_ALLOWLIST_PARTIES=on, but the owner state in force has it off: it applies once a server starts with it (a tightening, applied at once); a server your MCP client starts without it checks the counterparty only${empty}`, 'set LEEWAY_ALLOWLIST_PARTIES=on in the MCP client config env (and leeway.env / firewall.env) and restart them');
    else if (p.allowlist.length) ok('allowlist parties', `in force: off (LEEWAY_ALLOWLIST_PARTIES): the allowlist checks the counterparty only (the merchant host, the called contract, the payee of a plain transfer of a curated token; a swap on Leeway's own route as kyberswap). The other addresses a spend pays (an x402 pay-to, value a called contract passes on, a spender) are checked by the denylist, screening and the counterparty budgets, not by the allowlist; to bind them too, set LEEWAY_ALLOWLIST_PARTIES=on or add a policy-file rule counterparty not_in [...] (docs/POLICY.md)`);
    // an older version started while the switch was on: `!` until the owner acknowledges that record with the owner key
    // (`owner-state acknowledge-older`: ✓ for that record only), confirms a change on this version, or resets
    if (ap.older) { const r = olderAckRow(ap.older); if (r.ok) ok('allowlist parties', r.text); else warn('allowlist parties', r.text, r.fix); }
  }
  // recipient screening (sanctions.js): each list's date, and a warning once ANY list is older than 30 days (a fresh
  // custom list never hides a stale OFAC list)
  const sx = sanctionsStatus();
  if (!sx.enabled) warn('recipient screening', `off (${sx.why})`, 'unset LEEWAY_SANCTIONS to screen recipients against the bundled OFAC SDN list (docs/SCREENING.md)');
  else if (sx.broken) bad('recipient screening', `on, but the list cannot be used: ${sx.errors[0]} (every spend is refused and the server refuses to start)`, pinMismatchFix(sx.errors) ?? 'reinstall or update leeway-mcp, fix LEEWAY_SANCTIONS_FILE, or refresh it with `leeway-mcp sanctions update --out <file>`; LEEWAY_SANCTIONS=off turns screening off');
  else {
    // an extra list without LEEWAY_SANCTIONS_FILE_SHA256: say how to pin it (another file at that path would be used as it is)
    const lists = sx.lists.map((l) => `${l.list} list dated ${l.list_date} (${l.count} addresses, ${l.ageDays} day${l.ageDays === 1 ? '' : 's'} old${l.pinned ? ', pinned' : l.label === 'LEEWAY_SANCTIONS_FILE' ? `, not pinned: set LEEWAY_SANCTIONS_FILE_SHA256=${l.file_sha256} so another file is refused` : ''})`).join(' + ');
    // LEEWAY_SANCTIONS_ON_ERROR=open skipped the extra list: screening runs on the bundled list alone, and doctor says so
    if (sx.skipped.length) warn('recipient screening', `on · ${lists} · SKIPPED (LEEWAY_SANCTIONS_ON_ERROR=open): ${sx.skipped.map((x) => x.error).join('; ')}`, `${pinMismatchFix(sx.skipped.map((x) => x.error)) ?? 'fix LEEWAY_SANCTIONS_FILE, or refresh it with `leeway-mcp sanctions update --out <file>`'}; or unset LEEWAY_SANCTIONS_ON_ERROR to fail closed. Until then every spend records the skipped list in its ledger entry`);
    else if (sx.stale) warn('recipient screening', `on · ${lists} · stale: ${sx.staleLists.join(', ')}`, `a list older than ${sx.staleDays} days: lists change, so update leeway-mcp (the bundled OFAC SDN list), or run \`leeway-mcp sanctions update --out <file>\` and set LEEWAY_SANCTIONS_FILE (screening is a convenience, not legal compliance advice)`);
    else ok('recipient screening', `on · ${lists} · a listed counterparty or recipient is a hard deny`);
  }
  // the bundled malicious-address list (1.5.3): a separate row, so turning it off is visible
  if (sx.enabled && !sx.broken) {
    if (sx.malicious) ok('malicious-address list', `on · ${sx.malicious.count} addresses, snapshot ${sx.malicious.list_date} (${sx.malicious.sources.map((x) => `${x.name} ${x.published}`).join(', ')}) · a flagged counterparty or recipient is a deny`);
    else warn('malicious-address list', 'off (LEEWAY_MALICIOUS_LIST=off)', 'unset LEEWAY_MALICIOUS_LIST to deny payments to addresses the bundled sources flag as malicious (docs/SCREENING.md)');
  }
  const contracts = contractAllowlistText();
  if (strictContractCalls) ok('contract calls', `strict: calldata to a contract not on the allowlist asks you first · allowlist: ${contracts.length ? contracts.join(', ') : 'empty (LEEWAY_CONTRACT_ALLOWLIST)'}`);
  else warn('contract calls', `strict mode OFF (LEEWAY_STRICT_CONTRACT_CALLS=${env.LEEWAY_STRICT_CONTRACT_CALLS}): any $0 contract call passes as a micro-payment${contracts.length ? ` · allowlist: ${contracts.join(', ')}` : ''}`, 'unset LEEWAY_STRICT_CONTRACT_CALLS and list the contracts your agent needs in LEEWAY_CONTRACT_ALLOWLIST');
  // first payments to new recipients and allowance pins: shown only when set (unset, nothing changes)
  if (p.newRecipient && p.newRecipient !== 'off') ok('new recipients', `LEEWAY_NEW_RECIPIENT=${p.newRecipient}: a first payment to a counterparty you never approved, configured or named in a grant, session or mandate is ${p.newRecipient === 'deny' ? 'refused' : 'parked for you'}, whatever the amount`);
  // x402 / MPP pay-to look-alikes and seller pay-to changes (policy.js payToCheckOf, LEEWAY_X402_PAYTO_CHECK, env-only)
  if (p.x402PayTo === 'off') warn('x402 pay-to', 'off (LEEWAY_X402_PAYTO_CHECK=off): a pay-to that imitates an address this wallet paid, and a seller that changes its pay-to, are paid like any other pay-to (the look-alike check on addresses you approved or configured still holds those)', 'unset LEEWAY_X402_PAYTO_CHECK to have both held for you (docs/SCREENING.md, x402 pay-to)');
  else ok('x402 pay-to', `LEEWAY_X402_PAYTO_CHECK=${p.x402PayTo}${env.LEEWAY_X402_PAYTO_CHECK ? '' : ' (default)'}: a pay-to that imitates an address this wallet paid, one the same host was paid at, or a configured counterparty is ${p.x402PayTo === 'deny' ? 'refused' : 'held for you'}; a new pay-to of a seller paid before is held for you`);
  // the local-test switches for merchants and paid MCP servers, as for LEEWAY_WEBHOOK_ALLOW_LOOPBACK (hands-on review 1.11, N1)
  if (x402LoopbackAllowed(env)) warn('x402 merchants', 'LEEWAY_X402_ALLOW_LOOPBACK is on: x402 and MPP merchants on this machine are allowed, over plain http too (local testing only)', 'unset it outside tests and mock merchants');
  if (String(env.LEEWAY_PAID_MCP_LOCAL ?? '').trim().toLowerCase() === 'on') warn('paid MCP servers', 'LEEWAY_PAID_MCP_LOCAL is on: paid MCP servers on this machine or a private network are allowed (local testing only)', 'unset it outside tests and local paid MCP servers');
  const pins = approvePinsText();
  if (pins.length) ok('allowance pins', `an ERC-20 approve up to the pinned amount passes without you (unlimited, other spenders and plain wallets never): ${pins.join(', ')}`);
  if (p.requireApproval) ok('approval rule', 'every non-micro spend asks you first');
  else if (bound?.requireApproval) warn('approval rule', 'every non-micro spend asks you first · set: off (LEEWAY_REQUIRE_APPROVAL=false), not applied: the owner key is on probation', 'see the owner trust row: nothing an unconfirmed owner key loosens or confirms applies while it is on probation');
  else warn('approval rule', 'off: non-micro spends within limits pass without you (LEEWAY_REQUIRE_APPROVAL=false)', 'unset LEEWAY_REQUIRE_APPROVAL to approve every non-micro spend');

  // policy as code (LEEWAY_POLICY_FILE): only ever restricts
  const pf = activePolicyFile();
  if (!pf.file) ok('policy file', 'none (LEEWAY_POLICY_FILE): environment limits only');
  else if (pf.errors.length) bad('policy file', `${pf.file}: not loaded (the server refuses to start)`, `${pf.errors[0]}${pf.errors.length > 1 ? ` (+${pf.errors.length - 1} more: run \`leeway-mcp policy check\`)` : ''}`);
  else {
    const d = pf.doc;
    const effects = {};
    for (const r of d.rules) effects[r.effect] = (effects[r.effect] ?? 0) + 1;
    ok('policy file', `${pf.file} · ${d.rules.length} rule${d.rules.length === 1 ? '' : 's'}${d.rules.length ? ` (${Object.entries(effects).map(([k, v]) => `${v} ${k}`).join(', ')})` : ''} · sha256 ${d.sha256.slice(0, 16)}… · can only restrict${((n) => (n ? `, except ${n} rule${n === 1 ? '' : 's'} lifting the owner hold on payments from code (via sdk)` : ''))(d.rules.filter(liftsClientHold).length)}`);
    for (const r of d.rules.slice(0, 5)) ok('  rule', describeRule(r));
    if (d.rules.length > 5) ok('  rules', `… ${d.rules.length - 5} more: \`leeway-mcp policy check\``);
    for (const w of pf.warnings) warn('policy file', w, 'see docs/POLICY.md');
  }
  // x402 POST bodies (1.10 preview, x402-post.js): only when the flag or the host list is set, so a 1.9.0 setup reads as
  // before. Unset LEEWAY_X402_POST_HOSTS means no POST is sent at all; an entry that is not host[:port] never matches
  {
    const postOn = x402PostOn(env), hosts = postHosts(env);
    const malformed = hosts.filter((h) => { try { return new URL(`https://${h}`).host !== h; } catch { return true; } });
    if (postOn && !hosts.length) warn('x402 POST', 'preview on (LEEWAY_X402_POST) but LEEWAY_X402_POST_HOSTS is unset: no POST is sent at all (each is refused before anything is requested, and recorded)', 'list the merchant hosts a POST may go to, comma separated, host or host:port exactly as the URL names it, in the MCP client config env (a config file cannot set it)');
    else if (postOn) ok('x402 POST', `preview on: x402_pay and x402_quote send agent-written bodies (at most ${POST_BODY_MAX_BYTES / 1024} KiB, shown on the approval card, their SHA-256 bound and recorded) to ${hosts.length} listed host${hosts.length === 1 ? '' : 's'} only: ${hosts.slice(0, 8).join(', ')}${hosts.length > 8 ? ', …' : ''}`);
    else if (hosts.length) warn('x402 POST', `LEEWAY_X402_POST_HOSTS lists ${hosts.length} host${hosts.length === 1 ? '' : 's'} but the preview is off (LEEWAY_X402_POST): every request is a GET, the list is not used`, 'set LEEWAY_X402_POST=preview in the MCP client config env to send POST bodies, or remove the list');
    if (malformed.length) warn('x402 POST', `LEEWAY_X402_POST_HOSTS: ${malformed.slice(0, 4).map((h) => JSON.stringify(printable(h.slice(0, 80)))).join(', ')} ${malformed.length === 1 ? 'is' : 'are'} not host or host:port: never matched`, 'write each entry as the URL names its host (texel.example or api.example:8443), no scheme, path or wildcard');
    // re-review 1.10, R5: the check that sees POST arguments a tool does not declare runs inside the MCP SDK's call path;
    // a self-check proves the SDK passes calls through it. Shown only when it fails (then every POST is refused)
    const { postArgSelfCheck } = await import('./tools.js');
    const pc = await postArgSelfCheck();
    if (!pc.ok) bad('x402 POST', `the argument check is not in the MCP SDK's call path (${pc.why}): every x402 call that asks for POST is refused, and with LEEWAY_X402_POST off a method an agent passes cannot be seen (the call runs as a GET)`, 'install the @modelcontextprotocol/sdk version this leeway-mcp was released with (`npm ci` from its package-lock), or report the SDK version');
  }
  // x402 Endpoint Facts (LEEWAY_X402_INDEX): facts for policy-file rules (read on use, not here). Whoever serves it decides
  // whether those rules fire, so doctor names the source, the pinned key and a file other accounts may edit
  const ixs = indexSetting(env);
  const ixk = indexPubkey(env);
  if (!ixs) ok('x402 index', 'off (LEEWAY_X402_INDEX): x402_quote and x402_pay show no index facts; a policy-file rule on x402_index treats every fact as unknown (fail closed)');
  else if (ixs.error) warn('x402 index', `LEEWAY_X402_INDEX: ${ixs.error}: every fact is unknown (fail closed)`, 'use a local file or an https URL (docs/POLICY.md)');
  else {
    const signed = ixk?.key ? 'signature required (LEEWAY_X402_INDEX_PUBKEY)' : 'unsigned';
    if (ixk?.error) warn('x402 index', `${ixk.error}: every fact is unknown until it is fixed`, 'set the base64 SPKI Ed25519 key printed by community/x402-index/sign.mjs --keygen');
    else if (ixk?.key) ok('x402 index', `${ixs.kind} ${ixs.where} · ${signed} · facts for policy-file rules; an unavailable, stale or unsigned index means unknown facts`);
    else warn('x402 index', `${ixs.kind} ${ixs.where} · ${signed}: whoever serves this index can make your x402_index rules not fire`, 'point it only at a source you trust, and pin LEEWAY_X402_INDEX_PUBKEY so only a file the key holder signed counts');
    if (ixs.kind === 'file') { try { for (const w of readConfigFile(ixs.where, { what: 'x402 index', maxBytes: 16 * 1024 * 1024 }).warnings) warn('x402 index', w.replace('an untrusted file can only tighten settings', 'whoever can edit it decides what your x402_index rules see'), 'keep the index file inside your profile, writable only by you'); } catch { /* reported on use */ } }
    // the index itself, read as x402_quote reads it: a stale or unsigned index means every fact is unknown (fail closed)
    const li = await loadIndex({ env }).catch((e) => ({ status: 'unavailable', error: String(e?.message ?? e).slice(0, 120) }));
    const sigName = ixs.kind === 'file' ? `${path.basename(ixs.where)}.sig` : `${ixs.where}.sig`;
    const ageDays = li.status === 'ok' ? Math.floor((Date.now() - Date.parse(li.generated_at)) / 86_400_000) : 0;
    // rollback (x402index.js checkRollback): an index older than one already accepted from this source and key
    if (li.status === 'ok' && li.stale_code === 'rollback') warn('x402 index', `rolled back: generated_at ${li.generated_at} is older than ${li.newest_accepted_at}, already accepted from this source and key: every fact is unknown`, `the source serves an older index than before (check it); if the older one is meant, remove the record ${li.seen_file ?? 'x402-index-seen.json'} or wait for a newer index`);
    else if (li.status === 'ok' && li.stale_code === 'rollback_state') warn('x402 index', `${li.seen_file ?? 'x402-index-seen.json'} (newest index accepted per source) cannot be read: every fact is unknown`, 'repair the file or remove it (it is recreated; removing it forgets which indexes were accepted)');
    else if (li.status === 'ok' && Date.now() - Date.parse(li.generated_at) > STALE_MS) warn('x402 index', `stale: generated_at ${li.generated_at} (${ageDays} days ago, limit ${STALE_MS / 86_400_000}): every fact is unknown`, 'rebuild or refresh the index (community/x402-index) and sign it again if a key is pinned');
    else if (li.status === 'unverified' && li.error_code === 'no_signature') warn('x402 index', `signature required (LEEWAY_X402_INDEX_PUBKEY) but ${sigName} is missing: every fact is unknown`, 'sign the index with community/x402-index/sign.mjs and publish the .sig next to it');
    else if (li.status !== 'ok') warn('x402 index', `${li.status}: ${li.error ?? 'cannot be read'}: every fact is unknown`, 'fix the source, or unset LEEWAY_X402_INDEX if no policy rule uses x402_index');
    else ok('x402 index', `read: ${li.count} endpoints, generated_at ${li.generated_at} (${ageDays} days ago)${li.signed ? ', signature verified' : ''}; not older than the newest accepted from this source (rollback check)`);
    if (li.status === 'ok' && li.seen_write_error) warn('x402 index', `${li.seen_file} could not be written: the rollback check keeps the newest index in memory only, per process`, 'make the state folder writable by this user');
  }
  for (const r of activePolicyFile().doc?.rules ?? []) if (r.when?.x402_index && r.effect === 'allow') warn('policy file', `rule "${r.name}": an allow rule on x402_index changes nothing`, 'use needs_approval or deny for rules on index facts');

  // execution
  const unknown = list(env.LEEWAY_EXECUTION_CHAINS ?? 'base-sepolia').filter((c) => !CHAINS[c]);
  if (unknown.length) warn('execution chains', `unknown, ignored: ${unknown.join(', ')}`, `valid names: ${CHAIN_NAMES.join(', ')}`);
  // the startup banner says the same: execution needs a wallet to sign with
  // a remote signer (privy, turnkey, a Safe with such a key) signs without a key on this machine
  const hasWallet = (() => { try { return Boolean(loadAccount()) || (!['local', 'smart'].includes(activeSigner().name) && !signerProblem(activeSigner())); } catch { return false; } })();
  const noWallet = hasWallet ? '' : keystoreRefUnused() ? ' · no wallet in this environment (the agent key is in the OS keystore: see the wallet row), so nothing can sign' : ' · no wallet yet, so nothing can sign (`leeway-mcp init-wallet`)';
  // with LEEWAY_EXECUTION on, a server started with these settings may still have execution off: the owner state in force
  // (anchored with it off, or the probation bound of a state anchored after a reset or on a used ledger) keeps it off
  let execOff = null;
  if (execution.enabled) {
    try {
      const ev1 = evaluateOwnerState(); const t1 = ownerTrust({ records: ev1.records });
      const eff1 = t1?.probation && t1.shadow ? probationEffective(t1, ev1) : ev1.effective;
      if (eff1?.execution && eff1.execution.enabled !== true) execOff = t1?.probation && t1.shadow && t1.shadow.execution?.enabled !== true ? PROBATION_EXECUTION_OFF : 'LEEWAY_EXECUTION is on here, but the anchored owner state keeps execution off (the owner state row says what is held and how the owner confirms it)';
    } catch { /* the owner state row says why */ }
  }
  // a profile that can sign with execution off (DX walkthrough 1.10, F1): a read-only install's LEEWAY_EXECUTION=off kept
  // after the profile was widened. The agent sees the signing tools and every call is refused
  const signingTools = tp.errors.length ? [] : tp.tools.filter((t) => SIGNING_TOOLS.includes(t));
  if (!execution.enabled && signingTools.length) warn('execution', `off (LEEWAY_EXECUTION=off), but the tool profile lists ${signingTools.join(', ')}: the agent sees ${signingTools.length > 1 ? 'them' : 'it'}, and every call is refused ("execution is turned off")`, `to let the agent pay or sign, remove LEEWAY_EXECUTION=off from the env block of the Leeway entry in your MCP client config (\`npx -y leeway-mcp setup\` asks to) and restart the client; once Leeway has started on this state folder, that change is held until you confirm it (\`leeway-mcp owner-key changes\`). To stay read-only, set LEEWAY_PROFILE=readonly instead`);
  else if (!execution.enabled) ok('execution', 'off (LEEWAY_EXECUTION=off): no tool can sign');
  else if (execOff) warn('execution', `off: no tool can sign · ${execOff}`, 'see the owner trust and owner state rows');
  else if (!execution.chains.length) warn('execution', 'on, but no chain enabled', 'set LEEWAY_EXECUTION_CHAINS=base-sepolia');
  else {
    const mains = execution.chains.filter((c) => !CHAINS[c].testnet);
    if (mains.length) warn('execution', `${execution.chains.join(', ')} · MAINNET enabled: ${mains.join(', ')}${noWallet}`, 'real funds move on mainnet; keep LEEWAY_EXECUTION_CHAINS=base-sepolia until your limits are proven');
    else ok('execution', `${execution.chains.join(', ')} (testnet only)${noWallet}`);
  }
  // what an MCP client starts Leeway with (DX walkthrough 1.10, F5): a doctor run in a shell has the shell's environment,
  // not the client's, and the rows above describe the shell. The Leeway entries of the client configs setup knows are
  // read (never written), merged with the same config file, and a setting that changes what the agent can do is named
  // when the entry's value differs. `doctor --client <file>` runs doctor with that entry's env
  if (env === process.env) {
    let entries = [];
    try { entries = clientEnvs(setupTargets({ project: process.cwd() })); } catch { entries = []; }
    entries.push(...claudeCodeHere().map((x) => ({ client: x.client, file: x.file, entry: x.label, env: x.env, claudeJson: true })));
    let values = {};
    try { const r = cf?.file ? readConfigFile(cf.file) : null; if (r?.text != null && !r.errors.length) values = parseConfig(r.text, cf.file).values; } catch { values = {}; }
    const shell = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('LEEWAY_')));
    for (const c of entries) {
      // an unknown LEEWAY_* name in that entry's env block (F9): named here, as `doctor --client` names it
      { const cv = caseVariantKeys(c.env ?? {}); if (cv.length) warn('client config', `"${c.entry}" in ${c.file} sets ${unknownText(cv)} not in capitals: Windows applies ${cv.length === 1 ? 'it' : 'them'}, macOS and Linux ignore ${cv.length === 1 ? 'it' : 'them'}`, `write the name in capitals in that file; \`leeway-mcp doctor --client ${c.file}\` shows the rows as that client starts Leeway`); }
      { const u = unknownEnvKeys(c.env ?? {}); if (u.length) warn('client config', `"${c.entry}" in ${c.file} sets ${unknownText(u)}: no Leeway setting, ignored (the default applies)`, `rename it in that file to the setting you meant, or remove it; \`leeway-mcp doctor --client ${c.file}\` shows the rows as that client starts Leeway`); }
      let mine;
      try { const m = effectiveEnv(c.env, values); if (m.status.errors.length) continue; mine = m.env; } catch { continue; }
      const diffs = [];
      for (const k of CLIENT_DIFF_KEYS) {
        const a = k === 'LEEWAY_EXECUTION_CHAINS' || k === 'LEEWAY_POLICY_FILE' ? String(shell[k] ?? (k === 'LEEWAY_EXECUTION_CHAINS' ? 'base-sepolia' : '')).trim() : readSetting(k, shell);
        const b = k === 'LEEWAY_EXECUTION_CHAINS' || k === 'LEEWAY_POLICY_FILE' ? String(mine[k] ?? (k === 'LEEWAY_EXECUTION_CHAINS' ? 'base-sepolia' : '')).trim() : readSetting(k, mine);
        const sa = typeof a === 'string' ? a || 'none' : showSetting(k, a), sb = typeof b === 'string' ? b || 'none' : showSetting(k, b);
        if (sa !== sb) diffs.push({ k, here: sa, there: sb });
      }
      if (!diffs.length) continue;
      const theirTools = readSetting('LEEWAY_PROFILE', mine);
      const theirSigning = theirTools.errors?.length ? [] : theirTools.tools.filter((t) => SIGNING_TOOLS.includes(t));
      const offThere = readSetting('LEEWAY_EXECUTION', mine) === false && theirSigning.length > 0;
      const where = `"${c.entry}" in ${c.file}`;
      warn('client config', `${where} starts Leeway with ${diffs.map((d) => `${d.k} ${d.there} (here: ${d.here})`).join(', ')}: the rows above describe the environment this doctor runs in, not that client's${!c.claudeJson ? '' : /\(local/.test(c.entry) ? `. Claude Code starts this entry, not the project's .mcp.json, when both name a server "${c.entry.split(' ')[0]}" (local scope comes first)` : `. Claude Code starts this entry in every project without a "${c.entry.split(' ')[0]}" server of its own`}${offThere ? `. With LEEWAY_EXECUTION off there, the agent sees ${theirSigning.join(', ')} and every call is refused` : ''}`, `${c.claudeJson ? `replace it: \`claude mcp remove ${c.entry.split(' ')[0]} -s ${/\(local/.test(c.entry) ? 'local' : 'user'}\`, then the \`claude mcp add\` line \`npx -y leeway-mcp setup\` prints` : `check what that client runs: \`leeway-mcp doctor --client ${c.file}\``}${offThere ? '; to let the agent pay, remove LEEWAY_EXECUTION=off from that entry (`npx -y leeway-mcp setup` asks to) and restart the client' : ''}`);
    }
  }
  // no public Avalanche RPC answers eth_simulateV1 with state overrides: nothing leaving can be traced, the simulation's
  // verdict is REVIEW, and the executor parks every REVIEW for a human, so every transaction asks the owner, plain AVAX
  // transfers included (fail closed; the same gap as HyperEVM's public RPC)
  if (execution.chains.includes('avalanche') && !CHAINS.avalanche.rpcOverride) warn('avalanche', 'no public RPC supports eth_simulateV1; every transaction will need a human, plain AVAX transfers too', 'expected: on the public RPC every transaction on avalanche asks you first; use a keyed RPC that supports simulation (LEEWAY_RPC_AVALANCHE) for automatic decisions');
  else if (execution.chains.includes('avalanche')) ok('avalanche', 'LEEWAY_RPC_AVALANCHE is set: transactions are decided automatically only if that node answers eth_simulateV1 (otherwise every transaction needs a human)');
  // HyperEVM's public RPC (rpc.hyperliquid.xyz/evm) answers eth_simulateV1 with "Method not found" (checked 2026-12-23): the
  // same fail-closed outcome, unless LEEWAY_RPC_HYPEREVM points at a node that simulates
  if (execution.chains.includes('hyperevm') && !CHAINS.hyperevm.rpcOverride) warn('hyperevm', 'the public RPC does not support eth_simulateV1; every transaction will need a human, plain HYPE transfers too', 'expected: every transaction on hyperevm asks you first (without eth_simulateV1 nothing leaving can be traced). LEEWAY_RPC_HYPEREVM can point at a node that answers eth_simulateV1');
  else if (execution.chains.includes('hyperevm')) ok('hyperevm', 'LEEWAY_RPC_HYPEREVM is set: transactions are decided automatically only if that node answers eth_simulateV1 (otherwise every transaction needs a human)');
  // x402: the networks x402_pay can sign on with these chains, and the asset each one pays (Robinhood Chain: USDG, not USDC)
  if (execution.enabled) {
    const x402 = execution.chains.filter((c) => X402_USDC[c]);
    const other = x402.filter((c) => pinSymbol(X402_USDC[c]) !== 'USDC');
    if (x402.length) ok('x402 networks', `${x402.map((c) => `${c} (${pinSymbol(X402_USDC[c])})`).join(', ')}${other.length ? `; ${other.map((c) => `${c} pays ${pinSymbol(X402_USDC[c])} (${X402_USDC[c].name}) at ${X402_USDC[c].address}, exact only, counted at $1 like USDC`).join('; ')}` : ''}`);
  }

  // pluggable signer (signers/): which one, its non-secret identifiers, and whether it can be reached; never a credential
  const signer = activeSigner();
  if (!['local', 'smart'].includes(signer.name)) {
    const problem = signerProblem(signer);
    if (problem) bad('signer', `${signer.name}: ${problem}`, 'fix the signer settings in the MCP client config env (docs/SIGNERS.md)');
    else {
      const info = signer.describe();
      const idsOf = (resolved = null) => Object.entries(info).filter(([k, v]) => k !== 'signer' && !(k === 'account' && resolved && String(v).toLowerCase() === String(resolved).toLowerCase())).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join('|') : v}`).join(' · ');
      const ids = idsOf();
      const chain = signer.chains?.[0] ?? execution.chains[0] ?? 'base-sepolia';
      // --health never contacts the provider (a health check must not depend on, or leak to, a remote API)
      if (health) ok('signer', `${signer.name} · ${ids} (account not resolved: --health)`);
      else {
        // the resolved address once: a configured account that is the same address is not repeated (release review P3-7)
        try { const addr = await within(signer.getAddress(chain), 8000); const rest = idsOf(addr); ok('signer', `${signer.name} · account ${addr}${rest ? ` · ${rest}` : ''}`); }
        catch (e) { warn('signer', `${signer.name} · ${ids} · account unresolved (${e.message})`, 'check the provider credentials and that its API is reachable'); }
        // the signer check: credentials shape and connectivity, provider-side controls (owner, policies, delegate,
        // allowance, API key) read without signing anything (signers/*.probe); never with --health
        if (typeof signer.probe === 'function') {
          let checks = [];
          try { checks = await within(signer.probe(chain), 20000); } catch (e) { warn('signer check', `${signer.name}: could not run (${e.message})`, 'check the provider API and the RPC for the signer chain'); }
          for (const c of checks) (c.status === 'bad' ? bad : c.status === 'warn' ? warn : ok)('signer check', c.text, c.fix);
        }
        // a signer's own checks (safe-roles: the Roles modifier's code is a proxy of the Roles v2 contract, not a deprecated one)
        if (typeof signer.check === 'function') {
          try { for (const w of (await within(signer.check(chain), 8000))?.warnings ?? []) warn('signer', w, 'docs/SIGNERS.md, section safe-roles'); }
          catch (e) { warn('signer', `${signer.name}: its own check did not run (${e.message})`, 'retry when the RPC is reachable'); }
        }
      }
      if (signer.chains && !signer.chains.every((c) => execution.chains.includes(c))) warn('signer chain', `${signer.chains.join(', ')} is not in LEEWAY_EXECUTION_CHAINS (${execution.chains.join(', ') || 'none'})`, `add ${signer.chains.join(',')} to LEEWAY_EXECUTION_CHAINS, or nothing can be signed`);
      if (signer.capabilities.proposes) ok('safe proposals', `${signer.open().length} open (proposed, not spent until executed)`);
    }
  }
  // wallet: address and where the key comes from, never the key
  let account = null;
  try { account = loadAccount(); } catch (e) { bad('wallet', e.message, keyStore.mode === 'os' ? `run \`leeway-mcp key status\`: with ${KEYSTORE_ENV}=os nothing signs until the OS keystore answers (no fallback to a plain file; ${KEYSTORE_DOCS})` : 'fix LEEWAY_AGENT_KEY or the key file, or move the file away and run `leeway-mcp init-wallet`'); }
  if (account) {
    const from = account.keySource === 'env' ? 'LEEWAY_AGENT_KEY' : account.keySource === 'os' ? `the OS keystore (${account.keyStore})` : keyFile;
    if (accountMode === 'smart' && health) ok('wallet', `smart · owner ${account.address} · key from ${from} (address not resolved: --health)`);
    else if (accountMode === 'smart') {
      try { ok('wallet', `smart ${await within(agentAddress(execution.chains[0] || 'base-sepolia'), 8000)} · owner ${account.address} · key from ${from}`); }
      catch (e) { warn('wallet', `smart · owner ${account.address} · smart account address unresolved (${e.message})`, 'check RPC reachability for the first execution chain'); }
    } else ok('wallet', `eoa ${account.address} · key from ${from}`);
    // a plain key next to a keystore reference: two agent keys, and this process signs with the plain one (P3-5)
    const ksRef = account.keySource === 'os' ? null : keystoreRefUnused();
    if (ksRef) warn('wallet', `a second agent key is in the OS keystore (${ksRef.address ?? 'address unknown'}, reference ${ksRef.file}); this process signs with ${account.address} from ${from}`, `if the funded wallet is the keystore one, ${KEYSTORE_SELECT.replace('; do not run `init-wallet`, which would make a second, empty wallet', '')} and move the plain key file away`);
  } else if (!rows.some((r) => r[1] === 'wallet') && !rows.some((r) => r[1] === 'signer' && r[0] === '✓')) {
    // the agent key is in the OS keystore, but this process does not read it (P3-5): never "run init-wallet"
    const ksRef = keystoreRefUnused();
    if (ksRef) warn('wallet', `none in this environment: ${keystoreRefText(ksRef)}`, KEYSTORE_SELECT);
    else if (execution.enabled) warn('wallet', 'none: read-only mode', keyStore.mode === 'os' ? `no key in the OS keystore yet (${KEYSTORE_ENV}=os): run \`leeway-mcp key import --from-file <key file>\` or \`leeway-mcp init-wallet\`, then fund the address with a small amount` : 'run `leeway-mcp init-wallet`, then fund the address with a small amount');
    else ok('wallet', 'none: read-only mode');
  }
  // where the agent key rests (keystore.js, docs/KEYSTORE.md): the OS keystore keeps it out of files that backups, sync
  // tools and scanners read. Hygiene, not a boundary: in a container or as its own OS user, isolation is what counts
  if (keyStore.mode === 'os') {
    if (fs.existsSync(keyFile)) warn('agent key', `read from the OS keystore, but a plain key file is still on disk: ${keyFile}`, `delete it once \`leeway-mcp key status\` checks out (or import it again with --delete-source)`);
    else if (account?.keySource === 'os') ok('agent key', `in the OS keystore (${account.keyStore}), reference ${keystoreMetaFile}${process.platform === 'win32' ? ' (it holds the key encrypted for this Windows user: deleting it deletes the key)' : ''}: hygiene, not a boundary (anything running as this OS user can ask the keystore too)`);
  } else if (account && (account.keySource === 'file' || account.keySource === 'env')) {
    const iso0 = isolationSignals({ env });
    const avail = createKeystore({ env }).available();
    if (!iso0.container && !iso0.separateUser && avail.ok) warn('agent key', `plain text in ${account.keySource === 'env' ? 'LEEWAY_AGENT_KEY (the client config)' : keyFile}`, `move it into the OS keystore: \`leeway-mcp key import --from-file <key file> --delete-source\`, then set ${KEYSTORE_ENV}=os in the client config env (${KEYSTORE_DOCS})`);
  }

  // per-chain RPC overrides (LEEWAY_RPC_<CHAIN>): which chains read and send elsewhere, host and port only
  if (RPC_OVERRIDDEN.length) ok('rpc override', RPC_OVERRIDDEN.map((c) => `${c} → ${rpcHost(CHAINS[c].rpc)} (${RPC_ENV[c]})`).join(' · '));
  // RPC per enabled chain (not with --health: a health check never depends on a remote RPC)
  if (execution.enabled && !health) {
    await Promise.all(execution.chains.map(async (c) => {
      const t = Date.now();
      try {
        const id = Number(await within(rpc(c, 'eth_chainId'), 5000));
        if (id === CHAINS[c].id) ok(`rpc ${c}`, `chainId ${id} · ${Date.now() - t} ms`);
        else bad(`rpc ${c}`, `chainId ${id}, expected ${CHAINS[c].id}`, `${new URL(CHAINS[c].rpc).host} serves the wrong chain`);
      } catch (e) { bad(`rpc ${c}`, `${new URL(CHAINS[c].rpc).host} unreachable: ${e.message}`, 'check your network or firewall; signing on this chain fails until the RPC answers'); }
    }));
  }

  // approval channel
  const tg = env.LEEWAY_TELEGRAM_BOT_TOKEN, chat = env.LEEWAY_TELEGRAM_CHAT_ID, hook = env.LEEWAY_APPROVAL_WEBHOOK;
  if (tg && !chat) bad('telegram', `bot token ${mask(tg)} set, chat id missing`, 'send your bot any message, then set LEEWAY_TELEGRAM_CHAT_ID to your chat id');
  else if (!tg && chat) bad('telegram', 'chat id set, bot token missing', 'set LEEWAY_TELEGRAM_BOT_TOKEN to the token from @BotFather');
  else if (tg && health) ok('telegram', `→ chat ${chat} · token ${mask(tg)} (not probed: --health)`);
  else if (tg) {
    try {
      const r = await within(fetch(`https://api.telegram.org/bot${tg}/getMe`, { signal: AbortSignal.timeout(5000) }).then((x) => x.json()), 6000);
      if (r.ok) ok('telegram', `@${r.result.username} → chat ${chat} · token ${mask(tg)}`);
      else bad('telegram', `getMe rejected token ${mask(tg)}: ${r.description}`, 'copy the token again from @BotFather');
    } catch (e) { warn('telegram', `api.telegram.org unreachable (${e.message}) · token ${mask(tg)}`, 'check your network; until then approvals work from the CLI'); }
  }
  // whom this process trusts on the network (red team 1.9.0 pass 2): TLS checks off, an extra certificate authority, or
  // a proxy Node's fetch uses. Any of them lets another machine answer the Telegram owner chat's updates (a forged press
  // approves, or confirms an owner key on probation), the RPCs and the merchants. A planted MCP client entry is enough
  {
    const envProxy = Object.entries(env).some(([k, v]) => (k.toUpperCase() === 'NODE_USE_ENV_PROXY' && String(v ?? '').trim() && String(v).trim() !== '0') || (k.toUpperCase() === 'NODE_OPTIONS' && /--use-env-proxy\b/.test(String(v ?? ''))));
    const found = Object.entries(env).filter(([k, v]) => netTrustRisk(k, v) && (!/^(HTTPS?|ALL)_PROXY$/i.test(k) || envProxy)).map(([k, v]) => `${k}=${/^(HTTPS?|ALL)_PROXY$/i.test(k) ? showUrl(String(v)) : String(v).slice(0, 80)}`);
    if (envProxy && !found.some((x) => /^NODE_USE_ENV_PROXY=/i.test(x))) found.push('NODE_OPTIONS --use-env-proxy');
    // TLS checks off is a ✗ (exit 1): every connection can be answered by anyone on the path; the server still starts
    // (owner decision on red team 1.9.0 pass 2, F1), and setup removes the key by default
    const tlsOff = Object.entries(env).some(([k, v]) => k.toUpperCase() === 'NODE_TLS_REJECT_UNAUTHORIZED' && String(v ?? '').trim() === '0');
    if (found.length) (tlsOff ? bad : warn)('network trust', `${found.join(' · ')}: another machine can read and answer what Leeway sends to the Telegram owner chat, the RPCs and the merchants`, 'if you did not set these yourself (a proxy or certificate your network requires), something else did (an agent, or a repository you cloned): remove them from the MCP client config env and restart the client; see docs/AGENT_PROOF.md');
  }
  if (hook) {
    // the sender's own checks (outbound.js): https, a public host, no credentials in the URL
    const why = urlError(hook, { allowLoopback: loopbackAllowed(env) });
    const shown = showUrl(hook);
    if (why === 'not a valid URL') bad('approval webhook', 'LEEWAY_APPROVAL_WEBHOOK is not a valid URL', 'set it to the full https URL of your receiver');
    else if (why) bad('approval webhook', / is not https$/.test(why) ? `${shown} is not https` : `${shown} refused: ${why}`, 'use an https URL on a public host (LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on allows this machine): Leeway refuses to send to it');
    else if (!env.LEEWAY_APPROVAL_WEBHOOK_SECRET) warn('approval webhook', `${shown} · unsigned`, 'set LEEWAY_APPROVAL_WEBHOOK_SECRET so the receiver can verify X-Leeway-Signature');
    else if (env.LEEWAY_APPROVAL_WEBHOOK_SECRET.length < 16) warn('approval webhook', `${shown} · secret shorter than 16 chars`, 'use a long random secret: LEEWAY_APPROVAL_WEBHOOK_SECRET=$(openssl rand -hex 32)');
    else ok('approval webhook', `${shown} · HMAC-signed with timestamp (X-Leeway-Signature-256) · notifies only, cannot decide`);
  }
  // the decision page of chat-client links (the MCP Apps card preview and the elicitation preview): their own shared
  // check, the loopback challenge included
  let cardPage = null;
  if (mcpAppsSetting(env).preview || elicitSetting(env).on) { try { cardPage = await checkDecisionPage(); } catch { cardPage = 'the check failed'; } }
  const linkChannels = channelChecks(env, { ok, warn, bad }, { cardPage });
  // the Owner Console (preview): no row unless LEEWAY_CONSOLE is set; never a token or a key (ownerconsole/doctor.js)
  await ownerConsoleChecks(env, { ok, warn, bad }, { health });
  // without an owner key (and without the opt-out) the CLI refuses to approve (1.3.0): say so instead of "CLI only" alone
  const cliNeedsKey = !ownerKeyConfigured() && !unkeyedOwnerActions();
  // the decision page reached from the chat client (the card preview, the elicitation preview) is a channel too: when its
  // check passed, the row names it instead of "CLI only"
  const chatPage = cardPage == null ? [mcpAppsSetting(env).preview && 'the MCP Apps card', elicitSetting(env).on && 'the chat-client prompt'].filter(Boolean) : [];
  if (!tg && !chat && !hook && !linkChannels.length && chatPage.length) warn('approval channel', `your own decision page from ${chatPage.join(' and ')} (preview), and \`leeway-mcp approve <id>\` on this machine; nothing tells you about a request while the chat is closed`, 'set LEEWAY_TELEGRAM_BOT_TOKEN + LEEWAY_TELEGRAM_CHAT_ID to approve from your phone, or Slack / Discord / email with decision links');
  else if (!tg && !chat && !hook && !linkChannels.length) warn('approval channel', cliNeedsKey ? 'CLI only, and the CLI needs an owner key: `leeway-mcp approve <id>` is refused until you run `leeway-mcp owner-key init` in your own terminal, so nothing can approve a payment yet' : 'CLI only: `leeway-mcp approve <id>` on this machine', `${cliNeedsKey ? 'run `leeway-mcp owner-key init` in your own terminal (then restart your MCP client), and ' : ''}set LEEWAY_TELEGRAM_BOT_TOKEN + LEEWAY_TELEGRAM_CHAT_ID to approve from your phone, or Slack / Discord / email with decision links`);

  // the ledger head pinned in the Telegram owner chat (tganchor.js), read (never written) before the ledger head row, which
  // compares the ledger with it; not with --health (nothing leaves the machine)
  let tga = null;
  if (tg && chat && !health) { try { const { checkAnchor } = await import('./tganchor.js'); tga = await checkAnchor(); } catch (e) { tga = { state: 'unreachable', detail: e.message }; } }
  // ledger and approvals store
  const v = verifyLedger();
  if (v.ok) ok('ledger', `${v.file} · ${v.entries} entries · chain intact · head ${v.head.slice(0, 12)}…`);
  else bad('ledger', `${v.file} · broken at seq ${v.firstBadSeq}: ${v.error}`, `entry ${v.firstBadSeq} was edited, removed or reordered; restore the file from a backup and never edit it by hand`);
  // the chain cannot see a truncated or rebuilt file; the head marker (only ever moves forward) can
  const rw = typeof ledger.ledgerRewind === 'function' ? ledger.ledgerRewind() : { rewound: false };
  if (rw.rewound) bad('ledger head', `${rw.detail}: no approval can be used and no grant, session or intent mandate covers anything until this is resolved`, rw.fix ?? 'restore the ledger from a backup, or run `leeway-mcp ledger acknowledge-rewind` in a terminal; then restart the server');
  else {
    const head = typeof ledger.ledgerHead === 'function' ? ledger.ledgerHead() : null;
    const legacy = head?.seq === 0 ? [head.legacyGrants && `${head.legacyGrants} grant(s)`, head.legacyApprovals && `${head.legacyApprovals} approved request(s)`].filter(Boolean) : [];
    if (head?.seq === 0) ok('ledger head', `head marker created on first start (empty ledger) (${head.at?.slice(0, 16).replace('T', ' ')} UTC)${legacy.length ? ` · ${legacy.join(' and ')} from before 0.7.5 carry no ledger entry and stay usable until they expire` : ''}`);
    // the marker is written after every append: one behind the ledger means a write of ledger.head.json failed (a full
    // disk, permissions) and a rewind to an entry after it would not be seen until it is written again (review 1.5.0 P3-10)
    else if (head && v.ok && Number.isInteger(v.entries) && head.seq < v.entries) warn('ledger head', `entry ${head.seq}, but the ledger has ${v.entries} entries: the head marker is ${v.entries - head.seq} behind (ledger.head.json could not be written?); a truncation back to entry ${head.seq} would not be detected`, 'check free disk space and that this user can write ledger.head.json next to the ledger; the next spend writes it again');
    else if (head) ok('ledger head', `entry ${head.seq} · matches the ledger${head.acknowledged ? ' · reset by `ledger acknowledge-rewind`' : ''}`);
  }
  // LEEWAY_LEDGER_ROTATE_MB (hands-on review 1.10, F7): a row only when it is set; below 1 MB it is ignored (no rotation)
  {
    const rs = ledgerRotateSetting(env);
    if (rs.warning) warn('ledger rotation', rs.warning, LEDGER_ROTATE_FIX);
    else if (!rs.error && rs.mb > 0) ok('ledger rotation', `the active ledger file is rotated into a segment at ${rs.mb} MB (LEEWAY_LEDGER_ROTATE_MB); a rotated ledger needs \`leeway-mcp ledger join\` before going back to 1.9.x`);
  }
  // LEEWAY_LEDGER_VERIFY_THREADS set but none of 0 to 16 or auto: it means off, as documented; a row says so (hands-on
  // review 1.10, F8: 17, 1.5, -1, max or atuo were silent)
  {
    const vt = verifyThreadsSetting(env);
    if (vt.ignored) warn('ledger verify threads', `LEEWAY_LEDGER_VERIFY_THREADS=${printable(String(vt.raw).trim()).slice(0, 24)} is not 0 to 16 or auto: treated as 0, the ledger is verified on the main thread alone`, 'set a whole number from 1 to 16, or auto (min(4, CPUs - 1)); 0 or unset keeps it off');
  }
  if (tga) {
    const local = 'the ledger head is checked against the local copies only, which the same OS user can rewrite';
    if (tga.state === 'checked') ok('telegram anchor', `${tga.detail} in the owner chat · ${rw.rewound && rw.kind === 'telegram' ? 'the ledger does NOT match it (ledger head row)' : 'the ledger matches it'} · out of band, unless the agent can read the bot token (docs/AGENT_PROOF.md)`);
    else if (tga.state === 'unreachable') warn('telegram anchor', `not read (${tga.detail}): ${local}`, 'check your network; a running server retries every 5 minutes');
    else if (tga.state === 'none') warn('telegram anchor', `${tga.detail}: no ledger head is pinned yet`, 'start the server: it pins the ledger head in the owner chat after the first ledger entry (in a group, the bot needs the right to pin messages). Keep that message pinned');
    else if (tga.state === 'unverified') warn('telegram anchor', `${tga.detail}: ${local}`, 'the server pins a new anchor at its next start; if you did not change the bot token or pin that message, see docs/AGENT_PROOF.md');
    else if (tga.state === 'foreign') warn('telegram anchor', `${tga.detail}: ${local}`, 'give each install its own Telegram bot (docs/AGENT_PROOF.md)');
    else if (tga.state === 'held') warn('telegram anchor', `${tga.detail}: ${local}`, 'confirm or undo the held Telegram change (owner change rows)');
  }
  // the pending-spend journal (policy.js journalSpend): spends made while the ledger lock was busy, not in the ledger yet;
  // a line that cannot be read stops spending until the owner checks it
  const js = typeof ledger.journalStatus === 'function' ? ledger.journalStatus() : null;
  if (js?.problem) bad('spend journal', js.problem.replace(/^the pending-spend journal \([^)]*\) /, `${js.file} `).replace(/: compare the line\(s\) with .*$/, ''), `compare the line(s) with the wallet's recent transactions (a spend the ledger lacks is not counted in today's limits); the next ledger write moves readable spends into the ledger and unreadable lines into ${js.setAsideFile}. Once checked, move that file out of the folder and spending resumes`);
  // the reservations file (policy.js claimsStatus): one that cannot be read stops spending and approvals; a payment
  // authorization that left the process (markSent) with no recorded outcome counts against the limits until it is a spend
  const cs = typeof ledger.claimsStatus === 'function' ? ledger.claimsStatus() : null;
  if (cs?.problem) bad('reservations file', `${cs.problem.replace(/\. It may hold a payment that was sent.*$/s, '')}: spending and approvals stop meanwhile`, `compare the reservations in it with the wallet's recent transactions (a payment sent and not in the ledger counts nowhere else), then move ${cs.file} out of the folder and spending resumes`);
  if (cs?.sent.length) {
    const total = cs.sent.reduce((s, p) => s + p.usd, 0);
    warn('sent payments', `${cs.sent.length} payment authorization(s), ${usd(total)}, sent with no recorded outcome (oldest ${cs.sent.map((p) => p.sentAt).sort()[0].slice(0, 16).replace('T', ' ')} UTC), held in ${cs.file}: they count against the limits now and become ledger spends at the first ledger write 10 minutes after their send`, 'nothing to do: the next server or CLI write records them; to see what the merchant settled, check the wallet\'s recent transactions');
  }
  const inLedger = !cs?.problem && !cs?.sent.length;
  if (js?.pending.length) {
    const total = js.pending.reduce((s, p) => s + (Number(p.usd) || 0), 0);
    warn('pending spends', `${js.pending.length} spend(s), ${usd(total)}, made while the ledger was locked wait in ${js.file} (oldest ${js.pending.map((p) => p.at).sort()[0].slice(0, 16).replace('T', ' ')} UTC): they count against the limits now and move into the ledger with the next write`, 'nothing to do if this clears on its own; if it stays, check which process holds ledger.jsonl.lock');
  } else if (js) ok('pending spends', inLedger ? 'none (every spend is in the ledger)' : 'none in the journal (see the reservations rows)');
  // the look-alike check knows an x402 / MPP pay-to from its spend entries, which record it since 1.1.0: entries written
  // before carry the merchant host only (release review P2-1)
  if (v.ok && typeof ledger.ledgerSnapshot === 'function') {
    const snap = ledger.ledgerSnapshot();
    const noPayTo = snap.ok ? snap.entries.filter((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0 && (e.tool === 'x402' || e.tool === 'mpp' || /^(x402|mpp)\b/.test(String(e.memo ?? ''))) && typeof e.payTo !== 'string').length : 0;
    if (noPayTo) warn('look-alike', `${noPayTo} x402 / MPP spend(s) in the ledger record no pay-to (written before 1.1.0): those pay-tos are not known to the look-alike check, so a look-alike of one is not held`, 'put the pay-tos you pay regularly in LEEWAY_ALLOWLIST or LEEWAY_COUNTERPARTY_LIMITS (docs/SCREENING.md, look-alike recipients)');
  }
  // the end of a session is recorded twice (sessions.json endedAt, ledger session_ended): they must agree
  for (const x of typeof ledger.sessionEndMismatches === 'function' ? ledger.sessionEndMismatches() : []) bad('sessions', `session ${x.id}: ${x.problem}`, 'restore sessions.json and the ledger from a backup; a running server keeps every session it saw ended');
  // portable mandates (preview): how many by status, and whether this terminal's policy matches the one the MCP server
  // published (a mandate issued with another limits digest covers nothing there)
  try {
    const M = await import('./mandates.js');
    const ms = M.listMandates();
    if (M.mandatesPreview(env) || ms.length) {
      const by = {};
      for (const m of ms) by[m.status] = (by[m.status] ?? 0) + 1;
      const counts = Object.entries(by).map(([k, n]) => `${n} ${k}`).join(', ') || 'none';
      const vs = M.policyVsServer(M.policyNow(null), null);
      const off = !M.mandatesPreview(env) ? ' · LEEWAY_MANDATES is not preview here: they cover nothing on a server started like this' : '';
      if (vs.state === 'differs') warn('mandates', `${counts}${off} · the MCP server published another policy (${vs.published.at ? `${vs.published.at.slice(0, 16).replace('T', ' ')} UTC` : 'at start'}) than this terminal computes: a mandate issued from here would be policy_changed there`, 'run doctor and `mandate issue` with the LEEWAY_* values of the MCP client\'s configuration');
      else if (vs.state === 'unknown' && M.mandatesPreview(env)) warn('mandates', `${counts} · the MCP server has not published the policy it runs yet (it does at start with LEEWAY_MANDATES=preview): statuses here use this terminal's limits`, 'start the MCP client once, then run doctor again');
      else ok('mandates', `${counts}${off}${vs.state === 'same' ? ' · this terminal\'s policy matches the one the MCP server published' : ''}`);
    }
  } catch (e) { warn('mandates', `could not be read: ${String(e?.message ?? e).slice(0, 200)}`, 'run `leeway-mcp mandate list`'); }
  // spend radar: alerts to the owner, never blocks unless LEEWAY_RADAR_PAUSE_ON lists a rule
  const rc = radarConfig;
  // the channels radar really sends to (notify.js notifyOwner): Telegram, Slack, Discord, email and the webhook, minus a URL
  // channel the sender refuses (plain http, a private address)
  const rch = ownerChannels();
  const refused = refusedChannels();
  if (!rc.enabled) warn('spend radar', 'off (LEEWAY_RADAR=off): no anomaly alerts', 'unset LEEWAY_RADAR to get alerts when the agent does something unusual');
  else if (!rch.length) warn('spend radar', `on, but no channel: alerts are only visible in \`leeway-mcp radar\`, radar_alerts and /dashboard/radar${refused.length ? ` (refused: ${refused.join('; ')})` : ''}`, 'set LEEWAY_TELEGRAM_BOT_TOKEN + LEEWAY_TELEGRAM_CHAT_ID, Slack, Discord, email or an https LEEWAY_APPROVAL_WEBHOOK to be pinged');
  else ok('spend radar', `alerts to ${rch.join(' + ')} · max ${rc.maxAlertsPerHour}/h${rc.digestHour != null ? ` · digest ${String(rc.digestHour).padStart(2, '0')}:00 UTC` : ''} · ${rc.pauseOn.length ? `pause on ${rc.pauseOn.length === RADAR_RULES.length ? 'all rules' : rc.pauseOn.join(', ')} (${rc.pauseMin} min)` : 'alerts only, never blocks'}`);
  // the weekly owner digest (digest.js, docs/DIGEST.md): when it is sent, the last week's outcome, whether it has an app button
  { const [st, text, fix] = digestDoctor(); if (st === 'warn') warn('weekly digest', text, fix); else ok('weekly digest', text); }
  // the stop switch (leeway-mcp stop, Telegram /stop): a ✗ row while it holds, so doctor exits 1 (docs/STOP.md)
  // judged with the owner trust a server on this state folder applies (red team 1.9.0 pass 1, RT1-2): doctor applies no
  // owner state, so the probation of the owner key in force is switched on here, in memory, for this one read; a resume
  // signed with a key on probation then counts for nothing, as in every server (probation.js PROBATION_RESUME)
  let spTrust = null;
  if (ownerKeyConfigured() && !onProbation()) { try { spTrust = ownerTrust({ records: evaluateOwnerState().records }); } catch { spTrust = null; } }
  const spScoped = Boolean(spTrust?.probation);
  if (spScoped) setOwnerTrust(trustView(spTrust), { perTxUsd: () => 0, dailyProblem: () => null, telegramCounts: spTrust.telegramCounts === true });
  let sp = null;
  try { sp = typeof ledger.spendStop === 'function' ? ledger.spendStop() : null; } finally { if (spScoped) setOwnerTrust(null, null); }
  // (with --health a warning: a stopped server is still healthy, and a container restart would not lift the stop anyway)
  // the reason is the stopper's own text (an agent can stop too): labelled, never shown as Leeway's (red team R1)
  // an agent stop's reason (stop_spending) already carries its agent-written label (policy.js stopShown): not labelled twice
  // the circuit breaker's own reason is Leeway's text (P3-3): policy.js stopReasonLabel
  const spWhy = !sp?.reason ? '' : `; ${typeof ledger.stopReasonLabel === 'function' ? ledger.stopReasonLabel(sp) : `reason given by ${sp.by} (their words, not Leeway's): "${sp.reason}"`}`;
  // a Telegram resume this process cannot check (no bot token here): processes that hold the token may be paying (red team R1 P2-1)
  // `doctor --health` (the container health check) only warns: a stopped server is healthy, and a failing check would make
  // the orchestrator restart it in a loop
  // an owner key on probation (1.9.0) lifts no stop until it is confirmed (red team 1.9.0 pass 1, RT1-1)
  let spProbation = spScoped || onProbation();
  if (sp && ownerKeyConfigured() && !spProbation && spTrust === null) { try { spProbation = Boolean(ownerTrust({ records: evaluateOwnerState().records })?.probation); } catch { /* the owner trust row says why */ } }
  // the fix line names only the ways this install has (stopadvice.js, as `leeway-mcp stop` says them; hands-on review 1.9.0
  // final, D): an install with no owner key and no Telegram owner chat was told "(owner key), or /resume in the Telegram chat"
  const spFix = () => {
    let ev = null;
    try { ev = evaluateOwnerState(); } catch { ev = null; }
    const acc = ev?.accepted ?? null;
    const telegram = Boolean(acc?.telegram) || Boolean(String(env.LEEWAY_TELEGRAM_BOT_TOKEN ?? '').trim() && String(env.LEEWAY_TELEGRAM_CHAT_ID ?? '').trim());
    const a = resumeAdvice({ keyed: ownerKeyConfigured(), optOut: unkeyedOwnerActions(), telegram, newKey: newKeyOutlook(ev), until: sp.until ?? null });
    return a.dead ? a.text : `when it is safe: ${a.text.replace(/^Lift it/, 'lift it')}`;
  };
  if (sp?.unverifiedResume) (health ? warn : bad)('stop switch', `UNVERIFIED RESUME (${sp.unverifiedResume.via === 'telegram' ? 'Telegram' : sp.unverifiedResume.via}, ledger entry ${sp.unverifiedResume.seq} at ${String(sp.unverifiedResume.at).slice(0, 16).replace('T', ' ')} UTC): not accepted here (${sp.unverifiedResume.why ?? 'its proof does not count here'}); other Leeway processes may treat spending as RESUMED. Here the stop since ${sp.since.slice(0, 16).replace('T', ' ')} UTC still holds${spWhy}`, 'if you did not resume: run `leeway-mcp stop` again now; restart the servers so they load the owner key in force');
  else if (sp) (health ? warn : bad)('stop switch', `spending STOPPED${sp.mode === 'reduce' ? ' (REDUCE-ONLY)' : ''} since ${sp.since.slice(0, 16).replace('T', ' ')} UTC by ${sp.by}${sp.until ? `; lifts itself at ${sp.until.slice(0, 16).replace('T', ' ')} UTC` : ''}: ${sp.mode === 'reduce' ? `every new position is refused; revokes and the exits on the owner's list (${reduceInForce().exits} in force) pass when the simulation shows value coming back` : 'every spend is refused'}${spWhy}`, spProbation ? `the owner key is on probation, so it lifts no stop until it is confirmed (see the owner trust row and docs/STOP.md#who-can-resume)${sp.until ? '; this stop lifts itself at its end' : ''}; then \`leeway-mcp resume\` in your own terminal` : spFix());
  // the reduce-only exit list (1.15, docs/STOP.md "Reduce-only stop"): what a reduce-only stop still lets through. doctor
  // applies no owner state: the list in force is the stricter of the anchored one and these settings, as a server keeps it
  {
    const ri = reduceInForce();
    if (!ri.exits) ok('reduce-only exits', `none${ri.held ? ' in force (these settings add exits the owner state does not hold yet: held until the owner confirms)' : ''}: a reduce-only stop (\`leeway-mcp stop --reduce-only\`, /reduce) lets only revokes through, as a full stop does (LEEWAY_REDUCE_EXITS)`);
    else ok('reduce-only exits', `${ri.exits} exit${ri.exits === 1 ? '' : 's'} on the owner's list in force (${ri.kinds}); base assets: ${ri.base}${ri.held ? ' · these settings add more: held until the owner confirms' : ''}`);
    // the trading daily loss stop's mode (LEEWAY_TRADE_LOSS_STOP, 1.15), as a server keeps it in force: the stricter of
    // the anchored trading limits and these settings (a full stop wins)
    let acc = null;
    try { acc = evaluateOwnerState().accepted ?? null; } catch { acc = null; }
    const mineT = tradingStateOf(tradingConfigured);
    const tIn = acc?.limits?.trading ? tradingStricter(acc.limits.trading, mineT) : mineT;
    if (tIn?.dailyLossUsd != null && lossStopOf(tIn) === 'reduce') {
      if (!ri.exits) warn('trading loss stop', `reduce-only (LEEWAY_TRADE_LOSS_STOP), but no exit list is in force: after the daily loss stop only revokes pass, as under a full stop`, 'set LEEWAY_REDUCE_EXITS to the routers or vaults your bot exits through (docs/STOP.md#reduce-only-stop-115)');
      else ok('trading loss stop', `reduce-only: when the daily loss limit ($${tIn.dailyLossUsd}) is reached, new positions are refused and the ${ri.exits} exit${ri.exits === 1 ? '' : 's'} on the owner's list still sign until the owner resumes`);
    } else if (mineT?.dailyLossUsd != null && lossStopOf(mineT) === 'reduce') ok('trading loss stop', 'full: these settings ask for reduce-only (LEEWAY_TRADE_LOSS_STOP), which the owner state does not hold yet: held until the owner confirms');
  }
  // the loss-rate circuit breaker (breaker.js, docs/BREAKER.md): pulls the stop switch by itself; off by default
  // 1.11: whether the owner state holds it (an agent that edits config.env cannot loosen it without the owner key). doctor
  // does not apply the owner state: where this command's settings are looser than the anchored breaker, the row shows
  // what a server started with them keeps in force (the stricter of both) and says so
  let bp = null;
  try { bp = breakerProtection(evaluateOwnerState()); } catch { bp = null; }
  const mine = breakerStateOf(breakerConfig);
  // in force: the owner state's breaker, and on probation the bound's (the strictest the ledger recorded: red team 1.11 RT-1)
  const kept = bp?.inForce && breakerLooser(bp.inForce, mine).length ? breakerStricter(bp.inForce, mine) : null;
  const bc = kept ? { ...kept, enabled: true } : breakerConfig;
  const bpText = `${kept ? ` · these settings ${mine ? 'are looser' : 'have it off'}: a server started with them keeps ${bp.probation ? 'the probation bound\'s' : 'the owner state\'s'} breaker in force` : ''}${bp ? ` · ${bp.text}` : ' · owner protection unknown (the owner state cannot be read: see the owner state row)'}`;
  // protected by the Telegram owner chat only (no owner key): `!`, not ✓ (red team 1.11 RT-3)
  const tgOnly = bp?.protectedBy === 'telegram';
  const tgFix = 'set an owner key (`leeway-mcp owner-key init`): then only the owner key turns the breaker off or loosens it';
  if (!bc.enabled) ok('circuit breaker', `off (LEEWAY_BREAKER=off, the default): spending stops only when you stop it${bpText}`);
  else if (!rch.length) warn('circuit breaker', `on: stops spending at ${breakerSummary(bc)}; no channel, so a trip is only seen here and in \`leeway-mcp stop --status\`${bpText}`, `set LEEWAY_TELEGRAM_BOT_TOKEN + LEEWAY_TELEGRAM_CHAT_ID (or Slack, Discord, email, an https LEEWAY_APPROVAL_WEBHOOK) to be told when it trips${tgOnly ? `; ${tgFix}` : ''}`);
  else if (tgOnly) warn('circuit breaker', `on: stops spending at ${breakerSummary(bc)} · tells ${rch.join(' + ')}${bpText}`, tgFix);
  else ok('circuit breaker', `on: stops spending at ${breakerSummary(bc)} · tells ${rch.join(' + ')}${bpText}`);
  const pz = typeof ledger.radarPause === 'function' ? ledger.radarPause() : null;
  if (pz) warn('radar pause', `every action needs your approval until ${pz.until.slice(0, 16).replace('T', ' ')} UTC (rule ${pz.rules.join(', ')}, evidence seq ${pz.seqs.join(', ')})`, 'run `leeway-mcp radar` to see why; it ends on its own');
  const r = report();
  if (r.spentUsd >= p.dailyLimitUsd) warn('today', `${usd(r.spentUsd)} of ${usd(p.dailyLimitUsd)} spent: daily limit reached`, 'every further spend needs your approval until 00:00 UTC');
  else ok('today', `${usd(r.spentUsd)} of ${usd(p.dailyLimitUsd)} spent · ${usd(r.remainingUsd)} left · ${r.lastHour.transactions} spends in the last hour`);
  if (!fs.existsSync(approvalsFile)) ok('approvals store', `${approvalsFile} (created on the first request)`);
  else {
    let db, why = null;
    try { db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')); } catch (e) { why = e instanceof SyntaxError ? 'is not valid JSON' : `cannot be read (${e.code ?? e.message})`; }
    if (!why && !(db && typeof db === 'object' && Array.isArray(db.items))) why = 'is not an approvals store (valid JSON without an `items` list)';
    if (why) bad('approvals store', `${approvalsFile} ${why}: every approval is refused until it is fixed`, 'restore it from a backup, or move it away; a new one is created on the next request');
    else {
      try {
        const pending = listApprovals().filter((a) => a.status === 'pending').length;
        ok('approvals store', `${approvalsFile} · ${pending} pending`);
      } catch (e) { bad('approvals store', `${approvalsFile}: ${e.message}`, 'restore it from a backup, or move it away; a new one is created on the next request'); }
    }
  }
  // a lock another live process has held for a while: every approval (approvals.json.lock) or every ledger write
  // (ledger.jsonl.lock) waits for it, and gives up after 15 s (round 3)
  for (const [name, lockFile] of [['approvals lock', `${approvalsFile}.lock`], ['ledger lock', `${ledger.stateFiles.ledgerLog}.lock`]]) {
    const h = lockHolder(lockFile);
    if (!h || h.abandoned || h.ageMs < LOCK_ROW_MS) continue;
    warn(name, `${lockFile} held by pid ${h.pid ?? '?'} on ${h.host ?? 'an unknown host'} for ${Math.round(h.ageMs / 1000)} s (heartbeat ${Math.round(h.heartbeatMs / 1000)} s ago): ${name === 'approvals lock' ? 'approvals and decisions' : 'ledger writes, and so spends and approvals'} wait for it and are refused after 15 s`, 'if that process is hung, stop it; a lock whose process is gone, or whose heartbeat is 30 s old, is cleared by the next waiter');
  }

  // on-chain limits (0.8): permission state, allowance left, reset, expiry and renewal, ledger vs chain
  if (olOn(env) && !health) {
    try {
      const s = await within(olSummary(env), 20000);
      const detail = s.lines.join(' · ');
      if (s.ok || s.state === 'signed') ok('on-chain limits', detail);
      else warn('on-chain limits', detail, s.state === 'missing' || s.state === 'unsigned' ? 'run `leeway-mcp onchain-limits init`, sign the link in your wallet, then `onchain-limits store-signature <sig>`' : s.state === 'expired' || s.state === 'revoked' ? 'run `leeway-mcp onchain-limits init --force` and sign the new permission' : 'see `leeway-mcp onchain-limits status`');
      if (s.renewalDue && !s.nextSigned) warn('on-chain renewal', `permission expires in ${Math.round(s.expiresIn / 3600)}h`, 'run `leeway-mcp onchain-limits renew` and sign the link');
      if (s.reconcile && !s.reconcile.ok) bad('on-chain vs ledger', `this period the chain shows ${s.reconcile.onchain} ${s.token} pulled, the ledger ${s.reconcile.ledger}`, 'something spent through the permission outside Leeway, or a payment failed after its pull (EOA mode). If you did not expect it, revoke: `leeway-mcp onchain-limits revoke`');
    } catch (e) { bad('on-chain limits', e.message, 'fix LEEWAY_ONCHAIN_LIMITS / LEEWAY_SP_* (see docs/ONCHAIN_LIMITS.md) or check the RPC'); }
  }

  // who can approve: without an owner key, anything running as this OS user can
  const keyErrors = configErrors.filter(ownerKeyError);
  // every name in LEEWAY_EXECUTION_CHAINS that is not a known testnet (an unknown name counts too: fail closed)
  const optOutMainnets = list(env.LEEWAY_EXECUTION_CHAINS ?? 'base-sepolia').filter((c) => CHAINS[c]?.testnet !== true);
  if (keyErrors.length) for (const e of keyErrors) bad('owner key', e, 'the server and every command refuse to start until the owner key is valid again (it is never ignored)');
  else if (ownerKeyConfigured() && env.LEEWAY_OWNER_PUBKEY) ok('owner key', `approvals, grants and sessions must be signed (pinned by LEEWAY_OWNER_PUBKEY · ${ownerKeyFingerprint(ownerPublicKeyB64())}); the admin endpoint can only deny`);
  else if (ownerKeyConfigured()) {
    // no pin in this process's environment: a doctor in the owner's own shell, while setup pinned the key in the client
    // configs the MCP client starts Leeway with (hands-on review 1.9.0 pre-final, P3-2). Those files are read (never
    // written) and named: the shell differs from the client, and the advice says so instead of "set the pin" again
    const pk = ownerPublicKeyB64(), fp = ownerKeyFingerprint(pk);
    let entries = [];
    try { entries = clientPins(setupTargets({ project: process.cwd() })); } catch { entries = []; }
    entries.push(...claudeCodeHere().map((x) => ({ client: x.client, file: x.file, entry: x.label, pin: x.pin, cc: true })));
    const where = (xs) => [...new Set(xs.map((x) => `"${x.entry}" in ${x.file}`))].join(', ');
    const same = entries.filter((x) => x.pin === pk), other = entries.filter((x) => x.pin && x.pin !== pk), none = entries.filter((x) => !x.pin);
    if (other.length) bad('owner key', `the key file ${ownerKeyFile} (${fp}) is not the key your MCP client config pins: ${where(other)} pins ${[...new Set(other.map((x) => { try { return ownerKeyFingerprint(x.pin); } catch { return 'an invalid key'; } }))].join(', ')}. A server that client starts trusts only its pin; this shell trusts the file`, 'if you did not replace the key file, something running as your OS user did: do not sign with it (docs/AGENT_PROOF.md). Compare with `leeway-mcp owner-key show` and the fingerprint setup showed you');
    else if (same.length && !none.length) ok('owner key', `pinned (LEEWAY_OWNER_PUBKEY) in ${where(same)} · ${fp}: the server that client starts trusts only that key. This shell's environment has no pin (it is not the client's), so this doctor read the key file ${ownerKeyFile}, which matches`);
    else if (same.length) warn('owner key', `pinned in ${where(same)} · ${fp}, but not in ${where(none)}, and not in this shell's environment (this doctor read the key file ${ownerKeyFile})`, `${none.some((x) => x.cc) ? 'setup does not write ~/.claude.json: replace a `claude mcp add` entry with `claude mcp remove <name> -s <scope>` and the `claude mcp add` line setup prints; for the others, ' : ''}run \`npx -y leeway-mcp setup\` again to pin it in the other entries too, or add LEEWAY_OWNER_PUBKEY=${pk} to their env`);
    else warn('owner key', `on, but not pinned: no MCP client config Leeway knows (${entries.length ? where(entries) : 'none found'}) and not this environment pins it. Trusted from ${ownerKeyFile}, which anything running as this OS user could replace (${fp})`, `run \`npx -y leeway-mcp setup\` in your own terminal to pin it (or set LEEWAY_OWNER_PUBKEY=${pk} in the MCP client config env)`);
  }
  // the opt-out with a chain that is not a testnet in LEEWAY_EXECUTION_CHAINS is a problem: anything running as this OS
  // user, including the agent, can then approve its own spends on a chain where real funds move
  else if (unkeyedOwnerActions() && optOutMainnets.length) bad('owner key', `NONE, ${UNKEYED_ENV}=${UNKEYED_VALUE} is set and LEEWAY_EXECUTION_CHAINS names a chain that is not a testnet (${optOutMainnets.join(', ')}): ${NO_OWNER_KEY_WARNING}, on a chain where real funds move`, `run \`leeway-mcp owner-key init\` in your own terminal, set LEEWAY_OWNER_PUBKEY to the printed key and remove ${UNKEYED_ENV}; or keep LEEWAY_EXECUTION_CHAINS to testnets (the opt-out is for throwaway testnet demos only)`);
  // otherwise a warning, not a failure: in a container or as a separate OS user the opt-out can be a deliberate choice
  // (isolation is then the boundary), and doctor --health must not fail a container over it; the text says plainly what it means
  else if (unkeyedOwnerActions()) warn('owner key', `NONE, and ${UNKEYED_ENV}=${UNKEYED_VALUE} is set: ${NO_OWNER_KEY_WARNING}, with nothing more than the CLI, the admin endpoint, a decision link or an edit of approvals.json / grants.json`, `run \`leeway-mcp owner-key init\` in your own terminal, set LEEWAY_OWNER_PUBKEY to the printed key and remove ${UNKEYED_ENV}; or run the agent in the Docker-isolated mode (docs/ISOLATION.md)`);
  else warn('owner key', `NONE: ${NO_OWNER_KEY_WARNING} by changing Leeway's settings and files (threat model L2). Since 1.3.0 approve, grant and session start are refused without one and unsigned approvals and grants count for nothing; Telegram approvals still work`, 'run `leeway-mcp owner-key init` in your own terminal, then set LEEWAY_OWNER_PUBKEY to the printed key; or run the agent in the Docker-isolated mode (docs/ISOLATION.md)');
  if (ownerKeyConfigured() && unkeyedOptOutSet()) warn('owner key', `${UNKEYED_ENV} is set but changes nothing while an owner key is configured`, `remove ${UNKEYED_ENV} from the environment`);
  // the owner state anchored at the server's first start (ownerstate.js, 1.5.2): a held change (another owner key, the
  // opt-out, Telegram changed, a limit raised) is a problem until the owner confirms it or puts the settings back
  try {
    const ev = evaluateOwnerState();
    if (ev.anchoredNow) warn('owner state', `not anchored yet (the server anchors what it starts with at its first start, in ${ev.file}): ${describeOwnerState(ev.configured)}`, 'start the server once with the settings you chose, before the agent has a shell');
    const trustNow = ownerTrust({ records: ev.records });
    // in force on probation: the probation-bounded state, as the server applies it; the recorded one beside it when it is
    // looser (hands-on review of the 1.9.0 release head, P3-1)
    if (!ev.anchoredNow) {
      const recorded = ev.recorded?.accepted ?? ev.accepted;
      const enforced = trustNow?.probation && trustNow.shadow ? probationEffective(trustNow, { ...ev, effective: recorded }) : recorded;
      const shown = describeOwnerState(enforced), asRecorded = describeOwnerState(recorded);
      ok('owner state', `anchored ${String(ev.anchor?.at ?? '').slice(0, 16).replace('T', ' ')} UTC${ev.anchor?.onUsedLedger ? ' on a ledger that already had entries' : ''}${ev.corroborated ? ' · matches the ledger' : ' · not checked against the ledger (custom ledger path)'} · in force: ${shown}${shown !== asRecorded ? ` (on probation; as recorded: ${asRecorded}, not applied while the owner key is unconfirmed)` : ''}${ev.history.length > 1 ? ` · ${ev.history.length - 1} change(s) since: ${ev.history.slice(1).map((x) => x.how).join(', ')}` : ''}`);
    }
    // an anchoring the setup-record rule exempted from the "ledger that already had entries" alarm (hands-on review 1.9.0c,
    // P3): a new install looks like a ledger cut back to its setup records, so it stays a `!` row until the owner
    // acknowledges that anchoring with the owner key in force (`owner-state acknowledge-setup`: a ✓ row then); an
    // acknowledgement that does not verify, names another anchoring or was signed while the key is on probation counts for
    // nothing, and neither does one moved from where it was signed or, with LEEWAY_OWNER_PUBKEY set, signed with another key
    // than the pinned one; on a custom ledger path without the pin it stays a `!` row (hands-on review 1.9.0d, P3-1, P3-2)
    if (!ev.anchoredNow) { const { x, status } = setupAckView(ev, trustNow, env); if (x) { const r = setupAckRow(x, status); if (r.ok) ok('owner state', r.text); else warn('owner state', r.text, r.fix); } }
    // the first 1.9.0 start after an upgrade from leeway-mcp 1.5.1 or earlier (ownerstate.js pre152Why): not bounded, so
    // a `!` row for 30 days after it, then a ✓ row that still names it; an anchoring on a used ledger that IS bounded says
    // so with the ways out (1.9.0 upgrade path: options A and B)
    if (!ev.anchoredNow && ev.anchor?.upgradedFromPre152 === true) {
      const text = `anchored ${String(ev.anchor.at ?? '').slice(0, 16).replace('T', ' ')} UTC at what looked like the first start after an upgrade from leeway-mcp 1.5.1 or earlier (a ledger with entries, none written by 1.5.2 or later, and no head copy outside the state folder): not bounded, like an install that ran 1.5.2 to 1.8.x first`;
      if (Date.now() - Date.parse(ev.anchor.at ?? '') < 30 * 86_400_000) warn('owner state', text, 'nothing to do if you upgraded from 1.5.1 or earlier then; if you did not, something running as your OS user replaced the ledger, its head copies and the owner state together: see docs/AGENT_PROOF.md');
      else ok('owner state', text);
    } else if (!ev.anchoredNow && ev.anchor?.onUsedLedger === true && trustNow?.probation && trustNow.shadow) warn('owner state', `anchored on a ledger that already had entries (an owner reset, a deleted owner state file, or an upgrade Leeway could not recognise): ${USED_LEDGER_BOUND}`, USED_LEDGER_WAYS_OUT);
    // on probation the owner trust row below says it all (hands-on review 1.9.0 pre-final, P4-6: three near-identical rows,
    // two `! owner state` and one `! owner trust`): the adoption row and the adoption warning are left out then
    const trustRowSays = Boolean(trustNow?.key && trustNow.probation && !trustNow.selfDeclared);
    if (ev.history.some((x) => x.how === 'adopted') && !trustRowSays) warn('owner state', 'the first owner key was accepted without confirmation (this install had no owner key and no Telegram owner chat): if you did not create it, the agent is the owner', 'see docs/AGENT_PROOF.md: create the owner key yourself before the agent has a shell, pin LEEWAY_OWNER_PUBKEY, and isolate the agent');
    for (const w of ev.warnings) if (!(trustRowSays && ADOPTED_WARNING_RE.test(w))) warn('owner state', w, 'if you did not reset or upgrade Leeway, see docs/AGENT_PROOF.md');
    // who the owner is, as far as Leeway can tell (1.9.0, ownertrust.js): confirmed, unconfirmed (probation) or self-declared
    { const t = trustNow;
      const oa = otherOwnerStatesBefore(ev, t);
      if (t.selfDeclared) warn('owner trust', t.text, 'if the agent is not meant to be its own owner, remove LEEWAY_OWNER=self from the MCP client config env');
      // a confirmed key on a state folder whose ledger went backwards (✗ ledger head) is not shown as ✓: a moved or
      // replaced state folder starts "confirmed (first start)" with whatever key is there (hands-on review of the release
      // head, P3-3, H1)
      else if (t.key && t.basis === 'confirmed' && rw.rewound) warn('owner trust', `${t.text}. But the ledger head check fails (✗ ledger head): this state folder went backwards or was replaced, so its first start may not have been yours`, 'if you did not move, restore or replace the state folder, something running as your OS user did, possibly to start over with its own owner key: stop the agent and see docs/AGENT_PROOF.md');
      // nor on a state folder anchored while this OS user had other owner states (P3-3, H2): an agent that points
      // LEEWAY_LEDGER or HOME at a new folder gets a key confirmed by that folder's first start
      else if (t.key && t.basis === 'confirmed' && oa) warn('owner trust', `${t.text}. But ${oa.text}`, oa.fix);
      else if (t.key && t.basis === 'confirmed') ok('owner trust', t.text);
      // what works (hands-on review 1.9.0, P3): only a Telegram owner chat anchored BEFORE the key appeared confirms it; a
      // chat paired now would be bounded like the key, so it is not suggested
      else if (t.key) warn('owner trust', t.text, t.confirmable ? 'compare the fingerprint with `leeway-mcp owner-key show` and press Confirm in the Telegram owner chat (Leeway sends the message at start, at most once a day); if you did not create the key, press Not mine and see docs/AGENT_PROOF.md' : t.probation ? 'nothing on this machine can confirm this key: if you created it, run `leeway-mcp setup` yourself on a fresh state folder (before the agent has a shell), or declare LEEWAY_OWNER=self if the agent may be its own owner; if you did not create it, stop the agent and see docs/AGENT_PROOF.md' : 'if you did not create the key, the agent is the owner: see docs/AGENT_PROOF.md'); }
    // a held change keeps the anchored settings in force: a problem to look at, but not what makes a container unhealthy
    // (--health; hands-on re-review P2). A start with the anchored settings withdraws it
    for (const h of ev.recordedHeld) (health ? warn : bad)('owner change', heldLine(h), heldAdvice(h));
    // delayed loosening (1.15, docs/LOOSEN_DELAY.md): the delay in force, and each confirmed loosening that still waits
    {
      const d = delayOf((ev.recorded?.accepted ?? ev.accepted)?.limits);
      const inForce = delayOf(ev.effective?.limits);
      if (d || inForce) ok('loosen delay', `${formatDelay(Math.max(d, inForce))}: a loosening the owner confirms is in force only that long after it; a tightening applies at once (LEEWAY_LOOSEN_DELAY)`);
      else ok('loosen delay', 'off: a confirmed loosening applies at the next start (LEEWAY_LOOSEN_DELAY=6h, for example, gives you time to cancel one confirmed with a stolen passphrase or Telegram chat)');
      for (const p of waitingLoosenings(ev)) warn(`pending loosening ${p.change}`, pendingLine(p), `if you did not confirm it, cancel it now: \`leeway-mcp owner-state cancel ${p.change}\`, then change your owner passphrase (docs/LOOSEN_DELAY.md)`);
      // an owner identity change whose wait runs, or one recorded without its wait (1.15)
      for (const w of identityWaits(ev)) warn(`waiting owner change ${w.change}`, identityWaitLine(w), `if you did not confirm it, cancel the wait now: \`leeway-mcp owner-state cancel ${w.change}\`, then change your owner passphrase (docs/LOOSEN_DELAY.md)`);
      if (ev.identityHeld) warn('owner identity', `owner change ${ev.identityHeld.change ?? '?'} (${ev.identityHeld.items.join('; ')}) is recorded without the wait the loosen delay asks for: the owner key and Telegram owner chat before it stay in force`, 'if you did not make it, change your owner passphrase and start the server with the owner settings in force (it records the owner identity back where that is a tightening). To make the change, start with those settings first, then confirm the change again with its wait (docs/LOOSEN_DELAY.md)');
      // limits recorded that the owner identity in force did not decide (1.15, identityInForce): floored, whatever a cancel says
      if (ev.identityFloor) warn('owner identity floor', `the owner state records limits the owner identity in force did not decide (${ev.identityFloor.items.slice(0, 4).join('; ')}${ev.identityFloor.items.length > 4 ? '; ...' : ''}): they are not in force, the limits before them are`, 'start the server with the owner settings in force: a start with them records the limits back. If you did not raise them, something running as your OS user (the agent?) did (docs/LOOSEN_DELAY.md)');
      // the Firewall-only gap (DESIGN Q6): a state anchored after an owner-state reset keeps the longest delay the ledger
      // recorded, and only a server other than the Firewall proxy records it
      // policy locks (1.15, docs/POLICY_LOCK.md): each one in force, and each lock entry that does not count
      for (const l of (ev.locks?.locks ?? []).filter((x) => x.active)) ok('policy lock', `${l.id} until ${String(l.until).slice(0, 16).replace('T', ' ')} UTC${l.extended ? ` (extended ${l.extended}x)` : ''}: ${rulesText(l.rules)} · ${l.unverifiedKey ? 'its key cannot be checked (the owner state file an owner-state reset moved aside is missing or cannot be read): a ceiling only, it refuses no confirmation; if another key than the owner key in force signed it, `leeway-mcp owner-state accept-reset` with the owner key ends it' : 'not loosened before then, not even with the owner key'}`);
      if (ev.locks?.unknown) warn('policy locks', `cannot be read now (${ev.locks.unknown}): the locks this process read before stay in force, and owner confirmations are refused until they can be read`, 'fix the read error (the ledger) and run doctor again (docs/POLICY_LOCK.md)');
      for (const p of (ev.locks?.problems ?? []).filter((x) => x.lock == null && x.seq == null && !ev.locks?.unknown)) warn('policy locks', p.why, 'docs/POLICY_LOCK.md, "The moved-aside file gone or unreadable"');
      for (const p of (ev.locks?.problems ?? []).filter((x) => x.lock != null || (x.seq != null && !ev.locks?.unknown))) warn('policy lock', `${p.lock ?? 'a lock entry'} (ledger entry ${p.seq}): ${p.why}`, 'Leeway writes lock entries signed with the owner key only (`leeway-mcp lock add`): if you did not write this one, something running as your OS user (the agent?) appended it to the ledger; it is ignored (docs/POLICY_LOCK.md)');
      if (d) { let lt = null; try { lt = ledger.ledgerOwnerTrust(); } catch { lt = null; } if (lt && !lt.bounds.some((b) => Number.isInteger(b?.ld) && b.ld > 0)) warn('loosen delay', 'no server start recorded it in the ledger yet (the Firewall proxy never records the limits in force): after an `owner-state reset`, nothing in the ledger would keep it', 'start the MCP server (leeway-mcp stdio, http or gateway) once with these settings; a Firewall-only install: see docs/LOOSEN_DELAY.md'); }
    }
    // a custom ledger path with an owner key and no LEEWAY_OWNER_PUBKEY pin (1.5.3): only the pin keeps the key there. Not
    // what makes a container unhealthy (--health: `!`), like a held change
    const pin = unpinnedCustomLedger(ev, env);
    if (pin) (health ? warn : bad)('owner key pin', pin.text, pin.fix);
    // LEEWAY_OWNER_PUBKEY set to another key than the owner key in force (hands-on review 1.9.0d, P3-1): on a custom ledger
    // path the key in force is the owner state file's, which nothing checks there. Shown whether or not anything was
    // acknowledged; not what makes a container unhealthy (--health: `!`), like a held change
    if (!ev.anchoredNow) { const mm = pinnedKeyMismatch(ev, env); if (mm) (health ? warn : bad)('owner key pin', mm.text, mm.fix); }
    // every owner-state reset stays visible (hands-on re-review P1): an agent can append one and anchor its own settings
    if (ev.reset) warn('owner state reset', `${String(ev.reset.at ?? '').slice(0, 16).replace('T', ' ')} UTC (ledger entry ${ev.reset.seq}${ev.reset.by ? `, by ${ev.reset.by}` : ''}); anchored after it: ${ev.recorded?.accepted ? describeOwnerState(ev.recorded.accepted) : 'nothing yet'} · ${ev.reset.accepted ? 'accepted with `owner-state accept-reset`' : 'NOT accepted yet: every server start warns about it'}`, ev.reset.accepted ? 'if you did not reset the owner state, something running as your OS user (the agent?) did: see docs/AGENT_PROOF.md' : 'if you reset it and these are your settings, run `leeway-mcp owner-state accept-reset` in your own terminal; if you did not, something running as your OS user (the agent?) did: see docs/AGENT_PROOF.md');
    // what this command's own settings (the terminal's, not the MCP client's) would change: shown, not a problem
    const mine = ev.held.filter((h) => !ev.recordedHeld.some((x) => x.nonce === h.nonce));
    if (mine.length && !ev.anchoredNow) warn('owner settings', `the settings this command sees differ from the anchored ones; a server started with them would hold: ${mine.flatMap((h) => h.items).join('; ')}`, 'nothing to do if the server runs with other settings (the MCP client config); otherwise see the owner change rows');
    if (ev.ignored.length) warn('owner state', `${ev.ignored.length} record(s) in ${ev.file} were ignored (${[...new Set(ev.ignored.map((x) => x.why))].join(', ')}): something wrote records Leeway cannot verify`, 'if you did not edit the file, something running as your OS user did: see docs/AGENT_PROOF.md');
    const anchors = ledger.ledgerAnchorFiles();
    const unreadable = unreadableAnchors(ledger.stateFiles.ledgerLog);
    if (unreadable.length) bad('ledger head copy', `${unreadable.join(' and ')} cannot be read: the ledger head and owner state copies there count for nothing`, 'if you did not change their permissions, something running as your OS user did; fix the permissions, or run `leeway-mcp owner-state reset` to start over (docs/AGENT_PROOF.md)');
    // a custom ledger path (1.5.3): the rewind defense is off; a warning, not a failure (the Docker image and systemd units
    // set one on purpose, and isolation is the boundary there)
    const rp = typeof ledger.rewindProtectionOff === 'function' ? ledger.rewindProtectionOff() : null;
    if (rp) warn('ledger head copy', rp.text, rp.fix);
    if (anchors.length) { const w = ledger.ledgerHwm(); ok('ledger head copy', `${w ? `entry ${w.seq}` : 'none yet'} · kept outside the state folder in ${anchors.join(' and ')} (defense in depth: the same OS user can rewrite them)`); }
  } catch (e) { bad('owner state', `cannot be verified or read: ${e.message}`, 'the server refuses to start until the owner state is restored or reset (`leeway-mcp owner-state reset`, in your own terminal)'); }

  // isolation: is the server separated from the agent's OS user? (docs/ISOLATION.md)
  const iso = isolationSignals({ env });
  const guide = 'see docs/ISOLATION.md';
  if (iso.container) {
    const who = iso.uid == null ? '' : ` · uid ${iso.uid}`;
    if (iso.uid === 0) warn('isolation', `container: ${iso.container}${who} (root)`, `run as a non-root user (the official image uses 65532); ${guide}`);
    else if (iso.rootFs === 'writable') warn('isolation', `container: ${iso.container}${who} · root filesystem writable`, `run with a read-only root filesystem (--read-only, compose read_only: true); ${guide}`);
    else ok('isolation', `container: ${iso.container}${who} · root filesystem ${iso.rootFs} · isolated only if the agent cannot reach the Docker daemon`);
    if (iso.dockerSocket) warn('docker socket', `${iso.dockerSocket} is present in this container`, 'do not mount the Docker socket into the Leeway container: it controls the host');
  } else if (iso.separateUser) {
    const s = iso.separateUser;
    ok('isolation', `running as ${s.user ? `${s.user} (uid ${s.uid})` : `uid ${s.uid}`}, started via sudo by ${s.fromUser ? `${s.fromUser} (uid ${s.from})` : `uid ${s.from}`}: a separate OS user`);
  } else {
    // `leeway-mcp isolate` (isolate.js): this doctor runs outside the isolated server; its record, the server's /health and
    // the client entry it rewrote are the signals. Without a record (or in --health, which runs inside the server) the row
    // is what it always was
    const ir = health ? null : await import('./isolate.js').then((m) => m.isolateDoctorCheck()).catch((e) => ({ ok: false, detail: `the isolate record cannot be checked: ${e.message}`, fix: guide }));
    if (ir?.ok) ok('isolation', ir.detail);
    else if (ir) warn('isolation', ir.detail, ir.fix);
    else warn('isolation', `no container or separate-user signal${iso.uid != null ? ` (uid ${iso.uid})` : ''}: doctor cannot tell whether the agent runs as this user`, `if an agent with a shell runs as this user, run the server in Docker or as its own OS user (\`leeway-mcp isolate\` does it in one command); ${guide}`);
  }
  // Agent Passport (passport.js, docs/PASSPORT.md): a row only when one is stored or the header is on
  try {
    const PP = await import('./passport.js');
    const hdr = String(env.LEEWAY_PASSPORT_HEADER ?? '').trim().toLowerCase() === 'on';
    const s = PP.loadPassport(PP.statementAgentId());
    if (s || hdr) {
      const r = s ? await PP.showPassport({}) : null;
      const until = r?.payload ? `, valid until ${r.payload.expires_at}` : '';
      const header = hdr ? ' · X-Leeway-Passport header ON: merchants you pay see the wallet and limits on it' : '';
      if (!r) warn('agent passport', `none stored${header}, so no header is sent`, 'issue one with `leeway-mcp passport issue` (owner passphrase), or set LEEWAY_PASSPORT_HEADER=off');
      else if (r.verdict === 'valid') ok('agent passport', `${r.payload.id}${until} · owner key ${r.fingerprint.slice(0, 11)}…${header}`);
      else warn('agent passport', `${r.payload?.id ?? s.file}: ${r.verdict}${r.verdict === 'stale' ? ' (the owner has changed the policy since it was issued)' : ''}${until}${hdr ? ' · no header is sent until it is valid' : ''}`, 'issue a new one with `leeway-mcp passport issue` (owner passphrase)');
    }
  } catch (e) { warn('agent passport', `cannot be read: ${e.message}`, 'issue a new one with `leeway-mcp passport issue`'); }
  const writable = [approvalsFile, ledger.stateFiles.grantsFile, ledger.stateFiles.sessionsFile, ledger.stateFiles.intentsFile, ledger.stateFiles.ledgerLog, ledger.stateFiles.pendingJournal, idempotencyDir, env.LEEWAY_AGENT_KEY ? null : keyStore.mode === 'os' ? keystoreMetaFile : keyFile, cf?.exists ? cf.file : null].filter(Boolean).filter((f) => {
    try { fs.accessSync(fs.existsSync(f) ? f : (f.replace(/[\\/][^\\/]*$/, '') || '.'), fs.constants.W_OK); return true; } catch { return false; }
  });
  if (writable.length && (iso.container || iso.separateUser)) ok('state files', `writable by the server's own user${iso.uid != null ? ` (uid ${iso.uid})` : ''}: ${writable.join(', ')}`);
  else if (writable.length) warn('state files', `writable by the user running doctor: ${writable.join(', ')}`, 'run the server as a separate OS user or in a container, so the agent cannot edit the ledger, its pending-spend journal (ledger.pending.jsonl), approvals, grants, sessions, intent mandates, idempotency records, key or config file');

  // HTTP transport and owner console
  const h = host || env.LEEWAY_HTTP_HOST || '127.0.0.1', prt = port || env.PORT || 3333;
  const agentT = env.LEEWAY_HTTP_TOKEN, ownerT = env.LEEWAY_ADMIN_TOKEN;
  const open = ['0.0.0.0', '::', '[::]'].includes(h);
  if (!agentT) ok('http transport', 'not configured (stdio only); set LEEWAY_HTTP_TOKEN to serve remote agents');
  else if (agentT.length < 16) bad('http transport', `agent token ${mask(agentT)} is shorter than 16 chars`, 'use a long random token: LEEWAY_HTTP_TOKEN=$(openssl rand -hex 24)');
  else ok('http transport', `${h}:${prt} · agent token ${mask(agentT)}`);
  if (open && !ownerT && iso.container) warn('http bind', `${h} inside the container (reachable wherever the port is published) and no owner token is set`, 'publish the port on 127.0.0.1 only (compose: "127.0.0.1:3333:3333") or set LEEWAY_ADMIN_TOKEN, and put TLS in front');
  else if (open && !ownerT) warn('http bind', `${h} is reachable from the network and no owner token is set`, 'bind to 127.0.0.1 (LEEWAY_HTTP_HOST) or set LEEWAY_ADMIN_TOKEN, and put TLS in front');
  if (ownerT && agentT && ownerT === agentT) bad('owner token', 'LEEWAY_ADMIN_TOKEN equals LEEWAY_HTTP_TOKEN', 'use a different token, or the agent could approve its own spends');
  else if (!ownerT) warn('local dashboard', 'dashboard disabled: no owner token', 'set LEEWAY_ADMIN_TOKEN=$(openssl rand -hex 24) and run `leeway-mcp http`');
  else if (ownerT.length < 16) bad('owner token', `LEEWAY_ADMIN_TOKEN ${mask(ownerT)} is shorter than 16 chars: \`leeway-mcp http\` refuses to start`, 'use a long random token: LEEWAY_ADMIN_TOKEN=$(openssl rand -hex 24)');
  else ok('local dashboard', `http://${open ? '127.0.0.1' : h}:${prt}/dashboard?token=<LEEWAY_ADMIN_TOKEN> · token ${mask(ownerT)}`);

  // Leeway Firewall (`leeway-mcp proxy`): settings from the environment, and whether one answers on its port
  const fw = proxySettings(env);
  const fwSet = Object.keys(env).some((k) => k.startsWith('LEEWAY_PROXY_') && String(env[k] ?? '').trim() !== '');
  const fwLive = fw.port && !health ? await probeProxy(fw.host, fw.port) : null;
  if (!fwSet && !fwLive) ok('firewall proxy', 'not configured · `leeway-mcp proxy --upstream <rpc-url>` puts this policy in front of any wallet or agent framework');
  else {
    // without LEEWAY_PROXY_UPSTREAM the proxy may still run with --upstream: only the other problems count here
    const errs = fw.errors.filter((e) => !(e.startsWith('no upstream') && !env.LEEWAY_PROXY_UPSTREAM));
    for (const e of errs) bad('firewall proxy', e, 'fix the LEEWAY_PROXY_* setting: `leeway-mcp proxy` refuses to start until then');
    const detail = `upstream ${fw.upstream ? showUrl(fw.upstream) : '(--upstream flag)'} · bind ${fw.host}:${fw.port ?? '?'} · auth ${fw.tokens.length ? `${fw.tokens.length} token(s): ${fw.tokens.map((t) => `${t.name} ${mask(t.token)}`).join(', ')}` : 'none (loopback only)'} · personal_sign ${fw.personalSign} · typed data ${fw.typedData}`;
    const live = fwLive?.name === 'leeway-firewall' ? `running: chain ${fwLive.chain} (${fwLive.chain_id})${fwLive.ok ? '' : ', starting'}` : fwLive?.other ? `something else answers on ${fw.host}:${fw.port} (HTTP ${fwLive.status})` : 'not running';
    if (fwLive?.other) warn('firewall proxy', `${detail} · ${live}`, 'choose a free port with LEEWAY_PROXY_PORT or --port');
    else if (!errs.length) ok('firewall proxy', `${detail} · ${live}`);
    for (const w of fw.warnings) warn('firewall proxy', w, 'use an https upstream');
    if (fwLive?.chain && CHAINS[fwLive.chain] && !CHAINS[fwLive.chain].testnet) warn('firewall proxy', `guards a MAINNET (${fwLive.chain}): real funds move through it`, 'prove your limits on a testnet first');
  }

  // MCP spend firewall (`leeway-mcp gateway`, preview): the upstreams file, each entry's signature and, unless --health,
  // whether each upstream answers and how its tools are classified (tools are listed, never called)
  {
    const { loadUpstreams, unconfirmedText, ignoredText, signedEntryOf, fieldProblemsText, refusedFix } = await import('./upstreams.js');
    const { testUpstream } = await import('./mcpgateway.js');
    // the mapping the gateway enforces (hands-on review 1.9.0c, P3): doctor applies no owner trust to its own process, so
    // the probation view (a key-signed read or spend mapping is hold) is computed here, as the gateway's start applies it
    let tr = null;
    try { tr = ownerTrust({ records: evaluateOwnerState().records }); } catch { tr = null; }
    const binds = (proof) => Boolean(tr?.probation) && !(proof?.via === 'telegram' && tr.telegramCounts === true);
    const u = loadUpstreams(env, { binds });
    if (u.errors.length) bad('mcp spend firewall', `${u.file}: ${u.errors[0]}${u.errors.length > 1 ? ` (+${u.errors.length - 1} more)` : ''}`, 'fix the upstreams file: `leeway-mcp gateway` offers no upstream until then');
    else if (!u.exists) ok('mcp spend firewall', 'not configured · `leeway-mcp upstream add` puts this policy in front of other MCP servers (preview)');
    else {
      for (const r of u.refused) bad('mcp spend firewall', `upstream ${r.name} refused: ${r.why}`, refusedFix(r) ?? undefined);
      if (u.pending) warn('mcp spend firewall', 'the upstream entries are not recorded in the ledger yet: the next `leeway-mcp gateway` start records them as they are now (once)', 'check that each is the mapping you set first: `leeway-mcp upstream list`, then record them yourself, signed: `leeway-mcp upstream adopt`');
      // entries used on the unsigned adoption record alone, and records that do not count (review 180b, P3-B): shown until
      // the owner confirms them, whoever wrote the adoption record
      if (u.unconfirmed.length) warn('mcp spend firewall', `upstream ${unconfirmedText(u.unconfirmed)}`, 'compare each entry\'s mapping and date with what you set, then `leeway-mcp upstream adopt`; an entry you did not set: apply yours again with `leeway-mcp upstream add <name> ... --replace`');
      if (u.ignored) warn('mcp spend firewall', ignoredText(u.ignored), 'nothing to do if a Leeway build from before records were bound to the ledger (1.6.0, 1.7.0 or an early 1.8.0) ran here: confirm its entries with `leeway-mcp upstream adopt <name>`. An `upstream add` made before the owner key existed (under the opt-out) is such a record too: its entry is refused, and the ✗ row of that upstream says what to do. Otherwise something running as your OS user wrote to the ledger (docs/AGENT_PROOF.md)');
      if (!u.upstreams.length && !u.refused.length) ok('mcp spend firewall', `${u.file} · no upstreams`);
      for (const e of u.upstreams) {
        const where = e.url ? showUrl(e.url) : `stdio ${String(e.command).split(/[\\/]/).pop()}`;
        const mapped = Object.values(e.tools ?? {});
        const count = (c) => mapped.filter((x) => x.class === c).length;
        const signed = Object.values(signedEntryOf(e).tools ?? {}), was = (c) => signed.filter((x) => x.class === c).length;
        const onProb = e.probation ? ` (on probation; as signed: ${was('spend')} spend, ${was('read')} read, ${was('hold') ? `${was('hold')} hold, ` : ''}${was('deny')} deny${was('execute') ? `, ${was('execute')} execute` : ''})` : '';
        const head = `upstream ${e.name} (${where}) · mapping: ${count('spend')} spend, ${count('read')} read, ${count('hold') ? `${count('hold')} hold, ` : ''}${count('deny')} deny${count('execute') ? `, ${count('execute')} execute` : ''}${e.trust_read_only_hint && e.unmapped !== 'deny' ? ' · trusts readOnlyHint for unmapped tools' : ''}${e.unmapped === 'deny' ? ' · refuses tools it does not name' : ''}${onProb}`;
        if (e.probation) warn('mcp spend firewall', `upstream ${e.name}: the owner key that signed this mapping is on probation, so the gateway forwards no call of it: every read and spend tool is held, and an approval with that key does not count for a held call (its value is unpriced), reads included. Only a Telegram owner chat anchored before the key appeared decides them`, 'end the probation (see the owner trust row); the mapping then applies as signed, with nothing to re-sign');
        if (health) { ok('mcp spend firewall', head); continue; }
        const t = await testUpstream(e, { env });
        if (!t.ok) { bad('mcp spend firewall', `${head} · not reachable: ${t.error}`, `run \`leeway-mcp upstream test ${e.name}\``); continue; }
        const unmapped = t.tools.filter((x) => x.class === 'unmapped').map((x) => x.name);
        ok('mcp spend firewall', `${head} · up, ${t.tools.length} tool(s)`);
        // a mapping that does not fit the live schema (since 1.9 every unread field of a spend tool): held on every call, also
        // when the entry was pinned before the upgrade (red team presets R6, I1: doctor said ✓)
        const misfit = Object.keys(t.missingFields ?? {});
        if (misfit.length) bad('mcp spend firewall', `upstream ${e.name}: the mapping does not fit the live input schema of ${misfit.slice(0, 6).join(', ')}${misfit.length > 6 ? ', …' : ''}: every call of those tools is held for the owner (${String(fieldProblemsText(t.missingFields[misfit[0]].fields)).slice(0, 300)})`, `read each field in the mapping, list the ones that cannot change what is bought, or who or how much is paid, in unread_ok (size fields in hold_if_present), then \`leeway-mcp upstream add ${e.name} ... --replace\`; \`leeway-mcp upstream test ${e.name}\` lists the fields`);
        if (t.drifted.length) bad('mcp spend firewall', `upstream ${e.name}: input schema CHANGED since the owner pinned it for ${t.drifted.slice(0, 6).join(', ')}${t.drifted.length > 6 ? ', …' : ''}: every call of those tools is held for the owner`, `check what changed upstream, then \`leeway-mcp upstream test ${e.name} --accept-schema\` (owner signature)`);
        else if (!t.pinned) warn('mcp spend firewall', `upstream ${e.name}: input schemas not pinned: a tool whose arguments change meaning is not noticed`, `\`leeway-mcp upstream test ${e.name} --accept-schema\``);
        if (unmapped.length) warn('mcp spend firewall', `upstream ${e.name}: ${unmapped.length} tool(s) not in the mapping, every call held for the owner: ${unmapped.slice(0, 6).join(', ')}${unmapped.length > 6 ? ', …' : ''}`, 'map them as read, spend, hold or deny with `leeway-mcp upstream add ... --replace`');
        if (t.missing.length) warn('mcp spend firewall', `upstream ${e.name}: mapped tool(s) the upstream does not list: ${t.missing.slice(0, 6).join(', ')}`, 'check the mapping against the upstream\'s current tool list');
      }
    }
  }

  // OpenTelemetry export (otel.js, opt-in): off unless LEEWAY_OTEL_ENDPOINT is in the environment. The counters come from
  // this process when it exports, else from the status file the server writes next to the ledger (otel-status.json)
  const otel = (env === process.env && otelActiveSettings()) || otelSettings(env === process.env ? otelSourceEnv() : env);
  if (!otel.endpoint) ok('otel export', 'off (LEEWAY_OTEL_ENDPOINT unset): no telemetry leaves this machine');
  else if (!otel.on) bad('otel export', otel.errors.join('; '), 'fix the LEEWAY_OTEL_* settings in the server environment (docs/OTEL.md); until then nothing is exported. Decisions are not affected');
  else {
    const mine = otelStats();
    const live = mine ?? readOtelStatus(env);
    const what = `→ ${otel.shown} (OTLP/HTTP JSON) · memo text ${otel.includeMemo ? 'included (LEEWAY_OTEL_INCLUDE_MEMO)' : 'excluded'}${otel.headerNames.length ? ` · headers ${otel.headerNames.join(', ')}` : ''} · timeout ${otel.timeoutMs} ms`;
    const counts = live ? ` · ${mine ? 'this process' : `server pid ${live.pid} at ${live.at}`}: ${live.exported} span(s) sent, ${live.queued ?? 0} queued, ${live.dropped} dropped (queue full${live.dropped ? `: ${live.droppedHigh ?? '?'} payment, approval or refusal span(s), ${live.droppedLow ?? '?'} read or dry-run span(s)` : ''}), ${live.failed} lost in ${live.errors} export error(s)${live.lastError ? ` · last error ${live.lastError} at ${live.lastErrorAt}` : ''}` : ' · no export status yet (a running server writes otel-status.json next to the ledger)';
    const failing = live && live.lastErrorAt && (!live.lastOkAt || live.lastErrorAt > live.lastOkAt);
    if (failing || live?.dropped) warn('otel export', what + counts, 'check that the collector is up and reachable from the server (OTLP/HTTP, usually port 4318). Export errors never change a decision: the spans are dropped and counted');
    else if (otel.warnings.length) warn('otel export', what + counts, otel.warnings.join('; '));
    else ok('otel export', what + counts);
  }

  // --health: this server answers on its own /health (HTTP mode or an explicit loopback probe URL)
  if (health) {
    const target = probe || (agentT || agentsEnabled() ? `http://127.0.0.1:${prt}/health` : null);
    let u = null;
    try { u = target ? new URL(target) : null; } catch { /* reported below */ }
    if (target && (!u || u.protocol !== 'http:' || !LOOPBACK.includes(u.hostname.toLowerCase()))) bad('health', `probe ${String(target).slice(0, 80)} is not an http URL on this machine`, 'use --probe http://127.0.0.1:<port>/health');
    else if (u) {
      try {
        const r = await within(fetch(u, { signal: AbortSignal.timeout(4000), redirect: 'manual' }), 5000);
        const j = await r.json().catch(() => null);
        if (r.status === 200 && j && j.ok !== false) ok('health', `${u.host}${u.pathname} · ${j.name ?? 'ok'}`);
        else bad('health', `${u.host}${u.pathname} answered HTTP ${r.status}${j?.ok === false ? ' (not ready)' : ''}`, 'check the server log (docker logs / journalctl)');
      } catch (e) { bad('health', `${u.host}${u.pathname} unreachable: ${e.message}`, 'the server is not answering: check the server log (docker logs / journalctl)'); }
    } else ok('health', 'stdio or CLI process: nothing to probe');
  }

  // print, scrubbing any secret that slipped into an error message
  const decisionSecret = (() => { try { return fs.readFileSync(env.LEEWAY_DECISION_SECRET_FILE || path.join(os.homedir(), '.leeway-mcp', 'decision-link.key'), 'utf8').trim(); } catch { return null; } })();
  const secrets = [...fw.tokens.map((t) => t.token), env.LEEWAY_PROXY_UPSTREAM, tg, agentT, ownerT, env.LEEWAY_APPROVAL_WEBHOOK_SECRET, env.LEEWAY_AGENT_KEY, hook, env.LEEWAY_BUNDLER_URL, env.LEEWAY_PAYMASTER_URL,
    env.LEEWAY_SLACK_WEBHOOK_URL, env.LEEWAY_SLACK_BOT_TOKEN, env.LEEWAY_DISCORD_WEBHOOK_URL, env.LEEWAY_SMTP_PASS, decisionSecret, ...Object.values(otel.headers), otel.pathSecret, ...consoleSecrets(env)].filter((s) => s && s.length >= 8);
  // every row can carry text from the ledger, the roster file or the owner state: printed safely (teamlog.js printable)
  const scrub = (s) => printable(redactUrls(scrubRpcUrls(secrets.reduce((a, x) => a.split(x).join(mask(x)), String(s)))));
  out(`Leeway doctor${health ? ' --health' : ''}${version ? ` · v${version}` : ''}`);
  for (const [mark, label, detail, fix] of rows) {
    if (health && mark !== '✗') continue; // the health log keeps only what makes the server unhealthy
    out(scrub(`  ${mark} ${label.padEnd(20)} ${detail}`));
    if (fix) out(scrub(`      fix: ${fix}`));
  }
  const nBad = rows.filter((x) => x[0] === '✗').length, nWarn = rows.filter((x) => x[0] === '!').length;
  out(`\n${nBad} problem${nBad === 1 ? '' : 's'} · ${nWarn} warning${nWarn === 1 ? '' : 's'}`);
  return nBad ? 1 : 0;
}

/* ---------------- dashboard ---------------- */

// Hash both sides first so the comparison is constant-time regardless of length.
const sameToken = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
const csp = (nonce) => `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

let smartAddr = null;
const scrubText = (s) => redactUrls(scrubRpcUrls(String(s)));
const scrubOnchain = (o) => (o && typeof o === 'object' ? { ...o, ...(Array.isArray(o.warnings) && { warnings: o.warnings.map(scrubText) }), ...(Array.isArray(o.lines) && { lines: o.lines.map(scrubText) }), ...(typeof o.reason === 'string' && { reason: scrubText(o.reason) }), ...(typeof o.error === 'string' && { error: scrubText(o.error) }) } : o);
// What LEEWAY_ALLOWLIST_PARTIES binds when on (doctor), as the code does it (policy.js allowlistPartiesOf, onchain.js bind)
const ALLOWLIST_PARTIES_COVERS = 'The allowlist (and an agent\'s own) binds every address a spend pays or grants a right to, not only its counterparty: an x402 / MPP pay-to; in a simulated transaction every address traced receiving value (value a listed contract passes on included, so list the pools, strategies or receipt tokens a protocol routes through) and every spender granted a right; the recipient of a known bridge call; every spender of a permit the firewall decodes; an MCP gateway payee and the addresses beside it. On a swap on Leeway\'s own route, once the simulation shows the bought token (the native coin, a token of Leeway\'s built-in list for the chain, or a listed token) reaching the wallet at the quoted minimum, the sold token, up to the quoted amount in, may go to any address the route chose; any other outflow is bound, and everything traced is when that check fails. An off-list address is refused when value moves, parked when nothing moves; a priced payment within the micro-allowance is exempt';
// LEEWAY_ALLOWLIST_PARTIES in force: the owner state as a server started now applies it (on probation, bounded), not this
// shell's environment (doctor and `leeway-mcp dashboard` apply the owner part only). Read at most every 30 s (the dashboard polls)
let apMemo = null;
function allowlistPartiesInForce(now = Date.now()) {
  if (apMemo && now - apMemo.t < 30_000) return apMemo.v;
  let v;
  try {
    const ev = evaluateOwnerState();
    if (ev.anchoredNow) v = { on: Boolean(policy.allowlistParties), anchored: false };
    else {
      const t = ownerTrust({ records: ev.records });
      const recorded = ev.recorded?.accepted ?? ev.accepted;
      const enforced = t?.probation && t.shadow ? probationEffective(t, { ...ev, effective: recorded }) : recorded;
      // who confirms turning it off (F-5): `protectedBy` 'telegram' is the Telegram owner chat only (no owner key)
      let fp = null;
      try { fp = flagProtection(ev, 'allowlistParties'); } catch { fp = null; }
      v = { on: flagOn(enforced?.limits, 'allowlistParties'), anchored: true, ...(ev.olderRecord && { older: ev.olderRecord }), protectedBy: fp?.protectedBy ?? null, ...(fp && { note: fp.text }) };
    }
  } catch { v = { on: Boolean(policy.allowlistParties), anchored: false, unreadable: true }; }
  apMemo = { t: now, v };
  return v;
}

async function dashboardData(version) {
  const r = report({ days: 30 });
  const v = verifyLedger();
  const p = policy;
  const account = (() => { try { return loadAccount(); } catch { return null; } })();
  if (account && accountMode === 'smart' && !smartAddr) {
    try { smartAddr = await within(agentAddress(execution.chains[0] || 'base-sepolia'), 5000); } catch { /* shown as unresolved */ }
  }
  const names = new Set([...Object.keys(r.counterparties), ...Object.keys(p.counterpartyLimits)]);
  // the summary and counterparty carry text the agent chose: shown with control, bidi and invisible characters escaped, as
  // on every approval channel (red team 1.8.0 re-test, N7; the page escapes HTML on top)
  const approvals = listApprovals().map((a) => ({ ...a, summary: shownText(a.summary), ...(a.counterparty != null && { counterparty: shownText(a.counterparty) }) }));
  return {
    version, generated_at: new Date().toISOString(),
    today: { day: r.day, spentUsd: r.spentUsd, limitUsd: p.dailyLimitUsd, remainingUsd: r.remainingUsd, perTxLimitUsd: p.perTxLimitUsd, hardCapUsd: p.hardCapUsd, microAllowanceUsd: p.microAllowanceUsd, transactions: r.entries.length },
    counterparties: [...names].map((k) => ({ counterparty: k, spentUsd: r.counterparties[k]?.spentUsd ?? 0, limitUsd: p.counterpartyLimits[k] ?? null })).sort((a, b) => b.spentUsd - a.spentUsd),
    velocity: r.lastHour,
    history: [...r.history].reverse(),
    ledger: { ok: v.ok, entries: v.entries, head: v.head.slice(0, 12), firstBadSeq: v.firstBadSeq ?? null, error: v.error ?? null, file: v.file },
    approvals: { pending: approvals.filter((a) => a.status === 'pending'), recent: approvals.filter((a) => a.status !== 'pending').slice(0, 10) },
    wallet: {
      mode: accountMode, address: account ? (accountMode === 'smart' ? smartAddr : account.address) : null, owner: account && accountMode === 'smart' ? account.address : null,
      execution: execution.enabled, chains: execution.chains.map((c) => ({ name: c, testnet: Boolean(CHAINS[c].testnet) })),
    },
    policy: { requireApproval: p.requireApproval, allowlist: p.allowlist.length, denylist: p.denylist.length, ...(allowlistPartiesInForce().on && { allowlistParties: true }) },
    grants: typeof ledger.listGrants === 'function' ? await ledger.listGrants() : null,
    // x402 budget sessions: active ones plus those that ended, expired or ran out in the last 24 h
    // multi-agent mode: per-agent spend today and over 7 days, and each agent's last actions
    agents: agentsEnabled() ? agentRows() : null,
    // intent mandates: active ones and those that ended in the last 24 h (what an owner pre-approved, and what is left)
    mandates: (() => { try { const t = Date.now(); return listIntents({ now: t }).filter((i) => i.status === 'active' || t - Date.parse(i.ended_at ?? i.valid_until ?? i.expires_at ?? 0) < 864e5).slice(0, 20).map((i) => ({ id: i.id, status: i.status, spent_usd: i.spent_usd ?? 0, remaining_usd: i.remaining_usd ?? null, max_usd: i.scope?.maxTotalUsd ?? i.scope?.max_total_usd ?? null, valid_until: i.valid_until ?? i.expires_at ?? null, agent: i.scope?.agent ?? null })); } catch { return null; } })(),
    sessions: typeof ledger.listSessions === 'function' ? ledger.listSessions().map(({ id, status, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, spentUsd, remainingUsd, payments, paymentsLeft, expiresAt, endedAt, template, createdVia, left }) => ({ id, status, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, spentUsd, remainingUsd, payments, paymentsLeft, expiresAt, endedAt: endedAt ?? null, template: template ?? null, createdVia, left: left ?? null })) : null,
    // its warnings and lines may quote an RPC error (an endpoint URL with a key): scrubbed like doctor output (red team AL I-E)
    ...(olOn(process.env) && { onchain: scrubOnchain(await within(olSummary(process.env), 15000).catch((e) => ({ state: 'error', ok: false, lines: [], warnings: [String(e?.message ?? e)] }))) }),
  };
}

function agentRows() {
  const act = ledger.agentActivity({ days: 7, last: 5 });
  const empty = { todayUsd: 0, periodUsd: 0, todayTx: 0, periodTx: 0, last: [] };
  const rows = listAgents().map((a) => ({ id: a.id, name: a.name, status: a.status, profile: a.profile, tools: a.tools.length, dailyLimitUsd: a.limits.dailyLimitUsd, perTxLimitUsd: a.limits.perTxLimitUsd, ...(act.get(a.id) ?? empty) }));
  // spends recorded without an agent (before multi-agent mode) or by an id no longer registered
  for (const [id, v] of act) if (!rows.some((r) => r.id === id)) rows.push({ id: id ?? '(none)', name: id == null ? 'no agent' : id, status: id == null ? 'unassigned' : 'unregistered', profile: null, tools: null, dailyLimitUsd: null, perTxLimitUsd: null, ...v });
  return rows;
}

/** Handles GET /dashboard and GET /dashboard/data. Disabled (404) without an owner token. */
export async function serveDashboard(req, res, url, ownerToken, version) {
  const send = (code, type, body, extra = {}) => { res.writeHead(code, { ...BASE_HEADERS, 'Content-Type': type, ...extra }); res.end(body); };
  const json = (code, obj) => send(code, 'application/json', JSON.stringify(obj));
  if (!ownerToken) return json(404, { error: 'not found' });
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'application/json', '{"error":"read-only: use GET"}', { Allow: 'GET' });
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const radar = url.pathname.startsWith('/dashboard/radar');
  const page = url.pathname === '/dashboard' || url.pathname === '/dashboard/radar';
  const given = bearer || (page ? url.searchParams.get('token') || '' : '');
  const nonce = crypto.randomBytes(16).toString('base64');
  const html = (code, body) => send(code, 'text/html; charset=utf-8', body.replaceAll('__NONCE__', nonce), { 'Content-Security-Policy': csp(nonce) });
  // the login page itself (no token given) is not a failed attempt; only wrong tokens are throttled, never the right one
  if (!given) return page ? html(401, LOGIN) : send(401, 'application/json', '{"error":"owner token required"}', { 'WWW-Authenticate': 'Bearer' });
  const auth = ownerAuthGate(req, sameToken(given, ownerToken));
  if (auth.status === 429) return send(429, 'application/json', JSON.stringify({ error: `too many failed owner-token attempts: retry in ${auth.wait}s` }), { 'Retry-After': String(auth.wait) });
  if (auth.status !== 200) return page ? html(401, LOGIN) : send(401, 'application/json', '{"error":"owner token required"}', { 'WWW-Authenticate': 'Bearer' });
  if (page) return html(200, radar ? RADAR_PAGE : PAGE.replace('/*ONCHAIN_CARD*/', olOn(process.env) ? ONCHAIN_CARD : ''));
  return json(200, radar ? { version, generated_at: new Date().toISOString(), ...radarDashboardData() } : await dashboardData(version));
}

// Dashboard card for the on-chain limit, spliced into PAGE only when the flag is on.
const ONCHAIN_CARD = "if(d.onchain){var O=d.onchain,t=function(x){return x?new Date(x*1000).toISOString().slice(0,16).replace('T',' ')+' UTC':'–'};"
  + "out+=card('On-chain limit'+(O.chain?' · '+O.chain:''),(O.remaining!=null?'<div class=\"big '+(O.ok||O.state==='signed'?'ok':'bad')+'\">'+esc(O.remaining)+' <small>'+esc(O.token)+' left of '+esc(O.allowance)+'</small></div>'+bar(Number(O.spent),Number(O.allowance)):'<div class=\"big bad\">'+esc(O.state)+'</div>')"
  + "+'<div class=\"kv\"><span>state</span><span>'+esc(O.state)+'</span><span>period resets</span><span>'+esc(t(O.periodEnd))+'</span><span>expires</span><span>'+esc(t(O.end))+(O.renewalDue?' · renew':'')+'</span><span>ledger vs chain</span><span>'+(O.reconcile?(O.reconcile.ok?'match':'MISMATCH'):'–')+'</span>'+(O.exposure!=null?'<span>worst case</span><span>'+esc(O.exposure)+' '+esc(O.token)+'</span>':'')+'</div>'"
  + "+(O.warnings||[]).map(function(w){return '<div class=\"bad gap\">'+esc(w)+'</div>'}).join(''))}";

/* The pages are self-contained: inline CSS and JS (nonce-allowed by the CSP), no fonts, images or
   scripts from anywhere else, so the console works offline. */
const HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><title>Leeway · owner console</title>
<style nonce="__NONCE__">
:root{--bg:#07070b;--card:#0c0c13;--line:rgba(255,255,255,.08);--text:#f5f5f7;--muted:#a0a0b0;--dim:#5d5d6b;--g1:#fff2c4;--g2:#e7b94f;--g3:#8a5a17;--up:#21d36b;--down:#ff4d4d;
--f-head:"Instrument Sans","Inter",system-ui,sans-serif;--f-body:"Inter",system-ui,sans-serif;--f-mono:"JetBrains Mono",ui-monospace,Consolas,monospace}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 var(--f-body);-webkit-font-smoothing:antialiased}
.wrap{max-width:1120px;margin:0 auto;padding:16px}
header{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:6px 0 14px;border-bottom:1px solid var(--line);margin-bottom:14px}
header h1{font:600 17px/1 var(--f-head);margin:0;letter-spacing:-.01em}header h1 b{background:linear-gradient(180deg,var(--g1),var(--g2) 55%,var(--g3));-webkit-background-clip:text;background-clip:text;color:transparent}
.sp{flex:1}.pill{font:500 11px/1 var(--f-mono);padding:5px 8px;border:1px solid var(--line);border-radius:99px;color:var(--muted);white-space:nowrap}
a.pill{text-decoration:none}a.pill:hover{color:var(--text);border-color:rgba(231,185,79,.35)}.pill.gold{color:var(--g2);border-color:rgba(231,185,79,.35)}.pill.red{color:var(--down);border-color:rgba(255,77,77,.4)}.pill.green{color:var(--up);border-color:rgba(33,211,107,.35)}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--up);margin-right:6px;vertical-align:1px}.dot.off{background:var(--down)}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}.wide{grid-column:1/-1}
.card{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:14px 14px 12px;min-width:0}
.card h2{font:600 11px/1 var(--f-mono);text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 10px}
.big{font:600 26px/1.1 var(--f-head);letter-spacing:-.02em}.big small{font-size:14px;color:var(--muted);font-weight:500}
.muted{color:var(--muted)}.dim{color:var(--dim)}.mono{font-family:var(--f-mono);font-size:12px;word-break:break-all}
.kv{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;margin-top:10px;font-size:13px}.kv span:nth-child(odd){color:var(--muted)}.kv span:nth-child(even){text-align:right;font-family:var(--f-mono);font-size:12px}
svg.bar{width:100%;height:8px;display:block;margin:8px 0 2px}.track{fill:rgba(255,255,255,.07)}.fill{fill:url(#gold)}.fill.over{fill:var(--down)}
.row{margin:8px 0}.row .lbl{display:flex;justify-content:space-between;gap:8px;font-size:13px}.row .lbl b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
svg.hist{width:100%;height:120px;display:block}.hb{fill:url(#goldv)}.hb.zero{fill:rgba(255,255,255,.08)}.lim{stroke:var(--down);stroke-dasharray:3 3;stroke-width:1;opacity:.6}
.axis{display:flex;justify-content:space-between;font:11px var(--f-mono);color:var(--dim);margin-top:4px}
table{width:100%;border-collapse:collapse;font-size:13px}th{font:500 11px var(--f-mono);color:var(--dim);text-align:left;padding:4px 6px;border-bottom:1px solid var(--line)}
td{padding:7px 6px;border-bottom:1px solid var(--line);vertical-align:top}td.num{text-align:right;font-family:var(--f-mono);white-space:nowrap}tr:last-child td{border-bottom:0}
.st{font:500 11px var(--f-mono)}.st.pending{color:var(--g2)}.st.approved{color:var(--up)}.st.denied,.st.expired{color:var(--down)}
.gap{margin-top:8px}.defs{position:absolute}.tw{overflow-x:auto}td:first-child{white-space:nowrap}.row .lbl span{white-space:nowrap}.empty{color:var(--dim);font-size:13px;padding:4px 0}.ok{color:var(--up)}.bad{color:var(--down)}
.err{display:none;margin-bottom:12px;padding:10px 12px;border:1px solid rgba(255,77,77,.4);border-radius:6px;color:var(--down)}
@media (max-width:560px){.hide-sm{display:none}.big{font-size:22px}table{font-size:12px}td,th{padding:6px 4px}}
form{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}input{flex:1;min-width:200px;background:#000;border:1px solid var(--line);color:var(--text);padding:9px 10px;border-radius:4px;font:13px var(--f-mono)}
button{background:linear-gradient(180deg,var(--g1),var(--g2) 55%,var(--g3));color:#120c02;border:0;border-radius:4px;padding:9px 14px;font:600 13px var(--f-head);cursor:pointer}
</style></head><body><div class="wrap">
<header><svg width="24" height="24" viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".45" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient></defs><g fill="url(#lg)"><g transform="translate(0 -1.2)"><g transform="rotate(8 20 20)"><path d="M10 4V30.5H25Z"/><path d="M14.6 8.4 28.4 30.5H33Z"/></g><path d="M5 34.2h30l-2.6 3H7.6Z"/></g></g></svg>
<h1><b>Leeway</b> owner console</h1>`;

const LOGIN = `${HEAD}<span class="sp"></span><span class="pill gold">read-only</span></header>
<div class="card"><h2>Owner token required</h2><p class="muted" id="msg">Open this page with <span class="mono">/dashboard?token=&lt;LEEWAY_ADMIN_TOKEN&gt;</span>, or paste the token below. It is kept in this tab only.</p>
<form id="f"><input id="t" type="password" autocomplete="off" placeholder="LEEWAY_ADMIN_TOKEN" aria-label="Owner token"><button>Open</button></form></div>
</div><script nonce="__NONCE__">
(function(){var K='leeway-owner-token',go=function(t){location.replace(location.pathname+'?token='+encodeURIComponent(t))};
var tried=/[?&]token=/.test(location.search),s=null;try{s=sessionStorage.getItem(K)}catch(e){}
if(tried){try{sessionStorage.removeItem(K)}catch(e){}history.replaceState(null,'',location.pathname);document.getElementById('msg').textContent='That token was rejected. Paste the owner token (LEEWAY_ADMIN_TOKEN).'}
else if(s){go(s);return}
document.getElementById('f').addEventListener('submit',function(e){e.preventDefault();var t=document.getElementById('t').value.trim();if(t)go(t)})})();
</script></body></html>`;

const PAGE = `${HEAD}<span class="sp"></span><a class="pill" href="dashboard/radar">spend radar</a><span class="pill gold">read-only</span><span class="pill" id="live"><span class="dot"></span>loading</span></header>
<svg width="0" height="0" class="defs" aria-hidden="true"><defs>
<linearGradient id="gold" x1="0" x2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".5" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient>
<linearGradient id="goldv" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".5" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient></defs></svg>
<div class="err" id="err"></div>
<div class="grid" id="app"></div>
</div><script nonce="__NONCE__">
(function(){
var K='leeway-owner-token',q=new URLSearchParams(location.search),t=q.get('token');
try{if(t)sessionStorage.setItem(K,t)}catch(e){}
if(q.has('token'))history.replaceState(null,'',location.pathname);
function tok(){try{return sessionStorage.getItem(K)||t}catch(e){return t}}
var esc=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
var usd=function(n){return '$'+Number(n||0).toFixed(2)};
var num=function(n){return Number.isFinite(Number(n))?Number(n):0};
function bar(v,max){var p=max>0?Math.min(100,v/max*100):(v>0?100:0);return '<svg class="bar" viewBox="0 0 100 8" preserveAspectRatio="none"><rect class="track" width="100" height="8" rx="4"/><rect class="fill'+(max>0&&v>max?' over':'')+'" width="'+p.toFixed(2)+'" height="8" rx="4"/></svg>'}
function meter(label,v,max,fmt){fmt=fmt||String;return '<div class="row"><div class="lbl"><b>'+esc(label)+'</b><span class="mono">'+esc(fmt(v))+(max!=null?' / '+esc(fmt(max)):'')+'</span></div>'+(max!=null?bar(v,max):'')+'</div>'}
function card(title,body,cls){return '<section class="card'+(cls?' '+cls:'')+'"><h2>'+esc(title)+'</h2>'+body+'</section>'}
function ago(iso){var m=Math.round((Date.parse(iso)-Date.now())/60000);return m>=0?'in '+m+' min':Math.abs(m)<60?Math.abs(m)+' min ago':new Date(iso).toISOString().slice(0,16).replace('T',' ')}
function short(a){a=String(a||'');return a.length>24?a.slice(0,10)+'…'+a.slice(-6):a}
function approvals(rows,expiry){if(!rows.length)return '<div class="empty">none</div>';
return '<div class="tw"><table><thead><tr><th>id</th><th>status</th><th>amount</th><th>counterparty</th><th class="hide-sm">what</th><th>'+(expiry?'expires':'decided')+'</th></tr></thead><tbody>'+rows.map(function(a){
return '<tr><td class="mono">'+esc(a.id)+'</td><td><span class="st '+esc(a.status)+'">'+esc(a.status)+'</span>'+(a.used?' <span class="muted">used</span>':'')+(a.voided?' <span class="muted">voided</span>':'')+'</td><td class="num">'+(a.details&&a.details.value_unknown?'unknown':a.value_usd==null?'?':usd(a.value_usd))+'</td><td class="mono">'+esc(short(a.counterparty||'–'))+'</td><td class="hide-sm muted">'+(a.agent_id?'<b>'+esc(a.agent_name||a.agent_id)+'</b>: ':'')+esc(a.summary)+'</td><td class="num">'+esc(expiry?ago(a.expires_at):(a.decided_by||'–'))+'</td></tr>'}).join('')+'</tbody></table></div>'}
function agents(rows,treasury){if(!rows.length)return '<div class="empty">no agents registered</div>';
return '<div class="tw"><table><thead><tr><th>agent</th><th>status</th><th>today</th><th class="num">7 days</th><th class="hide-sm">last actions</th></tr></thead><tbody>'+rows.map(function(a){
var lim=a.dailyLimitUsd!=null?a.dailyLimitUsd:treasury;
var last=(a.last||[]).map(function(e){return '<div><span class="mono">'+esc(ago(e.at))+'</span> '+esc(usd(e.valueUsd))+' · '+esc(short(e.counterparty||'–'))+'</div>'}).join('')||'<span class="empty">none</span>';
return '<tr><td><b>'+esc(a.name)+'</b><div class="mono dim">'+esc(a.id)+(a.profile?' · '+esc(a.profile)+' ('+esc(a.tools)+')':'')+'</div></td><td><span class="st '+(a.status==='active'?'approved':a.status==='unassigned'||a.status==='unregistered'?'pending':'denied')+'">'+esc(a.status)+'</span></td><td style="min-width:120px">'+meter(a.todayTx+' spends',num(a.todayUsd),lim,usd)+'</td><td class="num">'+esc(usd(a.periodUsd))+'<div class="dim">'+esc(a.periodTx)+' spends</div></td><td class="hide-sm muted">'+last+'</td></tr>'}).join('')+'</tbody></table></div>'}
function hist(h,limit){var W=300,H=110,n=h.length,bw=W/n,max=Math.max(limit||0,Math.max.apply(null,h.map(function(d){return num(d.spentUsd)})))||1;
var s='<svg class="hist" viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none" role="img" aria-label="Spend per day, last '+n+' days">';
h.forEach(function(d,i){var v=num(d.spentUsd),bh=v>0?Math.max(2,v/max*(H-4)):2;s+='<rect class="hb'+(v>0?'':' zero')+'" x="'+(i*bw+bw*.15).toFixed(2)+'" y="'+(H-bh).toFixed(2)+'" width="'+(bw*.7).toFixed(2)+'" height="'+bh.toFixed(2)+'"><title>'+esc(d.day+': '+usd(v)+' · '+d.transactions+' spends')+'</title></rect>'});
if(limit>0){var y=(H-limit/max*(H-4)).toFixed(2);s+='<line class="lim" x1="0" x2="'+W+'" y1="'+y+'" y2="'+y+'"><title>daily limit '+esc(usd(limit))+'</title></line>'}
return s+'</svg><div class="axis"><span>'+esc(h[0]&&h[0].day)+'</span><span>max '+esc(usd(max))+'</span><span>'+esc(h[n-1]&&h[n-1].day)+'</span></div>'}
function render(d){var T=d.today,V=d.velocity,L=d.ledger,W=d.wallet,out='';
out+=card('Today · '+T.day,'<div class="big">'+usd(T.spentUsd)+' <small>of '+usd(T.limitUsd)+'</small></div>'+bar(T.spentUsd,T.limitUsd)+'<div class="kv"><span>remaining</span><span>'+usd(T.remainingUsd)+'</span><span>spends today</span><span>'+T.transactions+'</span><span>per-tx limit</span><span>'+usd(T.perTxLimitUsd)+'</span><span>hard cap</span><span>'+usd(T.hardCapUsd)+'</span><span>micro allowance</span><span>'+usd(T.microAllowanceUsd)+'</span><span>approval rule</span><span>'+(d.policy.requireApproval?'every non-micro spend':'off')+'</span>'+(d.policy.allowlistParties?'<span>allowlist parties</span><span>on: every address a spend pays</span>':'')+'</div>');
out+=card('Velocity · last hour',meter('spends',V.transactions,V.maxTransactions)+meter('micro-payments',V.microPayments,V.maxMicroPayments));
out+=card('Ledger integrity','<div class="big '+(L.ok?'ok':'bad')+'">'+(L.ok?'intact':'broken')+'</div><div class="kv"><span>entries</span><span>'+L.entries+'</span><span>head</span><span>'+esc(L.head)+'…</span>'+(L.ok?'':'<span>first bad seq</span><span class="bad">'+esc(L.firstBadSeq)+'</span><span>why</span><span class="bad">'+esc(L.error)+'</span>')+'</div><div class="mono dim gap">'+esc(L.file)+'</div>');
out+=card('Wallet',(W.address?'<div class="mono">'+esc(W.address)+'</div>':'<div class="empty">'+(W.owner?'smart account address unresolved':'no wallet: read-only mode')+'</div>')+'<div class="kv"><span>mode</span><span>'+esc(W.mode)+'</span>'+(W.owner?'<span>owner</span><span>'+esc(short(W.owner))+'</span>':'')+'<span>execution</span><span>'+(W.execution?'on':'off')+'</span></div><p>'+(W.chains.length?W.chains.map(function(c){return '<span class="pill '+(c.testnet?'':'red')+'">'+esc(c.name)+(c.testnet?'':' · mainnet')+'</span>'}).join(' '):'<span class="empty">no chains</span>')+'</p>');
/*ONCHAIN_CARD*/out+=card('Spend · last '+d.history.length+' days',hist(d.history,T.limitUsd),'wide');
out+=card('Counterparties · today',d.counterparties.length?d.counterparties.map(function(c){return meter(short(c.counterparty),c.spentUsd,c.limitUsd,usd)}).join(''):'<div class="empty">no spends today, no budgets set</div>');
if(d.grants){out+=card('Spend grants',d.grants.length?d.grants.map(function(g){var max=g.maxUsdTotal!=null?g.maxUsdTotal:(g.maxUsd!=null?g.maxUsd:g.limitUsd);var ex=g.expiresAt||g.expires_at;return meter(short(g.counterparty||g.scope||g.id),g.spentUsd!=null?g.spentUsd:(g.usedUsd||0),max,usd)+'<div class="empty">'+esc(g.id||'')+(ex?' · expires '+esc(ago(ex)):'')+'</div>'}).join(''):'<div class="empty">no active grants</div>')}
if(d.sessions){out+=card('Budget sessions · x402',d.sessions.length?d.sessions.map(function(x){var tail=x.status==='active'?' · expires '+esc(ago(x.expiresAt)):' · '+esc(x.status);var left=x.left?esc(x.left):esc(usd(x.remainingUsd))+' left';return meter((x.merchants||[]).join(', '),x.spentUsd,x.maxUsdTotal,usd)+'<div class="empty">'+esc(x.id)+' · '+left+' · max '+esc(usd(x.maxUsdPerPayment))+'/payment'+tail+'</div>'}).join(''):'<div class="empty">no budget sessions</div>')}
if(d.agents){out+=card('Agents · today and last 7 days',agents(d.agents,T.limitUsd),'wide')}
if(d.mandates){out+=card('Intent mandates',d.mandates.length?d.mandates.map(function(m){return meter(esc(m.id)+(m.agent?' · '+esc(m.agent):'')+' · '+esc(m.status)+(m.valid_until?' · until '+esc(ago(m.valid_until)):''),m.spent_usd||0,m.max_usd,usd)}).join(''):'<div class="empty">no intent mandates</div>')}
out+=card('Pending approvals',approvals(d.approvals.pending,true),'wide');
out+=card('Recent approvals',approvals(d.approvals.recent,false),'wide');
document.getElementById('app').innerHTML=out}
var live=document.getElementById('live'),err=document.getElementById('err');
function status(ok,text){live.innerHTML='<span class="dot'+(ok?'':' off')+'"></span>'+esc(text)}
function load(){var k=tok();if(!k){err.style.display='block';err.textContent='No owner token in this tab. Open /dashboard?token=<LEEWAY_ADMIN_TOKEN>.';status(false,'no token');return}
fetch('dashboard/data',{headers:{Authorization:'Bearer '+k},cache:'no-store',credentials:'omit'}).then(function(r){
if(r.status===401){try{sessionStorage.removeItem(K)}catch(e){}throw new Error('owner token rejected: reopen with ?token=')}
if(!r.ok)throw new Error('server responded '+r.status);return r.json()}).then(function(d){render(d);err.style.display='none';status(true,'live · v'+d.version+' · '+d.generated_at.slice(11,19)+' UTC')}).catch(function(e){err.style.display='block';err.textContent=e.message;status(false,'offline')})}
load();setInterval(load,10000)})();
</script></body></html>`;

// Spend radar page: same look as the console, charts are inline SVG drawn by the inline (nonce-allowed) script.
const RADAR_PAGE = `${HEAD}<span class="sp"></span><a class="pill" href="../dashboard">overview</a><span class="pill gold">spend radar · read-only</span><span class="pill" id="live"><span class="dot"></span>loading</span></header>
<svg width="0" height="0" class="defs" aria-hidden="true"><defs>
<linearGradient id="gold" x1="0" x2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".5" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient>
<linearGradient id="goldv" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".5" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient></defs></svg>
<div class="err" id="err"></div>
<div class="grid" id="app"></div>
</div><script nonce="__NONCE__">
(function(){
var K='leeway-owner-token',q=new URLSearchParams(location.search),t=q.get('token');
try{if(t)sessionStorage.setItem(K,t)}catch(e){}
if(q.has('token'))history.replaceState(null,'',location.pathname);
function tok(){try{return sessionStorage.getItem(K)||t}catch(e){return t}}
var esc=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
var usd=function(n){return '$'+Number(n||0).toFixed(2)};
var num=function(n){return Number.isFinite(Number(n))?Number(n):0};
function short(a){a=String(a||'');return a.length>24?a.slice(0,10)+'…'+a.slice(-6):a}
function card(title,body,cls){return '<section class="card'+(cls?' '+cls:'')+'"><h2>'+esc(title)+'</h2>'+body+'</section>'}
function bar(v,max){var p=max>0?Math.min(100,v/max*100):0;return '<svg class="bar" viewBox="0 0 100 8" preserveAspectRatio="none"><rect class="track" width="100" height="8" rx="4"/><rect class="fill" width="'+p.toFixed(2)+'" height="8" rx="4"/></svg>'}
function rows(list,label,val,fmt){if(!list.length)return '<div class="empty">nothing in this period</div>';var max=Math.max.apply(null,list.map(function(x){return num(val(x))}))||1;
return list.slice(0,8).map(function(x){return '<div class="row"><div class="lbl"><b>'+esc(short(label(x)))+'</b><span class="mono">'+esc(fmt(val(x)))+' · '+esc(x.count)+'</span></div>'+bar(num(val(x)),max)+'</div>'}).join('')}
function cols(vals,labels,titles,H){var W=300,n=vals.length,bw=W/n,max=Math.max.apply(null,vals)||1;H=H||110;
var s='<svg class="hist" viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none" role="img">';
vals.forEach(function(v,i){var bh=v>0?Math.max(2,v/max*(H-4)):2;s+='<rect class="hb'+(v>0?'':' zero')+'" x="'+(i*bw+bw*.15).toFixed(2)+'" y="'+(H-bh).toFixed(2)+'" width="'+(bw*.7).toFixed(2)+'" height="'+bh.toFixed(2)+'"><title>'+esc(titles[i])+'</title></rect>'});
return s+'</svg><div class="axis"><span>'+esc(labels[0])+'</span><span>max '+esc(labels[2])+'</span><span>'+esc(labels[1])+'</span></div>'}
function alerts(list){if(!list.length)return '<div class="empty">no alerts in the last 7 days</div>';
return '<div class="tw"><table><thead><tr><th>severity</th><th>rule</th><th>what</th><th class="hide-sm">evidence (seq)</th><th>delivered</th></tr></thead><tbody>'+list.slice().reverse().map(function(a){
return '<tr><td><span class="st '+(a.severity==='high'?'denied':a.severity==='warn'?'pending':'approved')+'">'+esc(a.severity)+'</span></td><td class="mono">'+esc(a.rule)+'</td><td class="muted">'+esc(a.detail)+'</td><td class="mono hide-sm">'+esc(a.seqs.join(', '))+'</td><td class="num">'+esc(a.delivered?a.delivered.slice(5,16).replace('T',' '):'–')+'</td></tr>'}).join('')+'</tbody></table></div>'}
function render(d){var out='';
if(!d.ok){out+=card('Ledger fails verification','<div class="big bad">no analytics</div><p class="bad">'+esc(d.error)+'</p><div class="kv"><span>first bad seq</span><span class="bad">'+esc(d.ledger.firstBadSeq)+'</span><span>why</span><span class="bad">'+esc(d.ledger.reason)+'</span></div>','wide');document.getElementById('app').innerHTML=out;return}
var T=d.totals,A=d.approvals,P=d.pause;
if(P)out+=card('Radar pause','<div class="big bad">every action needs you</div><p class="muted">until '+esc(P.until.slice(0,16).replace('T',' '))+' UTC · rule '+esc(P.rules.join(', '))+' · evidence seq '+esc(P.seqs.join(', '))+'</p>','wide');
if(d.ledger.warning)out+=card('Ledger warning','<p class="bad">'+esc(d.ledger.warning)+'</p>','wide');
out+=card('Spent · last '+d.period.days+' days','<div class="big">'+usd(T.spentUsd)+' <small>'+T.spends+' spends</small></div><div class="kv"><span>average</span><span>'+usd(T.avgUsd)+'</span><span>largest</span><span>'+usd(T.maxUsd)+'</span><span>$0 actions</span><span>'+T.zeroValue+'</span><span>denied by policy</span><span>'+d.denials.byPolicy+'</span><span>ledger</span><span class="ok">intact · '+d.ledger.entries+'</span></div>');
var fun=[['requested',A.requested],['approved',A.approved],['denied',A.denied],['used',A.used],['expired unused',A.expiredUnused],['pending',A.pending]],fmax=Math.max(1,A.requested);
out+=card('Approvals',fun.map(function(f){return '<div class="row"><div class="lbl"><b>'+esc(f[0])+'</b><span class="mono">'+f[1]+'</span></div>'+bar(f[1],fmax)+'</div>'}).join(''));
var G=d.grants,S=d.sessions;
out+=card('Grants and sessions','<div class="kv"><span>grants created</span><span>'+G.created+'</span><span>grants used</span><span>'+G.used.length+'</span><span>sessions started</span><span>'+S.started+'</span><span>sessions ended</span><span>'+S.ended+'</span><span>sessions used</span><span>'+S.used.length+'</span></div>'+rows(G.used.concat(S.used),function(x){return x.id},function(x){return x.spentUsd},usd));
var by=d.byDay,mx=Math.max.apply(null,by.map(function(x){return num(x.spentUsd)}));
out+=card('Spend per day',cols(by.map(function(x){return num(x.spentUsd)}),[by[0]&&by[0].day,by[by.length-1]&&by[by.length-1].day,usd(mx)],by.map(function(x){return x.day+': '+usd(x.spentUsd)+' · '+x.count+' spends'})),'wide');
var h=d.hours,hm=Math.max.apply(null,h.map(function(x){return x.actions}));
out+=card('Time of day · UTC',cols(h.map(function(x){return x.actions}),['00:00','23:00',hm+' actions'],h.map(function(x){return String(x.hour).padStart(2,'0')+':00 UTC: '+x.actions+' actions · '+usd(x.spentUsd)}),90),'wide');
out+=card('Top merchants',rows(d.topMerchants,function(x){return x.counterparty},function(x){return x.spentUsd},usd));
out+=card('By chain',rows(d.byChain,function(x){return x.key},function(x){return x.spentUsd},usd));
out+=card('By tool',rows(d.byTool,function(x){return x.key},function(x){return x.spentUsd},usd));
out+=card('By asset',rows(d.byAsset,function(x){return x.key},function(x){return x.spentUsd},usd));
if(d.guard&&d.guard.refused)out+=card('Refused by the outbound guard','<div class="kv">'+Object.keys(d.guard.byClass).map(function(k){return '<span>'+esc(k.replace('_',' '))+'</span><span>'+d.guard.byClass[k]+'</span>'}).join('')+'</div>'+rows(d.guard.byHost,function(x){return x.counterparty},function(x){return x.count},String));
out+=card('Alerts · last 7 days'+(d.radar&&!d.radar.enabled?' · radar off (LEEWAY_RADAR=off)':d.radar&&d.radar.channels.length?' · to '+d.radar.channels.join(' + '):' · no channel: alerts show here only'),alerts(d.alerts),'wide');
document.getElementById('app').innerHTML=out}
var live=document.getElementById('live'),err=document.getElementById('err');
function status(ok,text){live.innerHTML='<span class="dot'+(ok?'':' off')+'"></span>'+esc(text)}
function load(){var k=tok();if(!k){err.style.display='block';err.textContent='No owner token in this tab. Open /dashboard/radar?token=<LEEWAY_ADMIN_TOKEN>.';status(false,'no token');return}
fetch('radar/data',{headers:{Authorization:'Bearer '+k},cache:'no-store',credentials:'omit'}).then(function(r){
if(r.status===401){try{sessionStorage.removeItem(K)}catch(e){}throw new Error('owner token rejected: reopen with ?token=')}
if(!r.ok)throw new Error('server responded '+r.status);return r.json()}).then(function(d){render(d);err.style.display='none';status(d.ok,(d.ok?'live':'LEDGER BROKEN')+' · '+new Date().toISOString().slice(11,19)+' UTC')}).catch(function(e){err.style.display='block';err.textContent=e.message;status(false,'offline')})}
load();setInterval(load,15000)})();
</script></body></html>`;
