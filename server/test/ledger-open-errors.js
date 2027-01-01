// A ledger file that exists but cannot be opened (EACCES, EBUSY: another process holds it, or its permissions changed) is
// never read as an empty ledger. Every spend is refused with the reason, nothing is appended to it, my_budget says what
// was spent is unknown (never "$0 spent"), the server does not crash, and once the file can be read again everything
// works as before. A missing file is still an empty ledger (a first start). Offline: the fault is a preload
// (test/fixtures/ledger-open-fault.mjs), the chain is test/fixtures/chain-stub.mjs, the upstream a local HTTP server.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const FAULT = pathToFileURL(path.join(HERE, 'fixtures', 'ledger-open-fault.mjs')).href;
const STUB = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const M = 'api.example.com', OTHER = 'other.example.com';

/* ---------- child: the owner state at a start (evaluateOwnerState), one step per process ---------- */
if (process.argv[2] === 'owner') {
  const O = await import(pathToFileURL(path.join(HERE, '..', 'src', 'ownerstate.js')).href);
  const step = process.argv[3], out = { step };
  if (step === 'init') { const owner = await import(pathToFileURL(path.join(HERE, '..', 'src', 'owner.js')).href); owner.initOwnerKey('owner pass phrase'); out.ok = true; }
  else {
    try {
      const ev = O.evaluateOwnerState({ write: true });
      out.accepted = ev.accepted?.limits?.perTxLimitUsd; out.effective = ev.effective?.limits?.perTxLimitUsd;
      out.held = (ev.held ?? ev.recordedHeld ?? []).map((h) => (h.items ?? []).join('; '));
      out.warnings = ev.warnings ?? [];
    } catch (e) { out.threw = e.message; }
  }
  const dir = path.join(process.env.HOME, '.leeway-mcp');
  out.files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /owner/.test(n)) : [];
  console.log('RESULT ' + JSON.stringify(out));
  process.exit(0);
}

