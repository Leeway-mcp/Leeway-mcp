// Break Leeway Round 1 as a ranked contest: the owner draft and the signed program, scoring (points per severity, quality
// bonus, first valid report only, window, disqualification), ties, the redacted scoreboard (nothing about a finding leaks),
// the top-3 payout manifest and what pay.mjs checks, the pinned owner key, status transitions and publication. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { lc, manifestOf, stableJson, validatePayout, loadConfig as loadRewardsConfig } from '../../rewards/lib.mjs';
import { staticChecks, payoutStartBlock, loadRoundContext } from '../../rewards/pay.mjs';
import { loadProgram, SHERE } from '../../bounties/security.mjs';
import {
  KIND, KIND_BOARD, KIND_PROGRAM, boardFileOf, buildProgram, buildScoreboard, buildSiteRound, buildWinners, checkProgram, checkRound, checkScoreboard, loadContest, loadRoundConfig, normalizeFindings,
  openReports, pointsFor, programFileOf, programReplaceProblem, publicKeyB64, STATUS_SOON, findingsDigest, walletsFromIntake, programSignProblem, describeDoc, readSigned, roundStatus, scoreFindings, sigFileOf, signDoc, unlockOwnerKeyFile, verifyRoundFile, verifyRoundSignature, winnersFileOf,
} from '../lib.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (threw: ${e.message})`), false); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-round-'));
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const T = 10n ** 18n;
const owner = crypto.generateKeyPairSync('ed25519');
const pub = publicKeyB64(owner.publicKey);
const prog = loadProgram();

/* ---------- the committed state: a draft with no dates, no prizes, no pinned key, no signed file ---------- */
const realCfg = loadRoundConfig();
const realContest = loadContest(realCfg.contestFile);
check('program.json (the owner draft): Critical 100, High 40, Medium 15, Low 5, +20% quality bonus', realContest.points.critical === 100 && realContest.points.high === 40 && realContest.points.medium === 15 && realContest.points.low === 5 && realContest.qualityBonusPct === 20);
check('program.json: the owner prizes 2,600,000 / 1,600,000 / 1,050,000 $LEEWAY; signable (prizes first), announced only once both dates are set', realContest.prizes.first === '2600000' && realContest.prizes.second === '1600000' && realContest.prizes.third === '1050000' && realContest.signable && realContest.announced === (realContest.start !== null));
check('the committed draft builds a valid program (window null or both dates, the three prizes as whole-token strings)', (() => { const p = buildProgram({ contest: realContest, cfg: realCfg, prog }); return p.start === realContest.start && p.end === realContest.end && p.prizes.first === '2600000' && checkProgram(p).length === 0; })());
check('the scope names the 1.0.x package, the Firewall, Guard and Crew Pass', ['1.0', 'Firewall', 'Guard', 'Crew Pass'].every((w) => realContest.scope.some((s) => s.includes(w))));
// The committed state moves forward at launch (key pinned, then signed files). These checks follow whatever is committed,
// so the owner's launch commit does not turn CI red: before the pin, everything refuses; after it, everything verifies.
const committedFiles = fs.readdirSync(realCfg.roundsDir).filter((f) => /^round-\d+(-program|-scoreboard)?\.json$/.test(f));
if (realCfg.ownerPublicKey === null) {
  check('no owner key is pinned and nothing signed is committed: status is "Coming soon"', committedFiles.length === 0 && roundStatus({}).label === 'Coming soon · dates announced at launch' && STATUS_SOON === roundStatus({}).label);
  check('without a pinned key, publication and the pay check refuse', throws(() => buildSiteRound('round-1', { prog, cfg: realCfg }), /owner public key not pinned/) && checkRound({ kind: KIND, id: 'round-1', token: addr(1), chainId: 1, decimals: 18, total: '1', recipients: [{ address: addr(2), amount: '1' }], meta: {}, prevManifest: '0'.repeat(64), manifest: '0'.repeat(64) }, { prog, cfg: realCfg }).some((e) => /not pinned/.test(e)));
} else {
  check('the owner key is pinned: every committed round file verifies against it', committedFiles.every((f) => verifyRoundFile(path.join(realCfg.roundsDir, f), { prog, cfg: realCfg }).ok), committedFiles.join(', '));
  check('the owner key is pinned: the committed files publish (the site file can be rebuilt from them)', (() => { try { buildSiteRound('round-1', { prog, cfg: realCfg }); return true; } catch (e) { console.log(`    (${e.message})`); return false; } })());
}

/* ---------- a temp repo: config with the pinned key, a draft with dates and prizes ---------- */
const roundsDir = path.join(tmp, 'rounds'); fs.mkdirSync(roundsDir);
const rel = (p) => path.relative(tmp, p).split(path.sep).join('/');
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ program: 'break-leeway', roundsDir: 'rounds', dataDir: 'data', contestFile: 'program.json', programFile: rel(path.join(SHERE, 'program.json')), rewardsConfig: rel(path.join(SHERE, '..', 'rewards', 'config.json')), maintainers: ['@maintainer'], ownerPublicKey: pub }));
const cfg = loadRoundConfig(path.join(tmp, 'config.json'));
const draft = (patch = {}) => { fs.writeFileSync(path.join(tmp, 'program.json'), JSON.stringify({ round: 'round-1', start: '2027-02-01T00:00:00Z', end: '2027-02-15T00:00:00Z', points: { critical: 100, high: 40, medium: 15, low: 5 }, qualityBonusPct: 20, prizes: { first: 2600000, second: 1600000, third: 1050000 }, scope: ['leeway-mcp 1.0.x'], ...patch })); return loadContest(path.join(tmp, 'program.json')); };
check('draft validation: half-set dates, two of three prizes, increasing prizes, a numeric prize, points out of order, bonus over 100', throws(() => draft({ end: null }), /set together/) && throws(() => draft({ prizes: { first: '1', second: '1', third: null } }), /all three ranks or for none/)
  && throws(() => draft({ prizes: { first: '1', second: '2', third: '1' } }), /must not increase/) && throws(() => draft({ prizes: { first: 5.5, second: '2', third: '1' } }), /positive whole number/) && throws(() => draft({ prizes: { first: '3', second: '2', third: -1 } }), /positive whole number/)
  && throws(() => draft({ prizes: { first: null, second: null, third: null } }) && buildProgram({ contest: draft({ prizes: { first: null, second: null, third: null } }), cfg, prog }), /no prizes yet/)
  && throws(() => draft({ points: { critical: 10, high: 40, medium: 15, low: 5 } }), /must not increase/) && throws(() => draft({ qualityBonusPct: 150 }), /qualityBonusPct/) && throws(() => draft({ end: '2027-01-01T00:00:00Z' }), /after start/));
