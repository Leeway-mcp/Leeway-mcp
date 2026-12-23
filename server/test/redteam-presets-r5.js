// Red team R5 (retest) of feat/gateway-presets-rh-oak (8712a30e), kept as regression tests (RETEST-R5.md of the review).
// R5-M1: an action ID's held, denied and signed state is kept per upstream and ID, for every execute tool, and two execute
// tools may share an issued_by tool only with shared_issued_by on both. R5-L1: a denied ID stays refused in any call shape.
// R5-L2: the record cap evicts only fresh records; a denied ID is kept while the process runs. R5-L3: every spend tool is
// strict (each unread field is read or vouched for), names are folded before matching, fees, tips and dollar words are
// amount words. R5-I1: the 20000 bound counts fields. R5-I2: upstreams are listed without the SDK's output validators, and
// a huge outputSchema is not passed on. Offline: mock Oak with two execute tools (fixtures/mock-rt5-oak.mjs), the R2 Oak
// mock, a raw mock (fixtures/mock-rt5-raw.mjs) and the R4 RH raw mock. The gateway runs as a child process with the chain
// stub preloaded. Isolated: HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and every LEEWAY_* in a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const MOCK_R2 = path.join(HERE, 'fixtures', 'mock-redteam-presets-r2.mjs');
const OAK5 = path.join(HERE, 'fixtures', 'mock-rt5-oak.mjs');
const RAW5 = path.join(HERE, 'fixtures', 'mock-rt5-raw.mjs');
const RHRAW = path.join(HERE, 'fixtures', 'mock-rt4-rh-raw.mjs');
const ASSUMED = path.join(HERE, '..', '..', 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json');
const OAKPRESET = path.join(HERE, '..', 'src', 'upstream-presets', 'oak-agent-kit-mcp.json');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt5-presets-'));
const HOME = path.join(ROOT, 'home'); fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true }); fs.mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'nok.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'u.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(ROOT, 'ul.json'), LEEWAY_LEDGER_LOG: path.join(ROOT, 'ul.jsonl'), LEEWAY_APPROVALS: path.join(ROOT, 'ua.json') });
const U = await import('../src/upstreams.js');
const G = await import('../src/mcpgateway.js');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (!cond) failed++; };
const rha = JSON.parse(fs.readFileSync(ASSUMED, 'utf8')).tools;
const S = (props, extra = {}) => ({ type: 'object', properties: props, ...extra });

