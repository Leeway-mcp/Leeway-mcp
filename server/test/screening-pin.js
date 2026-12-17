// Recipient screening, 1.4.0 additions (sanctions.js): the extra list pinned by its SHA-256 (LEEWAY_SANCTIONS_FILE_SHA256),
// what happens when that list cannot be used (LEEWAY_SANCTIONS_ON_ERROR=closed, the default, or open: the bundled list
// alone, reported), both settings environment-only, the bundled list failing closed whatever the setting, and what every
// spend's ledger entry records about screening (`screened`: lists, dates, digests, a skipped list). Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-screening-pin-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

const S = await import('../src/sanctions.js');
const C = await import('../src/configfile.js');
const BASE = { ...process.env };

const LISTED = '0x5aac0000000000000000000000000000000000c3';
const today = new Date().toISOString().slice(0, 10);
const listText = JSON.stringify({ format: 'leeway-sanctions/v1', list: 'ACME blocklist', list_date: today, addresses: [LISTED] });
const LIST = path.join(dir, 'acme.json');
fs.writeFileSync(LIST, listText);
const SHA = createHash('sha256').update(fs.readFileSync(LIST)).digest('hex');
const load = (extra) => S.loadSanctions({ ...BASE, ...extra });

/* ---------------- the pin ---------------- */
const ok = load({ LEEWAY_SANCTIONS_FILE: LIST, LEEWAY_SANCTIONS_FILE_SHA256: SHA });
check('pin: the extra list with its pinned SHA-256 loads, marked pinned, and its addresses are screened', !ok.broken && ok.map.has(LISTED) && ok.lists.find((l) => l.label === 'LEEWAY_SANCTIONS_FILE')?.pinned === true && ok.lists.find((l) => l.label === 'LEEWAY_SANCTIONS_FILE')?.file_sha256 === SHA, JSON.stringify(ok.errors));
check('pin: upper-case hex is accepted', !load({ LEEWAY_SANCTIONS_FILE: LIST, LEEWAY_SANCTIONS_FILE_SHA256: SHA.toUpperCase() }).broken);
const unpinned = load({ LEEWAY_SANCTIONS_FILE: LIST });
check('no pin: the extra list loads as before (not marked pinned), with its file SHA-256 shown', !unpinned.broken && unpinned.lists.find((l) => l.label === 'LEEWAY_SANCTIONS_FILE')?.pinned === false && unpinned.lists.find((l) => l.label === 'LEEWAY_SANCTIONS_FILE')?.file_sha256 === SHA);
// the file replaced by a list that is valid on its own (another address, consistent fields): the pin catches it
const SWAP = path.join(dir, 'acme-swapped.json');
fs.writeFileSync(SWAP, JSON.stringify({ format: 'leeway-sanctions/v1', list: 'ACME blocklist', list_date: today, addresses: ['0x5aac0000000000000000000000000000000000d4'] }));
const swapped = load({ LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA });
check('pin: a valid list that is not the pinned file fails closed by default (broken, named, nothing of it loaded)', swapped.broken && swapped.onError === 'closed' && /LEEWAY_SANCTIONS_FILE_SHA256 pins/.test(swapped.errors.join(' ')) && !swapped.map.has('0x5aac0000000000000000000000000000000000d4'), JSON.stringify(swapped.errors));
check('pin: fail closed means every spend is refused (brokenReason) and the bundled list is still loaded', S.screenReasons(['0x' + '12'.repeat(20)], swapped).length === 1 && swapped.lists.some((l) => l.list === 'OFAC SDN'));
check('pin: a malformed pin is a configuration error', /must be the 64 hex/.test(load({ LEEWAY_SANCTIONS_FILE: LIST, LEEWAY_SANCTIONS_FILE_SHA256: 'abc' }).errors.join(' ')));
check('pin: a pin without LEEWAY_SANCTIONS_FILE is a configuration error', /LEEWAY_SANCTIONS_FILE is not/.test(load({ LEEWAY_SANCTIONS_FILE_SHA256: SHA }).errors.join(' ')));

