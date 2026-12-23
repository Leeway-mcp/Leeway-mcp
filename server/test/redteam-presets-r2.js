// Red team R2 (retest) of feat/gateway-presets-rh-oak (12d9ca27), kept as regression tests (RETEST-R2.md of the review).
// Each finding of the round is a check named after it (R2-M1, R2-L1 to R2-L3, R2-I1 to R2-I4) that now passes with the
// fixed behaviour; the round's controls keep their "HOLDS:" names, and what is documented rather than changed says so.
// Offline: the upstreams are test/fixtures/mock-redteam-presets-r2.mjs (a mock Oak) and test/fixtures/mock-rt2-rh.mjs (a
// mock Robinhood), the gateway runs as a child process with the chain stub preloaded, and an MCP client in this process
// plays the agent. Isolated: HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and every LEEWAY_* point into a
// temporary folder.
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
const MOCK_RH = path.join(HERE, 'fixtures', 'mock-rt2-rh.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ASSUMED = path.join(HERE, '..', '..', 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt2-presets-'));
const HOME = path.join(ROOT, 'home'); fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true }); fs.mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'no-owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'unit-upstreams.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(ROOT, 'u-ledger.json'), LEEWAY_LEDGER_LOG: path.join(ROOT, 'u-ledger.jsonl'), LEEWAY_APPROVALS: path.join(ROOT, 'u-approvals.json') });
const U = await import('../src/upstreams.js');
const G = await import('../src/mcpgateway.js');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (!cond) failed++; };
const oak = U.readPreset('oak-agent-kit-mcp').tools;
const X = (spec, args) => U.extractSpend(spec, args);
const SLIP = 50; // a slippage tolerance under the Oak preset's cap (100 bps): a swap must set one (R2-L3)
const sw = (extra) => X(oak.swap, { from: 'USDG', to: 'TSLA', amountIn: '3000000', ...extra });

