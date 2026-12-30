#!/usr/bin/env node
// The sidecar, offline, from a Leeway checkout (docs/SIDECAR.md): no Docker, no network, no funds.
//
//   node examples/trading-bot-sidecar/demo-offline.mjs            the whole story, then a verdict
//   node examples/trading-bot-sidecar/demo-offline.mjs --keep     keep the temp folders (ledger, approvals, key)
//   node examples/trading-bot-sidecar/demo-offline.mjs --anvil <url>   sign onto a real local chain (anvil --chain-id 84532)
//
// It starts what deploy/sidecar runs in containers, as local processes, each with its own folder:
//   signer    `leeway-mcp signer-rpc` with a fresh agent key (its folder is the key volume)
//   firewall  `leeway-mcp proxy` in front of the signer (its folder is the state volume: ledger, approvals, stop)
//   chain     mock-chain.mjs (or anvil): the signer's upstream, which records what is broadcast
//   bot       bot.mjs in this process, with the firewall URL and its client token, and no key
// The firewall simulates and prices through the repository's offline chain stub (server/test/fixtures/chain-stub.mjs).
// The owner's tap in Telegram is played by `leeway-mcp approve` (a testnet demo without an owner key), and the stop by
// `leeway-mcp stop`. What this cannot show: the network lock. Here every process can reach every port on loopback; in
// deploy/sidecar the bot shares an internal network with the firewall only (`leeway-mcp doctor --sidecar` checks it).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startMockChain } from './mock-chain.mjs';
import { runBot, connect, trade } from './bot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '../../server/src/index.js');
const STUB = pathToFileURL(path.resolve(HERE, '../../server/test/fixtures/chain-stub.mjs')).href;

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const token = () => crypto.randomBytes(24).toString('hex');

