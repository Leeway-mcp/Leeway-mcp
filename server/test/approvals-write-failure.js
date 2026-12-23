// A store that cannot be written when an approval is used (hands-on review 1.5.0, P2-1 and P3-7). Offline.
// consume() writes approval_used to the ledger first (the single-use record), then approvals.json. When that second write
// fails (read-only, held open by another program, a full disk), the use stands: consume() lets the spend go ahead, the
// approval reads as used and is never used twice, and the server log says which file was not updated. Also: the write
// errors tell a read-only file from one held open, a lock file that cannot be created names the folder, and a ledger head
// marker that could not be written is said once in the log and shown by doctor and `ledger verify` while it lags (P3-10).
// Since 1.5.1 (the same review's N1 and N3): a spend journalled while the ledger lock was busy keeps the owner approval
// whose approvals.json write failed, and such an approval reads as used (never expired) and is healed in the store.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-approvals-wf-'));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_TEAM: '',
});

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const { createApproval, decide, consume, getApproval, listApprovals, approvalsFile } = await import('../src/approvals.js');
const { withFileLock, LockBusyError, LOCK } = await import('../src/lockfile.js');
const P = await import('../src/policy.js');
check('the suite writes only to its scratch folder', path.dirname(approvalsFile) === dir, approvalsFile);

const params = (n) => ({ kind: 'x402', url: `https://shop.example/${n}`, payTo: '0x2222222222222222222222222222222222222222', amount: '4000000', network: 'base-sepolia' });
const newReq = (n) => createApproval({ kind: 'x402', params: params(n), summary: `Pay $4 #${n}`, valueUsd: 4, reasons: ['owner requires approval'], counterparty: 'shop.example' });
const ledgerTypes = () => fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
const realRename = fs.renameSync;
const failRename = (code) => { fs.renameSync = (from, to) => { if (String(to).endsWith('approvals.json')) throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code }); return realRename(from, to); }; };
const restore = () => { fs.renameSync = realRename; };
const capture = (fn) => {
  const lines = [], real = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try { return { value: fn(), lines }; } catch (e) { return { error: e, lines }; } finally { console.error = real; }
};

/* ---------- P2-1: the use stands when approvals.json cannot be written ---------- */
const a = newReq(1);
decide(a.id, 'approve', 'cli');
check('setup: the request is approved and usable', getApproval(a.id)?.status === 'approved' && !getApproval(a.id)?.used);
failRename('EPERM');
const first = capture(() => consume(a.id, params(1)));
restore();
check('a use whose approvals.json write fails still goes ahead (consume returns null, no error)', first.value === null && !first.error, first.error?.message ?? String(first.value));
check('the server log names the approval and the file that was not updated', first.lines.some((l) => l.includes(a.id) && l.includes('recorded in the ledger') && l.includes(approvalsFile)), first.lines.join(' | ').slice(0, 300));
check('the log does not tell the owner to "close it and try again"', !first.lines.some((l) => /close it and try again/i.test(l)));
const usedEntries = (id) => ledgerTypes().filter((e) => e.kind === 'approval_used' && e.approval === id).length;
check('the ledger holds exactly one approval_used for it', usedEntries(a.id) === 1, String(usedEntries(a.id)));
const stored = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.find((x) => x.id === a.id);
check('setup: approvals.json was left behind (its own used flag is not set)', stored && !stored.used);
check('the approval reads as used (from the ledger) in approval_status and the approvals list', getApproval(a.id)?.used === true && getApproval(a.id)?.effective_status === 'used' && listApprovals().find((x) => x.id === a.id)?.effective_status === 'used');
const again = consume(a.id, params(1));
check('a second use is refused: the approval is never used twice', typeof again === 'string' && again.length > 0, String(again));
failRename('EBUSY');
const again2 = capture(() => consume(a.id, params(1)));
restore();
check('a second use is refused also while the store still cannot be written', typeof again2.value === 'string' && !again2.error, again2.error?.message ?? String(again2.value));
check('still one approval_used for it after the refused uses', usedEntries(a.id) === 1, String(usedEntries(a.id)));

