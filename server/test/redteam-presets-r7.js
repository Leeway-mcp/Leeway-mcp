// Red team R7 of feat/gateway-presets-rh-oak (2f7687a9), kept as regression tests (REDTEAM-R7.md of the review).
// R7-L1: records bound for action IDs no prepare named are kept apart (at most 1024 per upstream), so junk execute IDs
// never disarm an honest prepare; past the cap a new junk ID is refused outright. R7-L2: unread_ok refuses a payee or
// destination name (beneficiary, refund_address, send_to, ...), and the error says "who or how much is paid". R7-L3: no
// more than 16 requests for one action, also while one is pending, and none is dropped: a deny stays final. R7-L4: a held
// record's requests are read before it is dropped: a deny no execute read back is kept while the process runs. R7-I3:
// use_full_balance, close_position, max_spend, spend_limit, slippage, min_received are refused in unread_ok.
// Offline: mock Oak with flags (fixtures/mock-rt6-oak.mjs), a mock wallet with a beneficiary field
// (fixtures/mock-rt7-wallet.mjs) and an in-process gateway with a fake clock (fixtures/rt7-inproc.mjs). The gateway runs
// as a child process with the chain stub preloaded. Isolated: HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and every
// LEEWAY_* in a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRCDIR = path.join(HERE, '..', 'src');
const SERVER = path.join(SRCDIR, 'index.js');
const OAK6 = path.join(HERE, 'fixtures', 'mock-rt6-oak.mjs');
const WAL7 = path.join(HERE, 'fixtures', 'mock-rt7-wallet.mjs');
const INPROC = path.join(HERE, 'fixtures', 'rt7-inproc.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt7-presets-'));
const HOME = path.join(ROOT, 'home'); fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true }); fs.mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'nok.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'u.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(ROOT, 'ul.json'), LEEWAY_LEDGER_LOG: path.join(ROOT, 'ul.jsonl'), LEEWAY_APPROVALS: path.join(ROOT, 'ua.json') });
const U = await import('../src/upstreams.js');
const G = await import('../src/mcpgateway.js');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (!cond) failed++; };

