// Leeway Guard WP-1 "Lists": the bundled lists' load checks (lib/lists.js), the fail-closed rule (lib/screen.js), the
// OFAC-wins rule for an address on both lists, no false positives on canonical contracts and real-dApp shapes, and the
// sender check for privileged messages (lib/sender.js, background.js). Offline: every network call fails.
// Usage: node test/lists.test.mjs
import crypto from 'node:crypto';
import { sha256Hex, addressesDigest, checkSanctions, checkMalicious, buildScreening } from '../lib/lists.js';
import { MALICIOUS, MALICIOUS_PIN } from '../lib/malicious-list.js';
import { SANCTIONS, KNOWN_ERC20 } from '../lib/sanctions-list.js';
import { screenCalls, screenPayload, withScreening, listStatus, sanctionsMessage, LIST, INTEGRITY } from '../lib/screen.js';
import { screenCallsDetail, screenReasonsDetail } from '../lib/sanctions-core.js';
import { fromExtensionPage, allowedFrom, PRIVILEGED } from '../lib/sender.js';
import { TOKENS } from '../lib/onchain.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const clone = (x) => JSON.parse(JSON.stringify(x));
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const lc = (s) => String(s).toLowerCase();
const here = path.dirname(fileURLToPath(import.meta.url));

/* ---------- 1. SHA-256 and digests ---------- */
const node256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
check('sha256Hex equals node:crypto on empty, short, 55/56/64-byte boundaries, long and non-ASCII input', ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'x'.repeat(100_000), 'é😀'.repeat(77)].every((s) => sha256Hex(s) === node256(s)));
check('addressesDigest is the server rule (lower case, unique, sorted, one per line)', addressesDigest(['0xB', '0xa', '0xb']) === node256('0xa\n0xb'));

/* ---------- 2. the bundled lists pass their checks ---------- */
check('the bundled OFAC list passes its check', checkSanctions(SANCTIONS).ok && INTEGRITY.sanctions.ok, JSON.stringify(checkSanctions(SANCTIONS).errors));
const good = checkMalicious(MALICIOUS, MALICIOUS_PIN);
check('the bundled malicious list passes its check against the pin: 703 entries, each with its source', good.ok && good.entries.size === 703 && INTEGRITY.malicious.ok && [...good.entries.values()].every((e) => e.kind === 'malicious' && e.list && e.list_date && e.source), JSON.stringify(good.errors));
check('the pin is the server pin (list date, count, both digests)', MALICIOUS_PIN.list_date === MALICIOUS.list_date && MALICIOUS_PIN.count === 703 && MALICIOUS_PIN.addresses_sha256 === MALICIOUS.addresses_sha256 && MALICIOUS_PIN.entries_sha256 === MALICIOUS.entries_sha256);
check('the screening map holds both lists, OFAC first, no address twice', LIST.map.size === SANCTIONS.count + MALICIOUS.count && [...LIST.map.values()].filter((e) => e.kind === 'malicious').length === 703);
check('the MyEtherWallet darklist travels with its MIT notice', /MIT License/.test(MALICIOUS.sources.find((s) => s.id === 'mew-darklist')?.license_text || '') && /Copyright \(c\) 2020 MyEtherWallet/.test(MALICIOUS.sources.find((s) => s.id === 'mew-darklist').license_text));

