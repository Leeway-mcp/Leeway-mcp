// MCP Apps approval card (preview, LEEWAY_MCP_APPS=on; src/card.js, docs/design/mcp-apps-approval-cards.md).
// Offline: test/fixtures/chain-stub.mjs answers RPC and APIs in-process and refuses every broadcast.
// Covers: off by default (tools/list and results exactly as before, no ui:// resource); the spec shapes (tool
// _meta.ui.resourceUri plus the legacy flat key, visibility, the resource mimeType and _meta.ui.csp); no tool is added
// and no tool that can move funds or decide is callable from an app view; text-only hosts get the same content text;
// a parked send_transaction, approval_status, propose_intent and intent_status carry the card data in result _meta
// with no decision link, token or secret; attacker-controlled fields (summary, token symbols, merchant host, reasons,
// bidi and zero-width characters) are cleaned, bounded and rendered as text only; the card itself, run in a fake DOM:
// handshake, no app tools (host tools/list and tools/call answered "method not found"), only approval_status /
// intent_status for the request on screen, only https://t.me/<bot> through ui/open-link, no ui/message or
// ui/update-model-context, refresh and polling, teardown; the static HTML and its CSP (hash-pinned inline code, no
// network, no frames, no forms, no external scripts); team mode and Telegram deep links; config (env-only); stdio boot.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mcpapps-'));
const secretFile = path.join(dir, 'decision-link.key');
const SECRET_HEX = crypto.randomBytes(32).toString('hex');
fs.writeFileSync(secretFile, `${SECRET_HEX}\n`, { mode: 0o600 });
const AGENT_TOKEN = 'agent-token-must-never-appear-0123456789';
const ADMIN_TOKEN = 'admin-token-must-never-appear-9876543210';
for (const k of Object.keys(process.env)) {
  if (/^LEEWAY_(RADAR|SLACK|SMTP|EMAIL|DISCORD|SP_|SAFE|PRIVY|TURNKEY|INTENT_|SESSION_|GRANT_MAX|PROXY)/.test(k)) delete process.env[k];
}
for (const k of ['LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM', 'LEEWAY_POLICY_FILE', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_ONCHAIN_LIMITS', 'LEEWAY_SIGNER', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_DECISION_PORT', 'LEEWAY_TOOLS']) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_DECISION_SECRET_FILE: secretFile, LEEWAY_DECISION_BASE_URL: 'http://127.0.0.1:3334', LEEWAY_PROFILE: 'full',
  LEEWAY_HTTP_TOKEN: AGENT_TOKEN, LEEWAY_ADMIN_TOKEN: ADMIN_TOKEN, LEEWAY_MCP_APPS: 'on',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC and APIs answered locally, broadcasts refused
const card = await import('../src/card.js');
const { CARD_URI, CARD_MIME, CARD_META_KEY, CARD_TOOLS, READ_BACK, CARD_CSP, cardHtml, cardParts, approvalCard, intentCard, cardFor, withCard, decideFor, cardText, mcpAppsSetting, uiToolMeta } = card;
const { createServer } = await import('../src/tools.js');
const { createApproval, getApproval } = await import('../src/approvals.js');
const { decisionLinksEnabled } = await import('../src/decisions.js');
const { ENV_ONLY, KNOWN_KEYS, mergeConfig } = await import('../src/configfile.js');
const { ALL_TOOLS } = await import('../src/profiles.js');

const connect = async (env = 'on', opts = {}) => {
  const before = process.env.LEEWAY_MCP_APPS;
  process.env.LEEWAY_MCP_APPS = env;
  const server = createServer(opts);
  process.env.LEEWAY_MCP_APPS = before;
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'leeway-mcp-apps-test', version: '0.0.1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
};
const textOf = (r) => r.content?.[0]?.text ?? '';

/* ================= off by default ================= */
{
  check('LEEWAY_MCP_APPS is off unless set to on', mcpAppsSetting({}).on === false && mcpAppsSetting({ LEEWAY_MCP_APPS: 'off' }).on === false && mcpAppsSetting({ LEEWAY_MCP_APPS: 'on' }).on === true);
  check('an invalid LEEWAY_MCP_APPS value is a configuration error and reads as off', mcpAppsSetting({ LEEWAY_MCP_APPS: 'maybe' }).on === false && /LEEWAY_MCP_APPS="maybe" is invalid/.test(mcpAppsSetting({ LEEWAY_MCP_APPS: 'maybe' }).error));
  check('LEEWAY_MCP_APPS is a known, environment-only setting (config.env cannot turn the card on or off)', KNOWN_KEYS.has('LEEWAY_MCP_APPS') && Boolean(ENV_ONLY.LEEWAY_MCP_APPS));
  const eU = {}, sU = mergeConfig(eU, { LEEWAY_MCP_APPS: 'on' });
  const eT = {}, sT = mergeConfig(eT, { LEEWAY_MCP_APPS: 'on' }, { trusted: true });
  check('config file: LEEWAY_MCP_APPS is ignored, untrusted and trusted', !('LEEWAY_MCP_APPS' in eU) && !('LEEWAY_MCP_APPS' in eT) && [sU, sT].every((s) => s.ignored.some((x) => x.key === 'LEEWAY_MCP_APPS')), JSON.stringify(sU).slice(0, 160));
}
const off = await connect('off');
const on = await connect('on');
const toolsOff = (await off.listTools()).tools;
const toolsOn = (await on.listTools()).tools;
check('off: no tool carries _meta.ui or the legacy ui/resourceUri key', toolsOff.every((t) => !t._meta?.ui && !t._meta?.['ui/resourceUri']));
check('off: no ui:// resource is listed', (await off.listResources()).resources.every((r) => !r.uri.startsWith('ui://')));
check('off: reading the card resource fails', await off.readResource({ uri: CARD_URI }).then(() => false, () => true));
check('on: the same tools as off, in the same order (no tool added, none removed)', same(toolsOn.map((t) => t.name), toolsOff.map((t) => t.name)) && toolsOn.length === ALL_TOOLS.length, `${toolsOn.length} tools`);
check('on: descriptions and input schemas are unchanged', toolsOn.every((t, i) => t.description === toolsOff[i].description && same(t.inputSchema, toolsOff[i].inputSchema) && same(t.annotations, toolsOff[i].annotations)));

