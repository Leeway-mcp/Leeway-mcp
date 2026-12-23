// The budget card (LEEWAY_MCP_APPS=preview; docs/design/mcp-apps-cards.md § 10): ui://leeway/budget-card, rendered by
// MCP Apps hosts next to the results of my_budget and list_sessions. Read-only, like those two tools:
// - what the calling agent spent today against its daily limit (and the shared treasury in multi-agent mode), the
//   per-transaction limit and hard cap, what of today's spend is still held for payments not settled yet (authorized
//   maximums of x402 upto and MPP charges: ledger reservations, 1.6.0), this hour's velocity, the active budget sessions with what each has left and
//   when it ends, the last few spends (when the agent may read them with spending_report) and whether the hash-chained
//   ledger verifies (when it may call verify_ledger);
// - the data rides in result `_meta` under `icu.leeway/budget-card`, built from the server's own state for the calling
//   agent (multi-agent mode: its own budget, sessions and spends only); `content` keeps the tool's JSON, plus one plain
//   text line with the same numbers for hosts that do not render the card;
// - the view is static HTML (the same bytes for everyone), hash-pinned CSP with no network, no frames, no forms; it
//   renders every field with textContent, calls no tool, opens no link and registers no tools of its own. Nothing in
//   it starts, ends or widens a session or changes a limit: only the owner does that (terminal or Telegram).
import { agentBudget, listSessions, recentSpends, ledgerChainState, ledgerRewind } from './policy.js';
import { usdText, sessionLine } from './sessiontext.js';
import { cardText, num, list, iso, STYLE, THEME_JS, viewCsp, viewHtml, VIEW_RESOURCE_UI } from './cardkit.js';

export const BUDGET_URI = 'ui://leeway/budget-card';
export const BUDGET_META_KEY = 'icu.leeway/budget-card';
/** The tools whose results the budget card renders (both read-only). */
export const BUDGET_TOOLS = ['my_budget', 'list_sessions'];

const sessionOf = (s) => (s && typeof s === 'object' ? {
  id: cardText(s.id, 24), merchants: list(s.merchants, 3, 100), more_merchants: Math.max(0, (Array.isArray(s.merchants) ? s.merchants.length : 0) - 3),
  total_usd: num(s.maxUsdTotal), remaining_usd: num(s.remainingUsd), per_payment_usd: num(s.maxUsdPerPayment),
  payments: num(s.payments), payments_left: num(s.paymentsLeft), max_payments: num(s.maxPayments), expires_at: iso(s.expiresAt),
} : null);

/** Whether the hash-chained ledger verifies right now (incremental chain state plus the head marker), or null. */
export function ledgerHealth() {
  try {
    const st = ledgerChainState();
    let rewound = false;
    try { rewound = Boolean(ledgerRewind().rewound); } catch { rewound = true; }
    return { ok: Boolean(st.chainOk) && !rewound, chain_ok: Boolean(st.chainOk), rewound, entries: num(st.lines), head: typeof st.head === 'string' ? cardText(st.head, 64).slice(0, 12) : null };
  } catch { return null; }
}

/**
 * The budget card data for the calling agent (`agent`: the bound agent id in multi-agent mode, null otherwise).
 * `visible`: the tools this server exposes to that agent (recent spends need spending_report, the ledger line
 * verify_ledger). `budget`: my_budget's own result when the card is built for it (so the card shows the same numbers).
 */
