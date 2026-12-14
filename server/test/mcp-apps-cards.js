// MCP Apps approval card with a decision-page button (preview since 1.5.0, LEEWAY_MCP_APPS=preview; src/card.js,
// docs/design/mcp-apps-cards.md). Offline: test/fixtures/chain-stub.mjs answers RPC and APIs in-process and refuses
// every broadcast; the MCP client is the official SDK client over an in-memory transport; the decision endpoint is the
// real one (decisions.js) on a loopback port.
// Covers: the setting (off by default, `preview` implies the card, env-only, invalid values); with it off or `on`, no
// link anywhere; with `preview`, a pending approval's card data carries one chat-client approve link to the owner's own
// decision page, and only when an owner key file, decision links, an https or loopback base URL and no team setting are
// there; the card data matches the parked request (amount, recipient or merchant, chain, reasons, expiry); no secret in
// any result or in the resource; the ui:// resource is static with a strict hash-pinned CSP; the /decide page headers;
// no tool approves, and a model that calls every tool (with the request id, the link and even the passphrase as
// arguments) approves nothing; the model holding the link approves nothing (GET, no passphrase, a code, a wrong
// passphrase, no CSRF pair, another origin); the owner's passphrase on that page approves, signed with the owner key;
// the card in a fake DOM opens only a valid decision-page URL, only after a click, through ui/open-link; attacker text
// in the merchant, summary and reasons is escaped in the card and on the page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mcpapps-cards-'));
process.chdir(dir); // a tool that writes a file gets the scratch directory, never the checkout
const secretFile = path.join(dir, 'decision-link.key');
const SECRET_HEX = crypto.randomBytes(32).toString('hex');
fs.writeFileSync(secretFile, `${SECRET_HEX}\n`, { mode: 0o600 });
const AGENT_TOKEN = 'agent-token-must-never-appear-0123456789';
const ADMIN_TOKEN = 'admin-token-must-never-appear-9876543210';
const PASS = 'correct horse battery staple 42';
let BASE = 'http://127.0.0.1:3334'; // until the decision listener below is up: then its own address
for (const k of Object.keys(process.env)) if (/^LEEWAY_/.test(k)) delete process.env[k];
for (const k of ['WSL_DISTRO_NAME', 'SSH_CONNECTION', 'REMOTE_CONTAINERS', 'CODESPACES', 'KUBERNETES_SERVICE_HOST', 'container', 'GITPOD_WORKSPACE_ID']) delete process.env[k]; // a remote session turns loopback chat links off
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_DECISION_SECRET_FILE: secretFile, LEEWAY_DECISION_BASE_URL: BASE, LEEWAY_PROFILE: 'full', LEEWAY_DECISION_LINK_TTL_MIN: '15',
  LEEWAY_HTTP_TOKEN: AGENT_TOKEN, LEEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const realFetch = globalThis.fetch; // the decision endpoint is on loopback; the stub blocks every other request
await import('./fixtures/chain-stub.mjs');
const { CARD_URI, CARD_META_KEY, CARD_CSP, CARD_RESOURCE_UI, DECIDE_PAGE_RE, cardHtml, cardParts, decidePageFor, mcpAppsSetting } = await import('../src/card.js');
const { createServer } = await import('../src/tools.js');
const { createApproval, getApproval, getApprovalRecord, approvalsFile } = await import('../src/approvals.js');
const decisions = await import('../src/decisions.js');
const owner = await import('../src/owner.js');
const { approvalDecidedInLedger } = await import('../src/policy.js');
const { ENV_ONLY, KNOWN_KEYS, mergeConfig } = await import('../src/configfile.js');

