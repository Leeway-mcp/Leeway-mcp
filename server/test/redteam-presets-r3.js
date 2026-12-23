// Red team R3 (targeted retest) of feat/gateway-presets-rh-oak (42f7f552), kept as regression tests (RETEST-R3.md of the
// review). R3-M1: an execute held by the owner's brakes retires its action ID's shortcut (a deny stays a deny after the
// brake lifts; an approved, signed action is never forwarded again). R3-L1: every unread order-size field of a spend tool
// (any name with a size word, at any depth) is an ERROR, and a mapping with hold_if_present must read every field or list
// it in unread_ok. The round's controls keep their "HOLDS:" names. Offline: the mock Oak of R2
// (fixtures/mock-redteam-presets-r2.mjs) and fixtures/mock-rt3-rh.mjs; the gateway runs as a child process with the chain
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
const MOCK = path.join(HERE, 'fixtures', 'mock-redteam-presets-r2.mjs');
const RHMOCK = path.join(HERE, 'fixtures', 'mock-rt3-rh.mjs');
const ASSUMED = path.join(HERE, '..', '..', 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt3-presets-'));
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

/* ======== unit: order-size fields (R3-L1) ======== */
const base = { account_number: {}, symbol: {}, side: {}, type: {}, dollar_amount: {}, quantity: {}, ref_id: {} };
for (const f of ['share_count', 'contract_count', 'crypto_amount', 'coin_amount', 'num_shares', 'lot', 'unit', 'count', 'Notional', 'fractionalShares', 'lot_size', 'qty2']) {
  const p = U.mappingFieldProblems(rha.place_equity_order, { type: 'object', properties: { ...base, [f]: {} } });
  check(`R3-L1 fixed: a second order-size field "${f}" next to quantity is an ERROR (unread_size)`, p.length === 1 && p[0].path === f && p[0].role === 'unread_size', JSON.stringify(p));
}
check('R3-L1: a name is split into words: slot, pilot, allotment, unite are not size fields; share_count, coinAmount are', ['slot', 'pilot', 'allotment', 'unite'].every((n) => !U.isSizeField(n)) && ['share_count', 'coinAmount', 'LotSize'].every((n) => U.isSizeField(n)));
const nestedSpec = { class: 'spend', amount: 'order.dollar_amount', unit: 'decimal', asset: 'USD', action: 'swap', hold_if_present: ['order.quantity'] };
const pn = U.mappingFieldProblems(nestedSpec, { type: 'object', properties: { symbol: {}, order: { type: 'object', properties: { dollar_amount: {}, quantity: {}, fractional_shares: {} } } } });
check('R3-L1 fixed: a nested second size field (order.fractional_shares beside the held order.quantity) is an ERROR', pn.some((x) => x.path === 'order.fractional_shares' && x.role === 'unread_size'), JSON.stringify(pn));
const noHold = { class: 'spend', amount: 'amount', unit: 'decimal', asset: 'USD', payee: 'to' };
const pm = U.mappingFieldProblems(noHold, { type: 'object', properties: { amount: {}, to: {}, memo: {}, meta: { type: 'object', properties: { note: {}, share_count: {} } }, legs: { type: 'array', items: { type: 'object', properties: { contract_count: {} } } } } });
check('R3-L1 (every spend tool strict since R5-L3): without hold_if_present, an unread plain field (memo) is an ERROR too; size words are, under unread objects and array items too (R6-L3: an unread object is named by its fields)', JSON.stringify(pm.map((x) => `${x.path}:${x.role}`).sort()) === JSON.stringify(['legs.contract_count:unread_size', 'memo:unread', 'meta.note:unread', 'meta.share_count:unread_size']), JSON.stringify(pm));
const ps = U.mappingFieldProblems(rha.place_equity_order, { type: 'object', properties: { ...base, extended_hours: {}, meta: { type: 'object', properties: { tag: {} } } } });
check('R3-L1 fixed (stricter rule): a mapping with hold_if_present: every unread field not in unread_ok is an ERROR (extended_hours; an unread object by its fields, R6-L3)', JSON.stringify(ps.map((x) => `${x.path}:${x.role}`).sort()) === JSON.stringify(['extended_hours:unread', 'meta.tag:unread']), JSON.stringify(ps));
check('R3-L1: … a field listed in unread_ok is not (R6-L3: the leaf meta.tag, not its parent)', U.mappingFieldProblems({ ...rha.place_equity_order, unread_ok: [...rha.place_equity_order.unread_ok, 'extended_hours', 'meta.tag'] }, { type: 'object', properties: { ...base, extended_hours: {}, meta: { type: 'object', properties: { tag: {} } } } }).length === 0);
check('R3-L1: the assumed Robinhood mapping lists its assumed harmless fields in unread_ok, and no size field there', JSON.stringify(rha.place_equity_order.unread_ok) === JSON.stringify(['account_number', 'side', 'type', 'limit_price', 'stop_price', 'time_in_force', 'ref_id']) && !rha.place_equity_order.unread_ok.some(U.isSizeField) && JSON.stringify(rha.place_crypto_order.unread_ok) === JSON.stringify(rha.place_equity_order.unread_ok));
check('R3-L1: the text says what to do', /a spend mapping must read every field or list it in unread_ok/.test(U.fieldProblemsText(ps)));
const ue = (x) => U.entryErrors({ name: 'x', command: 'node', tools: { t: { class: 'spend', amount: 'a', asset: 'USD', hold_if_present: ['q'], ...x } } });
check('R3-L1: unread_ok is validated: a list of up to 64 paths, never a field the mapping reads', ue({ unread_ok: ['ref'] }).length === 0 && ue({ unread_ok: 'ref' }).some((e) => /unread_ok/.test(e)) && ue({ unread_ok: ['a'] }).some((e) => /must not name a field the mapping reads/.test(e)) && ue({ unread_ok: ['q'] }).some((e) => /must not name/.test(e)) && ue({ unread_ok: Array.from({ length: 65 }, (_, i) => `f${i}`) }).some((e) => /up to 64/.test(e)));
// the 8 shipped presets: their spend tools against a schema of exactly the fields their sources document
const schemaOf = (fields) => { const root = { type: 'object', properties: {} }; for (const f of fields) { let n = root; for (const sgm of f.replace(/\.\*$/, '').split('.')) { n.properties ??= {}; n.properties[sgm] ??= { type: 'object' }; n = n.properties[sgm]; } } return root; };
const trips = [];
for (const f of fs.readdirSync(path.join(HERE, '..', 'src', 'upstream-presets'))) {
  const pr = U.readPreset(f.replace(/\.json$/, ''));
  for (const [t, sp] of Object.entries(pr.tools)) if (sp.class === 'spend' && Array.isArray(pr.inputs?.[t]) && U.mappingFieldProblems(sp, schemaOf(pr.inputs[t]), pr.inputs[t]).length) trips.push(`${f}/${t}`);
}
check('R3-L1: no shipped preset trips the check against the fields its sources document', trips.length === 0, trips.join(', '));

/* ======== unit: ActionIds held state (R3-M1) ======== */
let clock = 1e6; const ids = new G.ActionIds({ now: () => clock });
ids.issue('oak', 'oak_execute', 'act_h', { tool: 'swap' }, 900);
ids.hold('oak', 'oak_execute', 'act_h'); ids.attach('oak', 'oak_execute', 'act_h', 'ABCDEF0123456789');
const h1 = ids.peek('oak', 'oak_execute', 'act_h'), h2 = ids.take('oak', 'oak_execute', 'act_h');
clock += 3600_000; const h3 = ids.peek('oak', 'oak_execute', 'act_h');
check('R3-M1: a held ID is never taken by the shortcut (peek and take answer held, with its request), also after the TTL', !h1.ok && h1.why === 'held' && h1.decision.heldApproval === 'ABCDEF0123456789' && !h2.ok && h2.why === 'held' && h3.why === 'held');
ids.markUsed('oak', 'oak_execute', 'act_h');
check('R3-M1: markUsed: then it reads used', ids.peek('oak', 'oak_execute', 'act_h').why === 'used');

/* ================= end to end ================= */
const D = path.join(ROOT, 'gw'); fs.mkdirSync(D, { recursive: true });
const UP_LOG = path.join(D, 'up.jsonl');
const AGENTS = path.join(D, 'agents.json');
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([kk]) => !/^(LEEWAY_|STUB_|MOCK_)/i.test(kk))),
  HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: path.join(D, 'upstreams.json'),
  LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
  LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
  LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', MOCK_UPSTREAM_LOG: UP_LOG };