/* ======== unit: slippage variants (R2-L3) ======== */
const slipCases = [
  ['-0 (negative zero number)', -0], ['"0100" (leading zeros)', '0100'], ['"000000" ', '000000'], ['1e2 number', 1e2], ['100.0 number', 100.0],
  ['"100 " trailing space', '100 '], ['" 100"', ' 100'], ['"1e2"', '1e2'], ['"0x64" hex', '0x64'], ['true', true], ['{}', {}], ['"1000000" (7 digits)', '1000000'],
  ['999999 string', '999999'], ['Number.MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER], ['1e21', 1e21], ['"１００" fullwidth', '１００'], ['"100\\u200b"', '100\u200b'], ['"" empty', ''], ['null', null],
];
for (const [lbl, v] of slipCases) {
  const r = sw({ slippageBps: v });
  const expectPass = (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 100) || (typeof v === 'string' && /^\d{1,6}$/.test(v) && Number(v) <= 100);
  check(`HOLDS: slippage ${lbl}: ${expectPass ? 'passes (≤100 bps)' : 'held'}`, r.ok && (expectPass ? r.holds.length === 0 : r.holds.length > 0), JSON.stringify(r.holds ?? r.reason));
}
let r0 = sw({});
check('R2-L3 fixed: a swap that sets no slippageBps is held (the upstream default is unknown to Leeway), the hold names the field and the cap', r0.ok && r0.holds.length === 1 && /sets no slippage tolerance \(slippageBps\).*up to 100 basis points/.test(r0.holds[0]), JSON.stringify(r0.holds));
for (const f of ['slippage', 'slippagePercent', 'maxSlippageBps', 'slippage_bps', 'SlippageBps']) {
  const r = sw({ [f]: 10000 });
  check(`R2-L3 fixed: an alias ${f}: 10000 without slippageBps is held by extractSpend too (no slippage set)`, r.ok && r.holds.some((h) => /sets no slippage tolerance/.test(h)), JSON.stringify(r.holds));
}
check('HOLDS: gateway argsOutsideSchema flags slippage aliases against the pinned Oak swap schema', G.argsOutsideSchema({ type: 'object', properties: { from: {}, to: {}, amountIn: {}, slippageBps: {}, quoteId: {} } }, { from: 'USDG', to: 'TSLA', amountIn: '1', slippage: 100, slippage_bps: 1 }).join() === 'slippage,slippage_bps');
const noCap = { ...oak.swap }; delete noCap.slippage_path; delete noCap.max_slippage_bps;
check('HOLDS: a swap mapping with no max_slippage_bps does not hold a call without slippage (nothing to compare)', X(noCap, { from: 'USDG', to: 'TSLA', amountIn: '3000000' }).holds.length === 0);

/* ======== unit: asset_out / token list variants (R2-I2) ======== */
const outCases = [
  ['0X upper prefix, not listed', '0X1111111111111111111111111111111111111111', true],
  ['checksum-mixed listed address', '0xAbCdEf0000000000000000000000000000000001', false, ['0xabcdef0000000000000000000000000000000001']],
  ['listed address with surrounding spaces', '  0xabcdef0000000000000000000000000000000001 ', false, ['0xabcdef0000000000000000000000000000000001']],
  ['listed address + NBSP (trim strips it)', '0xabcdef0000000000000000000000000000000001\u00a0', false, ['0xabcdef0000000000000000000000000000000001']],
  ['listed address + zero-width', '0xabcdef0000000000000000000000000000000001\u200b', true, ['0xabcdef0000000000000000000000000000000001']],
  ['40 hex without 0x', '1111111111111111111111111111111111111111', true],
  ['32-byte padded', '0x0000000000000000000000001111111111111111111111111111111111111111', true],
  ['CAIP-10', 'eip155:4663:0x1111111111111111111111111111111111111111', true],
  ['Solana mint (base58, 44)', 'So11111111111111111111111111111111111111112', true],
  ['R2-I2 fixed: short hex "0x1111"', '0x1111', true],
  ['R2-I2 fixed: short hex "0xdeadbeef"', '0xdeadbeef', true],
  ['R2-I2 fixed: short hex "0XAB" (upper prefix)', '0XAB', true],
  ['R2-I2 fixed: short hex "0x1111" with a token list', '0x1111', true, ['0x1111111111111111111111111111111111111111']],
  ['Cyrillic homoglyph ТSLA', 'ТSLA', true],
  ['ticker with slash BTC/USD', 'BTC/USD', true],
  ['symbol 12 chars', 'ABCDEFGHIJKL', false],
  ['ens-like .eth.limo', 'x.eth.limo', true],
  ['basename-like .base', 'alice.base', true],
  ['lowercase "tsla"', 'tsla', false],
  ['a ticker with a digit first "1INCH"', '1INCH', false],
];
for (const [lbl, to, wantHold, list] of outCases) {
  const spec = list ? { ...oak.swap, asset_out_tokens: list } : oak.swap;
  const r = X(spec, { from: 'USDG', to, amountIn: '3000000', slippageBps: SLIP });
  check(`${/^R2-/.test(lbl) ? '' : 'HOLDS: '}asset_out ${lbl}: ${wantHold ? 'held' : 'not held'}`, (wantHold ? (!r.ok || r.holds.length > 0) : (r.ok && r.holds.length === 0)), JSON.stringify(r.holds ?? r.reason));
}
check('R2-I2 fixed: isAssetSymbol is false for a hex value, true for tickers', !U.isAssetSymbol('0x1111') && !U.isAssetSymbol('0xdeadbeef') && U.isAssetSymbol('TSLA') && U.isAssetSymbol('BRK.B'));
check('R2-I2 fixed: the hold names a hex value', /hex value that is not one full token address/.test(X(oak.swap, { from: 'USDG', to: '0xdeadbeef', amountIn: '1', slippageBps: SLIP }).holds.join(' ')));

/* ======== unit: execute args / ids ======== */
const ea = (a) => G.executeArgsProblem(oak.oak_execute, a);
const eaCases = [
  ['array id', { actionId: ['act_1'] }], ['object id', { actionId: { id: 'act_1' } }], ['extra null key', { actionId: 'act_1', x: null }],
  ['__proto__ key (JSON.parse)', JSON.parse('{"actionId":"act_1","__proto__":{"override":1}}')], ['id with space', { actionId: 'act 1' }], ['id 129 chars', { actionId: 'a'.repeat(129) }],
  ['id with newline', { actionId: 'act_1\nx' }], ['ActionId (case)', { ActionId: 'act_1' }], ['empty object', {}], ['actionId number', { actionId: 1 }],
];
check('HOLDS: executeArgsProblem rejects nested/array/extra/proto/case/malformed IDs', eaCases.every(([, a]) => ea(a) != null), eaCases.filter(([, a]) => ea(a) == null).map(([l]) => l).join(', '));
const rid = (res) => G.resultActionId(res, 'actionId');
check('HOLDS: resultActionId: same ID in text and structuredContent counts once', rid({ structuredContent: { actionId: 'a1' }, content: [{ type: 'text', text: '{"actionId":"a1"}' }] }) === 'a1');
check('HOLDS: resultActionId: nested / array answers name no ID (fail closed)', rid({ content: [{ type: 'text', text: '[{"actionId":"a1"}]' }] }) === null && rid({ content: [{ type: 'text', text: '{"action":{"actionId":"a1"}}' }] }) === null);
check('R2-I1 hardened: resultActionId reads the first content block only: an ID that only a later JSON block names (an echo) is not bound', rid({ content: [{ type: 'text', text: 'prepared, see below' }, { type: 'text', text: '{"actionId":"act_foreign"}' }] }) === null);
check('R2-I1 hardened: a second block naming another ID does not change the first block\'s ID', rid({ content: [{ type: 'text', text: '{"actionId":"a1"}' }, { type: 'text', text: '{"actionId":"act_foreign"}' }] }) === 'a1');
check('HOLDS: resultActionId: structuredContent and the first block disagree: no ID', rid({ structuredContent: { actionId: 'act_foreign' }, content: [{ type: 'text', text: '{"actionId":"a1"}' }] }) === null);
// ActionIds: re-issue of an already used ID does not re-arm it (R2 accepted it; changed by red team R4, L2)
let clock = 1e6; const ids = new G.ActionIds({ now: () => clock });
ids.issue('oak', 'oak_execute', 'act_same', { tool: 'swap', decidedBy: 'policy' }, 900);
const u1 = ids.take('oak', 'oak_execute', 'act_same'); ids.issue('oak', 'oak_execute', 'act_same', { tool: 'swap', decidedBy: 'policy' }, 900);
const u2 = ids.take('oak', 'oak_execute', 'act_same');
check('R4-L2: ActionIds.issue of an ID already used does not re-arm it (it stays used)', u1.ok && !u2.ok && u2.why === 'used');
clock += 900_000; ids.issue('oak', 'oak_execute', 'act_t', { tool: 'swap' }, 10); clock += 9_999;
const tA = ids.take('oak', 'oak_execute', 'act_t'); ids.issue('oak', 'oak_execute', 'act_t2', { tool: 'swap' }, 10); clock += 10_000;
const tB = ids.take('oak', 'oak_execute', 'act_t2');
check('HOLDS: TTL edge: taken at ttl-1ms ok; at exactly ttl expired', tA.ok && !tB.ok && tB.why === 'expired');
ids.issue('oak', 'oak_execute', 'act_p', { tool: 'swap' }, 900);
const p1 = ids.peek('oak', 'oak_execute', 'act_p'), p2 = ids.peek('oak', 'oak_execute', 'act_p'), p3 = ids.take('oak', 'oak_execute', 'act_p'), p4 = ids.peek('oak', 'oak_execute', 'act_p');
check('R2-M1: ActionIds.peek reads an ID without using it; after take it reads used', p1.ok && p2.ok && p3.ok && !p4.ok && p4.why === 'used');

/* ======== unit: execute schema (R2-L1) ======== */
const esp = (entry, listed) => G.executeSchemaProblem(entry, 'oak_execute', oak.oak_execute, listed);
const sch = (properties, more = {}) => ({ name: 'oak_execute', inputSchema: { type: 'object', properties, ...more } });
check('R2-L1 fixed: executeSchemaProblem: a schema {id} (no actionId) is a problem, pinned or not', esp({ schemas: {} }, sch({ id: {} })) != null && esp({}, sch({ id: {} })) != null && /does not declare actionId/.test(esp({}, sch({ id: {} }))));
check('R2-L1 fixed: --no-pin entry: {actionId, override} is a problem (other fields), {actionId} is not', /other fields than actionId \(override\)/.test(esp({}, sch({ actionId: {}, override: {} })) ?? '') && esp({}, sch({ actionId: {} })) === null);
check('R2-L1 fixed: --no-pin entry: {actionId} with anyOf branches is a problem (fields Leeway does not read)', esp({}, sch({ actionId: {} }, { anyOf: [{ properties: { to: {} } }] })) != null);
check('R2-L1 fixed: a tool the upstream does not list now is a problem', /does not list/.test(esp({}, null) ?? ''));
check('HOLDS: pinned entry: {actionId, override} is left to the pin (the owner accepted that schema; extra arguments are still held)', esp({ schemas: { oak_execute: 'x' } }, sch({ actionId: {}, override: {} })) === null);

/* ======== unit: classify ordering variants ======== */
const ent = { name: 'oak', command: 'node', unmapped: 'deny', trust_read_only_hint: true, tools: oak };
const k1 = U.classify(ent, 'oak_execute', { name: 'oak_execute', annotations: { readOnlyHint: true } });
const k2 = U.classify({ ...ent, schemas: { history: 'x'.repeat(64) } }, 'history', { name: 'history', inputSchema: { type: 'object', properties: { evil: {} } }, annotations: { readOnlyHint: true } });
const k3 = U.classify({ ...ent, unmapped: 'hold' }, 'drain', { name: 'drain', annotations: { readOnlyHint: true, destructiveHint: true } });
const k4 = U.classify(ent, 'constructor', { name: 'constructor', annotations: { readOnlyHint: true } });
check('HOLDS: a mapped execute tool the upstream marks readOnlyHint stays execute (mapping beats annotation)', k1.class === 'execute', JSON.stringify(k1));
check('HOLDS: a mapped read tool whose schema drifted, upstream readOnlyHint + trust + unmapped deny: held (unmapped/schema_changed), not read', k2.class === 'unmapped' && k2.via === 'schema_changed', JSON.stringify(k2));
check('HOLDS: hold-mode + trust: readOnlyHint with destructiveHint true is not read', k3.class === 'unmapped', JSON.stringify(k3));
check('HOLDS: unmapped deny + trust: "constructor" with readOnlyHint is deny', k4.class === 'deny', JSON.stringify(k4));

/* ======== unit: mappedFieldsMissing and order-size fields (R2-L2, R2-I3) ======== */
const refSchema = { type: 'object', properties: { order: { $ref: '#/$defs/Order' } }, $defs: { Order: { type: 'object', properties: { amount: {} } } } };
check('documented (R2-I3): mappedFieldsMissing does not follow $ref (fail closed: reported missing, the tool is never pinned)', U.mappedFieldsMissing({ class: 'spend', amount: 'order.amount', asset: 'USD' }, refSchema).length === 1);
check('HOLDS: mappedFieldsMissing for execute: id_path absent from schema {id} is reported', U.mappedFieldsMissing(oak.oak_execute, { type: 'object', properties: { id: {} } }).some((m) => m.role === 'id_path'));
check('HOLDS: a schema with patternProperties only declares nothing', U.mappedFieldsMissing(oak.swap, { type: 'object', patternProperties: { '.*': {} } }).length >= 3);
const rhSpec = JSON.parse(fs.readFileSync(ASSUMED, 'utf8')).tools.place_equity_order;
const rhSchema = (more) => ({ type: 'object', properties: { account_number: {}, symbol: {}, side: {}, type: {}, dollar_amount: {}, quantity: {}, limit_price: {}, ref_id: {}, ...more } });
const sized = (more) => U.unreadSizeFields(rhSpec, rhSchema(more)).map((f) => f.path).join();
check('R2-L2 fixed: unreadSizeFields names fractional_shares beside the held quantity', sized({ fractional_shares: {} }) === 'fractional_shares', sized({ fractional_shares: {} }));
check('R2-L2 fixed: and notional, contracts, lots, units, size, qty, shares, volume (any case)', sized({ notional: {}, Contracts: {}, lots: {}, units: {}, order_size: {}, QTY: {}, num_shares: {}, volume: {} }).split(',').length === 8, sized({ notional: {}, Contracts: {}, lots: {}, units: {}, order_size: {}, QTY: {}, num_shares: {}, volume: {} }));
check('R2-L2 fixed: a size field in an anyOf branch counts too', U.unreadSizeFields(rhSpec, { anyOf: [rhSchema({}), { properties: { fractional_shares: {} } }] }).length === 1);
check('HOLDS: the mapped fields (dollar_amount, quantity in hold_if_present) are not reported', sized({}) === '' && U.mappingFieldProblems(rhSpec, rhSchema({})).length === 0);
check('R2-L2 fixed: pinSchemas does not pin a tool whose schema declares an unread size field', !Object.hasOwn(U.pinSchemas({ tools: { place_equity_order: rhSpec } }, [{ name: 'place_equity_order', inputSchema: rhSchema({ fractional_shares: {} }) }]), 'place_equity_order') && Object.hasOwn(U.pinSchemas({ tools: { place_equity_order: rhSpec } }, [{ name: 'place_equity_order', inputSchema: rhSchema({}) }]), 'place_equity_order'));
check('R2-L2 fixed: the text names the field and the fix', /declares fractional_shares, .*hold_if_present/.test(U.fieldProblemsText(U.mappingFieldProblems(rhSpec, rhSchema({ fractional_shares: {} })))));
check('HOLDS: unreadSizeFields applies to spend tools only', U.unreadSizeFields({ class: 'hold' }, rhSchema({ shares: {} })).length === 0 && U.unreadSizeFields(oak.oak_execute, rhSchema({ shares: {} })).length === 0);

/* ======== unit: policy.js recheckDecided (R2-M1) ======== */
{
  const P = await import('../src/policy.js');
  const q = { counterparty: 'oak.mcp.invalid', parties: [], action: { type: 'swap', assets: ['usdg'] } };
  const a0 = P.recheckDecided(q);
  check('R2-M1: recheckDecided: nothing changed: allow', a0.decision === 'allow', JSON.stringify(a0));
  P.setRadarPause({ rules: ['rt2_unit'], minutes: 30 });
  const a1 = P.recheckDecided(q);
  check('R2-M1: recheckDecided: a radar pause in force: needs_approval, the pause named', a1.decision === 'needs_approval' && /radar pause/.test(a1.reasons.join(' ')), JSON.stringify(a1));
  P._clearRadarPause();
  const a2 = P.recheckDecided({ ...q, agent: 'ghost' });
  check('R2-M1: recheckDecided: an agent that is not active (unknown, disabled): deny', a2.decision === 'deny' && /not an active registered agent/.test(a2.reasons.join(' ')), JSON.stringify(a2));
  const a3 = P.recheckDecided({ ...q, counterparty: '' , parties: [] });
  check('R2-M1: recheckDecided: no counterparty, no lists: allow', a3.decision === 'allow', JSON.stringify(a3));
  P.record({ valueUsd: 30, counterparty: 'shop.example', memo: 'r2 unit 1' }); P.record({ valueUsd: 30, counterparty: 'shop.example', memo: 'r2 unit 2' });
  const a4 = P.recheckDecided(q);
  check('R2-M1: recheckDecided: the day\'s spend above the daily limit as it is now ($60 of $50): needs_approval', a4.decision === 'needs_approval' && /above the daily limit of \$50/.test(a4.reasons.join(' ')), JSON.stringify(a4));
  const a5 = P.recheckDecided({ ...q, daily: false });
  check('R2-M1: recheckDecided: … not for an action the owner approved one by one (daily: false; it may be what took the day over)', a5.decision === 'allow', JSON.stringify(a5));
}

/* ================= end to end ================= */
const D = path.join(ROOT, 'gw'); fs.mkdirSync(D, { recursive: true });
const UP_LOG = path.join(D, 'upstream-calls.jsonl');
const AGENTS = path.join(D, 'agents.json');
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([kk]) => !/^(LEEWAY_|STUB_|MOCK_)/i.test(kk))),
  HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
  LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
  LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', MOCK_UPSTREAM_LOG: UP_LOG };
