// Mini App "Check before you pay": the linked wallets' recent counterparties (lib/miniapp/check.mjs counterpartyReasons,
// server/src/counterparty-index.js). Offline: a recorded-shape eth_getLogs node answers in process, GoPlus is faked, and
// a trap on globalThis.fetch proves nothing else is asked.
//   - poison dust (a zero-value transferFrom from a look-alike), a look-alike never seen on chain, a real counterparty,
//     a look-alike payer, for an address, an EIP-681 link and an x402 pay-to;
//   - saved or linked addresses silence a plain look-alike finding, never poison dust;
//   - the scan stays on the chain a check names, covers the probed chains otherwise, at most 3 wallets, and says what it
//     covered; a node that is down changes the verdict of nothing;
//   - the vendored counterparty-index.mjs and logscan.mjs (lib/miniapp/vendor/) are leeway-mcp 1.10's server/src files,
//     byte for byte below the vendor note and apart from the import paths (git blob ids).
// Run: node crew/test/miniapp-check-counterparties.test.mjs (from community/; needs community/node_modules).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSanctions } from '../../../server/src/sanctions.js';
import { createCheckEngine, COUNTERPARTY, PROBE_CHAINS } from '../lib/miniapp/check.mjs';
import { createHash } from 'node:crypto';
import { TRANSFER_TOPIC } from '../lib/miniapp/vendor/counterparty-index.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../..');
const realFetch = globalThis.fetch;
let leaked = 0;
globalThis.fetch = async (u) => { leaked++; throw new Error(`blocked: ${String(u).slice(0, 80)}`); };

const lc = (s) => String(s).toLowerCase();
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const word = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'; // base
const W = '0x5eed00000000000000000000000000000000f00d', W2 = '0x5eed00000000000000000000000000000000f00e';
const REAL = '0x1a2b' + '3'.repeat(32) + '9f0e', P_ZERO = '0x1a2b' + 'c'.repeat(32) + '9f0e', NEW_LIKE = '0x1a2b' + '7'.repeat(32) + '9f0e';
const B_PAYER = '0x1a2b' + '8'.repeat(32) + '9f0e'; // pays W2 a real dollar, imitates REAL
const OTHER = '0x0712' + '4'.repeat(32) + '5678';
const HEAD = 22_000_000;
let n = 0;
const log = (block, token, from, to, value) => ({ address: token, topics: [TRANSFER_TOPIC, pad(from), pad(to)], data: word(value), blockNumber: '0x' + block.toString(16), transactionHash: '0x' + (++n).toString(16).padStart(64, '0'), logIndex: '0x0', blockHash: '0x' + 'b'.repeat(64), removed: false });
const LOGS = {
  base: [
    log(HEAD - 200_000, USDC, W, REAL, 25_000_000n),   // W paid REAL 25 USDC
    log(HEAD - 199_990, USDC, W, P_ZERO, 0n),          // zero-value transferFrom poisoning
    log(HEAD - 100_000, USDC, W2, REAL, 5_000_000n),   // W2 paid REAL too
    log(HEAD - 99_000, USDC, B_PAYER, W2, 1_000_000n), // a look-alike pays W2 one real dollar
  ],
};
const stats = { getLogs: 0, chains: new Set(), wallets: new Set(), code: 0 };
const node = ({ down = false } = {}) => async (chain, method, params = []) => {
  if (down) throw new Error('fetch failed');
  if (method === 'eth_getCode') { stats.code++; return '0x'; }
  if (method === 'eth_blockNumber') return '0x' + HEAD.toString(16);
  if (method !== 'eth_getLogs') throw new Error(`unexpected ${method}`);
  stats.getLogs++; stats.chains.add(chain);
  const q = params[0];
  const from = Number(BigInt(q.fromBlock)), to = Number(BigInt(q.toBlock));
  for (const t of [q.topics[1], q.topics[2]]) if (t) stats.wallets.add('0x' + lc(t).slice(26));
  return (LOGS[chain] ?? []).filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= from && b <= to && q.topics.every((t, i) => t == null || lc(t) === lc(l.topics[i])); });
};
const S = loadSanctions({});
const engineOf = (over = {}) => createCheckEngine({ addressSecurity: async () => ({ contract_address: '0' }), tokenSecurity: async () => null, rpc: node(), sanctions: S, ...over });
const codes = (r) => r.reasons.map((x) => x.code);
const reset = () => { stats.getLogs = 0; stats.chains = new Set(); stats.wallets = new Set(); };

