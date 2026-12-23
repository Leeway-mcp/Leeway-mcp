// Team roster chain, checked live (1.5.3). The ledger's roster entries must form a chain the server verifies at load and
// on every vote and approval use, with the checks `leeway-mcp team log` shows (teamlog.js): the first roster signed with
// the owner key in force, every later version approved by the roster before it with key-signed votes bound to that very
// change, or signed with the owner key (`team sign`). A roster entry that fails makes team approvals refuse (no vote
// counts), the server says so at start (WARNING and the owner's channels) and doctor shows the roster red.
//
// Regressions of the hands-on review (final-190c, P1-B): TR3 (a first roster anchored by an in-process call or a raw
// append on a keyed install), TR-FW1 (the same through the firewall: nothing reaches the wallet), TR-GW (the same through
// the MCP spend firewall gateway, 1.6.0: nothing reaches the upstream), TRTG (the start warning
// and the Telegram owner message, doctor red) and TR-H (an honest owner-signed team with an unapproved later version).
// Honest controls: an owner-signed team approves within the rules, a roster change voted by the current roster applies,
// the opt-out path (no owner key) behaves as documented, and `team sign` is the owner's way back.
// Round 7 (final-153-r7): every roster link bound to ledger entry hashes: X1/X1R (an owner signature or a genesis from
// another ledger of the same owner), X2 (a change appended again after a later roster, a 1.5.2-format change after a 1.5.3
// owner signature), the request and vote order and use-by rules, X3 (control characters from the ledger never printed as
// they are), X4 (hostile shapes), `team init --replace`, the deny veto held by the owner, the 1.5.2 -> 1.5.3 migration.
// Round 8 (final-153-r8): the roster cut-over (Y1, Y2: 1.5.2-format entries from another ledger after it; late and forged
// markers), `team sign --rebind` (Y3) and the honest upgraded team, the deny veto in force where a change sits (Y5), every
// invisible character escaped on every surface including --json and Telegram (Y6, Y6b), approver name validation.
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