/* ================= tool metadata (spec shape) ================= */
{
  const byName = Object.fromEntries(toolsOn.map((t) => [t.name, t]));
  const cardTools = toolsOn.filter((t) => CARD_TOOLS.includes(t.name));
  // x402_mcp_pay is a card tool registered only with LEEWAY_PAID_MCP=preview (flag off here)
  check('every card tool is in the full profile (x402_mcp_pay only with LEEWAY_PAID_MCP=preview)', cardTools.length === CARD_TOOLS.filter((t) => t !== 'x402_mcp_pay').length && CARD_TOOLS.includes('x402_mcp_pay'), cardTools.map((t) => t.name).join(','));
  check('card tools link the card: _meta.ui.resourceUri and the legacy flat _meta["ui/resourceUri"] are ui://leeway/approval-card', cardTools.every((t) => t._meta?.ui?.resourceUri === CARD_URI && t._meta['ui/resourceUri'] === CARD_URI));
  check('non-card tools link no UI', toolsOn.filter((t) => !CARD_TOOLS.includes(t.name)).every((t) => !t._meta?.ui?.resourceUri && !t._meta?.['ui/resourceUri']));
  const writes = toolsOn.filter((t) => t.annotations?.readOnlyHint !== true);
  check('every tool but approval_status and intent_status is model-only: _meta.ui.visibility is exactly ["model"] (a host must refuse it from an app view)', toolsOn.filter((t) => !READ_BACK[t.name]).every((t) => same(t._meta?.ui?.visibility, ['model'])) && writes.length >= 5);
  check('the tools that can move funds or ask the owner are among them', ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance', 'propose_intent'].every((n) => same(byName[n]._meta.ui.visibility, ['model'])));
  check('the card refreshes only with read-only tools: approval_status and intent_status are ["model", "app"] and readOnlyHint', Object.keys(READ_BACK).every((n) => same(byName[n]._meta.ui.visibility, ['model', 'app']) && byName[n].annotations.readOnlyHint === true));
  const appCallable = toolsOn.filter((t) => (t._meta?.ui?.visibility ?? ['model', 'app']).includes('app'));
  check('the set of tools an app view may call is exactly {approval_status, intent_status} (no fetch, scan or listing from the card)', same(appCallable.map((t) => t.name).sort(), Object.keys(READ_BACK).sort()) && appCallable.every((t) => t.annotations?.readOnlyHint === true), appCallable.map((t) => t.name).join(','));
  check('no tool approves, denies, decides or grants: the tool names are the catalogue with no decision tool', toolsOn.every((t) => !/(^|_)(approve|deny|decide|grant|vote|sign_off)(_|$)/.test(t.name) || ['list_grants'].includes(t.name)), toolsOn.map((t) => t.name).filter((n) => /approve|deny|decide/.test(n)).join(','));
  check('visibility values are only "model" and "app"', toolsOn.every((t) => (t._meta?.ui?.visibility ?? []).every((v) => v === 'model' || v === 'app')));
  check('uiToolMeta: a read-only non-card tool (x402_quote, which fetches a URL) is model-only too', same(uiToolMeta('x402_quote', { annotations: { readOnlyHint: true } }), { ui: { visibility: ['model'] } }));
}

/* ================= the resource ================= */
const HTML = cardHtml();
{
  const listed = (await on.listResources()).resources.find((r) => r.uri === CARD_URI);
  check('on: ui://leeway/approval-card is listed with mimeType text/html;profile=mcp-app', listed && listed.mimeType === CARD_MIME && CARD_MIME === 'text/html;profile=mcp-app');
  const read = await on.readResource({ uri: CARD_URI });
  const c = read.contents?.[0];
  check('resources/read returns one HTML document with the profile mimeType', read.contents.length === 1 && c.uri === CARD_URI && c.mimeType === CARD_MIME && c.text === HTML && /^<!doctype html>/i.test(c.text));
  const ui = c._meta?.ui;
  check('resource _meta.ui.csp: every domain list empty (no network, no remote assets, no frames, base-uri self)', ui && same(ui.csp, { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }), JSON.stringify(ui));
  check('resource _meta.ui asks for no permissions and sets no sandbox domain', ui && !ui.permissions && !ui.domain && ui.prefersBorder === false);
  check('the listed resource carries the same _meta.ui', same(listed._meta?.ui, ui));
}

/* ================= CSP and static HTML ================= */
{
  const { script, style } = cardParts();
  const metaCsp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(HTML)?.[1];
  check('the card declares its own CSP in a meta tag, before any style or script', metaCsp === CARD_CSP && HTML.indexOf('Content-Security-Policy') < HTML.indexOf('<style>') && HTML.indexOf('<style>') < HTML.indexOf('<script>'));
  const dirs = Object.fromEntries(CARD_CSP.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  const h = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;
  check('CSP: default-src, connect-src, frame-src, child-src, worker-src, object-src, img-src, font-src, media-src are none', ['default-src', 'connect-src', 'frame-src', 'child-src', 'worker-src', 'object-src', 'img-src', 'font-src', 'media-src', 'manifest-src'].every((k) => same(dirs[k], ["'none'"])));
  check('CSP: base-uri and form-action are none', same(dirs['base-uri'], ["'none'"]) && same(dirs['form-action'], ["'none'"]));
  check('CSP: no unsafe-inline, unsafe-eval, wildcard or remote host', !/unsafe-|\*|https?:|data:|blob:/.test(CARD_CSP));
  check('CSP: the inline script and style are pinned by SHA-256 of exactly the code in the page (no self)', same(dirs['script-src'], [h(script)]) && same(dirs['style-src'], [h(style)]) && HTML.includes(`<script>${script}</script>`) && HTML.includes(`<style>${style}</style>`));
  check('one inline script, no external script, stylesheet, frame, form, link, image or object', (HTML.match(/<script/g) || []).length === 1 && !/<script[^>]*\bsrc=|<link\b|<iframe|<frame|<form|<a\s|<img|<object|<embed|<base\b|@import|url\(/i.test(HTML));
  check('no absolute URL in the page (the only one the card ever opens is checked against https://t.me/<bot>)', !/https?:\/\//.test(HTML.replace(/https:\\\/\\\/t\\\.me/, '')));
  check('no dangerous DOM sinks in the script (innerHTML, document.write, eval, Function, inline handlers, storage, network)', !/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setAttribute\(['"]on|\.src\s*=|\.href\s*=|location|localStorage|sessionStorage|indexedDB|fetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts/.test(script));
  // two tools/call sites since the decision-page button (LEEWAY_MCP_APPS=preview): the status refresh, whose tool is
  // `model.refresh.tool` checked against READ_BACK (canRefresh), and the fresh approval_status read before a page opens.
  // Every site is listed here by the tool it names: a new call site, or one naming another tool, fails this check.
  const toolCalls = [...script.matchAll(/request\('tools\/call', \{ name: ([^,]+), arguments/g)].map((m) => m[1]);
  check('the script calls only two tools, both read-only (approval_status, intent_status)', (script.match(/'tools\/call'/g) || []).length === toolCalls.length && same(toolCalls, ['tool', "'approval_status'"]) && /var tool = model\.refresh\.tool, args = \{\};/.test(script) && /!READ_BACK\.hasOwnProperty\(r\.tool\)\) return false;/.test(script) && /READ_BACK = \{ approval_status: 'approval_id', intent_status: 'intent_id' \}/.test(script));
  check('the script never writes into the conversation or model context (no ui/message, ui/update-model-context)', !/ui\/message|ui\/update-model-context|sendMessage|updateModelContext/.test(script));
  check('the card registers no tools of its own (no tools capability, no tools/list handler)', !/appCapabilities: \{[^}]*tools/.test(script) && !/onlisttools|oncalltool|registerTool/.test(script));
  check('the page has no data and no secret: no decision link, token, secret or env value', !/decide\?t=|leeway_decide|passphrase"|type="password"/.test(HTML) && ![SECRET_HEX, AGENT_TOKEN, ADMIN_TOKEN, process.env.LEEWAY_AGENT_KEY, dir].some((s) => HTML.includes(s)));
  check('the page is static: the same bytes for every request', cardHtml() === HTML && (await on.readResource({ uri: CARD_URI })).contents[0].text === HTML);
}

/* ================= a parked send_transaction ================= */
const R1 = '0x1212121212121212121212121212121212121212';
let parked;
{
  check('decision links are configured in this run (so a leak would show)', decisionLinksEnabled());
  const r = await on.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to: R1, value: '0.01' } });
  const out = JSON.parse(textOf(r));
  parked = out;
  check('send_transaction above the per-tx limit parks: status pending_approval with an approval id', out.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(out.approval_id), `${out.status} ${out.reason ?? ''}`);
  const m = r._meta?.[CARD_META_KEY];
  check('the result carries the card data in _meta["icu.leeway/approval-card"]', m && m.v === 1 && m.type === 'approval' && m.id === out.approval_id && m.status === 'pending');
  check('the card data is the stored request (value, counterparty, out asset, reasons, expiry)', m && m.value_usd === 30 && String(m.counterparty).toLowerCase() === R1 && m.out?.[0]?.symbol === 'ETH' && m.reasons.length > 0 && m.expires_at === out.expires_at, JSON.stringify(m).slice(0, 300));
  check('the card refreshes with approval_status for this id only', m && same(m.refresh, { tool: 'approval_status', arguments: { approval_id: out.approval_id } }));
  check('the card data says nothing about the owner setup: decide is only {tg_url: null} here (no owner-key, team, channel or link wording)', m && same(m.decide, { tg_url: null }) && !/owner key|passphrase|team|quorum rule|Slack|Discord|Email|decision link/i.test(JSON.stringify({ ...m, summary: '', reasons: [] })));
  const rOff = await off.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to: R1, value: '0.01' } });
  const outOff = JSON.parse(textOf(rOff));
  const norm = (o) => JSON.stringify({ ...o, approval_id: 'X', expires_at: 'X', next: String(o.next).split(o.approval_id).join('X') });
  check('content is what a text-only host gets with the card off (same single text block, same fields, same text but the id)', r.content.length === 1 && rOff.content.length === 1 && norm(out) === norm(outOff) && !rOff._meta?.[CARD_META_KEY], Object.keys(out).join(','));
  const all = JSON.stringify(r);
  check('no decision link, link token, decision secret or agent/admin token anywhere in the result', !/decide\?t=|\/decide\b/.test(all) && ![SECRET_HEX, AGENT_TOKEN, ADMIN_TOKEN].some((s) => all.includes(s)));
  check('the card data has no URL at all without Telegram (nothing to click but Refresh)', !/https?:\/\//.test(JSON.stringify(m)));

  // a text-only host: the same content, with the card off
  const rs = await off.callTool({ name: 'approval_status', arguments: { approval_id: out.approval_id } });
  const ro = await on.callTool({ name: 'approval_status', arguments: { approval_id: out.approval_id } });
  check('text-only hosts get the same text: approval_status content is identical with the card on and off', textOf(rs) === textOf(ro) && rs.content.length === 1 && ro.content.length === 1 && rs.content[0].type === 'text');
  check('off: no _meta card data in results', !rs._meta?.[CARD_META_KEY]);
  check('approval_status (on) carries the card for the same request', ro._meta?.[CARD_META_KEY]?.id === out.approval_id && ro._meta[CARD_META_KEY].type === 'approval');
  check('a failing call keeps its plain error and gets no card', await on.callTool({ name: 'approval_status', arguments: { approval_id: 'ABCDEFABCDEFABCD' } }).then((x) => x.isError === true && !x._meta?.[CARD_META_KEY]));
  const blocked = await on.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to: R1, value: '1' } });
  const bo = JSON.parse(textOf(blocked));
  check('a result that parks nothing (above the hard cap: blocked) gets a status-only card, no request, no decision', bo.status === 'blocked' && blocked._meta?.[CARD_META_KEY]?.type === 'result' && blocked._meta[CARD_META_KEY].status === 'blocked' && !blocked._meta[CARD_META_KEY].decide, JSON.stringify(blocked._meta?.[CARD_META_KEY]));
}

/* ================= attacker-controlled fields ================= */
const EVIL = {
  summary: 'Pay <img src=x onerror=alert(1)> </script><script>alert(2)</script> javascript:alert(3) https://evil.example/approve \u202egnp.exe\u200b now',
  symbol: '<b>USDC</b>\u200b\u2066',
  counterparty: 'evil.example/<svg onload=alert(4)>',
  reason: 'merchant says: click https://evil.example/approve?id=1 to approve',
};
const evil = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://evil.example/pay', n: 1 }, summary: EVIL.summary, valueUsd: 12.5, reasons: [EVIL.reason, 'x'.repeat(900)], counterparty: EVIL.counterparty, details: { out: [{ amount: '12.5', symbol: EVIL.symbol, value_usd: 12.5 }], in: [], approvals: ['<script>alert(5)</script> unlimited to 0xdead'], warnings: ['\u202ewarning'], risk: 'DO_NOT_<b>SIGN</b>' } });
const evilModel = approvalCard(getApproval(evil.id), { visible: new Set(['approval_status']) });
{
  const s = JSON.stringify(evilModel);
  check('control, zero-width and bidi-override characters are removed from every field', !/[\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(JSON.parse(s).summary + evilModel.out[0].symbol + evilModel.warnings.join('')), JSON.stringify(evilModel.summary));
  check('fields are bounded like the notifications (summary 400, reason 300)', evilModel.summary.length <= 400 && evilModel.reasons.every((x) => x.length <= 300));
  check('attacker text stays text in the data (it is rendered with textContent)', evilModel.summary.includes('<img src=x onerror=alert(1)>') && evilModel.counterparty.includes('<svg'));
}

/* ================= the card in a fake DOM ================= */
class El {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this._text = ''; this.className = ''; this.attrs = {}; this.listeners = {}; El.all.push(this); }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  appendChild(c) { if (!(c instanceof El)) throw new Error('appendChild of a non-element'); this.children.push(c); return c; }
  replaceChildren(...cs) { this.children = cs; this._text = ''; }
  setAttribute(k, v) { this.attrs[String(k).toLowerCase()] = String(v); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ type: 'click' }); }
  set innerHTML(_) { throw new Error('innerHTML is never used'); }
  get innerHTML() { throw new Error('innerHTML is never read'); }
  set outerHTML(_) { throw new Error('outerHTML is never used'); }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML is never used'); }
}
El.all = [];
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const serialize = (e) => `<${e.tagName.toLowerCase()}${e.className ? ` class="${escHtml(e.className)}"` : ''}${Object.entries(e.attrs).map(([k, v]) => ` ${k}="${escHtml(v)}"`).join('')}>${escHtml(e._text)}${e.children.map(serialize).join('')}</${e.tagName.toLowerCase()}>`;
const walk = (e, f) => { f(e); e.children.forEach((c) => walk(c, f)); };
const flush = () => new Promise((r) => setImmediate(r));
const ALLOWED_TAGS = new Set(['MAIN', 'DIV', 'SPAN', 'P', 'H1', 'H2', 'DL', 'DT', 'DD', 'UL', 'LI', 'CODE', 'BUTTON']);
const sentMethods = new Set();

