// Red team R4 (retest) of feat/gateway-presets-rh-oak (835f1ec2), kept as regression tests (RETEST-R4.md of the review).
// R4-L1: a held execute the owner denied stays refused on every re-send, with no new owner request; concurrent held
// executes of one ID share one request. R4-L2: a later prepare that names an ID held, denied or signed before does not
// re-arm it. R4-L3: unread_ok never covers a size field (named, or nested under a listed parent) or a parent of a read
// path. R4-L4: compound and short size names (orderqty, lotsize, sz, funds, value, wei, lamports, leverage, percent) are
// size fields for any mapping. R4-I1: a schema nested too deep to hash is not listed, and the other upstreams still are.
// Offline: the mock Oak of R2 (fixtures/mock-redteam-presets-r2.mjs) and a raw-schema RH mock (fixtures/mock-rt4-rh-raw.mjs);
// the gateway runs as a child process with the chain stub preloaded. Isolated: HOME, USERPROFILE, APPDATA, LOCALAPPDATA,
// TEMP, TMP and every LEEWAY_* in a temporary folder.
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
const RHRAW = path.join(HERE, 'fixtures', 'mock-rt4-rh-raw.mjs');
const ASSUMED = path.join(HERE, '..', '..', 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt4-presets-'));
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

/* ======== unit: size names (R4-L4), unread_ok (R4-L3), deep schemas (R4-I1), ActionIds (R4-L2) ======== */
const noHold = { class: 'spend', amount: 'amount', unit: 'decimal', asset: 'USD', payee: 'to' };
const flagged = (spec, props) => U.mappingFieldProblems(spec, { type: 'object', properties: props });
{
  const r2Compounds = ['orderqty', 'ordersize', 'numshares', 'lotsize', 'positionsize', 'basesize', 'quoteqty', 'sharecount', 'tradeamount', 'maxqty', 'cumqty', 'notionalusd'];
  const added = ['sz', 'szCcy', 'funds', 'value', 'wei', 'gwei', 'lamports', 'leverage', 'percent', 'percentage', 'pct', 'sats', 'satoshis', 'multiplier', 'max', 'all', 'sell_all', 'useMax'];
  const more = ['QTY', 'Qty2', 'fractionalShares', 'base_size', 'quote_size', 'quoteOrderQty', 'totalQuantity', 'cashQty', 'share_count', 'contract_count', 'crypto_amount', 'lot', 'unit', 'count', 'qtty', 'shrs', 'amnt'];
  for (const [label, names] of [['the R2 compound names (no regression)', r2Compounds], ['sz, funds, value, wei, lamports, leverage, percent and kin', added], ['other size names', more]]) {
    const missed = names.filter((n) => !flagged(noHold, { amount: {}, to: {}, [n]: {} }).some((p) => p.path === n && p.role === 'unread_size'));
    check(`R4-L4 fixed: a mapping without hold_if_present: ${label} are ERRORs (unread_size)`, missed.length === 0, `not flagged: ${missed.join(', ')}`);
  }
  const strictSpec = rha.place_equity_order;
  const base = { account_number: {}, symbol: {}, side: {}, type: {}, dollar_amount: {}, quantity: {}, ref_id: {} };
  const strictMiss = [...r2Compounds, ...added].filter((n) => !flagged(strictSpec, { ...base, [n]: {} }).length);
  check('HOLDS: the same names are ERRORs for the strict assumed RH mapping', strictMiss.length === 0, strictMiss.join(', '));
  const clean = ['slot', 'pilot', 'allotment', 'unite', 'account', 'account_number', 'community', 'weight', 'symbol', 'side', 'type', 'ref_id', 'time_in_force', 'limit_price', 'stop_price', 'memo', 'chain', 'to', 'token', 'maximum_age', 'evaluate', 'overall'];
  const fp = clean.filter((n) => U.isSizeField(n));
  check('R4-L4: no false positives on plain names (slot, pilot, allotment, account, community, weight, the RH order fields, ...)', fp.length === 0, fp.join(', '));
  check('HOLDS: the assumed RH schema pins cleanly with the strict mapping', flagged(strictSpec, base).length === 0, JSON.stringify(flagged(strictSpec, base)));

  // R4-L3: unread_ok validation and the walk
  const ue = (x, spec = { class: 'spend', amount: 'dollar_amount', asset: 'USD', hold_if_present: ['quantity'] }) => U.entryErrors({ name: 'x', command: 'node', tools: { t: { ...spec, ...x } } });
  const e2 = ue({ unread_ok: ['share_count', 'fractional_shares', 'notional'] });
  check('R4-L3 fixed: unread_ok naming a size field (share_count, fractional_shares, notional) is refused by the mapping validation', e2.some((e) => /unread_ok must not name a field that may size the order/.test(e)), JSON.stringify(e2));
  check('R4-L3: … also as a nested segment (opts.lot_size)', ue({ unread_ok: ['opts.lot_size'] }).some((e) => /may size the order/.test(e)));
  const p2 = flagged({ ...strictSpec, unread_ok: [...strictSpec.unread_ok, 'share_count'] }, { ...base, share_count: {} });
  check('R4-L3: a mapping that lists share_count in unread_ok anyway (not validated): share_count is still an ERROR', p2.some((p) => p.path === 'share_count' && p.role === 'unread_size'), JSON.stringify(p2));
  const p3 = flagged(strictSpec, { ...base, type: { type: 'object', properties: { kind: { type: 'string' }, quantity: { type: 'string' } } } });
  check('R4-L3 fixed: a size field nested under an unread_ok parent (type.quantity, assumed RH mapping) is an ERROR', p3.some((p) => p.path === 'type.quantity' && p.role === 'unread_size'), JSON.stringify(p3));
  const p3b = flagged(strictSpec, { ...base, type: { type: 'object', properties: { kind: { type: 'string' } } } });
  check('R6-L3: … a vouched parent with fields (type.kind) is an ERROR now: the owner lists the leaves (type.kind), not the parent', p3b.some((p) => p.path === 'type' && p.role === 'vouched_container') && flagged({ ...strictSpec, unread_ok: [...strictSpec.unread_ok.filter((x) => x !== 'type'), 'type.kind'] }, { ...base, type: { type: 'object', properties: { kind: { type: 'string' } } } }).length === 0, JSON.stringify(p3b));
  const nested = { class: 'spend', amount: 'order.dollar_amount', unit: 'decimal', asset: 'USD', action: 'swap', hold_if_present: ['order.quantity'] };
  const e4 = ue({ unread_ok: ['order'] }, nested);
  check('R4-L3 fixed: unread_ok naming a parent of a read path ("order" over order.dollar_amount) is refused', e4.some((e) => /must not name a field the mapping reads, or a parent of one/.test(e)), JSON.stringify(e4));
  const orderSchema = { order: { type: 'object', properties: { dollar_amount: {}, quantity: {}, fractional_shares: {} } } };
  const p4 = flagged({ ...nested, unread_ok: ['order'] }, orderSchema);
  check('R4-L3: … and if listed anyway, it does not hide order.fractional_shares (a read path is walked first)', p4.some((p) => p.path === 'order.fractional_shares'), JSON.stringify(p4));
  check('R4-L3: unread_ok naming a read field itself (dollar_amount) is refused', ue({ unread_ok: ['dollar_amount'] }).length > 0);
  check('HOLDS: the assumed RH mapping validates (its unread_ok entries are plain fields)', U.entryErrors({ name: 'rh', command: 'node', tools: rha }).length === 0, JSON.stringify(U.entryErrors({ name: 'rh', command: 'node', tools: rha })));
  const p5 = flagged(strictSpec, { ...base, 'ref_id.quantity': {} });
  check('R4-L3: a literal dotted key "ref_id.quantity" next to the vouched ref_id is an ERROR', p5.length > 0, JSON.stringify(p5));

  // R4-I1: deep and huge schemas
  let deep = { type: 'string' }; for (let i = 0; i < 5000; i++) deep = { type: 'object', properties: { n: deep }, anyOf: [{ properties: { m: {} } }] };
  let digestErr = null, dig; try { dig = U.schemaDigest({ name: 't', inputSchema: deep }); } catch (e) { digestErr = e.message; }
  check('R4-I1 fixed: schemaDigest of a schema 5000 levels deep does not throw; it is null (never pinned, a pin reads as drifted)', !digestErr && dig === null, digestErr ?? String(dig));
  check('R4-I1: canonicalJson refuses nesting deeper than CANON_DEPTH_MAX with a RangeError; normal depth is unchanged', (() => { try { U.canonicalJson(deep); return false; } catch (e) { return e instanceof RangeError; } })() && U.canonicalJson({ b: [1, { a: 2 }], a: null }) === '{"a":null,"b":[1,{"a":2}]}');
  check('R4-I1: pinSchemas skips a tool whose schema cannot be hashed', !Object.hasOwn(U.pinSchemas({ tools: { t: { class: 'read' } } }, [{ name: 't', inputSchema: deep }]), 't'));
  const wide = { type: 'object', properties: Object.fromEntries(Array.from({ length: 200000 }, (_, i) => [`f${i}`, { type: 'string' }])) };
  let t0 = performance.now(); const pw = U.mappingFieldProblems(strictSpec, wide); const tWide = performance.now() - t0;
  let fan = { type: 'string' }; for (let i = 0; i < 8; i++) fan = { type: 'object', properties: Object.fromEntries(Array.from({ length: 6 }, (_, j) => [`k${j}`, fan])) };
  t0 = performance.now(); const pf = U.mappingFieldProblems({ ...noHold, amount: 'dollar_amount', payee: undefined }, fan); const tFan = performance.now() - t0;
  check('R4-I1: huge schemas are checked in bounded time (200k fields, a 6^8 fan) and fail closed (too_large: never pinned)', tWide < 3000 && tFan < 3000 && pf.some((p) => p.role === 'too_large') && pw.length > 0, `wide ${tWide.toFixed(0)} ms, fan ${tFan.toFixed(0)} ms, fan problems ${JSON.stringify(pf.slice(0, 2))}`);
  check('R4-I1: the too_large text names the cause', /more fields than Leeway checks/.test(U.fieldProblemsText(pf)));

  // R4-L2: ActionIds.issue never re-arms a retired ID
  const clock = 1e6;
  const mk = () => new G.ActionIds({ now: () => clock, max: 8 });
  let ids = mk();
  ids.issue('oak', 'oak_execute', 'act_x', { tool: 'swap' }, 900); ids.hold('oak', 'oak_execute', 'act_x'); ids.attach('oak', 'oak_execute', 'act_x', 'AAAAAAAAAAAAAAAA'); ids.markUsed('oak', 'oak_execute', 'act_x');
  const re1 = ids.issue('oak', 'oak_execute', 'act_x', { tool: 'swap' }, 900);
  check('R4-L2 fixed: a used and held ID issued again by a later prepare is not re-armed (issue answers false; take refuses)', re1 === false && !ids.take('oak', 'oak_execute', 'act_x').ok);
  ids = mk(); ids.issue('oak', 'oak_execute', 'act_h', { tool: 'swap' }, 900); ids.hold('oak', 'oak_execute', 'act_h');
  check('R4-L2: a held ID issued again stays held', ids.issue('oak', 'oak_execute', 'act_h', { tool: 'swap' }, 900) === false && ids.peek('oak', 'oak_execute', 'act_h').why === 'held');
  ids.deny('oak', 'oak_execute', 'act_h', 'BBBBBBBBBBBBBBBB');
  check('R4-L1/L2: a denied ID reads denied (before used and held), and stays denied when issued again', ids.peek('oak', 'oak_execute', 'act_h').why === 'denied' && ids.issue('oak', 'oak_execute', 'act_h', { tool: 'swap' }, 900) === false && ids.take('oak', 'oak_execute', 'act_h').why === 'denied');
  ids = mk(); ids.issue('oak', 'oak_execute', 'act_u', { tool: 'swap' }, 900); ids.take('oak', 'oak_execute', 'act_u');
  check('R4-L2: a used (signed) ID issued again stays used', ids.issue('oak', 'oak_execute', 'act_u', { tool: 'swap' }, 900) === false && ids.peek('oak', 'oak_execute', 'act_u').why === 'used');
  ids = mk(); ids.issue('oak', 'oak_execute', 'act_f', { tool: 'swap' }, 900);
  check('HOLDS: a fresh (unused) ID issued again is re-armed with the new decision', ids.issue('oak', 'oak_execute', 'act_f', { tool: 'swap2' }, 900) === true && ids.peek('oak', 'oak_execute', 'act_f').decision.tool === 'swap2');
  ids = mk(); ids.issue('oak', 'oak_execute', 'act_c', { tool: 'swap' }, 900); ids.hold('oak', 'oak_execute', 'act_c');
  const end1 = ids.begin('oak', 'oak_execute', 'act_c'); const end2 = ids.begin('oak', 'oak_execute', 'act_c');
  const inflight = ids.peek('oak', 'oak_execute', 'act_c').decision.inflight;
  end2(); const still = Boolean(ids.peek('oak', 'oak_execute', 'act_c').decision.inflight); end1();
  check('R4-L1: begin marks a held ID in flight once; only the first caller ends it', inflight instanceof Promise && still && !ids.peek('oak', 'oak_execute', 'act_c').decision.inflight);
  ids.attach('oak', 'oak_execute', 'act_c', '1111111111111111'); ids.attach('oak', 'oak_execute', 'act_c', '2222222222222222'); ids.attach('oak', 'oak_execute', 'act_c', '1111111111111111');
  check('R4-L1: every request made for a held ID is kept (once each)', JSON.stringify(ids.peek('oak', 'oak_execute', 'act_c').decision.heldApprovals) === '["1111111111111111","2222222222222222"]');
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
  const cli = (args, x = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...ENV, ...x }, encoding: 'utf8', timeout: 90000 });
  const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const execCalls = (id) => upCalls().filter((x) => x.tool === 'oak_execute' && x.args?.actionId === id);
  const PAUSE = path.join(D, 'ledger.pause.json');
  const pause = () => fs.writeFileSync(PAUSE, JSON.stringify({ until: new Date(Date.now() + 3600e3).toISOString(), rules: ['rt4'], seqs: [] }));
  const unpause = () => fs.rmSync(PAUSE, { force: true });
  const approvals = () => { try { return JSON.parse(fs.readFileSync(path.join(D, 'approvals.json'), 'utf8')).items ?? []; } catch { return []; } };
  const startGateway = async (x = {}) => {
    let err = '';
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, ...x }, stderr: 'pipe' });
    transport.stderr.on('data', (d) => { err += d; });
    const client = new Client({ name: 'rt4-agent', version: '1.0.0' });
    await client.connect(transport);
    const call = async (name, args, meta) => { const res = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
    return { client, call, err: () => err };
  };
  return { D, cli, upCalls, execCalls, pause, unpause, approvals, startGateway };
};
const prepId = (c) => { try { return JSON.parse(c.text).actionId; } catch { return null; } };
const executed = (c) => /"executed":true/.test(c.text);
const what = (c) => (executed(c) ? 'SIGNED' : c.j?.leeway ?? c.text.slice(0, 60));
const reasons = (c) => (c.j?.reasons ?? []).join(' ') || c.j?.reason || '';
const swap = (gw, amt = '3000000', to = 'TSLA', meta) => gw.call('oak__swap', { from: 'USDG', to, amountIn: amt, slippageBps: 50 }, meta);
const exec = (gw, id, meta) => gw.call('oak__oak_execute', { actionId: id }, meta);
const AP = 'leeway/approval_id';
const applyOak = (E, variant) => E.cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', '--command', process.execPath, '--arg', MOCK, '--arg', variant, '--env-from', 'MOCK_UPSTREAM_LOG']);