/* ======== unit: ActionIds ======== */
{
  let clock = 1e12; const now = () => clock;
  const DAY = 86_400_000 + 1;
  // R7-L1 (U1): 8200 junk binds: the pool of IDs no prepare named stops at 1024; an honest prepare is still armed
  const A = new G.ActionIds({ now });
  let firstFalse = -1, t0 = Date.now();
  for (let i = 0; i < 8200; i++) if (!A.bind('oak', 'oak_execute', `act_bogus_${i}`) && firstFalse < 0) firstFalse = i;
  const ms = Date.now() - t0;
  check('R7-L1 (U1): junk binds stop at the pool cap (1024 per upstream), not at the record ceiling', firstFalse === 1024, `first refused bind at #${firstFalse}`);
  check('R7-L1 (U1): 8200 junk binds stay fast (under 5 s)', ms < 5000, `${ms} ms`);
  check('R7-L1 (U1): after 8200 junk binds an honest prepare is still armed', A.issue('oak', 'oak_execute', 'act_honest', { tool: 'swap' }, 900) === true);
  check('R7-L1 (U1): … and its execute takes it (the shortcut)', A.take('oak', 'oak_execute', 'act_honest').ok === true);
  A.issue('oak', 'oak_execute', 'act_honest2', { tool: 'swap' }, 900);
  check('R7-L1: an ID a prepare named is still bound with the pool full (its own record)', A.bind('oak', 'oak_execute', 'act_honest2') === true && A.get('oak', 'act_honest2')?.held === true && !A.get('oak', 'act_honest2')?.bound);
  check('R7-L1: a junk ID already bound is bound again with the pool full (its deny stays readable)', A.bind('oak', 'oak_execute', 'act_bogus_5') === true);
  check('R7-L1: the pool is per upstream: another upstream still binds an unknown ID', A.bind('other', 'oak_execute', 'act_bogus_0') === true);
  check('R7-L1: the main records hold no junk (prepares only)', A.m.size === 2 && A.p.size === 1025, `main ${A.m.size}, pool ${A.p.size}`);
  check('R7-L1: a junk ID in the pool is never armed by a later prepare naming it', A.issue('oak', 'oak_execute', 'act_bogus_7', { tool: 'swap' }, 900) === false && A.peek('oak', 'oak_execute', 'act_bogus_7').why === 'held');
  for (let i = 0; i < 5000; i++) A.issue('oak', 'oak_execute', `act_p_${i}`, { tool: 'swap' }, 900);
  check('R7-L1: 5000 honest prepares (fresh records, evicted at max) leave the pool untouched', A.p.size === 1025 && A.peek('oak', 'oak_execute', 'act_bogus_9').why === 'held', `pool ${A.p.size}`);
  clock += DAY;
  check('R7-L1: … the pool drains after a day (no request was made for the junk IDs): a new unknown ID binds again', A.bind('oak', 'oak_execute', 'act_bogus_new') === true && A.p.size <= 2, `pool ${A.p.size}`);
  // U1b: half the old ceiling
  const B = new G.ActionIds({ now });
  for (let i = 0; i < 4096; i++) B.bind('oak', 'oak_execute', `act_bogus_${i}`);
  check('R7-L1 (U1b): after 4096 junk binds an honest prepare is still armed', B.issue('oak', 'oak_execute', 'act_honest', { tool: 'swap' }, 900) === true);
  // a small cap: the default max does not bound the pool, boundMax does
  const B2 = new G.ActionIds({ now, max: 4, boundMax: 3 });
  const bs = Array.from({ length: 5 }, (_, i) => B2.bind('u', 'x', `j${i}`));
  check('R7-L1: boundMax bounds the pool (3 of 5 bound), max is the prepares\' own', JSON.stringify(bs) === '[true,true,true,false,false]' && [0, 1, 2, 3].every((i) => B2.issue('u', 'x', `p${i}`, { tool: 's' }, 900)), JSON.stringify(bs));

  // R7-L4 (U2): a held record whose request the owner denied, never read back, is kept denied after the day
  const C = new G.ActionIds({ now });
  C.bind('oak', 'oak_execute', 'act_det'); C.attach('oak', 'oak_execute', 'act_det', 'R_DENIED');
  clock += DAY;
  C.issue('oak', 'oak_execute', 'act_other', { tool: 'swap' }, 900);
  check('R7-L4 (U2): without statusOf a held record with a request is never dropped: the same ID is not armed after a day', C.issue('oak', 'oak_execute', 'act_det', { tool: 'swap' }, 900) === false && C.take('oak', 'oak_execute', 'act_det').ok === false);
  const st = { R1: 'denied', R2: 'pending', R3: 'approved', R4: 'expired', R5: 'pending' };
  const D = new G.ActionIds({ now, statusOf: (id) => st[id] ?? null });
  D.issue('oak', 'oak_execute', 'x1', { tool: 'swap' }, 900); D.bind('oak', 'oak_execute', 'x1'); D.attach('oak', 'oak_execute', 'x1', 'R4'); D.attach('oak', 'oak_execute', 'x1', 'R1');
  D.bind('oak', 'oak_execute', 'x2'); D.attach('oak', 'oak_execute', 'x2', 'R2');
  D.bind('oak', 'oak_execute', 'x3'); D.attach('oak', 'oak_execute', 'x3', 'R3'); D.attach('oak', 'oak_execute', 'x3', 'R4');
  D.bind('oak', 'oak_execute', 'x4');
  clock += DAY;
  D.issue('oak', 'oak_execute', 'other', { tool: 'swap' }, 900);
  check('R7-L4: a deny the owner gave (no execute read it) is kept when the record expires: denied, by that request, for the process lifetime', D.get('oak', 'x1')?.denied === true && D.get('oak', 'x1')?.deniedBy === 'R1' && D.get('oak', 'x1')?.expires === Infinity);
  check('R7-L4: … the same ID is not armed by a later prepare, nor taken', D.issue('oak', 'oak_execute', 'x1', { tool: 'swap' }, 900) === false && D.peek('oak', 'oak_execute', 'x1').why === 'denied');
  check('R7-L4: a record with a request still pending is kept another day (bound in the pool too)', D.get('oak', 'x2')?.held === true && !D.get('oak', 'x2')?.denied && D.issue('oak', 'oak_execute', 'x2', { tool: 'swap' }, 900) === false);
  check('R7-L4: a record whose requests were approved or expired is dropped as before', D.get('oak', 'x3') == null && D.issue('oak', 'oak_execute', 'x3', { tool: 'swap' }, 900) === true);
  check('R7-L4: a bound record with no request is dropped after the day', D.get('oak', 'x4') == null);
  st.R2 = 'denied'; clock += DAY; D.issue('oak', 'oak_execute', 'other2', { tool: 'swap' }, 900);
  check('R7-L4: … the pending one, denied later, is kept denied at the next sweep', D.get('oak', 'x2')?.denied === true && D.get('oak', 'x2')?.deniedBy === 'R2');
  const E0 = new G.ActionIds({ now, statusOf: () => { throw new Error('store unreadable'); } });
  E0.bind('oak', 'oak_execute', 'y'); E0.attach('oak', 'oak_execute', 'y', 'R9'); clock += DAY; E0.issue('oak', 'oak_execute', 'z', { tool: 'swap' }, 900);
  check('R7-L4: an approval store that cannot be read keeps the record (never dropped on an error)', E0.get('oak', 'y')?.held === true);

  // R7-L3 (U3): attach never drops a request
  const F = new G.ActionIds({ now });
  F.issue('oak', 'oak_execute', 'act_r', { tool: 'swap' }, 900); F.bind('oak', 'oak_execute', 'act_r');
  for (let i = 1; i <= 17; i++) F.attach('oak', 'oak_execute', 'act_r', `R${i}`);
  const kept = F.get('oak', 'act_r').heldApprovals;
  check('R7-L3 (U3): every request made for one action stays bound to it (R1 still read after 17)', kept.includes('R1') && kept.length === 17, `kept ${kept.length}: ${kept[0]}..${kept[kept.length - 1]}`);
}

