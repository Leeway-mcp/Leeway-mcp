import './webcrypto.mjs';
// Leeway Guard WP-1 "Lists": the bundled lists' load checks (lib/lists.js), the fail-closed rule (lib/screen.js), the
// OFAC-wins rule for an address on both lists, no false positives on canonical contracts and real-dApp shapes, and the
// sender check for privileged messages (lib/sender.js, background.js). Offline: every network call fails.
// Usage: node test/lists.test.mjs
import crypto from 'node:crypto';
import { sha256Hex, addressesDigest, checkSanctions, checkMalicious, buildScreening } from '../lib/lists.js';
import { MALICIOUS, MALICIOUS_PIN } from '../lib/malicious-list.js';
import { SANCTIONS, SANCTIONS_PIN, KNOWN_ERC20 } from '../lib/sanctions-list.js';
import { screenCalls, screenPayload, withScreening, listStatus, sanctionsMessage, LIST, INTEGRITY } from '../lib/screen.js';
import { screenCallsDetail, screenReasonsDetail, sourcesCanonical } from '../lib/sanctions-core.js';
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
check('the bundled OFAC list passes its check against its pin (the server\'s BUNDLED_PIN)', checkSanctions(SANCTIONS, SANCTIONS_PIN).ok && INTEGRITY.sanctions.ok && SANCTIONS_PIN.count === SANCTIONS.count && SANCTIONS_PIN.addresses_sha256 === SANCTIONS.addresses_sha256 && SANCTIONS_PIN.sha256 === SANCTIONS.sha256, JSON.stringify(checkSanctions(SANCTIONS, SANCTIONS_PIN).errors));
const good = checkMalicious(MALICIOUS, MALICIOUS_PIN);
check('the bundled malicious list passes its check against the pin: 703 entries, each with its source', good.ok && good.entries.size === 703 && INTEGRITY.malicious.ok && [...good.entries.values()].every((e) => e.kind === 'malicious' && e.list && e.list_date && e.source), JSON.stringify(good.errors));
check('the pin is the server pin (list date, count, the three digests); sources_sha256 covers the sources as bundled', MALICIOUS_PIN.list_date === MALICIOUS.list_date && MALICIOUS_PIN.count === 703 && MALICIOUS_PIN.addresses_sha256 === MALICIOUS.addresses_sha256 && MALICIOUS_PIN.entries_sha256 === MALICIOUS.entries_sha256 && MALICIOUS_PIN.sources_sha256 === MALICIOUS.sources_sha256 && sha256Hex(sourcesCanonical(MALICIOUS.sources)) === MALICIOUS.sources_sha256);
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
  // the attribution a card shows is pinned too (sources_sha256, review S4)
  ['a source renamed ("FBI confirmed scam list")', (m) => { m.sources[1].name = 'FBI confirmed scam list'; }],
  ['the two source names swapped', (m) => { const n = m.sources[0].name; m.sources[0].name = m.sources[1].name; m.sources[1].name = n; }],
  ['a source date moved forward', (m) => { m.sources[1].published = '2026-12-01'; }],
  ['a source date in the future', (m) => { m.sources[0].published = '2099-01-01'; }],
  ['a source URL set to http', (m) => { m.sources[0].url = 'http://evil.example'; }],
  ['the MIT licence text removed', (m) => { delete m.sources[1].license_text; m.sources[1].license = ''; }],
  ['a source description rewritten', (m) => { m.sources[0].description = 'Confirmed scam wallets'; }],
  ['the years of the reports changed', (m) => { m.sources[1].reports = '2024–2026'; }],
  ['an extra source without addresses', (m) => { m.sources.push({ id: 'extra', name: 'Extra', published: '2026-01-01', url: 'https://x.example', license: 'MIT', count: 5 }); }],
  ['an extra source with [] addresses and count 0', (m) => { m.sources.push({ id: 'extra', name: 'Extra', published: '2026-01-01', url: 'https://x.example', license: 'MIT', count: 0 }); m.addresses.extra = []; }],
  ['a source edit with sources_sha256 recomputed (it no longer matches the pin)', (m) => { m.sources[1].name = 'Another darklist'; m.sources_sha256 = sha256Hex(sourcesCanonical(m.sources)); }],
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
check('OFAC list truncated, or one address swapped → fails its check', !checkSanctions(ofacCut, SANCTIONS_PIN).ok && !checkSanctions(ofacSwap, SANCTIONS_PIN).ok && !checkSanctions({ ...SANCTIONS, addresses: [] }, SANCTIONS_PIN).ok);
const ofacConsistent = clone(SANCTIONS); ofacConsistent.addresses.shift(); ofacConsistent.count--; ofacConsistent.addresses_sha256 = addressesDigest(ofacConsistent.addresses);
check('OFAC list with one address removed and count and digest recomputed, or its date moved (the stale line silenced) → fails against the pin; no pin → fails', !checkSanctions(ofacConsistent, SANCTIONS_PIN).ok && checkSanctions(ofacConsistent, { ...SANCTIONS_PIN, count: ofacConsistent.count, addresses_sha256: ofacConsistent.addresses_sha256 }).ok && !checkSanctions({ ...SANCTIONS, list_date: '2026-12-26' }, SANCTIONS_PIN).ok && !checkSanctions(SANCTIONS, null).ok);

