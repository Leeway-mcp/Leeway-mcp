// Owner probation, hands-on review round 3 (P1-A): an owner key on probation (1.9.0, probation.js) approves only within
// the limits in force, and an approval whose value Leeway cannot bound does not count. What a request hands over is not
// always what it moves now: a token allowance, a permit, an order, a delegation, a signature the firewall cannot decode,
// a personal_sign message, or an outflow the simulation could not measure is priced at $0 or at its measured part only,
// yet the value it lets go has no bound. While approvals are bounded by probation (the key, and team mode), each of these
// is unpriced: recorded with `unpriced: true` in the ledger's approval_requested entry and refused at use. A confirmed owner
// key, the LEEWAY_UNKEYED_OWNER opt-out and a Telegram owner chat anchored before the key decide them as before.
//
// End to end through the firewall proxy (`leeway-mcp proxy`) with the offline chain stub (test/fixtures/chain-stub.mjs)
// and a loopback fake wallet in this process; the same scenarios as the review's harness (Z1 to Z8, ZH). Offline; every
// install has its own scratch HOME with the default state paths.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-probation3-'));
const SRC = path.resolve('src');
// Telegram is a local mock (no network) for the MCP server and scripts; the proxy runs with the offline chain stub
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const STUB = pathToFileURL(path.resolve('test/fixtures/chain-stub.mjs')).href;
const PASS = 'correct horse battery staple';
const TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE' && !k.startsWith('STUB_')));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', TG_MOCK_STATE: path.join(h, 'tg-mock.json'), ...extra } };
}
// runs code in a fresh process with `env` (modules read their settings at import); returns the last JSON line
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'owner-probation-3', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
const makeKey = (H) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
const ledgerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const requested = (H, id) => ledgerLines(H).find((e) => e.kind === 'approval_requested' && e.approval === id) ?? null;

// installs: probation (the key adopted after a start with no key and no Telegram), confirmed (the key pinned before the
// first start), the opt-out without a key, no key and no opt-out, and probation with a Telegram owner chat anchored first
async function probationHome(name, extra = {}) {
  const H = scratch(name, extra);
  await serve(H.env);
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  H.s = await serve(H.pin);
  return H;
}
async function confirmedHome(name) {
  const H = scratch(name);
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  H.s = await serve(H.pin);
  return H;
}

