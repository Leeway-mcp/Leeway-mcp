// Screening parity: the same hostile corpus through the server (server/src/sanctions.js, the bundled lists) and through
// the extension (lib/screen.js over lib/sanctions-core.js, lib/sanctions-list.js and lib/malicious-list.js) must give
// identical verdicts: the same listed addresses with the same list, date and kind, or nothing, for every call,
// typed-data payload and message. The corpus runs once with an OFAC address and once with a malicious-list address of
// each source. Offline.
// Usage: node test/parity.test.mjs (from extension/; also run by the server's `npm test`)
import * as server from '../../server/src/sanctions.js';
import { screenCalls, screenPayload, LIST } from '../lib/screen.js';
import { SANCTIONS } from '../lib/sanctions-list.js';
import { MALICIOUS } from '../lib/malicious-list.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const bytes = (hex) => { const h = hex.replace(/^0x/, ''); return num(h.length / 2) + h.padEnd(Math.ceil(h.length / 64) * 64, '0'); };
// a hit as the address with its list, date and kind, so a malicious hit must also read as malicious on both sides
const addrs = (d) => (d?.sanctioned ?? []).map((h) => `${h.address}:${h.kind ?? 'sanctions'}:${h.list}:${h.list_date}`).sort().join(',') || '-';

let LISTED = SANCTIONS.addresses[0], LISTED2 = SANCTIONS.addresses[SANCTIONS.addresses.length - 1];
const CLEAN = '0x' + '4'.repeat(40), OTHER = '0x' + '5'.repeat(40), FROM = '0x' + '1'.repeat(40);
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', NFT = '0x' + '7'.repeat(40), PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const transfer = (to) => '0xa9059cbb' + pad(to) + num(5);
const execute = (target, data) => '0xb61d27f6' + pad(target) + num(0) + num(0x60) + bytes(data);
const executeBatch = (targets, datas) => '0x47e1da2a' + num(0x60) + num(0x60 + 32 + 32 * targets.length) + num(0x60 + 32 + 32 * targets.length + 32 + 32 * targets.length) + num(targets.length) + targets.map(pad).join('') + num(targets.length) + targets.map(() => num(0)).join('') + num(datas.length) + datas.map((_, i) => num(32 * datas.length + datas.slice(0, i).reduce((n, d) => n + 32 + Math.ceil(d.replace(/^0x/, '').length / 64) * 32, 0))).join('') + datas.map(bytes).join('');
const safeExec = (to, data) => '0x6a761202' + pad(to) + num(0) + num(0x140) + num(0) + num(0) + num(0) + num(0) + pad(CLEAN) + pad(CLEAN) + num(0x160) + bytes(data) + num(0);
const multiSend = (to) => '0x8d80ff0a' + num(0x20) + num(85) + '00' + to.slice(2) + num(0) + num(0) + '00'.repeat(11);
const packedPath = (a, b) => '0xc04b8d59' + num(0xa0) + pad(FROM) + num(9999999999) + num(1) + num(1) + num(43) + a.slice(2) + '000bb8' + b.slice(2) + '00'.repeat(21);
const multicall = (data) => '0xac9650d8' + num(0x20) + num(1) + num(0x20) + bytes(data);

// The server map holds the OFAC list and the bundled malicious-address list (1.5.3, kind 'malicious'); so does the extension's (WP-1).
const serverOfac = [...server.sanctions.map].filter(([, h]) => h.kind !== 'malicious').map(([a]) => a);
const sameList = SANCTIONS.addresses.length === serverOfac.length && SANCTIONS.addresses.every((a) => server.sanctions.map.has(a) && server.sanctions.map.get(a).kind !== 'malicious');
check('the extension list is the server list (same addresses, same date)', sameList && server.sanctions.lists[0].list_date === SANCTIONS.list_date, `${SANCTIONS.count} addresses, ${SANCTIONS.list_date}`);
const serverMal = [...server.sanctions.map].filter(([, h]) => h.kind === 'malicious');
const sameMal = serverMal.length === MALICIOUS.count && serverMal.every(([a, h]) => { const e = LIST.map.get(a); return e && e.kind === 'malicious' && e.list === h.list && e.list_date === h.list_date && e.source === h.source; });
check('the extension malicious list is the server list (same 703 addresses, each with the same source, name and date; same digests)', sameMal && server.sanctions.malicious?.addresses_sha256 === MALICIOUS.addresses_sha256 && server.sanctions.malicious?.entries_sha256 === MALICIOUS.entries_sha256 && server.sanctions.malicious?.list_date === MALICIOUS.list_date, `${serverMal.length} | ${MALICIOUS.count}`);
check('one map on both sides: the same size, the same keys', server.sanctions.map.size === LIST.map.size && [...server.sanctions.map.keys()].every((a) => LIST.map.has(a)), `${server.sanctions.map.size} | ${LIST.map.size}`);