const cli = (args, extra = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...ENV, ...extra }, encoding: 'utf8', timeout: 90000 });
const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const execCalls = (id) => upCalls().filter((x) => x.tool === 'oak_execute' && (x.args?.actionId === id || x.resolved === id));
const fileEntry = (n, file = ENV.LEEWAY_UPSTREAMS_FILE) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).upstreams.find((e) => e.name === n); } catch { return null; } };
// one upstreams file per Robinhood entry (the file has a 64 KB cap and the mapping names 68 tools)
const rhFile = (v) => ({ LEEWAY_UPSTREAMS_FILE: path.join(D, `up-${v}.json`) });
const PAUSE = path.join(D, 'ledger.pause.json');
const pause = () => fs.writeFileSync(PAUSE, JSON.stringify({ until: new Date(Date.now() + 3600e3).toISOString(), rules: ['rt3'], seqs: [] }));
const unpause = () => fs.rmSync(PAUSE, { force: true });
const startGateway = async (extraEnv = {}) => {
  let err = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, ...extraEnv }, stderr: 'pipe' });
  transport.stderr.on('data', (d) => { err += d; });
  const client = new Client({ name: 'rt3-agent', version: '1.0.0' });
  await client.connect(transport);
  const call = async (name, args, meta) => { const res = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
  return { client, call, err: () => err };
};
const prepId = (c) => { try { return JSON.parse(c.text).actionId; } catch { return null; } };
const executed = (c) => /"executed":true/.test(c.text);
const reasons = (c) => (c.j?.reasons ?? []).join(' ') || c.j?.reason || '';
const swap = (gw, amt = '3000000', to = 'TSLA') => gw.call('oak__swap', { from: 'USDG', to, amountIn: amt, slippageBps: 50 });

