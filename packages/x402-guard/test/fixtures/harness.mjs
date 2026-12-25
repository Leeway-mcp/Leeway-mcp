// Shared setup for the 1.11 "Pay from code" hardening suites (hardening.test.mjs, concurrency.test.mjs), offline.
//
// setup() puts every Leeway state file in a scratch folder, unsets every LEEWAY_* of the caller, then loads Leeway's
// chain stub (server/test/fixtures/chain-stub.mjs: chain reads answered locally, every broadcast refused, every unknown
// host blocked), answers Robinhood Chain's RPC for USDG the way the contract answered read-only calls on 2026-12-21
// (as server/test/x402-usdg.js does), lets loopback through to the local merchants, and connects an in-process
// Leeway (the MCP server of this checkout over an in-memory transport). Nothing leaves this machine, nothing is
// broadcast, and the only key is generated here.
//
// startReplayMerchant() is a local x402 merchant that answers each unpaid request with whatever `offer` returns (so a
// test can replay a recorded 402, or answer the client and Leeway differently), and checks every payment like a
// facilitator's verify: the accepted option is one it offered, EIP-3009 signature under the option's own EIP-712
// domain (extra.name, extra.version, the chain id of the network, the asset), pay-to, amount, validity window and a
// single-use nonce. "Settled" means the nonce is marked used; nothing is broadcast.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { loadSdks, spySdk } from './sdk.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SERVER = path.join(HERE, '..', '..', '..', '..', 'server');
export const SERVER_ENTRY = path.join(SERVER, 'src', 'index.js');
export const PRELOAD = pathToFileURL(path.join(HERE, 'server-preload.mjs')).href;
const requireServer = createRequire(path.join(SERVER, 'package.json'));
const sdkPath = (p) => pathToFileURL(requireServer.resolve(p)).href;
const viem = await import(sdkPath('viem'));
const { generatePrivateKey, privateKeyToAccount } = await import(sdkPath('viem/accounts'));
const { verifyTypedData, getAddress, domainSeparator, encodeAbiParameters } = viem;

