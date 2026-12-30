// The bundled malicious-address list (1.5.3, sanctions.js MALICIOUS_PIN, src/malicious-addresses.json): a second, offline
// source of "malicious" flags next to GoPlus. Checks: the bundled file, its sources and licences, and its pin; a hit is a
// deny on every layer (policy counterparty and parties, calldata before signing, typed data), even inside the
// micro-allowance and with approval off, and reads like a GoPlus flag naming its source; an address on a sanctions list
// keeps the sanctions reason; every spend's ledger entry records the list's digest; LEEWAY_MALICIOUS_LIST=off (environment
// only) and LEEWAY_SANCTIONS=off turn it off; an edited, truncated or missing file fails closed; the CLI shows it. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-malicious-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_RADAR: 'off',
  LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_PER_TX_LIMIT_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const lc = (s) => String(s ?? '').toLowerCase();

const S = await import('../src/sanctions.js');
const C = await import('../src/configfile.js');
const C2 = await import('../src/sanctions-core.js');
const BASE = { ...process.env };
const doc = JSON.parse(fs.readFileSync(S.MALICIOUS_FILE, 'utf8'));
const FBI = '0x51e9d833ecae4e8d9d8be17300aee6d3398c135d'; // FBI IC3 PSA I-022625-PSA, the first address it lists
const MEW = doc.addresses['mew-darklist'][0];
const CLEAN = '0x' + '7'.repeat(40);
const VENDOR = '0x2222222222222222222222222222222222222222';

/* ---------------- the bundled file ---------------- */
const bytes = fs.statSync(S.MALICIOUS_FILE).size;
check('bundled file: format, list name, snapshot date, two sources, under 64 KB', doc.format === 'leeway-malicious/v1' && doc.list === 'Leeway malicious-address list' && /^\d{4}-\d{2}-\d{2}$/.test(doc.list_date) && doc.sources.length === 2 && bytes < 64 * 1024, `${bytes} bytes`);
const fbiSrc = doc.sources.find((x) => x.id === 'fbi-ic3-i-022625'), mewSrc = doc.sources.find((x) => x.id === 'mew-darklist');
check('source 1: FBI IC3 PSA I-022625-PSA, its URL, date, a U.S. government work (17 U.S.C. 105), its page hash and fetch date', fbiSrc?.url === 'https://www.ic3.gov/PSA/2025/PSA250226' && fbiSrc.published === '2025-02-26' && /17 U\.S\.C\. 105/.test(fbiSrc.license) && /^[0-9a-f]{64}$/.test(fbiSrc.page_sha256) && /^\d{4}-\d{2}-\d{2}$/.test(fbiSrc.fetched_at) && fbiSrc.count === doc.addresses['fbi-ic3-i-022625'].length && fbiSrc.count >= 40);
check('source 2: MyEtherWallet darklist at a pinned commit, MIT, with the licence text carried (copyright notice included)', /^[0-9a-f]{40}$/.test(mewSrc?.commit) && mewSrc.url.includes(mewSrc.commit) && mewSrc.license === 'MIT' && /^MIT License/.test(mewSrc.license_text) && /Copyright \(c\) 2020 MyEtherWallet/.test(mewSrc.license_text) && /^[0-9a-f]{64}$/.test(mewSrc.file_sha256));
check('bundled file matches MALICIOUS_PIN (date, count, both digests)', doc.list_date === S.MALICIOUS_PIN.list_date && doc.count === S.MALICIOUS_PIN.count && doc.addresses_sha256 === S.MALICIOUS_PIN.addresses_sha256 && doc.entries_sha256 === S.MALICIOUS_PIN.entries_sha256, JSON.stringify(S.MALICIOUS_PIN));
check('bundled file: no address of the malicious list is on the bundled OFAC list (no double attribution)', ![...S.loadSanctions(BASE, { maliciousFile: path.join(dir, 'none.json') }).map.keys()].some((a) => doc.addresses['fbi-ic3-i-022625'].includes(a) || doc.addresses['mew-darklist'].includes(a)));