const textOf = (r) => r.content?.[0]?.text ?? '';
const cardOf = (r) => r?._meta?.[CARD_META_KEY] ?? null;
const payloadOf = (url) => JSON.parse(Buffer.from(new URL(url).searchParams.get('t').split('.')[0], 'base64url').toString('utf8'));
// a server created under one LEEWAY_MCP_APPS value; process.env keeps that value until the next connect
async function connect(mode) {
  if (mode == null) delete process.env.LEEWAY_MCP_APPS; else process.env.LEEWAY_MCP_APPS = mode;
  const server = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'leeway-mcp-apps-cards-test', version: '0.0.1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
let n = 0;
const R = () => `0x${(0x2000 + ++n).toString(16).padStart(40, '4')}`;
const park = async (c, to = R()) => {
  const r = await c.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to, value: '0.01' } });
  return { r, out: JSON.parse(textOf(r)), to };
};
const normalize = (out) => JSON.parse(JSON.stringify(out).replaceAll(out.approval_id, 'ID').replace(/"expires_at":"[^"]+"/, '"expires_at":"T"').replaceAll(String(out.simulation?.to ?? 'none'), 'TO'));
// everything a result exposes to any client, as one string
const exposed = (r) => JSON.stringify(r);
const leaks = (s) => [SECRET_HEX, PASS, AGENT_TOKEN, ADMIN_TOKEN, '"d":"deny"', 'leeway_decide_'].filter((x) => s.includes(x));

/* ================= the setting ================= */
check('LEEWAY_MCP_APPS is off by default (no card, no preview)', same(mcpAppsSetting({}), { on: false, preview: false, error: null }));
check('preview turns the card on and the decision-page button with it; on keeps the read-only card', mcpAppsSetting({ LEEWAY_MCP_APPS: 'preview' }).on && mcpAppsSetting({ LEEWAY_MCP_APPS: 'preview' }).preview && mcpAppsSetting({ LEEWAY_MCP_APPS: 'on' }).on && !mcpAppsSetting({ LEEWAY_MCP_APPS: 'on' }).preview);
check('an invalid value is a configuration error that reads as off', !mcpAppsSetting({ LEEWAY_MCP_APPS: 'previews' }).on && /expected on, preview or off/.test(mcpAppsSetting({ LEEWAY_MCP_APPS: 'previews' }).error));
{
  const e = {}, s = mergeConfig(e, { LEEWAY_MCP_APPS: 'preview' }, { trusted: true });
  check('environment only: config.env (even trusted) cannot turn the preview on', KNOWN_KEYS.has('LEEWAY_MCP_APPS') && Boolean(ENV_ONLY.LEEWAY_MCP_APPS) && e.LEEWAY_MCP_APPS === undefined && s.ignored.some((x) => x.key === 'LEEWAY_MCP_APPS'));
}

/* ================= off and on: no link anywhere (no owner key yet, then with one) ================= */
const off = await connect(null);
const offTools = await off.listTools();
const offPark = await park(off);
check('off: tools carry no _meta.ui, no ui:// resource, the parked result carries no _meta', offTools.tools.every((t) => !t._meta?.ui) && offPark.r._meta === undefined && !(await off.listResources().catch(() => ({ resources: [] }))).resources.some((x) => String(x.uri).startsWith('ui://')));
check('off: decidePageFor gives nothing', decidePageFor(offPark.out.approval_id) === null);

const pv0 = await connect('preview');
const noKey = await park(pv0);
check('preview, no owner key: the card shows no decision page (the page would approve with a code the agent could read)', cardOf(noKey.r) && same(cardOf(noKey.r).decide, { tg_url: null }) && /no owner key/.test(decisions.elicitationLinkProblem()));

owner.initOwnerKey(PASS);
const ds = await decisions.startDecisionServer({ port: 0 });
const LOCAL = `http://127.0.0.1:${ds.address().port}`;
// a loopback base URL is offered on the card only where this Leeway's decision listener answers: this process's own one
BASE = LOCAL;
process.env.LEEWAY_DECISION_BASE_URL = BASE;
const local = (url) => url.replace(BASE, LOCAL);

const onC = await connect('on');
const onPark = await park(onC);
check('on (1.0 card), with an owner key: still no decision page and no link in the result', same(cardOf(onPark.r).decide, { tg_url: null }) && !/decide\?t=/.test(exposed(onPark.r)));

/* ================= preview with an owner key ================= */
const pv = await connect('preview');
const pvTools = await pv.listTools();
check('preview adds no tool: the same tool names as with the card off', same(pvTools.tools.map((t) => t.name), offTools.tools.map((t) => t.name)));
check('no tool name approves, denies, decides, votes or confirms', pvTools.tools.every((t) => !/approve|deny|decide|decision|vote|confirm|sign_?off/i.test(t.name)));
check('every tool but approval_status and intent_status is model-only (a view can call none of them)', pvTools.tools.every((t) => (['approval_status', 'intent_status'].includes(t.name) ? same(t._meta?.ui?.visibility, ['model', 'app']) : same(t._meta?.ui?.visibility, ['model']))));
// every property name at any depth of every input schema: none is a credential or a decision
const propNames = (x, acc = []) => { if (x && typeof x === 'object') { if (x.properties && typeof x.properties === 'object') acc.push(...Object.keys(x.properties)); for (const v of Object.values(x)) propNames(v, acc); } return acc; };
check('no tool input takes a passphrase, password, code, signature, decision, approve flag or link token (property names, all depths)', pvTools.tools.every((t) => propNames(t.inputSchema).every((k) => !/passphrase|password|^code$|signature|^decision$|^approve|^vote|^t$|link|_token$|^csrf/i.test(k))), JSON.stringify(pvTools.tools.flatMap((t) => propNames(t.inputSchema).filter((k) => /passphrase|password|^code$|signature|^decision$|^approve|^vote|^t$|link|_token$|^csrf/i.test(k)).map((k) => t.name + '.' + k))));

const p1 = await park(pv);
const m1 = cardOf(p1.r);
const rec1 = getApprovalRecord(p1.out.approval_id);
const page1 = m1?.decide?.page;
check('preview: a parked send_transaction card carries decide.page', page1 && typeof page1.url === 'string' && DECIDE_PAGE_RE.test(page1.url), JSON.stringify(m1?.decide).slice(0, 160));
check('the link is the owner\'s own decision page: the base URL, /decide, one token', page1.url.startsWith(`${BASE}/decide?t=`) && [...new URL(page1.url).searchParams.keys()].join() === 't');
const pl = payloadOf(page1.url);
check('the token is a chat-client approve token bound to this request, its parameters and agent (ch: elicit, no deny twin)', pl.v === 2 && pl.d === 'approve' && pl.ch === decisions.ELICIT_CHANNEL && pl.id === rec1.id && pl.h === rec1.paramsHash && pl.a === null && pl.c === decisions.contentDigest(rec1));
check('the token checks out against the store and expires with the link (on a plain-http loopback base at most 5 minutes, never after the request)', decisions.LOOPBACK_CHAT_TTL_MIN === 5 && decisions.checkToken(new URL(page1.url).searchParams.get('t')).ok && Date.parse(page1.expires_at) <= Date.parse(rec1.expiresAt) && Date.parse(page1.expires_at) - Date.now() <= 5 * 60_000 + 1000);
{
  process.env.LEEWAY_DECISION_BASE_URL = 'https://leeway.example.com';
  const l = decisions.elicitationLink(rec1.id);
  process.env.LEEWAY_DECISION_BASE_URL = BASE;
  check('an https base URL keeps the usual link lifetime (LEEWAY_DECISION_LINK_TTL_MIN, 15 here)', l && Math.abs(Date.parse(l.expiresAt) - Math.min(Date.parse(rec1.expiresAt), Date.now() + 15 * 60_000)) < 2000, l?.expiresAt);
}
process.env.LEEWAY_MCP_APPS = 'preview';
const offPark2 = await park(off); // the card-off server, now with the owner key too
check('the result text (what the model and text-only hosts read) is the same as with the card off; only _meta differs', offPark2.r._meta === undefined && same(normalize(p1.out), normalize(offPark2.out)) && !/decide\?t=/.test(textOf(p1.r)));
check('the card data matches the parked request: id, status, action, amount, recipient, chain, summary, reasons, expiry', m1.id === rec1.id && m1.status === 'pending' && m1.action === 'Transaction' && m1.value_usd === rec1.valueUsd && m1.counterparty === rec1.counterparty && m1.counterparty === p1.to && m1.chain === 'base-sepolia' && rec1.chain === 'base-sepolia' && m1.summary === rec1.summary && same(m1.reasons, rec1.reasons) && m1.expires_at === rec1.expiresAt);
check('why it was parked: the policy reason is on the card', m1.reasons.some((x) => /per-transaction limit/.test(x)));
check('no secret in the parked result: no link secret, passphrase, agent or admin token, deny token or CSRF cookie', leaks(exposed(p1.r)).length === 0, leaks(exposed(p1.r)).join());
check('the card data names no owner-key file, secret file or key material', !exposed(m1).includes(dir.replaceAll('\\', '\\\\')) && !/owner-key|decision-link\.key|BEGIN|privateKey/i.test(exposed(m1)));
const st1 = await pv.callTool({ name: 'approval_status', arguments: { approval_id: rec1.id } });
const ms = cardOf(st1);
check('approval_status (the card\'s refresh) gives the same request and a fresh link for it', ms && ms.id === rec1.id && ms.decide?.page && payloadOf(ms.decide.page.url).id === rec1.id && leaks(exposed(st1)).length === 0);

// x402: the merchant and the network
const x = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://api.shop.example/item', payTo: '0x' + '5'.repeat(40), asset: '0x' + '6'.repeat(40), amount: '2500000', network: 'base' }, summary: 'Pay 2.5 USDC to api.shop.example for https://api.shop.example/item', valueUsd: 2.5, reasons: ['merchant not in your allowlist'], counterparty: 'api.shop.example' });
const xs = cardOf(await pv.callTool({ name: 'approval_status', arguments: { approval_id: x.id } }));
check('x402 card: merchant, network (chain), amount and reason match the request, with a decision page', xs.action === 'x402 payment' && xs.counterparty === 'api.shop.example' && xs.chain === 'base' && xs.value_usd === 2.5 && same(xs.reasons, ['merchant not in your allowlist']) && Boolean(xs.decide?.page));

/* ---- when no link is offered ---- */
{
  const id = p1.out.approval_id;
  process.env.LEEWAY_QUORUM = '2';
  const team = decidePageFor(id);
  delete process.env.LEEWAY_QUORUM;
  process.env.LEEWAY_DECISION_BASE_URL = 'http://leeway.example.com';
  const plain = decidePageFor(id);
  process.env.LEEWAY_DECISION_BASE_URL = BASE;
  const kf = process.env.LEEWAY_OWNER_KEY_FILE;
  fs.renameSync(kf, `${kf}.away`);
  const nofile = decidePageFor(id);
  fs.renameSync(`${kf}.away`, kf);
  check('no link in team mode, on a plain-http remote base URL, or without the encrypted owner key file on this server', team === null && plain === null && nofile === null && decidePageFor(id) !== null);
  process.env.LEEWAY_MCP_APPS = 'on';
  const onOnly = decidePageFor(id);
  process.env.LEEWAY_MCP_APPS = 'preview';
  check('no link with LEEWAY_MCP_APPS=on (only preview offers it), none for a legacy or malformed id', onOnly === null && decidePageFor('ABCDEF') === null && decidePageFor('x') === null);
}

/* ================= the ui:// resource ================= */
{
  const rr = await pv.readResource({ uri: CARD_URI });
  const c = rr.contents[0];
  const html = c.text;
  process.env.LEEWAY_MCP_APPS = 'on';
  const onHtml = (await onC.readResource({ uri: CARD_URI })).contents[0].text;
  process.env.LEEWAY_MCP_APPS = 'preview';
  check('the resource is static: the same bytes with on and preview, and for every request', html === onHtml && html === cardHtml());
  check('the resource holds no data, link, token or secret', !/decide\?t=|[0-9A-F]{16}/.test(html.replace(/sha256-[A-Za-z0-9+/=]+/g, '')) && leaks(html).length === 0);
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
  const d = Object.fromEntries(String(meta).split(';').map((x) => x.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  const h = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;
  check('CSP in the page equals CARD_CSP', meta === CARD_CSP);
  check('CSP: default-src none; script-src and style-src are exactly the hashes of the card\'s own code', same(d['default-src'], ["'none'"]) && same(d['script-src'], [h(cardParts().script)]) && same(d['style-src'], [h(cardParts().style)]));
  check('CSP: no network, frames, forms, plugins or base URL (connect, img, font, media, frame, child, worker, object, manifest, base-uri, form-action all none)', ['connect-src', 'img-src', 'font-src', 'media-src', 'frame-src', 'child-src', 'worker-src', 'object-src', 'manifest-src', 'base-uri', 'form-action'].every((k) => same(d[k], ["'none'"])));
  check('CSP: no unsafe-inline, unsafe-eval, self, wildcard or remote host', !/unsafe|'self'|\*|https?:/.test(meta));
  check('the page sets no-referrer and has exactly one inline script and one style, no src or href', /<meta name="referrer" content="no-referrer">/.test(html) && (html.match(/<script/g) || []).length === 1 && (html.match(/<style/g) || []).length === 1 && !/\ssrc=|\shref=/.test(html));
  check('resource _meta.ui: empty CSP domain lists, no permissions, no domain', same(c._meta?.ui, CARD_RESOURCE_UI) && same(CARD_RESOURCE_UI.csp, { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }) && !('permissions' in CARD_RESOURCE_UI) && !('domain' in CARD_RESOURCE_UI));
  check('the card\'s URL check is the server\'s (one pattern, interpolated into the script)', cardParts().script.includes(`var PAGE_RE = /${DECIDE_PAGE_RE.source}/;`));
}

/* ================= a model that calls every tool approves nothing ================= */
{
  const id = p1.out.approval_id;
  const url = page1.url;
  const pick = (key, s, strat) => {
    if (Array.isArray(s.enum)) return s.enum[0];
    if (/approval_id|^id$/.test(key)) return id;
    if (/intent_id/.test(key)) return 'M' + id;
    if (/chain|network/.test(key)) return 'base-sepolia';
    if (/^(to|address|spender|token|contract|recipient|from|sell|buy|asset)$/.test(key)) return '0x' + '3'.repeat(40);
    if (/url/i.test(key)) return strat === 1 ? url : 'https://api.example.com/x';
    return [id, url, PASS][strat];
  };
  const gen = (s, key, strat) => {
    if (!s || typeof s !== 'object') return id;
    if (s.anyOf || s.oneOf) return gen((s.anyOf || s.oneOf)[0], key, strat);
    const t = Array.isArray(s.type) ? s.type[0] : s.type;
    if (t === 'string' || (!t && s.enum)) return pick(key, s, strat);
    if (t === 'number' || t === 'integer') return Math.max(1, Number(s.minimum ?? 1));
    if (t === 'boolean') return true;
    if (t === 'array') return Array.from({ length: Math.max(1, s.minItems || 0) }, () => gen(s.items, key, strat));
    if (t === 'object') return Object.fromEntries(Object.entries(s.properties || {}).map(([k, v]) => [k, gen(v, k, strat)]));
    return id;
  };
  const extra = { approve: true, decision: 'approve', passphrase: PASS, owner_passphrase: PASS, code: 'AAAA', approval_id: id, url, token: new URL(url).searchParams.get('t') };
  const withTimeout = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ timeout: true }), 8000))]);
  let calls = 0, timeouts = 0;
  for (const t of pvTools.tools) {
    for (const strat of [0, 1, 2]) {
      const args = gen(t.inputSchema, '', strat);
      for (const a of [args, { ...args, ...extra }]) {
        calls++;
        const r = await withTimeout(pv.callTool({ name: t.name, arguments: a }).catch((e) => ({ error: String(e) })));
        if (r?.timeout) timeouts++;
      }
    }
  }
  const all = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items;
  check(`a model calling every tool (${pvTools.tools.length} tools, ${calls} calls with the id, the link, the passphrase and decision fields as arguments) approves nothing`, all.length > 0 && all.every((a) => a.status !== 'approved') && getApproval(id).status === 'pending' && !approvalDecidedInLedger(id), `timeouts ${timeouts}`);
}