// a build with a broken malicious list: its addresses are not used, the OFAC ones still are, and every card stays at
// least "Review carefully" with a line that says why
const cut = clone(MALICIOUS); cut.addresses[mew].pop();
const broken = buildScreening({ sanctions: SANCTIONS, sanctionsPin: SANCTIONS_PIN, malicious: cut, pin: MALICIOUS_PIN });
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
const bothBroken = buildScreening({ sanctions: ofacCut, sanctionsPin: SANCTIONS_PIN, malicious: cut, pin: MALICIOUS_PIN });
check('both lists broken → an empty map, both reported', bothBroken.list.map.size === 0 && !bothBroken.integrity.sanctions.ok && !bothBroken.integrity.malicious.ok);

/* ---------- 4. an address on both lists reads as sanctioned (the server's rule) ---------- */
const dup = clone(MALICIOUS);
dup.addresses[fbi] = [...dup.addresses[fbi], OFAC].sort(); dup.count++; dup.sources.find((s) => s.id === fbi).count++;
dup.addresses_sha256 = addressesDigest(Object.values(dup.addresses).flat());
dup.entries_sha256 = sha256Hex(Object.entries(dup.addresses).flatMap(([id, xs]) => xs.map((a) => `${a} ${id}`)).sort().join('\n'));
const dupPin = { list_date: dup.list_date, count: dup.count, addresses_sha256: dup.addresses_sha256, entries_sha256: dup.entries_sha256, sources_sha256: dup.sources_sha256 };
const both = buildScreening({ sanctions: SANCTIONS, sanctionsPin: SANCTIONS_PIN, malicious: dup, pin: dupPin });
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
check('the privileged types are "set", "forget-recipients" and "check" (the popup\'s address check)', PRIVILEGED.size === 3 && PRIVILEGED.has('set') && PRIVILEGED.has('forget-recipients') && PRIVILEGED.has('check'));
check('the popup and a Guard page open in a tab are extension pages (Chrome and Firefox URLs)', fromExtensionPage(popup, runtime) && fromExtensionPage(extTab, runtime) && fromExtensionPage({ id: 'guard-test', url: 'moz-extension://1b2c3d4e-0000-4000-8000-000000000000/popup.html' }, fx));
check('a content script (web page URL) is not, with or without a tab', !fromExtensionPage(content, runtime) && !fromExtensionPage({ ...content, tab: undefined }, runtime));
check('look-alike URLs, another extension id, a missing URL or a runtime without getURL are refused', !fromExtensionPage({ id: 'guard-test', url: 'chrome-extension://guard-test.evil/popup.html' }, runtime) && !fromExtensionPage({ id: 'guard-test', url: 'https://x.example/?chrome-extension://guard-test/' }, runtime) && !fromExtensionPage({ ...popup, id: 'other' }, runtime) && !fromExtensionPage({ id: 'guard-test' }, runtime) && !fromExtensionPage(popup, { id: 'guard-test' }) && !fromExtensionPage(popup, undefined) && !fromExtensionPage(popup, { id: 'guard-test', getURL: () => 'https://leeway.icu/' }) && !fromExtensionPage(popup, { id: 'guard-test', getURL: () => { throw new Error('x'); } }));
check('allowedFrom: ordinary types from anyone (state, analyze, decision, badge), privileged ones only from extension pages', ['state', 'analyze', 'decision', 'badge', 'recipients', 'sanctions', 'scan'].every((t) => allowedFrom({ type: t }, content, runtime)) && !allowedFrom({ type: 'set' }, content, runtime) && !allowedFrom({ type: 'forget-recipients' }, content, runtime) && !allowedFrom({ type: 'check' }, content, runtime) && allowedFrom({ type: 'set' }, popup, runtime) && allowedFrom({ type: 'check' }, popup, runtime));

