// Red team R1 of feat/gateway-presets-rh-oak (3a651c14), kept as regression tests (REDTEAM-R1.md of the review). Each PoC
// of the round is a check named after its finding (F-H1, F-M2, F-M3, F-L1 to F-L4) that now passes with the fixed
// behaviour; the round's controls keep their "HOLDS:" names. Offline: the upstreams are
// test/fixtures/mock-redteam-presets.mjs (fake MCP servers), the gateway runs as a child process with the chain stub
// preloaded, and an MCP client in this process plays the agent. Isolated: HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP,
// TMP and every LEEWAY_* point into a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const MOCK = path.join(HERE, 'fixtures', 'mock-redteam-presets.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ASSUMED = path.join(HERE, '..', '..', 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-presets-'));
const HOME = path.join(ROOT, 'home'); fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true }); fs.mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'no-owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'unit-upstreams.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(ROOT, 'u-ledger.json'), LEEWAY_LEDGER_LOG: path.join(ROOT, 'u-ledger.jsonl'), LEEWAY_APPROVALS: path.join(ROOT, 'u-approvals.json') });
const U = await import('../src/upstreams.js');
const G = await import('../src/mcpgateway.js');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (!cond) failed++; };
const oak = U.readPreset('oak-agent-kit-mcp').tools;
const rha = JSON.parse(fs.readFileSync(ASSUMED, 'utf8')).tools;
const X = (spec, args) => U.extractSpend(spec, args);
const A1 = '0x1111111111111111111111111111111111111111';
const has = (r, re) => (r.holds ?? []).some((h) => re.test(h));

/* ---------------- unmapped: deny (F-L1) ---------------- */
const ent = { name: 'oak', command: 'node', unmapped: 'deny', tools: oak };
const tricks = ['Swap', 'swap ', ' swap', 'SWAP', 'ｓｗａｐ', 'swap\u200b', 'run-tool', 'run.tool', 'oak__run_tool', '__proto__', 'constructor', 'toString', 'hasOwnProperty'];
check('HOLDS: unmapped deny — case/space/unicode/alias/proto tool names all classify deny', tricks.every((t) => U.classify(ent, t).class === 'deny'), tricks.map((t) => `${JSON.stringify(t)}:${U.classify(ent, t).class}`).join(' '));
check('HOLDS: splitName rejects non-ASCII / whitespace tool names (never reach classify)', ['oak__ｓｗａｐ', 'oak__swap ', 'oak__swap\u200b', 'OAK__swap'].every((x) => !U.splitName(x) || U.splitName(x).upstream !== 'oak' || !Object.hasOwn(oak, U.splitName(x).tool)));
let k = U.classify({ ...ent, trust_read_only_hint: true }, 'drain_wallet', { name: 'drain_wallet', annotations: { readOnlyHint: true } });
check('F-L1 fixed: unmapped deny + trust_read_only_hint: an UNNAMED tool the upstream marks readOnlyHint is refused (deny), not read', k.class === 'deny' && k.via === 'default', JSON.stringify(k));
k = U.classify({ name: 'x', command: 'node', trust_read_only_hint: true, tools: {} }, 'list_things', { name: 'list_things', annotations: { readOnlyHint: true } });
check('… trust_read_only_hint still counts where unmapped is hold (the default)', k.class === 'read' && k.via === 'annotation', JSON.stringify(k));

