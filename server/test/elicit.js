// Approvals opened from the chat client (preview, LEEWAY_ELICIT=preview; src/elicit.js, docs/design/elicitation-approvals.md).
// Offline: test/fixtures/chain-stub.mjs answers RPC and APIs in-process and refuses every broadcast; the MCP client is
// the official SDK client over an in-memory transport, and every server-to-client message is recorded.
// Covers: off by default (no elicitation, results and tools/list as before; env-only setting); only the stdio server
// sends (HTTP mode never); unsupported clients (no capability, form-only `elicitation: {}`) get nothing; with the preview
// on, the URL is the owner's own decision link (base URL, /decide, an approve token bound to the request, marked as a
// chat-client link); the message is fixed text; nothing secret goes out (no secret, deny link, code, passphrase or
// token); the client's accept, decline, cancel, error or silence approves nothing and changes no result; the page asks
// for the owner passphrase only, never the code; replay, rollback and expiry hold; forged channel markers are refused;
// guesses through a chat-client link use their own budget; no owner key, team mode or a plain-http remote base URL
// means nothing is sent; rate limits; nothing logged carries the URL or token; the chat-client page never shows the
// owner-only look-alike text (red team AI-1); ledger-backed guess budgets (AI-2, AR-2); an owner-opted radar pause the
// URL holder can trip fails safe (AI-3 re-check).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-elicit-'));
const secretFile = path.join(dir, 'decision-link.key');
const SECRET_HEX = crypto.randomBytes(32).toString('hex');
fs.writeFileSync(secretFile, `${SECRET_HEX}\n`, { mode: 0o600 });
const AGENT_TOKEN = 'agent-token-must-never-appear-0123456789';
const ADMIN_TOKEN = 'admin-token-must-never-appear-9876543210';
const PASS = 'correct horse battery staple 42';
// red team AI-1: a counterparty the owner configured (known) and a vanity look-alike of it
const KNOWN = '0x1234' + 'a'.repeat(32) + '5678';
const LOOKALIKE = '0x1234' + 'b'.repeat(32) + '5678';
for (const k of Object.keys(process.env)) {
  if (/^LEEWAY_(RADAR|SLACK|SMTP|EMAIL|DISCORD|SP_|SAFE|PRIVY|TURNKEY|INTENT_|SESSION_|GRANT_MAX|PROXY)/.test(k)) delete process.env[k];
}
for (const k of ['LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM', 'LEEWAY_POLICY_FILE', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_ONCHAIN_LIMITS', 'LEEWAY_SIGNER', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_DECISION_PORT', 'LEEWAY_TOOLS', 'LEEWAY_ELICIT', 'LEEWAY_MCP_APPS']) delete process.env[k];
for (const k of ['WSL_DISTRO_NAME', 'SSH_CONNECTION', 'REMOTE_CONTAINERS', 'CODESPACES', 'KUBERNETES_SERVICE_HOST', 'container', 'GITPOD_WORKSPACE_ID']) delete process.env[k]; // a remote session turns loopback chat links off
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: `${KNOWN}=100`, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_DECISION_SECRET_FILE: secretFile, LEEWAY_DECISION_BASE_URL: 'http://127.0.0.1:3334', LEEWAY_PROFILE: 'full',
  LEEWAY_HTTP_TOKEN: AGENT_TOKEN, LEEWAY_ADMIN_TOKEN: ADMIN_TOKEN, LEEWAY_DECISION_LINK_TTL_MIN: '15',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(10); } return fn(); };

// everything this process logs, to prove no link token or secret is ever written to a log
const logged = [];
for (const k of ['log', 'error', 'warn', 'info']) { const orig = console[k].bind(console); console[k] = (...a) => { logged.push(a.map(String).join(' ')); orig(...a); }; }

const realFetch = globalThis.fetch; // the decision endpoint is on loopback; the stub below blocks every other request
await import('./fixtures/chain-stub.mjs');
// the owner state is anchored before the first ledger entry, as a fresh state folder's first server start anchors it: the
// entries the in-process checks write would otherwise make the spawned server's first start an anchor on a ledger that
// already had entries, which 1.9.0 treats as an owner state started over and bounds by Leeway's defaults (execution off,
// the default limits: docs/AGENT_PROOF.md)
await (await import('../src/ownerstate.js')).evaluateOwnerState({ write: true });
const elicit = await import('../src/elicit.js');
const decisions = await import('../src/decisions.js');
const owner = await import('../src/owner.js');
const { createServer } = await import('../src/tools.js');
const { getApproval, getApprovalRecord, approvalsFile } = await import('../src/approvals.js');
const { ENV_ONLY, KNOWN_KEYS, mergeConfig } = await import('../src/configfile.js');

