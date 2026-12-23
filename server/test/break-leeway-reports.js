// Break Leeway: the public list of every report (site/break-leeway/round-N-reports.json). The builder
// (community/bounty/reports.mjs) withholds every report whose bug is still open in the latest npm release, and the claims
// check (server/scripts/break-leeway-claims.mjs reportsProblems, run in check-site-claims.mjs) refuses any file that shows
// a summary, component, fix version or advisory of such a report, or points that do not add up to the signed scoreboard.
// Fixtures are made up; the signed scoreboard is signed with a throwaway key in a temporary repository root. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkRoundFiles, reportsProblems, reportsReleases, semverCmp, canonical } from '../scripts/break-leeway-claims.mjs';
import { buildReports, reportsJson } from '../../community/bounty/reports.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (threw: ${e.message})`), false); } };
const has = (errs, re) => errs.some((e) => re.test(e));

/* ---------- a made-up private source ---------- */
const T = (d, h = '10:00:00') => `2027-01-${String(d).padStart(2, '0')}T${h}Z`;
const src = (patch = {}) => ({
  id: 'round-1', latestRelease: '2.0.0',
  reports: [
    { n: 1, advisory: 'GHSA-2222-3333-4444', advisoryPublished: false, reportedAt: T(2), handle: '@alice', inWindow: true, component: 'Guard', summary: 'A made-up open Guard bug that must never appear in the public file.', verdict: 'valid', severity: 'high', points: 48, duplicateOf: null, fixedIn: null },
    { n: 2, advisory: 'GHSA-2222-3333-5555', advisoryPublished: true, reportedAt: T(3), handle: '@bob', inWindow: true, component: 'server', summary: 'A made-up server bug fixed in a published release.', verdict: 'partial', severity: 'medium', points: 15, duplicateOf: null, fixedIn: '1.9.0' },
    { n: 3, advisory: 'GHSA-2222-3333-6666', advisoryPublished: false, reportedAt: T(4), handle: '@carol', inWindow: true, component: 'Guard', summary: 'Duplicate text that is never used.', verdict: 'duplicate', severity: 'high', points: 0, duplicateOf: 1, fixedIn: null },
    { n: 4, advisory: 'GHSA-2222-3333-7777', advisoryPublished: false, reportedAt: T(4, '11:00:00'), handle: '@carol', inWindow: true, component: 'server', summary: 'Duplicate text that is never used either.', verdict: 'duplicate', severity: 'medium', points: 0, duplicateOf: 2, fixedIn: null },
    { n: 5, advisory: 'GHSA-2222-3333-8888', advisoryPublished: false, reportedAt: T(5), handle: '@dave', inWindow: true, component: 'site', summary: 'A made-up site issue that is still exploitable.', verdict: 'out-of-scope', severity: 'info', points: 0, duplicateOf: null, fixedIn: null, openExploit: true },
    { n: 6, advisory: 'GHSA-2222-3333-9999', advisoryPublished: false, reportedAt: T(6), handle: '@dave', inWindow: true, component: 'site', summary: 'A made-up site nit with nothing exploitable.', verdict: 'out-of-scope', severity: 'info', points: 0, duplicateOf: null, fixedIn: null, openExploit: false },
    { n: 7, advisory: 'GHSA-2222-3333-cccc', advisoryPublished: false, reportedAt: T(7), handle: '@erin', inWindow: true, component: 'server', summary: 'Claim: a made-up behaviour that is by design.', verdict: 'invalid', severity: 'info', points: 0, duplicateOf: null, fixedIn: null },
    { n: 8, advisory: 'GHSA-2222-3333-ffff', advisoryPublished: false, reportedAt: T(8), handle: '@alice', inWindow: true, component: 'Firewall', summary: 'A made-up Firewall bug fixed only in the next, unpublished release.', verdict: 'valid', severity: 'low', points: 5, duplicateOf: null, fixedIn: '2.0.1' },
  ],
  ...patch,
});
const program = { kind: 'security-round-program', id: 'round-1', start: T(1, '00:00:00'), end: T(15, '00:00:00') };
const doc = buildReports(src(), { program, serverVersion: '2.0.0' });
const row = (d, n) => d.reports.find((r) => r.n === n);
const text = reportsJson(doc);

