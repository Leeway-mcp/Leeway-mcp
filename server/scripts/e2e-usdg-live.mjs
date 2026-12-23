#!/usr/bin/env node
// The first live x402 payment in USDG on Robinhood Chain (eip155:4663), and its offline rehearsal. docs/E2E-USDG.md.
//
//   --mock       offline: a loopback stand-in for the merchant (its captured 402, its rules for Robinhood Chain) and
//                Robinhood Chain as recorded (test/fixtures/x402-usdg/robinhood-chain.json), a throwaway key.
//                Nothing leaves this machine.
//   --preflight  read-only: the wallet's address and USDG balance, the USDG contract against the recording, the merchant's
//                live 402. Nothing is signed. E2E_USDG_KEY_FILE and E2E_USDG_URL are required.
//   --live       ONE real payment: the real Leeway MCP server (src/index.js over stdio, every store in the evidence
//                folder) pays the merchant's URL in E2E_USDG_URL once in USDG from the throwaway wallet in
//                E2E_USDG_KEY_FILE, under a session of $0.02 that covers one payment of at most $0.01. Then the
//                settlement is read from the chain. There is no default merchant URL.
//
// The wallet needs USDG only (the merchant's facilitator submits the authorization and pays the gas). The script refuses
// a wallet holding more than $1 of USDG: use a throwaway wallet. The key is never printed or written to the evidence.
// This script is in the repository, not in the npm package. Exit codes: 0 passed, 1 a check failed, 2 refused or usage.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getAddress, keccak256, concat, encodeAbiParameters, decodeAbiParameters, recoverAddress, encodeFunctionData, parseAbi, toHex, pad, toEventSelector } from 'viem';
import { RH_RPC, USDG as USDG_RAW, SEL, loadRecording, recordedRpc } from '../test/usdg-e2e/recorded-chain.mjs';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USDG = getAddress(USDG_RAW);
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const LIMITS = { micro: '0', perTx: '0.01', daily: '0.05', hardCap: '0.05' }; // only the session can pay
const SESSION = { budget: '0.02', perPayment: '0.01', hours: '1', maxPayments: '1' };
const MAX_PRICE = 10_000n; // $0.01 in USDG base units
const MAX_WALLET = 1_000_000n; // $1: a throwaway wallet only
const READS = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getCode', 'eth_call', 'eth_getStorageAt', 'eth_getTransactionReceipt']);
const ABI = parseAbi(['function balanceOf(address) view returns (uint256)', 'function authorizationState(address,bytes32) view returns (bool)']);
const EV = { Transfer: toEventSelector('Transfer(address,address,uint256)'), AuthorizationUsed: toEventSelector('AuthorizationUsed(address,bytes32)') };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
const usd = (atomic) => `$${(Number(atomic) / 1e6).toFixed(6)}`;
const sel = (f) => Object.keys(SEL).find((k) => SEL[k] === f);