/* ======== unit ======== */
{
  const noHold = { class: 'spend', amount: 'amount', unit: 'decimal', asset: 'USD', payee: 'to' };
  const strictSpec = rha.place_equity_order;
  const base = { account_number: {}, symbol: {}, side: {}, type: {}, dollar_amount: {}, quantity: {}, ref_id: {} };
  // R5-L3: names the R4 word rule missed
  const odd = ['quantіty' /* Cyrillic і */, 'ԛty' /* Cyrillic qa */, 'ｑｔｙ' /* fullwidth */, 'qu\u200Bantity' /* ZWSP */, 'q\u00ADty' /* soft hyphen */, 'ˢᶻ', 'quantité', 'Quantität', '数量', 'количество'];
  const fees = ['fee', 'fees', 'tip', 'priorityFee', 'priority_fee', 'maxFeePerGas', 'maxPriorityFeePerGas', 'gasPrice', 'gas', 'gasLimit', 'jitoTip', 'feeRecipient', 'feeBps', 'tipAmount'];
  const money = ['dollars', 'usd', 'usdValue', 'cash', 'cost', 'total', 'sum', 'collateral', 'margin', 'budget', 'principal', 'money', 's', 'q', 'n', 'num', 'number', 'how_many'];
  for (const [label, names] of [['look-alike, invisible and non-ASCII names', odd], ['fee, tip and gas names', fees], ['dollar, cash, total names and raw `s`', money]]) {
    const miss = names.filter((n) => !U.isSizeField(n));
    check(`R5-L3 fixed: ${label} read as size or amount fields (cannot be vouched for)`, miss.length === 0, miss.map((x) => JSON.stringify(x)).join(', '));
    const top = names.filter((n) => !U.mappingFieldProblems(noHold, S({ amount: {}, to: {}, [n]: {} })).some((p) => p.path === n));
    check(`R5-L3 fixed: a mapping without hold_if_present: ${label} are ERRORs`, top.length === 0, top.map((x) => JSON.stringify(x)).join(', '));
    const under = names.filter((n) => !U.mappingFieldProblems(strictSpec, S({ ...base, type: S({ kind: {}, [n]: {} }) })).some((p) => p.path === `type.${n}`));
    check(`R5-L3 fixed: ${label} under the vouched parent \`type\` (assumed RH mapping) are ERRORs`, under.length === 0, under.map((x) => JSON.stringify(x)).join(', '));
  }
  check('R5-L3: foldName maps look-alikes, compatibility forms and invisible characters to the Latin name', U.foldName('quantіty') === 'quantity' && U.foldName('ｑｔｙ') === 'qty' && U.foldName('qu\u200Bantity') === 'quantity' && U.foldName('q\u00ADty') === 'qty' && U.foldName('ˢᶻ') === 'sz');
  const clean = ['slot', 'pilot', 'allotment', 'unite', 'account', 'account_number', 'community', 'weight', 'symbol', 'side', 'type', 'ref_id', 'time_in_force', 'limit_price', 'stop_price', 'memo', 'chain', 'to', 'token', 'checksum', 'overall', 'idempotencyKey', 'decimals', 'wallet_id', 'endpoint_url', 'method', 'body', 'currency_code', 'invoice_id', 'note_to_payer', 'from', 'fromAsset', 'toChain', 'capture_id'];
  const fp = clean.filter((n) => U.isSizeField(n));
  check('HOLDS: plain names are not size fields (slot, account_number, memo, the RH and preset fields, ...)', fp.length === 0, fp.join(', '));
  // strict for every spend tool
  const plain = U.mappingFieldProblems(noHold, S({ amount: {}, to: {}, memo: {} }));
  check('R5-L3 fixed: a mapping without hold_if_present: an unread plain field (memo) is an ERROR too (unread)', plain.some((p) => p.path === 'memo' && p.role === 'unread'), JSON.stringify(plain));
  check('HOLDS: … listed in unread_ok it is accepted', U.mappingFieldProblems({ ...noHold, unread_ok: ['memo'] }, S({ amount: {}, to: {}, memo: {} })).length === 0);
  check('R5-L3: a field the preset\'s sources document counts as vouched (Circle memo, documented)', U.mappingFieldProblems(noHold, S({ amount: {}, to: {}, memo: {} }), ['to', 'amount', 'memo']).length === 0);
  check('R5-L3: … a documented `body.*` covers the fields under body', U.mappingFieldProblems(noHold, S({ amount: {}, to: {}, body: S({ x: {} }) }), ['to', 'amount', 'body', 'body.*']).length === 0);
  check('R5-L3: … but a documented name never covers a size field (documented fee is still an ERROR)', U.mappingFieldProblems(noHold, S({ amount: {}, to: {}, fee: {} }), ['to', 'amount', 'fee']).some((p) => p.path === 'fee'));
  const ue = (x) => U.entryErrors({ name: 'x', command: 'node', tools: { t: { class: 'spend', amount: 'dollar_amount', asset: 'USD', ...x } } });
  check('R5-L3: unread_ok naming a fee, dollars or tip is refused', ['fee', 'dollars', 'opts.tip', 'priorityFee'].every((f) => ue({ unread_ok: [f] }).some((e) => /may size the order/.test(e))));
  check('R5-L3: … and a look-alike name is not a path unread_ok accepts', ue({ unread_ok: ['quantіty'] }).length > 0);
  const msg = U.fieldProblemsText([{ path: 'tgtCcy', role: 'unread' }]);
  check('R5-I3: the unread-field ERROR says never to vouch for a field that switches the unit (OKX tgtCcy, Kraken oflags)', /tgtCcy/.test(msg) && /oflags/.test(msg), msg);

  // R5-I1: the bound counts fields
  const fields = (n) => S(Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, { type: 'string' }])));
  const roles = (n) => new Set(U.mappingFieldProblems({ class: 'spend', amount: 'f0', unit: 'decimal', asset: 'USD' }, fields(n), Array.from({ length: n }, (_, i) => `f${i}`)).map((p) => p.role));
  check('R5-I1 fixed: a flat schema of 20000 documented fields is checked (no problem); 20001 fields are too_large', roles(20000).size === 0 && roles(20001).has('too_large'), `${[...roles(20000)]} / ${[...roles(20001)]}`);
  check('R5-I1: too_large is reported first, also when other problems fill the list', U.mappingFieldProblems({ class: 'spend', amount: 'f0', unit: 'decimal', asset: 'USD' }, fields(20001))[0]?.role === 'too_large');

  // R5-M1: executeErrors and one record per (upstream, ID)
  const p = JSON.parse(fs.readFileSync(OAKPRESET, 'utf8'));
  const two = { ...p.tools, oak_execute2: { ...p.tools.oak_execute } };
  const e1 = U.entryErrors({ name: 'oak', command: 'node', tools: two });
  check('R5-M1 fixed: two execute tools with the same issued_by are refused by the mapping validation', e1.some((e) => /oak_execute and oak_execute2: both are issued_by/.test(e)), JSON.stringify(e1));
  const e2 = U.entryErrors({ name: 'oak', command: 'node', tools: { ...p.tools, oak_execute: { ...p.tools.oak_execute, shared_issued_by: true }, oak_execute2: { ...p.tools.oak_execute, shared_issued_by: true } } });
  check('R5-M1: … accepted with "shared_issued_by": true on both', e2.length === 0, JSON.stringify(e2));
  check('R5-M1: shared_issued_by must be a boolean', U.entryErrors({ name: 'oak', command: 'node', tools: { ...p.tools, oak_execute: { ...p.tools.oak_execute, shared_issued_by: 'yes' } } }).some((e) => /shared_issued_by must be true or false/.test(e)));
  let clock = 1e9; const now = () => clock;
  const A = new G.ActionIds({ now, max: 4096 });
  const both = ['oak_execute', 'oak_execute2'];
  A.issue('oak', both, 'act_x', { tool: 'swap' }, 900); A.hold('oak', 'oak_execute', 'act_x'); A.deny('oak', 'oak_execute', 'act_x', 'DDDDDDDDDDDDDDDD');
  check('R5-M1 fixed: an ID denied through one execute tool is denied through the other', A.take('oak', 'oak_execute2', 'act_x').why === 'denied');
  A.issue('oak', both, 'act_h', { tool: 'swap' }, 900); A.hold('oak', 'oak_execute', 'act_h');
  check('R5-M1: an ID held through one execute tool is held for the other', A.take('oak', 'oak_execute2', 'act_h').why === 'held');
  A.issue('oak', both, 'act_u', { tool: 'swap' }, 900);
  const u1 = A.take('oak', 'oak_execute', 'act_u'), u2 = A.take('oak', 'oak_execute2', 'act_u');
  check('R5-M1: an ID signed through one execute tool is used for the other', u1.ok && u2.why === 'used');
  A.issue('oak', 'oak_execute', 'act_one', { tool: 'swap' }, 900);
  check('HOLDS: an ID issued for one execute tool only is unknown to another', A.peek('oak', 'oak_execute2', 'act_one').why === 'unknown' && A.peek('oak', 'oak_execute', 'act_one').ok);
  check('HOLDS: the same ID on another upstream is unknown', A.peek('oak2', 'oak_execute', 'act_one').why === 'unknown');
  A.markUsed('oak', 'oak_execute', 'act_never_issued');
  check('R5-M1: an execute the owner approved for an ID the gateway never issued retires it too (a later prepare does not arm it)', A.issue('oak', 'oak_execute', 'act_never_issued', { tool: 'swap' }, 900) === false);

  // R5-L2: the cap evicts fresh records only; a denied ID is kept while the process runs
  const B = new G.ActionIds({ now, max: 4096 });
  B.issue('oak', 'oak_execute', 'act_deny', { tool: 'swap' }, 900); B.hold('oak', 'oak_execute', 'act_deny'); B.deny('oak', 'oak_execute', 'act_deny', 'BBBBBBBBBBBBBBBB');
  for (let i = 0; i < 4100; i++) B.issue('oak', 'oak_execute', `act_f${i}`, { tool: 'swap' }, 900);
  check('R5-L2 fixed: 4100 newer prepares do not evict a denied ID; it is not re-armed', B.peek('oak', 'oak_execute', 'act_deny').why === 'denied' && B.issue('oak', 'oak_execute', 'act_deny', { tool: 'swap' }, 900) === false);
  check('HOLDS: at the cap the oldest fresh records are the ones dropped', B.peek('oak', 'oak_execute', 'act_f0').why === 'unknown' && B.peek('oak', 'oak_execute', 'act_f4099').ok);
  const C = new G.ActionIds({ now, max: 4 });
  for (let i = 0; i < 4; i++) { C.issue('oak', 'oak_execute', `act_r${i}`, { tool: 'swap' }, 900); C.hold('oak', 'oak_execute', `act_r${i}`); }
  check('R5-L2: with only retired records at the cap, issue() answers false (that execute waits for the owner) and keeps them all', C.issue('oak', 'oak_execute', 'act_new', { tool: 'swap' }, 900) === false && [0, 1, 2, 3].every((i) => C.peek('oak', 'oak_execute', `act_r${i}`).why === 'held'));
  clock += 86_400_000 * 30;
  B.issue('oak', 'oak_execute', 'act_tick', { tool: 'swap' }, 900); // purges what expired
  check('R5-L2: a denied ID is still denied 30 days later (kept while the process runs)', B.peek('oak', 'oak_execute', 'act_deny').why === 'denied');
  const H = new G.ActionIds({ now, max: 16 });
  H.issue('oak', 'oak_execute', 'act_held', { tool: 'swap' }, 900); H.hold('oak', 'oak_execute', 'act_held');
  clock += 86_400_000 - 1000; H.issue('oak', 'oak_execute', 'act_t1', { tool: 'swap' }, 900);
  const heldDay = H.peek('oak', 'oak_execute', 'act_held').why;
  clock += 2000; H.issue('oak', 'oak_execute', 'act_t2', { tool: 'swap' }, 900);
  check('R5-L2: a held (not denied) ID is kept exactly a day after the hold, as documented', heldDay === 'held' && H.peek('oak', 'oak_execute', 'act_held').why === 'unknown');
}

