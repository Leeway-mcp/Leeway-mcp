// Approval cards in MCP Apps hosts (preview, LEEWAY_MCP_APPS=on, environment only). Claude, ChatGPT, VS Code and the
// other hosts that implement the MCP Apps extension (io.modelcontextprotocol/ui, spec 2026-01-26) render the resource
// ui://leeway/approval-card next to the result of a tool that can park a request. Design, sources and threat model:
// docs/design/mcp-apps-approval-cards.md.
//
// The card is a read-only mirror of the stored request. It cannot approve or deny anything, and no MCP tool can:
//   - everything the card can reach (the tool result, and the tools/call and resources/read the host relays for it)
//     the agent can reach as well: the host relays them over the agent's own MCP connection, and the server cannot tell
//     the two apart. "App-only" tools (visibility ["app"]) are hidden from the model by the host, not by the server, and
//     a host without MCP Apps lists them like any other tool, so no decision is ever made through one;
//   - it shows the request and sends the owner to where approving is already bound to the owner: the Telegram owner
//     chat (a plain link to the bot, never a token), the decision links already delivered to Slack, Discord or email,
//     or `leeway-mcp approve <id>` in a terminal (the owner passphrase with an owner key, each approver's own key in
//     team mode). With `on`, no result carries a decision link or anything that mints one (decisions.js); `preview`
//     adds one chat-client link that is not a credential (see below);
//   - the only tools it calls are approval_status and intent_status (read-only), for the request it shows;
//   - its HTML is static: the same bytes for every request and every configuration, no data, no secret. Its CSP allows
//     its own inline script and style only (by hash), no network, no frames, no forms; it renders every field with
//     textContent and creates no links. It registers no tools of its own, so the model cannot call into it.
//
// Text-only hosts are unaffected: a result keeps its `content` text unchanged; the card data rides in result `_meta`
// under `icu.leeway/approval-card` (nothing in it is secret), and hosts without MCP Apps ignore the tools' `_meta.ui`.
// With LEEWAY_MCP_APPS off (the default) nothing here is registered and tools/list is byte-for-byte what it was.
//
// LEEWAY_MCP_APPS=preview (1.5.0, docs/design/mcp-apps-cards.md) adds one thing: for a pending approval the card
// data carries `decide.page`, the owner's own decision page for that request, and the card shows an "Open decision page"
// button that opens it in the browser through ui/open-link after a click. The URL is a chat-client approve link
// (decisions.js elicitationLink, ch: "elicit"), the same one the elicitation preview hands to the MCP client, because
// the agent can read it too: it is minted only with an owner key whose encrypted file is on this server, decision links
// on, a base URL in canonical form that fits the link pattern (no credentials) and no team setting, and only for a page
// known to be Leeway's (decisions.js decisionPageProblem): an https base URL on a host that is not a name of this
// machine, or (stdio only, never in a container or remote session) a plain-http loopback one whose listener has just
// answered a challenge keyed with the decision-link secret, which only a listener bound to exactly that loopback address
// answers; this process's own listener has to answer it too. Its page approves only with the owner passphrase (never
// the typed code, never a passkey), its wrong guesses have their own budget, and GET never decides. On a click the card
// first asks approval_status and opens only the page in that fresh answer. The card still cannot approve, no tool
// decides, and nothing is embedded: the card's CSP keeps frame-src 'none' and /decide refuses framing.
import { configErrors, mcpAppsSetting } from './config.js';
import { elicitationLink, decisionPageProblem, checkDecisionPage, DECIDE_PAGE_SOURCE, DECIDE_PAGE_RE } from './decisions.js';
import { getApproval, getApprovalRecord, APPROVAL_ID_RE, agentApprovalView } from './approvals.js';
import { telegramEnabled, telegramBotUsername, telegramChatIsPrivate } from './telegram.js';
import { teamEnabled, linkCanApprove } from './team.js';
import { sessionLine, RECAP_LINE_MAX } from './sessiontext.js';
import { recapFor } from './content.js';
import { cardText, num, list, iso, STYLE, THEME_JS, viewCsp, viewHtml, VIEW_RESOURCE_UI } from './cardkit.js';
import { BUDGET_URI, BUDGET_TOOLS, registerBudgetResource } from './budgetcard.js';
import { sessionOfferFor } from './sessionoffer.js';
import { agentBudget } from './policy.js';

export const CARD_URI = 'ui://leeway/approval-card';
export const CARD_MIME = 'text/html;profile=mcp-app';
/** The MCP Apps extension id (client capability `extensions["io.modelcontextprotocol/ui"]`). */
export const APPS_EXTENSION = 'io.modelcontextprotocol/ui';
/** Result `_meta` key that carries the card data (never a secret, nothing about the owner's setup). */
export const CARD_META_KEY = 'icu.leeway/approval-card';
/** Tools whose results the card renders: every tool that can park a request, plus the two that read one back. */
export const CARD_TOOLS = ['send_transaction', 'execute_swap', 'x402_pay', 'x402_mcp_pay', 'revoke_allowance', 'propose_intent', 'approval_status', 'intent_status'];
/** The only tools the card may call (read-only, to refresh what it shows), and their id argument. */
export const READ_BACK = { approval_status: 'approval_id', intent_status: 'intent_id' };

/* ---------------- setting ---------------- */
// LEEWAY_MCP_APPS: on | off (default off), read in config.js. An invalid value refuses start-up (index.js).
export { mcpAppsSetting };
{ const s = mcpAppsSetting(); if (s.error) configErrors.push(s.error); }

/* ---------------- tool metadata ---------------- */
/**
 * The `_meta` of tool `name` with MCP Apps on. Card tools link the card (`_meta.ui.resourceUri`, plus the legacy flat
 * `ui/resourceUri` older hosts read). Every tool but the two read-back tools gets visibility ["model"]: a host must
 * refuse a tools/call for it from any app view, so a compromised view of this server can neither spend nor make the
 * server fetch, scan or list anything. Only approval_status and intent_status are ["model", "app"]: the card refreshes
 * with them.
 */
export function uiToolMeta(name, config = {}, { preview = mcpAppsSetting().preview } = {}) {
  const card = CARD_TOOLS.includes(name);
  // LEEWAY_MCP_APPS=preview: my_budget and list_sessions link the budget card (budgetcard.js), with the spec's nested
  // key only (the flat key is deprecated); they stay model-only: the budget card calls no tool
  const budget = preview && BUDGET_TOOLS.includes(name);
  return { ...config._meta, ui: { ...(card && { resourceUri: CARD_URI }), ...(budget && { resourceUri: BUDGET_URI }), visibility: READ_BACK[name] ? ['model', 'app'] : ['model'] }, ...(card && { 'ui/resourceUri': CARD_URI }) };
}

