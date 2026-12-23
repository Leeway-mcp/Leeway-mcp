// Break Leeway round 1 regression test (19): intents.json uses the shared heartbeat lock (lockfile.js withFileLock), so a
// waiter never takes the lock from a live holder after 5 s and never removes a lock it does not own.
// Offline, mocks only: a throwaway ed25519 owner key made here, temp state, no network, nothing signed on chain.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';

const self = fileURLToPath(import.meta.url);
const mode = process.argv[2] || 'main';
const out = (o) => console.log('@@' + JSON.stringify(o));

function stateEnv(dir, extra = {}) {
  const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  return {
    ...keep, LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
    LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'),
    LEEWAY_POLICY_FILE: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
    LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
    LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
    LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_SANCTIONS: 'off',
    ...extra,
  };
}
function child(args, env) {
  const r = spawnSync(process.execPath, [self, ...args], { env, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) { console.error(r.stdout, r.stderr); throw new Error(`child ${args[0]} gave no result (exit ${r.status})`); }
  return JSON.parse(line.slice(2));
}

/* ---------------- children ---------------- */
if (mode === 'intents-lock') {
  const L = await import('../src/lockfile.js');
  L.LOCK.waitMs = 1500; // a short wait: the holder below stays live for the whole test
  const I = await import('../src/intents.js');
  const lock = process.env.LEEWAY_INTENTS + '.lock';
  // a live holder's lock (the parent process plays the holder): taken 6 s ago, heartbeat 6 s old, still in its critical section
  fs.writeFileSync(lock, JSON.stringify({ pid: Number(process.env.R1_HOLDER_PID), host: os.hostname(), token: 'holder-token', started: new Date(Date.now() - 6000).toISOString() }));
  const t = (Date.now() - 6000) / 1000; fs.utimesSync(lock, t, t);
  let ok = false, err = null;
  try { I.proposeIntent({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: ['0x1212121212121212121212121212121212121212'], max_total_usd: 5, max_per_tx_usd: 5, hours: 1, max_transactions: 1, purpose: 'test' }); ok = true; } catch (e) { err = e.message; }
  let holderToken = null;
  try { holderToken = JSON.parse(fs.readFileSync(lock, 'utf8')).token; } catch { /* gone */ }
  fs.rmSync(lock, { force: true });
  // with the holder gone, the same call goes through
  let after = false;
  try { I.proposeIntent({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: ['0x1212121212121212121212121212121212121212'], max_total_usd: 5, max_per_tx_usd: 5, hours: 1, max_transactions: 1, purpose: 'test' }); after = true; } catch (e) { err = err ?? e.message; }
  out({ waiterEnteredWhileHolderLive: ok, holderLockKept: holderToken === 'holder-token', err, after, lockLeft: fs.existsSync(lock) });
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-intents-lock-'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keyEnv = { LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), R1_OWNER_PRIV: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
const sub = (n) => { const d = path.join(root, n); fs.mkdirSync(d); return d; };
// 19: intents store lock is not taken from a live holder
{
  const d = sub('lock');
  const r = child(['intents-lock'], stateEnv(d, { ...keyEnv, R1_HOLDER_PID: String(process.pid) }));
  check('19: intents.js does not enter while a live holder (fresh 6 s old lock) holds it', r.waiterEnteredWhileHolderLive === false && /locked/.test(r.err ?? ''), r);
  check('19: and leaves the holder\'s lock in place', r.holderLockKept === true, r);
  check('19: control: once the holder is gone the same call goes through and releases its lock', r.after === true && r.lockLeft === false, r);
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} intents lock check(s) failed` : '\nall intents lock checks passed');
process.exit(failed ? 1 : 0);