/* ======== end to end ======== */
const mkEnv = (tag, extra = {}) => {
  const D = path.join(ROOT, tag); fs.mkdirSync(D, { recursive: true });
  const UP_LOG = path.join(D, 'up.jsonl');
  const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([kk]) => !/^(LEEWAY_|STUB_|MOCK_)/i.test(kk))),
    HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: path.join(D, 'upstreams.json'),
    LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
    LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
    LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', MOCK_UPSTREAM_LOG: UP_LOG, ...extra };
  const cli = (args, x = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...ENV, ...x }, encoding: 'utf8', timeout: 120000 });
  const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const execCalls = (id) => upCalls().filter((x) => /^oak_execute2?$/.test(x.tool) && x.args?.actionId === id);
  const PAUSE = path.join(D, 'ledger.pause.json');
  const pause = () => fs.writeFileSync(PAUSE, JSON.stringify({ until: new Date(Date.now() + 3600e3).toISOString(), rules: ['rt5'], seqs: [] }));
  const unpause = () => fs.rmSync(PAUSE, { force: true });
  const approvals = () => { try { return JSON.parse(fs.readFileSync(path.join(D, 'approvals.json'), 'utf8')).items ?? []; } catch { return []; } };
  const startGateway = async (x = {}) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, ...x }, stderr: 'pipe' });
    transport.stderr.on('data', () => {});
    const client = new Client({ name: 'rt5-agent', version: '1.0.0' });
    await client.connect(transport);
    const call = async (name, args, meta) => { const res = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }, undefined, { timeout: 300000 }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
    return { client, call };
  };
  return { D, cli, upCalls, execCalls, pause, unpause, approvals, startGateway };
};
const prepId = (c) => { try { return JSON.parse(c.text).actionId; } catch { return null; } };
const executed = (c) => /"executed":true/.test(c.text);
const what = (c) => (executed(c) ? 'SIGNED' : c.j?.leeway ?? c.text.slice(0, 60));
const reasons = (c) => (c.j?.reasons ?? []).join(' ') || c.j?.reason || '';
const swap = (gw, amt = '3000000') => gw.call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: amt, slippageBps: 50 });
const exec = (gw, id, tool = 'oak_execute', extra = {}, meta) => gw.call(`oak__${tool}`, { actionId: id, ...extra }, meta);
const AP = 'leeway/approval_id';