// background.js end to end, with a stub runtime that knows its own URL
const store = {};
let onMessage;
globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
globalThis.chrome = {
  storage: { local: {
    get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); },
    set: async (o) => { Object.assign(store, structuredClone(o)); },
    remove: async (k) => { for (const x of [k].flat()) delete store[x]; },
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
store.recipients = [{ address: CLEAN, lastUsed: Date.now(), count: 1 }];
r = await send({ type: 'forget-recipients' }, content);
const mem = await send({ type: 'recipients' }, content);
check('background: "forget-recipients" from a content script is refused, the memory stays', r?.error === 'not allowed from this sender' && mem.count === 1, JSON.stringify([r, mem]));
r = await send({ type: 'forget-recipients' }, popup);
check('background: "forget-recipients" from the popup clears the memory', r?.count === 0 && (await send({ type: 'recipients' }, popup)).count === 0);
{
  // "check" (the popup's address check): refused for a content script before anything reaches the network
  let fetches = 0;
  const offline = globalThis.fetch;
  globalThis.fetch = async (...a) => { fetches++; return offline(...a); };
  store.recipients = [{ address: CLEAN, lastUsed: Date.now(), count: 1 }];
  r = await send({ type: 'check', text: CLEAN }, content);
  check('background: "check" from a content script is refused, with no request and no memory in the answer', r?.error === 'not allowed from this sender' && !r.rows && fetches === 0, JSON.stringify(r));
  r = await send({ type: 'check', text: CLEAN }, popup);
  check('background: "check" from the popup runs (offline here: "Partly checked", the memory used)', r?.ok === true && r.title === 'Partly checked' && fetches > 0 && r.rows.some((x) => x.key === 'lookalike' && /used 0x4444…4444 1 time before/.test(x.text)), JSON.stringify(r?.rows));
  globalThis.fetch = offline;
  delete store.recipients;
}

/* ---------- 7. "decision" carries only the id of a request the worker checked (review S1) ---------- */
const OWNER = '0x' + 'a'.repeat(40), USED = '0x1a2b' + '3'.repeat(32) + '9f0e', LOOK = '0x1a2b' + 'c'.repeat(32) + '9f0e';
const MEWA = MALICIOUS.addresses[mew][3];
const permitTo = (spender) => ({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://evil.example', from: OWNER, typed: { primaryType: 'Permit', domain: { name: 'USD Coin', chainId: 8453, verifyingContract: USDC }, message: { owner: OWNER, spender, value: '1000000', nonce: '0', deadline: String(Math.floor(Date.now() / 1000) + 3600) } } } });
const remembered = () => (store.recipients || []).map((x) => x.address);
store.recipients = [{ address: USED, lastUsed: Date.now(), count: 3 }];
let a = await send(permitTo(LOOK), content);
check('a permit to a look-alike of an address you used → Do not sign (look-alike), with a request id', a.verdict === 'DO_NOT_SIGN' && /Look-alike address/.test(a.warnings.map((w) => w.message).join(' ')) && /^[0-9a-f]{32}$/.test(a.request_id || '') && !a.counterparties, `${a.verdict} ${a.request_id}`);
r = await send({ type: 'decision', decision: 'continue', counterparties: [LOOK] }, content);
check('repro (look-alike laundering): a decision naming the look-alike without an id is ignored', r?.ok === false && !remembered().includes(LOOK), JSON.stringify(r));
r = await send({ type: 'decision', decision: 'continue', request_id: a.request_id, counterparties: [LOOK] }, content);
check('… and with the real id the worker remembers only what it computed (a flagged look-alike never), whatever the message names', r?.ok === true && !remembered().includes(LOOK));
a = await send(permitTo(LOOK), content);
check('… so the next permit to the look-alike is still Do not sign', a.verdict === 'DO_NOT_SIGN' && /Look-alike address/.test(a.warnings.map((w) => w.message).join(' ')), a.verdict);
for (let i = 0; i < 11; i++) await send({ type: 'decision', decision: 'continue', counterparties: Array.from({ length: 20 }, (_, k) => '0x' + (i * 20 + k + 1).toString(16).padStart(40, '7')) }, content);
check('repro (11-message memory flush): 11 decisions of 20 addresses each change nothing, the real address stays', remembered().length === 1 && remembered()[0] === USED, String(remembered().length));
await send({ type: 'decision', decision: 'continue', counterparties: [MEWA] }, content);
const pm = await send(permitTo(MEWA), content);
await send({ type: 'decision', decision: 'continue', request_id: pm.request_id }, content);
check('repro (planting a listed address): neither a named address nor a listed permit spender (continued with its id) is remembered', !remembered().includes(MEWA) && pm.verdict === 'DO_NOT_SIGN', remembered().join(','));
const statsBefore = (await send({ type: 'state' }, popup)).stats.blocked;
const rj = await send(permitTo(LOOK), content);
await send({ type: 'decision', decision: 'reject', request_id: rj.request_id }, content);
const replay = await send({ type: 'decision', decision: 'reject', request_id: rj.request_id }, content);
for (let i = 0; i < 3; i++) await send({ type: 'decision', decision: 'reject' }, content);
check('a replayed id and decisions without an id are ignored: one Reject counted once', replay?.ok === false && (await send({ type: 'state' }, popup)).stats.blocked === statsBefore + 1, JSON.stringify(replay));
const fresh1 = '0x' + '6'.repeat(38) + '01';
const ot = await send(permitTo(fresh1), content);
r = await send({ type: 'decision', decision: 'continue', request_id: ot.request_id }, { ...content, tab: { id: 8 } });
check('an id used from another tab is ignored and left for its own tab (not spent by the other tab)', r?.ok === false && !remembered().includes(fresh1) && (await send({ type: 'decision', decision: 'reject', request_id: ot.request_id }, content))?.ok === true);
const ok1 = await send(permitTo(fresh1), content);
r = await send({ type: 'decision', decision: 'continue', request_id: ok1.request_id }, content);
check('the normal flow still works: Continue on a clean permit remembers its spender', r?.ok === true && remembered().includes(fresh1) && Array.isArray(ok1.counterparties) && ok1.counterparties.includes(fresh1), JSON.stringify(ok1.counterparties));
const ids = [];
for (let i = 0; i < 51; i++) ids.push((await send(permitTo('0x' + (0x5000 + i).toString(16).padStart(40, '5')), content)).request_id);
check('at most 8 open requests per tab: that tab\'s oldest id is dropped, its newest still works', (await send({ type: 'decision', decision: 'continue', request_id: ids[0] }, content))?.ok === false && (await send({ type: 'decision', decision: 'continue', request_id: ids[42] }, content))?.ok === false && (await send({ type: 'decision', decision: 'reject', request_id: ids[50] }, content))?.ok === true);
// a page that sends many requests and continues each: at most 40 new addresses per hour, the old memory survives
store.recipients = [{ address: USED, lastUsed: Date.now() - 1000, count: 3 }]; delete store.recipientAdds;
for (let i = 0; i < 60; i++) { const x = await send(permitTo('0x' + (0x9000 + i).toString(16).padStart(40, '8')), content); await send({ type: 'decision', decision: 'continue', request_id: x.request_id }, content); }
check('flush through real requests: 60 continued permits to new spenders from one site add at most 10 new addresses an hour; the real address stays', remembered().length === 11 && remembered().includes(USED), String(remembered().length));
store.paused = ['evil.example', 'other.example']; store.history = [{ site: 'https://bank.example', verdict: 'SAFE_TO_SIGN' }];
const cs = await send({ type: 'state' }, content), pp = await send({ type: 'state' }, popup);
check('"state" to a content script: on/off and its own site\'s pause only (no history, no counters, no other sites); the popup gets all', cs.enabled === true && JSON.stringify(cs.paused) === '["evil.example"]' && !('history' in cs) && !('stats' in cs) && pp.history?.length === 1 && pp.paused.length === 2, JSON.stringify(cs));
store.paused = []; store.history = [];

/* ---------- 7b. budgets per tab and per site; memory eviction (review round 2, R2-S2) ---------- */
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const tabSender = (id, host) => ({ id: 'guard-test', url: `https://${host}/app`, tab: { id }, frameId: 0 });
const signHi = { type: 'analyze', payload: { kind: 'message', method: 'personal_sign', chainId: '0x2105', origin: 'https://evil.example', from: OWNER, message: '0x6869' } };
const addr = (n, fill) => '0x' + n.toString(16).padStart(40, fill);
store.recipients = []; delete store.recipientAdds;
const realCard = await send(permitTo(addr(0xa11ce, '2')), tabSender(17, 'app.example'));
for (let i = 0; i < 50; i++) await send(signHi, tabSender(3, 'evil.example'));
r = await send({ type: 'decision', decision: 'continue', request_id: realCard.request_id }, tabSender(17, 'app.example'));
check('repro (pending store): 50 cheap requests from tab 3 do not drop the card open in tab 17; its Continue still remembers the spender', r?.ok === true && remembered().includes(addr(0xa11ce, '2')), JSON.stringify(r));
const cards = [await send(permitTo(addr(0xb0b, '2')), tabSender(18, 'app.example'))];
for (let t = 0; t < 7; t++) for (let i = 0; i < 8; i++) await send(signHi, tabSender(30 + t, 'evil.example'));
r = await send({ type: 'decision', decision: 'reject', request_id: cards[0].request_id }, tabSender(18, 'app.example'));
check('… nor do 7 tabs filling the store to its cap of 50: the tabs holding the most give up their oldest, tab 18\'s one card stays', r?.ok === true, JSON.stringify(r));
store.recipients = [{ address: USED, lastUsed: Date.now() - 1000, count: 3 }]; delete store.recipientAdds;
for (let i = 0; i < 40; i++) { const x = await send(permitTo(addr(0xc000 + i, '3')), tabSender(3, 'evil.example')); await send({ type: 'decision', decision: 'continue', request_id: x.request_id }, tabSender(3, 'evil.example')); }
const evilAdded = remembered().filter((x) => x.startsWith('0x3333')).length;
const mine = await send(permitTo(addr(0xd00d, '2')), tabSender(9, 'bank.example'));
await send({ type: 'decision', decision: 'continue', request_id: mine.request_id }, tabSender(9, 'bank.example'));
check('repro (remember budget): a page that continues 40 new spenders in an hour gets 10 remembered; your own new counterparty on another site that hour is still remembered', evilAdded === 10 && remembered().includes(addr(0xd00d, '2')), `${evilAdded} · ${remembered().includes(addr(0xd00d, '2'))}`);
// the memory full (200): your address used 3 times, and 199 addresses used once a week ago on other sites
const WEEK = 7 * 86_400_000;
store.recipients = [{ address: USED, lastUsed: Date.now() - 2 * WEEK, count: 3 }, ...Array.from({ length: 199 }, (_, i) => ({ address: addr(0xe0000 + i, '1'), lastUsed: Date.now() - WEEK - i, count: 1, site: 'app.example', since: Date.now() - WEEK - i }))];
delete store.recipientAdds;
let n = 0;
for (let h = 0; h < 5; h++, skew += 60 * 60_000) for (let i = 0; i < 12; i++) { const x = await send(permitTo(addr(0xf000 + n++, '3')), tabSender(3, 'evil.example')); await send({ type: 'decision', decision: 'continue', request_id: x.request_id }, tabSender(3, 'evil.example')); }
const kept = remembered();
check('repro (memory flush): a page open 5 hours, continuing 60 new spenders, keeps at most one entry; your address used 3 times and 198 of the 199 others stay', kept.length === 200 && kept.includes(USED) && kept.filter((x) => x.startsWith('0x3333')).length === 1 && kept.filter((x) => x.startsWith('0x1111')).length === 198, `${kept.length} · ${kept.includes(USED)} · ${kept.filter((x) => x.startsWith('0x3333')).length}`);
const ent = (store.recipients || []).find((e) => e.address === kept.find((x) => x.startsWith('0x3333')));
check('… entries keep the host they were first used on and when (on this device only)', ent?.site === 'evil.example' && Number.isFinite(ent?.since));
// your own use later the same day protects what you confirm: a second use a day later makes an entry established
skew += 86_400_000;
const again = await send(permitTo(addr(0xe0000, '1')), tabSender(9, 'app.example'));
await send({ type: 'decision', decision: 'continue', request_id: again.request_id }, tabSender(9, 'app.example'));
const e2 = (store.recipients || []).find((e) => e.address === addr(0xe0000, '1'));
check('an address used again a day later counts twice and is established (evicted only after unestablished ones)', e2?.count === 2 && e2.lastUsed - e2.since >= 86_400_000, JSON.stringify(e2));
Date.now = realNow; skew = 0;
store.recipients = []; delete store.recipientAdds;

/* ---------- 7c. Clear, the hourly log, registrable domains, eviction ties (review round 3) ---------- */
Date.now = () => realNow() + skew;
store.recipients = []; delete store.recipientAdds;
for (let i = 0; i < 3; i++) { const x = await send(permitTo(addr(0x7100 + i, '3')), tabSender(41, 'shop.example')); await send({ type: 'decision', decision: 'continue', request_id: x.request_id }, tabSender(41, 'shop.example')); }
const openCard = await send(permitTo(addr(0x7200, '3')), tabSender(41, 'shop.example'));
check('before Clear: remembered addresses and an add log with the site and time', remembered().length === 3 && store.recipientAdds?.length === 3 && store.recipientAdds.every((x) => x.site === 'shop.example' && Number.isFinite(x.t)));
await send({ type: 'forget-recipients' }, popup);
await send({ type: 'decision', decision: 'continue', request_id: openCard.request_id }, tabSender(41, 'shop.example'));
check('Clear (popup) leaves no address, site or time behind: no recipients, no add log, and a card opened before it remembers nothing', !('recipientAdds' in store) && !(store.recipients || []).length, JSON.stringify([store.recipients, store.recipientAdds]));
const privacyMd = fs.readFileSync(path.join(here, '..', '..', 'PRIVACY.md'), 'utf8').replace(/\s+/g, ' ');
const privacyHtml = fs.readFileSync(path.join(here, '..', '..', 'site', 'privacy.html'), 'utf8').replace(/\s+/g, ' ');
const promise = 'the addresses you sent to or approved through the extension (up to 200, each with the site where you first used it and when, used only to spot look-alike addresses and to keep one site from filling the list)';
check('the privacy text (PRIVACY.md and privacy.html) says what is kept, and that the popup clears it', privacyMd.includes(promise) && privacyHtml.includes(promise) && /You can clear them from the extension popup/.test(privacyMd));
store.recipientAdds = [realNow() + skew - 2 * 60 * 60_000, { t: realNow() + skew - 90 * 60_000, site: 'old.example' }, { t: realNow() + skew - 60_000, site: 'new.example' }];
await send({ type: 'recipients' }, popup);
check('the add log is pruned when read: entries older than an hour are gone', store.recipientAdds?.length === 1 && store.recipientAdds[0].site === 'new.example', JSON.stringify(store.recipientAdds));
skew += 60 * 60_000;
await send({ type: 'recipients' }, popup);
check('… and once all are older, the log is removed entirely', !('recipientAdds' in store), JSON.stringify(store.recipientAdds));
skew += 60 * 60_000;
// six subdomains of one site share its budget (the registrable domain), so the user's own budget is left
store.recipients = []; delete store.recipientAdds;
let k = 0;
for (let d = 0; d < 6; d++) for (let i = 0; i < 10; i++) { const host = `x${d}.evil.example`; const x = await send(permitTo(addr(0x7300 + k++, '3')), tabSender(50 + d, host)); await send({ type: 'decision', decision: 'continue', request_id: x.request_id }, tabSender(50 + d, host)); }
const subAdded = remembered().length;
const mine2 = await send(permitTo(addr(0xbeef, '2')), tabSender(60, 'bank.example'));
await send({ type: 'decision', decision: 'continue', request_id: mine2.request_id }, tabSender(60, 'bank.example'));
check('repro (subdomains): six subdomains of evil.example, 10 new spenders each, get 10 remembered in all; your own new counterparty on another site that hour is still remembered', subAdded === 10 && remembered().includes(addr(0xbeef, '2')) && store.recipientAdds.filter((x) => x.site === 'evil.example').length === 10, `${subAdded}`);
store.recipients = []; delete store.recipientAdds;
const uk = async (host, n, base) => { for (let i = 0; i < n; i++) { const x = await send(permitTo(addr(base + i, '3')), tabSender(61, host)); await send({ type: 'decision', decision: 'continue', request_id: x.request_id }, tabSender(61, host)); } };
await uk('a.shop.co.uk', 10, 0x7500); await uk('b.shop.co.uk', 1, 0x7600); await uk('www.other.co.uk', 1, 0x7700);
check('a multi-part suffix (co.uk): a.shop.co.uk and b.shop.co.uk share shop.co.uk\'s budget, other.co.uk has its own', remembered().length === 11 && !remembered().includes(addr(0x7600, '3')) && remembered().includes(addr(0x7700, '3')), String(remembered().length));
store.recipients = []; delete store.recipientAdds;
// 60 attacker tabs with one open request each, opened after the real card: the real card is never the one dropped
const realOne = await send(permitTo(addr(0xcafe, '2')), tabSender(170, 'real.example'));
for (let t = 0; t < 60; t++) await send(signHi, tabSender(200 + t, 'evil.example'));
r = await send({ type: 'decision', decision: 'continue', request_id: realOne.request_id }, tabSender(170, 'real.example'));
check('repro (eviction tie): 60 attacker tabs with one open request each do not drop the real card, its tab\'s only one', r?.ok === true && remembered().includes(addr(0xcafe, '2')), JSON.stringify(r));
// the store is full of single-request tabs; tab 300 then holds two: the next request takes tab 300's oldest, not a
// tab's only card
const cardA = await send(permitTo(addr(0xa001, '2')), tabSender(300, 'other.example'));
const cardB = await send(permitTo(addr(0xa002, '2')), tabSender(300, 'other.example'));
const solo = await send(permitTo(addr(0xcaff, '2')), tabSender(171, 'evil.example'));
const ra = await send({ type: 'decision', decision: 'reject', request_id: cardA.request_id }, tabSender(300, 'other.example'));
const rb = await send({ type: 'decision', decision: 'reject', request_id: cardB.request_id }, tabSender(300, 'other.example'));
const rs = await send({ type: 'decision', decision: 'reject', request_id: solo.request_id }, tabSender(171, 'evil.example'));
check('… while a tab holds more than one open request, a new request takes that tab\'s oldest, never another tab\'s only card', ra?.ok === false && rb?.ok === true && rs?.ok === true, JSON.stringify([ra, rb, rs]));
Date.now = realNow; skew = 0;
store.recipients = []; delete store.recipientAdds;

/* ---------- 8. local screening before every early return (review S2, S3b) ---------- */
const tx = (t, chainId = '0x2105') => ({ type: 'analyze', payload: { kind: 'tx', chainId, origin: 'https://evil.example', from: OWNER, tx: { from: OWNER, ...t } } });
a = await send(tx({ to: MAL, value: '0x1' }, '0x7a69'), content);
check('a transaction to a listed address on a chain Guard does not support → a Do not sign card naming the source, not "not checked"', a.verdict === 'DO_NOT_SIGN' && a.malicious?.[0] === MAL && /chain 31337/.test(a.method) && /does not support chain 31337/.test(a.warnings.map((w) => w.message).join(' ')), `${a.verdict} · ${a.method}`);
check('… and the card says it was not simulated (no "No assets leave or enter your wallet" line)', a.simulated === false && /const unknown = r\.simulated === false \|\| r\.traced === false;/.test(fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8')));
a = await send(tx({ to: OFAC, value: '0x1' }, '0x7a69'), content);
check('… an OFAC address too', a.verdict === 'DO_NOT_SIGN' && a.sanctioned?.[0] === OFAC);
a = await send({ type: 'analyze', payload: { kind: 'batch', chainId: '0x7a69', origin: 'https://evil.example', from: OWNER, calls: [{ to: USDC, data: '0xa9059cbb' + pad(CLEAN) + num(1) }, { to: USDC, data: '0xa9059cbb' + pad(MAL) + num(1) }] } }, content);
check('… a batch naming one on an unsupported chain too', a.verdict === 'DO_NOT_SIGN' && a.malicious?.includes(MAL));
a = await send(tx({ to: CLEAN, value: '0x1' }, '0x7a69'), content);
check('a clean transaction on an unsupported chain stays "not supported" (the card is not shown)', a.verdict === 'UNSUPPORTED' && !a.request_id);
const many = (n, last) => ({ type: 'analyze', payload: { kind: 'batch', chainId: '0x2105', origin: 'https://evil.example', from: OWNER, calls: [...Array.from({ length: n - 1 }, () => ({ to: USDC, data: '0xa9059cbb' + pad(CLEAN) + num(1) })), { to: USDC, data: '0xa9059cbb' + pad(last) + num(1) }] } });
a = await send(many(26, MAL), content);
check('a batch of 26 calls with a listed address in the last one → Do not sign, and the batch is named unusually large', a.verdict === 'DO_NOT_SIGN' && a.malicious?.includes(MAL) && /26 calls, unusually many: Guard screened every call/.test(a.warnings.map((w) => w.message).join(' ')), a.verdict);
a = await send(many(400, OFAC), content);
check('… 400 calls with an OFAC address in the last one → Do not sign', a.verdict === 'DO_NOT_SIGN' && a.sanctioned?.includes(OFAC));
a = await send(many(30, CLEAN), content);
check('a clean batch of 30 calls → Review carefully with the large-batch line (screened, not checked one by one)', a.verdict === 'REVIEW' && !a.malicious && !a.sanctioned && /unusually many/.test(a.warnings[0].message) && a.simulated === false);
const failedSim = withScreening({ verdict: 'ERROR', kind: 'tx', asset_changes: [], approvals: [], warnings: [{ severity: 'medium', message: 'simulation unavailable' }] }, [{ address: MAL, list: 'x', list_date: '2025-01-01', kind: 'malicious' }], listStatus());
check('a failed simulation raised to Do not sign by a list hit is marked as not simulated', failedSim.verdict === 'DO_NOT_SIGN' && failedSim.simulated === false);
check('a simulated card is not marked', withScreening({ verdict: 'SAFE', kind: 'tx', asset_changes: [], approvals: [], warnings: [] }, [{ address: MAL, list: 'x', list_date: '2025-01-01', kind: 'malicious' }], listStatus()).simulated === undefined);

/* ---------- 9. short hex, split addresses, your own account (review S3a, N6, N5) ---------- */
const zero = [...LIST.map.keys()].filter((x) => x.startsWith('0x0'));
const zMal = zero.filter((x) => LIST.map.get(x).kind === 'malicious'), zOfac = zero.filter((x) => LIST.map.get(x).kind !== 'malicious');
const shortHex = (x) => '0x' + BigInt(x).toString(16);
const missed = zero.filter((x) => !(screenPayload({ message: { receiver: shortHex(x) } })?.sanctioned ?? []).some((h) => h.address === x));
check(`a uint field carrying a listed address as short hex is found: all ${zMal.length} malicious and ${zOfac.length} OFAC addresses whose first nibble is 0`, zMal.length === 49 && zOfac.length === 8 && missed.length === 0, missed.slice(0, 3).join(','));
const oneInch = { primaryType: 'Order', domain: { name: '1inch Aggregation Router', version: '6', chainId: 8453, verifyingContract: '0x111111125421ca6dc452d289314280a0f8842a65' }, message: { salt: '1', maker: BigInt(OWNER).toString(), receiver: shortHex(zMal[0]), makerAsset: BigInt(USDC).toString(), takerAsset: '1', makingAmount: '1', takingAmount: '1', makerTraits: '0' } };
a = await send({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://evil.example', from: OWNER, typed: oneInch } }, content);
check('repro: a 1inch-style order with the receiver as a short-hex uint256 → Do not sign', a.verdict === 'DO_NOT_SIGN' && a.malicious?.includes(zMal[0]), a.verdict);
check('short-hex values that are not listed addresses stay clean (nonce, amount, chain id, bytes32, max uint)', screenPayload({ message: { nonce: '0x1', zero: '0x0', amount: '0xde0b6b3a7640000', chainId: '0x2105', h: '0x' + 'ab'.repeat(32), max: '0x' + 'f'.repeat(64) } }) === null);
const split = MAL.slice(0, 22) + ' ' + MAL.slice(22), split2 = MAL.slice(0, 12) + '\n' + MAL.slice(12, 30) + '  ' + MAL.slice(30);
a = await send({ type: 'analyze', payload: { kind: 'message', method: 'personal_sign', message: `Confirm the payout to ${split}`, from: OWNER, origin: 'https://evil.example' } }, content);
const a2 = await send({ type: 'analyze', payload: { kind: 'message', method: 'personal_sign', message: `payout:\n${split2}\nthanks`, from: OWNER, origin: 'https://evil.example' } }, content);
check('a message with a listed address split by a space or line breaks → Do not sign', a.verdict === 'DO_NOT_SIGN' && a.malicious?.includes(MAL) && a2.verdict === 'DO_NOT_SIGN', `${a.verdict} ${a2.verdict}`);
const siwe = `app.example wants you to sign in with your Ethereum account:\n${OWNER}\n\nI accept the Terms of Service: https://app.example/tos\n\nURI: https://app.example\nVersion: 1\nChain ID: 8453\nNonce: 32891756\nIssued At: 2026-12-27T00:00:00Z`;
a = await send({ type: 'analyze', payload: { kind: 'message', method: 'personal_sign', message: siwe, from: OWNER, origin: 'https://app.example' } }, content);
check('… while ordinary text with addresses and numbers (a SIWE message) gets no list hit', !a.malicious && !a.sanctioned && !a.warnings.some((w) => /Flagged as malicious|Sanctioned address/.test(w.message)), `${a.verdict} ${JSON.stringify(a.warnings)} ${a.summary}`);
a = await send({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://evil.example', from: MAL, typed: { primaryType: 'Permit', domain: { name: 'USD Coin', chainId: 8453, verifyingContract: USDC }, message: { owner: MAL, spender: CLEAN, value: '1', nonce: '0', deadline: '9999999999' } } } }, content);
check('your own account on a list: still Do not sign, worded as "Your account … is flagged as malicious", not "do not send to it"', a.verdict === 'DO_NOT_SIGN' && /^Your account 0x/.test(a.warnings[0].message) && /flagged as malicious \(FBI IC3 PSA I-022625-PSA, 2025-02-26\)/.test(a.warnings[0].message) && !/Do not send to it/.test(a.warnings[0].message) && /^Your account is on/.test(a.summary), `${a.warnings[0]?.message} · ${a.summary}`);
a = await send({ type: 'analyze', payload: { kind: 'typed', chainId: '0x2105', origin: 'https://evil.example', from: OFAC, typed: { primaryType: 'Permit', domain: { name: 'USD Coin', chainId: 8453, verifyingContract: USDC }, message: { owner: OFAC, spender: MAL, value: '1', nonce: '0', deadline: '9999999999' } } } }, content);
check('your own account on the OFAC list plus a malicious spender: both lines, yours worded as yours, the summary names the spender', a.verdict === 'DO_NOT_SIGN' && a.warnings.some((w) => /^Your account 0x.* OFAC SDN list/.test(w.message)) && a.warnings.some((w) => /^Flagged as malicious/.test(w.message)) && /flagged as malicious/.test(a.summary), a.summary);
const mewMsg = sanctionsMessage({ address: MEWA, kind: 'malicious', list: 'MyEtherWallet darklist', list_date: '2020-11-17' }, listStatus());
check('the MyEtherWallet line names the years of its reports and the list\'s last update, not a flag date', mewMsg.startsWith('Flagged as malicious (MyEtherWallet darklist, reports from 2017–2020, list last updated 2020-11-17)'), mewMsg);

/* ---------- 10. Guard's pages cannot be framed by a site (review N8) ---------- */
const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'manifest.json'), 'utf8'));
const war = (manifest.web_accessible_resources || []).flatMap((x) => (typeof x === 'string' ? [x] : x.resources || []));
check('no Guard page (.html) and no wildcard is in web_accessible_resources', !war.some((x) => /\.html?$|\*/.test(x)), JSON.stringify(war));
check('and no externally_connectable (no web page or other extension can message the worker)', !('externally_connectable' in manifest));

/* ---------- 11. no card without a complete simulation says "No assets leave or enter your wallet" (R2-S1) ---------- */
const tr = (to) => '0xa9059cbb' + pad(to) + num(1);
const noAssetsLine = (x) => !(x.asset_changes?.length || x.approvals?.length || x.calls?.length || x.message || x.details?.length || x.grants?.length) && x.kind === 'tx' && x.verdict !== 'ERROR' && x.simulated !== false && x.traced !== false;
const offline = async () => { throw new TypeError('Failed to fetch'); };
const jsonRes = (b) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
// a node without eth_simulateV1 (as on HyperEVM): every other method answers
const nosim = async (url, init = {}) => {
  if (!/publicnode|hyperliquid/.test(String(url))) throw new TypeError('Failed to fetch');
  const body = JSON.parse(init.body);
  const one = (q) => (q.method === 'eth_simulateV1' ? { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'the method eth_simulateV1 does not exist' } } : { jsonrpc: '2.0', id: q.id, result: q.method === 'eth_getCode' ? '0x6080' : '0x1' });
  return jsonRes(Array.isArray(body) ? body.map(one) : one(body));
};
const txOn = (tx, chainId = '0x2105') => ({ type: 'analyze', payload: { kind: 'tx', chainId, origin: 'https://evil.example', from: OWNER, tx: { from: OWNER, ...tx } } });
const paths = [
  ['offline: a token transfer to a listed address (Do not sign without a simulation)', offline, txOn({ to: USDC, data: tr(MAL) }), (x) => x.verdict === 'DO_NOT_SIGN'],
  ['offline: a native send to a listed address', offline, txOn({ to: MAL, value: '0x1' }), (x) => x.verdict === 'DO_NOT_SIGN'],
  ['offline: a batch of a deployment and a clean call (the fallback card)', offline, { type: 'analyze', payload: { kind: 'batch', chainId: '0x2105', origin: 'https://evil.example', from: OWNER, calls: [{ data: '0x6080' }, { to: USDC, data: tr(CLEAN) }] } }, (x) => x.verdict === 'REVIEW'],
  ['offline: a batch of a deployment and a call to a listed address', offline, { type: 'analyze', payload: { kind: 'batch', chainId: '0x2105', origin: 'https://evil.example', from: OWNER, calls: [{ data: '0x6080' }, { to: USDC, data: tr(MAL) }] } }, (x) => x.verdict === 'DO_NOT_SIGN'],
  ['offline: an EIP-7702 transaction whose call names a listed address (a delegation card, which never shows the line)', offline, txOn({ to: USDC, data: tr(MAL), type: '0x4', authorizationList: [{ address: '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b', chainId: '0x2105', nonce: '0x0' }] }), (x) => x.verdict === 'DO_NOT_SIGN'],
  ['a node without eth_simulateV1: a clean transfer', nosim, txOn({ to: USDC, data: tr(CLEAN) }), (x) => x.warnings.some((w) => /not traced/.test(w.message))],
  ['a node without eth_simulateV1: a transfer to a listed address', nosim, txOn({ to: USDC, data: tr(MAL) }), (x) => x.verdict === 'DO_NOT_SIGN'],
  ['HyperEVM without eth_simulateV1: a clean native send', nosim, txOn({ to: CLEAN, value: '0x1' }, '0x3e7'), () => true],
];
for (const [name, f, msg, ok] of paths) {
  globalThis.fetch = f;
  const x = await send(msg, content);
  check(`${name} → simulated: false, so the card shows "Asset changes unknown", never "No assets leave or enter your wallet"`, (x.kind === 'tx' ? x.simulated === false : x.kind === 'delegation') && !noAssetsLine(x) && ok(x), `${x.verdict} simulated=${x.simulated} traced=${x.traced} · ${(x.warnings || []).map((w) => w.message).join(' | ').slice(0, 300)}`);
}
globalThis.fetch = offline;
{
  const x = await send(txOn({ to: null, data: '0x', type: '0x4', authorizationList: [{ address: '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b', chainId: '0x2105', nonce: '0x0' }] }), content);
  check('an EIP-7702 delegation with no call is not marked as simulated either', x.kind !== 'tx' || x.simulated === false, `${x.kind} ${x.simulated}`);
}
const cjs = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
check('content.js: the "no assets" line only without simulated: false or traced: false, else "Asset changes unknown"', /const unknown = r\.simulated === false \|\| r\.traced === false;/.test(cjs) && /unknown \? 'Asset changes unknown: Guard could not fully simulate this request' : 'No assets leave or enter your wallet'/.test(cjs));
const sjs = fs.readFileSync(new URL('../../site/js/sign-or-dont.js', import.meta.url), 'utf8');
check('the site\'s demo card follows the same rule', /r\.simulated === false \|\| r\.traced === false \? 'Asset changes unknown/.test(sjs));

/* ---------- 12. mixed hits: the summary never names an undefined source (N2-2) ---------- */
{
  const x = withScreening({ verdict: 'SAFE_TO_SIGN', kind: 'tx', asset_changes: [], approvals: [], warnings: [] }, [{ address: lc(MAL), kind: 'malicious', list: 'FBI IC3 PSA I-022625-PSA', list_date: '2025-02-26' }, { address: lc(OFAC), list: 'OFAC SDN', list_date: SANCTIONS.list_date }], listStatus(), MAL);
  check('your own account flagged as malicious plus someone else on the OFAC list: the summary names the sanctioned address, no "undefined"', /names a sanctioned address/.test(x.summary) && !/undefined/.test(x.summary + x.warnings.map((w) => w.message).join(' ')), x.summary);
  const y = withScreening({ verdict: 'SAFE_TO_SIGN', kind: 'tx', asset_changes: [], approvals: [], warnings: [] }, [{ address: lc(MAL), kind: 'malicious', list: 'FBI IC3 PSA I-022625-PSA', list_date: '2025-02-26' }], listStatus(), MAL);
  check('… only your own account flagged: "Your account is on a list of addresses flagged as malicious (…)"', /^Your account is on a list of addresses flagged as malicious \(FBI/.test(y.summary), y.summary);
}

console.log(failed ? `\n${failed} check(s) failed` : `\nall ${passed} list checks passed`);
process.exit(failed ? 1 : 0);