/* ---------- the disclosure rule ---------- */
check('an open bug is withheld: no summary, component, fix version or advisory', row(doc, 1).public === false && row(doc, 1).summary === null && row(doc, 1).component === null && row(doc, 1).fixedIn === null && row(doc, 1).advisory === null && row(doc, 1).status === 'fix-in-progress');
check('nothing of a withheld row\'s private text or advisory id reaches the public file', !text.includes('must never appear') && !text.includes('GHSA-2222-3333-4444') && !text.includes('Duplicate text') && !text.includes('still exploitable') && !text.includes('unpublished release'));
check('a bug fixed in a published release is public: summary, component, "fixed", the fix version, the advisory once published', row(doc, 2).public && row(doc, 2).status === 'fixed' && row(doc, 2).fixedIn === '1.9.0' && row(doc, 2).component === 'server' && row(doc, 2).advisory === 'GHSA-2222-3333-5555');
check('a fix only in a release newer than latestRelease (not on npm yet) keeps the row withheld', row(doc, 8).public === false && row(doc, 8).status === 'fix-in-progress' && row(doc, 8).fixedIn === null);
check('a duplicate follows the report it duplicates: withheld with it, public with it ("Same root cause as report 02")', row(doc, 3).public === false && row(doc, 3).status === 'fix-in-progress' && row(doc, 4).public === true && row(doc, 4).status === 'fixed' && row(doc, 4).summary === 'Same root cause as report 02.' && row(doc, 4).fixedIn === '1.9.0' && row(doc, 4).duplicateOf === 2);
check('out of scope: public only with openExploit false; not a bug: public, no fix version', row(doc, 5).public === false && row(doc, 5).status === 'out-of-scope' && row(doc, 6).public === true && row(doc, 7).public === true && row(doc, 7).status === 'not-a-bug' && row(doc, 7).fixedIn === null);
check('without a signed scoreboard every points cell is null', doc.scoreboardManifest === null && doc.reports.every((r) => r.points === null));
const flipped = buildReports(src({ latestRelease: '2.0.1' }), { program, serverVersion: '2.0.1' });
check('disclosing after a release is a data change: latestRelease 2.0.1 makes the 2.0.1 fix public', row(flipped, 8).public === true && row(flipped, 8).status === 'fixed' && row(flipped, 8).fixedIn === '2.0.1');
const s1 = src(); s1.reports[0].fixedIn = '2.0.0';
const d1 = buildReports(s1, { program, serverVersion: '2.0.0' });
check('one line in the source ("fixedIn": "2.0.0" on report 1) discloses report 1 and its duplicate 3', row(d1, 1).public && row(d1, 1).status === 'fixed' && row(d1, 3).public && row(d1, 3).summary === 'Same root cause as report 01.');
check('the committed builder output passes the claims check', reportsProblems(doc, { id: 'round-1', program, serverVersion: '2.0.0' }).length === 0, reportsProblems(doc, { id: 'round-1', program, serverVersion: '2.0.0' }).join('; '));

/* ---------- the claims check refuses every leak and every inconsistency ---------- */
const mut = (fn) => { const d = structuredClone(doc); fn(d); return reportsProblems(d, { id: 'round-1', program, serverVersion: '2.0.0' }); };
check('a withheld row with a summary fails', has(mut((d) => { row(d, 1).summary = 'leak'; }), /withheld row/));
check('a withheld row with a component fails', has(mut((d) => { row(d, 1).component = 'Guard'; }), /withheld row/));
check('a withheld row with an advisory fails', has(mut((d) => { row(d, 1).advisory = 'GHSA-2222-3333-4444'; }), /withheld row/));
check('a valid report made public before its fix is in a published release fails', has(mut((d) => { Object.assign(row(d, 1), { public: true, component: 'Guard', summary: 'An open bug shown too early, which is a leak.' }); }), /public only once its fix/));
check('a public fix version newer than latestRelease fails', has(mut((d) => { row(d, 2).fixedIn = '2.0.1'; }), /not a release at or before latestRelease/));
check('latestRelease newer than server/package.json fails', has(reportsProblems(doc, { id: 'round-1', program, serverVersion: '1.9.9' }), /newer than server\/package\.json/));
check('a public duplicate of a withheld report fails', has(mut((d) => { Object.assign(row(d, 3), { public: true, component: 'Guard', summary: 'Same root cause as report 01.', status: 'fixed', fixedIn: '1.9.0' }); }), /duplicate is public only when/));
check('a "fixed" status on a withheld row fails', has(mut((d) => { row(d, 8).status = 'fixed'; }), /fixed row is public/));
check('a summary with markup or a link fails', has(mut((d) => { row(d, 2).summary = 'See https://example.invalid for the details of it'; }), /no markup or links/) && has(mut((d) => { row(d, 2).summary = 'A <b>bold</b> claim in the summary'; }), /no markup or links/));
check('an extra field on a row fails (nothing else about a finding)', has(mut((d) => { row(d, 1).title = 'x'; }), /exactly the fields/));
check('points without a signed scoreboard fail', has(mut((d) => { row(d, 1).points = 48; }), /only once a signed scoreboard exists/));
check('a status that does not fit the verdict fails', has(mut((d) => { row(d, 7).status = 'fixed'; }), /has status not-a-bug/));
check('inWindow that contradicts the signed window fails', has(mut((d) => { row(d, 1).inWindow = false; }), /inWindow does not match/));
check('reports out of order fail', has(mut((d) => { d.reports.reverse(); }), /in order/));
check('a duplicate of a later report fails', has(mut((d) => { row(d, 3).duplicateOf = 8; }), /not an earlier report/));
check('semverCmp orders x.y.z numerically', semverCmp('1.10.0', '1.9.9') === 1 && semverCmp('1.5.3', '1.5.3') === 0 && semverCmp('1.4.0', '1.5.1') === -1);

