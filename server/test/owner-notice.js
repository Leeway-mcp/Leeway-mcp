// Owner security warnings reach a person (1.9.0): an unconfirmed owner key is sent to every configured owner channel
// (here Slack and the webhook, as `owner_security`) at most once a day; the first tool result of each MCP session carries
// an owner notice the agent can pass on; the radar daily digest has an owner line. A confirmed key sends nothing; a
// self-declared one (LEEWAY_OWNER=self) gets its own notice. Offline: the channels are local sinks, Telegram a mock.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-owner-notice-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const PASS = 'correct horse battery staple';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };

// one local sink for Slack and the webhook: every POST body, by path
const posts = [];
const sink = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { posts.push({ path: req.url, body: b }); res.writeHead(200); res.end('ok'); }); });
await new Promise((ok) => sink.listen(0, '127.0.0.1', ok));
const port = sink.address().port;
const hooks = () => posts.filter((p) => p.path === '/hook').map((p) => { try { return JSON.parse(p.body); } catch { return {}; } });
const slacks = () => posts.filter((p) => p.path === '/slack').map((p) => p.body);

const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', TG_MOCK_STATE: path.join(h, 'tg-mock.json'), LEEWAY_WEBHOOK_ALLOW_LOOPBACK: 'on', LEEWAY_APPROVAL_WEBHOOK: `http://127.0.0.1:${port}/hook`, LEEWAY_SLACK_WEBHOOK_URL: `http://127.0.0.1:${port}/slack`, ...extra } };
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
// a session: two tool calls; returns every content item of both results
async function session(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'owner-notice', version: '1' });
  try {
    await client.connect(transport);
    const a = await client.callTool({ name: 'my_budget', arguments: {} });
    const b = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 1200)); // the start alerts go out asynchronously
    return { err, first: a.content.map((c) => c.text), second: b.content.map((c) => c.text) };
  } catch (e) { return { err: `${err}\n${e.message}`, first: [], second: [] }; } finally { await client.close().catch(() => {}); }
}
const makeKey = (H) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);