const serverLogs = [];
const textOf = (r) => r.content?.[0]?.text ?? '';
// a connected pair: `sent` records every JSON-RPC message the server sends; `answer` decides what the client replies
async function connect({ preview = false, stdio = true, caps = { elicitation: { url: {} } }, answer = () => ({ action: 'cancel' }) } = {}) {
  const before = process.env.LEEWAY_ELICIT;
  if (preview) process.env.LEEWAY_ELICIT = 'preview'; else delete process.env.LEEWAY_ELICIT;
  const server = createServer(stdio ? { elicit: true, log: (m) => serverLogs.push(m) } : {});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const sent = [];
  const send = a.send.bind(a);
  a.send = (m, o) => { sent.push(m); return send(m, o); };
  const client = new Client({ name: 'leeway-elicit-test', version: '0.0.1' }, { capabilities: caps });
  const got = [];
  if (caps.elicitation) client.setRequestHandler(ElicitRequestSchema, async (req) => { got.push(req.params); return answer(req.params); });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, server, sent, got, restore: () => { if (before === undefined) delete process.env.LEEWAY_ELICIT; else process.env.LEEWAY_ELICIT = before; } };
}
const elicitationsIn = (sent) => sent.filter((m) => m?.method === 'elicitation/create');
let n = 0;
const R = () => `0x${(0x1000 + ++n).toString(16).padStart(40, '3')}`;
const park = async (c, to = R()) => {
  const r = await c.client.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to, value: '0.01' } });
  return { r, out: JSON.parse(textOf(r)), to };
};
// the result with what differs from call to call taken out: the approval id, its expiry and the recipient
const normalize = (out) => JSON.parse(JSON.stringify(out).replaceAll(out.approval_id, 'ID').replace(/"expires_at":"[^"]+"/, '"expires_at":"T"').replaceAll(String(out.simulation?.to ?? 'none'), 'TO'));
const payloadOf = (url) => JSON.parse(Buffer.from(new URL(url).searchParams.get('t').split('.')[0], 'base64url').toString('utf8'));

/* ================= the setting ================= */
check('LEEWAY_ELICIT is off unless set to preview', !elicit.elicitSetting({}).on && !elicit.elicitSetting({ LEEWAY_ELICIT: 'off' }).on && elicit.elicitSetting({ LEEWAY_ELICIT: 'preview' }).on);
check('"on" is not accepted (preview only) and an invalid value is a configuration error that reads as off', !elicit.elicitSetting({ LEEWAY_ELICIT: 'on' }).on && /LEEWAY_ELICIT="on" is invalid/.test(elicit.elicitSetting({ LEEWAY_ELICIT: 'on' }).error));
check('LEEWAY_ELICIT is a known, environment-only setting', KNOWN_KEYS.has('LEEWAY_ELICIT') && Boolean(ENV_ONLY.LEEWAY_ELICIT));
{
  const e = {}; mergeConfig(e, { LEEWAY_ELICIT: 'preview' });
  check('config.env cannot turn the preview on', e.LEEWAY_ELICIT === undefined);
}

/* ================= preview off: nothing changes ================= */
const offList = await (await connect()).client.listTools();
let offOut;
{
  const c = await connect({ preview: false, answer: () => ({ action: 'accept' }) });
  const { r, out } = await park(c);
  offOut = out;
  await sleep(50);
  check('preview off: a parked send_transaction sends no elicitation, even to a client that declares URL mode', out.status === 'pending_approval' && elicitationsIn(c.sent).length === 0 && c.got.length === 0);
  check('preview off: the parked result has no _meta and no link', r._meta === undefined && !/decide\?t=/.test(textOf(r)));
  check('preview off: tools/list is identical with and without the stdio elicit option', same(offList, await c.client.listTools()));
  c.restore();
}

/* ================= preview on, but no owner key: nothing is sent ================= */
{
  const c = await connect({ preview: true });
  const { out } = await park(c);
  await sleep(50);
  check('no owner key: decision links are on, yet nothing is sent (the page would approve with a code the agent can read)', decisions.decisionLinksEnabled() && out.status === 'pending_approval' && elicitationsIn(c.sent).length === 0 && /no owner key/.test(decisions.elicitationLinkProblem()));
  check('no owner key: tools/list is identical to the preview off', same(offList, await c.client.listTools()));
  // a chat-client token minted anyway (e.g. before the owner key was removed) never falls back to the typed code
  const rec = getApprovalRecord(out.approval_id);
  const t = decisions.mintToken(rec, 'approve', Date.now(), { channel: decisions.ELICIT_CHANNEL });
  const ds = await decisions.startDecisionServer({ port: 0 });
  const base = `http://127.0.0.1:${ds.address().port}`;
  const g = await realFetch(`${base}/decide?t=${t}`);
  const html = await g.text();
  const cookie = (g.headers.get('set-cookie') || '').split(';')[0], csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
  const p = await realFetch(`${base}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://127.0.0.1:3334', Cookie: cookie }, body: new URLSearchParams({ t, csrf, code: 'AAAA' }).toString() });
  check('no owner key: a chat-client link page shows no code and no submit button; a POST with a code approves nothing', g.status === 200 && !/class="code"/.test(html) && !/type="submit"/.test(html) && [403].includes(p.status) && getApproval(out.approval_id).status === 'pending');
  ds.close();
  c.restore();
}

/* ================= owner key on, decision endpoint up ================= */
owner.initOwnerKey(PASS);
const dsrv = await decisions.startDecisionServer({ port: 0 });
const D = `http://127.0.0.1:${dsrv.address().port}`;
process.env.LEEWAY_DECISION_BASE_URL = D;
check('owner key on, a loopback base URL: a chat-client link can be minted', owner.ownerKeyConfigured() && decisions.elicitationLinkProblem() === null);
// the baseline for "unchanged": the same setup (owner key, decision links) with the preview off
let offKeyed;
{
  const c = await connect({ preview: false });
  offKeyed = (await park(c)).out;
  await sleep(50);
  check('owner key on, preview off: nothing is sent', elicitationsIn(c.sent).length === 0);
  c.restore();
}

/* ---- unsupported clients and HTTP mode get nothing ---- */
for (const [label, caps] of [['no elicitation capability', {}], ['form only (elicitation: {})', { elicitation: {} }], ['form only (elicitation: {form: {}})', { elicitation: { form: {} } }]]) {
  const c = await connect({ preview: true, caps });
  const { out } = await park(c);
  await sleep(50);
  check(`unsupported client (${label}): nothing is sent and the result is the same`, elicitationsIn(c.sent).length === 0 && same(normalize(out), normalize(offKeyed)));
  c.restore();
}
{
  const c = await connect({ preview: true, stdio: false });
  const { out } = await park(c);
  await sleep(50);
  check('HTTP mode (no stdio elicit option): nothing is sent, even to a URL-capable client', out.status === 'pending_approval' && elicitationsIn(c.sent).length === 0);
  c.restore();
}

/* ---- preview on: one elicitation, to the owner's decision link ---- */
let parked, params, rec, link;
{
  elicit._resetElicitState();
  const c = await connect({ preview: true, answer: () => ({ action: 'accept' }) });
  const { r, out, to } = await park(c);
  parked = out;
  await until(() => c.got.length > 0);
  const reqs = elicitationsIn(c.sent);
  params = reqs[0]?.params;
  rec = getApprovalRecord(out.approval_id);
  check('preview on: a parked spend sends exactly one elicitation/create in URL mode', reqs.length === 1 && params?.mode === 'url' && typeof params.url === 'string' && /^[0-9a-f-]{36}$/.test(params.elicitationId) && c.got.length === 1);
  const iReq = c.sent.findIndex((m) => m?.method === 'elicitation/create');
  const iRes = c.sent.findIndex((m) => m?.result?.content?.[0]?.text?.includes(out.approval_id));
  check('the prompt goes out inside the tool call, just before the tool result', iReq >= 0 && iRes > iReq);
  const u = new URL(params.url);
  const pl = payloadOf(params.url);
  check('the URL is the owner\'s decision link: the configured base URL, /decide, one token', u.origin === new URL(D).origin && u.pathname === '/decide' && [...u.searchParams.keys()].join() === 't');
  check('the token is an approve token bound to this request, its parameters and its agent, marked as a chat-client link', pl.v === 2 && pl.d === 'approve' && pl.ch === 'elicit' && pl.id === out.approval_id && pl.h === rec.paramsHash && pl.a === (rec.agentId ?? null) && pl.exp <= Date.parse(rec.expiresAt));
  check('the token passes the existing decision-link check', decisions.checkToken(u.searchParams.get('t')).ok === true);
  check('the message is fixed text: the request id and the decision host, no request summary', params.message.includes(out.approval_id) && params.message.includes(u.host) && !params.message.includes(rec.summary) && /approves nothing/.test(params.message) && /never asks for a passphrase/.test(params.message));
  check('the tool result is exactly the preview-off result (same keys and text), with no _meta and no link', same(normalize(out), normalize(offKeyed)) && r._meta === undefined && !textOf(r).includes('/decide'));
  const blob = JSON.stringify(reqs);
  const denyLink = decisions.decisionLinks(out.approval_id).deny;
  check('no secret in the elicitation: no link secret, MAC key, passphrase, agent or admin token, deny link or code', ![SECRET_HEX, PASS, AGENT_TOKEN, ADMIN_TOKEN, new URL(denyLink).searchParams.get('t').split('.')[0]].some((x) => blob.includes(x)) && !/"d":"deny"/.test(Buffer.from(blob).toString()) && !/code/i.test(Object.keys(params).join()) && same(Object.keys(params).sort(), ['elicitationId', 'message', 'mode', 'url']));
  link = params.url;
  await until(() => serverLogs.some((l) => l.includes(out.approval_id)));
  check('the client ACCEPTED: the request is still pending, nothing approved', getApproval(out.approval_id).status === 'pending' && serverLogs.some((l) => l.includes(`${out.approval_id}: accept`)));
  const retry = JSON.parse(textOf(await c.client.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to, value: '0.01', approval_id: out.approval_id } })));
  await sleep(50);
  check('a retry with the approval id after "accept" sends nothing and does not send a second prompt', retry.status !== 'sent' && !retry.tx_hash && getApproval(out.approval_id).status === 'pending' && elicitationsIn(c.sent).length === 1, retry.status);
  c.restore();
}

