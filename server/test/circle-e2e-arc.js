// The owner-run Arc testnet script (scripts/e2e-arc-testnet.mjs, docs/E2E-CIRCLE.md), offline: the whole flow with
// --mock (a loopback stand-in for Arc testnet and Circle's Gateway API, a throwaway key, the real Leeway server over
// stdio), its refusal of Arc mainnet and of any other chain before anything is signed, and the checks it makes before
// any request (mainnet hosts, the Gateway API, the key and the seller address). Nothing here reaches a network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(here, '..');
const SCRIPT = path.join(SERVER, 'scripts', 'e2e-arc-testnet.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-arc-e2e-test-'));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };

const E = await import('../scripts/e2e-arc-testnet.mjs');

/* ---------------- checks before any request ---------------- */
check('chain id 5042 (Arc mainnet) is refused by name', /Arc mainnet/.test(E.chainRefusal(5042) ?? ''));
check('any chain id but 5042002 is refused (Base, Ethereum, Base Sepolia)', [8453, 1, 84532].every((id) => E.chainRefusal(id)) && E.chainRefusal(5042002) === null);
check('live: an Arc mainnet RPC host is refused before any request', /mainnet host/.test(E.endpointRefusal({ rpc: 'https://rpc.mainnet.arc.io', gatewayApi: E.GATEWAY_API_TESTNET }) ?? ''));
check('live: a host name with a trailing dot (rpc.mainnet.arc.io., rpc.testnet.arc.io.) or an upper-case mainnet host is refused', ['https://rpc.mainnet.arc.io.', 'https://rpc.testnet.arc.io.', 'https://RPC.MAINNET.ARC.IO'].every((rpc) => E.endpointRefusal({ rpc, gatewayApi: E.GATEWAY_API_TESTNET })) && /ends with a dot/.test(E.endpointRefusal({ rpc: 'https://rpc.mainnet.arc.io.', gatewayApi: E.GATEWAY_API_TESTNET }) ?? ''));
check('live: Gateway\'s mainnet API is refused', /testnet/.test(E.endpointRefusal({ rpc: E.ARC_TESTNET_RPC, gatewayApi: 'https://gateway-api.circle.com' }) ?? ''));
check('live: a plain http RPC is refused; the Arc testnet RPC and Gateway testnet API pass', E.endpointRefusal({ rpc: 'http://rpc.testnet.arc.io', gatewayApi: E.GATEWAY_API_TESTNET }) && E.endpointRefusal({ rpc: E.ARC_TESTNET_RPC, gatewayApi: E.GATEWAY_API_TESTNET }) === null);
check('mock: only loopback URLs', E.endpointRefusal({ rpc: E.ARC_TESTNET_RPC, gatewayApi: 'http://127.0.0.1:1', mock: true }) && E.endpointRefusal({ rpc: 'http://127.0.0.1:1', gatewayApi: 'http://127.0.0.1:1', mock: true }) === null);
check('the limits and prices are fixed in the script (sub-cent nanopayments, a price above the per-payment limit)', E.PRICES.nano === 1000n && Number(E.PRICES.big) / 1e6 > Number(E.LIMITS.perTx) && Number(E.LIMITS.counterparty) === 3 * Number(E.PRICES.nano) / 1e6);
{
  const secret = '0x' + 'ab'.repeat(32);
  let msg = '';
  try { E.readKey({ E2E_ARC_KEY: secret.slice(0, 20) }); } catch (e) { msg = e.message; }
  check('readKey: a malformed key is refused without echoing it', /E2E_ARC_KEY_FILE/.test(msg) && !msg.includes(secret.slice(2, 20)));
  const kf = path.join(dir, 'k.json');
  fs.writeFileSync(kf, JSON.stringify({ privateKey: secret }));
  check('readKey: E2E_ARC_KEY_FILE in the agent-key.json format', E.readKey({ E2E_ARC_KEY_FILE: kf }) === secret);
}

/* ---------------- the CLI: no flag, live without settings, mainnet in the stand-in ---------------- */
const env = (extra = {}) => {
  const e = { ...process.env, ...extra };
  for (const k of Object.keys(e)) if (/^(E2E_ARC_|LEEWAY_)/.test(k) && !(k in extra)) delete e[k];
  return e;
};
const runCli = (args, extra = {}, timeout = 240_000) => spawnSync(process.execPath, [SCRIPT, ...args], { env: env(extra), cwd: SERVER, encoding: 'utf8', timeout });
{
  const r = runCli([]);
  check('no flag: prints the usage and exits 0 (nothing read, signed or sent)', r.status === 0 && /--mock \| --live/.test(r.stdout), r.stdout + r.stderr);
  const out = path.join(dir, 'live-nokey');
  const l = runCli(['--live'], { E2E_ARC_OUT: out });
  const ev = JSON.parse(fs.readFileSync(path.join(out, 'evidence.json'), 'utf8'));
  check('--live without a key: refused (exit 2) before any request, the evidence says why', l.status === 2 && /E2E_ARC_KEY_FILE/.test(ev.refused ?? '') && ev.preflight.chain_id === undefined, l.stdout + l.stderr);
  const kf = path.join(dir, 'k2.json');
  fs.writeFileSync(kf, JSON.stringify({ privateKey: '0x' + '11'.repeat(32) }));
  const out2 = path.join(dir, 'live-mainnet');
  const m = runCli(['--live'], { E2E_ARC_OUT: out2, E2E_ARC_KEY_FILE: kf, E2E_ARC_PAY_TO: '0x2222222222222222222222222222222222222222', E2E_ARC_RPC: 'https://rpc.mainnet.arc.io' });
  const ev2 = JSON.parse(fs.readFileSync(path.join(out2, 'evidence.json'), 'utf8'));
  check('--live with the Arc mainnet RPC: refused (exit 2) before any request', m.status === 2 && /mainnet host/.test(ev2.refused ?? '') && ev2.preflight.chain_id === undefined, m.stdout + m.stderr);
  check('…and the key never appears in the output or the evidence', !`${l.stdout}${l.stderr}${m.stdout}${m.stderr}${JSON.stringify(ev2)}`.includes('11'.repeat(32)));
  const out3 = path.join(dir, 'mock-mainnet');
  const mm = runCli(['--mock'], { E2E_ARC_OUT: out3, E2E_MOCK_CHAIN_ID: '5042' });
  const ev3 = JSON.parse(fs.readFileSync(path.join(out3, 'evidence.json'), 'utf8'));
  check('--mock with a stand-in that answers chain id 5042: refused (exit 2) as Arc mainnet, no deposit, no payment', mm.status === 2 && /Arc mainnet/.test(ev3.refused ?? '') && ev3.deposit === null && ev3.payments.length === 0, mm.stdout + mm.stderr);
}