/* ---------------- LEEWAY_SANCTIONS_ON_ERROR ---------------- */
const openSwap = load({ LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA, LEEWAY_SANCTIONS_ON_ERROR: 'open' });
check('open: a pin mismatch skips the extra list: not broken, the bundled list still screens, the skip is reported', !openSwap.broken && openSwap.onError === 'open' && openSwap.skipped.length === 1 && openSwap.skipped[0].label === 'LEEWAY_SANCTIONS_FILE' && openSwap.warnings.length >= 1 && openSwap.lists.length === 1 && openSwap.lists[0].list === 'OFAC SDN' && openSwap.map.size > 0, JSON.stringify({ e: openSwap.errors, s: openSwap.skipped }));
const openMissing = load({ LEEWAY_SANCTIONS_FILE: path.join(dir, 'missing.json'), LEEWAY_SANCTIONS_ON_ERROR: 'open' });
check('open: a missing extra list is skipped too', !openMissing.broken && openMissing.skipped.length === 1 && /cannot be read/.test(openMissing.skipped[0].error));
const closedMissing = load({ LEEWAY_SANCTIONS_FILE: path.join(dir, 'missing.json') });
check('closed (default): a missing extra list is a configuration error', closedMissing.broken && closedMissing.skipped.length === 0);
const BAD = path.join(dir, 'bad.json'); fs.writeFileSync(BAD, '{"format":"leeway-sanctions/v1"');
check('open: a malformed extra list is skipped; closed: it is an error', !load({ LEEWAY_SANCTIONS_FILE: BAD, LEEWAY_SANCTIONS_ON_ERROR: 'open' }).broken && load({ LEEWAY_SANCTIONS_FILE: BAD, LEEWAY_SANCTIONS_ON_ERROR: 'closed' }).broken);
check('open never covers a malformed pin (the owner\'s setting is wrong, not the list)', load({ LEEWAY_SANCTIONS_FILE: LIST, LEEWAY_SANCTIONS_FILE_SHA256: 'xyz', LEEWAY_SANCTIONS_ON_ERROR: 'open' }).broken);
const badMode = load({ LEEWAY_SANCTIONS_ON_ERROR: 'maybe' });
check('an unknown LEEWAY_SANCTIONS_ON_ERROR is a configuration error and stays closed', badMode.broken && badMode.onError === 'closed' && /expected closed or open/.test(badMode.errors.join(' ')));
// the bundled list always fails closed: a tampered bundled file is an error even with open
const tampered = path.join(dir, 'bundled.json');
const bundled = JSON.parse(fs.readFileSync(S.BUNDLED_FILE, 'utf8'));
fs.writeFileSync(tampered, JSON.stringify({ ...bundled, addresses: bundled.addresses.slice(1), count: bundled.count - 1 }));
const tb = S.loadSanctions({ ...BASE, LEEWAY_SANCTIONS_ON_ERROR: 'open' }, { bundledFile: tampered, pin: S.BUNDLED_PIN });
check('the bundled list fails closed whatever LEEWAY_SANCTIONS_ON_ERROR says', tb.broken && tb.skipped.length === 0, JSON.stringify(tb.errors).slice(0, 200));
const tbMissing = S.loadSanctions({ ...BASE, LEEWAY_SANCTIONS_ON_ERROR: 'open' }, { bundledFile: path.join(dir, 'nope.json'), pin: null });
check('a missing bundled list fails closed with open too', tbMissing.broken && /is missing/.test(tbMissing.errors.join(' ')));

/* ---------------- environment only ---------------- */
const merge = (values, trusted) => { const e = {}; const st = C.mergeConfig(e, values, { trusted }); return { e, st }; };
for (const k of ['LEEWAY_SANCTIONS_FILE_SHA256', 'LEEWAY_SANCTIONS_ON_ERROR']) {
  const m = merge({ [k]: k.endsWith('SHA256') ? SHA : 'open' }, true);
  check(`config file: ${k} is environment only (ignored even in a trusted file)`, m.e[k] === undefined && m.st.ignored.some((x) => x.key === k) && C.KNOWN_KEYS.has(k));
}

