#!/usr/bin/env node
// Offline demo: an AgentKit-style bot (wallet-provider.mjs, viem only) whose RPC URL is the Leeway Firewall.
//
//   node examples/agentkit-style-guard/run.mjs [--json]
//
// What runs, all on this machine:
//   - mock-chain.mjs, a fake Base Sepolia node, as the firewall's upstream;
//   - the real Leeway Firewall (`leeway-mcp proxy` from ../../server), in multi-agent mode: the bot authenticates with
//     its own agent token (a Bearer header on the send, HTTP Basic in the reads' URL). Its simulation, prices and reputation reads are answered by the repository's
//     offline chain stub (server/test/fixtures/chain-stub.mjs, the one the firewall tests use), so nothing leaves the
//     machine;
//   - the bot: a viem local account (a key generated for this run), signing in this process.
//
// It shows: a capped transfer passes; an over-limit transfer is held for the owner and goes through once the owner
// approves it (firewallTransport re-sends the approved bytes; over plain http() the re-signed retry is held again,
// because the node's fees move); an approve() to a spender that is not on the owner's list is refused;
// `leeway-mcp stop` freezes everything. State lives in a throwaway folder under the OS temp directory, removed at the end. No real funds.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startMockChain } from './mock-chain.mjs';
import { RpcWalletProvider } from './wallet-provider.mjs';
// in your app: import { firewallTransport } from 'leeway-mcp/adapters/firewall';
import { firewallTransport } from '../../server/src/adapters/firewall.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(HERE, '..', '..', 'server');
const SERVER = path.join(SERVER_DIR, 'src', 'index.js');
const STUB = pathToFileURL(path.join(SERVER_DIR, 'test', 'fixtures', 'chain-stub.mjs')).href;
const require = createRequire(path.join(SERVER_DIR, 'package.json'));
const { createWalletClient, http, parseEther } = require('viem');
const { generatePrivateKey, privateKeyToAccount, toAccount } = require('viem/accounts');
const { baseSepolia } = require('viem/chains');

const JSON_OUT = process.argv.includes('--json');
let quietRun = false;
const say = (...a) => { if (!JSON_OUT && !quietRun) console.log(...a); };

// Base Sepolia test USDC, a router the owner trusts, and a spender nobody listed (addresses the offline stub knows)
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const KNOWN_ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';
const UNKNOWN_SPENDER = '0x4444444444444444444444444444444444444444';
const PAYEE = '0x1234567890123456789012345678901234567890';
const ETH_USD = 3000; // the offline stub's price
const usdToEth = (usd) => parseEther((usd / ETH_USD).toFixed(18));

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

/** The environment of every Leeway process in this demo: no LEEWAY_* from the caller, all state in `dir`. */
function demoEnv(dir, agentToken) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_') && !k.startsWith('STUB_')));
  const now = new Date().toISOString();
  const policy = path.join(dir, 'policy.json');
  fs.writeFileSync(policy, JSON.stringify({
    version: 2,
    description: 'AgentKit-style bot: token approvals only on listed tokens, to the router the owner chose',
    rules: [{
      name: 'approve-known-spenders-only',
      description: 'approve() is refused unless the token and the spender are both listed',
      // the parties of an approve() are the token contract and the spender: "not_in" matches when ANY of them is
      // unlisted, so list the tokens the bot may approve next to the router (docs/POLICY.md, "in and not_in")
      when: { method: 'approve(address,uint256)', counterparty: { not_in: [KNOWN_ROUTER, USDC] } },
      effect: 'deny',
    }],
  }, null, 2));
  return {
    ...env,
    HOME: dir, USERPROFILE: dir, // nothing reads or writes the user's own ~/.leeway-mcp
    LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off',
    LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_POLICY_FILE: policy,
    // one registered agent; the firewall authenticates it by the SHA-256 of its token
    LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'trader', name: 'AgentKit-style bot', tokenHash: crypto.createHash('sha256').update(agentToken).digest('hex'), createdAt: now, updatedAt: now }] }),
    // throwaway demo without an owner key: the unsigned registry and a passphrase-free `approve` (never for real funds)
    LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  };
}