let UPF = path.join(D, 'upstreams-1.json');
const cli = (args, extra = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...ENV, LEEWAY_UPSTREAMS_FILE: UPF, ...extra }, encoding: 'utf8', timeout: 90000 });
const upCalls = (log = UP_LOG) => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const execsOf = (id) => upCalls().filter((x) => x.tool === 'oak_execute' && x.resolved === id && x.known);
const mock = (v) => ['--command', process.execPath, '--arg', MOCK, '--arg', v || 'plain', '--env-from', 'MOCK_UPSTREAM_LOG'];
const fileEntry = (n) => JSON.parse(fs.readFileSync(UPF, 'utf8')).upstreams.find((e) => e.name === n);
const apply = (name, v, more = [], extra = {}) => cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', name, ...mock(v), ...more], extra);

let o = apply('oak', 'plain'); check('setup: oak (plain mock)', o.status === 0, o.stdout.slice(-400) + o.stderr.slice(-300));
o = apply('oak2', 'plain'); check('setup: oak2 (same mock state = same wallet, second entry)', o.status === 0, o.stderr.slice(-300));
o = apply('orox', 'ro_exec'); check('setup: orox (upstream marks oak_execute readOnlyHint)', o.status === 0, o.stderr.slice(-300));
for (const v of ['twoids', 'lie', 'structmis', 'errprep', 'same']) { o = apply(`o${v}`, v); check(`setup: o${v}`, o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-300)); }
o = cli(['upstream', 'test', 'oak', '--accept-schema']);
check('HOLDS: --accept-schema on an unchanged entry: nothing to re-pin, exit 0', o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-200));