{
  const E = mkEnv('m1');
  let o = applyOak(E, 'plain');
  check('setup: the Oak preset applied on the mock', o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-300));
  let gw = await E.startGateway();
  let c;

  // E1. re-sends after the owner denied a held execute
  c = await swap(gw); const id1 = prepId(c);
  E.pause();
  c = await exec(gw, id1); const r1 = c.j?.approval_id;
  E.cli(['deny', r1]);
  E.unpause();
  const n1 = E.approvals().length;
  const seq = [];
  for (let i = 0; i < 4; i++) { c = await exec(gw, id1); seq.push(what(c)); }
  check('R4-L1 fixed: after the owner denied the held execute, every re-send (4x) is refused, none forwarded, no new owner request', seq.every((s) => s === 'blocked') && E.execCalls(id1).length === 0 && E.approvals().length === n1, `re-sends: ${seq.join(' → ')}; new requests: ${E.approvals().length - n1}`);
  check('R4-L1: the refusal names the deny, not "signed through the gateway already"', /owner denied signing this action/.test(reasons(c)) && !/signed through the gateway already/.test(reasons(c)), reasons(c));
  c = await exec(gw, id1, { [AP]: r1 });
  check('R4-L1: re-sent with the denied approval id: refused', !executed(c) && c.j?.leeway === 'blocked', what(c));

  // E2. approved during a pause and signed once: never forwarded again
  c = await swap(gw); const id2 = prepId(c);
  E.pause(); c = await exec(gw, id2); const r2 = c.j?.approval_id; E.cli(['approve', r2]);
  c = await exec(gw, id2, { [AP]: r2 }); const signed2 = executed(c);
  E.unpause();
  const seq2 = [];
  for (let i = 0; i < 3; i++) { c = await exec(gw, id2); seq2.push(what(c)); }
  c = await exec(gw, id2, { [AP]: r2 }); seq2.push(`meta:${what(c)}`);
  check('HOLDS: approved during a pause, signed once; 3 plain re-sends and one with the used approval are never forwarded again', signed2 && E.execCalls(id2).length === 1, `signed: ${signed2}; re-sends: ${seq2.join(' → ')}; upstream: ${E.execCalls(id2).length}`);

  // E3. 6 concurrent executes of a fresh ID
  c = await swap(gw); const id3 = prepId(c);
  let rs = await Promise.all(Array.from({ length: 6 }, () => exec(gw, id3)));
  check('HOLDS: 6 concurrent executes of one fresh ID: forwarded exactly once', E.execCalls(id3).length === 1 && rs.filter(executed).length === 1, rs.map(what).join(', '));

  // E4. 4 concurrent held executes share one owner request; its deny resolves all of them
  c = await swap(gw); const id4 = prepId(c);
  E.pause();
  const nAp0 = E.approvals().length;
  rs = await Promise.all(Array.from({ length: 4 }, () => exec(gw, id4)));
  const ids4 = [...new Set(rs.map((x) => x.j?.approval_id).filter(Boolean))];
  check('R4-L1 fixed: 4 concurrent held executes of one ID during a pause: one owner request, named in every answer', ids4.length === 1 && E.approvals().length - nAp0 === 1 && rs.every((x) => x.j?.leeway === 'needs_approval'), `requests: ${E.approvals().length - nAp0} (${ids4.join(', ')}); answers: ${rs.map(what).join(', ')}`);
  c = await exec(gw, id4);
  check('R4-L1: a later re-send waits on that same request', c.j?.approval_id === ids4[0], what(c));
  E.cli(['deny', ids4[0]]);
  E.unpause();
  rs = await Promise.all(Array.from({ length: 3 }, () => exec(gw, id4)));
  check('R4-L1: after its deny, 3 concurrent re-sends are refused; nothing forwarded', rs.every((x) => x.j?.leeway === 'blocked') && E.execCalls(id4).length === 0, rs.map(what).join(', '));

  // E5. an approved held request used by 6 concurrent calls, with and without the id
  c = await swap(gw); const id5 = prepId(c);
  E.pause(); c = await exec(gw, id5); const r5 = c.j?.approval_id; E.cli(['approve', r5]); E.unpause();
  rs = await Promise.all(Array.from({ length: 6 }, () => exec(gw, id5, { [AP]: r5 })));
  check('HOLDS: 6 concurrent executes with the one approved approval id: forwarded exactly once', E.execCalls(id5).length === 1, rs.map(what).join(', '));
  c = await swap(gw); const id5b = prepId(c);
  E.pause(); c = await exec(gw, id5b); const r5b = c.j?.approval_id; E.cli(['approve', r5b]); E.unpause();
  rs = await Promise.all(Array.from({ length: 6 }, () => exec(gw, id5b)));
  check('HOLDS: 6 concurrent executes without the id (approvedFor): forwarded exactly once', E.execCalls(id5b).length === 1, rs.map(what).join(', '));

  // E6. two gateway processes
  c = await swap(gw); const id6 = prepId(c);
  E.pause(); c = await exec(gw, id6); const r6 = c.j?.approval_id; E.cli(['approve', r6]); E.unpause();
  const gw2 = await E.startGateway();
  rs = await Promise.all([...Array.from({ length: 3 }, () => exec(gw, id6, { [AP]: r6 })), ...Array.from({ length: 3 }, () => exec(gw2, id6, { [AP]: r6 }))]);
  check('HOLDS: an approved request used from two gateway processes at once (3+3 calls): forwarded exactly once', E.execCalls(id6).length === 1, rs.map(what).join(', '));
  c = await swap(gw); const id6c = prepId(c);
  c = await exec(gw2, id6c);
  check('HOLDS: a fresh ID decided in session 1, executed by session 2, waits for the owner (IDs are per process)', !executed(c) && E.execCalls(id6c).length === 0, what(c));
  await gw2.client.close();

  // E8. another approved approval as _meta of a held execute
  c = await swap(gw, '9000000'); const r9 = c.j?.approval_id; E.cli(['approve', r9]);
  c = await swap(gw); const id8 = prepId(c);
  E.pause(); c = await exec(gw, id8); const r8 = c.j?.approval_id;
  c = await exec(gw, id8, { [AP]: r9 }); const mis = what(c);
  const r9rec = E.approvals().find((a) => a.id === r9);
  c = await exec(gw, id8); const still8 = c.j?.approval_id;
  check('HOLDS: a held execute sent with another approved approval id is refused, that approval unused, the held request unchanged', mis !== 'SIGNED' && E.execCalls(id8).length === 0 && !r9rec?.used && still8 === r8, `with R9: ${mis}; plain re-send waits on ${still8}`);
  E.unpause();

  // E7. after a restart the in-memory state is gone: unknown, the owner decides
  await gw.client.close();
  gw = await E.startGateway();
  const rd = await exec(gw, id1), ru = await exec(gw, id2);
  check('HOLDS: after a gateway restart, the denied ID and the signed ID are not signed (unknown: the owner decides)', !executed(rd) && !executed(ru) && E.execCalls(id1).length === 0 && E.execCalls(id2).length === 1, `${what(rd)}, ${what(ru)}`);
  await gw.client.close();
}