/* ---------- the stand-in (mock): Robinhood Chain as recorded plus the payments it settled, and the merchant ---------- */
function mockWorld(FX, wallet) {
  const base = recordedRpc(FX);
  // $0.10, as the owner funds the throwaway wallet; E2E_USDG_MOCK_BALANCE (base units, --mock only) rehearses the refusals
  const balances = new Map([[wallet.toLowerCase(), /^\d+$/.test(process.env.E2E_USDG_MOCK_BALANCE ?? '') ? BigInt(process.env.E2E_USDG_MOCK_BALANCE) : 100_000n]]);
  const used = new Set(), receipts = new Map();
  const rpc = (method, params = []) => {
    if (method === 'eth_getTransactionReceipt') return receipts.get(params[0]) ?? null;
    if (method === 'eth_call' && String(params[0]?.to).toLowerCase() === USDG.toLowerCase()) {
      const data = String(params[0].data);
      if (data.startsWith('0x70a08231')) return toHex(balances.get(('0x' + data.slice(-40)).toLowerCase()) ?? 0n, { size: 32 });
      if (data.startsWith('0xe94a0102')) return toHex(used.has(data.slice(10).toLowerCase()) ? 1n : 0n, { size: 32 });
    }
    const r = base({ id: 1, method, params });
    if (r.error) throw Object.assign(new Error(r.error.message), { data: r.error.data });
    return r.result;
  };
  // the merchant's rules for Robinhood Chain (2026-12-21): x402 v2 only (PAYMENT-SIGNATURE, never X-PAYMENT), the exact amount of
  // the accepts entry, validBefore at most 600 s ahead; the signature is checked against the recorded DOMAIN_SEPARATOR
  const MERCHANT = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'test', 'fixtures', 'x402-usdg', 'merchant-402.json'), 'utf8'));
  const received = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const self = `http://127.0.0.1:${server.address().port}${u.pathname}`;
    const pr = structuredClone(MERCHANT.payment_required);
    pr.resource.url = self;
    if (!req.headers['payment-signature']) {
      if (req.headers['x-payment']) received.push({ refused: 'X-PAYMENT' });
      res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(pr) });
      return res.end(JSON.stringify({ ...MERCHANT.body, accepts: MERCHANT.body.accepts.map((o) => ({ ...o, resource: self })) }));
    }
    const p = unb64(req.headers['payment-signature']);
    const a = p?.payload?.authorization ?? {};
    const want = pr.accepts.find((o) => o.network === 'eip155:4663');
    const now = Math.floor(Date.now() / 1000);
    let why = null;
    try {
      const sh = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }],
        [FX.reads['TRANSFER_WITH_AUTHORIZATION_TYPEHASH()'].result, a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce]));
      const signer = await recoverAddress({ hash: keccak256(concat(['0x1901', FX.reads['DOMAIN_SEPARATOR()'].result, sh])), signature: p.payload.signature });
      if (p.x402Version !== 2 || p.accepted?.network !== 'eip155:4663') why = 'x402 v2 on eip155:4663 only';
      else if (a.value !== want.amount) why = `amount ${a.value} is not ${want.amount}`;
      else if (getAddress(a.to) !== getAddress(want.payTo)) why = 'wrong pay_to';
      else if (Number(a.validBefore) - now > 600) why = 'validBefore more than 600 s ahead';
      else if (Number(a.validBefore) <= now) why = 'expired';
      else if (signer !== getAddress(a.from)) why = 'invalid_signature';
      else if ((balances.get(a.from.toLowerCase()) ?? 0n) < BigInt(a.value)) why = 'insufficient_funds';
      else if (used.has(pad(a.from.toLowerCase()).slice(2) + a.nonce.slice(2).toLowerCase())) why = 'nonce_used';
    } catch (e) { why = `malformed: ${e.message.split('\n')[0]}`; }
    received.push({ header: 'PAYMENT-SIGNATURE', authorization: a, refused: why });
    if (why) { res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: false, errorReason: why }) }); return res.end('{}'); }
    // settle: the transfer the facilitator's transaction would make
    const from = a.from.toLowerCase(), to = a.to.toLowerCase(), v = BigInt(a.value);
    balances.set(from, balances.get(from) - v);
    balances.set(to, (balances.get(to) ?? 0n) + v);
    used.add(pad(from).slice(2) + a.nonce.slice(2).toLowerCase());
    const hash = keccak256(a.nonce);
    receipts.set(hash, { status: '0x1', transactionHash: hash, blockNumber: toHex(FX.block + 1), logs: [
      { address: USDG.toLowerCase(), topics: [EV.AuthorizationUsed, pad(from), a.nonce], data: '0x' },
      { address: USDG.toLowerCase(), topics: [EV.Transfer, pad(from), pad(to)], data: toHex(v, { size: 32 }) },
    ] });
    res.writeHead(200, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: true, transaction: hash, network: 'eip155:4663', payer: a.from }) });
    res.end(JSON.stringify({ symbol: 'NVDA', verdict: 'stand-in answer' }));
  });
  return { rpc, server, received };
}

async function liveRpc(method, params = []) {
  if (!READS.has(method)) throw new Error(`${method} is not a read: refused`);
  const r = await (await fetch(RH_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000) })).json();
  if (r.error) throw Object.assign(new Error(r.error.message), { data: r.error.data });
  return r.result;
}