/* ---------- child: spend decisions in one process ---------- */
if (process.argv[2] === 'child') {
  const P = await import(pathToFileURL(path.join(HERE, '..', 'src', 'policy.js')).href);
  const phase = process.argv[3];
  const q = (v, merchant = OTHER) => { try { const r = P.evaluate({ valueUsd: v, merchant, recipients: [] }); return { d: r.decision, r: (r.reasons ?? []).join('; ') }; } catch (e) { return { threw: e.message }; } };
  const reserve = (v) => { try { const r = P.reserveSpend({ decision: 'allow', reasons: ['within all limits'], counterparty: OTHER }, v); const out = { d: r.policy?.decision, claim: Boolean(r.claim), r: (r.policy?.reasons ?? []).join('; ') }; if (r.claim) { try { P.releaseClaim(r.claim); } catch { /* best effort */ } } return out; } catch (e) { return { threw: e.message }; } };
  const budget = () => { try { const b = P.agentBudget(null); return { spent: b.spentTodayUsd, remaining: b.remainingTodayUsd }; } catch (e) { return { threw: e.message }; } };
  const rec = () => { try { P.record({ valueUsd: 1, counterparty: OTHER, memo: 'while unreadable', policy: { decision: 'allow' } }); return 'recorded'; } catch (e) { return `threw: ${e.message}`; } };
  const battery = () => ({ small: q(5), reserve: reserve(5), budget: budget(), live: (() => { const l = P.ledgerLive(); return { ok: l.ok, error: l.error }; })() });
  const out = { phase };
  if (phase === 'fill' || phase === 'same') {
    const now = Date.now();
    for (let i = 0; i < 2; i++) P.record({ valueUsd: 20, counterparty: M, memo: `fill ${i}`, policy: { decision: 'allow' }, now: now - 60_000 * (i + 1) });
    out.readable = battery();
  }
  if (phase === 'same') {
    globalThis.__faultOn = true;
    out.faulted = battery();
    out.faultedRecord = rec();
    globalThis.__faultOn = false;
    out.after = battery();
  }
  if (phase === 'fresh') {
    out.faulted = battery();
    out.faultedRecord = rec();
    fs.rmSync(process.env.FAULT_FLAG, { force: true });
    out.after = battery();
  }
  console.log('RESULT ' + JSON.stringify(out));
  process.exit(0);
}

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (!cond) failed++; };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ledgeropen-'));
const scratch = (label, extra = {}) => {
  const S = path.join(root, label);
  for (const d of ['home', 'AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(S, d), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  return {
    S,
    env: {
      ...env, HOME: path.join(S, 'home'), USERPROFILE: path.join(S, 'home'), APPDATA: path.join(S, 'AppData/Roaming'), LOCALAPPDATA: path.join(S, 'AppData/Local'), TEMP: path.join(S, 'tmp'), TMP: path.join(S, 'tmp'), TMPDIR: path.join(S, 'tmp'),
      LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
      FAULT_LEDGER: path.join(S, 'home', '.leeway-mcp', 'ledger.jsonl'), FAULT_FLAG: path.join(S, 'fault'), FAULT_CODE: 'EACCES', ...extra,
    },
  };
};
const child = (env, phase, mode = 'child') => {
  const r = spawnSync(process.execPath, ['--import', FAULT, fileURLToPath(import.meta.url), mode, phase], { env, encoding: 'utf8', timeout: 60_000 });
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
  return line ? JSON.parse(line.slice(7)) : { error: `${r.status} ${(r.stderr || '').slice(-800)}` };
};
const UNREADABLE = /the spend ledger cannot be read \((EACCES|EBUSY)/;
const refused = (x) => x && x.d === 'deny' && UNREADABLE.test(x.r);

/* ---------- 1. the ledger file only, in the same process, then readable again ---------- */
for (const code of ['EACCES', 'EBUSY']) {
  const { env } = scratch(`same-${code}`, { FAULT_CODE: code });
  const o = child(env, 'same');
  check(`[same process, ${code}] readable: $5 allowed, $40 spent`, o.readable?.small?.d === 'allow' && o.readable?.budget?.spent === 40, JSON.stringify(o.readable ?? o));
  check(`[same process, ${code}] unreadable: evaluate refuses with the reason`, refused(o.faulted?.small), JSON.stringify(o.faulted?.small));
  check(`[same process, ${code}] unreadable: reserveSpend refuses, no claim`, refused(o.faulted?.reserve) && !o.faulted.reserve.claim, JSON.stringify(o.faulted?.reserve));
  check(`[same process, ${code}] unreadable: my_budget says the ledger cannot be read (never $0 spent)`, UNREADABLE.test(o.faulted?.budget?.threw ?? '') && /unknown/.test(o.faulted.budget.threw), JSON.stringify(o.faulted?.budget));
  check(`[same process, ${code}] unreadable: ledgerLive reports it`, o.faulted?.live?.ok === false && UNREADABLE.test(o.faulted.live.error ?? ''), JSON.stringify(o.faulted?.live));
  // a spend that happened meanwhile (already signed) is never lost: it waits in the pending-spend journal
  check(`[same process, ${code}] unreadable: a spend recorded meanwhile is kept (the pending-spend journal)`, o.faultedRecord === 'recorded', o.faultedRecord);
  check(`[same process, ${code}] readable again: $5 allowed, $41 spent (the kept $1 included), the ledger verifies`, o.after?.small?.d === 'allow' && o.after?.budget?.spent === 41 && o.after?.live?.ok === true, JSON.stringify(o.after));
}

/* ---------- 2. the ledger, its head marker and the head copies outside the state folder, in a fresh process ---------- */
{
  const { env } = scratch('fresh-all', { FAULT_ALSO: 'ledger.head.json', FAULT_RE: '^anchor-.*\\.json$' });
  const f = child(env, 'fill');
  check('[fresh, all copies] filled while readable ($40)', f.readable?.budget?.spent === 40, JSON.stringify(f));
  fs.writeFileSync(env.FAULT_FLAG, '');
  const o = child(env, 'fresh');
  check('[fresh, all copies] unreadable: evaluate refuses with the reason (it was allowed in 1.14.0 before this fix)', refused(o.faulted?.small), JSON.stringify(o.faulted?.small ?? o));
  check('[fresh, all copies] unreadable: reserveSpend refuses, no claim', refused(o.faulted?.reserve) && !o.faulted.reserve.claim, JSON.stringify(o.faulted?.reserve));
  check('[fresh, all copies] unreadable: my_budget says the ledger cannot be read', UNREADABLE.test(o.faulted?.budget?.threw ?? ''), JSON.stringify(o.faulted?.budget));
  check('[fresh, all copies] unreadable: a spend recorded meanwhile is kept (the pending-spend journal)', o.faultedRecord === 'recorded', o.faultedRecord);
  check('[fresh, all copies] readable again: $5 allowed, $41 spent (the kept $1 included), the ledger verifies', o.after?.small?.d === 'allow' && o.after?.budget?.spent === 41 && o.after?.live?.ok === true, JSON.stringify(o.after));
}

/* ---------- 3. the owner state at a start while the ledger cannot be read (with an owner key, a held loosening) ---------- */
{
  const { S, env } = scratch('owner', { LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '5' });
  delete env.LEEWAY_UNKEYED_OWNER;
  env.LEEWAY_OWNER_KEY_FILE = path.join(S, 'owner-key.json');
  child(env, 'init', 'owner');
  const a = child(env, 'anchor', 'owner');
  check('[owner state] anchored at $5 per transaction', a.accepted === 5 && a.effective === 5, JSON.stringify(a));
  env.LEEWAY_PER_TX_LIMIT_USD = '9';
  const h = child(env, 'held', 'owner');
  check('[owner state] a start with $9 holds the loosening', h.accepted === 5 && h.effective === 5 && h.held.some((x) => /5 -> 9/.test(x)), JSON.stringify(h));
  const ownerFile = path.join(env.HOME, '.leeway-mcp', 'ledger.owner.jsonl');
  const before = fs.readFileSync(ownerFile, 'utf8');
  fs.writeFileSync(env.FAULT_FLAG, '');
  const f = child(env, 'fault', 'owner');
  check('[owner state] a start while the ledger cannot be read refuses, with the reason', /cannot be read \(EACCES\)/.test(f.threw ?? '') && /nothing was moved or anchored/.test(f.threw ?? ''), JSON.stringify(f));
  check('[owner state] ... nothing moved aside, nothing anchored (the file is unchanged)', !f.files.some((n) => /unrecorded/.test(n)) && fs.readFileSync(ownerFile, 'utf8') === before, JSON.stringify(f.files));
  fs.rmSync(env.FAULT_FLAG, { force: true });
  for (const n of [1, 2]) {
    const r = child(env, 'after', 'owner');
    check(`[owner state] readable again (start ${n}): $5 in force, the $9 change still held, no mismatch`, r.accepted === 5 && r.effective === 5 && r.held.some((x) => /5 -> 9/.test(x)) && !r.threw, JSON.stringify(r));
  }
}

/* ---------- 4. a missing ledger is still a first start ---------- */
{
  const { env } = scratch('missing');
  const o = child(env, 'fresh');
  check('[missing ledger] an empty ledger: $5 allowed, $0 spent', o.faulted?.small?.d === 'allow' && o.faulted?.budget?.spent === 0, JSON.stringify(o.faulted ?? o));
}

/* ---------- 5. the Firewall and the MCP server, every copy unreadable ---------- */
{
  const { env } = scratch('e2e', { FAULT_ALSO: 'ledger.head.json', FAULT_RE: '^anchor-.*\\.json$', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000' });
  env.LEEWAY_AGENT_KEY_FILE = path.join(root, 'e2e', 'no-agent-key.json');
  const SENDER = '0x9999999999999999999999999999999999999999', RECIP = '0x1234567890123456789012345678901234567890';
  const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16); // ETH at $3000 in the stub
  const seen = [];
  const answer = (j) => ({ eth_chainId: { result: '0x14a34' }, eth_call: { result: '0x' + '00'.repeat(31) + '2a' }, eth_getBalance: { result: '0xde0b6b3a7640000' }, eth_sendTransaction: { result: '0x' + 'aa'.repeat(32) }, eth_estimateGas: { result: '0x5208' }, eth_gasPrice: { result: '0x1' } }[j.method] ?? { result: null });
  const up = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const j = JSON.parse(b); seen.push(j.method); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...answer(j) })); }); });
  await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
  const UP = `http://127.0.0.1:${up.address().port}`;
  const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const startProxy = (port) => new Promise((ok, no) => {
    const c = spawn(process.execPath, ['--import', STUB, '--import', FAULT, SERVER, 'proxy', '--upstream', UP, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const st = { child: c, err: '' };
    const t = setTimeout(() => no(new Error(`proxy did not start: ${st.err.slice(-800)}`)), 40_000);
    c.stderr.on('data', (d) => { st.err += d; if (/listening on/.test(st.err)) { clearTimeout(t); ok(st); } });
    c.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${st.err.slice(-800)}`)); });
  });
  const stop = async (p) => { if (p.child.exitCode == null) { p.child.kill(); await new Promise((ok) => p.child.on('exit', ok)); } };
  let id = 1;
  const rpc = async (port, method, params) => { const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) }); return r.json(); };
  const sends = () => seen.filter((m) => m === 'eth_sendTransaction').length;
  const send = async (port, usd) => { const n = sends(); const r = await rpc(port, 'eth_sendTransaction', [{ from: SENDER, to: RECIP, value: wei(usd) }]); return { forwarded: sends() > n, msg: String(r.error?.message ?? r.result ?? '') }; };

  // readable: $4.50 x4 = $18 of the $20 day
  let port = await freePort(), p = await startProxy(port);
  const fill = []; for (let i = 0; i < 4; i++) fill.push((await send(port, 4.5)).forwarded);
  check('[firewall] readable: four $4.50 sends forwarded', fill.every(Boolean), JSON.stringify(fill));

  // the ledger and every copy become unreadable while the proxy runs: it keeps running, forwards nothing and says why
  fs.writeFileSync(env.FAULT_FLAG, '');
  const before = sends();
  const a = await send(port, 1), b = await send(port, 4.5);
  check('[firewall] unreadable while running: sends refused with the reason, the proxy keeps running', !a.forwarded && !b.forwarded && UNREADABLE.test(a.msg) && UNREADABLE.test(b.msg) && p.child.exitCode == null, `${a.msg} | ${b.msg}`);
  check('[firewall] unreadable while running: nothing reached the upstream', sends() === before, `${sends() - before} forwarded`);
  fs.rmSync(env.FAULT_FLAG, { force: true });
  const c1 = await send(port, 1);
  check('[firewall] readable again: a $1 send within the day is forwarded', c1.forwarded, c1.msg);
  await stop(p);

  // a start while the ledger cannot be read: the proxy refuses to start; the owner state file is not moved or replaced
  const ownerFile = path.join(env.HOME, '.leeway-mcp', 'ledger.owner.jsonl');
  const ownerBefore = fs.readFileSync(ownerFile, 'utf8');
  fs.writeFileSync(env.FAULT_FLAG, '');
  port = await freePort();
  try { p = await startProxy(port); check('[firewall] unreadable at start: the proxy refuses to start', false, 'it started'); await stop(p); }
  catch (e) { check('[firewall] unreadable at start: the proxy refuses to start and says why', /refusing to start/.test(e.message) && /cannot be read \(EACCES\)/.test(e.message) && /nothing was moved or anchored/.test(e.message), e.message); }
  check('[firewall] unreadable at start: nothing reached the upstream', sends() === before + 1, `${sends() - before} forwarded`);
  const moved = fs.readdirSync(path.dirname(ownerFile)).filter((n) => /unrecorded/.test(n));
  check('[owner state] unreadable at start: the owner state file is unchanged, nothing moved aside', fs.readFileSync(ownerFile, 'utf8') === ownerBefore && !moved.length, moved.join(', '));
  fs.rmSync(env.FAULT_FLAG, { force: true });

  // the MCP stdio server, started while the ledger is readable; the ledger becomes unreadable while it runs
  try {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const t = new StdioClientTransport({ command: process.execPath, args: ['--import', STUB, '--import', FAULT, SERVER], env, stderr: 'pipe' });
    const c = new Client({ name: 'ledger-open-errors', version: '0' });
    await c.connect(t);
    const call = async (name, args) => { const r = await c.callTool({ name, arguments: args }); const txt = r.content?.map((x) => x.text).join('') ?? ''; try { return { ...JSON.parse(txt), isError: r.isError }; } catch { return { raw: txt, isError: r.isError }; } };
    const b0 = await call('my_budget', {});
    check('[mcp] readable: my_budget shows the $19 spent (the four fills and the $1 send)', b0.spentTodayUsd === 19, JSON.stringify(b0).slice(0, 300));
    fs.writeFileSync(env.FAULT_FLAG, '');
    const pc = await call('policy_check', { value_usd: 0.5, recipient: RECIP });
    check('[mcp] unreadable while running: policy_check denies with the reason', pc.decision === 'deny' && UNREADABLE.test((pc.reasons ?? []).join('; ')), JSON.stringify(pc));
    const b = await call('my_budget', {});
    check('[mcp] unreadable while running: my_budget says the ledger cannot be read, not $0 spent', b.isError && UNREADABLE.test(b.raw ?? JSON.stringify(b)) && !('spentTodayUsd' in b), JSON.stringify(b));
    {
      const d = spawnSync(process.execPath, ['--import', STUB, '--import', FAULT, SERVER, 'doctor'], { env, encoding: 'utf8', timeout: 60_000 });
      const today = (d.stdout || '').split('\n').find((l) => /\btoday\b/.test(l)) ?? '';
      check('[doctor] unreadable: the ledger is a problem, and the today row does not say $0 spent', d.status === 1 && !/\$0\.00 of/.test(today) && /cannot be read/.test(d.stdout || ''), today || (d.stdout || d.stderr || '').slice(-600));
    }
    fs.rmSync(env.FAULT_FLAG, { force: true });
    const b2 = await call('my_budget', {});
    check('[mcp] readable again: my_budget shows the $19 spent', b2.spentTodayUsd === 19, JSON.stringify(b2).slice(0, 300));
    await c.close();
  } catch (e) { check('[mcp] the server runs', false, e.message); }

  // a start while the ledger cannot be read: the MCP server refuses to start
  fs.writeFileSync(env.FAULT_FLAG, '');
  {
    const r = spawnSync(process.execPath, ['--import', STUB, '--import', FAULT, SERVER], { env, input: '', encoding: 'utf8', timeout: 60_000 });
    check('[mcp] unreadable at start: the server refuses to start and says why', r.status !== 0 && /refusing to start/.test(r.stderr || '') && /nothing was moved or anchored/.test(r.stderr || ''), (r.stderr || '').slice(-500));
  }
  fs.rmSync(env.FAULT_FLAG, { force: true });
  {
    const d = spawnSync(process.execPath, ['--import', STUB, '--import', FAULT, SERVER, 'doctor'], { env, encoding: 'utf8', timeout: 60_000 });
    const moved2 = fs.readdirSync(path.dirname(ownerFile)).filter((n) => /unrecorded/.test(n));
    check('[owner state] readable again: a start finds the owner state as it was (no mismatch, nothing moved aside)', !/does not match|not recorded in the ledger|cannot be read/.test(d.stdout + d.stderr) && !moved2.length, (d.stdout || '').split(/\r?\n/).filter((l) => /owner state|ledger /.test(l)).join(' | ').slice(0, 600));
  }
  up.close();
}

fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall ledger-open-error checks passed');
process.exit(failed ? 1 : 0);