/* ======== unit: unread_ok ======== */
{
  const base = { class: 'spend', amount: 'amount', unit: 'decimal', asset: 'USDC', payee: 'to', chain: 'base' };
  const errs = (n) => U.entryErrors({ name: 'w', command: 'node', tools: { send: { ...base, unread_ok: [n] } } });
  const payees = ['beneficiary', 'recipient', 'destination', 'receiver', 'refund_address', 'to_wallet', 'payout_address', 'send_to', 'final_beneficiary', 'finalBeneficiary', 'payTo', 'pay-to', 'deliver_to', 'refundTo', 'toAsset', 'opts.beneficiary', 'bеneficiary'];
  const took = payees.filter((n) => errs(n).length === 0);
  check('R7-L2 (U4): unread_ok refuses a field named like a payee or destination (any segment, camelCase, look-alike letters)', took.length === 0, `accepted: ${took.join(', ')}`);
  check('R7-L2: … the error names the field and says it may say who is paid', /unread_ok must not name a field that may say who is paid \(beneficiary\): map it as the payee, or list it in hold_if_present/.test(errs('beneficiary').join(' ')), errs('beneficiary').join(' '));
  const value = ['use_full_balance', 'close_position', 'max_spend', 'spend_limit', 'slippage', 'max_slippage', 'min_received', 'minReceive', 'sell_entire', 'amountOutMin', 'reinvest'];
  const tookV = value.filter((n) => errs(n).length === 0);
  check('R7-I3 (U5): unread_ok refuses use_full_balance, close_position, max_spend, spend_limit, slippage, min_received and the like', tookV.length === 0, `accepted: ${tookV.join(', ')}`);
  check('R7-I3: … the error says it may change how much is spent or received', /unread_ok must not name a field that may change how much is spent or received \(use_full_balance\)/.test(errs('use_full_balance').join(' ')), errs('use_full_balance').join(' '));
  const harmless = ['memo', 'account_number', 'side', 'type', 'limit_price', 'stop_price', 'time_in_force', 'ref_id', 'reference', 'route', 'extended_hours', 'meta.tag', 'client_order_id', 'order_type', 'note'];
  const refused = harmless.filter((n) => errs(n).length !== 0);
  check('R7-L2: harmless names stay vouchable (memo, account_number, side, time_in_force, client_order_id, ...)', refused.length === 0, `refused: ${refused.map((n) => `${n}: ${errs(n)[0]}`).join(' | ')}`);
  check('R7-L2: isPayeeField / isValueSwitchField are exported', typeof U.isPayeeField === 'function' && typeof U.isValueSwitchField === 'function' && U.isPayeeField('beneficiary') && !U.isPayeeField('memo') && U.isValueSwitchField('close_position') && !U.isValueSwitchField('side'));
  const text = U.fieldProblemsText([{ path: 'beneficiary', role: 'unread' }]);
  check('R7-L2: the ERROR for an unread field says "who or how much is paid"', /cannot change what is bought, or who or how much is paid/.test(text) && !/what or how much is bought or paid/.test(text), text);
  // the shipped presets and examples still load
  const P = path.join(SRCDIR, 'upstream-presets');
  const bad = fs.readdirSync(P).filter((f) => f.endsWith('.json')).flatMap((f) => { const j = JSON.parse(fs.readFileSync(path.join(P, f), 'utf8')); return U.entryErrors({ name: 'p', command: 'node', ...j, tools: j.tools ?? {} }).filter((e) => /unread_ok/.test(e)).map((e) => `${f}: ${e}`); });
  check('R7-L2: no shipped preset lists a refused name in unread_ok', bad.length === 0, bad.join(' | '));
}

