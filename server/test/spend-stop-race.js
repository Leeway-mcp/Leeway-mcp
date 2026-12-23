// The stop switch race (docs/STOP.md, "approval used while a stop is written"): execute.gate() reads the stop before it
// takes the ledger lock, so a stop written between that read and the approval's use must still block the signature.
// markApprovalUsed checks the stop again under the ledger lock. Here a second process holds the ledger lock, the gate
// passes its first stop check (nothing is stopped yet) and waits for the lock in markApprovalUsed; the other process
// writes the stop and lets go. The approval must not be used, nothing is signed or recorded as spent, and after the
// resume the same approval still works. Offline: test/fixtures/chain-stub.mjs answers RPC, scratch HOME and LEEWAY_*.
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-stop-race-'));
const dir = path.join(root, 'state');
fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
const ENV = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_CONFIG: 'none',
  HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'), TEMP: path.join(root, 'tmp'), TMP: path.join(root, 'tmp'), TMPDIR: path.join(root, 'tmp'),
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
};
fs.mkdirSync(ENV.TEMP, { recursive: true });
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, ENV);

const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const { createApproval, decide, getApproval, consume } = await import('../src/approvals.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const ledger = () => fs.readFileSync(ENV.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spends = () => ledger().filter((e) => typeof e.valueUsd === 'number').length;
const waitFor = async (f, ms = 20_000) => { const t = Date.now(); while (!fs.existsSync(f)) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${f}`); await new Promise((r) => setTimeout(r, 10)); } };

// the other process: takes the ledger lock, says so, waits for "go", gives the gate time to pass its first stop check
// and block on the lock, then writes the stop and lets go of the lock
const held = path.join(root, 'held'), go = path.join(root, 'go'), wrote = path.join(root, 'wrote');
const child = path.join(root, 'stopper.mjs');
fs.writeFileSync(child, `
import fs from 'node:fs';
const P = await import(${JSON.stringify(pathToFileURL(path.join(SERVER, 'src', 'policy.js')).href)});
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
P.withLock(() => {
  fs.writeFileSync(${JSON.stringify(held)}, String(process.pid));
  const t = Date.now();
  while (!fs.existsSync(${JSON.stringify(go)})) { if (Date.now() - t > 20000) process.exit(2); sleep(5); }
  sleep(400);
  const s = P.stopSpending({ by: 'cli', reason: 'race drill' });
  fs.writeFileSync(${JSON.stringify(wrote)}, JSON.stringify(s));
});
`);

const params = { kind: 'x402', url: 'http://127.0.0.1:9/p/7000000', payTo: '0x2222222222222222222222222222222222222222', amount: '7000000', network: 'base-sepolia' };
const gateArgs = (approvalId) => ({ kind: 'x402', params, summary: 'Pay $7', valueUsd: 7, policy: { decision: 'needs_approval', reasons: ['owner requires approval'], counterparty: '127.0.0.1:9' }, verdict: 'OK', approvalId, meta: { tool: 'x402' } });

try {
  console.log('-- race: a stop written after the gate checked, before the approval is used');
  const ap = createApproval({ kind: 'x402', params, summary: 'Pay $7', valueUsd: 7, reasons: ['owner requires approval'], counterparty: '127.0.0.1:9', grantable: false });
  decide(ap.id, 'approve', 'cli');
  check('(setup) the owner approved the $7 payment before any stop', getApproval(ap.id)?.status === 'approved' && P.spendStop() === null);

  const proc = spawn(process.execPath, [child], { cwd: SERVER, env: { ...process.env }, stdio: ['ignore', 'inherit', 'inherit'] });
  const exited = new Promise((r) => proc.on('exit', r));
  await waitFor(held);
  const before = spends();
  fs.writeFileSync(go, '1');
  // gate() runs synchronously up to the approval's use: its own stop check reads the ledger now (no stop yet), then
  // markApprovalUsed waits for the lock the other process holds while it writes the stop
  const tGate = Date.now();
  const g = await X.gate(gateArgs(ap.id));
  const waited = Date.now() - tGate;
  const code = await exited;
  check('(setup) the other process wrote the stop while it held the ledger lock', code === 0 && fs.existsSync(wrote), `exit ${code}`);
  check('(setup) the gate waited for the lock, so its first stop check ran before the stop existed', waited >= 200, `${waited} ms`);
  const stopSeq = JSON.parse(fs.readFileSync(wrote, 'utf8')).seq;
  check('the signature is refused: the stop is read again under the ledger lock', g.ok === false && /^spending is stopped \(cli at /.test(g.out.reason) && /race drill/.test(g.out.reason), JSON.stringify(g.out ?? {}).slice(0, 200));
  check('the refusal says the approval was not used, and carries the stop', /Approval .* was not used/.test(g.out.reason) && g.out.stopped?.by === 'cli', g.out.reason.slice(-120));
  check('the ledger has no approval_used entry for it and nothing was recorded as spent', !ledger().some((e) => e.kind === 'approval_used' && e.approval === ap.id) && spends() === before);
  check('the refusal is logged after the stop (policy_denied, spend radar sees it)', ledger().some((e) => e.kind === 'policy_denied' && e.seq > stopSeq && (e.reasons || []).some((r) => /spending is stopped/.test(r))));
  check('the approval still reads as approved and unused', getApproval(ap.id)?.status === 'approved' && !getApproval(ap.id)?.used);

  console.log('-- consume() on its own, while stopped');
  check('consume() refuses while stopped (the stop is checked where the approval is used)', /^spending is stopped/.test(consume(ap.id, params) ?? ''));
  const rv = { kind: 'tx', chain: 'base-sepolia', to: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', value: '0', data: `0x095ea7b3${'3'.repeat(40).padStart(64, '0')}${'0'.repeat(64)}` };
  const apR = createApproval({ kind: 'tx', params: rv, summary: 'revoke', valueUsd: 0, reasons: ['owner requires approval'], counterparty: rv.to, grantable: false });
  decide(apR.id, 'approve', 'cli');
  check('a revoke the owner approved may still be used while stopped (stopExempt)', X.revokeShaped(rv) && consume(apR.id, rv, null, { stopExempt: true }) === null);

  console.log('-- after the resume');
  const r = P.resumeSpending({ by: 'cli' });
  check('(setup) resumed (unkeyed opt-out)', r.resumed === true && P.spendStop() === null, JSON.stringify(r).slice(0, 160));
  const g2 = await X.gate(gateArgs(ap.id));
  check('the same approval is used once after the resume', g2.ok === true && g2.approval === ap.id && ledger().some((e) => e.kind === 'approval_used' && e.approval === ap.id), JSON.stringify(g2.out ?? {}).slice(0, 160));
  const g3 = await X.gate(gateArgs(ap.id));
  check('and only once', g3.ok === false && /already used/.test(g3.out.reason), g3.out?.reason);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exit(failed ? 1 : 0);