let o = cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', '--command', process.execPath, '--arg', MOCK, '--arg', 'plain', '--env-from', 'MOCK_UPSTREAM_LOG']);
check('setup: oak preset applied on the mock', o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-300));
let gw = await startGateway();
let c;

// A. the owner DENIES the held execute during a pause; the pause ends; the agent re-sends it
c = await swap(gw); const idA = prepId(c);
pause();
c = await gw.call('oak__oak_execute', { actionId: idA });
const apA = c.j?.approval_id;
const heldA = c.j?.leeway === 'needs_approval' && Boolean(apA);
c = await gw.call('oak__oak_execute', { actionId: idA });
check('R3-M1: while the request is pending, a re-send names the same request (no second one), nothing forwarded', c.j?.leeway === 'needs_approval' && c.j?.approval_id === apA && execCalls(idA).length === 0, c.text.slice(0, 300));
o = cli(['deny', apA]);
unpause();
c = await gw.call('oak__oak_execute', { actionId: idA });
check('R3-M1 fixed (A): the owner DENIED the held execute during a radar pause; after the pause the agent re-sends it: refused, not signed', heldA && o.status === 0 && c.j?.leeway === 'blocked' && /owner denied signing this action/.test(reasons(c)) && execCalls(idA).length === 0, `held: ${heldA}; deny exit ${o.status}; after pause: ${c.text.slice(0, 300)}`);
c = await gw.call('oak__oak_execute', { actionId: idA }, { 'leeway/approval_id': apA });
check('R3-M1 fixed (A): … re-sent with the denied approval id: not signed', !executed(c) && execCalls(idA).length === 0, c.text.slice(0, 200));
c = await gw.call('oak__oak_execute', { actionId: idA });
check('R3-M1 fixed (A): … and again later: still not signed', !executed(c) && execCalls(idA).length === 0, c.text.slice(0, 200));

// B. the owner APPROVES the held execute during a pause (signed); after the pause the agent sends the same ID again
c = await swap(gw); const idB = prepId(c);
pause();
c = await gw.call('oak__oak_execute', { actionId: idB });
const apB = c.j?.approval_id;
o = cli(['approve', apB]);
c = await gw.call('oak__oak_execute', { actionId: idB }, { 'leeway/approval_id': apB });
const signedB = executed(c);
unpause();
c = await gw.call('oak__oak_execute', { actionId: idB });
const second = c;
c = await gw.call('oak__oak_execute', { actionId: idB });
check('R3-M1 fixed (B): an execute the owner approved during the pause is signed; the same ID sent again after the pause is not forwarded (exactly 1 upstream call)', signedB && execCalls(idB).length === 1 && !executed(second) && second.j?.leeway != null && /signed through the gateway already/.test(reasons(second)) && !executed(c), `approved+signed: ${signedB}; second send: ${second.text.slice(0, 200)}; upstream execute calls for the ID: ${execCalls(idB).length}`);