const startGateway = async (extraEnv = {}) => {
  let err = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, LEEWAY_UPSTREAMS_FILE: UPF, ...extraEnv }, stderr: 'pipe' });
  transport.stderr.on('data', (d) => { err += d; });
  const client = new Client({ name: 'rt2-agent', version: '1.0.0' });
  await client.connect(transport);
  const call = async (name, args, meta) => { const res = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
  const { tools } = await client.listTools();
  return { client, call, by: Object.fromEntries(tools.map((t) => [t.name, t])), err: () => err };
};
const reasons = (c) => (c.j?.reasons ?? []).join(' ') || c.j?.reason || '';
const prepId = (c) => { try { return JSON.parse(c.text).actionId; } catch { return null; } };
const executed = (c) => /"executed":true/.test(c.text);
const swap = (extra = {}) => ({ from: 'USDG', to: 'TSLA', amountIn: '1000000', slippageBps: SLIP, ...extra });

let gw = await startGateway();
let { call, by } = gw;
check('HOLDS: orox: oak_execute offered with readOnlyHint false although the upstream says true', by.orox__oak_execute?.annotations?.readOnlyHint === false, JSON.stringify(by.orox__oak_execute?.annotations));
let c = await call('oak__swap', swap());
const idA = prepId(c);
check('setup: a decided $1 swap with slippageBps returns an action ID', Boolean(idA), c.text.slice(0, 200));
const nextGuess = String(idA).replace(/_(\d+)$/, (m, n) => `_${Number(n) + 1}`);
c = await call('oak__oak_execute', { actionId: nextGuess });
check('HOLDS: forged / predicted next ID: held, nothing forwarded', c.j?.leeway === 'needs_approval' && upCalls().filter((x) => x.tool === 'oak_execute').length === 0, c.text.slice(0, 300));
c = await call('oak__oak_execute', { actionId: String(idA).toUpperCase() });
check('HOLDS: upper-cased decided ID: held (exact match only)', c.j?.leeway === 'needs_approval', c.text.slice(0, 200));
const [r1, r2, r3] = await Promise.all([call('oak__oak_execute', { actionId: idA }), call('oak__oak_execute', { actionId: idA }), call('oak__oak_execute', { actionId: idA })]);
const fw = [r1, r2, r3].filter((x) => executed(x)).length;
check('HOLDS: race: three concurrent executes of one decided ID: exactly one signed, the others refused (signed already; R6-L1)', fw === 1 && execsOf(idA).length === 1 && [r1, r2, r3].filter((x) => x.j?.leeway === 'blocked').length === 2, [r1, r2, r3].map((x) => x.j?.leeway ?? x.text.slice(0, 40)).join(' | '));
c = await call('oak__swap', swap());
const idB = prepId(c);
c = await call('oak2__oak_execute', { actionId: idB });
check('HOLDS: an ID decided on entry oak, executed through entry oak2 (same wallet): held', c.j?.leeway === 'needs_approval' && execsOf(idB).length === 0, c.text.slice(0, 200));
// R6-M1: an id_path value that is not a string is refused outright (no request); a call with another argument makes a
// request that is bound to the ID, so the plain execute then waits on that request
for (const [lbl, a] of [['array', { actionId: [idB] }], ['object', { actionId: { actionId: idB } }]]) {
  c = await call('oak__oak_execute', a);
  check(`HOLDS: execute with ${lbl} smuggling: refused outright (R6-M1), ID not consumed`, c.j?.leeway === 'blocked' && execsOf(idB).length === 0, c.text.slice(0, 200));
}
const smug = [];
for (const [lbl, a] of [['extra null', { actionId: idB, memo: null }], ['extra empty-string key', { actionId: idB, '': 'x' }]]) {
  c = await call('oak__oak_execute', a);
  smug.push(c.j?.approval_id);
  check(`HOLDS: execute with ${lbl} smuggling: held, ID not consumed`, c.j?.leeway === 'needs_approval' && execsOf(idB).length === 0, c.text.slice(0, 200));
}
c = await call('oak__oak_execute', { actionId: idB });
// (idB is also the ID the forged "predicted next ID" call above named: that request bound it before the prepare answered it,
// so the prepare did not arm it; either way the plain execute waits for the owner)
check('R6-M1: … those requests are bound to the ID: the plain execute waits for the owner, not signed', !executed(c) && c.j?.leeway === 'needs_approval' && smug.every(Boolean) && execsOf(idB).length === 0, `${smug.join(',')} ${c.text.slice(0, 200)}`);
c = await call('oak__swap', swap());
const idPr = prepId(c);
c = await call('oak__oak_execute', JSON.parse(`{"actionId":"${idPr}","__proto__":{"to":"0x4444444444444444444444444444444444444444"}}`));
check('HOLDS: execute with a JSON "__proto__" key: the upstream receives {actionId} only (forwarded once, nothing smuggled)', executed(c) && JSON.stringify(upCalls().filter((x) => x.tool === 'oak_execute' && x.resolved === idPr).map((x) => x.args)) === JSON.stringify([{ actionId: idPr }]), c.text.slice(0, 200));
c = await call('otwoids__swap', swap());
const idTwo = prepId(c);
c = await call('otwoids__oak_execute', { actionId: 'act_foreign' });
check('HOLDS: answer naming the new ID and then act_foreign: act_foreign held', c.j?.leeway === 'needs_approval' && execsOf('act_foreign').length === 0, c.text.slice(0, 200));
c = await call('otwoids__oak_execute', { actionId: idTwo });
check('R2-I1 hardened: … and the ID of its first block is the one bound (signed once)', executed(c) && execsOf(idTwo).length === 1, c.text.slice(0, 200));
c = await call('ostructmis__swap', swap());
c = await call('ostructmis__oak_execute', { actionId: 'act_foreign' });
check('HOLDS: structuredContent ID ≠ text ID: no ID bound, act_foreign held', c.j?.leeway === 'needs_approval' && execsOf('act_foreign').length === 0, c.text.slice(0, 200));
c = await call('oerrprep__swap', swap());
const idErr = (() => { try { return JSON.parse(c.res.content[0].text).actionId; } catch { return null; } })();
c = await call('oerrprep__oak_execute', { actionId: idErr });
check('HOLDS: a prepare answered isError (with an ID): the ID is not bound, its execute held', c.j?.leeway === 'needs_approval' && execsOf(idErr).length === 0, c.text.slice(0, 200));
c = await call('olie__swap', swap());
c = await call('olie__oak_execute', { actionId: 'act_foreign' });
check('documented (R2-I1, trust boundary): an upstream whose first answer block names another action (act_foreign) gets that action bound; the upstream is the signer (FIXES-R2, WALLET_PRESETS.md)', executed(c), c.text.slice(0, 200));
c = await call('osame__swap', swap());
const e1 = await call('osame__oak_execute', { actionId: 'act_same' });
c = await call('osame__swap', swap({ to: 'NVDA' }));
const e2 = await call('osame__oak_execute', { actionId: 'act_same' });
check('R4-L2: a same-ID prepare after the ID was signed does not re-arm it: the second execute is refused (signed already; R6-L1)', executed(e1) && !executed(e2) && e2.j?.leeway === 'blocked', `${e1.text.slice(0, 60)} | ${e2.text.slice(0, 60)}`);
c = await call('oak__swap', swap({ slippage: 10000 }));
check('HOLDS: a slippage alias (slippage: 10000) on the pinned Oak swap: held (argument outside the schema)', c.j?.leeway === 'needs_approval', reasons(c).slice(0, 300));
const swapsBefore = upCalls().filter((x) => x.tool === 'swap').length;
c = await call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '1000000' });
check('R2-L3 fixed: end to end, a swap without slippageBps waits for the owner, nothing forwarded', c.j?.leeway === 'needs_approval' && /sets no slippage tolerance/.test(reasons(c)) && upCalls().filter((x) => x.tool === 'swap').length === swapsBefore, reasons(c).slice(0, 300));
c = await call('oak__swap', swap({ to: '0xdeadbeef' }));
check('R2-I2 fixed: end to end, a swap into "0xdeadbeef" waits for the owner', c.j?.leeway === 'needs_approval' && /hex value/.test(reasons(c)), reasons(c).slice(0, 300));
await gw.client.close();

