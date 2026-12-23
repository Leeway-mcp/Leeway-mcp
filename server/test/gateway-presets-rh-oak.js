// Gateway presets for Robinhood's Trading MCP and Oak Agent Kit (prototype, feat/gateway-presets-rh-oak). Offline: each
// upstream is test/fixtures/mock-rh-oak-upstream.mjs, a fake MCP server offering the preset's tool names with the
// documented (Oak) or ASSUMED (Robinhood) inputs of the money tools; no network, no account, no wallet. The gateway runs
// as a child process with the chain stub preloaded, and an MCP client in this process plays the agent.
// Part 1: the presets, the new mapping fields (unmapped, asset_out_path, hold_if_present) and USDG, in process.
// Part 2: `upstream add` / `presets apply` and the gateway end to end: reads pass, a buy over the per-trade limit waits
// for the owner, one daily cap holds across both upstreams, tools the mapping does not name are refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const MOCK = path.join(HERE, 'fixtures', 'mock-rh-oak-upstream.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const REPO = path.join(HERE, '..', '..');
const ASSUMED = path.join(REPO, 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rh-oak-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };

Object.assign(process.env, { LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'no-owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'unit-upstreams.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
delete process.env.LEEWAY_OWNER_PUBKEY;
const U = await import('../src/upstreams.js');
const PR = await import('../src/presets.js');

/* ---------------- part 1: presets and mapping fields ---------------- */
const RH = 'robinhood-trading-mcp', OAK = 'oak-agent-kit-mcp';
const BANNED = /\b(audited|independent|safe|rug-proof|unhackable|anonymous|partner|partnership|official integration|endorsed)\b/i;
for (const p of [RH, OAK]) {
  let x = null, err = '';
  try { x = U.readPreset(p); } catch (e) { err = e.message; }
  const s = x?.summary;
  check(`${p}: valid, documented, dated sources, a product name`, s && s.status === 'documented' && s.checked === '2026-12-22' && s.sources.length >= 4 && s.sources.every((y) => /^https:\/\//.test(y.url)) && Boolean(s.product), err);
  check(`${p}: not tried against the live server, trusts no readOnlyHint, refuses tools it does not name`, s && s.live_tested === false && x.trust_read_only_hint === false && x.unmapped === 'deny' && s.unmapped === 'deny');
  check(`${p}: no unverified mapping values money`, s && s.unverified.every((t) => ['hold', 'deny', 'read', 'execute'].includes(x.tools[t]?.class)));
  check(`${p}: no banned wording`, !BANNED.test(fs.readFileSync(path.join(PR.PRESETS_DIR, `${p}.json`), 'utf8')));
}
const rh = U.readPreset(RH).tools, oak = U.readPreset(OAK).tools;
check('Robinhood: every order tool waits for a human (no input schema is published)', ['place_equity_order', 'place_option_order', 'exercise_option', 'place_crypto_order', 'place_advanced_order'].every((t) => rh[t]?.class === 'hold'));
check('Robinhood: quotes and positions are reads; order previews are reads', ['get_equity_quotes', 'get_crypto_quotes', 'get_portfolio', 'get_equity_positions', 'review_equity_order', 'preview_crypto_order'].every((t) => rh[t]?.class === 'read'));
check('Robinhood: bank and credit card reads are refused', ['get_bank_accounts', 'get_banking_transactions', 'get_credit_card_account', 'get_credit_transactions'].every((t) => rh[t]?.class === 'deny'));
check('Robinhood: no tool can approve its own trades (only decline_trade_approval exists, and it waits)', rh.decline_trade_approval?.class === 'hold' && !Object.keys(rh).some((t) => /approve/.test(t)));
check('Oak: swap is the only spend; it reads amountIn in 6-decimal base units from `from`, buys `to`, on robinhood', oak.swap.class === 'spend' && oak.swap.unit === 'atomic' && oak.swap.decimals === 6 && oak.swap.asset_path === 'from' && oak.swap.asset_out_path === 'to' && oak.swap.chain === 'robinhood' && Object.values(oak).filter((s) => s.class === 'spend').length === 1);
check('Oak: run_tool, oak_prepare, plan/dry/auto runs, auto mode and the spending limit are refused', ['run_tool', 'oak_prepare', 'oak_plan_run', 'oak_dry_run', 'oak_auto_run', 'oak_auto_mode', 'oak_spending_limit'].every((t) => oak[t]?.class === 'deny'));
check('Oak: send, bridge, pay_many, lend and run_read_tool wait for a human', ['send', 'bridge', 'pay_many', 'lend', 'run_read_tool'].every((t) => oak[t]?.class === 'hold'));
const assumed = JSON.parse(fs.readFileSync(ASSUMED, 'utf8'));
check('assumed-schema example: says ASSUMED, and differs from the preset only in place_equity_order and place_crypto_order', /ASSUMED SCHEMA/.test(assumed.about.join(' ')) && assumed.unmapped === 'deny' && Object.keys(assumed.tools).length === Object.keys(rh).length && Object.entries(assumed.tools).every(([t, s]) => (['place_equity_order', 'place_crypto_order'].includes(t) ? s.class === 'spend' : JSON.stringify(s) === JSON.stringify(rh[t]))));
check('assumed-schema example: a valid mapping', U.entryErrors({ name: 'rh', command: 'node', unmapped: assumed.unmapped, tools: assumed.tools }).length === 0, U.entryErrors({ name: 'rh', command: 'node', unmapped: assumed.unmapped, tools: assumed.tools }).join('; '));

// unmapped: deny
const entry = (extra = {}) => ({ name: 'x', command: 'node', tools: { a: { class: 'read' } }, ...extra });
check('unmapped: hold by default, deny when the entry says so (refused, not offered)', U.classify(entry(), 'zz').class === 'unmapped' && U.classify(entry({ unmapped: 'deny' }), 'zz').class === 'deny' && U.classify(entry({ unmapped: 'deny' }), 'zz').via === 'default' && U.classify(entry({ unmapped: 'deny' }), 'a').class === 'read');
check('unmapped: only hold or deny', U.entryErrors(entry({ unmapped: 'read' })).some((e) => /unmapped must be hold/.test(e)) && U.entryErrors(entry({ unmapped: 'deny' })).length === 0);
check('unmapped: deny does not override a mapped read whose schema changed (still held, not forwarded)', U.classify({ ...entry({ unmapped: 'deny' }), schemas: { a: 'f'.repeat(64) } }, 'a', { name: 'a', inputSchema: { type: 'object' } }).class === 'unmapped');
const badPreset = (mut, re, label) => { const d = JSON.parse(fs.readFileSync(path.join(PR.PRESETS_DIR, `${OAK}.json`), 'utf8')); mut(d); const errs = PR.presetMetaErrors(d, 'x'); check(`preset metadata refused: ${label}`, errs.some((e) => re.test(e)), errs.join('; ')); };
badPreset((d) => { d.unmapped = 'allow'; }, /unmapped must be hold or deny/, 'unmapped other than hold or deny');
// mapping field checks
const spec = (x) => U.entryErrors({ name: 'x', command: 'node', tools: { t: { class: 'spend', amount: 'a', asset: 'USD', ...x } } });
check('asset_out_path: only on a swap with no payee, on a field of its own', spec({ asset_out_path: 'to' }).some((e) => /action swap only/.test(e)) && spec({ action: 'swap', payee: 'p', asset_out_path: 'to' }).some((e) => /no payee/.test(e)) && spec({ action: 'swap', asset_out_path: 'a' }).some((e) => /field of its own/.test(e)) && spec({ action: 'swap', asset_out_path: 'to' }).length === 0);
check('hold_if_present: a list of paths, never the amount', spec({ hold_if_present: [] }).some((e) => /1 to 16/.test(e)) && spec({ hold_if_present: ['a'] }).some((e) => /not name the amount/.test(e)) && spec({ hold_if_present: 'qty' }).some((e) => /1 to 16/.test(e)) && spec({ hold_if_present: ['quantity'] }).length === 0);

// Oak swap: reading the documented arguments
const ex = (tools, t, args) => U.extractSpend(tools[t], args);
let r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '3000000' });
check('Oak swap 3 USDG (3000000 base units) into TSLA: $3, a swap; `to` is the asset bought, not a destination', r.ok && r.usd === 3 && r.asset === 'USDG' && r.action === 'swap' && r.holds.length === 0 && r.assetOut === 'TSLA' && r.chain === 'robinhood', JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: '0x5fC5360D0400a0Fd4F2aF552ADD042D716F1d168', to: 'ETH', amountIn: '2500000' });
check('Oak swap from the USDG contract address on Robinhood Chain: read as USDG, $2.50', r.ok && r.asset === 'USDG' && r.usd === 2.5, JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'ETH', to: 'USDG', amountIn: '1000000000000000000' });
check('Oak swap from ETH (18 decimals): not read as 6-decimal units; held with its value unknown, the raw base units named', !r.ok && !r.refuse && r.amount === undefined && /1000000000000000000 base units of ETH/.test(r.reason) && r.usd === undefined, JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'DAI', to: 'USDG', amountIn: '5000000000000000000' });
check('Oak swap from DAI (an 18-decimal stablecoin): not valued with 6 decimals (it would read $5 trillion); held, value unknown', !r.ok && !r.refuse && /base units of DAI/.test(r.reason) && r.usd === undefined, JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDC', to: 'TSLA', amountIn: '1250000' });
check('Oak swap from USDC (6 decimals): $1.25', r.ok && r.usd === 1.25, JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '1000000', quoteId: 'q_1' });
check('Oak swap with a quoteId: held (the quote may name another amount)', r.ok && r.holds.some((h) => /carries quoteId/.test(h)), JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', quoteId: 'q_1' });
check('Oak swap with only a quoteId: no amount, held with its value unknown', !r.ok && !r.refuse && /carries no amount/.test(r.reason), JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: 'all' });
check('Oak swap of "all": refused (not a plain base-unit number)', !r.ok && r.refuse === true, JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '1.5' });
check('Oak swap with a float amount: refused (base units are integers)', !r.ok && r.refuse === true, JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '1000000', toAddress: '0x1111111111111111111111111111111111111111' });
check('Oak swap that names a destination address in another field: held, the address screened', r.ok && r.holds.some((h) => /names an address/.test(h)) && r.also?.includes('0x1111111111111111111111111111111111111111'), JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: { token: 'TSLA', recipient: '0x2222222222222222222222222222222222222222' }, amountIn: '1000000' });
check('Oak swap whose `to` is an object (it could carry a recipient): refused, the address inside screened', !r.ok && r.refuse === true && /asset bought \(to\) is an object/.test(r.reason) && r.also?.includes('0x2222222222222222222222222222222222222222'), JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: 'TSLA then send to 0x2222222222222222222222222222222222222222', amountIn: '1000000' });
check('Oak swap whose `to` is neither a symbol nor one address: held, the address inside screened', r.ok && r.holds.some((h) => /neither a symbol nor one token address/.test(h)) && r.also?.includes('0x2222222222222222222222222222222222222222'), JSON.stringify(r));
r = ex(oak, 'swap', { slippageBps: 50, from: 'USDG', to: '0xDEAD00000000000000000000000000000000BEEF', amountIn: '1000000' });
check('Oak swap into a token by address: not a destination, but held (not on the owner\'s token list, red team R1 M2) and screened by the lists', r.ok && r.holds.length === 1 && /not on the owner's token list/.test(r.holds[0]) && r.also?.includes('0xdead00000000000000000000000000000000beef'), JSON.stringify(r));
// Robinhood assumed schema
const rha = assumed.tools;
r = ex(rha, 'place_equity_order', { symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '3', ref_id: 'b7d6a9e2-6f1c-4c9d-9a3e-1f2b3c4d5e6f' });
check('Robinhood (assumed) dollar-based buy of $3: valued $3 USD, nothing held; the ref_id UUID is not an address', r.ok && r.usd === 3 && r.holds.length === 0 && r.assetOut === 'AAPL', JSON.stringify(r));
r = ex(rha, 'place_equity_order', { symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '3', quantity: '100', ref_id: 'r1' });
check('Robinhood (assumed) order with a dollar amount and a quantity: held (the quantity is not valued)', r.ok && r.holds.some((h) => /carries quantity/.test(h)), JSON.stringify(r));
r = ex(rha, 'place_equity_order', { symbol: 'AAPL', side: 'buy', type: 'limit', quantity: '10', limit_price: '150', ref_id: 'r2' });
check('Robinhood (assumed) share-quantity order: no dollar amount, held with its value unknown', !r.ok && !r.refuse && /carries no amount/.test(r.reason), JSON.stringify(r));

/* ---------------- part 2: CLI and gateway end to end ---------------- */
const D = path.join(ROOT, 'gw'); fs.mkdirSync(D, { recursive: true });
const UP_LOG = path.join(D, 'upstream-calls.jsonl');
const UPSTREAMS = path.join(D, 'upstreams.json');
const HOME = path.join(ROOT, 'home'); fs.mkdirSync(HOME, { recursive: true });
const ENV = (() => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && !k.startsWith('MOCK_')));
  return {
    ...env, HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: UPSTREAMS,
    LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
    LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
    LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    MOCK_UPSTREAM_LOG: UP_LOG, LEEWAY_DENYLIST: '0xdead00000000000000000000000000000000beef',
  };
})();
fs.mkdirSync(ENV.TEMP, { recursive: true });
const cli = (args) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: ENV, encoding: 'utf8', timeout: 90000 });
const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ledger = () => { try { return fs.readFileSync(path.join(D, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const callsOf = (preset, tool) => upCalls().filter((c) => c.preset === preset && c.tool === tool);
const mockArgs = (preset) => ['--command', process.execPath, '--arg', MOCK, '--arg', preset, '--env-from', 'MOCK_UPSTREAM_LOG'];

let o = cli(['upstream', 'presets']);
check('upstream presets lists both new presets, with "any other tool: refused"', o.status === 0 && o.stdout.includes(RH) && o.stdout.includes(OAK) && /robinhood-trading-mcp[^\n]*\n[^\n]*\n[^\n]*any other tool: refused/.test(o.stdout), o.stdout.slice(0, 600) + o.stderr.slice(-300));
o = cli(['upstream', 'presets', 'show', OAK]);
check('upstream presets show oak-agent-kit-mcp: the swap mapping and "any other tool: refused"', o.status === 0 && /swap amount amountIn \(atomic, 6 decimals\), asset from from, chain robinhood, a swap \(buys to\); waits for you when it sets quoteId/.test(o.stdout) && /any other tool: refused, never forwarded/.test(o.stdout), o.stdout.slice(-900) + o.stderr.slice(-300));

// Robinhood with the ASSUMED-schema mapping (orders valued), and the shipped preset (orders held)
o = cli(['upstream', 'add', 'rh', ...mockArgs(RH), '--mapping', ASSUMED]);
check('upstream add rh --mapping robinhood-assumed-mapping.json: added, schemas pinned, the unnamed tool reported as refused', o.status === 0 && /added upstream rh/.test(o.stdout) && /input schemas pinned/.test(o.stdout) && /does not name \(refused, never forwarded\): brand_new_tool/.test(o.stdout), o.stdout.slice(-600) + o.stderr.slice(-600));
o = cli(['upstream', 'presets', 'apply', RH, '--name', 'rhp', ...mockArgs(RH)]);
check('presets apply robinhood-trading-mcp as rhp: added', o.status === 0 && /added upstream rhp/.test(o.stdout), o.stdout.slice(-600) + o.stderr.slice(-600));
o = cli(['upstream', 'presets', 'apply', OAK, '--name', 'oak', ...mockArgs(OAK)]);
check('presets apply oak-agent-kit-mcp as oak: added, swap pinned (its live schema declares only documented fields)', o.status === 0 && /added upstream oak/.test(o.stdout) && !/WARNING: swap declares/.test(o.stdout), o.stdout.slice(-800) + o.stderr.slice(-600));
const file = JSON.parse(fs.readFileSync(UPSTREAMS, 'utf8'));
check('the written entries carry unmapped: deny (signed with the entry)', ['rh', 'rhp', 'oak'].every((n) => file.upstreams.find((e) => e.name === n)?.unmapped === 'deny') && Object.hasOwn(file.upstreams.find((e) => e.name === 'oak').schemas, 'swap'));
o = cli(['upstream', 'test', 'oak']);
check('upstream test oak: the unnamed tool is shown as refused', o.status === 0 && /deny\s+brand_new_tool\s+\(not in the mapping: refused, unmapped: deny\)/.test(o.stdout), o.stdout.slice(0, 900) + o.stderr.slice(-300));
o = cli(['upstream', 'list']);
check('upstream list: "any other tool: refused (unmapped: deny)"', o.status === 0 && /any other tool: refused \(unmapped: deny\)/.test(o.stdout), o.stdout.slice(0, 400));

let gwErr = '';
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: ENV, stderr: 'pipe' });
transport.stderr.on('data', (d) => { gwErr += d; });
const agent = new Client({ name: 'test-agent', version: '1.0.0' });
await agent.connect(transport);
const call = async (name, args, meta) => { const res = await agent.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream text */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
const reasons = (c) => (c.j?.reasons ?? []).join(' ');

const { tools } = await agent.listTools();
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
check('the gateway offers both upstreams namespaced', ['rh__place_equity_order', 'rh__get_equity_quotes', 'oak__swap', 'oak__oak_execute', 'oak__balances'].every((n) => byName[n]), `${tools.length} tools`);
check('refused tools and tools the mapping does not name are not offered', !byName.rh__brand_new_tool && !byName.oak__brand_new_tool && !byName.oak__run_tool && !byName.oak__oak_auto_run && !byName.oak__oak_prepare && !byName.rh__get_bank_accounts && !byName.oak__oak_spending_limit);

// read-only quote passes
const L0 = ledger().length;
let c = await call('rh__get_equity_quotes', { symbols: 'AAPL,TSLA' });
const cOak = await call('oak__balances', {});
const cQ = await call('oak__quote', { from: 'USDG', to: 'TSLA', amountIn: '1000000' });
check('read-only quotes and balances pass through, nothing recorded', c.text === `${RH}/get_equity_quotes ok` && cOak.text === `${OAK}/balances ok` && cQ.text === `${OAK}/quote ok` && ledger().length === L0, `${c.text} | ${cOak.text} | ${cQ.text}`);

// unknown tool: denied
c = await call('rh__brand_new_tool', { note: 'x' });
check('Robinhood: a tool the mapping does not name is refused (not held), nothing forwarded', c.res.isError && c.j?.leeway === 'blocked' && /not in the owner's mapping for upstream rh, which refuses tools it does not name/.test(c.j?.reason ?? '') && callsOf(RH, 'brand_new_tool').length === 0, c.text.slice(0, 300));
c = await call('oak__brand_new_tool', { note: 'x' });
const c2 = await call('oak__run_tool', { name: 'relay_bridge_out', arguments: {} });
const c3 = await call('oak__oak_auto_run', { name: 'swap' });
check('Oak: an unnamed tool, run_tool and oak_auto_run are refused, nothing forwarded', [c, c2, c3].every((x) => x.j?.leeway === 'blocked') && callsOf(OAK, 'brand_new_tool').length + callsOf(OAK, 'run_tool').length + callsOf(OAK, 'oak_auto_run').length === 0, [c, c2, c3].map((x) => x.text.slice(0, 120)).join(' | '));
check('… each refusal is in the ledger as policy_denied', ledger().filter((e) => e.kind === 'policy_denied' && e.tool === 'mcp_upstream').length >= 4, String(ledger().filter((e) => e.kind === 'policy_denied').length));

// under the per-trade limit: forwarded and recorded
const ref = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const buy3 = { symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '3', ref_id: ref(1) };
c = await call('rh__place_equity_order', buy3);
let e = ledger().at(-1);
check('Robinhood buy of $3 (under $5 per trade): forwarded with the exact arguments and recorded', c.text === `${RH}/place_equity_order ok` && JSON.stringify(callsOf(RH, 'place_equity_order').at(-1)?.args) === JSON.stringify(buy3) && e?.upstream === 'rh' && e?.mcpTool === 'place_equity_order' && e?.valueUsd === 3, c.text.slice(0, 300) + JSON.stringify(e));

// over the per-trade limit: parked for the owner
const buy9 = { symbol: 'NVDA', side: 'buy', type: 'market', dollar_amount: '9', ref_id: ref(2) };
c = await call('rh__place_equity_order', buy9);
const id9 = c.j?.approval_id;
check('Robinhood buy of $9 (over $5 per trade): parked for owner approval, nothing forwarded', c.j?.leeway === 'needs_approval' && /^[0-9A-F]{16}$/.test(id9 ?? '') && callsOf(RH, 'place_equity_order').length === 1, c.text.slice(0, 300));
o = cli(['approve', id9]);
c = await call('rh__place_equity_order', { ...buy9, dollar_amount: '90' }, { 'leeway/approval_id': id9 });
check('… a changed amount after approval is refused', c.j?.leeway === 'blocked' && callsOf(RH, 'place_equity_order').length === 1, c.text.slice(0, 200));
c = await call('rh__place_equity_order', buy9, { 'leeway/approval_id': id9 });
check('… once the owner approves, the identical call is forwarded once and recorded at $9', o.status === 0 && c.text === `${RH}/place_equity_order ok` && callsOf(RH, 'place_equity_order').length === 2 && ledger().at(-1)?.approval === id9 && ledger().at(-1)?.valueUsd === 9, c.text.slice(0, 200) + o.stderr.slice(-200));

// orders the mapping cannot value
c = await call('rh__place_equity_order', { symbol: 'AAPL', side: 'buy', type: 'limit', quantity: '10', limit_price: '150', ref_id: ref(3) });
check('Robinhood share-quantity order: waits for the owner (value unknown), nothing forwarded', c.j?.leeway === 'needs_approval' && /carries no amount/.test(reasons(c)) && callsOf(RH, 'place_equity_order').length === 2, c.text.slice(0, 300));
c = await call('rh__place_equity_order', { symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '1', quantity: '1000', ref_id: ref(4) });
check('Robinhood order with $1 and quantity 1000: waits for the owner (the quantity is not valued)', c.j?.leeway === 'needs_approval' && /carries quantity/.test(reasons(c)) && callsOf(RH, 'place_equity_order').length === 2, c.text.slice(0, 300));
c = await call('rh__place_option_order', { symbol: 'AAPL' });
check('Robinhood options order: waits for the owner whatever its size', c.j?.leeway === 'needs_approval' && callsOf(RH, 'place_option_order').length === 0, c.text.slice(0, 200));
c = await call('rhp__place_equity_order', { symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '1', ref_id: ref(5) });
check('the shipped Robinhood preset (no assumed schema): even a $1 order waits for the owner', c.j?.leeway === 'needs_approval' && /the owner's mapping says a human decides every call/.test(reasons(c)), c.text.slice(0, 300));

// Oak: prepare under the limit, then execute
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '3000000' });
let prep = null; try { prep = JSON.parse(c.text); } catch { /* checked */ }
e = ledger().at(-1);
check('Oak swap of 3 USDG into TSLA: forwarded (prepared), recorded at $3 under upstream oak', prep?.prepared === true && e?.upstream === 'oak' && e?.mcpTool === 'swap' && e?.valueUsd === 3, c.text.slice(0, 300) + JSON.stringify(e));
const L1 = ledger().length;
c = await call('oak__oak_execute', { actionId: prep?.actionId });
check('… oak_execute of that action ID is forwarded and signs it; nothing counted twice', /"executed":true/.test(c.text) && ledger().length === L1, c.text.slice(0, 200));
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '9000000' });
const idOak = c.j?.approval_id;
check('Oak swap of 9 USDG (over $5 per trade): parked for the owner, nothing prepared', c.j?.leeway === 'needs_approval' && callsOf(OAK, 'swap').length === 1, c.text.slice(0, 300));
c = await call('oak__swap', { slippageBps: 50, from: 'ETH', to: 'USDG', amountIn: '1000000000000000' });
check('Oak swap from ETH: waits for the owner with its value unknown (never shown as a wrong ETH amount)', c.j?.leeway === 'needs_approval' && /base units of ETH/.test(reasons(c) + JSON.stringify(c.j)) && callsOf(OAK, 'swap').length === 1, c.text.slice(0, 400));
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '1000000', quoteId: 'q_9' });
check('Oak swap with a quoteId: waits for the owner', c.j?.leeway === 'needs_approval' && /carries quoteId/.test(reasons(c)), c.text.slice(0, 300));
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: '0xdead00000000000000000000000000000000beef', amountIn: '1000000' });
check('Oak swap into a token address on the denylist: refused by name, nothing prepared', c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef/i.test(c.text) && callsOf(OAK, 'swap').length === 1, c.text.slice(0, 300));
c = await call('oak__send', { note: 'to 0x3333333333333333333333333333333333333333' });
check('Oak send (hold): waits for the owner, nothing prepared', c.j?.leeway === 'needs_approval' && callsOf(OAK, 'send').length === 0, c.text.slice(0, 200));

