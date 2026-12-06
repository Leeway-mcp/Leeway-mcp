// Leeway Guard 0.4 recipient screening: the bundled OFAC SDN list (lib/sanctions-list.js, generated from the server's
// list by scripts/sync-core.mjs) applied to transactions, batches, signatures, messages and "Scan with Leeway".
// Offline: the pure module first, then background.js with a stub `chrome` API and a mocked fetch.
// Usage: node test/screening.test.mjs
import { listStatus, isSanctioned, addressesOf, screenAddresses, withScreening, STALE_DAYS } from '../lib/screen.js';
import { SANCTIONS } from '../lib/sanctions-list.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');

const LISTED = SANCTIONS.addresses[0];
const LISTED2 = SANCTIONS.addresses[SANCTIONS.addresses.length - 1];
const CLEAN = '0x' + '4'.repeat(40);
const TOKEN = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const FROM = '0x' + '1'.repeat(40);

/* ---------- 1. the list ---------- */
check('the bundled list is the server list: format, name, date, count and digest fields', SANCTIONS.format === 'leeway-sanctions/v1' && SANCTIONS.list === 'OFAC SDN' && /^\d{4}-\d{2}-\d{2}$/.test(SANCTIONS.list_date) && SANCTIONS.count === SANCTIONS.addresses.length && /^[0-9a-f]{64}$/.test(SANCTIONS.addresses_sha256) && SANCTIONS.addresses.length > 50, `${SANCTIONS.list} ${SANCTIONS.list_date} · ${SANCTIONS.count}`);
check('addresses are lower-case, unique and sorted', SANCTIONS.addresses.every((a) => /^0x[0-9a-f]{40}$/.test(a)) && new Set(SANCTIONS.addresses).size === SANCTIONS.addresses.length && [...SANCTIONS.addresses].sort().join() === SANCTIONS.addresses.join());
const fresh = listStatus(SANCTIONS, Date.parse(`${SANCTIONS.list_date}T12:00:00Z`));
const old = listStatus(SANCTIONS, Date.parse(`${SANCTIONS.list_date}T00:00:00Z`) + (STALE_DAYS + 10) * 86_400_000);
check('listStatus: age in days and staleness after 30 days', fresh.ageDays === 0 && fresh.stale === false && old.ageDays === STALE_DAYS + 10 && old.stale === true);
check('isSanctioned: case-insensitive, a clean address is not listed, garbage is not listed', isSanctioned(LISTED.toUpperCase().replace('0X', '0x')) && !isSanctioned(CLEAN) && !isSanctioned('nope') && !isSanctioned(null));

/* ---------- 2. which addresses a call names ---------- */
check('native transfer: the recipient', addressesOf({ to: LISTED, value: '0x1' }).includes(LISTED));
check('ERC-20 transfer: the token and the recipient inside the calldata', (() => { const a = addressesOf({ to: TOKEN, data: '0xa9059cbb' + pad(LISTED) + num(5) }); return a.includes(TOKEN) && a.includes(LISTED); })());
check('transferFrom: both parties', (() => { const a = addressesOf({ to: TOKEN, data: '0x23b872dd' + pad(FROM) + pad(LISTED) + num(5) }); return a.includes(LISTED) && a.includes(FROM); })());
check('approve(x, amount): the spender', addressesOf({ to: TOKEN, data: '0x095ea7b3' + pad(LISTED) + 'f'.repeat(64) }).includes(LISTED));
check('approve(x, 0) is a revoke: only the contract is screened', (() => { const a = addressesOf({ to: TOKEN, data: '0x095ea7b3' + pad(LISTED) + num(0) }); return a.includes(TOKEN) && !a.includes(LISTED); })());
check('setApprovalForAll(x, false) is a revoke; (x, true) names the operator', !addressesOf({ to: TOKEN, data: '0xa22cb465' + pad(LISTED) + num(0) }).includes(LISTED) && addressesOf({ to: TOKEN, data: '0xa22cb465' + pad(LISTED) + num(1) }).includes(LISTED));
check('an unknown method still exposes address-shaped words (a router paying a listed address)', addressesOf({ to: CLEAN, data: '0xdeadbeef' + num(7) + pad(LISTED) + num(1) }).includes(LISTED));
check('the zero address is skipped; a small number is an address-shaped word (the low 160 bits, as the Firewall reads them) but never a hit', (() => { const a = addressesOf({ to: TOKEN, data: '0xa9059cbb' + pad('0x' + '0'.repeat(40)) + num(12345) }); return !a.includes('0x' + '0'.repeat(40)) && a.includes(TOKEN) && screenAddresses(a).length === 0; })());
check('screenAddresses: hits deduplicated, order kept, clean ones dropped', (() => { const h = screenAddresses([CLEAN, LISTED, LISTED.toUpperCase().replace('0X', '0x'), LISTED2]); return h.length === 2 && h[0].address === LISTED && h[1].address === LISTED2; })());