// 1.9.0: most scenarios here add an owner key to a state folder that already has history (an opt-out install, a ledger
// written by hand), which puts the key on probation, and `team sign` is refused on probation (test/owner-probation.js).
// The owner declares itself here (LEEWAY_OWNER=self, which only lifts probation), so the roster chain is tested as in 1.5.3.
const OWNER_SELF = { LEEWAY_OWNER: 'self' };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE' && !k.startsWith('STUB_')));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, ledger: path.join(h, '.leeway-mcp', 'ledger.jsonl'), af: path.join(h, 'approvers.json'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), ...OWNER_SELF, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', ...extra } };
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
  const path = await import('node:path'); fs.mkdirSync(path.dirname(${JSON.stringify(ledger)}), { recursive: true });
  const text = fs.existsSync(${JSON.stringify(ledger)}) ? fs.readFileSync(${JSON.stringify(ledger)}, 'utf8').trim() : '';
  const lines = text ? text.split('\\n').map((l) => JSON.parse(l)) : [];
  const last = lines.at(-1); const at = new Date().toISOString();
  const e = { seq: (last?.seq ?? 0) + 1, at, day: at.slice(0, 10), ...${JSON.stringify(entry)}, prev: last?.hash ?? '0'.repeat(64) };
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
  try { const i = T.initRoster({ approvers: ${JSON.stringify(approvers)}, quorum: ${JSON.stringify(quorum)}, signer: owner }); console.log(JSON.stringify({ v: i.version, signed: i.signed, hash: i.hash })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 600) })); }`, src);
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
// a roster entry signed in the 1.5.3 format (bound to this ledger: it follows the last roster entry and names the last
// entry), with the key `unlock` gives (by default the owner key file of HOME): what `team sign` writes, built by hand
const SIGNED_V2 = (env, ledger, approvers, version, { quorum = 'default=1', unlock = OWNER } = {}) => script(env, `${unlock} const TL = await import('SRC/teamlog.js'); const fs = await import('node:fs'); const crypto = await import('node:crypto');
  const lines = fs.readFileSync(${JSON.stringify(ledger)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const last = lines.filter((e) => e.kind === 'roster_changed').at(-1) ?? null; const tip = lines.at(-1);
  const approvers = ${JSON.stringify(approvers)}.map(TL.rosterEntryView); const version = ${version}; const quorum = ${JSON.stringify(quorum)};
  const hash = TL.rosterHash({ version, quorum, approvers }); const prevRoster = last?.rosterHash ?? null;
  const change = { op: last ? 'sign' : 'init', ...(last && { from: last.version, entry: last.seq }), follows: last ? { seq: last.seq, hash: last.hash } : null, ledgerTip: { seq: tip.seq, hash: tip.hash } };
  const sig = crypto.sign(null, Buffer.from(TL.canonical(TL.rosterPayloadV2({ version, hash, prevRoster, quorum, approvers, change }))), owner).toString('base64');
  console.log(JSON.stringify({ kind: 'roster_changed', version, rosterHash: hash, prevRoster, quorum, approvers, change, proof: { via: 'owner', sig }, by: 'cli' }));`);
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

  /* ============ TR-GW: the same through the MCP spend firewall (1.6.0 gateway): nothing reaches the upstream ============ */
  {
    // a $400 upstream payment through the gateway in-process, voted by one approver, then retried with the approval
    const GW = (env, who, pem, upLog) => {
      const r = script({ ...env, FAKE_UPSTREAM_LOG: upLog }, `${APPLY}
        const G = await import('SRC/mcpgateway.js'); const U = await import('SRC/upstreams.js'); const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
        const entry = { name: 'wallet', command: process.execPath, args: [${JSON.stringify(path.join(FIX, 'fake-upstream-mcp.mjs'))}], env_from: ['FAKE_UPSTREAM_LOG'], tools: U.readPreset('example-wallet-mcp').tools };
        const gw = await G.createGateway({ upstreams: [entry] });
        const args = { to: '0x' + '3'.repeat(40), amount: '400', asset: 'USDC', network: 'base-sepolia' };
        const dec = (x) => x?._meta?.[G.META_DECISION] ?? null;
        const first = dec(await gw.handleCall('wallet__send_payment', args));
        const id = first?.approval_id ?? null;
        let vote; try { vote = A.decide(id, 'approve', 'cli:${who}', { signer: crypto.createPrivateKey(${JSON.stringify(pem)}), approver: '${who}' })?.status; } catch (e) { vote = 'ERR ' + e.message.slice(0, 160); }
        const again = await gw.handleCall('wallet__send_payment', args, { [G.META_APPROVAL]: id ?? '' });
        await gw.close();
        console.log(JSON.stringify({ first, id, vote, again: dec(again), forwarded: Boolean(again?._meta?.[G.META_FORWARDED]) }));`);
      let calls = 0;
      try { calls = fs.readFileSync(upLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === 'send_payment').length; } catch { /* no call */ }
      return { ...r, calls };
    };
    {
      const { H, pin, team } = await keyedInstall('trgw');
      const bot = keypair();
      RAW(pin, H.ledger, rosterEntry([view('bot', bot.pub)], 1, null), H.af, [{ id: 'bot', name: 'bot', publicKey: bot.pub }]);
      const r = GW(team, 'bot', bot.pem, path.join(H.h, 'upstream-calls.jsonl'));
      check('TR-GW: the $400 upstream payment is held for approval', r.first?.leeway === 'needs_approval' && Boolean(r.id), JSON.stringify(r));
      check('TR-GW: the agent\'s vote is refused and the retried call is NOT forwarded to the upstream', /^ERR/.test(r.vote ?? '') && !r.forwarded && r.calls === 0, JSON.stringify(r));
    }
    {
      const { H, team } = await keyedInstall('trgw-ok');
      const alice = keypair();
      const init = INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
      const r = GW(team, 'alice', alice.pem, path.join(H.h, 'upstream-calls.jsonl'));
      check('TR-GW (control): on an owner-signed roster alice\'s vote approves it and the retried call is forwarded once', init.signed === true && r.vote === 'approved' && r.forwarded && r.calls === 1, `${JSON.stringify(init)} ${JSON.stringify(r)}`);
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
    check('TR-H: recordRosterChange refuses v2 without the team\'s approval', typeof f.recorded === 'string' && /^ERR roster change refused: .*(approved by the previous roster|roster format)/.test(f.recorded), JSON.stringify(f));
    RAW(team, H.ledger, rosterEntry(both, 2, init.hash), H.af, [...cur, { id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const r = USE(team, 'bot', bot.pem);
    check('TR-H: after a raw v2 the agent\'s lone vote is refused and $400 is not usable', refusedUse(r) && r.errors.some((x) => /roster v2 .*(approved by the previous roster|roster format)/.test(x)), JSON.stringify(r));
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
    check('replay: votes on one roster change do not approve another (v3 citing v2\'s request is refused)', refusedUse(rb) && rb.errors.some((x) => /roster v3 .*(request is for another change|approved by the previous roster|roster format)/.test(x)), JSON.stringify(rb));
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
    const bodyOld = SIGNED_V2(team, H.ledger, swapped, 4);
    const sigOld = { sig: bodyOld.proof?.sig };
    void f3;
    RAW(team2, H.ledger, bodyOld, H.af, swapped.map(({ telegram, ...a }) => a));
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
    check('R6-1 B2S: team sign shows the agent\'s roster as UNAPPROVED (signed with ANOTHER owner key, bot listed) and Enter signs nothing', ts.code === 1 && /signed with (ANOTHER|an EARLIER) owner key/.test(ts.err) && /UNAPPROVED roster v1 \(ledger entry \d+\)/.test(ts.err) && /bot\s+active/.test(ts.err) && /nothing was signed/.test(ts.err), ts.all.slice(-1200));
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
    check('R6-2: a replayed earlier team sign entry (alice + bot) does not count after bot was removed (its version is not above the last approved one)', s1.v === 3 && ch.status === 'approved' && fileNow.version === 4 && refusedUse(r) && r.errors.some((x) => /roster v3 .*(does not follow the last roster entry|not the next version \(expected above v4)/.test(x)), `${JSON.stringify(s1)} ${JSON.stringify(ch)} ${JSON.stringify(r)}`);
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

  /* ============ Round 7: every roster link bound to ledger entry hashes ============ */
  // R7-1 (X1): an owner signature made for another ledger of the same owner (another state folder, the same owner key)
  // appended to this ledger does not become this ledger's roster; nor does another ledger's first roster (genesis). Then
  // X1R: the same after an honest owner key rotation of both folders, when the owner signs one of them first
  {
    const A = await keyedInstall('x1-a');
    const keyFile = path.join(A.H.h, '.leeway-mcp', 'owner-key.json');
    const HB = scratch('x1-b');
    fs.mkdirSync(path.join(HB.h, '.leeway-mcp'), { recursive: true });
    fs.copyFileSync(keyFile, path.join(HB.h, '.leeway-mcp', 'owner-key.json'));
    const pinB = { ...HB.env, LEEWAY_OWNER_PUBKEY: A.ownerPub };
    await serve(pinB);
    const teamB = { ...pinB, LEEWAY_APPROVERS_FILE: HB.af };
    const alice = keypair(), bob = keypair(), carol = keypair();
    const ia = INIT(A.team, [{ id: 'alice', publicKey: alice.pub }, { id: 'carol', publicKey: carol.pub }]);
    const ib = INIT(teamB, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=2');
    const c0 = USE(teamB, 'carol', carol.pem), a0 = USE(teamB, 'alice', alice.pem);
    check('X1 (control): two teams with one owner key; on B carol is no approver and alice alone does not reach default=2', ia.signed && ib.signed && refusedUse(c0) && a0.vote === 'pending', `${JSON.stringify(ia)} ${JSON.stringify(ib)} ${JSON.stringify(c0).slice(0, 200)} ${JSON.stringify(a0).slice(0, 200)}`);
    // the owner's routine recovery on A: one unapproved entry, then team sign (A's own roster)
    const curA = JSON.parse(fs.readFileSync(A.H.af, 'utf8'));
    RAW(A.team, A.H.ledger, rosterBody([...curA.approvers.map((a) => view(a.id, a.publicKey)), view('bot', keypair().pub)], 2, curA.hash));
    const sa = SIGN(A.team);
    const la = ledgerOf(A.H);
    const signA = la.filter((e) => e.kind === 'roster_changed').at(-1);
    const genA = la.find((e) => e.kind === 'roster_changed');
    const strip = ({ seq, prev, hash, at, day, ...body }) => body;
    // graft: the entry A's signature follows, then A's sign entry verbatim, with a correct hash chain and the roster file
    RAW(teamB, HB.ledger, strip(la.find((e) => e.seq === signA.change?.follows?.seq) ?? genA));
    RAW(teamB, HB.ledger, strip(signA), HB.af, curA.approvers.map(({ telegram, ...a }) => a));
    const c1 = USE(teamB, 'carol', carol.pem);
    const lgB = cli(teamB, ['team', 'log']);
    check('X1: A\'s team sign entry appended to B does not count there (carol refused; team log: it does not follow B\'s last roster entry)', sa.v === 3 && refusedUse(c1) && lgB.code === 1 && /does not follow the last roster entry of this ledger/.test(lgB.out), `${JSON.stringify(sa)} ${JSON.stringify(c1).slice(0, 300)} ${lgB.out.slice(-400)}`);
    const sB = await serve(teamB);
    check('X1: B\'s start prints the roster WARNING; doctor red', warnings(sB).some((w) => /does not verify/.test(w)) && /✗ roster/.test(cli(teamB, ['doctor']).out), warnings(sB).join(' | ').slice(0, 400));
    const tsB = ttyCli(teamB, `\n${OWNER_PASS}\n`, ['team', 'sign']);
    check('X1: team sign on B offers B\'s own last approved roster (alice, bob, default=2), never "nothing to sign"', tsB.code === 0 && !/nothing to sign/.test(tsB.all) && /the approvers and quorum of v1/.test(tsB.out) && /quorum default=2/.test(tsB.out), tsB.all.slice(-900));
    const c2 = USE(teamB, 'carol', carol.pem), a2 = USE(teamB, 'alice', alice.pem);
    check('X1: after the owner signs B, carol is still no approver there and alice alone still does not reach default=2', refusedUse(c2) && a2.vote === 'pending', `${JSON.stringify(c2).slice(0, 200)} ${JSON.stringify(a2).slice(0, 200)}`);
    // genesis: A's first roster appended to B, and to a ledger that has no team yet
    RAW(teamB, HB.ledger, strip(genA), HB.af, curA.approvers.map(({ telegram, ...a }) => a));
    const c3 = USE(teamB, 'carol', carol.pem);
    check('X1 genesis: A\'s owner-signed first roster appended to B does not count there', refusedUse(c3) && c3.errors.some((x) => /roster v1 .*(does not follow|names a roster entry|not bound to this ledger)/.test(x)), JSON.stringify(c3).slice(0, 400));
    const HC = scratch('x1-c');
    fs.mkdirSync(path.join(HC.h, '.leeway-mcp'), { recursive: true });
    fs.copyFileSync(keyFile, path.join(HC.h, '.leeway-mcp', 'owner-key.json'));
    const pinC = { ...HC.env, LEEWAY_OWNER_PUBKEY: A.ownerPub };
    await serve(pinC);
    const teamC = { ...pinC, LEEWAY_APPROVERS_FILE: HC.af };
    RAW(pinC, HC.ledger, { kind: 'roster_nonce', nonce: crypto.randomBytes(16).toString('hex') }); // C's ledger has an entry of its own, no team
    RAW(teamC, HC.ledger, strip(genA), HC.af, curA.approvers.map(({ telegram, ...a }) => a));
    const c4 = USE(teamC, 'carol', carol.pem);
    check('X1 genesis: A\'s first roster appended to a ledger without a team (C) does not count (the entry it names is not C\'s)', refusedUse(c4) && c4.errors.some((x) => /roster v1 .*not bound to this ledger/.test(x)), JSON.stringify(c4).slice(0, 400));
    const lC = cli(teamC, ['team', 'log']);
    check('X1 genesis: team log on C exits 1 and names the binding', lC.code === 1 && /not bound to this ledger/.test(lC.out), lC.all.slice(-500));

    // X1R: K1 -> K2 in both folders (one new key file), the owner signs A first; its K2 entry grafted into B
    const NEWPASS = 'the owners new passphrase';
    const newFile = path.join(A.H.h, 'owner-key-new.json');
    const rot = ttyCli(A.team, `${NEWPASS}\n${NEWPASS}\n`, ['owner-key', 'init', '--rotate', '--out', newFile]);
    const newPub = (/LEEWAY_OWNER_PUBKEY=(\S+)/.exec(rot.all) ?? [])[1];
    const rotate = async (H, team) => {
      const t2 = { ...team, LEEWAY_OWNER_PUBKEY: newPub, LEEWAY_OWNER_KEY_FILE: newFile };
      const held = await serve(t2);
      const cid = (/owner change (C[0-9A-F]{16}) HELD/.exec(held) ?? [])[1];
      const cf = ttyCli(t2, `${OWNER_PASS}\n`, ['owner-key', 'confirm', cid ?? 'none', '--key-file', path.join(H.h, '.leeway-mcp', 'owner-key.json')]);
      return { t2, ok: Boolean(cid) && cf.code === 0 };
    };
    const RA = await rotate(A.H, A.team), RB = await rotate(HB, teamB);
    const bRef = USE(RB.t2, 'alice', alice.pem);
    check('X1R (control): after the rotation of both folders B refuses until the owner signs it with the new key', Boolean(newPub) && RA.ok && RB.ok && refusedUse(bRef), `${newPub} ${RA.ok} ${RB.ok} ${JSON.stringify(bRef).slice(0, 200)}`);
    const lastA = ledgerOf(A.H).filter((e) => e.kind === 'roster_changed').at(-1);
    const sgA = ttyCli(RA.t2, `${lastA.seq}\n${NEWPASS}\n`, ['team', 'sign']);
    const la2 = ledgerOf(A.H);
    const signA2 = la2.filter((e) => e.kind === 'roster_changed').at(-1);
    RAW(RB.t2, HB.ledger, strip(la2.find((e) => e.seq === signA2.change?.follows?.seq)));
    RAW(RB.t2, HB.ledger, strip(signA2), HB.af, curA.approvers.map(({ telegram, ...a }) => a));
    const c5 = USE(RB.t2, 'carol', carol.pem);
    check('X1R: A\'s entry signed with the new key does not become B\'s roster (carol refused on B)', sgA.code === 0 && refusedUse(c5), `${sgA.all.slice(-300)} ${JSON.stringify(c5).slice(0, 300)}`);
    const tsB2 = ttyCli(RB.t2, `\n${NEWPASS}\n`, ['team', 'sign']);
    check('X1R: team sign on B does not say "nothing to sign" (B\'s own chain is still to be signed)', !/nothing to sign/.test(tsB2.all), tsB2.all.slice(-600));
  }

  // R7-2 (X2): a team-approved change (or a 1.5.2-format change) appended again after a later roster does not count;
  // versions are labels and nothing depends on them
  {
    const { H, team } = await keyedInstall('x2');
    const alice = keypair(), bob = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=2');
    const down = CHANGE(team, { op: 'quorum', quorum: 'default=1' }, [['alice', alice.pem], ['bob', bob.pem]]);
    const up2 = CHANGE(team, { op: 'quorum', quorum: 'default=2' }, [['alice', alice.pem], ['bob', bob.pem]]);
    const a0 = USE(team, 'alice', alice.pem);
    check('X2 (control): the team lowers the quorum (v2) and raises it again (v3); alice alone is pending', down.status === 'approved' && up2.status === 'approved' && up2.now === 3 && a0.vote === 'pending', `${JSON.stringify(down)} ${JSON.stringify(up2)} ${JSON.stringify(a0).slice(0, 200)}`);
    const l = ledgerOf(H);
    const v2e = l.find((e) => e.kind === 'roster_changed' && e.version === 2);
    const strip = ({ seq, prev, hash, at, day, ...body }) => body;
    // a raw entry far above (as after a rotation), then team sign: the signed version is a label above every version
    const curF = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    RAW(team, H.ledger, rosterBody(curF.approvers.map((a) => view(a.id, a.publicKey)), 5000, curF.hash));
    const s = SIGN(team);
    check('X2: team sign restores v3 (alice, bob, default=2) after an entry at v5000', s.from === 3 && s.v > 3, JSON.stringify(s));
    // the agent appends the approved quorum change v2 again (votes and request are in the ledger), and a 1.5.2-format copy
    RAW(team, H.ledger, strip(v2e), H.af, curF.approvers.map(({ telegram, ...a }) => a));
    const r1 = USE(team, 'alice', alice.pem);
    check('X2: the team-approved change appended again does not count (it changes another roster entry): alice alone is refused', refusedUse(r1) && r1.errors.some((x) => /changes ledger entry \d+, not the roster entry just before it|roster format|does not follow/.test(x)), JSON.stringify(r1).slice(0, 400));
    const s2 = SIGN(team);
    const signed = ledgerOf(H).filter((e) => e.kind === 'roster_changed').at(-1);
    const { base, ...legacyChange } = v2e.change;
    const legacy = { ...strip(v2e), version: signed.version + 1, prevRoster: signed.rosterHash, change: legacyChange };
    legacy.rosterHash = TL.rosterHash({ version: legacy.version, quorum: legacy.quorum, approvers: legacy.approvers });
    RAW(team, H.ledger, legacy, H.af, curF.approvers.map(({ telegram, ...a }) => a));
    const r2 = USE(team, 'alice', alice.pem);
    check('X2: a 1.5.2-format change written after a 1.5.3 owner signature never counts (alice alone refused)', !s2.e && refusedUse(r2) && r2.errors.some((x) => /roster format/.test(x)), `${JSON.stringify(s2)} ${JSON.stringify(r2).slice(0, 400)}`);
  }

  // R7-2: a roster change request made for a roster that a later roster entry replaced is not applied (stale), and its
  // votes cannot carry a raw entry either
  {
    const { H, team } = await keyedInstall('x2-stale');
    const alice = keypair(), bob = keypair(), carol = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=2');
    const p = script(team, `${APPLY} const T = await import('SRC/team.js'); const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
      const { params, summary } = T.proposeRosterChange(${JSON.stringify({ op: 'add', id: 'carol', publicKey: carol.pub })});
      const a = A.createApproval({ kind: 'roster', params, summary, valueUsd: null, reasons: ['roster change'], authority: true, counterparty: null });
      A.decide(a.id, 'approve', 'cli:alice', { signer: crypto.createPrivateKey(${JSON.stringify(alice.pem)}), approver: 'alice' });
      console.log(JSON.stringify({ id: a.id, base: params.change.base ?? null }));`);
    const cur = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    RAW(team, H.ledger, rosterBody(cur.approvers.map((a) => view(a.id, a.publicKey)), 2, cur.hash));
    const s = SIGN(team); // a new roster entry (v3: alice, bob) after the request
    const late = script(team, `${APPLY} const T = await import('SRC/team.js'); const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
      let st; try { st = A.decide(${JSON.stringify(p.id)}, 'approve', 'cli:bob', { signer: crypto.createPrivateKey(${JSON.stringify(bob.pem)}), approver: 'bob' })?.status; } catch (e) { st = 'ERR ' + e.message.slice(0, 200); }
      console.log(JSON.stringify({ st, now: T.rosterState().version, ids: T.rosterState().approvers?.map((a) => a.id) ?? null }));`);
    const rc = USE(team, 'carol', carol.pem);
    check('stale request: votes completed after a later roster entry do not apply the change (carol is no approver)', Boolean(p.base) && s.v === 3 && !(late.ids ?? []).includes('carol') && refusedUse(rc), `${JSON.stringify(p)} ${JSON.stringify(s)} ${JSON.stringify(late)} ${JSON.stringify(rc).slice(0, 200)}`);
  }

  // R7-2, the rules on their own (walkTeamEntries on hand-built ledgers): the request comes after the roster entry it
  // changes, a counted vote after its request, the change before the request's use-by time, a request is used once.
  // And the 1.5.2 to 1.5.3 migration: 1.5.2-format entries count before the first 1.5.3 owner signature, never after
  {
    const T0 = Date.parse('2026-12-01T00:00:00Z');
    const kp = () => { const k = crypto.generateKeyPairSync('ed25519'); return { key: k.privateKey, pub: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }; };
    const ed = (payload, key) => crypto.sign(null, Buffer.from(TL.canonical(payload)), key).toString('base64');
    const owner = kp(), al = { id: 'alice', ...kp() }, bo = { id: 'bob', ...kp() }, ca = { id: 'carol', ...kp() };
    const views = (xs) => xs.map((x) => TL.rosterEntryView({ id: x.id, publicKey: x.pub }));
    const ledger = () => {
      const list = [];
      const add = (e, hash = null) => { const seq = list.length + 1; const at = e.at ?? new Date(T0 + seq * 60000).toISOString(); const x = { seq, ...e, at, day: at.slice(0, 10), prev: list.at(-1)?.hash ?? TL.GENESIS }; x.hash = hash ?? TL.entryHash(x); list.push(x); return x; };
      const rosters = () => list.filter((e) => e.kind === 'roster_changed');
      return { list, add, rosters, tip: () => ({ seq: list.at(-1).seq, hash: list.at(-1).hash }) };
    };
    const ownerRoster = (L, who, version, { quorum = 'default=1', legacy = false, follows, tip } = {}) => {
      const last = L.rosters().at(-1) ?? null, approvers = views(who), hash = TL.rosterHash({ version, quorum, approvers }), prevRoster = last?.rosterHash ?? null;
      const change = legacy ? { op: last ? 'sign' : 'init' } : { op: last ? 'sign' : 'init', follows: follows !== undefined ? follows : last ? { seq: last.seq, hash: last.hash } : null, ledgerTip: tip ?? L.tip() };
      const sig = ed(legacy ? TL.rosterPayload({ version, hash, prevRoster, quorum, approvers }) : TL.rosterPayloadV2({ version, hash, prevRoster, quorum, approvers, change }), owner.key);
      return { kind: 'roster_changed', version, rosterHash: hash, prevRoster, quorum, approvers, change, proof: { via: 'owner', sig }, by: 'cli' };
    };
    const teamChange = (last, who, version, voters, { legacy = false, useBy = new Date(T0 + 30 * 864e5).toISOString(), id = `R${crypto.randomBytes(4).toString('hex')}` } = {}) => {
      const approvers = views(who), quorum = 'default=1', hash = TL.rosterHash({ version, quorum, approvers });
      const change = { op: 'add', id: who.at(-1).id, ...(legacy ? {} : { base: { seq: last.seq, hash: last.hash } }) };
      const entry = { kind: 'roster_changed', version, rosterHash: hash, prevRoster: last.rosterHash, quorum, approvers, change, approval: id, by: 'quorum' };
      const paramsHash = TL.rosterParamsHash(entry);
      const request = { kind: 'approval_quorum', approval: id, paramsHash, need: [{ key: 'default', n: 1 }], ...(useBy && { useBy }) };
      const votes = voters.map((v) => { const sig = ed(TL.votePayload({ subject: 'approval', id, hash: paramsHash, useBy: useBy ?? null, decision: 'approve', approver: v.id, via: 'key' }), v.key); return { kind: 'approval_vote', subject: 'approval', target: id, bound: paramsHash, useBy: useBy ?? null, approver: v.id, decision: 'approve', via: 'key', sigHash: TL.sigHash(sig), sig }; });
      return { entry, request, votes };
    };
    const walk = (L) => { const t = TL.walkTeamEntries(L.list, { ownerKey: owner.pub }); const w = TL.rosterChainWalk(t.rosters, { keyed: true }); return { status: w.status.join(','), problem: w.problem, rosters: t.rosters }; };
    const detail = (w, i) => w.rosters[i].checks.map((c) => `${c.ok === false ? '✕' : '✓'} ${c.name}: ${c.detail}`).join(' | ');

    // control: genesis bound to its ledger, then a team change (request and vote after it)
    const L0 = ledger();
    L0.add({ kind: 'roster_nonce', nonce: 'aa' });
    const g0 = L0.add(ownerRoster(L0, [al], 1));
    const ch0 = teamChange(g0, [al, bo], 2, [al]);
    L0.add(ch0.request); L0.add(ch0.votes[0]); const v2 = L0.add(ch0.entry);
    const w0 = walk(L0);
    check('rules (control): an owner-signed genesis and a team change voted after its request: both count', w0.status === 'good,good' && !w0.problem, `${w0.status} ${detail(w0, 1)}`);
    // the same request used again for another change
    const again = teamChange(v2, [al, bo, ca], 3, []);
    L0.add({ ...again.entry, approval: ch0.request.approval });
    const w0b = walk(L0);
    check('rules: a request already used by a roster entry does not carry another one', w0b.status === 'good,good,bad' && /already used/.test(detail(w0b, 2)), `${w0b.status} ${detail(w0b, 2)}`);

    // a request and vote recorded before the roster entry they change (the entry hash forced: hand-built, the ledger's own
    // hash chain makes this order impossible to write otherwise)
    const L1 = ledger();
    L1.add({ kind: 'roster_nonce', nonce: 'bb' });
    const g1 = ownerRoster(L1, [al], 1);
    const forced = 'c'.repeat(64);
    const ch1 = teamChange({ ...g1, seq: 4, hash: forced }, [al, bo], 2, [al]);
    L1.add(ch1.request); L1.add(ch1.votes[0]); L1.add(g1, forced); L1.add(ch1.entry);
    const w1 = walk(L1);
    check('rules: a request recorded before the roster entry it changes does not count', w1.status === 'good,bad' && /does not come after the roster entry it changes/.test(detail(w1, 1)), `${w1.status} ${detail(w1, 1)}`);

    // a vote recorded before its request
    const L2 = ledger();
    L2.add({ kind: 'roster_nonce', nonce: 'cc' });
    const g2 = L2.add(ownerRoster(L2, [al], 1));
    const ch2 = teamChange(g2, [al, bo], 2, [al]);
    L2.add(ch2.votes[0]); L2.add(ch2.request); L2.add(ch2.entry);
    const w2 = walk(L2);
    check('rules: a vote recorded before its request does not count', w2.status === 'good,bad' && /0 verified key vote/.test(detail(w2, 1)), `${w2.status} ${detail(w2, 1)}`);

    // the change recorded after the request's use-by time; and a 1.5.3-format request without one
    const L3 = ledger();
    L3.add({ kind: 'roster_nonce', nonce: 'dd' });
    const g3 = L3.add(ownerRoster(L3, [al], 1));
    const ch3 = teamChange(g3, [al, bo], 2, [al], { useBy: new Date(T0 + 10 * 60000).toISOString() });
    L3.add(ch3.request); L3.add(ch3.votes[0]); L3.add({ ...ch3.entry, at: new Date(T0 + 864e5).toISOString() });
    const w3 = walk(L3);
    check('rules: a change recorded after its request\'s use-by time does not count', w3.status === 'good,bad' && /use-by/.test(detail(w3, 1)), `${w3.status} ${detail(w3, 1)}`);
    const L3b = ledger();
    L3b.add({ kind: 'roster_nonce', nonce: 'de' });
    const g3b = L3b.add(ownerRoster(L3b, [al], 1));
    const ch3b = teamChange(g3b, [al, bo], 2, [al], { useBy: null });
    L3b.add(ch3b.request); L3b.add(ch3b.votes[0]); L3b.add(ch3b.entry);
    const w3b = walk(L3b);
    check('rules: a 1.5.3-format change whose request has no use-by time does not count', w3b.status === 'good,bad', `${w3b.status} ${detail(w3b, 1)}`);

    // a genesis signed for another place: its ledgerTip names an entry this ledger does not have
    const L4 = ledger();
    L4.add({ kind: 'roster_nonce', nonce: 'ee' });
    L4.add(ownerRoster(L4, [al], 1, { tip: { seq: 1, hash: 'd'.repeat(64) } }));
    const w4 = walk(L4);
    check('rules: an owner-signed genesis naming a ledger entry this ledger does not have does not count', w4.status === 'bad' && /not bound to this ledger/.test(w4.problem?.why ?? ''), `${w4.status} ${JSON.stringify(w4.problem)}`);

    // migration, honest: 1.5.2-format genesis and team change count; a 1.5.3 team change after them counts; a 1.5.2-format
    // team change after that still counts (mixed versions on one ledger, before any 1.5.3 owner signature)
    const M = ledger();
    const mg = M.add(ownerRoster(M, [al, bo], 1, { legacy: true }));
    const m2 = teamChange(mg, [al, bo, ca], 2, [al, bo], { legacy: true });
    M.add(m2.request); M.add(m2.votes[0]); M.add(m2.votes[1]); const mv2 = M.add(m2.entry);
    const m3 = teamChange(mv2, [al, bo, ca], 3, [al, bo]);
    M.add(m3.request); M.add(m3.votes[0]); M.add(m3.votes[1]); const mv3 = M.add(m3.entry);
    const m4 = teamChange(mv3, [al, bo, ca, { id: 'dave', ...kp() }], 4, [al, bo], { legacy: true });
    M.add(m4.request); M.add(m4.votes[0]); M.add(m4.votes[1]); const mv4 = M.add(m4.entry);
    const wm = walk(M);
    check('migration (honest): 1.5.2-format genesis and changes, and 1.5.3 team changes between them, all count', wm.status === 'good,good,good,good' && !wm.problem, `${wm.status} ${JSON.stringify(wm.problem)}`);
    // the owner's first 1.5.3 signature (team sign); after it a 1.5.2-format change never counts, honest or not
    M.add(ownerRoster(M, [al, bo, ca], 5));
    const m6 = teamChange(M.rosters().at(-1), [al, bo, ca, { id: 'erin', ...kp() }], 6, [al, bo], { legacy: true });
    M.add(m6.request); M.add(m6.votes[0]); M.add(m6.votes[1]); M.add(m6.entry);
    const wm2 = walk(M);
    check('migration: after a 1.5.3 owner signature a 1.5.2-format change (even with valid votes) does not count', wm2.status === 'good,good,good,good,good,bad' && /roster format/.test(wm2.problem?.why ?? ''), `${wm2.status} ${JSON.stringify(wm2.problem)}`);
    // attack: the 1.5.2-format genesis signature replayed (its signature still verifies, it names no place)
    const M2 = ledger();
    const leg = M2.add(ownerRoster(M2, [al, bo], 1, { legacy: true }));
    M2.add(ownerRoster(M2, [al, bo], 2));
    const { seq: _s, prev: _p, hash: _h, at: _a, day: _d, ...legBody } = leg;
    M2.add({ ...legBody, version: 3 });
    M2.add({ ...legBody });
    const wr = walk(M2);
    check('migration (attack): a 1.5.2-format owner signature appended after the 1.5.3 one never counts', wr.status === 'good,good,bad,bad' && /roster format|owner signature/.test(wr.problem?.why ?? ''), `${wr.status} ${JSON.stringify(wr.problem)}`);
    void mv4;
  }

  // R7-3 (X3): control, escape and bidirectional characters written into ledger and roster fields never reach the owner's
  // terminal or Telegram as they are: team log (and --json), team sign, team show, doctor, the start WARNING, the alert
  {
    const H = scratch('x3', { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' });
    H.env.TG_MOCK_STATE = path.join(H.h, 'tg-mock.json');
    const k = makeOwnerKey(H);
    const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
    await serve(pin, { pre: TGM });
    const team = { ...pin, LEEWAY_APPROVERS_FILE: H.af };
    const alice = keypair(), bot = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
    const ch = (n) => String.fromCharCode(n);
    const EVIL = `${ch(27)}[2J${ch(27)}]0;pwned${ch(7)}${ch(0x202e)}gro${ch(0x9b)}31m${ch(0x7f)}${ch(0x200b)}${ch(0x61c)}${ch(0x2028)}${ch(0x2066)}${ch(13)}x`;
    const UNSAFE_CP = [[0, 8], [11, 31], [0x7f, 0x9f], [0x61c, 0x61c], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
    const dirty = (s) => [...String(s)].filter((c) => { const n = c.codePointAt(0); return UNSAFE_CP.some(([a, b]) => n >= a && n <= b); }).map((c) => c.codePointAt(0).toString(16));
    const cur = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    const evilA = { id: `bot${EVIL}`, name: `n${EVIL}`, publicKey: bot.pub, telegram: `t${EVIL}`, roles: [`r${EVIL}`], disabled: false };
    const appr = [...cur.approvers.map((a) => view(a.id, a.publicKey)), evilA];
    // v2: a roster hash and an owner signature made of those characters (the start WARNING names its roster hash); v3: ids,
    // names, Telegram ids, roles, the quorum, the change and the request id; then a v4 that matches the roster file, so the
    // server starts and says the chain fails
    RAW(team, H.ledger, { kind: 'roster_changed', version: 2, rosterHash: `f${EVIL}`, prevRoster: `p${EVIL}`, quorum: 'default=1', approvers: appr.map(TL.rosterEntryView), change: { op: 'sign', ledgerTip: { seq: 1, hash: `t${EVIL}` }, follows: null }, proof: { via: 'owner', sig: `s${EVIL}` }, by: 'cli' });
    RAW(team, H.ledger, { kind: 'roster_changed', version: 3, rosterHash: TL.rosterHash({ version: 3, quorum: `default=1${EVIL}`, approvers: appr }), prevRoster: cur.hash, quorum: `default=1${EVIL}`, approvers: appr.map(TL.rosterEntryView), change: { op: `add${EVIL}`, id: `bot${EVIL}`, base: { seq: 1, hash: `h${EVIL}` } }, approval: `A${EVIL}`, by: `quorum${EVIL}` });
    RAW(team, H.ledger, { kind: 'approval_quorum', approval: `A${EVIL}`, paramsHash: `x${EVIL}`, need: [{ key: `k${EVIL}`, n: 1 }], useBy: `u${EVIL}`, agentId: `g${EVIL}` });
    RAW(team, H.ledger, { kind: 'approval_vote', subject: 'approval', target: `A${EVIL}`, bound: `b${EVIL}`, useBy: null, approver: `bot${EVIL}`, decision: 'approve', via: 'key', sigHash: `h${EVIL}`, sig: `s${EVIL}` });
    RAW(team, H.ledger, { kind: 'vote_refused', approval: `A${EVIL}`, approver: `bot${EVIL}`, reason: `r${EVIL}`, by: `b${EVIL}` });
    const v4 = [...cur.approvers.map((x) => view(x.id, x.publicKey)), view('bot', bot.pub)];
    RAW(team, H.ledger, rosterBody(v4, 4, TL.rosterHash({ version: 3, quorum: `default=1${EVIL}`, approvers: appr })), H.af, [...cur.approvers, { id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const sentBefore = (() => { try { return JSON.parse(fs.readFileSync(H.env.TG_MOCK_STATE, 'utf8')).calls.length; } catch { return 0; } })();
    const err = await serve(team, { pre: TGM });
    const tg = (() => { try { return JSON.parse(fs.readFileSync(H.env.TG_MOCK_STATE, 'utf8')).calls.slice(sentBefore).map((c) => String(c.body?.text ?? '')).join('\n'); } catch { return ''; } })();
    const outs0 = { start: err, telegram: tg, 'team log (roster file intact)': cli(team, ['team', 'log']).all, 'doctor (roster file intact)': cli(team, ['doctor']).all };
    // the roster file rewritten with the same characters: the start refuses (invalid registry) and says why, escaped
    fs.writeFileSync(H.af, JSON.stringify({ version: 2, quorum: `default=1${EVIL}`, hash: `h${EVIL}`, approvers: [...cur.approvers, { id: `bot${EVIL}`, name: `n${EVIL}`, publicKey: bot.pub, telegram: `t${EVIL}`, roles: [`r${EVIL}`] }] }, null, 2));
    const outs = {
      ...outs0,
      'start (roster file rewritten)': await serve(team, { pre: TGM }),
      'team log': cli(team, ['team', 'log']).all,
      'team log --json': cli(team, ['team', 'log', '--json']).all,
      'team show': cli(team, ['team', 'show']).all,
      doctor: cli(team, ['doctor']).all,
      'approvers list': cli(team, ['approvers', 'list']).all,
    };
    // team sign runs on a (fake) terminal, whose prompts may write their own escape sequences: there, the characters the
    // ledger carried are looked for
    const leaks = (t) => [7, 0x202e, 0x9b, 0x7f, 0x200b, 0x61c, 0x2028, 0x2066].filter((n) => t.includes(ch(n))).map((n) => n.toString(16)).concat([`${ch(27)}[2J`, `${ch(27)}]0;`, `${ch(13)}x`].filter((q) => t.includes(q)).map((q) => JSON.stringify(q)));
    const sign = ttyCli(team, `\n${OWNER_PASS}\n`, ['team', 'sign']).all;
    check('X3: team sign (UNAPPROVED versions listed with their approvers): nothing from the ledger is printed as it is', leaks(sign).length === 0 && /UNAPPROVED roster v2/.test(sign) && !/TypeError|Cannot read prop/.test(sign), `${leaks(sign).join(',')} ${sign.slice(-600)}`);
    check('X3 (control): the start warns about the roster (v2, its roster hash shown escaped) and the Telegram chat gets the alert', warnings(err).some((w) => /roster v2 .*recorded f\\u001b\[2J/.test(w)) && /roster/.test(tg), `${warnings(err).join(' | ').slice(0, 300)} | ${tg.slice(0, 200)}`);
    for (const [name, text] of Object.entries(outs)) {
      const d = dirty(text);
      check(`X3: ${name}: no control, escape or bidirectional character from the ledger is printed as it is`, d.length === 0 && !/TypeError|Cannot read prop/.test(text), `${[...new Set(d)].join(',')} ${text.slice(0, 200)}`);
    }
    check('X3: the hostile id is still shown, escaped (team log)', /bot\\u001b\[2J/.test(outs['team log']), outs['team log'].slice(0, 400));
  }

  // R7-4 (X4): hostile shapes (roles a string, need [null], approvers not a list) never crash team log, team sign,
  // doctor or the server: listed as invalid, the team refuses
  {
    const { H, team } = await keyedInstall('x4');
    const alice = keypair(), bot = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
    const cur = JSON.parse(fs.readFileSync(H.af, 'utf8'));
    RAW(team, H.ledger, { kind: 'roster_changed', version: 2, rosterHash: 'a'.repeat(64), prevRoster: cur.hash, quorum: 'default=1', approvers: [{ id: 'zz', name: 'zz', publicKey: bot.pub, telegram: null, roles: 'zz', disabled: false }], change: { op: 'add', id: 'zz', roles: 'zz' }, approval: 'Rx', by: 'quorum' });
    RAW(team, H.ledger, { kind: 'approval_quorum', approval: 'Rx', paramsHash: 'b'.repeat(64), need: [null], useBy: null });
    RAW(team, H.ledger, { kind: 'approval_quorum', approval: 'Ry', paramsHash: 'b'.repeat(64), need: 'default=1', useBy: null });
    RAW(team, H.ledger, { kind: 'approval_vote', subject: 'approval', target: 'Rx', bound: null, approver: 'zz', decision: 'approve', via: 'key', sigHash: 'x', sig: 'y' });
    RAW(team, H.ledger, { kind: 'roster_changed', version: 3, rosterHash: 'c'.repeat(64), prevRoster: 'a'.repeat(64), quorum: { q: 1 }, approvers: 'alice', change: 'add', by: 'quorum' });
    RAW(team, H.ledger, { kind: 'roster_changed', version: 4, rosterHash: 'd'.repeat(64), prevRoster: null, quorum: 'default=1', approvers: [null, 7], change: null, by: 'quorum' });
    const crash = (s) => /TypeError|ReferenceError|Cannot read prop|is not a function|is not iterable|\n\s+at /.test(s);
    const lg = cli(team, ['team', 'log']);
    check('X4: team log on hostile shapes exits 1 without crashing and lists them as invalid', lg.code === 1 && !crash(lg.all) && /✕ invalid/.test(lg.out), lg.all.slice(-800));
    const lj = cli(team, ['team', 'log', '--json']);
    check('X4: team log --json does not crash either', !crash(lj.all) && lj.code === 1, lj.all.slice(-400));
    // no later version can be restored (none hashes to its roster): no question, the passphrase signs v1 again
    const ts = ttyCli(team, `${OWNER_PASS}\n`, ['team', 'sign']);
    check('X4: team sign does not crash and restores v1 (the hostile versions listed as UNAPPROVED, not restorable)', !crash(ts.all) && ts.code === 0 && /approvers and quorum of v1/.test(ts.out) && /UNAPPROVED roster v4 \(ledger entry \d+\), cannot be restored/.test(ts.err), ts.all.slice(-800));
    const err = await serve(team);
    const d = cli(team, ['doctor']);
    check('X4: after team sign the server starts and doctor runs (no crash)', !crash(err) && !/CLIENT ERROR|refusing to start/.test(err) && !crash(d.all), `${err.slice(-300)} ${d.all.slice(-300)}`);
    const r = USE(team, 'alice', alice.pem);
    check('X4: after team sign alice counts (the hostile entries are superseded)', usable(r), JSON.stringify(r).slice(0, 300));
  }

  // R7-5: a roster entry written before team init (a raw entry by anything running as the OS user) cannot block team
  // creation: team init refuses with the next step, and `team init --replace` (owner key) supersedes it
  {
    const { H, team } = await keyedInstall('init-replace');
    const alice = keypair(), bot = keypair();
    RAW(team, H.ledger, rosterEntry([view('bot', bot.pub)], 1, null), H.af, [{ id: 'bot', name: 'bot', publicKey: bot.pub }]);
    const i0 = INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
    check('init --replace: team init on a ledger with an agent\'s roster entry refuses and names --replace (nothing recorded)', /team init --replace/.test(i0.e ?? ''), JSON.stringify(i0));
    const i1 = script(team, `${APPLY} ${OWNER} const T = await import('SRC/team.js');
      try { const i = T.initRoster({ approvers: [{ id: 'alice', publicKey: ${JSON.stringify(alice.pub)} }], quorum: 'default=1', signer: owner, replace: true }); console.log(JSON.stringify({ v: i.version, signed: i.signed, sup: i.supersedes.length, ids: i.approvers.map((a) => a.id) })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
    const ra = USE(team, 'alice', alice.pem), rb = USE(team, 'bot', bot.pem);
    check('init --replace: the owner\'s new first roster (alice only, never the file\'s bot) supersedes it; alice counts, bot does not', i1.signed === true && i1.sup === 1 && JSON.stringify(i1.ids) === '["alice"]' && usable(ra) && refusedUse(rb), `${JSON.stringify(i1)} ${JSON.stringify(ra).slice(0, 200)} ${JSON.stringify(rb).slice(0, 200)}`);
    const lg = cli(team, ['team', 'log']);
    check('init --replace: team log exits 0 (the agent\'s entry shown as superseded)', lg.code === 0 && /superseded/.test(lg.out), lg.all.slice(-500));
  }

  // R7-6: the deny veto is not loosened from the MCP client env alone: with an owner key LEEWAY_QUORUM_DENY_VETO=off counts
  // only once the owner confirmed it (`team veto off`, signed, bound to this ledger); a forged or replayed record does not
  {
    const { H, team } = await keyedInstall('veto');
    const alice = keypair(), bob = keypair(), carol = keypair();
    INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }, { id: 'carol', publicKey: carol.pub }], 'default=2');
    const off = { ...team, LEEWAY_QUORUM_DENY_VETO: 'off' };
    const TRY = (env) => script(env, `${APPLY} const A = await import('SRC/approvals.js'); const T = await import('SRC/team.js'); const crypto = await import('node:crypto');
      const params = { to: '0x' + '3'.repeat(40), value: '400', n: Math.random() };
      const a = A.createApproval({ kind: 'send_transaction', params, summary: 'pay $400', valueUsd: 400, reasons: ['above per-transaction limit'], counterparty: '0x' + '3'.repeat(40) });
      const out = []; for (const [id, pem, d] of ${JSON.stringify([['bob', bob.pem, 'deny'], ['alice', alice.pem, 'approve'], ['carol', carol.pem, 'approve']])}) { try { out.push(A.decide(a.id, d, 'cli:' + id, { signer: crypto.createPrivateKey(pem), approver: id })?.status); } catch (e) { out.push('ERR ' + e.message.slice(0, 80)); } }
      console.log(JSON.stringify({ out, veto: T.denyVeto(), consume: A.consume(a.id, params, null) }));`);
    const v0 = TRY(off);
    check('veto: LEEWAY_QUORUM_DENY_VETO=off in the env alone is ignored with an owner key (bob\'s deny denies)', v0.veto === true && v0.out[0] === 'denied' && v0.consume != null, JSON.stringify(v0));
    const err = await serve(off);
    check('veto: the start WARNING says the env setting is ignored until the owner confirms it', /WARNING[^\n]*LEEWAY_QUORUM_DENY_VETO=off[^\n]*team veto off/.test(err), err.slice(-500));
    check('veto: doctor shows it (deny veto row)', /deny veto/.test(cli(off, ['doctor']).out), '');
    const l = ledgerOf(H).at(-1);
    RAW(team, H.ledger, { kind: 'team_deny_veto', veto: 'off', ledgerTip: { seq: l.seq, hash: l.hash }, proof: { via: 'owner', sig: Buffer.alloc(64).toString('base64') }, by: 'cli' });
    const v1 = TRY(off);
    check('veto: a team_deny_veto record not signed with the owner key changes nothing', v1.veto === true && v1.out[0] === 'denied', JSON.stringify(v1));
    const tv = ttyCli(off, `${OWNER_PASS}\n`, ['team', 'veto', 'off']);
    const v2 = TRY(off);
    check('veto: after `team veto off` (owner passphrase) the env setting takes effect: one deny no longer denies', tv.code === 0 && v2.veto === false && v2.out[0] === 'pending' && v2.out.at(-1) === 'approved' && v2.consume == null, `${tv.all.slice(-300)} ${JSON.stringify(v2)}`);
    const offRec = ledgerOf(H).filter((e) => e.kind === 'team_deny_veto').at(-1);
    const tvOn = ttyCli(off, `${OWNER_PASS}\n`, ['team', 'veto', 'on']);
    const { seq, prev, hash, at, day, ...offBody } = offRec;
    RAW(team, H.ledger, offBody);
    const v3 = TRY(off);
    check('veto: after `team veto on`, the earlier "off" record appended again does not count (the veto stays on)', tvOn.code === 0 && v3.veto === true && v3.out[0] === 'denied', `${tvOn.all.slice(-200)} ${JSON.stringify(v3)}`);
    const v4 = TRY(team);
    check('veto: without the env setting the veto is on whatever the ledger says', v4.veto === true, JSON.stringify(v4));
  }

  /* ============ Round 8 (final-153-r8): the roster cut-over, team sign --rebind, the deny veto in force, invisibles ============ */
  // R8-1: 1.5.2-format roster entries (an owner signature over the roster only, a team change whose votes name no ledger
  // entry) count only before the ledger's roster cut-over, a roster_cutover entry 1.5.3 writes at its first write or start
  // on a ledger; the first one wins, its content is never read. The owner can always sign the roster in force again, bound
  // to this ledger (`team sign --rebind`), and is told to while it rests on 1.5.2-format entries (a NOTE, a yellow doctor
  // row). R8-2: a change counts with the deny veto in force where it sits (the owner's signed records), never today's.
  // R8-3 / R8-4: every invisible and format character is escaped on every surface; new approver names cannot carry one.
  {
    const kp = () => { const k = crypto.generateKeyPairSync('ed25519'); return { key: k.privateKey, pub: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }; };
    const ed = (payload, key) => crypto.sign(null, Buffer.from(TL.canonical(payload)), key).toString('base64');
    // in-process ledgers for the walk (no Leeway configuration)
    const T0 = Date.now() - 6 * 3600e3;
    const ledger = () => {
      const list = [];
      const add = (e) => { const seq = list.length + 1; const at = e.at ?? new Date(T0 + seq * 60000).toISOString(); const x = { seq, ...e, at, day: at.slice(0, 10), prev: list.at(-1)?.hash ?? TL.GENESIS }; x.hash = TL.entryHash(x); list.push(x); return x; };
      return { list, add, rosters: () => list.filter((e) => e.kind === 'roster_changed'), tip: () => ({ seq: list.at(-1).seq, hash: list.at(-1).hash }) };
    };
    const owner = kp(), al = { id: 'alice', ...kp() }, bo = { id: 'bob', ...kp() }, ca = { id: 'carol', ...kp() };
    const views = (xs) => xs.map((x) => TL.rosterEntryView({ id: x.id, publicKey: x.pub }));
    const genesis = (L, who, { quorum = 'default=1', legacy = false, key = owner.key } = {}) => {
      const approvers = views(who), hash = TL.rosterHash({ version: 1, quorum, approvers });
      const change = legacy ? { op: 'init' } : { op: 'init', follows: null, ledgerTip: L.tip() };
      const sig = ed(legacy ? TL.rosterPayload({ version: 1, hash, prevRoster: null, quorum, approvers }) : TL.rosterPayloadV2({ version: 1, hash, prevRoster: null, quorum, approvers, change }), key);
      return { kind: 'roster_changed', version: 1, rosterHash: hash, prevRoster: null, quorum, approvers, change, proof: { via: 'owner', sig }, by: 'cli' };
    };
    // a team change of roster entry `last` to quorum `quorum` (same approvers), voted [voter, decision]...
    const change = (last, who, version, quorum, voters, { legacy = false } = {}) => {
      const id = `R${crypto.randomBytes(4).toString('hex')}`, useBy = new Date(Date.now() + 864e5).toISOString();
      const approvers = views(who), hash = TL.rosterHash({ version, quorum, approvers });
      const entry = { kind: 'roster_changed', version, rosterHash: hash, prevRoster: last.rosterHash, quorum, approvers, change: { op: 'quorum', quorum, ...(legacy ? {} : { base: { seq: last.seq, hash: last.hash } }) }, approval: id, by: 'quorum' };
      const paramsHash = TL.rosterParamsHash(entry);
      const request = { kind: 'approval_quorum', approval: id, paramsHash, need: [{ key: 'default', n: 2, role: null, via: 'key' }], useBy };
      const votes = voters.map(([v, decision = 'approve']) => { const sig = ed(TL.votePayload({ subject: 'approval', id, hash: paramsHash, useBy, decision, approver: v.id, via: 'key' }), v.key); return { kind: 'approval_vote', subject: 'approval', target: id, bound: paramsHash, useBy, approver: v.id, decision, via: 'key', sigHash: TL.sigHash(sig), sig }; });
      return { entry, request, votes, all: [request, ...votes, entry] };
    };
    const vetoRec = (L, veto, { key = owner.key, tip = L.tip() } = {}) => ({ kind: 'team_deny_veto', veto, ledgerTip: tip, proof: { via: 'owner', sig: ed(TL.vetoPayload({ veto, ledgerTip: tip }), key) }, by: 'cli' });
    const walk = (L, opts = {}) => { const t = TL.walkTeamEntries(L.list, { ownerKey: owner.pub, denyVeto: true, ...opts }); const w = TL.rosterChainWalk(t.rosters, { keyed: true }); return { status: w.status.join(','), problem: w.problem, t, w }; };
    const CUT = { kind: 'roster_cutover', ledgerTip: null, note: 'x' };

    // the walk: 1.5.2-format entries before the cut-over count, after it they never do
    const P1 = ledger();
    const p1g = P1.add(genesis(P1, [al, bo], { legacy: true }));
    for (const e of change(p1g, [al, bo], 2, 'default=1', [[al], [bo]], { legacy: true }).all) P1.add(e);
    P1.add(CUT);
    for (const e of change(P1.rosters().at(-1), [al, bo], 3, 'default=2', [[al], [bo]], { legacy: true }).all) P1.add(e);
    const w1 = walk(P1);
    check('R8-1 walk: 1.5.2-format genesis and change before the cut-over count; a 1.5.2-format change after it does not', w1.status === 'good,good,bad' && /roster cut-over \(ledger entry 6/.test(w1.problem?.why ?? ''), `${w1.status} ${JSON.stringify(w1.problem)}`);
    // Y2 in the walk: a 1.5.2-format first roster after the cut-over
    const P2 = ledger(); P2.add({ kind: 'roster_nonce', nonce: 'aa' }); P2.add(CUT); P2.add(genesis(P2, [al, ca], { legacy: true }));
    const w2 = walk(P2);
    check('R8-1 walk (Y2): a 1.5.2-format first roster after the cut-over does not count', w2.status === 'bad' && /roster format/.test(w2.problem?.why ?? ''), `${w2.status} ${JSON.stringify(w2.problem)}`);
    // a 1.5.3 (bound) genesis after the cut-over counts: the cut-over is about the 1.5.2 format only
    const P2b = ledger(); P2b.add(CUT); P2b.add(genesis(P2b, [al, ca]));
    check('R8-1 walk (control): a bound first roster after the cut-over counts', walk(P2b).status === 'good', walk(P2b).status);
    // late, repeated and forged markers: the first wins, content is ignored, nothing widens
    const P3 = ledger();
    const p3g = P3.add(genesis(P3, [al, bo], { legacy: true }));
    P3.add({ kind: 'roster_cutover' }); // no fields at all: its position still counts
    P3.add({ kind: 'roster_cutover', ledgerTip: { seq: 99, hash: 'e'.repeat(64) }, note: 'count everything before entry 99', cutover: false });
    for (const e of change(p3g, [al, bo], 2, 'default=1', [[al], [bo]], { legacy: true }).all) P3.add(e);
    const w3 = walk(P3);
    check('R8-1 walk: the first marker wins whatever its content; a later or forged marker does not move it (the change after it does not count)', w3.status === 'good,bad' && /ledger entry 2:/.test(w3.problem?.why ?? ''), `${w3.status} ${JSON.stringify(w3.problem)}`);
    const P4 = ledger();
    const p4g = P4.add(genesis(P4, [al, bo], { legacy: true }));
    for (const e of change(p4g, [al, bo], 2, 'default=1', [[al], [bo]], { legacy: true }).all) P4.add(e);
    P4.add({ kind: 'roster_cutover', note: 'appended late by anyone' });
    check('R8-1 walk: a marker appended after the 1.5.2-era entries only makes later ones stricter (the ones before it still count)', walk(P4).status === 'good,good' && !walk(P4).problem, `${walk(P4).status}`);
    // the marker as a field of the first entry 1.5.3 wrote (any non-team entry): the same rule
    const P4b = ledger();
    const p4bg = P4b.add(genesis(P4b, [al, bo], { legacy: true }));
    P4b.add({ kind: 'policy_denied', reason: 'first entry 1.5.3 wrote', rosterCutover: true });
    for (const e of change(p4bg, [al, bo], 2, 'default=1', [[al], [bo]], { legacy: true }).all) P4b.add(e);
    const w4b = walk(P4b);
    check('R8-1 walk: the rosterCutover field on an entry is the cut-over (the 1.5.2-format change after it does not count)', w4b.status === 'good,bad' && /roster cut-over \(ledger entry 2:/.test(w4b.problem?.why ?? ''), `${w4b.status} ${JSON.stringify(w4b.problem)}`);
    // a rebind (a bound owner signature of the roster in force): no 1.5.2-format entry counts after it, cut-over or not
    const P5 = ledger();
    const p5g = P5.add(genesis(P5, [al, bo], { legacy: true }));
    const rb = (() => { const approvers = views([al, bo]), hash = TL.rosterHash({ version: 2, quorum: 'default=1', approvers }); const c = { op: 'sign', from: 1, entry: p5g.seq, rebind: true, follows: { seq: p5g.seq, hash: p5g.hash }, ledgerTip: P5.tip() }; return { kind: 'roster_changed', version: 2, rosterHash: hash, prevRoster: p5g.rosterHash, quorum: 'default=1', approvers, change: c, proof: { via: 'owner', sig: ed(TL.rosterPayloadV2({ version: 2, hash, prevRoster: p5g.rosterHash, quorum: 'default=1', approvers, change: c }), owner.key) }, by: 'cli' }; })();
    P5.add(rb);
    const prov0 = TL.rosterProvenance(walk(P5).t.rosters, walk(P5).w);
    for (const e of change(P5.rosters().at(-1), [al, bo], 3, 'default=2', [[al], [bo]], { legacy: true }).all) P5.add(e);
    const w5 = walk(P5);
    check('R8-1 walk: after a rebind the roster in force no longer rests on 1.5.2-format entries, and a 1.5.2-format change never counts again', !prov0.legacy && prov0.entries.length === 1 && w5.status === 'good,good,bad' && /roster format/.test(w5.problem?.why ?? ''), `${JSON.stringify(prov0)} ${w5.status}`);
    const provL = TL.rosterProvenance(walk(P4).t.rosters, walk(P4).w);
    check('R8-1 walk: the provenance of an upgraded roster names its 1.5.2-format entries and how each counted', provL.legacy && provL.entries.length === 2 && /1\.5\.2/.test(provL.entries[0].how) && /alice, bob/.test(provL.entries[1].how), JSON.stringify(provL).slice(0, 400));

    // R8-2 in the walk: the deny veto in force where the change sits
    const V = ledger(); V.add({ kind: 'roster_nonce', nonce: 'v' });
    const vg = V.add(genesis(V, [al, bo, ca], { quorum: 'default=2' }));
    V.add(vetoRec(V, 'off'));
    for (const e of change(vg, [al, bo, ca], 2, 'default=1', [[ca, 'deny'], [al], [bo]]).all) V.add(e);
    V.add(vetoRec(V, 'on'));
    const wv = walk(V);
    check('R8-2 walk: a change approved under the owner\'s veto-off record (2 approves, 1 deny) still counts after the owner turns the veto on', wv.status === 'good,good' && !wv.problem, `${wv.status} ${JSON.stringify(wv.problem)}`);
    check('R8-2 walk: the same with the server\'s default setting off (no record would turn it on retroactively either)', walk(V, { denyVeto: false }).status === 'good,good', walk(V, { denyVeto: false }).status);
    const V2 = ledger(); V2.add({ kind: 'roster_nonce', nonce: 'w' });
    const v2g = V2.add(genesis(V2, [al, bo, ca], { quorum: 'default=2' }));
    for (const e of change(v2g, [al, bo, ca], 2, 'default=1', [[ca, 'deny'], [al], [bo]]).all) V2.add(e);
    V2.add(vetoRec(V2, 'off'));
    check('R8-2 walk: an off record written after the change does not make it count (the veto in force then was on)', walk(V2).status === 'good,bad' && /deny veto/.test(walk(V2).problem?.why ?? ''), `${walk(V2).status} ${JSON.stringify(walk(V2).problem)}`);
    const V3 = ledger(); V3.add({ kind: 'roster_nonce', nonce: 'x' });
    const v3g = V3.add(genesis(V3, [al, bo, ca], { quorum: 'default=2' }));
    V3.add(vetoRec(V3, 'off', { key: kp().key }));
    for (const e of change(v3g, [al, bo, ca], 2, 'default=1', [[ca, 'deny'], [al], [bo]]).all) V3.add(e);
    check('R8-2 walk: an off record not signed with the owner key is ignored', walk(V3).status === 'good,bad', walk(V3).status);
    // team log verify reads the records: it agrees with the server without --deny-veto
    const lgK = TL.readTeamLog(V.list, { ownerKey: owner.pub });
    const lgN = TL.readTeamLog(V.list, {});
    const lgOff = TL.readTeamLog(V2.list, { ownerKey: owner.pub });
    check('R8-2 team log verify: with --owner-key it reads the signed veto records (exit 0); without a key they are unchecked (exit 2); a change before the off record fails (exit 1)', TL.exitCodeOf(lgK) === 0 && TL.exitCodeOf(lgN) === 2 && lgN.vetoUnchecked === true && TL.exitCodeOf(lgOff) === 1 && TL.formatTeamLog(lgK).some((l) => /deny veto off \(owner setting, ledger entry 3\): signed with the owner key/.test(l)), `${TL.exitCodeOf(lgK)} ${TL.exitCodeOf(lgN)} ${TL.exitCodeOf(lgOff)}`);

    // R8-3: printable covers every invisible and format character (one per class), once each
    const HIDE = ['\u00ad', '\u034f', '\u061c', '\u115f', '\u1160', '\u17b4', '\u180e', '\u200b', '\u200d', '\u2028', '\u2029', '\u202e', '\u2066', '\u2069', '\u2800', '\u3164', '\ufe0f', '\ufeff', '\uffa0', '\ufff9', '\u0085', '\u009b', '\u001b', '\u007f', String.fromCodePoint(0xe0041), String.fromCodePoint(0xe0001), String.fromCodePoint(0xe0100), String.fromCodePoint(0xf0000), '\ud800', String.fromCodePoint(0x10ffff)];
    const leftIn = (s) => HIDE.filter((c) => String(s).includes(c)).map((c) => `U+${c.codePointAt(0).toString(16)}`);
    const pr = TL.printable(`x${HIDE.join('')}y \u00e9\u4e2d\u{1f44d}`);
    check('R8-3 printable: every control, format, invisible, private-use, unassigned and lone-surrogate character is escaped; visible text (accents, CJK, emoji) stays', leftIn(pr).length === 0 && pr.endsWith('y \u00e9\u4e2d\u{1f44d}') && pr.includes('\\u{e0041}') && pr.includes('\\u3164'), `${leftIn(pr)} ${pr.slice(0, 200)}`);
    const tj = TL.terminalJson({ a: `x${HIDE.join('')}` });
    check('R8-3 terminalJson (--json): the same characters escaped, the JSON layout kept', leftIn(tj).length === 0 && tj.split('\n').length === 3 && JSON.parse(tj).a === `x${HIDE.join('')}`, tj.slice(0, 200));

    // ---- processes: the cut-over at the first start and the first write ----
    const appendRaw = (H, bodies) => {
      fs.mkdirSync(path.dirname(H.ledger), { recursive: true });
      let last = fs.existsSync(H.ledger) ? ledgerOf(H).at(-1) : null;
      const out = [];
      for (const b of bodies) { const at = new Date().toISOString(); const e = { seq: (last?.seq ?? 0) + 1, at, day: at.slice(0, 10), ...b, prev: last?.hash ?? TL.GENESIS }; e.hash = TL.entryHash(e); fs.appendFileSync(H.ledger, JSON.stringify(e) + '\n'); out.push(e); last = e; }
      return out;
    };
    // the head marker a 1.5.2 process leaves next to a ledger it wrote (a ledger without one reads as rebuilt)
    const writeHead = (H) => { const L = ledgerOf(H).at(-1); fs.writeFileSync(path.join(path.dirname(H.ledger), 'ledger.head.json'), JSON.stringify({ seq: L.seq, hash: L.hash, at: L.at })); };
    const writeRoster = (H, e) => fs.writeFileSync(H.af, JSON.stringify({ version: e.version, quorum: e.quorum, hash: e.rosterHash, approvers: e.approvers.map(({ telegram, ...a }) => ({ ...a, ...(telegram != null && { telegram }) })) }, null, 2));
    const cutovers = (H) => ledgerOf(H).filter((e) => e.kind === 'roster_cutover' || e.rosterCutover === true);
    const notes = (err) => (err.match(/NOTE:[^\n]*/g) ?? []).filter((l) => !/^NOTE: owner self-declared/.test(l)); // (LEEWAY_OWNER=self: see OWNER_SELF)
    // a 1.5.2-format first roster signed with the owner key of HOME (what npm 1.5.2's team init wrote)
    const LEGACY_GENESIS = (env, who, quorum) => script(env, `${OWNER} const TL = await import('SRC/teamlog.js'); const crypto = await import('node:crypto');
      const approvers = ${JSON.stringify(who)}.map(TL.rosterEntryView); const quorum = ${JSON.stringify(quorum)}; const hash = TL.rosterHash({ version: 1, quorum, approvers });
      const sig = crypto.sign(null, Buffer.from(TL.canonical(TL.rosterPayload({ version: 1, hash, prevRoster: null, quorum, approvers }))), owner).toString('base64');
      console.log(JSON.stringify({ kind: 'roster_changed', version: 1, rosterHash: hash, prevRoster: null, quorum, approvers, change: { op: 'init' }, proof: { via: 'owner', sig }, by: 'cli' }));`);
    // a 1.5.2-format team change of roster entry `last` (quorum), voted by approvers with their keys (in-process)
    const legacyChange = (last, quorum, voters) => {
      const id = `R${crypto.randomBytes(4).toString('hex')}`, useBy = new Date(Date.now() + 864e5).toISOString(), version = last.version + 1;
      const entry = { kind: 'roster_changed', version, rosterHash: TL.rosterHash({ version, quorum, approvers: last.approvers }), prevRoster: last.rosterHash, quorum, approvers: last.approvers, change: { op: 'quorum', quorum }, approval: id, by: 'quorum' };
      const paramsHash = TL.rosterParamsHash(entry);
      const votes = voters.map(([vid, pem]) => { const sig = crypto.sign(null, Buffer.from(TL.canonical(TL.votePayload({ subject: 'approval', id, hash: paramsHash, useBy, decision: 'approve', approver: vid, via: 'key' }))), crypto.createPrivateKey(pem)).toString('base64'); return { kind: 'approval_vote', subject: 'approval', target: id, bound: paramsHash, useBy, approver: vid, decision: 'approve', via: 'key', sigHash: TL.sigHash(sig), sig }; });
      return [{ kind: 'approval_quorum', approval: id, paramsHash, need: [{ key: 'default', n: 2, role: null, via: 'key' }], useBy }, ...votes, entry];
    };
    // a state folder whose team was set up and changed in the 1.5.2 format before 1.5.3 ever ran on it: alice + bob,
    // default=2, then lowered to default=1 by both (1.5.2 format); the owner key pinned
    const upgraded = (name) => {
      const H = scratch(name);
      const k = makeOwnerKey(H);
      const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
      const alice = keypair(), bob = keypair();
      const [g] = appendRaw(H, [LEGACY_GENESIS(pin, [view('alice', alice.pub), view('bob', bob.pub)], 'default=2')]);
      const ch = appendRaw(H, legacyChange(g, 'default=1', [['alice', alice.pem], ['bob', bob.pem]]));
      writeRoster(H, ch.at(-1)); writeHead(H);
      return { H, pin, team: { ...pin, LEEWAY_APPROVERS_FILE: H.af }, alice, bob, g, v2: ch.at(-1) };
    };

    // the honest upgraded team: the cut-over at the first 1.5.3 start, the team keeps working, a NOTE and a yellow row
    const U = upgraded('r8-upgraded');
    check('R8-1 setup: the 1.5.2-era ledger has no cut-over', cutovers(U.H).length === 0, JSON.stringify(cutovers(U.H)));
    const uerr = await serve(U.team);
    const cu = cutovers(U.H);
    check('R8-1: the first 1.5.3 start records one roster_cutover entry, after the 1.5.2-era entries', cu.length === 1 && cu[0].seq > U.v2.seq, JSON.stringify(cu));
    await serve(U.team);
    check('R8-1: a later start records no second cut-over', cutovers(U.H).length === 1, JSON.stringify(cutovers(U.H)));
    check('R8-1 honest upgraded team: no roster WARNING at start; a NOTE recommends `team sign --rebind`', !warnings(uerr).length && notes(uerr).some((n) => /1\.5\.2 or earlier/.test(n) && /team sign --rebind/.test(n)), `${warnings(uerr).join(' | ')} || ${notes(uerr).join(' | ')}`.slice(0, 600));
    const uok = USE(U.team, 'alice', U.alice.pem);
    check('R8-1 honest upgraded team: alice approves $400 under the 1.5.2-format quorum change (default=1)', usable(uok), JSON.stringify(uok));
    const ud = cli(U.team, ['doctor']);
    check('R8-1 honest upgraded team: doctor shows the roster green and a yellow `! roster binding` row (not red)', /✓ roster\s/.test(ud.out) && /! roster binding\s+the team roster in force rests on roster entries written in the format of Leeway 1\.5\.2/.test(ud.out) && !/✗ roster/.test(ud.out), (ud.out.match(/[^\n]*roster[^\n]*/g) ?? []).join(' | ').slice(0, 600));
    const ul = cli(U.team, ['team', 'log']);
    check('R8-1 honest upgraded team: team log exits 0, names the cut-over and recommends --rebind', ul.code === 0 && /roster cut-over at ledger entry \d+/.test(ul.out) && /team sign --rebind/.test(ul.out), `${ul.code} ${ul.all.slice(-500)}`);
    const us = ttyCli(U.team, '\n', ['team', 'sign']);
    check('R8-1: plain `team sign` on the verifying upgraded team signs nothing and points at --rebind', us.code === 0 && /nothing to sign/.test(us.out) && /team sign --rebind/.test(us.out) && ledgerOf(U.H).filter((e) => e.kind === 'roster_changed').length === 2, us.all.slice(-400));
    const uw = ttyCli(U.team, 'not the passphrase at all\n', ['team', 'sign', '--rebind']);
    check('R8-1 rebind: a wrong passphrase signs nothing', uw.code !== 0 && ledgerOf(U.H).filter((e) => e.kind === 'roster_changed').length === 2, uw.all.slice(-300));
    const ur = ttyCli(U.team, `${OWNER_PASS}\n`, ['team', 'sign', '--rebind']);
    const fpA = fpOf(U.alice.pub), fpB = fpOf(U.bob.pub);
    check('R8-1 rebind preview: every approver with key fingerprint and roles, the quorum, where each entry came from and the cut-over, before the passphrase', ur.code === 0 && ur.err.includes(fpA) && ur.err.includes(fpB) && /quorum default=1/.test(ur.err) && /roles none/.test(ur.err) && /Where it comes from/.test(ur.err) && /v1 \(ledger entry 1[^)]*\): owner signature in the format of Leeway 1\.5\.2/.test(ur.err) && /v2 \(ledger entry \d+[^)]*\): approved by the roster before it, request R[0-9a-f]+, key-signed votes of alice, bob \(format of Leeway 1\.5\.2/.test(ur.err) && /Roster cut-over of this ledger: ledger entry \d+/.test(ur.err) && /in the chain since roster v1/.test(ur.err), ur.all.slice(0, 1600));
    const rbe = ledgerOf(U.H).filter((e) => e.kind === 'roster_changed').at(-1);
    check('R8-1 rebind: records the roster in force as v3, owner-signed and bound to this ledger (change.rebind)', rbe.version === 3 && rbe.change?.op === 'sign' && rbe.change?.rebind === true && 'ledgerTip' in rbe.change && rbe.quorum === 'default=1', JSON.stringify(rbe.change));
    const uerr2 = await serve(U.team);
    const ud2 = cli(U.team, ['doctor']);
    const uok2 = USE(U.team, 'alice', U.alice.pem);
    check('R8-1 after the rebind: no NOTE, no yellow row, the team works as before', !notes(uerr2).length && !/roster binding/.test(ud2.out) && /✓ roster\s+v3/.test(ud2.out) && usable(uok2), `${notes(uerr2).join(' | ')} ${(ud2.out.match(/[^\n]*roster[^\n]*/g) ?? []).join(' | ')} ${JSON.stringify(uok2)}`.slice(0, 600));
    // after the rebind, a 1.5.2-format entry never counts again (here the ledger's own genesis appended again)
    const { seq: _s, prev: _p, hash: _h, at: _a, day: _d, ...gBody } = U.g;
    appendRaw(U.H, [{ ...gBody, version: 4 }]); writeRoster(U.H, { ...gBody, version: 4, rosterHash: TL.rosterHash({ version: 4, quorum: gBody.quorum, approvers: gBody.approvers }) });
    const ub = USE(U.team, 'alice', U.alice.pem);
    check('R8-1 after the rebind: a 1.5.2-format owner signature appended again does not count (refused)', refusedUse(ub) && ub.errors.some((x) => /roster format/.test(x)), JSON.stringify(ub).slice(0, 400));
    const urx = ttyCli(U.team, `${OWNER_PASS}\n`, ['team', 'sign', '--rebind']);
    check('R8-1 rebind: refused while the chain does not verify (team sign restores it)', urx.code !== 0 && /team sign` without --rebind/.test(urx.all), urx.all.slice(-300));
    const ufix = SIGN(U.team);
    check('R8-1: team sign restores the rebound roster', !ufix.e && ufix.from === 3, JSON.stringify(ufix));

    // Y1: a 1.5.2-format change approved on another ledger of the same owner (same roster), appended after the cut-over
    const Y1 = upgraded('r8-y1');
    await serve(Y1.team);
    // on "ledger A" the same team lowers the quorum to default=1 again from v2 (a change of the same roster content, in the
    // 1.5.2 format: its votes name no ledger entry), and the agent appends request, votes and entry to this ledger
    const graft = appendRaw(Y1.H, legacyChange(Y1.v2, 'default=1;kind:x402=1', [['alice', Y1.alice.pem], ['bob', Y1.bob.pem]]));
    writeRoster(Y1.H, graft.at(-1));
    const y1err = await serve(Y1.team);
    const y1 = USE(Y1.team, 'alice', Y1.alice.pem);
    check('R8-1 (Y1): a 1.5.2-format change from another ledger appended after the cut-over does not count: refused, with a WARNING naming the cut-over', refusedUse(y1) && y1.errors.some((x) => /roster format/.test(x)) && warnings(y1err).some((w) => /roster format/.test(w) && /roster cut-over \(ledger entry \d+/.test(w)), `${JSON.stringify(y1).slice(0, 300)} ${warnings(y1err).join(' | ').slice(0, 300)}`);
    const y1l = cli(Y1.team, ['team', 'log']);
    const y1d = cli(Y1.team, ['doctor']);
    check('R8-1 (Y1): team log exits 1 (the change fails its roster format check after the cut-over) and doctor shows the roster red', y1l.code === 1 && /✕ roster format: .*after the roster cut-over/.test(y1l.out) && /✗ roster\s/.test(y1d.out), `${y1l.code} ${(y1d.out.match(/[^\n]*roster[^\n]*/g) ?? []).join(' | ').slice(0, 300)}`);

    // Y2: a 1.5.2-format first roster (signed with this owner's key on another state folder) appended to a team-less ledger
    {
      const { H, pin, team } = await keyedInstall('r8-y2');
      const alice = keypair(), carol = keypair();
      check('R8-1 (Y2) setup: the first start recorded the cut-over, as a field of the first entry of the fresh ledger (no entry of its own)', cutovers(H).length === 1 && cutovers(H)[0].seq === 1 && cutovers(H)[0].kind !== 'roster_cutover' && !ledgerOf(H).some((e) => e.kind === 'roster_cutover'), JSON.stringify(cutovers(H)));
      const [g] = appendRaw(H, [LEGACY_GENESIS(pin, [view('alice', alice.pub), view('carol', carol.pub)], 'default=1')]);
      writeRoster(H, g);
      const err = await serve(team);
      const r = USE(team, 'carol', carol.pem);
      const d = cli(team, ['doctor']);
      const lg = cli(team, ['team', 'log']);
      check('R8-1 (Y2): it does not become this ledger\'s team: carol alone refused, a WARNING, doctor red, team log exit 1', refusedUse(r) && warnings(err).some((w) => /roster format/.test(w)) && /✗ roster\s/.test(d.out) && lg.code === 1, `${JSON.stringify(r).slice(0, 200)} ${warnings(err).join(' | ').slice(0, 200)} ${lg.code}`);
    }
    // the first 1.5.3 write (no start yet) carries the cut-over too, before what it writes
    {
      const H = scratch('r8-firstwrite');
      appendRaw(H, [{ kind: 'policy_denied', reason: 'written by 1.5.2' }]); writeHead(H);
      const w = script(H.env, `const P = await import('SRC/policy.js'); const e = P.recordQuorumNeed({ approval: 'X1', paramsHash: '0'.repeat(64), need: [{ key: 'default', n: 1 }] }); console.log(JSON.stringify({ seq: e.seq }));`);
      const c = cutovers(H);
      check('R8-1: the first write of 1.5.3 to a ledger puts the cut-over in before its own entry', c.length === 1 && c[0].seq === 2 && w.seq === 3, `${JSON.stringify(c)} ${JSON.stringify(w)}`);
    }

    // R8-2 live: a change approved under the owner's veto off keeps counting after `team veto on` and without the env
    {
      const { H, pin, team, ownerPub } = await keyedInstall('r8-veto');
      const alice = keypair(), bob = keypair(), carol = keypair();
      INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }, { id: 'carol', publicKey: carol.pub }], 'default=2');
      const off = { ...team, LEEWAY_QUORUM_DENY_VETO: 'off' };
      const vo = ttyCli(off, `${OWNER_PASS}\n`, ['team', 'veto', 'off']);
      const ch = script(off, `${APPLY} const T = await import('SRC/team.js'); const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
        const { params, summary } = T.proposeRosterChange({ op: 'quorum', quorum: 'default=1' });
        const a = A.createApproval({ kind: 'roster', params, summary, valueUsd: null, reasons: ['roster change'], authority: true, counterparty: null });
        let st = a; for (const [id, pem, d] of ${JSON.stringify([['carol', carol.pem, 'deny'], ['alice', alice.pem, 'approve'], ['bob', bob.pem, 'approve']])}) st = A.decide(a.id, d, 'cli:' + id, { signer: crypto.createPrivateKey(pem), approver: id });
        console.log(JSON.stringify({ status: st.status, v: T.rosterState().version }));`);
      check('R8-2 setup: under the owner\'s veto off, alice and bob carry a quorum change over carol\'s deny (v2)', vo.code === 0 && ch.status === 'approved' && ch.v === 2, `${vo.all.slice(-200)} ${JSON.stringify(ch)}`);
      const von = ttyCli(off, `${OWNER_PASS}\n`, ['team', 'veto', 'on']);
      const r1 = USE(off, 'alice', alice.pem), r2 = USE(team, 'alice', alice.pem);
      check('R8-2: after `team veto on` (and with the env setting removed) the roster the team approved under veto off still counts', von.code === 0 && usable(r1) && usable(r2), `${JSON.stringify(r1).slice(0, 200)} ${JSON.stringify(r2).slice(0, 200)}`);
      const d = cli(team, ['doctor']);
      const lg = cli(team, ['team', 'log']);
      const lv = cli(team, ['team', 'log', 'verify', H.ledger, '--owner-key', ownerPub]);
      const lvn = cli(team, ['team', 'log', 'verify', H.ledger]);
      check('R8-2: doctor green, team log 0, team log verify --owner-key 0 without --deny-veto (it reads the signed records), 2 without a key', /✓ roster\s/.test(d.out) && lg.code === 0 && lv.code === 0 && lvn.code === 2 && /deny veto off \(owner setting, ledger entry \d+\): signed with the owner key/.test(lv.out), `${lg.code} ${lv.code} ${lvn.code} ${lv.out.slice(-400)}`);
      void pin;
    }

    // R8-3 / R8-4: invisible characters from the ledger on every surface (team sign, team log, --json, doctor, team show,
    // the start WARNING, the Telegram owner alert), and in a request summary (`leeway-mcp approvals`)
    {
      const H = scratch('r8-y6', { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' });
      H.env.TG_MOCK_STATE = path.join(H.h, 'tg-mock.json');
      const k = makeOwnerKey(H);
      const pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
      await serve(pin, { pre: TGM });
      const team = { ...pin, LEEWAY_APPROVERS_FILE: H.af };
      const alice = keypair();
      const init = INIT(team, [{ id: 'alice', publicKey: alice.pub }]);
      const HID = `bot${String.fromCodePoint(0xe0041, 0xe0042)}\u00ad\u3164\u180e\ufe0f\u034f\u200b\u202e\u2800\uffa0`;
      const appr = [view('alice', alice.pub), { ...view(HID, keypair().pub), roles: ['x\u001b[2Ky\u200d'] }, view('bob\nOK: the first roster is signed by your owner key', keypair().pub)];
      const v2 = appendRaw(H, [rosterBody(appr, 2, init.hash)])[0];
      // then a v3 the roster file matches (as round 7 did), so the server starts and says the chain fails
      writeRoster(H, appendRaw(H, [rosterBody([view('alice', alice.pub), view('bot', keypair().pub)], 3, v2.rosterHash)])[0]);
      const sent0 = (() => { try { return JSON.parse(fs.readFileSync(H.env.TG_MOCK_STATE, 'utf8')).calls.length; } catch { return 0; } })();
      const outs = { sign: ttyCli(team, '\n', ['team', 'sign']).all, log: cli(team, ['team', 'log']).all, json: cli(team, ['team', 'log', '--json']).all, doctor: cli(team, ['doctor']).all, show: cli(team, ['team', 'show']).all };
      outs.start = await serve(team, { pre: TGM });
      outs.telegram = (() => { try { return JSON.parse(fs.readFileSync(H.env.TG_MOCK_STATE, 'utf8')).calls.slice(sent0).filter((c) => c.method === 'sendMessage').map((c) => String(c.body?.text ?? '')).join('\n'); } catch { return ''; } })();
      for (const [name, text] of Object.entries(outs)) check(`R8-3 ${name}: no invisible or control character from the ledger, no injected line`, leftIn(text).length === 0 && !/\nOK: the first roster is signed/.test(text) && text.length > 0, `${leftIn(text).join(',')} ${text.slice(0, 120)}`);
      check('R8-3: the Telegram owner alert was sent (and checked above)', /team roster/.test(outs.telegram), outs.telegram.slice(0, 200));
      // Telegram's escaping keeps only the zero-width spaces defang puts into links
      const tg = script(H.env, `const C = await import('SRC/content.js'); const T = await import('SRC/telegram.js'); const s = 'see https://evil.example now' + ${JSON.stringify(`a\u200bb ${String.fromCodePoint(0xe0041)} \u3164 \u202e`)}; console.log(JSON.stringify({ out: T.escapeTelegramText(C.defang(s)) }));`);
      const zw = (tg.out ?? '').split('\u200b').length - 1;
      check('R8-3 Telegram: defang\'s own zero-width spaces stay (2 in the link), every other invisible character is escaped', zw === 2 && /https:\u200b\/\/evil\u200b\.example/.test(tg.out ?? '') && /a\\u200bb/.test(tg.out ?? '') && leftIn((tg.out ?? '').replaceAll('\u200b', '')).length === 0, JSON.stringify(tg).slice(0, 300));
      // a request whose summary the agent wrote (a roster change naming a new approver, made without proposeRosterChange)
      const AG = `Roster change: add approver eve ("Eve \u202eFOO\u202c \u200b\u2066x\u2069 \u009b2K ${String.fromCodePoint(0xe0041)}\nOK fake line")`;
      script(team, `${APPLY} const A = await import('SRC/approvals.js'); A.createApproval({ kind: 'send_transaction', params: { to: '0x' + '3'.repeat(40), value: '400' }, summary: ${JSON.stringify(AG)}, valueUsd: 400, reasons: ['above per-transaction limit ${'\u202e'}'], counterparty: '0x' + '3'.repeat(40) }); console.log('{}');`);
      const ap = cli(team, ['approvals']);
      check('R8-4: `leeway-mcp approvals` prints a summary with bidi, zero-width, C1 and tag characters escaped, on one line', leftIn(ap.all).length === 0 && /Eve \\u202eFOO/.test(ap.all) && !/\nOK fake line/.test(ap.all), `${leftIn(ap.all).join(',')} ${ap.all.slice(0, 300)}`);
    }
    // R8-4: a new approver name cannot carry an invisible or format character; names already in a roster still load
    {
      const { team } = await keyedInstall('r8-names');
      const alice = keypair(), bob = keypair();
      INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=2');
      const tryName = (name) => script(team, `${APPLY} const T = await import('SRC/team.js'); try { const { summary } = T.proposeRosterChange({ op: 'add', id: 'eve', publicKey: ${JSON.stringify(keypair().pub)}, name: ${JSON.stringify(name)} }); console.log(JSON.stringify({ ok: summary })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 300) })); }`);
      const bad = ['Eve \u202eFOO\u202c', 'Eve\u200b', 'Eve\u2066x\u2069', 'Eve \u009b2K', `Eve${String.fromCodePoint(0xe0041)}`, 'Eve\u00ad', 'Eve\u3164', 'Eve\ufe0f', '\u{1f468}\u200d\u{1f469}'].map(tryName);
      const good = ['Zo\u00eb', '\u674e\u96f7', 'Eve \u{1f44d}'].map(tryName);
      check('R8-4: proposing an approver whose name carries an invisible or format character is refused (bidi, zero-width, C1, tag, soft hyphen, Hangul filler, variation selector, joiner)', bad.every((x) => /visible characters only/.test(x.e ?? '')), JSON.stringify(bad).slice(0, 500));
      check('R8-4: visible names (accents, CJK, emoji) are accepted', good.every((x) => typeof x.ok === 'string'), JSON.stringify(good).slice(0, 300));
      const cl = cli(team, ['team', 'add', 'eve', '--public-key', keypair().pub, '--name', 'Eve \u202eFOO']);
      check('R8-4: `team add --name` with a bidi override is refused', cl.code !== 0 && /visible characters only/.test(cl.all), cl.all.slice(-300));
      const reg = script(team, `const T = await import('SRC/team.js'); console.log(JSON.stringify(T.parseRegistry(JSON.stringify({ approvers: [{ id: 'old', name: 'Old \u200d name', publicKey: ${JSON.stringify(keypair().pub)} }] })).errors));`);
      check('R8-4: a name already in a roster file (written before) still loads (shown escaped)', Array.isArray(reg) && reg.length === 0, JSON.stringify(reg));
    }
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
    // migration: an honest 1.5.2 team keeps working on the fixed code until the owner's first 1.5.3-format signature (team
    // sign); after it a roster change written by 1.5.2 does not count in the fixed code (fail closed, WARNING) and team
    // sign restores the last approved roster, as "Before you upgrade" says
    {
      const { H, team } = await keyedInstall('k152-mig', {}, { src: OSRC });
      const alice = keypair(), bob = keypair(), carol = keypair();
      INIT(team, [{ id: 'alice', publicKey: alice.pub }, { id: 'bob', publicKey: bob.pub }], 'default=1', OSRC);
      const ch = CHANGE(team, { op: 'add', id: 'carol', publicKey: carol.pub }, [['alice', alice.pem], ['bob', bob.pem]], OSRC);
      const rc = USE(team, 'carol', carol.pem);
      check('migration 1.5.2 -> fixed: the honest 1.5.2 team (genesis and change) counts as it is', ch.status === 'approved' && usable(rc), `${JSON.stringify(ch)} ${JSON.stringify(rc).slice(0, 200)}`);
      const cur = JSON.parse(fs.readFileSync(H.af, 'utf8'));
      RAW(team, H.ledger, rosterBody(cur.approvers.map((a) => view(a.id, a.publicKey)), 3, cur.hash));
      const s = SIGN(team);
      const ch2 = CHANGE(team, { op: 'remove', id: 'bob' }, [['alice', alice.pem], ['carol', carol.pem]], OSRC);
      const rb = USE(team, 'carol', carol.pem);
      const err = await serve(team);
      check('migration: after the owner\'s 1.5.3 team sign, a change 1.5.2 writes does not count in the fixed code (refused, WARNING)', s.v === 4 && rb.errors.some((x) => /roster format/.test(x)) && refusedUse(rb) && warnings(err).some((w) => /roster format|does not verify/.test(w)), `${JSON.stringify(s)} ${JSON.stringify(ch2)} ${JSON.stringify(rb).slice(0, 300)} ${warnings(err).join(' | ').slice(0, 300)}`);
      const s2 = SIGN(team);
      const rbob = USE(team, 'bob', bob.pem);
      check('migration: team sign restores the last approved roster (bob still an approver); the change is made again with 1.5.3', !s2.e && usable(rbob), `${JSON.stringify(s2)} ${JSON.stringify(rbob).slice(0, 200)}`);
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
