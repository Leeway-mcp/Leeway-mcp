// Approvals opened from the chat client: MCP URL-mode elicitation (preview, LEEWAY_ELICIT=preview, environment only).
// Design and threat model: docs/design/elicitation-approvals.md. Preview (1.3.0), off by default; internal red team AI fixed.
//
// When a tool parks a spend for the owner, a stdio Leeway whose MCP client declared `elicitation.url` sends one
// `elicitation/create` request (MCP 2025-11-25, mode "url") asking the client to open the owner's own decision page for
// that request. That is all it does:
//   - the URL is a chat-client approve link (decisions.js, ch: "elicit") on LEEWAY_DECISION_BASE_URL: it decides nothing
//     by itself. Its page approves only with the owner passphrase (an owner key whose encrypted file is on this server is
//     required, else nothing is sent), it has no deny twin, and its guesses are budgeted apart from the other links;
//   - the client's answer is never read as a decision. "accept" means the user agreed to open the URL; "decline",
//     "cancel", an error, a timeout or no answer change nothing either. The parked result the agent gets is exactly the
//     result it gets with the preview off, and the request stays pending until the owner decides on a decision surface;
//   - the message is fixed text (request id, the decision host): no summary, merchant or token text an attacker shaped;
//   - nothing secret goes out: no decision-link secret, no deny link, no 4-character code, no agent or admin token;
//   - stdio only (index.js): in HTTP mode the MCP client is the agent itself by construction, and the stateless server
//     does not see client capabilities after the first request anyway;
//   - one elicitation per request per process, and at most ELICIT_MAX_PER_WINDOW in ELICIT_WINDOW_MS, so an agent that
//     parks many requests cannot flood the owner with prompts until one gets accepted out of habit;
//   - off unless LEEWAY_ELICIT=preview in the environment (config.env cannot set it), and with it off nothing here runs;
//   - the same gate as the MCP Apps card's decision page (decisions.js decisionPageProblem): on a plain-http loopback
//     base URL the link goes out only after the listener there proved it is this Leeway's decision server
//     (checkDecisionPage, run by prepareElicit before maybeElicit).
import crypto from 'node:crypto';
import { configErrors, elicitSetting } from './config.js';
import { elicitationLink, decisionPageProblem, checkDecisionPage, decisionBaseUrl } from './decisions.js';
import { APPROVAL_ID_RE } from './approvals.js';

export { elicitSetting };
{ const s = elicitSetting(); if (s.error) configErrors.push(s.error); }

/** The tools whose parked result can start an elicitation (the tools that park a spend for an owner decision). */
export const ELICIT_TOOLS = ['send_transaction', 'execute_swap', 'x402_pay', 'x402_mcp_pay', 'revoke_allowance']; // x402_mcp_pay: LEEWAY_PAID_MCP=preview only
export const ELICIT_MAX_PER_WINDOW = 5;
export const ELICIT_WINDOW_MS = 10 * 60_000;
const MAX_WAIT_MS = 15 * 60_000;

const sentFor = new Map(); // approval id -> time an elicitation was sent for it (this process)
const sentTimes = []; // times of every elicitation sent (this process)

/** True when the client capabilities declare URL-mode elicitation (an empty `elicitation: {}` means form only). */
export function clientSupportsUrlElicitation(caps) {
  const e = caps?.elicitation;
  return Boolean(e && typeof e === 'object' && e.url && typeof e.url === 'object' && !Array.isArray(e.url));
}

