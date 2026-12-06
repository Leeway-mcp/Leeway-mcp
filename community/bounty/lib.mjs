// Break Leeway Round 1 as a ranked contest (docs/BREAK_LEEWAY.md, docs/design/break-leeway-round.md).
// Three kinds of committed, owner-signed files live in rounds/:
//   round-N-program.json      the announced contest: window, points per severity, quality bonus, the three prizes
//   round-N-scoreboard.json   the public standings, redacted: rank, handle, points, counts; never titles or details
//   round-N.json              the payout manifest: exactly the top 3 of the final scoreboard, in the shared payout schema
// Findings and wallets stay in the gitignored data/. Every signed file is verified against the owner public key pinned in
// config.json; without a pinned key everything refuses. Pure where it can be: BigInt amounts, integer points, no clocks
// except where a parameter says so.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { GENESIS, canonical, fmtUnits, isAddr, isoToSec, lc, manifestOf, stableJson, toUnits, validatePayout, withManifest, writeFileAtomic } from '../rewards/lib.mjs';
import { REPORT_REF, TIERS, loadProgram, securityExcluded } from '../bounties/security.mjs';

export const BHERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BCONFIG = path.join(BHERE, 'config.json');
export const KIND = 'security-round';
export const KIND_PROGRAM = 'security-round-program';
export const KIND_BOARD = 'security-round-scoreboard';
export const ROUND_ID = /^round-[1-9]\d{0,3}$/;
export const HANDLE = /^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const GHSA = /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/;
export const FINDING_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const SEVERITIES = Object.freeze([...TIERS, 'info']);
export const STATUSES = Object.freeze(['pending', 'valid', 'duplicate', 'out_of_scope', 'invalid']);
export const PRIZE_RANKS = Object.freeze(['first', 'second', 'third']);
export const NOT_PINNED = 'owner public key not pinned: set ownerPublicKey in community/bounty/config.json (base64 SPKI, as `leeway-mcp owner-key show` prints it)';
const SIG_ALG = 'ed25519';
const stripMeta = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith('_')));
export const normHandle = (h) => `@${String(h ?? '').trim().replace(/^@/, '')}`;
const isInt = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const tokenStr = (v) => typeof v === 'string' && /^[1-9]\d{0,29}$/.test(v);
/** A prize in the owner draft: a whole number of tokens, as a string or a safe integer. Returns the string, or null. */
const prizeStr = (v) => (tokenStr(v) ? v : Number.isSafeInteger(v) && v > 0 ? String(v) : null);
/** YYYY-MM-DD of an ISO UTC time. */
export const day = (iso) => String(iso).slice(0, 10);
/** Whole tokens with thousands separators ("2,600,000"): what the owner reads before signing. */
export const commas = (v) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/** True when a signed program has its window (the owner may sign the prizes first and the dates later). */
export const hasWindow = (p) => typeof p?.start === 'string' && typeof p?.end === 'string';

/* ---------- owner key ---------- */