/* ---------- 3. tampered or truncated lists fail closed ---------- */
const mew = 'mew-darklist', fbi = 'fbi-ic3-i-022625';
const variants = [
  ['truncated: the last address of a source dropped', (m) => { m.addresses[mew].pop(); }],
  ['truncated and the counts edited to match', (m) => { m.addresses[mew].pop(); m.count--; m.sources.find((s) => s.id === mew).count--; }],
  ['one address replaced by another', (m) => { m.addresses[fbi][0] = '0x' + 'ab'.repeat(20); }],
  ['an address moved to the other source', (m) => { m.addresses[mew].push(m.addresses[fbi].shift()); m.addresses[mew].sort(); m.sources.find((s) => s.id === fbi).count--; m.sources.find((s) => s.id === mew).count++; }],
  ['an address listed twice', (m) => { m.addresses[mew].push(m.addresses[fbi][0]); }],
  ['an address in upper case', (m) => { m.addresses[fbi][1] = m.addresses[fbi][1].toUpperCase().replace('0X', '0x'); }],
  ['the digests recomputed for an edited list (it no longer matches the pin)', (m) => { m.addresses[mew].pop(); m.count--; m.sources.find((s) => s.id === mew).count--; const all = Object.values(m.addresses).flat(); m.addresses_sha256 = addressesDigest(all); m.entries_sha256 = sha256Hex(Object.entries(m.addresses).flatMap(([id, xs]) => xs.map((a) => `${a} ${id}`)).sort().join('\n')); }],
  ['the source list emptied', (m) => { m.sources = []; }],
  ['the addresses removed', (m) => { m.addresses = {}; }],
  ['a wrong format', (m) => { m.format = 'leeway-malicious/v0'; }],
  ['a source renamed to an empty name', (m) => { m.sources[0].name = ''; }],
];
for (const [name, edit] of variants) {
  const m = clone(MALICIOUS); edit(m);
  const r = checkMalicious(m, MALICIOUS_PIN);
  check(`malicious list ${name} → fails its check, no entry is used`, !r.ok && r.entries.size === 0 && r.errors.length > 0, r.errors[0]);
}
check('no pin → fails its check', !checkMalicious(MALICIOUS, null).ok);
check('a missing list → fails its check', !checkMalicious(undefined, MALICIOUS_PIN).ok);
const ofacCut = clone(SANCTIONS); ofacCut.addresses.pop();
const ofacSwap = clone(SANCTIONS); ofacSwap.addresses[0] = '0x' + 'cd'.repeat(20);
check('OFAC list truncated, or one address swapped → fails its check', !checkSanctions(ofacCut).ok && !checkSanctions(ofacSwap).ok && !checkSanctions({ ...SANCTIONS, addresses: [] }).ok);

// a build with a broken malicious list: its addresses are not used, the OFAC ones still are, and every card stays at
// least "Review carefully" with a line that says why
const cut = clone(MALICIOUS); cut.addresses[mew].pop();
const broken = buildScreening({ sanctions: SANCTIONS, malicious: cut, pin: MALICIOUS_PIN });
const MAL = MALICIOUS.addresses[fbi][0], OFAC = SANCTIONS.addresses[0], CLEAN = '0x' + '4'.repeat(40), USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
check('broken malicious list: OFAC still screens, the malicious entries are not used, the build reports it', !broken.integrity.malicious.ok && broken.integrity.sanctions.ok && broken.list.map.has(OFAC) && !broken.list.map.has(MAL) && broken.list.broken === false);
const bStatus = listStatus(SANCTIONS, Date.parse(`${SANCTIONS.list_date}T12:00:00Z`), broken.integrity);
check('listStatus reports the broken list (ok false, its error) and broken: true, the OFAC line unchanged', bStatus.broken === true && bStatus.lists[1].ok === false && /truncated|digest/.test(bStatus.lists[1].error) && bStatus.lists[0].ok === true && bStatus.list === 'OFAC SDN', JSON.stringify(bStatus.lists[1]));
const safe = { verdict: 'SAFE_TO_SIGN', kind: 'tx', summary: 'Sends 1 USDC.', warnings: [] };
const fc = withScreening(safe, [], bStatus);
check('fail closed: a "Looks safe" card becomes "Review carefully" with a high line naming the broken list and "Reinstall"', fc.verdict === 'REVIEW' && fc.warnings[0].severity === 'high' && /malicious-address list failed its integrity check/.test(fc.warnings[0].message) && /Reinstall Leeway Guard/.test(fc.warnings[0].message) && /not fully screened/.test(fc.summary), fc.warnings[0]?.message);
const fcRev = withScreening({ ...safe, verdict: 'REVIEW', summary: 'keep me' }, [], bStatus);
const fcRed = withScreening({ ...safe, verdict: 'DO_NOT_SIGN', summary: 'drainer' }, [], bStatus);
check('fail closed never weakens: Review and Do not sign stay, their summaries too', fcRev.verdict === 'REVIEW' && fcRev.summary === 'keep me' && fcRed.verdict === 'DO_NOT_SIGN' && fcRed.summary === 'drainer');
const hitBroken = withScreening(safe, screenReasonsDetail([OFAC], broken.list).sanctioned, bStatus);
check('with a broken malicious list an OFAC hit is still Do not sign, its line first, the broken-list line next', hitBroken.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(hitBroken.warnings[0].message) && /integrity check/.test(hitBroken.warnings[1].message));
const bothBroken = buildScreening({ sanctions: ofacCut, malicious: cut, pin: MALICIOUS_PIN });
check('both lists broken → an empty map, both reported', bothBroken.list.map.size === 0 && !bothBroken.integrity.sanctions.ok && !bothBroken.integrity.malicious.ok);