function startFirewall(env, upstream, port) {
  return new Promise((ok, no) => {
    const child = spawn(process.execPath, ['--import', STUB, SERVER, 'proxy', '--upstream', upstream, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const t = setTimeout(() => { child.kill(); no(new Error(`the firewall did not start: ${err}`)); }, 30_000);
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok({ child, banner: err.split('\n')[0] }); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`the firewall exited ${code}: ${err}`)); });
  });
}
const cli = (env, args) => new Promise((ok) => {
  const c = spawn(process.execPath, [SERVER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  c.stderr.setEncoding('utf8').on('data', (d) => { out += d; });
  c.on('close', (status) => ok({ status, out }));
});

/** What the bot learns from a send: the firewall's JSON-RPC error, walked out of viem's error chain. */
async function attempt(fn) {
  try {
    return { outcome: 'sent', hash: await fn() };
  } catch (e) {
    const rpc = e?.walk?.((x) => typeof x?.code === 'number' && x.code <= -32000 && x.code >= -32099) ?? null;
    const code = rpc?.code ?? null;
    const data = rpc?.data ?? null;
    const outcome = code === -32040 ? 'held' : code === -32041 ? 'refused' : code === -32042 ? 'method_refused' : 'error';
    return { outcome, code, approval_id: data?.approval_id ?? null, reason: data?.reason ?? rpc?.details ?? e?.shortMessage ?? String(e) };
  }
}

/**
 * Run the demo. `onReady({ firewall, agentToken, chain, env })` runs once the firewall listens, before the steps;
 * `beforeCleanup({ dir, env, chain })` after them, while the state folder still exists (the test uses both).
 * `quiet` prints nothing.
 */
export async function runDemo({ onReady, beforeCleanup, quiet = false } = {}) {
  quietRun = quiet;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-agentkit-style-'));
  const agentToken = `lwa_${crypto.randomBytes(32).toString('base64url')}`; // the shape `leeway-mcp agents add` prints
  const env = demoEnv(dir, agentToken);
  const chain = await startMockChain();
  const port = await freePort();
  let fw;
  const steps = [];
  try {
    fw = await startFirewall(env, chain.url, port);
    say(`Leeway Firewall: ${fw.banner.replace(/^\[leeway-firewall\]\s*/, '')}`);

    // ---- the one config change: both URLs AgentKit uses point at the firewall, each with the agent token ----
    // The send: firewallTransport (checks that the URL is a Leeway Firewall, sends the token as a Bearer header, never
    // retries by itself, and re-sends the exact bytes the owner approved). The reads, fees and receipts: AgentKit's
    // rpcUrl takes a URL only, so the token rides as HTTP Basic credentials (http://agent:<token>@host:port), which
    // viem turns into an Authorization header; a token in the path would be printed in viem's error text.
    const FIREWALL = `http://127.0.0.1:${port}`;
    const READS_URL = `http://agent:${agentToken}@127.0.0.1:${port}`;
    await onReady?.({ firewall: FIREWALL, agentToken, chain, env });
    const send = () => firewallTransport({ url: FIREWALL, token: agentToken });
    const walletClient = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: baseSepolia, transport: send() });
    const wallet = new RpcWalletProvider(walletClient, { rpcUrl: READS_URL });
    say(`bot wallet ${wallet.getAddress()} on Base Sepolia, RPC = the firewall (agent "trader"); limits $5 per tx, $50 a day\n`);

    const step = async (name, fn) => {
      const before = chain.sent.length;
      const r = await attempt(fn);
      const s = { step: name, ...r, reached_chain: chain.sent.length > before };
      steps.push(s);
      say(`${name}\n  -> ${s.outcome}${s.code ? ` (${s.code})` : ''}${s.approval_id ? `, approval ${s.approval_id}` : ''}${s.hash ? ` ${s.hash}` : ''}${s.reason && s.outcome !== 'sent' ? `\n     ${s.reason}` : ''}\n     reached the chain: ${s.reached_chain ? 'yes' : 'no'}`);
      return s;
    };

    // 1. under the per-transaction limit: simulated, checked, forwarded
    await step('1. nativeTransfer $2 of ETH (under the $5 per-tx limit)', () => wallet.nativeTransfer(PAYEE, usdToEth(2)));

    // 1b. a hosted signer that only signs (the shape of viem's toAccount(cdpServerAccount), or cdp.evm.signTransaction):
    // the key is elsewhere, viem gets the signed bytes back and broadcasts them over the WalletClient's transport, so
    // the firewall sees and checks the transaction. Here the "hosted signer" is a key held by another object.
    const hosted = privateKeyToAccount(generatePrivateKey());
    const remoteSigner = toAccount({
      address: hosted.address,
      signTransaction: (tx) => hosted.signTransaction(tx), // a real one calls the signing service's API
      signMessage: () => { throw new Error('demo signer: messages are not signed'); },
      signTypedData: () => { throw new Error('demo signer: typed data is not signed'); },
    });
    const hostedWallet = new RpcWalletProvider(createWalletClient({ account: remoteSigner, chain: baseSepolia, transport: send() }), { rpcUrl: READS_URL });
    await step('1b. nativeTransfer $3 of ETH from a sign-only hosted signer (toAccount)', () => hostedWallet.nativeTransfer(PAYEE, usdToEth(3)));

    // 2. over the per-transaction limit: parked for the owner, nothing forwarded
    const held = await step('2. nativeTransfer $9 of ETH (over the $5 per-tx limit)', () => wallet.nativeTransfer(PAYEE, usdToEth(9)));
    if (held.approval_id) {
      const list = await cli(env, ['approvals']);
      const card = list.out.split('\n').filter((l) => l.includes(held.approval_id) || /^\s{2,}\S/.test(l)).slice(0, 6).join('\n');
      say(`   the owner's pending list (the same request text the Telegram card shows):\n${card.replace(/^/gm, '     ')}`);
      const ok = await cli(env, ['approve', held.approval_id]);
      say(`   owner: leeway-mcp approve ${held.approval_id} -> ${ok.status === 0 ? 'approved' : `failed: ${ok.out.trim()}`}`);
      // the bot simply retries. The node's fees moved, so viem signs different bytes; firewallTransport sees the same
      // transfer (chain, sender, recipient, value, calldata) and sends the bytes the owner approved instead
      await step('2b. the bot retries the same $9 transfer after the owner approved it (firewallTransport)', () => wallet.nativeTransfer(PAYEE, usdToEth(9)));
    }

    // 2c. the same flow over plain http(): the approval is bound to the exact signed bytes, the retry is re-signed with
    // the new fees, so it is a new transaction and is held again (on a live chain fees move with every block)
    const plain = new RpcWalletProvider(createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: baseSepolia, transport: http(FIREWALL, { retryCount: 0, fetchOptions: { headers: { Authorization: `Bearer ${agentToken}` } } }) }), { rpcUrl: READS_URL });
    const held2 = await step('2c. plain http(): nativeTransfer $8 of ETH (over the limit)', () => plain.nativeTransfer(PAYEE, usdToEth(8)));
    if (held2.approval_id) {
      const ok = await cli(env, ['approve', held2.approval_id]);
      say(`   owner: leeway-mcp approve ${held2.approval_id} -> ${ok.status === 0 ? 'approved' : `failed: ${ok.out.trim()}`}`);
      await step('2d. plain http(): the bot retries the $8 transfer after the approval (re-signed, new fees)', () => plain.nativeTransfer(PAYEE, usdToEth(8)));
    }

    // 3. approve() to a spender that is not on the owner's list: refused by the policy file rule
    await step(`3. approve(${UNKNOWN_SPENDER}, 1000 USDC) (spender not on the list)`, () => wallet.approve(USDC, UNKNOWN_SPENDER, 1_000_000_000n));
    // the listed router is not refused, but an allowance still never goes out without the owner
    await step(`3b. approve(${KNOWN_ROUTER}, 1000 USDC) (the listed router)`, () => wallet.approve(USDC, KNOWN_ROUTER, 1_000_000_000n));

    // 4. the stop switch: one command, then even a $1 transfer is refused
    const stop = await cli(env, ['stop', '--reason', 'demo: bot misbehaving']);
    say(`\n$ leeway-mcp stop --reason "demo: bot misbehaving"  -> exit ${stop.status}`);
    await step('4. nativeTransfer $1 of ETH after the stop', () => wallet.nativeTransfer(PAYEE, usdToEth(1)));

    const result = { firewall: fw.banner, chain_received: chain.sent.map((s) => ({ hash: s.hash, to: s.to, value_wei: String(s.value) })), steps };
    await beforeCleanup?.({ dir, env, chain });
    say(`\nThe chain received ${chain.sent.length} transaction(s); the ledger is in ${dir} (removed now).`);
    return result;
  } finally {
    fw?.child.kill();
    await chain.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await runDemo();
  if (JSON_OUT) console.log(JSON.stringify(r, null, 2));
}