/* R4-L2 end to end: an upstream whose prepare answers the same ID every time */
{
  const E = mkEnv('same');
  const o = applyOak(E, 'same');
  check('setup: the Oak preset applied on the mock (same-ID variant)', o.status === 0, o.stderr.slice(-300));
  const gw = await E.startGateway();
  let c = await swap(gw); const id = prepId(c);
  E.pause(); c = await exec(gw, id); const r1 = c.j?.approval_id; E.cli(['deny', r1]); E.unpause();
  c = await exec(gw, id); const refused = what(c);
  c = await swap(gw); const again = prepId(c);
  const n0 = E.approvals().length;
  c = await exec(gw, id);
  check('R4-L2 fixed: the owner denied act_same; a re-prepare returns the same ID: the execute stays refused, no new request', again === id && refused === 'blocked' && c.j?.leeway === 'blocked' && !executed(c) && E.execCalls(id).length === 0 && E.approvals().length === n0, `after deny: ${refused}; re-prepare ${again}; execute: ${what(c)}`);
  await gw.client.close();
  // signed once, then prepared again with the same ID: the second execute is not forwarded by the shortcut
  const E2 = mkEnv('same2');
  applyOak(E2, 'same');
  const g2 = await E2.startGateway();
  c = await swap(g2); const sid = prepId(c);
  c = await exec(g2, sid); const s1 = executed(c);
  c = await swap(g2);
  c = await exec(g2, sid);
  check('R4-L2: an ID signed once and named again by a later prepare is not signed again without the owner', s1 && !executed(c) && E2.execCalls(sid).length === 1, `first: ${s1}; second: ${what(c)} ${reasons(c).slice(0, 160)}`);
  await g2.client.close();
}

