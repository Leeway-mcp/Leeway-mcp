// History rules for community/bounty/rounds/ (server/scripts/break-leeway-history.mjs): in a temporary git repository, each
// signed round file may only move forward relative to the base revision. Covers replaying an older scoreboard, deleting and
// re-signing a program with other prizes, going back from dated to undated, changing a dated program, editing a final
// scoreboard, superseding a final, replacing or voiding a winners manifest, and deletions. Offline; needs git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { checkRoundHistory } from '../scripts/break-leeway-history.mjs';
import { canonical } from '../scripts/break-leeway-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const ok = (res) => res.length > 0 && res.every((r) => r.ok);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const seal = (r) => { const { manifest, ...rest } = r; return { ...rest, manifest: sha(canonical(rest)) }; };
const owner = crypto.generateKeyPairSync('ed25519');
const sign = (r) => ({ alg: 'ed25519', publicKey: owner.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), manifest: r.manifest, sig: crypto.sign(null, Buffer.from(canonical({ kind: r.kind, id: r.id, manifest: r.manifest })), owner.privateKey).toString('base64') });

const H1 = (base) => checkRoundHistory(root, base, { clock: Date.parse('2027-01-01T00:00:00Z') });
const H2 = (base) => checkRoundHistory(root, base, { clock: Date.parse('2027-03-01T00:00:00Z') });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-history-'));
const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git('init', '-q');
const rounds = path.join(root, 'community', 'bounty', 'rounds');
fs.mkdirSync(rounds, { recursive: true });
fs.writeFileSync(path.join(rounds, 'README.md'), 'rounds\n');
const put = (name, doc) => { fs.writeFileSync(path.join(rounds, name), JSON.stringify(doc)); fs.writeFileSync(path.join(rounds, `${name}.sig`), JSON.stringify(sign(doc))); };
const del = (name) => { fs.rmSync(path.join(rounds, name), { force: true }); fs.rmSync(path.join(rounds, `${name}.sig`), { force: true }); };
const commit = (msg) => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', msg); return git('rev-parse', 'HEAD'); };
const reset = (rev) => { git('reset', '-q', '--hard', rev); git('clean', '-qfd'); };
const journal = (lines) => { const d = path.join(root, 'community', 'rewards', 'payouts'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'security-round-round-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n'); };

const base0 = commit('empty');
const prog = (patch = {}) => seal({ kind: 'security-round-program', id: 'round-1', start: null, end: null, points: { critical: 100, high: 40, medium: 15, low: 5 }, qualityBonusPct: 20, prizes: { first: '2600000', second: '1600000', third: '1050000' }, scope: ['x'], token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, decimals: 18, ...patch });
const pU = prog();
const pD = prog({ start: '2027-02-01T00:00:00Z', end: '2027-02-15T00:00:00Z' });
const board = (seq, prev, patch = {}) => seal({ kind: 'security-round-scoreboard', id: 'round-1', seq, updatedAt: '2027-02-08T00:00:00Z', final: false, reason: null, programManifest: pD.manifest, rows: [], prevManifest: prev, ...patch });

put('round-1-program.json', pU);
check('absent -> undated program is allowed', ok(H1(base0)));
const baseU = commit('undated program');
check('no change is allowed', ok(H1(baseU)) && ok(H1('HEAD')));
put('round-1-program.json', prog({ prizes: { first: '260000', second: '160000', third: '105000' } }));
check('V-M4: an undated program re-signed with other prizes fails', !ok(H1(baseU)));
del('round-1-program.json');
check('V-M4: deleting the signed program fails', !ok(H1(baseU)));
put('round-1-program.json', pD);
check('undated -> the same program with dates is allowed', ok(H1(baseU)));
const baseD = commit('dated program');
put('round-1-program.json', pU);
check('V-M4: dated -> undated fails', !ok(H1(baseD)));
put('round-1-program.json', prog({ start: '2027-02-01T00:00:00Z', end: '2027-02-20T00:00:00Z' }));
check('V-M4: a dated program never changes (even only its dates)', !ok(H1(baseD)));
check('V-L8: a program that gains dates must start in the future (no retroactive round)', !checkRoundHistory(root, baseU, { clock: Date.parse('2027-02-02T00:00:00Z') }).every((r) => r.ok));
put('round-1-program.json', pD);

