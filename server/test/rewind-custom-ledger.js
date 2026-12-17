// Custom ledger path (1.5.3): with LEEWAY_LEDGER or LEEWAY_LEDGER_LOG set, the 1.5.2 rewind defense (the ledger head and
// owner state copies outside the state folder, the owner state checked against the ledger) is off. That used to be said
// only in the docs; now every server start says it (stdio, HTTP and the firewall proxy), with or without an owner key and
// with or without the LEEWAY_OWNER_PUBKEY pin, and doctor has a `!` row. The default path says nothing of the kind.
// Offline; every run uses its own scratch HOME.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rewind-custom-'));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  const env = { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  for (const [k, v] of Object.entries(extra)) env[k] = typeof v === 'function' ? v(h) : v;
  return { h, env };
}
const LINE = /rewind protection off: custom ledger path \((LEEWAY_LEDGER[^)]*)\)/;
async function serveStdio(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'rewind-custom', version: '1' });
  try { await client.connect(transport); await client.callTool({ name: 'my_budget', arguments: {} }); await new Promise((ok) => setTimeout(ok, 300)); }
  catch (e) { err += `\n${e.message}`; } finally { await client.close().catch(() => {}); }
  return err;
}
// starts a long-running entry point, collects stderr until `done` matches (or 20 s), then stops it
function serveUntil(env, args, done) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['src/index.js', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const finish = () => { clearTimeout(t); p.kill(); resolve(out); };
    const t = setTimeout(finish, 20000);
    const on = (b) => { out += b; if (done.test(out)) setTimeout(finish, 200); };
    p.stdout.on('data', on); p.stderr.on('data', on);
    p.on('exit', () => { clearTimeout(t); resolve(out); });
  });
}
const custom = (h) => path.join(h, 'state', 'ledger.jsonl');

/* ---------- stdio ---------- */
{
  const H = home('stdio-log', { LEEWAY_LEDGER_LOG: custom });
  const err = await serveStdio(H.env);
  const m = LINE.exec(err);
  check('stdio, LEEWAY_LEDGER_LOG set, no owner key: the start says "rewind protection off: custom ledger path (LEEWAY_LEDGER_LOG)" as a WARNING', Boolean(m) && m[1] === 'LEEWAY_LEDGER_LOG' && /WARNING: rewind protection off/.test(err), (err.match(/[^\n]*rewind protection[^\n]*/) ?? [err.slice(-300)])[0]);
  check('... and says what is off and what closes it', /not detected after a restart/.test(err) && /docs\/ISOLATION\.md/.test(err));
}
{
  const H = home('stdio-ledger', { LEEWAY_LEDGER: (h) => path.join(h, 'state', 'ledger.json') });
  const err = await serveStdio(H.env);
  check('stdio, only LEEWAY_LEDGER set: the same line names LEEWAY_LEDGER', LINE.exec(err)?.[1] === 'LEEWAY_LEDGER', (err.match(/[^\n]*rewind protection[^\n]*/) ?? [''])[0]);
}
{
  const H = home('stdio-both', { LEEWAY_LEDGER: (h) => path.join(h, 'state', 'ledger.json'), LEEWAY_LEDGER_LOG: custom });
  const err = await serveStdio(H.env);
  check('stdio, both set: the line names both', LINE.exec(err)?.[1] === 'LEEWAY_LEDGER, LEEWAY_LEDGER_LOG', (err.match(/[^\n]*rewind protection[^\n]*/) ?? [''])[0]);
  check('... said once per start', (err.match(/rewind protection off/g) ?? []).length === 1);
}
{
  const H = home('stdio-default');
  const err = await serveStdio(H.env);
  check('stdio, default ledger path: no such line', !/rewind protection off/.test(err) && !/refusing to start/.test(err), err.slice(-200));
  const doc = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: H.env, encoding: 'utf8', timeout: 60000 });
  check('doctor, default path: no rewind-protection row; the ledger head copy row is ✓', !/rewind protection off/.test(doc.stdout) && /✓ ledger head copy/.test(doc.stdout), (doc.stdout.match(/[^\n]*ledger head copy[^\n]*/) ?? [''])[0]);
}

/* ---------- doctor ---------- */
{
  const H = home('doctor', { LEEWAY_LEDGER_LOG: custom });
  await serveStdio(H.env);
  const doc = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: H.env, encoding: 'utf8', timeout: 60000 });
  check('doctor, custom ledger path: a `!` row "ledger head copy: rewind protection off: custom ledger path (LEEWAY_LEDGER_LOG)"', /! ledger head copy +rewind protection off: custom ledger path \(LEEWAY_LEDGER_LOG\)/.test(doc.stdout), (doc.stdout.match(/[^\n]*rewind protection[^\n]*/) ?? [doc.stdout.slice(-300)])[0]);
}

/* ---------- HTTP and the firewall proxy ---------- */
{
  const H = home('http', { LEEWAY_LEDGER_LOG: custom, LEEWAY_HTTP_TOKEN: 'x'.repeat(40) });
  const out = await serveUntil(H.env, ['http', '--port', '0', '--host', '127.0.0.1'], /rewind protection off|listening|refusing/);
  check('HTTP mode, custom ledger path: the same line at start', LINE.exec(out)?.[1] === 'LEEWAY_LEDGER_LOG', out.split('\n').filter((l) => /WARNING|refusing|listening/.test(l)).join(' | ').slice(0, 300));
}
{
  const H = home('proxy', { LEEWAY_LEDGER_LOG: custom });
  // a chain stub that answers eth_chainId for base-sepolia (84532), so the firewall starts
  const rpc = http.createServer((q, r) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { let id = 1; try { id = JSON.parse(b).id ?? 1; } catch { /* */ } r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x14a34' })); }); });
  await new Promise((ok) => rpc.listen(0, '127.0.0.1', ok));
  const out = await serveUntil(H.env, ['proxy', '--upstream', `http://127.0.0.1:${rpc.address().port}/`, '--chain', 'base-sepolia', '--port', String(20000 + Math.floor(Math.random() * 20000))], /rewind protection off|listening|refusing/);
  rpc.close();
  check('firewall proxy, custom ledger path: the same line at start', LINE.exec(out)?.[1] === 'LEEWAY_LEDGER_LOG', out.split('\n').filter((l) => /WARNING|refusing|listening/.test(l)).join(' | ').slice(0, 300));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} custom-ledger checks FAILED` : `\nall ${passed} custom-ledger checks passed`);
process.exit(failed ? 1 : 0);
