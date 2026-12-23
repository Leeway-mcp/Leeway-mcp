// Break Leeway page script (site/js/break-leeway.js): verifyRound shows only signed files of the page's own round, and
// never shows a scoreboard older than the newest one this browser already verified (an older signed update, or the
// file without its scoreboard). The page script is loaded with a minimal DOM and storage stub; documents are signed
// with a throwaway Ed25519 key that the stub pins as the owner key. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------- throwaway owner key and signed documents (same canonical form and manifest as community/bounty) ---------- */
const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ed25519');
const PIN = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
const withManifest = (doc) => ({ ...doc, manifest: nodeCrypto.createHash('sha256').update(canonical(doc)).digest('hex') });
const sigOf = (doc) => ({ alg: 'ed25519', publicKey: PIN, manifest: doc.manifest, sig: nodeCrypto.sign(null, Buffer.from(canonical({ kind: doc.kind, id: doc.id, manifest: doc.manifest })), privateKey).toString('base64') });
const GENESIS = '0'.repeat(64);
const programOf = (id = 'round-1') => withManifest({ kind: 'security-round-program', id, start: '2027-01-01T00:00:00Z', end: '2027-01-15T00:00:00Z', prizes: { first: '3', second: '2', third: '1' } });
const boardOf = (program, seq, { final = false, prev = GENESIS, rows = [], id = program.id, updatedAt = `2027-01-0${Math.min(seq, 9)}T00:00:00Z` } = {}) => withManifest({ kind: 'security-round-scoreboard', id, seq, updatedAt, final, reason: null, programManifest: program.manifest, rows, prevManifest: prev });
const winnersOf = (program, board, id = program.id) => withManifest({ kind: 'security-round', id, recipients: [], meta: { programManifest: program.manifest, scoreboardManifest: board.manifest } });
const fileOf = ({ program, scoreboard = null, winners = null, id = program.id }) => ({ id, ownerPublicKey: PIN, program, scoreboard, winners: winners && { doc: winners }, sigs: { program: sigOf(program), scoreboard: scoreboard && sigOf(scoreboard), winners: winners && sigOf(winners) } });

/* ---------- a minimal page around the script ---------- */
let roundAttr = '1';
const store = new Map();
let storageBlocked = false;
const el = () => ({ classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, setAttribute() {}, appendChild() {}, style: { setProperty() {} }, dataset: {}, textContent: '', hidden: true });
globalThis.document = {
  querySelector: (s) => (s.startsWith('meta[name="leeway-owner-key"]') ? { content: PIN, getAttribute: () => PIN } : s === '[data-round]' ? { dataset: { round: roundAttr } } : el()),
  querySelectorAll: () => [], addEventListener() {}, getElementById: () => null, createElement: () => el(), createTextNode: () => ({}),
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.scrollY = 0;
globalThis.fetch = undefined; // the script fetches round-1.json only when fetch exists: nothing is requested here
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (k) => { if (storageBlocked) throw new Error('blocked'); return store.has(k) ? store.get(k) : null; },
  setItem: (k, v) => { if (storageBlocked) throw new Error('blocked'); store.set(k, String(v)); },
} });
if (!globalThis.crypto?.subtle) globalThis.crypto = nodeCrypto.webcrypto; // Node 18
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-bl-page-'));
const copy = path.join(tmp, 'break-leeway.mjs'); // site/ has no package.json: load it as an ES module explicitly
fs.copyFileSync(path.join(root, 'site', 'js', 'break-leeway.js'), copy);
const page = await import(pathToFileURL(copy).href);
const verify = async (file) => { const v = await page.verifyRound(structuredClone(file)); return v && typeof v === 'object' ? 'verified' : v === null ? 'unverified' : v; };

/* ---------- the page's own round only ---------- */
const p1 = programOf('round-1');
check('a signed program of the page\'s round verifies', (await verify(fileOf({ program: p1 }))) === 'verified');
check('a validly signed program of another round is refused (program.id must be the page\'s round)', (await verify(fileOf({ program: programOf('round-2') }))) === 'unverified');
check('a file whose top-level id names another round is refused', (await verify(fileOf({ program: p1, id: 'round-2' }))) === 'unverified');
roundAttr = '2';
check('the round id comes from the page (data-round="2" accepts round-2, refuses round-1)', (await verify(fileOf({ program: programOf('round-2') }))) === 'verified' && (await verify(fileOf({ program: p1 }))) === 'unverified');
roundAttr = '1';
const other = programOf('round-1');
check('a scoreboard signed for another round id is refused', (await verify(fileOf({ program: p1, scoreboard: boardOf(p1, 1, { id: 'round-2' }) }))) === 'unverified');
check('a signed program document passed as the scoreboard is refused', (await verify({ ...fileOf({ program: p1 }), scoreboard: other, sigs: { program: sigOf(p1), scoreboard: sigOf(other) } })) === 'unverified');

