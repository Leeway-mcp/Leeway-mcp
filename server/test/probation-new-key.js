// What an owner key created now gets at the next start, as every owner-facing text says it, checked against what the
// server then enforces (wave 6 probation-message investigation). On a brand-new state folder 1.9.1's `owner-key init`
// printed "NOTE: probation. Leeway already ran on this state folder without an owner key…", while the first server start
// confirmed the key (my_budget: confirmed, first-start, probation false) and `resume` signed with it worked: the message
// was wrong, the state was right (a key that exists before the first start is confirmed by design, docs/AGENT_PROOF.md).
// 1.10 fixed the init NOTE (test/ux190-owner-ux.js L1, against doctor). The stop advice (`leeway-mcp stop`, `resume`
// without a key, doctor's stop switch row) kept the same mistake: on a folder no server had anchored yet it said "an owner
// key created now starts on probation, because Leeway already ran on this state folder" and sent the owner to `setup` on a
// fresh folder, while a key created there is confirmed at the next start and lifts the stop.
// Every scenario runs the real CLI and a real server start (MCP stdio, my_budget) on its own scratch HOME and state folder:
//   fresh     a stop before the first start: the advice names `owner-key init` (confirmed at the next start), not
//             probation; init prints no NOTE; the start confirms the key; `resume` with the passphrase lifts the stop
//   used      a server start without a key, then a stop: the advice says a new key starts on probation; init prints the
//             NOTE; the start puts the key on probation; `resume` is refused (the security meaning is kept)
//   unit      resumeAdvice with newKey 'confirmed' / 'probation' / null, and the pre-1.13 anchoredUnkeyed form
// Offline (the chain stub answers nothing is needed here; no network), fake terminal for the passphrase prompts.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-newkey-'));
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
const STUB = pathToFileURL(path.resolve('test/fixtures/chain-stub.mjs')).href;
const PASS = 'a long owner passphrase for this suite';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function scratch(name) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Roaming', 'AppData/Local', 'Temp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'Temp'), TMP: path.join(h, 'Temp'), TMPDIR: path.join(h, 'Temp'), XDG_CONFIG_HOME: path.join(h, '.config'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' } };
}
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', STUB, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 90000, input: '' });
function ttyRun(args, env, steps, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', STUB, '--import', FAKE_TTY, 'src/index.js', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', seen = 0;
    const q = [...steps];
    const pump = () => {
      const all = stdout + stderr;
      while (q.length && q[0][0].test(all.slice(seen))) { const [re, a] = q.shift(); const m = re.exec(all.slice(seen)); seen += m.index + m[0].length; child.stdin.write(`${a}\n`); }
      if (!q.length) child.stdin.end();
    };
    child.stdout.on('data', (b) => { stdout += b; pump(); });
    child.stderr.on('data', (b) => { stderr += b; pump(); });
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
}
// a real server start (it anchors the owner state), and what my_budget says about the owner
async function start(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', STUB, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'newkey', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    return { owner: JSON.parse(r.content?.[0]?.text ?? '{}').owner ?? null, err };
  } catch (e) { return { owner: null, err: `${err}\n${e.message}` }; } finally { await client.close().catch(() => {}); }
}
const initKey = (H) => ttyRun(['owner-key', 'init'], H.env, [[/passphrase[^\n]*: ?$/m, PASS], [/Repeat it: ?$/m, PASS]]);
const resume = (H) => ttyRun(['resume'], H.env, [[/Owner passphrase[^\n]*: ?$/m, PASS]]);
const PROB_RE = /starts on probation, because Leeway already ran on this state folder/;
const CONF_RE = /[Nn]othing has started on this state folder yet, so an owner key created now in your own terminal \(`leeway-mcp owner-key init`\) is confirmed at the next server start/;