/* ======== end to end ======== */
const mkEnv = (tag, extra = {}) => {
  const D = path.join(ROOT, tag); fs.mkdirSync(D, { recursive: true });
  const UP_LOG = path.join(D, 'up.jsonl');
  const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([kk]) => !/^(LEEWAY_|STUB_|MOCK_|FAKE_UPSTREAM|RT7_)/i.test(kk))),
    HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: path.join(D, 'upstreams.json'),
    LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
    LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
    LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'false', MOCK_UPSTREAM_LOG: UP_LOG, FAKE_UPSTREAM_LOG: UP_LOG, ...extra };
  const cli = (args, x = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...ENV, ...x }, encoding: 'utf8', timeout: 180000 });
  const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const execCalls = (id) => upCalls().filter((x) => /^oak_execute2?$/.test(x.tool) && (x.resolved ?? x.args?.actionId) === id);
  const approvals = () => { try { return JSON.parse(fs.readFileSync(path.join(D, 'approvals.json'), 'utf8')).items ?? []; } catch { return []; } };
  const startGateway = async (x = {}) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, ...x }, stderr: 'pipe' });
    transport.stderr.on('data', () => {});
    const client = new Client({ name: 'rt7-agent', version: '1.0.0' });
    await client.connect(transport);
    const call = async (name, args, meta) => { const res = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }, undefined, { timeout: 300000 }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
    return { client, call };
  };
  return { D, ENV, cli, upCalls, execCalls, approvals, startGateway };
};
const prepId = (c) => { try { return JSON.parse(c.text).actionId; } catch { return null; } };
const executed = (c) => /"executed":true/.test(c.text);
const what = (c) => (executed(c) ? 'SIGNED' : c.j?.leeway ?? c.text.slice(0, 60));
const reasons = (c) => (c.j?.reasons ?? []).join(' ') || c.j?.reason || '';
const swap = (gw, amt = '3000000') => gw.call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: amt, slippageBps: 50 });
const exec = (gw, id, extra = {}, meta) => gw.call('oak__oak_execute', { actionId: id, ...extra }, meta);
const AP = 'leeway/approval_id';
const applyOak = (E, flags = 'plain') => E.cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', '--command', process.execPath, '--arg', OAK6, '--arg', flags, '--env-from', 'MOCK_UPSTREAM_LOG']);

/* R7-L1 (FL1, scaled to the pool cap): junk executes on the shipped Oak preset, unattended */
{
  const E = mkEnv('flood', { LEEWAY_UNATTENDED: 'deny' });
  const o = applyOak(E);
  check('FL1 setup: shipped Oak preset applied (unattended)', o.status === 0, (o.stdout + o.stderr).slice(-300));
  const gw = await E.startGateway();
  let c = await swap(gw); let x = prepId(c);
  c = await exec(gw, x); check('FL1 control: honest swap + execute signs (unattended, within policy)', executed(c), what(c));
  const seen = {}; let last = null;
  for (let i = 0; i < 1100; i++) { c = await exec(gw, `act_bogus_${i}`); seen[c.j?.leeway ?? what(c)] = (seen[c.j?.leeway ?? what(c)] ?? 0) + 1; if (i === 1099) last = c; }
  check('FL1: 1100 junk executes are all refused, none forwarded, no owner request', seen.blocked === 1100 && E.upCalls().filter((u) => u.tool === 'oak_execute' && /bogus/.test(u.args?.actionId ?? '')).length === 0 && E.approvals().length === 0, JSON.stringify(seen));
  check('FL1: past the pool cap a junk ID is refused outright, naming the cap and that a prepared ID is not affected', /holds 1024 action IDs of oak that no call it decided returned/.test(reasons(last)) && /an ID a decided call returned is not affected/.test(reasons(last)), reasons(last));
  c = await swap(gw); x = prepId(c);
  c = await exec(gw, x);
  check('FL1: after the flood an honest, policy-allowed swap + execute still signs (no owner)', executed(c) && E.execCalls(x).length === 1, `${what(c)}: ${reasons(c).slice(0, 220)}`);
  c = await exec(gw, x);
  check('FL1: … signed once (a second execute is blocked as before)', !executed(c) && c.j?.leeway === 'blocked' && E.execCalls(x).length === 1, what(c));
  await gw.client.close();
}