export function budgetCard({ source = 'my_budget', agent = null, visible = null, budget = null, now = Date.now() } = {}) {
  const b = budget && typeof budget === 'object' && 'dailyLimitUsd' in budget ? budget : agentBudget(agent, now);
  const sessions = Array.isArray(b.sessions) ? b.sessions.map(sessionOf).filter(Boolean) : [];
  let ended = null;
  if (source === 'list_sessions') {
    try { ended = listSessions({ now, ...(agent != null && { agent }) }).filter((s) => s.status !== 'active').slice(0, 3).map((s) => cardText(sessionLine(s), 200)); } catch { ended = null; }
  }
  const can = (t) => Boolean(visible && typeof visible.has === 'function' && visible.has(t));
  let recent = null;
  if (can('spending_report')) {
    try { recent = recentSpends({ ...(agent != null && { agent }), limit: 5, now }).map((e) => ({ seq: num(e.seq), at: iso(e.at), usd: num(e.valueUsd), counterparty: e.counterparty ? cardText(e.counterparty, 80) : null, memo: e.memo ? cardText(e.memo, 80) : null, via: ['policy', 'session', 'grant', 'mandate', 'owner'].includes(e.via) ? e.via : 'policy' })); } catch { recent = null; }
  }
  const multi = b.agent != null;
  return {
    v: 1, type: 'budget', source: BUDGET_TOOLS.includes(source) ? source : 'my_budget',
    agent: multi ? { id: cardText(b.agent.id, 64), name: cardText(b.agent.name ?? b.agent.id, 64) } : null,
    day: typeof b.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.day) ? b.day : null,
    // when these numbers were read: a card stays on screen, so it says how old it is
    as_of: iso(new Date(now).toISOString()),
    // at_risk_usd: the part of spent_usd still held as open reservations (authorized maximums not settled yet)
    today: { spent_usd: num(b.spentTodayUsd), limit_usd: num(b.dailyLimitUsd), remaining_usd: num(b.remainingTodayUsd), at_risk_usd: num(b.atRiskUsd) },
    treasury: multi && b.treasury ? { spent_usd: num(b.treasury.spentTodayUsd), limit_usd: num(b.treasury.dailyLimitUsd), remaining_usd: num(b.treasury.remainingTodayUsd) } : null,
    effective_remaining_usd: num(b.effectiveRemainingUsd),
    per_tx_usd: num(b.perTxLimitUsd), hard_cap_usd: num(b.hardCapUsd), micro_usd: num(b.microAllowanceUsd),
    hour: b.lastHour ? { tx: num(b.lastHour.transactions), max_tx: num(b.lastHour.maxTransactions), micro: num(b.lastHour.microPayments), max_micro: num(b.lastHour.maxMicroPayments) } : null,
    sessions: sessions.slice(0, 4), sessions_more: Math.max(0, sessions.length - 4),
    ended,
    recent,
    ledger: can('verify_ledger') ? ledgerHealth() : null,
  };
}

/** The same numbers as one plain text block, for hosts that do not render the card (and for the model). */
export function budgetText(m) {
  if (!m || m.type !== 'budget') return '';
  const L = [];
  const t = m.today ?? {};
  L.push(`Leeway budget${m.agent ? ` for ${m.agent.name}` : ''}${m.day ? ` (${m.day} UTC${typeof m.as_of === 'string' ? `, as of ${m.as_of.slice(11, 16)} UTC` : ''})` : ''}: ${usdText(t.spent_usd)} of ${usdText(t.limit_usd)} spent today${typeof t.at_risk_usd === 'number' && t.at_risk_usd > 0 ? ` (${usdText(t.at_risk_usd)} of it held for payments not settled yet)` : ''}, ${usdText(t.remaining_usd)} left${m.treasury ? `; treasury ${usdText(m.treasury.remaining_usd)} of ${usdText(m.treasury.limit_usd)} left, so ${usdText(m.effective_remaining_usd)} can still be spent` : ''}.`);
  L.push(`Limits: ${usdText(m.per_tx_usd)} per transaction, hard cap ${usdText(m.hard_cap_usd)}, micro-allowance ${usdText(m.micro_usd)}${m.hour ? `; this hour ${m.hour.tx} of ${m.hour.max_tx} transactions` : ''}.`);
  if (m.sessions.length) for (const s of m.sessions) L.push(`Session ${s.id} (${s.merchants.join(', ')}${s.more_merchants ? ` +${s.more_merchants}` : ''}): ${usdText(s.remaining_usd)} of ${usdText(s.total_usd)} left, at most ${usdText(s.per_payment_usd)} per payment${s.max_payments != null ? `, ${s.payments_left} of ${s.max_payments} payments left` : ''}${s.expires_at ? `, ends ${s.expires_at.slice(0, 16).replace('T', ' ')} UTC` : ''}.`);
  else L.push('No active budget session.');
  if (m.sessions_more) L.push(`+${m.sessions_more} more active sessions (list_sessions).`);
  if (m.ledger) L.push(m.ledger.ok ? `Ledger intact: hash chain verified, ${m.ledger.entries} entries.` : `Ledger check FAILED${m.ledger.rewound ? ' (it went backwards)' : ''}: no session or grant covers anything until the owner checks it (leeway-mcp ledger verify).`);
  return L.join('\n');
}

/** Adds the budget card data (`_meta`) and the text line (a second content item) to a my_budget / list_sessions result. */
export function withBudgetCard(name, result, { agent = null, visible = null } = {}) {
  if (!BUDGET_TOOLS.includes(name) || !result || result.isError || !Array.isArray(result.content) || result.content[0]?.type !== 'text') return result;
  let out = null;
  try { out = JSON.parse(result.content[0].text); } catch { return result; }
  let m = null;
  try { m = budgetCard({ source: name, agent, visible, budget: name === 'my_budget' ? out : null }); } catch { m = null; } // the card never breaks a tool result
  if (!m) return result;
  return { ...result, content: [...result.content, { type: 'text', text: budgetText(m) }], _meta: { ...(result._meta ?? {}), [BUDGET_META_KEY]: m } };
}

