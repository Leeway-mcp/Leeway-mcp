#!/usr/bin/env node
// MPP preview end-to-end run against a local, TEST-ONLY reference MPP server (docs/E2E-MPP.md).
//
//   node test/mpp-e2e/run.mjs              (npm run test:mpp-e2e, in npm test) offline: the local chain stub
//                                          (local-chain.mjs: Circle USDC with FiatTokenV2_2's EIP-3009 rules)
//   node test/mpp-e2e/run.mjs --anvil      the same scenarios with settlement on an anvil fork of Base Sepolia (the
//                                          real Circle USDC contract verifies every authorization). Needs anvil
//                                          (ANVIL_BIN, PATH or ~/.foundry/bin) and read access to a public Base Sepolia
//                                          RPC for the fork (E2E_FORK_RPC, default https://sepolia.base.org); skips with
//                                          a message (exit 0) when either is missing, unless --require is given
//   --json <file>                          write the scenario table and evidence as JSON      --keep: keep the temp dir
//
// The loop under test, for every scenario: an agent tool call over MCP (the real Leeway server process over stdio,
// LEEWAY_MPP=preview) -> 402 with WWW-Authenticate: Payment from the reference server -> Leeway's checks and policy
// (limits, approvals, ledger) -> the credential -> the reference server verifies it with its own code and settles the
// EIP-3009 authorization on the local chain -> content + Payment-Receipt -> Leeway's ledger entry and settlement read.
// Throwaway keys are generated for this run only (never printed, never written to disk). No real funds, no live
// network: the Leeway process can reach loopback hosts only (leeway-preload.mjs).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createPublicClient, createWalletClient, http as viemHttp, encodeFunctionData, parseAbi, parseEther, toHex, getAddress } from 'viem';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startLocalChain, USDC_ABI } from './local-chain.mjs';
import { startReferenceServer, canon, usdcNonceRef } from './reference-server.mjs';
import { X402_USDC } from '../../src/data.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(here, '..', '..');
const args = process.argv.slice(2);
const ANVIL = args.includes('--anvil');
const REQUIRE = args.includes('--require');
const KEEP = args.includes('--keep');
const jsonOut = (() => { const i = args.indexOf('--json'); return i >= 0 ? args[i + 1] : null; })();
const t0 = Date.now();
const CHAIN_ID = 84532;
const PIN = X402_USDC['base-sepolia'];
const USDC = getAddress(PIN.address);
const verbose = process.env.E2E_VERBOSE === '1';
const log = (m) => { if (verbose) console.log(`    ${m}`); };