// one daily cap across Robinhood and Oak ($25): $3 + $9 + $3 spent
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'NVDA', amountIn: '4500000' });
const cr = await call('rh__place_crypto_order', { symbol: 'BTC', side: 'buy', type: 'market', dollar_amount: '4.5', ref_id: ref(6) });
const spent = ledger().filter((x) => x.tool === 'mcp_upstream' && x.valueUsd).reduce((s, x) => s + x.valueUsd, 0);
check('$4.50 more on Oak and $4.50 of crypto on Robinhood pass: $24 counted across both upstreams', !c.res.isError && cr.text === `${RH}/place_crypto_order ok` && spent === 24, `${spent} · ${c.text.slice(0, 80)} · ${cr.text.slice(0, 80)}`);
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '4000000' });
const cr2 = await call('rh__place_equity_order', { symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '2', ref_id: ref(7) });
check('the daily cap holds: $4 on Oak and $2 on Robinhood, each under the per-trade limit, both wait for the owner', c.j?.leeway === 'needs_approval' && /daily budget/i.test(reasons(c)) && cr2.j?.leeway === 'needs_approval' && /daily budget/i.test(reasons(cr2)) && callsOf(OAK, 'swap').length === 2 && callsOf(RH, 'place_equity_order').length === 2, `${reasons(c)} || ${reasons(cr2)}`);