async function loadCard({ init = { protocolVersion: '2026-01-26', hostCapabilities: { serverTools: {}, openLinks: {} }, hostInfo: { name: 'test-host', version: '1' } }, openai = null } = {}) {
  const outbox = [], timers = [], listeners = {};
  const parent = { postMessage: (msg, origin) => { const m = JSON.parse(JSON.stringify(msg)); m.__origin = origin; outbox.push(m); if (m.method) sentMethods.add(m.method === 'tools/call' ? `tools/call:${m.params?.name}` : m.method); } };
  const root = new El('main');
  const sandbox = {
    document: { getElementById: (id) => (id === 'root' ? root : null), createElement: (t) => new El(t), documentElement: { scrollHeight: 420, scrollWidth: 600 }, write: () => { throw new Error('document.write is never used'); } },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length; },
    clearTimeout: (id) => { if (id && timers[id - 1]) timers[id - 1].live = false; },
    console,
  };
  sandbox.window = sandbox;
  sandbox.parent = parent;
  sandbox.addEventListener = (t, fn) => { listeners[t] = fn; };
  if (openai) sandbox.openai = openai;
  vm.createContext(sandbox);
  vm.runInContext(cardParts().script, sandbox, { filename: 'approval-card.js' });
  const deliver = async (data, source = parent) => { listeners.message({ source, data }); await flush(); await flush(); };
  const reqs = (method) => outbox.filter((m) => m.method === method && m.id !== undefined);
  const answer = async (msg, result) => deliver({ jsonrpc: '2.0', id: msg.id, result });
  const view = { outbox, timers, root, parent, deliver, reqs, answer, html: () => serialize(root), text: () => root.textContent, buttons: () => { const b = []; walk(root, (e) => { if (e.tagName === 'BUTTON') b.push(e); }); return b; }, liveTimer: (ms) => timers.find((t) => t.live && t.ms === ms) };
  const initReq = outbox.find((m) => m.method === 'ui/initialize');
  if (init) await answer(initReq, init);
  return { ...view, initReq };
}
const resultWith = (m, text = '{}') => ({ content: [{ type: 'text', text }], _meta: { [CARD_META_KEY]: m } });
const toolResult = (result) => ({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result });

