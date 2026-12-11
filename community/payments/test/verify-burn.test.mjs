// Burn payment verification test: a valid burn passes once; replay, wrong token, wrong destination, too small, too old,
// reverted, pending, payer and payment-code binding are refused. Offline: a fake Robinhood Chain RPC.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEAD, TOKEN } from '../../burns/snapshot.mjs';
import { CODE_UNIT, amountForCode, codeOfAmount, formatTokens, openUsedTxStore, parseTokens, verifyBurn } from '../verify-burn.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-verify-burn-'));
const E18 = 10n ** 18n;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const word = (h) => '0x' + h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const PAYER = '0x1111111111111111111111111111111111111111';
const OTHER_TOKEN = '0x2222222222222222222222222222222222222222';
const SOMEONE = '0x3333333333333333333333333333333333333333';
const NOW = Date.parse('2027-02-01T12:00:00Z');
const H = (c) => '0x' + c.repeat(64);

/* ---------- fake RPC ---------- */
const chain = { head: 1000, chainId: '0x1237', txs: new Map(), times: new Map(), calls: 0 };
const log = ({ token = TOKEN, from = PAYER, to = DEAD, amount }) => ({ address: token, topics: [TRANSFER, word(from), word(to)], data: word(amount.toString(16)), removed: false });
function addTx(hash, { status = '0x1', block = 900, time = NOW - 3600_000, logs }) {
  chain.txs.set(hash, { transactionHash: hash, status, blockNumber: '0x' + block.toString(16), logs });
  chain.times.set('0x' + block.toString(16), Math.floor(time / 1000));
}
const rpcFetch = async (_url, init) => {
  chain.calls++;
  const { method, params } = JSON.parse(init.body);
  const ok = (result) => ({ status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
  if (method === 'eth_chainId') return ok(chain.chainId);
  if (method === 'eth_blockNumber') return ok('0x' + chain.head.toString(16));
  if (method === 'eth_getTransactionReceipt') return ok(chain.txs.get(params[0]) || null);
  if (method === 'eth_getBlockByNumber') return ok(chain.times.has(params[0]) ? { timestamp: '0x' + chain.times.get(params[0]).toString(16) } : null);
  return { status: 200, json: async () => ({ error: { message: 'method not allowed' } }) };
};
const base = { minAmount: 1000n * E18, maxAgeSec: 7 * 86400, minConfirmations: 20, now: () => NOW, rpcUrl: 'https://rpc.test', fetchImpl: rpcFetch };

/* ---------- amounts and codes ---------- */
check('amountForCode: 1000 tokens + code 4217 = 1000.004217 tokens', formatTokens(amountForCode(1000n * E18, 4217), { group: false }) === '1000.004217');
check('codeOfAmount reads the 6 decimals back, also on multiples of the price', codeOfAmount(amountForCode(1000n * E18, 4217)) === 4217 && codeOfAmount(amountForCode(3000n * E18, 999999)) === 999999 && codeOfAmount(1000n * E18) === 0);
check('code unit is 10^12 wei (decimals 1e-6 … 1e-1)', CODE_UNIT === 10n ** 12n);
check('parseTokens is exact and strict', parseTokens('1000.004217') === amountForCode(1000n * E18, 4217) && parseTokens('7') === 7n * E18 && (() => { try { parseTokens('1e3'); return false; } catch { return true; } })());
check('amountForCode refuses code 0 and 7-digit codes', [0, 1_000_000].every((c) => { try { amountForCode(1n, c); return false; } catch { return true; } }));

/* ---------- valid burn, then replay ---------- */
const usedFile = path.join(tmp, 'used-txs.jsonl');
const used = openUsedTxStore(usedFile);
addTx(H('a'), { logs: [log({ amount: 1000n * E18 })] });
let r = await verifyBurn({ ...base, tx: H('a'), used, meta: { userId: '7' } });
check('valid burn accepted: amount, payer, block, confirmations', r.ok && r.amount === 1000n * E18 && r.from === PAYER && r.blockNumber === 900 && r.confirmations === 101, JSON.stringify(r, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
check('accepted tx written to the append-only used-tx store with its meta', used.has(H('a')) && /"userId":"7"/.test(fs.readFileSync(usedFile, 'utf8')));
const callsBefore = chain.calls;
r = await verifyBurn({ ...base, tx: H('a'), used });
check('replay refused (same tx twice), without any RPC call', !r.ok && r.reason === 'used' && chain.calls === callsBefore, r.reason);
r = await verifyBurn({ ...base, tx: H('a').toUpperCase().replace('0X', '0x'), used });
check('replay refused with different hex case', !r.ok && r.reason === 'used', r.reason);
check('used-tx store survives a restart (re-read from disk)', openUsedTxStore(usedFile).has(H('a')));
fs.appendFileSync(usedFile, '{"tx":"0xtorn');
{
  const s2 = openUsedTxStore(usedFile);
  s2.add(H('8'), { userId: '8' });
  const s3 = openUsedTxStore(usedFile);
  check('a torn last line does not break the store, and the next record is not swallowed by it', s2.has(H('a')) && s3.has(H('a')) && s3.has(H('8')));
}
{
  addTx(H('9'), { logs: [log({ amount: 1000n * E18 })] });
  const s = openUsedTxStore(null);
  const [x, y] = await Promise.all([verifyBurn({ ...base, tx: H('9'), used: s }), verifyBurn({ ...base, tx: H('9'), used: s })]);
  check('two concurrent verifications of one tx: exactly one succeeds', [x, y].filter((z) => z.ok).length === 1 && [x, y].some((z) => z.reason === 'used'));
}

/* ---------- refusals ---------- */
addTx(H('b'), { logs: [log({ token: OTHER_TOKEN, amount: 5000n * E18 })] });
r = await verifyBurn({ ...base, tx: H('b'), used });
check('wrong token refused (another token sent to 0x…dEaD)', !r.ok && r.reason === 'wrong_token' && !used.has(H('b')), r.reason);

addTx(H('c'), { logs: [log({ to: SOMEONE, amount: 5000n * E18 })] });
r = await verifyBurn({ ...base, tx: H('c'), used });
check('wrong destination refused ($LEEWAY sent to an ordinary address)', !r.ok && r.reason === 'wrong_destination', r.reason);

addTx(H('d'), { logs: [log({ amount: 999n * E18 + 999_999n * CODE_UNIT })] });
r = await verifyBurn({ ...base, tx: H('d'), used });
check('too small refused (999.999999 < 1000)', !r.ok && r.reason === 'too_small' && /999\.999999/.test(r.message), r.reason);

addTx(H('e'), { block: 500, time: NOW - 8 * 86400_000, logs: [log({ amount: 1000n * E18 })] });
r = await verifyBurn({ ...base, tx: H('e'), used });
check('too old refused (8 days > 7-day max age)', !r.ok && r.reason === 'too_old', r.reason);

addTx(H('f'), { status: '0x0', logs: [] });
r = await verifyBurn({ ...base, tx: H('f'), used });
check('reverted tx refused', !r.ok && r.reason === 'reverted', r.reason);
addTx(H('0'), { status: '0x0', logs: [log({ amount: 1000n * E18 })] });
r = await verifyBurn({ ...base, tx: H('0'), used });
check('reverted tx refused even if a receipt lists a burn log', !r.ok && r.reason === 'reverted', r.reason);

addTx(H('1'), { block: 990, logs: [log({ amount: 1000n * E18 })] });
r = await verifyBurn({ ...base, tx: H('1'), used });
check('too few confirmations refused (11 of 20), not marked used, so it can pass later', !r.ok && r.reason === 'confirmations' && r.confirmations === 11 && !used.has(H('1')), r.reason);
chain.head = 1009;
r = await verifyBurn({ ...base, tx: H('1'), used });
check('… and accepted once 20 confirmations exist', r.ok, r.reason);

r = await verifyBurn({ ...base, tx: H('2'), used });
check('unknown / pending tx refused (no receipt)', !r.ok && r.reason === 'not_found', r.reason);
r = await verifyBurn({ ...base, tx: '0x1234', used });
check('malformed hash refused before any RPC call', !r.ok && r.reason === 'bad_hash');
addTx(H('3'), { logs: [log({ amount: 1000n * E18 })], status: '0x1' });
chain.txs.get(H('3')).logs[0].removed = true;
r = await verifyBurn({ ...base, tx: H('3'), used });
check('removed (reorged) logs are ignored', !r.ok && r.reason === 'no_burn', r.reason);
chain.chainId = '0x1';
addTx(H('4'), { logs: [log({ amount: 1000n * E18 })] });
r = await verifyBurn({ ...base, tx: H('4'), used });
check('an RPC of another chain is refused', !r.ok && r.reason === 'wrong_chain', r.reason);
chain.chainId = '0x1237';

/* ---------- binding: payer, payment code ---------- */
addTx(H('5'), { logs: [log({ amount: 600n * E18 }), log({ amount: 400n * E18 })] });
r = await verifyBurn({ ...base, tx: H('5'), consume: false });
check('several burns of $LEEWAY in one tx are summed', r.ok && r.amount === 1000n * E18, r.reason);
r = await verifyBurn({ ...base, tx: H('5'), from: SOMEONE, consume: false });
check('expected payer: a burn from another address is refused', !r.ok && r.reason === 'payer_mismatch', r.reason);
r = await verifyBurn({ ...base, tx: H('5'), from: PAYER.toUpperCase().replace('0X', '0x'), consume: false });
check('expected payer: the right address (any case) passes', r.ok, r.reason);

const issued = NOW - 2 * 3600_000;
addTx(H('6'), { time: NOW - 3600_000, logs: [log({ amount: amountForCode(1000n * E18, 4217) })] });
const code = (c, extra = {}) => ({ code: c, notBefore: issued, notAfter: issued + 24 * 3600_000, ...extra });
r = await verifyBurn({ ...base, tx: H('6'), codes: [code(1234)], used });
check('payment code: amount ending in another code refused, not marked used', !r.ok && r.reason === 'code_mismatch' && !used.has(H('6')), r.reason);
r = await verifyBurn({ ...base, tx: H('6'), codes: [code(4217, { notBefore: NOW - 1800_000 })], used });
check('payment code: burn mined before the code was issued refused (no claiming old burns)', !r.ok && r.reason === 'code_window', r.reason);
r = await verifyBurn({ ...base, tx: H('6'), codes: [code(4217, { minAmount: 2000n * E18 })], used });
check('payment code: per-code minimum (plan price) enforced', !r.ok && r.reason === 'too_small', r.reason);
r = await verifyBurn({ ...base, tx: H('6'), codes: [code(1234), code(4217)], used, meta: (x) => ({ code: x.code }) });
check('payment code: matching code accepted; meta computed from the result', r.ok && r.code === 4217 && used.get(H('6')).code === 4217, r.reason);

/* ---------- log shape, sender record, meta cannot forge the record ---------- */
const TXN = (n) => '0x' + n.toString(16).padStart(64, '7');
addTx(TXN(1), { logs: [{ ...log({ amount: 5000n * E18 }), topics: [...log({ amount: 1n }).topics, word('1')] }] });
r = await verifyBurn({ ...base, tx: TXN(1), used });
check('a Transfer-signature log with 4 topics (not an ERC-20 transfer) is not counted as a burn', !r.ok && r.reason === 'no_burn' && !used.has(TXN(1)), r.reason);
addTx(TXN(2), { logs: [{ ...log({ amount: 1n }), data: word((1000n * E18).toString(16)) + '00'.repeat(32) }] });
r = await verifyBurn({ ...base, tx: TXN(2), used });
check('a burn log whose data is not exactly 32 bytes is refused as unreadable', !r.ok && r.reason === 'no_burn' && /Unreadable/.test(r.message), r.reason);
addTx(TXN(3), { logs: [log({ amount: 600n * E18 }), log({ from: SOMEONE, amount: 400n * E18 })] });
r = await verifyBurn({ ...base, tx: TXN(3), used, meta: { tx: TXN(9), amount: '1', from: SOMEONE, userId: '42' } });
const rec3 = used.get(TXN(3));
check('two payers in one tx: both are returned and recorded; the sum is the amount', r.ok && r.payers.join() === [PAYER, SOMEONE].join() && rec3.payers.join() === [PAYER, SOMEONE].join(), JSON.stringify(rec3));
check('meta cannot overwrite the recorded tx, amount or payer (the record is the chain\'s)', rec3.tx === TXN(3) && rec3.amount === (1000n * E18).toString() && rec3.from === PAYER && rec3.userId === '42' && !used.has(TXN(9)));
r = await verifyBurn({ ...base, tx: TXN(3), from: PAYER, consume: false });
check('expected payer with two payers in the tx: refused (one burn came from someone else)', !r.ok && r.reason === 'payer_mismatch', r.reason);

/* ---------- red team AP ---------- */
{
  const HX = (c) => '0x' + c.repeat(32);
  const { rpc } = await import('../../burns/snapshot.mjs');
  const { usedTxMac } = await import('../verify-burn.mjs');
  // AP-1: every RPC attempt is bounded; a 429 is retried only as often as asked
  const hang = async () => new Promise(() => {});
  const t0 = Date.now();
  const e1 = await rpc('eth_blockNumber', [], 'https://rpc.test', hang, { timeoutMs: 150 }).catch((e) => e);
  check('AP-1: an RPC that never answers times out (no hang)', /timed out/.test(e1?.message || '') && Date.now() - t0 < 2000, e1?.message);
  let n429 = 0;
  const e2 = await rpc('eth_blockNumber', [], 'https://rpc.test', async () => { n429++; return { status: 429, json: async () => ({}) }; }, { retries429: 1 }).catch((e) => e);
  check('AP-1: an interactive call retries a 429 once, then gives up', /rate limited/.test(e2?.message || '') && n429 === 2, String(n429));
  // I-1: a mint straight to dEaD is not a burn
  addTx(HX('a1'), { logs: [log({ from: '0x0000000000000000000000000000000000000000', amount: 1000n * E18 })] });
  r = await verifyBurn({ ...base, tx: HX('a1'), consume: false });
  check('AP I-1: a Transfer from 0x0 to dEaD (a mint) is refused', !r.ok && r.reason === 'mint', r.reason);
  // AP-9: the "safe" block, and the receipt's block still at its height
  const chainSafe = async (_u, init) => { const { method, params } = JSON.parse(init.body); if (method === 'eth_getBlockByNumber' && params[0] === 'safe') return { status: 200, json: async () => ({ result: { number: '0x' + (950).toString(16) } }) }; return rpcFetch(_u, init); };
  addTx(HX('a2'), { block: 960, logs: [log({ amount: 1000n * E18 })] });
  r = await verifyBurn({ ...base, tx: HX('a2'), consume: false, fetchImpl: chainSafe });
  check('AP-9: a block above the chain\'s "safe" block is not final yet (retry later)', !r.ok && r.reason === 'confirmations' && /safe/.test(r.message), r.reason);
  addTx(HX('a3'), { block: 901, logs: [log({ amount: 1000n * E18 })] });
  chain.txs.get(HX('a3')).blockHash = '0x' + 'aa'.repeat(32);
  const reorg = async (_u, init) => { const { method, params } = JSON.parse(init.body); if (method === 'eth_getBlockByNumber' && params[0] === '0x385') return { status: 200, json: async () => ({ result: { timestamp: '0x' + chain.times.get('0x385').toString(16), hash: '0x' + 'bb'.repeat(32) } }) }; return rpcFetch(_u, init); };
  r = await verifyBurn({ ...base, tx: HX('a3'), consume: false, fetchImpl: reorg });
  check('AP-9: a receipt whose block is no longer the block at that height is refused (reorg)', !r.ok && r.reason === 'reorged', r.reason);
  // AP-8: a code carries its own maximum age
  addTx(HX('a4'), { time: NOW - 20 * 86400_000, logs: [log({ amount: amountForCode(1000n * E18, 4217) })] });
  r = await verifyBurn({ ...base, tx: HX('a4'), consume: false, codes: [{ code: 4217, notBefore: 0, notAfter: Infinity }] });
  const r2 = await verifyBurn({ ...base, tx: HX('a4'), consume: false, codes: [{ code: 4217, notBefore: 0, notAfter: Infinity, maxAgeSec: 30 * 86400 }] });
  check('AP-8: a burn older than maxAgeSec is accepted while its code\'s own window covers it', !r.ok && r.reason === 'too_old' && r2.ok, `${r.reason} / ${r2.reason}`);
  // AP-2: used-tx records carry a MAC; a line written without the key never counts as authentic
  const key = Buffer.alloc(32, 7);
  const mf = path.join(tmp, 'used-mac.jsonl');
  const um = openUsedTxStore(mf, { key });
  um.add(HX('a5'), { userId: '9', days: 30 });
  fs.appendFileSync(mf, JSON.stringify({ tx: HX('a6'), userId: '666', days: 36500, at: new Date(NOW).toISOString() }) + '\n');
  const lines = fs.readFileSync(mf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  fs.appendFileSync(mf, JSON.stringify({ ...lines[0], tx: HX('a7'), days: 3650 }) + '\n'); // a copied MAC on edited fields
  const um2 = openUsedTxStore(mf, { key });
  check('AP-2: a record written with the key is authentic after a restart', um2.get(HX('a5')).authentic === true && /^[0-9a-f]{64}$/.test(lines[0].mac) && lines[0].mac === usedTxMac(key, lines[0]));
  check('AP-2: lines written without the key (or with a copied MAC) still block their tx but are not authentic', um2.has(HX('a6')) && um2.has(HX('a7')) && !um2.get(HX('a6')).authentic && !um2.get(HX('a7')).authentic && um2.unauthentic().length === 2);
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall verify-burn checks passed');
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