/* ---------------- report ---------------- */
const rows = [];
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`  ${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; return cond; };
const scenario = (name, expected, observed, pass) => { rows.push({ scenario: name, expected, observed, pass }); console.log(`\n${pass ? 'PASS' : 'FAIL'}  ${name}\n      expected: ${expected}\n      observed: ${observed}`); if (!pass) failed++; };

/* ---------------- temp dir, keys ---------------- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mpp-e2e-'));
for (const d of ['home', 'tmp']) fs.mkdirSync(path.join(dir, d));
const agentKey = generatePrivateKey();
const merchantKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address;
const PAYEE = privateKeyToAccount(generatePrivateKey()).address; // the merchant's receiving address (no key needed)

const children = [];
let chain = null, merchant = null, client = null;
async function cleanup() {
  try { await client?.close(); } catch { /* already closed */ }
  try { await merchant?.close(); } catch { /* ignore */ }
  try { await chain?.close(); } catch { /* ignore */ }
  for (const c of children) { try { c.kill(); } catch { /* ignore */ } }
  if (!KEEP) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
}

/* ---------------- chain: the local stub, or an anvil fork ---------------- */
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.unref(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
function findAnvil() {
  const exe = process.platform === 'win32' ? 'anvil.exe' : 'anvil';
  const cands = [process.env.ANVIL_BIN, ...String(process.env.PATH || '').split(path.delimiter).map((p) => path.join(p, exe)), path.join(os.homedir(), '.foundry', 'bin', exe)].filter(Boolean);
  return cands.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) ?? null;
}
async function startAnvilFork() {
  const bin = findAnvil();
  const forkRpc = process.env.E2E_FORK_RPC || 'https://sepolia.base.org';
  if (!bin) return { skip: 'anvil not found (set ANVIL_BIN, or put anvil on PATH)' };
  const port = await freePort();
  const out = fs.openSync(path.join(dir, 'anvil.log'), 'w');
  const p = spawn(bin, ['--fork-url', forkRpc, '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(CHAIN_ID), '--accounts', '1', '--silent'], { stdio: ['ignore', out, out], windowsHide: true });
  children.push(p);
  const url = `http://127.0.0.1:${port}`;
  const pub = createPublicClient({ transport: viemHttp(url, { timeout: 60_000 }) });
  for (let i = 0; i < 120; i++) {
    if (p.exitCode != null) return { skip: `anvil exited (${p.exitCode}); fork RPC ${forkRpc} unreachable? see anvil.log` };
    try { if (await pub.getChainId() === CHAIN_ID) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) return { skip: `anvil did not answer within 60 s (fork RPC ${forkRpc})` };
  }
  const node = (method, params = []) => pub.request({ method, params });
  const code = await pub.getCode({ address: USDC });
  if (!code || code === '0x') return { skip: `no USDC code at ${USDC} on the fork` };
  // funding on the fork only: the USDC masterMinter (impersonated) makes a throwaway minter, which mints to the agent
  const ERC20 = parseAbi(['function masterMinter() view returns (address)', 'function configureMinter(address,uint256) returns (bool)', 'function mint(address,uint256) returns (bool)']);
  const [dev] = await node('eth_accounts');
  const send = async (from, to, data) => { const h = await node('eth_sendTransaction', [{ from, to, data, gas: toHex(500_000n) }]); return pub.waitForTransactionReceipt({ hash: h }); };
  const mint = async (to, amount) => {
    const mm = await pub.readContract({ address: USDC, abi: ERC20, functionName: 'masterMinter' });
    await node('anvil_impersonateAccount', [mm]);
    await node('anvil_setBalance', [mm, toHex(parseEther('1'))]);
    await send(mm, USDC, encodeFunctionData({ abi: ERC20, functionName: 'configureMinter', args: [dev, BigInt(amount)] }));
    await node('anvil_stopImpersonatingAccount', [mm]);
    const rc = await send(dev, USDC, encodeFunctionData({ abi: ERC20, functionName: 'mint', args: [to, BigInt(amount)] }));
    if (rc.status !== 'success') throw new Error('mint on the fork failed');
  };
  const merchantAddr = privateKeyToAccount(merchantKey).address;
  await node('anvil_setBalance', [merchantAddr, toHex(parseEther('1'))]); // the merchant pays the settlement gas
  const block = await pub.getBlock();
  log(`chain: anvil fork of Base Sepolia at block ${block.number} on ${url}`);
  return { url, chainId: CHAIN_ID, kind: `anvil fork of Base Sepolia (block ${block.number}, ${forkRpc})`, calls: null, mint, close: async () => { try { p.kill(); } catch { /* ignore */ } } };
}