const program = buildProgram({ contest: draft(), cfg, prog });
// the owner may sign the prizes before the dates: an undated program shows the prizes, scores nothing, allows no scoreboard,
// and can be replaced once by the same program with dates (nothing else may change)
const undated = buildProgram({ contest: draft({ start: null, end: null }), cfg, prog });
check('an undated program: valid, prizes set, window null; it scores nothing and refuses a scoreboard', undated.start === null && undated.end === null && checkProgram(undated).length === 0 && undated.prizes.second === '1600000'
  && pointsFor(normalizeFindings({ findings: [{ id: 'a', advisory: 'ref-a', handle: '@a', severity: 'critical', status: 'valid', final: true, reportedAt: '2027-02-03T10:00:00Z' }] }).findings[0], undated) === 0
  && throws(() => buildScoreboard({ findingsDoc: { findings: [], disqualified: [] }, program: undated, updatedAt: '2027-02-08T00:00:00Z' }), /no dates yet/));
check('replacing a signed program: undated by the same program with dates is allowed; any other change, or replacing a dated program, is refused', programReplaceProblem(undated, program) === null && programReplaceProblem(program, program) === null
  && /never replaced/.test(programReplaceProblem(program, buildProgram({ contest: draft({ end: '2027-02-20T00:00:00Z' }), cfg, prog })))
  && /changes more than the dates/.test(programReplaceProblem(undated, buildProgram({ contest: draft({ prizes: { first: 3000000, second: 1600000, third: 1050000 } }), cfg, prog })))
  && /changes more than the dates/.test(programReplaceProblem(undated, buildProgram({ contest: draft({ points: { critical: 200, high: 40, medium: 15, low: 5 } }), cfg, prog })))
  && /no dates either/.test(programReplaceProblem(undated, buildProgram({ contest: draft({ start: null, end: null, qualityBonusPct: 10 }), cfg, prog }))));
check('the signed-program document: kind, window, points, bonus, three prizes, token constants, a manifest', program.kind === KIND_PROGRAM && program.id === 'round-1' && program.prizes.third === '1050000' && program.prizes.first === '2600000' && program.points.high === 40 && lc(program.token) === '0x5be29ba60b02e87e50c50b7a75b28cba204ab986' && program.chainId === 4663 && checkProgram(program).length === 0, checkProgram(program).join('; '));
const put = (file, doc, key = owner.privateKey) => { fs.writeFileSync(file, stableJson(doc)); fs.writeFileSync(sigFileOf(file), stableJson(signDoc(doc, key))); };
put(programFileOf(roundsDir, 'round-1'), program);
check('readSigned: the pinned key verifies; another key, an edited file, another kind or no key refuse', readSigned(programFileOf(roundsDir, 'round-1'), { kind: KIND_PROGRAM, id: 'round-1', ownerPubkey: pub }).manifest === program.manifest
  && throws(() => readSigned(programFileOf(roundsDir, 'round-1'), { kind: KIND_PROGRAM, id: 'round-1', ownerPubkey: publicKeyB64(crypto.generateKeyPairSync('ed25519').publicKey) }), /another public key/)
  && throws(() => readSigned(programFileOf(roundsDir, 'round-1'), { kind: KIND_BOARD, id: 'round-1', ownerPubkey: pub }), /is not the/)
  && throws(() => readSigned(programFileOf(roundsDir, 'round-1'), { kind: KIND_PROGRAM, id: 'round-1', ownerPubkey: null }), /not pinned/)
  && readSigned(path.join(roundsDir, 'nope.json'), { kind: KIND_PROGRAM, id: 'round-1', ownerPubkey: pub }) === null);

/* ---------- scoring ---------- */
const F = (id, handle, severity, patch = {}) => ({ id, advisory: `ref-${id}`, handle, severity, status: 'valid', final: true, qualityBonus: false, reportedAt: '2027-02-03T10:00:00Z', fixed: false, ...patch });
const one = (f) => pointsFor(normalizeFindings({ findings: [f] }).findings[0], program);
check('points: Critical 100, High 40, Medium 15, Low 5; Info 0', one(F('a', '@a', 'critical')) === 100 && one(F('a', '@a', 'high')) === 40 && one(F('a', '@a', 'medium')) === 15 && one(F('a', '@a', 'low')) === 5 && one(F('a', '@a', 'info')) === 0);
check('quality bonus +20%: 120, 48, 18, 6', one(F('a', '@a', 'critical', { qualityBonus: true })) === 120 && one(F('a', '@a', 'high', { qualityBonus: true })) === 48 && one(F('a', '@a', 'medium', { qualityBonus: true })) === 18 && one(F('a', '@a', 'low', { qualityBonus: true })) === 6);
check('no points before triage says valid and the severity is final; none for duplicates, out of scope, invalid', ['pending', 'duplicate', 'out_of_scope', 'invalid'].every((s) => one(F('a', '@a', 'critical', { status: s })) === 0) && one(F('a', '@a', 'critical', { final: false })) === 0);
check('no points for a report outside the window (before the start, at or after the end)', one(F('a', '@a', 'critical', { reportedAt: '2027-01-31T23:59:59Z' })) === 0 && one(F('a', '@a', 'critical', { reportedAt: '2027-02-15T00:00:00Z' })) === 0 && one(F('a', '@a', 'critical', { reportedAt: '2027-02-14T23:59:59Z' })) === 100);
check('a report fixed later keeps its points', one(F('a', '@a', 'high', { fixed: true })) === 40);
check('only the first report of an issue scores: a second valid finding for the same advisory is refused', throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { advisory: 'GHSA-2222-3333-4444' }), F('b', '@b', 'high', { advisory: 'GHSA-2222-3333-4444' })] }), /only the first report/)
  && normalizeFindings({ findings: [F('a', '@a', 'high', { advisory: 'GHSA-2222-3333-4444' }), F('b', '@b', 'high', { advisory: 'GHSA-2222-3333-4444', status: 'duplicate', duplicateOf: 'a' })] }).findings.length === 2);