const s1 = board(1, '0'.repeat(64));
put('round-1-scoreboard.json', board(2, s1.manifest));
check('the first committed scoreboard must be seq 1', !ok(H2(baseD)));
put('round-1-scoreboard.json', s1);
check('absent -> scoreboard seq 1 is allowed', ok(H2(baseD)));
check('V-L2: a scoreboard dated in the future fails', !checkRoundHistory(root, baseD, { clock: Date.parse('2027-02-01T00:00:00Z') }).every((r) => r.ok));
const baseS1 = commit('s1');
const s2 = board(2, s1.manifest, { updatedAt: '2027-02-09T00:00:00Z' });
put('round-1-scoreboard.json', s2);
check('seq 1 -> seq 2 chained is allowed', ok(H2(baseS1)));
const baseS2 = commit('s2');
put('round-1-scoreboard.json', s1);
check('V-M4: replaying the older seq 1 over seq 2 fails', !ok(H2(baseS2)));
put('round-1-scoreboard.json', board(4, s2.manifest));
check('V-M4: skipping a seq fails', !ok(H2(baseS2)));
const fin = board(3, s2.manifest, { final: true, updatedAt: '2027-02-16T00:00:00Z' });
put('round-1-scoreboard.json', fin);
const baseF = commit('final');
put('round-1-scoreboard.json', board(4, fin.manifest, { final: true, updatedAt: '2027-02-17T00:00:00Z' }));
check('V-M4: a final scoreboard does not change without a reason', !ok(H2(baseF)));
const sup = board(4, fin.manifest, { final: true, updatedAt: '2027-02-17T00:00:00Z', reason: 'disqualified @x: sockpuppet' });
put('round-1-scoreboard.json', sup);
check('V-M5: a superseding final with a reason is allowed before any winners manifest', ok(H2(baseF)));
const baseSup = commit('superseding final');

const win = seal({ kind: 'security-round', id: 'round-1', recipients: [], total: '0', meta: { scoreboardManifest: sup.manifest } });
put('round-1.json', win);
check('absent -> winners manifest is allowed', ok(H2(baseSup)));
const baseW = commit('winners');
put('round-1-scoreboard.json', board(5, sup.manifest, { final: true, updatedAt: '2027-02-18T00:00:00Z', reason: 'late' }));
check('V-M5: no superseding final once a winners manifest exists at the base', !ok(H2(baseW)));
put('round-1-scoreboard.json', sup);
put('round-1.json', seal({ ...win, total: '1' }));
check('V-M4: a winners manifest is frozen', !ok(H2(baseW)));
const re = seal({ ...win, meta: { ...win.meta, voids: win.manifest, voidReason: 'wallet corrected in the advisory thread' } });
put('round-1.json', re);
check('V-M8: a reissue that names the voided manifest is allowed while nothing is paid', ok(H2(baseW)));
journal([{ status: 'confirmed', address: '0x' + '11'.repeat(20), amount: '1', txHash: '0x' + 'ab'.repeat(32) }]);
check('V-M8: no reissue once the journal has a confirmed transfer', !ok(H2(baseW)));
reset(baseW);
journal([{ status: 'confirmed', address: '0x' + '11'.repeat(20), amount: '1', txHash: '0x' + 'ab'.repeat(32) }]);
const baseJ = commit('paid');
fs.rmSync(path.join(root, 'community', 'rewards', 'payouts'), { recursive: true });
put('round-1.json', re);
check('V-M8: removing the journal does not reopen a reissue (the base journal counts)', !ok(H2(baseJ)));
reset(baseJ);
fs.rmSync(path.join(rounds, 'round-1.json.sig'));
check('V-M4: deleting a .sig fails', !ok(H2(baseJ)));
check('an unknown base revision fails with a hint; "none" means no base (everything is new: a seq-4 scoreboard fails)', /base revision/.test(H2('no-such-rev')[0].name) && !H2('no-such-rev')[0].ok && !ok(H2('none')) && /first committed scoreboard/.test(H2('none')[0].extra));

fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} history check(s) failed` : '\nall break-leeway history checks passed');
process.exit(failed ? 1 : 0);