// B2. approved without _meta: the owner approves the held request, the agent re-sends the identical call (approvedFor)
c = await swap(gw); const idB2 = prepId(c);
pause();
c = await gw.call('oak__oak_execute', { actionId: idB2 });
const apB2 = c.j?.approval_id; o = cli(['approve', apB2]);
unpause();
c = await gw.call('oak__oak_execute', { actionId: idB2 });
const signedB2 = executed(c);
c = await gw.call('oak__oak_execute', { actionId: idB2 });
check('R3-M1 (B2): approved held request, the identical call re-sent without the id: signed once; a third send is not forwarded', signedB2 && !executed(c) && execCalls(idB2).length === 1, `${signedB2} ${c.text.slice(0, 200)}`);

// C. owner-approved prepare ($9 > per-trade $5): daily re-check waived, the other brakes still apply
c = await swap(gw, '9000000'); const apC = c.j?.approval_id; cli(['approve', apC]);
c = await gw.call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '9000000', slippageBps: 50 }, { 'leeway/approval_id': apC });
const idC = prepId(c);
pause();
c = await gw.call('oak__oak_execute', { actionId: idC });
const apC2 = c.j?.approval_id;
check('HOLDS (C): an owner-approved action (daily re-check skipped): a radar pause still holds its execute', Boolean(idC) && c.j?.leeway === 'needs_approval' && execCalls(idC).length === 0, `${idC} ${reasons(c).slice(0, 200)}`);
unpause();
c = await gw.call('oak__oak_execute', { actionId: idC });
check('R3-M1 (C): after the pause it waits for the owner\'s decision on that request, nothing forwarded', c.j?.leeway === 'needs_approval' && c.j?.approval_id === apC2 && execCalls(idC).length === 0, c.text.slice(0, 200));
o = cli(['approve', apC2]);
c = await gw.call('oak__oak_execute', { actionId: idC });
check('R3-M1 (C): once the owner approves it, it is signed once', o.status === 0 && executed(c) && execCalls(idC).length === 1, c.text.slice(0, 200));

// E. the ledger stops spending (an entry edited) after the prepare
c = await swap(gw); const idE = prepId(c);
const LL = path.join(D, 'ledger.jsonl');
const linesE = fs.readFileSync(LL, 'utf8').split('\n');
const iE = linesE.findLastIndex((l) => l.trim());
const origE = linesE[iE];
const lastE = JSON.parse(origE); lastE.memo = `${lastE.memo ?? ''} tampered`; linesE[iE] = JSON.stringify(lastE);
fs.writeFileSync(LL, linesE.join('\n'));
c = await gw.call('oak__oak_execute', { actionId: idE });
check('HOLDS (E): the ledger is tampered after the prepare (spending stops): the execute is not signed', !executed(c) && execCalls(idE).length === 0, `${c.j?.leeway} ${reasons(c).slice(0, 200)}`);
{ const now = fs.readFileSync(LL, 'utf8').split('\n'); const k = now.indexOf(linesE[iE]); if (k >= 0) now[k] = origE; fs.writeFileSync(LL, now.join('\n')); }
await gw.client.close();

// F. multi-agent: an owner-approved action of bot, then the owner disables bot
fs.writeFileSync(AGENTS, JSON.stringify({ agents: [] }));
const MA = { LEEWAY_AGENTS_FILE: AGENTS, LEEWAY_EXECUTION_CHAINS: 'robinhood' };
o = cli(['agents', 'add', 'bot', '--profile', 'payments', '--chains', 'robinhood'], MA);
check('setup: agent bot (payments)', o.status === 0, o.stderr.slice(-300));
const gA = await startGateway({ ...MA, LEEWAY_AGENT_ID: 'bot' });
c = await swap(gA, '9000000'); const apF = c.j?.approval_id; const oa = cli(['approve', apF], MA);
c = await gA.call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '9000000', slippageBps: 50 }, { 'leeway/approval_id': apF });
const idF = prepId(c);
o = cli(['agents', 'disable', 'bot'], MA);
c = await gA.call('oak__oak_execute', { actionId: idF });
check('HOLDS (F): an owner-approved action of agent bot, then `agents disable bot`: its execute is refused', Boolean(idF) && oa.status === 0 && o.status === 0 && !executed(c) && c.j?.leeway === 'blocked' && execCalls(idF).length === 0, `id ${idF}; ${c.text.slice(0, 200)}`);
c = await gA.call('oak__oak_execute', { actionId: idF });
check('HOLDS (F): … and again: still refused', !executed(c) && execCalls(idF).length === 0, c.text.slice(0, 200));
await gA.client.close();