check('findings validation: a handle is required, a maintainer cannot take part, bad severity / status / time / id are refused', throws(() => normalizeFindings({ findings: [F('a', '', 'high')] }), /public handle is required/) && throws(() => normalizeFindings({ findings: [F('a', '@Maintainer', 'high')] }, { maintainers: cfg.maintainers }), /maintainer/)
  && throws(() => normalizeFindings({ findings: [F('a', '@a', 'blocker')] }), /severity/) && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { status: 'ok' })] }), /status/) && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { reportedAt: 'yesterday' })] }), /ISO UTC/)
  && throws(() => normalizeFindings({ findings: [F('A B', '@a', 'high')] }), /finding id/) && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high'), F('a', '@b', 'low')] }), /listed twice/));

// a round: alice 100 + 15 = 115; bob 120 (critical + bonus); carol 40 + 40 + 40 = 120 but her first report came later than bob's;
// dave 48; erin 5; frank only a duplicate; mallory disqualified
const raw = { findings: [
  F('a1', '@alice', 'critical', { advisory: 'GHSA-2222-2222-2222', fixed: true, published: true, reportedAt: '2027-02-02T09:00:00Z' }), F('a2', '@alice', 'medium', { reportedAt: '2027-02-05T09:00:00Z' }),
  F('b1', '@bob', 'critical', { qualityBonus: true, reportedAt: '2027-02-04T08:00:00Z' }),
  F('c1', '@carol', 'high', { reportedAt: '2027-02-04T08:00:01Z' }), F('c2', '@carol', 'high', { reportedAt: '2027-02-06T08:00:00Z', fixed: true, advisory: 'GHSA-cccc-cccc-cccc' }), F('c3', '@carol', 'high', { reportedAt: '2027-02-07T08:00:00Z', fixed: true, advisory: 'private-ref-7' }),
  F('d1', '@dave', 'high', { qualityBonus: true }), F('e1', '@erin', 'low'), F('f1', '@frank', 'critical', { status: 'duplicate', duplicateOf: 'b1', reportedAt: '2027-02-05T00:00:00Z' }),
  F('m1', '@mallory', 'critical', { reportedAt: '2027-02-01T00:00:00Z' }), F('p1', '@erin', 'critical', { status: 'pending', final: false }),
], disqualified: ['@Mallory'] };
const fd = normalizeFindings(raw, { maintainers: cfg.maintainers });
const rows = scoreFindings(fd, program);
check('ranking by points: bob 120, carol 120, alice 115, dave 48, erin 5', rows.map((r) => `${r.handle}:${r.points}`).join() === '@bob:120,@carol:120,@alice:115,@dave:48,@erin:5', rows.map((r) => `${r.handle}:${r.points}`).join());
check('tie at 120: the hunter whose first valid report came in earlier ranks higher (bob, one second before carol)', rows[0].handle === '@bob' && rows[1].handle === '@carol' && rows[0].rank === 1 && rows[1].rank === 2);
check('swap the two timestamps and carol leads', (() => { const r2 = structuredClone(raw); r2.findings.find((f) => f.id === 'b1').reportedAt = '2027-02-04T08:00:02Z'; return scoreFindings(normalizeFindings(r2), program)[0].handle === '@carol'; })());
check('a full tie (points and time) falls back to the handle, so the order never depends on input order', (() => { const a = [F('x', '@zed', 'low'), F('y', '@amy', 'low')]; return scoreFindings(normalizeFindings({ findings: a }), program)[0].handle === '@amy' && scoreFindings(normalizeFindings({ findings: [...a].reverse() }), program)[0].handle === '@amy'; })());
check('a disqualified hunter, a duplicate-only hunter and a pending report do not appear or count', !rows.some((r) => /mallory|frank/.test(r.handle)) && rows.find((r) => r.handle === '@erin').points === 5);

/* ---------- the redacted scoreboard ---------- */
const editedBoardOf = (b, fn) => { const d = structuredClone(b); fn(d); const { manifest, ...rest } = d; return { ...rest, manifest: manifestOf(d) }; };
const board1 = buildScoreboard({ findingsDoc: fd, program, updatedAt: '2027-02-08T00:00:00Z' });
check('scoreboard: kind, seq 1, not final, bound to the signed program; rows have rank, handle, points, counts, fixed, pending, advisories', board1.kind === KIND_BOARD && board1.seq === 1 && board1.final === false && board1.programManifest === program.manifest && checkScoreboard(board1, program).length === 0
  && Object.keys(board1.rows[0]).sort().join() === 'advisories,counts,fixed,handle,pending,points,rank,tiebreakAt' && JSON.stringify(board1.rows[1]) === JSON.stringify({ rank: 2, handle: '@carol', points: 120, counts: { critical: 0, high: 3, medium: 0, low: 0 }, fixed: 2, pending: 1, advisories: [], tiebreakAt: '2027-02-04T08:00:01Z' }), checkScoreboard(board1, program).join('; '));