/* ---------------- Leeway, the MCP server under test ---------------- */
const preload = pathToFileURL(path.join(here, 'leeway-preload.mjs')).href;
let childEnv;
const LIMITS = { micro: 0.1, perTx: 1, hardCap: 2, daily: 10 };
async function startLeeway(rpcUrl) {
  childEnv = {
    PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '', NODE_OPTIONS: '',
    HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'home'), LOCALAPPDATA: path.join(dir, 'home'),
    TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'),
    E2E_CHAIN_RPC: rpcUrl,
    LEEWAY_X402_ALLOW_LOOPBACK: 'on', // the reference merchant is on localhost (since 1.4.0 merchants are public https only without it)
    LEEWAY_CONFIG: 'none', LEEWAY_MPP: 'preview', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'),
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
    LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_MICRO_ALLOWANCE_USD: String(LIMITS.micro), LEEWAY_PER_TX_LIMIT_USD: String(LIMITS.perTx), LEEWAY_HARD_CAP_USD: String(LIMITS.hardCap), LEEWAY_DAILY_LIMIT_USD: String(LIMITS.daily),
    LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
    // the owner approves from the CLI without an owner key: that needs the opt-out npm test sets (1.3.0)
    ...(process.env.LEEWAY_UNKEYED_OWNER && { LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER }),
  };
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', preload, path.join(SERVER_DIR, 'src', 'index.js')], env: childEnv, stderr: 'pipe', cwd: SERVER_DIR });
  const errLog = fs.createWriteStream(path.join(dir, 'leeway-stderr.log'));
  transport.stderr?.on('data', (d) => { errLog.write(d); if (verbose) process.stderr.write(`    [leeway] ${d}`); });
  client = new Client({ name: 'mpp-e2e-agent', version: '1.0.0' });
  await client.connect(transport);
}
const call = async (name, a = {}) => {
  const r = await client.callTool({ name, arguments: a });
  const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
  try { return JSON.parse(text); } catch { return { _text: text, isError: r.isError }; }
};
const approve = (id) => execFileSync(process.execPath, ['--import', preload, path.join(SERVER_DIR, 'src', 'index.js'), 'approve', id], { env: childEnv, cwd: SERVER_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/* ---------------- helpers over the evidence ---------------- */
let pub;
const usdcOf = (a) => pub.readContract({ address: USDC, abi: USDC_ABI, functionName: 'balanceOf', args: [a] });
const fmt = (atomic) => `${Number(atomic) / 1e6} USDC`;
const ledgerLines = () => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const mppSpends = () => ledgerLines().filter((e) => e.tool === 'mpp' && e.type !== 'policy_denied' && Number(e.valueUsd) > 0);
const short = (r) => (r.status === 'paid' ? `paid $${r.amount_usd} (${r.method}), settlement ${r.settlement}, receipt ${r.receipt?.reference?.slice(0, 12)}…` : `${r.status}: ${String(r.reason ?? r._text ?? '').slice(0, 150)}`);

async function main() {
  console.log(`MPP preview end-to-end run (test-only reference server, ${ANVIL ? 'anvil fork' : 'local chain stub'})`);
  if (ANVIL) {
    const f = await startAnvilFork();
    if (f.skip) { console.log(`SKIP: ${f.skip}`); await cleanup(); process.exit(REQUIRE ? 1 : 0); }
    chain = f;
  } else {
    chain = await startLocalChain({ chainId: CHAIN_ID, token: { address: USDC, name: PIN.name, version: PIN.version, decimals: PIN.decimals }, log });
  }
  pub = createPublicClient({ transport: viemHttp(chain.url, { timeout: 30_000 }) });
  await chain.mint(AGENT, 20_000_000n); // 20 test USDC on the local chain only (above every charge below, so the policy decides)
  merchant = await startReferenceServer({ rpcUrl: chain.url, chainId: CHAIN_ID, usdc: USDC, merchantKey, recipient: PAYEE, log });
  await startLeeway(chain.url);
  const M = merchant.url;
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check('Leeway MCP server up over stdio with LEEWAY_MPP=preview (x402_pay takes `protocol`)', tools.includes('x402_pay') && JSON.stringify((await client.listTools()).tools.find((t) => t.name === 'x402_pay').inputSchema).includes('"protocol"'));
  const agent0 = await usdcOf(AGENT);
  let paidAtomic = 0n;
  const credsBefore = () => merchant.received.length;

  /* ---- 1. within limits: usdc method ---- */
  {
    const q = await call('x402_quote', { url: `${M}/paid/usdc?amount=50000` });
    const row = (q.options ?? []).find((o) => o.protocol === 'mpp');
    const n = credsBefore();
    const r = await call('x402_pay', { url: `${M}/paid/usdc?amount=50000` });
    const s = merchant.settled.at(-1);
    const e = mppSpends().at(-1);
    const ok = row?.payable === true && row.amount_usd === 0.05 && r.status === 'paid' && r.protocol === 'mpp' && r.method === 'usdc' && r.settlement === 'confirmed_onchain' && r.receipt?.status === 'success' && r.receipt.reference === s?.txHash
      && merchant.received.length === n + 1 && merchant.received.at(-1).outcome === 'served' && /served only after the payment settled/.test(r.body ?? '') && e?.challengeId && e.method === 'usdc' && Number(e.valueUsd) === 0.05;
    if (ok) paidAtomic += 50000n;
    scenario('within limits, usdc method ($0.05, micro-allowance)', 'quote payable; paid; merchant verifies and settles on chain; content served; receipt reference = settlement tx; ledger tool mpp',
      `${short(r)}; quote payable=${row?.payable}; merchant ${merchant.received.at(-1)?.outcome}, tx ${s?.txHash?.slice(0, 12)}…; ledger ${e?.tool}/${e?.method} $${e?.valueUsd}`, ok);
  }

  /* ---- 1b. within limits: evm method (mppx challengeHash nonce) ---- */
  {
    const r = await call('x402_pay', { url: `${M}/paid/evm?amount=30000` });
    const s = merchant.settled.at(-1);
    const ok = r.status === 'paid' && r.method === 'evm' && r.settlement === 'confirmed_onchain' && r.receipt?.reference === s?.txHash && mppSpends().at(-1)?.method === 'evm';
    if (ok) paidAtomic += 30000n;
    scenario('within limits, evm method ($0.03)', 'paid with the mppx challengeHash nonce; merchant verifies and settles; ledger method evm', `${short(r)}; merchant ${merchant.received.at(-1)?.outcome}`, ok);
  }

  /* ---- 2. over the hard per-call cap, and over the agent's own max_usd ---- */
  {
    const n = credsBefore(), spends = mppSpends().length, bal = await usdcOf(AGENT);
    const r = await call('x402_pay', { url: `${M}/paid/usdc?amount=5000000` });
    const r2 = await call('x402_pay', { url: `${M}/paid/usdc?amount=300000`, max_usd: 0.2 });
    const ok = r.status === 'blocked' && r.reason === 'policy denied' && (r.policy?.reasons ?? []).some((x) => /hard cap/.test(x)) && r2.status === 'blocked' && /above max_usd/.test(r2.reason)
      && credsBefore() === n && mppSpends().length === spends && (await usdcOf(AGENT)) === bal;
    scenario(`over the per-call cap ($5 > LEEWAY_HARD_CAP_USD $${LIMITS.hardCap}; $0.30 > max_usd $0.20)`, 'blocked before signing: no credential reaches the merchant, no ledger spend, no balance change',
      `${r.status}: ${r.reason} (${(r.policy?.reasons ?? []).join('; ')}); ${r2.status}: ${r2.reason}; credentials sent: ${credsBefore() - n}`, ok);
  }

  /* ---- 3. approval required: parked, approved, paid once; idempotency replays ---- */
  {
    const url = `${M}/paid/usdc?amount=1500000`;
    const key = `mpp-e2e-approval-${Date.now()}`;
    const n = credsBefore(), spends = mppSpends().length;
    const p1 = await call('x402_pay', { url, idempotency_key: key });
    const p2 = await call('x402_pay', { url, idempotency_key: key }); // replay while parked: same approval, no second request
    const parkedOk = p1.status === 'pending_approval' && typeof p1.approval_id === 'string' && p2.status === 'pending_approval' && p2.approval_id === p1.approval_id && credsBefore() === n;
    let approved = '';
    try { approved = approve(p1.approval_id); } catch (x) { approved = `approve failed: ${x.stderr ?? x.message}`; }
    const paid = await call('x402_pay', { url, idempotency_key: key, approval_id: p1.approval_id });
    const credsAfterPay = credsBefore();
    const replay = await call('x402_pay', { url, idempotency_key: key, approval_id: p1.approval_id }); // replay after paying: the recorded outcome
    const reuse = await call('x402_pay', { url, approval_id: p1.approval_id }); // the approval is single use
    const s = merchant.settled.at(-1);
    const spentNow = mppSpends().length - spends;
    const ok = parkedOk && /approved/.test(approved) && paid.status === 'paid' && paid.amount_usd === 1.5 && paid.approved_by && paid.approved_by !== 'policy' && paid.receipt?.reference === s?.txHash
      && credsAfterPay === n + 1 && replay.status === 'paid' && replay.idempotency?.key === key && replay.receipt?.reference === paid.receipt?.reference && replay.challenge_id === paid.challenge_id && reuse.status !== 'paid' && credsBefore() === credsAfterPay && spentNow === 1;
    if (paid.status === 'paid') paidAtomic += 1500000n;
    scenario(`approval required ($1.50 > LEEWAY_PER_TX_LIMIT_USD $${LIMITS.perTx}), with an idempotency key`,
      'parked as pending_approval, nothing sent; replay of the key returns the same approval_id; owner approves (CLI); the retry pays once against a fresh challenge; replay of the key returns the recorded paid outcome; the approval cannot be reused',
      `p1 ${p1.status} ${p1.approval_id}; replay ${p2.status} ${p2.approval_id}; CLI "${approved.slice(0, 60)}"; retry ${short(paid)} approved_by ${paid.approved_by}; replay ${replay.status}${replay.idempotency ? ` (recorded outcome, key ${replay.idempotency.state})` : ''} ref ${replay.receipt?.reference?.slice(0, 12)}…; reuse ${reuse.status}: ${String(reuse.reason ?? '').slice(0, 80)}; credentials ${credsBefore() - n}, ledger spends ${spentNow}`, ok);
  }

  /* ---- 4. replayed challenge (client side) and replayed credential (server side) ---- */
  {
    const n = credsBefore();
    const first = await call('x402_pay', { url: `${M}/fixed` });
    const credsAfterFirst = credsBefore();
    const second = await call('x402_pay', { url: `${M}/fixed` }); // the merchant re-issues the same challenge id
    if (first.status === 'paid') paidAtomic += 20000n;
    const ok = first.status === 'paid' && second.status === 'blocked' && /already settled|already signed/.test(second.reason) && credsAfterFirst === n + 1 && credsBefore() === credsAfterFirst;
    scenario('replayed challenge (a merchant re-issues an id that was already paid)', 'first call paid; second refused before signing (the challenge-bound nonce is used on chain); one credential only',
      `first ${short(first)}; second ${short(second)}; credentials ${credsBefore() - n}`, ok);

    // the reference server's side: the exact credential Leeway sent for scenario 1, presented again
    const original = merchant.raw[0];
    const settledBefore = merchant.settled.length, payee = await usdcOf(PAYEE);
    const res = await fetch(`${M}/paid/usdc?amount=50000`, { headers: { [original.field]: original.value } });
    const body = await res.json().catch(() => ({}));
    const ok2 = res.status === 402 && body.type === 'https://paymentauth.org/problems/invalid-challenge' && res.headers.get('cache-control') === 'no-store' && /^Payment /.test(res.headers.get('www-authenticate') ?? '') && merchant.settled.length === settledBefore && (await usdcOf(PAYEE)) === payee && !res.headers.get('payment-receipt');
    scenario('replayed credential (the reference server receives the scenario-1 credential again)', '402 invalid-challenge with a fresh challenge and Cache-Control: no-store, no receipt, no second settlement',
      `HTTP ${res.status} ${body.type}; cache-control ${res.headers.get('cache-control')}; settlements +${merchant.settled.length - settledBefore}`, ok2);
  }

  /* ---- 5. malformed challenges ---- */
  {
    const n = credsBefore();
    const dup = await call('x402_pay', { url: `${M}/malformed/dup` });
    const nc = await call('x402_pay', { url: `${M}/malformed/noncanonical` });
    const ok = dup.status === 'blocked' && /duplicate parameter/.test(dup.reason) && nc.status === 'blocked' && /not JCS-canonical/.test(nc.reason) && credsBefore() === n;
    scenario('malformed challenge (duplicate auth-param; request not JCS-canonical)', 'refused before signing, nothing sent', `${short(dup)} | ${short(nc)}`, ok);
  }

  /* ---- 6. expired challenges ---- */
  {
    const n = credsBefore();
    const past = await call('x402_pay', { url: `${M}/paid/usdc?amount=10000&exp=-30` });
    const soon = await call('x402_pay', { url: `${M}/paid/usdc?amount=10000&exp=5` });
    const none = await call('x402_pay', { url: `${M}/paid/usdc?amount=10000&exp=none` });
    const ok = past.status === 'blocked' && /challenge expired at /.test(past.reason) && !/within 10 s/.test(past.reason) && soon.status === 'blocked' && /challenge expires at \S+, within 10 s/.test(soon.reason) && !/expired at/.test(soon.reason) && none.status === 'blocked' && /no expires/.test(none.reason) && credsBefore() === n;
    scenario('expired challenge (expires 30 s ago; within 10 s; absent)', 'refused before signing (clients MUST NOT submit for expired challenges; Leeway also requires expires), nothing sent',
      `${short(past)} | ${short(soon)} | ${short(none)}`, ok);

    // the reference server's side: a correctly signed credential presented after its challenge expired
    const res0 = await fetch(`${M}/paid/usdc?amount=10000&exp=2`);
    const hdr = res0.headers.get('www-authenticate');
    const params = Object.fromEntries([...hdr.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[2].replace(/\\(.)/g, '$1')]));
    const request = JSON.parse(Buffer.from(params.request, 'base64url').toString('utf8'));
    const acct = privateKeyToAccount(agentKey);
    const nowS = Math.floor(Date.now() / 1000);
    const authz = { from: acct.address, to: getAddress(request.recipient), value: BigInt(request.amount), validAfter: BigInt(nowS - 30), validBefore: BigInt(nowS + 120), nonce: usdcNonceRef(params.id, params.realm, request) };
    const signature = await acct.signTypedData({ domain: { name: PIN.name, version: PIN.version, chainId: CHAIN_ID, verifyingContract: USDC }, types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, primaryType: 'TransferWithAuthorization', message: authz });
    const cred = { challenge: params, source: `did:pkh:eip155:${CHAIN_ID}:${acct.address.toLowerCase()}`, payload: { type: 'authorization', from: acct.address.toLowerCase(), to: authz.to, value: String(authz.value), validAfter: String(authz.validAfter), validBefore: String(authz.validBefore), nonce: authz.nonce, signature } };
    await new Promise((r) => setTimeout(r, 2600));
    const settledBefore = merchant.settled.length;
    const res = await fetch(`${M}/paid/usdc?amount=10000`, { headers: { Authorization: `Payment ${Buffer.from(canon(cred)).toString('base64url')}` } });
    const body = await res.json().catch(() => ({}));
    const ok2 = res.status === 402 && body.type === 'https://paymentauth.org/problems/payment-expired' && merchant.settled.length === settledBefore;
    scenario('expired challenge at the reference server (a valid credential presented after expires)', '402 payment-expired, no settlement', `HTTP ${res.status} ${body.type}`, ok2);
  }

  /* ---- 7. unsupported methods (Tempo, Stripe) ---- */
  {
    const n = credsBefore();
    const tq = await call('x402_quote', { url: `${M}/tempo` });
    const tempo = await call('x402_pay', { url: `${M}/tempo` });
    const stripe = await call('x402_pay', { url: `${M}/stripe` });
    const trow = (tq.options ?? []).find((o) => o.protocol === 'mpp');
    const ok = tempo.status === 'blocked' && /Tempo is not a Leeway chain/.test(tempo.reason) && stripe.status === 'blocked' && /Stripe or Link/.test(stripe.reason) && trow?.payable === false && credsBefore() === n;
    scenario('unsupported method (tempo, stripe)', 'refused as docs/MPP.md says (quote row unpayable), nothing sent', `${short(tempo)} | ${short(stripe)} | quote payable=${trow?.payable}`, ok);
  }

  /* ---- 8. ledger, receipts and chain agree ---- */
  {
    const v = await call('verify_ledger', {});
    const rep = await call('spend_report', { period: '1d', group_by: 'tool' });
    const group = (rep.groups ?? []).find((g) => g.key === 'mpp');
    const spends = mppSpends();
    const payee = await usdcOf(PAYEE), agent = await usdcOf(AGENT);
    const settledSum = merchant.settled.reduce((a, s) => a + BigInt(s.value), 0n);
    const ledgerUsd = spends.reduce((a, e) => a + Number(e.valueUsd), 0);
    const ok = v.ok === true && spends.length === merchant.settled.length && spends.length === 4 && payee === paidAtomic && settledSum === paidAtomic && agent0 - agent === paidAtomic
      && Math.abs(ledgerUsd - Number(paidAtomic) / 1e6) < 1e-9 && group && Math.abs(Number(group.spentUsd) - Number(paidAtomic) / 1e6) < 1e-9 && spends.every((e) => /ref 0x[0-9a-f]{64}/.test(e.memo ?? ''));
    scenario('ledger, receipts and chain agree', `verify_ledger ok; ${4} mpp spends = ${4} settlements; payee received exactly what the ledger charged; spend_report groups it under mpp`,
      `verify_ledger ok=${v.ok}; ledger spends ${spends.length} ($${ledgerUsd.toFixed(2)}); settlements ${merchant.settled.length} (${fmt(settledSum)}); payee ${fmt(payee)}; agent -${fmt(agent0 - agent)}; spend_report mpp $${group?.spentUsd}`, ok);
  }

  if (chain.calls) {
    const sends = chain.calls.filter((c) => c.method === 'eth_sendRawTransaction').length;
    check('the Leeway process never broadcast: every chain transaction was the merchant\'s settlement', sends === merchant.settled.length, `${sends} raw transactions`);
  }
}

let crashed = null;
try { await main(); } catch (e) { crashed = e; console.error(`\nrun failed: ${e?.stack ?? e}`); failed++; }
const report = { at: new Date().toISOString(), chain: chain?.kind ?? null, seconds: (Date.now() - t0) / 1000, scenarios: rows, failed };
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2));
if (crashed || failed) { try { console.error(`\n--- leeway stderr (tail) ---\n${fs.readFileSync(path.join(dir, 'leeway-stderr.log'), 'utf8').slice(-3000)}`); } catch { /* none */ } }
await cleanup();
console.log(`\n${failed ? `${failed} MPP e2e check(s) FAILED` : `all MPP e2e scenarios passed`} (${rows.length} scenarios, ${report.seconds.toFixed(1)} s, ${report.chain})`);
process.exit(failed ? 1 : 0);