/* ---------------- loading ---------------- */
const on = S.loadSanctions(BASE);
check('on by default: loaded, not broken, its entries in the screening map with kind "malicious" and their source', !on.broken && on.maliciousMode === 'on' && on.malicious?.count === doc.count && on.map.get(FBI)?.kind === 'malicious' && on.map.get(FBI)?.list === 'FBI IC3 PSA I-022625-PSA' && on.map.get(MEW)?.list === 'MyEtherWallet darklist', JSON.stringify(on.errors));
check('the OFAC list is still the only sanctions list (lists), the malicious list is reported on its own', on.lists.length === 1 && on.lists[0].list === 'OFAC SDN' && on.malicious.list === 'Leeway malicious-address list' && !('entries' in on.malicious));
const offM = S.loadSanctions({ ...BASE, LEEWAY_MALICIOUS_LIST: 'off' });
check('LEEWAY_MALICIOUS_LIST=off: the list is not loaded, OFAC screening stays on', offM.enabled && !offM.broken && offM.malicious === null && offM.maliciousMode === 'off' && !offM.map.has(FBI) && offM.lists[0].list === 'OFAC SDN');
check('LEEWAY_SANCTIONS=off turns recipient screening off, the malicious list included', !S.loadSanctions({ ...BASE, LEEWAY_SANCTIONS: 'off' }).map.has(FBI));
const badWord = S.loadSanctions({ ...BASE, LEEWAY_MALICIOUS_LIST: 'maybe' });
check('an unknown LEEWAY_MALICIOUS_LIST is a configuration error and the list stays on', badWord.broken && badWord.map.has(FBI) && /LEEWAY_MALICIOUS_LIST="maybe" is invalid/.test(badWord.errors.join(' ')));

// fail closed: missing, edited (fields recomputed), edited (fields left), truncated JSON
const write = (name, x) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof x === 'string' ? x : JSON.stringify(x)); return f; };
const missing = S.loadSanctions(BASE, { maliciousFile: path.join(dir, 'gone.json'), maliciousPin: S.MALICIOUS_PIN });
check('a missing bundled malicious list fails closed (broken, named)', missing.broken && /malicious-address list .* is missing/.test(missing.errors.join(' ')));
const fewer = doc.addresses['fbi-ic3-i-022625'].slice(1);
const allFewer = [...fewer, ...doc.addresses['mew-darklist']];
const pairs = [...fewer.map((a) => `${a} fbi-ic3-i-022625`), ...doc.addresses['mew-darklist'].map((a) => `${a} mew-darklist`)].sort();
const recomputed = { ...doc, addresses: { ...doc.addresses, 'fbi-ic3-i-022625': fewer }, count: allFewer.length, addresses_sha256: S.addressesDigest(allFewer), entries_sha256: createHash('sha256').update(pairs.join('\n')).digest('hex') };
const e1 = S.loadSanctions(BASE, { maliciousFile: write('recomputed.json', recomputed), maliciousPin: S.MALICIOUS_PIN });
check('an address removed with every field recomputed: does not match the pin, fails closed', e1.broken && /pinned bundled list/.test(e1.errors.join(' ')), e1.errors.join(' | ').slice(0, 200));
check('... and the same file without a pin loads (the parser itself accepts a consistent file)', !S.loadSanctions(BASE, { maliciousFile: write('recomputed2.json', recomputed), maliciousPin: null }).broken);
const e2 = S.loadSanctions(BASE, { maliciousFile: write('edited.json', { ...doc, addresses: { ...doc.addresses, 'fbi-ic3-i-022625': fewer } }), maliciousPin: null });
check('an address removed, fields left: count and digests do not match, fails closed', e2.broken && /"count" says/.test(e2.errors.join(' ')) && /addresses_sha256/.test(e2.errors.join(' ')));
const moved = { ...doc, addresses: { 'fbi-ic3-i-022625': [...doc.addresses['fbi-ic3-i-022625'], MEW], 'mew-darklist': doc.addresses['mew-darklist'].slice(1) } };
check('an address moved to another source (count and address digest unchanged): entries_sha256 catches it', S.loadSanctions(BASE, { maliciousFile: write('moved.json', moved), maliciousPin: null }).errors.some((x) => /entries_sha256/.test(x)));
check('truncated JSON fails closed', S.loadSanctions(BASE, { maliciousFile: write('trunc.json', JSON.stringify(doc).slice(0, 500)), maliciousPin: null }).broken);
check('a failing malicious list with LEEWAY_SANCTIONS_ON_ERROR=open still fails closed (bundled lists always do)', S.loadSanctions({ ...BASE, LEEWAY_SANCTIONS_ON_ERROR: 'open' }, { maliciousFile: path.join(dir, 'gone.json'), maliciousPin: S.MALICIOUS_PIN }).broken);