/* ---------------- status ---------------- */
const st = S.sanctionsStatus(Date.now(), openSwap);
check('sanctionsStatus: on-error mode, the skipped list and each list\'s file and addresses digest', st.onError === 'open' && st.skipped.length === 1 && st.lists[0].addresses_sha256 === S.BUNDLED_PIN.addresses_sha256 && /^[0-9a-f]{64}$/.test(st.lists[0].file_sha256));

/* ---------------- what the ledger records ---------------- */
check('screeningTag: off', JSON.stringify(S.screeningTag(load({ LEEWAY_SANCTIONS: 'off' }))) === '{"on":false}');
const tagOk = S.screeningTag(ok);
check('screeningTag: each list by name, date and the first 16 hex of its addresses digest', tagOk.on === true && tagOk.lists.length === 2 && tagOk.lists[0].list === 'OFAC SDN' && tagOk.lists[0].date === S.BUNDLED_PIN.list_date && tagOk.lists[0].digest === S.BUNDLED_PIN.addresses_sha256.slice(0, 16) && tagOk.lists[1].list === 'ACME blocklist' && !tagOk.skipped, JSON.stringify(tagOk));
check('screeningTag: a list skipped under open is named', JSON.stringify(S.screeningTag(openSwap).skipped) === '["LEEWAY_SANCTIONS_FILE"]');

const P = await import('../src/policy.js');
S._reloadSanctions({ ...BASE, LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA, LEEWAY_SANCTIONS_ON_ERROR: 'open' });
const e1 = P.record({ valueUsd: 0.5, counterparty: 'api.example.com', memo: 'x402 api.example.com', policy: { decision: 'allow' } });
check('ledger: a spend recorded while the extra list is skipped carries screened {on, lists, skipped}', e1?.screened?.on === true && e1.screened.lists.length === 1 && e1.screened.lists[0].list === 'OFAC SDN' && e1.screened.skipped?.[0] === 'LEEWAY_SANCTIONS_FILE', JSON.stringify(e1?.screened));
S._reloadSanctions({ ...BASE, LEEWAY_SANCTIONS: 'off' });
const e2 = P.record({ valueUsd: 0.25, counterparty: 'api.example.com', memo: 'x402 api.example.com', policy: { decision: 'allow' } });
check('ledger: a spend recorded with screening off says so', JSON.stringify(e2?.screened) === '{"on":false}', JSON.stringify(e2?.screened));
S._reloadSanctions(BASE);
const e3 = P.record({ valueUsd: 0.1, counterparty: 'api.example.com', memo: 'x402 api.example.com', policy: { decision: 'allow' } });
check('ledger: a spend recorded with the bundled list names it', e3?.screened?.lists?.[0]?.list === 'OFAC SDN' && !e3.screened.skipped);
check('ledger: the entries still verify (the tag is part of the hashed entry)', P.verifyLedger().ok && P.verifyLedger().entries === 3, JSON.stringify(P.verifyLedger()));
const E = await import('../src/ledgerexport.js');
const x = E.buildExport({ snapshot: P.ledgerSnapshot() });
check('export: the screening column shows the lists, the skipped list and "off"', x.rows[0].screening === `OFAC SDN ${S.BUNDLED_PIN.list_date} + Leeway malicious-address list ${S.MALICIOUS_PIN.list_date} (skipped: LEEWAY_SANCTIONS_FILE)` && x.rows[1].screening === 'off' && x.rows[2].screening === `OFAC SDN ${S.BUNDLED_PIN.list_date} + Leeway malicious-address list ${S.MALICIOUS_PIN.list_date}`, JSON.stringify(x.rows.map((r) => r.screening)));

