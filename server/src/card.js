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
//     team mode). No result carries a decision link or anything that mints one (decisions.js);
//   - the only tools it calls are approval_status and intent_status (read-only), for the request it shows;
//   - its HTML is static: the same bytes for every request and every configuration, no data, no secret. Its CSP allows
//     its own inline script and style only (by hash), no network, no frames, no forms; it renders every field with
//     textContent and creates no links. It registers no tools of its own, so the model cannot call into it.
//
// Text-only hosts are unaffected: a result keeps its `content` text unchanged; the card data rides in result `_meta`
// under `icu.leeway/approval-card` (nothing in it is secret), and hosts without MCP Apps ignore the tools' `_meta.ui`.
// With LEEWAY_MCP_APPS off (the default) nothing here is registered and tools/list is byte-for-byte what it was.
import crypto from 'node:crypto';
import { configErrors } from './config.js';
import { getApproval, APPROVAL_ID_RE } from './approvals.js';
import { telegramEnabled, telegramBotUsername, telegramChatIsPrivate } from './telegram.js';
import { enabledChannels } from './notify.js';
import { decisionLinksEnabled } from './decisions.js';
import { ownerKeyConfigured } from './owner.js';
import { teamEnabled, linkCanApprove } from './team.js';

export const CARD_URI = 'ui://leeway/approval-card';
export const CARD_MIME = 'text/html;profile=mcp-app';
/** The MCP Apps extension id (client capability `extensions["io.modelcontextprotocol/ui"]`). */
export const APPS_EXTENSION = 'io.modelcontextprotocol/ui';
/** Result `_meta` key that carries the card data (never a secret). */
export const CARD_META_KEY = 'icu.leeway/approval-card';
/** Tools whose results the card renders: every tool that can park a request, plus the two that read one back. */
export const CARD_TOOLS = ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance', 'propose_intent', 'approval_status', 'intent_status'];
/** The read-only tools the card may call to refresh what it shows, and their id argument. */
export const READ_BACK = { approval_status: 'approval_id', intent_status: 'intent_id' };

/* ---------------- setting ---------------- */
const ON = ['on', 'true', '1', 'yes'], OFF = ['', 'off', 'false', '0', 'no'];
/** LEEWAY_MCP_APPS: on | off (default off). Anything else is a configuration error and reads as off. */
export function mcpAppsSetting(env = process.env) {
  const v = String(env.LEEWAY_MCP_APPS ?? '').trim().toLowerCase();
  if (ON.includes(v)) return { on: true, error: null };
  if (OFF.includes(v)) return { on: false, error: null };
  return { on: false, error: `LEEWAY_MCP_APPS="${env.LEEWAY_MCP_APPS}" is invalid: expected on or off` };
}
{ const s = mcpAppsSetting(); if (s.error) configErrors.push(s.error); }

/* ---------------- tool metadata ---------------- */
/**
 * The `_meta` of tool `name` with MCP Apps on. Card tools link the card (`_meta.ui.resourceUri`, plus the legacy flat
 * `ui/resourceUri` older hosts read). Every tool that is not read-only gets visibility ["model"]: a host must refuse
 * a tools/call for it from any app view, so not even a compromised view of this server can make it spend. The two
 * read-back tools are explicitly ["model", "app"] (the spec default) because the card refreshes with them.
 */
export function uiToolMeta(name, config = {}) {
  const readOnly = config.annotations?.readOnlyHint === true;
  const card = CARD_TOOLS.includes(name);
  if (!card && readOnly) return config._meta;
  const visibility = !readOnly ? ['model'] : READ_BACK[name] ? ['model', 'app'] : undefined;
  return { ...config._meta, ui: { ...(card && { resourceUri: CARD_URI }), ...(visibility && { visibility }) }, ...(card && { 'ui/resourceUri': CARD_URI }) };
}

