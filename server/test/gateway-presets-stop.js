// The stop switch (1.9.0, docs/STOP.md) and the gateway presets' execute tools (feat/gateway-presets-rh-oak), merged in
// 1.9.0. An execute tool signs an action a prepare call returned; when the prepare was decided by the policy, the
// gateway forwards the execute once, after reading the owner's brakes again (policy.js recheckDecided, red team presets
// R2-M1). The presets were written before the stop switch, so the recheck did not read it: a stop pulled after the
// prepare (CLI, Telegram, the circuit breaker, the agent's self-stop) let the execute through. Now it is a brake like
// the others: the execute is refused while spending is stopped, nothing is forwarded, and after the resume the shortcut
// stays retired (only the owner's decision signs that action).
// Offline: the upstream is test/fixtures/mock-redteam-presets-r2.mjs (a mock Oak), the gateway runs as a child process
// with the chain stub preloaded, an MCP client in this process plays the agent. Isolated: HOME, USERPROFILE, APPDATA,
// LOCALAPPDATA, TEMP, TMP and every LEEWAY_* point into a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const MOCK = path.join(HERE, 'fixtures', 'mock-redteam-presets-r2.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-presets-stop-'));
const HOME = path.join(ROOT, 'home'); fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true }); fs.mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'no-owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'unit-upstreams.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(ROOT, 'u-ledger.json'), LEEWAY_LEDGER_LOG: path.join(ROOT, 'u-ledger.jsonl'), LEEWAY_APPROVALS: path.join(ROOT, 'u-approvals.json') });
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (!cond) failed++; };

/* ======== unit: policy.js recheckDecided reads the stop switch ======== */
{
  const P = await import('../src/policy.js');
  const q = { counterparty: 'oak.mcp.invalid', parties: [], action: { type: 'swap', assets: ['usdg'] } };
  check('control: recheckDecided with nothing changed: allow', P.recheckDecided(q).decision === 'allow', JSON.stringify(P.recheckDecided(q)));
  const now = Date.now();
  P.stopSpending({ by: 'cli', reason: 'unit drill', minutes: 1 }, now);
  const a = P.recheckDecided({ ...q, now: now + 1000 });
  check('stop in force: recheckDecided is a deny that names the stop', a.decision === 'deny' && /spending is stopped \(cli at .*unit drill/.test(a.reasons.join(' ')) && Boolean(a.stopped), JSON.stringify(a));
  const rv = P.recheckDecided({ ...q, action: { type: 'revoke' }, now: now + 1000 });
  check('stop in force: no revoke exemption for a decided action (what the upstream signs is not read)', rv.decision === 'deny' && /spending is stopped/.test(rv.reasons.join(' ')), JSON.stringify(rv));
  P.setRadarPause({ rules: ['stop_unit'], minutes: 30 });
  const rp = P.recheckDecided({ ...q, now: now + 1000 });
  check('stop and a radar pause together: the stop wins (deny, not needs_approval)', rp.decision === 'deny' && /spending is stopped/.test(rp.reasons.join(' ')), JSON.stringify(rp));
  P._clearRadarPause();
  const after = P.recheckDecided({ ...q, now: now + 120_000 });
  check('a timed stop that lifted itself: allow again', after.decision === 'allow', JSON.stringify(after));
}

/* ================= end to end through the gateway ================= */
const D = path.join(ROOT, 'gw'); fs.mkdirSync(D, { recursive: true });
const UP_LOG = path.join(D, 'upstream-calls.jsonl');
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([kk]) => !/^(LEEWAY_|STUB_|MOCK_)/i.test(kk))),
  HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
  LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
  LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', MOCK_UPSTREAM_LOG: UP_LOG };