/* ---------------- policy: a deny like a GoPlus flag, every party ---------------- */
const P = await import('../src/policy.js');
const reasonRe = (addr, src) => new RegExp(`^counterparty is flagged as malicious \\(${src.replace(/[.()]/g, '\\$&')}, \\d{4}-\\d{2}-\\d{2}\\): ${addr} is on the bundled malicious-address list`);
const micro = P.evaluate({ valueUsd: 0.5, recipient: FBI });
check('$0.50 to an FBI-listed address: deny even inside the micro-allowance, the reason names the source', micro.decision === 'deny' && micro.reasons.some((r) => reasonRe(FBI, 'FBI IC3 PSA I-022625-PSA').test(r)), micro.reasons.join('; '));
check('... the structured hit carries kind "malicious" (ledger, radar)', micro.sanctioned?.length === 1 && micro.sanctioned[0].address === FBI && micro.sanctioned[0].kind === 'malicious' && micro.sanctioned[0].list === 'FBI IC3 PSA I-022625-PSA');
const mew = P.evaluate({ valueUsd: 5, recipient: MEW.toUpperCase().replace('0X', '0x') });
check('$5 to a MyEtherWallet-darklisted address (mixed case): deny, names the darklist', mew.decision === 'deny' && mew.reasons.some((r) => reasonRe(MEW, 'MyEtherWallet darklist').test(r)), mew.reasons.join('; '));
const party = P.evaluate({ valueUsd: 0.5, recipient: VENDOR, parties: [FBI] });
check('a flagged address as a traced party (a router forwards to it): deny', party.decision === 'deny' && party.reasons.some((r) => reasonRe(FBI, 'FBI IC3 PSA I-022625-PSA').test(r)));
const screen = P.evaluate({ valueUsd: 0.5, recipient: VENDOR, screen: [VENDOR, FBI] });
check('a flagged address in the simulation\'s screened transfers: deny', screen.decision === 'deny');
check('a clean address is unaffected (micro-payment allowed)', P.evaluate({ valueUsd: 0.5, recipient: CLEAN }).decision === 'allow');