check('V-L3: the tie-break time (first scoring report) is public for tied rows only, and the earlier one ranks higher', board1.rows[0].tiebreakAt === '2027-02-04T08:00:00Z' && board1.rows[2].tiebreakAt === null && board1.rows[3].tiebreakAt === null
  && checkScoreboard(editedBoardOf(board1, (d) => { d.rows[2].tiebreakAt = '2027-02-02T09:00:00Z'; }), program).some((e) => /tiebreakAt/.test(e)) && checkScoreboard(editedBoardOf(board1, (d) => { [d.rows[0].tiebreakAt, d.rows[1].tiebreakAt] = [d.rows[1].tiebreakAt, d.rows[0].tiebreakAt]; }), program).some((e) => /earlier tie-break/.test(e)));
const pubText = JSON.stringify(board1);
check('redaction: no finding id, no private reference, no unfixed advisory id, no timestamp of a report, no wallet, no title or component', !/ref-|private-ref|"a1"|"b1"|reportedAt|firstAt|0x[0-9a-f]{40}|title|component|detail/i.test(pubText) && !pubText.includes('2027-02-05') && !pubText.includes('2027-02-02') && pubText.includes('GHSA-2222-2222-2222') && !/mallory|frank/.test(pubText));
check('V-L12: an advisory id appears only once its finding is fixed AND published, and only when it is a GHSA id', board1.rows.find((r) => r.handle === '@alice').advisories.join() === 'GHSA-2222-2222-2222' && board1.rows.find((r) => r.handle === '@bob').advisories.length === 0 && board1.rows.find((r) => r.handle === '@carol').advisories.length === 0
  && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { published: true })] }), /not fixed/));
const editedBoard = (fn) => { const d = structuredClone(board1); fn(d); const { manifest, ...rest } = d; return { ...rest, manifest: manifestOf(d) }; };
check('checkScoreboard refuses: an extra field in a row (a title), an extra top-level field, points that do not fit the counts, a wrong order, a non-GHSA advisory, more advisories than fixed', checkScoreboard(editedBoard((d) => { d.rows[0].title = 'Approval bypass in HTTP mode'; }), program).some((e) => /exactly the fields/.test(e))
  && checkScoreboard(editedBoard((d) => { d.notes = 'x'; }), program).some((e) => /exactly the fields/.test(e)) && checkScoreboard(editedBoard((d) => { d.rows[0].points = 500; }), program).some((e) => /do not fit/.test(e))
  && checkScoreboard(editedBoard((d) => { d.rows[4].points = 6; d.rows[3].points = 5; d.rows[3].counts = { critical: 0, high: 0, medium: 0, low: 1 }; }), program).some((e) => /more points than the row above/.test(e))
  && checkScoreboard(editedBoard((d) => { d.rows[1].advisories = ['the approval bypass']; }), program).some((e) => /GHSA ids of fixed/.test(e)) && checkScoreboard(editedBoard((d) => { d.rows[0].advisories = ['GHSA-2222-2222-2222']; }), program).some((e) => /GHSA ids of fixed/.test(e)));
check('a scoreboard cannot be final before the end, or while a report from the window is still in triage', throws(() => buildScoreboard({ findingsDoc: fd, program, updatedAt: '2027-02-14T00:00:00Z', final: true }), /only after the round has ended/) && throws(() => buildScoreboard({ findingsDoc: fd, program, updatedAt: '2027-02-20T00:00:00Z', final: true }), /still in triage \(p1\)/));
put(boardFileOf(roundsDir, 'round-1'), board1);
const raw2 = structuredClone(raw); raw2.findings.find((f) => f.id === 'p1').status = 'invalid';
const fd2 = normalizeFindings(raw2, { maintainers: cfg.maintainers });
const board2 = buildScoreboard({ findingsDoc: fd2, program, updatedAt: '2027-02-20T00:00:00Z', final: true, prev: board1 });
check('the final scoreboard: seq 2, chained to the previous one, final; a final scoreboard is never updated', board2.seq === 2 && board2.prevManifest === board1.manifest && board2.final && checkScoreboard(board2, program).length === 0 && throws(() => buildScoreboard({ findingsDoc: fd2, program, updatedAt: '2027-02-21T00:00:00Z', prev: board2 }), /not updated any more/));

/* ---------- the top-3 payout manifest ---------- */
const wallets = { '@bob': addr(0xb0b), 'carol': addr(0xca501), '@alice': addr(0xa11ce), '@erin': addr(0xe) };
check('no payout manifest from a scoreboard that is not final', throws(() => buildWinners({ disqualified: [], program, board: board1, wallets, prog, cfg, awardedBlock: 1 }), /not final/));
put(boardFileOf(roundsDir, 'round-1'), board2);
const win = buildWinners({ disqualified: [], program, board: board2, wallets, prog, cfg, awardedBlock: 130000000 });
check('the manifest is exactly the top 3, in rank order, each paid the prize of its rank; dave and erin get nothing', win.kind === KIND && validatePayout(win).length === 0 && win.recipients.length === 3 && win.recipients.map((r) => `${r.rank}${r.handle}`).join() === '1@bob,2@carol,3@alice'
  && win.recipients[0].amount === (2600000n * T).toString() && win.recipients[1].amount === (1600000n * T).toString() && win.recipients[2].amount === (1050000n * T).toString() && win.total === (5250000n * T).toString() && !JSON.stringify(win).includes(addr(0xe)), validatePayout(win).join('; '));