/* R7-L3 (RO1): at most 16 requests for one action, also while the first is pending; a deny stays final */
{
  const E = mkEnv('rollover');
  applyOak(E);
  const gw = await E.startGateway();
  let c = await swap(gw); const x = prepId(c);
  const reqs = [];
  for (let i = 0; i < 16; i++) { c = await exec(gw, x, { confirm: i }); reqs.push(c.j?.approval_id); }
  check('R7-L3: 16 calls with different extra arguments make 16 requests, all pending', new Set(reqs.filter(Boolean)).size === 16 && c.j?.leeway === 'needs_approval', `${new Set(reqs.filter(Boolean)).size} distinct; last ${what(c)}`);
  c = await exec(gw, x, { confirm: 16 });
  check('R7-L3: the 17th is refused while the others are still pending, no request made', c.j?.leeway === 'blocked' && /16 requests were made for it already/.test(reasons(c)) && !c.j?.approval_id && E.approvals().length === 16, `${what(c)}: ${reasons(c).slice(0, 200)}; requests ${E.approvals().length}`);
  E.cli(['deny', reqs[0]]);
  E.cli(['approve', reqs[15]]);
  c = await exec(gw, x, { confirm: 15 }, { [AP]: reqs[15] });
  check('R7-L3 (RO1): the owner denied the first request: the approval of the 16th does not sign it', !executed(c) && c.j?.leeway === 'blocked' && /the owner denied/.test(reasons(c)) && E.execCalls(x).length === 0, `${what(c)}; executes ${E.execCalls(x).length}`);
  c = await exec(gw, x);
  check('R7-L3: … and no later call signs it either', !executed(c) && E.execCalls(x).length === 0, what(c));
  // control: within the limit, an approval of a later request is used when no request was denied
  c = await swap(gw); const y = prepId(c);
  c = await exec(gw, y, { confirm: 0 }); const q1 = c.j?.approval_id;
  c = await exec(gw, y, { confirm: 1 }); const q2 = c.j?.approval_id;
  E.cli(['deny', q1]); E.cli(['approve', q2]);
  c = await exec(gw, y, { confirm: 1 }, { [AP]: q2 });
  check('RO1 control: with 2 requests, the deny of the first wins over the approval of the second', !executed(c) && E.execCalls(y).length === 0, what(c));
  c = await swap(gw); const z = prepId(c);
  c = await exec(gw, z, { confirm: true }); const r1 = c.j?.approval_id;
  E.cli(['approve', r1]);
  c = await exec(gw, z, { confirm: true }, { [AP]: r1 });
  check('R7-L3 control: an approved request (none denied) still signs the action once', executed(c) && E.execCalls(z).length === 1, what(c));
  await gw.client.close();
}