export const USDC_BASE_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const lc = (s) => String(s ?? '').toLowerCase();
export const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
export const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
/** A Base Sepolia USDC exact option (the synthetic fixtures). */
export const usdcOption = (amount, payTo, extra = {}) => ({ scheme: 'exact', network: 'eip155:84532', asset: USDC_BASE_SEPOLIA, amount: String(amount), payTo, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', ...extra } });
/** The identity of an option, as x402_authorize compares them (scheme, network, asset, amount, pay-to, upto facilitator). */
export const optionKey = (o) => JSON.stringify([o?.scheme, o?.network, lc(o?.asset), String(o?.amount ?? o?.maxAmountRequired ?? ''), lc(o?.payTo), lc(o?.extra?.facilitatorAddress ?? '')]);
/** A recorded 402 (test/fixtures/recorded/*.json). */
export const recorded = (name) => JSON.parse(fs.readFileSync(path.join(HERE, 'recorded', `${name}.json`), 'utf8'));

export async function setup({ name, env = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-${name}-`));
  const agentKey = generatePrivateKey();
  const AGENT = privateKeyToAccount(agentKey).address.toLowerCase();
  const stateEnv = (d) => ({
    LEEWAY_CONFIG: 'none', LEEWAY_X402_CLIENT: 'preview',
    // no owner key in this test: decide() and the CLI are the owner (the opt-out scripts/run-tests.mjs sets for every suite)
    LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(d, 'idem'),
    LEEWAY_OWNER_KEY_FILE: path.join(d, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_POLICY_FILE: '', LEEWAY_DECISION_SECRET_FILE: path.join(d, 'decision.key'), LEEWAY_VERIFIED_DIR: path.join(d, 'verified'), LEEWAY_SP_FILE: path.join(d, 'sp.json'),
    LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.05',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '',
    LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(d, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,robinhood', LEEWAY_ACCOUNT: 'eoa',
    LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_X402_INDEX: '', LEEWAY_SANCTIONS: 'off', LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_MPP: 'off',
    LEEWAY_PROXY_TOKEN: '', LEEWAY_PROXY_CLIENT_TOKENS: '', LEEWAY_APPROVERS: '', LEEWAY_APPROVERS_FILE: '', LEEWAY_QUORUM: '', LEEWAY_SIGNER: '', LEEWAY_PAID_MCP: '',
  });
  for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
  const allEnv = { ...stateEnv(dir), ...env };
  Object.assign(process.env, allEnv);

  // chain stub, then Robinhood Chain's USDG (read-only calls as the contract answered them), then loopback through
  const realFetch = globalThis.fetch;
  await import(pathToFileURL(path.join(SERVER, 'test', 'fixtures', 'chain-stub.mjs')).href);
  const stubFetch = globalThis.fetch;
  const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
  const rhRpc = ({ method, params = [] }) => {
    if (method === 'eth_chainId') return '0x1237';
    if (method === 'eth_blockNumber') return '0x1000';
    if (method === 'eth_getCode') return lc(params[0]) === lc(USDG) ? '0x6080604052' : '0x';
    if (method === 'eth_call') {
      const to = lc(params[0]?.to), sel = String(params[0]?.data ?? params[0]?.input ?? '').slice(0, 10);
      if (to === lc(USDG)) {
        if (sel === '0x06fdde03') return encodeAbiParameters([{ type: 'string' }], ['Global Dollar']);
        if (sel === '0x95d89b41') return encodeAbiParameters([{ type: 'string' }], ['USDG']);
        if (sel === '0x313ce567') return word(6);
        if (sel === '0x3644e515') return domainSeparator({ domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: USDG } });
      }
      throw { code: 3, message: 'execution reverted', data: '0x800ab12c' };
    }
    throw { code: -32601, message: `robinhood stub: ${method} not answered (nothing is sent from this test)` };
  };
  const href = (input) => (typeof input === 'string' ? input : input?.url ?? String(input));
  globalThis.fetch = async (input, init = {}) => {
    const u = href(input);
    if (/^http:\/\/(127\.0\.0\.1|localhost):/.test(u)) return realFetch(input, init);
    if (new URL(u).host === 'rpc.mainnet.chain.robinhood.com') {
      const body = JSON.parse(init.body);
      const one = (b) => { try { return { jsonrpc: '2.0', id: b.id, result: rhRpc(b) }; } catch (e) { return { jsonrpc: '2.0', id: b.id, error: { code: e.code ?? -32000, message: e.message ?? String(e), ...(e.data && { data: e.data }) } }; } };
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return stubFetch(input, init);
  };

  const srcUrl = (p) => pathToFileURL(path.join(SERVER, 'src', p)).href;
  const { Client } = await import(sdkPath('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(sdkPath('@modelcontextprotocol/sdk/inMemory.js'));
  const tools = await import(srcUrl('tools.js'));
  const approvals = await import(srcUrl('approvals.js'));
  const x402client = await import(srcUrl('x402client.js'));
  const adapters = await import(srcUrl('adapters/index.js'));
  const G = await import(pathToFileURL(path.join(HERE, '..', '..', 'src', 'index.js')).href);
  const { fetchSdk, axiosSdk, real: realSdk } = await loadSdks();

  async function inProcess() {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = tools.createServer();
    await server.connect(b);
    const c = new Client({ name: `${name}-test`, version: '1.0.0' });
    await c.connect(a);
    const calls = [];
    return { calls, callTool: (n, args = {}, opts = {}) => { calls.push({ name: n, args }); return c.callTool({ name: n, arguments: args }, undefined, { timeout: opts.timeoutMs ?? 120000 }); }, listTools: async () => (await c.listTools()).tools, close: () => c.close() };
  }

  let failed = 0, passed = 0;
  const check = (label, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${label}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; return Boolean(cond); };
  const readLines = (d = dir) => { try { return fs.readFileSync(path.join(d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const spends = (d = dir) => readLines(d).filter((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0 && !e.kind);
  const approvalsOf = (d = dir) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'approvals.json'), 'utf8')).items ?? []; } catch { return []; } };
  const text = (r) => JSON.parse(r.content[0].text);
  const { spy: spyX402, signed: sdkSigned } = spySdk();
  const done = () => {
    console.log(`\n${passed} passed, ${failed} failed`);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
    process.exit(failed ? 1 : 0);
  };
  return { dir, AGENT, agentKey, allEnv, stateEnv, realFetch, tools, approvals, x402client, adapters, G, fetchSdk, axiosSdk, realSdk, inProcess, check, readLines, spends, approvalsOf, text, spyX402, sdkSigned, done };
}

const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
const chainIdOf = (network) => Number(/^eip155:(\d+)$/.exec(String(network))?.[1] ?? NaN);

/**
 * A local x402 v2 merchant on `host` (127.0.0.1, or localhost: then it listens dual-stack where IPv6 is available).
 *   offer({ path, method, n, req }) -> a PaymentRequired object (x402 v2), or null for 200 free. `n` counts the unpaid
 *     requests to that path (0: the client's, 1: Leeway's own, ...).
 *   state.paid: 'ok' (default) | 'reject402' (answer every payment with a new 402) | 'fail500' (HTTP 500, nonce settled)
 * `log`: every request { method, path, paid, ok, reason, accepted }; `settlements`: { from, to, value, nonce, network, asset }.
 */
/** Add `host` (host:port) to LEEWAY_X402_POST_HOSTS of this process (the in-process Leeway reads it at call time). */
export function allowHost(host) {
  const list = String(process.env.LEEWAY_X402_POST_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  if (!list.includes(host)) process.env.LEEWAY_X402_POST_HOSTS = [...list, host].join(',');
}
export async function startReplayMerchant({ offer, host = '127.0.0.1', state = {}, listed = true }) {
  const used = new Set();
  const settlements = [];
  const log = [];
  const offered = new Map(); // path -> Set of optionKey offered so far (a payment for any of them is accepted)
  const counts = new Map();
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    const hdr = req.headers['payment-signature'];
    if (!hdr) {
      const n = counts.get(p) ?? 0;
      counts.set(p, n + 1);
      const pr = await offer({ path: p, query: url.search, method: req.method, n, req });
      log.push({ method: req.method, path: p, paid: false, n });
      if (!pr) return send(200, { free: true });
      const set = offered.get(p) ?? new Set();
      for (const o of pr.accepts ?? []) set.add(optionKey(o));
      offered.set(p, set);
      return send(402, { error: pr.error ?? 'payment required' }, { 'PAYMENT-REQUIRED': b64(pr) });
    }
    const payment = unb64(hdr);
    const acc = payment?.accepted ?? {};
    const entry = { method: req.method, path: p, paid: true, accepted: acc };
    log.push(entry);
    const no = (reason) => { entry.ok = false; entry.reason = reason; return send(402, { error: reason }, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, error: reason, accepts: [] }) }); };
    if (state.paid === 'reject402') return no('payment rejected (test)');
    if (!offered.get(p)?.has(optionKey(acc))) return no('not_an_offered_option');
    const a = payment?.payload?.authorization, sig = payment?.payload?.signature;
    if (!a || !sig) return no('invalid_payload');
    if (lc(a.to) !== lc(acc.payTo)) return no('wrong_pay_to');
    if (String(a.value) !== String(acc.amount)) return no('wrong_amount');
    const now = Math.floor(Date.now() / 1000);
    if (!(Number(a.validAfter) <= now && now < Number(a.validBefore))) return no('expired_or_not_yet_valid');
    if (used.has(lc(a.nonce))) return no('nonce_already_used');
    const domain = { name: acc.extra?.name, version: acc.extra?.version, chainId: chainIdOf(acc.network), verifyingContract: getAddress(acc.asset) };
    let good = false;
    try { good = await verifyTypedData({ address: getAddress(a.from), domain, types: TYPES, primaryType: 'TransferWithAuthorization', message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce }, signature: sig }); } catch { good = false; }
    if (!good) return no('invalid_signature');
    used.add(lc(a.nonce));
    const tx = '0x' + createHash('sha256').update(lc(a.nonce)).digest('hex');
    settlements.push({ from: lc(a.from), to: lc(a.to), value: String(a.value), nonce: lc(a.nonce), network: acc.network, asset: lc(acc.asset), domain: domain.name, tx });
    entry.ok = true;
    if (state.paid === 'fail500') return send(500, { error: 'internal error after settling (test)' });
    return send(200, { ok: true, path: p, method: req.method }, { 'PAYMENT-RESPONSE': b64({ success: true, transaction: tx, network: acc.network, payer: a.from }) });
  });
  // localhost may resolve to ::1 first (Linux CI): listen dual-stack there, else (no IPv6) on 127.0.0.1
  const listen = (opts) => new Promise((ok, no) => { const err = (e) => { srv.off('listening', yes); no(e); }; const yes = () => { srv.off('error', err); ok(); }; srv.once('error', err); srv.once('listening', yes); srv.listen(opts); });
  if (host === 'localhost') await listen({ port: 0, host: '::', ipv6Only: false }).catch(() => listen({ port: 0, host: '127.0.0.1' }));
  else await listen({ port: 0, host: '127.0.0.1' });
  const port = srv.address().port;
  // every payment from code goes only to a host the owner listed (red team 1.11 RT-1): listed by default in this process
  if (listed) allowHost(`${host}:${port}`);
  return { url: `http://${host}:${port}`, port, host: `${host}:${port}`, state, log, settlements, close: () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(() => ok()); }) };
}