/* R5-M1 end to end: two execute tools of the same prepares */
{
  const E = mkEnv('two');
  const p = JSON.parse(fs.readFileSync(OAKPRESET, 'utf8'));
  const MAP0 = path.join(E.D, 'map-overlap.json');
  fs.writeFileSync(MAP0, JSON.stringify({ unmapped: 'deny', tools: { ...p.tools, oak_execute2: { ...p.tools.oak_execute } } }));
  let o = E.cli(['upstream', 'add', 'oak', '--command', process.execPath, '--arg', OAK5, '--arg', 'plain', '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', MAP0]);
  check('R5-M1 fixed: upstream add of a mapping with two execute tools sharing issued_by is refused (nothing written)', o.status !== 0 && /both are issued_by/.test(o.stdout + o.stderr) && !fs.existsSync(path.join(E.D, 'upstreams.json')), `exit ${o.status}: ${(o.stdout + o.stderr).slice(-300)}`);
  const MAP = path.join(E.D, 'map-shared.json');
  fs.writeFileSync(MAP, JSON.stringify({ unmapped: 'deny', tools: { ...p.tools, oak_execute: { ...p.tools.oak_execute, shared_issued_by: true }, oak_execute2: { ...p.tools.oak_execute, shared_issued_by: true } } }));
  o = E.cli(['upstream', 'add', 'oak', '--command', process.execPath, '--arg', OAK5, '--arg', 'plain', '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', MAP]);
  check('setup: with shared_issued_by on both, the mapping is added', o.status === 0, (o.stdout + o.stderr).slice(-300));
  const gw = await E.startGateway();
  let c = await swap(gw); const id1 = prepId(c);
  E.pause(); c = await exec(gw, id1); const r1 = c.j?.approval_id; E.cli(['deny', r1]); E.unpause();
  const n0 = E.approvals().length;
  c = await exec(gw, id1, 'oak_execute2');
  check('R5-M1 fixed (T1): the owner denied the held oak_execute; oak_execute2 of the same ID is refused, no new request', c.j?.leeway === 'blocked' && E.execCalls(id1).length === 0 && E.approvals().length === n0, `${what(c)}; upstream ${E.execCalls(id1).map((x) => x.tool).join(',')}`);
  c = await swap(gw); const id2 = prepId(c);
  E.pause(); c = await exec(gw, id2); const r2 = c.j?.approval_id; E.unpause();
  c = await exec(gw, id2, 'oak_execute2');
  check('R5-M1 fixed (T2): held via oak_execute with the request pending; oak_execute2 after the pause waits on that same request', !executed(c) && c.j?.approval_id === r2 && E.execCalls(id2).length === 0, `${what(c)} ${c.j?.approval_id}`);
  c = await swap(gw); const id3 = prepId(c);
  c = await exec(gw, id3); const s3 = executed(c);
  c = await exec(gw, id3, 'oak_execute2');
  check('R5-M1 fixed (T3): an ID signed via oak_execute is never forwarded again via oak_execute2', s3 && !executed(c) && E.execCalls(id3).length === 1, `${s3}; ${what(c)}; upstream ${E.execCalls(id3).map((x) => x.tool).join(',')}`);
  c = await swap(gw); const id4 = prepId(c);
  c = await exec(gw, id4, 'oak_execute2');
  check('HOLDS: a fresh ID is signed once through either shared execute tool', executed(c) && E.execCalls(id4).length === 1, what(c));
  await gw.client.close();
}