/* ---------- never an older scoreboard than this browser already verified ---------- */
store.clear();
const b1 = boardOf(p1, 1), b2 = boardOf(p1, 2, { prev: b1.manifest }), b3 = boardOf(p1, 3, { prev: b2.manifest });
check('scoreboard seq 2 verifies (and is remembered)', (await verify(fileOf({ program: p1, scoreboard: b2 }))) === 'verified' && JSON.parse(store.get('leeway-break-leeway-round-1-scoreboard')).seq === 2);
check('then an older signed scoreboard (seq 1) is not shown as current: stale', (await verify(fileOf({ program: p1, scoreboard: b1 }))) === 'stale');
check('then the file without a scoreboard is not shown as current: stale', (await verify(fileOf({ program: p1 }))) === 'stale');
const b2other = boardOf(p1, 2, { prev: b1.manifest, rows: [{ rank: 1, handle: 'x', points: 5 }] });
check('then another scoreboard with the same seq 2 is stale (one signed update per seq)', (await verify(fileOf({ program: p1, scoreboard: b2other }))) === 'stale');
check('the same seq 2 again still verifies', (await verify(fileOf({ program: p1, scoreboard: b2 }))) === 'verified');
check('a newer scoreboard (seq 3) verifies and becomes the newest known', (await verify(fileOf({ program: p1, scoreboard: b3 }))) === 'verified' && JSON.parse(store.get('leeway-break-leeway-round-1-scoreboard')).seq === 3 && (await verify(fileOf({ program: p1, scoreboard: b2 }))) === 'stale');
storageBlocked = true;
check('with storage blocked the signed file still verifies (nothing remembered)', (await verify(fileOf({ program: p1, scoreboard: b1 }))) === 'verified');
storageBlocked = false;
store.set('leeway-break-leeway-round-1-scoreboard', 'not json');
check('a damaged remembered value is ignored', (await verify(fileOf({ program: p1, scoreboard: b1 }))) === 'verified');

/* ---------- winners need the final scoreboard ---------- */
store.clear();
const open = boardOf(p1, 1), fin = boardOf(p1, 1, { final: true });
check('winners against a final scoreboard verify', (await verify(fileOf({ program: p1, scoreboard: fin, winners: winnersOf(p1, fin) }))) === 'verified');
store.clear();
check('winners against a scoreboard that is not final are refused', (await verify(fileOf({ program: p1, scoreboard: open, winners: winnersOf(p1, open) }))) === 'unverified');
check('winners of another round id are refused', (await verify(fileOf({ program: p1, scoreboard: fin, winners: winnersOf(p1, fin, 'round-2') }))) === 'unverified');
check('winners without a scoreboard are refused', (await verify({ ...fileOf({ program: p1, scoreboard: fin, winners: winnersOf(p1, fin) }), scoreboard: null })) === 'unverified');

/* ---------- the published file still verifies against the page's pinned key, when there is one ---------- */
const html = fs.readFileSync(path.join(root, 'site', 'break-leeway.html'), 'utf8');
const pinned = /name="leeway-owner-key" content="([^"]+)"/.exec(html)?.[1];
const published = path.join(root, 'site', 'break-leeway', 'round-1.json');
if (pinned && fs.existsSync(published)) {
  const keep = globalThis.document.querySelector;
  globalThis.document.querySelector = (s) => (s.startsWith('meta[name="leeway-owner-key"]') ? { content: pinned } : keep(s));
  store.clear();
  check('the committed site/break-leeway/round-1.json verifies with the page\'s pinned key', (await verify(JSON.parse(fs.readFileSync(published, 'utf8')))) === 'verified');
  globalThis.document.querySelector = keep;
}

