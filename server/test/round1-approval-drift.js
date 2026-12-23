// Break Leeway round 1 regression test (38/85): an owner approval binds the evaluated effect it was shown with, not only
// the parameters. The same parameters presented later with a higher value (beyond the documented tolerance), a worse
// simulation verdict or a new warning park a NEW request and leave the approval unused; a small price move, or a budget
// reason the approval may exceed, still uses it. Offline: temp state, a throwaway owner key, nothing signed or sent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-drift-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_HOME') process.env[k] = '';
const owner = crypto.generateKeyPairSync('ed25519');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'),
  LEEWAY_OWNER_PUBKEY: owner.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_SANCTIONS: 'off',
});
const P = await import('../src/policy.js');
const A = await import('../src/approvals.js');
const { gate } = await import('../src/execute.js');

let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
let n = 0;
const CP = '0x2222222222222222222222222222222222222222';
// each scenario uses its own parameters (a fresh calldata word), identical between the request and the use
const mk = () => ({ chain: 'base', to: CP, data: '0xa9059cbb' + String(++n).padStart(64, '0'), value: '0' });
const run = (params, valueUsd, verdict, approvalId, warnings = verdict === 'REVIEW' ? ['authority change'] : []) => gate({ kind: 'tx', params, summary: `call ${CP}, sends $${valueUsd}`, valueUsd,
  policy: P.evaluate({ valueUsd, merchant: CP, parties: [CP], recipients: [] }), verdict, approvalId,
  details: { out: [{ amount: String(valueUsd), symbol: 'USDC', value_usd: valueUsd }], in: [], approvals: [], warnings, risk: 'test' } });
const approve = (id) => A.decide(id, 'approve', 'cli', { signer: owner.privateKey });
const status = (id) => A.getApproval(id);

// 1. the reported case: approved at $60 / OK, used at $300 / REVIEW
{
  const p = mk();
  const first = await run(p, 60, 'OK');
  const id = first.out.approval_id;
  check('control: a $60 call parks for the owner', first.ok === false && first.out.status === 'pending_approval', first.out.status);
  check('the approval records the evaluated effect it was shown with', status(id).value_usd === 60);
  approve(id);
  const second = await run(p, 300, 'REVIEW', id);
  check('38: the same params at $300 / REVIEW with the $60 approval park a NEW request', second.ok === false && second.out.status === 'pending_approval' && second.out.approval_id !== id, second.out);
  check('38: the new request says why (value and verdict changed, the approval was not used)', (second.out?.reasons ?? []).some((r) => r.includes(id) && /\$300\.00/.test(r)) && (second.out?.reasons ?? []).some((r) => /verdict was OK; it is now REVIEW/.test(r)), second.out?.reasons);
  check('38: the old approval stays unused', status(id).used === false && status(id).status === 'approved', status(id));
  check('38: the new request records $300', status(second.out?.approval_id)?.value_usd === 300);
  // the old approval is still usable for what it was approved for (a small price move is within the tolerance)
  const near = await run(p, 62.5, 'OK', id);
  check('tolerance: the same approval at $62.50 (within 5% of $60) is used', near.ok === true && near.approvedBy === id, near.out ?? near.approvedBy);
  check('tolerance: and is then used up', status(id).used === true);
}
// 2. a new simulation warning with the same verdict and value
{
  const p = mk();
  const a = await run(p, 40, 'REVIEW', undefined, ['token approval to a new spender']);
  const id = a.out.approval_id;
  approve(id);
  const worse = await run(p, 40, 'REVIEW', id, ['token approval to a new spender', 'calls the sender\'s own account: account management']);
  check('a new simulation warning parks a new request', worse.ok === false && worse.out.status === 'pending_approval' && worse.out.reasons.some((r) => r.includes(id) && /account management/.test(r)), worse.out.reasons);
  const same = await run(p, 40, 'REVIEW', id, ['token approval to a new spender']);
  check('control: the same warning as approved uses the approval', same.ok === true && same.approvedBy === id, same.out);
}
// 3. a budget reason the approval may exceed is not "new": the daily budget ran low between approval and use
{
  const p = mk();
  const a = await run(p, 30, 'OK');
  const id = a.out.approval_id;
  check('control: the $30 call parks for the per-transaction limit only', a.out.reasons.every((r) => !/daily/.test(r)), a.out.reasons);
  approve(id);
  P.record({ valueUsd: 80, counterparty: '0x3333333333333333333333333333333333333333', memo: 'other spend' });
  const used = await run(p, 30, 'OK', id);
  check('the approval is still used when only the remaining daily budget changed', used.ok === true && used.approvedBy === id, used.out);
}
// 3b. a warning that carries a per-request id (an MPP challenge id is new on every request) is the same warning
{
  const p = mk();
  const a = await run(p, 30, 'OK', undefined, ['MPP preview: usdc charge, challenge l2loOj91FBOX0N8KGLUdn5Ee']);
  const id = a.out.approval_id;
  approve(id);
  const used = await run(p, 30, 'OK', id, ['MPP preview: usdc charge, challenge 6gyxYemXI4kTIrEPMjkH68Uv']);
  check('a warning that differs only in a per-request id uses the approval', used.ok === true && used.approvedBy === id, used.out);
}
// 4. controls: the hard cap still denies with an approval; an approval for other params is refused, not re-parked
{
  const p = mk();
  const id = (await run(p, 60, 'OK')).out.approval_id;
  approve(id);
  const capped = await run(p, 600, 'OK', id);
  check('control: $600 is over the hard cap: blocked even with an approval', capped.ok === false && capped.out.status === 'blocked', capped.out.status);
  const other = await run(mk(), 60, 'OK', id);
  check('control: the approval used with other parameters is refused as before', other.ok === false && other.out.status === 'blocked' && /different parameters/.test(other.out.reason), other.out);
  check('control: neither attempt used it', status(id).used === false);
}
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} approval drift check(s) failed` : '\nall approval drift checks passed');
process.exit(failed ? 1 : 0);