/* ---- decline, cancel, error and silence change nothing ---- */
for (const [label, answer] of [['decline', () => ({ action: 'decline' })], ['cancel', () => ({ action: 'cancel' })], ['an error', () => { throw new Error('client broke'); }], ['a malformed answer', () => ({ action: 'approve' })]]) {
  elicit._resetElicitState();
  const c = await connect({ preview: true, answer });
  const { out } = await park(c);
  await until(() => serverLogs.some((l) => l.includes(out.approval_id)));
  check(`the client answered ${label}: the request stays pending and the result is unchanged`, elicitationsIn(c.sent).length === 1 && getApproval(out.approval_id).status === 'pending' && same(normalize(out), normalize(offKeyed)));
  c.restore();
}
{
  elicit._resetElicitState();
  const c = await connect({ preview: true, answer: () => new Promise(() => {}) }); // never answers
  const t0 = Date.now();
  const { out } = await park(c);
  check('a client that never answers does not hold up the tool result, and nothing is decided', Date.now() - t0 < 5000 && out.status === 'pending_approval' && getApproval(out.approval_id).status === 'pending');
  c.restore();
}

/* ---- the page behind the URL: owner passphrase only ---- */
const openLink = async (u) => {
  const r = await realFetch(u, { redirect: 'manual' });
  const html = await r.text();
  return { r, html, cookie: (r.headers.get('set-cookie') || '').split(';')[0], csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '' };
};
const post = (u, page, extra) => realFetch(`${new URL(u).origin}/decide`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: new URL(u).origin, Cookie: page.cookie }, body: new URLSearchParams({ t: new URL(u).searchParams.get('t'), csrf: page.csrf, ...extra }).toString() });
{
  const g = await openLink(link);
  check('the page asks for the owner passphrase, shows no code and says the prompt approved nothing', g.r.status === 200 && /type="password" name="passphrase"/.test(g.html) && !/class="code"/.test(g.html) && /Opened from your chat client/.test(g.html) && /approved nothing/.test(g.html));
  const getAgain = await openLink(link);
  check('opening the URL (GET, repeated, as a client or prefetcher would) decides nothing', getAgain.r.status === 200 && getApproval(parked.approval_id).status === 'pending');
  const noPass = await post(link, g, {});
  const codeOnly = await post(link, g, { code: 'ABCD' });
  check('the URL alone, or with a code, does not approve', noPass.status === 403 && codeOnly.status === 403 && getApproval(parked.approval_id).status === 'pending');
  const noCsrf = await realFetch(`${D}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: D }, body: new URLSearchParams({ t: new URL(link).searchParams.get('t'), passphrase: PASS }).toString() });
  check('the passphrase without the page\'s CSRF pair approves nothing (same checks as every link)', noCsrf.status === 403 && getApproval(parked.approval_id).status === 'pending');
  // next/1.3.0 merge of passkey approvals: a chat-client link approves only with the owner passphrase, never a passkey
  process.env.LEEWAY_PASSKEY = 'preview';
  const pkTry = await post(link, g, { pk_nonce: 'A'.repeat(24), pk_id: 'AA', pk_ad: 'AA', pk_cdj: 'AA', pk_sig: 'AA' });
  const pkHtml = await pkTry.text();
  const pkPage = await openLink(link);
  delete process.env.LEEWAY_PASSKEY;
  check('passkey preview on: a chat-client page offers no passkey, and a passkey assertion on its token is refused', pkTry.status === 403 && /approves only with your owner passphrase/.test(pkHtml) && pkPage.r.status === 200 && !/id="pkbtn"|pk_nonce/.test(pkPage.html) && getApproval(parked.approval_id).status === 'pending');
  const okr = await post(link, g, { passphrase: PASS });
  const stored = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.find((x) => x.id === parked.approval_id);
  check('the owner passphrase on the page approves, signed with the owner key, through the existing decide()', okr.status === 200 && getApproval(parked.approval_id).status === 'approved' && stored.proof?.via === 'owner' && stored.decidedBy === 'decision-link');
  // replay: the same URL again, a fresh page, and after approvals.json is put back to pending
  const again = await openLink(link);
  const replay = await post(link, g, { passphrase: PASS });
  check('replay: the URL is refused after the decision (GET and POST)', again.r.status === 409 && replay.status === 409);
  const db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
  Object.assign(db.items.find((x) => x.id === parked.approval_id), { status: 'pending', decidedBy: null, decidedAt: null, proof: null });
  fs.writeFileSync(approvalsFile, JSON.stringify(db));
  const rolled = await openLink(link);
  // the ledger's approval is put back (approvals.js reconcile, round 3): the request reads approved, and the URL decides nothing
  check('replay after approvals.json is rolled back to pending: the ledger decision stands and the URL is refused', rolled.r.status === 409 && /already/.test(rolled.html) && getApproval(parked.approval_id).status === 'approved', `${rolled.r.status} ${getApproval(parked.approval_id).status}`);
}

/* ---- red team AI-1: the chat-client page shows no more than the agent reads (S42 look-alike text) ---- */
{
  elicit._resetElicitState();
  const c = await connect({ preview: true });
  const r = await c.client.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to: LOOKALIKE, value: '0.0001' } });
  const out = JSON.parse(textOf(r));
  await until(() => elicitationsIn(c.sent).length === 1);
  const stored = getApprovalRecord(out.approval_id);
  check('AI-1 setup: a look-alike of a configured counterparty parks, the stored owner reason names the known address in full and its source, the agent result does not', out.status === 'pending_approval' && (stored.reasons || []).some((x) => x.includes(KNOWN) && x.includes('from your allowlist or counterparty budgets')) && !textOf(r).includes(KNOWN), (stored.reasons || []).join(' | ').slice(0, 160));
  const chatPage = await openLink(elicitationsIn(c.sent)[0].params.url);
  check('AI-1: the chat-client page shows neither the full known address nor its source', chatPage.r.status === 200 && !chatPage.html.includes(KNOWN) && !chatPage.html.includes(KNOWN.slice(2)) && !/from your allowlist or counterparty budgets|you paid before/.test(chatPage.html));
  check('AI-1: it shows the shortened, agent-facing look-alike reason and tells the owner where to compare the full addresses', /looks like a counterparty known to the owner/.test(chatPage.html) && /Look-alike address\./.test(chatPage.html) && /leeway-mcp approvals/.test(chatPage.html));
  const ownerPage = await openLink(decisions.decisionLinks(out.approval_id).approve);
  check('AI-1: the owner\'s own Slack/email link for the same request still shows the full known address and its source', ownerPage.r.status === 200 && ownerPage.html.includes(KNOWN) && /from your allowlist or counterparty budgets/.test(ownerPage.html) && !/Look-alike address\./.test(ownerPage.html));
  c.restore();
}

/* ---- expiry and forged markers ---- */
{
  elicit._resetElicitState();
  const c = await connect({ preview: true });
  const { out } = await park(c);
  const r = getApprovalRecord(out.approval_id);
  const old = decisions.mintToken(r, 'approve', Date.now() - 16 * 60_000, { channel: 'elicit' });
  check('expiry: a chat-client link past its lifetime is refused (410)', decisions.checkToken(old).code === 410);
  let threw = false;
  try { decisions.mintToken(r, 'deny', Date.now(), { channel: 'elicit' }); } catch { threw = true; }
  check('there is no chat-client deny link (minting one throws)', threw);
  const k = crypto.createHmac('sha256', Buffer.from(SECRET_HEX, 'hex')).update('leeway-decision-link-v2').digest();
  const signed = (p) => { const body = Buffer.from(JSON.stringify(p)).toString('base64url'); return `${body}.${crypto.createHmac('sha256', k).update(body).digest('base64url')}`; };
  const good = payloadOf(`${D}/decide?t=${decisions.mintToken(r, 'approve', Date.now(), { channel: 'elicit' })}`);
  check('a validly signed token with ch on a deny, or an unknown ch, is malformed (400)', decisions.checkToken(signed({ ...good, d: 'deny' })).code === 400 && decisions.checkToken(signed({ ...good, ch: 'telegram' })).code === 400);
  const t = decisions.mintToken(r, 'approve', Date.now(), { channel: 'elicit' });
  const [body, mac] = t.split('.');
  const stripped = Buffer.from(JSON.stringify((({ ch, ...rest }) => rest)(JSON.parse(Buffer.from(body, 'base64url'))))).toString('base64url');
  check('removing the chat-client marker breaks the signature (it cannot become a code-approvable link)', decisions.checkToken(`${stripped}.${mac}`).code === 403);
  check('owner-only links are unchanged: the Slack/email approve token carries no ch', payloadOf(decisions.decisionLinks(out.approval_id).approve).ch === undefined);
  c.restore();
}

/* ---- guesses through a chat-client link use their own budget ---- */
{
  elicit._resetElicitState();
  const c = await connect({ preview: true });
  const { out } = await park(c);
  await until(() => elicitationsIn(c.sent).length === 1);
  const chatLink = elicitationsIn(c.sent)[0].params.url;
  const g = await openLink(chatLink);
  for (let i = 0; i < 5; i++) await post(chatLink, g, { passphrase: `wrong guess number ${i}` });
  const locked = await post(chatLink, g, { passphrase: PASS });
  check('5 wrong passphrases lock the chat-client link for that request', locked.status === 429 && getApproval(out.approval_id).status === 'pending');
  const ledger = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8');
  check('each wrong one is written to the ledger as link_auth_failed, marked as a chat-client link', (ledger.match(/"by":"passphrase:chat-link"/g) || []).length >= 5);
  const owners = decisions.decisionLinks(out.approval_id).approve;
  const og = await openLink(owners);
  const ownerOk = await post(owners, og, { passphrase: PASS });
  check('the owner\'s own link for the same request still approves (separate budget)', /type="password"/.test(og.html) && ownerOk.status === 200 && getApproval(out.approval_id).status === 'approved');
  c.restore();
}

/* ---- red team AI-3 re-check (1.4): the chat-client guesses above trip an owner-opted radar pause, which fails safe ---- */
{
  const P = await import('../src/policy.js');
  const radar = await import('../src/radar.js');
  P._clearRadarPause();
  check('AI-3: before, a micro-payment is allowed', P.evaluate({ valueUsd: 0.5, merchant: 'api.example.com' }).decision === 'allow');
  const c = await connect({ preview: true });
  const { out } = await park(c);
  // the owner listed link_guessing in LEEWAY_RADAR_PAUSE_ON; the 5 wrong passphrases the URL holder posted above are in the ledger
  const cfg = radar.loadRadarConfig({ LEEWAY_RADAR_PAUSE_ON: 'link_guessing', LEEWAY_RADAR_PAUSE_MIN: '30' }).cfg;
  const told = [];
  const res = await radar.check({ cfg, send: async (m) => { told.push(m); return ['test']; } });
  const alert = res.fresh.find((a) => a.rule === 'link_guessing');
  const bySeq = new Map(P.ledgerSnapshot().entries.map((e) => [e.seq, e]));
  const evidence = (alert?.seqs ?? []).map((s) => bySeq.get(s));
  check('AI-3: the chat-client failures alone fire link_guessing (every piece of evidence is a chat-client link_auth_failed)', evidence.length >= 5 && evidence.every((e) => e?.kind === 'link_auth_failed' && e.by === 'passphrase:chat-link'), JSON.stringify(evidence.map((e) => e?.by)));
  const pz = P.radarPause();
  check('AI-3: ...and start the owner-opted pause', pz?.rules.includes('link_guessing') && Date.parse(pz.until) - Date.now() > 29 * 60_000, JSON.stringify(pz));
  check('AI-3: the owner is told, and told that it paused', told.some((m) => /Paused: every action needs your approval/.test(m.html)));
  const parked = P.evaluate({ valueUsd: 0.5, merchant: 'api.example.com' });
  check('AI-3: fails safe: what was allowed now needs the owner (more prompts, never an approval)', parked.decision === 'needs_approval' && /spend radar pause: rule link_guessing/.test(parked.reasons[0]), parked.reasons.join('; '));
  check('AI-3: tighten-only: a deny stays a deny', P.evaluate({ valueUsd: 900, merchant: 'api.example.com' }).decision === 'deny');
  check('AI-3: the request parked through the prompt is still pending', getApproval(out.approval_id).status === 'pending');
  const owners = decisions.decisionLinks(out.approval_id).approve;
  const og = await openLink(owners);
  const ownerOk = await post(owners, og, { passphrase: PASS });
  check('AI-3: during the pause the owner\'s own link still approves', ownerOk.status === 200 && getApproval(out.approval_id).status === 'approved', String(ownerOk.status));
  check('AI-3: the pause ends after LEEWAY_RADAR_PAUSE_MIN', P.evaluate({ valueUsd: 0.5, merchant: 'api.example.com', now: Date.now() + 31 * 60_000 }).decision === 'allow');
  const { tools } = await c.client.listTools();
  check('AI-3: no MCP tool lifts or edits a radar pause (only the owner\'s settings and time do)', !tools.some((t) => /pause/i.test(t.name)), tools.filter((t) => /pause/i.test(t.name)).map((t) => t.name).join(', '));
  P._clearRadarPause();
  c.restore();
}

/* ---- conditions that send nothing ---- */
{
  elicit._resetElicitState();
  process.env.LEEWAY_QUORUM = '1';
  const c = await connect({ preview: true });
  const { out } = await park(c);
  await sleep(50);
  check('team mode: nothing is sent (a link can only deny; approvers vote with their own keys)', out.status === 'pending_approval' && elicitationsIn(c.sent).length === 0 && /team/.test(decisions.elicitationLinkProblem()));
  const early = `${D}/decide?t=${decisions.mintToken(getApprovalRecord(out.approval_id), 'approve', Date.now(), { channel: 'elicit' })}`;
  const tg = await openLink(early);
  const tp = await post(early, tg, { passphrase: PASS });
  check('team mode: a chat-client link minted earlier shows no approve button and its passphrase POST is refused', tg.r.status === 200 && !/type="submit"/.test(tg.html) && tp.status === 403 && getApproval(out.approval_id).status === 'pending');
  delete process.env.LEEWAY_QUORUM;
  c.restore();
}
{
  elicit._resetElicitState();
  process.env.LEEWAY_DECISION_BASE_URL = 'http://leeway.example.com';
  const c = await connect({ preview: true });
  await park(c);
  await sleep(50);
  check('a plain-http base URL on another host: nothing is sent (the page would refuse the passphrase)', elicitationsIn(c.sent).length === 0);
  process.env.LEEWAY_DECISION_BASE_URL = D;
  c.restore();
}
{
  elicit._resetElicitState();
  const keep = process.env.LEEWAY_DECISION_BASE_URL;
  delete process.env.LEEWAY_DECISION_BASE_URL;
  const c = await connect({ preview: true });
  await park(c);
  await sleep(50);
  check('decision links off: nothing is sent', elicitationsIn(c.sent).length === 0);
  process.env.LEEWAY_DECISION_BASE_URL = keep;
  c.restore();
}

{
  // another process on the base port, without the decision secret: the same gate as the MCP Apps card (decisions.js
  // decisionPageProblem) sends nothing to it
  elicit._resetElicitState();
  const http = await import('node:http');
  const seen = [];
  const sq = await new Promise((ok) => { const s = http.createServer((req, res) => { seen.push(req.url); res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('ok'); }); s.listen(0, '127.0.0.1', () => ok(s)); });
  process.env.LEEWAY_DECISION_BASE_URL = `http://127.0.0.1:${sq.address().port}`;
  const c = await connect({ preview: true });
  const { out } = await park(c);
  await sleep(50);
  const why = await decisions.checkDecisionPage();
  check('a squatter on the loopback base port (it cannot answer the challenge): no elicitation is sent and it never receives a token', out.status === 'pending_approval' && elicitationsIn(c.sent).length === 0 && /proved it is this Leeway's decision server/.test(String(why)) && seen.some((u) => u.startsWith('/attest?n=')) && seen.every((u) => !/[?&]t=|decide/.test(u)), String(why));
  process.env.LEEWAY_DECISION_BASE_URL = D;
  c.restore();
  sq.close();
}

/* ---- rate limits ---- */
{
  elicit._resetElicitState();
  const c = await connect({ preview: true });
  for (let i = 0; i < elicit.ELICIT_MAX_PER_WINDOW + 2; i++) await park(c);
  await sleep(100);
  check(`at most ${elicit.ELICIT_MAX_PER_WINDOW} prompts in ${elicit.ELICIT_WINDOW_MS / 60_000} minutes, however many requests park`, elicitationsIn(c.sent).length === elicit.ELICIT_MAX_PER_WINDOW);
  c.restore();
}

/* ---- unit edges ---- */
{
  const fake = { getClientCapabilities: () => ({ elicitation: { url: {} } }), elicitInput: () => { throw new Error('must not be called'); } };
  process.env.LEEWAY_ELICIT = 'preview';
  check('maybeElicit ignores errors, non-JSON text and results that did not park', elicit.maybeElicit(fake, { isError: true, content: [{ type: 'text', text: '{"status":"pending_approval","approval_id":"ABCDEF0123456789"}' }] }).sent === false
    && elicit.maybeElicit(fake, { content: [{ type: 'text', text: 'plain' }] }).sent === false
    && elicit.maybeElicit(fake, { content: [{ type: 'text', text: '{"status":"sent"}' }] }).sent === false
    && elicit.maybeElicit(fake, { content: [{ type: 'text', text: '{"status":"pending_approval","approval_id":"../../x"}' }] }).sent === false);
  check('maybeElicit for an unknown approval id sends nothing', elicit.maybeElicit(fake, { content: [{ type: 'text', text: '{"status":"pending_approval","approval_id":"ABCDEF0123456789"}' }] }).sent === false);
  check('clientSupportsUrlElicitation: only an object under elicitation.url counts', elicit.clientSupportsUrlElicitation({ elicitation: { url: {} } }) && !elicit.clientSupportsUrlElicitation({ elicitation: { url: true } }) && !elicit.clientSupportsUrlElicitation({ elicitation: {} }) && !elicit.clientSupportsUrlElicitation(undefined));
  delete process.env.LEEWAY_ELICIT;
  check('with the preview off maybeElicit does nothing at all', elicit.maybeElicit(fake, { content: [{ type: 'text', text: '{"status":"pending_approval","approval_id":"ABCDEF0123456789"}' }] }).reason === 'off');
}

/* ---- end to end over real stdio: the spawned server (index.js) sends the prompt ---- */
{
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const got = [];
  const client = new Client({ name: 'leeway-elicit-stdio', version: '0.0.1' }, { capabilities: { elicitation: { url: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => { got.push(req.params); return { action: 'accept' }; });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href, path.join(HERE, '..', 'src', 'index.js')], stderr: 'ignore',
    env: { ...process.env, LEEWAY_ELICIT: 'preview', LEEWAY_DECISION_BASE_URL: D },
  }));
  const r = await client.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to: R(), value: '0.01' } });
  const out = JSON.parse(textOf(r));
  await until(() => got.length > 0, 8000);
  const t = got[0] && new URL(got[0].url).searchParams.get('t');
  check('stdio end to end: a parked spend over real stdio sends one URL elicitation for that request', out.status === 'pending_approval' && got.length === 1 && got[0].mode === 'url' && payloadOf(got[0].url).id === out.approval_id && payloadOf(got[0].url).ch === 'elicit', `${out.status} ${got.length}`);
  check('stdio end to end: the URL validates against the shared store, and the client\'s accept left the request pending', decisions.checkToken(t).ok && getApproval(out.approval_id).status === 'pending');
  await client.close();
}