/* ---------------- the fake upstream wallet behind the firewall (loopback, this process) ---------------- */
const seen = [];
const answer = (j) => {
  switch (j.method) {
    case 'eth_chainId': return { result: '0x14a34' }; // base-sepolia
    case 'eth_call': return { result: '0x' + '00'.repeat(31) + '2a' };
    case 'eth_getBalance': return { result: '0xde0b6b3a7640000' };
    case 'eth_sendTransaction': return { result: '0x' + 'aa'.repeat(32) };
    case 'eth_signTypedData_v4': return { result: '0x' + 'bb'.repeat(65) };
    case 'personal_sign': return { result: '0x' + 'cc'.repeat(65) };
    default: return { error: { code: -32601, message: `upstream: ${j.method} not found` } };
  }
};
const up = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const j = JSON.parse(b); seen.push(j); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...answer(j) })); }); });
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
async function startProxy(env) {
  const port = await freePort();
  return new Promise((ok, no) => {
    const child = spawn(process.execPath, ['--import', STUB, path.join(SRC, 'index.js'), 'proxy', '--upstream', UP, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const st = { child, err: '', port };
    const t = setTimeout(() => { child.kill(); no(new Error(`proxy did not start: ${st.err.slice(-600)}`)); }, 40000);
    child.stderr.on('data', (d) => { st.err += d; if (/listening on/.test(st.err)) { clearTimeout(t); ok(st); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${st.err.slice(-600)}`)); });
  });
}
let rid = 1;
async function rpc(port, method, params, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }) });
  try { return JSON.parse(await r.text()); } catch { return { status: r.status }; }
}
const shown = (r) => JSON.stringify(r?.error ? { code: r.error.code, msg: String(r.error.data?.reason ?? r.error.message).slice(0, 600) } : { result: String(r?.result).slice(0, 20) });
// how request `id` is approved: with the owner key (the agent holds it on probation), as the Telegram owner chat does
// (an attestation with the bot token), or by the CLI without a key (the opt-out; refused without it)
const DECIDE = (id, how) => `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const W = await import('SRC/owner.js'); const A = await import('SRC/approvals.js');
  T.applyOwnerStateWithTrust(O.evaluateOwnerState());
  const opts = ${how === 'key' ? `{ signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }` : how === 'telegram' ? `{ signer: 'telegram' }` : '{}'};
  let st; try { st = A.decide(${JSON.stringify(id)}, 'approve', ${JSON.stringify(how === 'telegram' ? 'telegram' : 'cli')}, opts)?.status; } catch (e) { st = 'ERR ' + e.message.slice(0, 160); }
  console.log(JSON.stringify({ st }));`;
// park, approve, resend with the approval id: what the upstream wallet receives
async function parkApproveResend(H, env, px, method, params, how = 'key') {
  const p = await rpc(px.port, method, params);
  const id = p.error?.data?.approval_id ?? null;
  const d = id ? script(env, DECIDE(id, how)) : { st: 'no approval id' };
  const n = seen.length;
  const r = await rpc(px.port, method, params, id ? { 'X-Leeway-Approval': id } : {});
  const fwd = seen.slice(n).filter((x) => x.method === method).length;
  const req = id ? requested(H, id) : null;
  return { id, parked: p.error?.code === -32040, decided: d.st, resend: r, fwd, unpriced: req ? req.unpriced === true : null, usd: req?.usd ?? null, text: `park: ${shown(p)}; decide: ${d.st}; resend: ${shown(r)}; forwarded: ${fwd}; requested: ${JSON.stringify(req && { usd: req.usd, unpriced: req.unpriced ?? false })}` };
}

const SENDER = '0x9b1c4a7e2d3f5a6b7c8d9e0f1a2b3c4d5e6f7a8b';
const OTHER = '0x2b1c4a7e2d3f5a6b7c8d9e0f1a2b3c4d5e6f7a8c';
const RECIP = '0x1234567890123456789012345678901234567890';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const SPENDER_C = '0x4444444444444444444444444444444444444444'; // a contract in the chain stub
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const approveData = (sp, amt) => '0x095ea7b3' + sp.slice(2).toLowerCase().padStart(64, '0') + word(amt);
const transferData = (to, amount) => '0xa9059cbb' + to.slice(2).toLowerCase().padStart(64, '0') + word(amount);
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16); // ETH at $3000 in the stub
const D712 = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
const typed = (t) => [SENDER, JSON.stringify(t)];
const REQ = {
  Z1: ['eth_sendTransaction', [{ from: SENDER, to: RECIP, value: wei(9) }]],
  Z2: ['eth_sendTransaction', [{ from: SENDER, to: USDC_BS, data: approveData(SPENDER_C, 2n ** 256n - 1n) }]],
  Z3: ['eth_sendTransaction', [{ from: SENDER, to: USDC_BS, data: approveData(SPENDER_C, 10n ** 15n) }]],
  Z4: ['eth_signTypedData_v4', typed({
    types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }] },
    primaryType: 'PermitSingle', domain: { name: 'Permit2', chainId: 84532, verifyingContract: PERMIT2 },
    message: { details: { token: USDC_BS, amount: (2n ** 160n - 1n).toString(), expiration: '4102444800', nonce: '0' }, spender: SPENDER_C, sigDeadline: '4102444800' },
  })],
  Z5: ['eth_signTypedData_v4', typed({
    types: { EIP712Domain: D712, Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Permit', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BS },
    message: { owner: SENDER, spender: SPENDER_C, value: (2n ** 256n - 1n).toString(), nonce: '0', deadline: '4102444800' },
  })],
  Z6: ['eth_signTypedData_v4', typed({ types: { EIP712Domain: [{ name: 'name', type: 'string' }], Order: [{ name: 'x', type: 'string' }] }, primaryType: 'Order', domain: { name: 'Some Exchange' }, message: { x: 'sell everything for 1 wei' } })],
  PS: ['personal_sign', ['0x' + Buffer.from('Grant 0x4444 full access to my account').toString('hex'), SENDER]],
  DG: ['eth_signTypedData_v4', typed({
    types: { EIP712Domain: D712, Delegation: [{ name: 'delegate', type: 'address' }, { name: 'delegator', type: 'address' }, { name: 'authority', type: 'bytes32' }, { name: 'caveats', type: 'Caveat[]' }, { name: 'salt', type: 'uint256' }], Caveat: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }] },
    primaryType: 'Delegation', domain: { name: 'DelegationManager', version: '1', chainId: 84532, verifyingContract: '0x' + '7'.repeat(40) },
    message: { delegate: SPENDER_C, delegator: SENDER, authority: '0x' + 'f'.repeat(64), caveats: [], salt: '1' },
  })],
};
// an EIP-3009 transfer authorization of base-sepolia USDC (priced at $1 per USDC); from another account than the signer, so
// the firewall parks it whatever its amount
const eip3009 = (usd) => ['eth_signTypedData_v4', typed({
  types: { EIP712Domain: D712, TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
  primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BS },
  message: { from: OTHER, to: RECIP, value: String(BigInt(usd) * 10n ** 6n), validAfter: '0', validBefore: '4102444800', nonce: '0x' + crypto.randomBytes(32).toString('hex') },
})];
const UNPRICED_USE = /cannot be used: its value could not be priced[^]*unconfirmed/;
const LABEL = { Z2: 'USDC approve(contract, 2^256-1)', Z3: 'USDC approve(contract, 1e15) (finite)', Z4: 'Permit2 PermitSingle, max amount', Z5: 'EIP-2612 permit, max value', Z6: 'typed data the firewall cannot decode', PS: 'personal_sign', DG: 'ERC-7710 delegation' };

/* ========== probation: the key adopted after a start with no key and no Telegram owner chat ========== */
{
  const H = await probationHome('probation');
  check('setup: the key is unconfirmed and on probation (per-tx $5, daily $20)', H.s.budget?.owner?.label === 'unconfirmed' && H.s.budget?.owner?.probation === true, JSON.stringify(H.s.budget?.owner ?? H.s.err.slice(-300)));
  let px = null;
  try { px = await startProxy(H.pin); } catch (e) { check('the firewall proxy starts on the probation state folder', false, e.message); }
  if (px) {
    const z1 = await parkApproveResend(H, H.pin, px, ...REQ.Z1);
    check('Z1 control: a $9 ETH transfer approved with the key is refused at use (above the per-transaction limit), as before; requested priced', z1.decided === 'approved' && /\$9 is above the per-transaction limit \(\$5\)/.test(shown(z1.resend)) && z1.fwd === 0 && z1.unpriced === false, z1.text);
    for (const k of ['Z2', 'Z3', 'Z4', 'Z5', 'Z6', 'PS', 'DG']) {
      const r = await parkApproveResend(H, H.pin, px, ...REQ[k]);
      check(`${k}: ${LABEL[k]}: parked, approved with the key on probation, refused at use; nothing reaches the wallet`, r.parked && r.decided === 'approved' && UNPRICED_USE.test(shown(r.resend)) && r.fwd === 0, r.text);
      check(`${k}: ... the ledger records the request unpriced (approval_requested unpriced: true)`, r.unpriced === true, r.text);
    }
    const t3 = await parkApproveResend(H, H.pin, px, ...eip3009(3));
    check('control: a priced EIP-3009 transfer authorization of $3 approved with the key is used within the limits and forwarded; requested priced at $3', t3.parked && t3.decided === 'approved' && t3.fwd === 1 && t3.unpriced === false && t3.usd === 3, t3.text);
    const t9 = await parkApproveResend(H, H.pin, px, ...eip3009(9));
    check('control: a priced EIP-3009 transfer authorization of $9 is refused at use by its value (per-transaction limit), not as unpriced', t9.decided === 'approved' && /\$9 is above the per-transaction limit/.test(shown(t9.resend)) && t9.fwd === 0 && t9.unpriced === false, t9.text);
    px.child.kill();
  }
}

/* ========== ZH: simulation holds (what leaves is unknown) on probation ========== */
for (const [tag, stub] of [['no-simulateV1', { STUB_NO_SIMV1: '1' }], ['balance-reads-unsupported', { STUB_BALANCE_READS: 'unsupported' }], ['no-trace-transfers', { STUB_NO_TRACE_TRANSFERS: '1' }]]) {
  const H = await probationHome(`zh-${tag}`);
  const env = { ...H.pin, ...stub };
  let px = null;
  try { px = await startProxy(env); } catch (e) { check(`ZH ${tag}: the proxy starts`, false, e.message); continue; }
  const big = await parkApproveResend(H, env, px, 'eth_sendTransaction', [{ from: SENDER, to: USDC_BS, data: transferData(RECIP, 400n * 10n ** 6n) }]);
  check(`ZH ${tag}: a 400 USDC transfer approved with the key on probation is refused at use; nothing forwarded`, big.parked && big.decided === 'approved' && /cannot be used: (its value could not be priced|\$400 is above)[^]*unconfirmed/.test(shown(big.resend)) && big.fwd === 0, big.text);
  if (tag === 'no-trace-transfers') {
    // the token transfer is traced and measured ($400, no hold): refused by its value, as before
    check('ZH no-trace-transfers: ... measured at $400 (no simulation hold), refused by the per-transaction limit, requested priced', /\$400 is above the per-transaction limit/.test(shown(big.resend)) && big.unpriced === false, big.text);
    const eth = await parkApproveResend(H, env, px, 'eth_sendTransaction', [{ from: SENDER, to: SPENDER_C, data: '0xdeadbeef', value: wei(400) }]);
    check('ZH no-trace-transfers: a contract call sending $400 of ETH the node did not trace (simulation hold) is refused at use and recorded unpriced', eth.parked && eth.decided === 'approved' && UNPRICED_USE.test(shown(eth.resend)) && eth.fwd === 0 && eth.unpriced === true, eth.text);
  } else {
    check(`ZH ${tag}: ... the node could not measure balances (simulation hold): refused as unpriced, recorded unpriced`, UNPRICED_USE.test(shown(big.resend)) && big.unpriced === true, big.text);
  }
  if (tag === 'no-simulateV1') {
    const small = await parkApproveResend(H, env, px, 'eth_sendTransaction', [{ from: SENDER, to: USDC_BS, data: transferData(RECIP, 3n * 10n ** 6n) }]);
    check('ZH no-simulateV1: a 3 USDC transfer the node could not measure is refused too (unpriced on probation)', small.parked && small.decided === 'approved' && UNPRICED_USE.test(shown(small.resend)) && small.fwd === 0 && small.unpriced === true, small.text);
  }
  px.child.kill();
}

/* ========== controls: no probation ========== */
{
  // a confirmed owner key (pinned before the first start): its approvals of allowances, signatures and holds count as before
  const H = await confirmedHome('confirmed');
  check('control setup: a key pinned before the first start is confirmed, no probation', H.s.budget?.owner?.label === 'confirmed' && H.s.budget?.owner?.probation === false, JSON.stringify(H.s.budget?.owner ?? H.s.err.slice(-300)));
  let px = null;
  try { px = await startProxy(H.pin); } catch (e) { check('control: the proxy starts (confirmed key)', false, e.message); }
  if (px) {
    for (const k of ['Z2', 'Z4', 'Z6', 'PS']) {
      const r = await parkApproveResend(H, H.pin, px, ...REQ[k]);
      check(`control, confirmed key: ${k} (${LABEL[k]}) approved with the key is forwarded as before; requested priced (no unpriced flag)`, r.parked && r.decided === 'approved' && r.fwd === 1 && r.unpriced === false, r.text);
    }
    px.child.kill();
  }
  const env = { ...H.pin, STUB_NO_SIMV1: '1' };
  try { px = await startProxy(env); } catch (e) { px = null; check('control: the proxy starts (confirmed key, no eth_simulateV1)', false, e.message); }
  if (px) {
    const r = await parkApproveResend(H, env, px, 'eth_sendTransaction', [{ from: SENDER, to: USDC_BS, data: transferData(RECIP, 400n * 10n ** 6n) }]);
    check('control, confirmed key: the 400 USDC transfer the node could not measure, approved with the key, is forwarded as before', r.parked && r.decided === 'approved' && r.fwd === 1 && r.unpriced === false, r.text);
    px.child.kill();
  }
}
{
  // the opt-out without a key (LEEWAY_UNKEYED_OWNER=agent-can-approve): a local approval counts, as before
  const H = scratch('optout', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  await serve(H.env);
  let px = null;
  try { px = await startProxy(H.env); } catch (e) { check('control: the proxy starts (opt-out)', false, e.message); }
  if (px) {
    const r = await parkApproveResend(H, H.env, px, ...REQ.Z2, 'cli');
    check('control, opt-out without a key: the unlimited approve approved by the CLI is forwarded as before; requested priced', r.parked && r.decided === 'approved' && r.fwd === 1 && r.unpriced === false, r.text);
    px.child.kill();
  }
}
{
  // Z8: no key and no opt-out (before the agent made a key): nothing local approves it, as before
  const H = scratch('nokey');
  await serve(H.env);
  let px = null;
  try { px = await startProxy(H.env); } catch (e) { check('control: the proxy starts (no key)', false, e.message); }
  if (px) {
    const r = await parkApproveResend(H, H.env, px, ...REQ.Z2, 'cli');
    check('Z8 control, no key and no opt-out: the unlimited approve cannot be approved locally; nothing forwarded', r.parked && /^ERR approve refused: no owner key/.test(String(r.decided)) && r.fwd === 0, r.text);
    px.child.kill();
  }
}

/* ========== probation with a Telegram owner chat anchored before the key ========== */
{
  // the owner had the opt-out and a Telegram owner chat; a key appears later (on probation, confirmable in that chat). A
  // decision of that chat is not bounded by probation: it still approves the allowance; the key does not
  const O = scratch('tgfirst', { ...TG, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  await serve(O.env);
  const k = makeKey(O);
  const { LEEWAY_UNKEYED_OWNER: _o, ...noOpt } = O.env;
  const E = { ...noOpt, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = await serve(E);
  check('setup: a key added after the opt-out, Telegram owner chat anchored before it: on probation, confirm_in telegram', s.budget?.owner?.probation === true && s.budget?.owner?.confirm_in === 'telegram', JSON.stringify(s.budget?.owner ?? s.err.slice(-300)));
  let px = null;
  try { px = await startProxy(E); } catch (e) { check('the proxy starts (Telegram anchored first)', false, e.message); }
  if (px) {
    const byKey = await parkApproveResend(O, E, px, ...REQ.Z2, 'key');
    check('Telegram anchored first: the unlimited approve approved with the key on probation is refused at use, recorded unpriced', byKey.decided === 'approved' && UNPRICED_USE.test(shown(byKey.resend)) && byKey.fwd === 0 && byKey.unpriced === true, byKey.text);
    const byTg = await parkApproveResend(O, E, px, ...REQ.Z3, 'telegram');
    check('control, Telegram anchored first: the same kind of request approved in that chat is forwarded, as before (its decisions are not bounded by probation)', byTg.decided === 'approved' && byTg.fwd === 1, byTg.text);
    check('Telegram anchored first: ... that request is recorded unpriced too (on probation every allowance is)', byTg.unpriced === true, byTg.text);
    px.child.kill();
  }
}

/* ========== team mode on probation: the votes are bounded like the key ========== */
{
  // a roster anchored before the key appeared (opt-out install with a team), then a key: on probation, the team's votes
  // approve a request the executor cannot bound (here: an allowance and a simulation hold, given to gate() as the
  // firewall and send_transaction give them), and the use is refused; a priced $4 request is used
  const E = scratch('team', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  await serve(E.env);
  const ap = crypto.generateKeyPairSync('ed25519');
  const apPub = ap.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), apPem = ap.privateKey.export({ format: 'pem', type: 'pkcs8' });
  const AF = path.join(E.h, 'approvers.json');
  const i = script({ ...E.env, LEEWAY_APPROVERS_FILE: AF }, `await import('SRC/policy.js'); const TM = await import('SRC/team.js');
    try { const i = TM.initRoster({ approvers: [{ id: 'bot', name: 'Bot', publicKey: ${JSON.stringify(apPub)} }], quorum: 'default=1' }); console.log(JSON.stringify({ v: i.version })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 200) })); }`);
  const k = makeKey(E);
  const { LEEWAY_UNKEYED_OWNER: _o, ...noOpt } = E.env;
  const pin = { ...noOpt, LEEWAY_OWNER_PUBKEY: k.publicKey, LEEWAY_APPROVERS_FILE: AF };
  const s = await serve(pin);
  // the 1.5.3 roster fix (merged with 1.8.0): once an owner key is in force, the roster made under the opt-out counts only
  // after the owner signs it (`team sign`). With the key on probation `team sign` is refused (1.9.0); the key's holder can
  // still sign it outside Leeway's commands, and then the team's votes stay bounded like the key
  const refused = script(pin, `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js');
    T.applyOwnerStateWithTrust(O.evaluateOwnerState());
    const W = await import('SRC/owner.js'); const TM = await import('SRC/team.js');
    let out; try { const x = TM.signRoster({ signer: W.unlockOwnerKey(${JSON.stringify(PASS)}), entry: TM.rosterToSign().chain?.seq ?? null }); out = { v: x.version }; } catch (e) { out = { e: e.message.slice(0, 200) }; }
    console.log(JSON.stringify(out));`);
  check('team setup with the roster fix: `team sign` with the key on probation is refused', /^team sign refused: the owner key is unconfirmed/.test(String(refused.e)), JSON.stringify(refused).slice(0, 300));
  const signed = script(pin, `const O = await import('SRC/ownerstate.js'); O.applyOwnerState(O.evaluateOwnerState());
    const W = await import('SRC/owner.js'); const TM = await import('SRC/team.js');
    let out; try { const x = TM.signRoster({ signer: W.unlockOwnerKey(${JSON.stringify(PASS)}), entry: TM.rosterToSign().chain?.seq ?? null }); out = { v: x.version }; } catch (e) { out = { e: e.message.slice(0, 200) }; }
    console.log(JSON.stringify(out));`);
  check('team setup with the roster fix: the roster signed with the key on probation outside the command counts (v2)', signed.v === 2, JSON.stringify(signed).slice(0, 300));
  const C = '0x' + '4'.repeat(40);
  const r = script(pin, `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const PR = await import('SRC/probation.js');
    T.applyOwnerStateWithTrust(O.evaluateOwnerState());
    const X = await import('SRC/execute.js'); const A = await import('SRC/approvals.js'); const P = await import('SRC/policy.js'); const crypto = await import('node:crypto');
    const apk = crypto.createPrivateKey(${JSON.stringify(apPem)});
    const out = { onProbation: PR.onProbation(), runs: [] };
    const cases = [
      ['allowance', 0, { decision: 'needs_approval', reasons: ['grants a token allowance or operator right: the spender could move funds later'], counterparty: '${C}' }, ['allowance']],
      ['hold', 0, { decision: 'needs_approval', reasons: ['could not measure account balances'], counterparty: '${C}', simulationHolds: ['unmeasured_balances'] }, null],
      ['priced', 4, { decision: 'needs_approval', reasons: ['contract call'], counterparty: '${C}' }, null],
    ];
    for (const [name, usd, policy, unbounded] of cases) {
      const params = { kind: 'tx', chain: 'base-sepolia', to: '${C}', data: '0x', value: '0', n: Math.random() };
      const g1 = await X.gate({ kind: 'tx', params, summary: name, valueUsd: usd, policy, verdict: 'NEEDS_APPROVAL', ...(unbounded && { unbounded }) });
      const id = g1.out?.approval_id;
      let vote; try { vote = A.decide(id, 'approve', 'cli:bot', { signer: apk, approver: 'bot' })?.status; } catch (e) { vote = 'ERR ' + e.message.slice(0, 160); }
      const g2 = await X.gate({ kind: 'tx', params, summary: name, valueUsd: usd, policy, verdict: 'NEEDS_APPROVAL', approvalId: id, ...(unbounded && { unbounded }) });
      if (g2.claim) P.releaseClaim(g2.claim);
      out.runs.push({ name, id, parked: g1.out?.status, vote, ok: g2.ok, reason: g2.ok ? null : String(g2.out?.reason).slice(0, 200) });
    }
    console.log(JSON.stringify(out));`);
  const runs = Object.fromEntries((r.runs ?? []).map((x) => [x.name, x]));
  const req = (n) => requested(E, runs[n]?.id);
  check('team setup: a roster anchored before the key; the key is on probation', i.v === 1 && s.budget?.owner?.probation === true && r.onProbation === true, JSON.stringify({ i, owner: s.budget?.owner, r: r.error ?? null }).slice(0, 400));
  for (const n of ['allowance', 'hold']) {
    check(`team mode on probation: a ${n === 'allowance' ? 'granted allowance' : 'simulation hold'} at $0, approved by the team's vote, is refused at use and recorded unpriced`, runs[n]?.parked === 'pending_approval' && runs[n]?.vote === 'approved' && runs[n]?.ok === false && /its value could not be priced/.test(String(runs[n]?.reason)) && req(n)?.unpriced === true, JSON.stringify({ run: runs[n], req: req(n) }).slice(0, 400));
  }
  check('team mode on probation, control: a priced $4 request approved by the vote is used, requested priced', runs.priced?.vote === 'approved' && runs.priced?.ok === true && req('priced')?.unpriced === undefined && req('priced')?.usd === 4, JSON.stringify({ run: runs.priced, req: req('priced') }).slice(0, 400));
}

up.close();
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort on Windows */ }
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
