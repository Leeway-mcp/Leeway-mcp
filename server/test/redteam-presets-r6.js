// Red team R6 (retest) of feat/gateway-presets-rh-oak (dc1fe305), kept as regression tests (RETEST-R6.md of the review).
// R6-M1: every owner request an execute makes is bound to the action ID it names (held, a record made if there is none, an
// expired one kept), so its deny is final in any call shape and no later prepare arms the ID; an id_path value that is not
// a string is refused with no request. R6-L1: a signed ID is never forwarded again, also with an approval. R6-L2: shared
// execute tools read one result_id_path. R6-L3: an unread object is named by its fields, unread_ok takes leaves only,
// split names and ratio / mult / factor / lev are size names. R6-L4: the outputSchemas passed on in one tools/list are
// bounded in all. R6-I1: doctor and upstream test name a tool held because its mapping does not fit its schema.
// Offline: mock Oak with flags (fixtures/mock-rt6-oak.mjs), the raw mock of R5 and the fake wallet upstream. The gateway
// runs as a child process with the chain stub preloaded. Isolated: HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and
// every LEEWAY_* in a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const OAK6 = path.join(HERE, 'fixtures', 'mock-rt6-oak.mjs');
const RAW5 = path.join(HERE, 'fixtures', 'mock-rt5-raw.mjs');
const FAKE = path.join(HERE, 'fixtures', 'fake-upstream-mcp.mjs');
const OAKPRESET = path.join(HERE, '..', 'src', 'upstream-presets', 'oak-agent-kit-mcp.json');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt6-presets-'));
const HOME = path.join(ROOT, 'home'); fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true }); fs.mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'nok.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'u.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(ROOT, 'ul.json'), LEEWAY_LEDGER_LOG: path.join(ROOT, 'ul.jsonl'), LEEWAY_APPROVALS: path.join(ROOT, 'ua.json') });
const U = await import('../src/upstreams.js');
const G = await import('../src/mcpgateway.js');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (!cond) failed++; };
const S = (props, extra = {}) => ({ type: 'object', properties: props, ...extra });
const oakTools = () => JSON.parse(fs.readFileSync(OAKPRESET, 'utf8')).tools;