check('the manifest names the signed program and the signed final scoreboard it was built from, and the scan block', win.meta.programManifest === program.manifest && win.meta.scoreboardManifest === board2.manifest && win.meta.awardedBlock === 130000000 && payoutStartBlock(win) === 130000000 && win.prevManifest === '0'.repeat(64));
check('fewer than three hunters scored: fewer prizes (one hunter, one recipient, the first prize)', (() => { const f1 = normalizeFindings({ findings: [F('x', '@solo', 'low')] }); const b = buildScoreboard({ findingsDoc: f1, program, updatedAt: '2027-02-20T00:00:00Z', final: true }); const w = buildWinners({ disqualified: [], program, board: b, wallets: { '@solo': addr(0x5010) }, prog, cfg, awardedBlock: 5, prevManifest: '0'.repeat(64) }); return w.recipients.length === 1 && w.total === (2600000n * T).toString(); })()
  && throws(() => buildWinners({ disqualified: [], program, board: buildScoreboard({ findingsDoc: normalizeFindings({ findings: [] }), program, updatedAt: '2027-02-20T00:00:00Z', final: true }), wallets, prog, cfg, awardedBlock: 5 }), /nobody scored/));
check('builder refusals: a missing wallet, an excluded wallet (burn), two winners with one wallet, a maintainer in the top 3', throws(() => buildWinners({ disqualified: [], program, board: board2, wallets: { '@bob': addr(0xb0b) }, prog, cfg, awardedBlock: 1 }), /no wallet for @carol/)
  && throws(() => buildWinners({ disqualified: [], program, board: board2, wallets: { ...wallets, '@bob': '0x000000000000000000000000000000000000dEaD' }, prog, cfg, awardedBlock: 1 }), /excluded/)
  && throws(() => buildWinners({ disqualified: [], program, board: board2, wallets: { ...wallets, carol: addr(0xb0b) }, prog, cfg, awardedBlock: 1 }), /two winners/)
  && throws(() => buildWinners({ disqualified: [], program, board: board2, wallets, prog, cfg: { ...cfg, maintainers: ['@bob'] }, awardedBlock: 1 }), /maintainer/));

/* ---------- what pay.mjs checks ---------- */
const rewardsCfg = loadRewardsConfig();
const editedWin = (fn) => { const d = structuredClone(win); fn(d); return { ...d, manifest: manifestOf(d) }; };
check('checkRound: the built manifest passes against the signed program and the signed final scoreboard', checkRound(win, { prog, cfg }).length === 0, checkRound(win, { prog, cfg }).join('; '));
check('checkRound refuses: a fourth recipient, a swapped rank, a bigger prize, another handle, a dropped winner', checkRound(editedWin((d) => { d.recipients.push({ address: '0x000000000000000000000000000000000000000E', amount: '1', handle: '@erin', rank: 4, points: 5 }); d.total = (BigInt(d.total) + 1n).toString(); }), { prog, cfg }).some((e) => /exactly the top 3/.test(e))
  && checkRound(editedWin((d) => { [d.recipients[0].address, d.recipients[1].address] = [d.recipients[1].address, d.recipients[0].address]; [d.recipients[0].handle, d.recipients[1].handle] = [d.recipients[1].handle, d.recipients[0].handle]; }), { prog, cfg }).some((e) => /the scoreboard says/.test(e))
  && checkRound(editedWin((d) => { d.recipients[2].amount = (1600000n * T).toString(); d.total = (5800000n * T).toString(); }), { prog, cfg }).some((e) => /is not the third prize/.test(e))
  && checkRound(editedWin((d) => { d.recipients[2].handle = '@dave'; }), { prog, cfg }).some((e) => /the scoreboard says @alice/.test(e))
  && checkRound(editedWin((d) => { const r = d.recipients.pop(); d.total = (BigInt(d.total) - BigInt(r.amount)).toString(); }), { prog, cfg }).some((e) => /exactly the top 3/.test(e)));
check('checkRound refuses a manifest when the committed scoreboard is not final, is unsigned, or was signed by another key', (() => {
  const f = boardFileOf(roundsDir, 'round-1'); const out = [];
  put(f, board1); out.push(checkRound(win, { prog, cfg }).some((e) => /not final|not the signed final/.test(e)));
  put(f, board2, crypto.generateKeyPairSync('ed25519').privateKey); out.push(checkRound(win, { prog, cfg }).some((e) => /another public key/.test(e)));
  fs.rmSync(sigFileOf(f)); out.push(checkRound(win, { prog, cfg }).some((e) => /no signature file/.test(e)));
  put(f, board2); return out.every(Boolean);
})());
const wf = winnersFileOf(roundsDir, 'round-1');
const pay = (opts = {}) => staticChecks(win, rewardsCfg, { roundContext: { prog, cfg, sig: signDoc(win, owner.privateKey) }, ...opts });
check('pay.mjs: dry run and --send pass with the signed manifest and the pinned key', pay().length === 0 && pay({ send: true, expectManifest: win.manifest }).length === 0, pay().join('; '));
check('pay.mjs refuses: no .sig, a .sig from another key, no pinned key, the real repo (refuses a manifest its pinned key did not sign)', staticChecks(win, rewardsCfg, { roundContext: { prog, cfg, sig: null } }).some((e) => /owner signature: no signature file/.test(e))
  && staticChecks(win, rewardsCfg, { roundContext: { prog, cfg, sig: signDoc(win, crypto.generateKeyPairSync('ed25519').privateKey) } }).some((e) => /owner signature/.test(e))
  && staticChecks(win, rewardsCfg, { roundContext: { prog, cfg: { ...cfg, ownerPublicKey: null }, sig: null } }).some((e) => /not pinned/.test(e)) && staticChecks(win, rewardsCfg, { roundContext: loadRoundContext() }).length > 0);