/* ---------------- CLI ---------------- */
const cli = (args, env) => spawnSync(process.execPath, [SERVER, ...args], { env: { ...BASE, ...env }, encoding: 'utf8', timeout: 60000 });
const cOpen = cli(['sanctions', 'status'], { LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA, LEEWAY_SANCTIONS_ON_ERROR: 'open' });
check('CLI sanctions status: open mode prints the SKIPPED list and exits 0', cOpen.status === 0 && /SKIPPED: LEEWAY_SANCTIONS_FILE/.test(cOpen.stdout) && /OPEN \(LEEWAY_SANCTIONS_ON_ERROR=open/.test(cOpen.stdout), cOpen.stdout + cOpen.stderr);
const count = (s, sub) => s.split(sub).length - 1;
check('CLI sanctions status: the SKIPPED line names the list\'s path once', count(cOpen.stdout.split('\n').find((l) => /SKIPPED:/.test(l)) ?? '', SWAP) === 1 && /SKIPPED: LEEWAY_SANCTIONS_FILE .*: has SHA-256 [0-9a-f]{64}, LEEWAY_SANCTIONS_FILE_SHA256 pins/.test(cOpen.stdout), cOpen.stdout);
// sanctions check with the extra list skipped (review 1.5.0 P2-2): "not listed" covers the bundled list only, so it
// says which list was not checked and exits 2, never 0
const OPEN = { LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA, LEEWAY_SANCTIONS_ON_ERROR: 'open' };
const reEsc = (s) => s.replace(/[\\.^$*+?()[\]{}|]/g, '\\$&');
const cChk = cli(['sanctions', 'check', LISTED], OPEN);
check('CLI sanctions check, open mode with the extra list skipped: "not listed" (bundled list only), the SKIPPED note, exit 2', cChk.status === 2 && /^not listed: .*the bundled list only\)$/m.test(cChk.stdout) && new RegExp(`^extra list ${reEsc(SWAP)} SKIPPED: LEEWAY_SANCTIONS_ON_ERROR=open \\(has SHA-256 .*\\); it was not checked$`, 'm').test(cChk.stdout), cChk.stdout + cChk.stderr);
const BUNDLED_ADDR = [...S.loadSanctions(BASE).map.keys()][0];
const cChkListed = cli(['sanctions', 'check', BUNDLED_ADDR], OPEN);
check('CLI sanctions check, open mode: an address on the bundled list is LISTED (exit 3) and the note still names the skipped list', cChkListed.status === 3 && /^LISTED: /m.test(cChkListed.stdout) && /SKIPPED: LEEWAY_SANCTIONS_ON_ERROR=open/.test(cChkListed.stdout), cChkListed.stdout);
const PINNED_OPEN = { LEEWAY_SANCTIONS_FILE: LIST, LEEWAY_SANCTIONS_FILE_SHA256: SHA, LEEWAY_SANCTIONS_ON_ERROR: 'open' };
const cChkOk = cli(['sanctions', 'check', LISTED], PINNED_OPEN), cChkClean = cli(['sanctions', 'check', '0x' + '7'.repeat(40)], PINNED_OPEN);
check('CLI sanctions check, open mode with the extra list loaded: no SKIPPED note; listed exits 3, not listed exits 0', cChkOk.status === 3 && cChkClean.status === 0 && !/SKIPPED/.test(cChkOk.stdout + cChkClean.stdout) && /^not listed: 0x7{40} \(\d+ addresses checked\)$/m.test(cChkClean.stdout), cChkOk.stdout + cChkClean.stdout);
check('skippedWhy: the error without the label and path; a text without them is kept', S.skippedWhy({ label: 'L', file: '/f', error: 'L /f: "count" is wrong' }) === '"count" is wrong' && S.skippedWhy({ label: 'L', file: '/f', error: 'other' }) === 'other' && S.skippedWhy({ label: 'L', file: '/f', error: 'L /f' }) === 'cannot be used');
const cClosed = cli(['sanctions', 'status'], { LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA });
check('CLI sanctions status: closed mode reports the pin mismatch and exits 1', cClosed.status === 1 && /FAILING CLOSED/.test(cClosed.stdout) && /LEEWAY_SANCTIONS_FILE_SHA256 pins/.test(cClosed.stdout), cClosed.stdout + cClosed.stderr);
const cPinned = cli(['sanctions', 'status'], { LEEWAY_SANCTIONS_FILE: LIST, LEEWAY_SANCTIONS_FILE_SHA256: SHA });
check('CLI sanctions status: a pinned list is marked pinned', cPinned.status === 0 && /pinned by LEEWAY_SANCTIONS_FILE_SHA256/.test(cPinned.stdout), cPinned.stdout);
const cStart = cli(['ledger', 'verify'], { LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA });
check('closed: other commands refuse to start on a pin mismatch', cStart.status === 1 && /refusing to start: invalid configuration/.test(cStart.stderr) && /LEEWAY_SANCTIONS_FILE_SHA256/.test(cStart.stderr), cStart.stderr.slice(0, 300));

