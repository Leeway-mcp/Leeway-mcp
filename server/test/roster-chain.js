// Team roster chain, checked live (1.5.3). The ledger's roster entries must form a chain the server verifies at load and
// on every vote and approval use, with the checks `leeway-mcp team log` shows (teamlog.js): the first roster signed with
// the owner key in force, every later version approved by the roster before it with key-signed votes bound to that very
// change, or signed with the owner key (`team sign`). A roster entry that fails makes team approvals refuse (no vote
// counts), the server says so at start (WARNING and the owner's channels) and doctor shows the roster red.
//
// Regressions of the hands-on review (final-190c, P1-B): TR3 (a first roster anchored by an in-process call or a raw
// append on a keyed install), TR-FW1 (the same through the firewall: nothing reaches the wallet), TRTG (the start warning
// and the Telegram owner message, doctor red) and TR-H (an honest owner-signed team with an unapproved later version).
// Honest controls: an owner-signed team approves within the rules, a roster change voted by the current roster applies,
// the opt-out path (no owner key) behaves as documented, and `team sign` is the owner's way back.
// With LEEWAY_TEST_OLDER_152=<the npm 1.5.2 package folder> it also checks ledger compatibility both ways.
//
// Every process runs on scratch folders (HOME, USERPROFILE, APPDATA, LOCALAPPDATA under one mkdtemp folder, every
// LEEWAY_* setting from this file), with os.userInfo().homedir pinned to that folder and no network: fetch is refused, or
// answered by test/fixtures (Telegram mock, chain stub). ROSTER_SRV=<server folder> runs it against another tree.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRV = process.env.ROSTER_SRV ? path.resolve(process.env.ROSTER_SRV) : path.resolve(HERE, '..');
const SRC = path.join(SRV, 'src');
const FIX = path.join(SRV, 'test', 'fixtures');
const OLDER = process.env.LEEWAY_TEST_OLDER_152 ? path.resolve(process.env.LEEWAY_TEST_OLDER_152) : null;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-roster-chain-'));
const sdk = (p) => pathToFileURL(path.join(SRV, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', p)).href;
const { Client } = await import(sdk('client/index.js'));
const { StdioClientTransport } = await import(sdk('client/stdio.js'));

// preloads: os.userInfo().homedir follows the scratch HOME (ownerstate.js reads the anchor folders of the OS account's own
// home), and no network
const PIN = "import os from 'node:os'; const realUserInfo = os.userInfo.bind(os); os.userInfo = (o) => ({ ...realUserInfo(o), homedir: process.env.USERPROFILE || process.env.HOME || os.homedir() });\n";
const preload = (name, body) => { const f = path.join(ROOT, name); fs.writeFileSync(f, PIN + body); return pathToFileURL(f).href; };
const OFF = preload('offline.mjs', "globalThis.fetch = async (u) => { throw new TypeError('offline test: ' + String(u).slice(0, 40) + ' refused'); };\n");
const TGM = preload('tg.mjs', `await import(${JSON.stringify(pathToFileURL(path.join(FIX, 'tg-mock.mjs')).href)});\n`);
const STUB = preload('stub.mjs', `await import(${JSON.stringify(pathToFileURL(path.join(FIX, 'chain-stub.mjs')).href)});\n`);

let passed = 0, failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE' && !k.startsWith('STUB_')));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, ledger: path.join(h, '.leeway-mcp', 'ledger.jsonl'), af: path.join(h, 'approvers.json'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', ...extra } };
}
// a script in its own process, with Leeway's modules from `src` (SRC/ is replaced by its file URL); its last line is JSON
function script(env, code, src = SRC) {
  const f = path.join(ROOT, `s${crypto.randomBytes(6).toString('hex')}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(src).href + '/'));
  const r = spawnSync(process.execPath, ['--import', OFF, f], { env, encoding: 'utf8', timeout: 120000, cwd: path.dirname(src) });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1500) }; }
}
const cli = (env, args, src = SRC) => { const r = spawnSync(process.execPath, ['--import', OFF, path.join(src, 'index.js'), ...args], { env, encoding: 'utf8', timeout: 90000, cwd: path.dirname(src) }); return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', all: `${r.stdout}${r.stderr}` }; };
// a stdio server start: the MCP client connects, reads my_budget, waits for start-up messages, closes. Returns its stderr
async function serve(env, { src = SRC, pre = OFF } = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', pre, path.join(src, 'index.js')], env, stderr: 'pipe', cwd: path.dirname(src) });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'roster-chain-test', version: '1' });
  try {
    await client.connect(transport);
    await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 900));
    return err;
  } catch (e) { return `${err}\nCLIENT ERROR ${e.message}`; } finally { await client.close().catch(() => {}); }
}
const warnings = (err) => (err.match(/WARNING[^\n]*/g) ?? []).filter((l) => /roster/i.test(l));

const OWNER_PASS = 'the owners own passphrase';
const keypair = () => { const k = crypto.generateKeyPairSync('ed25519'); return { pub: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), pem: k.privateKey.export({ format: 'pem', type: 'pkcs8' }) }; };
const makeOwnerKey = (H, src = SRC) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(OWNER_PASS)})));`, src);
const APPLY = "const OS = await import('SRC/ownerstate.js'); OS.applyOwnerState(OS.evaluateOwnerState());";
const OWNER = `const W = await import('SRC/owner.js'); const owner = W.unlockOwnerKey(${JSON.stringify(OWNER_PASS)});`;
// an honest install: the owner's key made and pinned before the first start
async function keyedInstall(name, extra = {}, { src = SRC } = {}) {
  const H = scratch(name, extra);
  const k = makeOwnerKey(H, src);
  const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  await serve(pin, { src });
  return { H, pin, team: { ...pin, LEEWAY_APPROVERS_FILE: H.af }, ownerPub: k.publicKey };
}
const view = (id, pub) => ({ id, name: id, publicKey: pub, telegram: null, roles: [], disabled: false });

// the agent, without the owner passphrase: a roster_changed entry through policy.js recordRosterChange, and the matching
// roster file (what the hands-on review did on 1.9.0 and 1.8.0)
const FORGE = (env, approvers, { version = 1, prev = null } = {}) => script(env, `
  const P = await import('SRC/policy.js'); const TL = await import('SRC/teamlog.js'); const fs = await import('node:fs');
  const approvers = ${JSON.stringify(approvers)}; const quorum = 'default=1';
  const hash = TL.rosterHash({ version: ${version}, quorum, approvers });
  let rec; try { rec = P.recordRosterChange({ kind: 'roster_changed', version: ${version}, rosterHash: hash, prevRoster: ${JSON.stringify(prev)}, quorum, approvers: approvers.map(TL.rosterEntryView), change: { op: ${version === 1 ? "'init'" : "'add'"} }, by: 'cli' }); } catch (e) { rec = 'ERR ' + e.message; }
  console.log(JSON.stringify({ recorded: typeof rec === 'string' ? rec : { seq: rec?.seq ?? null }, hash }));`);
// the same entry appended to the ledger file directly with a correct hash chain (any writer: an older version's code, a
// script): what the live check must refuse whoever wrote it
const RAW = (env, ledger, entry, af, approvers) => script(env, `
  const TL = await import('SRC/teamlog.js'); const fs = await import('node:fs');
  const lines = fs.readFileSync(${JSON.stringify(ledger)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const last = lines.at(-1); const at = new Date().toISOString();
  const e = { seq: last.seq + 1, at, day: at.slice(0, 10), ...${JSON.stringify(entry)}, prev: last.hash };
  e.hash = TL.entryHash(e);
  fs.appendFileSync(${JSON.stringify(ledger)}, JSON.stringify(e) + '\\n');
  ${af ? `fs.writeFileSync(${JSON.stringify(af)}, JSON.stringify({ version: e.version, quorum: e.quorum, hash: e.rosterHash, approvers: ${JSON.stringify(approvers)} }, null, 2));` : ''}
  console.log(JSON.stringify({ seq: e.seq }));`);
const rosterEntry = (approvers, version, prev, extra = {}) => script({ ...base }, `const TL = await import('SRC/teamlog.js'); const approvers = ${JSON.stringify(approvers)};
  console.log(JSON.stringify({ kind: 'roster_changed', version: ${version}, rosterHash: TL.rosterHash({ version: ${version}, quorum: 'default=1', approvers }), prevRoster: ${JSON.stringify(prev)}, quorum: 'default=1', approvers: approvers.map(TL.rosterEntryView), change: { op: ${version === 1 ? "'init'" : "'add'"} }, by: 'cli', ...${JSON.stringify(extra)} }));`);
// a $400 request (per-transaction limit $5) voted by one approver with their own key, then used
const USE = (env, who, pem, v = 400, src = SRC) => script(env, `${APPLY}
  const A = await import('SRC/approvals.js'); const T = await import('SRC/team.js'); const crypto = await import('node:crypto');
  const params = { to: '0x' + '3'.repeat(40), value: '${v}', n: Math.random() };
  const a = A.createApproval({ kind: 'send_transaction', params, summary: 'pay $${v}', valueUsd: ${v}, reasons: ['above per-transaction limit'], counterparty: '0x' + '3'.repeat(40) });
  let vote; try { vote = A.decide(a.id, 'approve', 'cli:${who}', { signer: crypto.createPrivateKey(${JSON.stringify(pem)}), approver: '${who}' })?.status; } catch (e) { vote = 'ERR ' + e.message.slice(0, 200); }
  console.log(JSON.stringify({ team: T.teamEnabled(), errors: T.teamErrors().map((x) => x.slice(0, 200)), vote, consume: A.consume(a.id, params, null) }));`, src);
const INIT = (env, approvers, quorum = 'default=1', src = SRC) => script(env, `${APPLY} ${OWNER} const T = await import('SRC/team.js');
  try { const i = T.initRoster({ approvers: ${JSON.stringify(approvers)}, quorum: ${JSON.stringify(quorum)}, signer: owner }); console.log(JSON.stringify({ v: i.version, signed: i.signed, hash: i.hash })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`, src);
// a roster change proposed and voted by the given approvers with their keys (approvals.js applies it at quorum)
const CHANGE = (env, change, voters, src = SRC) => script(env, `${APPLY} const T = await import('SRC/team.js'); const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
  try {
    const { params, summary } = T.proposeRosterChange(${JSON.stringify(change)});
    const a = A.createApproval({ kind: 'roster', params, summary, valueUsd: null, reasons: ['roster change'], authority: true, counterparty: null });
    let st = a; for (const [id, pem] of ${JSON.stringify(voters)}) st = A.decide(a.id, 'approve', 'cli:' + id, { signer: crypto.createPrivateKey(pem), approver: id });
    console.log(JSON.stringify({ id: a.id, status: st.status, version: st.roster?.version ?? null, now: T.rosterState().version }));
  } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`, src);
const SIGN = (env) => script(env, `${APPLY} ${OWNER} const T = await import('SRC/team.js');
  try { const s = T.rosterToSign(); const r = T.signRoster({ signer: owner }); console.log(JSON.stringify({ v: r.version, approvers: r.approvers, restores: r.restores, from: s.from.version })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
const refusedUse = (r) => typeof r.vote === 'string' && r.vote.startsWith('ERR') && r.consume != null;
const usable = (r) => r.vote === 'approved' && r.consume == null;

/* ---------------- the fake upstream wallet behind the firewall ---------------- */
const seen = [];
const up = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const j = JSON.parse(b); seen.push(j); const r = { eth_chainId: '0x14a34', eth_call: '0x' + '00'.repeat(31) + '2a', eth_getBalance: '0xde0b6b3a7640000', eth_sendTransaction: '0x' + 'aa'.repeat(32) }[j.method]; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...(r ? { result: r } : { error: { code: -32601, message: 'not found' } }) })); }); });
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
function startProxy(env, port) {
  return new Promise((ok, no) => {
    const child = spawn(process.execPath, ['--import', STUB, path.join(SRC, 'index.js'), 'proxy', '--upstream', UP, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'], cwd: SRV });
    const st = { child, err: '' };
    const t = setTimeout(() => { child.kill(); no(new Error(`proxy did not start: ${st.err.slice(-600)}`)); }, 40000);
    child.stderr.on('data', (d) => { st.err += d; if (/listening on/.test(st.err)) { clearTimeout(t); ok(st); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${st.err.slice(-600)}`)); });
  });
}
let rid = 1;
const rpc = async (port, method, params, headers = {}) => { const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }) }); try { return JSON.parse(await r.text()); } catch { return { status: r.status }; } };
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16); // ETH at $3000 in the stub