export const publicKeyB64 = (key) => (key.type === 'public' ? key : crypto.createPublicKey(key)).export({ format: 'der', type: 'spki' }).toString('base64');
export const parsePublic = (b64) => {
  const s = String(b64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try { const k = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' ? k : null; } catch { return null; }
};
/** The bytes the owner signs: canonical JSON of { kind, id, manifest } (same canonical scheme as server/src/owner.js). */
export const signedPayload = (doc) => canonical({ kind: doc.kind, id: doc.id, manifest: doc.manifest });
/** Signs a program, scoreboard or manifest with an Ed25519 private key (KeyObject). Returns the sidecar document. */
export function signDoc(doc, privateKey, { now = Date.now } = {}) {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the owner key must be an Ed25519 key');
  if (manifestOf(doc) !== doc.manifest) throw new Error('the manifest does not match the file content: rebuild it before signing');
  return { alg: SIG_ALG, publicKey: publicKeyB64(privateKey), manifest: doc.manifest, signedAt: new Date(now()).toISOString(), sig: crypto.sign(null, Buffer.from(signedPayload(doc)), privateKey).toString('base64') };
}
export const signRound = signDoc;
/** { ok, why }: a valid owner signature of `doc` by `pubB64` (base64 SPKI). */
export function verifyRoundSignature(doc, sig, pubB64) {
  const pub = parsePublic(pubB64);
  if (!pub) return { ok: false, why: pubB64 ? 'the owner public key is not a valid Ed25519 key (base64 SPKI)' : NOT_PINNED };
  if (!sig || sig.alg !== SIG_ALG || typeof sig.sig !== 'string') return { ok: false, why: 'no signature file, or not an ed25519 signature' };
  if (sig.manifest !== doc.manifest) return { ok: false, why: `the signature is for manifest ${String(sig.manifest).slice(0, 12)}…, the file has ${String(doc.manifest).slice(0, 12)}…` };
  if (String(sig.publicKey).trim() !== publicKeyB64(pub)) return { ok: false, why: 'the signature names another public key than the one pinned' };
  try {
    if (!crypto.verify(null, Buffer.from(signedPayload(doc)), pub, Buffer.from(sig.sig, 'base64'))) return { ok: false, why: 'the signature does not verify' };
  } catch { return { ok: false, why: 'the signature is malformed' }; }
  return { ok: true, why: '' };
}
export const sigFileOf = (file) => `${file}.sig`;
export const readSig = (file) => { try { return JSON.parse(fs.readFileSync(sigFileOf(file), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
/** Unlocks a key file in the owner key format of server/src/owner.js (`leeway-mcp owner-key init`). */
export function unlockOwnerKeyFile(file, passphrase) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (d.alg !== 'ed25519' || d.kdf?.name !== 'scrypt' || d.cipher?.name !== 'aes-256-gcm') throw new Error('not an owner key file (leeway-mcp owner-key init)');
  const k = crypto.scryptSync(String(passphrase).normalize('NFKC'), Buffer.from(d.kdf.salt, 'base64'), 32, { N: d.kdf.N, r: d.kdf.r, p: d.kdf.p, maxmem: 64 * 1024 * 1024 });
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(d.cipher.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(d.cipher.tag, 'base64'));
    const der = Buffer.concat([decipher.update(Buffer.from(d.cipher.data, 'base64')), decipher.final()]);
    const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    if (publicKeyB64(key) !== String(d.publicKey).trim()) throw new Error('the key file is inconsistent');
    return key;
  } catch (e) { throw new Error(/inconsistent/.test(e.message) ? e.message : 'wrong passphrase'); }
}

/* ---------- config and the contest draft ---------- */

export function loadRoundConfig(file = DEFAULT_BCONFIG) {
  const r = stripMeta(JSON.parse(fs.readFileSync(file, 'utf8')));
  const base = path.dirname(path.resolve(file));
  const maintainers = (r.maintainers || []).map((h) => lc(normHandle(h)));
  for (const h of maintainers) if (!HANDLE.test(h)) throw new Error(`config: maintainer "${h}" is not a GitHub handle`);
  let ownerPublicKey = null;
  if (r.ownerPublicKey !== null && r.ownerPublicKey !== undefined) {
    const k = parsePublic(r.ownerPublicKey);
    if (!k) throw new Error('config: ownerPublicKey must be null or a base64 SPKI Ed25519 public key');
    ownerPublicKey = publicKeyB64(k);
  }
  return {
    program: String(r.program || 'break-leeway'), roundsDir: path.resolve(base, r.roundsDir || 'rounds'), dataDir: path.resolve(base, r.dataDir || 'data'), ownerPublicKey,
    contestFile: path.resolve(base, r.contestFile || 'program.json'), programFile: path.resolve(base, r.programFile || '../bounties/program.json'),
    rewardsConfig: path.resolve(base, r.rewardsConfig || '../rewards/config.json'), maintainers, scope: Array.isArray(r.scope) ? r.scope.map(String) : [],
    disclosureDays: Number(r.disclosureDays ?? 90), sla: r.sla || {}, file: path.resolve(file),
  };
}

/** Validates the scoring part shared by the draft and the signed program. Returns a list of errors. */
function scoringErrors(c) {
  const errs = [];
  const p = c.points || {};
  if (Object.keys(p).sort().join() !== [...TIERS].sort().join() || !TIERS.every((t) => isInt(p[t], 1, 100000))) errs.push(`points must be positive integers for exactly ${TIERS.join(', ')}`);
  else if (!(p.critical >= p.high && p.high >= p.medium && p.medium >= p.low)) errs.push('points must not increase from critical to low');
  if (!isInt(c.qualityBonusPct, 0, 100)) errs.push('qualityBonusPct must be an integer from 0 to 100');
  return errs;
}

/**
 * The owner-editable draft (program.json). Dates may be null (not decided); prizes are whole tokens (numbers or strings) or
 * null. Throws on anything malformed. `signable`: the prizes are set, so the program can be signed (with or without dates);
 * `announced`: the dates are set as well.
 */
export function loadContest(file) {
  const c = stripMeta(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!ROUND_ID.test(String(c.round || ''))) throw new Error(`program.json: round must match ${ROUND_ID}`);
  const errs = scoringErrors(c);
  for (const k of ['start', 'end']) if (c[k] !== null) { try { isoToSec(c[k]); } catch (e) { errs.push(`${k}: ${e.message}`); } }
  if ((c.start === null) !== (c.end === null)) errs.push('start and end are set together or not at all');
  if (c.start !== null && c.end !== null && !errs.length && isoToSec(c.end) <= isoToSec(c.start)) errs.push('end must be after start');
  const pr = stripMeta(c.prizes);
  const set = PRIZE_RANKS.filter((k) => pr[k] !== null && pr[k] !== undefined);
  if (Object.keys(pr).sort().join() !== [...PRIZE_RANKS].sort().join()) errs.push('prizes must have exactly first, second, third');
  else if (set.length && set.length !== 3) errs.push('prizes are set for all three ranks or for none');
  else if (set.length && !PRIZE_RANKS.every((k) => prizeStr(pr[k]))) errs.push('each prize is a positive whole number of tokens');
  else if (set.length && !(BigInt(prizeStr(pr.first)) >= BigInt(prizeStr(pr.second)) && BigInt(prizeStr(pr.second)) >= BigInt(prizeStr(pr.third)))) errs.push('prizes must not increase from first to third');
  if (errs.length) throw new Error(`program.json: ${errs.join('; ')}`);
  return {
    round: c.round, start: c.start, end: c.end, points: { ...c.points }, qualityBonusPct: c.qualityBonusPct,
    prizes: set.length ? { first: prizeStr(pr.first), second: prizeStr(pr.second), third: prizeStr(pr.third) } : { first: null, second: null, third: null },
    eligibility: { minAccountAgeDays: isInt(c.eligibility?.minAccountAgeDays, 0, 3650) ? c.eligibility.minAccountAgeDays : 30 }, scope: Array.isArray(c.scope) ? c.scope.map(String) : [],
    signable: set.length === 3, announced: c.start !== null && set.length === 3,
  };
}

/**
 * The contest as the owner signs it: the three prizes are required, the window may still be null (then the page shows the
 * prizes and "dates announced at launch"; nothing scores until a program with dates is signed). `prog` is
 * bounties/program.json (token constants).
 */
export function buildProgram({ contest, cfg, prog }) {
  if (!contest.signable) throw new Error('program.json has no prizes yet: the owner sets prizes.first/second/third (and start, end once decided) before the program can be signed');
  const scope = contest.scope.length ? contest.scope : cfg.scope;
  if (!scope.length) throw new Error('program.json: scope is empty');
  return withManifest({
    kind: KIND_PROGRAM, id: contest.round, program: cfg.program, start: contest.start, end: contest.end, points: contest.points, qualityBonusPct: contest.qualityBonusPct,
    prizes: contest.prizes, eligibility: contest.eligibility, scope, token: prog.currencies.LEEWAY.token, chainId: prog.chainId, decimals: prog.currencies.LEEWAY.decimals, disclosureDays: cfg.disclosureDays,
  });
}
export function checkProgram(doc) {
  if (doc?.kind !== KIND_PROGRAM) return [`kind must be "${KIND_PROGRAM}"`];
  const errs = [];
  if (!ROUND_ID.test(String(doc.id || ''))) errs.push('bad round id');
  errs.push(...scoringErrors(doc));
  if (doc.start === null && doc.end === null) { /* the dates come later, in a program that replaces this one */ }
  else { try { if (isoToSec(doc.end) <= isoToSec(doc.start)) errs.push('end is not after start'); } catch (e) { errs.push(`window: ${e.message}`); } }
  if (!PRIZE_RANKS.every((k) => tokenStr(doc.prizes?.[k])) || Object.keys(doc.prizes || {}).length !== 3) errs.push('prizes must be whole-token strings for first, second, third');
  else if (!(BigInt(doc.prizes.first) >= BigInt(doc.prizes.second) && BigInt(doc.prizes.second) >= BigInt(doc.prizes.third))) errs.push('prizes must not increase from first to third');
  if (!Array.isArray(doc.scope) || !doc.scope.length || doc.scope.some((s) => typeof s !== 'string' || !s)) errs.push('scope must list the components in scope');
  if (!isAddr(doc.token) || !isInt(doc.chainId, 1, 2 ** 31) || !isInt(doc.decimals, 0, 36)) errs.push('token, chainId or decimals missing');
  if (manifestOf(doc) !== doc.manifest) errs.push('manifest does not match content');
  return errs;
}

/**
 * A signed program is never replaced, with one exception: a program signed without dates may be replaced once by one that
 * adds the window and keeps everything else (prizes, points, bonus, scope, token). Returns the reason it may not, or null.
 */
export function programReplaceProblem(cur, next) {
  if (cur.manifest === next.manifest) return null;
  if (hasWindow(cur)) return 'the committed program already has its dates: a signed program with dates is never replaced';
  if (!hasWindow(next)) return 'the new program has no dates either: nothing to replace';
  const keep = (d) => canonical({ ...d, start: null, end: null, manifest: null });
  if (keep(cur) !== keep(next)) return 'the new program changes more than the dates (prizes, points, bonus, scope and token stay as signed)';
  return null;
}

/** Refuses to sign a dated program whose window has already started (or is not in whole seconds). */
export function programSignProblem(doc, now = Date.now()) {
  if (!hasWindow(doc)) return null;
  if (isoToSec(doc.start) * 1000 <= now) return `the window starts ${doc.start}, which is not in the future: a program is signed before its window`;
  return null;
}

/* ---------- file names and signed reads ---------- */

export const programFileOf = (dir, id) => path.join(dir, `${id}-program.json`);
export const boardFileOf = (dir, id) => path.join(dir, `${id}-scoreboard.json`);
export const winnersFileOf = (dir, id) => path.join(dir, `${id}.json`);
const CHECKS = { [KIND_PROGRAM]: (d) => checkProgram(d), [KIND_BOARD]: (d, x) => checkScoreboard(d, x.program), [KIND]: (d, x) => checkRound(d, x) };

/**
 * Reads a committed file that must be signed by the pinned owner key. Returns the document, or null when the file does not
 * exist. Throws (with the reason) when it exists but is of another kind or round, has a broken manifest, or has no valid
 * signature for `ownerPubkey`.
 */
export function readSigned(file, { kind, id, ownerPubkey }) {
  if (!fs.existsSync(file)) return null;
  if (!ownerPubkey) throw new Error(NOT_PINNED);
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${path.basename(file)} is not JSON (${e.message})`); }
  if (doc?.kind !== kind || doc?.id !== id) throw new Error(`${path.basename(file)} is not the ${kind} of ${id}`);
  if (typeof doc.manifest !== 'string' || manifestOf(doc) !== doc.manifest) throw new Error(`${path.basename(file)}: manifest does not match content`);
  const v = verifyRoundSignature(doc, readSig(file), ownerPubkey);
  if (!v.ok) throw new Error(`${path.basename(file)}: ${v.why}`);
  return doc;
}

/* ---------- findings (private, data/) and scoring ---------- */

/**
 * Validates the private findings file { findings: [...], disqualified: [handles] }. Throws with the first problem.
 * One issue = the findings that share an advisory id, plus any linked by `sameAs` (triage's manual "same issue" link
 * across advisory ids). In an issue, at most one finding is valid and it is the EARLIEST report of the issue (valid or
 * duplicate); `duplicateOf` points to an earlier (or same-time) report of the same issue.
 */
export function normalizeFindings(raw, { maintainers = [] } = {}) {
  const list = Array.isArray(raw?.findings) ? raw.findings : [];
  const ids = new Set();
  const findings = list.map((f) => {
    const who = `finding ${f?.id}`;
    if (!FINDING_ID.test(String(f?.id || ''))) throw new Error(`finding id "${f?.id}" must match ${FINDING_ID}`);
    if (ids.has(f.id)) throw new Error(`${who}: listed twice`);
    ids.add(f.id);
    if (!REPORT_REF.test(String(f.advisory || ''))) throw new Error(`${who}: advisory must be a GHSA id or a short private reference`);
    const handle = normHandle(f.handle);
    if (!HANDLE.test(handle)) throw new Error(`${who}: handle "${f.handle}" is not a GitHub handle (a public handle is required for the leaderboard)`);
    if (maintainers.includes(lc(handle))) throw new Error(`${who}: ${handle} is a maintainer and cannot take part`);
    if (!SEVERITIES.includes(f.severity)) throw new Error(`${who}: severity must be one of ${SEVERITIES.join(', ')}`);
    if (!STATUSES.includes(f.status)) throw new Error(`${who}: status must be one of ${STATUSES.join(', ')}`);
    isoToSec(f.reportedAt);
    const out = { id: f.id, advisory: String(f.advisory), handle, severity: f.severity, status: f.status, final: f.final === true, qualityBonus: f.qualityBonus === true, reportedAt: f.reportedAt, fixed: f.fixed === true, published: f.published === true, ...(f.duplicateOf && { duplicateOf: String(f.duplicateOf) }), ...(f.sameAs && { sameAs: String(f.sameAs) }) };
    if (out.published && !out.fixed) throw new Error(`${who}: published is set but the finding is not fixed`);
    return out;
  });
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const f of findings) {
    for (const k of ['duplicateOf', 'sameAs']) if (f[k] && (!byId.has(f[k]) || f[k] === f.id)) throw new Error(`finding ${f.id}: ${k} ${f[k]} does not exist`);
    if (f.duplicateOf && f.status !== 'duplicate') throw new Error(`finding ${f.id}: duplicateOf is set but the status is ${f.status}`);
  }
  // issues: union of advisory ids, sameAs and duplicateOf links
  const parent = new Map(findings.map((f) => [f.id, f.id]));
  const root = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
  const join = (a, b) => { const ra = root(a), rb = root(b); if (ra !== rb) parent.set(ra, rb); };
  const firstOfAdvisory = new Map();
  for (const f of findings) { const k = lc(f.advisory); if (firstOfAdvisory.has(k)) join(f.id, firstOfAdvisory.get(k)); else firstOfAdvisory.set(k, f.id); if (f.sameAs) join(f.id, f.sameAs); if (f.duplicateOf) join(f.id, f.duplicateOf); }
  const issues = new Map();
  for (const f of findings) { const r = root(f.id); issues.set(r, [...(issues.get(r) || []), f]); }
  for (const group of issues.values()) {
    const valid = group.filter((f) => f.status === 'valid');
    if (valid.length > 1) throw new Error(`finding ${valid[1].id}: ${valid[0].id} is already valid for the same issue; only the first report of an issue scores, mark the other one duplicate`);
    const reports = group.filter((f) => f.status === 'valid' || f.status === 'duplicate');
    if (valid.length) { const earlier = reports.find((f) => isoToSec(f.reportedAt) < isoToSec(valid[0].reportedAt)); if (earlier) throw new Error(`finding ${valid[0].id}: ${earlier.id} reported the same issue earlier; the earliest report is the valid one`); }
  }
  for (const f of findings) if (f.duplicateOf && isoToSec(byId.get(f.duplicateOf).reportedAt) > isoToSec(f.reportedAt)) throw new Error(`finding ${f.id}: duplicateOf ${f.duplicateOf} was reported later; a duplicate points to an earlier report`);
  const disqualified = (Array.isArray(raw?.disqualified) ? raw.disqualified : []).map((h) => lc(normHandle(h)));
  return { findings, disqualified };
}

/** Points of one finding under a signed program: only a valid report with a final severity, reported inside the window. */
export function pointsFor(f, program) {
  if (!hasWindow(program)) return 0;
  if (f.status !== 'valid' || !f.final || !TIERS.includes(f.severity)) return 0;
  const t = isoToSec(f.reportedAt);
  if (t < isoToSec(program.start) || t >= isoToSec(program.end)) return 0;
  const base = program.points[f.severity];
  return Math.floor((base * (100 + (f.qualityBonus ? program.qualityBonusPct : 0))) / 100);
}

/**
 * The standings: one row per hunter with points, sorted by points (high first), then by the earlier time of the hunter's
 * first scoring report, then by handle. Disqualified hunters are left out. Rows carry the private tie-break time `firstAt`.
 */
export function scoreFindings({ findings, disqualified = [] }, program) {
  const by = new Map();
  for (const f of findings) {
    const pts = pointsFor(f, program);
    if (!pts || disqualified.includes(lc(f.handle))) continue;
    const k = lc(f.handle);
    const r = by.get(k) || { handle: f.handle, points: 0, counts: Object.fromEntries(TIERS.map((t) => [t, 0])), fixed: 0, pending: 0, advisories: [], firstAt: Infinity };
    r.points += pts; r.counts[f.severity]++;
    if (f.fixed) { r.fixed++; if (f.published && GHSA.test(f.advisory)) r.advisories.push(f.advisory); } else r.pending++;
    r.firstAt = Math.min(r.firstAt, isoToSec(f.reportedAt));
    by.set(k, r);
  }
  const rows = [...by.values()].sort((a, b) => b.points - a.points || a.firstAt - b.firstAt || (lc(a.handle) < lc(b.handle) ? -1 : 1));
  rows.forEach((r, i) => {
    r.rank = i + 1; r.advisories.sort();
    // the tie-break time is public for tied rows only: the time of the hunter's first scoring report
    r.tiebreakAt = rows.some((o) => o !== r && o.points === r.points) ? new Date(r.firstAt * 1000).toISOString().replace('.000Z', 'Z') : null;
  });
  return rows;
}

/** A digest of the triage state (findings and disqualifications) that the disqualification review before --final covers. */
export const findingsDigest = (fd) => crypto.createHash('sha256').update(canonical({ findings: fd.findings, disqualified: [...fd.disqualified].sort() })).digest('hex');

const ROW_KEYS = ['advisories', 'counts', 'fixed', 'handle', 'pending', 'points', 'rank', 'tiebreakAt'];
const BOARD_KEYS = ['final', 'id', 'kind', 'manifest', 'prevManifest', 'programManifest', 'reason', 'rows', 'seq', 'updatedAt'];
const ISO_SEC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * The public scoreboard: redacted rows only (rank, handle, points, counts per severity, fixed / pending counts, and the
 * advisory ids of FIXED findings). `final` closes the round: allowed only at or after the end, with nothing left in triage.
 */
/** Reports from the window that triage has not finished (pending, or valid with a severity that is not final yet). */
export const openReports = (findingsDoc, program) => (hasWindow(program) ? findingsDoc.findings.filter((f) => { const t = isoToSec(f.reportedAt); return t >= isoToSec(program.start) && t < isoToSec(program.end) && (f.status === 'pending' || (f.status === 'valid' && !f.final)); }) : []);

export function buildScoreboard({ findingsDoc, program, updatedAt, final = false, prev = null, supersede = null }) {
  if (!hasWindow(program)) throw new Error('the signed program has no dates yet: sign a program with start and end before any scoreboard');
  const now = isoToSec(updatedAt);
  // a report dated after the scoreboard is a typo in --reported-at (a year or a month off): it would score before it exists
  const late = findingsDoc.findings.filter((f) => isoToSec(f.reportedAt) > now);
  if (late.length) throw new Error(`finding ${late[0].id} is reported at ${late[0].reportedAt}, after this scoreboard (${updatedAt}): fix its time with score add ${late[0].id} --update --reported-at <ISO UTC>`);
  if (final) {
    if (now < isoToSec(program.end)) throw new Error('the scoreboard can be final only after the round has ended');
    const open = openReports(findingsDoc, program);
    if (open.length) throw new Error(`the scoreboard cannot be final: ${open.length} report(s) from the window are still in triage (${open.map((f) => f.id).join(', ')})`);
  }
  // a final scoreboard is updated only by a superseding final (a disqualification found after the final, before any
  // winners manifest): chained to it, final again, with a public reason
  let reason = null;
  if (prev && prev.final) {
    if (supersede === null) throw new Error('the committed scoreboard is final: it is not updated any more (a disqualification before the winners manifest: --supersede --reason "...")');
    if (!final) throw new Error('a superseding scoreboard is final too');
    reason = String(supersede).trim();
    if (!reason || reason.length > 300 || /[<>]/.test(reason)) throw new Error('a superseding final needs a short public reason (up to 300 characters, no finding details)');
  } else if (supersede !== null) throw new Error('--supersede replaces a FINAL scoreboard only');
  const rows = scoreFindings(findingsDoc, program).map((r) => ({ rank: r.rank, handle: r.handle, points: r.points, counts: r.counts, fixed: r.fixed, pending: r.pending, advisories: r.advisories, tiebreakAt: r.tiebreakAt }));
  return withManifest({ kind: KIND_BOARD, id: program.id, seq: (prev?.seq ?? 0) + 1, updatedAt, final: final === true, reason, programManifest: program.manifest, rows, prevManifest: prev?.manifest ?? GENESIS });
}

/** Static checks of a scoreboard against its signed program: shape, redaction (no other fields), ranks, order, point bounds. */
export function checkScoreboard(doc, program) {
  if (doc?.kind !== KIND_BOARD) return [`kind must be "${KIND_BOARD}"`];
  const errs = [];
  if (Object.keys(doc).sort().join() !== BOARD_KEYS.join()) errs.push(`a scoreboard has exactly the fields ${BOARD_KEYS.join(', ')}`);
  if (!program) return [...errs, `the signed program of ${doc.id} is missing`];
  if (!hasWindow(program)) return [...errs, `the signed program of ${doc.id} has no dates: no scoreboard before the window is signed`];
  if (doc.id !== program.id || doc.programManifest !== program.manifest) errs.push('the scoreboard is not for the signed program of this round');
  if (!isInt(doc.seq, 1, 1e9) || typeof doc.final !== 'boolean' || !/^[0-9a-f]{64}$/.test(String(doc.prevManifest))) errs.push('seq, final or prevManifest malformed');
  if (doc.reason !== null && (!doc.final || doc.prevManifest === GENESIS || typeof doc.reason !== 'string' || !doc.reason.trim() || doc.reason.length > 300 || /[<>]/.test(doc.reason))) errs.push('reason is set only on a superseding final (final, chained, up to 300 characters)');
  try { const t = isoToSec(doc.updatedAt); if (doc.final && t < isoToSec(program.end)) errs.push('final before the round ended'); } catch (e) { errs.push(`updatedAt: ${e.message}`); }
  if (!Array.isArray(doc.rows)) return [...errs, 'rows must be an array'];
  const seen = new Set();
  doc.rows.forEach((r, i) => {
    const who = `row ${i + 1}`;
    if (!r || Object.keys(r).sort().join() !== ROW_KEYS.join()) { errs.push(`${who}: a row has exactly the fields ${ROW_KEYS.join(', ')} (nothing about the findings themselves)`); return; }
    if (r.rank !== i + 1) errs.push(`${who}: rank out of order`);
    if (typeof r.handle !== 'string' || !HANDLE.test(r.handle) || seen.has(lc(r.handle))) errs.push(`${who}: handle invalid or repeated`);
    seen.add(lc(r.handle));
    const c = r.counts || {};
    if (Object.keys(c).sort().join() !== [...TIERS].sort().join() || !TIERS.every((t) => isInt(c[t], 0, 100000))) { errs.push(`${who}: counts malformed`); return; }
    const n = TIERS.reduce((s, t) => s + c[t], 0);
    const min = TIERS.reduce((s, t) => s + c[t] * program.points[t], 0);
    const max = TIERS.reduce((s, t) => s + c[t] * Math.floor((program.points[t] * (100 + program.qualityBonusPct)) / 100), 0);
    if (!isInt(r.points, 1, 1e12) || r.points < min || r.points > max) errs.push(`${who}: ${r.points} points do not fit its counts (${min} to ${max})`);
    if (!isInt(r.fixed, 0, n) || !isInt(r.pending, 0, n) || r.fixed + r.pending !== n) errs.push(`${who}: fixed + pending must equal the number of scored reports`);
    if (!Array.isArray(r.advisories) || r.advisories.length > r.fixed || r.advisories.some((a) => typeof a !== 'string' || !GHSA.test(a))) errs.push(`${who}: advisories may list only GHSA ids of fixed findings`);
    if (i > 0 && doc.rows[i - 1].points < r.points) errs.push(`${who}: more points than the row above`);
    const tied = doc.rows.some((o, j) => j !== i && o.points === r.points);
    if (tied ? !(typeof r.tiebreakAt === 'string' && ISO_SEC.test(r.tiebreakAt)) : r.tiebreakAt !== null) errs.push(`${who}: tiebreakAt is the ISO time of a tied row only`);
    else if (tied && i > 0 && doc.rows[i - 1].points === r.points && doc.rows[i - 1].tiebreakAt > r.tiebreakAt) errs.push(`${who}: a tied row with an earlier tie-break time ranks higher`);
  });
  return errs;
}

/* ---------- the top-3 payout manifest ---------- */

const roundNumber = (id) => Number(String(id).slice('round-'.length));
export const prevRoundFile = (roundsDir, id) => (roundNumber(id) > 1 ? path.join(roundsDir, `round-${roundNumber(id) - 1}.json`) : null);
export function readPrevManifest(roundsDir, id) {
  const f = prevRoundFile(roundsDir, id);
  if (!f) return GENESIS;
  if (!fs.existsSync(f)) throw new Error(`previous round file ${f} not found: rounds are built in order`);
  const prev = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (manifestOf(prev) !== prev.manifest) throw new Error(`previous round ${f} has a broken manifest`);
  return prev.manifest;
}
/** The winners of a final scoreboard: its first three rows (fewer when fewer hunters scored). */
export const topThree = (board) => board.rows.slice(0, 3);

/**
 * The payout manifest of a round: exactly the top 3 of the FINAL signed scoreboard, each paid the prize of its rank from
 * the signed program, to the wallet the hunter gave privately (`wallets`: { "@handle": "0x…" }). Throws on any violation.
 */
export function buildWinners({ program, board, wallets, prog, cfg, awardedBlock, prevManifest, voids = null, disqualified }) {
  // the current disqualification list is a required input: a hunter disqualified after the final is never paid
  if (!Array.isArray(disqualified)) throw new Error('pass the current disqualified handles (the private findings file): a winners manifest is never built without them');
  const dq = board.rows.slice(0, 3).find((r) => disqualified.map((h) => lc(normHandle(h))).includes(lc(r.handle)));
  if (dq) throw new Error(`${dq.handle} (rank ${dq.rank}) is disqualified: sign a superseding final scoreboard first (score board --final --supersede --reason ...)`);
  if (!board.final) throw new Error('the scoreboard is not final: build the final scoreboard (after the end, with triage finished) and sign it first');
  const errs = checkScoreboard(board, program);
  if (errs.length) throw new Error(`scoreboard: ${errs.join('; ')}`);
  if (!Number.isSafeInteger(awardedBlock) || awardedBlock <= 0) throw new Error('awardedBlock must be a positive block number (pass --block, or let the builder read the chain)');
  const top = topThree(board);
  if (!top.length) throw new Error('nobody scored in this round: there is no payout manifest (publish the final scoreboard only)');
  const excluded = securityExcluded(prog);
  const w = new Map();
  for (const [h, a] of Object.entries(wallets || {})) { const k = lc(normHandle(h)); if (w.has(k)) throw new Error(`the wallets file lists ${normHandle(h)} twice (handles are case-insensitive): keep one entry`); w.set(k, a); }
  if (voids !== null && !(voids.manifest && /^[0-9a-f]{64}$/.test(voids.manifest) && String(voids.reason || '').trim())) throw new Error('a reissue names the voided manifest and a reason');
  const seen = new Set();
  const recipients = top.map((r, i) => {
    if (cfg.maintainers.includes(lc(r.handle))) throw new Error(`${r.handle} is a maintainer and can never be paid`);
    const a = w.get(lc(r.handle));
    if (!isAddr(a)) throw new Error(`no wallet for ${r.handle} (rank ${r.rank}): the hunter sends it privately, then add it to the wallets file`);
    const address = getAddress(lc(a));
    if (excluded.has(lc(address))) throw new Error(`${r.handle}: wallet ${address} is excluded (team, treasury, payout wallet, token, burn, pool)`);
    if (seen.has(lc(address))) throw new Error(`wallet ${address} is given by two winners: one person, one account`);
    seen.add(lc(address));
    return { address, amount: toUnits(program.prizes[PRIZE_RANKS[i]], program.decimals).toString(), handle: r.handle, rank: r.rank, points: r.points };
  });
  const total = recipients.reduce((s, x) => s + BigInt(x.amount), 0n);
  return withManifest({
    kind: KIND, id: program.id, token: program.token, chainId: program.chainId, decimals: program.decimals, total: total.toString(), recipients,
    meta: { program: cfg.program, round: { id: program.id, start: program.start, end: program.end, scope: program.scope }, prizes: program.prizes, programManifest: program.manifest, scoreboardManifest: board.manifest, awardedBlock, ...(voids && { voids: voids.manifest, voidReason: String(voids.reason).trim() }) },
    prevManifest: prevManifest ?? readPrevManifest(cfg.roundsDir, program.id),
  });
}

/**
 * Everything pay.mjs checks without the network: the manifest is exactly the top 3 of the final scoreboard signed by the
 * pinned owner key, each paid the prize of its rank from the signed program. Returns a list of error strings.
 */
export function checkRound(doc, { prog, cfg, ownerPubkey = cfg?.ownerPublicKey ?? null } = {}) {
  if (doc?.kind !== KIND) return [`kind must be "${KIND}"`];
  const errs = validatePayout(doc);
  if (errs.length) return errs;
  if (!ownerPubkey) return [NOT_PINNED];
  let program, board;
  try {
    program = readSigned(programFileOf(cfg.roundsDir, doc.id), { kind: KIND_PROGRAM, id: doc.id, ownerPubkey });
    board = readSigned(boardFileOf(cfg.roundsDir, doc.id), { kind: KIND_BOARD, id: doc.id, ownerPubkey });
  } catch (e) { return [e.message]; }
  if (!program) return [`no signed program for ${doc.id} in ${cfg.roundsDir}`];
  if (!board) return [`no signed scoreboard for ${doc.id} in ${cfg.roundsDir}`];
  errs.push(...checkProgram(program).map((e) => `program: ${e}`), ...checkScoreboard(board, program).map((e) => `scoreboard: ${e}`));
  if (!board.final) errs.push('the signed scoreboard is not final');
  if (errs.length) return errs;
  if (lc(doc.token) !== lc(prog.currencies.LEEWAY.token) || doc.chainId !== prog.chainId || doc.decimals !== prog.currencies.LEEWAY.decimals || lc(doc.token) !== lc(program.token)) errs.push('token, chainId or decimals are not $LEEWAY on Robinhood Chain');
  const m = doc.meta || {};
  if (m.programManifest !== program.manifest) errs.push('meta.programManifest is not the signed program');
  if (m.scoreboardManifest !== board.manifest) errs.push('meta.scoreboardManifest is not the signed final scoreboard');
  if (m.round?.id !== doc.id || m.round?.start !== program.start || m.round?.end !== program.end) errs.push('meta.round does not match the signed program');
  if (canonical(m.prizes ?? null) !== canonical(program.prizes)) errs.push('meta.prizes do not match the signed program');
  if (!Number.isSafeInteger(m.awardedBlock) || m.awardedBlock <= 0) errs.push('meta.awardedBlock must be a positive block number');
  if ((m.voids !== undefined || m.voidReason !== undefined) && !(/^[0-9a-f]{64}$/.test(String(m.voids)) && typeof m.voidReason === 'string' && m.voidReason.trim())) errs.push('meta.voids / meta.voidReason malformed');
  const top = topThree(board);
  if (doc.recipients.length !== top.length) errs.push(`${doc.recipients.length} recipients, but the final scoreboard has ${top.length} winner(s): the manifest is exactly the top 3`);
  const excluded = securityExcluded(prog);
  doc.recipients.forEach((r, i) => {
    const t = top[i]; const who = `recipient ${i + 1} (${r.address})`;
    if (!t) return;
    if (r.handle !== t.handle || r.rank !== t.rank || r.points !== t.points) errs.push(`${who}: is ${r.handle} rank ${r.rank}, the scoreboard says ${t.handle} rank ${t.rank} with ${t.points} points`);
    const want = toUnits(program.prizes[PRIZE_RANKS[i]], program.decimals).toString();
    if (String(r.amount) !== want) errs.push(`${who}: amount ${r.amount} is not the ${PRIZE_RANKS[i]} prize ${want}`);
    if (getAddress(lc(r.address)) !== r.address) errs.push(`${who}: address is not checksummed`);
    if (excluded.has(lc(r.address))) errs.push(`${who}: excluded wallet (team, treasury, payout wallet, token, burn, pool)`);
    if (cfg?.maintainers?.includes(lc(r.handle))) errs.push(`${who}: ${r.handle} is a maintainer`);
  });
  return errs;
}

/**
 * Wallet intake (data/round-N.wallets.json): { "@handle": { "address": "0x…", "thread": "<advisory>", "confirmed": true } }.
 * A wallet counts only when it was given in the winner's OWN private advisory thread (the advisory of one of that handle's
 * findings) and the winner confirmed it there before the manifest is signed. Returns { "@handle": address }; throws on a
 * bare address, another hunter's thread, an unconfirmed entry or a case-duplicate handle.
 */
export function walletsFromIntake(intake, findingsDoc) {
  const out = {}; const seen = new Set();
  for (const [h, e] of Object.entries(intake || {})) {
    if (h.startsWith('_')) continue;
    const handle = normHandle(h); const k = lc(handle);
    if (seen.has(k)) throw new Error(`the wallets file lists ${handle} twice (handles are case-insensitive): keep one entry`);
    seen.add(k);
    if (!e || typeof e !== 'object') throw new Error(`${handle}: a wallet entry is { address, thread, confirmed }, given and confirmed in the winner's own private advisory thread`);
    const own = findingsDoc.findings.some((f) => lc(f.handle) === k && lc(f.advisory) === lc(String(e.thread || '')));
    if (!own) throw new Error(`${handle}: thread ${e.thread} is not the private advisory of one of ${handle}'s own findings`);
    if (e.confirmed !== true) throw new Error(`${handle}: the wallet is not confirmed in the advisory thread yet`);
    out[handle] = e.address;
  }
  return out;
}

/** What `sign` shows before asking for the passphrase: the amounts, dates, rows or recipients the signature will cover. */
export function describeDoc(doc) {
  const L = [`${doc.kind} of ${doc.id}, manifest ${doc.manifest}`];
  if (doc.kind === KIND_PROGRAM) {
    L.push(`  window   ${hasWindow(doc) ? `${doc.start} → ${doc.end}` : 'no dates (prizes only)'}`, `  prizes   1st ${commas(doc.prizes.first)} · 2nd ${commas(doc.prizes.second)} · 3rd ${commas(doc.prizes.third)} $LEEWAY`);
    L.push(`  points   ${TIERS.map((t) => `${t} ${doc.points[t]}`).join(', ')}, bonus +${doc.qualityBonusPct}%`, `  scope    ${doc.scope.join('; ')}`);
  } else if (doc.kind === KIND_BOARD) {
    L.push(`  seq ${doc.seq}${doc.final ? ' FINAL' : ''}, updated ${doc.updatedAt}${doc.reason ? `, supersedes the final: ${doc.reason}` : ''}`);
    for (const r of doc.rows) L.push(`  #${r.rank} ${r.handle} ${r.points} pts (c${r.counts.critical} h${r.counts.high} m${r.counts.medium} l${r.counts.low}, fixed ${r.fixed}, pending ${r.pending})${r.tiebreakAt ? ` tie-break ${r.tiebreakAt}` : ''}`);
    if (!doc.rows.length) L.push('  no hunter scored');
  } else {
    const tok = (wei) => `${fmtUnits(BigInt(wei), doc.decimals, 0)} $LEEWAY`;
    L.push(`  total ${tok(doc.total)} (${doc.total} wei), awardedBlock ${doc.meta?.awardedBlock}${doc.meta?.voids ? `, VOIDS ${doc.meta.voids}: ${doc.meta.voidReason}` : ''}`);
    for (const r of doc.recipients) L.push(`  #${r.rank} ${r.handle} ${r.points} pts -> ${r.address} ${tok(r.amount)}`);
  }
  return L;
}

/* ---------- verification of any committed file ---------- */

/**
 * Verifies a program, a scoreboard or a payout manifest: manifest hash, the static rules of its kind (a scoreboard and a
 * manifest against the signed files they depend on), and the owner signature for the pinned key. { ok, signed, checks, doc }.
 */
export function verifyRoundFile(file, { prog, cfg, ownerPubkey = cfg?.ownerPublicKey ?? null } = {}) {
  const checks = [];
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { ok: false, signed: false, checks: [{ name: 'file parses as JSON', ok: false, detail: e.message }] }; }
  const m = typeof doc?.manifest === 'string' && manifestOf(doc) === doc.manifest;
  checks.push({ name: 'manifest matches content', ok: m, detail: m ? doc.manifest : 'the file was edited after it was built' });
  let errs;
  if (!CHECKS[doc?.kind]) errs = [`unknown kind ${doc?.kind}`];
  else if (doc.kind === KIND_PROGRAM) errs = checkProgram(doc);
  else if (!ownerPubkey) errs = [NOT_PINNED];
  else if (doc.kind === KIND_BOARD) { try { errs = checkScoreboard(doc, readSigned(programFileOf(cfg.roundsDir, doc.id), { kind: KIND_PROGRAM, id: doc.id, ownerPubkey })); } catch (e) { errs = [e.message]; } }
  else errs = checkRound(doc, { prog, cfg, ownerPubkey });
  checks.push({ name: `${doc?.kind ?? 'file'}: rules of its kind hold`, ok: errs.length === 0, detail: errs.join('; ') });
  const v = ownerPubkey ? verifyRoundSignature(doc, readSig(file), ownerPubkey) : { ok: false, why: NOT_PINNED };
  checks.push({ name: 'owner signature (.sig) verifies for the pinned owner key', ok: v.ok, detail: v.why });
  return { ok: checks.every((c) => c.ok === true), signed: v.ok, checks, doc };
}

/* ---------- status and publication ---------- */

export const STATUS_SOON = 'Coming soon · dates announced at launch';
/**
 * Status of a round from its signed files and the clock (the site computes the same, site/js/break-leeway.js):
 * no signed program with dates: "Coming soon · dates announced at launch"; before the start: "Upcoming · <start> – <end>";
 * inside the window: "Open · <start> – <end>"; after it: "Closed · triage"; a signed top-3 manifest: "Winners".
 */
export function roundStatus({ program = null, winners = null, scoreboard = null, now = Date.now() } = {}) {
  if (winners && hasWindow(program)) return { key: 'winners', label: 'Winners' };
  if (!hasWindow(program)) return { key: 'soon', label: STATUS_SOON };
  if (scoreboard?.final && scoreboard.rows?.length === 0) return { key: 'none', label: 'Closed · no valid findings' };
  const t = Math.floor(now / 1000);
  const span = `${day(program.start)} – ${day(program.end)}`;
  if (t < isoToSec(program.start)) return { key: 'upcoming', label: `Upcoming · ${span}` };
  if (t < isoToSec(program.end)) return { key: 'open', label: `Open · ${span}` };
  return { key: 'closed', label: 'Closed · triage' };
}

/**
 * What the site shows for a round (site/break-leeway/<id>.json): the signed program, the signed scoreboard and the signed
 * winners, each verified first. A file that exists but fails makes the whole publication throw; a missing file is null.
 * Deterministic (no clock), so the claims check can compare it with the signed files byte for byte.
 */
export function buildSiteRound(id, { prog, cfg, ownerPubkey = cfg?.ownerPublicKey ?? null, journals = () => [] } = {}) {
  const sigOf = (f) => { const s = readSig(f); return s ? { alg: s.alg, publicKey: s.publicKey, manifest: s.manifest, sig: s.sig } : null; };
  if (!ownerPubkey) throw new Error(NOT_PINNED);
  const program = readSigned(programFileOf(cfg.roundsDir, id), { kind: KIND_PROGRAM, id, ownerPubkey });
  if (program) { const e = checkProgram(program); if (e.length) throw new Error(`${id}-program.json: ${e.join('; ')}; nothing published`); }
  const scoreboard = readSigned(boardFileOf(cfg.roundsDir, id), { kind: KIND_BOARD, id, ownerPubkey });
  if (scoreboard) { const e = checkScoreboard(scoreboard, program); if (e.length) throw new Error(`${id}-scoreboard.json: ${e.join('; ')}; nothing published`); }
  const manifest = readSigned(winnersFileOf(cfg.roundsDir, id), { kind: KIND, id, ownerPubkey });
  let winners = null;
  if (manifest) {
    const e = checkRound(manifest, { prog, cfg, ownerPubkey });
    if (e.length) throw new Error(`${id}.json: ${e.join('; ')}; nothing published`);
    winners = { manifest: manifest.manifest, scoreboardManifest: manifest.meta.scoreboardManifest, winners: manifest.recipients.map((r) => ({ rank: r.rank, handle: r.handle, points: r.points, prize: program.prizes[PRIZE_RANKS[r.rank - 1]], wallet: r.address })), paid: journals(id), doc: manifest };
  }
  // the signatures travel with the files so the page can verify them in the browser against the key pinned in its HTML
  const sigs = { program: program ? sigOf(programFileOf(cfg.roundsDir, id)) : null, scoreboard: scoreboard ? sigOf(boardFileOf(cfg.roundsDir, id)) : null, winners: manifest ? sigOf(winnersFileOf(cfg.roundsDir, id)) : null };
  return { id, ownerPublicKey: ownerPubkey, program, scoreboard, winners, sigs };
}

export { stableJson, writeFileAtomic, loadProgram, GENESIS, TIERS, manifestOf };