const UPF = path.join(D, 'upstreams.json');
const cli = (args, extra = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...ENV, LEEWAY_UPSTREAMS_FILE: UPF, ...extra }, encoding: 'utf8', timeout: 90000 });
const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const execsOf = (id) => upCalls().filter((x) => x.tool === 'oak_execute' && x.resolved === id && x.known);
const mock = (v) => ['--command', process.execPath, '--arg', MOCK, '--arg', v || 'plain', '--env-from', 'MOCK_UPSTREAM_LOG'];
const startGateway = async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, LEEWAY_UPSTREAMS_FILE: UPF }, stderr: 'pipe' });
  transport.stderr.on('data', () => {});
  const client = new Client({ name: 'presets-stop-agent', version: '1.0.0' });
  await client.connect(transport);
  const call = async (name, args) => { const res = await client.callTool({ name, arguments: args }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
  return { client, call };
};
const reasons = (c) => (c.j?.reasons ?? []).join(' ') || c.j?.reason || '';
const prepId = (c) => { try { return JSON.parse(c.text).actionId; } catch { return null; } };
const executed = (c) => /"executed":true/.test(c.text);
const swap = (extra = {}) => ({ from: 'USDG', to: 'TSLA', amountIn: '1000000', slippageBps: 50, ...extra });

let o = cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', ...mock('plain')]);
check('setup: oak (preset applied against the mock)', o.status === 0, o.stdout.slice(-400) + o.stderr.slice(-300));
const gw = await startGateway();
let c = await gw.call('oak__swap', swap());
const id0 = prepId(c);
c = await gw.call('oak__oak_execute', { actionId: id0 });
check('control: no stop: a decided $1 swap is signed once through oak_execute', Boolean(id0) && executed(c) && execsOf(id0).length === 1, c.text.slice(0, 300));

c = await gw.call('oak__swap', swap());
const idS = prepId(c);
c = await gw.call('oak__swap', swap());
const idT = prepId(c);
check('setup: two more decided swaps return action IDs (prepared before the stop)', Boolean(idS) && Boolean(idT) && idS !== idT, c.text.slice(0, 200));
o = cli(['stop', '--reason', 'presets drill']);
check('setup: leeway-mcp stop', o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-300));
c = await gw.call('oak__oak_execute', { actionId: idS });
check('stop: an execute of an ID prepared before the stop is refused, the stop named, nothing forwarded', c.j?.leeway === 'blocked' && /spending is stopped/.test(reasons(c)) && /presets drill/.test(reasons(c)) && execsOf(idS).length === 0 && !executed(c), c.text.slice(0, 400));
c = await gw.call('oak__oak_execute', { actionId: idS });
check('stop: asked again: still refused, no request offered to the owner, nothing forwarded', c.j?.leeway === 'blocked' && !c.j?.approval_id && execsOf(idS).length === 0, c.text.slice(0, 300));
c = await gw.call('oak__swap', swap());
check('stop: a new prepare is refused too (the gate)', c.j?.leeway === 'blocked' && /spending is stopped/.test(reasons(c)) && !prepId(c), c.text.slice(0, 300));
o = cli(['stop', '--status']);
check('stop --status: stopped (exit 3)', o.status === 3, `${o.status} ${o.stdout.slice(-300)}`);

o = cli(['resume']);
const resumed = cli(['stop', '--status']).status === 0;
check('setup: leeway-mcp resume (no owner key, agent-can-approve): spending resumes', o.status === 0 && resumed, `${o.status} ${o.stdout.slice(-300)} ${o.stderr.slice(-300)}`);
c = await gw.call('oak__oak_execute', { actionId: idS });
check('after the resume: the action refused during the stop is not signed by the shortcut, it waits for the owner', c.j?.leeway === 'needs_approval' && Boolean(c.j?.approval_id) && execsOf(idS).length === 0, c.text.slice(0, 400));
c = await gw.call('oak__oak_execute', { actionId: idT });
check('after the resume: an ID prepared before the stop and not tried during it is signed once (its brakes read now)', executed(c) && execsOf(idT).length === 1, c.text.slice(0, 300));
c = await gw.call('oak__swap', swap());
const idN = prepId(c);
c = await gw.call('oak__oak_execute', { actionId: idN });
check('after the resume: a new decided swap is signed once', Boolean(idN) && executed(c) && execsOf(idN).length === 1, c.text.slice(0, 300));
await gw.client.close();

o = cli(['ledger', 'verify']);
check('the ledger verifies', o.status === 0, o.stdout.slice(-200) + o.stderr.slice(-200));
check('isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