console.log('-- fresh: a stop before the first start');
{
  const F = scratch('fresh');
  const st = cli(F.env, 'stop', '--reason', 'before the first start');
  check('fresh: the stop is written', st.status === 0 && /ledger entry \d+/.test(st.stdout), st.stderr);
  check('fresh: the stop advice names owner-key init (confirmed at the next start), and never says a new key starts on probation', CONF_RE.test(st.stdout) && !PROB_RE.test(st.stdout) && !/Leeway already ran/.test(st.stdout) && /The ways out: that owner key, or run `npx -y leeway-mcp setup`/.test(st.stdout), st.stdout.slice(-700));
  const rs0 = cli(F.env, 'resume');
  check('fresh: resume without a key is refused, and says the same (no probation claim)', rs0.status === 1 && /resume refused: no owner key/.test(rs0.stderr) && CONF_RE.test(rs0.stderr) && !PROB_RE.test(rs0.stderr), rs0.stderr.slice(-600));
  const dr = cli(F.env, 'doctor').stdout;
  const lines = dr.split('\n'), at = lines.findIndex((l) => /stop switch/.test(l));
  const row = at < 0 ? '' : lines.slice(at, at + 2).join(' ');
  check("fresh: doctor's stop switch row (its fix line) says the same", /stop switch/.test(row) && /fix: /.test(row) && CONF_RE.test(row) && !PROB_RE.test(dr), row.slice(0, 600));
  const fi = await initKey(F);
  check('fresh: owner-key init prints no probation NOTE', /Owner key created/.test(fi.stdout) && !/NOTE: probation/.test(fi.stdout), fi.stdout.slice(-400));
  const s1 = await start(F.env);
  check('fresh: the first server start confirms the key (my_budget: confirmed, first-start, probation false), as the texts said', s1.owner?.label === 'confirmed' && s1.owner?.via === 'first-start' && s1.owner?.probation === false, JSON.stringify(s1.owner) + s1.err.slice(-300));
  const rs = await resume(F);
  check('fresh: resume signed with that key lifts the stop', rs.status === 0 && /resumed: spending follows the limits/.test(rs.stdout), `${rs.status} ${rs.stdout.slice(-200)} ${rs.stderr.slice(-300)}`);
}

console.log('-- fresh, no stop: the creative\'s 1.9.1 sequence (owner-key init first, then the first start)');
{
  const N = scratch('init-first');
  const ni = await initKey(N);
  const s1 = await start(N.env);
  check('init first: no NOTE, and the start confirms the key (the NOTE and the state agree)', !/NOTE: probation/.test(ni.stdout) && s1.owner?.label === 'confirmed' && s1.owner?.probation === false, `${ni.stdout.slice(-300)} ${JSON.stringify(s1.owner)}`);
}

console.log('-- used: a server start without a key, then a stop');
{
  const U = scratch('used');
  const s0 = await start(U.env);
  check('used: (setup) the first start runs without an owner key', s0.owner == null || s0.owner.label === 'none' || s0.owner.probation === false, JSON.stringify(s0.owner));
  const st = cli(U.env, 'stop', '--reason', 'after a start');
  check('used: the stop advice says a key created now starts on probation (unchanged), not that it would be confirmed', st.status === 0 && PROB_RE.test(st.stdout) && !CONF_RE.test(st.stdout), st.stdout.slice(-600));
  const ui = await initKey(U);
  check('used: owner-key init prints the probation NOTE', /NOTE: probation/.test(ui.stdout), ui.stdout.slice(-400));
  const s1 = await start(U.env);
  check('used: the next start puts the key on probation (my_budget: unconfirmed, probation true), as the texts said', s1.owner?.label === 'unconfirmed' && s1.owner?.probation === true, JSON.stringify(s1.owner) + s1.err.slice(-300));
  const rs = await resume(U);
  check('used: resume signed with the key on probation is refused, the stop stays', rs.status === 1 && /on probation/.test(rs.stderr) && !/resumed:/.test(rs.stdout), `${rs.status} ${rs.stdout.slice(-200)} ${rs.stderr.slice(-300)}`);
}

console.log('-- unit: resumeAdvice');
{
  const { resumeAdvice, NEW_KEY_PROBATION, NEW_KEY_CONFIRMED } = await import('../src/stopadvice.js');
  const c = resumeAdvice({ newKey: 'confirmed' }), p = resumeAdvice({ newKey: 'probation' }), n = resumeAdvice({}), legacy = resumeAdvice({ anchoredUnkeyed: true });
  check("resumeAdvice: 'confirmed' names the new key as a way out, 'probation' says it is not, null says neither", c.dead && c.text.includes(NEW_KEY_CONFIRMED[0].toUpperCase() + NEW_KEY_CONFIRMED.slice(1)) && !c.text.includes(NEW_KEY_PROBATION.slice(1)) && p.text.includes(NEW_KEY_PROBATION.slice(1)) && !p.text.includes(NEW_KEY_CONFIRMED.slice(1)) && !n.text.includes(NEW_KEY_PROBATION.slice(1)) && !n.text.includes(NEW_KEY_CONFIRMED.slice(1)), JSON.stringify([c.text, p.text, n.text]).slice(0, 600));
  check('resumeAdvice: the pre-1.13 anchoredUnkeyed: true still reads as probation', legacy.text === p.text);
  const t = resumeAdvice({ newKey: 'confirmed', until: '2030-01-01T00:00:00.000Z' });
  check("resumeAdvice: a timed stop with 'confirmed' says it lifts itself and names the new key", /lifts itself/.test(t.text) && t.text.includes(NEW_KEY_CONFIRMED.slice(1)), t.text);
}

try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a temp folder left behind */ }
console.log(failed ? `\n${failed} FAILED (${passed + failed} checks)` : `\nall passed (${passed} checks)`);
process.exitCode = failed ? 1 : 0;