/* ======== unit ======== */
{
  let clock = 1e9; const now = () => clock;
  // R6-M1 (AI1): deny of an ID with no record
  const A = new G.ActionIds({ now, max: 4096 });
  A.deny('oak', 'oak_execute', 'act_never', 'DDDDDDDDDDDDDDDD');
  check('R6-M1 fixed (AI1): deny() of an ID with no record denies it: a later prepare does not arm it, take refuses it', A.issue('oak', 'oak_execute', 'act_never', { tool: 'swap' }, 900) === false && A.take('oak', 'oak_execute', 'act_never').why === 'denied');
  // an expired record is kept by take; bind retires it
  A.issue('oak', 'oak_execute', 'act_exp', { tool: 'swap' }, 10);
  clock += 11000;
  const t1 = A.take('oak', 'oak_execute', 'act_exp');
  check('R6-M1: take() of an expired ID answers expired and keeps the record (the request that follows binds it)', t1.why === 'expired' && A.peek('oak', 'oak_execute', 'act_exp').why === 'expired');
  A.bind('oak', 'oak_execute', 'act_exp');
  check('R6-M1: bind() of the expired ID holds it: a later prepare naming it does not arm it', A.peek('oak', 'oak_execute', 'act_exp').why === 'held' && A.issue('oak', 'oak_execute', 'act_exp', { tool: 'swap' }, 900) === false);
  A.bind('oak', 'oak_execute', 'act_unknown');
  check('R6-M1: bind() of an unknown ID makes a held record, for every execute tool of the upstream', A.peek('oak', 'oak_execute2', 'act_unknown').why === 'held' && A.issue('oak', ['oak_execute', 'oak_execute2'], 'act_unknown', { tool: 'swap' }, 900) === false);
  A.issue('oak', 'oak_execute', 'act_fresh', { tool: 'swap' }, 900); A.bind('oak', 'oak_execute', 'act_fresh');
  check('R6-M1: bind() of a fresh ID retires its shortcut', A.take('oak', 'oak_execute', 'act_fresh').why === 'held');
  check('HOLDS: the bound IDs of one upstream are unknown on another', A.peek('oak2', 'oak_execute', 'act_unknown').why === 'unknown');
  // since R7 (L1) the records bound for IDs no prepare named are kept apart, up to boundMax per upstream (not twice max)
  const C = new G.ActionIds({ now, max: 2, boundMax: 4 });
  for (let i = 0; i < 4; i++) C.bind('oak', 'oak_execute', `act_b${i}`);
  check('R6-M1: bind() keeps up to boundMax records of unknown IDs, then answers false (the call is refused), and keeps them all', C.bind('oak', 'oak_execute', 'act_b4') === false && [0, 1, 2, 3].every((i) => C.peek('oak', 'oak_execute', `act_b${i}`).why === 'held'));
  check('R6-M1: executeIdOf takes a non-empty string up to 1024 characters only', G.executeIdOf('act_1') === 'act_1' && G.executeIdOf(['act_1']) === null && G.executeIdOf({ id: 'x' }) === null && G.executeIdOf(7) === null && G.executeIdOf('') === null && G.executeIdOf('a'.repeat(1025)) === null && G.executeIdOf('id/with+base64=') === 'id/with+base64=');

  // R6-L2: shared execute tools read one result path
  const p = oakTools();
  const e1 = U.entryErrors({ name: 'oak', command: 'node', tools: { ...p, oak_execute: { ...p.oak_execute, shared_issued_by: true }, oak_execute2: { ...p.oak_execute, shared_issued_by: true, result_id_path: 'alt.actionId' } } });
  check('R6-L2 fixed: shared_issued_by with two result_id_paths is refused by the mapping validation', e1.some((e) => /shared_issued_by needs the same result_id_path/.test(e)), JSON.stringify(e1));
  const e2 = U.entryErrors({ name: 'oak', command: 'node', tools: { ...p, oak_execute: { ...p.oak_execute, shared_issued_by: true }, oak_execute2: { ...p.oak_execute, shared_issued_by: true } } });
  check('HOLDS: shared_issued_by with one result_id_path is accepted', e2.length === 0, JSON.stringify(e2));

  // R6-L3: names and containers
  const split = ['quan_tity', 'q_t_y', 'qu.antity', 'quan-tity', 'quan\u00A0tity', 'quan\u3000tity', 'quan\uFF0Dtity', 'ratio', 'mult', 'factor', 'lev', 'x', 'f_e_e', 'legRatio', 'size_mult'];
  const miss = split.filter((n) => !U.isSizeField(n));
  check('R6-L3 fixed: split names (quan_tity, q_t_y, qu.antity, NBSP, ideographic space, fullwidth hyphen) and ratio / mult / factor / lev / x are size names', miss.length === 0, miss.map((x) => JSON.stringify(x)).join(', '));
  const clean = ['slot', 'pilot', 'account', 'account_number', 'community', 'weight', 'symbol', 'side', 'type', 'ref_id', 'time_in_force', 'limit_price', 'stop_price', 'memo', 'chain', 'to', 'token', 'duration', 'idempotencyKey', 'decimals', 'wallet_id', 'endpoint_url', 'method', 'body', 'currency_code', 'invoice_id', 'note_to_payer', 'from', 'fromAsset', 'toChain', 'capture_id', 'client_order_id', 'extended_hours', 'order_type', 'kind'];
  const fp = clean.filter((n) => U.isSizeField(n));
  check('HOLDS: plain names are still not size names (duration, account_number, time_in_force, kind, ...)', fp.length === 0, fp.join(', '));
  const spec = { class: 'spend', amount: 'amount', unit: 'decimal', asset: 'USD', payee: 'to' };
  const sc = S({ amount: {}, to: {}, opts: S({ kind: {}, note: {} }), legs: { type: 'array', items: S({ side: {}, ref: {} }) } });
  const f1 = U.mappingFieldProblems(spec, sc);
  const paths = f1.map((f) => `${f.path}:${f.role}`).sort().join(',');
  check('R6-L3 fixed (F3): an unread object or array is named by its fields, down to the leaves, not by itself', paths === 'legs.ref:unread,legs.side:unread,opts.kind:unread,opts.note:unread', paths);
  const t1t = U.fieldProblemsText(f1);
  check('R6-L3: … and the ERROR text names them (opts.kind, opts.note, legs.side, legs.ref)', /opts\.kind/.test(t1t) && /legs\.ref/.test(t1t), t1t);
  const f2 = U.mappingFieldProblems({ ...spec, unread_ok: ['opts'] }, S({ amount: {}, to: {}, opts: S({ kind: {}, mult: {}, ratio: {} }) }));
  check('R6-L3 fixed (F3b): unread_ok naming a parent with fields is an ERROR (vouched_container, its fields listed); the size names under it are flagged too', f2.some((f) => f.path === 'opts' && f.role === 'vouched_container' && f.fields.includes('opts.kind')) && f2.some((f) => f.path === 'opts.mult' && f.role === 'unread_size') && f2.some((f) => f.path === 'opts.ratio' && f.role === 'unread_size'), JSON.stringify(f2));
  check('R6-L3: … the ERROR text tells the owner to list the fields inside, not the parent', /unread_ok lists opts \(fields: opts\.kind/.test(U.fieldProblemsText(f2)), U.fieldProblemsText(f2));
  check('HOLDS: unread_ok listing the leaves (opts.kind, opts.note, legs.side, legs.ref) is accepted', U.mappingFieldProblems({ ...spec, unread_ok: ['opts.kind', 'opts.note', 'legs.side', 'legs.ref'] }, sc).length === 0);
  check('HOLDS: an open object (no declared fields) in unread_ok is a leaf: accepted', U.mappingFieldProblems({ ...spec, unread_ok: ['extra'] }, S({ amount: {}, to: {}, extra: { type: 'object' } })).length === 0);
  check('HOLDS: a preset-documented `body.*` still covers the fields under body', U.mappingFieldProblems(spec, S({ amount: {}, to: {}, body: S({ a: {}, b: S({ c: {} }) }) }), ['to', 'amount', 'body', 'body.*']).length === 0);
  const f3 = U.mappingFieldProblems(spec, S({ amount: {}, to: {}, idk: S({ key: {}, feeRecipient: {} }) }), ['to', 'amount', 'idk']);
  check('R6-L3: a documented field the live schema declares as an object: its undocumented fields are named', f3.some((f) => f.path === 'idk.key') && f3.some((f) => f.path === 'idk.feeRecipient'), JSON.stringify(f3));
  let deep = S({ leaf: {} }); for (let i = 0; i < 12; i++) deep = S({ node: deep });
  const f4 = U.mappingFieldProblems(spec, S({ amount: {}, to: {}, deep }));
  check('R6-L3: an unread parent nested deeper than the walk reads is named itself (never silent)', f4.some((f) => f.role === 'unread' && f.path.startsWith('deep')), JSON.stringify(f4));
}

/* ======== end to end ======== */
const mkEnv = (tag, extra = {}) => {
  const D = path.join(ROOT, tag); fs.mkdirSync(D, { recursive: true });
  const UP_LOG = path.join(D, 'up.jsonl');
  const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([kk]) => !/^(LEEWAY_|STUB_|MOCK_|FAKE_UPSTREAM)/i.test(kk))),
    HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: path.join(D, 'upstreams.json'),
    LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
    LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
    LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', MOCK_UPSTREAM_LOG: UP_LOG, FAKE_UPSTREAM_LOG: UP_LOG, ...extra };
  const cli = (args, x = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...ENV, ...x }, encoding: 'utf8', timeout: 180000 });
  const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const execCalls = (id) => upCalls().filter((x) => /^oak_execute2?$/.test(x.tool) && (x.resolved ?? x.args?.actionId) === id);
  const PAUSE = path.join(D, 'ledger.pause.json');
  const pause = () => fs.writeFileSync(PAUSE, JSON.stringify({ until: new Date(Date.now() + 3600e3).toISOString(), rules: ['rt6'], seqs: [] }));
  const unpause = () => fs.rmSync(PAUSE, { force: true });
  const approvals = () => { try { return JSON.parse(fs.readFileSync(path.join(D, 'approvals.json'), 'utf8')).items ?? []; } catch { return []; } };
  const startGateway = async (x = {}) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, ...x }, stderr: 'pipe' });
    transport.stderr.on('data', () => {});
    const client = new Client({ name: 'rt6-agent', version: '1.0.0' });
    await client.connect(transport);
    const call = async (name, args, meta) => { const res = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }, undefined, { timeout: 300000 }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
    return { client, call };
  };
  return { D, ENV, cli, upCalls, execCalls, pause, unpause, approvals, startGateway };
};
const prepId = (c) => { try { return JSON.parse(c.text).actionId; } catch { return null; } };
const executed = (c) => /"executed":true/.test(c.text);
const what = (c) => (executed(c) ? 'SIGNED' : c.j?.leeway ?? c.text.slice(0, 60));
const reasons = (c) => (c.j?.reasons ?? []).join(' ') || c.j?.reason || '';
const swap = (gw, amt = '3000000') => gw.call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: amt, slippageBps: 50 });
const exec = (gw, id, extra = {}, meta, tool = 'oak_execute') => gw.call(`oak__${tool}`, { actionId: id, ...extra }, meta);
const AP = 'leeway/approval_id';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const writeMap = (D, n, tools) => { const f = path.join(D, `${n}.json`); fs.writeFileSync(f, JSON.stringify({ unmapped: 'deny', tools })); return f; };
const addOak = (E, flags, MAP, x = {}) => E.cli(['upstream', 'add', 'oak', '--command', process.execPath, '--arg', OAK6, '--arg', flags, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', MAP], x);

/* R6-M1, R6-L1 on the shipped Oak preset */
{
  const E = mkEnv('deny');
  const o = E.cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', '--command', process.execPath, '--arg', OAK6, '--arg', 'plain', '--env-from', 'MOCK_UPSTREAM_LOG']);
  check('setup: the shipped Oak preset applied (presets apply) on the mock', o.status === 0, (o.stdout + o.stderr).slice(-400));
  const gw = await E.startGateway();
  // DN1: a fresh ID, an extra argument, the owner denies that request, then the plain call
  let c = await swap(gw); const id = prepId(c);
  c = await exec(gw, id, { confirm: true }); const r = c.j?.approval_id;
  check('setup DN1: a fresh ID sent with an extra argument (confirm) makes a request', c.j?.leeway === 'needs_approval' && r, what(c));
  E.cli(['deny', r]);
  const n0 = E.approvals().length;
  const seq = [];
  for (const args of [{ actionId: id }, { actionId: id, confirm: true }, { actionId: [id] }]) { c = await gw.call('oak__oak_execute', args); seq.push(what(c)); }
  check('R6-M1 fixed (DN1): the owner denied that request; the plain call, the extra-argument call and [X] are refused, no new request, nothing signed', seq.every((s) => s === 'blocked') && E.approvals().length === n0 && E.execCalls(id).length === 0, `${seq.join(', ')}; new requests ${E.approvals().length - n0}; executes ${E.execCalls(id).length}`);
  check('R6-M1: … the plain re-send names the deny', /owner denied signing this action/.test(reasons(await exec(gw, id))));
  // DN1b: the ID wrapped in an array, an object, a number, nothing: refused outright, no request
  c = await swap(gw); const idb = prepId(c);
  const m0 = E.approvals().length;
  const outs = [];
  for (const v of [[idb], { id: idb }, 7, undefined]) { c = await gw.call('oak__oak_execute', v === undefined ? {} : { actionId: v }); outs.push(`${what(c)}`); }
  check('R6-M1 fixed (DN1b): an id_path value that is not a string ([X], an object, a number, none) is refused outright, with no request', outs.every((s) => s === 'blocked') && E.approvals().length === m0 && E.execCalls(idb).length === 0 && /must be the action ID, as a string/.test(reasons(c)), `${outs.join(', ')}; new requests ${E.approvals().length - m0}`);
  c = await exec(gw, idb);
  check('R6-M1 fixed (DN1b): … and the ID inside [X] lost its shortcut: the plain call of X then waits for the owner, not signed', c.j?.leeway === 'needs_approval' && E.execCalls(idb).length === 0, what(c));
  // ST1: a request made while X is fresh binds X: the plain call waits on it; the approved call signs X once
  c = await swap(gw); const s1 = prepId(c);
  c = await exec(gw, s1, { confirm: true }); const rs = c.j?.approval_id;
  c = await exec(gw, s1);
  check('R6-M1/L1 (ST1): after a request for fresh X, the plain call waits on that request (the shortcut is retired), not signed', c.j?.leeway === 'needs_approval' && c.j?.approval_id === rs && E.execCalls(s1).length === 0, `${what(c)} ${c.j?.approval_id} vs ${rs}`);
  E.cli(['approve', rs]);
  c = await exec(gw, s1, { confirm: true }, { [AP]: rs });
  const sig = executed(c);
  const after = [];
  for (const [x, m] of [[{}, null], [{ confirm: true }, { [AP]: rs }], [{ confirm: true }, null]]) { const cc = await exec(gw, s1, x, m ?? undefined); after.push(what(cc)); }
  check('R6-L1 fixed (ST1): the approved call signs X once; every later call (plain, the approval re-used) is refused, X forwarded once', sig && after.every((s) => s === 'blocked') && E.execCalls(s1).length === 1, `${sig}; ${after.join(', ')}; executes ${E.execCalls(s1).length}`);
  // ST2: held X (brake), two requests, both approved: X is signed once
  c = await swap(gw); const h = prepId(c);
  E.pause(); c = await exec(gw, h); const r1 = c.j?.approval_id;
  c = await exec(gw, h, { confirm: true }); const r2 = c.j?.approval_id;
  E.cli(['approve', r1]); E.unpause();
  c = await exec(gw, h, {}, { [AP]: r1 }); const a1 = executed(c);
  if (r2 && r2 !== r1) E.cli(['approve', r2]);
  c = await exec(gw, h, { confirm: true }, { [AP]: r2 });
  check('R6-L1 fixed (ST2): held X with two approved requests is signed once; the second approval is refused (used), no new request', a1 && c.j?.leeway === 'blocked' && /signed through the gateway already/.test(reasons(c)) && E.execCalls(h).length === 1, `${a1}; R2 ${r2 === r1 ? 'same' : 'new'} → ${what(c)}; executes ${E.execCalls(h).length}`);
  // an unknown ID (no prepare named it): the request binds it; after the deny a prepare answering it does not arm it
  c = await exec(gw, 'act_not_prepared'); const ru = c.j?.approval_id;
  E.cli(['deny', ru]);
  const k0 = E.approvals().length;
  c = await exec(gw, 'act_not_prepared');
  check('R6-M1 fixed: an unknown ID: the request binds it, and after the deny the re-send is refused with no new request', c.j?.leeway === 'blocked' && E.approvals().length === k0, `${what(c)}; new ${E.approvals().length - k0}`);
  await gw.client.close();
}

/* R6-M1 (DN2): an expired ID: the request binds it, the deny is final, a re-prepare of the same ID does not arm it */
{
  const E = mkEnv('deny-exp');
  const p = oakTools();
  const o = addOak(E, 'hash', writeMap(E.D, 'ttl10', { ...p, oak_execute: { ...p.oak_execute, ttl_sec: 10 } }));
  check('setup DN2: Oak mapping with ttl_sec 10 on the deterministic-ID mock', o.status === 0, (o.stdout + o.stderr).slice(-300));
  const gw = await E.startGateway();
  let c = await swap(gw, '2000000'); const x = prepId(c);
  await sleep(11000);
  c = await exec(gw, x); const r = c.j?.approval_id;
  check('setup DN2: the execute after ttl_sec makes a request (expired)', c.j?.leeway === 'needs_approval' && /ttl_sec/.test(reasons(c)), `${what(c)} ${reasons(c).slice(0, 200)}`);
  E.cli(['deny', r]);
  const n0 = E.approvals().length;
  c = await exec(gw, x); const again = what(c);
  c = await swap(gw, '2000000'); const x2 = prepId(c);
  c = await exec(gw, x2);
  check('R6-M1 fixed (DN2): after the deny the re-send is refused with no new request; the re-prepare answers the same ID and it is still refused, never signed', again === 'blocked' && x2 === x && c.j?.leeway === 'blocked' && E.approvals().length === n0 && E.execCalls(x).length === 0, `${again}; ${x2 === x ? 'same ID' : 'other ID'}; ${what(c)}; new ${E.approvals().length - n0}; executes ${E.execCalls(x).length}`);
  await gw.client.close();
}

/* R6-L2: shared execute tools with two result paths are refused */
{
  const E = mkEnv('shared');
  const p = oakTools();
  const o = addOak(E, 'twoids', writeMap(E.D, 'shared-alt', { ...p, oak_execute: { ...p.oak_execute, shared_issued_by: true }, oak_execute2: { ...p.oak_execute, shared_issued_by: true, result_id_path: 'alt.actionId' } }));
  check('R6-L2 fixed (S1): upstream add of shared execute tools reading two result_id_paths is refused (nothing written)', o.status !== 0 && /same result_id_path/.test(o.stdout + o.stderr) && !fs.existsSync(path.join(E.D, 'upstreams.json')), `exit ${o.status}: ${(o.stdout + o.stderr).slice(-300)}`);
}

/* R6-L4: the outputSchemas of one tools/list are bounded in all */
{
  const E = mkEnv('list');
  const F = path.join(E.D, 'raw-tools.json');
  const N = 30, K = 1900;
  const big = { type: 'object', properties: Object.fromEntries(Array.from({ length: K }, (_, i) => [`field_${i}`, { type: 'string' }])) };
  const size = U.canonicalJson(big).length;
  fs.writeFileSync(F, JSON.stringify({ tools: Array.from({ length: N }, (_, k) => ({ name: `po${k}`, inputSchema: { type: 'object' }, outputSchema: big })) }));
  const MF = writeMap(E.D, 'raw-map', Object.fromEntries(Array.from({ length: N }, (_, k) => [`po${k}`, { class: 'read' }])));
  const o = E.cli(['upstream', 'add', 'po', '--command', process.execPath, '--arg', RAW5, '--arg', F, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', MF, '--no-pin']);
  check('setup: a raw upstream with 30 tools, each with an outputSchema under 64 KB', o.status === 0 && size < 65536 && size > 40000, `${o.status} ${size} ${(o.stdout + o.stderr).slice(-200)}`);
  const gw = await E.startGateway();
  const listed = (await gw.client.listTools(undefined, { timeout: 120000 })).tools.filter((t) => /^po__po\d+$/.test(t.name));
  const withOut = listed.filter((t) => t.outputSchema);
  const total = withOut.reduce((a, t) => a + U.canonicalJson(t.outputSchema).length, 0);
  check('R6-L4 fixed: all 30 tools are listed, and the outputSchemas passed on stay within 256 KB in all (the rest without theirs)', listed.length === N && withOut.length > 0 && withOut.length < N && total <= 262144 + 4096 * withOut.length, `listed ${listed.length}, with outputSchema ${withOut.length}, ${total} bytes`);
  const c = await gw.call('po__po29', {});
  check('HOLDS: a tool listed without its outputSchema still works', /raw\/po29 ok/.test(c.text), c.text.slice(0, 80));
  await gw.client.close();
}

/* R6-I1: doctor and upstream test name a tool held because its mapping does not fit its schema */
{
  const SPEND = { class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'to', chain_path: 'network' };
  // a pinned entry from before the strict rule: pinned, memo not read and not vouched
  const E1 = mkEnv('i1-pin');
  const OKMAP = path.join(E1.D, 'ok.json'); fs.writeFileSync(OKMAP, JSON.stringify({ tools: { get_balance: { class: 'read' }, send_payment: { ...SPEND, unread_ok: ['memo'] } } }));
  let o = E1.cli(['upstream', 'add', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--mapping', OKMAP]);
  const pinned = (() => { try { return JSON.parse(fs.readFileSync(path.join(E1.D, 'upstreams.json'), 'utf8')).upstreams[0]; } catch { return null; } })();
  check('setup: the wallet added with memo vouched, send_payment pinned', o.status === 0 && pinned?.schemas?.send_payment, (o.stdout + o.stderr).slice(-300));
  const E2 = mkEnv('i1-old');
  const { proof, ...old } = pinned ?? {};
  old.tools = { get_balance: { class: 'read' }, send_payment: SPEND };
  fs.writeFileSync(path.join(E2.D, 'upstreams.json'), JSON.stringify({ version: 1, upstreams: [old] }, null, 2));
  o = E2.cli(['doctor']);
  check('R6-I1 fixed (a): doctor flags the pinned entry whose send_payment is held by the strict rule (✗, names memo and unread_ok), exit 1', o.status !== 0 && /✗ mcp spend firewall\s+upstream wallet: the mapping does not fit the live input schema of send_payment/.test(o.stdout) && /memo/.test(o.stdout) && /unread_ok/.test(o.stdout) && !/input schema CHANGED/.test(o.stdout), o.stdout.split('\n').filter((l) => /mcp spend firewall|fix:/.test(l)).join(' | ').slice(0, 700));
  o = E2.cli(['upstream', 'test', 'wallet']);
  check('R6-I1: upstream test says the tool was pinned before but every call waits now, and why', o.status !== 0 && /send_payment\s+\(the mapping does not fit its input schema/.test(o.stdout) && /pinned before, but every call waits for you now/.test(o.stdout), o.stdout.slice(0, 700));
  // a tool never pinned because of a mapping ERROR: not "input schema CHANGED"
  const E3 = mkEnv('i1-never');
  const BAD = path.join(E3.D, 'bad.json'); fs.writeFileSync(BAD, JSON.stringify({ tools: { get_balance: { class: 'read' }, send_payment: SPEND } }));
  o = E3.cli(['upstream', 'add', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--mapping', BAD]);
  check('setup: the same mapping without unread_ok is added with an ERROR (exit 1), send_payment not pinned', o.status === 1 && /ERROR/.test(o.stdout + o.stderr), `${o.status} ${(o.stdout + o.stderr).slice(-300)}`);
  o = E3.cli(['doctor']);
  check('R6-I1 fixed (b): doctor names the mapping problem of the never-pinned tool, not "input schema CHANGED"', /the mapping does not fit the live input schema of send_payment/.test(o.stdout) && !/CHANGED since the owner pinned it for[^\n]*send_payment/.test(o.stdout), o.stdout.split('\n').filter((l) => /mcp spend firewall/.test(l)).join(' | ').slice(0, 600));
  o = E3.cli(['upstream', 'test', 'wallet']);
  check('R6-I1: upstream test: "never pinned", no --accept-schema advice for that tool', /never pinned, every call waits for you/.test(o.stdout) && !/CHANGED since pinned for[^\n]*send_payment/.test(o.stdout) && !/send_payment\s+\(input schema changed/.test(o.stdout), o.stdout.slice(0, 700));
}

check('HOLDS: isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