/* R5-L1: a denied ID in another call shape */
{
  const E = mkEnv('deny');
  let o = E.cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', '--command', process.execPath, '--arg', MOCK_R2, '--arg', 'execextra', '--env-from', 'MOCK_UPSTREAM_LOG']);
  check('setup: the Oak preset applied on the R2 mock (execextra: oak_execute {actionId, override?})', o.status === 0, (o.stdout + o.stderr).slice(-300));
  const gw = await E.startGateway();
  let c = await swap(gw); const id = prepId(c);
  E.pause(); c = await exec(gw, id); const r1 = c.j?.approval_id; E.cli(['deny', r1]); E.unpause();
  const n0 = E.approvals().length;
  const seq = [];
  for (const extra of [{}, { override: null }, { override: 'x' }]) { c = await exec(gw, id, 'oak_execute', extra); seq.push(what(c)); }
  check('R5-L1 fixed: the denied ID re-sent plain and with an extra argument (override null / "x"): all refused, no new request', seq.every((s) => s === 'blocked') && E.approvals().length === n0 && E.execCalls(id).length === 0, `${seq.join(', ')}; new requests ${E.approvals().length - n0}`);
  check('R5-L1: the refusal names the deny', /owner denied signing this action/.test(reasons(c)), reasons(c));
  // a held ID (request pending) in another call shape: a request that says the ID is held; its deny decides the action
  c = await swap(gw); const id2 = prepId(c);
  E.pause(); c = await exec(gw, id2); const r2 = c.j?.approval_id; E.unpause();
  c = await exec(gw, id2, 'oak_execute', { override: null });
  const r2b = c.j?.approval_id;
  check('R5-L1: a held ID re-sent with an extra argument waits for the owner, and the request says the ID was held', c.j?.leeway === 'needs_approval' && /held for the owner before/.test(reasons(c)) && E.execCalls(id2).length === 0, `${what(c)} ${reasons(c).slice(0, 300)}`);
  E.cli(['deny', r2b]);
  c = await exec(gw, id2);
  check('R5-L1: the deny of that request decides the action: the plain re-send is refused', c.j?.leeway === 'blocked' && E.execCalls(id2).length === 0 && r2b !== r2, what(c));
  await gw.client.close();
}