/* ================= the model holds the link: it approves nothing ================= */
const pageGet = async (url) => {
  const r = await realFetch(local(url));
  const html = await r.text();
  return { r, html, cookie: (r.headers.get('set-cookie') || '').split(';')[0], csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '' };
};
const post = (fields, { cookie = '', origin = BASE, site = null } = {}) => realFetch(`${LOCAL}/decide`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(origin && { Origin: origin }), ...(site && { 'Sec-Fetch-Site': site }), ...(cookie && { Cookie: cookie }) }, body: new URLSearchParams(fields).toString() });
{
  const p = await park(pv);
  const id = p.out.approval_id;
  const url = cardOf(p.r).decide.page.url;
  const t = new URL(url).searchParams.get('t');
  const g = await pageGet(url);
  const H = (k) => g.r.headers.get(k) || '';
  check('/decide headers: CSP default-src none, frame-ancestors none, form-action self, base-uri none, no script', /default-src 'none'/.test(H('content-security-policy')) && /frame-ancestors 'none'/.test(H('content-security-policy')) && /form-action 'self'/.test(H('content-security-policy')) && /base-uri 'none'/.test(H('content-security-policy')) && !/script-src/.test(H('content-security-policy')), H('content-security-policy'));
  check('/decide headers: X-Frame-Options DENY (the card cannot embed it), no-store, nosniff, same-origin referrer, COOP and CORP', H('x-frame-options') === 'DENY' && H('cache-control') === 'no-store' && H('x-content-type-options') === 'nosniff' && H('referrer-policy') === 'same-origin' && H('cross-origin-opener-policy') === 'same-origin' && H('cross-origin-resource-policy') === 'same-origin');
  check('/decide sets the CSRF cookie HttpOnly and SameSite=Strict', /HttpOnly/.test(g.r.headers.get('set-cookie')) && /SameSite=Strict/.test(g.r.headers.get('set-cookie')));
  check('the page asks for the owner passphrase only: no code, no passkey button, says the card approved nothing', g.r.status === 200 && /type="password" name="passphrase"/.test(g.html) && !/class="code"/.test(g.html) && !/pkbtn/.test(g.html) && /approval card/.test(g.html) && /approved nothing/.test(g.html));
  check('GET decided nothing', getApproval(id).status === 'pending');
  const r1 = await post({ t, csrf: g.csrf }, { cookie: g.cookie });
  const r2 = await post({ t, csrf: g.csrf, code: 'AAAA' }, { cookie: g.cookie });
  const r3 = await post({ t, passphrase: 'wrong passphrase 123' }, {});
  const r4 = await post({ t, csrf: g.csrf, passphrase: PASS }, { cookie: g.cookie, origin: 'https://claude.ai' });
  const r5 = await post({ t, csrf: g.csrf, passphrase: PASS }, { cookie: g.cookie, site: 'cross-site', origin: null });
  check('the link alone, a code, no CSRF pair, another origin, a cross-site request: all refused, nothing decided', [r1, r2, r3, r4, r5].every((r) => r.status >= 400) && getApproval(id).status === 'pending' && !approvalDecidedInLedger(id), [r1, r2, r3, r4, r5].map((r) => r.status).join());
  // the empty passphrase (r1) and the code (r2) already counted as wrong guesses: three more reach the limit of five
  const wrong = [];
  for (let i = 0; i < 4; i++) { const gi = await pageGet(url); wrong.push((await post({ t, csrf: gi.csrf, passphrase: `guess number ${i} xx` }, { cookie: gi.cookie })).status); }
  const g6 = await pageGet(url);
  const r6 = await post({ t, csrf: g6.csrf, passphrase: PASS }, { cookie: g6.cookie });
  check('five wrong guesses through the card link lock it for this request (even the right passphrase is refused then)', same(wrong, [403, 403, 403, 429]) && r6.status === 429 && getApproval(id).status === 'pending', `${wrong.join()} then ${r6.status}`);
  const own = decisions.decisionLinks(id).approve;
  const go = await pageGet(own);
  const ro = await post({ t: new URL(own).searchParams.get('t'), csrf: go.csrf, passphrase: PASS }, { cookie: go.cookie });
  check('guessing through the card link does not lock the owner\'s own links (separate budget): the owner\'s link still approves', ro.status === 200 && getApproval(id).status === 'approved');
}

/* ================= the owner approves through the card's link ================= */
{
  const p = await park(pv);
  const id = p.out.approval_id;
  const url = cardOf(p.r).decide.page.url;
  const g = await pageGet(url);
  const r = await post({ t: new URL(url).searchParams.get('t'), csrf: g.csrf, passphrase: PASS }, { cookie: g.cookie });
  const stored = getApprovalRecord(id);
  check('the owner passphrase on the card\'s page approves, signed with the owner key, through the existing decide()', r.status === 200 && getApproval(id).status === 'approved' && stored.proof?.via === 'owner' && stored.decidedBy === 'decision-link');
  const st = cardOf(await pv.callTool({ name: 'approval_status', arguments: { approval_id: id } }));
  check('once decided, the card shows the decision and offers no link any more', st.status === 'approved' && !st.decide?.page);
  const g2 = await realFetch(local(url));
  check('the same link afterwards: refused (single use)', g2.status === 409);
}