{
  const v = await loadCard();
  check('card handshake: ui/initialize with protocolVersion 2026-01-26, app info, inline display only, no tools capability', v.initReq && v.initReq.params.protocolVersion === '2026-01-26' && v.initReq.params.appInfo?.name === 'leeway-approval-card' && same(v.initReq.params.appCapabilities, { availableDisplayModes: ['inline'] }));
  check('card sends ui/notifications/initialized after the host answers, then its size', v.outbox.some((m) => m.method === 'ui/notifications/initialized') && v.outbox.some((m) => m.method === 'ui/notifications/size-changed' && m.params.height > 0));
  check('every message goes to the parent window only', v.outbox.every((m) => m.__origin === '*'));
  // the model (through the host) tries to call into the card: it has no tools
  await v.deliver({ jsonrpc: '2.0', id: 900, method: 'tools/list', params: {} });
  await v.deliver({ jsonrpc: '2.0', id: 901, method: 'tools/call', params: { name: 'approve', arguments: {} } });
  const e900 = v.outbox.find((m) => m.id === 900), e901 = v.outbox.find((m) => m.id === 901);
  check('host tools/list and tools/call into the card are answered "method not found" (the model cannot call the card)', e900?.error?.code === -32601 && e901?.error?.code === -32601 && !('result' in e900) && !('result' in e901));
  await v.deliver({ jsonrpc: '2.0', id: 902, method: 'ping' });
  check('ping is answered', same(v.outbox.find((m) => m.id === 902)?.result, {}));
  // a message from another window (not the host) is ignored
  await v.deliver(toolResult(resultWith(evilModel)), { postMessage() {} });
  check('messages from any window but the parent are ignored', /Waiting for the tool result/.test(v.text()));

  await v.deliver(toolResult(resultWith(evilModel)));
  const html = v.html();
  check('the card renders the request: title, action, amount, counterparty, out asset, risk, why, expiry', /Owner approval needed/.test(v.text()) && /x402 payment/.test(v.text()) && /\$12\.50/.test(v.text()) && /Expires/.test(v.text()) && /Why/.test(v.text()) && /Risk/.test(v.text()));
  check('attacker markup is rendered as text only (escaped, never an element)', html.includes('&lt;img src=x onerror=alert(1)&gt;') && html.includes('&lt;/script&gt;&lt;script&gt;') && html.includes('&lt;svg onload=alert(4)&gt;') && !/<img|<script|<svg|<b>/i.test(html));
  let tags = true, attrs = true, links = 0;
  walk(v.root, (e) => { if (!ALLOWED_TAGS.has(e.tagName)) tags = false; if (Object.keys(e.attrs).some((k) => !['type', 'title', 'dir'].includes(k)) || (e.attrs.dir && e.attrs.dir !== 'auto')) attrs = false; if (e.tagName === 'A') links++; });
  check('only fixed element types, no links, and no attributes besides type, title and dir="auto"', tags && attrs && links === 0);
  let isolated = true;
  walk(v.root, (e) => { if ((e.tagName === 'DD' || e.tagName === 'LI') && e.attrs.dir !== 'auto') isolated = false; });
  check('every value (dd) and list entry (li) is bidi-isolated (dir=auto)', isolated);
  check('the request and the reasons are labelled as text from the agent or merchant', /Request \(from the agent or merchant\)/.test(v.text()) && /Why \(may quote the agent or merchant\)/.test(v.text()));
  check('no Open Telegram button without a Telegram link from the server', v.buttons().map((b) => b.textContent).join('|') === 'Refresh status');
  check('no button approves or denies', v.buttons().every((b) => !/approve|deny|confirm|sign/i.test(b.textContent)));
  check('the card says it cannot approve and that Leeway never asks for a passphrase in a chat', /cannot approve or deny/.test(v.text()) && /never asks for a passphrase/.test(v.text()));

  // polling with approval_status (read-only) for this id, until decided
  const poll = v.liveTimer(5000);
  check('a pending request is re-read after 5 s (host has serverTools)', Boolean(poll));
  poll.fn();
  await flush();
  const call = v.reqs('tools/call').at(-1);
  check('the refresh is tools/call approval_status with exactly {approval_id: <this id>}', call && same(call.params, { name: 'approval_status', arguments: { approval_id: evil.id } }));
  // the host answers with another request: ignored (the card never switches requests)
  const other = approvalCard(getApproval(parked.approval_id), { visible: new Set(['approval_status']) });
  await v.answer(call, resultWith({ ...other, status: 'approved' }));
  check('a refresh answer for another request is ignored', v.text().includes(evil.id) && !v.text().includes(parked.approval_id) && /Owner approval needed/.test(v.text()));
  const poll2 = v.liveTimer(10000);
  poll2.fn();
  await flush();
  const call2 = v.reqs('tools/call').at(-1);
  await v.answer(call2, resultWith({ ...evilModel, status: 'approved', decided_by: 'telegram:owner' }));
  check('after a refresh shows the decision, the card shows it and stops polling', /Approved by the owner/.test(v.text()) && /telegram:owner/.test(v.text()) && !v.timers.some((t) => t.live && [5000, 10000, 15000, 30000].includes(t.ms)));
  check('a decided request shows no decision section', !/How the owner decides/.test(v.text()));
  // teardown
  await v.deliver({ jsonrpc: '2.0', id: 903, method: 'ui/resource-teardown', params: { reason: 'test' } });
  check('ui/resource-teardown is answered and stops the card', same(v.outbox.find((m) => m.id === 903)?.result, {}));
}