const corpus = (tag) => {
/* ---------- calls ---------- */
const CALLS = [
  ['direct native transfer to listed', { to: LISTED, value: '0x1', data: '0x' }],
  ['ERC-20 transfer to listed', { to: USDC, data: transfer(LISTED) }],
  ['transferFrom to listed', { to: USDC, data: '0x23b872dd' + pad(FROM) + pad(LISTED) + num(5) }],
  ['approve(listed, max)', { to: USDC, data: '0x095ea7b3' + pad(LISTED) + 'f'.repeat(64) }],
  ['approve(listed, 0) on a known ERC-20 (revoke)', { to: USDC, data: '0x095ea7b3' + pad(LISTED) + num(0) }],
  ['approve(listed, 0) on an unknown contract (grants token id 0)', { to: NFT, data: '0x095ea7b3' + pad(LISTED) + num(0) }],
  ['setApprovalForAll(listed, true)', { to: NFT, data: '0xa22cb465' + pad(LISTED) + num(1) }],
  ['setApprovalForAll(listed, false) (revoke)', { to: NFT, data: '0xa22cb465' + pad(LISTED) + num(0) }],
  ['Permit2 approve(token, listed, 0, 0) (revoke)', { to: PERMIT2, data: '0x87517c45' + pad(USDC) + pad(LISTED) + num(0) + num(0) }],
  ['Permit2 approve(token, listed, max, exp)', { to: PERMIT2, data: '0x87517c45' + pad(USDC) + pad(LISTED) + 'f'.repeat(64) + num(1) }],
  ['decreaseAllowance(listed, n) on a known ERC-20', { to: USDC, data: '0xa457c2d7' + pad(LISTED) + num(1) }],
  ['smart-account execute(USDC, 0, transfer(listed))', { to: CLEAN, data: execute(USDC, transfer(LISTED)) }],
  ['smart-account execute(USDC, 0, approve(listed, 0)) (wrapped revoke is not exempt)', { to: CLEAN, data: execute(USDC, '0x095ea7b3' + pad(LISTED) + num(0)) }],
  ['executeBatch with a transfer to listed in the second call', { to: CLEAN, data: executeBatch([USDC, USDC], [transfer(CLEAN), transfer(LISTED)]) }],
  ['multicall(bytes[]) wrapping transfer(listed)', { to: CLEAN, data: multicall(transfer(LISTED)) }],
  ['Safe execTransaction to listed', { to: CLEAN, data: safeExec(LISTED, '0x') }],
  ['Safe execTransaction(USDC, transfer(listed))', { to: CLEAN, data: safeExec(USDC, transfer(LISTED)) }],
  ['MultiSend packed, listed at an odd byte offset', { to: CLEAN, data: multiSend(LISTED) }],
  ['Uniswap packed path with a listed token', { to: CLEAN, data: packedPath(USDC, LISTED) }],
  ['Uniswap packed path, listed first', { to: CLEAN, data: packedPath(LISTED, USDC) }],
  ['two listed addresses in one call', { to: LISTED, data: transfer(LISTED2) }],
  ['listed address only in a 1-byte-shifted position (not an address word)', { to: CLEAN, data: '0xdeadbeef' + '0'.repeat(62) + LISTED.slice(2) + '00' }],
  ['clean native transfer', { to: CLEAN, value: '0x1', data: '0x' }],
  ['clean execute', { to: CLEAN, data: execute(USDC, transfer(OTHER)) }],
  ['clean MultiSend', { to: CLEAN, data: multiSend(OTHER) }],
  ['clean packed path', { to: CLEAN, data: packedPath(USDC, OTHER) }],
  ['odd-length calldata (not hex-decodable)', { to: CLEAN, data: '0xabc' }],
  ['calldata that is not hex', { to: CLEAN, data: '0xzz' + LISTED.slice(2) }],
];
let flagged = 0;
for (const [name, call] of CALLS) {
  const s = addrs(server.screenCallsDetail([call])), e = addrs(screenCalls([call]));
  if (s !== '-') flagged++;
  check(`${tag} calls · ${name}: server ${s === '-' ? 'nothing' : 'hit'} = extension`, s === e, `${s} | ${e}`);
}
check(`${tag} batch of every case: identical hit set`, addrs(server.screenCallsDetail(CALLS.map(([, c]) => c))) === addrs(screenCalls(CALLS.map(([, c]) => c))));
check(`${tag} deferrable flag matches (approve(listed, 0) on an unknown contract)`, server.screenCallsDetail([CALLS[5][1]]).deferrable === true && screenCalls([CALLS[5][1]]).deferrable === true && server.screenCallsDetail([CALLS[1][1]]).deferrable === false && screenCalls([CALLS[1][1]]).deferrable === false);
check(`${tag} the corpus flags ${flagged} of ${CALLS.length} calls on both sides (the clean and revoke cases pass)`, flagged >= 17 && flagged < CALLS.length);

/* ---------- typed data and messages ---------- */
const nest = (v, depth) => { for (let i = 0; i < depth; i++) v = { x: v }; return v; };
const PAYLOADS = [
  ['permit spender listed', { domain: { name: 'USD Coin', chainId: 8453, verifyingContract: USDC }, message: { owner: FROM, spender: LISTED, value: '1', nonce: '0', deadline: '1' } }],
  ['Permit2 PermitBatch details token listed', { domain: { name: 'Permit2', verifyingContract: PERMIT2 }, message: { details: [{ token: LISTED, amount: '1' }], spender: CLEAN } }],
  ['recipient 48 levels deep', { message: nest(LISTED, 47) }],
  ['recipient 49 levels deep (beyond the limit on both sides)', { message: nest(LISTED, 48) }],
  ['bytes32-padded word', { message: { data: '0x' + pad(LISTED) } }],
  ['decimal uint whose low 160 bits are listed', { message: { n: BigInt(LISTED).toString() } }],
  ['decimal uint with high bits set', { message: { n: ((1n << 200n) | BigInt(LISTED)).toString() } }],
  ['bigint field', { message: { n: BigInt(LISTED) } }],
  ['uint as short hex (no leading zeros)', { message: { n: '0x' + BigInt(LISTED).toString(16) } }],
  ['uint as upper-case hex with 0X', { message: { n: '0X' + BigInt(LISTED).toString(16).toUpperCase() } }],
  ['number field (a small number, never an address)', { message: { n: 12345 } }],
  ['string without 0x', { message: { s: LISTED.slice(2) } }],
  ['upper-case string without 0x', { message: { s: LISTED.slice(2).toUpperCase() } }],
  ['address inside a sentence', { message: { memo: `pay ${LISTED} now` } }],
  ['address at an odd nibble offset inside hex', { message: { blob: '0xa' + LISTED.slice(2) + 'b' } }],
  ['array of addresses, listed last', { message: { to: [CLEAN, OTHER, LISTED] } }],
  ['clean permit', { domain: { name: 'USD Coin', chainId: 8453, verifyingContract: USDC }, message: { owner: FROM, spender: CLEAN, value: '1000000', nonce: '0', deadline: '1700000000' } }],
  ['clean order with numbers', { message: { maker: FROM, amount: '1000000000000000000', deadline: 1700000000 } }],
  ['personal_sign text with the address', `Please sign to confirm the payout to ${LISTED}.`],
  ['personal_sign text without 0x at the end', `payout wallet: ${LISTED.slice(2)}`],
  ['personal_sign raw hex with the address at a byte offset', '0x' + '48656c6c6f' + LISTED.slice(2) + '21'],
  ['personal_sign raw hex of the address as a 32-byte word', '0x' + pad(LISTED)],
  ['personal_sign clean text', 'Welcome to the app. Nonce 123456.'],
  ['null payload', null],
];
for (const [name, p] of PAYLOADS) {
  const s = addrs(server.screenPayloadDetail(p)), e = addrs(screenPayload(p));
  check(`${tag} payloads · ${name}: server ${s === '-' ? 'nothing' : 'hit'} = extension`, s === e, `${s} | ${e}`);
}
const only = (d) => (d?.sanctioned ?? []).map((h) => h.address).join(',');
check(`${tag} the 48-level case hits and the 49-level case does not, on both sides`, only(server.screenPayloadDetail(PAYLOADS[2][1])) === LISTED && only(screenPayload(PAYLOADS[2][1])) === LISTED && addrs(server.screenPayloadDetail(PAYLOADS[3][1])) === '-' && addrs(screenPayload(PAYLOADS[3][1])) === '-');
check(`${tag} the reasons are the same text`, server.screenCallsDetail([CALLS[1][1]]).reason === screenCalls([CALLS[1][1]]).reason, screenCalls([CALLS[1][1]])?.reason?.slice(0, 60));
};