/* ---- next/1.3.0: every card tool that parks a spend can start a prompt (x402_mcp_pay, paid MCP preview) ---- */
{
  const { CARD_TOOLS, READ_BACK } = await import('../src/card.js');
  const parking = CARD_TOOLS.filter((t) => !(t in READ_BACK) && t !== 'propose_intent');
  check('ELICIT_TOOLS covers every card tool that parks a spend (x402_mcp_pay included)', parking.every((t) => elicit.ELICIT_TOOLS.includes(t)) && elicit.ELICIT_TOOLS.includes('x402_mcp_pay'), parking.filter((t) => !elicit.ELICIT_TOOLS.includes(t)).join(','));
}

/* ---- red team AI-2 (1.4): a restart of the process that serves /decide resets no guess budget ---- */
{
  elicit._resetElicitState();
  const c = await connect({ preview: true });
  const { out } = await park(c);
  await until(() => elicitationsIn(c.sent).length === 1);
  const chatLink = elicitationsIn(c.sent)[0].params.url;
  const g = await openLink(chatLink);
  for (let i = 0; i < 5; i++) await post(chatLink, g, { passphrase: `ai2 wrong guess ${i}` });
  decisions._forgetGuessBudgets(); // what a restart does to this process's memory
  const g2 = await openLink(chatLink);
  const after = await post(chatLink, g2, { passphrase: PASS });
  check('AI-2: after a restart, the 5 wrong passphrases in the ledger still lock the chat-client link for that request', after.status === 429 && getApproval(out.approval_id).status === 'pending', String(after.status));
  // 10 or more chat-client failures in the last hour (this request and the earlier one): the chat-client budget stays locked
  const other = await park(c);
  await until(() => elicitationsIn(c.sent).length === 2);
  const link2 = elicitationsIn(c.sent)[1].params.url;
  decisions._forgetGuessBudgets();
  const g3 = await openLink(link2);
  const locked = await post(link2, g3, { passphrase: PASS });
  check('AI-2: after a restart, 10 chat-client failures in the ledger in the last hour lock chat-client approvals for every request', locked.status === 429 && getApproval(other.out.approval_id).status === 'pending', String(locked.status));
  const owners = decisions.decisionLinks(other.out.approval_id).approve;
  const og = await openLink(owners);
  const ownerOk = await post(owners, og, { passphrase: PASS });
  check('AI-2: the owner\'s own link still approves (the chat-client failures never lock it)', ownerOk.status === 200 && getApproval(other.out.approval_id).status === 'approved');
  c.restore();
}