/* ---------------- the view (static HTML) ---------------- */
// The view side of the MCP Apps bridge, read-only: handshake, the tool result, the host theme, ping and teardown.
// It sends no tools/call, no ui/open-link, no ui/message and no ui/update-model-context. No innerHTML anywhere.
const SCRIPT = String.raw`(function () {
'use strict';
var PROTOCOL = '2026-01-26';
var META = 'icu.leeway/budget-card';
var VIA = { policy: 'within policy', session: 'session', grant: 'grant', mandate: 'mandate', owner: 'owner approved' };
var root = document.getElementById('root');
var up = window.parent;
var nextId = 1, waiting = {}, host = null, model = null, lastSize = '';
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
    if (m.error) w.reject(new Error(String((m.error && m.error.message) || 'error'))); else w.resolve(m.result);
    return;
  }
  if (m.id !== undefined && m.id !== null) {
    if (m.method === 'ui/resource-teardown' || m.method === 'ping') { reply(m.id, {}); return; }
    reply(m.id, null, { code: -32601, message: 'Method not found: this card exposes no tools' });
    return;
  }
  if (m.method === 'ui/notifications/tool-result') { model = modelOf(m.params); render(); }
  else if (m.method === 'ui/notifications/host-context-changed') { applyTheme(m.params); render(); }
});

function n(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
// a host that drops result _meta: the same numbers from the tool's JSON text
function fromText(out) {
  if (!out || typeof out !== 'object') return null;
  var ss = Array.isArray(out.sessions) ? out.sessions.filter(function (s) { return s && typeof s === 'object' && (s.status === undefined || s.status === 'active'); }).map(function (s) {
    return { id: String(s.id || ''), merchants: Array.isArray(s.merchants) ? s.merchants.slice(0, 3).map(String) : [], more_merchants: Array.isArray(s.merchants) ? Math.max(0, s.merchants.length - 3) : 0, total_usd: n(s.maxUsdTotal), remaining_usd: n(s.remainingUsd), per_payment_usd: n(s.maxUsdPerPayment), payments: n(s.payments), payments_left: n(s.paymentsLeft), max_payments: n(s.maxPayments), expires_at: typeof s.expiresAt === 'string' ? s.expiresAt : null };
  }) : [];
  var has = n(out.dailyLimitUsd) !== null;
  return { v: 1, type: 'budget', source: has ? 'my_budget' : 'list_sessions', agent: null, day: typeof out.day === 'string' ? out.day : null,
    today: has ? { spent_usd: n(out.spentTodayUsd), limit_usd: n(out.dailyLimitUsd), remaining_usd: n(out.remainingTodayUsd), at_risk_usd: n(out.atRiskUsd) } : null,
    treasury: null, effective_remaining_usd: n(out.effectiveRemainingUsd), per_tx_usd: n(out.perTxLimitUsd), hard_cap_usd: n(out.hardCapUsd), micro_usd: n(out.microAllowanceUsd),
    hour: out.lastHour && typeof out.lastHour === 'object' ? { tx: n(out.lastHour.transactions), max_tx: n(out.lastHour.maxTransactions) } : null,
    sessions: ss.slice(0, 4), sessions_more: Math.max(0, ss.length - 4), ended: null, recent: null,
    ledger: out.ledger && out.ledger.rewound === true ? { ok: false, rewound: true } : null };
}
function modelOf(result) {
  if (!result || typeof result !== 'object') return null;
  var meta = result._meta && result._meta[META];
  if (meta && typeof meta === 'object' && meta.v === 1 && meta.type === 'budget') return meta;
  var c = Array.isArray(result.content) ? result.content[0] : null, out = null;
  try { out = c && c.type === 'text' ? JSON.parse(c.text) : null; } catch (e) { out = null; }
  return fromText(out);
}

function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}
function money(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '$?';
  if (v > 0 && v < 0.01) return '$' + v.toFixed(6).replace(/0+$/, '');
  return '$' + v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function pct(used, total) {
  if (typeof used !== 'number' || typeof total !== 'number' || !(total > 0)) return 0;
  return Math.max(0, Math.min(20, Math.round((used / total) * 20)));
}
function bar(used, total) {
  var b = el('div', 'bar'), p = pct(used, total);
  var f = el('span', 'fill p' + p + (used >= total && total > 0 ? ' over' : p >= 16 ? ' hot' : ''));
  b.appendChild(f);
  return b;
}
function hhmm(v) { var t = Date.parse(v || ''); return isFinite(t) ? new Date(t).toISOString().slice(11, 16) : '--:--'; }
function ends(v) {
  var t = Date.parse(v || '');
  if (!isFinite(t)) return null;
  var mins = Math.round((t - Date.now()) / 60000);
  var rel = mins <= 0 ? 'ending now' : mins < 60 ? 'ends in ' + mins + ' min' : 'ends in ' + Math.floor(mins / 60) + ' h ' + (mins % 60) + ' min';
  return rel + ' (' + new Date(t).toISOString().slice(11, 16) + ' UTC)';
}
function kpi(box, k, v) { var d = el('div', 'kpi'); d.appendChild(el('span', 'k', k)); var x = el('span', 'v', v); x.setAttribute('dir', 'auto'); d.appendChild(x); box.appendChild(d); }

function render() {
  root.replaceChildren();
  var m = model;
  var head = el('div', 'head');
  head.appendChild(el('span', 'mark', 'L'));
  head.appendChild(el('span', 'brand', 'Leeway'));
  head.appendChild(el('span', 'kind', m && m.source === 'list_sessions' ? 'Budget and sessions' : 'Budget'));
  if (m && m.agent && m.agent.name) { var who = el('span', 'id', String(m.agent.name)); who.setAttribute('dir', 'auto'); head.appendChild(who); }
  root.appendChild(head);
  if (!m) { root.appendChild(el('p', 'summary', 'Waiting for the tool result...')); return finish(); }

  var t = m.today;
  if (t && typeof t.limit_usd === 'number') {
    var meter = el('div', 'meter');
    var mh = el('div', 'meterhead');
    var hero = el('div', 'hero');
    hero.appendChild(el('span', 'big', money(typeof m.effective_remaining_usd === 'number' ? m.effective_remaining_usd : t.remaining_usd)));
    hero.appendChild(el('span', 'sub', 'left to spend today' + (m.day ? ' (' + m.day + ' UTC)' : '') + (typeof m.as_of === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(m.as_of) ? ' · as of ' + m.as_of.slice(11, 16) + ' UTC' : '')));
    mh.appendChild(hero);
    mh.appendChild(el('span', 'left', money(t.spent_usd) + ' of ' + money(t.limit_usd) + ' spent'));
    meter.appendChild(mh);
    meter.appendChild(bar(t.spent_usd, t.limit_usd));
    root.appendChild(meter);
    var k = el('div', 'kpis');
    if (m.treasury) kpi(k, 'Treasury today', money(m.treasury.remaining_usd) + ' of ' + money(m.treasury.limit_usd) + ' left');
    if (typeof t.at_risk_usd === 'number' && t.at_risk_usd > 0) kpi(k, 'Held, not settled', money(t.at_risk_usd));
    kpi(k, 'Per transaction', money(m.per_tx_usd));
    kpi(k, 'Hard cap', money(m.hard_cap_usd));
    if (typeof m.micro_usd === 'number') kpi(k, 'Micro-allowance', money(m.micro_usd));
    if (m.hour && typeof m.hour.max_tx === 'number') kpi(k, 'This hour', String(m.hour.tx) + ' of ' + String(m.hour.max_tx) + ' tx');
    root.appendChild(k);
  }

  var sec = el('div', 'section');
  var ss = Array.isArray(m.sessions) ? m.sessions.filter(function (s) { return s && typeof s === 'object'; }) : [];
  sec.appendChild(el('h2', null, ss.length ? 'Budget sessions (' + (ss.length + (m.sessions_more || 0)) + ' active)' : 'Budget sessions'));
  if (!ss.length) sec.appendChild(el('p', 'line', 'No active session: x402 payments above the micro-allowance ask the owner.'));
  ss.forEach(function (s) {
    var d = el('div', 'sess');
    var h = el('div', 'sesshead');
    var mer = el('span', 'mono', (Array.isArray(s.merchants) ? s.merchants.map(String).join(', ') : '') + (s.more_merchants ? ' +' + s.more_merchants : ''));
    mer.setAttribute('dir', 'auto');
    h.appendChild(mer);
    h.appendChild(el('span', 'amount', money(s.remaining_usd) + ' of ' + money(s.total_usd) + ' left'));
    d.appendChild(h);
    var used = typeof s.total_usd === 'number' && typeof s.remaining_usd === 'number' ? s.total_usd - s.remaining_usd : null;
    d.appendChild(bar(used, s.total_usd));
    var bits = ['at most ' + money(s.per_payment_usd) + ' per payment'];
    if (typeof s.max_payments === 'number') bits.push(String(s.payments_left) + ' of ' + String(s.max_payments) + ' payments left');
    else if (typeof s.payments === 'number') bits.push(String(s.payments) + ' payments made');
    var e = ends(s.expires_at); if (e) bits.push(e);
    d.appendChild(el('p', 'small', String(s.id) + ' · ' + bits.join(' · ')));
    sec.appendChild(d);
  });
  if (m.sessions_more) sec.appendChild(el('p', 'small', '+' + m.sessions_more + ' more active (list_sessions shows every one)'));
  if (Array.isArray(m.ended) && m.ended.length) {
    sec.appendChild(el('h2', null, 'Ended in the last 24 h'));
    m.ended.forEach(function (x) { var p = el('p', 'small', String(x)); p.setAttribute('dir', 'auto'); sec.appendChild(p); });
  }
  root.appendChild(sec);

  if (Array.isArray(m.recent)) {
    var rs = el('div', 'section');
    rs.appendChild(el('h2', null, 'Recent spends'));
    if (!m.recent.length) rs.appendChild(el('p', 'line', 'Nothing spent in the last 7 days.'));
    else {
      var rows = el('div', 'rows');
      m.recent.forEach(function (r) {
        if (!r || typeof r !== 'object') return;
        rows.appendChild(el('span', 't', hhmm(r.at)));
        var c = el('span', 'c', String(r.counterparty || 'unknown') + (r.memo ? ' · ' + String(r.memo) : ''));
        c.setAttribute('dir', 'auto');
        c.appendChild(el('span', 'via', VIA[r.via] || 'within policy'));
        rows.appendChild(c);
        rows.appendChild(el('span', 'u', money(r.usd)));
      });
      rs.appendChild(rows);
    }
    root.appendChild(rs);
  }

  if (m.ledger && typeof m.ledger === 'object') {
    var lg = el('div', 'ledger');
    if (m.ledger.ok === true) {
      lg.appendChild(el('span', 'tick okc', '✓ Ledger intact'));
      lg.appendChild(el('span', 'small', 'hash chain verified' + (typeof m.ledger.entries === 'number' ? ', ' + m.ledger.entries + ' entries' : '') + (m.ledger.head ? ', head ' + String(m.ledger.head) : '')));
    } else {
      lg.appendChild(el('span', 'tick badc', '✕ Ledger check failed'));
      lg.appendChild(el('span', 'small', (m.ledger.rewound ? 'it went backwards. ' : '') + 'No session or grant covers anything until the owner runs leeway-mcp ledger verify.'));
    }
    root.appendChild(lg);
  }
  root.appendChild(el('p', 'note', 'Read-only. Only the owner changes limits or starts and ends sessions, in a terminal or in Telegram.'));
  return finish();
}
function finish() { size(); }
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
request('ui/initialize', { appInfo: { name: 'leeway-budget-card', version: '1.0.0' }, appCapabilities: { availableDisplayModes: ['inline'] }, protocolVersion: PROTOCOL })
  .then(function (r) { host = r && typeof r === 'object' ? r : {}; applyTheme(host.hostContext); notify('ui/notifications/initialized', {}); lastSize = ''; render(); },
    function () { host = {}; render(); });
})();`;

/** The budget card's CSP (its own inline script and the shared style, by hash). */
export const BUDGET_CSP = viewCsp(SCRIPT, STYLE);
const HTML = viewHtml({ title: 'Leeway budget card', script: SCRIPT, style: STYLE });
/** The budget card document: static, the same for every agent and configuration. */
export const budgetHtml = () => HTML;
/** The script and style the CSP hashes cover (tests). */
export const budgetParts = () => ({ script: SCRIPT, style: STYLE });

/** Registers ui://leeway/budget-card on an McpServer (tools.js, with LEEWAY_MCP_APPS=preview). */
export function registerBudgetResource(server) {
  server.registerResource('budget-card', BUDGET_URI, {
    title: 'Leeway budget card',
    description: 'MCP Apps view of the agent\'s Leeway budget: spent and left today, limits, active budget sessions, recent spends and the ledger check (read-only).',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: VIEW_RESOURCE_UI },
  }, async () => ({ contents: [{ uri: BUDGET_URI, mimeType: 'text/html;profile=mcp-app', text: HTML, _meta: { ui: VIEW_RESOURCE_UI } }] }));
}