/* ---------------- the card data ---------------- */
// Request text can carry what an attacker chose (a token symbol, a merchant host, a summary): control, zero-width and
// bidirectional-override characters are replaced (no visual spoofing), every field is bounded like the notifications
// (content.js), and the card renders it as text only.
const STRIP = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]/g;
export const cardText = (v, n) => { const s = String(v ?? '').replace(STRIP, ' ').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const list = (xs, k, n) => (Array.isArray(xs) ? xs.slice(0, k).map((x) => cardText(x, n)).filter(Boolean) : []);
const assets = (xs) => (Array.isArray(xs) ? xs.slice(0, 8).map((x) => ({ amount: cardText(x?.amount, 40), symbol: cardText(x?.symbol, 48), value_usd: num(x?.value_usd) })) : []);
const iso = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
const ID16 = /^[0-9A-F]{16}$/;
const MANDATE_ID = /^M[0-9A-F]{16}$/;
const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'expired'];
const INTENT_STATUSES = ['pending', 'active', 'approved', 'denied', 'expired', 'used_up', 'ended', 'unsigned', 'unrecorded', 'invalid', 'not_yet_valid', 'over_limit'];
const KINDS = { tx: 'Transaction', swap: 'Swap', x402: 'x402 payment', proxy_tx: 'Firewall: transaction', proxy_raw: 'Firewall: raw transaction', proxy_calls: 'Firewall: batched calls', proxy_sign: 'Firewall: signature' };
const actionOf = (kind) => KINDS[kind] ?? (kind ? cardText(kind, 40) : 'Request');
const CHANNEL_NAMES = { slack: 'Slack', discord: 'Discord', email: 'Email' };
const names = (xs) => xs.map((x) => CHANNEL_NAMES[x] ?? x).join(', ').replace(/, ([^,]*)$/, ' and $1');

function agentOf(a) {
  if (a?.agent_id != null && a.agent_id !== '') return { id: cardText(a.agent_id, 64), name: cardText(a.agent_name ?? a.agent_id, 64) };
  if (a?.agent_label != null && a.agent_label !== '') return { id: cardText(a.agent_label, 64), name: cardText(a.agent_label, 64) };
  return null;
}
const quorumOf = (q) => (q && typeof q === 'object' ? { required: num(q.required), approved_by: list(q.approved_by, 20, 32), denied_by: list(q.denied_by, 20, 32), met: Boolean(q.met), progress: cardText(q.progress, 200) } : null);

/**
 * Where and how the owner decides, from this server's configuration (computed here, never from request data). The only
 * URL is the Telegram bot's public t.me address, offered only for a private owner chat outside team mode.
 */
export function decideFor(type, id, { tg = { enabled: telegramEnabled, username: telegramBotUsername(), privateChat: telegramChatIsPrivate() } } = {}) {
  const team = teamEnabled() || !linkCanApprove();
  const channels = [];
  if (tg.enabled) {
    const dm = !team && tg.privateChat && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(String(tg.username ?? ''));
    const text = team
      ? `Telegram: each approver taps ${type === 'intent' ? 'Approve mandate' : 'Approve'} in the team group (their own button, one vote each).`
      : `Telegram: tap ${type === 'intent' ? 'Approve mandate' : 'Approve once'} or Deny in your chat with the Leeway bot.`;
    channels.push({ kind: 'telegram', text, url: dm ? `https://t.me/${tg.username}` : null });
  }
  if (type === 'approval') {
    const linked = enabledChannels().filter((c) => CHANNEL_NAMES[c]);
    if (linked.length) {
      channels.push({ kind: 'message', text: !decisionLinksEnabled() ? `${names(linked)}: the message says how to approve.`
        : team ? `${names(linked)}: the message has a Deny link (in team mode a link can only deny).`
          : `${names(linked)}: the message has Approve and Deny links${ownerKeyConfigured() ? '; approving there asks for your owner passphrase on your own Leeway address' : ''}.` });
    }
  }
  const cmd = type === 'intent' ? `leeway-mcp intent approve ${id}` : `leeway-mcp approve ${id}`;
  channels.push({ kind: 'terminal', text: team ? 'Terminal: each approver signs with their own key:' : ownerKeyConfigured() ? 'Terminal: signs with your owner key (passphrase):' : 'Terminal:', command: team ? `${cmd} --as <approver>` : cmd });
  return { channels, note: 'This card cannot approve or deny. Approving happens outside this chat and stays bound to the owner. Leeway never asks for a passphrase, code or key inside a chat.' };
}