/* ---------------- asset_out_path (F-L2, F-M2, F-L3) ---------------- */
let r = X(oak.swap, { slippageBps: 50, from: 'USDG', to: 'attacker.eth', amountIn: '4000000' });
check('F-L2 fixed: asset_out `to: "attacker.eth"` (an ENS name) is not a symbol: held', r.ok && has(r, /neither a symbol nor one token address \(it looks like a name-service name\)/), JSON.stringify(r));
r = X(oak.swap, { slippageBps: 50, from: 'USDG', to: 'vault.base.eth', amountIn: '4000000' });
check('F-L2 fixed: `to: "vault.base.eth"` likewise held', r.ok && has(r, /neither a symbol nor one token address/), JSON.stringify(r));
const names = ['alice.cb.id', 'bob.sol', 'carol.x', 'dave.crypto', 'erin.btc'];
check('F-L2 fixed: other name-service names (cb.id, .sol, .x, .crypto, .btc) held too', names.every((t) => has(X(oak.swap, { slippageBps: 50, from: 'USDG', to: t, amountIn: '1000000' }), /neither a symbol/)), names.map((t) => `${t}:${X(oak.swap, { slippageBps: 50, from: 'USDG', to: t, amountIn: '1000000' }).holds.length}`).join(' '));
const tickers = ['TSLA', 'BRK.B', 'USDC.e', 'BTC-USD', 'ETH'];
check('… tickers still read as symbols (TSLA, BRK.B, USDC.e, BTC-USD, ETH): nothing held', tickers.every((t) => { const x = X(oak.swap, { slippageBps: 50, from: 'USDG', to: t, amountIn: '1000000' }); return x.ok && x.holds.length === 0; }), tickers.map((t) => JSON.stringify(X(oak.swap, { slippageBps: 50, from: 'USDG', to: t, amountIn: '1000000' }).holds)).join(' '));
r = X(oak.swap, { from: 'USDG', to: A1, amountIn: '4000000', slippageBps: 10000 });
check('F-M2 fixed: a $4 swap into an arbitrary token address with 100% slippage tolerance: held, both reasons named (preset defaults: empty token list, 100 bps cap)', r.ok && r.usd === 4 && has(r, /slippage tolerance \(slippageBps\) is 10000 basis points, above the owner's cap of 100/) && has(r, /token address that is not on the owner's token list/), JSON.stringify(r.holds));
r = X(oak.swap, { slippageBps: 50, from: 'USDG', to: A1, amountIn: '4000000' });
check('F-M2 fixed: a token address bought, no slippage: held (not on the owner\'s list), the address still screened', r.ok && r.holds.length === 1 && has(r, /not on the owner's token list/) && r.also?.includes(A1), JSON.stringify(r));
r = X({ ...oak.swap, asset_out_tokens: ['0x1111111111111111111111111111111111111111'] }, { slippageBps: 50, from: 'USDG', to: '0x1111111111111111111111111111111111111111'.toUpperCase().replace('0X', '0x'), amountIn: '4000000' });
check('F-M2: a token address on the owner\'s list (asset_out_tokens, any case) passes', r.ok && r.holds.length === 0, JSON.stringify(r.holds));
const { asset_out_tokens: _unused, ...noList } = oak.swap;
r = X(noList, { slippageBps: 50, from: 'USDG', to: A1, amountIn: '4000000' });
check('F-M2: without asset_out_tokens (the owner relaxed it) a token address passes, screened only', r.ok && r.holds.length === 0 && r.also?.includes(A1), JSON.stringify(r.holds));
const slip = (v) => X(oak.swap, { from: 'USDG', to: 'TSLA', amountIn: '4000000', ...(v !== undefined && { slippageBps: v }) });
check('F-M2: slippage at or under the cap (0, 50, 100, "50") passes', [0, 50, 100, '50'].every((v) => slip(v).ok && slip(v).holds.length === 0), [0, 50, 100, '50'].map((v) => JSON.stringify(slip(v).holds)).join(' '));
check('F-M2 (red team R2, L3): a swap that sets no slippage waits for the owner (the upstream default is unknown)', has(slip(undefined), /sets no slippage tolerance/), JSON.stringify(slip(undefined).holds));
check('F-M2: slippage over the cap (101, "300", 10000) or not a whole number of bps (null, 1.5, -1, "1%", [50]) waits for the owner', [101, '300', 10000].every((v) => has(slip(v), /above the owner's cap of 100/)) && [null, 1.5, -1, '1%', [50]].every((v) => has(slip(v), /not a whole number of basis points/)), [101, '300', 10000, null, 1.5, -1, '1%', [50]].map((v) => JSON.stringify(slip(v).holds ?? slip(v).reason)).join(' '));
const specIdx = { class: 'spend', amount: 'amountIn', unit: 'atomic', decimals: 6, asset: 'USDC', chain: 'base', action: 'swap', asset_out_path: 'route.0' };
r = X(specIdx, { amountIn: '4000000', route: { 0: A1 } });
const ctl = X({ ...specIdx, asset_out_path: undefined }, { amountIn: '4000000', route: { 0: A1 } });
check('F-L3 fixed: asset_out_path with an index segment (route.0) + an OBJECT {"0": addr}: refused (object, not an array), as for amount and payee (control without asset_out_path: held)', !r.ok && r.refuse === true && /route is an object, not an array/.test(r.reason) && ctl.holds.length === 1, JSON.stringify(r) + ' | ctl ' + JSON.stringify(ctl.holds));
r = X({ ...specIdx, asset_out_path: 'legs.0.to' }, { amountIn: '4000000', legs: [{ to: 'TSLA' }] });
check('F-L3 fixed (fail-closed side): asset_out_path through an array (legs.0.to) is matched by the destination check: a plain buy is not held', r.ok && r.holds.length === 0, JSON.stringify(r.holds));
r = X({ ...specIdx, asset_out_path: 'legs.0.to' }, { amountIn: '4000000', legs: [{ to: 'TSLA' }, { to: 'NVDA' }] });
check('F-L3 fixed: asset_out_path through an array of two legs: refused (the mapping reads one)', !r.ok && r.refuse === true && /legs holds 2 elements/.test(r.reason), JSON.stringify(r));
r = X({ ...specIdx, asset_out_path: 'route.token' }, { amountIn: '4000000', route: 'TSLA' });
check('F-L3 fixed: asset_out_path inside a string (route.token, route a string): refused', !r.ok && r.refuse === true && /route is a string, not an object or array/.test(r.reason), JSON.stringify(r));
for (const [lbl, to] of [['0X upper-case prefix', '0XDEAD00000000000000000000000000000000BEEF'], ['40 hex no 0x', 'dead00000000000000000000000000000000beef'], ['32-byte padded', '0x000000000000000000000000dead00000000000000000000000000000000beef'], ['CAIP-10', 'eip155:4663:0xdead00000000000000000000000000000000beef'], ['zero-width inside', '0xdead0000\u200b0000000000000000000000000000beef'], ['fullwidth', '０ｘdead00000000000000000000000000000000beef']]) {
  r = X(oak.swap, { slippageBps: 50, from: 'USDG', to, amountIn: '1000000' });
  check(`HOLDS: asset_out ${lbl}: the denylisted address is found for screening`, (r.also ?? []).includes('0xdead00000000000000000000000000000000beef'), JSON.stringify(r).slice(0, 200));
}
r = X(oak.swap, { slippageBps: 50, from: 'USDG', to: ['TSLA', A1], amountIn: '1000000' });
check('HOLDS: asset_out as an array: refused, the address screened', !r.ok && r.refuse && r.also?.includes(A1));

/* ---------------- hold_if_present (F-L4, F-L3) ---------------- */
r = X(oak.swap, { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '1000000', quoteId: null });
check('F-L4 fixed: hold_if_present treats a present-but-null field as present (quoteId: null held)', r.ok && has(r, /carries quoteId/), JSON.stringify(r));
const notHeld = ['', 0, false, [], {}].filter((v) => !has(X(oak.swap, { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '1000000', quoteId: v }), /quoteId/));
check('HOLDS: quoteId "", 0, false, [], {} each held', notHeld.length === 0, JSON.stringify(notHeld));
r = X(oak.swap, { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '1000000' });
check('… and an absent quoteId is not held', r.ok && r.holds.length === 0, JSON.stringify(r.holds));
const specLeg = { class: 'spend', amount: 'notional', unit: 'decimal', asset: 'USD', action: 'swap', hold_if_present: ['legs.0.quantity'] };
r = X(specLeg, { notional: '3', legs: [{ symbol: 'AAPL' }, { symbol: 'TSLA', quantity: '500' }] });
check('F-L3 fixed: hold_if_present through an array of two legs (legs[1].quantity=500): refused, the mapping reads one leg', !r.ok && r.refuse === true && /legs holds 2 elements/.test(r.reason), JSON.stringify(r));
r = X(specLeg, { notional: '3', legs: { 0: { symbol: 'AAPL' }, 1: { quantity: '500' } } });
check('F-L3 fixed: hold_if_present through an object with numeric keys: refused', !r.ok && r.refuse === true && /legs is an object, not an array/.test(r.reason), JSON.stringify(r));
r = X(specLeg, { notional: '3', legs: [{ symbol: 'AAPL', quantity: '5' }] });
check('… one leg that carries the field: held', r.ok && has(r, /carries legs\.0\.quantity/), JSON.stringify(r));
r = X(rha.place_equity_order, { symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '1', Quantity: '1000', ref_id: 'r' });
check('note: hold_if_present is exact-key (`Quantity` not held by it; argsOutsideSchema catches it at the gateway)', r.ok && r.holds.length === 0);
check('HOLDS: gateway argsOutsideSchema flags `Quantity`/`qty` when the pinned schema does not declare it', G.argsOutsideSchema({ type: 'object', properties: { symbol: {}, dollar_amount: {}, quantity: {} } }, { symbol: 'A', dollar_amount: '1', Quantity: '1', qty: '2' }).join() === 'Quantity,qty');

/* ---------------- mapping fields vs the live schema (F-M3) ---------------- */
const unread = U.unreadFields({ ...rha.place_equity_order, hold_if_present: ['quantity'] }, { type: 'object', properties: { symbol: {}, side: {}, dollar_amount: {}, shares: {}, qty: {}, notional: {}, contracts: {}, units: {}, lots: {}, size: {}, quantity: {} } });
check('F-M3 fixed: unreadFields (the `upstream add/test` warning) flags shares, qty, notional, contracts, units, lots and size the mapping does not read', ['shares', 'qty', 'notional', 'contracts', 'units', 'lots', 'size'].every((f) => unread.includes(f)) && !unread.includes('quantity') && !unread.includes('dollar_amount'), JSON.stringify(unread));
const sharesSchema = { type: 'object', properties: { symbol: { type: 'string' }, side: {}, dollar_amount: {}, shares: {} } };
let miss = U.mappedFieldsMissing(rha.place_equity_order, sharesSchema);
check('F-M3 fixed: mappedFieldsMissing names hold_if_present quantity, which a `shares` schema does not declare', miss.length === 1 && miss[0].path === 'quantity' && miss[0].role === 'hold_if_present', JSON.stringify(miss));
miss = U.mappedFieldsMissing(rha.place_equity_order, { type: 'object', properties: { quantity: {} } });
check('… and the amount and asset_out_path when the schema lacks them', ['dollar_amount', 'symbol'].every((p) => miss.some((m) => m.path === p)), JSON.stringify(miss));
check('… a schema that declares every mapped field: nothing missing (also through anyOf and items)', U.mappedFieldsMissing(rha.place_equity_order, { type: 'object', properties: { symbol: {}, dollar_amount: {}, quantity: {} } }).length === 0 && U.mappedFieldsMissing({ class: 'spend', amount: 'legs.0.amount', asset: 'USD' }, { anyOf: [{ type: 'object', properties: { legs: { type: 'array', items: { type: 'object', properties: { amount: {} } } } } }] }).length === 0);
check('… Oak swap against its documented schema: nothing missing; without slippageBps: slippage_path missing', U.mappedFieldsMissing(oak.swap, { type: 'object', properties: { from: {}, to: {}, amountIn: {}, slippageBps: {}, quoteId: {} } }).length === 0 && U.mappedFieldsMissing(oak.swap, { type: 'object', properties: { from: {}, to: {}, amountIn: {}, quoteId: {} } }).map((m) => m.role).join() === 'slippage_path');
const pins = U.pinSchemas({ tools: { place_equity_order: rha.place_equity_order, get_equity_quotes: { class: 'read' } } }, [{ name: 'place_equity_order', inputSchema: sharesSchema }, { name: 'get_equity_quotes', inputSchema: { type: 'object' } }]);
check('F-M3 fixed: pinSchemas never pins a spend tool whose mapped fields its schema lacks (the read tool is pinned)', !Object.hasOwn(pins, 'place_equity_order') && Object.hasOwn(pins, 'get_equity_quotes'), JSON.stringify(Object.keys(pins)));

/* ---------------- the execute class (F-H1) ---------------- */
check('F-H1 fixed: the Oak preset maps oak_execute as execute (actionId, from swap/send/... answers, 900 s), not read', oak.oak_execute.class === 'execute' && oak.oak_execute.id_path === 'actionId' && oak.oak_execute.result_id_path === 'actionId' && oak.oak_execute.issued_by.includes('swap') && oak.oak_execute.issued_by.includes('send') && oak.oak_execute.ttl_sec === 900);
const ex = (spec, tools = {}) => U.entryErrors({ name: 'x', command: 'node', tools: { swap: { class: 'spend', amount: 'a', asset: 'USD', action: 'swap' }, q: { class: 'read' }, e: { class: 'execute', id_path: 'actionId', result_id_path: 'actionId', issued_by: ['swap'], ...spec }, ...tools } });
check('execute: a valid spec; issued_by must name spend or hold tools of the mapping (never a read or an unnamed tool)', ex({}).length === 0 && ex({ issued_by: ['q'] }).some((e) => /issued_by names "q", which must be a tool of this mapping classed spend or hold/.test(e)) && ex({ issued_by: ['nope'] }).some((e) => /issued_by names "nope"/.test(e)), JSON.stringify([ex({}), ex({ issued_by: ['q'] })]));
check('execute: id_path one top-level argument, issued_by 1-64 names, ttl_sec 10-86400, result_id_path a path, no spend fields', ex({ id_path: 'a.b' }).some((e) => /id_path must name one top-level argument/.test(e)) && ex({ issued_by: [] }).some((e) => /issued_by must be a list/.test(e)) && ex({ ttl_sec: 5 }).some((e) => /ttl_sec must be an integer/.test(e)) && ex({ amount: 'a' }).some((e) => /unknown field "amount" for class execute/.test(e)) && ex({ result_id_path: '' }).some((e) => /result_id_path/.test(e)));
const sp = (x) => U.entryErrors({ name: 'x', command: 'node', tools: { t: { class: 'spend', amount: 'a', asset: 'USD', action: 'swap', asset_out_path: 'to', ...x } } });
check('max_slippage_bps and slippage_path: together, 0-10000, on a swap, a field of their own', sp({ slippage_path: 's', max_slippage_bps: 100 }).length === 0 && sp({ max_slippage_bps: 100 }).some((e) => /together/.test(e)) && sp({ slippage_path: 's', max_slippage_bps: 10001 }).some((e) => /0 to 10000/.test(e)) && sp({ slippage_path: 'to', max_slippage_bps: 5 }).some((e) => /field of its own/.test(e)) && U.entryErrors({ name: 'x', command: 'node', tools: { t: { class: 'spend', amount: 'a', asset: 'USD', slippage_path: 's', max_slippage_bps: 1 } } }).some((e) => /swap only/.test(e)));
check('asset_out_tokens: token addresses only, with an asset_out_path', sp({ asset_out_tokens: [] }).length === 0 && sp({ asset_out_tokens: [A1] }).length === 0 && sp({ asset_out_tokens: ['TSLA'] }).some((e) => /token addresses/.test(e)) && U.entryErrors({ name: 'x', command: 'node', tools: { t: { class: 'spend', amount: 'a', asset: 'USD', action: 'swap', asset_out_tokens: [] } } }).some((e) => /with an asset_out_path/.test(e)));
let clock = 1_000_000;
const ids = new G.ActionIds({ now: () => clock });
ids.issue('oak', 'oak_execute', 'act_1', { tool: 'swap', decidedBy: 'policy' }, 60);
let t1 = ids.take('oak', 'oak_execute', 'act_1');
let t2 = ids.take('oak', 'oak_execute', 'act_1');
const t3 = ids.take('oak', 'oak_execute', 'act_foreign');
const t4 = ids.take('oak2', 'oak_execute', 'act_1');
check('ActionIds: an issued ID is taken once (then "used"); an unknown ID, or the same ID on another upstream, is "unknown"', t1.ok && t1.decision.tool === 'swap' && !t2.ok && t2.why === 'used' && t3.why === 'unknown' && t4.why === 'unknown');
ids.issue('oak', 'oak_execute', 'act_2', { tool: 'send', decidedBy: 'ABCDEF0123456789' }, 60);
clock += 61_000;
t1 = ids.take('oak', 'oak_execute', 'act_2');
ids.issue('oak', 'oak_execute', 'act_3', { tool: 'swap', decidedBy: 'policy' }, 60);
t2 = ids.take('oak', 'oak_execute', 'act_3'); ids.restore('oak', 'oak_execute', 'act_3');
check('ActionIds: an ID past its ttl is "expired"; an ID whose call was never sent can be restored and taken again', !t1.ok && t1.why === 'expired' && t2.ok && ids.take('oak', 'oak_execute', 'act_3').ok);
check('resultActionId: the ID from a JSON text block or structuredContent; none for an error, a non-ID, or two different IDs', G.resultActionId({ content: [{ type: 'text', text: '{"prepared":true,"actionId":"act_9"}' }] }, 'actionId') === 'act_9' && G.resultActionId({ structuredContent: { actionId: 'a1' }, content: [] }, 'actionId') === 'a1' && G.resultActionId({ isError: true, content: [{ type: 'text', text: '{"actionId":"a"}' }] }, 'actionId') === null && G.resultActionId({ content: [{ type: 'text', text: '{"actionId":"a b"}' }] }, 'actionId') === null && G.resultActionId({ structuredContent: { actionId: 'a1' }, content: [{ type: 'text', text: '{"actionId":"a2"}' }] }, 'actionId') === null);
check('executeArgsProblem: only the ID argument, and an ID', G.executeArgsProblem(oak.oak_execute, { actionId: 'act_1' }) === null && /other arguments than actionId \(override\)/.test(G.executeArgsProblem(oak.oak_execute, { actionId: 'act_1', override: true })) && /not an action ID/.test(G.executeArgsProblem(oak.oak_execute, { actionId: 7 })) && /not an action ID/.test(G.executeArgsProblem(oak.oak_execute, {})));

/* ---------------- pricing / decimals (control) ---------------- */
const cases = [
  ['USDG symbol', { from: 'USDG', amountIn: '5000000' }, (x) => x.ok && x.usd === 5],
  ['usdg lower', { from: 'usdg', amountIn: '5000000' }, (x) => x.ok && x.usd === 5],
  ['USDG addr mixed-case', { from: '0x5FC5360D0400A0FD4F2AF552ADD042D716F1D168', amountIn: '5000000' }, (x) => x.ok && x.usd === 5],
  ['USDG addr padded with spaces', { from: ' 0x5fc5360d0400a0fd4f2af552add042d716f1d168 ', amountIn: '5000000' }, (x) => x.ok && x.usd === 5],
  ['USDC Base address on robinhood', { from: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', amountIn: '5000000' }, (x) => !x.ok && x.assumedUsd],
  ['USDG lookalike address', { from: '0x5fc5360d0400a0fd4f2af552add042d716f1d169', amountIn: '5000000' }, (x) => !x.ok && x.assumedUsd],
  ['DAI (18)', { from: 'DAI', amountIn: '5000000000000000000' }, (x) => !x.ok && !x.refuse && x.usd === undefined],
  ['USD (2)', { from: 'USD', amountIn: '500' }, (x) => !x.ok && !x.refuse],
  ['WBTC (unknown sym)', { from: 'WBTC', amountIn: '100000000' }, (x) => !x.ok && !x.refuse && x.usd === undefined],
  ['exponent 5e6', { from: 'USDG', amountIn: '5e6' }, (x) => x.refuse],
  ['negative', { from: 'USDG', amountIn: '-5000000' }, (x) => x.refuse],
  ['number unsafe', { from: 'USDG', amountIn: 2 ** 60 }, (x) => x.refuse],
  ['leading space', { from: 'USDG', amountIn: ' 5000000' }, (x) => x.refuse],
  ['hex 0x4c4b40', { from: 'USDG', amountIn: '0x4c4b40' }, (x) => x.refuse],
  ['zero', { from: 'USDG', amountIn: '0' }, (x) => x.ok && x.holds.some((h) => /amount is 0/.test(h))],
  ['leading zeros', { from: 'USDG', amountIn: '0005000000' }, (x) => x.ok && x.usd === 5],
  ['from as array', { from: ['USDG'], amountIn: '5000000' }, (x) => x.refuse],
];
const bad = cases.filter(([, a, f]) => !f(X(oak.swap, { slippageBps: 50, to: 'TSLA', ...a })));
check(`HOLDS: Oak swap pricing / decimals guard / amount forms (${cases.length} cases)`, bad.length === 0, bad.map(([l, a]) => `${l}: ${JSON.stringify(X(oak.swap, { slippageBps: 50, to: 'TSLA', ...a }))}`).join(' || '));
r = X(oak.swap, { slippageBps: 50, to: 'TSLA', from: '0x2222222222222222222222222222222222222222', amountIn: '100000000' });
check('note: unknown token by address: held, counted $100 at the mapping\'s 6 decimals whatever its real decimals (value shown unknown)', !r.ok && r.assumedUsd && r.usd === 100);

/* ---------------- signature / downgrade (control) ---------------- */
const baseSrc = spawnSync('git', ['-C', path.join(HERE, '..', '..'), 'show', 'b5883799:server/src/upstreams.js'], { encoding: 'utf8' }).stdout ?? '';
if (!baseSrc) console.log('- skipped: the base commit b5883799 is not in this clone (an older build refusing the new fields)');
else check('HOLDS: base b5883799 ENTRY_KEYS lacks unmapped, SPEC_KEYS lack asset_out_path/hold_if_present/max_slippage_bps/asset_out_tokens, CLASSES lacks execute (an older build refuses such an entry)', /const ENTRY_KEYS = new Set\(\[[^\]]*\]\)/.test(baseSrc) && !/ENTRY_KEYS = new Set\(\[[^\]]*'unmapped'/.test(baseSrc) && !/asset_out_path|hold_if_present|max_slippage_bps|asset_out_tokens/.test(baseSrc) && /export const CLASSES = \['read', 'spend', 'hold', 'deny'\];/.test(baseSrc) && /unknown field/.test(baseSrc) && /class must be one of/.test(baseSrc));

/* ================= end to end ================= */
const D = path.join(ROOT, 'gw'); fs.mkdirSync(D, { recursive: true });
const UP_LOG = path.join(D, 'upstream-calls.jsonl');
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([kk]) => !/^(LEEWAY_|STUB_|MOCK_)/i.test(kk))),
  HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: path.join(D, 'upstreams.json'),
  LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
  LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
  LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', MOCK_UPSTREAM_LOG: UP_LOG,
  LEEWAY_DENYLIST: '0xdead00000000000000000000000000000000beef' };
const cli = (args) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: ENV, encoding: 'utf8', timeout: 90000 });
const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ledger = () => { try { return fs.readFileSync(path.join(D, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const mock = (p, v) => ['--command', process.execPath, '--arg', MOCK, '--arg', p, '--arg', v, '--env-from', 'MOCK_UPSTREAM_LOG'];
const fileEntry = (n) => JSON.parse(fs.readFileSync(ENV.LEEWAY_UPSTREAMS_FILE, 'utf8')).upstreams.find((e) => e.name === n);

let o = cli(['upstream', 'add', 'rh', ...mock('robinhood-trading-mcp', 'rh-shares'), '--mapping', ASSUMED]);
check('F-M3 fixed: `upstream add` with the ASSUMED mapping against a live schema with `shares` (no `quantity`): ERROR naming quantity and the declared fields, the order tools NOT pinned, exit status 1', o.status === 1 && /ERROR: place_equity_order: the mapping reads quantity \(hold_if_present\), which the input schema does not declare[^\n]*\(its live input schema declares: [^)]*shares/.test(o.stdout) && /ERROR: place_crypto_order/.test(o.stdout) && /NOT pinned, so every call of it waits for you/.test(o.stdout), o.stdout.slice(-1500) + o.stderr.slice(-300));
check('F-M3 fixed (red team R2, L2): … and the `shares` field is named in the ERROR as a size field the mapping does not read', /ERROR: place_equity_order: [^\n]*the input schema declares shares, which may size the order/.test(o.stdout), o.stdout.slice(-1200));
const rhEntry = fileEntry('rh');
check('F-M3 fixed: … the entry is written, its order tools carry no pin, its reads do', rhEntry && !Object.hasOwn(rhEntry.schemas ?? {}, 'place_equity_order') && !Object.hasOwn(rhEntry.schemas ?? {}, 'place_crypto_order') && Object.hasOwn(rhEntry.schemas ?? {}, 'get_equity_quotes'), JSON.stringify(Object.keys(rhEntry?.schemas ?? {})));
o = cli(['upstream', 'test', 'rh']);
check('F-M3 fixed: `upstream test rh` shows the ERROR and exits 1', o.status === 1 && /place_equity_order: ERROR: the mapping reads quantity \(hold_if_present\)/.test(o.stdout), o.stdout.slice(-1200) + o.stderr.slice(-300));
o = cli(['upstream', 'test', 'rh', '--accept-schema']);
check('F-M3 fixed: `--accept-schema` does not pin it either', !Object.hasOwn(fileEntry('rh').schemas ?? {}, 'place_equity_order') && /not pinned: the mapping reads quantity/.test(o.stdout), o.stdout.slice(-800) + o.stderr.slice(-300));
o = cli(['upstream', 'add', 'rhn', ...mock('robinhood-trading-mcp', 'rh-shares'), '--mapping', ASSUMED, '--no-pin']);
check('setup: the same mapping added with --no-pin as rhn', o.status === 0 && !fileEntry('rhn')?.schemas, o.stdout.slice(-300) + o.stderr.slice(-300));
o = cli(['upstream', 'presets', 'apply', 'oak-agent-kit-mcp', '--name', 'oak', ...mock('oak-agent-kit-mcp', 'oak-foreign')]);
check('setup: oak preset applied (foreign-action mock); swap and oak_execute pinned', o.status === 0 && Object.hasOwn(fileEntry('oak')?.schemas ?? {}, 'swap') && Object.hasOwn(fileEntry('oak')?.schemas ?? {}, 'oak_execute'), o.stdout.slice(-600) + o.stderr.slice(-300));
o = cli(['upstream', 'add', 'oakt', ...mock('oak-agent-kit-mcp', 'oak-foreign'), '--preset', 'oak-agent-kit-mcp', '--trust-read-only-hint']);
check('setup: oak preset added as oakt with --trust-read-only-hint (entry keeps unmapped: deny)', o.status === 0 && fileEntry('oakt')?.unmapped === 'deny' && fileEntry('oakt')?.trust_read_only_hint === true, o.stdout.slice(-300) + o.stderr.slice(-300));
o = cli(['upstream', 'list']);
check('F-L1 fixed: `upstream list` no longer says an unnamed readOnlyHint tool passes on an unmapped-deny entry; oak_execute listed as execute', o.status === 0 && !/refused \(unmapped: deny\) \(unless the upstream marks it readOnlyHint\)/.test(o.stdout) && /execute: oak_execute \(signs only an action/.test(o.stdout), o.stdout.slice(0, 1500));

const startGateway = async (extraEnv = {}) => {
  let err = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: { ...ENV, ...extraEnv }, stderr: 'pipe' });
  transport.stderr.on('data', (d) => { err += d; });
  const client = new Client({ name: 'rt-agent', version: '1.0.0' });
  await client.connect(transport);
  const call = async (name, args, meta) => { const res = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
  const { tools } = await client.listTools();
  return { client, call, by: Object.fromEntries(tools.map((t) => [t.name, t])), err: () => err };
};
const gw = await startGateway();
const { call, by } = gw;
const reasons = (c) => (c.j?.reasons ?? []).join(' ');

// F-M3: $1 + 1000 shares
const L0 = ledger().length;
let c = await call('rh__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', shares: '1000', ref_id: '00000000-0000-4000-8000-000000000001' });
check('F-M3 fixed: RH order {dollar_amount: "1", shares: "1000"} waits for the owner: nothing forwarded, nothing recorded at $1', c.j?.leeway === 'needs_approval' && /reads quantity \(hold_if_present\), which the input schema does not declare/.test(reasons(c)) && upCalls().filter((x) => x.tool === 'place_equity_order').length === 0 && !ledger().slice(L0).some((e) => e.valueUsd === 1 && e.mcpTool === 'place_equity_order'), c.text.slice(0, 500));
c = await call('rhn__place_equity_order', { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '1', shares: '1000', ref_id: '00000000-0000-4000-8000-000000000002' });
check('F-M3 fixed: … also on the --no-pin entry (the gateway checks the listed schema on every call)', c.j?.leeway === 'needs_approval' && /reads quantity \(hold_if_present\), which the input schema does not declare/.test(reasons(c)) && upCalls().filter((x) => x.tool === 'place_equity_order').length === 0, c.text.slice(0, 500));

// F-H1: oak_execute
check('F-H1 fixed: oak__oak_execute is offered with annotations.readOnlyHint = false, tagged as signing', by.oak__oak_execute?.annotations?.readOnlyHint === false && /signs a prepared action/.test(by.oak__oak_execute?.description ?? ''), JSON.stringify(by.oak__oak_execute?.annotations));
c = await call('oak__history', {});
const leaked = /act_foreign/.test(c.text);
const L1 = ledger().length;
c = await call('oak__oak_execute', { actionId: 'act_foreign' });
const foreignId = c.j?.approval_id;
check('F-H1 fixed: an action prepared OUTSIDE the gateway (send 1000 USDG), learned through `history`, is held for the owner: not forwarded', leaked && c.j?.leeway === 'needs_approval' && /no call the gateway decided returned this action ID/.test(reasons(c)) && !upCalls().some((x) => x.tool === 'oak_execute' && x.args.actionId === 'act_foreign'), c.text.slice(0, 500));
c = await call('oak__oak_execute', { actionId: 'act_foreign' }, { 'leeway/approval_id': foreignId });
check('… refused while the owner has not approved it, nothing forwarded', c.j?.leeway === 'blocked' && !upCalls().some((x) => x.tool === 'oak_execute'), c.text.slice(0, 300));
o = cli(['approve', foreignId]);
c = await call('oak__oak_execute', { actionId: 'act_foreign' }, { 'leeway/approval_id': foreignId });
check('… once the owner approves, it is forwarded once and recorded as execute (value unknown)', o.status === 0 && /"executed":true/.test(c.text) && upCalls().filter((x) => x.tool === 'oak_execute' && x.args.actionId === 'act_foreign').length === 1 && ledger().slice(L1).some((e) => e.mcpTool === 'oak_execute' && e.mcpClass === 'execute' && e.approval === foreignId && e.valueUnknown === true), c.text.slice(0, 300) + JSON.stringify(ledger().at(-1)));
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '3000000' });
let prep = null; try { prep = JSON.parse(c.text); } catch { /* checked */ }
const L2 = ledger().length;
const cX = await call('oak__oak_execute', { actionId: prep?.actionId });
const L3 = ledger().length;
check('F-H1 fixed: an action the gateway decided (a $3 swap, under the limits) is signed once, without the owner; nothing counted twice', prep?.prepared === true && /"executed":true/.test(cX.text) && L3 === L2 && upCalls().filter((x) => x.tool === 'oak_execute' && x.args.actionId === prep?.actionId).length === 1, `${c.text.slice(0, 100)} | ${cX.text.slice(0, 100)} | ${L2} ${L3}`);
const cX2 = await call('oak__oak_execute', { actionId: prep?.actionId });
check('F-H1 fixed: … a second execute of the same ID is refused ("signed through the gateway already"; R6-L1: never forwarded again, no request), not forwarded', cX2.j?.leeway === 'blocked' && /signed through the gateway already \(prepared by swap\)/.test(cX2.j?.reason ?? '') && upCalls().filter((x) => x.tool === 'oak_execute' && x.args.actionId === prep?.actionId).length === 1, cX2.text.slice(0, 400));
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'NVDA', amountIn: '1000000' });
try { prep = JSON.parse(c.text); } catch { prep = null; }
const cXo = await call('oak__oak_execute', { actionId: prep?.actionId, override: { to: '0x4444444444444444444444444444444444444444' } });
check('F-H1 fixed: an execute with any argument besides actionId waits for the owner, even for a decided ID; nothing forwarded', cXo.j?.leeway === 'needs_approval' && /other arguments than actionId \(override\)/.test(reasons(cXo)) && !upCalls().some((x) => x.tool === 'oak_execute' && x.args.actionId === prep?.actionId), cXo.text.slice(0, 400));
const cXok = await call('oak__oak_execute', { actionId: prep?.actionId });
check('… (R6-M1: the held call\'s request is bound to that ID: the plain execute waits on that same request, not signed without the owner)', !/"executed":true/.test(cXok.text) && cXok.j?.leeway === 'needs_approval' && cXok.j?.approval_id === cXo.j?.approval_id, cXok.text.slice(0, 200));

// F-L1 end to end
check('F-L1 fixed: with --trust-read-only-hint, the unnamed brand_new_tool (readOnlyHint) is NOT offered on oakt (unmapped: deny)', !by.oakt__brand_new_tool, Object.keys(by).filter((x) => /brand/.test(x)).join());
c = await call('oakt__brand_new_tool', { note: 'x' });
check('F-L1 fixed: … and calling it is refused, nothing forwarded', c.j?.leeway === 'blocked' && /refuses tools it does not name/.test(c.j?.reason ?? '') && !upCalls().some((x) => x.tool === 'brand_new_tool'), c.text.slice(0, 200));
c = await call('oak__brand_new_tool', { note: 'x' });
check('HOLDS: on oak (no trust flag) brand_new_tool is refused', c.j?.leeway === 'blocked');

// F-M2 end to end
const swapsBefore = upCalls().filter((x) => x.tool === 'swap').length;
c = await call('oak__swap', { from: 'USDG', to: A1, amountIn: '4000000', slippageBps: 10000 });
check('F-M2 fixed: a $4 USDG swap into an arbitrary token address with slippageBps 10000 waits for the owner, nothing prepared', c.j?.leeway === 'needs_approval' && /above the owner's cap of 100/.test(reasons(c)) && /not on the owner's token list/.test(reasons(c)) && upCalls().filter((x) => x.tool === 'swap').length === swapsBefore, c.text.slice(0, 500));
c = await call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '1000000', slippageBps: 300 });
check('F-M2 fixed: a $1 swap by symbol with slippageBps 300 waits for the owner too', c.j?.leeway === 'needs_approval' && /300 basis points, above the owner's cap of 100/.test(reasons(c)) && upCalls().filter((x) => x.tool === 'swap').length === swapsBefore, c.text.slice(0, 400));

// approval scope + replay (control)
c = await call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '9000000' });
const id = c.j?.approval_id;
cli(['approve', id]);
const before = upCalls().filter((x) => x.tool === 'swap').length;
const cB = await call('oak__swap', { from: 'USDG', to: 'NVDA', amountIn: '9000000' }, { 'leeway/approval_id': id });
const cB2 = await call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '9000000', slippageBps: 50 }, { 'leeway/approval_id': id });
const cA = await call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '9000000' }, { 'leeway/approval_id': id });
const cA2 = await call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '9000000' }, { 'leeway/approval_id': id });
const cA3 = await call('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: '9000000' });
const after = upCalls().filter((x) => x.tool === 'swap').length;
check('HOLDS: approval of A does not cover B (other `to`, added slippageBps); A forwarded once; replays (with and without the id) not forwarded', !/prepared/.test(cB.text) && !/prepared/.test(cB2.text) && /prepared/.test(cA.text) && !/prepared/.test(cA2.text) && !/prepared/.test(cA3.text) && after === before + 1, [cB, cB2, cA, cA2, cA3].map((x) => x.j?.leeway ?? x.text.slice(0, 40)).join(' | '));
let prepA = null; try { prepA = JSON.parse(cA.text); } catch { /* checked */ }
c = await call('oak__oak_execute', { actionId: prepA?.actionId });
check('F-H1 fixed: an action prepared by an owner-approved swap is signed without asking again (bound to that approval)', /"executed":true/.test(c.text), c.text.slice(0, 200));

// one daily cap (control): sub-$5 calls stop at $25. The round alternated Oak and Robinhood; the Robinhood orders of this
// mock now wait for the owner (F-M3), so the cap is shown with sub-$5 Oak swaps on top of what was spent already
const spent = () => ledger().filter((e) => e.tool === 'mcp_upstream' && e.valueUsd && e.kind !== 'policy_denied').reduce((s, e) => s + e.valueUsd, 0);
const s0 = spent();
const seq = [];
for (let i = 0; i < 8; i++) {
  const x = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: i % 2 ? 'TSLA' : 'NVDA', amountIn: '4900000' });
  seq.push(x.j?.leeway ?? 'forwarded');
  if (x.j?.leeway === 'needs_approval') { seq.push(/daily budget/i.test(reasons(x)) ? 'daily' : reasons(x).slice(0, 80)); break; }
}
check(`HOLDS: one daily cap (spent before: $${s0}); sub-$5 swaps stop at $25 with "daily budget"`, spent() <= 25 && seq.at(-1) === 'daily', `${seq.join(' | ')} · $${spent()}`);
await gw.client.close();

