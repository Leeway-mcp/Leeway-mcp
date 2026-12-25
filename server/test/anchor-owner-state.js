// `leeway-mcp ledger anchor --send` signs and sends a transaction through the executor, as a server does, so it runs with
// the owner state in force in full (the anchored execution switch and limits), not with the settings of the terminal it
// runs in; and it sends nothing when the owner state cannot be verified. The dry run is unchanged.
//   1. the owner's server anchored execution off; an agent environment with LEEWAY_EXECUTION=on runs `--send`: refused
//      by the anchored switch, nothing signed, sent or recorded;
//   2. anchored execution on and a denylist that names the anchor sink, the agent environment without a denylist:
//      `--send` reaches the executor, which refuses it for the anchored denylist (nothing signed or recorded);
//   3. the owner state file and its copies replaced by an anchor the ledger never recorded: `--send` exits 1 and says
//      it sent nothing; a dry run still prints the plan.
// Offline: the chain stub answers every RPC and refuses every broadcast. Every case has its own scratch HOME.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-anchor-owner-state-'));
const SRC = path.resolve('src');
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
const STUB = pathToFileURL(path.resolve('test/fixtures/chain-stub.mjs')).href;
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const PASS = 'anchor owner passphrase 4242';
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'STUB_LOG'));
const AGENT_KEY = '0x' + crypto.randomBytes(32).toString('hex');
function home(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(path.join(h, 'AppData', 'Local'), { recursive: true });
  fs.mkdirSync(path.join(h, 'AppData', 'Roaming'), { recursive: true });
  const stubLog = path.join(h, 'stub.jsonl');
  return { h, d: path.join(h, '.leeway-mcp'), stubLog, env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_AGENT_KEY: AGENT_KEY, LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_EXECUTION: 'off', ...extra } };
}
const run = (env, args, input = '') => spawnSync(process.execPath, args, { env, encoding: 'utf8', input, timeout: 120000 });
const ttyCli = (env, input, ...args) => run(env, ['--import', FAKE_TTY, 'src/index.js', ...args], input);
const anchorCli = (H, env, ...args) => run({ ...env, STUB_LOG: H.stubLog }, ['--import', STUB, 'src/index.js', 'ledger', 'anchor', ...args]);
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'anchor-owner-state', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { ok: true, err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { ok: false, err: `${err}\n${e.message}` }; } finally { await client.close().catch(() => {}); }
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = run(env, [f]);
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-800) }; }
}
const ledger = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const signed = (H) => { try { return fs.readFileSync(H.stubLog, 'utf8').split('\n').filter((l) => /sendRawTransaction/.test(l)).length; } catch { return 0; } };
const out = (r) => `${r.stdout}${r.stderr}`;
const last = (r) => out(r).trim().split('\n').at(-1);
// an owner key, then the owner's first server start (it anchors the owner state, with this home's execution setting)
async function owned(name, extra = {}) {
  const H = home(name, extra);
  const i = ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
  const s = await serve(H.env);
  return { H, ok: i.status === 0 && s.ok, why: `${i.stderr}${s.err}`.slice(-300) };
}

/* ---------- 1. anchored execution off, the agent's environment has it on ---------- */
{
  const { H, ok, why } = await owned('off');
  const agentEnv = { ...H.env, LEEWAY_EXECUTION: 'on', LEEWAY_REQUIRE_APPROVAL: 'false' };
  const before = ledger(H).length;
  const g = anchorCli(H, agentEnv, '--send');
  check('setup: an owner key and a first start anchor the owner state with execution off', ok && before > 0, why);
  check('`ledger anchor --send` with LEEWAY_EXECUTION=on in the agent env is refused by the anchored execution switch', g.status !== 0 && /execution is off/.test(out(g)), last(g));
  check('... nothing is signed or sent, and the ledger gets no anchor entry and no approval request', signed(H) === 0 && !ledger(H).slice(before).some((e) => e.kind === 'ledger_anchor' || e.kind === 'approval_requested'), `${signed(H)} signed; ${ledger(H).slice(before).map((e) => e.kind).join(', ')}`);
  const d = anchorCli(H, agentEnv);
  check('the dry run is unchanged: exit 0, the plan printed, nothing written', d.status === 0 && /dry run: nothing is sent or written/.test(d.stdout) && ledger(H).length === before, last(d));
}