/* ---------- with a signed scoreboard: points shown, and they add up to it (temporary repository root) ---------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-bl-reports-'));
try {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const PIN = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const withManifest = (d) => ({ ...d, manifest: crypto.createHash('sha256').update(canonical(d)).digest('hex') });
  const sig = (d) => ({ alg: 'ed25519', publicKey: PIN, manifest: d.manifest, signedAt: '2027-01-15T01:00:00.000Z', sig: crypto.sign(null, Buffer.from(canonical({ kind: d.kind, id: d.id, manifest: d.manifest })), privateKey).toString('base64') });
  const prog = withManifest({ kind: 'security-round-program', id: 'round-1', program: 'break-leeway', start: program.start, end: program.end, points: { critical: 100, high: 40, medium: 15, low: 5 }, qualityBonusPct: 20, prizes: { first: '3', second: '2', third: '1' }, eligibility: { minAccountAgeDays: 30 }, scope: ['x'], token: '0x0000000000000000000000000000000000000001', chainId: 1, decimals: 18, disclosureDays: 90 });
  const counts = (c) => ({ critical: 0, high: 0, medium: 0, low: 0, ...c });
  const board = withManifest({ kind: 'security-round-scoreboard', id: 'round-1', seq: 1, updatedAt: T(15, '01:00:00'), final: true, reason: null, programManifest: prog.manifest, rows: [
    { rank: 1, handle: '@alice', points: 53, counts: counts({ high: 1, low: 1 }), fixed: 0, pending: 2, advisories: [], tiebreakAt: null },
    { rank: 2, handle: '@bob', points: 15, counts: counts({ medium: 1 }), fixed: 1, pending: 0, advisories: [], tiebreakAt: null },
  ], prevManifest: '0'.repeat(64) });
  const w = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof d === 'string' ? d : JSON.stringify(d)); };
  w(path.join(tmp, 'community', 'bounty', 'config.json'), { ownerPublicKey: PIN, maintainers: [] });
  w(path.join(tmp, 'server', 'package.json'), { version: '2.0.0' });
  for (const [name, d] of [['round-1-program.json', prog], ['round-1-scoreboard.json', board]]) { w(path.join(tmp, 'community', 'bounty', 'rounds', name), d); w(path.join(tmp, 'community', 'bounty', 'rounds', `${name}.sig`), sig(d)); }
  const site = path.join(tmp, 'site', 'break-leeway', 'round-1-reports.json');
  const signedDoc = buildReports(src(), { program: prog, scoreboard: board, serverVersion: '2.0.0' });
  check('with the signed scoreboard the points are shown and name its manifest', signedDoc.scoreboardManifest === board.manifest && row(signedDoc, 1).points === 48 && row(signedDoc, 3).points === 0);
  w(site, reportsJson(signedDoc));
  const res = checkRoundFiles(tmp);
  check('checkRoundFiles accepts the reports file built against the signed scoreboard', res.length > 0 && res.every((r) => r.ok), res.filter((r) => !r.ok).map((r) => `${r.name}: ${r.extra}`).join('; '));
  w(site, reportsJson(doc));
  check('a reports file without points while a signed scoreboard exists fails (rebuild after signing)', checkRoundFiles(tmp).some((r) => !r.ok && /round-1-reports\.json/.test(r.name) && /rebuild the reports file/.test(r.extra)));
  const bad = structuredClone(signedDoc); row(bad, 2).points = 18;
  w(site, reportsJson(bad));
  check('points that do not add up to the signed scoreboard fail', checkRoundFiles(tmp).some((r) => !r.ok && /do not add up/.test(r.extra)));
  const s2 = src(); s2.reports[1].points = 18;
  check('the builder refuses to write points that do not add up to the signed scoreboard', throws(() => buildReports(s2, { program: prog, scoreboard: board, serverVersion: '2.0.0' }), /do not add up/));
  w(site, reportsJson(signedDoc));
  check('reportsReleases lists latestRelease and every public fix version (each must be on npm in check-site-claims)', JSON.stringify(reportsReleases(tmp)) === JSON.stringify([{ file: 'site/break-leeway/round-1-reports.json', versions: ['1.9.0', '2.0.0'] }]), JSON.stringify(reportsReleases(tmp)));
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

/* ---------- the committed file ---------- */
const committed = path.join(root, 'site', 'break-leeway', 'round-1-reports.json');
if (fs.existsSync(committed)) {
  const c = JSON.parse(fs.readFileSync(committed, 'utf8'));
  const res = checkRoundFiles(root).filter((r) => /round-1-reports\.json/.test(r.name));
  check('the committed site/break-leeway/round-1-reports.json passes the claims check', res.length === 1 && res[0].ok, res.map((r) => r.extra).join('; '));
  check('the committed reports file names no advisory id of a withheld report', !c.reports.some((r) => !r.public && /GHSA/.test(JSON.stringify(r))));
  check('the committed reports file is the builder\'s fixed format (rebuild with node community/bounty/reports.mjs build)', fs.readFileSync(committed, 'utf8').replace(/\r\n/g, '\n') === reportsJson(c));
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall Break Leeway reports checks passed');
process.exit(failed ? 1 : 0);