/* ---------- N1: a spend journalled after such a use keeps its owner approval ---------- */
// The review's fault injection (scenario jr): approvals.json cannot be written, and once approval_used is in the ledger
// the ledger lock looks held by another process (EEXIST), so the spend record goes to the pending-spend journal. The
// drain must take the approval from the ledger's approval_used entry, not from the store's `used` flag that stayed behind.
const e1 = newReq(5);
// as execute.js parks a payment: the request's amount and counterparty in the ledger (the drain compares the spend with them)
P.recordEvent('approval_requested', { tool: 'x402', approval: e1.id, usd: 4, counterparty: 'shop.example' });
decide(e1.id, 'approve', 'cli');
const ledgerLock = `${process.env.LEEWAY_LEDGER_LOG}.lock`;
const linkWas = fs.linkSync, openWas = fs.openSync, appendWas = fs.appendFileSync, waitWas = LOCK.waitMs;
let usedWritten = false;
const eexist = (p) => Object.assign(new Error(`EEXIST: file already exists, '${p}'`), { code: 'EEXIST' });
const busyLedger = (p) => usedWritten && String(p) === ledgerLock;
fs.appendFileSync = (p, d, ...r) => { const out = appendWas(p, d, ...r); if (String(p) === process.env.LEEWAY_LEDGER_LOG && String(d).includes('"approval_used"')) usedWritten = true; return out; };
fs.linkSync = (from, to) => { if (busyLedger(to)) throw eexist(to); return linkWas(from, to); };
fs.openSync = (f, flags, ...r) => { if (busyLedger(f) && String(flags).includes('x')) throw eexist(f); return openWas(f, flags, ...r); };
LOCK.waitMs = 300;
failRename('EPERM');
let use5, spent5;
try {
  use5 = capture(() => consume(e1.id, params(5)));
  spent5 = capture(() => P.record({ valueUsd: 4, counterparty: 'shop.example', memo: 'x402 https://shop.example/5', approvedBy: e1.id, approval: e1.id }));
} finally { fs.appendFileSync = appendWas; fs.linkSync = linkWas; fs.openSync = openWas; LOCK.waitMs = waitWas; restore(); }
check('N1 setup: the use goes ahead and approval_used is in the ledger', use5.value === null && !use5.error && usedWritten && usedEntries(e1.id) === 1, use5.error?.message ?? String(use5.value));
check('N1 setup: approvals.json still says unused', JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.find((x) => x.id === e1.id)?.used === false);
check('N1 setup: the spend met a busy ledger lock and went to the pending-spend journal', spent5.value?.pending === true && typeof spent5.value.journaled === 'string' && P.pendingSpends().length === 1, spent5.error?.message ?? JSON.stringify(spent5.value));
P.recordEvent('policy_denied', { tool: 'tx', usd: 1, counterparty: 'probe.example', reasons: ['drain the journal'] });
const drained = ledgerTypes().find((x) => x.journaled === spent5.value?.journaled);
check('N1: the drained spend keeps the owner approval (approval and approvedBy "approval:<id>"), not "policy"', drained?.approval === e1.id && drained.approvedBy === `approval:${e1.id}` && drained.valueUsd === 4, JSON.stringify(drained).slice(0, 300));
check('N1: the journal is empty afterwards and the chain verifies', P.pendingSpends().length === 0 && P.verifyLedger().ok);