/* ---------- 4. an address on both lists reads as sanctioned (the server's rule) ---------- */
const dup = clone(MALICIOUS);
dup.addresses[fbi] = [...dup.addresses[fbi], OFAC].sort(); dup.count++; dup.sources.find((s) => s.id === fbi).count++;
dup.addresses_sha256 = addressesDigest(Object.values(dup.addresses).flat());
dup.entries_sha256 = sha256Hex(Object.entries(dup.addresses).flatMap(([id, xs]) => xs.map((a) => `${a} ${id}`)).sort().join('\n'));
const dupPin = { list_date: dup.list_date, count: dup.count, addresses_sha256: dup.addresses_sha256, entries_sha256: dup.entries_sha256 };
const both = buildScreening({ sanctions: SANCTIONS, malicious: dup, pin: dupPin });
const e = both.list.map.get(OFAC);
check('double hit: the address keeps its OFAC entry (no kind "malicious")', both.integrity.malicious.ok && e && e.list === 'OFAC SDN' && e.kind == null, JSON.stringify(e));
const dh = screenCallsDetail([{ to: USDC, data: '0xa9059cbb' + pad(OFAC) + num(1) }], {}, both.list);
const dhCard = withScreening(safe, dh.sanctioned, listStatus());
check('double hit: the card reads "Sanctioned address" and the sanctions summary, with no malicious line', dhCard.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(dhCard.warnings[0].message) && /sanctioned address \(OFAC SDN\)/.test(dhCard.summary) && !dhCard.malicious && dhCard.sanctioned?.[0] === OFAC && dh.reason.startsWith('sanctioned address'));
check('a malicious hit reads with its source and date; a sanctions hit with the OFAC list', /^Flagged as malicious \(FBI IC3 PSA I-022625-PSA, 2025-02-26\)/.test(sanctionsMessage({ address: MAL, kind: 'malicious', list: 'FBI IC3 PSA I-022625-PSA', list_date: '2025-02-26' }, listStatus())) && /^Sanctioned address: .* OFAC SDN list/.test(sanctionsMessage({ address: OFAC }, listStatus())));