/* ---- red team AR-2 (1.4): one appended line cannot lock the owner's links for long, chat-client overflow stays chat ---- */
{
  const P = await import('../src/policy.js');
  const log = process.env.LEEWAY_LEDGER_LOG;
  // an agent with a shell appends one correctly chained link_auth_failed line, dated in 2099, weighing 1e9, on the owner's budget
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  const last = JSON.parse(lines.at(-1));
  const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
  const forged = { seq: last.seq + 1, at: '2099-01-01T00:00:00.000Z', day: '2099-01-01', kind: 'link_auth_failed', approval: 'DEADBEEF', by: 'passphrase', dropped: 1e9, prev: last.hash };
  forged.hash = crypto.createHash('sha256').update(canon(forged)).digest('hex');
  fs.appendFileSync(log, JSON.stringify(forged) + '\n');
  const future = P.ledgerLinkFails({ since: 0, chat: false }).filter((f) => f.approval === 'DEADBEEF');
  check('AR-2: a link_auth_failed entry dated in the future is not counted at all', future.length === 0, JSON.stringify(future));
  const t0 = Date.now();
  const big = { seq: forged.seq + 1, at: new Date(t0).toISOString(), day: new Date(t0).toISOString().slice(0, 10), kind: 'link_auth_failed', approval: 'DEADBEE1', by: 'passphrase', dropped: 1e9, prev: forged.hash };
  big.hash = crypto.createHash('sha256').update(canon(big)).digest('hex');
  fs.appendFileSync(log, JSON.stringify(big) + '\n');
  const capped = P.ledgerLinkFails({ since: t0 - 1000, chat: false }).filter((f) => f.approval === 'DEADBEE1');
  check('AR-2: one entry weighs at most the per-hour cap (dropped is capped)', capped.length === 1 && capped[0].n === P.EVENT_MAX_PER_HOUR + 1, JSON.stringify(capped));
  // 620 chat-client failures in one burst: the overflow is written as a chat-client aggregate, never on the owner's budget
  const t1 = Date.now() + 1;
  const ownBefore = P.ledgerLinkFails({ since: t1 - 1, chat: false }).reduce((a, f) => a + f.n, 0);
  for (let i = 0; i < 620; i++) P.recordEvent('link_auth_failed', { approval: 'ABCDEF01', by: 'passphrase:chat-link' }, t1 + i);
  P.flushDroppedEvents(t1 + 1000);
  const chat = P.ledgerLinkFails({ since: t1 - 1, chat: true }).reduce((a, f) => a + f.n, 0);
  const own = P.ledgerLinkFails({ since: t1 - 1, chat: false }).reduce((a, f) => a + f.n, 0);
  check('AR-2: chat-client overflow (aggregate entries) is counted on the chat-client budget only', chat === 620 && own === ownBefore, `chat=${chat} owner=${own - ownBefore}`);
  const agg = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.kind === 'link_auth_failed' && e.aggregate);
  check('AR-2: every link_auth_failed entry, aggregates included, names its budget', agg.length > 0 && agg.every((e) => e.budget === 'chat'), JSON.stringify(agg.map((e) => e.budget)));
  check('AR-2: the ledger still verifies', P.verifyLedgerFull().ok);
}