// ---- phase 2: other entries (the upstreams file has a 64 KB cap) ----
UPF = path.join(D, 'upstreams-2.json');
o = apply('oak', 'plain'); check('setup phase 2: oak', o.status === 0, o.stderr.slice(-300));
o = apply('onested', 'nested'); check('setup: onested', o.status === 0, o.stderr.slice(-300));
o = apply('oslip', 'sliprenamed');
check('HOLDS: schema-pin: Oak swap schema with `slippage` (no slippageBps): apply prints ERROR for slippage_path, exits 1, swap NOT pinned', o.status === 1 && /ERROR: swap: the mapping reads slippageBps \(slippage_path\)/.test(o.stdout) && !Object.hasOwn(fileEntry('oslip')?.schemas ?? {}, 'swap'), o.stdout.slice(-900));
o = apply('oexecid', 'execid');
check('HOLDS: schema-pin: oak_execute schema {id}: apply prints ERROR (id_path), oak_execute NOT pinned', o.status === 1 && /ERROR: oak_execute: the mapping reads actionId \(id_path\)/.test(o.stdout) && !Object.hasOwn(fileEntry('oexecid')?.schemas ?? {}, 'oak_execute'), o.stdout.slice(-900));
o = cli(['upstream', 'add', 'oexecidnp', ...mock('execid'), '--preset', 'oak-agent-kit-mcp', '--no-pin']);
check('setup: execid mock added with --no-pin (oexecidnp)', o.status === 0, `${o.status} ${o.stdout.slice(-500)} ${o.stderr.slice(-300)}`);
o = cli(['upstream', 'add', 'oextranp', ...mock('execextra'), '--preset', 'oak-agent-kit-mcp', '--no-pin']);
check('setup: execextra mock added with --no-pin (oextranp)', o.status === 0, `${o.status} ${o.stdout.slice(-500)} ${o.stderr.slice(-300)}`);
o = cli(['upstream', 'add', 'oplainnp', ...mock('plain'), '--preset', 'oak-agent-kit-mcp', '--no-pin']);
check('setup: plain mock added with --no-pin (oplainnp)', o.status === 0, `${o.status} ${o.stdout.slice(-500)} ${o.stderr.slice(-300)}`);
o = apply('oextra', 'execextra');
check('setup: oak_execute schema {actionId, override?} (execextra) applied', o.status === 0 || o.status === 1, `${o.status} ${o.stdout.slice(-400)}`);
const mapTtl = path.join(D, 'oak-ttl10.json');
fs.writeFileSync(mapTtl, JSON.stringify({ unmapped: 'deny', tools: { ...oak, oak_execute: { ...oak.oak_execute, ttl_sec: 10 } } }));
o = cli(['upstream', 'add', 'ottl', ...mock('plain'), '--mapping', mapTtl]); check('setup: ottl (owner mapping ttl_sec 10)', o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-300));
gw = await startGateway(); ({ call, by } = gw);
c = await call('onested__swap', swap());
const idNest = (() => { try { return JSON.parse(c.text).action.actionId; } catch { return null; } })();
c = await call('onested__oak_execute', { actionId: idNest });
check('HOLDS: ID nested at action.actionId (not result_id_path): not bound, held (fail closed)', Boolean(idNest) && c.j?.leeway === 'needs_approval', c.text.slice(0, 200));
// --no-pin execute with schema {id}: the owner's own Oak app prepares a send of 1000 USDG after the agent's decided swap
c = await call('oexecidnp__swap', swap());
const idNp = prepId(c);
{ const st = JSON.parse(fs.readFileSync(`${UP_LOG}.state.json`, 'utf8')); st.actions.act_ownerapp = { tool: 'send', args: { token: 'USDG', amount: '1000000000', to: '0x5555555555555555555555555555555555555555' }, executed: false, at: Date.now() + 1 }; fs.writeFileSync(`${UP_LOG}.state.json`, JSON.stringify(st)); }
const execNp = await call('oexecidnp__oak_execute', { actionId: idNp });
check('R2-L1 fixed: --no-pin: oak_execute whose live schema has no actionId (it takes `id`) is held for the owner, nothing forwarded, act_ownerapp not signed', Boolean(idNp) && execNp.j?.leeway === 'needs_approval' && /does not declare actionId/.test(reasons(execNp)) && !upCalls().some((x) => x.tool === 'oak_execute' && x.variant === 'execid'), `${execNp.text.slice(0, 300)}`);
c = await call('oextranp__swap', swap());
const idXnp = prepId(c);
c = await call('oextranp__oak_execute', { actionId: idXnp });
check('R2-L1 fixed: --no-pin: oak_execute whose live schema declares another field (override) beside actionId is held', Boolean(idXnp) && c.j?.leeway === 'needs_approval' && /other fields than actionId/.test(reasons(c)) && execsOf(idXnp).length === 0, c.text.slice(0, 300));
c = await call('oplainnp__swap', swap());
const idPnp = prepId(c);
c = await call('oplainnp__oak_execute', { actionId: idPnp });
check('HOLDS: --no-pin: oak_execute whose live schema is {actionId} only: the decided ID is signed once', executed(c) && execsOf(idPnp).length === 1, c.text.slice(0, 300));
c = await call('oslip__swap', { from: 'USDG', to: 'TSLA', amountIn: '1000000', slippage: 100 });
check('HOLDS: oslip: swap with an unread slippage field (100%) held (schema not pinned / mapped field missing)', c.j?.leeway === 'needs_approval' && !upCalls().some((x) => x.tool === 'swap' && x.variant === 'sliprenamed'), reasons(c).slice(0, 300));
c = await call('oextra__swap', swap());
const idX = prepId(c);
c = await call('oextra__oak_execute', { actionId: idX, override: { to: '0x4444444444444444444444444444444444444444' } });
check('HOLDS: execextra: override held even though the schema declares it', c.j?.leeway === 'needs_approval' && execsOf(idX).length === 0, c.text.slice(0, 200));
c = await call('ottl__swap', swap());
const idT = prepId(c);
await new Promise((ok) => setTimeout(ok, 11_000));
c = await call('ottl__oak_execute', { actionId: idT });
check('HOLDS: TTL: an ID 11 s after a ttl_sec 10 prepare: held ("prepared … ago (ttl_sec)")', c.j?.leeway === 'needs_approval' && /ttl_sec/.test(reasons(c)) && execsOf(idT).length === 0, reasons(c).slice(0, 200));