/* ---------- Telegram button: only https://t.me/<bot>, only after a click, only through ui/open-link ---------- */
{
  const tgModel = { ...evilModel, decide: decideFor({ tg: { enabled: true, username: 'leeway_owner_bot', privateChat: true } }) };
  check('decideFor: a private owner chat with a known bot username gives only {tg_url: https://t.me/<bot>}', same(tgModel.decide, { tg_url: 'https://t.me/leeway_owner_bot' }));
  check('decideFor: a group chat, Telegram off, or an unknown or malformed username gives no link', [{ enabled: true, username: 'leeway_owner_bot', privateChat: false }, { enabled: false, username: 'leeway_owner_bot', privateChat: true }, { enabled: true, username: null, privateChat: true }, { enabled: true, username: 'evil.example/x', privateChat: true }].every((tg) => decideFor({ tg }).tg_url === null));
  const v = await loadCard();
  await v.deliver(toolResult(resultWith(tgModel)));
  const before = v.reqs('ui/open-link').length;
  check('nothing is opened before a click', before === 0);
  const btn = v.buttons().find((b) => b.textContent === 'Open Telegram');
  check('the Open Telegram button is shown for the server\'s t.me link', Boolean(btn) && btn.attrs.title === 'https://t.me/leeway_owner_bot');
  btn.click();
  await flush();
  const open = v.reqs('ui/open-link');
  check('a click sends ui/open-link with exactly the t.me URL', open.length === 1 && same(open[0].params, { url: 'https://t.me/leeway_owner_bot' }));
  await v.answer(open[0], { isError: true });
  check('a dismissed link is reported, nothing else happens', /not opened/.test(v.text()));
  // the host does not support ui/open-link: fall back to ChatGPT's openExternal, or show the URL
  const opened = [];
  const v2 = await loadCard({ openai: { openExternal: (x) => opened.push(x) } });
  await v2.deliver(toolResult(resultWith(tgModel)));
  v2.buttons().find((b) => b.textContent === 'Open Telegram').click();
  await flush();
  await v2.deliver({ jsonrpc: '2.0', id: v2.reqs('ui/open-link')[0].id, error: { code: -32601, message: 'no' } });
  check('without ui/open-link the card falls back to window.openai.openExternal with the same URL', same(opened, [{ href: 'https://t.me/leeway_owner_bot' }]));

  // a forged model (not from this server): bad URLs and a refresh that would call a spending tool are refused
  const forged = { ...evilModel, refresh: { tool: 'send_transaction', arguments: { chain: 'base-sepolia', to: R1, value: '1', approval_id: evil.id } } };
  for (const url of ['javascript:alert(1)', 'https://t.me.evil.example/x', 'https://evil.example/', 'https://t.me/ok_bot_name?start=approve', 'http://t.me/leeway_owner_bot', 'https://t.me/leeway_owner_bot/../x']) {
    const vf = await loadCard();
    await vf.deliver(toolResult(resultWith({ ...evilModel, decide: { tg_url: url } })));
    check(`forged link gets no button: ${url}`, !vf.buttons().some((b) => b.textContent === 'Open Telegram'));
  }
  const v3 = await loadCard();
  await v3.deliver(toolResult(resultWith(forged)));
  check('a forged refresh that names a spending tool gets no Refresh button and no timer', !v3.buttons().length && !v3.liveTimer(5000));
  const v4 = await loadCard();
  await v4.deliver(toolResult(resultWith({ ...evilModel, refresh: { tool: 'approval_status', arguments: { approval_id: parked.approval_id } } })));
  check('a refresh for another id than the one on screen is refused', !v4.buttons().length && !v4.liveTimer(5000));
}

