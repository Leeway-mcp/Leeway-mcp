// `npm test`: the demo end to end with no network (agent.ts --offline), plus the guards around it. Checks:
//   - three small payments covered by the budget session, the report parked (above the session's per-payment cap),
//     approved by the owner from "another terminal" (owner.ts, as printed), then paid; `ledger verify` OK
//   - LEEWAY_* variables in the environment (a mainnet chain, a higher cap, an RPC override, another config file) change
//     nothing: the Leeway processes get only what leeway.ts builds
//   - the throwaway key stays in the state folder: never printed, never in a project file, never in another state file
//   - the merchant stub listens on 127.0.0.1 only and answers only its own host and port
//   - testnet only: a mainnet CHAIN is refused unless ALLOW_MAINNET is exactly true; a payment request on a mainnet is
//     refused by Leeway itself; the agent's tools cannot start a session or change a setting
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMerchant } from '../merchant.ts';
import { assertChain, startLeeway, prepareState, TESTNETS } from '../leeway.ts';

const PROJECT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const check = (name: string, cond: unknown, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-agent-test-'));
const node = (file: string) => [process.execPath, '--disable-warning=ExperimentalWarning', file];

/* ---------- 1. the demo, offline, with the owner approving from another process ---------- */
const state = path.join(scratch, 'state');
const hostile = { LEEWAY_EXECUTION_CHAINS: 'base,ethereum', LEEWAY_HARD_CAP_USD: '999', LEEWAY_PER_TX_LIMIT_USD: '999', LEEWAY_MICRO_ALLOWANCE_USD: '50', LEEWAY_RPC_BASE_SEPOLIA: 'http://203.0.113.1:8545', LEEWAY_CONFIG: path.join(scratch, 'nope.env'), leeway_require_approval: 'false', ALLOW_MAINNET: 'true', CHAIN: 'base' };
const [cmd, ...args] = node('agent.ts');
const child = spawn(cmd, [...args, '--offline', '--no-prompt'], { cwd: PROJECT, env: { ...process.env, ...hostile, LEEWAY_DEMO_STATE: state }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let out = '';
let ownerOut = '';
let approved = false;
const onData = (b: Buffer) => {
  out += b.toString();
  const m = /node owner\.ts approve ([0-9A-F]{16}) --state "(.+)"/.exec(out);
  if (m && !approved) {
    approved = true;
    const [c, ...a] = node('owner.ts');
    const r = spawnSync(c, [...a, 'approve', m[1], '--state', m[2]], { cwd: PROJECT, encoding: 'utf8', env: process.env, windowsHide: true });
    ownerOut = `${r.stdout}${r.stderr}`;
  }
};
child.stdout.on('data', onData);
child.stderr.on('data', onData);
const code = await new Promise<number | null>((ok) => { const t = setTimeout(() => { child.kill(); ok(null); }, 180_000); child.on('exit', (c) => { clearTimeout(t); ok(c); }); });
check('the demo ran to the end (exit 0)', code === 0, `exit ${code}\n${out}`);
check('the session started', /S[0-9A-F]{16} started: x402 payments to 127\.0\.0\.1:\d+, up to \$0\.5 in total, max \$0\.1 per payment, at most 5 payments/.test(out));
check('three payments covered by the session, no prompt', (out.match(/"approved_by": "session:S[0-9A-F]{16}"/g) ?? []).length === 3);
check('the report was parked: above the session\'s per-payment cap', /session S[0-9A-F]{16} does not cover this payment: \$0\.4 is above the per-payment cap of \$0\.1/.test(out));
check('the owner approved it from another process (owner.ts)', approved && /[0-9A-F]{16} approved: Pay \$0\.4 USDC/.test(ownerOut), ownerOut);
check('the retry was paid on the owner\'s approval', /"amount_usd": 0\.4,\s+"approved_by": "[0-9A-F]{16}"/.test(out));
check('the session shows what is left', /\$0\.4 of \$0\.5 left {2}\(max \$0\.1\/payment, 2 of 5 payments left\)/.test(out));
check('ledger verify: OK', /ledger OK: \d+ entries, hash chain intact/.test(out));
check('the merchant stub received the four paid requests', /received 4 paid request\(s\): \/forecast \$0\.02, \/tides \$0\.03, \/air \$0\.05, \/report \$0\.4/.test(out));
check('LEEWAY_* in the environment changed nothing: execution base-sepolia only, the demo limits held', /execution base-sepolia ·/.test(out) && !/execution base,|ethereum/.test(out));

/* ---------- 2. the throwaway key ---------- */
const keyFile = path.join(state, '.leeway-mcp', 'agent-key.json');
let key = '';
try { key = JSON.parse(fs.readFileSync(keyFile, 'utf8')).privateKey; } catch { /* checked */ }
check('the throwaway key is in the state folder', /^0x[0-9a-f]{64}$/i.test(key));
if (process.platform !== 'win32') check('...readable by its owner only (mode 600)', (fs.statSync(keyFile).mode & 0o077) === 0);
const hex = key.replace(/^0x/, '').toLowerCase();
check('...never printed (demo and owner output)', hex.length === 64 && !out.toLowerCase().includes(hex.slice(0, 16)) && !ownerOut.toLowerCase().includes(hex.slice(0, 16)));
const filesUnder = (d: string, skip: (p: string) => boolean = () => false): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => { const p = path.join(d, e.name); return skip(p) ? [] : e.isDirectory() ? filesUnder(p, skip) : e.isFile() ? [p] : []; });
const holding = (files: string[]) => files.filter((f) => { try { return fs.readFileSync(f, 'latin1').toLowerCase().includes(hex); } catch { return false; } });
check('...in no project file', holding(filesUnder(PROJECT, (p) => path.basename(p) === 'node_modules')).length === 0);
check('...in no other state file (ledger, approvals, sessions)', JSON.stringify(holding(filesUnder(state)).map((f) => path.relative(state, f))) === JSON.stringify([path.join('.leeway-mcp', 'agent-key.json')]));

/* ---------- 3. the merchant stub ---------- */
{
  const m = await startMerchant();
  check('the merchant stub listens on 127.0.0.1 only', m.address.address === '127.0.0.1' && m.host.startsWith('127.0.0.1:'));
  const status = (headers: Record<string, string>) => new Promise<number>((ok) => { http.get({ host: '127.0.0.1', port: m.address.port, path: '/forecast', headers }, (r) => { r.resume(); ok(r.statusCode ?? 0); }).on('error', () => ok(0)); });
  check('...answers its own host with 402 (x402 terms)', (await status({ host: m.host })) === 402);
  check('...and refuses another Host header (DNS rebinding)', (await status({ host: `evil.example:${m.address.port}` })) === 421 && (await status({ host: `localhost:${m.address.port}` })) === 421);
  await m.close();
}

/* ---------- 4. testnet only ---------- */
{
  const refused = (fn: () => unknown) => { try { fn(); return false; } catch { return true; } };
  check('assertChain: the testnets pass', TESTNETS.every((c) => assertChain(c, false) === c));
  check('assertChain: a mainnet is refused while ALLOW_MAINNET is false', ['base', 'ethereum', 'polygon', 'arbitrum', 'avalanche', 'robinhood'].every((c) => refused(() => assertChain(c, false))));
  check('assertChain: only ALLOW_MAINNET === true lets one through ("true", 1 and "yes" do not)', refused(() => assertChain('base', 'true')) && refused(() => assertChain('base', 1)) && refused(() => assertChain('base', 'yes')) && assertChain('base', true) === 'base');
  check('assertChain: odd chain names are refused', refused(() => assertChain('Base-Sepolia', false)) && refused(() => assertChain('base-sepolia ', false)) && refused(() => assertChain('', false)) && refused(() => assertChain(null, false)));
  const settings = fs.readFileSync(path.join(PROJECT, 'settings.ts'), 'utf8');
  check('settings.ts ships testnet only: CHAIN base-sepolia, ALLOW_MAINNET false', /export const CHAIN: string = 'base-sepolia';/.test(settings) && /export const ALLOW_MAINNET: boolean = false;/.test(settings));
  check('leeway.ts reads no environment variable for the chain or the mainnet switch', !/process\.env\.(CHAIN|ALLOW_MAINNET|LEEWAY_EXECUTION_CHAINS)/.test(fs.readFileSync(path.join(PROJECT, 'leeway.ts'), 'utf8')));
  check('leeway.config.env (an untrusted Leeway config file) names no chain', !/EXECUTION_CHAINS|EXECUTION=/.test(fs.readFileSync(path.join(PROJECT, 'leeway.config.env'), 'utf8')));

  // a merchant asking for Base mainnet USDC: Leeway refuses to sign, whatever the agent asks
  let sawPayment = false;
  const main = http.createServer((req, res) => {
    if (req.headers['payment-signature']) sawPayment = true;
    const offer = { scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x5e1f0a7c3b9d2e4f6a8c0b1d3e5f7a9c2b4d6e83', amount: '10000', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } };
    res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: req.url, description: 'mainnet' }, accepts: [offer] })).toString('base64') });
    res.end('{}');
  });
  await new Promise<void>((ok) => main.listen(0, '127.0.0.1', () => ok()));
  const port = (main.address() as { port: number }).port;
  process.env.LEEWAY_DEMO_STATE = path.join(scratch, 'state-mainnet');
  const l = await startLeeway({ state: prepareState(), offline: true });
  try {
    const names = (await (l.guard as any).tools()).map((t: { name: string }) => t.name).sort();
    check('the agent\'s tools: x402_pay, my_budget and list_sessions only (none starts a session or edits a file)', JSON.stringify(names) === JSON.stringify(['list_sessions', 'my_budget', 'x402_pay']), names.join(','));
    const o = await l.guard.run('x402_pay', { url: `http://127.0.0.1:${port}/x` }, { key: 'mainnet-1' });
    const net = await l.guard.run('x402_pay', { url: 'https://example.com/paid' }, { key: 'offline-1' });
    check('offline: the Leeway server reaches nothing but loopback (offline.mjs is loaded there)', net.status !== 'done' && /offline demo: the request to example\.com was refused/.test(JSON.stringify(net)), JSON.stringify(net));
    check('a payment request on Base mainnet is refused by Leeway, nothing signed or sent', o.status === 'refused' && /execution on base is not enabled/.test(String(o.reason)) && !sawPayment, JSON.stringify(o));
  } finally { await l.close(); main.close(); }
}

try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall x402-agent checks passed');
process.exit(failed ? 1 : 0);