// ---- the copy is leeway-mcp's ----------------------------------------------------------------------------------------
{
  // main's server/ is the published leeway-mcp 1.9.1, which has neither file: the Mini App carries leeway-mcp 1.10's
  // copies (release/1.10.0 @ 20a1d52b) until main has 1.10. Undo the vendor note and the import paths, and the bytes
  // must be the git blob of the 1.10 source.
  const vendor = path.join(ROOT, 'community', 'crew', 'lib', 'miniapp', 'vendor');
  const blobOf = (text) => { const b = Buffer.from(text, 'utf8'); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex'); };
  const original = (f) => {
    const text = fs.readFileSync(path.join(vendor, f), 'utf8').replace(/\r\n/g, '\n');
    const end = text.indexOf('// (end of the vendor note)\n');
    return end < 0 ? '' : text.slice(end + '// (end of the vendor note)\n'.length)
      .replace("from '../../../../../server/src/lookalike-core.js';", "from './lookalike-core.js';")
      .replace("from './logscan.mjs';", "from './logscan.js';");
  };
  const BLOBS = { 'logscan.mjs': '9d94f89a2052ad7ddd424c682646a2268b9012b0', 'counterparty-index.mjs': '939255b16251752fa5441bc3822e281607d03f50' };
  for (const [f, blob] of Object.entries(BLOBS)) check(`vendor/${f} is leeway-mcp 1.10 server/src/${f.replace('.mjs', '.js')} (blob ${blob.slice(0, 8)}) below the vendor note`, blobOf(original(f)) === blob);
  check('check.mjs imports the vendored counterparty index, and lookalike-core.js from the shipped server/src', fs.readFileSync(path.join(ROOT, 'community/crew/lib/miniapp/check.mjs'), 'utf8').includes("from './vendor/counterparty-index.mjs'") && fs.readFileSync(path.join(vendor, 'counterparty-index.mjs'), 'utf8').includes("from '../../../../../server/src/lookalike-core.js'"));
  check('COUNTERPARTY caps: at most 3 wallets, 6 s, 16 log requests (7 days of base blocks), 4 s per request, 7 days', COUNTERPARTY.maxWallets === 3 && COUNTERPARTY.deadlineMs === 6000 && COUNTERPARTY.maxRequests === 16 && COUNTERPARTY.timeoutMs === 4000 && COUNTERPARTY.days === 7);
}

// ---- an address --------------------------------------------------------------------------------------------------------
{
  reset();
  const e = engineOf();
  let r = await e.run({ input: `base:${P_ZERO}`, linked: [W] });
  check('poison dust: a zero-value transferFrom from a look-alike of an address the wallet paid -> Stop "Address poisoning"', r.ok && r.verdict === 'stop' && codes(r).includes('poison_dust'), JSON.stringify(r.reasons));
  const pd = r.reasons.find((x) => x.code === 'poison_dust');
  check('poison dust: the reason names both addresses as a diff, and the pair for the side-by-side block', pd && /0x1a2b…cccccc…9f0e vs 0x1a2b…333333…9f0e/.test(pd.detail) && pd.pair?.[0] === P_ZERO && pd.pair?.[1] === REAL && /Never copy an address from your history/.test(pd.detail), pd?.detail);
  check('a named chain: only that chain is scanned', [...stats.chains].join(',') === 'base', [...stats.chains].join(','));
  check('the card says what was covered', r.counterparties?.wallets === 1 && r.counterparties.chains.join() === 'base' && r.counterparties.complete === true && r.counterparties.days === 7, JSON.stringify(r.counterparties));
  r = await e.run({ input: `base:${NEW_LIKE}`, linked: [W] });
  check('a look-alike of an address the wallet paid, never seen on chain -> Careful "Look-alike of an address your wallet used"', r.verdict === 'careful' && codes(r).includes('counterparty_lookalike') && /your wallet paid on base in the last 7 days/.test(r.reasons.find((x) => x.code === 'counterparty_lookalike').detail), JSON.stringify(r.reasons));
  r = await e.run({ input: `base:${REAL}`, linked: [W] });
  check('the real counterparty itself -> OK "An address your wallet used" (paid 1 time)', r.verdict === 'ok' && codes(r).includes('counterparty') && /paid 1 time on base/.test(r.reasons.find((x) => x.code === 'counterparty').detail), JSON.stringify(r.reasons));
  r = await e.run({ input: `base:${OTHER}`, linked: [W] });
  check('an unrelated address -> no counterparty reason', !r.reasons.some((x) => /counterparty|poison|dust/.test(x.code)), JSON.stringify(r.reasons));
  r = await e.run({ input: `base:${NEW_LIKE}`, linked: [W], known: [NEW_LIKE] });
  check('an address the user saved silences a plain look-alike finding (it is theirs)', !codes(r).includes('counterparty_lookalike') && codes(r).includes('saved'), JSON.stringify(r.reasons));
  r = await e.run({ input: `base:${P_ZERO}`, linked: [W], known: [P_ZERO] });
  check('…but never poison dust: a saved poisoner is still Stop', r.verdict === 'stop' && codes(r).includes('poison_dust'));
  r = await e.run({ input: `base:${B_PAYER}`, linked: [W, W2] });
  check('a look-alike that paid the second wallet a real dollar -> Stop "Look-alike of your counterparty", naming that wallet', r.verdict === 'stop' && codes(r).includes('lookalike_payer') && /your wallet 0x5eed…f00e/.test(r.reasons.find((x) => x.code === 'lookalike_payer').detail), JSON.stringify(r.reasons));
  r = await e.run({ input: `base:${NEW_LIKE}` });
  check('no linked wallet: no history is read, no counterparty fields', !r.counterparties && !codes(r).some((c) => /counterparty|poison/.test(c)));
}

// ---- a chain not named: the probed chains; caps -------------------------------------------------------------------------
{
  reset();
  const e = engineOf();
  const r = await e.run({ input: P_ZERO, linked: [W] });
  check('no chain named: every probed chain is scanned, and the base history still finds the poisoner', codes(r).includes('poison_dust') && PROBE_CHAINS.every((c) => stats.chains.has(c)) && r.counterparties.chains.length === PROBE_CHAINS.length, [...stats.chains].join(','));
  reset();
  const many = ['0x' + 'a1'.repeat(20), '0x' + 'a2'.repeat(20), '0x' + 'a3'.repeat(20), '0x' + 'a4'.repeat(20), '0x' + 'a5'.repeat(20)];
  const r2 = await e.run({ input: `base:${OTHER}`, linked: many });
  check('at most 3 linked wallets are read a check', stats.wallets.size === 3 && r2.counterparties.wallets === 3, String(stats.wallets.size));
  reset();
  await e.run({ input: `base:${NEW_LIKE}`, linked: [W] });
  check('cache: the same wallet and chain again asks no logs (10 minutes)', stats.getLogs === 0, String(stats.getLogs));
  const ndown = createCheckEngine({ addressSecurity: async () => ({ contract_address: '0' }), tokenSecurity: async () => null, rpc: node({ down: true }), sanctions: S });
  const r3 = await ndown.run({ input: `base:${NEW_LIKE}`, linked: [W] });
  check('a node that is down: no counterparty reason, the card says the history was not read (and chains could not be read, as before)', !codes(r3).some((c) => /counterparty|poison/.test(c)) && r3.counterparties?.chains.length === 0 && r3.counterparties.failed === 1 && codes(r3).includes('chains_unavailable'), JSON.stringify(r3.counterparties));
  const off = engineOf({ counterparties: false });
  const r4 = await off.run({ input: `base:${P_ZERO}`, linked: [W] });
  check('counterparties: false turns the history off', !r4.counterparties && !codes(r4).includes('poison_dust'));
}

// ---- an EIP-681 link and an x402 pay-to -----------------------------------------------------------------------------------
{
  const e = engineOf();
  const link = `ethereum:${USDC}@8453/transfer?address=${P_ZERO}&uint256=1000000`;
  const r = await e.run({ input: link, linked: [W] });
  check('EIP-681 link paying USDC on base to the poisoner -> Stop, the recipient named', r.ok && r.kind === 'payment_link' && r.verdict === 'stop' && r.reasons.some((x) => x.code === 'poison_dust' && /^The recipient sent your wallet/.test(x.detail)), JSON.stringify(r.reasons).slice(0, 400));
  const payTo = P_ZERO;
  const body = { x402Version: 1, accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: '10000', asset: USDC, payTo, resource: 'https://api.example.com/r', description: 'x', mimeType: 'application/json', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
  const fetchImpl = async () => new Response(JSON.stringify(body), { status: 402, headers: { 'content-type': 'application/json' } });
  const x = await engineOf({ fetchImpl }).run({ input: 'https://api.example.com/r', linked: [W] });
  check('x402 URL whose pay-to is the poisoner -> Stop, "The address this payment goes to", coverage on base', x.ok && x.kind === 'x402' && x.verdict === 'stop' && x.reasons.some((y) => y.code === 'poison_dust' && /^The address this payment goes to/.test(y.detail)) && x.counterparties?.chains.join() === 'base', JSON.stringify(x.reasons).slice(0, 500));
}

check('nothing left the process (fetch trap)', leaked === 0, String(leaked));
globalThis.fetch = realFetch;
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} counterparty checks passed`);
process.exit(failed ? 1 : 0);