/** The approval id of a parked tool result (status pending_approval), or null. Never throws. */
export function parkedApprovalId(result) {
  if (!result || result.isError) return null;
  const text = result.content?.[0]?.type === 'text' ? result.content[0].text : null;
  if (typeof text !== 'string' || text.length > 200_000) return null;
  try {
    const out = JSON.parse(text);
    const id = out && out.status === 'pending_approval' ? String(out.approval_id ?? '') : '';
    return APPROVAL_ID_RE.test(id) ? id.toUpperCase() : null;
  } catch { return null; }
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

/**
 * The `elicitation/create` params for a pending approval, or null when no chat-client link can be minted (see
 * decisions.js decisionPageProblem, shared with the MCP Apps card). Fixed message text: the request id and the decision
 * host, nothing else.
 */
export function elicitationParams(approvalId, now = Date.now()) {
  return build(approvalId, now)?.params ?? null;
}
function build(approvalId, now) {
  if (decisionPageProblem()) return null;
  const link = elicitationLink(approvalId, now);
  if (!link) return null;
  const host = hostOf(decisionBaseUrl());
  return { expiresAt: link.expiresAt, params: {
    mode: 'url',
    elicitationId: crypto.randomUUID(),
    url: link.url,
    message: `Leeway: request ${approvalId} is waiting for the owner's decision. This opens it on your own Leeway decision page (${host}). Opening it approves nothing: only your owner passphrase on that page does. Leeway never asks for a passphrase, code or key in the chat.`,
  } };
}

/** Why no elicitation goes out for this approval right now (rate limits), or null. Counts it when null. */
function rateLimited(approvalId, now) {
  while (sentTimes.length && now - sentTimes[0] > ELICIT_WINDOW_MS) sentTimes.shift();
  if (sentFor.has(approvalId)) return 'already sent for this request';
  if (sentTimes.length >= ELICIT_MAX_PER_WINDOW) return `rate limit (${ELICIT_MAX_PER_WINDOW} per ${ELICIT_WINDOW_MS / 60_000} minutes)`;
  sentFor.set(approvalId, now);
  sentTimes.push(now);
  return null;
}

/**
 * After a tool result: when it parked a request, the preview is on, the client declared URL elicitation and a
 * chat-client link can be minted, sends one elicitation/create and returns at once. The result is never changed.
 * Returns { sent: false, reason } or { sent: true, elicitationId, answer } where `answer` settles with the client's
 * action ("accept" | "decline" | "cancel") or "error"; it is only logged (never the URL), never acted on.
 * `server` is the low-level SDK Server (McpServer.server).
 */
export function maybeElicit(server, result, { relatedRequestId, log = () => {}, now = Date.now() } = {}) {
  try {
    if (!elicitSetting().on) return { sent: false, reason: 'off' };
    const id = parkedApprovalId(result);
    if (!id) return { sent: false, reason: 'not parked' };
    if (!clientSupportsUrlElicitation(server?.getClientCapabilities?.())) return { sent: false, reason: 'client did not declare URL elicitation' };
    const problem = decisionPageProblem();
    if (problem) return { sent: false, reason: problem };
    const built = build(id, now);
    if (!built) return { sent: false, reason: 'request not pending' };
    const limited = rateLimited(id, now);
    if (limited) return { sent: false, reason: limited };
    const { params } = built;
    // wait for the answer as long as the link lives (at most 15 minutes): the SDK cancels the prompt after that
    const timeout = Math.max(1000, Math.min(MAX_WAIT_MS, (Date.parse(built.expiresAt) || now) - now));
    const answer = server.elicitInput(params, { ...(relatedRequestId != null && { relatedRequestId }), timeout })
      .then((r) => (['accept', 'decline', 'cancel'].includes(r?.action) ? r.action : 'error'), () => 'error')
      .then((action) => { log(`chat-client approval prompt for ${id}: ${action} (nothing is decided by this answer)`); return action; });
    return { sent: true, elicitationId: params.elicitationId, answer };
  } catch {
    return { sent: false, reason: 'error' };
  }
}

/**
 * Runs the decision-page check maybeElicit reads (decisions.js checkDecisionPage: on a loopback base URL, the challenge
 * to the listener there, cached briefly). Never throws; with the preview off it does nothing.
 */
export async function prepareElicit() {
  if (!elicitSetting().on) return;
  try { await checkDecisionPage(); } catch { /* no prompt then: maybeElicit reads the problem */ }
}

/** Why the preview will send nothing at all on this server (startup log), or null when it can: the card's own check. */
export async function elicitStartupProblem() {
  if (!elicitSetting().on) return null;
  try { return await checkDecisionPage(); } catch { return 'the check failed'; }
}

/** Test hook: forget what was sent (rate limits). */
export function _resetElicitState() { sentFor.clear(); sentTimes.length = 0; }