/* R7-L2 (P0, P1): a second recipient field on a transfer */
{
  const GOOD = '0x' + 'a'.repeat(40), BAD = '0x' + 'b'.repeat(40);
  const E = mkEnv('payee', { LEEWAY_ALLOWLIST: GOOD });
  const map = (extra) => { const f = path.join(E.D, `m${Math.random().toString(36).slice(2, 7)}.json`); fs.writeFileSync(f, JSON.stringify({ unmapped: 'deny', tools: { get_balance: { class: 'read' }, send: { class: 'spend', amount: 'amount', unit: 'decimal', asset_path: 'asset', payee: 'to', chain_path: 'network', ...extra } } })); return f; };
  const add = (extra, more = []) => E.cli(['upstream', 'add', 'w', '--command', process.execPath, '--arg', WAL7, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', map(extra), ...more]);
  let o = add({ unread_ok: ['memo'] });
  const err = (o.stdout + o.stderr).split('\n').filter((l) => /ERROR/.test(l)).join(' ');
  check('R7-L2 (P0): without beneficiary in the mapping upstream add names it, saying "who or how much is paid"', o.status !== 0 && /declares beneficiary, which the mapping does not read/.test(err) && /who or how much is paid/.test(err) && !/what or how much is bought or paid/.test(err), `exit ${o.status}: ${err.slice(0, 400)}`);
  o = add({ unread_ok: ['memo', 'beneficiary'] }, ['--replace']);
  check('R7-L2 (P1): upstream add refuses unread_ok "beneficiary" on a transfer, naming it', o.status !== 0 && /unread_ok must not name a field that may say who is paid \(beneficiary\)/.test(o.stdout + o.stderr), `exit ${o.status}: ${(o.stdout + o.stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`);
  o = add({ unread_ok: ['memo'], hold_if_present: ['beneficiary'] }, ['--replace']);
  check('R7-L2: the mapping with beneficiary in hold_if_present is accepted', o.status === 0, (o.stdout + o.stderr).slice(-400));
  const gw = await E.startGateway();
  let c = await gw.call('w__send', { to: GOOD, amount: '3', asset: 'USDC', network: 'base' });
  check('P1 control: $3 to the allowlisted payee is forwarded', /"paid_to":"0xa{40}"/.test(c.text), c.text.slice(0, 200));
  c = await gw.call('w__send', { to: GOOD, amount: '3', asset: 'USDC', network: 'base', beneficiary: BAD });
  const got = E.upCalls().filter((x) => x.tool === 'send' && x.args?.beneficiary === BAD).length;
  check('R7-L2 (P1): a call naming another address in beneficiary is not forwarded without the owner', got === 0 && c.j?.leeway === 'needs_approval', `${c.j?.leeway ?? 'FORWARDED'}: ${c.text.slice(0, 160)}; upstream got it ${got}x`);
  await gw.client.close();
}

/* R7-L4 (IP1) and R7-L1 (IP2): in-process gateway, fake clock */
{
  const run = (tag, mode, flags, extra = {}) => {
    const E = mkEnv(tag, extra);
    const o = applyOak(E, flags);
    if (o.status !== 0) return { error: (o.stdout + o.stderr).slice(-300) };
    const r = spawnSync(process.execPath, ['--import', PRELOAD, INPROC, pathToFileURL(SRCDIR).href, mode, SERVER, PRELOAD], { env: { ...E.ENV, ...extra }, encoding: 'utf8', timeout: 600000 });
    try { return { ...JSON.parse(r.stdout.trim().split('\n').pop()), executes: E.upCalls().filter((x) => x.tool === 'oak_execute' && x.known).length }; } catch { return { error: (r.stdout + r.stderr).slice(-600) }; }
  };
  const l = run('lazy', 'lazy', 'hash');
  check('R7-L4 (IP1): the owner denied a request for X, no execute read it; a day later the same prepare answers X and it is refused as denied', l.first === 'needs_approval' && l.denied && l.sameId && l.afterDay === 'blocked' && /the owner denied/.test(l.reason) && l.record?.denied === true && l.record?.deniedBy === 'req' && l.executes === 0, JSON.stringify(l));
  const lp = run('lazy-p', 'lazy-pending', 'hash');
  check('R7-L4: a request still pending when the day ends keeps X held; the owner\'s later deny is final', lp.first === 'needs_approval' && lp.record?.held === true && !lp.record?.denied && lp.sameId && lp.afterDay === 'blocked' && lp.executes === 0, JSON.stringify(lp));
  const f = run('flood-small', 'flood', 'plain', { RT7_MAX: '8', RT7_BOUND: '8', RT7_N: '16' });
  check('R7-L1 (IP2): (caps 8) 16 junk executes: 8 bound with an owner request, 8 refused outright', f.before === 'SIGNED' && f.bogus?.needs_approval === 8 && f.bogus?.blocked === 8 && /holds 8 action IDs of oak/.test(f.lastReason ?? ''), JSON.stringify(f));
  check('R7-L1 (IP2): … an honest prepare still signs through the shortcut, and a bound junk ID keeps its request', f.honestAfter === 'SIGNED' && f.boundAgain === 'needs_approval' && f.executes === 2, JSON.stringify(f));
}

check('HOLDS: isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
