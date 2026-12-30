// Engine parity: the browser bundle (site/app/engine/leeway-engine.js) and leeway-mcp's own server/src give the same
// decisions. Every case is a configuration (LEEWAY_* settings) and a list of operations (payments, clock moves,
// approvals asked, decided and used, sessions, grants, policy changes); each runs once in a child process against
// server/src (parity-child.mjs, scratch state folder) and once in memory against the bundle, and the two result lists
// must be equal: decision, every reason, remaining budget, which grant or session covered it, approval answers.
// Offline. Needs server/node_modules (viem, which policyfile.js imports).
//
//   node site/app/engine/test/parity.test.mjs [--cases N] [--seed S]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from './parity-driver.mjs';
import { directed, makeCase } from './parity-cases.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..');
const SRC = process.env.LEEWAY_ENGINE_SERVER_SRC || path.join(ROOT, 'server', 'src');
const { createEngine, ENGINE } = await import(pathToFileURL(path.join(HERE, '..', 'leeway-engine.js')).href);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const CASES = Number(arg('--cases', 48));
const SEED = String(arg('--seed', 'parity-1'));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 1500)}` : ''}`); if (cond) passed++; else failed++; };

function childEnv(dir, env) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  const h = path.join(dir, 'home');
  fs.mkdirSync(h, { recursive: true });
  return { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(h, '.config'), XDG_STATE_HOME: path.join(h, '.local', 'state'), TEMP: dir, TMP: dir, TMPDIR: dir, ...env };
}
function runServer(c, i, root) {
  const dir = path.join(root, `c${i}`);
  fs.mkdirSync(dir, { recursive: true });
  const opsFile = path.join(dir, 'ops.json');
  fs.writeFileSync(opsFile, JSON.stringify({ start: c.start, ops: c.ops }));
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(HERE, 'parity-child.mjs')], { env: { ...childEnv(dir, c.env), PARITY_SRC: SRC, PARITY_OPS: opsFile }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', errText = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { errText += d; });
    const timer = setTimeout(() => p.kill(), 120_000);
    p.on('close', () => { clearTimeout(timer); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ error: `${out}${errText}`.slice(-1500) }); } });
  });
}
function runBundle(c, i) {
  const e = createEngine({ env: c.env, now: c.start, seed: `case-${i}` });
  const C = e.mod('node:crypto');
  const privateKey = (b64) => C.createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' });
  return run({ P: e.policy, A: e.approvals, O: e.owner, setNow: (t) => { e.clock.t = t; }, privateKey }, c.ops);
}
// the first operation where the two runs differ, for the failure message
function firstDiff(a, b, ops) {
  if (!Array.isArray(a) || !Array.isArray(b)) return `server: ${JSON.stringify(a).slice(0, 900)} | bundle: ${JSON.stringify(b).slice(0, 300)}`;
  for (let k = 0; k < Math.max(a.length, b.length); k++) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return `op ${k} ${JSON.stringify(ops[k])}\n   server: ${JSON.stringify(a[k])}\n   bundle: ${JSON.stringify(b[k])}`;
  return 'same';
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-engine-parity-'));
console.log(`engine ${ENGINE.version} (sources ${ENGINE.sourceHash.slice(0, 12)}), server/src: ${SRC}`);
const cases = [...directed(), ...Array.from({ length: CASES }, (_, i) => ({ name: `random case ${i + 1} (seed ${SEED}/${i})`, ...makeCase(`${SEED}/${i}`) }))];
const results = new Array(cases.length);
let next = 0;
const worker = async () => { while (next < cases.length) { const i = next++; results[i] = await runServer(cases[i], i, root); } };
await Promise.all(Array.from({ length: Math.max(2, Math.min(6, os.cpus().length || 2)) }, worker));
let decisions = 0;
const seen = { allow: 0, needs_approval: 0, deny: 0 };
for (let i = 0; i < cases.length; i++) {
  const c = cases[i];
  const server = results[i];
  const bundle = runBundle(c, i);
  if (Array.isArray(server)) for (const r of server) if (r?.decision) { decisions++; seen[r.decision]++; }
  check(`${c.name}: ${c.ops.length} operations, same results`, Array.isArray(server) && JSON.stringify(server) === JSON.stringify(bundle), firstDiff(server, bundle, c.ops));
}
check(`the cases reach every decision (allow ${seen.allow}, needs_approval ${seen.needs_approval}, deny ${seen.deny}; ${decisions} in all)`, seen.allow > 20 && seen.needs_approval > 20 && seen.deny > 5);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* left for inspection */ }
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