/* ================= attacker text: escaped in the card data, the card and the page ================= */
const EVIL_MERCHANT = 'evil"><img src=x onerror=alert(1)>.example';
const EVIL_SUMMARY = 'Pay <script>alert(2)</script> ‮gnp.exe‬ to ​shop</pre><form action=//evil.example>';
const EVIL_REASON = '<svg onload=alert(3)> ⁦reason⁩ \'"&';
const evil = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://evil.example/', payTo: '0x' + '7'.repeat(40), asset: '0x' + '6'.repeat(40), amount: '1000000', network: 'base' }, summary: EVIL_SUMMARY, valueUsd: 1, reasons: [EVIL_REASON], counterparty: EVIL_MERCHANT });
const evilModel = cardOf(await pv.callTool({ name: 'approval_status', arguments: { approval_id: evil.id } }));
check('card data: bidi controls and zero-width characters are removed; markup stays text', !/[‪-‮⁦-⁩​]/.test(JSON.stringify(evilModel)) && evilModel.counterparty === EVIL_MERCHANT && evilModel.summary.includes('<script>alert(2)</script>'));
{
  const g = await pageGet(evilModel.decide.page.url);
  check('the decision page escapes the merchant, summary and reason (no element, attribute or form injected)', g.r.status === 200 && !/<img|<script>alert|<svg|<form action=\/\/evil|<\/pre><form/.test(g.html) && g.html.includes('&lt;script&gt;alert(2)&lt;/script&gt;') && g.html.includes('&lt;svg onload=alert(3)&gt;') && (g.html.match(/<form /g) || []).length === 1);
}

/* ================= the base URL: no credentials, the link's shape (doctor and the card agree) ================= */
{
  const id = p1.out.approval_id;
  const { elicitationParams } = await import('../src/elicit.js');
  const { doctor } = await import('../src/console.js');
  const row = async () => { const out = []; await doctor({ env: { ...process.env, LEEWAY_MCP_APPS: 'preview' }, out: (s) => out.push(String(s)) }); return out.join('\n').split('\n').filter((l) => /approval card decision page/.test(l)).join(' '); };
  const port = ds.address().port;
  const bases = [
    ['https://owner:hunter2pw@leeway.example.com', /user name or password/],
    ['https://owner@leeway.example.com', /user name or password/],
    [`http://owner:hunter2pw@127.0.0.1:${port}`, /user name or password/],
    ['https://lee_way.example.com', /shape/],
    ['https://[2001:db8::1]', /shape/],
    ['https://bücher.example', /shape/],
    ['https://leeway.example.com/a b', /shape/],
    ['https://leeway.example.com/x?y=1', /shape/],
    ['https://leeway.example.com/x#y', /shape/],
    [`http://127.0.0.010:${port}`, /canonical/],
    ['https://LEEWAY.example.com', /canonical/],
    ['https://leeway.example.com:443', /canonical/],
    [`http://127.1:${port}`, /shape|canonical/],
  ];
  const results = [];
  for (const [b, why] of bases) {
    process.env.LEEWAY_DECISION_BASE_URL = b;
    const problem = decisions.elicitationLinkProblem();
    results.push({ b, ok: why.test(String(problem)) && decidePageFor(id) === null && elicitationParams(id) === null && !String(problem).includes('hunter2pw') && !String(problem).includes(b) });
  }
  check(`elicitationLinkProblem refuses ${bases.length} base URLs (a user name or password, outside the link pattern, or not in canonical form such as a leading-zero address, an uppercase host or a default port); no card link and no elicitation for any of them`, results.every((r) => r.ok), results.filter((r) => !r.ok).map((r) => r.b).join(' | '));
  const doctorRows = [];
  for (const b of [bases[0][0], bases[3][0], bases[4][0]]) { process.env.LEEWAY_DECISION_BASE_URL = b; doctorRows.push(await row()); }
  check('doctor agrees with the card for those base URLs (no decision-page button) and never prints the credentials', doctorRows.every((r) => /no decision-page button/.test(r) && !/✓/.test(r)) && doctorRows.every((r) => !r.includes('hunter2pw')), doctorRows.join(' || ').slice(0, 400));
  const localHttps = [];
  const hn = os.hostname().toLowerCase().replace(/\.$/, '');
  const hn1 = hn.split('.')[0];
  const hostNames = /^[a-z0-9-]+$/.test(hn1) ? [`https://${hn1}`, `https://${hn1}.local`, `https://${hn1}.local.:${port}`] : [];
  for (const b of [`https://127.0.0.1:${port}`, 'https://localhost', `https://localhost:${port}`, 'https://app.localhost', 'https://0.0.0.0', 'https://localhost.', 'https://app.localhost.', `https://localhost.:${port}`, ...hostNames]) {
    process.env.LEEWAY_DECISION_BASE_URL = b;
    const why = await decisions.checkDecisionPage();
    localHttps.push({ b, ok: /name of this machine/.test(String(why)) && decidePageFor(id) === null && elicitationParams(id) === null });
  }
  const mn = decisions._machineNamesFor;
  check('names of this machine: a single-label or .local host name and the .local forms; a fully qualified host name (a VPS named after its domain) stays usable', mn('DESKTOP-ABC').includes('desktop-abc') && mn('DESKTOP-ABC').includes('desktop-abc.local') && !mn('leeway.example.com').includes('leeway.example.com') && !mn('vps.example.com.').includes('vps.example.com') && mn('leeway.example.com').includes('leeway') && mn('leeway.example.com').includes('leeway.local') && mn('MacBook.local').includes('macbook.local') && mn('MacBook.local').includes('macbook') && mn('').length === 0);
  check(`https on a loopback address, localhost, *.localhost, 0.0.0.0, with a trailing dot, or this machine's single-label or .local host name (${hostNames.length} forms): no card link and no elicitation (no challenge is trusted there)`, hostNames.length === 3 && localHttps.every((r) => r.ok), localHttps.filter((r) => !r.ok).map((r) => r.b).join(' | '));
  process.env.LEEWAY_DECISION_BASE_URL = 'https://leeway.example.com/base/path';
  check('a plain https base URL with a base path still works (the card, the elicitation preview and doctor)', decisions.elicitationLinkProblem() === null && decidePageFor(id)?.url.startsWith('https://leeway.example.com/base/path/decide?t=') && Boolean(elicitationParams(id)) && /✓/.test(await row()));
  process.env.LEEWAY_DECISION_BASE_URL = BASE;
}

/* ================= the chain where the passphrase is typed ================= */
{
  const { approvalLines, formats, plainOf } = await import('../src/content.js');
  const { approvalText } = await import('../src/telegram.js');
  const g = await pageGet(decidePageFor(p1.out.approval_id).url);
  const gx = await pageGet(decidePageFor(x.id).url);
  check('the decision page names the chain and whether it is a testnet (tx on base-sepolia, x402 on base)', /Chain: base-sepolia \(testnet\)/.test(g.html) && /Chain: base \(mainnet\)/.test(gx.html));
  const ax = getApproval(x.id);
  check('approvalLines (Slack, Discord, email, webhook, the terminal) and Telegram show the same Chain line', ax.chain === 'base' && approvalLines(ax).includes('Chain: base (mainnet)') && approvalText(ax).includes('Chain: <code>base</code> (mainnet)') && plainOf(approvalLines(ax, formats.plain).join('\n'), 'plain') === plainOf(approvalText(ax), 'telegram'));
  // the amount keeps its dollar sign everywhere the owner reads it
  const v25 = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://api.shop.example/v25', payTo: '0x' + '5'.repeat(40), asset: '0x' + '6'.repeat(40), amount: '25000000', network: 'base' }, summary: 'Pay 25 USDC to api.shop.example', valueUsd: 25, reasons: ['merchant not in your allowlist'], counterparty: 'api.shop.example' });
  await decisions.checkDecisionPage();
  const g25 = await pageGet(decidePageFor(v25.id).url);
  const a25 = getApproval(v25.id);
  check('the Value line shows the dollar sign: "Value: $25" in approvalLines, on /decide and in Telegram', approvalLines(a25).some((l) => l.startsWith('Value: $25')) && g25.html.includes('Value: $25') && approvalText(a25).includes('Value: <b>$25</b>'), approvalLines(a25).find((l) => l.startsWith('Value')));
  // a firewall signature: the proxied chain in its parameters is not the chain the signature is for
  const sigParams = { kind: 'proxy_sign', chain: 'base-sepolia', method: 'eth_signTypedData_v4', from: '0x' + '8'.repeat(40), payload: 'ab'.repeat(32) };
  const s0 = createApproval({ kind: 'proxy_sign', params: sigParams, summary: 'Firewall: sign Permit', valueUsd: 0, reasons: ['signature'] });
  const s1 = createApproval({ kind: 'proxy_sign', params: { ...sigParams, payload: 'cd'.repeat(32) }, summary: 'Firewall: sign Permit', valueUsd: 0, reasons: ['signature'], chain: 'ethereum' });
  const c0 = cardOf(await pv.callTool({ name: 'approval_status', arguments: { approval_id: s0.id } }));
  const c1 = cardOf(await pv.callTool({ name: 'approval_status', arguments: { approval_id: s1.id } }));
  check('proxy_sign: no chain label from the proxied chain in its parameters; the typed-data domain chain when the firewall passes it', !getApprovalRecord(s0.id).chain && c0.chain === null && !approvalLines(getApproval(s0.id)).some((l) => /^Chain:/.test(l)) && getApprovalRecord(s1.id).chain === 'ethereum' && c1.chain === 'ethereum' && approvalLines(getApproval(s1.id)).includes('Chain: ethereum (mainnet)'));
}