/* ---------------- the card data ---------------- */
// Every text field is cleaned and bounded by cardText (cardkit.js) and rendered as text only.
export { cardText };
const assets = (xs) => (Array.isArray(xs) ? xs.slice(0, 8).map((x) => ({ amount: cardText(x?.amount, 40), symbol: cardText(x?.symbol, 48), value_usd: num(x?.value_usd) })) : []);
// how many entries a list had beyond what the card shows (the stored *_total, approvals.js boundedDetails)
const more = (xs, total, k) => { const n = Array.isArray(xs) ? xs.length : 0; return Math.max(0, Math.max(num(total) ?? 0, n) - Math.min(k, n)); };
const ID16 = /^[0-9A-F]{16}$/;
// the arguments of an MCP spend firewall call as stored (approvals.js boundedDetails): not whitespace-collapsed like
// cardText (a space inside a value is part of it), only control and direction characters blanked
const argsOf = (d) => {
  if (typeof d.arguments !== 'string') return {};
  const shown = d.arguments.slice(0, 4096).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ');
  const total = Number.isSafeInteger(d.arguments_bytes) ? d.arguments_bytes : 0;
  return { arguments: shown, arguments_not_shown: Math.max(0, total - Buffer.byteLength(shown)) };
};
// an x402 POST's request facts (1.13, approvals.js boundedDetails requestOf): server-written, re-checked here
const requestOfCard = (d) => {
  const r = d.request;
  if (!r || typeof r !== 'object' || r.method !== 'POST' || !/^[0-9a-f]{64}$/.test(String(r.body_sha256 ?? '')) || !Number.isSafeInteger(r.body_bytes)) return {};
  // key names from the body (agent-written) apart from the server's shape labels, so the card can label them (round 2 L1)
  const keys = (Array.isArray(r.hidden_keys) ? r.hidden_keys : []).filter((k) => typeof k === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(k)).slice(0, 5);
  const kinds = (Array.isArray(r.hidden_kinds) ? r.hidden_kinds : []).filter((k) => typeof k === 'string' && /^[A-Za-z0-9 ()-]{1,48}$/.test(k)).slice(0, 4);
  return { request: { method: 'POST', body_bytes: r.body_bytes, body_sha256: r.body_sha256, content_type: r.content_type ? cardText(r.content_type, 48) : null, preview: ['full', 'redacted', 'none'].includes(r.preview) ? r.preview : 'none', hidden: Number.isSafeInteger(r.hidden) && r.hidden > 0 ? r.hidden : 0, hidden_keys: keys, hidden_kinds: kinds } };
};
const MANDATE_ID = /^M[0-9A-F]{16}$/;
const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'expired', 'used'];
// approval_status shows the effective status (approvals.js agentApprovalView): "used" for an approved request already
// used, "approved (unsigned: ...)" or "approved (quorum not met: ...)" for one the server would refuse to use
const statusOf = (s) => { const v = String(s ?? ''); return APPROVAL_STATUSES.includes(v) ? v : /^approved \(/.test(v) ? 'approved' : 'unknown'; };
const INTENT_STATUSES = ['pending', 'active', 'approved', 'denied', 'expired', 'used_up', 'ended', 'unsigned', 'unrecorded', 'invalid', 'not_yet_valid', 'over_limit'];
const KINDS = { tx: 'Transaction', swap: 'Swap', x402: 'x402 payment', proxy_tx: 'Firewall: transaction', proxy_raw: 'Firewall: raw transaction', proxy_calls: 'Firewall: batched calls', proxy_sign: 'Firewall: signature', proxy_mcp: 'MCP spend firewall: upstream tool call' };
const actionOf = (kind) => KINDS[kind] ?? (kind ? cardText(kind, 40) : 'Request');

function agentOf(a) {
  if (a?.agent_id != null && a.agent_id !== '') return { id: cardText(a.agent_id, 64), name: cardText(a.agent_name ?? a.agent_id, 64) };
  if (a?.agent_label != null && a.agent_label !== '') return { id: cardText(a.agent_label, 64), name: cardText(a.agent_label, 64) };
  return null;
}
const quorumOf = (q) => (q && typeof q === 'object' ? { required: num(q.required), approved_by: list(q.approved_by, 20, 32), denied_by: list(q.denied_by, 20, 32), met: Boolean(q.met), progress: cardText(q.progress, 200) } : null);

/**
 * The one piece of the owner's setup the card data carries: the Telegram bot's public t.me address, offered only for a
 * private owner chat outside team mode (null otherwise). Nothing about the owner key, the team, the channels or the
 * decision links: `_meta` reaches every client, and the card shows the same generic ways to decide for everyone.
 */
export function decideFor({ tg = { enabled: telegramEnabled, username: telegramBotUsername(), privateChat: telegramChatIsPrivate() } } = {}) {
  const team = teamEnabled() || !linkCanApprove();
  const ok = tg.enabled && !team && tg.privateChat && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(String(tg.username ?? ''));
  return { tg_url: ok ? `https://t.me/${tg.username}` : null };
}

/**
 * The decision-page URL the card's button opens (LEEWAY_MCP_APPS=preview): decisions.js DECIDE_PAGE_SOURCE, checked again
 * inside the card. https on any plain host, or http on a loopback address; an optional base path; then /decide?t=<one
 * token>. No credentials, no fragment, no other parameter, no other scheme.
 */
export { DECIDE_PAGE_SOURCE, DECIDE_PAGE_RE };

/**
 * `decide.page` for a pending approval: { url, expires_at } of a chat-client approve link to the owner's own decision
 * page, or null. Only with LEEWAY_MCP_APPS=preview, and only when decisions.js can mint a chat-client link (owner key
 * file on this server, decision links on, a canonical base URL that fits the link pattern, no team setting) and the
 * page is known to be Leeway's (decisions.js decisionPageProblem: an https base URL on a host that is not a name of
 * this machine; in stdio mode, outside a container or remote session, also a plain-http loopback one whose listener
 * answered the challenge, which only a listener bound to exactly that address answers, this process's own included;
 * never after this process's own listener failed to start). The link is minted from the stored record, never from the
 * data passed in; the caller has already scoped the request to the calling agent.
 */
export function decidePageFor(id, now = Date.now()) {
  if (!mcpAppsSetting().preview || !ID16.test(String(id))) return null;
  if (decisionPageProblem()) return null;
  let link = null;
  try { link = elicitationLink(String(id), now); } catch { return null; }
  if (!link || typeof link.url !== 'string' || !DECIDE_PAGE_RE.test(link.url)) return null;
  return { url: link.url, expires_at: iso(link.expiresAt) };
}

// the chain or network of a stored request (approvals.js chainOf, set at creation from its own parameters), or null
const chainFor = (id) => { try { const c = getApprovalRecord(id)?.chain; return typeof c === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(c) ? c : null; } catch { return null; } };

/**
 * What the calling agent may still spend today (LEEWAY_MCP_APPS=preview, only when it may call my_budget): the smaller
 * of its own and the treasury's remaining daily budget, as my_budget shows it. Display only.
 */
export function budgetLeftFor(agent = null, visible = null) {
  if (!mcpAppsSetting().preview || !visible?.has?.('my_budget')) return null;
  try {
    const b = agentBudget(agent ?? null);
    return { remaining_usd: num(b.effectiveRemainingUsd), limit_usd: num(b.dailyLimitUsd), spent_usd: num(b.spentTodayUsd) };
  } catch { return null; }
}

/**
 * The session offer for a pending x402 approval (LEEWAY_MCP_APPS=preview, sessionoffer.js): the terms `leeway-mcp
 * session suggest` proposes for this request's exact merchant host and agent, and the command, or null. Display only.
 */
export function sessionOfferForCard(a) {
  if (!mcpAppsSetting().preview || a?.status !== 'pending' || a?.kind !== 'x402' || typeof a.session_host !== 'string' || !a.session_host) return null;
  const o = sessionOfferFor({ host: a.session_host, agentId: a.agent_id ?? null, valueUsd: num(a.value_usd) });
  if (!o) return null;
  return {
    merchant: cardText(o.merchant, 100), budget_usd: num(o.budget_usd), per_payment_usd: num(o.per_payment_usd), max_payments: num(o.max_payments), hours: num(o.hours),
    trust: o.trust === 'verified' ? 'verified' : 'ledger', approvals: num(o.approvals), command: cardText(o.command, 300), covers_this: typeof o.covers_this === 'boolean' ? o.covers_this : null,
  };
}

/**
 * Card data for a stored approval (approvals.js pub). `visible`: the tools this server exposes (refresh needs
 * approval_status). `agent`: the bound agent id in multi-agent mode (preview: whose budget the card shows).
 */
export function approvalCard(a, { notified = null, visible = null, tg, agent = null } = {}) {
  if (!a || typeof a !== 'object' || !APPROVAL_ID_RE.test(String(a.id ?? ''))) return null;
  const id = String(a.id).toUpperCase();
  const d = a.details && typeof a.details === 'object' ? a.details : {};
  const status = statusOf(a.status);
  const page = status === 'pending' ? decidePageFor(id) : null;
  const budget = budgetLeftFor(agent, visible);
  const offer = status === 'pending' ? sessionOfferForCard(a) : null;
  return {
    v: 1, type: 'approval', id, status, used: Boolean(a.used) || status === 'used',
    ...(/^approved \(/.test(String(a.status ?? '')) && { not_usable: cardText(a.status, 120) }),
    // an approval settled unused (approvals.js voidApproval, 1.11): it stays `expired`, and the card says it was voided and why
    ...(status === 'expired' && a.voided && typeof a.voided === 'object' && { voided: { reason: cardText(a.voided.reason ?? 'stale pins', 40), at: iso(a.voided.at) } }),
    ...(budget && { budget }),
    ...(offer && { session_offer: offer }),
    action: actionOf(a.kind), summary: cardText(a.summary, 400), chain: chainFor(id),
    // a value the gateway could not read or price (details.value_unknown) is no price on the card, never $0 or the dollar
    // count of an asset it cannot read (red team 1.8.0 round 4, R4-2)
    value_usd: d.value_unknown === true ? null : num(a.value_usd), counterparty: a.counterparty ? cardText(a.counterparty, 100) : null,
    out: assets(d.out), in: assets(d.in), allowances: list(d.approvals, 10, 160),
    risk: d.risk ? cardText(d.risk, 250) : null, warnings: list(d.warnings, 3, 160), onchain: d.onchain ? cardText(d.onchain, 300) : null,
    // an MCP spend firewall call: its arguments, whatever the risk, and how many bytes the card does not show; an x402
    // POST: its body preview the same way, and its request facts (method, size, digest, what the preview hides)
    ...argsOf(d), ...requestOfCard(d),
    more: { out: more(d.out, d.out_total, 8), in: more(d.in, d.in_total, 8), allowances: more(d.approvals, d.approvals_total, 10), warnings: more(d.warnings, d.warnings_total, 3), reasons: more(a.reasons, null, 10) },
    reasons: list(a.reasons, 10, 300), agent: agentOf(a),
    created_at: iso(a.created_at), expires_at: iso(a.expires_at), use_by: iso(a.use_by), decided_by: a.decided_by ? cardText(a.decided_by, 64) : null,
    quorum: quorumOf(a.quorum),
    // x402: the owner's budget sessions for this merchant and what each has left (approvals.js `sessions`, display only)
    sessions: Array.isArray(a.sessions) && a.sessions.length ? a.sessions.slice(0, 3).filter((s) => s && typeof s === 'object').map((s) => cardText(sessionLine(s), 300)) : null,
    // x402 after a budget session: what it already bought (content.js recapFor: cleaned labels, sized like every
    // channel's line, so the same items), display only
    recap: ((t) => (t ? cardText(t, RECAP_LINE_MAX) : null))(recapFor(a)),
    notified: Array.isArray(notified) ? notified.filter((c) => ['telegram', 'slack', 'discord', 'email', 'webhook'].includes(c)) : null,
    decide: { ...decideFor(tg ? { tg } : undefined), ...(page && { page }) },
    refresh: visible?.has('approval_status') && ID16.test(id) ? { tool: 'approval_status', arguments: { approval_id: id } } : null,
  };
}

/** Card data for an intent request or mandate (intents.js view): every scope field, as Telegram's intentText shows it. */
export function intentCard(i, { visible = null, tg } = {}) {
  if (!i || typeof i !== 'object' || !MANDATE_ID.test(String(i.id ?? '').toUpperCase()) || !i.scope || typeof i.scope !== 'object') return null;
  const id = String(i.id).toUpperCase();
  const s = i.scope;
  const sym = (xs) => (Array.isArray(xs) ? xs.slice(0, 10).map((x) => cardText(x?.symbol ? `${x.symbol} ${x.asset ?? ''}` : x?.asset, 64)).filter(Boolean) : []);
  return {
    v: 1, type: 'intent', id, status: INTENT_STATUSES.includes(i.status) ? i.status : 'unknown',
    scope_action: cardText(s.action, 20), chain: cardText(s.chain, 32),
    action: `Intent mandate: ${cardText(s.action, 20)} on ${cardText(s.chain, 32)}`, purpose: cardText(s.purpose, 280),
    value_usd: num(s.max_total_usd), per_tx_usd: num(s.max_per_tx_usd), max_transactions: num(s.max_transactions), hours: num(s.hours),
    assets: sym(s.assets), buy_assets: sym(s.buy_assets), counterparties: list(s.counterparties, 20, 100),
    contract: s.contract ? cardText(s.contract, 42) : null, methods: list(s.methods, 10, 10), max_slippage_bps: num(s.max_slippage_bps), schemes: list(s.schemes, 2, 8),
    // exact allowance pins (contract-call): what the mandate lets the agent grant, never left out
    allowances: Array.isArray(s.allowances) ? s.allowances.slice(0, 5).map((x) => ({ amount_atomic: cardText(x?.amount_atomic, 80), token: cardText(x?.token, 42), spender: cardText(x?.spender, 42), amount: x?.amount != null ? cardText(x.amount, 60) : null, symbol: x?.symbol != null ? cardText(x.symbol, 16) : null, value_usd: num(x?.value_usd) })) : null,
    agent: s.agent ? { id: cardText(s.agent, 64), name: cardText(s.agent, 64) } : null,
    scope_hash: i.scope_hash ? cardText(i.scope_hash, 64) : null,
    created_at: iso(i.created_at), expires_at: iso(i.expires_at), valid_until: iso(i.valid_until),
    spent_usd: num(i.spent_usd), remaining_usd: num(i.remaining_usd), transactions_left: num(i.transactions_left),
    quorum: quorumOf(i.quorum),
    decide: decideFor(tg ? { tg } : undefined),
    refresh: visible?.has('intent_status') ? { tool: 'intent_status', arguments: { intent_id: id } } : null,
  };
}

/** Card data for a result that parked nothing (sent, paid, blocked, proposed to a Safe...): status and reason only. */
const resultCard = (name, out) => ({ v: 1, type: 'result', tool: name, status: cardText(out?.status ?? 'done', 40) || 'done', note: cardText(out?.reason ?? out?.note ?? '', 300) || null });

/**
 * The card data for one tool result object, or null. A parked request is read back from the store (scoped to the
 * calling agent, `mine`), so the card shows what the owner will be asked, not what the result text says.
 */
export function cardFor(name, out, { mine = {}, visible = null, tg } = {}) {
  if (!out || typeof out !== 'object') return null;
  if (name === 'approval_status') return approvalCard(out, { visible, tg, agent: mine.agent ?? null });
  if (name === 'intent_status' || name === 'propose_intent') return intentCard(out, { visible, tg });
  if (out.status === 'pending_approval' && typeof out.approval_id === 'string') {
    const a = agentApprovalView(getApproval(out.approval_id, mine));
    return a ? approvalCard(a, { notified: out.notified_via, visible, tg, agent: mine.agent ?? null }) : null;
  }
  return resultCard(name, out);
}

/**
 * Before the card data is built (LEEWAY_MCP_APPS=preview only): runs the loopback check decidePageFor reads
 * (decisions.js checkDecisionPage, cached briefly). Never throws; without the preview it does nothing.
 */
export async function prepareCard() {
  if (!mcpAppsSetting().preview) return;
  try { await checkDecisionPage(); } catch { /* no page then: decidePageFor reads the problem */ }
}

/**
 * Adds the card data to a tool result (`_meta`), leaving `content` (what text-only hosts and the model read) as it was.
 * Error results and results that are not JSON are returned unchanged.
 */
export function withCard(name, result, opts = {}) {
  if (!result || result.isError || !Array.isArray(result.content) || result.content[0]?.type !== 'text') return result;
  let out;
  try { out = JSON.parse(result.content[0].text); } catch { return result; }
  let model = null;
  try { model = cardFor(name, out, opts); } catch { model = null; } // the card never breaks a tool result
  return model ? { ...result, _meta: { ...(result._meta ?? {}), [CARD_META_KEY]: model } } : result;
}

/* ---------------- the card (static HTML) ---------------- */
// The stylesheet is shared with the budget card (cardkit.js STYLE): Leeway's dark base and gold, a light variant for
// hosts that say their theme is light, no remote fonts.

// The view side of the MCP Apps bridge (JSON-RPC 2.0 over postMessage with the host), without the SDK so the card
// needs no external script. It accepts messages from its parent window only, answers every host request other than
// ping and teardown with "method not found" (it has no tools), calls only approval_status / intent_status for the
// request on screen, and opens only https://t.me/<bot> through ui/open-link after a click. No innerHTML anywhere.
const SCRIPT = String.raw`(function () {
'use strict';
var PROTOCOL = '2026-01-26';
var META = 'icu.leeway/approval-card';
var READ_BACK = { approval_status: 'approval_id', intent_status: 'intent_id' };
var ID_RE = { approval_status: /^[0-9A-F]{16}$/, intent_status: /^M[0-9A-F]{16}$/ };
var TG_RE = /^https:\/\/t\.me\/[A-Za-z][A-Za-z0-9_]{4,31}$/;
var PAGE_RE = /${DECIDE_PAGE_SOURCE}/;
var DELAYS = [5000, 10000, 15000, 30000];
var MAX_POLLS = 120;
var CHANNELS = { telegram: 'Telegram', slack: 'Slack', discord: 'Discord', email: 'Email', webhook: 'Webhook' };
var CMD_RE = /^npx -y leeway-mcp session start --merchant [A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})? --budget [0-9]+(?:\.[0-9]+)? --per-payment [0-9]+(?:\.[0-9]+)? --max-payments [0-9]{1,6} --hours [0-9]+(?:\.[0-9]+)?(?: --agent [a-z0-9][a-z0-9_-]{0,31})?$/;
var TAGS ={ approval: { pending: 'Owner approval needed', approved: 'Approved by the owner', denied: 'Denied by the owner', expired: 'Expired', used: 'Approved and used' },
  intent: { pending: 'Intent mandate: owner approval needed', active: 'Mandate active', approved: 'Mandate approved', denied: 'Mandate denied', expired: 'Mandate expired', used_up: 'Mandate used up', ended: 'Mandate ended' } };
var root = document.getElementById('root');
var up = window.parent;
var nextId = 1, waiting = {}, host = null, model = null, timer = null, polls = 0, statusText = '', lastSize = '';
${THEME_JS}

function send(msg) { if (up && up !== window) up.postMessage(msg, '*'); }
function request(method, params) {
  var id = nextId++;
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { delete waiting[id]; reject(new Error('no answer from the chat app')); }, 20000);
    waiting[id] = { resolve: resolve, reject: reject, t: t };
    send({ jsonrpc: '2.0', id: id, method: method, params: params });
  });
}
function notify(method, params) { send({ jsonrpc: '2.0', method: method, params: params }); }
function reply(id, result, error) { send(error ? { jsonrpc: '2.0', id: id, error: error } : { jsonrpc: '2.0', id: id, result: result }); }

window.addEventListener('message', function (ev) {
  if (ev.source !== up) return;
  var m = ev.data;
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return;
  if (typeof m.method !== 'string') {
    var w = waiting[m.id];
    if (!w) return;
    delete waiting[m.id];
    clearTimeout(w.t);
    if (m.error) { var err = new Error(String((m.error && m.error.message) || 'error')); err.code = m.error && m.error.code; w.reject(err); } else w.resolve(m.result);
    return;
  }
  if (m.id !== undefined && m.id !== null) {
    if (m.method === 'ui/resource-teardown') { stop(); reply(m.id, {}); return; }
    if (m.method === 'ping') { reply(m.id, {}); return; }
    reply(m.id, null, { code: -32601, message: 'Method not found: this card exposes no tools' });
    return;
  }
  if (m.method === 'ui/notifications/tool-result') onResult(m.params, false);
  else if (m.method === 'ui/notifications/host-context-changed') { applyTheme(m.params); render(); }
  else if (m.method === 'ui/notifications/tool-cancelled') { stop(); setStatus('The call was cancelled.'); }
});

function modelOf(result) {
  if (!result || typeof result !== 'object') return null;
  var meta = result._meta && result._meta[META];
  if (meta && typeof meta === 'object' && meta.v === 1 && typeof meta.type === 'string') return meta;
  // a host that drops result _meta: read the request id and status from the text the model sees, then refresh
  var c = Array.isArray(result.content) ? result.content[0] : null;
  var out = null;
  try { out = c && c.type === 'text' ? JSON.parse(c.text) : null; } catch (e) { out = null; }
  if (!out || typeof out !== 'object') return { v: 1, type: 'result', status: result.isError ? 'error' : 'done', note: null };
  var aid = String(out.approval_id || (out.kind !== undefined ? out.id : '') || '').toUpperCase();
  var mid = String(out.id || '').toUpperCase();
  if (ID_RE.approval_status.test(aid)) return { v: 1, type: 'approval', id: aid, status: out.status === 'pending_approval' ? 'pending' : String(out.status || 'unknown'), expires_at: out.expires_at || null, reasons: Array.isArray(out.reasons) ? out.reasons.map(String) : [], refresh: { tool: 'approval_status', arguments: { approval_id: aid } } };
  if (ID_RE.intent_status.test(mid)) return { v: 1, type: 'intent', id: mid, status: String(out.status || 'unknown'), expires_at: out.expires_at || null, refresh: { tool: 'intent_status', arguments: { intent_id: mid } } };
  return { v: 1, type: 'result', status: String(out.status || 'done'), note: out.reason ? String(out.reason) : null };
}

function onResult(result, fromRefresh) {
  var next = modelOf(result);
  if (!next) return;
  if (fromRefresh && (!model || next.id !== model.id || next.type !== model.type)) { schedule(); return; } // never switch to another request
  // a refresh that lacks decide keeps only the public Telegram link, never the decision page (that comes from fresh data only)
  if (fromRefresh && next.type === model.type && !next.decide && model.decide && typeof model.decide.tg_url === 'string') next.decide = { tg_url: model.decide.tg_url };
  model = next;
  render();
  if (!fromRefresh && model.refresh && !model.decide) refresh(); // stub from the text: fetch the full record once
  schedule();
}

function canRefresh() {
  var r = model && model.refresh;
  if (!r || typeof r !== 'object' || !READ_BACK.hasOwnProperty(r.tool)) return false;
  var id = r.arguments && r.arguments[READ_BACK[r.tool]];
  return ID_RE[r.tool].test(String(id)) && String(id) === model.id;
}
function schedule() {
  clearTimeout(timer);
  timer = null;
  if (!canRefresh() || model.status !== 'pending' || polls >= MAX_POLLS) return;
  if (!host || !host.hostCapabilities || !host.hostCapabilities.serverTools) return;
  var exp = Date.parse(model.expires_at || '');
  if (isFinite(exp) && Date.now() > exp + 60000) return;
  timer = setTimeout(function () { refresh(); }, DELAYS[Math.min(polls, DELAYS.length - 1)]);
}
function refresh() {
  if (!canRefresh()) return;
  polls++;
  var tool = model.refresh.tool, args = {};
  args[READ_BACK[tool]] = model.id;
  request('tools/call', { name: tool, arguments: args }).then(function (res) {
    if (res && res.isError) { setStatus('Could not refresh the status.'); schedule(); return; }
    setStatus('Status checked at ' + new Date().toISOString().slice(11, 19) + ' UTC.');
    onResult(res, true);
  }, function (e) { setStatus('Could not refresh the status (' + String(e && e.message || 'error') + ').'); schedule(); });
}
function stop() { clearTimeout(timer); timer = null; polls = MAX_POLLS; }

function openTelegram(url) {
  if (typeof url !== 'string' || !TG_RE.test(url)) return;
  request('ui/open-link', { url: url }).then(function (r) {
    if (r && r.isError) setStatus('The link was not opened.');
  }, function () {
    try { if (window.openai && typeof window.openai.openExternal === 'function') { window.openai.openExternal({ href: url }); return; } } catch (e) { /* fall through */ }
    setStatus('This chat app did not open the link. Open it yourself: ' + url);
  });
}

// the decision page (LEEWAY_MCP_APPS=preview): only a URL that passes PAGE_RE, only after a click, in the browser
function pageOf(m) {
  var p = m && m.type === 'approval' && m.decide && m.decide.page;
  if (!p || typeof p !== 'object' || typeof p.url !== 'string' || p.url.length > 1600) return null;
  var g = PAGE_RE.exec(p.url);
  if (!g) return null;
  var exp = Date.parse(p.expires_at || '');
  if (!isFinite(exp)) return null; // a page without a valid expiry is no page
  return { url: p.url, host: g[1].replace(/^https?:\/\//, ''), expired: Date.now() > exp };
}
// The decision-page button: on a click the card first asks approval_status for the request on screen and opens only the
// page in that fresh answer (pending, same id, a valid unexpired URL), never a URL from older data. Without serverTools
// (no way to check first) the card shows no button.
function canCheck() { return Boolean(host && host.hostCapabilities && host.hostCapabilities.serverTools); }
function openFresh() {
  if (!model || model.type !== 'approval' || !ID_RE.approval_status.test(String(model.id)) || !canCheck()) return;
  var id = model.id;
  setStatus('Checking the request before opening the page...');
  request('tools/call', { name: 'approval_status', arguments: { approval_id: id } }).then(function (res) {
    var next = res && !res.isError ? modelOf(res) : null;
    if (!next || next.type !== 'approval' || next.id !== id || !model || model.id !== id) { setStatus('Could not check the request, so nothing was opened.'); return; }
    onResult(res, true); // the same path as a refresh: the page can come only from this answer
    var pg = model.status === 'pending' ? pageOf(model) : null;
    if (!pg || pg.expired) { setStatus(model.status === 'pending' ? 'No decision page is available for this request right now, so nothing was opened.' : 'This request is ' + String(model.status) + ' now; nothing was opened.'); return; }
    setStatus('');
    openPage(pg.url);
  }, function () { setStatus('Could not check the request, so nothing was opened.'); });
}

// A refusal (the user said no, a host policy) or any other error ends here: no fallback opener and the URL is never
// shown. Only a host without ui/open-link at all (-32601 method not found) gets the ChatGPT opener, and the URL as text
// only when there is no opener either.
function openPage(url) {
  if (typeof url !== 'string' || !PAGE_RE.test(url)) return;
  request('ui/open-link', { url: url }).then(function (r) {
    if (r && r.isError) setStatus('The link was not opened.');
  }, function (e) {
    if (!e || e.code !== -32601) { setStatus('The link was not opened. Decide in Telegram, from the links Leeway sent you, or in a terminal.'); return; }
    try { if (window.openai && typeof window.openai.openExternal === 'function') { window.openai.openExternal({ href: url }); return; } } catch (x) { setStatus('The link was not opened.'); return; }
    setStatus('This chat app cannot open links. Open it yourself in your browser: ' + url);
  });
}

function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}
function money(v) { return typeof v === 'number' && isFinite(v) ? '$' + v.toFixed(2) : null; }
function when(v) {
  var t = Date.parse(v || '');
  if (!isFinite(t)) return null;
  var d = new Date(t).toISOString(), mins = Math.round((t - Date.now()) / 60000);
  return d.slice(0, 10) + ' ' + d.slice(11, 16) + ' UTC' + (mins > 0 ? ' (in ' + mins + ' min)' : mins < 0 ? ' (' + (-mins) + ' min ago)' : ' (now)');
}
function assetText(xs) {
  if (!Array.isArray(xs) || !xs.length) return null;
  return xs.map(function (x) { var u = money(x && x.value_usd); return String(x && x.amount) + ' ' + String(x && x.symbol) + (u ? ' (' + u + ')' : ''); }).join(', ');
}
function strings(xs) { return Array.isArray(xs) ? xs.filter(function (x) { return typeof x === 'string' && x; }) : []; }
function row(dl, label, value, cls, extra) {
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return;
  dl.appendChild(el('dt', null, label));
  var dd = el('dd', cls || null);
  dd.setAttribute('dir', 'auto');
  if (Array.isArray(value)) {
    var ul = el('ul');
    value.forEach(function (v) { var li = el('li', null, v); li.setAttribute('dir', 'auto'); ul.appendChild(li); });
    dd.appendChild(ul);
  } else dd.appendChild(el('span', null, String(value)));
  if (extra) dd.appendChild(el('span', 'more', extra));
  dl.appendChild(dd);
}
// what a bounded list left out: never silent
function moreText(n) { return typeof n === 'number' && n > 0 ? ' +' + n + ' more (see the full request in Telegram or leeway-mcp approvals)' : null; }
function moreOf(m, key) { return m.more && typeof m.more === 'object' ? moreText(m.more[key]) : null; }
function setStatus(text) { statusText = String(text || ''); render(); }
function line(sec, text, command) {
  var p = el('p', 'line');
  p.appendChild(el('span', null, text));
  if (command) p.appendChild(el('code', null, command));
  sec.appendChild(p);
}

// the amount and what it is, large: what the owner is asked about
function hero(m) {
  var h = el('div', 'hero');
  if (typeof m.value_usd === 'number') h.appendChild(el('span', 'big', money(m.value_usd)));
  else h.appendChild(el('span', 'big unknown', 'No price'));
  h.appendChild(el('span', 'sub', String(m.action || 'Request') + (typeof m.chain === 'string' ? ' on ' + m.chain : '')));
  root.appendChild(h);
}
// where the request is: requested, the owner's decision, approved, used (or denied, or expired)
function steps(m) {
  var st = String(m.status), decided = Boolean(m.decided_by);
  var s = [['Requested', 'done'], ['Owner decides', 'todo'], ['Approved', 'todo'], ['Used', 'todo']];
  if (st === 'pending') s[1][1] = 'now';
  else if (st === 'denied') { s[1] = ['Denied', 'bad']; s.length = 2; }
  else if (st === 'expired' && m.voided) { s[1][1] = 'done'; s[2][1] = 'done'; s[3] = ['Voided', 'bad']; }
  else if (st === 'expired' && !decided) { s[1] = ['Expired undecided', 'bad']; s.length = 2; }
  else if (st === 'expired') { s[1][1] = 'done'; s[2][1] = 'done'; s[3] = ['Expired unused', 'bad']; }
  else if (st === 'approved') { s[1][1] = 'done'; s[2][1] = m.not_usable ? 'bad' : 'now'; if (m.not_usable) s[2][0] = 'Not usable'; }
  else if (st === 'used') { s[1][1] = 'done'; s[2][1] = 'done'; s[3][1] = 'done'; }
  else return;
  var box = el('div', 'steps');
  s.forEach(function (x) { var d = el('div', 'step ' + x[1]); var b = el('div', 'bar'); b.appendChild(el('span', 'fill')); d.appendChild(b); d.appendChild(el('span', 'lbl', x[0])); box.appendChild(d); });
  root.appendChild(box);
}
// The session offer (LEEWAY_MCP_APPS=preview): the terms session suggest proposes for this merchant and the exact
// command, to run in the owner's own terminal. The card cannot start a session; no button here does anything but the
// decision page (the one above). A command that does not match CMD_RE shows no offer.
function offer(m, hasPage) {
  var o = m.session_offer;
  if (!o || typeof o !== 'object' || typeof o.command !== 'string' || !CMD_RE.test(o.command) || typeof o.merchant !== 'string') return;
  if (typeof o.budget_usd !== 'number' || typeof o.per_payment_usd !== 'number' || typeof o.hours !== 'number' || typeof o.max_payments !== 'number') return;
  var p = el('div', 'panel');
  p.appendChild(el('h2', null, 'Stop asking for this merchant'));
  var ev = el('p', 'line', (o.trust === 'verified' ? 'You approved ' + o.approvals + ' payments to ' : 'The ledger says you approved ' + o.approvals + ' payments to ') + o.merchant + ' recently' + (o.trust === 'verified' ? ' (owner proof verified on each).' : ' (not verified).') + ' A budget session would cover the next ones:');
  ev.setAttribute('dir', 'auto');
  p.appendChild(ev);
  var t = el('p', 'terms', 'Up to ' + money(o.budget_usd) + ' in total, at most ' + money(o.per_payment_usd) + ' per payment, at most ' + o.max_payments + ' payments, for ' + o.hours + ' h, exact host ' + o.merchant + ' only');
  t.setAttribute('dir', 'auto');
  p.appendChild(t);
  p.appendChild(el('p', 'line', '1. This payment only: ' + (hasPage ? 'Open decision page below.' : 'decide in Telegram, from the links Leeway sent you, or in a terminal.')));
  p.appendChild(el('p', 'line', '2. This payment and a session: approve this payment first, then run this in your own terminal (it asks for your owner passphrase):'));
  p.appendChild(el('code', 'block', o.command));
  if (o.covers_this === false) p.appendChild(el('p', 'small', 'This payment is above the proposed per-payment cap: a session with these terms would not have covered it.'));
  p.appendChild(el('p', 'small', 'This card cannot start a session and neither can the agent. A session never covers what the policy denies, a look-alike or new recipient, or a velocity limit.'));
  root.appendChild(p);
}

function render() {
  root.replaceChildren();
  var m = model;
  var head = el('div', 'head');
  head.appendChild(el('span', 'mark', 'L'));
  head.appendChild(el('span', 'brand', 'Leeway'));
  if (m) {
    head.appendChild(el('span', 'badge ' + String(m.status).replace(/[^a-z_]/g, ''), String(m.status).replace(/_/g, ' ')));
    if (m.id) head.appendChild(el('span', 'id', String(m.id)));
  }
  root.appendChild(head);
  if (!m) { root.appendChild(el('p', 'summary', 'Waiting for the tool result...')); return finish(); }
  if (m.type === 'result') {
    root.appendChild(el('h1', null, 'No owner decision pending'));
    var pn = el('p', 'summary', m.note ? String(m.note) : 'This call did not park a request for the owner.');
    pn.setAttribute('dir', 'auto');
    root.appendChild(pn);
    return finish();
  }
  var titles = TAGS[m.type] || {};
  root.appendChild(el('h1', null, (m.type === 'approval' && m.status === 'expired' && m.voided ? 'Voided' : titles[m.status]) || (m.type === 'intent' ? 'Intent mandate' : 'Approval request')));
  if (m.type === 'approval') { hero(m); steps(m); }
  var dl = el('dl');
  if (m.type === 'intent') row(dl, 'Action', m.action);
  if (m.type === 'intent') {
    var x402 = m.scope_action === 'x402';
    row(dl, 'Purpose (written by the agent)', m.purpose);
    row(dl, 'Budget', m.value_usd != null ? money(m.value_usd) + ' in total' + (m.per_tx_usd != null ? ', at most ' + money(m.per_tx_usd) + ' per transaction' : '') + (m.max_transactions != null ? ', at most ' + m.max_transactions + ' transactions' : '') : null, 'amount');
    row(dl, 'Valid for', m.hours != null ? m.hours + ' h after approval' : null);
    row(dl, m.scope_action === 'swap' ? 'Sell' : 'Assets that may leave', strings(m.assets).join(', ') || 'none may leave the wallet', 'mono');
    row(dl, 'Buy', strings(m.buy_assets).join(', ') || null, 'mono');
    row(dl, 'Max slippage', m.max_slippage_bps != null ? m.max_slippage_bps + ' bps' : null);
    row(dl, 'x402 schemes', strings(m.schemes).length ? strings(m.schemes).join(', ') + (strings(m.schemes).indexOf('upto') >= 0 ? ' (upto is charged at its maximum)' : '') : null);
    row(dl, x402 ? 'Merchants' : 'Recipients', strings(m.counterparties), 'mono');
    row(dl, 'Contract', m.contract ? m.contract + (strings(m.methods).length ? ' · methods ' + strings(m.methods).join(', ') : '') : null, 'mono');
    var pins = Array.isArray(m.allowances) ? m.allowances.filter(function (a) { return a && typeof a === 'object'; }).map(function (a) { return (a.amount != null ? String(a.amount) + ' ' + String(a.symbol || '') + (a.value_usd != null ? ' ($' + String(a.value_usd) + ')' : '') + ', ' + String(a.amount_atomic) + ' smallest units' : String(a.amount_atomic) + ' (smallest unit, no price)') + ' of ' + String(a.token) + ' to ' + String(a.spender); }) : [];
    row(dl, 'Allowances it may grant (exact)', pins.length ? pins : m.scope_action === 'contract-call' ? 'none' : null, 'mono');
    row(dl, 'Scope hash', m.scope_hash ? String(m.scope_hash).slice(0, 16) : null, 'mono');
    row(dl, 'Used', m.spent_usd != null ? money(m.spent_usd) + ' spent, ' + money(m.remaining_usd) + ' left' + (m.transactions_left != null ? ', ' + m.transactions_left + ' transactions left' : '') : null);
  } else {
    row(dl, 'Request (from the agent or merchant)', m.summary);
    if (typeof m.value_usd !== 'number') row(dl, 'Amount', 'unknown (no price)', 'risk'); // never only in the headline
    row(dl, 'Chain', typeof m.chain === 'string' ? m.chain : null, 'mono');
    row(dl, m.action === 'x402 payment' ? 'Merchant (pays to)' : 'Counterparty', m.counterparty, 'mono');
    row(dl, 'Leaves the wallet', assetText(m.out), 'mono', moreOf(m, 'out'));
    row(dl, 'Arrives', assetText(m.in), 'mono', moreOf(m, 'in'));
    row(dl, 'Allowances', strings(m.allowances), 'mono', moreOf(m, 'allowances'));
    row(dl, 'Funding', m.onchain);
    var rq = m.request && typeof m.request === 'object' ? m.request : null;
    row(dl, 'HTTP request (what the approval binds)', rq ? 'POST · body ' + rq.body_bytes + ' bytes' + (rq.content_type ? ' ' + rq.content_type : '') + ' · sha256 ' + rq.body_sha256 + (rq.preview === 'none' ? ' · no body preview (it could not be checked for secrets)' : rq.hidden > 0 ? ' · the preview hides ' + rq.hidden + ' secret-looking value' + (rq.hidden === 1 ? '' : 's') + (strings(rq.hidden_keys).length || strings(rq.hidden_kinds).length ? ' (' + [strings(rq.hidden_keys).length ? 'key names from the body: ' + strings(rq.hidden_keys).map(function (k) { return '"' + k + '"'; }).join(', ') : '', strings(rq.hidden_kinds).length ? 'shapes: ' + strings(rq.hidden_kinds).join(', ') : ''].filter(Boolean).join('; ') + ')' : '') : '') : null, 'mono');
    row(dl, rq ? 'Body (written by the agent' + (rq.hidden > 0 ? '; secret-looking values hidden' : '') + ')' : 'Arguments (sent to the upstream as they are)', typeof m.arguments === 'string' ? m.arguments : null, 'mono', typeof m.arguments_not_shown === 'number' && m.arguments_not_shown > 0 ? ' (' + m.arguments_not_shown + ' bytes not shown)' : null);
    row(dl, 'Risk', m.risk ? m.risk + (strings(m.warnings).length ? ' · ' + strings(m.warnings).join('; ') : '') : strings(m.warnings).join('; ') || null, 'risk', moreOf(m, 'warnings'));
    row(dl, 'Why (may quote the agent or merchant)', strings(m.reasons), null, moreOf(m, 'reasons'));
    row(dl, 'Budget session for this merchant (did not cover this request)', strings(m.sessions).length ? strings(m.sessions) : null, 'mono');
    row(dl, 'Already bought under that session', typeof m.recap === 'string' ? m.recap : null, 'mono');
    var bl = m.budget && typeof m.budget === 'object' && typeof m.budget.remaining_usd === 'number' ? m.budget : null;
    if (bl) row(dl, 'Budget left today', money(bl.remaining_usd) + (typeof bl.limit_usd === 'number' ? ' of ' + money(bl.limit_usd) + ' (the agent\'s daily limit)' : ''), 'amount');
    if (m.not_usable) row(dl, 'Not usable', String(m.not_usable), 'risk');
    if (m.status === 'expired' && m.voided && typeof m.voided === 'object') row(dl, 'Voided', (m.voided.reason === 'pins moved' ? 'a payment moved the pins it was asked against (' : 'refused for other pins than it was asked against (') + String(m.voided.reason || 'stale pins') + '), settled unused: it is never used' + (m.voided.at ? ' · ' + when(m.voided.at) : ''), 'risk');
  }
  row(dl, 'Agent', m.agent && m.agent.id ? (m.agent.name && m.agent.name !== m.agent.id ? m.agent.name + ' (' + m.agent.id + ')' : m.agent.id) : null);
  if (m.status === 'pending') row(dl, 'Expires', when(m.expires_at));
  else if (m.valid_until) row(dl, 'Valid until', when(m.valid_until));
  else if (m.use_by && m.status === 'approved') row(dl, 'Use by', when(m.use_by));
  if (m.decided_by) row(dl, 'Decided by', m.decided_by);
  if (m.quorum) row(dl, 'Quorum', [m.quorum.progress].concat(strings(m.quorum.approved_by).length ? ['approved: ' + strings(m.quorum.approved_by).join(', ')] : [], strings(m.quorum.denied_by).length ? ['denied: ' + strings(m.quorum.denied_by).join(', ')] : []).filter(Boolean));
  if (Array.isArray(m.notified) && m.notified.length) row(dl, 'Sent to', m.notified.map(function (c) { return CHANNELS[c] || String(c); }).join(', '));
  root.appendChild(dl);

  // How to decide: the same generic text for every setup (the card data says nothing about it), plus the bot's
  // t.me address when the server offers one
  var tgUrl = m.decide && typeof m.decide.tg_url === 'string' && TG_RE.test(m.decide.tg_url) ? m.decide.tg_url : null;
  var bot = tgUrl ? '@' + tgUrl.slice(13) : null;
  var actions = el('div', 'actions');
  var pg = m.status === 'pending' ? pageOf(m) : null;
  if (m.status === 'pending' && (m.type === 'approval' || m.type === 'intent') && ID_RE[m.type === 'intent' ? 'intent_status' : 'approval_status'].test(String(m.id))) {
    var sec = el('div', 'decide');
    sec.appendChild(el('h2', null, 'How the owner decides'));
    if (pg && !pg.expired && canCheck()) {
      line(sec, 'Decision page (preview): opens your own Leeway page on ' + pg.host + ' in your browser. Opening it approves nothing; approving there needs your owner passphrase.');
      var pb = el('button', 'primary', 'Open decision page');
      pb.setAttribute('type', 'button');
      pb.setAttribute('title', 'Opens ' + pg.host);
      pb.addEventListener('click', function () { openFresh(); });
      actions.appendChild(pb);
    } else if (pg && !pg.expired) line(sec, 'Decision page (preview): this chat app cannot check the request before opening the page; decide in Telegram, from the links Leeway sent you, or in a terminal.');
    else if (pg) line(sec, 'Decision page (preview): this link expired. Press Refresh status for a new one.');
    line(sec, bot ? 'Telegram: tap Approve or Deny in your chat with ' + bot + '.' : 'Telegram: tap Approve or Deny in the chat or group with your Leeway bot.');
    if (m.type === 'approval') line(sec, 'Slack, Discord or email: use the links in the message Leeway sent you.');
    line(sec, 'Terminal (team approvers add --as <approver>):', (m.type === 'intent' ? 'leeway-mcp intent approve ' : 'leeway-mcp approve ') + String(m.id));
    root.appendChild(sec);
    if (tgUrl) {
      var b = el('button', pg ? null : 'primary', 'Open Telegram');
      b.setAttribute('type', 'button');
      b.setAttribute('title', tgUrl);
      b.addEventListener('click', function () { openTelegram(tgUrl); });
      actions.appendChild(b);
    }
  }
  if (m.status === 'pending' && m.type === 'approval') offer(m, pg && !pg.expired && canCheck());
  if (canRefresh()) {
    var r = el('button', null, 'Refresh status');
    r.setAttribute('type', 'button');
    r.addEventListener('click', function () { polls = Math.min(polls, MAX_POLLS - 1); refresh(); });
    actions.appendChild(r);
  }
  if (actions.children.length) root.appendChild(actions);
  if (pg) root.appendChild(el('p', 'note', 'This card cannot approve or deny. The decision page opens in your browser, outside this chat: check that it is on your own Leeway address (' + pg.host + ') before you type your owner passphrase there' + (bot ? ', or decide in Telegram with ' + bot : '') + '. Leeway never asks for a passphrase, code or key inside a chat.'));
  else root.appendChild(el('p', 'note', 'This card cannot approve or deny. Approve only in your own Leeway channels' + (bot ? ' (the official bot for this server is ' + bot + ')' : '') + ', never in a chat or on a page someone links you to. Leeway never asks for a passphrase, code or key inside a chat.'));
  return finish();
}
function finish() {
  if (statusText) root.appendChild(el('p', 'status', statusText));
  size();
}
function size() {
  var d = document.documentElement;
  var h = Math.ceil((d && d.scrollHeight) || 0), w = Math.ceil((d && d.scrollWidth) || 0);
  var key = w + 'x' + h;
  if (!h || key === lastSize || !host) return;
  lastSize = key;
  notify('ui/notifications/size-changed', { width: w, height: h });
}

render();
if (typeof ResizeObserver === 'function') { try { new ResizeObserver(function () { size(); }).observe(root); } catch (e) { /* sizes are sent after each render */ } }
request('ui/initialize', { appInfo: { name: 'leeway-approval-card', version: '1.0.0' }, appCapabilities: { availableDisplayModes: ['inline'] }, protocolVersion: PROTOCOL })
  .then(function (r) { host = r && typeof r === 'object' ? r : {}; applyTheme(host.hostContext); notify('ui/notifications/initialized', {}); lastSize = ''; render(); schedule(); },
    function () { host = {}; setStatus('This chat app did not complete the MCP Apps handshake.'); });
})();`;

/** The card's own CSP: its inline script and style by hash, nothing from the network, no frames, forms or plugins. */
export const CARD_CSP = viewCsp(SCRIPT, STYLE);
const HTML = viewHtml({ title: 'Leeway approval card', script: SCRIPT, style: STYLE });
/** The card document: static, the same for every request and configuration. */
export const cardHtml = () => HTML;
/** The script and style the CSP hashes cover (tests). */
export const cardParts = () => ({ script: SCRIPT, style: STYLE });

/** Resource `_meta.ui` (cardkit.js VIEW_RESOURCE_UI): every CSP domain list empty, no permissions, no sandbox domain. */
export const CARD_RESOURCE_UI = VIEW_RESOURCE_UI;

/** Registers ui://leeway/approval-card on an McpServer (tools.js, with LEEWAY_MCP_APPS on), plus ui://leeway/budget-card with `preview`. */
export function registerCardResource(server) {
  server.registerResource('approval-card', CARD_URI, {
    title: 'Leeway approval card',
    description: 'MCP Apps view of a parked Leeway request (read-only: it shows the request and where the owner decides; it cannot approve).',
    mimeType: CARD_MIME,
    _meta: { ui: CARD_RESOURCE_UI },
  }, async () => ({ contents: [{ uri: CARD_URI, mimeType: CARD_MIME, text: HTML, _meta: { ui: CARD_RESOURCE_UI } }] }));
  if (mcpAppsSetting().preview) registerBudgetResource(server);
}