// review 1.5.0 P3: the whole pin-mismatch error in the refusal, a hint to pin an unpinned list, the doctor fix line
const SWAP_SHA = createHash('sha256').update(fs.readFileSync(SWAP)).digest('hex');
check('brokenReason keeps the whole pin-mismatch error (the file\'s hash and the pinned one), not the first 160 characters', S.screenReasons(['0x' + '12'.repeat(20)], swapped)[0].includes(`pins ${SHA}`) && S.screenReasons(['0x' + '12'.repeat(20)], swapped)[0].includes(SWAP_SHA), S.screenReasons(['0x' + '12'.repeat(20)], swapped)[0]);
const cUnpinned = cli(['sanctions', 'status'], { LEEWAY_SANCTIONS_FILE: LIST });
check('CLI sanctions status: an unpinned extra list gets the hint with its own hash; a pinned one and the bundled list do not', cUnpinned.status === 0 && cUnpinned.stdout.includes(`not pinned: set LEEWAY_SANCTIONS_FILE_SHA256=${SHA}`) && (cUnpinned.stdout.match(/not pinned:/g) ?? []).length === 1 && !/not pinned:/.test(cPinned.stdout), cUnpinned.stdout);
const doctor = (env) => { const r = spawnSync(process.execPath, [SERVER, 'doctor'], { env: { ...BASE, ...env }, encoding: 'utf8', timeout: 60000 }); return r.stdout + r.stderr; };
const dUnpinned = doctor({ LEEWAY_SANCTIONS_FILE: LIST });
check('doctor: an unpinned extra list says how to pin it (its own hash)', dUnpinned.includes(`not pinned: set LEEWAY_SANCTIONS_FILE_SHA256=${SHA}`) && !doctor({ LEEWAY_SANCTIONS_FILE: LIST, LEEWAY_SANCTIONS_FILE_SHA256: SHA }).includes('not pinned:'), dUnpinned.split('\n').filter((l) => /screening/.test(l)).join(' | '));
const dOpen = doctor(OPEN), dClosed = doctor({ LEEWAY_SANCTIONS_FILE: SWAP, LEEWAY_SANCTIONS_FILE_SHA256: SHA });
const fixOf = (out) => { const ls = out.split('\n'), i = ls.findIndex((l) => /recipient screening/.test(l)); return ls.slice(i, i + 3).join(' | '); };
check('doctor, open mode with a pin mismatch: the fix names the file\'s new hash to pin after checking it, or restoring the pinned file', fixOf(dOpen).includes(`LEEWAY_SANCTIONS_FILE_SHA256=${SWAP_SHA}`) && /put the pinned file back/.test(fixOf(dOpen)) && /unset LEEWAY_SANCTIONS_ON_ERROR/.test(fixOf(dOpen)), fixOf(dOpen));
check('doctor, closed mode with a pin mismatch: the same fix, not "reinstall leeway-mcp"', fixOf(dClosed).includes(`LEEWAY_SANCTIONS_FILE_SHA256=${SWAP_SHA}`) && !/reinstall/.test(fixOf(dClosed)), fixOf(dClosed));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} screening pin checks FAILED` : `\nall ${passed} screening pin checks passed`);
process.exit(failed ? 1 : 0);