/* ---------- 3. folding into a verdict ---------- */
const safe = { verdict: 'SAFE_TO_SIGN', kind: 'tx', warnings: [{ severity: 'info', message: 'fine' }] };
const hit = withScreening(safe, screenAddresses([LISTED]), fresh);
check('a hit → DO_NOT_SIGN, a high warning first naming the list and its date, a summary, the sanctioned field', hit.verdict === 'DO_NOT_SIGN' && hit.warnings[0].severity === 'high' && hit.warnings[0].message.startsWith(`Sanctioned address: ${LISTED.slice(0, 6)}…${LISTED.slice(-4)} is on the OFAC SDN list (dated ${SANCTIONS.list_date})`) && /sanctioned address/.test(hit.summary) && hit.sanctioned[0] === LISTED, hit.warnings[0].message);
check('a hit overrides REVIEW and WILL_REVERT too', withScreening({ ...safe, verdict: 'REVIEW' }, [{ address: LISTED }], fresh).verdict === 'DO_NOT_SIGN' && withScreening({ ...safe, verdict: 'WILL_REVERT' }, [{ address: LISTED }], fresh).verdict === 'DO_NOT_SIGN');
check('no hit, fresh list → the result itself', withScreening(safe, [], fresh) === safe);
const stale = withScreening(safe, [], old);
check('no hit, stale list → verdict unchanged, one info line asking to update Guard', stale.verdict === 'SAFE_TO_SIGN' && stale.warnings.length === 2 && stale.warnings[1].severity === 'info' && /is \d+ days old: update Leeway Guard/.test(stale.warnings[1].message), stale.warnings[1].message);

/* ---------- 4. background: tx, batch, signature, message, scan ---------- */
const store = {};
let onMessage;
let fetches = 0;
globalThis.fetch = async () => { fetches++; throw new TypeError('Failed to fetch'); }; // every network call fails: the local checks must still decide
globalThis.chrome = {
  storage: { local: {
    get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); },
    set: async (o) => { Object.assign(store, structuredClone(o)); },
    remove: async (k) => { delete store[k]; },
  } },
  runtime: { onMessage: { addListener: (f) => { onMessage = f; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {} },
};
await import('../background.js');
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));

let a = await send({ type: 'analyze', payload: { kind: 'tx', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, tx: { from: FROM, to: LISTED, value: '0x1', data: '0x' } } });
check('tx to a listed address with the RPC down → DO_NOT_SIGN (not "Could not check"), the sanctions line first', a.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(a.warnings[0].message) && a.sanctioned?.[0] === LISTED, `${a.verdict} · ${a.warnings[0]?.message}`);
check('… and it is never remembered as a counterparty', !a.counterparties);
a = await send({ type: 'analyze', payload: { kind: 'tx', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, tx: { from: FROM, to: TOKEN, data: '0xa9059cbb' + pad(LISTED) + num(5) } } });
check('ERC-20 transfer to a listed recipient → DO_NOT_SIGN', a.verdict === 'DO_NOT_SIGN' && a.sanctioned?.[0] === LISTED, a.verdict);
a = await send({ type: 'analyze', payload: { kind: 'batch', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, calls: [{ to: TOKEN, data: '0x095ea7b3' + pad(CLEAN) + num(1) }, { to: TOKEN, data: '0xa9059cbb' + pad(LISTED) + num(5) }] } });
check('batch: the call naming the listed address is marked, the batch is DO_NOT_SIGN', a.verdict === 'DO_NOT_SIGN' && a.calls?.[1]?.verdict === 'DO_NOT_SIGN' && a.calls[1].note === 'names a sanctioned address', JSON.stringify(a.calls?.map((c) => [c.verdict, c.note])));
a = await send({ type: 'analyze', payload: { kind: 'tx', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, tx: { from: FROM, to: CLEAN, value: '0x1', data: '0x' } } });
check('a clean recipient with the RPC down stays "Could not check"', a.verdict === 'ERROR', a.verdict);
const permit = { primaryType: 'Permit', domain: { name: 'USD Coin', chainId: 8453, verifyingContract: TOKEN }, message: { owner: FROM, spender: LISTED, value: '1000000', nonce: '0', deadline: String(Math.floor(Date.now() / 1000) + 3600) } };
a = await send({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, typed: permit } });
check('permit with a listed spender → DO_NOT_SIGN, not remembered', a.verdict === 'DO_NOT_SIGN' && a.sanctioned?.[0] === LISTED && !a.counterparties, a.verdict);
a = await send({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, typed: { primaryType: 'Order', domain: { name: 'App' }, message: { maker: FROM, items: [{ beneficiary: LISTED, amount: '1' }] } } } });
check('unknown typed data naming a listed address anywhere in the message → DO_NOT_SIGN', a.verdict === 'DO_NOT_SIGN' && a.sanctioned?.[0] === LISTED, a.verdict);
a = await send({ type: 'analyze', payload: { kind: 'message', method: 'personal_sign', message: `Send the funds to ${LISTED} today`, from: FROM, origin: 'https://dapp.example' } });
check('a plain message naming a listed address → DO_NOT_SIGN', a.verdict === 'DO_NOT_SIGN' && a.sanctioned?.[0] === LISTED, a.verdict);
a = await send({ type: 'analyze', payload: { kind: 'message', method: 'personal_sign', message: 'hello', from: FROM, origin: 'https://dapp.example' } });
check('a plain message without one stays as analysed', a.verdict === 'SAFE_TO_SIGN');
const sl = await send({ type: 'sanctions' });
check('the popup can read the list status', sl.list === 'OFAC SDN' && sl.list_date === SANCTIONS.list_date && typeof sl.stale === 'boolean' && sl.count === SANCTIONS.count);
const scan = await send({ type: 'scan', text: `look at ${LISTED} please` });
check('Scan with Leeway: a listed address is flagged with the list and date even with GoPlus unreachable', scan.flagged === true && /on the OFAC SDN sanctions list \(dated/.test(scan.flags[0]), JSON.stringify(scan.flags));
const scanClean = await send({ type: 'scan', text: CLEAN });
check('Scan with Leeway: a clean address is not flagged by the list', scanClean.flagged === false);

console.log(failed ? `\n${failed} check(s) failed` : '\nall screening checks passed');
process.exit(failed ? 1 : 0);
