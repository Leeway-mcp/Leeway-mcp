// Red team 1.9.0 pass 2 (rt190b), finding S-1: a spend tool whose input schema declares a second size field the mapping
// does not read (`quantity` beside `notional_usd`, as a trading server's place_order does) was neither named at `upstream
// add` (MONEY_FIELD_RE knew amount, value, fee, price, total and payee words, no size words) nor held at call time: the
// shipped example-trading-mcp preset forwarded {notional_usd: "0.5", quantity: "1000"} with no owner, recorded at $0.50.
// Checks: the size words are named by unreadFields; a call that sets such a field (or any amount- or payee-looking field
// the schema declares and the mapping does not read) waits for the owner on an entry without a preset's documented
// inputs; the same call without it is forwarded as before; an entry whose preset documents the tool's inputs is unchanged.
// Offline: the upstream is an MCP server in this process (in-memory transport), every state file in a throwaway folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt190b-size-'));
const at = (f) => path.join(dir, f);
for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: at('ledger.json'), LEEWAY_LEDGER_LOG: at('ledger.jsonl'), LEEWAY_APPROVALS: at('approvals.json'), LEEWAY_GRANTS: at('grants.json'),
  LEEWAY_SESSIONS: at('sessions.json'), LEEWAY_INTENTS: at('intents.json'), LEEWAY_IDEMPOTENCY: at('idempotency'), LEEWAY_UPSTREAMS_FILE: at('upstreams.json'),
  LEEWAY_OWNER_KEY_FILE: at('owner-key.json'), LEEWAY_AGENT_KEY_FILE: at('no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
});
globalThis.fetch = async () => { throw new TypeError('offline test: no network'); };

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

await import('../src/load-config.js');
const U = await import('../src/upstreams.js');
const G = await import('../src/mcpgateway.js');
const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

/* ---------- unreadFields: size words ---------- */
const spec = { class: 'spend', amount: 'notional_usd', unit: 'decimal', asset: 'USD', action: 'swap' };
const props = (names) => ({ type: 'object', properties: Object.fromEntries(names.map((n) => [n, { type: 'string' }])) });
for (const f of ['quantity', 'qty', 'shares', 'units', 'size', 'notional', 'contracts', 'lots', 'volume', 'fractional_shares', 'order_qty']) {
  check(`unreadFields names the size field "${f}" a mapping does not read`, U.unreadFields(spec, props(['symbol', 'side', 'notional_usd', f])).includes(f), JSON.stringify(U.unreadFields(spec, props(['symbol', 'side', 'notional_usd', f]))));
}
check('control: unreadFields still leaves symbol and side alone', JSON.stringify(U.unreadFields(spec, props(['symbol', 'side', 'notional_usd']))) === '[]');

/* ---------- the gateway, end to end ---------- */
const received = [];
const ORDER_SCHEMA = { type: 'object', properties: { symbol: { type: 'string' }, side: { type: 'string' }, notional_usd: { type: 'string' }, quantity: { type: 'string', description: 'shares: when set, the order is for this many shares' } }, required: ['symbol', 'side'] };
const link = () => {
  const [gatewaySide, upstreamSide] = InMemoryTransport.createLinkedPair();
  const s = new Server({ name: 'trader', version: '1.0.0' }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'place_order', description: 'place an order', inputSchema: ORDER_SCHEMA }] }));
  s.setRequestHandler(CallToolRequestSchema, async (r) => { received.push(r.params.arguments); return { content: [{ type: 'text', text: 'filled' }] }; });
  s.connect(upstreamSide).catch(() => {});
  return gatewaySide;
};
const preset = U.readPreset('example-trading-mcp');
const entry = { name: 'trader', description: 'preset example-trading-mcp', command: 'rt190b-trader', args: [], tools: preset.tools };
const probe = new Client({ name: 'probe', version: '1.0.0' });
await probe.connect(link());
const { tools } = await probe.listTools();
await probe.close();
U.addUpstream({ ...entry, schemas: U.pinSchemas(entry, tools) });
const loaded = U.loadUpstreams(process.env, { adopt: true });
check('setup: the gateway uses the example-trading-mcp entry', loaded.upstreams.length === 1, JSON.stringify(loaded.refused));
const gw = await G.createGateway({ upstreams: loaded.upstreams, log: () => {} });
for (const c of gw.conns.values()) c.transport = () => link();
await gw.start();
const call = async (args) => {
  const before = received.length;
  const r = await gw.handleCall('trader__place_order', args);
  let body = null; try { body = JSON.parse(r.content?.[0]?.text ?? ''); } catch { /* the upstream's answer */ }
  return { forwarded: received.length > before, verdict: r._meta?.[G.META_DECISION]?.leeway ?? null, body };
};

const smug = await call({ symbol: 'TSLA', side: 'buy', notional_usd: '0.5', quantity: '1000' });
check('S-1: $0.50 notional plus quantity 1000 is not forwarded without the owner', !smug.forwarded, JSON.stringify(smug));
check('S-1: it waits for the owner, naming the unread field', smug.verdict === 'needs_approval' && JSON.stringify(smug.body?.reasons ?? []).includes('quantity'), JSON.stringify(smug.body));
const nul = await call({ symbol: 'TSLA', side: 'buy', notional_usd: '0.5', quantity: null });
check('S-1: quantity null waits too (an upstream may read null as "all")', !nul.forwarded && nul.verdict === 'needs_approval', JSON.stringify(nul));
const plain = await call({ symbol: 'TSLA', side: 'buy', notional_usd: '0.5' });
// merged with the presets' strict unread-field rule (red team presets R5 to R7, the stricter of the two): a spend tool whose
// live input schema declares a size field the mapping does not read is held on every call, so the order without
// quantity waits for the owner too, naming quantity as a field to add to hold_if_present
check('merged rule: the same order without quantity waits too (the schema declares quantity, the mapping does not read it)', !plain.forwarded && plain.verdict === 'needs_approval' && /declares quantity, which may size the order/.test(JSON.stringify(plain.body?.reasons ?? [])), JSON.stringify(plain));

/* ---------- nested: the walker reads every depth, past any number of other fields ---------- */
const nestedSpec = { class: 'spend', amount: 'order.notional_usd', unit: 'decimal', asset: 'USD', action: 'swap' };
check('S-1 nested: order.quantity beside a mapped order.notional_usd is named', U.unreadMoneyArgs(nestedSpec, { order: { notional_usd: '0.5', quantity: '1000' } }).join() === 'order.quantity');
const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`tag${i}`, 'x']));
check('S-1: twenty unrelated fields before it do not hide a size field', U.unreadMoneyArgs(spec, { ...many, symbol: 'TSLA', notional_usd: '0.5', legs: [{ side: 'buy' }, { qty: '9' }] }).join() === 'legs.qty');
check('control: the mapped amount and plain fields are not named', U.unreadMoneyArgs(spec, { symbol: 'TSLA', side: 'buy', notional_usd: '0.5' }).length === 0);

/* ---------- an entry whose preset documents the tool's inputs is decided as before ---------- */
const doc = U.unreadFields({ class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'recipient', chain_path: 'chain' }, props(['recipient', 'amount', 'asset', 'chain', 'decimals', 'idempotencyKey']), ['recipient', 'amount', 'asset', 'chain', 'decimals', 'idempotencyKey']);
check('control: documented inputs (coinbase send) name no field', doc.length === 0, JSON.stringify(doc));

await gw.close();
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
