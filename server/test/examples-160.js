// 1.6.0 examples and docs stay true (offline, nothing written): examples/spend-firewall/ parses with the same strict
// reader the gateway uses and maps its tools the way its README says; examples/mandates/example-mandate.json is the
// first test vector byte for byte and verifies (and expires) as its README says; the 1.6.0 guides the code and the
// site point to exist.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.fetch = async () => { throw new Error('no network in this test'); };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const U = await import('../src/upstreams.js');
const MC = await import('../src/mandate-core.js');
const { nodeVerifyEd25519, nodeSha256Hex } = await import('../src/verified-verify.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------------- examples/spend-firewall ---------------- */
console.log('— examples/spend-firewall');
const parsed = U.parseUpstreams(read('examples/spend-firewall/upstreams.example.json'), 'upstreams.example.json');
check('upstreams.example.json parses with the gateway\'s strict reader', parsed.errors.length === 0 && parsed.upstreams.length === 2, parsed.errors.join('; '));
const byName = Object.fromEntries(parsed.upstreams.map((e) => [e.name, e]));
check('… one stdio upstream (payments) and one Streamable HTTP upstream (trading)', byName.payments?.command && !byName.payments?.url && byName.trading?.url && !byName.trading?.command);
check('… it is unsigned (no proof): for reading, not for copying into place', parsed.upstreams.every((e) => e.proof == null && e.schemas == null));
check('… no secret values: credentials are named, never given', !/(?:sk|pk|key|token|secret)[-_]?[A-Za-z0-9]{16,}/i.test(read('examples/spend-firewall/upstreams.example.json')) && byName.payments.env_from?.[0] === 'PAYMENTS_API_KEY' && byName.trading.bearer_env === 'TRADING_API_TOKEN');

const mapping = JSON.parse(read('examples/spend-firewall/payments-mapping.json'));
const entry = { name: 'payments', command: 'node', args: ['/path/to/payments-mcp-server.js'], env_from: ['PAYMENTS_API_KEY'], tools: mapping.tools };
check('payments-mapping.json is a valid mapping for `upstream add --mapping`', U.entryErrors(entry).length === 0 && Object.keys(mapping).every((k) => ['tools', 'trust_read_only_hint'].includes(k)), U.entryErrors(entry).join('; '));
check('… the same tools as the payments upstream in upstreams.example.json', JSON.stringify(mapping.tools) === JSON.stringify(byName.payments.tools));

const cls = (e, t, tool = null) => U.classify(e, t, tool).class;
check('README: get_balance, list_payments and create_invoice are read', ['get_balance', 'list_payments', 'create_invoice'].every((t) => cls(entry, t) === 'read'));
check('README: pay_invoice and send_usdc are spend', ['pay_invoice', 'send_usdc'].every((t) => cls(entry, t) === 'spend'));
check('README: add_payment_method and export_api_key are deny', ['add_payment_method', 'export_api_key'].every((t) => cls(entry, t) === 'deny'));
check('README: any other tool is held (unmapped), even one the upstream marks readOnlyHint', cls(entry, 'refund_payment') === 'unmapped' && cls(entry, 'get_rates', { annotations: { readOnlyHint: true } }) === 'unmapped');

const sendUsdc = U.extractSpend(mapping.tools.send_usdc, { value: '1500000', to: '0xAbCdEf0123456789abcdef0123456789ABCDEF01', network: 'base-sepolia' });
check('send_usdc: 1500000 base units are 1.5 USDC = $1.50, payee and chain read from the arguments', sendUsdc.ok && sendUsdc.amount === '1.5' && sendUsdc.usd === 1.5 && sendUsdc.payee === '0xabcdef0123456789abcdef0123456789abcdef01' && sendUsdc.chain === 'base-sepolia', JSON.stringify(sendUsdc));
const payInv = U.extractSpend(mapping.tools.pay_invoice, { amount: '12.5', currency: 'USDC', payee: 'shop.example.com' });
check('pay_invoice: whole units, asset from currency, chain fixed to base-sepolia', payInv.ok && payInv.usd === 12.5 && payInv.asset === 'USDC' && payInv.payee === 'shop.example.com' && payInv.chain === 'base-sepolia', JSON.stringify(payInv));
const eur = U.extractSpend(mapping.tools.pay_invoice, { amount: '3', currency: 'EUR', payee: 'shop.example.com' });
check('README: a non-stablecoin asset is unpriced (the owner decides)', eur.ok && eur.usd === null && eur.unpriced === true, JSON.stringify(eur));
const noPayee = U.extractSpend(mapping.tools.pay_invoice, { amount: '3', currency: 'USDC' });
check('README: a spend whose payee is missing cannot be read (held)', noPayee.ok === false && /payee/.test(noPayee.reason), JSON.stringify(noPayee));
const order = U.extractSpend(byName.trading.tools.place_order, { notional_usd: 40 });
check('trading place_order: valued at its USD notional, as a swap', order.ok && order.usd === 40 && order.action === 'swap', JSON.stringify(order));

/* ---------------- examples/mandates ---------------- */
console.log('— examples/mandates');
const vectors = JSON.parse(read('docs/specs/vectors/mandate-v1.json'));
const v0 = vectors.vectors[0];
const exText = read('examples/mandates/example-mandate.json');
const ex = JSON.parse(exText);
check('example-mandate.json is the first test vector\'s document', JSON.stringify(ex) === JSON.stringify(v0.document) && v0.name === 'valid mandate, owner key pinned');
check('… signed with the vectors\' published throwaway owner key (README says so)', ex.payload.issuer.public_key === vectors.keys.owner.public_key && /throwaway key/.test(read('examples/mandates/README.md')));
const io = { verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex };
const fp = vectors.keys.owner.fingerprint;
const at = (iso, pinnedKey = fp) => MC.verifyMandate(ex, { ...io, now: Date.parse(iso), pinnedKey });
const before = await at('2026-12-13T00:00:00.000Z');
check('README: with --key, VALID before 2026-12-18 12:00 UTC (ledger not checked)', before.verdict === 'valid' && before.checks.find((c) => c.id === 'ledger')?.status === 'skip', JSON.stringify(before.checks.map((c) => `${c.id}:${c.status}`)));
const after = await at('2026-12-18T12:00:01.000Z');
check('README: after it, the time check fails and the verdict is invalid', after.verdict === 'invalid' && after.checks.find((c) => c.id === 'time')?.status === 'fail', JSON.stringify(after.checks.map((c) => `${c.id}:${c.status}`)));
const nokey = await at('2026-12-13T00:00:00.000Z', null);
check('README: without --key, at best valid-with-warnings', nokey.verdict === 'valid-with-warnings');
const widened = JSON.parse(exText); widened.payload.budget.amount = 200;
const w = await MC.verifyMandate(widened, { ...io, now: Date.parse('2026-12-13T00:00:00.000Z'), pinnedKey: fp });
check('README: a raised budget fails the signature check', w.verdict === 'invalid' && w.checks.find((c) => c.id === 'signature')?.status === 'fail');
const readme = read('examples/mandates/README.md');
check('README: the verify command names the vectors\' owner fingerprint', readme.includes(fp.replace(/:/g, '')));

/* ---------------- guides the code and the site point to ---------------- */
console.log('— 1.6.0 guides exist');
for (const doc of ['docs/SPEND_FIREWALL.md', 'docs/MERCHANT_STATEMENTS.md', 'docs/design/mcp-spend-firewall.md', 'docs/design/authorized-max-budget.md', 'docs/design/mcp-apps-cards.md', 'docs/specs/leeway-mandate-v1.md', 'docs/specs/merchant-statement-v1.md', 'docs/releases/v1.6.0.md']) check(`${doc} exists`, fs.existsSync(path.join(ROOT, doc)));
check('src/merchant.js points to docs/MERCHANT_STATEMENTS.md', read('server/src/merchant.js').includes('docs/MERCHANT_STATEMENTS.md'));
const dev = read('site/developers.html');
for (const m of dev.matchAll(/href="https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/([^"#]+)"/g)) check(`developers.html links ${m[1]}, which exists`, fs.existsSync(path.join(ROOT, m[1])));
for (const f of ['examples/spend-firewall/README.md', 'examples/mandates/README.md', 'docs/SPEND_FIREWALL.md', 'docs/MERCHANT_STATEMENTS.md', 'docs/releases/v1.6.0.md']) {
  const dir = path.dirname(path.join(ROOT, f));
  const broken = [...read(f).matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]).filter((rel) => !fs.existsSync(path.resolve(dir, rel)));
  check(`${f}: every relative link resolves`, broken.length === 0, broken.join(', '));
}

if (failed) { console.log(`\n${failed} 1.6.0 example check(s) failed`); process.exit(1); }
console.log('\nall 1.6.0 example checks passed');
