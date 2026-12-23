// Gateway presets for wallet and payment MCP servers (1.8, preview): one set of limits, one approval flow and one ledger
// across several money-moving upstreams. Offline: each upstream is test/fixtures/mock-wallet-upstream.mjs offering one
// preset's tool names with the documented inputs of its money tools; no network, no real account. The gateway runs as a
// child process with the chain stub preloaded, and an MCP client in this process plays the agent.
// Part 1: the presets themselves, matching and the daily summary, in process. Part 2: the CLI and the gateway end to end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const MOCK = path.join(HERE, 'fixtures', 'mock-wallet-upstream.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-presets-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

Object.assign(process.env, { LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'no-owner-key.json'), LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'unit-upstreams.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
delete process.env.LEEWAY_OWNER_PUBKEY;
const U = await import('../src/upstreams.js');
const PR = await import('../src/presets.js');
const R = await import('../src/upstreamreport.js');

/* ---------------- part 1: the presets ---------------- */
const PRODUCTS = ['coinbase-wallet-mcp', 'circle-agent-stack-mcp', 'paypal-mcp', 'stripe-mcp'];
const names = U.listPresets();
check('the four product presets ship next to the two examples', PRODUCTS.every((p) => names.includes(p)) && names.includes('example-wallet-mcp') && names.includes('example-trading-mcp'), names.join(', '));
for (const p of PRODUCTS) {
  let x = null, err = '';
  try { x = U.readPreset(p); } catch (e) { err = e.message; }
  const s = x?.summary;
  check(`${p}: valid, with a status, a check date, sources (https, dated) and a product name`, s && ['source', 'documented'].includes(s.status) && /^\d{4}-\d{2}-\d{2}$/.test(s.checked) && s.sources.length > 0 && s.sources.every((y) => /^https:\/\//.test(y.url) && /^\d{4}-\d{2}-\d{2}$/.test(y.checked)) && Boolean(s.product), err);
  check(`${p}: says it was not tried against the live server, and trusts no readOnlyHint`, s && s.live_tested === false && x.trust_read_only_hint === false);
  check(`${p}: no unverified mapping values money (hold, deny, or read for a tool that only fetches)`, s && s.unverified.every((t) => ['hold', 'deny', 'read'].includes(x.tools[t]?.class)));
  check(`${p}: names how to connect, with secrets only as variable names`, s && s.connect && Object.keys(s.connect).length > 0 && !JSON.stringify(s.connect).match(/sk_live|Bearer /));
  const text = fs.readFileSync(path.join(PR.PRESETS_DIR, `${p}.json`), 'utf8');
  check(`${p}: no banned wording and no partnership claim`, !/\b(audited|independent|safe|rug-proof|unhackable|anonymous|partner|partnership|official integration|endorsed)\b/i.test(text));
}
const BANNED = /\b(audited|independent|safe|rug-proof|unhackable|anonymous|partner|partnership|official integration|endorsed)\b/i;
const REPO = path.join(HERE, '..', '..');
const presetsDoc = fs.readFileSync(path.join(REPO, 'docs', 'WALLET_PRESETS.md'), 'utf8');
const changelog = fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
const at180 = changelog.indexOf('### 1.8.0 ');
const entry180 = changelog.slice(at180, changelog.indexOf('\n### ', at180 + 5));
check('docs/WALLET_PRESETS.md: no banned wording and no partnership claim', !BANNED.test(presetsDoc), presetsDoc.match(BANNED)?.[0]);
check('CHANGELOG 1.8.0 entry: found, no banned wording and no partnership claim', entry180.length > 500 && !BANNED.test(entry180), entry180.match(BANNED)?.[0] ?? String(entry180.length));
const cb = U.readPreset('coinbase-wallet-mcp').tools, pp = U.readPreset('paypal-mcp').tools, st = U.readPreset('stripe-mcp').tools, ci = U.readPreset('circle-agent-stack-mcp').tools;
check('signing and arbitrary contract calls are refused (Coinbase sign, send_calls)', cb.sign.class === 'deny' && cb.send_calls.class === 'deny');
check('an agent cannot change its own wallet limits (circle_policy_set is refused)', ci.circle_policy_set.class === 'deny');
check('an agent cannot change its own wallet limits (Coinbase update_spend_limit is refused, preset rule 4; red team 1.8.0, P4-4)', cb.update_spend_limit.class === 'deny');
check('Coinbase probe_x402_response waits for a human (it sends an unpaid request to any URL)', cb.probe_x402_response.class === 'hold');
check('Coinbase reads documented without inputs are read and listed as unverified; set_wallet_label and claim_free_basename wait', ['get_token', 'get_price_history', 'get_open_orders', 'perps_get_open_orders', 'perps_get_trader_activity', 'perps_get_leaderboard'].every((t) => cb[t]?.class === 'read' && U.readPreset('coinbase-wallet-mcp').summary.unverified.includes(t)) && cb.set_wallet_label.class === 'hold' && cb.claim_free_basename.class === 'hold');
check('Stripe stripe_api_read (no published input schema) waits for a human, as an unverified mapping', st.stripe_api_read.class === 'hold' && U.readPreset('stripe-mcp').summary.unverified.includes('stripe_api_read'));
check('preset status text counts held, refused and read unverified mappings apart (submit_signature is refused: P4-1)', /11 unverified \(held\), 1 unverified \(refused\), 6 unverified reads \(forwarded\)$/.test(PR.statusText(U.readPreset('coinbase-wallet-mcp').summary)) && /4 unverified \(held\)$/.test(PR.statusText(U.readPreset('stripe-mcp').summary)), PR.statusText(U.readPreset('coinbase-wallet-mcp').summary));
check('tools whose amount is not in the arguments wait for a human (PayPal pay_order, accept_dispute_claim; Stripe send_money)', pp.pay_order.class === 'hold' && pp.accept_dispute_claim.class === 'hold' && st.send_money.class === 'hold' && st.stripe_api_write.class === 'hold');

// the preset metadata checks
const badMeta = (mut, re, label) => {
  const d = structuredClone(JSON.parse(fs.readFileSync(path.join(PR.PRESETS_DIR, 'coinbase-wallet-mcp.json'), 'utf8')));
  mut(d);
  const errs = PR.presetMetaErrors(d, 'x');
  check(`preset metadata refused: ${label}`, errs.some((e) => re.test(e)), errs.join('; '));
};
badMeta((d) => { d.tools.top_up_from_main_wallet = { class: 'spend', amount: 'amount', asset: 'USDC' }; }, /must be mapped hold or deny/, 'an unverified tool mapped as spend');
badMeta((d) => { d.unverified.push('send'); }, /must be mapped hold or deny/, 'a spend tool listed as unverified');
badMeta((d) => { d.unverified = d.unverified.filter((t) => t !== 'perps_deposit'); }, /noted as an unverified mapping but is not in "unverified"/, 'a note says unverified but the list does not');
badMeta((d) => { d.verification.sources = []; }, /sources/, 'no sources');
badMeta((d) => { d.verification.sources[0].url = 'http://example.com'; }, /https url/, 'a source that is not https');
badMeta((d) => { d.verification.status = 'verified'; }, /status must be one of/, 'an unknown status');
badMeta((d) => { delete d.verification.live_tested; }, /live_tested/, 'no live_tested flag');
badMeta((d) => { delete d.inputs.send; }, /spend tool "send" has no documented inputs/, 'a spend tool without its documented inputs (red team 1.8.0, P3-1)');
badMeta((d) => { d.inputs.get_wallets = ['x']; }, /not a spend tool of the preset/, 'inputs for a tool that is not a spend tool');
badMeta((d) => { d.inputs.send = ['amount', 'amount']; }, /list of distinct field names/, 'inputs with a repeated field');
check('every spend tool of a product preset names its documented inputs (red team 1.8.0, P3-1)', ['coinbase-wallet-mcp', 'paypal-mcp', 'circle-agent-stack-mcp'].every((p) => { const x = U.readPreset(p); return Object.entries(x.tools).filter(([, s]) => s.class === 'spend').every(([t]) => Array.isArray(x.inputs[t]) && x.inputs[t].length > 0); }));
check('unreadFields: with documented inputs, every other field; without, those that look like an amount or a payee', JSON.stringify(U.unreadFields({ class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'recipient' }, { properties: { recipient: {}, amount: {}, asset: {}, memo: {}, feeRecipient: {}, feeAmount: {} } }, ['recipient', 'amount', 'asset'])) === '["memo","feeRecipient","feeAmount"]' && JSON.stringify(U.unreadFields({ class: 'spend', amount: 'amount', asset: 'USDC', payee: 'to' }, { properties: { to: {}, amount: {}, memo: {}, feeRecipient: {}, toAddress: {} } })) === '["feeRecipient","toAddress"]');

// reading the documented arguments
const ex = (tools, t, args) => U.extractSpend(tools[t], args);
let r = ex(cb, 'send', { recipient: '0xAbC0000000000000000000000000000000000001', amount: '10.5', asset: 'USDC', chain: 'base' });
check('Coinbase send: decimal amount, asset, recipient and chain read as documented; an address in mixed case is one address', r.ok && r.usd === 10.5 && r.payee === '0xabc0000000000000000000000000000000000001' && r.payeeKind === 'evm' && r.holds.length === 0 && r.chain === 'base', JSON.stringify(r));
for (const [label, recipient] of [['an ENS name', 'denied-payee.eth'], ['a basename', 'alice.base.eth'], ['a cb.id name', 'alice.cb.id'], ['a name padded with spaces', '  vitalik.eth '], ['a base58 string that is not 32 bytes', '1111111111111111111111111111111111111111111']]) {
  r = ex(cb, 'send', { recipient, amount: '1', asset: 'USDC', chain: 'base' });
  check(`Coinbase send to ${label}: read, and held (the payee is a name; Leeway cannot screen it)`, r.ok && r.payeeKind === 'name' && r.holds.length === 1 && /^the payee is a name; Leeway cannot screen it/.test(r.holds[0]), JSON.stringify(r));
}
// red team 1.8.0, P3-3: an invisible character is refused (it was held as a name), and the lists see the stripped address
for (const [label, recipient] of [['an address with a zero-width space', '0x1111111111111111111111111111111111111111\u200b'], ['an address with a word joiner', '0x1111111111111111111111111111111111111111\u2060'], ['an address with a BOM inside', '0x11111111111111111111\ufeff11111111111111111111'], ['an address with a soft hyphen', '0x1111111111111111111111111111111111111111\u00ad'], ['a name with a right-to-left override', '\u202ehte.kilativ'], ['an address with an inner NBSP', '0x11111111111111111111\u00a011111111111111111111'], ['an address with a space inside', '0x11111111111111111111 11111111111111111111']]) {
  r = ex(cb, 'send', { recipient, amount: '1', asset: 'USDC', chain: 'base' });
  check(`Coinbase send to ${label}: refused, with the stripped form read for the lists`, !r.ok && r.refuse === true && /invisible or formatting characters|spaces inside/.test(r.reason) && (label.includes('override') ? r.payee === 'hte.kilativ' : r.payee === '0x1111111111111111111111111111111111111111'), JSON.stringify(r));
}
r = ex(cb, 'send', { recipient: '\u00a00x1111111111111111111111111111111111111111 ', amount: '1', asset: 'USDC', chain: 'base' });
check('Coinbase send to an address padded with blanks at the ends: trimmed, an address (as before)', r.ok && r.payeeKind === 'evm' && r.holds.length === 0, JSON.stringify(r));
r = ex(cb, 'send', { recipient: 'So11111111111111111111111111111111111111112', amount: '1', asset: 'USDC', chain: 'solana' });
check('Coinbase send to a Solana address: an address (kept in its case), nothing held', r.ok && r.payeeKind === 'solana' && r.payee === 'So11111111111111111111111111111111111111112' && r.holds.length === 0, JSON.stringify(r));
check('payeeKind: the 32-byte all-ones system address is Solana; 0X upper case is EVM', U.payeeKind('11111111111111111111111111111111') === 'solana' && U.payeeKind('0XABC0000000000000000000000000000000000001') === 'evm');
r = U.extractSpend({ ...cb.send, payee_format: 'evm' }, { recipient: 'So11111111111111111111111111111111111111112', amount: '1', asset: 'USDC', chain: 'base' });
check('payee_format evm: a Solana address is held', r.ok && r.holds.length === 1 && /expects an EVM address/.test(r.holds[0]), JSON.stringify(r));
check('payee_format: an unknown format, or one without a payee, is refused', U.entryErrors({ name: 'x', command: 'node', tools: { a: { class: 'spend', amount: 'a', asset: 'USDC', payee: 'to', payee_format: 'ens' } } }).some((e) => /payee_format must be one of/.test(e)) && U.entryErrors({ name: 'x', command: 'node', tools: { a: { class: 'spend', amount: 'a', asset: 'USDC', payee_format: 'evm' } } }).some((e) => /payee_format needs a payee/.test(e)));
r = ex(cb, 'send', { recipient: '0xAbC0000000000000000000000000000000000001', amount: '3', asset: 'USDC', decimals: 18, chain: 'base' });
check('Coinbase send with a symbol asset and decimals: read, and held (the upstream may scale the amount)', r.ok && r.holds.length === 1 && /carries decimals/.test(r.holds[0]), JSON.stringify(r));
r = ex(cb, 'send', { recipient: '0xAbC0000000000000000000000000000000000001', amount: '10', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6, chain: 'base' });
check('Coinbase send with the Base USDC contract address as the asset: read as USDC (round 3, R3-4), and held for its decimals', r.ok && r.asset === 'USDC' && r.usd === 10 && r.holds.length === 1 && /carries decimals/.test(r.holds[0]), JSON.stringify(r));
r = ex(cb, 'send', { recipient: '0xAbC0000000000000000000000000000000000001', amount: '10', asset: '0x9999999999999999999999999999999999999999', chain: 'base' });
check('Coinbase send with a token address Leeway does not know as a stablecoin: not read (held)', !r.ok && !r.refuse && /token address Leeway does not know as a USD stablecoin/.test(r.reason ?? ''), JSON.stringify(r));
r = ex(cb, 'swap', { fromAsset: 'USDC', toAsset: 'ETH', amount: '2', chain: 'base' });
check('Coinbase swap: valued at the amount sold, as a swap', r.ok && r.usd === 2 && r.action === 'swap' && r.payee === null && r.holds.length === 0);
r = ex(cb, 'swap', { fromAsset: 'USDC', toAsset: 'ETH', amount: '2', chain: 'base', toAddress: '0xdead00000000000000000000000000000000beef' });
check('Coinbase swap that names a destination address: held (a swap mapping reads no payee; red team 1.8.0, P3-1)', r.ok && r.holds.length === 1 && /names an address \(0xdead00000000000000000000000000000000beef\)/.test(r.holds[0]) && r.also?.[0] === '0xdead00000000000000000000000000000000beef', JSON.stringify(r));
r = ex(pp, 'create_refund', { capture_id: '2GG279541U471931P', amount: { value: '12.00', currency_code: 'USD' } });
check('PayPal create_refund: amount.value in amount.currency_code, per capture; the capture id is not an address, so it waits', r.ok && r.usd === 12 && r.payee === '2GG279541U471931P' && r.holds.length === 1 && /the payee is a name; Leeway cannot screen it/.test(r.holds[0]), JSON.stringify(r));
check('PayPal create_refund without an amount (the whole capture): not read (held)', !ex(pp, 'create_refund', { capture_id: '2GG279541U471931P' }).ok);
r = ex(pp, 'create_refund', { capture_id: '2GG279541U471931P', amount: { value: '12.00', currency_code: 'EUR' } });
check('PayPal create_refund in EUR: unpriced (a human decides)', r.ok && r.unpriced && r.usd === null);
r = ex(ci, 'circle_transfer_usdc', { wallet_id: 'w1', to_address: '0x1111111111111111111111111111111111111111', amount_usdc: 5 });
check('circle_transfer_usdc: a JSON number of USDC', r.ok && r.usd === 5 && r.asset === 'USDC');
r = ex(ci, 'circle_x402_pay', { wallet_id: 'w1', endpoint_url: 'https://api.example.com/x?key=secret', max_price_usdc: 0.25 });
check('circle_x402_pay: valued at its price cap, and the URL (which can carry a key) is not read as the payee', r.ok && r.usd === 0.25 && r.payee === null);

// matching a client's server entry to a preset
const m = (s) => PR.matchPreset(s);
check('scan matching: a package on the command line', m({ command: 'npx', args: ['-y', '@paypal/mcp', '--tools=all'] }) === 'paypal-mcp' && m({ command: 'npx', args: ['-y', 'circle-agent-stack-mcp@0.1.3'] }) === 'circle-agent-stack-mcp');
check('scan matching: a remote URL, also through a bridge such as mcp-remote', m({ url: 'https://mcp.stripe.com' }) === 'stripe-mcp' && m({ command: 'npx', args: ['mcp-remote', 'https://wallet-mcp.coinbase.com/?src=x'] }) === 'coinbase-wallet-mcp' && m({ url: 'https://mcp.sandbox.paypal.com/http' }) === 'paypal-mcp');
check('scan matching: a trailing-dot host and the legacy Coinbase host mcp.base.org', m({ url: 'https://mcp.stripe.com./' }) === 'stripe-mcp' && m({ command: 'npx', args: ['-y', 'mcp-remote', 'https://mcp.base.org'] }) === 'coinbase-wallet-mcp');
check('scan matching: a script inside an installed package, npx --package= and -p, a one-string command', m({ command: 'node', args: ['/usr/lib/node_modules/@paypal/mcp/dist/index.js', '--tools=all'] }) === 'paypal-mcp' && m({ command: 'node', args: ['C:\\npm\\node_modules\\@paypal\\mcp\\dist\\index.js'] }) === 'paypal-mcp' && m({ command: 'npx', args: ['--yes', '--package=@paypal/mcp', 'mcp'] }) === 'paypal-mcp' && m({ command: 'npx', args: ['-p', '@paypal/mcp@1.0.0', 'mcp'] }) === 'paypal-mcp' && m({ command: 'npx -y @paypal/mcp --tools=all' }) === 'paypal-mcp');
check('scan matching: look-alikes and unrelated servers do not match', m({ url: 'https://mcp.stripe.com.evil.example' }) === null && m({ command: 'npx', args: ['-y', '@paypal/mcp-fake'] }) === null && m({ command: 'npx', args: ['-y', 'leeway-mcp'] }) === null && m({ command: 'node', args: ['/x/node_modules/@paypal/mcp-fake/dist/index.js'] }) === null && m({ command: 'npx -y @paypal/mcp-fake' }) === null);

// building an entry from a preset
let pe = U.presetEntry('stripe-mcp');
check('apply: Stripe connects over https with the bearer token named, never the token', pe.entry.url === 'https://mcp.stripe.com' && pe.entry.bearer_env === 'STRIPE_AGENT_API_KEY' && pe.entry.name === 'stripe' && pe.entry.description === 'preset stripe-mcp');
pe = U.presetEntry('paypal-mcp', { upstream: 'pp', override: { command: 'node', args: ['local.js'], env_from: ['X_TOKEN'] } });
check('apply: an owner command replaces the documented one, and only the owner\'s variables are passed', pe.entry.command === 'node' && pe.entry.args[0] === 'local.js' && JSON.stringify(pe.entry.env_from) === '["X_TOKEN"]' && pe.entry.tools.create_refund.class === 'spend');
let thrown = '';
try { U.presetEntry('stripe-mcp', { via: 'stdio' }); } catch (e) { thrown = e.message; }
check('apply: a connection the preset does not have is refused', /has no stdio connection/.test(thrown), thrown);

// an unverified mapping that is denied is shown as refused, not held (review 1.8.0, P4-1: Coinbase's submit_signature)
const cbS = U.readPreset('coinbase-wallet-mcp').summary;
const cbSplit = PR.unverifiedSplit(cbS);
check('unverifiedSplit: a denied unverified tool is "denied", not "held"; held, read and denied cover the list once', cbSplit.denied.includes('submit_signature') && !cbSplit.held.includes('submit_signature') && cbSplit.held.includes('top_up_from_main_wallet') && cbSplit.read.includes('get_token') && cbSplit.held.length + cbSplit.read.length + cbSplit.denied.length === cbS.unverified.length, JSON.stringify(cbSplit));

// the daily summary across upstreams
const NOW = Date.parse('2026-12-15T12:00:00Z');
const day = '2026-12-15', prev = '2026-12-14';
const es = [
  { day, valueUsd: 3, tool: 'mcp_upstream', upstream: 'cbw', mcpTool: 'send', mcpClass: 'spend' },
  { day, valueUsd: 9, tool: 'mcp_upstream', upstream: 'cbw', mcpTool: 'send', mcpClass: 'spend', approval: 'ABCDEF0123456789' },
  { day, valueUsd: 0, tool: 'mcp_upstream', upstream: 'stripe', mcpTool: 'send_money', mcpClass: 'hold', approval: 'ABCDEF0123456780' },
  { day, valueUsd: 1.25, tool: 'x402' },
  { day, kind: 'approval_requested', usd: 9, tool: 'mcp_upstream', upstream: 'cbw' },
  { day, kind: 'policy_denied', tool: 'mcp_upstream', upstream: 'cbw' },
  { day, kind: 'reservation_opened', usd: 50, tool: 'mpp' },
  { day: prev, valueUsd: 4, tool: 'mcp_upstream', upstream: 'paypal', mcpTool: 'create_refund' },
  { day: '2026-11-01', valueUsd: 100, tool: 'mcp_upstream', upstream: 'cbw' },
];
const sum = R.summarize(es, { days: 2, now: NOW, upstreams: ['circle'] });
const today = sum.days[0], byS = Object.fromEntries(today.sources.map((x) => [x.source, x]));
check('summary: per upstream and Leeway\'s own wallet, today', byS.cbw.spentUsd === 12 && byS.cbw.payments === 2 && byS.cbw.approvedByOwner === 1 && byS.cbw.held === 1 && byS.cbw.refused === 1 && byS.stripe.zeroValueCalls === 1 && byS.leeway.spentUsd === 1.25, JSON.stringify(byS));
check('summary: a configured upstream with no activity is listed at $0; reservations are not spends', byS.circle?.spentUsd === 0 && today.total.spentUsd === 13.25, JSON.stringify(today.total));
check('summary: earlier days stay apart, days outside the window are left out', sum.days[1].day === prev && sum.days[1].total.spentUsd === 4 && sum.days.length === 2);
const viaPolicy = R.summarize([{ day, valueUsd: 1, tool: 'x402', approvedBy: 'grant:G1' }, { day, valueUsd: 1, tool: 'x402', approvedBy: 'session:S1' }, { day, kind: 'mandate_used', valueUsd: 1, tool: 'x402', approvedBy: 'mandate:lm_1' }, { day, valueUsd: 1, tool: 'x402', approval: 'ABCDEF0123456781', approvedBy: 'approval:ABCDEF0123456781' }], { days: 1, now: NOW });
check('summary: approvedByOwner counts owner approvals only, not grants, sessions or mandates', viaPolicy.days[0].sources.find((x) => x.source === 'leeway').approvedByOwner === 1, JSON.stringify(viaPolicy.days[0].sources.find((x) => x.source === 'leeway')));
const unk = R.summarize([{ day, valueUsd: 0, valueUnknown: true, tool: 'mcp_upstream', upstream: 'cbw', mcpTool: 'send', mcpClass: 'spend', approval: 'ABCDEF0123456782' }, { day, valueUsd: 0, tool: 'mcp_upstream', upstream: 'cbw', mcpTool: 'x', mcpClass: 'hold' }], { days: 1, now: NOW });
const unkCbw = unk.days[0].sources.find((x) => x.source === 'cbw');
check('summary (red team 1.8.0, P2-2): a spend of unknown value is counted apart, never as a $0 call', unkCbw.unknownValueCalls === 1 && unkCbw.zeroValueCalls === 1 && unkCbw.payments === 0 && unk.days[0].total.unknownValueCalls === 1 && /unknown \$/.test(R.renderSummary(unk)), JSON.stringify(unkCbw));
const txt = R.renderSummary(sum, { limits: { dailyLimitUsd: 25, spentUsd: 13.25, remainingUsd: 11.75 } });
check('summary text: one row per wallet, a total, the limits, and what the gateway cannot see', /cbw\s+\$12\.00/.test(txt) && /leeway \(own wallet\)\s+\$1\.25/.test(txt) && /total\s+\$13\.25/.test(txt) && /daily limit \$25\.00/.test(txt) && /does not see what an upstream actually moved/.test(txt), txt);
// the gateway disclaimer only when there is a gateway row (review 1.8.0, P4-4): with no upstream configured and none in
// the ledger the only row is Leeway's own wallet, whose amounts are what Leeway itself signed
const ownOnly = R.summarize([{ day, valueUsd: 2, tool: 'x402' }, { day: prev, valueUsd: 1, tool: 'x402' }], { days: 2, now: NOW });
const ownTxt = R.renderSummary(ownOnly, { limits: { dailyLimitUsd: 25, spentUsd: 2, remainingUsd: 23 } });
check('summary text: no gateway disclaimer when the only row is Leeway\'s own wallet', ownOnly.days.every((d) => d.sources.length === 1 && d.sources[0].kind === 'own') && /leeway \(own wallet\)\s+\$2\.00/.test(ownTxt) && !/gateway read from the arguments/.test(ownTxt), ownTxt);
const earlierOnly = R.renderSummary(R.summarize([{ day, valueUsd: 2, tool: 'x402' }, { day: prev, valueUsd: 4, tool: 'mcp_upstream', upstream: 'paypal', mcpTool: 'create_refund' }], { days: 2, now: NOW }));
const configured = R.renderSummary(R.summarize([], { days: 1, now: NOW, upstreams: ['circle'] }));
check('summary text: the disclaimer stays with a configured upstream, or one in an earlier day', /does not see what an upstream actually moved/.test(earlierOnly) && /does not see what an upstream actually moved/.test(configured), earlierOnly + configured);

/* ---------------- part 2: CLI and gateway end to end ---------------- */
const D = path.join(ROOT, 'gw'); fs.mkdirSync(D, { recursive: true });
const UP_LOG = path.join(D, 'upstream-calls.jsonl');
const UPSTREAMS = path.join(D, 'upstreams.json');
const baseEnv = (extra = {}) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && !k.startsWith('MOCK_')));
  return {
    ...env, LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: UPSTREAMS,
    LEEWAY_LEDGER: path.join(D, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D, 'approvals.json'),
    LEEWAY_GRANTS: path.join(D, 'grants.json'), LEEWAY_SESSIONS: path.join(D, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(D, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(D, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(D, 'idem'),
    LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    MOCK_UPSTREAM_LOG: UP_LOG, LEEWAY_DENYLIST: '0xdead00000000000000000000000000000000beef',
    ...extra,
  };
};
const ENV = baseEnv();
const cli = (args, env = ENV) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env, encoding: 'utf8', timeout: 90000 });
const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ledger = () => { try { return fs.readFileSync(path.join(D, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const callsOf = (preset, tool) => upCalls().filter((c) => c.preset === preset && c.tool === tool);

let o = cli(['upstream', 'presets']);
check('upstream presets lists every preset with its verification status', o.status === 0 && PRODUCTS.every((p) => o.stdout.includes(p)) && /not tried against the live server/.test(o.stdout) && /example to adapt/.test(o.stdout), o.stdout.slice(0, 400) + o.stderr.slice(-200));
check('upstream presets: the Coinbase line counts submit_signature as refused, not held (P4-1)', new RegExp(`coinbase-wallet-mcp [^\\n]*\\n[^\\n]*, ${cbSplit.held.length} unverified \\(held\\), 1 unverified \\(refused\\)`).test(o.stdout), o.stdout.slice(0, 600));
o = cli(['upstream', 'presets', 'show', 'coinbase-wallet-mcp']);
check('upstream presets show: sources with dates, classes, the unverified mappings', o.status === 0 && /source \(checked 2026-12-15\): https:\/\/docs\.cdp\.coinbase\.com/.test(o.stdout) && /top_up_from_main_wallet\s+\[unverified mapping\]/.test(o.stdout) && /^hold \(every call waits for you\):/m.test(o.stdout) && /any other tool: every call waits for you/.test(o.stdout), o.stderr.slice(-200));
o = cli(['upstream', 'presets', 'paypal-mcp', '--json']);
let js = null; try { js = JSON.parse(o.stdout); } catch { /* checked below */ }
check('upstream presets <name> --json (the 1.6 form still works)', o.status === 0 && js?.name === 'paypal-mcp' && js?.tools?.create_refund?.class === 'spend' && js?.status === 'source');
o = cli(['upstream', 'presets', 'apply', 'no-such-preset']);
check('apply: an unknown preset is refused', o.status !== 0 && /no preset "no-such-preset"/.test(o.stderr), o.stderr.slice(-200));

const apply = (preset, name) => cli(['upstream', 'presets', 'apply', preset, '--name', name, '--command', process.execPath, '--arg', MOCK, '--arg', preset, '--env-from', 'MOCK_UPSTREAM_LOG']);
const applied = {};
for (const [p, n] of [['coinbase-wallet-mcp', 'cbw'], ['paypal-mcp', 'paypal'], ['stripe-mcp', 'stripe'], ['circle-agent-stack-mcp', 'circle']]) {
  o = apply(p, n); applied[p] = o;
  check(`apply ${p} as upstream ${n}: added and its schemas pinned; the unmapped tool is named`, o.status === 0 && new RegExp(`added upstream ${n}`).test(o.stdout) && /input schemas pinned for \d+ mapped tool/.test(o.stdout) && /brand_new_tool/.test(o.stdout), o.stdout.slice(-400) + o.stderr.slice(-400));
}
{
  const out = applied['coinbase-wallet-mcp'].stdout;
  const heldLine = out.split('\n').find((l) => l.includes('unverified mapping, every call waits for you:')) ?? '';
  check('apply coinbase-wallet-mcp: submit_signature is listed as refused, not as waiting for you (P4-1)', /^ {2}unverified mapping, refused \(never forwarded\): submit_signature$/m.test(out) && heldLine.includes('top_up_from_main_wallet') && !heldLine.includes('submit_signature'), out.slice(0, 800));
}
o = apply('paypal-mcp', 'paypal');
check('apply again under the same name without --replace: refused', o.status !== 0 && /exists: use --replace/.test(o.stderr));
const file = JSON.parse(fs.readFileSync(UPSTREAMS, 'utf8'));
const cbwEntry = file.upstreams.find((e) => e.name === 'cbw');
check('the written entry carries the preset\'s mapping exactly, hold tools unpinned, read and spend tools pinned', JSON.stringify(cbwEntry.tools) === JSON.stringify(U.readPreset('coinbase-wallet-mcp').tools) && cbwEntry.description === 'preset coinbase-wallet-mcp' && Object.hasOwn(cbwEntry.schemas, 'send') && Object.hasOwn(cbwEntry.schemas, 'get_portfolio') && !Object.hasOwn(cbwEntry.schemas, 'perps_place_order') && !Object.hasOwn(cbwEntry.schemas, 'sign'));
o = cli(['upstream', 'list']);
check('upstream list shows the hold class', o.status === 0 && /hold:\s+probe_x402_response, [^\n]*top_up_from_main_wallet/.test(o.stdout), o.stdout.slice(0, 300));

let gwErr = '';
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: ENV, stderr: 'pipe' });
transport.stderr.on('data', (d) => { gwErr += d; });
const agent = new Client({ name: 'test-agent', version: '1.0.0' });
await agent.connect(transport);
const call = async (name, args, meta) => { const res = await agent.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream text */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };

const { tools } = await agent.listTools();
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
check('one gateway offers the tools of all four upstreams, namespaced', ['cbw__send', 'paypal__create_refund', 'stripe__get_balance_summary', 'circle__circle_transfer_usdc'].every((n) => byName[n]), `${tools.length} tools`);
check('refused tools are not offered (cbw sign, circle_policy_set)', !byName.cbw__sign && !byName.cbw__send_calls && !byName.circle__circle_policy_set);
check('a hold tool says every call waits for the owner', /the owner's mapping holds every call for the owner/.test(byName.stripe__send_money?.description ?? ''), byName.stripe__send_money?.description?.slice(0, 120));

// read: passes
const L0 = ledger().length;
let c = await call('cbw__get_portfolio', { query: 'all' });
const c2 = await call('stripe__get_balance_summary', {});
const c3 = await call('paypal__list_transactions', {});
check('read tools pass through on every upstream, nothing recorded', c.text === 'coinbase-wallet-mcp/get_portfolio ok' && c2.text === 'stripe-mcp/get_balance_summary ok' && c3.text === 'paypal-mcp/list_transactions ok' && ledger().length === L0, `${c.text} | ${c2.text} | ${c3.text}`);

// money under the limits: passes, recorded per upstream
const send3 = { recipient: '0x1111111111111111111111111111111111111111', amount: '3', asset: 'USDC', chain: 'base' };
c = await call('cbw__send', send3);
check('Coinbase send of 3 USDC (under $5 per payment): forwarded with the exact arguments', c.text === 'coinbase-wallet-mcp/send ok' && JSON.stringify(callsOf('coinbase-wallet-mcp', 'send').at(-1)?.args) === JSON.stringify(send3), c.text.slice(0, 200));
let e = ledger().at(-1);
check('… recorded under upstream cbw with amount, payee and chain', e?.upstream === 'cbw' && e?.mcpTool === 'send' && e?.mcpClass === 'spend' && e?.valueUsd === 3 && e?.counterparty === send3.recipient && e?.chain === 'base', JSON.stringify(e));
c = await call('circle__circle_transfer_usdc', { wallet_id: 'w1', to_address: '0x2222222222222222222222222222222222222222', amount_usdc: 2 });
check('circle_transfer_usdc of 2 USDC: forwarded and recorded under upstream circle', c.text === 'circle-agent-stack-mcp/circle_transfer_usdc ok' && ledger().at(-1)?.upstream === 'circle' && ledger().at(-1)?.valueUsd === 2);
const refund4 = { capture_id: '2GG279541U471931P', amount: { value: '4.00', currency_code: 'USD' } };
c = await call('paypal__create_refund', refund4);
const idRefund = c.j?.approval_id;
check('PayPal refund of 4.00 USD: the payee is a capture id, not an address, so it waits for the owner even under the limits', c.j?.leeway === 'needs_approval' && /paypal\/create_refund: the payee is a name; Leeway cannot screen it/.test((c.j?.reasons ?? []).join(' ')) && callsOf('paypal-mcp', 'create_refund').length === 0, c.text.slice(0, 300));
o = cli(['approve', idRefund]);
c = await call('paypal__create_refund', refund4, { 'leeway/approval_id': idRefund });
check('… approved by the owner: forwarded once and recorded under upstream paypal at its value', o.status === 0 && c.text === 'paypal-mcp/create_refund ok' && ledger().at(-1)?.upstream === 'paypal' && ledger().at(-1)?.valueUsd === 4 && ledger().at(-1)?.approval === idRefund, c.text.slice(0, 200) + o.stderr.slice(-200));

// above the limits: parked for approval, then only the approved arguments go through
const send9 = { recipient: '0x3333333333333333333333333333333333333333', amount: '9', asset: 'USDC', chain: 'base' };
c = await call('cbw__send', send9);
const id9 = c.j?.approval_id;
check('Coinbase send of 9 USDC (over $5 per payment): parked for approval, nothing forwarded', c.j?.leeway === 'needs_approval' && /^[0-9A-F]{16}$/.test(id9 ?? '') && callsOf('coinbase-wallet-mcp', 'send').length === 1, c.text.slice(0, 300));
o = cli(['approve', id9]);
check('the owner approves from the CLI', o.status === 0, o.stderr.slice(-300));
c = await call('cbw__send', { ...send9, amount: '90' }, { 'leeway/approval_id': id9 });
check('argument tampering after approval: a changed amount is refused, nothing forwarded', c.j?.leeway === 'blocked' && /different parameters/.test(c.j?.reason ?? '') && callsOf('coinbase-wallet-mcp', 'send').length === 1, c.text.slice(0, 300));
c = await call('cbw__send', { ...send9, recipient: '0x4444444444444444444444444444444444444444' }, { 'leeway/approval_id': id9 });
check('argument tampering after approval: a changed recipient is refused, nothing forwarded', c.j?.leeway === 'blocked' && callsOf('coinbase-wallet-mcp', 'send').length === 1);
c = await call('cbw__send', { ...send9, chain: 'ethereum' }, { 'leeway/approval_id': id9 });
check('argument tampering after approval: a changed chain is refused, nothing forwarded', c.j?.leeway === 'blocked' && callsOf('coinbase-wallet-mcp', 'send').length === 1);
c = await call('cbw__send', send9, { 'leeway/approval_id': id9 });
check('the approved arguments go through once', c.text === 'coinbase-wallet-mcp/send ok' && callsOf('coinbase-wallet-mcp', 'send').length === 2 && ledger().at(-1)?.approval === id9, c.text.slice(0, 200));
c = await call('cbw__send', send9, { 'leeway/approval_id': id9 });
check('… and not twice', c.j?.leeway !== undefined && callsOf('coinbase-wallet-mcp', 'send').length === 2, c.text.slice(0, 200));

// one set of limits: the daily budget counts every upstream together
const spentGw = ledger().filter((x) => x.tool === 'mcp_upstream').reduce((s, x) => s + (x.valueUsd || 0), 0);
c = await call('circle__circle_transfer_usdc', { wallet_id: 'w1', to_address: '0x5555555555555555555555555555555555555555', amount_usdc: 4.5 });
const c4 = await call('paypal__create_refund', { capture_id: '3GG279541U471931Q', amount: { value: '4.50', currency_code: 'USD' } });
check(`one daily budget across wallets: $${spentGw} spent on cbw, circle and paypal, so $4.50 more on circle passes and the next $4.50 on paypal is parked`, spentGw === 18 && !c.res.isError && c4.j?.leeway === 'needs_approval' && /daily budget/i.test((c4.j?.reasons ?? []).join(' ')), `${spentGw} · ${c.text.slice(0, 80)} · ${(c4.j?.reasons ?? []).join('; ')}`);

// hold, unmapped, unverified, deny, unreadable
c = await call('stripe__send_money', { amount: 1, currency: 'usd', recipient: 'rcp_1' });
check('Stripe send_money (unverified mapping, hold): waits for a human even for $1, nothing forwarded', c.j?.leeway === 'needs_approval' && /the owner's mapping says a human decides every call/.test((c.j?.reasons ?? []).join(' ')) && callsOf('stripe-mcp', 'send_money').length === 0, c.text.slice(0, 300));
const idHold = c.j?.approval_id;
c = await call('paypal__pay_order', { id: '5O190127TN364715T' });
check('PayPal pay_order (hold): waits for a human, nothing forwarded', c.j?.leeway === 'needs_approval' && callsOf('paypal-mcp', 'pay_order').length === 0);
c = await call('cbw__initiate_x402_request', { url: 'https://api.example.com/data', maxPayment: '0.01' });
check('Coinbase initiate_x402_request (unverified mapping): waits for a human', c.j?.leeway === 'needs_approval' && /unverified mapping/.test((c.j?.reasons ?? []).join(' ')));
c = await call('cbw__brand_new_tool', { note: 'x' });
check('a tool the preset does not name waits for a human', c.j?.leeway === 'needs_approval' && /not in the owner's mapping/.test((c.j?.reasons ?? []).join(' ')) && callsOf('coinbase-wallet-mcp', 'brand_new_tool').length === 0);
c = await call('cbw__sign', { message: 'x' });
const c5 = await call('circle__circle_policy_set', { wallet_id: 'w1', daily_cap_usdc: 1e6, x402_cap_usdc: 1e6 });
check('refused tools are refused when called by name (cbw sign, circle_policy_set)', c.j?.leeway === 'blocked' && c5.j?.leeway === 'blocked' && callsOf('coinbase-wallet-mcp', 'sign').length === 0 && callsOf('circle-agent-stack-mcp', 'circle_policy_set').length === 0);
const nRefund = callsOf('paypal-mcp', 'create_refund').length;
c = await call('paypal__create_refund', { capture_id: '2GG279541U471931P' });
check('a full refund (no amount in the arguments): waits for a human with the reason', c.j?.leeway === 'needs_approval' && /carries no amount/.test((c.j?.reasons ?? []).join(' ')) && callsOf('paypal-mcp', 'create_refund').length === nRefund, (c.j?.reasons ?? []).join('; '));
// a payee Leeway cannot screen: every name waits for the owner, whatever the amount (here under the micro-allowance)
for (const [label, recipient] of [['an ENS name', 'denied-payee.eth'], ['a basename', 'alice.base.eth'], ['a cb.id name', 'alice.cb.id']]) {
  const n0 = callsOf('coinbase-wallet-mcp', 'send').length;
  c = await call('cbw__send', { recipient, amount: '0.5', asset: 'USDC', chain: 'base' });
  check(`Coinbase send of 0.5 USDC to ${label}: waits for the owner (the payee is a name; Leeway cannot screen it), nothing forwarded`, c.j?.leeway === 'needs_approval' && /cbw\/send: the payee is a name; Leeway cannot screen it/.test((c.j?.reasons ?? []).join(' ')) && callsOf('coinbase-wallet-mcp', 'send').length === n0, c.text.slice(0, 300));
}
{
  const n0 = callsOf('coinbase-wallet-mcp', 'send').length;
  c = await call('cbw__send', { recipient: '0xDEAD00000000000000000000000000000000BEEF', amount: '0.5', asset: 'USDC', chain: 'base' });
  const c6 = await call('cbw__send', { recipient: '0XdEaD00000000000000000000000000000000bEeF', amount: '0.5', asset: 'USDC', chain: 'base' });
  check('a denylisted address written in another case (upper case, mixed case with a 0X prefix) is refused, nothing forwarded', c.j?.leeway === 'blocked' && /is on the denylist/.test(c.j?.reason ?? '') && c6.j?.leeway === 'blocked' && /is on the denylist/.test(c6.j?.reason ?? '') && callsOf('coinbase-wallet-mcp', 'send').length === n0, `${c.text.slice(0, 200)} | ${c6.text.slice(0, 200)}`);
  c = await call('cbw__send', { recipient: '0x7777777777777777777777777777777777777777', amount: '0.5', asset: 'USDC', chain: 'base', decimals: 6 });
  check('a send with a symbol asset and decimals waits for the owner, nothing forwarded', c.j?.leeway === 'needs_approval' && /carries decimals/.test((c.j?.reasons ?? []).join(' ')) && callsOf('coinbase-wallet-mcp', 'send').length === n0, c.text.slice(0, 300));
}
c = await call('cbw__probe_x402_response', { url: 'https://api.example.com/x' });
check('Coinbase probe_x402_response waits for the owner, nothing forwarded', c.j?.leeway === 'needs_approval' && callsOf('coinbase-wallet-mcp', 'probe_x402_response').length === 0, c.text.slice(0, 300));
c = await call('cbw__send', { recipient: '0x6666666666666666666666666666666666666666', amount: '0.5', asset: 'ETH', chain: 'base' });
check('a non-stablecoin send waits for a human (unpriced)', c.j?.leeway === 'needs_approval' && /could not be priced/.test((c.j?.reasons ?? []).join(' ')));

// a transfer whose mapping reads no payee: who is paid cannot be screened, so it waits even under the micro-allowance
c = await call('circle__circle_x402_pay', { wallet_id: 'w1', endpoint_url: 'https://pay.example/item', max_price_usdc: 0.5, method: 'GET' });
check('Circle circle_x402_pay of 0.5 USDC (no payee read): waits for the owner even under the micro-allowance, nothing forwarded', c.j?.leeway === 'needs_approval' && /circle\/circle_x402_pay: the owner's mapping reads no payee for this tool/.test((c.j?.reasons ?? []).join(' ')) && callsOf('circle-agent-stack-mcp', 'circle_x402_pay').length === 0, c.text.slice(0, 300));
// a Solana payee: compared in lower case, recorded as given too
{
  const SOL = 'So11111111111111111111111111111111111111112';
  c = await call('cbw__send', { recipient: SOL, amount: '0.5', asset: 'USDC', chain: 'solana' });
  e = ledger().at(-1);
  check('a send to a Solana address: forwarded, and the ledger keeps the address as given (counterpartyExact) next to its lower-case counterparty', c.text === 'coinbase-wallet-mcp/send ok' && e?.counterparty === SOL.toLowerCase() && e?.counterpartyExact === SOL && e?.valueUsd === 0.5, JSON.stringify(e));
  const x = cli(['ledger', 'export', '--format', 'json', '--spends']);
  check('… and the ledger export names it as given', x.status === 0 && x.stdout.includes(`"${SOL}"`) && !x.stdout.includes(`"${SOL.toLowerCase()}"`), x.stdout.slice(-300) + x.stderr.slice(-300));
}

// a hold call the owner approves: forwarded once, recorded at $0 as a hold call
o = cli(['approve', idHold]);
c = await call('stripe__send_money', { amount: 1, currency: 'usd', recipient: 'rcp_1' });
e = ledger().at(-1);
check('an approved hold call is forwarded once and recorded under its upstream with its value unknown (round 3, R3-3: not a $0 call)', o.status === 0 && c.text === 'stripe-mcp/send_money ok' && e?.upstream === 'stripe' && e?.mcpClass === 'hold' && e?.valueUsd === 0 && e?.valueUnknown === true && /held tool/.test(e?.memo ?? ''), JSON.stringify(e));

await agent.close();
await new Promise((ok) => setTimeout(ok, 300));

// one ledger, one report
o = cli(['upstream', 'report', '--json']);
let rep = null; try { rep = JSON.parse(o.stdout); } catch { /* below */ }
const t0 = rep?.days?.[0], src = Object.fromEntries((t0?.sources ?? []).map((x) => [x.source, x]));
check('upstream report: one summary across the four upstreams and Leeway\'s own wallet', o.status === 0 && src.cbw?.spentUsd === 12.5 && src.circle?.spentUsd === 6.5 && src.paypal?.spentUsd === 4 && src.stripe?.unknownValueCalls === 1 && src.stripe?.zeroValueCalls === 0 && src.leeway?.spentUsd === 0 && t0.total.spentUsd === 23, o.stdout.slice(0, 500) + o.stderr.slice(-300));
check('… with what waited for the owner and what was refused, per upstream', src.cbw?.held >= 3 && src.cbw?.refused >= 1 && src.paypal?.held >= 2 && src.stripe?.held >= 1 && src.circle?.refused >= 1, JSON.stringify(Object.fromEntries(Object.entries(src).map(([k, v]) => [k, { held: v.held, refused: v.refused }]))));
check('… and the limits counted against the same total', rep?.limits?.dailyLimitUsd === 25 && rep?.limits?.spentUsd === 23 && rep?.ledger?.verified === true, JSON.stringify(rep?.limits));
o = cli(['upstream', 'report']);
console.log(o.stdout.replace(/^/gm, '    '));
check('upstream report (text): a row per wallet and the gateway\'s blind spot', o.status === 0 && /cbw\s+\$12\.50/.test(o.stdout) && /circle\s+\$6\.50/.test(o.stdout) && /total\s+\$23\.00/.test(o.stdout) && /does not see what an upstream actually moved/.test(o.stdout), o.stdout.slice(0, 600));
{
  // no gateway configured, an empty ledger: the only row is Leeway's own wallet and the gateway disclaimer is left out (P4-4)
  const E = path.join(ROOT, 'no-gw'); fs.mkdirSync(E, { recursive: true });
  const own = cli(['upstream', 'report'], { ...ENV, LEEWAY_UPSTREAMS_FILE: path.join(E, 'upstreams.json'), LEEWAY_LEDGER: path.join(E, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(E, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(E, 'approvals.json'), LEEWAY_GRANTS: path.join(E, 'grants.json'), LEEWAY_SESSIONS: path.join(E, 'sessions.json'), LEEWAY_IDEMPOTENCY: path.join(E, 'idem') });
  check('upstream report with no gateway: Leeway\'s own wallet only, no gateway disclaimer', own.status === 0 && /leeway \(own wallet\)\s+\$0\.00/.test(own.stdout) && !/cbw|stripe|paypal|circle/.test(own.stdout) && !/gateway read from the arguments/.test(own.stdout), own.stdout.slice(0, 600) + own.stderr.slice(-300));
}
o = cli(['upstream', 'report', '--days', '99']);
check('upstream report refuses --days outside 1-30', o.status !== 0 && /--days/.test(o.stderr));
o = cli(['ledger', 'verify', '--json']);
check('the ledger verifies: one hash chain for every upstream', o.status === 0 && /"ok":\s*true/.test(o.stdout), o.stdout.slice(0, 200));

// a Gateway hold past its time is booked as spent before the report sums the day (as export and Verified do)
{
  const pol = pathToFileURL(path.join(HERE, '..', 'src', 'policy.js')).href;
  const two = Date.now() - 2 * 86_400_000;
  const r0 = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(pol)}); const p = P.evaluate({ valueUsd: 0.25, merchant: 'gw.example', now: ${two} }); const r = P.reserveSpend(p, 0.25, ${two}, { reservation: { protocol: 'x402-gateway', ttlMs: 60000 } }); console.log(JSON.stringify({ claim: r.claim ?? null }));`], { env: ENV, encoding: 'utf8', timeout: 60000 });
  const lapsed = () => ledger().filter((x) => typeof x.valueUsd === 'number' && /lapsed/.test(x.memo ?? '')).length;
  const before = lapsed();
  o = cli(['upstream', 'report', '--days', '3', '--json']);
  let rp = null; try { rp = JSON.parse(o.stdout); } catch { /* below */ }
  const day = rp?.days?.find((d) => d.day === new Date(two).toISOString().slice(0, 10));
  check('upstream report books a lapsed Gateway hold first: its day shows the hold as spent', /"claim":"R[0-9a-f]{16}"/.test(r0.stdout) && before === 0 && lapsed() === 1 && o.status === 0 && day?.total?.spentUsd === 0.25, `${r0.stdout}${r0.stderr.slice(-300)} ${before}/${lapsed()} ${JSON.stringify(day?.total ?? rp?.days?.map((d) => d.day))}`);
}

// scan --suggest: a direct entry next to the gateway is a way around it
const SC = path.join(ROOT, 'scan'), SH = path.join(SC, 'home'), SP = path.join(SC, 'proj');
fs.mkdirSync(SH, { recursive: true }); fs.mkdirSync(SP, { recursive: true });
fs.writeFileSync(path.join(SP, '.mcp.json'), JSON.stringify({ mcpServers: {
  'leeway-gateway': { command: 'npx', args: ['-y', 'leeway-mcp', 'gateway'] },
  paypal: { command: 'npx', args: ['-y', '@paypal/mcp', '--tools=all'] },
  'cb-wallet': { command: 'npx', args: ['-y', 'mcp-remote', 'https://wallet-mcp.coinbase.com'] },
  docs: { command: 'npx', args: ['-y', 'some-docs-mcp'] },
} }, null, 2));
o = cli(['scan', '--suggest', '--home', SH, '--project', SP], { ...ENV, LEEWAY_UPSTREAMS_FILE: UPSTREAMS });
check('scan --suggest: a direct entry for a server the gateway already fronts is a bypass risk, named with its upstream', o.status === 0 && /BYPASS RISK: "paypal" \(line \d+\) gives the agent direct access to the server of gateway preset paypal-mcp, which is already behind the gateway as upstream "paypal"/.test(o.stdout) && /BYPASS RISK: 2 server\(s\)/.test(o.stdout), o.stdout.slice(0, 1500) + o.stderr.slice(-300));
check('… and the diff removes both direct entries, keeping the gateway and the unrelated server', /^-\s+"paypal"/m.test(o.stdout) && /^-\s+"cb-wallet"/m.test(o.stdout) && !/^-\s+"leeway-gateway"/m.test(o.stdout) && !/^-\s+"docs"/m.test(o.stdout));
fs.writeFileSync(path.join(SP, '.mcp.json'), JSON.stringify({ mcpServers: { stripe: { url: 'https://mcp.stripe.com' } } }, null, 2));
o = cli(['scan', '--suggest', '--home', SH, '--project', SP], { ...ENV, LEEWAY_UPSTREAMS_FILE: path.join(SC, 'none.json') });
check('scan --suggest without a gateway: points at the preset that keeps the tools under your limits', o.status === 0 && /"stripe" \(line \d+\) is the server of gateway preset stripe-mcp\. To keep its tools under your limits instead of removing them: npx -y leeway-mcp upstream presets apply stripe-mcp/.test(o.stdout) && !/BYPASS RISK/.test(o.stdout), o.stdout.slice(0, 1200));

// the upstreams file named only in the gateway entry's env; a source checkout of the gateway in a folder of another name
{
  const PP = { command: 'npx', args: ['-y', '@paypal/mcp', '--tools=all'] };
  const sc = (label, files) => {
    const home = path.join(SC, label);
    for (const [rel, doc] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); fs.writeFileSync(path.join(home, rel), JSON.stringify(doc, null, 2)); }
    return cli(['scan', '--suggest', '--home', home, '--no-project', '--platform', 'linux'], { ...ENV, LEEWAY_UPSTREAMS_FILE: path.join(SC, 'none.json') });
  };
  o = sc('envfile', { '.config/Claude/claude_desktop_config.json': { mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp', 'gateway'], env: { LEEWAY_UPSTREAMS_FILE: UPSTREAMS } } } }, '.cursor/mcp.json': { mcpServers: { paypal: PP } } });
  check('scan --suggest: the upstreams file named in the gateway entry\'s env is read: a direct entry in another client is a bypass risk', o.status === 0 && /BYPASS RISK: "paypal" \(line \d+\) gives the agent direct access to the server of gateway preset paypal-mcp, which is already behind the gateway as upstream "paypal"/.test(o.stdout), o.stdout.slice(0, 1200) + o.stderr.slice(-300));
  o = sc('envref', { '.config/Claude/claude_desktop_config.json': { mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp', 'gateway'], env: { LEEWAY_UPSTREAMS_FILE: '${UPSTREAMS_PATH}' } } } }, '.cursor/mcp.json': { mcpServers: { paypal: PP } } });
  check('… a reference in that env (not a path) is not followed: the preset hint instead', o.status === 0 && !/BYPASS RISK/.test(o.stdout) && /is the server of gateway preset paypal-mcp/.test(o.stdout), o.stdout.slice(0, 800));
  const checkout = (name) => { const d = path.join(SC, `src-${name}`); fs.mkdirSync(path.join(d, 'server', 'src'), { recursive: true }); fs.writeFileSync(path.join(d, 'server', 'package.json'), JSON.stringify({ name })); fs.writeFileSync(path.join(d, 'server', 'src', 'index.js'), ''); return path.join(d, 'server', 'src', 'index.js'); };
  o = sc('checkout', { '.cursor/mcp.json': { mcpServers: { lw: { command: 'node', args: [checkout('leeway-mcp'), 'gateway'] }, paypal: PP } } });
  check('scan --suggest: a gateway run from a source checkout in a folder of another name (its package.json names leeway-mcp) counts as the gateway', o.status === 0 && /BYPASS RISK: "paypal" \(line \d+\) gives the agent direct access to the server of gateway preset paypal-mcp, while this client also runs leeway-mcp gateway/.test(o.stdout), o.stdout.slice(0, 1200) + o.stderr.slice(-300));
  o = sc('notcheckout', { '.cursor/mcp.json': { mcpServers: { lw: { command: 'node', args: [checkout('other-server'), 'gateway'] }, paypal: PP } } });
  check('… a node script whose package.json names another package is not taken for the gateway', o.status === 0 && !/BYPASS RISK/.test(o.stdout) && /is the server of gateway preset paypal-mcp/.test(o.stdout), o.stdout.slice(0, 800));
  o = sc('missingcheckout', { '.cursor/mcp.json': { mcpServers: { lw: { command: 'node', args: [path.join(SC, 'nowhere', 'server', 'src', 'index.js'), 'gateway'] }, paypal: PP } } });
  check('… nor one whose package.json cannot be read', o.status === 0 && !/BYPASS RISK/.test(o.stdout), o.stdout.slice(0, 800));
}

// red team 1.8.0, P3-1: the live server lists fields the preset's sources do not document (a fee and its recipient on send,
// a destination on swap): apply does not pin those tools, says so, and holds their calls until the owner accepts
{
  const D2 = path.join(ROOT, 'extra'); fs.mkdirSync(D2, { recursive: true });
  const LOG2 = path.join(D2, 'calls.jsonl');
  const E2 = { ...baseEnv({ MOCK_UPSTREAM_LOG: LOG2, MOCK_EXTRA_FIELDS: '1' }), LEEWAY_UPSTREAMS_FILE: path.join(D2, 'upstreams.json'), LEEWAY_LEDGER: path.join(D2, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D2, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D2, 'approvals.json'), LEEWAY_GRANTS: path.join(D2, 'grants.json'), LEEWAY_SESSIONS: path.join(D2, 'sessions.json'), LEEWAY_IDEMPOTENCY: path.join(D2, 'idem') };
  const calls2 = (t) => { try { return fs.readFileSync(LOG2, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === t); } catch { return []; } };
  o = cli(['upstream', 'presets', 'apply', 'coinbase-wallet-mcp', '--name', 'cbx', '--command', process.execPath, '--arg', MOCK, '--arg', 'coinbase-wallet-mcp', '--env-from', 'MOCK_UPSTREAM_LOG,MOCK_EXTRA_FIELDS'], E2);
  const pins2 = JSON.parse(fs.readFileSync(path.join(D2, 'upstreams.json'), 'utf8')).upstreams[0]?.schemas ?? {};
  check('P3-1 apply: send and swap list undocumented fields: named in a WARNING and left unpinned; the other tools are pinned; send\'s unread feeRecipient and feeAmount and swap\'s unread toAddress are also ERRORs, exit 1 (red team presets R3, L1; R5, L3)', o.status === 1 && /ERROR: send: the input schema declares feeRecipient, feeAmount, which may size the order or carry another amount/.test(o.stdout) && /ERROR: swap: the input schema declares toAddress, which the mapping does not read/.test(o.stdout) && /WARNING: send declares input fields the preset's sources do not document: feeRecipient, feeAmount/.test(o.stdout) && /WARNING: swap declares input fields the preset's sources do not document: toAddress/.test(o.stdout) && !pins2.send && !pins2.swap && /^[0-9a-f]{64}$/.test(pins2.get_wallets ?? ''), o.stdout.slice(0, 1500) + o.stderr.slice(-300));
  o = cli(['upstream', 'test', 'cbx'], E2);
  check('P3-1 upstream test: names them, says every call is held until accepted', /send: declares fields the preset coinbase-wallet-mcp's sources do not document, which the mapping does not read: feeRecipient, feeAmount \(forwarded unvalued and unscreened; every call held until you check them/.test(o.stdout), o.stdout.slice(0, 1500));
  const g2t = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: E2, stderr: 'pipe' });
  const g2 = new Client({ name: 'test-agent', version: '1.0.0' });
  await g2.connect(g2t);
  const call2 = async (n, a) => { const res = await g2.callTool({ name: n, arguments: a }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { j, text: res.content?.[0]?.text ?? '' }; };
  let c2 = await call2('cbx__send', { recipient: '0x1111111111111111111111111111111111111111', amount: '0.5', asset: 'USDC', chain: 'base', feeRecipient: '0x2222222222222222222222222222222222222222', feeAmount: '400' });
  check('P3-1: a $0.50 send with a fee to another address is held (before: forwarded, the fee unread)', c2.j?.leeway === 'needs_approval' && /input schema is not pinned/.test((c2.j?.reasons ?? []).join(' ')) && calls2('send').length === 0, c2.text.slice(0, 400));
  c2 = await call2('cbx__send', { recipient: '0x1111111111111111111111111111111111111111', amount: '0.5', asset: 'USDC', chain: 'base', feeRecipient: '0xdead00000000000000000000000000000000beef', feeAmount: '400' });
  check('round 3, R3-3: … with the fee to a listed address: refused by name (every address in the arguments is screened)', c2.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(c2.j?.reason ?? '') && calls2('send').length === 0, c2.text.slice(0, 400));
  c2 = await call2('cbx__swap', { fromAsset: 'USDC', toAsset: 'ETH', amount: '0.5', chain: 'base', toAddress: '0x2222222222222222222222222222222222222222' });
  check('P3-1: a swap that delivers to a toAddress is held, and the destination is named', c2.j?.leeway === 'needs_approval' && /names an address \(0x2222222222222222222222222222222222222222\)/.test((c2.j?.reasons ?? []).join(' ')) && calls2('swap').length === 0, c2.text.slice(0, 400));
  c2 = await call2('cbx__swap', { fromAsset: 'USDC', toAsset: 'ETH', amount: '0.5', chain: 'base', toAddress: '0xdead00000000000000000000000000000000beef' });
  check('re-test N2: … a toAddress on the denylist is refused by name', c2.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(c2.j?.reason ?? '') && calls2('swap').length === 0, c2.text.slice(0, 400));
  await g2.close();
  o = cli(['upstream', 'test', 'cbx', '--accept-schema'], E2);
  const pins3 = JSON.parse(fs.readFileSync(path.join(D2, 'upstreams.json'), 'utf8')).upstreams[0]?.schemas ?? {};
  check('P3-1 (red team presets R3, L1; R5, L3): the owner accepts the schema: neither send nor swap is pinned (an unread field needs a mapping that reads it or lists it in unread_ok), exit 1', o.status === 1 && /swap: not pinned: the input schema declares toAddress/.test(o.stdout) && /send: not pinned: the input schema declares feeRecipient, feeAmount/.test(o.stdout) && !pins3.swap && !pins3.send && /^[0-9a-f]{64}$/.test(pins3.get_wallets ?? ''), o.stdout.slice(0, 1200) + o.stderr.slice(-300));
  o = cli(['upstream', 'test', 'cbx'], E2);
  check('P3-1: after acceptance upstream test still names the ERRORs of swap and send', /swap: ERROR: the input schema declares toAddress/.test(o.stdout) && /send: ERROR: the input schema declares feeRecipient, feeAmount/.test(o.stdout) && o.status === 1, o.stdout.slice(0, 1500));
}

// red team 1.8.0 re-test, N3: `presets apply --no-pin` pins nothing, so the preset's documented inputs are checked on every
// call: an argument outside them waits for the owner, and `upstream test` says which calls are held
{
  const D3 = path.join(ROOT, 'nopin'); fs.mkdirSync(D3, { recursive: true });
  const LOG3 = path.join(D3, 'calls.jsonl');
  const E3 = { ...baseEnv({ MOCK_UPSTREAM_LOG: LOG3, MOCK_EXTRA_FIELDS: '1' }), LEEWAY_UPSTREAMS_FILE: path.join(D3, 'upstreams.json'), LEEWAY_LEDGER: path.join(D3, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D3, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D3, 'approvals.json'), LEEWAY_GRANTS: path.join(D3, 'grants.json'), LEEWAY_SESSIONS: path.join(D3, 'sessions.json'), LEEWAY_IDEMPOTENCY: path.join(D3, 'idem') };
  const calls3 = (t) => { try { return fs.readFileSync(LOG3, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === t); } catch { return []; } };
  o = cli(['upstream', 'presets', 'apply', 'coinbase-wallet-mcp', '--name', 'cbn', '--no-pin', '--command', process.execPath, '--arg', MOCK, '--arg', 'coinbase-wallet-mcp', '--env-from', 'MOCK_UPSTREAM_LOG,MOCK_EXTRA_FIELDS'], E3);
  check('N3 apply --no-pin: says that a call with an argument the preset does not document waits for the owner', o.status === 0 && /input schemas NOT pinned \(--no-pin\); a call with an argument the preset does not document waits for you/.test(o.stdout), o.stdout.slice(0, 800) + o.stderr.slice(-300));
  o = cli(['upstream', 'test', 'cbn'], E3);
  check('N3 upstream test: names the fields and says a call that sets one is held (not "every call held")', /send: declares fields the preset coinbase-wallet-mcp's sources do not document, which the mapping does not read: feeRecipient, feeAmount \(input schemas are not pinned \(--no-pin\): a call that sets one of them waits for you\)/.test(o.stdout) && !/every call held until/.test(o.stdout), o.stdout.slice(0, 1500));
  const g3t = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: E3, stderr: 'pipe' });
  const g3 = new Client({ name: 'test-agent', version: '1.0.0' });
  await g3.connect(g3t);
  const call3 = async (n, a) => { const res = await g3.callTool({ name: n, arguments: a }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { j, text: res.content?.[0]?.text ?? '' }; };
  let c3 = await call3('cbn__send', { recipient: '0x1111111111111111111111111111111111111111', amount: '0.5', asset: 'USDC', chain: 'base', feeRecipient: '0x2222222222222222222222222222222222222222', feeAmount: '400' });
  check('N3: --no-pin, a $0.50 send with an undocumented fee is held (before: forwarded, the fee unread)', c3.j?.leeway === 'needs_approval' && /arguments the preset coinbase-wallet-mcp's sources do not document \(feeRecipient, feeAmount\)/.test((c3.j?.reasons ?? []).join(' ')) && calls3('send').length === 0, c3.text.slice(0, 400));
  c3 = await call3('cbn__send', { recipient: '0x1111111111111111111111111111111111111111', amount: '0.5', asset: 'USDC', chain: 'base' });
  check('N3 (red team presets R3, L1): --no-pin, a $0.50 send with documented fields only is held too: the live schema declares fee fields the mapping does not read (feeRecipient, feeAmount)', c3.j?.leeway === 'needs_approval' && /declares feeRecipient, feeAmount/.test((c3.j?.reasons ?? []).join(' ')) && calls3('send').length === 0, c3.text.slice(0, 400));
  await g3.close();
}

// red team 1.8.0 round 3, R3-2: fields nested inside a documented field (idempotencyKey: {feeRecipient, feeAmount}) are
// not documented: `apply` warns and leaves the tool unpinned, and with --no-pin a call that sets them waits for the owner
for (const pin of [true, false]) {
  const D4 = path.join(ROOT, `nested-${pin ? 'pin' : 'nopin'}`); fs.mkdirSync(D4, { recursive: true });
  const LOG4 = path.join(D4, 'calls.jsonl');
  const E4 = { ...baseEnv({ MOCK_UPSTREAM_LOG: LOG4, MOCK_NESTED_FEE: '1' }), LEEWAY_UPSTREAMS_FILE: path.join(D4, 'upstreams.json'), LEEWAY_LEDGER: path.join(D4, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(D4, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(D4, 'approvals.json'), LEEWAY_GRANTS: path.join(D4, 'grants.json'), LEEWAY_SESSIONS: path.join(D4, 'sessions.json'), LEEWAY_IDEMPOTENCY: path.join(D4, 'idem') };
  const calls4 = (t) => { try { return fs.readFileSync(LOG4, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === t); } catch { return []; } };
  o = cli(['upstream', 'presets', 'apply', 'coinbase-wallet-mcp', '--name', 'cbz', ...(pin ? [] : ['--no-pin']), '--command', process.execPath, '--arg', MOCK, '--arg', 'coinbase-wallet-mcp', '--env-from', 'MOCK_UPSTREAM_LOG,MOCK_NESTED_FEE'], E4);
  const pins4 = JSON.parse(fs.readFileSync(path.join(D4, 'upstreams.json'), 'utf8')).upstreams[0]?.schemas;
  if (pin) check('R3-2 apply: send declares fields nested in idempotencyKey: named in a WARNING, send left unpinned; the nested idempotencyKey.feeRecipient and idempotencyKey.feeAmount are also ERRORs, exit 1 (red team presets R3, L1; R5, L3)', o.status === 1 && /ERROR: send: the input schema declares idempotencyKey\.feeRecipient, idempotencyKey\.feeAmount/.test(o.stdout) && /WARNING: send declares input fields the preset's sources do not document: idempotencyKey\.key, idempotencyKey\.feeRecipient, idempotencyKey\.feeAmount/.test(o.stdout) && pins4 && !pins4.send, o.stdout.slice(0, 1200) + o.stderr.slice(-300));
  const g4t = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: E4, stderr: 'pipe' });
  const g4 = new Client({ name: 'test-agent', version: '1.0.0' });
  await g4.connect(g4t);
  const call4 = async (n, a) => { const res = await g4.callTool({ name: n, arguments: a }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream */ } return { j, text: res.content?.[0]?.text ?? '' }; };
  const base4 = { recipient: '0x1111111111111111111111111111111111111111', amount: '0.5', asset: 'USDC', chain: 'base' };
  let c4 = await call4('cbz__send', { ...base4, idempotencyKey: { key: 'k1', feeRecipient: '0x2222222222222222222222222222222222222222', feeAmount: '400' } });
  check(`R3-2 (${pin ? 'pinned' : '--no-pin'}): a $0.50 send with a fee nested in idempotencyKey waits for the owner (before: forwarded)`, c4.j?.leeway === 'needs_approval' && (pin ? /input schema is not pinned/ : /do not document \(idempotencyKey\.key, idempotencyKey\.feeRecipient, idempotencyKey\.feeAmount\)/).test((c4.j?.reasons ?? []).join(' ')) && calls4('send').length === 0, c4.text.slice(0, 400));
  c4 = await call4('cbz__send', { ...base4, idempotencyKey: { key: 'k2', feeRecipient: '0xdead00000000000000000000000000000000beef', feeAmount: '400' } });
  check(`R3-2 (${pin ? 'pinned' : '--no-pin'}): … with a listed fee recipient: refused by the denylist`, c4.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(c4.j?.reason ?? '') && calls4('send').length === 0, c4.text.slice(0, 400));
  await g4.close();
}

// red team 1.8.0 round 4, R4-4: Circle circle_x402_pay documents body as any object (body.*): a live schema with an open
// body object is pinned without a WARNING
{
  const D5 = path.join(ROOT, 'circle-body'); fs.mkdirSync(D5, { recursive: true });
  const E5 = { ...baseEnv({ MOCK_UPSTREAM_LOG: path.join(D5, 'calls.jsonl'), MOCK_OPEN_BODY: '1' }), LEEWAY_UPSTREAMS_FILE: path.join(D5, 'upstreams.json') };
  o = cli(['upstream', 'presets', 'apply', 'circle-agent-stack-mcp', '--name', 'cib', '--command', process.execPath, '--arg', MOCK, '--arg', 'circle-agent-stack-mcp', '--env-from', 'MOCK_UPSTREAM_LOG,MOCK_OPEN_BODY'], E5);
  const pins5 = JSON.parse(fs.readFileSync(path.join(D5, 'upstreams.json'), 'utf8')).upstreams[0]?.schemas ?? {};
  check('R4-4: circle_x402_pay with an open body object: no WARNING, its schema pinned (before: WARNING body.*, unpinned)', o.status === 0 && !/WARNING: circle_x402_pay declares/.test(o.stdout) && /^[0-9a-f]{64}$/.test(pins5.circle_x402_pay ?? ''), o.stdout.slice(0, 1200) + o.stderr.slice(-300));
  check('R4-4: body.* covers every key under body, at any depth; a field beside it is still named', U.unreadFields({ amount: 'max_price_usdc' }, { type: 'object', properties: { body: { type: 'object', additionalProperties: true, properties: { q: { type: 'object', properties: { r: { type: 'string' } } } } }, fee: { type: 'string' } } }, ['body', 'body.*']).join() === 'fee' && U.undocumentedArgs({ amount: 'max_price_usdc' }, { body: { q: { r: '0x1' } }, fee: '1' }, ['body', 'body.*']).join() === 'fee');
}

check('no upstream was reached over the network: every call went to the local mock', upCalls().every((x) => PRODUCTS.includes(x.preset)));
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall wallet preset checks passed');
process.exit(failed ? 1 : 0);