// G. the assumed RH mapping against schemas with a size field the R2 name list missed, or another unread field
for (const [v, f] of [['sharecount', 'share_count'], ['cryptoamt', 'crypto_amount'], ['contractcount', 'contract_count'], ['extended', 'extended_hours']]) {
  o = cli(['upstream', 'add', `rh${v}`, '--command', process.execPath, '--arg', RHMOCK, '--arg', v, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', ASSUMED], rhFile(v));
  check(`R3-L1 fixed: upstream add with the assumed RH mapping, live schema also declares "${f}": ERROR naming it, exit 1, the order tool not pinned`, o.status === 1 && new RegExp(`ERROR: place_equity_order: [^\\n]*declares ${f}`).test(o.stdout) && !Object.hasOwn(fileEntry(`rh${v}`, rhFile(v).LEEWAY_UPSTREAMS_FILE)?.schemas ?? {}, 'place_equity_order'), `${o.status} ${o.stdout.split('\n').filter((l) => /ERROR|note:/.test(l)).join(' | ').slice(0, 500)}`);
  const g = await startGateway(rhFile(v));
  const n0 = upCalls().filter((x) => x.tool === 'place_equity_order').length;
  c = await g.call(`rh${v}__place_equity_order`, { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', [f]: '1000', ref_id: `00000000-0000-4000-8000-00000000000${v.length % 10}` });
  const fw = upCalls().filter((x) => x.tool === 'place_equity_order').length > n0;
  check(`R3-L1 fixed: … a $1 order with ${f} 1000 waits for the owner, nothing forwarded`, !fw && c.j?.leeway === 'needs_approval' && new RegExp(f).test(reasons(c)), `${fw ? 'FORWARDED' : c.j?.leeway} ${reasons(c).slice(0, 300)}`);
  await g.client.close();
}
const okMap = path.join(D, 'rh-unread-ok.json');
{ const m = JSON.parse(fs.readFileSync(ASSUMED, 'utf8')); for (const t of ['place_equity_order', 'place_crypto_order']) m.tools[t].unread_ok = [...m.tools[t].unread_ok, 'extended_hours']; fs.writeFileSync(okMap, JSON.stringify(m)); }
o = cli(['upstream', 'add', 'rhextended', '--command', process.execPath, '--arg', RHMOCK, '--arg', 'extended', '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', okMap, '--replace'], rhFile('extended'));
check('R3-L1: with extended_hours vouched for in unread_ok the order tools are pinned, exit 0', o.status === 0 && Object.hasOwn(fileEntry('rhextended', rhFile('extended').LEEWAY_UPSTREAMS_FILE)?.schemas ?? {}, 'place_equity_order'), o.stdout.slice(-600) + o.stderr.slice(-300));
{
  const g = await startGateway(rhFile('extended'));
  const n0 = upCalls().filter((x) => x.tool === 'place_equity_order').length;
  c = await g.call('rhextended__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', extended_hours: 'true', ref_id: '00000000-0000-4000-8000-0000000000aa' });
  check('R3-L1: … then a $1 order passes', !c.j?.leeway && upCalls().filter((x) => x.tool === 'place_equity_order').length === n0 + 1, c.text.slice(0, 300));
  c = await g.call('rhextended__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', quantity: '1000', ref_id: '00000000-0000-4000-8000-0000000000ab' });
  check('HOLDS: … and a $1 order with quantity still waits (hold_if_present)', c.j?.leeway === 'needs_approval' && /carries quantity/.test(reasons(c)), c.text.slice(0, 300));
  await g.client.close();
}

o = cli(['ledger', 'verify']);
check('the ledger verifies', o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-300));
check('HOLDS: isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
