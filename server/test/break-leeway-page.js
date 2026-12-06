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

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall Break Leeway page checks passed');
process.exit(failed ? 1 : 0);