/* ---------- verify, status transitions, publication ---------- */
check('verify: program, scoreboard and (once signed) the manifest each pass; an edited scoreboard or one signed by another key fails', verifyRoundFile(programFileOf(roundsDir, 'round-1'), { prog, cfg }).ok && verifyRoundFile(boardFileOf(roundsDir, 'round-1'), { prog, cfg }).ok && (() => { put(wf, win); const ok = verifyRoundFile(wf, { prog, cfg }).ok; fs.rmSync(wf); fs.rmSync(sigFileOf(wf)); return ok; })()
  && (() => { const f = boardFileOf(roundsDir, 'round-1'); const bad = editedBoard((d) => { d.rows[0].title = 'x'; }); put(f, bad); const a = !verifyRoundFile(f, { prog, cfg }).ok; put(f, board2, crypto.generateKeyPairSync('ed25519').privateKey); const b = !verifyRoundFile(f, { prog, cfg }).ok; put(f, board2); return a && b; })()
  && !verifyRoundFile(programFileOf(roundsDir, 'round-1'), { prog, cfg: { ...cfg, ownerPublicKey: null } }).ok);
const at = (iso) => Date.parse(iso);
check('status: Coming soon (no signed program, or one without dates) → Upcoming · dates → Open · dates → Closed · triage → Winners (signed top-3 manifest)', roundStatus({ now: at('2027-02-05T00:00:00Z') }).label === 'Coming soon · dates announced at launch'
  && roundStatus({ program: undated, now: at('2027-02-05T00:00:00Z') }).label === 'Coming soon · dates announced at launch' && roundStatus({ program: undated, winners: win, now: at('2027-02-05T00:00:00Z') }).key === 'soon'
  && roundStatus({ program, now: at('2027-01-20T00:00:00Z') }).label === 'Upcoming · 2027-02-01 – 2027-02-15'
  && roundStatus({ program, now: at('2027-02-01T00:00:00Z') }).label === 'Open · 2027-02-01 – 2027-02-15' && roundStatus({ program, now: at('2027-02-14T23:59:59Z') }).key === 'open' && roundStatus({ program, now: at('2027-02-15T00:00:00Z') }).label === 'Closed · triage' && roundStatus({ program, winners: win, now: at('2027-02-16T00:00:00Z') }).label === 'Winners');
const site1 = buildSiteRound('round-1', { prog, cfg });
check('publish before the winners are signed: the signed program and scoreboard, no winners', site1.program.manifest === program.manifest && site1.scoreboard.manifest === board2.manifest && site1.winners === null && site1.ownerPublicKey === pub);
put(wf, win);
const site2 = buildSiteRound('round-1', { prog, cfg, journals: () => [{ address: win.recipients[0].address, amount: win.recipients[0].amount, txHash: '0x' + 'ab'.repeat(32) }] });
check('publish with the signed manifest: three winners with rank, handle, points, prize and wallet; payments from the journal', site2.winners.winners.length === 3 && site2.winners.winners[0].handle === '@bob' && site2.winners.winners[0].prize === '2600000' && site2.winners.manifest === win.manifest && site2.winners.paid.length === 1);
check('publication is deterministic (no clock) and holds nothing private', stableJson(buildSiteRound('round-1', { prog, cfg })) === stableJson(buildSiteRound('round-1', { prog, cfg })) && !/ref-|private-ref|reportedAt|"findings"|email|telegram/i.test(JSON.stringify(site2)));
check('publish refuses when any committed file is unsigned, edited, or signed by another key: nothing is published', (() => {
  const f = boardFileOf(roundsDir, 'round-1'); const out = [];
  fs.rmSync(sigFileOf(f)); out.push(throws(() => buildSiteRound('round-1', { prog, cfg }), /no signature file/));
  put(f, editedBoard((d) => { d.rows[0].points = 121; }), owner.privateKey); out.push(throws(() => buildSiteRound('round-1', { prog, cfg }), /nothing published|do not fit|more points/));
  put(f, board2); fs.writeFileSync(wf, stableJson(editedWin((d) => { d.recipients[0].handle = '@eve'; }))); out.push(throws(() => buildSiteRound('round-1', { prog, cfg }), /signature is for manifest/));
  put(wf, win); return out.every(Boolean) && buildSiteRound('round-1', { prog, cfg }).winners !== null;
})());

/* ---------- red team V regressions ---------- */
// V-L9: one issue = same advisory, or linked by sameAs / duplicateOf; the valid report is the earliest; duplicateOf points earlier
check('V-L9: a later report cannot be the valid one while an earlier report of the same issue exists (same advisory, or linked by sameAs)', throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { advisory: 'GHSA-2222-3333-4444', reportedAt: '2027-02-05T00:00:00Z' }), F('b', '@b', 'high', { advisory: 'GHSA-2222-3333-4444', status: 'duplicate', reportedAt: '2027-02-04T00:00:00Z' })] }), /earliest report is the valid one/)
  && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { advisory: 'GHSA-2222-3333-4444' }), F('b', '@b', 'high', { advisory: 'GHSA-3333-4444-5555', sameAs: 'a' })] }), /already valid for the same issue/)
  && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { reportedAt: '2027-02-05T00:00:00Z' }), F('b', '@b', 'high', { status: 'duplicate', duplicateOf: 'a', reportedAt: '2027-02-04T00:00:00Z' })] }), /reported later|earliest report/)
  && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high', { duplicateOf: 'a' })] }), /does not exist/) && throws(() => normalizeFindings({ findings: [F('a', '@a', 'high'), F('b', '@b', 'high', { duplicateOf: 'a' })] }), /status is valid/)
  && normalizeFindings({ findings: [F('a', '@a', 'high', { advisory: 'GHSA-2222-3333-4444' }), F('b', '@b', 'high', { advisory: 'GHSA-3333-4444-5555', sameAs: 'a', status: 'duplicate', reportedAt: '2027-02-04T00:00:00Z' })] }).findings[1].sameAs === 'a');

