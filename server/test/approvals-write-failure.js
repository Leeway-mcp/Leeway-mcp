// A store that cannot be written when an approval is used (hands-on review 1.5.0, P2-1 and P3-7). Offline.
// consume() writes approval_used to the ledger first (the single-use record), then approvals.json. When that second write
// fails (read-only, held open by another program, a full disk), the use stands: consume() lets the spend go ahead, the
// approval reads as used and is never used twice, and the server log says which file was not updated. Also: the write
// errors tell a read-only file from one held open, a lock file that cannot be created names the folder, and a ledger head
// marker that could not be written is said once in the log and shown by doctor while it lags (P3-10).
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
const { withFileLock, LockBusyError } = await import('../src/lockfile.js');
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
const { record } = await import('../src/policy.js');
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
record({ valueUsd: 0.01, counterparty: 'lag.example', memo: 'three' });
check('the next spend writes the marker again (it catches up)', headSeq() === seq0 + 3, String(headSeq()));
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