/* ---- doctor names the preview (open question 8, 1.4) ---- */
{
  const { doctor } = await import('../src/console.js');
  const lines = [];
  await doctor({ env: { ...process.env, LEEWAY_ELICIT: 'preview', LEEWAY_DECISION_BASE_URL: D }, out: (s) => lines.push(String(s)) });
  const row = lines.join('\n').split('\n').find((l) => /chat-client approvals \(preview\)/.test(l)) ?? '';
  check('doctor shows a row for chat-client approvals when the preview is on', /accepting the prompt approves nothing/.test(row) || /no prompt will be sent/.test(row), row.trim());
  const off = [];
  await doctor({ env: { ...process.env, LEEWAY_ELICIT: '' }, out: (s) => off.push(String(s)) });
  check('doctor shows no such row while the preview is off', !off.join('\n').includes('chat-client approvals'));
}

/* ---- logs ---- */
{
  const tokens = [link, ...serverLogs].filter((x) => /decide\?t=/.test(x)).map((u) => new URL(u).searchParams.get('t').split('.')[1]);
  const leaks = [SECRET_HEX, PASS, ...tokens].filter((x) => [...logged, ...serverLogs].some((l) => l.includes(x)));
  check('no link token, secret or passphrase was logged, and the server log never carries the URL', leaks.length === 0 && !serverLogs.some((l) => /decide\?t=|https?:\/\//.test(l)));
}

dsrv.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
