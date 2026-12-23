#!/usr/bin/env node
// Circle Gateway nanopayments on Arc testnet with Leeway in front: an OWNER-RUN live check (docs/E2E-CIRCLE.md).
//
//   node scripts/e2e-arc-testnet.mjs            prints what it does and exits (nothing is read, signed or sent)
//   node scripts/e2e-arc-testnet.mjs --mock     the same flow offline: a local stand-in for Arc testnet and Circle's
//                                               Gateway API (test/circle-e2e/arc-mock.mjs), a throwaway key, no network
//   node scripts/e2e-arc-testnet.mjs --live     REAL testnet transactions on Arc testnet (chain 5042002) and REAL calls
//                                               to Circle's Gateway testnet API, with the owner's funded TEST wallet
//
// What the run does, in order (the same in both modes):
//   1. Refuses any chain but Arc testnet: the RPC must answer chain id 5042002 (Arc mainnet, 5042, and every other id are
//      refused before anything is signed), the RPC host must not be Arc mainnet's, and the Gateway API must be
//      https://gateway-api-testnet.circle.com (in --mock: the loopback stand-in).
//   2. Preflight reads: USDC on Arc (0x3600…0000) reports "USDC" version "2" with 6 decimals, the GatewayWallet pin
//      (0x0077777d…19B9) has code, Gateway's /v1/x402/supported names the same GatewayWallet for eip155:5042002 (and its
//      extra.minValiditySeconds, which the test seller passes on in its options, as Circle's SDK does), and the
//      wallet holds enough test USDC.
//   3. Deposit: when the wallet's Gateway available balance is below what the run pays, approve + deposit
//      E2E_ARC_DEPOSIT_USDC (default 0.05) into the GatewayWallet, then wait until Gateway counts it.
//   4. Leeway (the real MCP server, src/index.js, over stdio, LEEWAY_CIRCLE=preview) pays a test seller on this machine
//      through x402_pay under fixed limits; the seller settles every payment with Gateway's /v1/x402/verify and
//      /v1/x402/settle. Scenarios: three nanopayments that fit a $0.003 counterparty budget exactly, a fourth that the
//      budget sends to the owner (nothing signed), a $0.03 price above the $0.02 per-payment limit (owner approval,
//      nothing signed), a version "2" Gateway domain (refused, nothing signed). Spent from the Gateway balance: $0.003.
//   5. Evidence in E2E_ARC_OUT (default ./e2e-arc-<time>): evidence.json (the git commit of the checkout, tx hashes,
//      explorer links, every settle answer and transfer status, Leeway's answers, the checks), ledger-export.json and
//      .csv (leeway-mcp ledger export), verify-ledger.json, leeway-stderr.log. In --live mode no key is ever printed or written there; --mock writes its
//      throwaway key (generated for that offline run, never funded) to state/throwaway-agent-key.json. The default
//      folder is in .gitignore (it holds the run's ledger and state).
//
// Live mode, environment (TEST wallet only, never a wallet that holds real funds):
//   E2E_ARC_KEY_FILE   a JSON file { "privateKey": "0x…" } (the agent-key.json format) holding the funded Arc testnet key
//                      (or E2E_ARC_KEY=0x…, which leaves the key in the shell environment: prefer the file)
//   E2E_ARC_PAY_TO     the seller's receiving address: an address you control, not the wallet itself (Gateway refuses
//                      self_transfer)
//   optional: E2E_ARC_RPC (default https://rpc.testnet.arc.io; the script's own reads and deposit only: the Leeway server
//   reads Arc testnet through its built-in RPC, which has no LEEWAY_RPC_<CHAIN> override yet), E2E_ARC_DEPOSIT_USDC (default 0.05, at most 1),
//   E2E_ARC_WAIT_S (default 900: how long to wait for Gateway to count the deposit), E2E_ARC_OUT
// The limits, the prices and the chain are fixed here: the environment cannot raise them or point the run elsewhere.
// Exit code: 0 every check passed, 1 a check failed, 2 refused (wrong chain, bad settings) or usage.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPublicClient, http as viemHttp, encodeFunctionData, parseAbi, getAddress, isAddress } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(here, '..');
// the commit the run was made on, when the script runs from a git checkout (null otherwise): `git_commit` and whether the
// server folder had changes not committed (`git_dirty`), so the evidence names the code it tested (review 180d)
function gitCommit() {
  const git = (...a) => execFileSync('git', a, { cwd: SERVER_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
  try {
    const commit = git('rev-parse', 'HEAD');
    if (!/^[0-9a-f]{40}$/.test(commit)) return { git_commit: null, git_dirty: null };
    let dirty = null; try { dirty = git('status', '--porcelain', '--', '.').length > 0; } catch { /* unknown */ }
    return { git_commit: commit, git_dirty: dirty };
  } catch { return { git_commit: null, git_dirty: null }; }
}

export const ARC_TESTNET_ID = 5042002;
export const ARC_MAINNET_ID = 5042;
export const ARC_TESTNET_RPC = 'https://rpc.testnet.arc.io';
export const GATEWAY_API_TESTNET = 'https://gateway-api-testnet.circle.com';
export const EXPLORER = 'https://explorer.testnet.arc.io';
export const ARC_USDC = '0x3600000000000000000000000000000000000000';
export const GW_TESTNET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
// hosts this script never talks to: Arc mainnet and Circle's mainnet APIs
export const MAINNET_HOSTS = Object.freeze(['rpc.mainnet.arc.io', 'gateway-api.circle.com', 'api.circle.com']);
/** Fixed here, whatever the environment says: Leeway's limits for the run and the seller's prices (USDC base units). */
export const LIMITS = Object.freeze({ micro: '0.01', perTx: '0.02', daily: '1', hardCap: '1', counterparty: '0.003' });
// big is above the per-payment limit but inside the Gateway balance the run needs, so it reaches the owner (a price above
// the balance is refused before any decision)
export const PRICES = Object.freeze({ nano: 1000n, big: 30000n });
const NETWORK = `eip155:${ARC_TESTNET_ID}`;
const MAX_DEPOSIT_USDC = 1;

/**
 * Why this run must not go on, or null: the chain id the RPC answered, the RPC URL and the Gateway API base. Mock mode
 * accepts loopback URLs only; live mode the Arc testnet RPC (or another non-mainnet https RPC) and Gateway's testnet API.
 */
export function refusal({ chainId, rpc, gatewayApi, mock = false }) {
  return endpointRefusal({ rpc, gatewayApi, mock }) ?? chainRefusal(chainId);
}
/** Why the chain id the RPC answered is not Arc testnet, or null. */
export function chainRefusal(chainId) {
  if (Number(chainId) === ARC_MAINNET_ID) return `the RPC answered chain id ${ARC_MAINNET_ID} (Arc mainnet): this script runs on Arc testnet (${ARC_TESTNET_ID}) only and refuses mainnet`;
  if (Number(chainId) !== ARC_TESTNET_ID) return `the RPC answered chain id ${chainId}, not Arc testnet (${ARC_TESTNET_ID}): refused`;
  return null;
}
/** Why the RPC or the Gateway API URL may not be used, or null: checked before any request is made. */
export function endpointRefusal({ rpc, gatewayApi, mock = false }) {
  let r, g;
  try { r = new URL(rpc); g = new URL(gatewayApi); } catch { return 'E2E_ARC_RPC or the Gateway API is not a URL'; }
  const loop = (u) => u.protocol === 'http:' && u.hostname === '127.0.0.1';
  if (mock) return loop(r) && loop(g) ? null : '--mock talks to the loopback stand-in only';
  // a host name with a trailing dot (rpc.mainnet.arc.io.) names the same host: refused outright, and compared without it
  if (/\.$/.test(r.hostname) || /\.$/.test(g.hostname)) return `${r.hostname.endsWith('.') ? r.hostname : g.hostname} ends with a dot: refused`;
  if (MAINNET_HOSTS.includes(r.hostname.toLowerCase())) return `${r.hostname} is a mainnet host: refused`;
  if (r.protocol !== 'https:') return 'E2E_ARC_RPC must be an https URL';
  if (g.origin !== GATEWAY_API_TESTNET) return `the Gateway API must be ${GATEWAY_API_TESTNET} (testnet): refused`;
  return null;
}

/** The funded test key from E2E_ARC_KEY_FILE ({ privateKey }) or E2E_ARC_KEY. Throws a message without the key. */
export function readKey(env) {
  let pk = null;
  if (env.E2E_ARC_KEY_FILE) {
    try { pk = JSON.parse(fs.readFileSync(env.E2E_ARC_KEY_FILE, 'utf8')).privateKey; } catch { throw new Error('E2E_ARC_KEY_FILE must be a JSON file { "privateKey": "0x…" }'); }
  } else pk = env.E2E_ARC_KEY;
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(pk ?? ''))) throw new Error('set E2E_ARC_KEY_FILE (a JSON file { "privateKey": "0x…" }) or E2E_ARC_KEY to the funded Arc testnet key');
  return pk;
}