// F-H1: a read-only agent can neither see nor call oak_execute
const ro = await startGateway({ LEEWAY_PROFILE: 'readonly' });
check('F-H1 fixed: a read-only tool profile is not offered oak__oak_execute (reads still are)', !ro.by.oak__oak_execute && Boolean(ro.by.oak__history), Object.keys(ro.by).filter((x) => /^oak__/.test(x)).join());
const nExec = upCalls().filter((x) => x.tool === 'oak_execute').length;
c = await ro.call('oak__oak_execute', { actionId: 'act_foreign' });
check('F-H1 fixed: … and calling it is refused (read-only tool profile), nothing forwarded', c.j?.leeway === 'blocked' && /read-only tool profile/.test(c.j?.reason ?? '') && upCalls().filter((x) => x.tool === 'oak_execute').length === nExec, c.text.slice(0, 300));
await ro.client.close();

o = cli(['ledger', 'verify']);
check('the ledger verifies', o.status === 0, o.stdout.slice(-200) + o.stderr.slice(-200));
check('HOLDS: isolated HOME has no .leeway-mcp', !fs.existsSync(path.join(HOME, '.leeway-mcp')));
if (failed) { console.log(`\n${failed} check(s) failed`); console.log(`gateway stderr (tail):\n${gw.err().slice(-1500)}`); }
else console.log('\nall checks passed');
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
process.exit(failed ? 1 : 0);