/* ---------- 5. no false positives on canonical contracts and real-dApp shapes ---------- */
// every address Guard's own code names (routers, Permit2, Multicall3, Safe, delegates, tokens), the curated ERC-20 set
// and the token table: none is on either list
const libDir = path.join(here, '..', 'lib');
const files = ['../background.js', '../content.js', '../inject.js', ...fs.readdirSync(libDir).filter((f) => f.endsWith('.js') && !/^(sanctions-list|malicious-list)\.js$/.test(f))];
const known = new Set();
for (const f of files) for (const m of fs.readFileSync(path.join(libDir, f), 'utf8').matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)) known.add(lc(m[0]));
for (const a of KNOWN_ERC20) known.add(lc(a));
for (const t of Object.values(TOKENS)) for (const [a] of Object.values(t)) known.add(lc(a));
const fp = [...known].filter((a) => LIST.map.has(a));
check(`none of the ${known.size} addresses Guard names (routers, Permit2, Multicall3, Safe, delegates, curated tokens) is on either list`, known.size > 60 && fp.length === 0, fp.join(','));
// the low-entropy guard: a listed address made of a repeated nibble or mostly zeros would match padding in any calldata
const lowEntropy = [...LIST.map.keys()].filter((a) => /(.)\1{9}/.test(a.slice(2)) || (a.slice(2).match(/0/g) || []).length > 16);
check('no listed address is low-entropy (it could match padding in ordinary calldata)', lowEntropy.length === 0, lowEntropy.join(','));
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3', UR = '0x6ff5693b99212da76ad316178a184ab56d299b43', MC3 = '0xca11bde05977b3631167028862be2a173976ca11', ME = '0x' + '1'.repeat(40);
const bytes = (hex) => { const h = hex.replace(/^0x/, ''); return num(h.length / 2) + h.padEnd(Math.ceil(h.length / 64) * 64, '0'); };
const REAL = [
  ['Uniswap app: approve(Permit2, max) on Base USDC', [{ to: USDC, data: '0x095ea7b3' + pad(PERMIT2) + 'f'.repeat(64) }]],
  ['Uniswap app: Universal Router execute with a V3 path USDC → WETH', [{ to: UR, data: '0x3593564c' + num(0x60) + num(0xa0) + num(9999999999) + num(1) + '00'.repeat(32) + num(1) + num(0x20) + bytes(pad(ME) + num(1) + num(0) + num(0xa0) + num(1) + num(43) + USDC.slice(2) + '0001f4' + '4200000000000000000000000000000000000006' + '00'.repeat(21)) }]],
  ['Multicall3 aggregate3 of two USDC transfers to plain recipients', [{ to: MC3, data: '0x82ad56cb' + num(0x20) + num(1) + num(0x20) + pad(USDC) + num(0) + num(0x60) + bytes('0xa9059cbb' + pad(CLEAN) + num(5)) }]],
  ['Safe execTransaction of a USDC transfer', [{ to: '0x' + '5'.repeat(40), data: '0x6a761202' + pad(USDC) + num(0) + num(0x140) + num(0) + num(0) + num(0) + num(0) + pad('0x' + '0'.repeat(40)) + pad('0x' + '0'.repeat(40)) + num(0x160) + bytes('0xa9059cbb' + pad(CLEAN) + num(5)) + num(0) }]],
];
for (const [name, calls] of REAL) check(`real-dApp shape · ${name}: no hit on either list`, screenCalls(calls) === null);
const permitSingle = { domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 }, message: { details: { token: USDC, amount: '1461501637330902918203684832716283019655932542975', expiration: '1735689600', nonce: '0' }, spender: UR, sigDeadline: '1735689600' } };
check('real-dApp shape · Uniswap PermitSingle to the Universal Router: no hit', screenPayload(permitSingle) === null);
check('real-dApp shape · a SIWE message with a nonce and the account: no hit', screenPayload(`app.example wants you to sign in with your Ethereum account:\n${ME}\n\nURI: https://app.example\nVersion: 1\nChain ID: 8453\nNonce: 32891756\nIssued At: 2026-12-27T00:00:00Z`) === null);