/* ---------------- the whole flow, offline ---------------- */
{
  const out = path.join(dir, 'mock-run');
  const r = runCli(['--mock'], { E2E_ARC_OUT: out });
  let ev = null;
  try { ev = JSON.parse(fs.readFileSync(path.join(out, 'evidence.json'), 'utf8')); } catch { /* checked below */ }
  check('--mock: every check of the run passes (exit 0)', r.status === 0 && ev?.run?.result === 'passed', `${r.status} ${(r.stdout ?? '').split('\n').filter((l) => /✕/.test(l)).join(' | ')} ${(r.stderr ?? '').slice(0, 300)}`);
  check('evidence: approve and deposit tx hashes with explorer links', /^0x[0-9a-f]{64}$/.test(ev?.deposit?.approve?.tx ?? '') && /^0x[0-9a-f]{64}$/.test(ev?.deposit?.deposit?.tx ?? '') && ev.deposit.deposit.explorer.startsWith('https://explorer.testnet.arc.io/tx/'));
  const paid = (ev?.payments ?? []).filter((p) => p.leeway.status === 'paid');
  check('evidence: three Gateway payments, each with its nonce, Gateway\'s settle answer and transfer status', paid.length === 3 && paid.every((p) => p.leeway.rail === 'circle-gateway' && p.settlement[0]?.settle?.body?.success === true && /^0x[0-9a-f]{64}$/.test(p.settlement[0].nonce) && p.settlement[0].transfer?.status === 'received'), JSON.stringify(ev?.payments?.map((p) => p.leeway.status)));
  check('evidence: the refusals sent nothing to the seller (budget, per-payment limit, version "2")', (ev?.payments ?? []).filter((p) => p.leeway.status !== 'paid').length === 3 && ev.payments.filter((p) => p.leeway.status !== 'paid').every((p) => p.sent_to_seller === 0));
  check('evidence: ledger export JSON and CSV, verify-ledger, Leeway\'s stderr log', ['ledger-export.json', 'ledger-export.csv', 'verify-ledger.json', 'leeway-stderr.log'].every((f) => fs.existsSync(path.join(out, f))));
  // review 180d: the evidence names the commit it ran on (null outside a git checkout), and the validity check has both bounds
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: SERVER, encoding: 'utf8' });
  const want = head.status === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? head.stdout.trim() : null;
  check('evidence: run.git_commit is the checkout\'s commit (null outside git), run.git_dirty a boolean with it', ev?.run && ev.run.git_commit === want && (want ? typeof ev.run.git_dirty === 'boolean' : ev.run.git_dirty === null), JSON.stringify({ want, got: ev?.run?.git_commit, dirty: ev?.run?.git_dirty }));
  check('evidence: each nanopayment\'s validity check tests at least 7 days and at most 8 days, and passed', [1, 2, 3].every((i) => (ev?.checks ?? []).some((c) => c.pass && c.name.startsWith(`nanopayment ${i}: the authorization`) && /valid at least 7 days .* and at most 8 days/.test(c.name))), JSON.stringify((ev?.checks ?? []).filter((c) => /authorization is for/.test(c.name))).slice(0, 400));
  check('evidence: the ledger\'s Gateway entries each settle a reservation', (ev?.ledger_gateway_entries ?? []).length === 3 && ev.ledger_gateway_entries.every((e) => /^R[0-9a-f]{16}$/.test(e.reservation ?? '')), JSON.stringify(ev?.ledger_gateway_entries));
  const pk = (() => { try { return JSON.parse(fs.readFileSync(path.join(out, 'state', 'throwaway-agent-key.json'), 'utf8')).privateKey; } catch { return null; } })();
  const files = ['evidence.json', 'ledger-export.json', 'ledger-export.csv', 'verify-ledger.json', 'leeway-stderr.log'].map((f) => { try { return fs.readFileSync(path.join(out, f), 'utf8'); } catch { return ''; } }).join('\n');
  check('the throwaway key appears in no evidence file and not in the output', pk && !files.includes(pk.slice(2)) && !`${r.stdout}${r.stderr}`.includes(pk.slice(2)));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