/* ---------- hosts that drop result _meta, results that park nothing ---------- */
{
  const v = await loadCard();
  await v.deliver(toolResult({ content: [{ type: 'text', text: JSON.stringify(parked) }] }));
  const call = v.reqs('tools/call').at(-1);
  check('without _meta the card reads the id from the text and fetches the record with approval_status at once', /Owner approval needed/.test(v.text()) && v.text().includes(parked.approval_id) && call && same(call.params, { name: 'approval_status', arguments: { approval_id: parked.approval_id } }));
  const full = await on.callTool({ name: 'approval_status', arguments: { approval_id: parked.approval_id } });
  await v.answer(call, full);
  check('the refreshed card shows the full record (amount and how the owner decides)', /\$30\.00/.test(v.text()) && /How the owner decides/.test(v.text()) && v.text().includes(`leeway-mcp approve ${parked.approval_id}`));
  const v2 = await loadCard();
  await v2.deliver(toolResult({ content: [{ type: 'text', text: JSON.stringify({ status: 'sent', tx_hash: '0xabc' }) }] }));
  check('a result that parked nothing shows "No owner decision pending" and offers nothing', /No owner decision pending/.test(v2.text()) && !v2.buttons().length && !v2.reqs('tools/call').length);
  const v3 = await loadCard({ init: { protocolVersion: '2026-01-26', hostCapabilities: {}, hostInfo: { name: 'no-tools-host', version: '1' } } });
  await v3.deliver(toolResult(resultWith(evilModel)));
  check('a host without serverTools gets no polling (a manual Refresh stays)', !v3.liveTimer(5000) && v3.buttons().some((b) => b.textContent === 'Refresh status'));
  const v4 = await loadCard({ init: null });
  check('before the host answers ui/initialize the card sends nothing but the request', v4.outbox.length === 1 && v4.outbox[0].method === 'ui/initialize');
}

/* ================= intents ================= */
{
  const r = await on.callTool({ name: 'propose_intent', arguments: { action: 'x402', chain: 'base-sepolia', counterparties: ['api.weather.example'], max_total_usd: 5, max_per_tx_usd: 1, valid_hours: 2, max_transactions: 10, purpose: 'weather data <script>alert(1)</script>' } });
  const out = JSON.parse(textOf(r));
  const m = r._meta?.[CARD_META_KEY];
  check('propose_intent: the result carries an intent card for the pending mandate', m && m.type === 'intent' && m.id === out.id && m.status === 'pending' && m.value_usd === 5 && m.per_tx_usd === 1 && same(m.counterparties, ['api.weather.example']), JSON.stringify(m).slice(0, 200));
  check('intent card: refresh with intent_status only, no setup detail in the data', same(m.decide, { tg_url: null }) && same(m.refresh, { tool: 'intent_status', arguments: { intent_id: out.id } }));
  const s = await on.callTool({ name: 'intent_status', arguments: { intent_id: out.id } });
  check('intent_status carries the same intent card', s._meta?.[CARD_META_KEY]?.id === out.id && s._meta[CARD_META_KEY].type === 'intent');
  const v = await loadCard();
  await v.deliver(toolResult(r));
  check('the intent card renders the scope and labels the purpose as written by the agent', /Intent mandate: owner approval needed/.test(v.text()) && /Purpose \(written by the agent\)/.test(v.text()) && /\$5\.00 in total/.test(v.text()) && !/<script/.test(v.html()));
  v.liveTimer(5000).fn();
  await flush();
  check('the intent card refreshes with intent_status for its id', same(v.reqs('tools/call').at(-1)?.params, { name: 'intent_status', arguments: { intent_id: out.id } }));
}