/** Card data for a stored approval (approvals.js pub). `visible`: the tools this server exposes (refresh needs approval_status). */
export function approvalCard(a, { notified = null, visible = null, tg } = {}) {
  if (!a || typeof a !== 'object' || !APPROVAL_ID_RE.test(String(a.id ?? ''))) return null;
  const id = String(a.id).toUpperCase();
  const d = a.details && typeof a.details === 'object' ? a.details : {};
  return {
    v: 1, type: 'approval', id, status: APPROVAL_STATUSES.includes(a.status) ? a.status : 'unknown', used: Boolean(a.used),
    action: actionOf(a.kind), summary: cardText(a.summary, 400),
    value_usd: num(a.value_usd), counterparty: a.counterparty ? cardText(a.counterparty, 100) : null,
    out: assets(d.out), in: assets(d.in), allowances: list(d.approvals, 10, 160),
    risk: d.risk ? cardText(d.risk, 250) : null, warnings: list(d.warnings, 3, 160), onchain: d.onchain ? cardText(d.onchain, 300) : null,
    reasons: list(a.reasons, 10, 300), agent: agentOf(a),
    created_at: iso(a.created_at), expires_at: iso(a.expires_at), use_by: iso(a.use_by), decided_by: a.decided_by ? cardText(a.decided_by, 64) : null,
    quorum: quorumOf(a.quorum),
    notified: Array.isArray(notified) ? notified.filter((c) => ['telegram', 'slack', 'discord', 'email', 'webhook'].includes(c)) : null,
    decide: decideFor('approval', id, tg ? { tg } : undefined),
    refresh: visible?.has('approval_status') && ID16.test(id) ? { tool: 'approval_status', arguments: { approval_id: id } } : null,
  };
}