const ERC20 = parseAbi(['function name() view returns (string)', 'function version() view returns (string)', 'function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const GW = parseAbi(['function availableBalance(address token, address depositor) view returns (uint256)', 'function deposit(address token, uint256 value)']);
const usdc = (atomic) => `${(Number(atomic) / 1e6).toFixed(6).replace(/\.?0+$/, '') || '0'} USDC`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- the test seller (this machine only) ---------------- */
// A 402 with Gateway options on Arc testnet; a paid request is verified and settled with Gateway's API by the seller (as
// Circle's BatchFacilitatorClient does), never by Leeway. Every payment header it receives is kept for the evidence.
function startSeller({ payTo, gatewayApi, minValiditySeconds, log }) {
  const received = [];
  // maxTimeoutSeconds 604900 as Circle's SDK seller sets it ("7 days plus a small buffer"); Gateway's minimum passed on
  const option = (amount, extra = {}) => ({ scheme: 'exact', network: NETWORK, amount: String(amount), asset: ARC_USDC, payTo, maxTimeoutSeconds: 604900, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GW_TESTNET, ...(Number.isSafeInteger(minValiditySeconds) && { minValiditySeconds }), ...extra } });
  const offers = { '/paid/nano': () => option(PRICES.nano), '/paid/big': () => option(PRICES.big), '/paid/v2-domain': () => option(PRICES.nano, { version: '2' }) };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const make = offers[u.pathname];
    if (!make) { res.writeHead(404).end(); return; }
    const accepted = make();
    const resource = { url: `http://127.0.0.1:${server.address().port}${u.pathname}`, description: 'Leeway Arc testnet E2E resource', mimeType: 'application/json' };
    const sig = req.headers['payment-signature'];
    if (!sig) { res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource, accepts: [accepted] }) }).end('{}'); return; }
    const paymentPayload = unb64(sig);
    const entry = { path: u.pathname, at: new Date().toISOString(), authorization: paymentPayload?.payload?.authorization ?? null, verify: null, settle: null };
    received.push(entry);
    const post = async (p, body) => {
      const r = await fetch(`${gatewayApi}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { http_status: r.status, body: json ?? text.slice(0, 500) };
    };
    try {
      const body = { paymentPayload, paymentRequirements: paymentPayload?.accepted ?? accepted };
      entry.verify = await post('/v1/x402/verify', body);
      if (entry.verify.body?.isValid === true) entry.settle = await post('/v1/x402/settle', body);
    } catch (e) { entry.error = String(e?.message ?? e).slice(0, 200); }
    const ok = entry.settle?.body?.success === true;
    log(`seller: ${u.pathname} ${ok ? `settled, transfer ${entry.settle.body.transaction}` : `not settled (${entry.verify?.body?.invalidReason ?? entry.settle?.body?.errorReason ?? entry.error ?? 'unknown'})`}`);
    if (!ok) { res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource, accepts: [accepted], error: entry.verify?.body?.invalidReason ?? entry.settle?.body?.errorReason ?? 'settlement_failed' }) }).end('{}'); return; }
    const receipt = { success: true, transaction: entry.settle.body.transaction, network: NETWORK, payer: entry.settle.body.payer };
    res.writeHead(200, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(receipt) }).end(JSON.stringify({ data: 'paid content from the Leeway Arc E2E seller' }));
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, received, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) })));
}

/* ---------------- the run ---------------- */
export async function run({ mode, env = process.env, out: outArg = null, log = console.log }) {
  const mock = mode === 'mock';
  const checks = [];
  const check = (name, cond, detail = '') => { checks.push({ name, pass: Boolean(cond), ...(detail && { detail: String(detail).slice(0, 300) }) }); log(`  ${cond ? '✓' : '✕'} ${name}${detail && !cond ? `  · ${String(detail).slice(0, 300)}` : ''}`); return Boolean(cond); };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.resolve(outArg ?? env.E2E_ARC_OUT ?? (mock ? fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-arc-e2e-')) : path.join(process.cwd(), `e2e-arc-${stamp}`)));
  for (const d of ['', 'state', 'home', 'tmp']) fs.mkdirSync(path.join(out, d), { recursive: true });
  const evidence = { run: { mode, started_at: new Date().toISOString(), ...gitCommit(), chain: 'arc-testnet', chain_id: ARC_TESTNET_ID, limits: LIMITS, prices_atomic: { nano: String(PRICES.nano), big: String(PRICES.big) } }, preflight: {}, deposit: null, payments: [], checks };
  let gatewayMinValidity = null; // extra.minValiditySeconds from Gateway's /v1/x402/supported (preflight)
  const save = () => fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
  const cleanups = [];
  const done = async (code, why = null) => {
    if (why) { evidence.refused = why; log(`\n✕ ${why}`); }
    evidence.run.finished_at = new Date().toISOString();
    evidence.run.result = code === 0 ? 'passed' : code === 2 ? 'refused' : 'failed';
    save();
    for (const c of cleanups.reverse()) { try { await c(); } catch { /* closing */ } }
    log(`\nevidence: ${out}`);
    return { code, out, evidence };
  };

  // the network: the loopback stand-in (mock) or Arc testnet and Circle's Gateway testnet API (live)
  let rpc, gatewayApi, keyFile, pk, payTo, mockNet = null;
  if (mock) {
    const { startArcMock } = await import(pathToFileURL(path.join(SERVER_DIR, 'test', 'circle-e2e', 'arc-mock.mjs')).href);
    mockNet = await startArcMock({ chainId: Number(env.E2E_MOCK_CHAIN_ID || ARC_TESTNET_ID), observeAfterMs: 1500 });
    cleanups.push(() => mockNet.close());
    rpc = mockNet.url; gatewayApi = mockNet.url;
    pk = generatePrivateKey();
    keyFile = path.join(out, 'state', 'throwaway-agent-key.json'); // a throwaway key for this offline run only
    fs.writeFileSync(keyFile, JSON.stringify({ privateKey: pk }), { mode: 0o600 });
    payTo = privateKeyToAccount(generatePrivateKey()).address;
  } else {
    rpc = env.E2E_ARC_RPC || ARC_TESTNET_RPC; gatewayApi = GATEWAY_API_TESTNET;
    try { pk = readKey(env); } catch (e) { return done(2, e.message); }
    keyFile = env.E2E_ARC_KEY_FILE ? path.resolve(env.E2E_ARC_KEY_FILE) : null;
    if (!isAddress(String(env.E2E_ARC_PAY_TO ?? ''))) return done(2, 'set E2E_ARC_PAY_TO to the seller\'s receiving address (an address you control)');
    payTo = getAddress(env.E2E_ARC_PAY_TO);
  }
  const account = privateKeyToAccount(pk);
  if (payTo.toLowerCase() === account.address.toLowerCase()) return done(2, 'E2E_ARC_PAY_TO is the wallet itself: Gateway refuses self_transfer; use another address');
  const depositUsdc = Number(env.E2E_ARC_DEPOSIT_USDC || '0.05');
  if (!(depositUsdc > 0 && depositUsdc <= MAX_DEPOSIT_USDC)) return done(2, `E2E_ARC_DEPOSIT_USDC must be above 0 and at most ${MAX_DEPOSIT_USDC}`);
  const depositAtomic = BigInt(Math.round(depositUsdc * 1e6));
  const waitS = Math.min(3600, Math.max(30, Number(env.E2E_ARC_WAIT_S || (mock ? 30 : 900))));
  evidence.run.wallet = account.address; evidence.run.pay_to = payTo; evidence.run.rpc = mock ? 'loopback stand-in' : rpc; evidence.run.gateway_api = mock ? 'loopback stand-in' : gatewayApi;

  /* 1. chain id first, before anything else is read or signed */
  log(`Leeway x Circle Gateway on Arc testnet, ${mock ? 'OFFLINE (--mock: local stand-in, throwaway key)' : 'LIVE (--live: real testnet transactions)'}`);
  log('\n── 1. Chain');
  const pre = endpointRefusal({ rpc, gatewayApi, mock });
  if (pre) return done(2, pre);
  const pub = createPublicClient({ transport: viemHttp(rpc, { timeout: 30_000, retryCount: 1 }) });
  let chainId;
  try { chainId = await pub.getChainId(); } catch (e) { return done(2, `the RPC did not answer eth_chainId (${String(e?.shortMessage ?? e?.message ?? e).slice(0, 120)})`); }
  evidence.preflight.chain_id = chainId;
  const why = chainRefusal(chainId);
  if (why) return done(2, why);
  check(`the RPC is Arc testnet (chain id ${ARC_TESTNET_ID})`, true);

  /* 2. preflight */
  log('\n── 2. Preflight reads');
  const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
  const [name, version, decimals] = await Promise.all([read(ARC_USDC, ERC20, 'name'), read(ARC_USDC, ERC20, 'version'), read(ARC_USDC, ERC20, 'decimals')]);
  evidence.preflight.usdc = { address: ARC_USDC, name, version, decimals: Number(decimals) };
  if (!check('USDC on Arc reports "USDC" version "2" with 6 decimals (Leeway\'s pin)', name === 'USDC' && version === '2' && Number(decimals) === 6, `${name} ${version} ${decimals}`)) return done(1);
  const gwCode = await pub.getCode({ address: GW_TESTNET });
  if (!check(`the GatewayWallet pin ${GW_TESTNET} has code`, gwCode && gwCode !== '0x')) return done(1);
  try {
    const r = await fetch(`${gatewayApi}/v1/x402/supported`, { signal: AbortSignal.timeout(30_000) });
    const kinds = (await r.json())?.kinds ?? [];
    const kind = kinds.find((k) => k?.network === NETWORK && k?.extra?.name === 'GatewayWalletBatched');
    if (Number.isSafeInteger(kind?.extra?.minValiditySeconds)) gatewayMinValidity = kind.extra.minValiditySeconds;
    evidence.preflight.gateway_supported = kind ?? { note: `no GatewayWalletBatched kind for ${NETWORK} in /v1/x402/supported`, networks: kinds.map((k) => k?.network).slice(0, 40) };
    if (kind) {
      if (!check('Gateway /v1/x402/supported names the pinned GatewayWallet and version "1" for Arc testnet', String(kind.extra?.verifyingContract).toLowerCase() === GW_TESTNET.toLowerCase() && String(kind.extra?.version) === '1', JSON.stringify(kind.extra))) return done(1);
    } else log(`  ! /v1/x402/supported lists no GatewayWalletBatched kind for ${NETWORK} (recorded in the evidence); Leeway still checks the pin on chain`);
  } catch (e) { evidence.preflight.gateway_supported = { error: String(e?.message ?? e).slice(0, 200) }; log('  ! /v1/x402/supported could not be read (recorded in the evidence)'); }
  if (mock) mockNet.mint(account.address, 2_000_000n); // 2 test USDC on the stand-in only
  const walletUsdc = await read(ARC_USDC, ERC20, 'balanceOf', [account.address]);
  let available = await read(GW_TESTNET, GW, 'availableBalance', [ARC_USDC, account.address]);
  evidence.preflight.wallet_usdc_atomic = String(walletUsdc); evidence.preflight.gateway_available_atomic = String(available);
  log(`  wallet ${account.address}: ${usdc(walletUsdc)} in the wallet, ${usdc(available)} available in Gateway`);
  const needed = PRICES.nano * 3n + PRICES.big;

  /* 3. deposit */
  log('\n── 3. Gateway deposit');
  if (available >= needed) log(`  the Gateway balance already covers the run (${usdc(needed)}): no deposit`);
  else {
    if (!check(`the wallet holds the deposit (${usdc(depositAtomic)}) plus a gas margin`, walletUsdc >= depositAtomic + 20_000n, `${usdc(walletUsdc)}: fund it from the Arc testnet faucet`)) return done(1);
    const send = async (to, data, label) => {
      const nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
      const gas = ((await pub.estimateGas({ account: account.address, to, data })) * 13n) / 10n;
      const gasPrice = await pub.getGasPrice();
      const floor = 21_000_000_000n; // Arc's mempool refuses a maxFeePerGas below 20 gwei
      const maxFeePerGas = gasPrice * 2n > floor ? gasPrice * 2n : floor;
      const raw = await account.signTransaction({ chainId: ARC_TESTNET_ID, type: 'eip1559', to, data, nonce, gas, maxFeePerGas, maxPriorityFeePerGas: 1_000_000_000n, value: 0n });
      const hash = await pub.request({ method: 'eth_sendRawTransaction', params: [raw] });
      const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: mock ? 200 : 2000 });
      log(`  ${label}: ${hash} (${rc.status})`);
      return { tx: hash, status: rc.status, block: String(rc.blockNumber), explorer: `${EXPLORER}/tx/${hash}` };
    };
    evidence.deposit = { amount_atomic: String(depositAtomic) };
    evidence.deposit.approve = await send(ARC_USDC, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [GW_TESTNET, depositAtomic] }), 'approve GatewayWallet');
    save();
    if (!check('approve confirmed', evidence.deposit.approve.status === 'success')) return done(1);
    evidence.deposit.deposit = await send(GW_TESTNET, encodeFunctionData({ abi: GW, functionName: 'deposit', args: [ARC_USDC, depositAtomic] }), 'deposit into GatewayWallet');
    save();
    if (!check('deposit confirmed', evidence.deposit.deposit.status === 'success')) return done(1);
    const t0 = Date.now();
    while ((available = await read(GW_TESTNET, GW, 'availableBalance', [ARC_USDC, account.address])) < needed) {
      if (Date.now() - t0 > waitS * 1000) break;
      await sleep(mock ? 300 : 10_000);
    }
    evidence.deposit.available_after_atomic = String(available);
    evidence.deposit.counted_after_s = Math.round((Date.now() - t0) / 1000);
    if (!check(`Gateway counts the deposit (available ${usdc(available)})`, available >= needed, `still ${usdc(available)} after ${waitS} s: Circle counts a deposit once its block is final; run again later with the same settings (no new deposit is made when the balance covers the run)`)) return done(1);
  }

  /* 4. Leeway pays the seller under limits */
  log('\n── 4. Leeway x402_pay under limits');
  const seller = await startSeller({ payTo, gatewayApi, minValiditySeconds: gatewayMinValidity ?? undefined, log: (m) => log(`  ${m}`) });
  cleanups.push(() => seller.close());
  const childEnv = {
    PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '', NODE_OPTIONS: '',
    HOME: path.join(out, 'home'), USERPROFILE: path.join(out, 'home'), APPDATA: path.join(out, 'home'), LOCALAPPDATA: path.join(out, 'home'),
    TEMP: path.join(out, 'tmp'), TMP: path.join(out, 'tmp'), TMPDIR: path.join(out, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_CIRCLE: 'preview', LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_X402_INDEX: '',
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'arc-testnet', LEEWAY_ACCOUNT: 'eoa',
    ...(keyFile ? { LEEWAY_AGENT_KEY_FILE: keyFile } : { LEEWAY_AGENT_KEY: pk, LEEWAY_AGENT_KEY_FILE: path.join(out, 'state', 'no-agent-key.json') }),
    LEEWAY_LEDGER: path.join(out, 'state', 'ledger.json'), LEEWAY_APPROVALS: path.join(out, 'state', 'approvals.json'), LEEWAY_GRANTS: path.join(out, 'state', 'grants.json'),
    LEEWAY_SESSIONS: path.join(out, 'state', 'sessions.json'), LEEWAY_INTENTS: path.join(out, 'state', 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(out, 'state', 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_MICRO_ALLOWANCE_USD: LIMITS.micro, LEEWAY_PER_TX_LIMIT_USD: LIMITS.perTx, LEEWAY_DAILY_LIMIT_USD: LIMITS.daily, LEEWAY_HARD_CAP_USD: LIMITS.hardCap,
    LEEWAY_COUNTERPARTY_LIMITS: `127.0.0.1=${LIMITS.counterparty}`, LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '50', LEEWAY_MAX_MICRO_PER_HOUR: '50',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_POLICY_FILE: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
    ...(mock && { E2E_ARC_MOCK_RPC: rpc }),
  };
  const nodeArgs = mock ? ['--import', pathToFileURL(path.join(SERVER_DIR, 'test', 'circle-e2e', 'arc-preload.mjs')).href] : [];
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [...nodeArgs, path.join(SERVER_DIR, 'src', 'index.js')], env: childEnv, stderr: 'pipe', cwd: SERVER_DIR });
  const errLog = fs.createWriteStream(path.join(out, 'leeway-stderr.log'));
  transport.stderr?.on('data', (d) => errLog.write(d));
  const client = new Client({ name: 'leeway-arc-e2e', version: '1.0.0' });
  await client.connect(transport);
  cleanups.push(async () => { await client.close(); errLog.end(); });
  const call = async (name, a = {}) => {
    const r = await client.callTool({ name, arguments: a });
    const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
    try { return JSON.parse(text); } catch { return { _text: text.slice(0, 500), isError: r.isError }; }
  };
  const S = seller.url;
  const pay = async (scenario, p) => {
    const before = seller.received.length;
    const r = await call('x402_pay', { url: `${S}${p}` });
    const got = seller.received.slice(before);
    const row = { scenario, url_path: p, leeway: { status: r.status, rail: r.rail ?? null, amount_usd: r.amount_usd ?? null, approved_by: r.approved_by ?? null, authorization_valid_until: r.authorization_valid_until ?? null, approval_id: r.approval_id ?? null, reason: r.reason ?? r.reasons?.join('; ') ?? null, receipt: r.receipt ?? null }, sent_to_seller: got.length, settlement: got.map((x) => ({ nonce: x.authorization?.nonce ?? null, valid_before: x.authorization?.validBefore ?? null, verify: x.verify, settle: x.settle, error: x.error ?? null })) };
    evidence.payments.push(row);
    save();
    return { r, got, row };
  };
  const q = await call('x402_quote', { url: `${S}/paid/nano` });
  check('x402_quote: the Gateway option is payable and marked rail circle-gateway', (q.options ?? []).some((o) => o.rail === 'circle-gateway' && o.payable === true), JSON.stringify(q).slice(0, 300));
  const t0 = Math.floor(Date.now() / 1000);
  const minValidity = Math.max(7 * 86400, gatewayMinValidity ?? 0);
  const maxValidity = 8 * 86400; // Leeway's cap (circle.js GATEWAY_MAX_VALIDITY_S): a live run catches a regression of it too
  for (let i = 1; i <= 3; i++) {
    const { r, got } = await pay(`nanopayment ${i} of 3 ($0.001, within the micro-allowance and the $0.003 seller budget)`, '/paid/nano');
    const t1 = Math.floor(Date.now() / 1000); // after the payment returned: no later than the signing time + the validity
    const a = got[0]?.authorization;
    check(`nanopayment ${i}: paid on rail circle-gateway and settled by Gateway`, r.status === 'paid' && r.rail === 'circle-gateway' && got.length === 1 && got[0].settle?.body?.success === true, `${r.status}: ${r.reason ?? got[0]?.verify?.body?.invalidReason ?? got[0]?.settle?.body?.errorReason ?? ''}`);
    check(`nanopayment ${i}: the authorization is for exactly ${PRICES.nano} base units and valid at least ${Math.round((minValidity / 86400) * 10) / 10} days (Gateway's minimum${gatewayMinValidity == null ? ', 7 days when /v1/x402/supported names none' : ' from /v1/x402/supported'}) and at most 8 days (Leeway's cap)`, a?.value === String(PRICES.nano) && Number(a?.validBefore) - t0 >= minValidity && Number(a?.validBefore) - t1 <= maxValidity, `valid ${Number(a?.validBefore) - t0} s from before the payment, ${Number(a?.validBefore) - t1} s from after it`);
  }
  {
    const { r, got } = await pay('nanopayment 4 ($0.001 over the $0.003 seller budget)', '/paid/nano');
    check('nanopayment 4: the seller budget is spent exactly, so the owner is asked and nothing is signed', r.status === 'pending_approval' && got.length === 0, `${r.status}: ${r.reason ?? (r.reasons ?? []).join('; ')}`);
  }
  {
    const { r, got } = await pay('price above the per-payment limit ($0.03 > $0.02)', '/paid/big');
    check('a $0.03 Gateway option goes to the owner (per-payment limit), nothing signed', r.status === 'pending_approval' && got.length === 0, `${r.status}: ${r.reason ?? ''}`);
  }
  {
    const { r, got } = await pay('Gateway domain version "2" (EURC / cirBTC)', '/paid/v2-domain');
    check('a version "2" Gateway domain is refused, nothing signed', r.status === 'blocked' && /version "1"|version "2"/.test(r.reason ?? '') && got.length === 0, `${r.status}: ${r.reason ?? ''}`);
  }
  // Gateway's own record of each settled payment (status received, batched, confirmed or completed), read by nonce
  for (const p of evidence.payments) for (const s of p.settlement) {
    if (!s.nonce || s.settle?.body?.success !== true) continue;
    try {
      const r = await fetch(`${gatewayApi}/v1/x402/transfers?from=${account.address}&nonce=${s.nonce}`, { signal: AbortSignal.timeout(30_000) });
      s.transfer = (await r.json())?.transfers?.[0] ?? null;
    } catch (e) { s.transfer = { error: String(e?.message ?? e).slice(0, 200) }; }
  }
  const budget = await call('my_budget');
  evidence.leeway_budget = budget;
  const vl = await call('verify_ledger');
  fs.writeFileSync(path.join(out, 'verify-ledger.json'), JSON.stringify(vl, null, 2));
  check('verify_ledger: the hash chain holds', vl.ok === true || vl.valid === true || vl.status === 'ok', JSON.stringify(vl).slice(0, 200));

  /* 5. ledger export */
  log('\n── 5. Evidence');
  const cli = (...a) => execFileSync(process.execPath, [...nodeArgs, path.join(SERVER_DIR, 'src', 'index.js'), ...a], { env: childEnv, cwd: SERVER_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  for (const fmt of ['json', 'csv']) {
    try { cli('ledger', 'export', '--format', fmt, '--out', path.join(out, `ledger-export.${fmt}`), '--sign', 'none'); } catch (e) { log(`  ! ledger export ${fmt}: ${String(e?.stderr ?? e?.message ?? e).split('\n')[0].slice(0, 200)}`); }
  }
  // the export's rows (kind spend on arc-testnet) and the ledger's own memos (x402 gateway <merchant>) both show the three
  let exportSpends = -1, ledgerGateway = -1;
  try {
    const ex = JSON.parse(fs.readFileSync(path.join(out, 'ledger-export.json'), 'utf8'));
    exportSpends = (ex.rows ?? []).filter((x) => x.kind === 'spend' && x.chain === 'arc-testnet' && Number(x.usd_value) > 0).length;
  } catch { /* checked below */ }
  try {
    const lines = fs.readFileSync(path.join(out, 'state', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    ledgerGateway = lines.filter((e) => /^x402 gateway /.test(String(e.memo ?? '')) && Number(e.valueUsd) > 0).length;
    evidence.ledger_gateway_entries = lines.filter((e) => /^x402 gateway /.test(String(e.memo ?? ''))).map((e) => ({ seq: e.seq, at: e.at, usd: e.valueUsd, memo: e.memo, reservation: e.reservation ?? e.claim ?? null, hash: e.hash }));
  } catch { /* checked below */ }
  check('ledger export (JSON and CSV) written; it and the ledger hold exactly the three Gateway spends', fs.existsSync(path.join(out, 'ledger-export.json')) && fs.existsSync(path.join(out, 'ledger-export.csv')) && exportSpends === 3 && ledgerGateway === 3, `export ${exportSpends}, ledger ${ledgerGateway}`);
  const failedChecks = checks.filter((c) => !c.pass).length;
  log(`\n${checks.length - failedChecks} passed, ${failedChecks} failed`);
  return done(failedChecks ? 1 : 0);
}

const USAGE = `usage: node scripts/e2e-arc-testnet.mjs --mock | --live
  --mock   offline: local stand-in for Arc testnet and Circle's Gateway API, a throwaway key, nothing leaves this machine
  --live   REAL Arc testnet transactions and Circle Gateway testnet calls with your funded TEST wallet:
           E2E_ARC_KEY_FILE (or E2E_ARC_KEY) and E2E_ARC_PAY_TO are required; see docs/E2E-CIRCLE.md
Arc mainnet (chain id 5042) and every chain but Arc testnet (5042002) are refused.`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const mode = a.includes('--live') ? 'live' : a.includes('--mock') ? 'mock' : null;
  if (!mode || (a.includes('--live') && a.includes('--mock'))) { console.log(USAGE); process.exit(mode ? 2 : 0); }
  const r = await run({ mode }).catch((e) => { console.error(`\n✕ ${String(e?.stack ?? e).split('\n').slice(0, 3).join('\n')}`); return { code: 1 }; });
  process.exit(r.code);
}