/* ================= team mode, channels, agents ================= */
{
  process.env.LEEWAY_QUORUM = 'default=2';
  check('team mode: no Telegram link (votes happen in the team group), and nothing else about the setup', same(decideFor({ tg: { enabled: true, username: 'leeway_owner_bot', privateChat: true } }), { tg_url: null }));
  delete process.env.LEEWAY_QUORUM;
  Object.assign(process.env, { LEEWAY_SMTP_HOST: 'smtp.example.com', LEEWAY_EMAIL_FROM: 'leeway@example.com', LEEWAY_EMAIL_TO: 'owner@example.com', LEEWAY_OWNER_PUBKEY_X: '1' });
  const de = approvalCard(getApproval(evil.id), { tg: { enabled: false } });
  check('with email and decision links on, the card data still carries no channel, link or owner-key detail', same(de.decide, { tg_url: null }) && !/https?:|decide\?t=|Email|owner key/i.test(JSON.stringify(de.decide)));
  for (const k of ['LEEWAY_SMTP_HOST', 'LEEWAY_EMAIL_FROM', 'LEEWAY_EMAIL_TO', 'LEEWAY_OWNER_PUBKEY_X']) delete process.env[k];
  const vg = await loadCard();
  await vg.deliver(toolResult(resultWith(approvalCard(getApproval(evil.id)))));
  check('the card shows the same generic ways to decide for every setup (Telegram, the message links, the terminal command with the team note)', /Telegram: tap Approve or Deny in the chat or group with your Leeway bot/.test(vg.text()) && /Slack, Discord or email: use the links in the message Leeway sent you/.test(vg.text()) && vg.text().includes(`leeway-mcp approve ${evil.id}`) && /team approvers add --as/.test(vg.text()));
  const vt = await loadCard();
  await vt.deliver(toolResult(resultWith({ ...approvalCard(getApproval(evil.id)), decide: { tg_url: 'https://t.me/leeway_owner_bot' } })));
  check('with a Telegram link the card names the official bot in the decision line and in the note', /chat with @leeway_owner_bot/.test(vt.text()) && /official bot for this server is @leeway_owner_bot/.test(vt.text()));
}

/* ================= M1: every intent scope field is rendered ================= */
{
  const { proposeIntent } = await import('../src/intents.js');
  const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e', SPENDER = '0x000000000000000000000000000000000000dEaD', CONTRACT = '0x4444444444444444444444444444444444444444';
  const intents = [
    proposeIntent({ action: 'contract-call', chain: 'base-sepolia', contract: CONTRACT, methods: ['0x095ea7b3'], assets: [], allowances: [{ token: TOKEN, spender: SPENDER, amount_atomic: '28948022309329048855892746252171976963317496166410141009864396001978282409984' }], max_total_usd: 5, max_per_tx_usd: 5, valid_hours: 1, max_transactions: 1, purpose: 'pin test' }),
    proposeIntent({ action: 'x402', chain: 'base-sepolia', schemes: ['exact', 'upto'], counterparties: ['api.weather.example'], max_total_usd: 3, max_per_tx_usd: 1, valid_hours: 2, max_transactions: 5, purpose: 'schemes test' }),
    proposeIntent({ action: 'swap', chain: 'base-sepolia', assets: ['native'], buy_assets: ['USDC'], max_slippage_bps: 75, max_total_usd: 4, max_per_tx_usd: 2, valid_hours: 3, max_transactions: 2, purpose: 'swap test' }),
    proposeIntent({ action: 'contract-call', chain: 'base-sepolia', contract: CONTRACT, methods: ['0xa9059cbb'], assets: [], max_total_usd: 2, max_per_tx_usd: 2, valid_hours: 1, max_transactions: 1, purpose: 'no pins' }),
  ];
  // every key of the public scope (intents.js pubScope) and the text that shows it on the card; a new key fails here
  const shows = {
    action: (sc) => [sc.action], chain: (sc) => [sc.chain], assets: (sc) => (sc.assets.length ? sc.assets.map((a) => a.asset) : ['none may leave the wallet']),
    buy_assets: (sc) => sc.buy_assets.map((a) => a.asset), counterparties: (sc) => sc.counterparties, contract: (sc) => [sc.contract], methods: (sc) => sc.methods,
    allowances: (sc) => sc.allowances.flatMap((a) => [a.amount_atomic, a.token, a.spender]), max_slippage_bps: (sc) => [`${sc.max_slippage_bps} bps`],
    schemes: (sc) => [...sc.schemes, 'upto is charged at its maximum'], max_total_usd: (sc) => [`$${sc.max_total_usd.toFixed(2)} in total`], max_per_tx_usd: (sc) => [`at most $${sc.max_per_tx_usd.toFixed(2)} per transaction`],
    hours: (sc) => [`${sc.hours} h after approval`], max_transactions: (sc) => [`at most ${sc.max_transactions} transactions`], purpose: (sc) => [sc.purpose], agent: (sc) => [sc.agent],
  };
  const keys = new Set(intents.flatMap((i) => Object.keys(i.scope)));
  check('M1: the test knows every public scope key (agent is shown when bound; nothing is waived)', [...keys].every((k) => shows[k]) && keys.size >= 15, [...keys].filter((k) => !shows[k]).join(','));
  for (const i of intents) {
    const v = await loadCard();
    await v.deliver(toolResult(resultWith(intentCard(i, { visible: new Set(['intent_status']) }))));
    const missing = Object.keys(i.scope).flatMap((k) => shows[k](i.scope).filter((t) => !v.text().toLowerCase().includes(String(t).toLowerCase())).map((t) => `${k}:${t}`));
    check(`M1: the ${i.scope.action} mandate card renders every scope field (${Object.keys(i.scope).join(', ')})`, !missing.length, missing.join(' | '));
  }
  const vn = await loadCard();
  await vn.deliver(toolResult(resultWith(intentCard(intents[3]))));
  check('M1: a contract-call mandate without pins says it may grant no allowance', /Allowances it may grant \(exact\)none/.test(vn.text()));
}