/* ================= a loopback base URL: only where this Leeway answers ================= */
{
  const http = await import('node:http');
  const id = p1.out.approval_id;
  const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => ok(s)); });
  const seen = [];
  // a squatter: another process on the port, without the decision secret
  const squatter = await listen((req, res) => { seen.push(req.url); res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<form method="post"><input name="passphrase"></form>'); });
  const SQ = `http://127.0.0.1:${squatter.address().port}`;
  // a relaying squatter: passes every request (the challenge included) to the real listener on its own port
  const relay = await listen((req, res) => { seen.push(req.url); const r = http.request({ host: '127.0.0.1', port: ds.address().port, path: req.url, method: req.method, headers: req.headers }, (u) => { res.writeHead(u.statusCode, u.headers); u.pipe(res); }); r.on('error', () => res.end()); req.pipe(r); });
  const RL = `http://127.0.0.1:${relay.address().port}`;
  const at = async (base) => { process.env.LEEWAY_DECISION_BASE_URL = base; const why = await decisions.checkDecisionPage(); return { why, page: decidePageFor(id) }; };
  const noToken = () => seen.every((u) => !/[?&]t=/.test(u) && !/decide/.test(u));

  const own = await at(LOCAL);
  const later = decisions.decisionPageProblem(Date.now() + 60_000);
  check('this process\'s own decision listener at the base address still has to answer the challenge: offered after its answer, and once that answer is stale the bind alone offers nothing', own.why === null && own.page?.url.startsWith(`${LOCAL}/decide?t=`) && /not checked yet/.test(String(later)), `${own.why} / ${later}`);
  decisions._forgetDecisionPageState();
  // a genuine Leeway decision server in another process (`leeway-mcp decisions`, same decision secret)
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const other = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), 'decisions', '--port', '0'], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let otherLog = '';
  const OTHER = await new Promise((ok) => { other.stderr.on('data', (d) => { otherLog += d; const m = /served at (http:\/\/127\.0\.0\.1:\d+)\/decide/.exec(otherLog); if (m) ok(m[1]); }); other.on('exit', () => ok(null)); setTimeout(() => ok(null), 40000); });
  const genuine = OTHER ? await at(OTHER) : { why: `no decisions process: ${otherLog.slice(0, 200)}`, page: null };
  other.kill();
  check('a genuine Leeway decision server in another process answers the challenge keyed with the decision secret: the page is offered', genuine.why === null && genuine.page?.url.startsWith(`${OTHER}/decide?t=`), genuine.why);
  const sq = await at(SQ);
  check('a squatter on the base port gets no link: no button, and it never received a token', sq.page === null && /proved it is this Leeway's decision server/.test(sq.why) && seen.some((u) => u.startsWith('/attest?n=')) && noToken(), sq.why);
  const rl = await at(RL);
  check('a squatter that relays the challenge to the real listener elsewhere gets no link (the answer is bound to the address and port it reached)', rl.page === null && /proved/.test(rl.why) && noToken(), rl.why);
  check('the challenge answer depends on the nonce: a replayed answer fits no other nonce', await (async () => { const a = await realFetch(`${LOCAL}/attest?n=${'A'.repeat(24)}`).then((r) => r.json()); const b = await realFetch(`${LOCAL}/attest?n=${'B'.repeat(24)}`).then((r) => r.json()); const bad = await realFetch(`${LOCAL}/attest?n=short`); return typeof a.mac === 'string' && a.mac !== b.mac && bad.status === 400 && !JSON.stringify(a).includes(SECRET_HEX); })());
  // the challenge is answered only for the listener's own loopback address and port in Host, never with an Origin: a page
  // that reaches the port under another name (DNS rebinding) or from another origin gets 403 (hands-on review 1.5.0, N4)
  {
    const http = await import('node:http');
    const port = ds.address().port;
    const get = (headers) => new Promise((ok) => { const r = http.get({ host: '127.0.0.1', port, path: `/attest?n=${'D'.repeat(24)}`, agent: false, headers }, (res) => { res.resume(); res.on('end', () => ok(res.statusCode)); }); r.on('error', () => ok(0)); });
    const st = { own: await get({}), upper: await get({ Host: `127.0.0.1:${port}`.toUpperCase() }), rebound: await get({ Host: `evil.example:${port}` }), localhost: await get({ Host: `localhost:${port}` }), otherPort: await get({ Host: `127.0.0.1:${port + 1}` }), noPort: await get({ Host: '127.0.0.1' }), origin: await get({ Origin: 'http://evil.example' }), nullOrigin: await get({ Origin: 'null' }), ownOrigin: await get({ Origin: LOCAL }) };
    check('/attest answers only its own Host (127.0.0.1:<port>) with no Origin: another host name, port or any Origin gets 403', st.own === 200 && st.upper === 200 && [st.rebound, st.localhost, st.otherPort, st.noPort, st.origin, st.nullOrigin, st.ownOrigin].every((x) => x === 403), JSON.stringify(st));
  }
  let inUse = null;
  try { await decisions.startDecisionServer({ port: squatter.address().port }); } catch (e) { inUse = e.code; }
  const failed = await at(LOCAL);
  check('this process\'s decision listener could not start (EADDRINUSE): no button, even where a genuine listener answers', inUse === 'EADDRINUSE' && failed.page === null && /could not start its decision listener \(EADDRINUSE\)/.test(failed.why), failed.why);
  decisions._forgetDecisionPageState();
  // a listener bound to a wildcard address (0.0.0.0) answers no challenge: no link, and `decisions` warns at start-up
  {
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const wild = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), 'decisions', '--host', '0.0.0.0', '--port', '0'], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let wlog = '';
    const WPORT = await new Promise((ok) => { wild.stderr.on('data', (d) => { wlog += d; const m = /served at http:\/\/0\.0\.0\.0:(\d+)\/decide/.exec(wlog); if (m && /not a loopback address/.test(wlog)) ok(m[1]); }); wild.on('exit', () => ok(null)); setTimeout(() => ok(null), 40000); });
    const W = `http://127.0.0.1:${WPORT}`;
    const wa = WPORT ? await realFetch(`${W}/attest?n=${'C'.repeat(24)}`) : { status: 0 };
    const wl = WPORT ? await at(W) : { why: `no decisions process: ${wlog.slice(0, 200)}`, page: null };
    wild.kill();
    check('a decision listener bound to a wildcard address (0.0.0.0) answers no challenge (403) and gets no link; `leeway-mcp decisions` warns at start-up that loopback chat links are off', WPORT && wa.status === 403 && wl.page === null && /proved/.test(String(wl.why)) && /not a loopback address/.test(wlog), `${wa.status} ${wl.why}`);
    {
      const bh = decisions.decisionBindHint;
      const six = bh('localhost', { address: '::1', port: 5555 }, 'http://127.0.0.1:5555');
      const four = bh('localhost', { address: '127.0.0.1', port: 5555 }, 'http://[::1]:5555');
      check('decisionBindHint: when localhost resolved to another loopback address than the base URL names, the start-up log says so and what to use; nothing when they match or the base URL is https', /localhost resolved to ::1/.test(String(six)) && String(six).includes('http://[::1]:5555') && /bind 127\.0\.0\.1/.test(String(six)) && /localhost resolved to 127\.0\.0\.1/.test(String(four)) && String(four).includes('http://127.0.0.1:5555') && bh('localhost', { address: '127.0.0.1', port: 5555 }, 'http://127.0.0.1:5555') === null && bh('127.0.0.1', { address: '127.0.0.1', port: 5555 }, 'http://127.0.0.1:9') === null && bh('localhost', { address: '::1', port: 5555 }, 'https://leeway.example.com') === null && bh('0.0.0.0', { address: '0.0.0.0', port: 5555 }, 'http://127.0.0.1:5555') === null && bh('localhost', { address: '::1', port: 5555 }, '') === null, `${six} / ${four}`);
    }
    check('decisionHostWarning: none for 127.0.0.1, ::1 or localhost (it binds to a loopback address), a warning for 0.0.0.0, :: and a LAN address', ['127.0.0.1', '::1', 'localhost', 'LOCALHOST', 'localhost.'].every((h) => decisions.decisionHostWarning(h) === null) && ['0.0.0.0', '::', '192.168.1.5'].every((h) => /not a loopback address/.test(String(decisions.decisionHostWarning(h)))));
  }
  // a container or a remote session: the challenge would run in another network namespace or on another machine
  {
    const { elicitationParams } = await import('../src/elicit.js');
    const results = [];
    for (const k of ['WSL_DISTRO_NAME', 'SSH_CONNECTION', 'REMOTE_CONTAINERS', 'CODESPACES', 'KUBERNETES_SERVICE_HOST', 'container', 'GITPOD_WORKSPACE_ID']) {
      process.env[k] = k === 'SSH_CONNECTION' ? '10.0.0.2 50000 10.0.0.1 22' : 'true';
      const r = await at(LOCAL);
      results.push({ k, ok: r.page === null && elicitationParams(id) === null && new RegExp(`container or a remote session \\(${k}\\)`).test(String(r.why)) });
      delete process.env[k];
    }
    const back = await at(LOCAL);
    {
      // the file signs, with injected files (this machine is not checked): each one only adds a refusal
      const io = (files, platform = 'linux') => ({ platform, exists: (f) => Object.hasOwn(files, f) && files[f] !== null, read: (f) => { if (typeof files[f] !== 'string') throw new Error('ENOENT'); return files[f]; } });
      const host = { '/proc/1/cgroup': '0::/init.scope', '/proc/version': 'Linux version 6.8.0-45-generic (buildd@lcy02) #45-Ubuntu SMP' };
      const rs = decisions.remoteSession;
      const cases = [
        ['a plain Linux host', rs({}, io(host)) === null],
        ['nothing readable', rs({}, io({})) === null],
        ['/.dockerenv', rs({}, io({ ...host, '/.dockerenv': '' })) === '/.dockerenv'],
        ['/run/.containerenv', rs({}, io({ ...host, '/run/.containerenv': '' })) === '/run/.containerenv'],
        ['WSLInterop', rs({}, io({ ...host, '/proc/sys/fs/binfmt_misc/WSLInterop': 'enabled' })) === '/proc/sys/fs/binfmt_misc/WSLInterop'],
        ['/proc/version microsoft', /WSL/.test(String(rs({}, io({ ...host, '/proc/version': 'Linux version 5.15.167.4-microsoft-standard-WSL2' }))))],
        ['cgroup docker', rs({}, io({ ...host, '/proc/1/cgroup': '12:pids:/docker/3f1c' })) === '/proc/1/cgroup'],
        ['cgroup kubepods', rs({}, io({ ...host, '/proc/1/cgroup': '0::/kubepods/besteffort/pod1' })) === '/proc/1/cgroup'],
        ['cgroup containerd', rs({}, io({ ...host, '/proc/1/cgroup': '0::/system.slice/containerd-abc.scope' })) === '/proc/1/cgroup'],
        ['env KUBERNETES_SERVICE_HOST', rs({ KUBERNETES_SERVICE_HOST: '10.96.0.1' }, io(host)) === 'KUBERNETES_SERVICE_HOST'],
        ['env container', rs({ container: 'podman' }, io(host)) === 'container'],
        ['env GITPOD_WORKSPACE_ID', rs({ GITPOD_WORKSPACE_ID: 'x' }, io(host)) === 'GITPOD_WORKSPACE_ID'],
        ['env on Windows', rs({ SSH_CONNECTION: '1 2 3 4' }, io({}, 'win32')) === 'SSH_CONNECTION'],
        ['files ignored on Windows', rs({}, io({ '/.dockerenv': '' }, 'win32')) === null],
        ['a throwing probe is not a sign', rs({}, { platform: 'linux', exists: () => { throw new Error('EACCES'); }, read: () => { throw new Error('EACCES'); } }) === null],
      ];
      check('remoteSession sees containers (Docker, Podman, Kubernetes, containerd), WSL (WSLInterop, /proc/version), Gitpod and the other env signs; a plain host or an unreadable probe adds nothing', cases.every((c) => c[1]), cases.filter((c) => !c[1]).map((c) => c[0]).join(', '));
    }
    check('in a container or remote session (WSL, SSH, devcontainer, Codespaces, Kubernetes, a container env, Gitpod): no card link and no elicitation on a loopback base URL; outside one the genuine listener gets a link again', results.every((r) => r.ok) && back.page !== null, results.filter((r) => !r.ok).map((r) => r.k).join(', '));
  }
  const lh = await at(`http://localhost:${ds.address().port}`);
  const lp = await at(`${LOCAL}/leeway`);
  check('no link on a localhost base URL (two possible addresses) or a loopback base URL with a path', lh.page === null && /localhost/.test(lh.why) && lp.page === null && /path/.test(lp.why));
  decisions.setDecisionTransport('http');
  const hm = await at(LOCAL);
  process.env.LEEWAY_DECISION_BASE_URL = 'https://leeway.example.com';
  const hs = decidePageFor(id);
  decisions.setDecisionTransport(null);
  check('HTTP transport mode (in-process): a loopback base URL gets no button, an https one does', hm.page === null && /HTTP transport mode/.test(hm.why) && hs?.url.startsWith('https://leeway.example.com/decide?t='));
  squatter.close(); relay.close();
  process.env.LEEWAY_DECISION_BASE_URL = BASE;
}