// V-M5: a disqualification after the final: a superseding final, chained, with a reason, only before a winners manifest
const fdDq = normalizeFindings({ ...raw2, disqualified: [...raw2.disqualified, '@bob'] }, { maintainers: cfg.maintainers });
const board3 = buildScoreboard({ findingsDoc: fdDq, program, updatedAt: '2027-02-21T00:00:00Z', final: true, prev: board2, supersede: 'disqualified @bob: two accounts of one person' });
check('V-M5: a superseding final drops the disqualified hunter, ranks shift up, and it is chained with a public reason', board3.final && board3.seq === 3 && board3.prevManifest === board2.manifest && board3.reason.startsWith('disqualified') && board3.rows[0].handle === '@carol' && board3.rows[0].rank === 1 && board3.rows[2].handle === '@dave' && checkScoreboard(board3, program).length === 0
  && throws(() => buildScoreboard({ findingsDoc: fdDq, program, updatedAt: '2027-02-21T00:00:00Z', final: true, prev: board2 }), /not updated any more/) && throws(() => buildScoreboard({ findingsDoc: fdDq, program, updatedAt: '2027-02-21T00:00:00Z', final: false, prev: board2, supersede: 'x' }), /final too/)
  && throws(() => buildScoreboard({ findingsDoc: fdDq, program, updatedAt: '2027-02-21T00:00:00Z', final: true, prev: board2, supersede: ' ' }), /public reason/) && throws(() => buildScoreboard({ findingsDoc: fd2, program, updatedAt: '2027-02-21T00:00:00Z', final: true, prev: board1, supersede: 'x' }), /FINAL scoreboard only/)
  && checkScoreboard(editedBoardOf(buildScoreboard({ findingsDoc: fd2, program, updatedAt: '2027-02-20T00:00:00Z', final: true }), (d) => { d.reason = 'sneaky'; }), program).some((e) => /reason/.test(e)) && checkScoreboard(editedBoardOf(board1, (d) => { d.reason = 'x'; }), program).some((e) => /reason/.test(e)));
check('V-M5: the disqualification review covers the exact triage state (a later disqualification changes the digest)', findingsDigest(fd2) === findingsDigest(normalizeFindings(structuredClone(raw2), { maintainers: cfg.maintainers })) && findingsDigest(fdDq) !== findingsDigest(fd2));

// V-M8 / V-L10: wallets only from the winner's own advisory thread, confirmed there; case duplicates refused
const intake = { '@bob': { address: addr(0xb0b), thread: 'ref-b1', confirmed: true }, '@carol': { address: addr(0xca501), thread: 'ref-c1', confirmed: true } };
check('V-M8: the wallet intake takes only a wallet given and confirmed in the hunter\'s own private advisory thread', walletsFromIntake(intake, fd)['@bob'] === addr(0xb0b)
  && throws(() => walletsFromIntake({ '@bob': { address: addr(1), thread: 'ref-c1', confirmed: true } }, fd), /not the private advisory of one of @bob/) && throws(() => walletsFromIntake({ '@bob': { address: addr(1), thread: 'ref-b1' } }, fd), /not confirmed/)
  && throws(() => walletsFromIntake({ '@bob': addr(1) }, fd), /given and confirmed/) && throws(() => walletsFromIntake({ ...intake, '@Bob': { address: addr(1), thread: 'ref-b1', confirmed: true } }, fd), /twice/));
check('V-L10: the manifest builder refuses a wallets file with @Alice and @alice', throws(() => buildWinners({ disqualified: [], program, board: board2, wallets: { ...wallets, '@Alice': addr(0xa11ce) }, prog, cfg, awardedBlock: 1 }), /twice/));
const reissued = buildWinners({ disqualified: [], program, board: board2, wallets: { ...wallets, '@bob': addr(0xb0b2) }, prog, cfg, awardedBlock: 130000001, voids: { manifest: win.manifest, reason: 'wallet corrected in the advisory thread' } });
check('V-M8: void-and-reissue: the new manifest names the voided one and a reason and passes the pay checks; a reissue without a reason is refused', reissued.meta.voids === win.manifest && checkRound(reissued, { prog, cfg }).length === 0 && throws(() => buildWinners({ disqualified: [], program, board: board2, wallets, prog, cfg, awardedBlock: 1, voids: { manifest: win.manifest, reason: '' } }), /reason/), checkRound(reissued, { prog, cfg }).join('; '));

