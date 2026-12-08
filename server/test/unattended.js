// Unattended mode (LEEWAY_UNATTENDED=deny, execute.js gate + intents.js): what would wait for a human is refused at
// once with a clear reason and recorded as a policy deny; a deny stays a deny; an allow stays an allow; an approval
// the owner already gave still works; no approval request is ever created. Offline (the chain stub answers the RPC).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

for (const k of Object.keys(process.env)) if (/^LEEWAY_RPC_|^LEEWAY_UNATTENDED$/.test(k)) delete process.env[k];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-unattended-'));
const FIX = './test/fixtures/rpc-override-stub.mjs';
const DENIED = '0x000000000000000000000000000000000000dead';
const PAYEE = '0x2222222222222222222222222222222222222222';
const STRANGE_CONTRACT = '0x1111111111111111111111111111111111111111'; // a contract in the stub, not allowlisted
const BASE = {
  ...process.env, LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: DENIED,
  LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_RPC_BASE_SEPOLIA: 'https://84532.fork.test/', STUB_LOG: path.join(dir, 'stub.jsonl'),
};
for (const k of Object.keys(BASE)) if (/^LEEWAY_(.*_USD|MAX_.*|REQUIRE_APPROVAL|LEDGER_LOG|ACCOUNT|POLICY_FILE|CONTRACT_ALLOWLIST|STRICT_CONTRACT_CALLS)$/.test(k)) delete BASE[k];
const approvals = () => { try { return JSON.parse(fs.readFileSync(BASE.LEEWAY_APPROVALS, 'utf8')).items ?? []; } catch { return []; } };
const ledger = () => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const sends = () => { try { return fs.readFileSync(BASE.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'RPC' && e.methods.includes('eth_sendRawTransaction')).length; } catch { return 0; } };