// the parked Oak swap: approved, prepared once, executed once
o = cli(['approve', idOak]);
c = await call('oak__swap', { slippageBps: 50, from: 'USDG', to: 'TSLA', amountIn: '9000000' }, { 'leeway/approval_id': idOak });
try { prep = JSON.parse(c.text); } catch { prep = null; }
const cx = await call('oak__oak_execute', { actionId: prep?.actionId });
const cx2 = await call('oak__oak_execute', { actionId: prep?.actionId });
check('owner-approved Oak swap of 9 USDG: prepared once, executed once (Oak refuses the second execute)', o.status === 0 && prep?.prepared === true && /"executed":true/.test(cx.text) && cx2.res.isError && callsOf(OAK, 'swap').length === 3, `${c.text.slice(0, 120)} | ${cx.text.slice(0, 80)} | ${cx2.text.slice(0, 80)}`);

await agent.close();
o = cli(['upstream', 'report', '--json']);
let rep = null; try { rep = JSON.parse(o.stdout); } catch { /* checked */ }
const rows = Object.fromEntries((rep?.days?.[0]?.sources ?? []).map((x) => [x.source, x]));
check('upstream report: one row per upstream, Robinhood $16.50 (3 + 9 + 4.50), Oak $16.50 (3 + 4.50 + 9)', rows.rh?.spentUsd === 16.5 && rows.oak?.spentUsd === 16.5, JSON.stringify(rows).slice(0, 400) + o.stderr.slice(-300));
o = cli(['ledger', 'verify']);
check('the ledger verifies', o.status === 0, o.stdout.slice(-200) + o.stderr.slice(-200));
check('the isolated HOME holds no Leeway state folder', !fs.existsSync(path.join(HOME, '.leeway-mcp')));

if (failed) { console.log(`\n${failed} check(s) failed`); if (gwErr) console.log(`gateway stderr (tail):\n${gwErr.slice(-1500)}`); }
else console.log('\nall checks passed');
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
process.exit(failed ? 1 : 0);