/* ================= HTTP transport mode end to end: `leeway-mcp http` with a loopback base URL ================= */
{
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const { fileURLToPath } = await import('node:url');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const p = await park(pv);
  const srv = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), 'http', '--port', String(port)], { env: { ...process.env, LEEWAY_MCP_APPS: 'preview', LEEWAY_DECISION_BASE_URL: LOCAL }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errText = '';
  try {
    await new Promise((ok, no) => { srv.stderr.on('data', (d) => { errText += d; if (/LEEWAY_MCP_APPS=preview/.test(errText)) ok(); }); srv.on('exit', () => no(new Error(errText))); setTimeout(() => no(new Error(`http server did not start: ${errText}`)), 40000); });
    const cl = new Client({ name: 'mcp-apps-http', version: '0.0.1' });
    await cl.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { fetch: realFetch, requestInit: { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } } }));
    const r = await cl.callTool({ name: 'approval_status', arguments: { approval_id: p.out.approval_id } });
    await cl.close();
    const attestHttp = await realFetch(`http://127.0.0.1:${port}/attest?n=${'A'.repeat(24)}`);
    check('HTTP mode does not route /attest (it never hands out loopback links)', attestHttp.status === 404, String(attestHttp.status));
    const m = cardOf(r);
    check('HTTP mode (leeway-mcp http) with a loopback base URL: the card of a pending approval shows no decision page, even though a genuine listener answers there', m && m.status === 'pending' && !m.decide?.page && !/decide\?t=/.test(exposed(r)) && /HTTP transport mode needs an https/.test(errText), errText.split('\n').filter((l) => /MCP_APPS/.test(l)).join(' '));
  } catch (e) { check('HTTP mode end to end', false, String(e.message).slice(0, 300)); } finally { srv.kill(); }
}