async function server(extra = {}) {
  const client = new Client({ name: 'leeway-unattended-test', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', FIX, 'src/index.js'], env: { ...BASE, ...extra } }));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? '';
    try { return r.isError ? { error: text } : JSON.parse(text); } catch { return { error: text }; }
  };
  return { client, call };
}

/* ---------- attended (default): the same action parks for the owner ---------- */
let s = await server();
const parked = await s.call('send_transaction', { chain: 'base-sepolia', to: PAYEE, value: '0.01' }); // $30 at the stub's $3000/ETH: above the $25 per-tx limit
check('attended (default): an action above the per-tx limit parks as pending_approval', parked.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(parked.approval_id) && approvals().length === 1, parked.reasons?.join('; ') || parked.error);
await s.client.close();
execFileSync(process.execPath, ['src/index.js', 'approve', parked.approval_id], { env: BASE }); // the owner approves it before the unattended run

/* ---------- unattended ---------- */
const before = { approvals: approvals().length, sends: sends() };
s = await server({ LEEWAY_UNATTENDED: 'deny' });
const big = await s.call('send_transaction', { chain: 'base-sepolia', to: PAYEE, value: '0.012' });
check('unattended: a would-be approval is refused at once (status blocked, not pending)', big.status === 'blocked' && big.unattended === true && !big.approval_id, big.reason?.slice(0, 120) || big.error);
check('unattended: the reason says why, and what the human would have been asked', /unattended mode \(LEEWAY_UNATTENDED=deny\)/.test(big.reason) && /per-transaction|per-tx|limit/i.test(big.reason) && big.policy?.decision === 'deny', big.reason);
check('unattended: no approval request was created', approvals().length === before.approvals);
check('unattended: nothing was signed or sent for the refused action', sends() === before.sends);
const denyEntry = ledger().filter((e) => e.kind === 'policy_denied').at(-1);
check('unattended: the refusal is in the ledger as a policy deny', Boolean(denyEntry) && (denyEntry.reasons ?? []).some((r) => /unattended mode/.test(r)), JSON.stringify(denyEntry ?? {}).slice(0, 160));

const strict = await s.call('send_transaction', { chain: 'base-sepolia', to: STRANGE_CONTRACT, data: '0x12345678' });
check('unattended: calldata to a non-allowlisted contract (always a human) is refused, not parked', strict.status === 'blocked' && strict.unattended === true && /non-allowlisted/.test(strict.reason), strict.reason?.slice(0, 160) || strict.error);

const den = await s.call('send_transaction', { chain: 'base-sepolia', to: DENIED, value: '0.0001' });
check('unattended: a deny stays a deny (denylist), unchanged', den.status === 'blocked' && /policy denied: .*denylist/.test(den.reason) && !/unattended/.test(den.reason) && !den.unattended, den.reason);
const cap = await s.call('send_transaction', { chain: 'base-sepolia', to: PAYEE, value: '0.2' }); // $600: above the $500 hard cap
check('unattended: a deny stays a deny (hard cap), unchanged', cap.status === 'blocked' && /policy denied: exceeds hard cap/.test(cap.reason) && !/unattended/.test(cap.reason) && !cap.unattended, cap.reason);

const n0 = sends();
const small = await s.call('send_transaction', { chain: 'base-sepolia', to: PAYEE, value: '0.0001' }); // $0.30: inside the micro-allowance
check('unattended: an allow stays an allow (signed and sent; the stub refuses the broadcast)', small.status !== 'blocked' && small.status !== 'pending_approval' && !small.unattended && sends() === n0 + 1, `${small.status} · ${String(small.reason ?? '').slice(0, 80)}`);

const n1 = sends();
const owned = await s.call('send_transaction', { chain: 'base-sepolia', to: PAYEE, value: '0.01', approval_id: parked.approval_id });
check('unattended: an approval the owner already gave is still honoured', owned.status !== 'blocked' && !owned.unattended && sends() === n1 + 1, `${owned.status} · ${String(owned.reason ?? '').slice(0, 80)}`);

const intent = await s.call('propose_intent', { action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: [PAYEE], max_total_usd: 5, max_per_tx_usd: 1, valid_hours: 1, max_transactions: 2, purpose: 'test' });
check('unattended: propose_intent is refused (no owner will decide it)', /unattended mode/.test(intent.error ?? '') && !fs.existsSync(BASE.LEEWAY_INTENTS), (intent.error ?? JSON.stringify(intent)).slice(0, 140));
check('unattended: still no approval request after every call', approvals().length === before.approvals);
await s.client.close();

/* ---------- values and config file ---------- */
const start = (env) => spawnSync(process.execPath, ['src/index.js'], { env: { ...BASE, ...env }, encoding: 'utf8', input: '', timeout: 30000 });
const bad = start({ LEEWAY_UNATTENDED: 'yes' });
check('an invalid LEEWAY_UNATTENDED stops the server, naming it', bad.status !== 0 && /LEEWAY_UNATTENDED="yes" is invalid: expected deny or off/.test(bad.stdout + bad.stderr));
const { unattendedSetting } = await import('../src/config.js');
check('values: deny (any case) on; off, empty and unset off; anything else reads as deny', unattendedSetting({ LEEWAY_UNATTENDED: ' DENY ' }).deny && !unattendedSetting({ LEEWAY_UNATTENDED: 'off' }).deny && !unattendedSetting({ LEEWAY_UNATTENDED: '' }).deny && !unattendedSetting({}).deny && unattendedSetting({ LEEWAY_UNATTENDED: 'allow' }).deny && unattendedSetting({ LEEWAY_UNATTENDED: 'allow' }).error);
const C = await import('../src/configfile.js');
const on = {}; C.mergeConfig(on, { LEEWAY_UNATTENDED: 'deny' });
const off = { LEEWAY_UNATTENDED: 'deny' }; const st = C.mergeConfig(off, { LEEWAY_UNATTENDED: 'off' });
check('config.env can turn unattended mode on, never off', on.LEEWAY_UNATTENDED === 'deny' && off.LEEWAY_UNATTENDED === 'deny' && st.ignored.some((x) => x.key === 'LEEWAY_UNATTENDED'));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall unattended mode checks passed');
process.exit(failed ? 1 : 0);