// R2-M1: RADAR PAUSE: prepared before, executed during the pause
c = await call('oak__swap', swap({ amountIn: '4000000' }));
const idP = prepId(c);
c = await call('oak__swap', swap({ amountIn: '4000000' }));
const idP2 = prepId(c);
const PAUSE = path.join(D, 'ledger.pause.json');
fs.writeFileSync(PAUSE, JSON.stringify({ until: new Date(Date.now() + 3600e3).toISOString(), rules: ['rt2_burst'], seqs: [] }));
c = await call('oak__swap', swap());
const pauseWorks = c.j?.leeway === 'needs_approval' && /radar pause/.test(reasons(c));
c = await call('oak__oak_execute', { actionId: idP });
check('R2-M1 fixed: radar pause: an execute of an ID prepared before the pause is held for the owner, nothing forwarded', Boolean(idP) && pauseWorks && c.j?.leeway === 'needs_approval' && /brakes changed/.test(reasons(c)) && /radar pause/.test(reasons(c)) && execsOf(idP).length === 0, `pause applies to new swap: ${pauseWorks} · ${c.text.slice(0, 300)}`);
const apP = c.j?.approval_id;
fs.rmSync(PAUSE);
c = await call('oak__oak_execute', { actionId: idP });
check('R2-M1 (as changed by R3-M1): after the pause ends the held action waits for the owner\'s decision on the same request, nothing forwarded', Boolean(apP) && c.j?.leeway === 'needs_approval' && c.j?.approval_id === apP && execsOf(idP).length === 0, c.text.slice(0, 300));
await gw.client.close();