// V-L8: no signing a program whose window has started; V-L11: zero scorers close as "no valid findings"; V-L6: sign shows what it signs
check('V-L8: a dated program whose start is not in the future cannot be signed; an undated one can', /not in the future/.test(programSignProblem(program, Date.parse('2027-02-01T00:00:00Z'))) && programSignProblem(program, Date.parse('2027-01-01T00:00:00Z')) === null && programSignProblem(undated, Date.parse('2030-01-01T00:00:00Z')) === null);
check('V-L11: a final scoreboard with nobody scored reads "Closed · no valid findings"', roundStatus({ program, scoreboard: buildScoreboard({ findingsDoc: normalizeFindings({ findings: [] }), program, updatedAt: '2027-02-20T00:00:00Z', final: true }), now: at('2027-02-21T00:00:00Z') }).label === 'Closed · no valid findings');
check('V-L6: the signing preview lists the prizes and window, every row, and every recipient with amount', describeDoc(program).join('\n').includes('1st 2,600,000') && describeDoc(program).join('\n').includes('2027-02-01T00:00:00Z') && describeDoc(board2).filter((l) => /^ {2}#/.test(l)).length === board2.rows.length && describeDoc(win).filter((l) => / -> 0x/.test(l)).length === 3);
check('V-M7: the published site file carries the owner signatures of the program, the scoreboard and the winners manifest (and the full manifest) for in-browser verification', (() => { const st = buildSiteRound('round-1', { prog, cfg }); return st.sigs.program.manifest === program.manifest && st.sigs.scoreboard.manifest === st.scoreboard.manifest && st.sigs.winners.manifest === win.manifest && st.winners.doc.manifest === win.manifest && verifyRoundSignature(st.program, { ...st.sigs.program }, pub).ok; })());

check('V-L7: pay.mjs refuses an --owner-pubkey that is not the pinned key (a payout is never checked against a key of the caller choice)', (() => { const other = crypto.generateKeyPairSync('ed25519'); const sg = signDoc(win, other.privateKey); return staticChecks(win, rewardsCfg, { roundContext: { prog, cfg, sig: sg }, ownerPubkey: publicKeyB64(other.publicKey) }).some((e) => /must equal the owner key pinned/.test(e)) && staticChecks(win, rewardsCfg, { roundContext: { prog, cfg, sig: signDoc(win, owner.privateKey) }, ownerPubkey: pub }).length === 0; })());

check('V-M5: no winners manifest without the current disqualified list, and none that pays a hunter disqualified after the final', throws(() => buildWinners({ program, board: board2, wallets, prog, cfg, awardedBlock: 1 }), /disqualified handles/) && throws(() => buildWinners({ disqualified: ['@Alice'], program, board: board2, wallets, prog, cfg, awardedBlock: 1 }), /@alice \(rank 3\) is disqualified/));

/* ---------- the owner key file format ---------- */
{
  const keyFile = path.join(tmp, 'owner-key.json');
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const k = crypto.scryptSync('correct horse battery', salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([cipher.update(owner.privateKey.export({ format: 'der', type: 'pkcs8' })), cipher.final()]);
  fs.writeFileSync(keyFile, JSON.stringify({ v: 1, alg: 'ed25519', publicKey: pub, kdf: { name: 'scrypt', N: 2 ** 15, r: 8, p: 1, salt: salt.toString('base64') }, cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ct.toString('base64') } }));
  const sig = signDoc(board2, unlockOwnerKeyFile(keyFile, 'correct horse battery'));
  check('the owner key file (leeway-mcp owner-key init format) unlocks with the passphrase, signs a scoreboard, and refuses a wrong passphrase', verifyRoundSignature(board2, sig, pub).ok && throws(() => unlockOwnerKeyFile(keyFile, 'nope nope nope'), /wrong passphrase/) && throws(() => signDoc({ ...board2, manifest: 'a'.repeat(64) }, owner.privateKey), /rebuild/));
}

/* ---------- launch rehearsal findings (docs/ops/ROUND1-LAUNCH.md) ---------- */
{
  const { ownerKeyFileProblem } = await import('../round.mjs');
  check('rehearsal: what sign shows reads in whole $LEEWAY with separators (prizes and recipients), not only in wei', (() => { const p = describeDoc(program).join('\n'); const w = describeDoc(win).join('\n'); return /1st 2,600,000 · 2nd 1,600,000 · 3rd 1,050,000 \$LEEWAY/.test(p) && /-> 0x[0-9a-fA-F]{40} 2,600,000 \$LEEWAY/.test(w) && /total 5,250,000 \$LEEWAY/.test(w); })(), describeDoc(win).join(' | '));
  check('rehearsal: a finding dated after the scoreboard (a typo in --reported-at) is refused, it would score before it exists', throws(() => buildScoreboard({ findingsDoc: fd, program, updatedAt: '2027-02-03T00:00:00Z' }), /after this scoreboard/));
  check('rehearsal: openReports lists the reports still in triage (the board checks it before asking for the review)', openReports(fd, program).map((f) => f.id).join() === 'p1' && openReports(fd, { ...program, start: null, end: null }).length === 0);
  const keyFile = path.join(tmp, 'owner-key-pub.json');
  fs.writeFileSync(keyFile, JSON.stringify({ v: 1, alg: 'ed25519', publicKey: pub }));
  check('rehearsal: sign checks the owner key file before any prompt (missing, not a key file, another key than the pinned one)', throws(() => ownerKeyFileProblem(path.join(tmp, 'nope.json'), pub), /no owner key file at/)
    && throws(() => ownerKeyFileProblem(path.join(tmp, 'config.json'), pub), /not an owner key file/)
    && throws(() => ownerKeyFileProblem(keyFile, publicKeyB64(crypto.generateKeyPairSync('ed25519').publicKey)), /pins .*use the matching key file/)
    && (() => { try { ownerKeyFileProblem(keyFile, pub); return true; } catch { return false; } })());
  const { launchProblem } = await import('../launch.mjs');
  const dated = { ...draft(), start: '2027-02-01T00:00:00Z', end: '2027-02-15T00:00:00Z', signable: true, announced: true };
  const before = Date.parse('2027-01-20T00:00:00Z');
  check('launch.mjs stops before any prompt, in one sentence: no key file, key not pinned (prints the public key to send), another key, no dates, a start in the past', /no owner key file/.test(launchProblem({ cfg, contest: dated, keyFile: path.join(tmp, 'nope.json'), now: before }))
    && (() => { const m = launchProblem({ cfg: { ...cfg, ownerPublicKey: null }, contest: dated, keyFile, now: before }); return /not pinned/.test(m) && m.includes(pub); })()
    && /use the matching key file/.test(launchProblem({ cfg: { ...cfg, ownerPublicKey: publicKeyB64(crypto.generateKeyPairSync('ed25519').publicKey) }, contest: dated, keyFile, now: before }))
    && /no dates yet/.test(launchProblem({ cfg, contest: { ...dated, start: null, end: null, announced: false }, keyFile, now: before }))
    && /not in the future/.test(launchProblem({ cfg, contest: dated, keyFile, now: Date.parse('2027-02-02T00:00:00Z') }))
    && launchProblem({ cfg, contest: dated, keyFile, now: before }) === null);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} round check(s) failed` : '\nall Break Leeway round checks passed');
process.exit(failed ? 1 : 0);