/* ---------------- calldata and typed data (executors, firewall, signers) ---------------- */
const transfer = (to) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + (10n ** 6n).toString(16).padStart(64, '0');
const cd = S.screenCallsDetail([{ to: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', data: transfer(MEW) }]);
check('calldata naming a flagged address (a token transfer to it): refused before signing, with the malicious reason', cd && !cd.deferrable && /flagged as malicious \(MyEtherWallet darklist/.test(cd.reason) && cd.sanctioned[0].kind === 'malicious', JSON.stringify(cd).slice(0, 200));
check('a call whose target is a flagged address: refused', /flagged as malicious/.test(S.screenCalls([{ to: FBI, data: '0x' }]) ?? ''));
const td = S.screenPayloadDetail({ domain: { name: 'Permit' }, message: { spender: FBI.slice(2), value: '1' } });
check('typed data naming a flagged address (without 0x): refused', td && /flagged as malicious/.test(td.reason));
// a revoke of a flagged spender's allowance on a known ERC-20 stays possible (it takes rights away)
const revoke = '0x095ea7b3' + FBI.slice(2).padStart(64, '0') + '0'.repeat(64);
check('approve(flagged, 0) on a known ERC-20 is a plain revoke and is not refused', S.screenCalls([{ to: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', data: revoke }]) === null);

/* ---------------- an address on both a sanctions list and the malicious list ---------------- */
const today = new Date().toISOString().slice(0, 10);
const both = write('both.json', { format: 'leeway-sanctions/v1', list: 'ACME blocklist', list_date: today, addresses: [FBI] });
const sb = S.loadSanctions({ ...BASE, LEEWAY_SANCTIONS_FILE: both });
check('an address on a sanctions list too: the sanctions entry wins (hard deny reason)', sb.map.get(FBI)?.list === 'ACME blocklist' && !sb.map.get(FBI)?.kind && /^sanctioned address \(ACME blocklist/.test(S.screenReasons([FBI], sb)[0]));

/* ---------------- what the ledger records ---------------- */
S._reloadSanctions(BASE);
const e = P.record({ valueUsd: 0.4, counterparty: 'api.example.com', memo: 'x402 api.example.com', policy: { decision: 'allow' } });
check('ledger: a spend records the malicious list it was screened against (list, snapshot date, first 16 hex of the digest)', e?.screened?.malicious?.list === 'Leeway malicious-address list' && e.screened.malicious.date === S.MALICIOUS_PIN.list_date && e.screened.malicious.digest === S.MALICIOUS_PIN.addresses_sha256.slice(0, 16) && e.screened.lists[0].list === 'OFAC SDN', JSON.stringify(e?.screened));
S._reloadSanctions({ ...BASE, LEEWAY_MALICIOUS_LIST: 'off' });
const eOff = P.record({ valueUsd: 0.3, counterparty: 'api.example.com', memo: 'x402 api.example.com', policy: { decision: 'allow' } });
check('ledger: with the list off, the spend records no malicious list', eOff?.screened?.on === true && !('malicious' in eOff.screened));
check('policy with the list off: the FBI address is not denied by the list', P.evaluate({ valueUsd: 0.5, recipient: FBI }).decision === 'allow');
S._reloadSanctions(BASE);
P.recordEvent('policy_denied', { usd: 0.5, counterparty: FBI, reasons: micro.reasons, sanctioned: micro.sanctioned });
const lines = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const den = lines.find((x) => x.kind === 'policy_denied');
check('ledger: a refusal keeps the structured hit with kind "malicious"', den?.sanctioned?.[0]?.kind === 'malicious' && den.sanctioned[0].address === FBI, JSON.stringify(den?.sanctioned));
check('ledger: the entries verify', P.verifyLedger().ok, JSON.stringify(P.verifyLedger()));
const E = await import('../src/ledgerexport.js');
const x = E.buildExport({ snapshot: P.ledgerSnapshot() });
check('export: the screening column names both lists for a spend, FLAGGED for a refusal', x.rows[0].screening === `OFAC SDN 2026-12-10 + Leeway malicious-address list ${S.MALICIOUS_PIN.list_date}`.replace('2026-12-10', S.BUNDLED_PIN.list_date) && x.rows.some((r) => /^FLAGGED 0x51e9/.test(r.screening)), JSON.stringify(x.rows.map((r) => r.screening)));

/* ---------------- config file: on only ---------------- */
const merge = (values, trusted) => { const env = {}; const st = C.mergeConfig(env, values, { trusted }); return { env, st }; };
for (const trusted of [false, true]) {
  const m = merge({ LEEWAY_MALICIOUS_LIST: 'off' }, trusted);
  check(`config file (${trusted ? 'trusted' : 'untrusted'}): LEEWAY_MALICIOUS_LIST=off is ignored`, m.env.LEEWAY_MALICIOUS_LIST === undefined && m.st.ignored.some((y) => y.key === 'LEEWAY_MALICIOUS_LIST'));
}
check('config file: LEEWAY_MALICIOUS_LIST=on is applied; the key is known', merge({ LEEWAY_MALICIOUS_LIST: 'on' }, false).env.LEEWAY_MALICIOUS_LIST === 'on' && C.KNOWN_KEYS.has('LEEWAY_MALICIOUS_LIST'));

/* ---------------- CLI ---------------- */
const cli = (args, env = {}) => spawnSync(process.execPath, [SERVER, ...args], { env: { ...BASE, ...env }, encoding: 'utf8', timeout: 60000 });
const c1 = cli(['sanctions', 'check', FBI]);
check('CLI sanctions check: a flagged address is LISTED, "flagged as malicious", names the source, exits 3', c1.status === 3 && /^LISTED: 0x51e9[0-9a-f]+ · flagged as malicious · FBI IC3 PSA I-022625-PSA, 2025-02-26/m.test(c1.stdout), c1.stdout + c1.stderr);
const c2 = cli(['sanctions', 'status']);
check('CLI sanctions status: shows the malicious list, its sources with licences and its digest', c2.status === 0 && /Leeway malicious-address list, snapshot \d{4}-\d{2}-\d{2}: \d+ addresses flagged as malicious/.test(c2.stdout) && /MyEtherWallet darklist \([^)]*MIT\)/.test(c2.stdout) && c2.stdout.includes(S.MALICIOUS_PIN.addresses_sha256), c2.stdout);
const c3 = cli(['sanctions', 'check', FBI], { LEEWAY_MALICIOUS_LIST: 'off' });
check('CLI with LEEWAY_MALICIOUS_LIST=off: the FBI address is not listed (exit 0)', c3.status === 0 && /^not listed/m.test(c3.stdout), c3.stdout);

/* ---------------- the sources are pinned too (sources_sha256) ---------------- */
const srcSha = (d) => createHash('sha256').update(C2.sourcesCanonical(d.sources)).digest('hex');
check('bundled file: sources_sha256 covers the sources as written and is pinned; the MyEtherWallet source names the years of its reports', doc.sources_sha256 === srcSha(doc) && doc.sources_sha256 === S.MALICIOUS_PIN.sources_sha256 && on.malicious.sources_sha256 === doc.sources_sha256 && mewSrc.reports === '2017–2020' && on.malicious.sources.find((x) => x.id === 'mew-darklist').reports === '2017–2020' && fbiSrc.reports === undefined);
const srcEdits = [
  ['a source renamed', (d) => { d.sources[1].name = 'FBI confirmed scam list'; }],
  ['the two source names swapped', (d) => { const n = d.sources[0].name; d.sources[0].name = d.sources[1].name; d.sources[1].name = n; }],
  ['a source date moved', (d) => { d.sources[1].published = '2026-12-01'; }],
  ['a source URL changed', (d) => { d.sources[0].url = 'https://evil.example/psa'; }],
  ['the MIT licence text removed', (d) => { delete d.sources[1].license_text; }],
  ['a source description rewritten', (d) => { d.sources[0].description = 'Confirmed scam wallets'; }],
  ['the years of the reports changed', (d) => { d.sources[1].reports = '2024–2026'; }],
  ['an extra source with no addresses', (d) => { d.sources.push({ id: 'extra', name: 'Extra', published: '2026-01-01', url: 'https://x.example', license: 'MIT' }); d.addresses.extra = []; }],
];
for (const [name, edit] of srcEdits) {
  const d = JSON.parse(JSON.stringify(doc)); edit(d);
  const plain = S.loadSanctions(BASE, { maliciousFile: write(`src-${name.length}.json`, d), maliciousPin: null });
  const fixed = { ...d, sources_sha256: srcSha(d) };
  const pinned = S.loadSanctions(BASE, { maliciousFile: write(`src-fixed-${name.length}.json`, fixed), maliciousPin: S.MALICIOUS_PIN });
  check(`${name}: sources_sha256 no longer matches (fails closed); with sources_sha256 recomputed the pin refuses it`, plain.broken && plain.errors.some((x) => /sources_sha256/.test(x)) && pinned.broken && pinned.errors.some((x) => /"sources_sha256" is .*pinned/.test(x)), [...plain.errors, ...pinned.errors].join(' | ').slice(0, 300));
}
const noSrcSha = { ...doc }; delete noSrcSha.sources_sha256;
check('a list without sources_sha256 fails closed (the bundled list must carry it)', S.loadSanctions(BASE, { maliciousFile: write('nosrcsha.json', noSrcSha), maliciousPin: null }).errors.some((x) => /"sources_sha256" is missing/.test(x)));
const badYears = JSON.parse(JSON.stringify(doc)); badYears.sources[1].reports = 'long ago';
check('"reports" must be a year or a range of years', S.loadSanctions(BASE, { maliciousFile: write('badyears.json', { ...badYears, sources_sha256: srcSha(badYears) }), maliciousPin: null }).errors.some((x) => /reports must be a year/.test(x)));

/* ---------------- a uint written as short hex (both bundled lists) ---------------- */
const zeroNibble = [...on.map.entries()].filter(([a]) => a.startsWith('0x0'));
const shortHex = (a) => '0x' + BigInt(a).toString(16);
const hitsOf = (payload) => (S.screenPayloadDetail(payload, on)?.sanctioned ?? []).map((h) => h.address);
const zMal = zeroNibble.filter(([, e]) => e.kind === 'malicious'), zOfac = zeroNibble.filter(([, e]) => e.kind !== 'malicious');
const missed = zeroNibble.filter(([a]) => !hitsOf({ message: { receiver: shortHex(a) } }).includes(a));
check(`every listed address whose first nibble is 0 (${zMal.length} malicious, ${zOfac.length} OFAC) is found when a uint field carries it as short hex (no leading zeros)`, zMal.length === 49 && zOfac.length === 8 && missed.length === 0, missed.map(([a]) => a).slice(0, 5).join(','));
check('… and as upper-case hex with 0X, and as a hex uint with leading zeros (64 digits)', zeroNibble.every(([a]) => hitsOf({ message: { maker: '0X' + BigInt(a).toString(16).toUpperCase() } }).includes(a)) && zeroNibble.every(([a]) => hitsOf({ message: { n: '0x' + BigInt(a).toString(16).padStart(64, '0') } }).includes(a)));
check('… and as a decimal uint, as before', zeroNibble.every(([a]) => hitsOf({ message: { n: BigInt(a).toString() } }).includes(a)));
const hi = zOfac[0][0];
check('a 64-digit hex uint whose low 160 bits are a listed address is a hit (high bits set)', hitsOf({ message: { n: '0x' + 'ab'.repeat(12) + BigInt(hi).toString(16).padStart(40, '0') } }).includes(hi));
check('short hex that is not a listed address is not a hit (nonces, amounts, chain ids, a 1-nibble value, a bytes32 hash, max uint256)', S.screenPayloadDetail({ message: { nonce: '0x1', zero: '0x0', amount: '0xde0b6b3a7640000', chainId: '0x2105', h: '0x' + 'ab'.repeat(32), max: '0x' + 'f'.repeat(64) } }, on) === null);
// false positives: small numbers and common amounts never match unless their low 160 bits are a listed address
const MASK = (1n << 160n) - 1n;
const listedLow = (n) => on.map.has('0x' + (n & MASK).toString(16).padStart(40, '0'));
const small = Array.from({ length: 65536 }, (_, i) => BigInt(i));
const common = new Set();
for (let k = 0n; k <= 77n; k++) common.add(10n ** k);
for (let k = 0n; k <= 256n; k++) { common.add(1n << k); if (k) common.add((1n << k) - 1n); }
for (const d of [6n, 8n, 9n, 12n, 18n]) for (const m of [1n, 2n, 5n, 10n, 25n, 50n, 100n, 250n, 500n, 1000n, 10000n, 1000000n]) common.add(m * 10n ** d);
for (const t of [1700000000n, 1767225600n, 1798761600n, 4294967295n, 8453n, 42161n, 999n, 998n, 10n, 137n, 56n]) common.add(t);
const nums = [...small, ...common].filter((n) => n < 1n << 256n);
const expected = nums.filter(listedLow);
const asHex = nums.map((n) => '0x' + n.toString(16)), asDec = nums.map((n) => n.toString());
check(`${nums.length} small numbers (0..65535) and common amounts (powers of 10 and 2, token amounts, timestamps, chain ids), in hex and decimal: no hit, none of them is a listed address`, expected.length === 0 && S.screenPayloadDetail({ message: { v: asHex } }, on) === null && S.screenPayloadDetail({ message: { v: asDec } }, on) === null && S.screenPayloadDetail({ message: { v: asHex.map((x) => x.toUpperCase()) } }, on) === null, expected.map(String).slice(0, 3).join(','));
check('a value equal to a listed address among those numbers is the only hit', (() => { const h = hitsOf({ message: { v: [...asHex, shortHex(hi)] } }); return h.length === 1 && h[0] === hi; })());
check('not a uint: "0x" alone, hex with a stray character, 65 hex digits of zeros and an odd prefix are not read as numbers', S.screenPayloadDetail({ message: { a: '0x', b: '0x' + BigInt(hi).toString(16) + 'g', c: '0x' + '0'.repeat(65), d: 'x' + BigInt(hi).toString(16), e: '00x' + BigInt(hi).toString(16) } }, on) === null);
const C2Probe = S.screenPayloadDetail({ message: { receiver: shortHex(zMal[0][0]) } }, on);
check('a short-hex hit reads like any malicious hit (source and date named)', /counterparty is flagged as malicious \(/.test(C2Probe?.reason ?? ''), C2Probe?.reason);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} malicious-list checks FAILED` : `\nall ${passed} malicious-list checks passed`);
process.exit(failed ? 1 : 0);