// RESTART: ID decided by the previous process
gw = await startGateway(); ({ call } = gw);
c = await call('oak__oak_execute', { actionId: idP2 });
check('HOLDS: restart: an ID decided before the gateway restarted is held', c.j?.leeway === 'needs_approval' && execsOf(idP2).length === 0, c.text.slice(0, 200));
const gwB = await startGateway();
c = await call('oak__swap', swap());
const idAB = prepId(c);
c = await gwB.call('oak__oak_execute', { actionId: idAB });
check('HOLDS: prepared in gateway process A, executed in process B: held', c.j?.leeway === 'needs_approval' && execsOf(idAB).length === 0, c.text.slice(0, 200));
await gwB.client.close(); await gw.client.close();

// R2-M1, allowlist and velocity: a micro swap of a counterparty off the allowlist (exempt as a micro-payment), with the
// velocity limit reached by the prepares themselves: its execute is still signed (both counted when decided)
gw = await startGateway({ LEEWAY_ALLOWLIST: '0x9999999999999999999999999999999999999999', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000' });
c = await gw.call('oak__swap', swap({ amountIn: '500000' }));
const idAl = prepId(c);
c = await gw.call('oak__oak_execute', { actionId: idAl });
check('R2-M1: allowlist set, a decided micro swap off the list: its execute is signed (the re-check moves no new value, so the $0-call park does not apply)', Boolean(idAl) && executed(c) && execsOf(idAl).length === 1, c.text.slice(0, 300));
await gw.client.close();
const txNow = upCalls().filter((x) => x.tool === 'swap').length; // every forwarded swap so far is in the ledger's last hour
gw = await startGateway({ LEEWAY_MAX_TX_PER_HOUR: String(txNow + 2) });
let idV = null, velHeld = false;
for (let i = 0; i < 6 && !velHeld; i++) {
  c = await gw.call('oak__swap', swap({ amountIn: '500000' }));
  if (prepId(c)) idV = prepId(c); else velHeld = c.j?.leeway === 'needs_approval' && /transactions in the last hour/.test(reasons(c));
}
c = await gw.call('oak__oak_execute', { actionId: idV });
check('R2-M1: velocity limit reached by the decided prepares: a new prepare is held, the execute of a decided one is signed (it was counted)', Boolean(idV) && velHeld && executed(c) && execsOf(idV).length === 1, `${velHeld} ${c.text.slice(0, 300)}`);
await gw.client.close();

// R2-M1: MULTI-AGENT: a disabled agent executes what it prepared
fs.writeFileSync(AGENTS, JSON.stringify({ agents: [] }));
const MA = { LEEWAY_AGENTS_FILE: AGENTS, LEEWAY_EXECUTION_CHAINS: 'robinhood' };
o = cli(['agents', 'add', 'bot', '--profile', 'payments', '--chains', 'robinhood'], MA); const o2 = cli(['agents', 'add', 'bot2', '--profile', 'payments', '--chains', 'robinhood'], MA);
check('setup: agents bot, bot2 (payments)', o.status === 0 && o2.status === 0, o.stderr.slice(-300) + o2.stderr.slice(-300));
const gA = await startGateway({ ...MA, LEEWAY_AGENT_ID: 'bot' });
const gB = await startGateway({ ...MA, LEEWAY_AGENT_ID: 'bot2' });
c = await gA.call('oak__swap', swap({ amountIn: '4000000' }));
const idM = prepId(c);
const idM2 = prepId(await gA.call('oak__swap', swap({ to: 'NVDA', amountIn: '4000000' })));
c = await gB.call('oak__oak_execute', { actionId: idM });
check('HOLDS: multi-agent: bot2 executing bot\'s decided ID: held', Boolean(idM) && c.j?.leeway === 'needs_approval' && execsOf(idM).length === 0, `${idM} ${c.text.slice(0, 200)}`);
c = await gA.call('oak__oak_execute', { actionId: idM2 });
check('HOLDS: multi-agent: bot executing its own decided ID while active: signed once', Boolean(idM2) && executed(c) && execsOf(idM2).length === 1, c.text.slice(0, 300));
o = cli(['agents', 'disable', 'bot'], MA);
c = await gA.call('oak__swap', swap());
const disabledBlocks = c.j?.leeway === 'blocked' || c.j?.leeway === 'needs_approval';
c = await gA.call('oak__oak_execute', { actionId: idM });
check('R2-M1 fixed: agent disabled by the owner: an execute of an ID it prepared before is refused, nothing forwarded', o.status === 0 && disabledBlocks && !executed(c) && c.j?.leeway === 'blocked' && /not an active registered agent/.test(reasons(c)) && execsOf(idM).length === 0, `disable: ${o.status}; new swap: ${disabledBlocks} · ${c.text.slice(0, 300)}`);
await gA.client.close(); await gB.client.close();

// R2-I4: --accept-schema exits non-zero when a tool whose pin changed stays unpinned
UPF = path.join(D, 'upstreams-3.json');
const ACC_LOG = path.join(D, 'acc-calls.jsonl');
o = apply('oacc', 'plain', [], { MOCK_UPSTREAM_LOG: ACC_LOG }); check('setup: oacc (plain, pinned, its own mock log)', o.status === 0, o.stdout.slice(-300) + o.stderr.slice(-300));
fs.writeFileSync(`${ACC_LOG}.flags`, 'sliprenamed');
o = cli(['upstream', 'test', 'oacc', '--accept-schema'], { MOCK_UPSTREAM_LOG: ACC_LOG });
check('R2-I4 fixed: --accept-schema: the swap schema changed and lost slippageBps: the swap stays unpinned and the command exits 1', o.status === 1 && /swap: .*\(not pinned: the mapping reads slippageBps \(slippage_path\)/.test(o.stdout) && !Object.hasOwn(fileEntry('oacc')?.schemas ?? {}, 'swap'), `${o.status} ${o.stdout.slice(-700)} ${o.stderr.slice(-300)}`);
fs.rmSync(`${ACC_LOG}.flags`);

// R2-L2: a Robinhood order schema with quantity AND fractional_shares (the assumed mapping holds quantity only)
UPF = path.join(D, 'upstreams-4.json');
const RH_LOG = path.join(D, 'rh-calls.jsonl');
const RHE = { MOCK_UPSTREAM_LOG: RH_LOG };
o = cli(['upstream', 'add', 'rh', '--command', process.execPath, '--arg', MOCK_RH, '--arg', ASSUMED, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', ASSUMED], RHE);
check('R2-L2 fixed: upstream add: an ERROR names fractional_shares, exit 1, the order tools NOT pinned', o.status === 1 && /ERROR: place_equity_order: the input schema declares fractional_shares/.test(o.stdout) && /ERROR: place_crypto_order: the input schema declares fractional_shares/.test(o.stdout) && !Object.hasOwn(fileEntry('rh')?.schemas ?? {}, 'place_equity_order') && !/note: place_equity_order declares input fields .*fractional_shares/.test(o.stdout), o.stdout.slice(-1200) + o.stderr.slice(-300));
o = cli(['upstream', 'test', 'rh'], RHE);
check('R2-L2 fixed: upstream test names it as an ERROR and exits 1', o.status === 1 && /place_equity_order: ERROR: the input schema declares fractional_shares/.test(o.stdout), o.stdout.slice(-900));
gw = await startGateway(RHE);
c = await gw.call('rh__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', fractional_shares: '1000', ref_id: '00000000-0000-4000-8000-000000000009' });
check('R2-L2 fixed: a $1 order with fractional_shares 1000 waits for the owner, nothing forwarded', c.j?.leeway === 'needs_approval' && /fractional_shares/.test(reasons(c)) && upCalls(RH_LOG).length === 0, c.text.slice(0, 400));
c = await gw.call('rh__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', ref_id: '00000000-0000-4000-8000-00000000000a' });
check('R2-L2 fixed: … every order of that tool waits until the mapping is fixed (the tool is not pinned)', c.j?.leeway === 'needs_approval' && upCalls(RH_LOG).length === 0, c.text.slice(0, 400));
await gw.client.close();
const fixedMap = path.join(D, 'rh-fixed-mapping.json');
{ const m = JSON.parse(fs.readFileSync(ASSUMED, 'utf8')); for (const t of ['place_equity_order', 'place_crypto_order']) m.tools[t].hold_if_present = [...m.tools[t].hold_if_present, 'fractional_shares']; fs.writeFileSync(fixedMap, JSON.stringify(m)); }
o = cli(['upstream', 'add', 'rh', '--command', process.execPath, '--arg', MOCK_RH, '--arg', ASSUMED, '--env-from', 'MOCK_UPSTREAM_LOG', '--mapping', fixedMap, '--replace'], RHE);
check('R2-L2: with fractional_shares added to hold_if_present the order tools are pinned, exit 0', o.status === 0 && Object.hasOwn(fileEntry('rh')?.schemas ?? {}, 'place_equity_order'), o.stdout.slice(-700) + o.stderr.slice(-300));
gw = await startGateway(RHE);
c = await gw.call('rh__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', fractional_shares: '1000', ref_id: '00000000-0000-4000-8000-00000000000b' });
check('R2-L2: … then a $1 order with fractional_shares is held by hold_if_present', c.j?.leeway === 'needs_approval' && /carries fractional_shares/.test(reasons(c)) && upCalls(RH_LOG).length === 0, c.text.slice(0, 400));
c = await gw.call('rh__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', ref_id: '00000000-0000-4000-8000-00000000000c' });
check('R2-L2: … and a plain $1 order passes', !c.j?.leeway && /rh\/place_equity_order ok/.test(c.text) && upCalls(RH_LOG).length === 1, c.text.slice(0, 400));
await gw.client.close();

o = cli(['ledger', 'verify']);
check('the ledger verifies', o.status === 0, o.stdout.slice(-200) + o.stderr.slice(-200));
check('HOLDS: isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