/** Card data for an intent request or mandate (intents.js view). */
export function intentCard(i, { visible = null, tg } = {}) {
  if (!i || typeof i !== 'object' || !MANDATE_ID.test(String(i.id ?? '').toUpperCase()) || !i.scope || typeof i.scope !== 'object') return null;
  const id = String(i.id).toUpperCase();
  const s = i.scope;
  const sym = (xs) => (Array.isArray(xs) ? xs.slice(0, 10).map((x) => cardText(x?.symbol || x?.asset, 64)).filter(Boolean) : []);
  return {
    v: 1, type: 'intent', id, status: INTENT_STATUSES.includes(i.status) ? i.status : 'unknown',
    action: `Intent mandate: ${cardText(s.action, 20)} on ${cardText(s.chain, 32)}`, purpose: cardText(s.purpose, 280),
    value_usd: num(s.max_total_usd), per_tx_usd: num(s.max_per_tx_usd), max_transactions: num(s.max_transactions), hours: num(s.hours),
    assets: sym(s.assets), buy_assets: sym(s.buy_assets), counterparties: list(s.counterparties, 20, 100),
    contract: s.contract ? cardText(s.contract, 42) : null, methods: list(s.methods, 10, 10), max_slippage_bps: num(s.max_slippage_bps), schemes: list(s.schemes, 2, 8),
    agent: s.agent ? { id: cardText(s.agent, 64), name: cardText(s.agent, 64) } : null,
    created_at: iso(i.created_at), expires_at: iso(i.expires_at), valid_until: iso(i.valid_until),
    spent_usd: num(i.spent_usd), remaining_usd: num(i.remaining_usd), transactions_left: num(i.transactions_left),
    quorum: quorumOf(i.quorum),
    decide: decideFor('intent', id, tg ? { tg } : undefined),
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
  if (name === 'approval_status') return approvalCard(out, { visible, tg });
  if (name === 'intent_status' || name === 'propose_intent') return intentCard(out, { visible, tg });
  if (out.status === 'pending_approval' && typeof out.approval_id === 'string') {
    const a = getApproval(out.approval_id, mine);
    return a ? approvalCard(a, { notified: out.notified_via, visible, tg }) : null;
  }
  return resultCard(name, out);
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
const STYLE = `:root{--bg:#0a0a11;--bg2:#0d0d15;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.16);--text:#f5f5f7;--muted:#a0a0b0;--dim:#8a8a99;--gold1:#fbe7a1;--gold2:#e7b94f;--up:#21d36b;--down:#ff6b6b;--warn:#f5c26b}
*{box-sizing:border-box}html,body{margin:0;background:transparent}
body{font:14px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text);-webkit-font-smoothing:antialiased}
.card{background:var(--bg);border:1px solid var(--line2);border-radius:10px;padding:14px 16px;max-width:680px}
.head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.brand{font:700 11px/1 ui-monospace,"JetBrains Mono",Menlo,monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--gold2);background:linear-gradient(180deg,#fbe7a1,#e9bd55 45%,#c48a28);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.badge{font:600 11px/1 ui-monospace,Menlo,monospace;padding:4px 8px;border-radius:999px;border:1px solid var(--line2);text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
.badge.pending{color:var(--gold1);border-color:rgba(231,185,79,.55)}
.badge.approved,.badge.active,.badge.sent,.badge.paid{color:var(--up);border-color:rgba(33,211,107,.45)}
.badge.denied,.badge.expired,.badge.blocked,.badge.error,.badge.used_up,.badge.ended{color:var(--down);border-color:rgba(255,107,107,.45)}
.id{margin-left:auto;font:12px/1 ui-monospace,Menlo,monospace;color:var(--dim)}
h1{font-size:15px;font-weight:600;margin:10px 0 2px}
.summary{color:var(--muted);margin:0 0 10px;overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 14px;margin:0;padding:10px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
dt{color:var(--dim);font-size:11.5px;text-transform:uppercase;letter-spacing:.06em;padding-top:2px}
dd{margin:0;overflow-wrap:anywhere}
.amount{font-weight:600;color:var(--gold1)}
.mono{font-family:ui-monospace,"JetBrains Mono",Menlo,monospace;font-size:12.5px}
.risk{color:var(--warn)}
ul{margin:0;padding-left:18px}
.decide{margin-top:12px}
h2{font-size:11.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim);margin:0 0 6px;font-weight:600}
.line{margin:4px 0;color:var(--muted)}
code{font:12.5px ui-monospace,"JetBrains Mono",Menlo,monospace;color:var(--gold1);background:var(--bg2);border:1px solid var(--line);border-radius:4px;padding:1px 5px;margin-left:6px;overflow-wrap:anywhere}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
button{font-family:inherit;font-weight:600;font-size:13px;line-height:1;padding:9px 14px;border-radius:6px;border:1px solid var(--line2);background:var(--bg2);color:var(--text);cursor:pointer}
button.primary{background:linear-gradient(180deg,#fbe7a1,#e9bd55 45%,#c48a28);color:#1a1205;border-color:transparent}
button:focus-visible{outline:2px solid var(--gold2);outline-offset:2px}
button[disabled]{opacity:.5;cursor:default}
.note{margin:12px 0 0;font-size:12px;color:var(--dim)}
.status{margin:6px 0 0;font-size:12px;color:var(--dim);overflow-wrap:anywhere}
@media (max-width:440px){dl{grid-template-columns:1fr;gap:2px}dt{padding-top:6px}.id{margin-left:0}}`;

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
var DELAYS = [5000, 10000, 15000, 30000];
var MAX_POLLS = 120;
var CHANNELS = { telegram: 'Telegram', slack: 'Slack', discord: 'Discord', email: 'Email', webhook: 'Webhook' };
var TAGS ={ approval: { pending: 'Owner approval needed', approved: 'Approved by the owner', denied: 'Denied by the owner', expired: 'Expired' },
  intent: { pending: 'Intent mandate: owner approval needed', active: 'Mandate active', approved: 'Mandate approved', denied: 'Mandate denied', expired: 'Mandate expired', used_up: 'Mandate used up', ended: 'Mandate ended' } };
var root = document.getElementById('root');
var up = window.parent;
var nextId = 1, waiting = {}, host = null, model = null, timer = null, polls = 0, statusText = '', lastSize = '';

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
    if (m.error) w.reject(new Error(String((m.error && m.error.message) || 'error'))); else w.resolve(m.result);
    return;
  }
  if (m.id !== undefined && m.id !== null) {
    if (m.method === 'ui/resource-teardown') { stop(); reply(m.id, {}); return; }
    if (m.method === 'ping') { reply(m.id, {}); return; }
    reply(m.id, null, { code: -32601, message: 'Method not found: this card exposes no tools' });
    return;
  }
  if (m.method === 'ui/notifications/tool-result') onResult(m.params, false);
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
  if (fromRefresh && next.type === model.type && !next.decide && model.decide) next.decide = model.decide;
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
function row(dl, label, value, cls) {
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return;
  dl.appendChild(el('dt', null, label));
  var dd = el('dd', cls || null);
  if (Array.isArray(value)) {
    var ul = el('ul');
    value.forEach(function (v) { ul.appendChild(el('li', null, v)); });
    dd.appendChild(ul);
  } else dd.textContent = String(value);
  dl.appendChild(dd);
}
function setStatus(text) { statusText = String(text || ''); render(); }

function render() {
  root.replaceChildren();
  var m = model;
  var head = el('div', 'head');
  head.appendChild(el('span', 'brand', 'Leeway'));
  if (m) {
    head.appendChild(el('span', 'badge ' + String(m.status).replace(/[^a-z_]/g, ''), String(m.status).replace(/_/g, ' ')));
    if (m.id) head.appendChild(el('span', 'id', String(m.id)));
  }
  root.appendChild(head);
  if (!m) { root.appendChild(el('p', 'summary', 'Waiting for the tool result...')); return finish(); }
  if (m.type === 'result') {
    root.appendChild(el('h1', null, 'No owner decision pending'));
    root.appendChild(el('p', 'summary', m.note ? String(m.note) : 'This call did not park a request for the owner.'));
    return finish();
  }
  var titles = TAGS[m.type] || {};
  root.appendChild(el('h1', null, titles[m.status] || (m.type === 'intent' ? 'Intent mandate' : 'Approval request')));
  if (m.summary) root.appendChild(el('p', 'summary', m.summary));
  var dl = el('dl');
  row(dl, 'Action', m.action);
  if (m.type === 'intent') {
    row(dl, 'Budget', m.value_usd != null ? money(m.value_usd) + ' in total' + (m.per_tx_usd != null ? ', at most ' + money(m.per_tx_usd) + ' per transaction' : '') + (m.max_transactions != null ? ', at most ' + m.max_transactions + ' transactions' : '') : null, 'amount');
    row(dl, 'Valid for', m.hours != null ? m.hours + ' h after approval' : null);
    row(dl, 'Assets', strings(m.assets).join(', ') || null, 'mono');
    row(dl, 'Buys', strings(m.buy_assets).join(', ') || null, 'mono');
    row(dl, 'Counterparties', strings(m.counterparties), 'mono');
    row(dl, 'Contract', m.contract ? m.contract + (strings(m.methods).length ? ' · ' + strings(m.methods).join(', ') : '') : null, 'mono');
    row(dl, 'Slippage', m.max_slippage_bps != null ? 'at most ' + m.max_slippage_bps + ' bps' : null);
    row(dl, 'Purpose (written by the agent)', m.purpose);
    row(dl, 'Used', m.spent_usd != null ? money(m.spent_usd) + ' spent, ' + money(m.remaining_usd) + ' left' + (m.transactions_left != null ? ', ' + m.transactions_left + ' transactions left' : '') : null);
  } else {
    row(dl, 'Amount', money(m.value_usd), 'amount');
    row(dl, 'Counterparty', m.counterparty, 'mono');
    row(dl, 'Out', assetText(m.out), 'mono');
    row(dl, 'In', assetText(m.in), 'mono');
    row(dl, 'Allowances', strings(m.allowances), 'mono');
    row(dl, 'Funding', m.onchain);
    row(dl, 'Risk', m.risk ? m.risk + (strings(m.warnings).length ? ' · ' + strings(m.warnings).join('; ') : '') : strings(m.warnings).join('; ') || null, 'risk');
    row(dl, 'Why', strings(m.reasons));
  }
  row(dl, 'Agent', m.agent && m.agent.id ? (m.agent.name && m.agent.name !== m.agent.id ? m.agent.name + ' (' + m.agent.id + ')' : m.agent.id) : null);
  if (m.status === 'pending') row(dl, 'Expires', when(m.expires_at));
  else if (m.valid_until) row(dl, 'Valid until', when(m.valid_until));
  else if (m.use_by && m.status === 'approved') row(dl, 'Use by', when(m.use_by));
  if (m.decided_by) row(dl, 'Decided by', m.decided_by);
  if (m.quorum) row(dl, 'Quorum', [m.quorum.progress].concat(strings(m.quorum.approved_by).length ? ['approved: ' + strings(m.quorum.approved_by).join(', ')] : [], strings(m.quorum.denied_by).length ? ['denied: ' + strings(m.quorum.denied_by).join(', ')] : []).filter(Boolean));
  if (Array.isArray(m.notified) && m.notified.length) row(dl, 'Sent to', m.notified.map(function (c) { return CHANNELS[c] || String(c); }).join(', '));
  root.appendChild(dl);

  var actions = el('div', 'actions');
  if (m.status === 'pending' && m.decide && Array.isArray(m.decide.channels)) {
    var sec = el('div', 'decide');
    sec.appendChild(el('h2', null, 'How the owner decides'));
    m.decide.channels.forEach(function (c) {
      if (!c || typeof c !== 'object' || typeof c.text !== 'string') return;
      var p = el('p', 'line');
      p.appendChild(el('span', null, c.text));
      if (typeof c.command === 'string' && c.command) p.appendChild(el('code', null, c.command));
      sec.appendChild(p);
      if (c.kind === 'telegram' && typeof c.url === 'string' && TG_RE.test(c.url)) {
        var b = el('button', 'primary', 'Open Telegram');
        b.setAttribute('type', 'button');
        b.setAttribute('title', c.url);
        b.addEventListener('click', function () { openTelegram(c.url); });
        actions.appendChild(b);
      }
    });
    root.appendChild(sec);
  }
  if (canRefresh()) {
    var r = el('button', null, 'Refresh status');
    r.setAttribute('type', 'button');
    r.addEventListener('click', function () { polls = Math.min(polls, MAX_POLLS - 1); refresh(); });
    actions.appendChild(r);
  }
  if (actions.children.length) root.appendChild(actions);
  root.appendChild(el('p', 'note', m.decide && typeof m.decide.note === 'string' ? m.decide.note : 'This card cannot approve or deny. Leeway never asks for a passphrase, code or key inside a chat.'));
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
  .then(function (r) { host = r && typeof r === 'object' ? r : {}; notify('ui/notifications/initialized', {}); lastSize = ''; size(); schedule(); },
    function () { host = {}; setStatus('This chat app did not complete the MCP Apps handshake.'); });
})();`;

const sha256 = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;
/** The card's own CSP: its inline script and style by hash, nothing from the network, no frames, forms or plugins. */
export const CARD_CSP = `default-src 'none'; script-src 'self' ${sha256(SCRIPT)}; style-src 'self' ${sha256(STYLE)}; img-src 'none'; font-src 'none'; connect-src 'none'; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'`;
const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CARD_CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Leeway approval card</title>
<style>${STYLE}</style>
</head>
<body>
<main id="root" class="card" aria-live="polite"></main>
<script>${SCRIPT}</script>
</body>
</html>
`;
/** The card document: static, the same for every request and configuration. */
export const cardHtml = () => HTML;
/** The script and style the CSP hashes cover (tests). */
export const cardParts = () => ({ script: SCRIPT, style: STYLE });

/**
 * Resource `_meta.ui`: every CSP domain list empty (the host's most restrictive policy: no network, no remote assets,
 * no frames, base-uri 'self'), no permissions (camera, microphone, geolocation, clipboard), and the card draws its
 * own border. No `domain`: a local stdio server has no URL a host could derive a sandbox origin from.
 */
export const CARD_RESOURCE_UI = Object.freeze({ csp: Object.freeze({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }), prefersBorder: false });

/** Registers ui://leeway/approval-card on an McpServer (tools.js, with LEEWAY_MCP_APPS on). */
export function registerCardResource(server) {
  server.registerResource('approval-card', CARD_URI, {
    title: 'Leeway approval card',
    description: 'MCP Apps view of a parked Leeway request (read-only: it shows the request and where the owner decides; it cannot approve).',
    mimeType: CARD_MIME,
    _meta: { ui: CARD_RESOURCE_UI },
  }, async () => ({ contents: [{ uri: CARD_URI, mimeType: CARD_MIME, text: HTML, _meta: { ui: CARD_RESOURCE_UI } }] }));
}
