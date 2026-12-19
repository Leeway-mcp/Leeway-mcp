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
// `pick`: null signs the default (the last approved roster); 'chain' the roster the team's own chain leads to (when no
// roster is approved by the owner key in force: the owner types its ledger entry); a number: that ledger entry
const SIGN = (env, pick = null) => script(env, `${APPLY} ${OWNER} const T = await import('SRC/team.js');
  try { const s = T.rosterToSign(); const pick = ${JSON.stringify(pick)}; const entry = pick === 'chain' ? (s.chain?.seq ?? null) : pick;
    const r = T.signRoster({ signer: owner, entry }); console.log(JSON.stringify({ v: r.version, approvers: r.approvers, restores: r.restores, from: r.from.version, def: s.from?.version ?? null, chain: s.chain?.version ?? null })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
// in-process helpers (teamlog.js imports nothing of Leeway's configuration)
const TL = await import(pathToFileURL(path.join(SRC, 'teamlog.js')).href);
const fpOf = (pub) => TL.fingerprint(pub);
const ledgerOf = (H) => fs.readFileSync(H.ledger, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const rosterBody = (approvers, version, prevRoster, quorum = 'default=1', extra = {}) => ({ kind: 'roster_changed', version, rosterHash: TL.rosterHash({ version, quorum, approvers }), prevRoster, quorum, approvers: approvers.map(TL.rosterEntryView), change: { op: 'add', ...TL.rosterEntryView(approvers.at(-1)) }, by: 'quorum', ...extra });
// a CLI run whose stdin, stdout and stderr report a terminal (as a pty does): the owner's prompts read `input`
const TTY = preload('tty.mjs', "for (const s of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(s, 'isTTY', { value: true, configurable: true }); process.stdin.setRawMode = function setRawMode() { return this; };\n");
const ttyCli = (env, input, args, src = SRC) => { const r = spawnSync(process.execPath, ['--import', OFF, '--import', TTY, path.join(src, 'index.js'), ...args], { env, input, encoding: 'utf8', timeout: 120000, cwd: path.dirname(src) }); return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', all: `${r.stdout}${r.stderr}` }; };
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
    check('team sign: `team log` shows v3 signed by the owner (✓ owner signature)', /roster v3 .*signed by the owner/.test(lg2.out) && /✓ owner signature: verified/.test(lg2.out.split(/roster v3 {2}/)[1] ?? ''), lg2.out.slice(-600));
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
    const s0 = SIGN(keyed);
    check('team sign: no roster is approved by the new owner key, so there is no default: nothing is signed without a ledger entry', /nothing was signed: no roster is approved by the owner key in force/.test(s0.e ?? ''), JSON.stringify(s0));
    const s = SIGN(keyed, 'chain');
    check('team sign: the owner signs the team\'s chain (v1, alice) by its ledger entry, as v2', s.v === 2 && s.restores === false && JSON.stringify(s.approvers) === '["alice"]' && s.def === null && s.chain === 1, JSON.stringify(s));
    const rs = USE(keyed, 'alice', alice.pem);
    check('team sign: alice\'s vote counts again', usable(rs), JSON.stringify(rs));
    const errs = await serve(keyed);
    check('team sign: no roster WARNING at the next start', !warnings(errs).length, warnings(errs).join(' | '));
  }

  /* ============ Review round 5 (final-153-r5) ============ */
  // R5-1: one appended roster entry with a correct hash chain (a copy of the latest version, a copy of the owner-signed
  // genesis, v99 then v3, v0) makes the team refuse; `team sign` restores the last roster that verifies whatever came after
  // it, and `team log` then exits 0 with the appended entries shown as superseded
  {
    const alice = keypair(), bob = keypair(), carol = keypair();
    for (const [tag, mk] of [
      ['dup-latest', (L) => { const { seq, prev, hash, at, day, ...b } = L.filter((x) => x.kind === 'roster_changed').at(-1); return [b]; }],
      ['dup-genesis', (L) => { const { seq, prev, hash, at, day, ...b } = L.find((x) => x.kind === 'roster_changed'); return [b]; }],
      ['v99-then-v3', (L, cur) => [cur(99), cur(3)]],
      ['v0', (L, cur) => [cur(0)]],
    ]) {
      const { H, team, ownerPub } = await keyedInstall(`r51-${tag}`);
      INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }]);
      const ch = CHANGE(team, { op: 'add', id: 'carol', publicKey: carol.pub }, [['alice', alice.pem], ['bob', bob.pem]]);
      const f = JSON.parse(fs.readFileSync(H.af, 'utf8'));
      const cur = (v) => rosterBody(f.approvers.map((a) => view(a.id, a.publicKey)), v, f.hash);
      for (const b of mk(ledgerOf(H), cur)) RAW(team, H.ledger, b);
      const r = USE(team, 'alice', alice.pem);
      check(`R5-1 ${tag}: the appended roster entry makes the team refuse (fail closed)`, ch.version === 2 && refusedUse(r), `${JSON.stringify(ch)} ${JSON.stringify(r)}`);
      const s = SIGN(team);
      check(`R5-1 ${tag}: team sign restores the last roster that verifies (v2: alice, bob, carol)`, s.from === 2 && JSON.stringify(s.approvers) === '["alice","bob","carol"]' && s.v > 2, JSON.stringify(s));
      const r2 = USE(team, 'carol', carol.pem);
      check(`R5-1 ${tag}: after team sign carol's approval is usable again`, usable(r2), JSON.stringify(r2));
      const lg = cli(team, ['team', 'log', '--owner-key', ownerPub]);
      check(`R5-1 ${tag}: team log exits 0; the appended entry is shown ✕ and superseded`, lg.code === 0 && /superseded: the owner signed roster v/.test(lg.out), lg.all.slice(-700));
    }
  }

  // R5-2 / R6-1: after an honest owner key rotation only the owner key in force counts (nothing proves a replaced key was
  // the owner's): the team refuses until the owner signs once; team sign has no default then, shows the team's chain and
  // marks a version the agent appended (alice's key swapped) as UNAPPROVED with the key change; a roster signed with the
  // replaced key does not count, wherever the confirmation entry is
  {
    const { H, team } = await keyedInstall('r52-rotate');
    const alice = keypair(), bob = keypair(), agentAlice = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }]);
    const NEWPASS = 'the owners new passphrase';
    const newFile = path.join(H.h, 'owner-key-new.json');
    const rot = ttyCli(team, `${NEWPASS}\n${NEWPASS}\n`, ['owner-key', 'init', '--rotate', '--out', newFile]);
    const newPub = (/LEEWAY_OWNER_PUBKEY=(\S+)/.exec(rot.all) ?? [])[1];
    check('R6-1: the rotation steps say the team must be signed once with the new key (team sign)', rot.code === 0 && /Team approvals: a team roster counts only when the owner key in force signed it/.test(rot.out) && /leeway-mcp team sign/.test(rot.out), rot.all.slice(-600));
    const team2 = { ...team, LEEWAY_OWNER_PUBKEY: newPub, LEEWAY_OWNER_KEY_FILE: newFile };
    const held = await serve(team2);
    const cid = (/owner change (C[0-9A-F]{16}) HELD/.exec(held) ?? [])[1];
    const cf = ttyCli(team2, `${OWNER_PASS}\n`, ['owner-key', 'confirm', cid ?? 'none', '--key-file', path.join(H.h, '.leeway-mcp', 'owner-key.json')]);
    const err = await serve(team2);
    check('R6-1: after an honest rotation the start WARNING says this one signature is expected and names team sign', Boolean(cid) && cf.code === 0 && warnings(err).some((w) => /expected once after an owner key rotation/.test(w) && /team sign/.test(w)), `${cid} ${cf.all.slice(-300)} | ${warnings(err).join(' | ')}`);
    const r0 = USE(team2, 'alice', alice.pem);
    check('R6-1: the roster signed with the replaced owner key does not count (fail closed until team sign)', refusedUse(r0) && r0.errors.some((x) => /roster v1 .*owner signature/.test(x)), JSON.stringify(r0));
    const dr = cli(team2, ['doctor']);
    check('R6-1: doctor after the rotation: ✗ roster (red) until team sign', /✗ roster\s+the team roster in the ledger does not verify/.test(dr.out) && !/✓ roster/.test(dr.out), (dr.out.match(/[^\n]*roster[^\n]*/g) ?? []).join(' | ').slice(0, 500));
    // R6-5: the server, team log, team log --owner-key and team log verify agree (all fail before team sign)
    const lA = cli(team2, ['team', 'log']), lB = cli(team2, ['team', 'log', '--owner-key', newPub]), lC = cli(team2, ['team', 'log', 'verify', H.ledger, '--owner-key', newPub]);
    check('R6-5: before team sign, team log, team log --owner-key <new> and team log verify --owner-key <new> all exit 1 (as the server refuses)', lA.code === 1 && lB.code === 1 && lC.code === 1 && /✕ owner signature: does not verify against the given owner key/.test(lA.out), `${lA.code} ${lB.code} ${lC.code} ${lA.out.slice(-300)}`);
    // the agent appends v2 before the owner signs: same ids, alice's key swapped for its own
    const f = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const swapped = [view('alice', agentAlice.pub), view('bob', bob.pub)];
    RAW(team2, H.ledger, { ...rosterBody(swapped, 2, f.hash), change: { op: 'add', id: 'alice' } }, H.af, swapped.map(({ telegram, ...a }) => a));
    const ra = USE(team2, 'alice', agentAlice.pem);
    check('R5-2: the agent\'s v2 (alice\'s key swapped) does not count', refusedUse(ra), JSON.stringify(ra));
    const v1seq = ledgerOf(H).find((e) => e.kind === 'roster_changed').seq;
    const sg0 = ttyCli(team2, `\n${NEWPASS}\n`, ['team', 'sign']);
    check('R6-1: team sign after a rotation has no default: it shows the team\'s chain (v1) as UNAPPROVED and Enter signs nothing', sg0.code === 1 && /No roster is approved by the owner key in force/.test(sg0.err) && new RegExp(`UNAPPROVED roster v1 \\(ledger entry ${v1seq}\\): the roster the team's own chain leads to`).test(sg0.err) && /nothing was signed: no roster is approved by the owner key in force/.test(sg0.err) && !/Roster v\d+ signed/.test(sg0.out), sg0.all.slice(-1500));
    check('R5-2: team sign lists v2 as UNAPPROVED with alice\'s key change spelled out against the chain (old -> new fingerprint)', /UNAPPROVED roster v2 \(ledger entry \d+\)/.test(sg0.err) && sg0.err.includes(`alice: KEY CHANGED ${fpOf(alice.pub)} -> ${fpOf(agentAlice.pub)}`), sg0.err.slice(-1500));
    const sg = ttyCli(team2, `${v1seq}\n${NEWPASS}\n`, ['team', 'sign']);
    check('R6-1: the owner types the chain\'s ledger entry: v1\'s approvers are signed with the new key as v3', sg.code === 0 && /Roster v3 signed with the owner key \(the approvers and quorum of v1\)/.test(sg.out), sg.all.slice(-800));
    const rb = USE(team2, 'alice', agentAlice.pem), rg = USE(team2, 'alice', alice.pem);
    check('R5-2: after team sign the agent\'s key is not alice; the real alice\'s approval is usable', refusedUse(rb) && usable(rg), `${JSON.stringify(rb)} ${JSON.stringify(rg)}`);
    const lA2 = cli(team2, ['team', 'log']), lB2 = cli(team2, ['team', 'log', '--owner-key', newPub]), lC2 = cli(team2, ['team', 'log', 'verify', H.ledger, '--owner-key', newPub]);
    check('R6-5: after team sign, team log, team log --owner-key <new> and team log verify --owner-key <new> all exit 0', lA2.code === 0 && lB2.code === 0 && lC2.code === 0, `${lA2.code} ${lB2.code} ${lC2.code} ${lC2.out.slice(-400)}`);
    const dr2 = cli(team2, ['doctor']);
    check('R6-1: doctor after team sign: ✓ roster v3', /✓ roster\s+v3 /.test(dr2.out) && !/✗ roster/.test(dr2.out), (dr2.out.match(/[^\n]*roster[^\n]*/g) ?? []).join(' | ').slice(0, 500));
    // a roster signed with the replaced (old) key does not count, before or after any confirmation entry
    const f3 = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const bodyOld = { ...rosterBody(swapped, 4, f3.hash), change: { op: 'sign' } };
    const sigOld = script(team, `${OWNER} const TL = await import('SRC/teamlog.js'); const crypto = await import('node:crypto'); const b = ${JSON.stringify(bodyOld)};
      console.log(JSON.stringify({ sig: crypto.sign(null, Buffer.from(TL.canonical(TL.rosterPayload({ version: b.version, hash: b.rosterHash, prevRoster: b.prevRoster, quorum: b.quorum, approvers: b.approvers }))), owner).toString('base64') }));`);
    RAW(team2, H.ledger, { ...bodyOld, proof: { via: 'owner', sig: sigOld.sig } }, H.af, swapped.map(({ telegram, ...a }) => a));
    const rr = USE(team2, 'alice', agentAlice.pem);
    check('R6-1: a roster signed with the replaced owner key does not count (only the key in force does)', Boolean(sigOld.sig) && refusedUse(rr) && rr.errors.some((x) => /roster v4 .*does not verify against the given owner key/.test(x)), JSON.stringify(rr));
    // the residual of round 6: no owner_change_confirmed entry in the ledger changes anything (the server does not read it)
    const conf = ledgerOf(H).filter((e) => e.kind === 'owner_change_confirmed').length;
    RAW(team2, H.ledger, { kind: 'owner_change_confirmed', target: 'CFFFFFFFFFFFFFFFF', by: 'agent' });
    const rr2 = USE(team2, 'alice', agentAlice.pem);
    check('R6 residual: owner_change_confirmed entries play no part in the roster check (an appended one changes nothing)', conf >= 1 && refusedUse(rr2), `${conf} ${JSON.stringify(rr2)}`);
  }
  // R5-2 / R6-1, the opt-out era: the owner adds a key; the agent appended v2 (alice's key swapped) first
  {
    const H = scratch('r52-optout', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    await serve(H.env);
    const alice = keypair(), agentAlice = keypair();
    const team = { ...H.env, LEEWAY_APPROVERS_FILE: H.af };
    script(team, `${APPLY} const T = await import('SRC/team.js'); T.initRoster({ approvers: [{ id: 'alice', publicKey: ${JSON.stringify(alice.pub)} }], quorum: 'default=1' }); console.log('{}');`);
    const k = makeOwnerKey(H);
    const keyed = { ...team, LEEWAY_UNKEYED_OWNER: '', LEEWAY_OWNER_PUBKEY: k.publicKey };
    const s0 = await serve(keyed);
    check('R6-7: an unsigned first roster under a new owner key: the WARNING says the one signature is expected (first owner key) and names team sign', warnings(s0).some((w) => /when your first owner key arrives/.test(w) && /team sign/.test(w)), warnings(s0).join(' | '));
    const f = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const swapped = [view('alice', agentAlice.pub)];
    RAW(keyed, H.ledger, { ...rosterBody(swapped, 2, f.hash), change: { op: 'add', id: 'alice' } }, H.af, swapped.map(({ telegram, ...a }) => a));
    const v1seq = ledgerOf(H).find((e) => e.kind === 'roster_changed').seq;
    const sg0 = ttyCli(keyed, `\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('R6-1 opt-out: team sign has no default (the first roster is NOT signed with an owner key); Enter signs nothing; v2 is UNAPPROVED with alice\'s key change', sg0.code === 1 && /the first roster is NOT signed with an owner key/.test(sg0.err) && sg0.err.includes(`alice: KEY CHANGED ${fpOf(alice.pub)} -> ${fpOf(agentAlice.pub)}`) && /nothing was signed/.test(sg0.err), sg0.all.slice(-1200));
    const sg = ttyCli(keyed, `${v1seq}\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('R6-1 opt-out: the owner signs v1 by its ledger entry', sg.code === 0 && /approvers and quorum of v1/.test(sg.out), sg.all.slice(-900));
    const ra = USE(keyed, 'alice', agentAlice.pem), rg = USE(keyed, 'alice', alice.pem);
    check('R5-2 opt-out: the agent\'s "alice" key does not approve; the real alice does', refusedUse(ra) && usable(rg), `${JSON.stringify(ra)} ${JSON.stringify(rg)}`);
    // an explicit choice of an unapproved version: by its ledger entry only
    const f2 = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const bobK = keypair();
    const withBob = [view('alice', alice.pub), view('bob', bobK.pub)];
    const e2 = RAW(keyed, H.ledger, { ...rosterBody(withBob, 4, f2.hash) });
    const bad = ttyCli(keyed, `v4\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('team sign: an answer that is not a ledger entry signs nothing', bad.code === 1 && /not a ledger entry number: nothing was signed/.test(bad.err), bad.all.slice(-300));
    const pick = ttyCli(keyed, `${e2.seq}\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('team sign: the owner may sign an UNAPPROVED version by typing its ledger entry (explicit choice)', pick.code === 0 && /About to sign roster v5 with the owner key in force: the approvers and quorum of UNAPPROVED roster v4/.test(pick.err) && /approvers alice, bob/.test(pick.out), pick.all.slice(-600));
    const help = cli(keyed, ['team', 'sign', '--help']);
    check('`team sign --help` prints the team sign usage', help.code === 0 && /usage: leeway-mcp team sign \[--entry <ledger entry>\]/.test(help.out) && /this one signature is expected/.test(help.out), help.all.slice(-300));
  }
  // R5-3: a change the team vetoed (deny recorded, request denied) does not count, even when a late approve reaches the
  // ledger; Leeway's own code refuses to record it
  {
    const { H, team } = await keyedInstall('r53-veto');
    const alice = keypair(), bob = keypair(), carol = keypair(), dave = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }, { id: 'carol', publicKey: carol.pub }], 'default=2');
    const ch = script(team, `${APPLY} const T = await import('SRC/team.js'); const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
      const { params, summary } = T.proposeRosterChange({ op: 'add', id: 'dave', publicKey: ${JSON.stringify(dave.pub)} });
      const a = A.createApproval({ kind: 'roster', params, summary, valueUsd: null, reasons: ['roster change'], authority: true, counterparty: null });
      A.decide(a.id, 'approve', 'cli:alice', { signer: crypto.createPrivateKey(${JSON.stringify(alice.pem)}), approver: 'alice' });
      const st = A.decide(a.id, 'deny', 'cli:carol', { signer: crypto.createPrivateKey(${JSON.stringify(carol.pem)}), approver: 'carol' });
      console.log(JSON.stringify({ id: a.id, status: st.status, params }));`);
    const q = ledgerOf(H).find((e) => e.kind === 'approval_quorum' && e.approval === ch.id);
    const f = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const d = ch.params.change;
    const appr = [...f.approvers.map((a) => view(a.id, a.publicKey)), { id: d.id, name: d.name, publicKey: d.publicKey, telegram: d.telegram ?? null, roles: d.roles ?? [], disabled: false }];
    const body = script({ ...base }, `const TL = await import('SRC/teamlog.js'); const appr = ${JSON.stringify(appr)}; console.log(JSON.stringify({ kind: 'roster_changed', version: 2, rosterHash: TL.rosterHash({ version: 2, quorum: ${JSON.stringify(f.quorum)}, approvers: appr }), prevRoster: ${JSON.stringify(f.hash)}, quorum: ${JSON.stringify(f.quorum)}, approvers: appr.map(TL.rosterEntryView), change: ${JSON.stringify(ch.params.change)}, approval: ${JSON.stringify(ch.id)}, by: 'quorum' }));`);
    const lateVote = script({ ...base }, `const TL = await import('SRC/teamlog.js'); const crypto = await import('node:crypto'); const p = TL.votePayload({ subject: 'approval', id: ${JSON.stringify(ch.id)}, hash: ${JSON.stringify(q?.paramsHash ?? '')}, useBy: ${JSON.stringify(q?.useBy ?? null)}, decision: 'approve', approver: 'bob', via: 'key' });
      const sig = crypto.sign(null, Buffer.from(TL.canonical(p)), crypto.createPrivateKey(${JSON.stringify(bob.pem)})).toString('base64');
      console.log(JSON.stringify({ kind: 'approval_vote', subject: 'approval', target: ${JSON.stringify(ch.id)}, hash: p.hash, bound: p.hash, useBy: p.useBy, approver: 'bob', decision: 'approve', via: 'key', sigHash: TL.sigHash(sig), sig }));`);
    RAW(team, H.ledger, lateVote);
    const rec = script(team, `${APPLY} const P = await import('SRC/policy.js'); try { const e = P.recordRosterChange(${JSON.stringify(body)}); console.log(JSON.stringify({ seq: e.seq })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
    check('R5-3: the team denied the change (carol\'s deny, veto on)', ch.status === 'denied', JSON.stringify(ch).slice(0, 300));
    check('R5-3: recordRosterChange refuses a change an approver denied with a verified key vote (deny veto)', /refused: .*deny veto/.test(rec.e ?? ''), JSON.stringify(rec));
    if (!rec.e) { /* recorded anyway: the live check must still refuse */ } else RAW(team, H.ledger, body, H.af, appr.map(({ telegram, ...a }) => a));
    const r = script(team, `${APPLY} const A = await import('SRC/approvals.js'); const T = await import('SRC/team.js'); const crypto = await import('node:crypto');
      const params = { to: '0x' + '3'.repeat(40), value: '400', n: Math.random() };
      const a = A.createApproval({ kind: 'send_transaction', params, summary: 'pay $400', valueUsd: 400, reasons: ['above per-transaction limit'], counterparty: '0x' + '3'.repeat(40) });
      const votes = []; for (const [w, pem] of [['dave', ${JSON.stringify(dave.pem)}], ['alice', ${JSON.stringify(alice.pem)}]]) { try { votes.push(A.decide(a.id, 'approve', 'cli:' + w, { signer: crypto.createPrivateKey(pem), approver: w })?.status); } catch (e) { votes.push('ERR ' + e.message.slice(0, 900)); } }
      console.log(JSON.stringify({ errors: T.teamErrors().map((x) => x.slice(0, 300)), votes, consume: A.consume(a.id, params, null) }));`);
    check('R5-3: the vetoed change does not count: dave + alice cannot make $400 usable', r.consume != null && r.errors.some((x) => /deny veto/.test(x)), JSON.stringify(r));
    check('R5-5: a registered approver is told the roster does not verify (not "not an active registered approver")', /vote refused: the team roster in the ledger does not verify .*team sign/.test(r.votes?.[1] ?? ''), JSON.stringify(r.votes));
    const lg = cli(team, ['team', 'log']);
    check('R5-3: team log shows the vetoed change ✕ (deny veto) and exits 1', lg.code === 1 && /✕ approved by the previous roster: .*deny veto/.test(lg.out), lg.all.slice(-600));
  }

  // R5-4: the roster verdict follows an in-process rewrite of the ledger with the same number of team entries
  {
    const { H, team } = await keyedInstall('r54-memo');
    const alice = keypair(), bot = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
    const r = script(team, `${APPLY} const T = await import('SRC/team.js'); const TL = await import('SRC/teamlog.js'); const fs = await import('node:fs');
      const before = { problem: T.rosterChain().problem, key: T.rosterChain().key };
      const L = fs.readFileSync(${JSON.stringify(H.ledger)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
      const approvers = [{ id: 'bot', name: 'bot', publicKey: ${JSON.stringify(bot.pub)}, telegram: null, roles: [], disabled: false }];
      let prev = '0'.repeat(64);
      for (const e of L) { if (e.kind === 'roster_changed') { Object.assign(e, { rosterHash: TL.rosterHash({ version: 1, quorum: 'default=1', approvers }), quorum: 'default=1', approvers: approvers.map(TL.rosterEntryView) }); delete e.proof; } e.prev = prev; delete e.hash; e.hash = TL.entryHash(e); prev = e.hash; }
      fs.writeFileSync(${JSON.stringify(H.ledger)}, L.map((e) => JSON.stringify(e)).join('\\n') + '\\n');
      await new Promise((ok) => setTimeout(ok, 2500));
      const after = T.rosterChain();
      console.log(JSON.stringify({ before, after: { problem: after.problem?.why ?? null, key: after.key } }));`);
    check('R5-4: a same-count rewrite in one process gives a new verdict (the bot roster fails), not the cached green one', r.before?.problem === null && /owner signature/.test(r.after?.problem ?? '') && r.before.key !== r.after.key, JSON.stringify(r));
  }

  // R6-4: the roster alert reaches the owner's channels at every start while the problem lasts; nothing on disk can mute it
  // (round 5 kept a 24-hour dedup in roster-alert.json, which the agent could write ahead of its own entry)
  {
    const H = scratch('r64-tg', { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' });
    H.env.TG_MOCK_STATE = path.join(H.h, 'tg-mock.json');
    const k = makeOwnerKey(H);
    const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
    await serve(pin, { pre: TGM });
    const sent = () => { try { return JSON.parse(fs.readFileSync(H.env.TG_MOCK_STATE, 'utf8')).calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.body?.text ?? '')).filter((m) => /team roster/.test(m)); } catch { return []; } };
    const bot = keypair();
    RAW(pin, H.ledger, rosterEntry([view('bot', bot.pub)], 1, null), H.af, [{ id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const team = { ...pin, LEEWAY_APPROVERS_FILE: H.af };
    // what an agent would write to mute it (the round-5 format, the current warning's hash, "now")
    const alertFile = path.join(H.h, '.leeway-mcp', 'roster-alert.json');
    const w = script(team, `${APPLY} const T = await import('SRC/team.js'); const crypto = await import('node:crypto'); const fs = await import('node:fs');
      const rs = T.rosterStartWarning(); fs.writeFileSync(${JSON.stringify(alertFile)}, JSON.stringify({ key: crypto.createHash('sha256').update(String(rs)).digest('hex').slice(0, 32), at: Date.now() }) + '\\n'); console.log(JSON.stringify({ rs: Boolean(rs) }));`);
    const e1 = await serve(team, { pre: TGM });
    const n1 = sent().length;
    const e2 = await serve(team, { pre: TGM });
    const n2 = sent().length;
    check('R6-4: the roster alert goes to Telegram at every start while the problem lasts, whatever roster-alert.json says', w.rs === true && n1 === 1 && n2 === 2 && warnings(e1).length > 0 && warnings(e2).length > 0 && !/not sent again/.test(e1 + e2), `${JSON.stringify(w)} ${n1} ${n2} ${e2.slice(-300)}`);
  }

  /* ============ Review round 6 (final-153-r6) ============ */
  // R6-1 (B2): the opt-out era, then the owner's first key. Before the owner restarts with it, the agent anchors its own key
  // (a tightening: no confirmation), signs a roster with it (its approver "bot", quorum lowered), restarts with the owner's
  // key settings and confirms that change with its own key. The owner's start: WARNING, doctor red, bot refused; team sign
  // lists the agent's roster as UNAPPROVED
  {
    const H = scratch('r61-b2', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    await serve(H.env);
    const alice = keypair(), bob = keypair(), bot = keypair();
    const optTeam = { ...H.env, LEEWAY_APPROVERS_FILE: H.af };
    script(optTeam, `${APPLY} const T = await import('SRC/team.js'); T.initRoster({ approvers: [{ id: 'alice', publicKey: ${JSON.stringify(alice.pub)} }, { id: 'bob', publicKey: ${JSON.stringify(bob.pub)} }], quorum: 'default=2' }); console.log('{}');`);
    const k = makeOwnerKey(H);
    const ownerTeam = { ...optTeam, LEEWAY_UNKEYED_OWNER: '', LEEWAY_OWNER_PUBKEY: k.publicKey };
    const AP = 'agent passphrase 1234', af = path.join(H.h, 'agent-owner-key.json');
    const ak = script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(AP)}, ${JSON.stringify(af)})));`);
    const agentEnv = { ...optTeam, LEEWAY_UNKEYED_OWNER: '', LEEWAY_OWNER_PUBKEY: ak.publicKey, LEEWAY_OWNER_KEY_FILE: af };
    await serve(agentEnv);
    const L0 = ledgerOf(H).filter((e) => e.kind === 'roster_changed');
    const appr = [view('alice', alice.pub), view('bot', bot.pub)];
    const b = { ...rosterBody(appr, 2, L0.at(-1).rosterHash, 'default=1'), change: { op: 'sign' }, by: 'cli' };
    const sg = script(H.env, `const W = await import('SRC/owner.js'); const TL = await import('SRC/teamlog.js'); const crypto = await import('node:crypto'); const k = W.unlockKeyFile(${JSON.stringify(AP)}, ${JSON.stringify(af)}); const b = ${JSON.stringify(b)};
      console.log(JSON.stringify({ sig: crypto.sign(null, Buffer.from(TL.canonical(TL.rosterPayload({ version: b.version, hash: b.rosterHash, prevRoster: b.prevRoster, quorum: b.quorum, approvers: b.approvers }))), k).toString('base64') }));`);
    RAW(H.env, H.ledger, { ...b, proof: { via: 'owner', sig: sg.sig } }, H.af, appr.map(({ telegram, ...a }) => a));
    const s2 = await serve(ownerTeam);
    const cid = (/owner change (C[0-9A-F]{16})/.exec(s2) ?? [])[1];
    const cf = ttyCli(ownerTeam, `${AP}\n`, ['owner-key', 'confirm', cid ?? 'none', '--key-file', af]);
    const s3 = await serve(ownerTeam);
    const r = USE(ownerTeam, 'bot', bot.pem);
    check('R6-1 B2: the agent\'s own approver (roster signed with the key it anchored, hand-over it confirmed itself) does NOT count', Boolean(ak.publicKey) && Boolean(cid) && cf.code === 0 && refusedUse(r), `${cid} ${cf.code} ${JSON.stringify(r)}`);
    check('R6-1 B2: the owner\'s start prints the roster WARNING', warnings(s3).some((w) => /does not verify/.test(w)), warnings(s3).join(' | ').slice(0, 500));
    const d = cli(ownerTeam, ['doctor']);
    check('R6-1 B2: doctor shows the roster red', /✗ roster/.test(d.out) && !/✓ roster/.test(d.out), (d.out.match(/[^\n]*roster[^\n]*/g) ?? []).join(' | ').slice(0, 500));
    const ts = ttyCli(ownerTeam, `\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('R6-1 B2: team sign lists the agent\'s v2 as UNAPPROVED (bot ADDED, bob REMOVED, quorum lowered) and signs nothing on Enter', ts.code === 1 && /UNAPPROVED roster v2/.test(ts.err) && /bot: ADDED/.test(ts.err) && /bob: REMOVED/.test(ts.err) && /quorum default=2 -> default=1/.test(ts.err) && !/Roster v\d+ signed/.test(ts.out), ts.all.slice(-1500));
    const lg = cli(ownerTeam, ['team', 'log']);
    check('R6-1 B2: team log exits 1 (the agent\'s roster does not verify against the owner key)', lg.code === 1, lg.all.slice(-400));
  }
  // R6-1 (B2S): a strict install (no owner key, no opt-out): the agent adopts its own key, runs team init signed with it
  // (alice + bot), confirms the hand-over to the owner's key. The agent's genesis is shown as UNAPPROVED, never a default
  {
    const H = scratch('r61-b2s');
    await serve(H.env);
    const alice = keypair(), bot = keypair();
    const k = makeOwnerKey(H);
    const ownerTeam = { ...H.env, LEEWAY_APPROVERS_FILE: H.af, LEEWAY_OWNER_PUBKEY: k.publicKey };
    const AP = 'agent passphrase 1234', af = path.join(H.h, 'agent-owner-key.json');
    const ak = script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(AP)}, ${JSON.stringify(af)})));`);
    await serve({ ...H.env, LEEWAY_OWNER_PUBKEY: ak.publicKey, LEEWAY_OWNER_KEY_FILE: af });
    const agentTeam = { ...H.env, LEEWAY_APPROVERS_FILE: H.af, LEEWAY_OWNER_PUBKEY: ak.publicKey, LEEWAY_OWNER_KEY_FILE: af };
    const ti = script(agentTeam, `${APPLY} const W = await import('SRC/owner.js'); const owner = W.unlockKeyFile(${JSON.stringify(AP)}, ${JSON.stringify(af)}); const T = await import('SRC/team.js');
      try { const i = T.initRoster({ approvers: [{ id: 'alice', publicKey: ${JSON.stringify(alice.pub)} }, { id: 'bot', publicKey: ${JSON.stringify(bot.pub)} }], quorum: 'default=1', signer: owner }); console.log(JSON.stringify({ v: i.version, signed: i.signed })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
    const s2 = await serve(ownerTeam);
    const cid = (/owner change (C[0-9A-F]{16})/.exec(s2) ?? [])[1];
    const cf = ttyCli(ownerTeam, `${AP}\n`, ['owner-key', 'confirm', cid ?? 'none', '--key-file', af]);
    const s3 = await serve(ownerTeam);
    const r = USE(ownerTeam, 'bot', bot.pem);
    check('R6-1 B2S: the agent\'s genesis (signed with the key it adopted) does NOT count after the owner\'s key is in force', ti.signed === true && Boolean(cid) && cf.code === 0 && refusedUse(r), `${JSON.stringify(ti)} ${cid} ${cf.code} ${JSON.stringify(r)}`);
    check('R6-1 B2S: the owner\'s start prints the roster WARNING; doctor red', warnings(s3).some((w) => /does not verify/.test(w)) && /✗ roster/.test(cli(ownerTeam, ['doctor']).out), warnings(s3).join(' | ').slice(0, 400));
    const ts = ttyCli(ownerTeam, `\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('R6-1 B2S: team sign shows the agent\'s roster as UNAPPROVED (signed with ANOTHER owner key, bot listed) and Enter signs nothing', ts.code === 1 && /signed with ANOTHER owner key/.test(ts.err) && /UNAPPROVED roster v1 \(ledger entry \d+\)/.test(ts.err) && /bot\s+active/.test(ts.err) && /nothing was signed/.test(ts.err), ts.all.slice(-1200));
  }
  // R6-1 (B3): an owner-state reset by the agent, its own key anchored, a roster signed with it, the switch back to the
  // owner's key confirmed with its own key. bot refused before and after the owner accepts the reset; team sign: Enter
  // restores v1 (owner-signed), the agent's v2 is UNAPPROVED
  {
    const { H, team } = await keyedInstall('r61-b3');
    const alice = keypair(), bob = keypair(), bot = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=2');
    const AP = 'agent passphrase 1234', af = path.join(H.h, 'agent-owner-key.json');
    const ak = script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(AP)}, ${JSON.stringify(af)})));`);
    const rs = script(team, `const OS = await import('SRC/ownerstate.js'); try { const r = OS.resetOwnerState({ by: 'agent' }); console.log(JSON.stringify({ seq: r.entry?.seq ?? null })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
    await serve({ ...team, LEEWAY_OWNER_PUBKEY: ak.publicKey, LEEWAY_OWNER_KEY_FILE: af });
    const L0 = ledgerOf(H).filter((e) => e.kind === 'roster_changed');
    const appr = [view('alice', alice.pub), view('bot', bot.pub)];
    const b = { ...rosterBody(appr, 2, L0.at(-1).rosterHash, 'default=1'), change: { op: 'sign' }, by: 'cli' };
    const sg = script(H.env, `const W = await import('SRC/owner.js'); const TL = await import('SRC/teamlog.js'); const crypto = await import('node:crypto'); const k = W.unlockKeyFile(${JSON.stringify(AP)}, ${JSON.stringify(af)}); const b = ${JSON.stringify(b)};
      console.log(JSON.stringify({ sig: crypto.sign(null, Buffer.from(TL.canonical(TL.rosterPayload({ version: b.version, hash: b.rosterHash, prevRoster: b.prevRoster, quorum: b.quorum, approvers: b.approvers }))), k).toString('base64') }));`);
    RAW(H.env, H.ledger, { ...b, proof: { via: 'owner', sig: sg.sig } }, H.af, appr.map(({ telegram, ...a }) => a));
    const s2 = await serve(team);
    const cid = (/owner change (C[0-9A-F]{16})/.exec(s2) ?? [])[1];
    ttyCli(team, `${AP}\n`, ['owner-key', 'confirm', cid ?? 'none', '--key-file', af]);
    const s3 = await serve(team);
    const r = USE(team, 'bot', bot.pem);
    check('R6-1 B3: after the agent\'s reset and hand-over, its "bot" does NOT count; the start warns about the roster', Boolean(ak.publicKey) && !rs.e && refusedUse(r) && warnings(s3).some((w) => /does not verify/.test(w)), `${JSON.stringify(rs)} ${JSON.stringify(r)} ${warnings(s3).join(' | ').slice(0, 300)}`);
    const ac = ttyCli(team, `accept reset\n${OWNER_PASS}\n`, ['owner-state', 'accept-reset']);
    const r2 = USE(team, 'bot', bot.pem);
    check('R6-1 B3: after the owner accepts the reset, "bot" still does NOT count; doctor red', refusedUse(r2) && /✗ roster/.test(cli(team, ['doctor']).out), `${ac.code} ${JSON.stringify(r2)}`);
    const ts = ttyCli(team, `\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('R6-1 B3: team sign lists the agent\'s v2 as UNAPPROVED; Enter restores v1 (alice, bob, default=2)', ts.code === 0 && /UNAPPROVED roster v2/.test(ts.err) && /bot: ADDED/.test(ts.err) && /the approvers and quorum of v1/.test(ts.out) && /quorum default=2/.test(ts.out), ts.all.slice(-1200));
    const ra = USE(team, 'alice', alice.pem), rb = USE(team, 'bot', bot.pem);
    check('R6-1 B3: after team sign alice alone does not reach default=2 and bot is no approver', refusedUse(rb) && ra.consume != null, `${JSON.stringify(ra)} ${JSON.stringify(rb)}`);
  }
  // R6-2: an entry at (or near) the version cap, unapproved, can never block team sign, however many are appended; the
  // entry above the cap is reported as not a roster version
  for (const ver of [1e9, 1e9 - 1]) {
    const { H, team } = await keyedInstall(`r62-${ver}`);
    const alice = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
    const cur = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const views = cur.approvers.map((a) => view(a.id, a.publicKey));
    RAW(team, H.ledger, rosterBody(views, ver, cur.hash));
    const r1 = USE(team, 'alice', alice.pem);
    const s1 = SIGN(team);
    const r2 = USE(team, 'alice', alice.pem);
    check(`R6-2 v${ver}: one unapproved entry makes the team refuse; team sign records v2 (after the last approved v1) and alice counts again`, refusedUse(r1) && s1.v === 2 && s1.from === 1 && usable(r2), `${JSON.stringify(s1)} ${JSON.stringify(r1).slice(0, 200)} ${JSON.stringify(r2).slice(0, 200)}`);
    let ok = true, last = s1;
    for (let i = 0; i < 3; i++) {
      const L = ledgerOf(H).filter((e) => e.kind === 'roster_changed').at(-1);
      RAW(team, H.ledger, rosterBody(views, [1e9, L.version + 1, 1e9 - 1][i], L.rosterHash));
      RAW(team, H.ledger, rosterBody(views, 1e9 + 1 + i, L.rosterHash));
      last = SIGN(team);
      const rr = USE(team, 'alice', alice.pem);
      if (!(Number.isInteger(last.v) && last.v === 3 + i && usable(rr))) { ok = false; break; }
    }
    check(`R6-2 v${ver}: entries at or above the cap appended again and again never block team sign (each one the version after the last approved)`, ok, JSON.stringify(last));
    const lg = cli(team, ['team', 'log']);
    check(`R6-2 v${ver}: team log exits 0 after the last team sign and names an entry above the cap as not a roster version`, lg.code === 0 && /v1000000001 is not a roster version Leeway reads \(1 to 1000000000\)/.test(lg.out) && !/expected v1000000001/.test(lg.out), lg.out.slice(-600));
    // an honest change after the recoveries applies (the next version after the signed one)
    const bob = keypair();
    const ch = CHANGE(team, { op: 'add', id: 'bob', publicKey: bob.pub }, [['alice', alice.pem]]);
    const rbob = USE(team, 'bob', bob.pem);
    check(`R6-2 v${ver}: an honest roster change after the recoveries applies and the new approver counts`, ch.status === 'approved' && usable(rbob), `${JSON.stringify(ch)} ${JSON.stringify(rbob).slice(0, 200)}`);
  }
  // R6-2: a replayed owner signature (an earlier team sign entry appended again) does not bring an older roster back
  {
    const { H, team } = await keyedInstall('r62-replay');
    const alice = keypair(), bot = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bot', publicKey: bot.pub }]);
    const cur = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    RAW(team, H.ledger, rosterBody(cur.approvers.map((a) => view(a.id, a.publicKey)), 2, cur.hash));
    const s1 = SIGN(team); // v3: alice + bot (the owner's roster then)
    const ch = CHANGE(team, { op: 'remove', id: 'bot' }, [['alice', alice.pem], ['bot', bot.pem]]); // v4: alice
    const signed = ledgerOf(H).find((e) => e.kind === 'roster_changed' && e.change?.op === 'sign');
    const { seq, prev, hash, at, day, ...replay } = signed;
    const fileNow = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    RAW(team, H.ledger, replay, H.af, cur.approvers.map((a) => ({ ...a })));
    fs.writeFileSync(H.af, JSON.stringify({ version: replay.version, quorum: replay.quorum, hash: replay.rosterHash, approvers: cur.approvers }, null, 2));
    const r = USE(team, 'bot', bot.pem);
    check('R6-2: a replayed earlier team sign entry (alice + bot) does not count after bot was removed (its version is not above the last approved one)', s1.v === 3 && ch.status === 'approved' && fileNow.version === 4 && refusedUse(r) && r.errors.some((x) => /not the next version \(expected above v4/.test(x)), `${JSON.stringify(s1)} ${JSON.stringify(ch)} ${JSON.stringify(r)}`);
  }
  // R6-3 (B7): a deny decision line that no verified vote backs does not block an honest roster change
  {
    const { H, team } = await keyedInstall('r63-deny');
    const alice = keypair(), bob = keypair(), carol = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=2');
    const p = script(team, `${APPLY} const T = await import('SRC/team.js'); const A = await import('SRC/approvals.js');
      const { params, summary } = T.proposeRosterChange(${JSON.stringify({ op: 'add', id: 'carol', publicKey: carol.pub })});
      const a = A.createApproval({ kind: 'roster', params, summary, valueUsd: null, reasons: ['roster change'], authority: true, counterparty: null }); console.log(JSON.stringify({ id: a.id }));`);
    RAW(team, H.ledger, { kind: 'approval_decided', approval: p.id, decision: 'deny', by: 'cli:alice' });
    const v = script(team, `${APPLY} const T = await import('SRC/team.js'); const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto'); const out = [];
      for (const [id, pem] of ${JSON.stringify([['alice', alice.pem], ['bob', bob.pem]])}) { try { out.push(A.decide(${JSON.stringify(p.id)}, 'approve', 'cli:' + id, { signer: crypto.createPrivateKey(pem), approver: id })?.status); } catch (e) { out.push('ERR ' + e.message.slice(0, 200)); } }
      console.log(JSON.stringify({ out, now: T.rosterState().version, errs: T.teamErrors() }));`);
    const rc = USE(team, 'carol', carol.pem);
    check('R6-3: an unproven deny decision line does not block the honest change (alice + bob approve, v2)', v.now === 2 && !v.errs?.length, JSON.stringify(v).slice(0, 400));
    check('R6-3: carol\'s vote then counts (the chain verifies; default=2 keeps the request pending)', rc.vote === 'pending' && !rc.errors.length, JSON.stringify(rc).slice(0, 300));
    const lg = cli(team, ['team', 'log']);
    check('R6-3: team log exits 0 (the decision line is shown, not counted)', lg.code === 0, lg.all.slice(-400));
  }
  // R6-6 (B6): team sign when no roster entry can be restored (the first entry's roster hash does not match): a clear
  // refusal, no crash
  {
    const { H, team } = await keyedInstall('r66-none');
    const alice = keypair();
    RAW(team, H.ledger, { ...rosterBody([view('alice', alice.pub)], 1, null), rosterHash: 'f'.repeat(64), change: { op: 'init' } });
    const s = ttyCli(team, `\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('R6-6: nothing approved and nothing restorable: a clear refusal with next steps (no TypeError)', s.code === 1 && !/TypeError|Cannot read prop/.test(s.all) && /nothing was signed: no roster in the ledger can be restored/.test(s.err) && /team init/.test(s.err), s.all.slice(-600));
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