/* ---------- 6. the sender check (lib/sender.js) ---------- */
const runtime = { id: 'guard-test', getURL: (p = '') => `chrome-extension://guard-test/${p}` };
const fx = { id: 'guard-test', getURL: (p = '') => `moz-extension://1b2c3d4e-0000-4000-8000-000000000000/${p}` };
const popup = { id: 'guard-test', url: 'chrome-extension://guard-test/popup.html' };
const extTab = { id: 'guard-test', url: 'chrome-extension://guard-test/welcome.html', tab: { id: 7 } };
const content = { id: 'guard-test', url: 'https://evil.example/drain', tab: { id: 7 }, frameId: 0 };
check('the privileged types are "set" and "forget-recipients"', PRIVILEGED.size === 2 && PRIVILEGED.has('set') && PRIVILEGED.has('forget-recipients'));
check('the popup and a Guard page open in a tab are extension pages (Chrome and Firefox URLs)', fromExtensionPage(popup, runtime) && fromExtensionPage(extTab, runtime) && fromExtensionPage({ id: 'guard-test', url: 'moz-extension://1b2c3d4e-0000-4000-8000-000000000000/popup.html' }, fx));
check('a content script (web page URL) is not, with or without a tab', !fromExtensionPage(content, runtime) && !fromExtensionPage({ ...content, tab: undefined }, runtime));
check('look-alike URLs, another extension id, a missing URL or a runtime without getURL are refused', !fromExtensionPage({ id: 'guard-test', url: 'chrome-extension://guard-test.evil/popup.html' }, runtime) && !fromExtensionPage({ id: 'guard-test', url: 'https://x.example/?chrome-extension://guard-test/' }, runtime) && !fromExtensionPage({ ...popup, id: 'other' }, runtime) && !fromExtensionPage({ id: 'guard-test' }, runtime) && !fromExtensionPage(popup, { id: 'guard-test' }) && !fromExtensionPage(popup, undefined) && !fromExtensionPage(popup, { id: 'guard-test', getURL: () => 'https://leeway.icu/' }) && !fromExtensionPage(popup, { id: 'guard-test', getURL: () => { throw new Error('x'); } }));
check('allowedFrom: ordinary types from anyone (state, analyze, decision, badge), privileged ones only from extension pages', ['state', 'analyze', 'decision', 'badge', 'recipients', 'sanctions', 'scan'].every((t) => allowedFrom({ type: t }, content, runtime)) && !allowedFrom({ type: 'set' }, content, runtime) && !allowedFrom({ type: 'forget-recipients' }, content, runtime) && allowedFrom({ type: 'set' }, popup, runtime));

// background.js end to end, with a stub runtime that knows its own URL
const store = {};
let onMessage;
globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
globalThis.chrome = {
  storage: { local: {
    get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); },
    set: async (o) => { Object.assign(store, structuredClone(o)); },
    remove: async (k) => { delete store[k]; },
  } },
  runtime: { ...runtime, onMessage: { addListener: (f) => { onMessage = f; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {} },
};
await import('../background.js');
const send = (msg, sender) => new Promise((res) => onMessage(msg, sender, res));
let r = await send({ type: 'set', values: { enabled: false, paused: ['app.example'] } }, content);
check('background: "set" from a content script is refused and changes nothing', r?.error === 'not allowed from this sender' && store.enabled === undefined && store.paused === undefined, JSON.stringify(r));
r = await send({ type: 'set', values: { enabled: false } }, popup);
check('background: "set" from the popup still works', r?.enabled === false && store.enabled === false, JSON.stringify(r));
await send({ type: 'set', values: { enabled: true } }, popup);
await send({ type: 'decision', decision: 'continue', counterparties: [CLEAN] }, content);
r = await send({ type: 'forget-recipients' }, content);
const mem = await send({ type: 'recipients' }, content);
check('background: "forget-recipients" from a content script is refused, the memory stays', r?.error === 'not allowed from this sender' && mem.count === 1, JSON.stringify([r, mem]));
r = await send({ type: 'forget-recipients' }, popup);
check('background: "forget-recipients" from the popup clears the memory', r?.count === 0 && (await send({ type: 'recipients' }, popup)).count === 0);
r = await send({ type: 'state' }, content);
check('background: a content script can still read the state (the overlay needs it)', r?.enabled === true && Array.isArray(r.paused));

console.log(failed ? `\n${failed} check(s) failed` : `\nall ${passed} list checks passed`);
process.exit(failed ? 1 : 0);
