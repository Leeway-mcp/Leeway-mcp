// Site claims, treasury part (offline): no treasury number before the config has an address,
// and the published ledger must verify. Also runs the check against the real committed files.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { checkTreasury, readTreasuryFiles } from '../scripts/site-claims-treasury.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failing = (rows) => rows.filter(([, ok]) => !ok).map(([n]) => n);

const GENESIS = '0'.repeat(64);
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const chain = (bodies) => { let prev = GENESIS; return bodies.map((b, i) => { const e = { seq: i + 1, ...b, prev }; e.hash = createHash('sha256').update(canonical(e)).digest('hex'); prev = e.hash; return e; }); };
const docOf = (entries) => ({ schema: 'leeway-treasury-ledger/1', source: 'test', exportedAt: '2026-12-05T00:00:00.000Z', genesis: GENESIS, count: entries.length, head: entries.at(-1)?.hash ?? GENESIS, redacted: 0, entries });
const ENTRIES = chain([
  { at: '2026-12-05T10:00:00.000Z', day: '2026-12-05', valueUsd: 12.5, counterparty: '0x1111111111111111111111111111111111111111', memo: `tx 0x${'a'.repeat(64)} on robinhood` },
  { at: '2026-12-05T11:00:00.000Z', day: '2026-12-05', valueUsd: 3, counterparty: 'api.shop', memo: '' },
]);
const CHAINS = [{ key: 'robinhood', name: 'Robinhood Chain', chainId: 4663, rpc: 'https://rpc.mainnet.chain.robinhood.com', explorer: 'https://robinhoodchain.blockscout.com', native: { symbol: 'ETH', decimals: 18 }, tokens: [{ symbol: 'LEEWAY', address: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', decimals: 18 }] }];
const SETUP_HTML = '<div class="tu-setup card" id="setup"><h2>Treasury setup in progress</h2></div><b id="tExported" data-tnum>—</b><div class="tu-live" id="live" hidden></div>';
const ADDR = '0x3333333333333333333333333333333333333333';

// 1. the committed files pass
const real = checkTreasury(readTreasuryFiles(root));
check('committed treasury files pass the claims check', failing(real).length === 0, failing(real).join('; '));

// 2. setup state: empty ledger, placeholders only
check('null address + empty ledger + setup page passes', failing(checkTreasury({ config: { address: null, chains: CHAINS }, ledger: docOf([]), html: SETUP_HTML })).length === 0);
const leak = failing(checkTreasury({ config: { address: null, chains: CHAINS }, ledger: docOf(ENTRIES), html: SETUP_HTML }));
check('null address with published ledger entries fails', leak.some((n) => /no ledger entries published before/.test(n)), leak.join('; '));
const staticNum = failing(checkTreasury({ config: { address: null, chains: CHAINS }, ledger: docOf([]), html: SETUP_HTML.replace('data-tnum>—', 'data-tnum>$12,500') }));
check('null address with a static number in a data-tnum placeholder fails', staticNum.some((n) => /no static treasury numbers/.test(n)), staticNum.join('; '));
const shown = failing(checkTreasury({ config: { address: null, chains: CHAINS }, ledger: docOf([]), html: SETUP_HTML.replace('id="live" hidden', 'id="live"') }));
check('null address with the live block visible fails', shown.some((n) => /live numbers block is hidden/.test(n)), shown.join('; '));
const noSetup = failing(checkTreasury({ config: { address: null, chains: CHAINS }, ledger: docOf([]), html: SETUP_HTML.replace('Treasury setup in progress', 'Treasury') }));
check('null address without the setup message fails', noSetup.some((n) => /setup in progress/.test(n)), noSetup.join('; '));

// 3. live state: verified ledger
check('address + verified ledger passes', failing(checkTreasury({ config: { address: ADDR, chains: CHAINS }, ledger: docOf(ENTRIES), html: '<div class="tu-live" id="live" hidden></div>' })).length === 0);
const tampered = docOf(ENTRIES.map((e) => ({ ...e }))); tampered.entries[0].valueUsd = 1;
const t = failing(checkTreasury({ config: { address: ADDR, chains: CHAINS }, ledger: tampered, html: 'id="live"' }));
check('a tampered ledger fails the claims check', t.some((n) => /ledger.json verifies/.test(n)), t.join('; '));
const wrongHead = { ...docOf(ENTRIES), head: 'f'.repeat(64) };
check('a ledger whose head does not match fails', failing(checkTreasury({ config: { address: ADDR, chains: CHAINS }, ledger: wrongHead, html: 'id="live"' })).some((n) => /verifies/.test(n)));
const unsafe = docOf(chain([{ at: '2026-12-05T10:00:00.000Z', day: '2026-12-05', valueUsd: 1, counterparty: 'api.shop', memo: `key 0x${'4c'.repeat(32)}` }]));
check('a ledger that publishes a secret-looking memo fails', failing(checkTreasury({ config: { address: ADDR, chains: CHAINS }, ledger: unsafe, html: 'id="live"' })).some((n) => /verifies/.test(n)));
check('an invalid address fails', failing(checkTreasury({ config: { address: '0x123', chains: CHAINS }, ledger: docOf([]), html: 'id="live"' })).some((n) => /address is null or a valid/.test(n)));
check('a plain-http RPC fails', failing(checkTreasury({ config: { address: ADDR, chains: [{ ...CHAINS[0], rpc: 'http://rpc.example' }] }, ledger: docOf([]), html: 'id="live"' })).some((n) => /https RPC/.test(n)));

console.log(failed ? `\n${failed} site-claims treasury check(s) failed` : '\nsite-claims treasury: all checks passed');
process.exit(failed ? 1 : 0);
