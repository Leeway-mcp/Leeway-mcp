// Treasury export test (offline). The ledger is written by the real leeway-mcp policy module
// (server/src/policy.js), so the export and the browser verifier are checked against the actual
// producer, not a copy of its hashing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { webcrypto, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJsonl, buildExport, verifyChain, verifyExport, hashEntry, unsafeReason, looksSecret, GENESIS } from '../lib.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-treasury-'));
const log = path.join(tmp, 'ledger.jsonl');
process.env.LEEWAY_LEDGER = path.join(tmp, 'ledger.json');
process.env.LEEWAY_LEDGER_LOG = log;
const policy = await import(pathToFileURL(path.join(root, 'server/src/policy.js')).href);

// browser verifier, loaded from its source (site/js has no package.json, so import it as a data: module)
const verifySrc = fs.readFileSync(path.join(root, 'site/js/ledger-verify.js'), 'utf8');
const { verifyLedgerDoc, canonical: webCanonical } = await import('data:text/javascript;base64,' + Buffer.from(verifySrc).toString('base64'));
const sha256 = async (s) => Buffer.from(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('hex');

/* ---------- a real ledger ---------- */
const T0 = Date.parse('2026-12-05T10:00:00Z');
const TX = (n) => '0x' + String(n).padStart(64, 'a');
policy.record({ valueUsd: 12.5, counterparty: '0x1111111111111111111111111111111111111111', memo: `tx ${TX(1)} on robinhood`, now: T0 });
policy.record({ valueUsd: 3, counterparty: 'API.Shop.:8443', memo: `x402 api.shop ${TX(2)}`, now: T0 + 60_000 });
check('markApprovalUsed records an approval entry', policy.markApprovalUsed('A1B2C3', 'f'.repeat(64), T0 + 120_000) === null);
policy.record({ valueUsd: 40, counterparty: '0x2222222222222222222222222222222222222222', memo: 'Bounty payout, issue 12', now: T0 + 180_000 });
check('leeway-mcp verifies its own ledger', policy.verifyLedger().ok && policy.verifyLedger().entries === 4);

const entries = parseJsonl(fs.readFileSync(log, 'utf8'));
check('lib hashEntry matches the hashes leeway-mcp wrote', entries.every((e) => hashEntry(e) === e.hash));
check('lib verifyChain accepts the raw ledger', verifyChain(entries, { allowRedacted: false }).ok);
check('browser canonical() equals the lib canonical form', entries.every((e) => { const { hash, ...rest } = e; return createHash('sha256').update(webCanonical(rest)).digest('hex') === hash; }));

/* ---------- export ---------- */
const { doc, redactions } = buildExport(entries, { now: new Date(T0 + 999_000) });
check('export keeps every entry of a clean ledger in full', doc.count === 4 && doc.redacted === 0 && redactions.length === 0 && doc.entries.every((e, i) => e.hash === entries[i].hash && !e.redacted));
check('export head is the ledger head', doc.head === policy.verifyLedger().head);
check('export verifies with the lib', verifyExport(doc).ok);
const vb = await verifyLedgerDoc(doc, { sha256 });
check('export verifies in the browser verifier', vb.ok && vb.count === 4 && vb.head === doc.head, JSON.stringify(vb));
check('approval entry is published (id + params hash only)', doc.entries[2].kind === 'approval_used' && doc.entries[2].approval === 'A1B2C3');

/* ---------- tamper detection (browser verifier) ---------- */
const clone = (o) => JSON.parse(JSON.stringify(o));
const t1 = clone(doc); t1.entries[0].valueUsd = 1.25;
check('browser: an edited amount breaks the chain', !(await verifyLedgerDoc(t1, { sha256 })).ok);
const t2 = clone(doc); t2.entries.splice(1, 1); t2.count = 3;
check('browser: a removed entry breaks the chain', !(await verifyLedgerDoc(t2, { sha256 })).ok);
const t3 = clone(doc); [t3.entries[1], t3.entries[2]] = [t3.entries[2], t3.entries[1]];
check('browser: reordered entries break the chain', !(await verifyLedgerDoc(t3, { sha256 })).ok);
const t4 = clone(doc); t4.entries[3] = { seq: 4, prev: t4.entries[3].prev, hash: t4.entries[3].hash, redacted: true }; t4.redacted = 1;
const v4 = await verifyLedgerDoc(t4, { sha256 });
check('browser: a redacted stub keeps the chain and is counted', v4.ok && v4.redacted === 1);
const t5 = clone(doc); t5.entries[0] = { seq: 1, prev: GENESIS, hash: 'b'.repeat(64), redacted: true }; t5.redacted = 1;
check('browser: a stub with a forged hash breaks the next link', !(await verifyLedgerDoc(t5, { sha256 })).ok);
const t6 = clone(doc); t6.head = 'c'.repeat(64);
check('browser: a wrong head is reported', !(await verifyLedgerDoc(t6, { sha256 })).ok);
const t7 = clone(doc); t7.count = 9;
check('browser: a wrong count is reported', !(await verifyLedgerDoc(t7, { sha256 })).ok);
const t8 = clone(doc); t8.entries[1].memo = 'changed';
check('lib: an edited memo fails verifyExport', !verifyExport(t8).ok);
const empty = JSON.parse(fs.readFileSync(path.join(root, 'site/treasury/ledger.json'), 'utf8'));
check('the committed empty ledger.json verifies (lib and browser)', verifyExport(empty).ok && (await verifyLedgerDoc(empty, { sha256 })).ok);

/* ---------- refusals ---------- */
const broken = clone(entries); broken[1].valueUsd = 0.01;
check('export refuses a ledger that does not verify', throws(() => buildExport(broken), /does not verify.*entry 2/));
const gap = clone(entries); gap.splice(2, 1);
check('export refuses a ledger with a missing line', throws(() => buildExport(gap), /does not verify/));
check('export refuses a ledger with a line that is not JSON', throws(() => buildExport(parseJsonl(fs.readFileSync(log, 'utf8') + '{not json\n')), /does not verify/));
const fakeStub = clone(entries); fakeStub[0] = { seq: 1, prev: GENESIS, hash: entries[0].hash, redacted: true };
check('export does not accept redacted stubs in a source ledger', throws(() => buildExport(fakeStub), /does not verify/));

/* ---------- secrets are never published ---------- */
const KEY = '0x' + '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const SEED = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
policy.record({ valueUsd: 1, counterparty: 'api.example.com', memo: `oops ${KEY}`, now: T0 + 240_000 });
policy.record({ valueUsd: 1, counterparty: 'api.example.com', memo: SEED, now: T0 + 300_000 });
policy.record({ valueUsd: 1, counterparty: 'api.example.com', memo: 'bot 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ', now: T0 + 360_000 });
policy.record({ valueUsd: 2, counterparty: 'api.example.com', memo: 'password: hunter2hunter2', now: T0 + 420_000 });
const withSecrets = parseJsonl(fs.readFileSync(log, 'utf8'));
const r = buildExport(withSecrets);
const pub = JSON.stringify(r.doc);
check('entries with a key, a seed phrase, a bot token or a password are redacted', r.doc.redacted === 4 && r.redactions.map((x) => x.seq).join() === '5,6,7,8', JSON.stringify(r.redactions));
check('no secret text reaches the public file', !pub.includes(KEY.slice(2)) && !pub.includes('abandon ability') && !pub.includes('AAHdqTcv') && !pub.includes('hunter2'));
check('a redacted export still verifies, head unchanged', verifyExport(r.doc).ok && r.doc.head === verifyChain(withSecrets).head);
check('browser verifies the redacted export and counts the stubs', ((v) => v.ok && v.redacted === 4)(await verifyLedgerDoc(r.doc, { sha256 })));
check('--strict refuses instead of redacting', throws(() => buildExport(withSecrets, { strict: true }), /--strict: 4 entries would be redacted/));
check('auto memos with transaction hashes are not treated as secrets', unsafeReason(entries[0]) === null && unsafeReason(entries[1]) === null);
check('looksSecret flags a raw key but not plain text', looksSecret(KEY) && !looksSecret('Bounty payout, issue 12'));
check('an unknown field redacts the entry', /unknown field "note"/.test(unsafeReason({ ...entries[0], note: 'x' })));
check('the spends leeway-mcp writes today (lw, screened, rosterCutover) are published in full', entries.every((e) => unsafeReason(e) === null) && entries[0].lw >= 1 && entries[0].screened?.on === true && entries.some((e) => e.rosterCutover === true), JSON.stringify(entries.map(unsafeReason)));
const SCR = { on: true, lists: [{ list: 'OFAC SDN', date: '2026-12-18', digest: '6ec2fbc563843e93' }] };
check('screened: a plain list tag or {on: false} is published; a list name with a path, a secret or an extra field redacts the entry', unsafeReason({ ...entries[0], screened: SCR }) === null && unsafeReason({ ...entries[0], screened: { on: false } }) === null
  && [{ ...SCR, lists: [{ ...SCR.lists[0], list: 'C:\\Users\\me\\list.json' }] }, { ...SCR, lists: [{ ...SCR.lists[0], list: `k ${KEY}` }] }, { ...SCR, note: 'x' }, { on: false, lists: [] }, { ...SCR, skipped: ['/home/me/list.json'] }, { ...SCR, lists: [{ ...SCR.lists[0], digest: 'Z' }] }].every((screened) => /field "screened" is not in the expected format/.test(unsafeReason({ ...entries[0], screened }) ?? '')));
check('the ledger marker lw (1.12+, a small version number) is published; any other value redacts the entry', unsafeReason({ ...entries[0], lw: 1 }) === null && unsafeReason({ ...entries[0], lw: 2 }) === null && ['1', 0, 1.5, 100, null].every((lw) => /field "lw" is not in the expected format/.test(unsafeReason({ ...entries[0], lw }) ?? '')));
check('an unknown entry kind redacts the entry', /unknown entry kind/.test(unsafeReason({ ...entries[0], kind: 'secret_dump' })));
check('a counterparty with a path or query is not published as is', /counterparty/.test(unsafeReason({ ...entries[0], counterparty: 'api.shop/pay?key=abc' })));

/* ---------- CLI ---------- */
const cli = path.join(here, '..', 'export.mjs');
const out = path.join(tmp, 'out', 'ledger.json');
const run = (args) => { try { return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: e.status, out: String(e.stdout) + String(e.stderr) }; } };
const ok = run([log, '--out', out]);
check('CLI writes the export', ok.code === 0 && fs.existsSync(out) && verifyExport(JSON.parse(fs.readFileSync(out, 'utf8'))).ok, ok.out);
const badLog = path.join(tmp, 'bad.jsonl');
fs.writeFileSync(badLog, fs.readFileSync(log, 'utf8').replace('"valueUsd":12.5', '"valueUsd":1.5'));
const badOut = path.join(tmp, 'out', 'bad.json');
const bad = run([badLog, '--out', badOut]);
check('CLI refuses a tampered ledger and writes nothing', bad.code === 1 && /refused: the ledger does not verify/.test(bad.out) && !fs.existsSync(badOut), bad.out);
check('CLI --strict exits 1 on a ledger that needs redaction', run([log, '--out', badOut, '--strict']).code === 1 && !fs.existsSync(badOut));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} treasury check(s) failed` : '\ntreasury export: all checks passed');
process.exit(failed ? 1 : 0);
