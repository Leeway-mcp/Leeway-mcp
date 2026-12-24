// A ledger line nested deeper than the stack allows (1.9.1; red team pkg07 B-1, rt-ledger F2, adapted to 1.9.x, which
// has no rotation): a well-formed JSON line nested about 150,000 deep is under the line cap and JSON.parse takes it, but
// the recursive entry hash and the canonical check (JSON.stringify) run out of stack. It must read as a broken line at its
// own entry, like any line whose hash does not match:
//   - verifyLedger() and verify_ledger (verifyLedgerFull) return ok: false at that entry, never a RangeError;
//   - a decision denies for that entry (the incremental cache is not left half-updated by a throw);
//   - `leeway-mcp ledger verify` exits 1 and names the entry;
//   - control: the same ledger without the deep line verifies.
// Offline; one child process per case, each with its own HOME, APPDATA, LOCALAPPDATA and TEMP under a temp folder.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const GENESIS = '0'.repeat(64);
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');
function chain(bodies, prev = GENESIS) {
  return bodies.map((b, i) => { const e = { seq: i + 1, ...b, prev }; e.hash = hashOf(e); prev = e.hash; return JSON.stringify(e); });
}

let passed = 0, failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${ok ? '' : `  · ${String(detail).slice(0, 600)}`}`); if (ok) passed++; else failed++; };

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-deep-line-'));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'));
function home(name, deepLine) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const dir = path.join(h, 'state');
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off', LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
  };
  for (const c of ['BASE', 'BASE_SEPOLIA', 'ETHEREUM']) env[`LEEWAY_RPC_${c}`] = 'http://127.0.0.1:9';
  const at = new Date().toISOString();
  const ok3 = chain([0, 1, 2].map((i) => ({ at, day: at.slice(0, 10), kind: 'policy_denied', action: 'x402', counterparty: 'a.example', reasons: [`deep-line ${i}`] })));
  const last = JSON.parse(ok3.at(-1));
  const lines = [...ok3];
  if (deepLine) lines.push(deepLine(at, last.hash));
  fs.writeFileSync(env.LEEWAY_LEDGER_LOG, lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'ledger.head.json'), JSON.stringify({ seq: 3, hash: last.hash, at }));
  return { h, env };
}
// runs `body` (an async function body with P = policy.js) in a child process and returns its JSON result
function inChild(H, body) {
  const f = path.join(H.h, 'run.mjs');
  fs.writeFileSync(f, `const P = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)});\nconst out = await (async () => { ${body} })();\nprocess.stdout.write('\\n' + JSON.stringify(out));\n`);
  const r = spawnSync(process.execPath, [f], { env: H.env, cwd: H.h, encoding: 'utf8', timeout: 120000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `exit ${r.status}: ${`${r.stdout}${r.stderr}`.slice(-800)}` }; }
}
const PROBE = "let v, f, d; try { v = P.verifyLedger(); } catch (e) { v = { threw: `${e.name}: ${e.message}`.slice(0, 120) }; } try { f = P.verifyLedgerFull(); } catch (e) { f = { threw: `${e.name}: ${e.message}`.slice(0, 120) }; } try { d = P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }); } catch (e) { d = { threw: `${e.name}: ${e.message}`.slice(0, 120) }; } return { v: { ok: v.ok, firstBadSeq: v.firstBadSeq, error: v.error, threw: v.threw }, f: { ok: f.ok, firstBadSeq: f.firstBadSeq, threw: f.threw }, d: { decision: d.decision, reasons: (d.reasons ?? []).join('; ').slice(0, 300), threw: d.threw } };";
const S = (x) => JSON.stringify(x);

try {
  const depth = 150_000;
  const deep = (at, prev) => `{"seq":4,"at":"${at}","kind":"policy_denied","x":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)},"prev":"${prev}","hash":"${GENESIS}"}`;
  // the deep line's own hash field: the canonical check runs JSON.stringify on it too, so both checks are covered whether
  // or not the hash compare is reached first
  check('control: the deep line is under the 1 MiB line cap', Buffer.byteLength(deep(new Date().toISOString(), GENESIS)) < (1 << 20));

  const C = home('control', null);
  const rc = inChild(C, PROBE);
  check('control: the same ledger without the deep line verifies, and a $0.50 spend is allowed', rc.v?.ok === true && rc.f?.ok === true && rc.d?.decision === 'allow', S(rc));

  const H = home('deep', deep);
  const r = inChild(H, PROBE);
  check('verifyLedger() on a line nested beyond the stack: no exception, it fails at that entry (4) as a hash mismatch', r.v && !r.v.threw && r.v.ok === false && r.v.firstBadSeq === 4 && /hash does not match/.test(String(r.v.error)), S(r.v ?? r));
  check('verify_ledger (verifyLedgerFull) names the same entry', r.f && !r.f.threw && r.f.ok === false && r.f.firstBadSeq === 4, S(r.f ?? r));
  check('a decision denies, for that entry (no exception, the cache is not left half-updated)', r.d && !r.d.threw && r.d.decision === 'deny' && /entry 4\b/.test(r.d.reasons), S(r.d ?? r));

  const H2 = home('cli', deep);
  const cli = spawnSync(process.execPath, [path.join(SRC, 'index.js'), 'ledger', 'verify'], { env: H2.env, cwd: H2.h, encoding: 'utf8', timeout: 120000 });
  const all = `${cli.stdout}${cli.stderr}`;
  check('`leeway-mcp ledger verify` exits 1 and names entry 4, with no RangeError', cli.status === 1 && /\b4\b/.test(all) && !/RangeError|Maximum call stack/.test(all), `${cli.status} ${all.slice(-500)}`);
} finally {
  fs.rmSync(ROOT, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