/* ---------- N3: such an approval reads as used after its use-by, and the store is healed ---------- */
const f1 = newReq(6);
decide(f1.id, 'approve', 'cli');
failRename('EPERM');
const use6 = capture(() => consume(f1.id, params(6)));
restore();
const storeItem = (id) => JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.find((x) => x.id === id);
check('N3 setup: used, with approvals.json behind', use6.value === null && usedEntries(f1.id) === 1 && storeItem(f1.id)?.used === false);
// its use-by passes (written into the store directly: the window is minutes long)
const pastUseBy = (id, patch = {}) => { const db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')); Object.assign(db.items.find((x) => x.id === id), { useBy: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() - 120_000).toISOString() }, patch); fs.writeFileSync(approvalsFile, JSON.stringify(db, null, 2)); };
pastUseBy(f1.id);
const st6 = getApproval(f1.id), li6 = listApprovals().find((x) => x.id === f1.id);
check('N3: approval_status reads used after the use-by, not expired', st6?.status === 'approved' && st6.effective_status === 'used' && st6.used === true, JSON.stringify(st6 && { status: st6.status, eff: st6.effective_status, used: st6.used }));
check('N3: list_approvals reads used after the use-by', li6?.effective_status === 'used' && li6.used === true, JSON.stringify(li6 && { status: li6.status, eff: li6.effective_status }));
const cli = spawnSync(process.execPath, ['src/index.js', 'approvals'], { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
const cliRow = (cli.stdout ?? '').split('\n').find((l) => l.startsWith(f1.id)) ?? '';
check('N3: `leeway-mcp approvals` lists it as used', /^\S+\s+used\s/.test(cliRow), cliRow || (cli.stderr ?? '').slice(0, 200));
const again6 = consume(f1.id, params(6));
check('N3: another use is refused as used, not as expired', /already used/.test(String(again6)) && !/expired/.test(String(again6)), String(again6));
// a store a 1.5.0 write already turned to expired reads as used too
pastUseBy(f1.id, { status: 'expired' });
check('N3: a store that already says expired reads as used', getApproval(f1.id)?.effective_status === 'used', JSON.stringify(getApproval(f1.id)?.status));
newReq(7); // the next successful write of the store
const healed = storeItem(f1.id), usedAt6 = ledgerTypes().find((x) => x.kind === 'approval_used' && x.approval === f1.id)?.at;
check('N3: the next store write heals it (used, with the time the ledger records)', healed?.used === true && healed.status === 'approved' && healed.usedAt === usedAt6, JSON.stringify(healed && { used: healed.used, status: healed.status, usedAt: healed.usedAt, ledger: usedAt6 }));
// control: an approval that was never used still expires
const g1 = newReq(8);
decide(g1.id, 'approve', 'cli');
pastUseBy(g1.id);
check('N3 control: an approved request never used still expires after its use-by', getApproval(g1.id)?.status === 'expired' && !getApproval(g1.id)?.used, JSON.stringify(getApproval(g1.id)?.status));

/* ---------- a request that is not usable is still refused before anything is written ---------- */
const b = newReq(2);
failRename('EPERM');
const pend = capture(() => consume(b.id, params(2)));
restore();
check('a pending request is refused (nothing is recorded as used)', typeof pend.value === 'string' && usedEntries(b.id) === 0, String(pend.value ?? pend.error?.message));

/* ---------- P3-7: what a failed decision write says ---------- */
const c = newReq(3);
failRename('EPERM');
const held = capture(() => decide(c.id, 'deny', 'cli'));
restore();
check('a store held open: the error says another program keeps it open, without "close it and try again"', held.error && /another program keeps it open/.test(held.error.message) && !/close it and try again/i.test(held.error.message), held.error?.message);
let roTested = false;
const d = newReq(4);
try {
  fs.chmodSync(approvalsFile, 0o444);
  let ro = false;
  try { fs.accessSync(approvalsFile, fs.constants.W_OK); } catch { ro = true; }
  if (ro) {
    roTested = true;
    failRename('EPERM');
    const r = capture(() => decide(d.id, 'deny', 'cli'));
    restore();
    check('a read-only store: the error says the file is read-only', r.error && /the file is read-only/.test(r.error.message) && !/another program keeps it open/.test(r.error.message), r.error?.message);
  }
} finally { restore(); try { fs.chmodSync(approvalsFile, 0o644); } catch { /* */ } }
if (!roTested) console.log('- read-only store: this user can write a read-only file (root?): not checked here');

/* ---------- P3-10: a head marker that could not be written ---------- */
const { record, verifyLedgerFull } = await import('../src/policy.js');
const headFile = path.join(dir, 'ledger.head.json');
const headSeq = () => JSON.parse(fs.readFileSync(headFile, 'utf8')).seq;
const seq0 = headSeq();
fs.renameSync = (from, to) => { if (String(to) === headFile) throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' }); return realRename(from, to); };
const lag = capture(() => { record({ valueUsd: 0.01, counterparty: 'lag.example', memo: 'one' }); record({ valueUsd: 0.01, counterparty: 'lag.example', memo: 'two' }); });
restore();
check('the spends are written even though the head marker is not', !lag.error && headSeq() === seq0, lag.error?.message ?? `marker ${headSeq()} (was ${seq0})`);
check('the server log says once that the head marker lags', lag.lines.filter((l) => l.includes('ledger.head.json could not be written (ENOSPC)') && /lags behind the ledger/.test(l)).length === 1, lag.lines.join(' | ').slice(0, 300));
const doc = spawnSync(process.execPath, ['src/index.js', 'doctor'], { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
const headRow = (doc.stdout ?? '').split('\n').find((l) => l.includes('ledger head')) ?? '';
check('doctor warns that the head marker is 2 entries behind the ledger', /the head marker is 2 behind/.test(headRow) && !/matches the ledger/.test(headRow), headRow || (doc.stderr ?? '').slice(0, 200));
const vf = verifyLedgerFull();
check('verify_ledger: still ok, with head_marker_behind 2 and a warning that says so', vf.ok === true && vf.head_marker_behind === 2 && /head marker is 2 behind/.test(vf.warning ?? ''), JSON.stringify({ ok: vf.ok, behind: vf.head_marker_behind, warning: vf.warning }));
const lv = spawnSync(process.execPath, ['src/index.js', 'ledger', 'verify'], { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
check('`leeway-mcp ledger verify` says the head marker is 2 behind, not that it matches (exit 0)', lv.status === 0 && /head marker is 2 behind/.test(lv.stdout) && !/head marker matches/.test(lv.stdout), (lv.stdout + lv.stderr).slice(0, 300));
record({ valueUsd: 0.01, counterparty: 'lag.example', memo: 'three' });
check('the next spend writes the marker again (it catches up)', headSeq() === seq0 + 3, String(headSeq()));
check('… and verify_ledger reports it matching again (no head_marker_behind, no warning)', !('head_marker_behind' in verifyLedgerFull()) && !verifyLedgerFull().warning);
let held1 = 0;
fs.renameSync = (from, to) => { if (String(to) === headFile && held1++ < 3) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); return realRename(from, to); };
const brief = capture(() => record({ valueUsd: 0.01, counterparty: 'lag.example', memo: 'four' }));
restore();
check('a marker held open for a moment is retried and written (no ReferenceError, no lag)', !brief.error && headSeq() === seq0 + 4 && !brief.lines.some((l) => /is not defined/.test(l)), brief.error?.message ?? `${headSeq()} ${brief.lines.join(' | ').slice(0, 200)}`);

/* ---------- P3-7: a lock file that cannot be created ---------- */
const lockDir = path.join(dir, 'locked');
fs.mkdirSync(lockDir);
const lockFile = path.join(lockDir, 'thing.json.lock');
const realLink = fs.linkSync, realOpen = fs.openSync;
fs.linkSync = (from, to) => { if (String(to) === lockFile) throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); return realLink(from, to); };
fs.openSync = (f, ...rest) => { if (String(f) === lockFile) throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' }); return realOpen(f, ...rest); };
let lockErr = null;
try { withFileLock(() => 1, lockFile, { waitMs: 150 }); } catch (e) { lockErr = e; } finally { fs.linkSync = realLink; fs.openSync = realOpen; }
check('a lock file that cannot be created (permission denied) says so and names the folder, still as ELOCKBUSY', lockErr instanceof LockBusyError && lockErr.code === 'ELOCKBUSY' && /cannot be created \(EPERM, permission denied\)/.test(lockErr.message) && lockErr.message.includes(lockDir) && !/heartbeat is fresh/.test(lockErr.message), lockErr?.message);
check('after that, the lock works again in a writable folder', withFileLock(() => 42, lockFile, { waitMs: 1000 }) === 42);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