corpus('[OFAC]');
const malOf = (id) => MALICIOUS.addresses[id];
for (const id of Object.keys(MALICIOUS.addresses)) {
  LISTED = malOf(id)[0]; LISTED2 = malOf(id)[malOf(id).length - 1];
  corpus(`[malicious ${id}]`);
}
// every listed address whose first nibble is 0, as a short-hex uint: the same hit on both sides (review S3a)
const zero = [...LIST.map.keys()].filter((a) => a.startsWith('0x0'));
const zeroDiff = zero.filter((a) => { const p = { message: { receiver: '0x' + BigInt(a).toString(16) } }; const sv = addrs(server.screenPayloadDetail(p)), ev = addrs(screenPayload(p)); return sv !== ev || !ev.startsWith(a); });
check(`short-hex uint for all ${zero.length} zero-nibble listed addresses: a hit, identical on both sides`, zero.length === 57 && zeroDiff.length === 0, zeroDiff.slice(0, 3).join(','));
check('the sources digest is the same on both sides', server.sanctions.malicious?.sources_sha256 === MALICIOUS.sources_sha256);
// one of each list in the same call: both hits, each with its own kind, on both sides
LISTED = SANCTIONS.addresses[0]; LISTED2 = malOf('mew-darklist')[0];
corpus('[OFAC + malicious]');

console.log(failed ? `\n${failed} check(s) failed` : '\nall parity checks passed');
process.exit(failed ? 1 : 0);