export async function run({ mode, log = console.log }) {
  const mock = mode === 'mock';
  const FX = loadRecording();
  const checks = [];
  const check = (name, pass, extra = '') => { checks.push({ name, pass: Boolean(pass), ...(extra && { extra: String(extra).slice(0, 400) }) }); log(`${pass ? '✓' : '✕'} ${name}${extra && !pass ? `  · ${extra}` : ''}`); return Boolean(pass); };
  const refuse = (msg) => { log(`\nrefused: ${msg}`); return { code: 2, checks }; };

  // the merchant (live, preflight): E2E_USDG_URL, an https URL; there is no default
  let liveUrl = null;
  if (!mock) {
    const raw = String(process.env.E2E_USDG_URL ?? '').trim();
    if (!raw) return refuse('set E2E_USDG_URL to the merchant\'s x402 URL (https, with its query, e.g. ?symbol=NVDA); there is no default (docs/E2E-USDG.md)');
    try { liveUrl = new URL(raw); } catch { return refuse(`E2E_USDG_URL is not a URL: ${raw.slice(0, 200)}`); }
    if (liveUrl.protocol !== 'https:') return refuse(`E2E_USDG_URL must be https: ${liveUrl.protocol}`);
    liveUrl = liveUrl.href;
  }
  // the wallet: the key file's address (live, preflight) or a throwaway key (mock); the key itself is never printed
  let pk;
  if (mock) pk = generatePrivateKey();
  else {
    const f = process.env.E2E_USDG_KEY_FILE;
    if (!f) return refuse('set E2E_USDG_KEY_FILE to a JSON file { "privateKey": "0x…" } of the throwaway wallet (docs/E2E-USDG.md)');
    try { pk = JSON.parse(fs.readFileSync(f, 'utf8')).privateKey; } catch (e) { return refuse(`E2E_USDG_KEY_FILE could not be read as JSON: ${e.message.split('\n')[0]}`); }
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(pk))) return refuse('E2E_USDG_KEY_FILE has no "privateKey" of 32 bytes in hex');
  }
  const wallet = privateKeyToAccount(pk).address;
  // the evidence folder: E2E_USDG_OUT, else a new temp folder (mock) or server/e2e-usdg-<time> (in .gitignore)
  const out = path.resolve(process.env.E2E_USDG_OUT || (mock ? fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-usdg-mock-')) : path.join(SERVER_DIR, `e2e-usdg-${new Date().toISOString().replace(/[:.]/g, '-')}`)));
  for (const d of ['state', 'home', 'tmp']) fs.mkdirSync(path.join(out, d), { recursive: true });
  const evidence = { mode, started_at: new Date().toISOString(), wallet, usdg: USDG, explorer: EXPLORER, checks };
  try { evidence.git_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: SERVER_DIR, encoding: 'utf8' }).trim(); } catch { evidence.git_commit = null; }
  const save = () => fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
  const world = mock ? mockWorld(FX, wallet) : null;
  const rpc = mock ? async (m, p) => world.rpc(m, p) : liveRpc;
  const cleanups = [];
  const done = async (code) => { save(); for (const c of cleanups.reverse()) await c(); log(`\nevidence: ${out}`); return { code, checks, out }; };
  // a refusal once the evidence folder exists: evidence.json is written too, with the reason (review P4-5)
  const refused = (msg) => { log(`\nrefused: ${msg}`); evidence.refused = msg; return done(2); };
  log(`mode ${mode}; wallet ${wallet}; evidence ${out}`);

  /* 1. the chain and the USDG contract */
  log('\n── 1. Robinhood Chain and USDG');
  const chainId = await rpc('eth_chainId', []);
  if (!check('chain id 4663 (Robinhood Chain mainnet)', chainId === '0x1237', chainId)) return refused('not Robinhood Chain');
  const name = decodeAbiParameters([{ type: 'string' }], await rpc('eth_call', [{ to: USDG, data: sel('name()') }, 'latest']))[0];
  const decimals = Number(await rpc('eth_call', [{ to: USDG, data: sel('decimals()') }, 'latest']));
  const separator = await rpc('eth_call', [{ to: USDG, data: sel('DOMAIN_SEPARATOR()') }, 'latest']);
  if (!check('USDG reports "Global Dollar", 6 decimals and the recorded DOMAIN_SEPARATOR', name === 'Global Dollar' && decimals === 6 && separator === FX.reads['DOMAIN_SEPARATOR()'].result, `${name}, ${decimals}, ${separator}`)) return refused('USDG is not what was recorded: run `node test/x402-usdg-e2e.js --live` and review before paying');
  const balanceOf = async (who) => BigInt(await rpc('eth_call', [{ to: USDG, data: encodeFunctionData({ abi: ABI, functionName: 'balanceOf', args: [who] }) }, 'latest']));
  const before = await balanceOf(wallet);
  evidence.balance_before = before.toString();
  log(`  wallet ${wallet}: ${usd(before)} USDG (${EXPLORER}/address/${wallet})`);

  /* 2. the merchant's 402 */
  log('\n── 2. The merchant\'s 402 (no payment header)');
  if (mock) { await new Promise((r) => world.server.listen(0, '127.0.0.1', r)); cleanups.push(() => new Promise((r) => world.server.close(r))); }
  const url = mock ? `http://127.0.0.1:${world.server.address().port}/v1/check?symbol=NVDA` : liveUrl;
  evidence.url = url;
  const first = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  const pr = unb64(first.headers.get('payment-required') ?? '');
  const option = pr?.accepts?.find((o) => o.scheme === 'exact' && o.network === 'eip155:4663' && String(o.asset).toLowerCase() === USDG.toLowerCase());
  evidence.offer = option ?? null;
  if (!check('HTTP 402 with an x402 v2 PAYMENT-REQUIRED header offering exact USDG on eip155:4663', first.status === 402 && pr?.x402Version === 2 && option, `HTTP ${first.status}`)) return done(2);
  const price = BigInt(option.amount);
  log(`  price ${option.amount} units = ${usd(price)} USDG to ${option.payTo}, maxTimeoutSeconds ${option.maxTimeoutSeconds}`);
  if (!check(`price at most ${usd(MAX_PRICE)} (the session's per-payment cap)`, price > 0n && price <= MAX_PRICE, usd(price))) return done(2);
  if (!check(`wallet holds at least the price (${usd(price)}): else nothing is signed`, before >= price, usd(before))) return refused(`fund ${wallet} with about $0.10 of USDG on Robinhood Chain first; nothing was signed`);
  if (!check(`wallet holds at most ${usd(MAX_WALLET)} (a throwaway wallet only)`, before <= MAX_WALLET, usd(before))) return refused('this wallet holds more than $1 of USDG: use a throwaway wallet; nothing was signed');
  if (mode === 'preflight') { log('\npreflight passed: nothing was signed. Run again with --live for the payment.'); return done(0); }

  /* 3. Leeway pays, under a session */
  log('\n── 3. Leeway x402_pay, covered by a $0.02 session only');
  const host = new URL(url).host;
  const st = (n) => path.join(out, 'state', n);
  const keyFile = mock ? st('throwaway-agent-key.json') : path.resolve(process.env.E2E_USDG_KEY_FILE);
  if (mock) fs.writeFileSync(keyFile, JSON.stringify({ privateKey: pk }), { mode: 0o600 });
  const childEnv = {
    PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '', NODE_OPTIONS: '',
    HOME: path.join(out, 'home'), USERPROFILE: path.join(out, 'home'), APPDATA: path.join(out, 'home'), LOCALAPPDATA: path.join(out, 'home'),
    TEMP: path.join(out, 'tmp'), TMP: path.join(out, 'tmp'), TMPDIR: path.join(out, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_X402_INDEX: '', LEEWAY_MPP: 'off',
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'robinhood', LEEWAY_ACCOUNT: 'eoa', LEEWAY_AGENT_KEY_FILE: keyFile,
    LEEWAY_LEDGER: st('ledger.json'), LEEWAY_LEDGER_LOG: st('ledger.jsonl'), LEEWAY_APPROVALS: st('approvals.json'), LEEWAY_GRANTS: st('grants.json'),
    LEEWAY_SESSIONS: st('sessions.json'), LEEWAY_INTENTS: st('intents.json'), LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_MICRO_ALLOWANCE_USD: LIMITS.micro, LEEWAY_PER_TX_LIMIT_USD: LIMITS.perTx, LEEWAY_DAILY_LIMIT_USD: LIMITS.daily, LEEWAY_HARD_CAP_USD: LIMITS.hardCap,
    LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_MAX_TX_PER_HOUR: '5', LEEWAY_MAX_MICRO_PER_HOUR: '5', LEEWAY_COUNTERPARTY_LIMITS: '',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_POLICY_FILE: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
    ...(mock && { E2E_USDG_MOCK: '1', LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_SESSION_HTTP_LOOPBACK: 'on' }),
  };
  const nodeArgs = mock ? ['--import', pathToFileURL(path.join(SERVER_DIR, 'test', 'usdg-e2e', 'preload.mjs')).href] : [];
  // The session is an owner action, signed with an owner key of this run (state/owner-key.json). The order matters in
  // 1.9.0: the key exists before the server's first start, which anchors the owner state on an empty ledger (owner
  // "confirmed (first start)"); the session is started after that. Live: `owner-key init` and `session start` run in
  // your terminal and ask for a new passphrase (twice) and then for it again; this script never sees it. Mock: the same
  // two steps through Leeway's own functions, with a random passphrase that is never written.
  const ownerKeyFile = st('owner-key.json');
  childEnv.LEEWAY_OWNER_KEY_FILE = ownerKeyFile;
  const index = path.join(SERVER_DIR, 'src', 'index.js');
  const src = (f) => JSON.stringify(pathToFileURL(path.join(SERVER_DIR, 'src', f)).href);
  const mockPass = mock ? (await import('node:crypto')).randomBytes(18).toString('base64') : null;
  const helper = (code) => execFileSync(process.execPath, ['--input-type=module', '-e', `const pass = process.env.E2E_USDG_MOCK_PASS; const O = await import(${src('owner.js')}); ${code}`], { env: { ...childEnv, E2E_USDG_MOCK_PASS: mockPass }, cwd: SERVER_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  try {
    if (!fs.existsSync(ownerKeyFile)) {
      if (mock) helper('O.initOwnerKey(pass);');
      else {
        log('  a new owner key for this run only (state/owner-key.json): type a new passphrase (10+ characters) twice');
        execFileSync(process.execPath, [index, 'owner-key', 'init'], { env: childEnv, cwd: SERVER_DIR, stdio: 'inherit', timeout: 600_000 });
      }
    }
    childEnv.LEEWAY_OWNER_PUBKEY = JSON.parse(fs.readFileSync(ownerKeyFile, 'utf8')).publicKey;
  } catch (e) { check('owner key for this run created', false, String(e.stderr ?? e.message).split('\n')[0]); return done(1); }
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [...nodeArgs, index], env: childEnv, stderr: 'pipe', cwd: SERVER_DIR });
  const errLog = fs.createWriteStream(path.join(out, 'leeway-stderr.log'));
  transport.stderr?.on('data', (d) => errLog.write(d));
  const client = new Client({ name: 'leeway-usdg-e2e', version: '1.0.0' });
  await client.connect(transport);
  cleanups.push(async () => { await client.close(); errLog.end(); });
  const call = async (n, a = {}) => {
    const r = await client.callTool({ name: n, arguments: a });
    const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
    try { return JSON.parse(text); } catch { return { _text: text.slice(0, 500), isError: r.isError }; }
  };
  const budget0 = await call('my_budget');
  evidence.owner = budget0.owner ?? null;
  let sessionOut = '';
  try {
    if (mock) sessionOut = helper(`const P = await import(${src('policy.js')}); const s = P.createSession({ merchants: [${JSON.stringify(host)}], budgetUsd: ${SESSION.budget}, perPaymentUsd: ${SESSION.perPayment}, hours: ${SESSION.hours}, maxPayments: ${SESSION.maxPayments}, createdVia: 'cli', signer: O.unlockOwnerKey(pass) }); console.log('session started ' + s.id);`);
    else {
      log('  start the session: type that passphrase again');
      sessionOut = execFileSync(process.execPath, [index, 'session', 'start', '--budget', SESSION.budget, '--per-payment', SESSION.perPayment, '--merchant', host, '--hours', SESSION.hours, '--max-payments', SESSION.maxPayments], { env: childEnv, cwd: SERVER_DIR, encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'], timeout: 600_000 });
    }
  } catch (e) { sessionOut = String(e.stdout ?? '') + String(e.stderr ?? e.message); }
  const sessionId = sessionOut.match(/\bS[0-9A-F]{16}\b/)?.[0] ?? null;
  evidence.session = { id: sessionId, ...SESSION, merchant: host };
  if (!check(`session started: ${host}, $${SESSION.budget} budget, at most $${SESSION.perPayment} and ${SESSION.maxPayments} payment, ${SESSION.hours} h`, sessionId, sessionOut.split('\n').slice(0, 3).join(' '))) return done(1);
  const q = await call('x402_quote', { url });
  evidence.quote = q.settles ?? q;
  check(`x402_quote settles USDG on robinhood for ${usd(price)}`, q.settles?.chain === 'robinhood' && q.settles?.network === 'eip155:4663' && q.settles?.amount_usd === Number(price) / 1e6, JSON.stringify(q.settles ?? q).slice(0, 300));
  const r = await call('x402_pay', { url, max_usd: Number(SESSION.perPayment) });
  evidence.pay = { status: r.status, network: r.network, amount_usd: r.amount_usd, approved_by: r.approved_by, session: r.session, reason: r.reason ?? r.reasons ?? null, receipt: r.receipt ?? null, http_status: r.http_status ?? null };
  save();
  const paid = check(`x402_pay: paid ${usd(price)} in USDG on robinhood, covered by the session`, r.status === 'paid' && r.network === 'robinhood' && r.amount_usd === Number(price) / 1e6 && r.approved_by === `session:${sessionId}`, `${r.status}: ${r.reason ?? (r.reasons ?? []).join('; ')}`);
  if (mock) check('the stand-in merchant received PAYMENT-SIGNATURE (x402 v2), exact amount, validBefore at most 600 s ahead, accepted', world.received.length === 1 && world.received[0].header === 'PAYMENT-SIGNATURE' && world.received[0].refused === null, JSON.stringify(world.received));

  /* 4. the settlement on chain */
  log('\n── 4. Settlement on Robinhood Chain');
  const tx = r.receipt?.transaction;
  evidence.tx = tx ?? null;
  if (paid && /^0x[0-9a-fA-F]{64}$/.test(String(tx ?? ''))) {
    log(`  ${EXPLORER}/tx/${tx}`);
    let rc = null;
    for (let i = 0; i < 60 && !rc; i++) { rc = await rpc('eth_getTransactionReceipt', [tx]).catch(() => null); if (!rc) await new Promise((s) => setTimeout(s, 3000)); }
    const logs = (rc?.logs ?? []).filter((l) => l.address.toLowerCase() === USDG.toLowerCase());
    const tr = logs.find((l) => l.topics[0] === EV.Transfer && l.topics[1] === pad(wallet.toLowerCase()) && l.topics[2] === pad(String(option.payTo).toLowerCase()));
    evidence.settlement = rc ? { status: rc.status, block: rc.blockNumber ? Number(BigInt(rc.blockNumber)) : null, transfer_value: tr ? BigInt(tr.data).toString() : null, explorer: `${EXPLORER}/tx/${tx}` } : null;
    check('the transaction is mined with status 1', rc?.status === '0x1', rc ? rc.status : 'no receipt after 3 minutes');
    check(`it holds Transfer(wallet -> ${option.payTo}, ${option.amount}) and AuthorizationUsed(wallet) from USDG`, tr && BigInt(tr.data) === price && logs.some((l) => l.topics[0] === EV.AuthorizationUsed && l.topics[1] === pad(wallet.toLowerCase())));
    const after = await balanceOf(wallet);
    evidence.balance_after = after.toString();
    check(`the wallet's USDG went down by exactly ${usd(price)}`, before - after === price, `${usd(before)} -> ${usd(after)}`);
  } else check('the merchant returned a transaction hash in PAYMENT-RESPONSE', false, JSON.stringify(r.receipt ?? null));

  /* 5. the ledger */
  log('\n── 5. Ledger');
  const vl = await call('verify_ledger');
  fs.writeFileSync(path.join(out, 'verify-ledger.json'), JSON.stringify(vl, null, 2));
  check('verify_ledger: the hash chain holds', vl.ok === true || vl.valid === true || vl.status === 'ok', JSON.stringify(vl).slice(0, 200));
  // the same check from the CLI, as the owner runs it later on this folder (the command is in the evidence)
  let cliVerify = '';
  try { cliVerify = execFileSync(process.execPath, [...nodeArgs, index, 'ledger', 'verify'], { env: childEnv, cwd: SERVER_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }); } catch (e) { cliVerify = String(e.stdout ?? '') + String(e.stderr ?? e.message); }
  fs.writeFileSync(path.join(out, 'ledger-verify.txt'), cliVerify);
  check('`leeway-mcp ledger verify` on the evidence folder: ledger OK', /^ledger OK/m.test(cliVerify), cliVerify.split('\n')[0]);
  let spends = [];
  try { spends = fs.readFileSync(st('ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.tool === 'x402' && e.valueUsd > 0); } catch { /* checked below */ }
  evidence.ledger_spends = spends.map((e) => ({ seq: e.seq, at: e.at, asset: e.asset, chain: e.chain, token: e.token, amountRaw: e.amountRaw, valueUsd: e.valueUsd, payTo: e.payTo, memo: e.memo, hash: e.hash }));
  check(`the ledger holds exactly one x402 spend: asset USDG on robinhood, ${option.amount} units of the USDG token, ${usd(price)}`, spends.length === 1 && spends[0].asset === 'USDG' && spends[0].chain === 'robinhood' && spends[0].token === USDG.toLowerCase() && spends[0].amountRaw === option.amount, JSON.stringify(evidence.ledger_spends));
  const failedChecks = checks.filter((c) => !c.pass).length;
  log(`\n${checks.length - failedChecks} passed, ${failedChecks} failed`);
  return done(failedChecks ? 1 : 0);
}

const USAGE = `usage: node scripts/e2e-usdg-live.mjs --mock | --preflight | --live
  --mock       offline rehearsal: a stand-in merchant and Robinhood Chain as recorded, a throwaway key, nothing leaves this machine
  --preflight  read-only: the wallet's USDG balance, the USDG contract, the merchant's live 402; nothing signed
               (E2E_USDG_KEY_FILE, E2E_USDG_URL)
  --live       ONE real USDG payment (at most $0.01) to the merchant at E2E_USDG_URL from the throwaway wallet in
               E2E_USDG_KEY_FILE, under a $0.02 session; see docs/E2E-USDG.md
settings: E2E_USDG_KEY_FILE (JSON { "privateKey": "0x…" }), E2E_USDG_URL (the merchant's https URL, required for
  --preflight and --live; no default), E2E_USDG_OUT (evidence folder),
  E2E_USDG_MOCK_BALANCE (--mock only: the stand-in wallet's USDG in base units, to rehearse the funding refusals)`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const modes = ['--mock', '--preflight', '--live'].filter((m) => a.includes(m));
  if (modes.length !== 1) { console.log(USAGE); process.exit(modes.length ? 2 : 0); }
  const r = await run({ mode: modes[0].slice(2) }).catch((e) => { console.error(`\n✕ ${String(e?.stack ?? e).split('\n').slice(0, 3).join('\n')}`); return { code: 1 }; });
  process.exit(r.code);
}