/* ---------- results: the top 3 of a FINAL scoreboard with the signed prizes; nothing before the final ---------- */
const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ rank: i + 1, handle: `@h${i + 1}`, points: 100 - i }));
const pv = page.podiumView(boardOf(p1, 1, { final: true, rows: rowsOf(5) }), p1);
check('results: the top 3 of the final scoreboard, each with the prize of its rank from the signed program', pv && pv.top.length === 3 && pv.top.map((x) => `${x.rank}${x.handle}:${x.prize}`).join() === '1@h1:3,2@h2:2,3@h3:1');
check('results: everyone below the top 3 is listed after them', pv && pv.rest.map((x) => x.handle).join() === '@h4,@h5');
check('results: no results view for a scoreboard that is not final, or empty', page.podiumView(boardOf(p1, 1, { rows: rowsOf(5) }), p1) === null && page.podiumView(boardOf(p1, 1, { final: true }), p1) === null);
check('results: fewer than 3 hunters, fewer places', page.podiumView(boardOf(p1, 1, { final: true, rows: rowsOf(2) }), p1).top.length === 2);

/* ---------- the reports list: withheld rows say only that; points only against the verified scoreboard ---------- */
const repDoc = (manifest = null) => ({ kind: 'security-round-reports', id: 'round-1', latestRelease: '2.0.0', scoreboardManifest: manifest, reports: [
  { n: 1, reportedAt: '2027-01-02T10:00:00Z', handle: '@alice', inWindow: true, public: false, component: null, summary: null, verdict: 'valid', severity: 'high', points: manifest ? 48 : null, duplicateOf: null, status: 'fix-in-progress', fixedIn: null, advisory: null },
  { n: 2, reportedAt: '2027-01-03T10:00:00Z', handle: '@bob', inWindow: true, public: true, component: 'server', summary: 'A fixed bug.', verdict: 'partial', severity: 'medium', points: manifest ? 15 : null, duplicateOf: null, status: 'fixed', fixedIn: '1.9.0', advisory: 'GHSA-2222-3333-5555' },
  { n: 3, reportedAt: '2027-01-04T10:00:00Z', handle: '@carol', inWindow: true, public: false, component: null, summary: null, verdict: 'duplicate', severity: 'high', points: manifest ? 0 : null, duplicateOf: 1, status: 'fix-in-progress', fixedIn: null, advisory: null },
  { n: 4, reportedAt: '2027-01-05T10:00:00Z', handle: '@dave', inWindow: true, public: false, component: 'site', summary: 'a leaked summary on a withheld row', verdict: 'out-of-scope', severity: 'info', points: manifest ? 0 : null, duplicateOf: null, status: 'out-of-scope', fixedIn: '1.9.0', advisory: 'GHSA-2222-3333-8888' },
] });
const fb = boardOf(p1, 1, { final: true, rows: rowsOf(1) });
const rv = page.reportView(repDoc(fb.manifest), fb);
check('reports: a withheld row shows "Withheld" and the withheld line, never a summary', rv.rows[0].component === 'Withheld' && /withheld until the fix is published/.test(rv.rows[0].summary) && rv.rows[0].advisory === null && rv.rows[0].status === 'Fix in progress');
check('reports: even if a withheld row carried a summary, component, version or advisory, the page does not show them', rv.rows[3].component === 'Withheld' && !/leaked/.test(rv.rows[3].summary) && rv.rows[3].advisory === null && rv.rows[3].status === 'Out of scope');
check('reports: a public fixed row shows its summary, "Fixed in 1.9.0" and the advisory', rv.rows[1].summary === 'A fixed bug.' && rv.rows[1].status === 'Fixed in 1.9.0' && rv.rows[1].advisory === 'GHSA-2222-3333-5555' && rv.rows[1].verdict === 'Valid (partial)');
check('reports: points are shown when the file names the scoreboard this page verified', rv.withPoints && rv.rows[0].points === '48' && rv.rows[0].scoring && rv.rows[2].dup === '#01');
const rvNo = page.reportView(repDoc(fb.manifest), null);
const rvOther = page.reportView(repDoc('f'.repeat(64)), fb);
check('reports: no points without a verified scoreboard, or for a file built against another scoreboard', !rvNo.withPoints && rvNo.rows.every((r) => r.points === '—') && !rvOther.withPoints && rvOther.rows.every((r) => r.points === '—'));
check('reports: totals (reports, hunters, valid, duplicates, rejected, fixed, in progress)', JSON.stringify(rv.stats) === JSON.stringify({ reports: 4, hunters: 4, valid: 2, duplicates: 1, rejected: 1, fixed: 1, inProgress: 2 }), JSON.stringify(rv.stats));
check('reports: a file of another round or kind is refused', page.reportView({ ...repDoc(), id: 'round-2' }) === null && page.reportView({ ...repDoc(), kind: 'x' }) === null);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall Break Leeway page checks passed');
process.exit(failed ? 1 : 0);
