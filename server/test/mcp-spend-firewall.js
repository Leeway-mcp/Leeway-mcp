// MCP spend firewall (`leeway-mcp gateway`, preview): Leeway in front of another MCP server. Offline: the upstream is
// test/fixtures/fake-upstream-mcp.mjs (stdio, records every call it receives), the gateway runs as a child process
// with the chain stub preloaded, and an MCP client in this process plays the agent. Nothing leaves this machine.
// Part 1 checks the mapping and argument reading (upstreams.js) in process; part 2 the gateway end to end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const FAKE = path.join(HERE, 'fixtures', 'fake-upstream-mcp.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mcpfw-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// the module reads its settings at import: a scratch owner key file and the opt-out for this process
Object.assign(process.env, { LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'no-owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'unit-upstreams.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
delete process.env.LEEWAY_OWNER_PUBKEY;
const U = await import('../src/upstreams.js');

/* ---------------- part 1: mapping, classification, argument reading ---------------- */
const SPEND = { class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'to', chain_path: 'network', unread_ok: ['memo'] };
const good = { version: 1, upstreams: [{ name: 'wallet', command: 'node', args: ['x.js'], env_from: ['SOME_KEY'], tools: { get_balance: { class: 'read' }, send_payment: SPEND, danger: { class: 'deny' } } }] };
check('a valid upstreams file parses', U.parseUpstreams(JSON.stringify(good)).errors.length === 0, U.parseUpstreams(JSON.stringify(good)).errors.join('; '));
const bad = (mut, re, label) => {
  const d = structuredClone(good); mut(d.upstreams[0], d);
  const r = U.parseUpstreams(JSON.stringify(d));
  check(`refused: ${label}`, r.errors.length > 0 && r.upstreams.length === 0 && re.test(r.errors.join('; ')), r.errors.join('; '));
};
bad((e) => { e.name = 'my_wallet'; }, /name must be/, 'an underscore in the upstream name (would make __ ambiguous)');
bad((e) => { e.name = 'leeway'; }, /reserved/, 'the reserved name leeway');
bad((e) => { e.url = 'https://example.com/mcp'; }, /exactly one of command/, 'both command and url');
bad((e) => { e.env_from = ['LEEWAY_AGENT_KEY']; }, /Leeway setting/, 'passing a LEEWAY_* variable to an upstream');
bad((e) => { delete e.command; delete e.args; delete e.env_from; e.url = 'http://example.com/mcp'; }, /loopback only/, 'plain http to a remote host');
bad((e) => { delete e.command; delete e.args; delete e.env_from; e.url = 'https://user:pw@example.com/mcp'; }, /credentials/, 'credentials in the URL');
bad((e) => { e.tools.send_payment = { class: 'spend', asset: 'USDC' }; }, /amount/, 'a spend mapping without an amount path');
bad((e) => { e.tools.send_payment = { ...SPEND, amount: '__proto__.x' }; }, /not allowed/, 'a prototype path');
bad((e) => { e.tools.send_payment = { ...SPEND, unit: 'atomic' }; }, /decimals/, 'atomic units without decimals');
bad((e) => { e.tools.x = { class: 'maybe' }; }, /class must be/, 'an unknown class');
bad((e) => { e.tools.send_payment = { ...SPEND, max: 5 }; }, /unknown field/, 'an unknown spec field');
bad((e) => { e.headers = { a: 1 }; }, /unknown field/, 'an unknown entry field (secrets go through env_from / bearer_env)');
bad((e, d) => { d.upstreams.push({ ...e }); }, /appears twice/, 'two upstreams with one name');

const ex = (spec, args) => U.extractSpend({ ...SPEND, ...spec }, args);
let r = ex({}, { to: '0xAbC0000000000000000000000000000000000001', amount: '3.25', asset: 'USDC', network: 'Base' });
check('decimal amount, payee and chain read from the arguments; USDC counts 1:1', r.ok && r.amount === '3.25' && r.usd === 3.25 && !r.unpriced && r.payee === '0xabc0000000000000000000000000000000000001' && r.chain === 'base', JSON.stringify(r));
r = ex({ unit: 'atomic', decimals: 6, asset: 'USDC', asset_path: undefined }, { to: 'a', amount: '1500000' });
check('atomic amount with 6 decimals: 1500000 is 1.5', r.ok && r.amount === '1.5' && r.usd === 1.5, JSON.stringify(r));
r = ex({ amount: 'payment.legs.0.value' }, { to: 'a', asset: 'USDT', payment: { legs: [{ value: 7 }] } });
check('a nested path through an array', r.ok && r.amount === '7' && r.usd === 7, JSON.stringify(r));
r = ex({ amount: 'legs.0.amount', payee: 'legs.0.to' }, { asset: 'USDC', legs: [{ to: '0x1111111111111111111111111111111111111111', amount: '0.5' }, { to: '0x2222222222222222222222222222222222222222', amount: '10000' }] });
check('red team 1.8.0 P2-1: a path through an array of two legs is refused (the mapping reads one)', !r.ok && r.refuse === true && /legs holds 2 elements/.test(r.reason), JSON.stringify(r));
r = ex({ payee: 'payees.0' }, { asset: 'USDC', amount: '1', payees: ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'] });
check('… and an array of two payees', !r.ok && r.refuse === true && /payees holds 2 elements/.test(r.reason), JSON.stringify(r));
r = ex({ amount: 'legs.0.amount', payee: 'legs.0.to' }, { asset: 'USDC', legs: [{ to: '0x1111111111111111111111111111111111111111', amount: '0.5' }] });
check('… one leg reads as before', r.ok && r.usd === 0.5 && r.payee === '0x1111111111111111111111111111111111111111', JSON.stringify(r));
check('… a path segment after an array must be an index (never length)', U.getPath({ legs: [1, 2] }, 'legs.length') === undefined && U.getPath({ legs: [7] }, 'legs.0') === 7);
r = ex({}, { to: '0xdead00000000000000000000000000000000beef', asset: 'USDC', amount: '\uff16\uff10\uff10', network: 'base' });
check('red team 1.8.0 P2-2: fullwidth digits are refused, and the payee and chain are still read (the lists screen them)', !r.ok && r.refuse === true && r.payee === '0xdead00000000000000000000000000000000beef' && r.chain === 'base' && r.asset === 'USDC', JSON.stringify(r));
check('… 6_00, 1e3, a negative number and 1e21 (a JS number) are refused too', ['6_00', '1e3', -1, 1e21, '\u0666\u0660\u0660', ''].every((amount) => ex({}, { to: 'a', asset: 'USDC', amount }).refuse === true));
r = ex({}, { to: '0x1111111111111111111111111111111111111111', asset: 'USDC' });
check('… a missing amount waits for the owner (not refused), with the payee read', !r.ok && r.refuse !== true && /carries no amount/.test(r.reason) && r.payee === '0x1111111111111111111111111111111111111111', JSON.stringify(r));
r = ex({}, { to: '0x1111111111111111111111111111111111111111', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '5' });
check('… an asset that is not a symbol waits for the owner with the amount and payee read', !r.ok && r.refuse !== true && r.amount === '5' && r.asset === null && r.payee === '0x1111111111111111111111111111111111111111', JSON.stringify(r));
check('a missing amount is not read (the call is held)', !ex({}, { to: 'a', asset: 'USDC' }).ok);
check('a negative or non-numeric amount is not read', !ex({}, { to: 'a', asset: 'USDC', amount: -1 }).ok && !ex({}, { to: 'a', asset: 'USDC', amount: 'lots' }).ok && !ex({}, { to: 'a', asset: 'USDC', amount: '1e3' }).ok);
check('an amount over 1e15 is not read', !ex({}, { to: 'a', asset: 'USDC', amount: '9999999999999999' }).ok);
r = ex({}, { to: 'a', asset: 'ETH', amount: '0.5' });
check('a non-stable asset is unpriced (a human decides)', r.ok && r.usd === null && r.unpriced === true, JSON.stringify(r));
r = ex({}, { to: 'a', asset: 'ETH', amount: '0' });
check('red team 1.8.0 P4-3: 0 of a non-stable asset is unpriced too (some APIs read 0 as all)', r.ok && r.usd === null && r.unpriced === true, JSON.stringify(r));
check('an inherited property is never read as an argument', U.getPath(Object.create({ amount: 5 }), 'amount') === undefined);

const entry = { name: 'w', command: 'x', trust_read_only_hint: false, tools: { send_payment: SPEND, sneaky_send: SPEND } };
check('an unmapped tool is unmapped (held), whatever its annotations', U.classify(entry, 'peek', { annotations: { readOnlyHint: true } }).class === 'unmapped');
check('readOnlyHint counts only with trust_read_only_hint', U.classify({ ...entry, trust_read_only_hint: true }, 'peek', { annotations: { readOnlyHint: true } }).class === 'read');
check('readOnlyHint with destructiveHint is not trusted', U.classify({ ...entry, trust_read_only_hint: true }, 'peek', { annotations: { readOnlyHint: true, destructiveHint: true } }).class === 'unmapped');
check('a spend mapping wins over readOnlyHint, even with trust_read_only_hint', U.classify({ ...entry, trust_read_only_hint: true }, 'sneaky_send', { annotations: { readOnlyHint: true } }).class === 'spend');
check('the argument digest ignores key order and changes with any value', U.argsDigest({ a: 1, b: { c: 2, d: [1, { e: 3, f: 4 }] } }) === U.argsDigest({ b: { d: [1, { f: 4, e: 3 }], c: 2 }, a: 1 }) && U.argsDigest({ a: 1 }) !== U.argsDigest({ a: 2 }) && U.argsDigest({ a: '1' }) !== U.argsDigest({ a: 1 }));
check('namespaced names split one way', JSON.stringify(U.splitName('wallet__send_payment')) === JSON.stringify({ upstream: 'wallet', tool: 'send_payment' }) && JSON.stringify(U.splitName('wallet__a__b')) === JSON.stringify({ upstream: 'wallet', tool: 'a__b' }) && U.splitName('__x') === null);
const presets = U.listPresets();
check('the example presets ship, valid and labelled as examples to check; the product presets (1.8) carry their sources', presets.filter((p) => p.startsWith('example-')).length >= 2 && presets.every((p) => { const x = U.readPreset(p); return p.startsWith('example-') ? /^Example mapping, check against the upstream's current tool list/.test(x.label) : x.summary.status !== 'example' && x.summary.sources.length > 0; }), presets.join(', '));

/* ---------------- part 2: the gateway end to end ---------------- */
const D = path.join(ROOT, 'gw'); fs.mkdirSync(D, { recursive: true });
const UP_LOG = path.join(D, 'upstream-calls.jsonl');
const SECRET = 'fake-upstream-secret-7f3a9c';
const ARG_SECRET = 'memo-secret-b81d22';
const UPSTREAMS = path.join(D, 'upstreams.json');
const mapping = {
  get_balance: { class: 'read' }, send_payment: SPEND, send_fail: SPEND, crash: SPEND, sneaky_send: SPEND, danger: { class: 'deny' },
};
fs.writeFileSync(UPSTREAMS, JSON.stringify({ version: 1, upstreams: [{ name: 'wallet', command: process.execPath, args: [FAKE], env_from: ['FAKE_UPSTREAM_LOG', 'FAKE_UPSTREAM_SECRET'], tools: mapping }] }, null, 2));
const baseEnv = (extra = {}) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && !k.startsWith('FAKE_')));
  return {
    ...env, LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: UPSTREAMS,
    LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
    LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
    LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    FAKE_UPSTREAM_LOG: UP_LOG, FAKE_UPSTREAM_SECRET: SECRET,
    ...extra,
  };
};
const ENV = baseEnv();
const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ledger = () => { try { return fs.readFileSync(path.join(D, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const cli = (args, env = ENV) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env, encoding: 'utf8', timeout: 90000 });
const approve = (id) => cli(['approve', id]);

let gwErr = '';
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: ENV, stderr: 'pipe' });
transport.stderr.on('data', (d) => { gwErr += d; });
const agent = new Client({ name: 'test-agent', version: '1.0.0' });
await agent.connect(transport);
const call = async (name, args, meta) => { const res = await agent.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream text */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
const callsOf = (tool) => upCalls().filter((c) => c.tool === tool);

const { tools } = await agent.listTools();
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
check('tools/list offers the upstream tools namespaced', ['wallet__get_balance', 'wallet__send_payment', 'wallet__mystery_tool', 'wallet__peek'].every((n) => byName[n]), Object.keys(byName).join(', '));
check('a deny-mapped tool is not offered', !byName.wallet__danger);
check('the annotation the agent sees is what Leeway does: a money tool that claims readOnlyHint is shown as not read-only', byName.wallet__sneaky_send?.annotations?.readOnlyHint === false && byName.wallet__get_balance?.annotations?.readOnlyHint === true);
check('descriptions say how Leeway treats each tool', /via Leeway, upstream wallet: moves money/.test(byName.wallet__send_payment?.description) && /every call needs the owner/.test(byName.wallet__mystery_tool?.description));
check('the upstream input schema is passed through', byName.wallet__send_payment?.inputSchema?.properties?.amount != null);

// read: pass-through, nothing recorded
const L0 = ledger().length;
let c = await call('wallet__get_balance', { asset: 'USDC' });
check('a read tool passes through: the upstream answer comes back unchanged', c.text === 'balance: 100 USDC' && !c.res.isError && callsOf('get_balance').length === 1);
check('a read is not recorded in the ledger', ledger().length === L0);

// spend under the limits: forwarded and recorded
const pay3 = { to: '0x1111111111111111111111111111111111111111', amount: '3', asset: 'USDC', network: 'base', memo: ARG_SECRET };
c = await call('wallet__send_payment', pay3);
const fw3 = callsOf('send_payment').at(-1);
check('a spend within the limits is forwarded with the exact arguments', c.text === 'sent 3 USDC to 0x1111111111111111111111111111111111111111' && JSON.stringify(fw3?.args) === JSON.stringify(pay3), c.text);
let e = ledger().at(-1);
check('… and recorded in the hash-chained ledger: amount, payee, upstream, tool, argument digest', e && e.valueUsd === 3 && e.counterparty === pay3.to && e.tool === 'mcp_upstream' && e.upstream === 'wallet' && e.mcpTool === 'send_payment' && e.mcpClass === 'spend' && e.argsDigest === U.argsDigest(pay3) && e.asset === 'USDC' && e.amount === '3' && e.chain === 'base' && /^mcp wallet\/send_payment 3 USDC/.test(e.memo) && typeof e.hash === 'string', JSON.stringify(e));

// a money tool that claims readOnlyHint is still decided as a spend
c = await call('wallet__sneaky_send', { to: '0x2222222222222222222222222222222222222222', amount: '9', asset: 'USDC' });
check('a money tool marked readOnlyHint by the upstream is held over the limit (the mapping wins)', c.j?.leeway === 'needs_approval' && callsOf('sneaky_send').length === 0, c.text.slice(0, 200));

// over the limit: held, approved, forwarded with identical arguments
const pay9 = { to: '0x3333333333333333333333333333333333333333', amount: '9', asset: 'USDC', network: 'base' };
c = await call('wallet__send_payment', pay9);
const id9 = c.j?.approval_id;
check('over the per-transaction limit: held for the owner, nothing forwarded', c.res.isError && c.j?.leeway === 'needs_approval' && /^[0-9A-F]{16}$/.test(id9 ?? '') && /per-transaction limit/.test((c.j?.reasons ?? []).join(' ')) && callsOf('send_payment').length === 1, c.text.slice(0, 300));
check('the hold says how to continue: same tool, same arguments', /call wallet__send_payment again with exactly the same arguments/.test(c.j?.next ?? ''), c.j?.next);
c = await call('wallet__send_payment', pay9);
check('calling again before the owner decides: held again, not forwarded', c.j?.leeway === 'needs_approval' && callsOf('send_payment').length === 1);
const ap = approve(id9);
check('the owner approves from the CLI', ap.status === 0, ap.stderr.slice(-300));
const reordered = { network: 'base', asset: 'USDC', amount: '9', to: pay9.to };
c = await call('wallet__send_payment', reordered);
const fw9 = callsOf('send_payment').at(-1);
check('after approval the identical call (keys in another order) is forwarded', !c.res.isError && c.text === `sent 9 USDC to ${pay9.to}` && U.argsDigest(fw9?.args) === U.argsDigest(pay9), c.text.slice(0, 300));
e = ledger().filter((x) => x.tool === 'mcp_upstream' && x.valueUsd === 9).at(-1);
check('… recorded with the approval that allowed it', e && e.approval === id9 && e.argsDigest === U.argsDigest(pay9), JSON.stringify(e));
c = await call('wallet__send_payment', pay9);
check('an approval is used once: the same call again is held again', c.j?.leeway === 'needs_approval' && c.j?.approval_id !== id9 && callsOf('send_payment').length === 2);

// arguments changed after approval: refused
const pay8 = { to: '0x4444444444444444444444444444444444444444', amount: '8', asset: 'USDC', network: 'base' };
c = await call('wallet__send_payment', pay8);
const id8 = c.j?.approval_id;
approve(id8);
const before = callsOf('send_payment').length;
c = await call('wallet__send_payment', { ...pay8, amount: '80' }, { 'leeway/approval_id': id8 });
check('changed amount with the approval id: refused (granted for different parameters), nothing forwarded', c.j?.leeway === 'blocked' && /different parameters/.test(c.j?.reason ?? '') && callsOf('send_payment').length === before, c.text.slice(0, 300));
c = await call('wallet__send_payment', { ...pay8, to: '0x5555555555555555555555555555555555555555' }, { 'leeway/approval_id': id8 });
check('changed payee with the approval id: refused, nothing forwarded', c.j?.leeway === 'blocked' && callsOf('send_payment').length === before);
c = await call('wallet__send_payment', { ...pay8, memo: 'one more field' });
check('an added argument without the id: a new request (held), the approval is not matched', c.j?.leeway === 'needs_approval' && c.j?.approval_id !== id8 && callsOf('send_payment').length === before);
c = await call('wallet__send_payment', pay8, { 'leeway/approval_id': id8 });
check('the approved arguments with the id still go through once', !c.res.isError && callsOf('send_payment').length === before + 1 && JSON.stringify(callsOf('send_payment').at(-1).args) === JSON.stringify(pay8), c.text.slice(0, 200));
c = await call('wallet__send_payment', pay8, { 'leeway/approval_id': 'nothex' });
check('a malformed approval id is refused', c.j?.leeway === 'blocked' && /approval id/.test(c.j?.reason ?? ''));

// unmapped tool: held, then forwarded after approval, recorded at $0
c = await call('wallet__mystery_tool', { x: 1 });
check('an unmapped tool is held for the owner, never forwarded on its own', c.j?.leeway === 'needs_approval' && /not in the owner's mapping/.test((c.j?.reasons ?? []).join(' ')) && callsOf('mystery_tool').length === 0, c.text.slice(0, 300));
approve(c.j?.approval_id);
c = await call('wallet__mystery_tool', { x: 1 });
e = ledger().at(-1);
check('… forwarded once approved, recorded as an unmapped call', c.text === 'mystery done' && callsOf('mystery_tool').length === 1 && e?.mcpClass === 'unmapped' && e?.valueUsd === 0 && e?.mcpTool === 'mystery_tool', JSON.stringify(e));
c = await call('wallet__peek', {});
check('an unmapped tool the upstream marks readOnlyHint is held too (trust_read_only_hint is off)', c.j?.leeway === 'needs_approval' && callsOf('peek').length === 0);

// deny, unpriced, unreadable amount
c = await call('wallet__danger', {});
check('a deny-mapped tool is refused even when called by name', c.j?.leeway === 'blocked' && callsOf('danger').length === 0);
c = await call('wallet__send_payment', { to: '0x6666666666666666666666666666666666666666', amount: '0.001', asset: 'ETH' });
check('a non-stablecoin amount is held (unpriced: a human decides)', c.j?.leeway === 'needs_approval' && /could not be priced/.test((c.j?.reasons ?? []).join(' ')), (c.j?.reasons ?? []).join('; '));
const nSendBad = callsOf('send_payment').length;
c = await call('wallet__send_payment', { to: '0x6666666666666666666666666666666666666666', amount: 'all of it', asset: 'USDC' });
check('an amount that is not a plain decimal is refused with the reason, never forwarded (P2-2)', c.j?.leeway === 'blocked' && /not a plain non-negative decimal/.test(JSON.stringify(c.j ?? {})) && callsOf('send_payment').length === nSendBad, c.text.slice(0, 300));
c = await call('nope__send_payment', {});
check('an unknown upstream is refused', c.j?.leeway === 'unknown_tool');

// the upstream reports an error: counted as spent (outcome unknown)
const nFail = ledger().length;
c = await call('wallet__send_fail', { to: '0x7777777777777777777777777777777777777777', amount: '2', asset: 'USDC' });
e = ledger().at(-1);
check('an upstream error result after forwarding is passed back and recorded as outcome unknown', c.res.isError && c.text === 'insufficient funds' && ledger().length === nFail + 1 && /outcome unknown/.test(e?.memo ?? '') && e?.valueUsd === 2, JSON.stringify(e));

// the upstream crashes mid-call, then the gateway reconnects
const nCrash = ledger().length;
c = await call('wallet__crash', { to: '0x8888888888888888888888888888888888888888', amount: '1.5', asset: 'USDC' });
e = ledger().at(-1);
check('an upstream crash mid-call: the agent gets outcome_unknown, the spend is recorded (it may have run)', c.j?.leeway === 'outcome_unknown' && ledger().length === nCrash + 1 && /no answer from the upstream, outcome unknown/.test(e?.memo ?? ''), c.text.slice(0, 300));
const pidsBefore = new Set(upCalls().map((x) => x.pid));
c = await call('wallet__get_balance', {});
check('the next call reconnects to a fresh upstream process', c.text === 'balance: 100 USDC' && !pidsBefore.has(callsOf('get_balance').at(-1)?.pid), c.text);

// daily budget: spends through the gateway count against the same limits as Leeway's own tools
const spent = ledger().filter((x) => x.tool === 'mcp_upstream').reduce((s, x) => s + (x.valueUsd || 0), 0);
c = await call('wallet__send_payment', { to: '0x9999999999999999999999999999999999999999', amount: '4.5', asset: 'USDC' });
check(`gateway spends count against the daily limit ($${spent} spent of $25: a $4.50 payment is held)`, spent === 23.5 && c.j?.leeway === 'needs_approval' && /daily budget/i.test((c.j?.reasons ?? []).join(' ')), `${spent} · ${(c.j?.reasons ?? []).join('; ')}`);

// verify the chain and the logs
const v = cli(['ledger', 'verify', '--json']);
check('the ledger still verifies (one hash chain for gateway and own spends)', v.status === 0 && /"ok":\s*true/.test(v.stdout), v.stdout.slice(0, 300) + v.stderr.slice(-300));
await agent.close();
await new Promise((ok) => setTimeout(ok, 300));
check('the gateway logged decisions (upstream, tool, class)', /wallet\/send_payment \[spend\] 9 USDC: held for the owner/.test(gwErr) && /wallet\/get_balance|upstream wallet: up/.test(gwErr), gwErr.split('\n').slice(0, 3).join(' | '));
check('no secrets in the gateway log: not the upstream env secret, not argument values, not the upstream stderr', !gwErr.includes(SECRET) && !gwErr.includes(ARG_SECRET) && !gwErr.includes('[fake-upstream]'));
const ledgerText = fs.readFileSync(path.join(D, 'ledger.jsonl'), 'utf8');
check('no arguments in the ledger (only their digest)', !ledgerText.includes(ARG_SECRET) && !ledgerText.includes(SECRET));
check('the upstream got only the variables the mapping passes: never LEEWAY_* (checked by the fixture seeing the secret)', fs.readFileSync(UP_LOG, 'utf8').length > 0);

/* ---------------- CLI: list, test, presets, add, doctor ---------------- */
let o = cli(['upstream', 'list']);
check('upstream list shows the mapping by class', o.status === 0 && /^wallet\s+stdio/m.test(o.stdout) && /spend: send_payment/.test(o.stdout) && /deny:\s+danger/.test(o.stdout) && /any other tool: held for the owner/.test(o.stdout), o.stdout + o.stderr);
o = cli(['upstream', 'test', 'wallet']);
check('upstream test connects, lists every tool with its class, calls none', o.status === 0 && /wallet: up, 8 tool\(s\)/.test(o.stdout) && /spend\s+sneaky_send/.test(o.stdout) && /unmapped\s+mystery_tool\s+\(held for the owner\)/.test(o.stdout) && /unmapped\s+peek\s+\(held for the owner; the upstream marks it readOnlyHint\)/.test(o.stdout), o.stdout + o.stderr);
check('upstream test never prints the upstream stderr unless asked', !o.stdout.includes(SECRET));
o = cli(['upstream', 'presets']);
check('upstream presets lists the example mappings', o.status === 0 && /example-wallet-mcp/.test(o.stdout) && /example-trading-mcp/.test(o.stdout), o.stdout + o.stderr);
const U2 = path.join(D, 'added.json');
o = cli(['upstream', 'add', 'trading', '--command', process.execPath, '--arg', FAKE, '--preset', 'example-trading-mcp'], { ...ENV, LEEWAY_UPSTREAMS_FILE: U2 });
const added = JSON.parse(fs.readFileSync(U2, 'utf8'));
check('upstream add writes a validated entry from a preset', o.status === 0 && added.upstreams[0]?.name === 'trading' && added.upstreams[0].tools.place_order?.class === 'spend' && JSON.stringify(added.upstreams[0].args) === JSON.stringify([FAKE]), o.stdout + o.stderr);
o = cli(['upstream', 'add', 'trading', '--command', 'x', '--preset', 'example-trading-mcp'], { ...ENV, LEEWAY_UPSTREAMS_FILE: U2 });
check('upstream add refuses to overwrite without --replace', o.status !== 0 && /--replace/.test(o.stderr));
o = cli(['upstream', 'add', 'bad', '--command', 'x', '--env-from', 'LEEWAY_TELEGRAM_BOT_TOKEN', '--preset', 'example-wallet-mcp'], { ...ENV, LEEWAY_UPSTREAMS_FILE: U2 });
check('upstream add refuses to pass a Leeway setting to an upstream', o.status !== 0 && /Leeway setting/.test(o.stderr));
o = cli(['upstream', 'add', 'nomap', '--command', 'x'], { ...ENV, LEEWAY_UPSTREAMS_FILE: U2 });
check('upstream add requires a mapping', o.status !== 0 && /mapping is required/.test(o.stderr));
o = cli(['upstream', 'remove', 'trading'], { ...ENV, LEEWAY_UPSTREAMS_FILE: U2 });
check('upstream remove', o.status === 0 && JSON.parse(fs.readFileSync(U2, 'utf8')).upstreams.length === 0);
o = cli(['doctor']);
check('doctor reports the upstream: mapping, reachable, unmapped tools', /mcp spend firewall.*upstream wallet \(stdio .*\) · mapping: 4 spend, 1 read, 1 deny · up, 8 tool\(s\)/.test(o.stdout) && /2 tool\(s\) not in the mapping.*mystery_tool, peek/.test(o.stdout), o.stdout.split('\n').filter((l) => /mcp spend/.test(l)).join('\n'));

/* ---------------- unsigned entries without an owner key ---------------- */
const noOptOut = { ...ENV }; delete noOptOut.LEEWAY_UNKEYED_OWNER;
o = cli(['gateway'], noOptOut);
check('without an owner key and without the opt-out the gateway refuses the unsigned mapping', o.status !== 0 && /upstream wallet refused: upstream entries need an owner key/.test(o.stderr) && /no usable upstream/.test(o.stderr), o.stderr.slice(-400));
o = cli(['doctor'], noOptOut);
check('doctor names the refused upstream', /upstream wallet refused/.test(o.stdout));
fs.writeFileSync(path.join(D, 'broken.json'), '{"version":1,"upstreams":[{"name":"x","command":"y","tools":{"t":{"class":"spend"}}}]}');
o = cli(['gateway'], { ...ENV, LEEWAY_UPSTREAMS_FILE: path.join(D, 'broken.json') });
check('an invalid upstreams file stops the gateway (no partial mapping)', o.status !== 0 && /refusing to start/.test(o.stderr) && /amount/.test(o.stderr));


/* ---------------- an owner-signed mapping ---------------- */
const KD = path.join(ROOT, 'keyed'); fs.mkdirSync(KD, { recursive: true });
const KENV = { ...ENV, LEEWAY_OWNER_KEY_FILE: path.join(KD, 'owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(KD, 'upstreams.json'), TEST_OWNER_PASS: `pass-${process.pid}-${Date.now()}` };
delete KENV.LEEWAY_UNKEYED_OWNER;
const mod = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const nodeEval = (code, env) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 60000 });
let k = nodeEval(`import { initOwnerKey } from '${mod('owner.js')}'; initOwnerKey(process.env.TEST_OWNER_PASS, process.env.LEEWAY_OWNER_KEY_FILE);`, KENV);
k = nodeEval(`import { unlockOwnerKey } from '${mod('owner.js')}'; import { addUpstream } from '${mod('upstreams.js')}'; addUpstream(JSON.parse(process.env.ENTRY), { signer: unlockOwnerKey(process.env.TEST_OWNER_PASS) });`, { ...KENV, ENTRY: JSON.stringify({ name: 'wallet', command: process.execPath, args: [FAKE], tools: mapping }) });
const signedDoc = JSON.parse(fs.readFileSync(KENV.LEEWAY_UPSTREAMS_FILE, 'utf8'));
check('with an owner key, upstream add signs the entry', k.status === 0 && signedDoc.upstreams[0]?.proof?.via === 'owner', k.stderr.slice(-300));
o = cli(['upstream', 'list'], KENV);
check('a signed entry is used (no opt-out needed)', o.status === 0 && /^wallet\s+stdio.*\ssigned$/m.test(o.stdout) && !/REFUSED/.test(o.stdout), o.stdout + o.stderr);
signedDoc.upstreams[0].tools.danger = { class: 'read' };
fs.writeFileSync(KENV.LEEWAY_UPSTREAMS_FILE, JSON.stringify(signedDoc, null, 2));
o = cli(['upstream', 'list'], KENV);
check('an entry edited after signing (deny turned into read) is refused', /wallet\s+REFUSED: no valid owner signature/.test(o.stdout), o.stdout + o.stderr);
o = cli(['gateway'], KENV);
check('… and the gateway does not start on it', o.status !== 0 && /no usable upstream/.test(o.stderr));
o = cli(['upstream', 'add', 'other', '--command', 'x', '--preset', 'example-wallet-mcp'], KENV);
check('with an owner key, upstream add needs the passphrase from a terminal (refused without one)', o.status !== 0 && /terminal|TTY/i.test(o.stderr), o.stderr.slice(-200));

/* ---------------- a Streamable HTTP upstream with a bearer token ---------------- */
// these gateways run without the chain stub (it blocks every fetch, loopback included); the gateway needs no network
// besides the upstream on 127.0.0.1, and no approval channel is configured
const HTTP_TOKEN = `tok-${process.pid}-${Date.now()}-abcdef`;
const httpCalls = [];
const hs = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${HTTP_TOKEN}`) { res.writeHead(401).end(); return; }
  let body = '';
  for await (const ch of req) body += ch;
  const srv = new McpServer({ name: 'example-http-mcp', version: '0.0.1' });
  srv.registerTool('quote', { description: 'a price', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: 'text', text: 'quote 1.00' }] }));
  srv.registerTool('pay', { description: 'pays', inputSchema: { amount: z.string(), to: z.string() } }, async (a) => { httpCalls.push(a); return { content: [{ type: 'text', text: 'paid' }] }; });
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { t.close(); srv.close(); });
  await srv.connect(t);
  await t.handleRequest(req, res, body ? JSON.parse(body) : undefined);
});
await new Promise((ok) => hs.listen(0, '127.0.0.1', ok));
const HU = path.join(D, 'http-upstreams.json');
fs.writeFileSync(HU, JSON.stringify({ version: 1, upstreams: [{ name: 'remote', url: `http://127.0.0.1:${hs.address().port}/mcp`, bearer_env: 'REMOTE_MCP_TOKEN', tools: { quote: { class: 'read' }, pay: { class: 'spend', amount: 'amount', asset: 'USDC', payee: 'to' } } }] }));
const HENV = { ...ENV, LEEWAY_UPSTREAMS_FILE: HU, REMOTE_MCP_TOKEN: HTTP_TOKEN, LEEWAY_DAILY_LIMIT_USD: '100' };
let hErr = '';
const ht = new StdioClientTransport({ command: process.execPath, args: [SERVER, 'gateway'], env: HENV, stderr: 'pipe' });
ht.stderr.on('data', (d) => { hErr += d; });
const hagent = new Client({ name: 'test-agent-http', version: '1.0.0' });
await hagent.connect(ht);
const hc = async (name, args) => { const res = await hagent.callTool({ name, arguments: args }); return res.content?.[0]?.text ?? ''; };
check('HTTP upstream with a bearer token: a read passes through', await hc('remote__quote', {}) === 'quote 1.00');
const nL = ledger().length;
check('HTTP upstream: a spend within the limits is forwarded and recorded', await hc('remote__pay', { amount: '2', to: '0xaaaa000000000000000000000000000000000001' }) === 'paid' && httpCalls.length === 1 && ledger().length === nL + 1 && ledger().at(-1).upstream === 'remote', JSON.stringify(ledger().at(-1)));
await hagent.close();
check('the bearer token never appears in the gateway log', !hErr.includes(HTTP_TOKEN));
const hbad = new StdioClientTransport({ command: process.execPath, args: [SERVER, 'gateway'], env: { ...HENV, REMOTE_MCP_TOKEN: 'wrong-token-value' }, stderr: 'pipe' });
let bErr = ''; hbad.stderr.on('data', (d) => { bErr += d; });
const bagent = new Client({ name: 'test-agent-bad', version: '1.0.0' });
await bagent.connect(hbad);
const br = await bagent.callTool({ name: 'remote__pay', arguments: { amount: '2', to: '0xaaaa000000000000000000000000000000000001' } });
check('HTTP upstream refusing the token: the call fails as upstream_unavailable, nothing decided or recorded', br.isError && /upstream_unavailable/.test(br.content?.[0]?.text ?? '') && httpCalls.length === 1 && ledger().length === nL + 1, br.content?.[0]?.text?.slice(0, 200));
await bagent.close();
hs.close();
check('the wrong token never appears in the gateway log either', !bErr.includes('wrong-token-value'));

console.log(failed ? `\n${failed} check(s) failed` : '\nall MCP spend firewall checks passed');
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
process.exit(failed ? 1 : 0);