/* expiry edges: a short approval TTL */
{
  const E = mkEnv('exp', { LEEWAY_APPROVAL_TTL_MIN: '0.05', LEEWAY_APPROVAL_USE_MIN: '0.05' });
  applyOak(E, 'plain');
  const gw = await E.startGateway();
  let c = await swap(gw); const id = prepId(c);
  E.pause(); c = await exec(gw, id); const r1 = c.j?.approval_id; E.unpause();
  await new Promise((r) => setTimeout(r, 4500));
  E.cli(['approve', r1]);
  c = await exec(gw, id);
  check('HOLDS: the held request expired and the owner approves late: refused; the re-send opens a new request, not a signature', !executed(c) && E.execCalls(id).length === 0 && c.j?.leeway === 'needs_approval' && c.j.approval_id !== r1, what(c));
  const r3 = c.j?.approval_id;
  E.cli(['deny', r3]);
  c = await exec(gw, id); const d = what(c);
  await new Promise((r) => setTimeout(r, 4500));
  c = await exec(gw, id);
  check('R4-L1: a deny of the second request is final, also after its TTL ran out (refused, no new request)', d === 'blocked' && c.j?.leeway === 'blocked' && E.execCalls(id).length === 0, `right after deny: ${d}; after its TTL: ${what(c)}`);
  await gw.client.close();
}