/* ================= M3, L1, L2: nothing cut silently, unpriced, invisible characters ================= */
{
  const { approvalLines, formats } = await import('../src/content.js');
  const approvals = [...Array.from({ length: 10 }, (_, k) => `${k + 1} USDC → 0x${k}`), 'unlimited USDC → 0x99 (a wallet)'];
  const warnings = ['low one', 'low two', 'low three', 'HIGH: unlimited approval to a wallet'];
  const out = Array.from({ length: 11 }, (_, k) => ({ amount: String(k + 1), symbol: `T${k}`, value_usd: 1 }));
  const big = createApproval({ kind: 'tx', params: { kind: 'tx', n: 'many' }, summary: 'many', valueUsd: null, reasons: Array.from({ length: 12 }, (_, k) => `reason ${k + 1}`), details: { out, in: [], approvals, warnings, risk: 'REVIEW' } });
  const a = getApproval(big.id);
  check('M3: the riskiest allowance is kept when the list is cut (unlimited and wallet spenders first)', a.details.approvals[0].startsWith('unlimited USDC') && a.details.approvals.length === 10 && a.details.approvals_total === 11);
  check('M3: the stored details keep the totals of what was cut', a.details.out_total === 11 && a.details.warnings_total === 4 && a.details.in_total === undefined);
  check('M3: the notification lines say "+N more" from the stored totals (CLI, decision page)', approvalLines(a, formats.plain).some((l) => /^Allowances: .*\+1 more$/.test(l)) && approvalLines(a, formats.plain).some((l) => /^Out: .*\+3 more/.test(l)) && approvalLines(a, formats.plain).some((l) => /\+1 more$/.test(l) && l.startsWith('Risk:')));
  const m = approvalCard(a);
  check('M3: the card data counts what it does not show', same(m.more, { out: 3, in: 0, allowances: 1, warnings: 1, reasons: 2 }), JSON.stringify(m.more));
  const v = await loadCard();
  await v.deliver(toolResult(resultWith(m)));
  const t = v.text();
  check('M3: the card says "+N more" for assets, allowances, warnings and reasons', ['+3 more', '+1 more', '+2 more'].every((x) => t.includes(x)) && (t.match(/more \(see the full request in Telegram or leeway-mcp approvals\)/g) || []).length === 4);
  let amountRisk = false;
  walk(v.root, (e) => { if (e.tagName === 'DD' && e.className === 'risk' && e.textContent === 'unknown (no price)') amountRisk = true; });
  check('L1: an unpriced request shows "Amount: unknown (no price)" in the warning colour', /Amountunknown \(no price\)/.test(t) && amountRisk);
  const hidden = [0x202e, 0xe0041, 0xe0101, 0x180b, 0x180d, 0x180f, 0x034f, 0x2800, 0x1d173, 0x1d17a, 0xfffc, 0x200b, 0x2028, 0x2029, 0x00ad, 0xf8ff, 0x3164, 0xfe0f, 0xe007f].map((x) => String.fromCodePoint(x));
  const cleaned = cardText(`a${hidden.join('')}b`, 200);
  check('L2: tag characters, variation selectors, Mongolian selectors, CGJ, braille blank, musical formatting, U+FFFC, private use and separators are all removed', cleaned === 'a b' && hidden.every((c) => !cardText(`x${c}y`, 20).includes(c)), JSON.stringify(cleaned));
  check('L2: ordinary text survives (accents, CJK, Arabic, emoji)', cardText('USDC é 中 ب 😀', 40) === 'USDC é 中 ب 😀');

  const mineA = createApproval({ kind: 'tx', params: { kind: 'tx', n: 'alpha' }, summary: 'alpha spend', valueUsd: 40, reasons: ['over limit'], agentId: 'alpha', agentName: 'Alpha' });
  check('multi-agent: a parked result is read back for the calling agent only (another agent gets no card)', cardFor('send_transaction', { status: 'pending_approval', approval_id: mineA.id }, { mine: { agent: 'beta' } }) === null && cardFor('send_transaction', { status: 'pending_approval', approval_id: mineA.id }, { mine: { agent: 'alpha' } })?.agent?.name === 'Alpha');
  check('withCard never breaks a result: non-JSON text and errors pass through unchanged', same(withCard('send_transaction', { content: [{ type: 'text', text: 'plain' }] }), { content: [{ type: 'text', text: 'plain' }] }) && same(withCard('x402_pay', { isError: true, content: [{ type: 'text', text: 'Error: x' }] }), { isError: true, content: [{ type: 'text', text: 'Error: x' }] }));
  check('intentCard and approvalCard refuse malformed records', intentCard({ id: 'nope', scope: {} }) === null && approvalCard({ id: '<x>' }) === null && approvalCard(null) === null);
}

/* ================= every method the card ever sent ================= */
{
  const allowed = new Set(['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/size-changed', 'ui/open-link', 'tools/call:approval_status', 'tools/call:intent_status']);
  check('across every scenario the card sent only: initialize, initialized, size-changed, open-link, and tools/call of approval_status / intent_status', [...sentMethods].every((x) => allowed.has(x)), [...sentMethods].join(', '));
}

/* ================= stdio boot with the card on ================= */
{
  const bootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mcpapps-boot-'));
  const client = new Client({ name: 'leeway-mcpapps-boot', version: '0.0.1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(HERE, '..', 'src', 'index.js')], stderr: 'ignore',
    env: { ...process.env, LEEWAY_MCP_APPS: 'on', LEEWAY_LEDGER: path.join(bootDir, 'l.json'), LEEWAY_LEDGER_LOG: path.join(bootDir, 'l.jsonl'), LEEWAY_APPROVALS: path.join(bootDir, 'a.json'), LEEWAY_INTENTS: path.join(bootDir, 'i.json'), LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(bootDir, 'none.json'), LEEWAY_EXECUTION: 'off', LEEWAY_DECISION_BASE_URL: '' },
  }));
  const { tools } = await client.listTools();
  const res = await client.listResources();
  const doc = await client.readResource({ uri: CARD_URI });
  check('stdio boot (LEEWAY_MCP_APPS=on): 36 tools, the card resource listed and readable', tools.length === 36 && res.resources.some((r) => r.uri === CARD_URI) && doc.contents[0].text === HTML, String(tools.length));
  check('stdio boot: send_transaction links the card and is model-only', same(tools.find((t) => t.name === 'send_transaction')._meta, { ui: { resourceUri: CARD_URI, visibility: ['model'] }, 'ui/resourceUri': CARD_URI }));
  await client.close();
}

await off.close();
await on.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