/** A clean environment for one Leeway process: no LEEWAY_* from the caller, its own home folder. */
function leewayEnv(home, extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_')));
  return { ...env, HOME: home, USERPROFILE: home, LEEWAY_CONFIG: 'none', ...extra };
}
function run(args, env, { preload = false } = {}) {
  return new Promise((ok) => {
    const c = spawn(process.execPath, [...(preload ? ['--import', STUB] : []), SERVER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    c.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    c.on('close', (status) => ok({ status, out, err }));
  });
}
function serve(args, env, { preload = false, ready, name }) {
  return new Promise((ok, no) => {
    const c = spawn(process.execPath, [...(preload ? ['--import', STUB] : []), SERVER, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const t = setTimeout(() => { c.kill(); no(new Error(`${name} did not start: ${err}`)); }, 60_000);
    c.stderr.setEncoding('utf8').on('data', (d) => { err += d; if (ready.test(err)) { clearTimeout(t); ok({ child: c, log: () => err }); } });
    c.on('exit', (code) => { clearTimeout(t); no(new Error(`${name} exited ${code}: ${err}`)); });
  });
}

export async function demo({ keep = false, anvil = null, log = console.log } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sidecar-demo-'));
  const keyDir = path.join(root, 'key-volume'), stateDir = path.join(root, 'state-volume');
  fs.mkdirSync(keyDir); fs.mkdirSync(stateDir);
  const children = [];
  const chain = anvil ? null : await startMockChain();
  const chainUrl = anvil ?? chain.url;
  const checks = [];
  const check = (name, cond, extra = '') => { checks.push([name, Boolean(cond)]); log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); };
  try {
    // ---- signer: the key holder (the key volume)
    const signerToken = token(), signerPort = await freePort();
    const signerEnv = leewayEnv(keyDir, { LEEWAY_AGENT_KEY_FILE: path.join(keyDir, 'agent-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_SIGNER_RPC_UPSTREAM: chainUrl, LEEWAY_SIGNER_RPC_TOKEN: signerToken, LEEWAY_SIGNER_RPC_PORT: String(signerPort), LEEWAY_SIGNER_RPC_CHAIN: 'base-sepolia' });
    const iw = await run(['init-wallet'], signerEnv);
    const address = /address\s+(0x[0-9a-fA-F]{40})/.exec(iw.out)?.[1];
    log(`signer: a new agent key in ${keyDir} (address ${address}); only the signer reads this folder`);
    const signer = await serve(['signer-rpc'], signerEnv, { ready: /listening on/, name: 'signer' });
    children.push(signer.child);

    // ---- firewall: the policy in front of the signer (the state volume)
    const botToken = token(), fwPort = await freePort();
    const fwEnv = leewayEnv(stateDir, {
      LEEWAY_AGENT_KEY_FILE: path.join(stateDir, 'no-key-here.json'),
      LEEWAY_PROXY_UPSTREAM: `http://127.0.0.1:${signerPort}/${signerToken}`, LEEWAY_PROXY_CHAIN: 'base-sepolia', LEEWAY_PROXY_PORT: String(fwPort), LEEWAY_PROXY_CLIENT_TOKENS: `bot=${botToken}`,
      LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
      // trades under the limits go through without a tap; over the per-transaction limit (or the daily one) they wait for it
      LEEWAY_REQUIRE_APPROVAL: 'false',
      LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_EXECUTION_CHAINS: 'base-sepolia',
      // who the bot may pay, as in deploy/sidecar/firewall.env.example: its counterparty, and nobody new without a tap
      LEEWAY_ALLOWLIST: '0x7e57000000000000000000000000000000000001', LEEWAY_NEW_RECIPIENT: 'approve',
      // a testnet demo with no owner key: `leeway-mcp approve` plays the owner's tap (refused on a mainnet)
      LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    });
    const fw = await serve(['proxy'], fwEnv, { preload: true, ready: /listening on/, name: 'firewall' });
    children.push(fw.child);
    log(`firewall: http://127.0.0.1:${fwPort} · per-transaction limit $5, daily $20 · forwards to the signer`);
    check('the firewall holds no key: its folder has no agent key', !fs.readdirSync(stateDir).some((f) => /agent-key/.test(f)));

    // ---- bot: the firewall URL and its token, nothing else
    const botEnv = { FIREWALL_RPC_URL: `http://127.0.0.1:${fwPort}`, FIREWALL_RPC_TOKEN: botToken, BOT_LARGE_ETH: '0.005', BOT_POLL_S: '1', BOT_INTERVAL_S: '0.2', BOT_APPROVAL_WAIT_S: '60' };
    check('the bot\'s environment holds no key', !Object.entries(botEnv).some(([k, v]) => /KEY/i.test(k) || /^(0x)?[0-9a-f]{64}$/i.test(v)));
    // a bot taken over pays its new owner in small trades, under every limit and within the micro-allowance: held for the
    // owner (LEEWAY_NEW_RECIPIENT=approve), as the address is not one the owner listed or approved (above the
    // micro-allowance the allowlist refuses it outright). The demo never approves it
    const hijack = await trade(await connect({ url: botEnv.FIREWALL_RPC_URL, token: botEnv.FIREWALL_RPC_TOKEN }), { to: '0x00000000000000000000000000000000000bad01', eth: '0.0001' });
    log(`0. a small trade to an address nobody listed: ${hijack.status === 'refused' ? 'REFUSED' : hijack.status === 'parked' ? 'HELD for the owner (never approved here)' : hijack.status.toUpperCase()}: ${hijack.reason ?? ''}`);
    check('0. a small trade to an address the owner never listed was not sent', hijack.status === 'refused' || hijack.status === 'parked', hijack.status);
    let approved = null, stopped = false;
    const results = await runBot({
      env: botEnv, log: (l) => log(`  [bot] ${l}`), maxRounds: 3,
      onParked: async (r) => {
        log(`  [owner] Telegram shows the held trade; the demo taps Approve: leeway-mcp approve ${r.approvalId}`);
        approved = await run(['approve', r.approvalId], fwEnv);
        log(`  [owner] ${approved.out.trim() || approved.err.trim()}`);
      },
      beforeRound: async (i) => {
        if (i !== 1) return;
        const s = await run(['stop', '--reason', 'offline demo: the owner pressed stop'], fwEnv);
        stopped = s.status === 0;
        log(`  [owner] leeway-mcp stop: ${(s.out.trim().split('\n')[0] || s.err.trim().split('\n')[0])}`);
      },
    });
    const sent = chain ? chain.sent : null;
    check('1. the capped trade went through', results.capped?.status === 'sent', results.capped?.hash ?? results.capped?.reason);
    check('2. the over-limit trade was held, then sent once the owner approved', approved?.status === 0 && results.over?.status === 'sent', results.over?.hash ?? results.over?.reason);
    check('3. after the stop the next trade was refused', stopped && results.after?.some((r) => r.status === 'refused' && /stopped/i.test(r.reason ?? '')), results.after?.map((r) => r.status).join(', '));
    if (sent) {
      check('the chain received exactly the 3 allowed transactions, all signed by the signer\'s key', sent.length === 3 && sent.every((t) => t.from.toLowerCase() === String(address).toLowerCase()), `${sent.length} broadcast`);
      const ledger = fs.readFileSync(path.join(stateDir, '.leeway-mcp', 'ledger.jsonl'), 'utf8');
      check('every broadcast is in the firewall\'s ledger', sent.every((t) => ledger.includes(t.hash)));
    }
  } finally {
    for (const c of children) c.kill();
    if (chain) await chain.close();
    if (keep) log(`kept: ${root}`); else fs.rmSync(root, { recursive: true, force: true });
  }
  const failed = checks.filter(([, ok]) => !ok).length;
  log(failed ? `\n${failed} check(s) failed` : '\nall checks passed: capped trade through, over-limit trade held for the owner, stop refused the next one');
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = process.argv.slice(2);
  const i = a.indexOf('--anvil');
  demo({ keep: a.includes('--keep'), anvil: i >= 0 ? a[i + 1] : null }).then((code) => { process.exitCode = code; }, (e) => { console.error(`demo: ${e.stack ?? e.message}`); process.exitCode = 1; });
}