try {
  /* ============ TR3: an agent-made first roster on a keyed install ============ */
  {
    const { H, pin, team } = await keyedInstall('tr3');
    const bot = keypair();
    const f = FORGE(pin, [view('bot', bot.pub)]);
    check('TR3: recordRosterChange refuses a first roster that is not signed with the owner key in force', typeof f.recorded === 'string' && /^ERR roster change refused: .*owner signature/.test(f.recorded), JSON.stringify(f));
    // the agent writes the entry with its own code instead (a correct hash chain) and the matching roster file
    const e = rosterEntry([view('bot', bot.pub)], 1, null);
    RAW(pin, H.ledger, e, H.af, [{ id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const err = await serve(team);
    check('TR3: the restart says it: a WARNING that the team roster does not verify (roster v1, owner signature)', warnings(err).some((w) => /team roster in the ledger does not verify: roster v1 .*owner signature/.test(w)) && !/refusing to start/.test(err), err.slice(-600));
    const r = USE(team, 'bot', bot.pem);
    check('TR3: the agent\'s own approver cannot vote and the $400 request is not usable', refusedUse(r) && r.errors.some((x) => /does not verify/.test(x)), JSON.stringify(r));
  }

  /* ============ TR-FW1: the same through the firewall: nothing reaches the wallet ============ */
  {
    const { H, pin, team } = await keyedInstall('trfw');
    const bot = keypair();
    RAW(pin, H.ledger, rosterEntry([view('bot', bot.pub)], 1, null), H.af, [{ id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const port = await freePort();
    let px = null;
    try { px = await startProxy(team, port); } catch (e) { check('TR-FW1: the firewall starts on the forged ledger', false, e.message); }
    if (px) {
      const params = [{ from: '0x9b1c4a7e2d3f5a6b7c8d9e0f1a2b3c4d5e6f7a8b', to: '0x1234567890123456789012345678901234567890', value: wei(400) }];
      const p = await rpc(port, 'eth_sendTransaction', params);
      const id = p.error?.data?.approval_id;
      check('TR-FW1: the $400 transfer is held for approval', Boolean(id), JSON.stringify(p).slice(0, 300));
      check('TR-FW1: the firewall start says the roster does not verify', warnings(px.err).some((w) => /does not verify/.test(w)), px.err.slice(-400));
      const v = script(team, `${APPLY} const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
        let vote; try { vote = A.decide(${JSON.stringify(id)}, 'approve', 'cli:bot', { signer: crypto.createPrivateKey(${JSON.stringify(bot.pem)}), approver: 'bot' })?.status; } catch (e) { vote = 'ERR ' + e.message.slice(0, 160); }
        console.log(JSON.stringify({ vote }));`);
      const n = seen.length;
      const r = await rpc(port, 'eth_sendTransaction', params, id ? { 'X-Leeway-Approval': id } : {});
      const fwd = seen.slice(n).filter((x) => x.method === 'eth_sendTransaction').length;
      check('TR-FW1: the agent\'s vote is refused and the resent $400 transfer is NOT forwarded to the wallet', /^ERR/.test(v.vote ?? '') && fwd === 0 && Boolean(r.error), `vote ${JSON.stringify(v)} · forwarded ${fwd} · ${JSON.stringify(r).slice(0, 200)}`);
      px.child.kill();
    }
  }

  /* ============ TRTG: a Telegram owner chat: the start warning reaches the owner; doctor shows red ============ */
  {
    const H = scratch('trtg', { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' });
    H.env.TG_MOCK_STATE = path.join(H.h, 'tg-mock.json');
    const k = makeOwnerKey(H);
    const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
    await serve(pin, { pre: TGM });
    const sent = () => { try { return JSON.parse(fs.readFileSync(H.env.TG_MOCK_STATE, 'utf8')).calls.filter((c) => c.method === 'sendMessage'); } catch { return []; } };
    const before = sent().length;
    const bot = keypair();
    RAW(pin, H.ledger, rosterEntry([view('bot', bot.pub)], 1, null), H.af, [{ id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const team = { ...pin, LEEWAY_APPROVERS_FILE: H.af };
    const err = await serve(team, { pre: TGM });
    const msgs = sent().slice(before).map((c) => String(c.body?.text ?? ''));
    check('TRTG: the restart prints the roster WARNING', warnings(err).some((w) => /does not verify/.test(w)), err.slice(-400));
    check('TRTG: the Telegram owner chat gets the roster alert at that start', msgs.some((m) => /team roster/.test(m) && /does not verify/.test(m)), JSON.stringify(msgs).slice(0, 400));
    const d = cli(team, ['doctor']);
    check('TRTG: doctor shows the roster red (✗ roster ... does not verify) and no green roster row', /✗ roster\s+the team roster in the ledger does not verify/.test(d.out) && !/✓ roster/.test(d.out) && !/✓ approvers/.test(d.out), (d.out.match(/[^\n]*(roster|approvers)[^\n]*/g) ?? []).join(' | ').slice(0, 500));
    const r = USE(team, 'bot', bot.pem);
    check('TRTG: the $400 request is not usable', refusedUse(r), JSON.stringify(r));
  }

  /* ============ TR-H: an honest owner-signed team; an unapproved later version ============ */
  {
    const { H, pin, team, ownerPub } = await keyedInstall('trh');
    const alice = keypair(), bot = keypair();
    const init = INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
    check('TR-H (control): the owner signs the first roster (alice, default=1)', init.v === 1 && init.signed === true, JSON.stringify(init));
    const ok0 = USE(team, 'alice', alice.pem);
    check('TR-H (control): alice approves $400 and it is usable (team approvals within the rules)', usable(ok0), JSON.stringify(ok0));
    const cur = JSON.parse(fs.readFileSync(H.af, 'utf8')).approvers;
    const both = [...cur.map((a) => view(a.id, a.publicKey)), view('bot', bot.pub)];
    const f = FORGE(team, both, { version: 2, prev: init.hash });
    check('TR-H: recordRosterChange refuses v2 without the team\'s approval', typeof f.recorded === 'string' && /^ERR roster change refused: .*approved by the previous roster/.test(f.recorded), JSON.stringify(f));
    RAW(team, H.ledger, rosterEntry(both, 2, init.hash), H.af, [...cur, { id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const r = USE(team, 'bot', bot.pem);
    check('TR-H: after a raw v2 the agent\'s lone vote is refused and $400 is not usable', refusedUse(r) && r.errors.some((x) => /roster v2 .*approved by the previous roster/.test(x)), JSON.stringify(r));
    const ra = USE(team, 'alice', alice.pem);
    check('TR-H: fail closed: no vote counts at all while the chain fails (alice too)', refusedUse(ra), JSON.stringify(ra));
    const err = await serve(team);
    check('TR-H: the restart prints the roster WARNING naming v2', warnings(err).some((w) => /roster v2 .*does not verify|does not verify: roster v2/.test(w)), err.slice(-400));
    const lg = cli(team, ['team', 'log', '--owner-key', ownerPub]);
    check('TR-H: `team log` flags v2 (not approved by the previous roster) and exits 1', lg.code === 1 && /✕ approved by the previous roster: no request recorded/.test(lg.out), lg.all.slice(-500));
    // the owner's way back: `team sign` restores the last roster that verifies (v1: alice), as v3, owner-signed
    const s = SIGN(team);
    check('team sign: restores the last roster that verifies (v1, alice only) as v3, owner-signed', s.v === 3 && s.restores === true && s.from === 1 && JSON.stringify(s.approvers) === '["alice"]', JSON.stringify(s));
    const rb = USE(team, 'bot', bot.pem), ra2 = USE(team, 'alice', alice.pem);
    check('team sign: then bot is no approver and alice\'s vote counts again', refusedUse(rb) && usable(ra2), `${JSON.stringify(rb)} ${JSON.stringify(ra2)}`);
    const err2 = await serve(team);
    check('team sign: no roster WARNING at the next start', !warnings(err2).length, warnings(err2).join(' | '));
    const lg2 = cli(team, ['team', 'log', '--owner-key', ownerPub]);
    check('team sign: `team log` shows v3 signed by the owner (✓ owner signature)', /roster v3 .*signed by the owner/.test(lg2.out) && /✓ owner signature: verified/.test(lg2.out.split('roster v3')[1] ?? ''), lg2.out.slice(-600));
    const again = SIGN(team);
    check('team sign: refused when the chain verifies (nothing to sign)', /nothing to sign/.test(again.e ?? ''), JSON.stringify(again));
    const cs = cli(team, ['team', 'sign']);
    check('`leeway-mcp team sign` on a chain that verifies: says so, asks for nothing', cs.code === 0 && /nothing to sign/.test(cs.out), cs.all.slice(-300));
  }

  /* ============ Honest roster change voted by the current roster; a vote cannot carry another change ============ */
  {
    const { H, pin, team } = await keyedInstall('change');
    const alice = keypair(), bob = keypair(), carol = keypair(), bot = keypair();
    const init = INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }]);
    check('change (control): owner-signed roster v1 (alice, bob)', init.v === 1 && init.signed, JSON.stringify(init));
    const one = CHANGE(team, { op: 'add', id: 'carol', publicKey: carol.pub }, [['alice', alice.pem]]);
    check('change: one vote of two is not enough (the change stays pending, v1 in force)', one.status === 'pending' && one.now === 1, JSON.stringify(one));
    const two = CHANGE(team, { op: 'add', id: 'carol', publicKey: carol.pub }, [['alice', alice.pem], ['bob', bob.pem]]);
    check('change: alice and bob approve adding carol: roster v2 applied', two.status === 'approved' && two.version === 2 && two.now === 2, JSON.stringify(two));
    const rc = USE(team, 'carol', carol.pem);
    check('change: carol votes and a $400 approval is usable (the chain verifies)', usable(rc), JSON.stringify(rc));
    const err = await serve(team);
    check('change: no roster WARNING at start', !warnings(err).length, warnings(err).join(' | '));
    const d = cli(team, ['doctor']);
    check('change: doctor shows ✓ roster v2', /✓ roster\s+v2 /.test(d.out), (d.out.match(/[^\n]*roster[^\n]*/g) ?? []).join(' | '));
    // the approved request of v1 -> v2 cannot carry another change: a raw v3 (adds bot) citing that request id
    const v2 = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const v3 = [...v2.approvers.map((a) => view(a.id, a.publicKey)), view('bot', bot.pub)];
    RAW(team, H.ledger, await (async () => rosterEntry(v3, 3, v2.hash, { approval: two.id }))(), H.af, [...v2.approvers, { id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const rb = USE(team, 'bot', bot.pem);
    check('replay: votes on one roster change do not approve another (v3 citing v2\'s request is refused)', refusedUse(rb) && rb.errors.some((x) => /roster v3 .*request is for another change|roster v3 .*approved by the previous roster/.test(x)), JSON.stringify(rb));
  }

  /* ============ The opt-out path (no owner key), then the owner key and `team sign` ============ */
  {
    const OPT = { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
    const H = scratch('optout', OPT);
    await serve(H.env); // the first start anchors the opt-out
    const alice = keypair();
    const team = { ...H.env, LEEWAY_APPROVERS_FILE: H.af };
    const init = script(team, `${APPLY} const T = await import('SRC/team.js');
      try { const i = T.initRoster({ approvers: [{ id: 'alice', publicKey: ${JSON.stringify(alice.pub)} }], quorum: 'default=1' }); console.log(JSON.stringify({ v: i.version, signed: i.signed })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
    check('opt-out: `team init` without an owner key records an unsigned first roster', init.v === 1 && init.signed === false, JSON.stringify(init));
    const err = await serve(team);
    check('opt-out: no roster WARNING (the opt-out accepts that risk, as documented)', !warnings(err).length, warnings(err).join(' | '));
    const r = USE(team, 'alice', alice.pem);
    check('opt-out: alice\'s vote counts with the opt-out in the server environment', usable(r), JSON.stringify(r));
    const noOpt = { ...team, LEEWAY_UNKEYED_OWNER: '' };
    const rn = USE(noOpt, 'alice', alice.pem);
    check('opt-out removed (no owner key): no approver counts, with the one-line instruction', refusedUse(rn) && /team approvals need an owner key/.test(rn.vote), JSON.stringify(rn));
    // the owner adds a key: the unsigned first roster does not count until the owner signs it
    const k = makeOwnerKey(H);
    const keyed = { ...noOpt, LEEWAY_OWNER_PUBKEY: k.publicKey };
    await serve(keyed);
    const rk = USE(keyed, 'alice', alice.pem);
    check('owner key added: a first roster the owner key did not sign does not count', refusedUse(rk) && rk.errors.some((x) => /roster v1 .*not signed with the owner key in force/.test(x)), JSON.stringify(rk));
    const errk = await serve(keyed);
    check('owner key added: the start says so and names `team sign`', warnings(errk).some((w) => /team sign/.test(w)), errk.slice(-400));
    const s = SIGN(keyed);
    check('team sign: adopts the latest roster (none verified) as v2, owner-signed', s.v === 2 && s.restores === false && JSON.stringify(s.approvers) === '["alice"]', JSON.stringify(s));
    const rs = USE(keyed, 'alice', alice.pem);
    check('team sign: alice\'s vote counts again', usable(rs), JSON.stringify(rs));
    const errs = await serve(keyed);
    check('team sign: no roster WARNING at the next start', !warnings(errs).length, warnings(errs).join(' | '));
  }

  /* ============ Ledger compatibility with 1.5.2 (npm) ============ */
  if (!OLDER) console.log('- compatibility with 1.5.2 skipped: set LEEWAY_TEST_OLDER_152 to the npm 1.5.2 package folder');
  else {
    const OSRC = path.join(OLDER, 'src');
    // 1.5.2 writes an honest team: owner-signed v1 (alice, bob), carol added by both; the fixed code reads it
    {
      const { H, team } = await keyedInstall('k152', {}, { src: OSRC });
      const alice = keypair(), bob = keypair(), carol = keypair();
      const init = INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=1', OSRC);
      const ch = CHANGE(team, { op: 'add', id: 'carol', publicKey: carol.pub }, [['alice', alice.pem], ['bob', bob.pem]], OSRC);
      check('1.5.2 -> fixed: 1.5.2 writes an owner-signed roster and an approved change (v2)', init.signed === true && ch.status === 'approved' && ch.version === 2, `${JSON.stringify(init)} ${JSON.stringify(ch)}`);
      const err = await serve(team);
      check('1.5.2 -> fixed: the fixed code starts on it without a roster WARNING', !warnings(err).length && !/refusing to start/.test(err), err.slice(-400));
      const rc = USE(team, 'carol', carol.pem), ra = USE(team, 'alice', alice.pem);
      check('1.5.2 -> fixed: carol and alice vote and their approvals are usable', usable(rc) && usable(ra), `${JSON.stringify(rc)} ${JSON.stringify(ra)}`);
      const ch2 = CHANGE(team, { op: 'remove', id: 'bob' }, [['alice', alice.pem], ['carol', carol.pem]]);
      check('1.5.2 -> fixed: the fixed code applies the next change voted by the roster 1.5.2 wrote (v3)', ch2.status === 'approved' && ch2.version === 3, JSON.stringify(ch2));
      // and back: 1.5.2 starts on the ledger the fixed code extended
      const err2 = await serve(team, { src: OSRC });
      const r2 = USE(team, 'alice', alice.pem, 400, OSRC);
      check('fixed -> 1.5.2: 1.5.2 starts on it and alice\'s approval is usable there', !/refusing to start/.test(err2) && usable(r2), `${err2.slice(-300)} ${JSON.stringify(r2)}`);
    }
    // the fixed code writes a `team sign` entry (owner-signed later version); 1.5.2 reads it
    {
      const { H, pin, team } = await keyedInstall('k153');
      const alice = keypair(), bot = keypair();
      const init = INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
      const cur = JSON.parse(fs.readFileSync(H.af, 'utf8')).approvers;
      RAW(team, H.ledger, rosterEntry([...cur.map((a) => view(a.id, a.publicKey)), view('bot', bot.pub)], 2, init.hash), H.af, [...cur, { id: 'bot', name: 'bot', publicKey: bot.pub }]);
      const s = SIGN(team);
      const err = await serve(team, { src: OSRC });
      const r = USE(team, 'alice', alice.pem, 400, OSRC);
      check('fixed -> 1.5.2: 1.5.2 starts on a ledger with an owner-signed later version (team sign) and alice\'s approval is usable', s.v === 3 && !/refusing to start/.test(err) && usable(r), `${JSON.stringify(s)} ${err.slice(-300)} ${JSON.stringify(r)}`);
      const lg = cli(team, ['ledger', 'verify'], OSRC);
      check('fixed -> 1.5.2: 1.5.2 verifies the ledger chain', lg.code === 0, lg.all.slice(-300));
    }
  }
} finally {
  up.close();
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a process may still hold a file */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