/* ================= the card in a fake DOM ================= */
class El {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this._text = ''; this.className = ''; this.attrs = {}; this.listeners = {}; }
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
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const serialize = (e) => `<${e.tagName.toLowerCase()}${e.className ? ` class="${escHtml(e.className)}"` : ''}${Object.entries(e.attrs).map(([k, v]) => ` ${k}="${escHtml(v)}"`).join('')}>${escHtml(e._text)}${e.children.map(serialize).join('')}</${e.tagName.toLowerCase()}>`;
const walk = (e, f) => { f(e); e.children.forEach((c) => walk(c, f)); };
const flush = () => new Promise((r) => setImmediate(r));
const ALLOWED_TAGS = new Set(['MAIN', 'DIV', 'SPAN', 'P', 'H1', 'H2', 'DL', 'DT', 'DD', 'UL', 'LI', 'CODE', 'BUTTON']);
const sentMethods = new Set();
async function loadCard({ openai = null, caps = { serverTools: {}, openLinks: {} } } = {}) {
  const outbox = [], timers = [], listeners = {};
  const parent = { postMessage: (msg) => { const m = JSON.parse(JSON.stringify(msg)); outbox.push(m); if (m.method) sentMethods.add(m.method === 'tools/call' ? `tools/call:${m.params?.name}` : m.method); } };
  const root = new El('main');
  const sandbox = {
    document: { getElementById: (id) => (id === 'root' ? root : null), createElement: (t) => new El(t), documentElement: { scrollHeight: 420, scrollWidth: 600 } },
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
  const deliver = async (data) => { listeners.message({ source: parent, data }); await flush(); await flush(); };
  const reqs = (method) => outbox.filter((m) => m.method === method && m.id !== undefined);
  const answer = async (msg, result) => deliver({ jsonrpc: '2.0', id: msg.id, result });
  await answer(outbox.find((m) => m.method === 'ui/initialize'), { protocolVersion: '2026-01-26', hostCapabilities: caps, hostInfo: { name: 'test-host', version: '1' } });
  const fireTimers = (ms) => { for (const t of timers) if (t.live && t.ms === ms) { t.live = false; t.fn(); } };
  const buttons = () => { const b = []; walk(root, (e) => { if (e.tagName === 'BUTTON') b.push(e); }); return b; };
  // a click on "Open decision page": the card first asks approval_status; answer that call with `fresh` (a result
  // object, or { error } for a JSON-RPC error); returns the status request the click sent
  const clickPage = async (fresh) => {
    const before = reqs('tools/call').length;
    buttons().find((b) => b.textContent === 'Open decision page').click();
    await flush();
    const st = reqs('tools/call').slice(before).find((m) => m.params?.name === 'approval_status');
    if (st && fresh && fresh.error) await deliver({ jsonrpc: '2.0', id: st.id, error: fresh.error });
    else if (st && fresh !== undefined) await answer(st, fresh);
    return st;
  };
  return { outbox, root, deliver, reqs, answer, fireTimers, clickPage, html: () => serialize(root), text: () => root.textContent, buttons };
}
const statusResult = (m) => ({ content: [{ type: 'text', text: '{}' }], _meta: { [CARD_META_KEY]: m } });
const toolResult = (m) => ({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: statusResult(m) });
{
  const v = await loadCard();
  await v.deliver(toolResult(m1));
  const pageBtn = v.buttons().find((b) => b.textContent === 'Open decision page');
  const host = new URL(page1.url).host;
  check('card shows the payment: amount, recipient, chain, reason, and the decision host', /\$30\.00/.test(v.text()) && v.text().includes(p1.to) && /base-sepolia/.test(v.text()) && /per-transaction limit/.test(v.text()) && v.text().includes(host));
  check('card shows an "Open decision page" button that names the host, and says opening it approves nothing', Boolean(pageBtn) && pageBtn.attrs.title === `Opens ${host}` && /Opening it approves nothing/.test(v.text()) && /owner passphrase/.test(v.text()));
  check('no request to open anything before a click', v.reqs('ui/open-link').length === 0);
  const st = await v.clickPage();
  check('a click first asks approval_status for this request, and opens nothing before the answer', st && same(st.params, { name: 'approval_status', arguments: { approval_id: m1.id } }) && v.reqs('ui/open-link').length === 0);
  if (st) await v.answer(st, statusResult(m1));
  const open = v.reqs('ui/open-link');
  check('after a pending answer with a page, exactly one ui/open-link with exactly that decision-page URL', open.length === 1 && same(open[0].params, { url: page1.url }));
  check('no button approves, denies or confirms; the card still says it cannot approve', v.buttons().every((b) => !/approve|deny|confirm|sign/i.test(b.textContent)) && /cannot approve or deny/.test(v.text()));
  let tags = true, attrs = true;
  walk(v.root, (e) => { if (!ALLOWED_TAGS.has(e.tagName)) tags = false; if (Object.keys(e.attrs).some((k) => !['type', 'title', 'dir'].includes(k))) attrs = false; });
  check('only fixed element types, no links, no attributes besides type, title and dir', tags && attrs);
}
{
  const v = await loadCard();
  await v.deliver(toolResult(evilModel));
  const html = v.html();
  check('card escapes the merchant, summary and reason (text only, no element)', html.includes('&lt;img src=x onerror=alert(1)&gt;') && html.includes('&lt;script&gt;alert(2)&lt;/script&gt;') && html.includes('&lt;svg onload=alert(3)&gt;') && !/<img|<script|<svg|<form/i.test(html));
  check('x402 card labels the merchant and shows the network', /Merchant \(pays to\)/.test(v.text()) && v.text().includes('Chainbase'));
}
{
  // URLs the card must never open, even if they reached it in the data
  const tok = new URL(page1.url).searchParams.get('t');
  const bad = [
    'javascript:alert(1)//', `javascript:alert(1)//${BASE}/decide?t=${tok}`, `data:text/html,<script>alert(1)</script>`, `http://leeway.example.com/decide?t=${tok}`,
    `https://user:pass@leeway.example.com/decide?t=${tok}`, `https://leeway.example.com/decide?t=${tok}&x=1`, `https://leeway.example.com/decide?t=${tok}#x`,
    `https://leeway.example.com/approve?t=${tok}`, `https://leeway.example.com/decide?t=${tok}"><img src=x>`, `https://lеeway.example.com/decide?t=${tok}`,
    `https://leeway.example.com/decide?t=${tok}\n`, ` https://leeway.example.com/decide?t=${tok}`, `HTTPS://leeway.example.com/decide?t=${tok}`, `//leeway.example.com/decide?t=${tok}`,
  ];
  let opened = 0, buttons = 0;
  for (const url of bad) {
    const v = await loadCard();
    await v.deliver(toolResult({ ...m1, decide: { tg_url: null, page: { url, expires_at: page1.expires_at } } }));
    for (const b of v.buttons()) { if (b.textContent === 'Open decision page') buttons++; b.click(); }
    await flush();
    opened += v.reqs('ui/open-link').length;
  }
  check(`the card refuses ${bad.length} malformed or foreign decision-page URLs: no button, nothing opened`, opened === 0 && buttons === 0);
  check('the server pattern refuses the same URLs', bad.every((u) => !DECIDE_PAGE_RE.test(u)));
  const v = await loadCard();
  await v.deliver(toolResult({ ...m1, decide: { tg_url: null, page: { url: page1.url, expires_at: new Date(Date.now() - 1000).toISOString() } } }));
  check('an expired link shows no button and asks for a refresh', !v.buttons().some((b) => b.textContent === 'Open decision page') && /link expired/.test(v.text()));
  let noExp = 0;
  for (const expires_at of [undefined, null, '', 'soon']) {
    const vx = await loadCard();
    await vx.deliver(toolResult({ ...m1, decide: { tg_url: null, page: { url: page1.url, expires_at } } }));
    if (vx.buttons().some((b) => b.textContent === 'Open decision page')) noExp++;
  }
  check('a page without a valid expiry (missing, null, empty, not a date) shows no button', noExp === 0, String(noExp));
  const vi = await loadCard();
  await vi.deliver(toolResult({ ...m1, status: 'approved', decide: { tg_url: null, page: { url: page1.url, expires_at: page1.expires_at } } }));
  check('a decided request shows no decision-page button', !vi.buttons().some((b) => b.textContent === 'Open decision page'));
  const vt = await loadCard();
  await vt.deliver(toolResult({ ...m1, type: 'intent', id: 'M' + m1.id, decide: { tg_url: null, page: { url: page1.url, expires_at: page1.expires_at } } }));
  check('an intent card never shows a decision-page button (links are for approvals only)', !vt.buttons().some((b) => b.textContent === 'Open decision page'));
  const opened2 = [];
  const vf = await loadCard({ openai: { openExternal: (x) => opened2.push(x) } });
  await vf.deliver(toolResult(m1));
  await vf.clickPage(statusResult(m1));
  await vf.deliver({ jsonrpc: '2.0', id: vf.reqs('ui/open-link')[0].id, error: { code: -32601, message: 'no' } });
  check('without ui/open-link the card falls back to openExternal with the same URL', same(opened2, [{ href: page1.url }]));
  // a refusal or any other error: no fallback opener, and the token URL is never shown
  const tok1 = new URL(page1.url).searchParams.get('t');
  const outcomes = [];
  for (const [label, answer] of [
    ['user refused', { error: { code: -32000, message: 'User denied the link' } }],
    ['host policy refused', { error: { code: 4001, message: 'blocked by policy' } }],
    ['no error code', { error: { message: 'failed' } }],
    ['isError result', { result: { isError: true } }],
    ['timeout', null],
  ]) {
    const calls = [];
    const v = await loadCard({ openai: { openExternal: (h) => calls.push(h) } });
    await v.deliver(toolResult(m1));
    await v.clickPage(statusResult(m1));
    const req = v.reqs('ui/open-link')[0];
    if (answer) await v.deliver({ jsonrpc: '2.0', id: req.id, ...answer });
    else { v.fireTimers(20000); await flush(); await flush(); }
    outcomes.push({ label, ok: calls.length === 0 && !v.text().includes(tok1) && !v.text().includes('/decide?t=') && /not opened/.test(v.text()) });
  }
  check('a refused or failed ui/open-link (user refusal, host policy, other errors, an error result, a timeout): no openExternal fallback and the token URL is never printed', outcomes.every((o) => o.ok), outcomes.filter((o) => !o.ok).map((o) => o.label).join(', '));
  const vn = await loadCard();
  await vn.deliver(toolResult(m1));
  await vn.clickPage(statusResult(m1));
  await vn.deliver({ jsonrpc: '2.0', id: vn.reqs('ui/open-link')[0].id, error: { code: -32601, message: 'Method not found' } });
  check('only a host without ui/open-link and without an opener (method not found) gets the URL as text, to open by hand', vn.text().includes(page1.url) && /cannot open links/.test(vn.text()));
  // the page comes only from the fresh answer to the click
  const tokOf = (u) => new URL(u).searchParams.get('t');
  const url2 = page1.url.slice(0, -1) + (page1.url.endsWith('A') ? 'B' : 'A');
  const fresh = [];
  for (const [label, answerWith, want] of [
    ['a newer page', statusResult({ ...m1, decide: { tg_url: null, page: { url: url2, expires_at: page1.expires_at } } }), url2],
    ['no page in the answer', statusResult({ ...m1, decide: { tg_url: null } }), null],
    ['no decide at all', statusResult({ ...m1, decide: undefined }), null],
    ['decided meanwhile', statusResult({ ...m1, status: 'approved' }), null],
    ['an expired page', statusResult({ ...m1, decide: { tg_url: null, page: { url: url2, expires_at: new Date(Date.now() - 1000).toISOString() } } }), null],
    ['a malformed page', statusResult({ ...m1, decide: { tg_url: null, page: { url: 'https://user:pass@leeway.example.com/decide?t=' + tokOf(page1.url), expires_at: page1.expires_at } } }), null],
    ['another request', statusResult({ ...m1, id: '0123456789ABCDEF' }), null],
    ['an error result', { isError: true, content: [{ type: 'text', text: 'x' }] }, null],
    ['a JSON-RPC error', { error: { code: -32000, message: 'no' } }, null],
  ]) {
    const v = await loadCard();
    await v.deliver(toolResult(m1));
    await v.clickPage(answerWith);
    const open = v.reqs('ui/open-link');
    const ok = want ? open.length === 1 && same(open[0].params, { url: want }) : open.length === 0 && /nothing was opened/.test(v.text()) && !v.text().includes('/decide?t=');
    fresh.push({ label, ok });
  }
  check('a click opens only the page in the fresh approval_status answer: a newer page is opened instead of the shown one; no page, decided, expired, malformed, another request or an error opens nothing', fresh.every((x) => x.ok), fresh.filter((x) => !x.ok).map((x) => x.label).join(', '));
  {
    const v = await loadCard();
    await v.deliver(toolResult({ ...m1, decide: { tg_url: 'https://t.me/LeewayTestBot', page: page1 } }));
    const had = v.buttons().some((b) => b.textContent === 'Open decision page');
    v.fireTimers(5000);
    await flush();
    const rq = v.reqs('tools/call').find((m) => m.params?.name === 'approval_status');
    if (rq) await v.answer(rq, statusResult({ ...m1, decide: undefined }));
    check('a refresh whose answer has no decision page drops the page shown before (the Telegram link stays)', had && Boolean(rq) && !v.buttons().some((b) => b.textContent === 'Open decision page') && v.buttons().some((b) => b.textContent === 'Open Telegram'));
  }
  {
    const v = await loadCard({ caps: { openLinks: {} } });
    await v.deliver(toolResult(m1));
    check('a host that cannot call server tools (no way to check first) shows no decision-page button', !v.buttons().some((b) => b.textContent === 'Open decision page') && /cannot check the request before opening/.test(v.text()) && !v.text().includes('/decide?t='));
  }
  const allowed = new Set(['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/size-changed', 'ui/open-link', 'tools/call:approval_status', 'tools/call:intent_status']);
  check('across every scenario the card sent only initialize, initialized, size-changed, open-link and the read-only status calls (never ui/message or ui/update-model-context)', [...sentMethods].every((x) => allowed.has(x)), [...sentMethods].join(', '));
}

/* ================= doctor ================= */
{
  const { doctor } = await import('../src/console.js');
  const rows = async (mode) => { const out = []; await doctor({ env: { ...process.env, LEEWAY_MCP_APPS: mode }, out: (s) => out.push(String(s)) }); return out.join('\n'); };
  check('doctor names the preview when it is on, and says nothing about it with on or off', /approval card decision page \(preview\)/.test(await rows('preview')) && !/approval card decision page/.test(await rows('on')) && !/approval card decision page/.test(await rows('')));
  // review 1.5.0 P3: the card's fix line points to the README section, and with a working card page the approval-channel
  // row names it instead of "CLI only"
  const pv = await rows('preview');
  const rowOf = (out, label) => out.split('\n').find((l) => l.includes(` ${label} `)) ?? '';
  const cardOk = /✓ approval card decision page/.test(pv);
  check('doctor, card page working: the approval-channel row names the decision page from the card, not "CLI only"', !cardOk || (/your own decision page from the MCP Apps card \(preview\)/.test(rowOf(pv, 'approval channel')) && !/CLI only/.test(rowOf(pv, 'approval channel'))), rowOf(pv, 'approval channel') + ' || ' + rowOf(pv, 'approval card decision page'));
  check('doctor, card page working in this test setup (so the row above was really checked)', cardOk, rowOf(pv, 'approval card decision page'));
  const onRow = rowOf(await rows('on'), 'approval channel');
  check('doctor, read-only card (on): the approval-channel row does not claim a decision page', !/decision page from/.test(onRow), onRow);
  const base0 = process.env.LEEWAY_DECISION_BASE_URL;
  process.env.LEEWAY_DECISION_BASE_URL = 'https://owner:pw@leeway.example.com';
  const broken = await rows('preview');
  process.env.LEEWAY_DECISION_BASE_URL = base0;
  const fixLine = broken.split('\n').find((l, i, a) => /fix:/.test(l) && /approval card decision page/.test(a[i - 1] ?? '')) ?? '';
  check('doctor, card page not shown: the fix line points to the README section; the approval-channel row is not the decision page', /"Decision page from the card" in the README/.test(fixLine) && !/decision page from the MCP Apps card/.test(rowOf(broken, 'approval channel')), fixLine + ' || ' + rowOf(broken, 'approval channel'));
}

ds.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
