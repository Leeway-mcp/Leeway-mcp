// The open items of the 1.9.0 red-team rounds 2 and 3 (D:/leeway-review/release-190/REDTEAM-2.md F4-F6, REDTEAM-3.md I-1,
// R-2), with the release-head review items they extend (P3-3 H2, P4-4, P4-5). Offline: every run uses its own scratch HOME
// with the default state paths, the one MCP server is started over stdio, and no token is real.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt190-open-'));
const SRC = path.resolve('src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const only = process.argv[2] ?? null; // run one section: F4, F5, F6, I-1, R-2
const section = (id) => !only || only === id;

// a clean environment: no LEEWAY_* from the runner, default state paths under a scratch home
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off' } };
}
const cli = (env, ...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env, encoding: 'utf8', timeout: 60000, input: '' });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'rt190-open', version: '1' });
  try {
    await client.connect(transport);
    await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err };
  } catch (e) { return { err: `${err}\n${e.message}` }; } finally { await client.close().catch(() => {}); }
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-600) }; }
}
const PASS = 'owner passphrase 4242';
const line = (text, re) => (String(text).match(re) ?? [''])[0].slice(0, 240);

/* ---------- F4 (P3-3 H2): "other owner states anchored" at every start and in doctor, not only at the anchoring one ---------- */
if (section('F4')) {
  const H = home('f4-moved');
  await serve(H.env); // the owner's install: anchored in the default state folder
  const moved = { ...H.env, LEEWAY_LEDGER: path.join(H.h, 'elsewhere', 'ledger.json') };
  fs.mkdirSync(path.join(H.h, 'elsewhere'), { recursive: true });
  const k = script(moved, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  const first = await serve(moved);
  check('F4: the anchoring start on the new folder warns (as before)', /WARNING: a new owner state was anchored for [^\n]*already has Leeway owner states anchored/.test(first.err), line(first.err, /WARNING: a new owner state[^\n]*/) || first.err.slice(-300));
  const again = await serve(moved);
  check('F4: a later start on the new folder warns again: anchored when other owner states already existed', /WARNING: this state folder [^\n]*when this OS user already had Leeway owner states anchored for [^\n]*\.leeway-mcp/.test(again.err), line(again.err, /WARNING: this state folder[^\n]*/) || again.err.slice(-300));
  const doc = cli(moved, 'doctor');
  check('F4: doctor: the owner trust row is `!` (not ✓) and names the other owner states', /! owner trust +[^\n]*confirmed \(first start\)[^\n]*already had Leeway owner states anchored/.test(doc.stdout), line(doc.stdout, /[^\n]*owner trust[^\n]*/) || k?.error);
  check('F4: ... with a fix that names LEEWAY_LEDGER and AGENT_PROOF', /LEEWAY_LEDGER, HOME and USERPROFILE settings[^\n]*AGENT_PROOF/.test(doc.stdout));

  // a confirmed key on the only state folder this OS user has: no such warning, a ✓ row
  const S = home('f4-single');
  fs.mkdirSync(S.d, { recursive: true });
  script(S.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  await serve(S.env);
  const s2 = await serve(S.env);
  const doc2 = cli(S.env, 'doctor');
  check('F4: one state folder only: no "other owner states" warning at a later start, and a ✓ owner trust row', !/already had Leeway owner states/.test(s2.err) && /✓ owner trust +[^\n]*confirmed \(first start\)/.test(doc2.stdout), line(doc2.stdout, /[^\n]*owner trust[^\n]*/));
  // a folder anchored first, another one later: the FIRST one is not flagged (the other state came after it)
  const B = home('f4-older');
  fs.mkdirSync(B.d, { recursive: true });
  script(B.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  await serve(B.env);
  await serve({ ...B.env, LEEWAY_LEDGER: path.join(B.h, 'later', 'ledger.json') });
  const doc3 = cli(B.env, 'doctor');
  check('F4: the folder anchored first stays ✓ when another state is anchored after it', /✓ owner trust +[^\n]*confirmed \(first start\)/.test(doc3.stdout), line(doc3.stdout, /[^\n]*owner trust[^\n]*/));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