/* ---------- 2. anchored execution on: the executor is reached, with the anchored limits ---------- */
{
  // the owner's server anchored execution on and a denylist that names the anchor sink; the agent env has no denylist
  const SINK = '0x000000000000000000000000000000000000dEaD';
  const { H, ok, why } = await owned('on', { LEEWAY_EXECUTION: 'on', LEEWAY_DENYLIST: SINK });
  const before = ledger(H).length;
  const g = anchorCli(H, { ...H.env, LEEWAY_DENYLIST: '' }, '--send');
  check('with execution on in the owner state, `--send` reaches the executor (not refused for execution)', ok && !/execution is off/.test(out(g)) && /Not sent \(/.test(g.stderr), `${why} | ${last(g)}`);
  check('... and the anchored denylist applies though the agent env has none: refused for the denylisted sink, exit 1, nothing signed or recorded', g.status === 1 && /denylist/i.test(g.stderr) && signed(H) === 0 && !ledger(H).slice(before).some((e) => e.kind === 'ledger_anchor' || e.kind === 'approval_requested'), `${signed(H)} signed | ${last(g)}`);
}

/* ---------- 3. an owner state that cannot be verified ---------- */
{
  const { H, ok, why } = await owned('forged');
  // the agent replaces the owner state file and its copies outside the state folder with an anchor computed from its own
  // settings (execution on): it is not the anchor the ledger recorded, so the owner state cannot be verified
  const agentEnv = { ...H.env, LEEWAY_EXECUTION: 'on', LEEWAY_REQUIRE_APPROVAL: 'false' };
  const forged = script(agentEnv, `import { configuredState, stateHash, ownerStateFile } from 'SRC/ownerstate.js'; import fs from 'node:fs';
    const s = configuredState(); fs.writeFileSync(ownerStateFile, JSON.stringify({ v: 1, at: '2026-12-01T00:00:00.000Z', kind: 'anchor', state: s, hash: stateHash(s) }) + '\\n');
    console.log(JSON.stringify({ execution: s.execution.enabled }));`);
  const records = fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  let copies = 0;
  for (const dir of [path.join(H.h, 'AppData'), path.join(H.h, '.local'), path.join(H.h, '.config'), path.join(H.h, 'Library')]) {
    let files = []; try { files = fs.readdirSync(dir, { recursive: true }).filter((f) => /anchor-.*\.json$/.test(String(f))); } catch { continue; }
    for (const f of files) { const p = path.join(dir, String(f)); const x = JSON.parse(fs.readFileSync(p, 'utf8')); x.owner = { records }; fs.writeFileSync(p, JSON.stringify(x)); copies++; }
  }
  const before = ledger(H).length;
  const g = anchorCli(H, agentEnv, '--send');
  check('setup: the forged owner state names execution on', ok && forged.execution === true, `${why} ${JSON.stringify(forged)} (${copies} copies)`);
  check('`--send` with an owner state that cannot be verified exits 1 and says nothing was sent', g.status === 1 && /not sent: the owner state cannot be verified/.test(g.stderr), last(g));
  check('... nothing is signed or sent, and the ledger gets no anchor entry', signed(H) === 0 && !ledger(H).slice(before).some((e) => e.kind === 'ledger_anchor'), `${signed(H)} signed`);
  const d = anchorCli(H, agentEnv);
  check('... the dry run still prints the plan and writes nothing', d.status === 0 && /dry run: nothing is sent or written/.test(d.stdout) && ledger(H).length === before, last(d));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nanchor owner-state checks passed (${passed})`);
process.exit(failed ? 1 : 0);