/* R5-L3 end to end: an amount-only owner mapping (no hold_if_present) on the RH raw mock */
{
  const E = mkEnv('l3');
  const own = JSON.parse(fs.readFileSync(ASSUMED, 'utf8'));
  for (const t of ['place_equity_order', 'place_crypto_order']) { delete own.tools[t].hold_if_present; delete own.tools[t].unread_ok; }
  const OWN = path.join(E.D, 'own-mapping.json'); fs.writeFileSync(OWN, JSON.stringify(own));
  const base = { symbol: { type: 'string' }, dollar_amount: { type: 'string' } };
  const order = (props) => ({ type: 'object', properties: props, required: ['symbol'] });
  let i = 0;
  const runCase = async (f, mapping, expectWait) => {
    const up = `rhl${++i}`;
    const SF = path.join(E.D, `${up}.json`);
    fs.writeFileSync(SF, JSON.stringify({ place_equity_order: order({ ...base, [f]: { type: 'string' } }), place_crypto_order: order(base) }));
    const UF = path.join(E.D, `${up}.upstreams.json`);
    const o = E.cli(['upstream', 'add', up, '--command', process.execPath, '--arg', RHRAW, '--arg', SF, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', mapping], { LEEWAY_UPSTREAMS_FILE: UF });
    const g = await E.startGateway({ LEEWAY_UPSTREAMS_FILE: UF });
    const n0 = E.upCalls().filter((x) => x.tool === 'place_equity_order').length;
    const c = await g.call(`${up}__place_equity_order`, { symbol: 'NVDA', dollar_amount: '1', [f]: '1000' });
    const fw = E.upCalls().filter((x) => x.tool === 'place_equity_order').length > n0;
    await g.client.close();
    return { status: o.status, err: /ERROR/.test(o.stdout + o.stderr), fw, leeway: c.j?.leeway, expectWait };
  };
  const rows = [];
  for (const f of ['priorityFee', 'tip', 'quantіty', 'ｑｔｙ', 'dollars', 's', 'memo']) rows.push([f, await runCase(f, OWN)]);
  const bad = rows.filter(([, r]) => !(r.status === 1 && r.err && !r.fw && r.leeway === 'needs_approval'));
  check('R5-L3 fixed: amount-only mapping, a live field priorityFee / tip / quantіty / ｑｔｙ / dollars / s / memo: add exits 1 with an ERROR and a $1 order with it set waits', bad.length === 0, bad.map(([f, r]) => `${JSON.stringify(f)}: ${JSON.stringify(r)}`).join(' | '));
  const vou = JSON.parse(JSON.stringify(own)); vou.tools.place_equity_order.unread_ok = ['memo'];
  const VOU = path.join(E.D, 'vouch-memo.json'); fs.writeFileSync(VOU, JSON.stringify(vou));
  const r = await runCase('memo', VOU);
  check('HOLDS: with memo in unread_ok, add exits 0 and the $1 order passes', r.status === 0 && r.fw, JSON.stringify(r));
}

/* R5-I2: outputSchemas: listed without the SDK's validators; a huge one is not passed on */
{
  const E = mkEnv('list');
  const nest = (d) => { let s = '{"type":"string"}'; for (let k = 0; k < d; k++) s = `{"type":"object","properties":{"n":${s}}}`; return s; };
  const F = path.join(E.D, 'raw-tools.json');
  const plain = { type: 'object', properties: { q: { type: 'string' } } };
  const write = (extra) => fs.writeFileSync(F, `{"tools":[${[JSON.stringify({ name: 'ok_read', inputSchema: plain }), ...extra].join(',')}]}`);
  write([]);
  const map = { unmapped: 'deny', tools: { ok_read: { class: 'read' }, deep_out: { class: 'read' }, o0: { class: 'read' }, o1: { class: 'read' }, o2: { class: 'read' }, o3: { class: 'read' } } };
  const MF = path.join(E.D, 'raw-map.json'); fs.writeFileSync(MF, JSON.stringify(map));
  let o = E.cli(['upstream', 'add', 'hx', '--command', process.execPath, '--arg', RAW5, '--arg', F, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', MF, '--no-pin']);
  const o2 = E.cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', '--command', process.execPath, '--arg', MOCK_R2, '--arg', 'plain', '--env-from', 'MOCK_UPSTREAM_LOG']);
  check('setup: raw upstream hx and oak', o.status === 0 && o2.status === 0, `${o.status} ${o2.status} ${(o.stdout + o.stderr + o2.stderr).slice(-300)}`);
  write([`{"name":"deep_out","inputSchema":{"type":"object"},"outputSchema":{"type":"object","properties":{"x":${nest(2000)}}}}`]);
  const gw = await E.startGateway();
  let names = null; try { names = (await gw.client.listTools(undefined, { timeout: 120000 })).tools; } catch (e) { names = null; }
  let c = await gw.call('hx__ok_read', { q: 'x' });
  check('R5-I2 fixed: an upstream with a 2000-level outputSchema is still listed and its plain read tool works', names && names.some((t) => t.name === 'hx__ok_read') && /raw\/ok_read ok/.test(c.text), `${names ? names.map((t) => t.name).filter((n) => n.startsWith('hx')).join(',') : 'list failed'}; ${c.text.slice(0, 80)}`);
  check('R5-I2: the deep outputSchema is not passed on to the agent', !names?.find((t) => t.name === 'hx__deep_out')?.outputSchema);
  await gw.client.close();
  write(Array.from({ length: 4 }, (_, k) => JSON.stringify({ name: `o${k}`, inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 19000 }, (_, i) => [`f${i}`, { type: 'string' }])) } })));
  const gw2 = await E.startGateway();
  const t0 = Date.now(); const pl = gw2.client.listTools(undefined, { timeout: 300000 });
  await new Promise((r) => setTimeout(r, 200));
  const t1 = Date.now(); c = await gw2.call('oak__balances', {}); const tRead = Date.now() - t1;
  const listed = await pl; const tList = Date.now() - t0;
  check('R5-I2 fixed: 4 tools with 19,000-property outputSchemas: a read on the other upstream during tools/list is not stalled (< 2.5 s)', tRead < 2500 && /oak\/balances ok/.test(c.text), `read ${tRead} ms, list ${tList} ms, ${c.text.slice(0, 40)}`);
  check('R5-I2: those outputSchemas (over 64 KB) are not passed on; the tools are listed', listed.tools.filter((t) => /^hx__o\d$/.test(t.name)).length === 4 && listed.tools.every((t) => !/^hx__o\d$/.test(t.name) || !t.outputSchema));
  await gw2.client.close();
}

check('HOLDS: isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