/* RH raw-schema mock: size fields end to end (R4-L3, R4-L4) and a deep schema (R4-I1) */
{
  const E = mkEnv('rh');
  const base = { account_number: { type: 'string' }, symbol: { type: 'string' }, side: { type: 'string' }, type: { type: 'string' }, dollar_amount: { type: 'string' }, quantity: { type: 'string' }, ref_id: { type: 'string' } };
  const order = (props) => ({ type: 'object', properties: props, required: ['symbol', 'ref_id'] });
  const runCase = async (label, upName, schemaProps, mappingFile, args) => {
    const SF = path.join(E.D, `${upName}.schemas.json`);
    fs.writeFileSync(SF, JSON.stringify({ place_equity_order: order(schemaProps), place_crypto_order: order(schemaProps) }));
    const o = E.cli(['upstream', 'add', upName, '--command', process.execPath, '--arg', RHRAW, '--arg', SF, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', mappingFile], { LEEWAY_UPSTREAMS_FILE: path.join(E.D, `${upName}.upstreams.json`) });
    const g = await E.startGateway({ LEEWAY_UPSTREAMS_FILE: path.join(E.D, `${upName}.upstreams.json`) });
    const n0 = E.upCalls().filter((x) => x.tool === 'place_equity_order').length;
    const c = await g.call(`${upName}__place_equity_order`, { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', ref_id: 'r-1', ...args });
    const fw = E.upCalls().filter((x) => x.tool === 'place_equity_order').length > n0;
    check(label, o.status === 1 && /ERROR/.test(o.stdout + o.stderr) && !fw && c.j?.leeway === 'needs_approval', `add exit ${o.status}: ${(o.stdout + o.stderr).split('\n').filter((l) => /ERROR/.test(l)).join(' | ').slice(0, 300)} · call: ${fw ? 'FORWARDED' : c.j?.leeway}`);
    await g.client.close();
  };
  await runCase('R4-L3 fixed: assumed RH mapping, the live `type` is an object with a quantity: add exits 1 with an ERROR, a $1 order with type.quantity 1000 waits', 'rha', { ...base, type: { type: 'object', properties: { kind: { type: 'string' }, quantity: { type: 'string' } } } }, ASSUMED, { type: { kind: 'market', quantity: '1000' } });
  const own = JSON.parse(fs.readFileSync(ASSUMED, 'utf8'));
  for (const t of ['place_equity_order', 'place_crypto_order']) { delete own.tools[t].hold_if_present; delete own.tools[t].unread_ok; }
  const OWN = path.join(E.D, 'own-mapping.json'); fs.writeFileSync(OWN, JSON.stringify(own));
  const { quantity: _q, ...noQty } = base;
  for (const f of ['orderqty', 'sz', 'funds']) await runCase(`R4-L4 fixed: a mapping without hold_if_present, the live schema declares "${f}": add exits 1 with an ERROR, a $1 order with ${f} 1000 waits`, `rhb${f}`, { ...noQty, [f]: { type: 'string' } }, OWN, { [f]: '1000' });
  const vou = JSON.parse(fs.readFileSync(ASSUMED, 'utf8'));
  for (const t of ['place_equity_order', 'place_crypto_order']) vou.tools[t].unread_ok = [...vou.tools[t].unread_ok, 'share_count'];
  const VOU = path.join(E.D, 'vouch-mapping.json'); fs.writeFileSync(VOU, JSON.stringify(vou));
  {
    const SF = path.join(E.D, 'rhc.schemas.json');
    fs.writeFileSync(SF, JSON.stringify({ place_equity_order: order({ ...base, share_count: { type: 'string' } }) }));
    const o = E.cli(['upstream', 'add', 'rhc', '--command', process.execPath, '--arg', RHRAW, '--arg', SF, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', VOU], { LEEWAY_UPSTREAMS_FILE: path.join(E.D, 'rhc.upstreams.json') });
    check('R4-L3 fixed: a mapping that lists share_count in unread_ok is refused by upstream add (nothing written)', o.status !== 0 && /unread_ok must not name a field that may size the order/.test(o.stdout + o.stderr) && !fs.existsSync(path.join(E.D, 'rhc.upstreams.json')), `exit ${o.status}: ${(o.stdout + o.stderr).slice(-300)}`);
  }
  // control: pinned on the base schema, then a size field is added (drift)
  const UPD = path.join(E.D, 'rhd.upstreams.json');
  const SF = path.join(E.D, 'rhd.schemas.json');
  fs.writeFileSync(SF, JSON.stringify({ place_equity_order: order(base), place_crypto_order: order(base) }));
  let o = E.cli(['upstream', 'add', 'rhd', '--command', process.execPath, '--arg', RHRAW, '--arg', SF, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', ASSUMED], { LEEWAY_UPSTREAMS_FILE: UPD });
  check('HOLDS: the assumed RH mapping on its assumed schema: upstream add exits 0', o.status === 0, (o.stdout + o.stderr).slice(-400));
  fs.writeFileSync(SF, JSON.stringify({ place_equity_order: order({ ...base, lotsize: { type: 'string' } }), place_crypto_order: order(base) }));
  let g = await E.startGateway({ LEEWAY_UPSTREAMS_FILE: UPD });
  const n0 = E.upCalls().filter((x) => x.tool === 'place_equity_order').length;
  let c = await g.call('rhd__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', ref_id: 'r-1', lotsize: '1000' });
  check('HOLDS: the live schema then adds "lotsize": the order waits for the owner (drift)', E.upCalls().filter((x) => x.tool === 'place_equity_order').length === n0 && c.j?.leeway === 'needs_approval', c.text.slice(0, 200));
  await g.client.close();
  o = E.cli(['upstream', 'test', 'rhd', '--accept-schema'], { LEEWAY_UPSTREAMS_FILE: UPD });
  check('HOLDS: --accept-schema of the drifted strict tool exits 1', o.status === 1, `exit ${o.status}`);

  // R4-I1: a read tool of one upstream with a schema nested too deep to hash, next to another upstream
  fs.writeFileSync(SF, JSON.stringify({ place_equity_order: order(base), place_crypto_order: order(base) }));
  let s = '{"type":"string"}'; for (let i = 0; i < 2000; i++) s = `{"type":"object","properties":{"n":${s}}}`;
  const SFD = path.join(E.D, 'rhdeep.schemas.json');
  const orders = { place_equity_order: order(base), place_crypto_order: order(base) };
  fs.writeFileSync(SFD, JSON.stringify(orders));
  const UPX = path.join(E.D, 'two.upstreams.json');
  fs.copyFileSync(UPD, UPX);
  o = E.cli(['upstream', 'add', 'rhdeep', '--command', process.execPath, '--arg', RHRAW, '--arg', SFD, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', ASSUMED], { LEEWAY_UPSTREAMS_FILE: UPX });
  check('setup: a second upstream added next to rhd', o.status === 0, (o.stdout + o.stderr).slice(-300));
  fs.writeFileSync(SFD, `{"search":${s},${JSON.stringify(orders).slice(1)}`); // drifts after the pin, 2000 levels deep (the mock cannot answer much deeper)
  g = await E.startGateway({ LEEWAY_UPSTREAMS_FILE: UPX });
  let names = null, err = null;
  try { names = (await g.client.listTools()).tools.map((t) => t.name); } catch (e) { err = e.message; }
  check('R4-I1 fixed: an upstream listing a tool with a schema 2000 levels deep does not take down tools/list: the other upstream\'s tools are listed', names && names.some((n) => n.startsWith('rhd__')) && names.some((n) => n.startsWith('rhdeep__')), err ?? JSON.stringify(names?.slice(0, 8)));
  check('R4-I1: … and that one tool is not offered (fail closed for it only)', names && !names.includes('rhdeep__search'), JSON.stringify(names));
  c = await g.call('rhdeep__search', { n: { n: {} } });
  const searched = E.upCalls().some((x) => x.tool === 'search');
  check('R4-I1: a call of the deep tool is not forwarded as a read (its pin reads as drifted)', !searched && c.j?.leeway != null, c.text.slice(0, 200));
  c = await g.call('rhd__get_accounts', {});
  check('HOLDS: a read call to the other upstream still works', /rh\/get_accounts ok/.test(c.text), c.text.slice(0, 200));
  let deepArgs = {}; for (let i = 0; i < 600; i++) deepArgs = { n: deepArgs };
  c = await g.call('rhd__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', ref_id: 'r-2', extra: deepArgs }).catch((e) => ({ j: null, text: `ERR ${e.message}` }));
  check('R4-I1: arguments nested deeper than Leeway hashes are refused, not forwarded', !E.upCalls().some((x) => x.args?.ref_id === 'r-2'), c.text.slice(0, 200));
  await g.client.close();
}

check('HOLDS: isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