/* ---------- an unconfirmed owner key: channels, the tool notice, once a day ---------- */
{
  const H = scratch('unconfirmed');
  await session(H.env);
  const k = makeKey(H);
  const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  posts.length = 0;
  const s = await session(pin);
  const sec = hooks().filter((h) => h.type === 'owner_security');
  check('the webhook gets an owner_security event for the unconfirmed key, with its label', sec.length === 1 && sec[0].event === 'owner_key_unconfirmed' && sec[0].owner?.label === 'unconfirmed' && sec[0].owner?.probation === true, JSON.stringify(hooks().map((h) => h.type)));
  check('... Slack gets it too ("owner security")', slacks().some((b) => /owner security/.test(b) && /unconfirmed \(probation\)/.test(b)), slacks().map((b) => b.slice(0, 80)).join(' | '));
  const notice = (x) => { try { return JSON.parse(x[0]).owner_notice ?? null; } catch { return 'unparsable'; } };
  check('the first tool result of the session carries the owner notice as an owner_notice field; still one JSON text item', s.first.length === 1 && JSON.parse(s.first[0]).owner?.label === 'unconfirmed' && /^Leeway owner notice: the owner key in force \([0-9A-F:]+\) is unconfirmed and on probation/.test(notice(s.first)), JSON.stringify(s.first.map((t) => String(t).slice(-200))));
  // no Telegram owner chat was anchored before the key: the notice names what works (setup on a fresh state folder, or
  // LEEWAY_OWNER=self), not a Telegram confirmation that cannot happen
  check('... the notice asks the agent to tell the person, and says what they do', /tell the person who runs Leeway/.test(notice(s.first) ?? '') && /leeway-mcp setup/.test(notice(s.first) ?? '') && !/confirm it in the Telegram owner chat/.test(notice(s.first) ?? '') && /AGENT_PROOF/.test(notice(s.first) ?? ''));
  check('... once per session: the second result has no notice', s.second.length === 1 && notice(s.second) === null, String(notice(s.second)));
  posts.length = 0;
  const again = await session(pin);
  check('another start the same day: no second owner_security event (at most once a day), the new session gets the notice again', !hooks().some((h) => h.type === 'owner_security') && notice(again.first) !== null, JSON.stringify(hooks().map((h) => h.type)));
  const later = script(pin, `const T = await import('SRC/ownertrust.js'); const k = T.keyTag(${JSON.stringify(k.publicKey)});
    console.log(JSON.stringify({ now: T.alertDue('owner_security', k, { record: false }), tomorrow: T.alertDue('owner_security', k, { record: false, now: Date.now() + 25 * 3600_000 }) }));`);
  check('... and it is due again after 24 hours', later.now === false && later.tomorrow === true, JSON.stringify(later));
  // the radar daily digest
  const r = script(pin, `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const R = await import('SRC/radar.js');
    T.applyOwnerStateWithTrust(O.evaluateOwnerState()); const d = R.digestMessage({}); console.log(JSON.stringify({ text: d.text, owner: d.webhook.owner }));`);
  check('the radar daily digest has an owner line and an owner field while the key is unconfirmed', /Owner: owner key unconfirmed \(probation\)/.test(String(r.text)) && r.owner?.label === 'unconfirmed', JSON.stringify(r).slice(0, 300));
  // the security event skips Telegram when Telegram gets the Confirm message of its own
  const n = script({ ...pin, LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' }, `const N = await import('SRC/notify.js');
    const all = await N.notifyOwner({ html: '<b>x</b>', webhook: null }); const noTg = await N.notifyOwner({ html: '<b>x</b>', webhook: null, telegram: false });
    console.log(JSON.stringify({ all, noTg }));`);
  check('notifyOwner with telegram: false leaves Telegram out (it got the Confirm message of its own)', n.all?.includes('telegram') && Array.isArray(n.noTg) && !n.noTg.includes('telegram'), JSON.stringify(n));
}

/* ---------- the MCP spend firewall (gateway) session carries the notice too (hands-on review 1.9.0, P3) ---------- */
{
  const H = scratch('gateway');
  await session(H.env);
  const k = makeKey(H);
  const UPF = path.join(H.h, 'upstreams.json'), ULOG = path.join(H.h, 'upstream-calls.jsonl');
  const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey, LEEWAY_UPSTREAMS_FILE: UPF, MOCK_UPSTREAM_LOG: ULOG };
  await session(pin);
  const MOCKUP = path.resolve('test/fixtures/mock-wallet-upstream.mjs');
  const a = script(pin, `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const W = await import('SRC/owner.js'); const U = await import('SRC/upstreams.js');
    T.applyOwnerStateWithTrust(O.evaluateOwnerState());
    U.addUpstream({ name: 'w', command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(MOCKUP)}, 'coinbase-wallet-mcp'], env_from: ['MOCK_UPSTREAM_LOG'], tools: { send: { class: 'read' } } }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) });
    console.log(JSON.stringify({ ok: true }));`);
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js', 'gateway'], env: pin, stderr: 'pipe' });
  let gerr = ''; transport.stderr?.on('data', (b) => { gerr += b; });
  const client = new Client({ name: 'owner-notice-gw', version: '1' });
  let first = null, second = null;
  try {
    await client.connect(transport);
    first = await client.callTool({ name: 'w__send', arguments: { recipient: '0x' + '7'.repeat(40), amount: '400', asset: 'USDC', chain: 'base' } });
    second = await client.callTool({ name: 'w__send', arguments: { recipient: '0x' + '7'.repeat(40), amount: '1', asset: 'USDC', chain: 'base' } });
  } catch (e) { gerr += e.message; } finally { await client.close().catch(() => {}); }
  let calls = []; try { calls = fs.readFileSync(ULOG, 'utf8').trim().split('\n').filter(Boolean); } catch { /* none */ }
  const j = (r) => { try { return JSON.parse(r.content[0].text); } catch { return {}; } };
  check('gateway: the first result of the session carries owner_notice (field and _meta), the second does not', a.ok && /^Leeway owner notice/.test(j(first).owner_notice ?? '') && first?._meta?.['leeway/owner_notice'] && second && j(second).owner_notice === undefined, `${JSON.stringify(first ?? gerr.slice(-300)).slice(0, 300)}`);
  check('P1-5: a "send" the unconfirmed key mapped as read is held for the owner, nothing forwarded', j(first).leeway === 'needs_approval' && calls.length === 0, `${JSON.stringify(j(first)).slice(0, 200)} calls=${calls.length}`);
}

/* ---------- a confirmed key sends nothing; a self-declared one says so ---------- */
{
  const F = scratch('first');
  const k = makeKey(F);
  posts.length = 0;
  const s = await session({ ...F.env, LEEWAY_OWNER_PUBKEY: k.publicKey });
  check('a key pinned before the first start (confirmed): no owner_security event and no tool notice', !hooks().some((h) => h.type === 'owner_security') && JSON.parse(s.first[0]).owner_notice === undefined, `${JSON.stringify(hooks().map((h) => h.type))}`);
  const r = script({ ...F.env, LEEWAY_OWNER_PUBKEY: k.publicKey }, `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const R = await import('SRC/radar.js');
    T.applyOwnerStateWithTrust(O.evaluateOwnerState()); const d = R.digestMessage({}); console.log(JSON.stringify({ text: d.text, owner: d.webhook.owner }));`);
  check('... the digest has no owner line (its webhook names the label)', !/Owner:/.test(String(r.text)) && r.owner?.label === 'confirmed', JSON.stringify(r).slice(0, 200));
}
{
  const S = scratch('self');
  await session(S.env);
  const k = makeKey(S);
  posts.length = 0;
  const s = await session({ ...S.env, LEEWAY_OWNER_PUBKEY: k.publicKey, LEEWAY_OWNER: 'self' });
  check('LEEWAY_OWNER=self: no owner_security event; the tool notice says self-declared', !hooks().some((h) => h.type === 'owner_security') && /LEEWAY_OWNER=self is set/.test(JSON.parse(s.first[0]).owner_notice ?? ''), `${JSON.stringify(hooks().map((h) => h.type))} ${JSON.stringify(s.first.map((t) => String(t).slice(0, 60)))}`);
}

sink.close();
console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* left for inspection */ }
process.exit(failed ? 1 : 0);
