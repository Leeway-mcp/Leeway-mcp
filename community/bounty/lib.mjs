// Break Leeway rounds: the payout manifest of a time-boxed bug bounty round (docs/design/break-leeway-round.md).
// One file per round in the shared payout schema (kind "security-round"), hash-chained to the previous round, signed by
// the owner key, verified by anyone, paid by rewards/pay.mjs. Amounts come only from community/bounties/program.json.
// Pure where it can be: no clocks or network except where a parameter says so (now(), rpc), no floats, BigInt amounts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { GENESIS, canonical, isAddr, isoToSec, lc, manifestOf, sha256, stableJson, toUnits, validatePayout, withManifest, writeFileAtomic } from '../rewards/lib.mjs';
import { REPORT_REF, TIERS, loadProgram, securityExcluded } from '../bounties/security.mjs';

export const BHERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BCONFIG = path.join(BHERE, 'config.json');
export const KIND = 'security-round';
export const ROUND_ID = /^round-[1-9]\d{0,3}$/;
export const HANDLE = /^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** A credit note: plain text only (it goes into the public listing). */
export const NOTE = /^[A-Za-z0-9 .,:;()'-]{1,80}$/;
export const ANON = 'anonymous';
export const NOT_PINNED = 'owner public key not pinned: set ownerPublicKey in community/bounty/config.json (base64 SPKI, as `leeway-mcp owner-key show` prints it)';
const SIG_ALG = 'ed25519';
const stripMeta = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith('_')));
const normHandle = (h) => (h == null || h === '' || lc(h) === ANON ? ANON : `@${String(h).replace(/^@/, '')}`);

/* ---------- config ---------- */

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
    programFile: path.resolve(base, r.programFile || '../bounties/program.json'), rewardsConfig: path.resolve(base, r.rewardsConfig || '../rewards/config.json'),
    maintainers, scope: Array.isArray(r.scope) ? r.scope.map(String) : [], disclosureDays: Number(r.disclosureDays ?? 90), sla: r.sla || {}, file: path.resolve(file),
  };
}

/** Tier snapshot ($LEEWAY, whole tokens) and the manifest of program.json as committed. */
export function programSnapshot(prog) {
  const tiers = {};
  for (const t of TIERS) tiers[t] = prog.tiers[t].LEEWAY;
  const raw = JSON.parse(fs.readFileSync(prog.file, 'utf8'));
  return { tiers, programManifest: sha256(canonical(raw)) };
}

/* ---------- build ---------- */

const roundNumber = (id) => Number(String(id).slice('round-'.length));
export const prevRoundFile = (roundsDir, id) => (roundNumber(id) > 1 ? path.join(roundsDir, `round-${roundNumber(id) - 1}.json`) : null);

/**
 * Builds the round manifest from the private input `{ round: {id, start, end, scope?}, awards: [{advisory, severity,
 * handle, wallet}], credits: [{advisory, handle, note?}] }`. Throws with the reason on any rule violation.
 * `prevManifest`: the previous round's manifest (read from roundsDir when omitted), GENESIS for round 1.
 */
export function buildRound({ input, prog, cfg, awardedBlock, prevManifest }) {
  const r = input?.round || {};
  if (!ROUND_ID.test(String(r.id || ''))) throw new Error(`round.id must match ${ROUND_ID} (e.g. round-1)`);
  const start = isoToSec(r.start), end = isoToSec(r.end);
  if (end <= start) throw new Error('round.end must be after round.start');
  if (!prog.launched || !prog.payoutWallet) throw new Error('program.json is pre-launch (amounts or payoutWallet not set): a round cannot be built before the owner announces the amounts');
  if (!Number.isSafeInteger(awardedBlock) || awardedBlock <= 0) throw new Error('awardedBlock must be a positive block number (pass --block, or let the builder read the chain)');
  const awards = Array.isArray(input.awards) ? input.awards : [];
  const credits = Array.isArray(input.credits) ? input.credits : [];
  if (!awards.length) throw new Error('a round needs at least one award (a round with nothing to pay is published as a note, not a manifest)');
  const excluded = securityExcluded(prog);
  const snap = programSnapshot(prog);
  const seenAdvisory = new Map(); // advisory -> handle
  const walletOf = new Map(); // handle -> wallet
  const byWallet = new Map(); // wallet -> recipient
  for (const a of awards) {
    if (!REPORT_REF.test(String(a.advisory || ''))) throw new Error(`award: advisory "${a.advisory}" must be a GHSA id or a short private reference`);
    if (!TIERS.includes(a.severity)) throw new Error(`award ${a.advisory}: severity must be one of ${TIERS.join(', ')}`);
    const handle = normHandle(a.handle);
    if (handle !== ANON && !HANDLE.test(handle)) throw new Error(`award ${a.advisory}: handle "${a.handle}" is not a GitHub handle`);
    if (cfg.maintainers.includes(lc(handle))) throw new Error(`award ${a.advisory}: ${handle} is a maintainer and can never be paid (self-report)`);
    if (!isAddr(a.wallet)) throw new Error(`award ${a.advisory}: wallet must be a 0x address`);
    const wallet = getAddress(lc(a.wallet));
    if (excluded.has(lc(wallet))) throw new Error(`award ${a.advisory}: wallet ${wallet} is excluded (team, treasury, payout wallet, token, burn, pool)`);
    if (seenAdvisory.has(lc(a.advisory))) throw new Error(`award ${a.advisory}: listed twice; one root cause, one report, first valid report wins (put the other one in credits)`);
    seenAdvisory.set(lc(a.advisory), handle);
    if (handle !== ANON) {
      const w = walletOf.get(lc(handle));
      if (w && w !== lc(wallet)) throw new Error(`award ${a.advisory}: ${handle} already has wallet ${w} in this round; one wallet per reporter`);
      walletOf.set(lc(handle), lc(wallet));
    }
    const rec = byWallet.get(lc(wallet)) || { address: wallet, handle, awards: [] };
    if (rec.handle !== handle) throw new Error(`award ${a.advisory}: wallet ${wallet} appears under ${rec.handle} and ${handle}; one reporter per wallet`);
    const tokens = snap.tiers[a.severity];
    if (tokens === null) throw new Error(`award ${a.advisory}: program.json has no $LEEWAY amount for the ${a.severity} tier (announced at launch)`);
    rec.awards.push({ advisory: String(a.advisory), severity: a.severity, tokens });
    byWallet.set(lc(wallet), rec);
  }
  const creditsOut = credits.map((c) => {
    if (!REPORT_REF.test(String(c.advisory || ''))) throw new Error(`credit: advisory "${c.advisory}" must be a GHSA id or a short private reference`);
    const handle = normHandle(c.handle);
    if (handle !== ANON && !HANDLE.test(handle)) throw new Error(`credit ${c.advisory}: handle "${c.handle}" is not a GitHub handle`);
    if (seenAdvisory.get(lc(c.advisory)) && lc(seenAdvisory.get(lc(c.advisory))) === lc(handle) && handle !== ANON) throw new Error(`credit ${c.advisory}: ${handle} already holds the award for it; a duplicate by the same reporter counts once`);
    const note = typeof c.note === 'string' && c.note ? c.note : 'duplicate';
    if (!NOTE.test(note)) throw new Error(`credit ${c.advisory}: note must be plain text (letters, digits, space . , : ; ( ) ' -), at most 80 characters`);
    return { advisory: String(c.advisory), handle, note };
  });
  const recipients = [...byWallet.values()].sort((x, y) => (lc(x.address) < lc(y.address) ? -1 : 1)).map((rec) => {
    rec.awards.sort((x, y) => (x.advisory < y.advisory ? -1 : 1));
    const amount = rec.awards.reduce((s, a) => s + toUnits(a.tokens, prog.currencies.LEEWAY.decimals), 0n);
    return { address: rec.address, amount: amount.toString(), handle: rec.handle, awards: rec.awards };
  });
  const total = recipients.reduce((s, x) => s + BigInt(x.amount), 0n);
  const prev = prevManifest ?? readPrevManifest(cfg.roundsDir, r.id);
  const scope = Array.isArray(r.scope) && r.scope.length ? r.scope.map(String) : cfg.scope;
  return withManifest({
    kind: KIND, id: String(r.id), token: prog.currencies.LEEWAY.token, chainId: prog.chainId, decimals: prog.currencies.LEEWAY.decimals, total: total.toString(), recipients,
    meta: { program: prog.program, round: { id: String(r.id), start: r.start, end: r.end, scope }, tiers: snap.tiers, programManifest: snap.programManifest, awardedBlock, credits: creditsOut },
    prevManifest: prev,
  });
}

/** The previous round's manifest from roundsDir (GENESIS for round 1). Throws when the previous round file is missing. */
export function readPrevManifest(roundsDir, id) {
  const f = prevRoundFile(roundsDir, id);
  if (!f) return GENESIS;
  if (!fs.existsSync(f)) throw new Error(`previous round file ${f} not found: rounds are built in order`);
  const prev = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (manifestOf(prev) !== prev.manifest) throw new Error(`previous round ${f} has a broken manifest`);
  return prev.manifest;
}

/* ---------- static checks (shared with rewards/pay.mjs) ---------- */

/**
 * Everything that can be checked without the network. `treasury` (lowercase address or null): when given, program.json
 * payoutWallet must equal it (pay.mjs signs as the treasury). Returns a list of error strings (empty = ok).
 */
export function checkRound(doc, { prog, cfg, treasury = null } = {}) {
  const errs = [];
  if (doc?.kind !== KIND) return [`kind must be "${KIND}"`];
  errs.push(...validatePayout(doc));
  if (errs.length) return errs;
  if (!ROUND_ID.test(doc.id)) errs.push(`id ${doc.id} does not match ${ROUND_ID}`);
  if (lc(doc.token) !== lc(prog.currencies.LEEWAY.token) || doc.chainId !== prog.chainId || doc.decimals !== prog.currencies.LEEWAY.decimals) errs.push('token, chainId or decimals are not $LEEWAY on Robinhood Chain');
  const m = doc.meta || {};
  if (m.program !== prog.program) errs.push(`meta.program ${m.program} != ${prog.program}`);
  if (m.round?.id !== doc.id) errs.push('meta.round.id != id');
  try { if (isoToSec(m.round?.end) <= isoToSec(m.round?.start)) errs.push('meta.round.end is not after start'); } catch (e) { errs.push(`meta.round window: ${e.message}`); }
  if (!Array.isArray(m.round?.scope) || !m.round.scope.length || m.round.scope.some((s) => typeof s !== 'string' || !s)) errs.push('meta.round.scope must list the components in scope');
  if (!Number.isSafeInteger(m.awardedBlock) || m.awardedBlock <= 0) errs.push('meta.awardedBlock must be a positive block number');
  if (!prog.launched || !prog.payoutWallet) errs.push('program.json is pre-launch (amounts or payoutWallet not set)');
  if (treasury && prog.payoutWallet && lc(prog.payoutWallet) !== lc(treasury)) errs.push(`program.json payoutWallet ${prog.payoutWallet} is not the treasury ${treasury} that pay.mjs signs with`);
  const snap = programSnapshot(prog);
  for (const t of TIERS) if (String(m.tiers?.[t]) !== String(snap.tiers[t])) errs.push(`meta.tiers.${t} ${m.tiers?.[t]} != program.json ${snap.tiers[t]} (program.json changed since the manifest was built)`);
  if (m.programManifest !== snap.programManifest) errs.push('meta.programManifest != sha256 of the committed program.json (program.json changed since the manifest was built)');
  const excluded = securityExcluded(prog);
  const advisories = new Map(); const handles = new Map();
  for (const [i, r] of doc.recipients.entries()) {
    const who = `recipient ${i} (${r.address})`;
    if (getAddress(lc(r.address)) !== r.address) errs.push(`${who}: address is not checksummed`);
    if (excluded.has(lc(r.address))) errs.push(`${who}: excluded wallet (team, treasury, payout wallet, token, burn, pool)`);
    const h = normHandle(r.handle);
    if (r.handle !== h || (h !== ANON && !HANDLE.test(h))) errs.push(`${who}: handle must be @name or "anonymous"`);
    if (cfg?.maintainers?.includes(lc(h))) errs.push(`${who}: ${h} is a maintainer (self-report)`);
    if (h !== ANON) { if (handles.has(lc(h)) && handles.get(lc(h)) !== lc(r.address)) errs.push(`${who}: ${h} appears with two wallets`); handles.set(lc(h), lc(r.address)); }
    if (!Array.isArray(r.awards) || !r.awards.length) { errs.push(`${who}: no awards`); continue; }
    let want = 0n;
    for (const a of r.awards) {
      if (!REPORT_REF.test(String(a.advisory || ''))) errs.push(`${who}: advisory "${a.advisory}" is not a GHSA id or a short reference`);
      if (advisories.has(lc(a.advisory))) errs.push(`${who}: advisory ${a.advisory} is awarded twice`);
      advisories.set(lc(a.advisory), lc(r.address));
      if (!TIERS.includes(a.severity)) { errs.push(`${who}: severity ${a.severity} unknown`); continue; }
      const tier = snap.tiers[a.severity];
      if (tier === null) errs.push(`${who}: program.json has no amount for ${a.severity}`);
      else if (String(a.tokens) !== String(tier)) errs.push(`${who}: ${a.advisory} ${a.severity} records ${a.tokens} but program.json says ${tier}`);
      else want += toUnits(tier, doc.decimals);
    }
    if (String(want) !== String(r.amount)) errs.push(`${who}: amount ${r.amount} != sum of its awards' tier amounts ${want}`);
  }
  for (const c of m.credits || []) {
    if (!REPORT_REF.test(String(c.advisory || ''))) errs.push(`credit: advisory "${c.advisory}" is not a GHSA id or a short reference`);
    const h = normHandle(c.handle);
    if (c.handle !== h || (h !== ANON && !HANDLE.test(h))) errs.push(`credit ${c.advisory}: handle must be @name or "anonymous"`);
    if (typeof c.note !== 'string' || !NOTE.test(c.note)) errs.push(`credit ${c.advisory}: note must be plain text, at most 80 characters`);
    if (h !== ANON && advisories.get(lc(c.advisory)) && handles.get(lc(h)) === advisories.get(lc(c.advisory))) errs.push(`credit ${c.advisory}: ${h} already holds the award for it`);
  }
  return errs;
}

/* ---------- hash chain ---------- */

export function verifyRoundChain(file, { maxDepth = 1000 } = {}) {
  const checks = [];
  let cur = JSON.parse(fs.readFileSync(file, 'utf8')); let curFile = file;
  for (let depth = 0; depth < maxDepth; depth++) {
    const prevFile = prevRoundFile(path.dirname(curFile), cur.id);
    if (!prevFile) { checks.push({ name: `${cur.id} is the first round so prevManifest must be 64 zeros`, ok: cur.prevManifest === GENESIS, detail: cur.prevManifest }); return checks; }
    if (!fs.existsSync(prevFile)) { checks.push({ name: `previous round file ${path.basename(prevFile)} present`, ok: false, detail: 'rounds are committed in order; the chain cannot be walked' }); return checks; }
    const prev = JSON.parse(fs.readFileSync(prevFile, 'utf8'));
    const selfOk = manifestOf(prev) === prev.manifest;
    checks.push({ name: `${prev.id} manifest intact`, ok: selfOk, detail: prev.manifest });
    checks.push({ name: `${cur.id}.prevManifest == ${prev.id}.manifest`, ok: cur.prevManifest === prev.manifest, detail: `${String(cur.prevManifest).slice(0, 12)}… vs ${String(prev.manifest).slice(0, 12)}…` });
    if (!selfOk || cur.prevManifest !== prev.manifest) return checks;
    cur = prev; curFile = prevFile;
  }
  checks.push({ name: 'chain depth limit', ok: false });
  return checks;
}

/* ---------- owner signature (sidecar <file>.sig) ---------- */

/** The bytes the owner signs: canonical JSON of { kind, id, manifest } (same canonical scheme as server/src/owner.js). */
export const signedPayload = (doc) => canonical({ kind: doc.kind, id: doc.id, manifest: doc.manifest });
export const publicKeyB64 = (key) => (key.type === 'public' ? key : crypto.createPublicKey(key)).export({ format: 'der', type: 'spki' }).toString('base64');
export const parsePublic = (b64) => {
  const s = String(b64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try { const k = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' ? k : null; } catch { return null; }
};

/** Signs a manifest with an Ed25519 private key (KeyObject). Returns the sidecar document. */
export function signRound(doc, privateKey, { now = Date.now } = {}) {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the owner key must be an Ed25519 key');
  if (manifestOf(doc) !== doc.manifest) throw new Error('the manifest does not match the file content: rebuild it before signing');
  return { alg: SIG_ALG, publicKey: publicKeyB64(privateKey), manifest: doc.manifest, signedAt: new Date(now()).toISOString(), sig: crypto.sign(null, Buffer.from(signedPayload(doc)), privateKey).toString('base64') };
}

/** { ok, why }: a valid owner signature of `doc` by `pubB64` (base64 SPKI, as `leeway-mcp owner-key show` prints it). */
export function verifyRoundSignature(doc, sig, pubB64) {
  const pub = parsePublic(pubB64);
  if (!pub) return { ok: false, why: 'the owner public key is not a valid Ed25519 key (base64 SPKI)' };
  if (!sig || sig.alg !== SIG_ALG || typeof sig.sig !== 'string') return { ok: false, why: 'no signature file, or not an ed25519 signature' };
  if (sig.manifest !== doc.manifest) return { ok: false, why: `the signature is for manifest ${String(sig.manifest).slice(0, 12)}…, the file has ${doc.manifest.slice(0, 12)}…` };
  if (String(sig.publicKey).trim() !== publicKeyB64(pub)) return { ok: false, why: 'the signature names another public key than the one pinned' };
  try {
    if (!crypto.verify(null, Buffer.from(signedPayload(doc)), pub, Buffer.from(sig.sig, 'base64'))) return { ok: false, why: 'the signature does not verify' };
  } catch { return { ok: false, why: 'the signature is malformed' }; }
  return { ok: true, why: '' };
}

export const sigFileOf = (file) => `${file}.sig`;
export const readSig = (file) => { try { return JSON.parse(fs.readFileSync(sigFileOf(file), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

/**
 * Unlocks a key file in the owner key format of server/src/owner.js (Ed25519 PKCS#8 encrypted with scrypt + AES-256-GCM;
 * `leeway-mcp owner-key init`). The passphrase comes from the caller (the CLI reads it from a terminal only).
 */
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

/* ---------- full verification ---------- */

/**
 * Verifies a committed round file: schema and manifest, the static rules against program.json, the hash chain, and the
 * owner signature against `ownerPubkey` (the pinned config key by default). Without a key the signature check fails: a
 * round is never "ok" unverified. Returns { ok, signed, checks }.
 */
export function verifyRoundFile(file, { prog, cfg, ownerPubkey = cfg?.ownerPublicKey ?? null, treasury = null } = {}) {
  const checks = [];
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { ok: false, signed: null, checks: [{ name: 'file parses as JSON', ok: false, detail: e.message }] }; }
  const m = manifestOf(doc);
  checks.push({ name: 'manifest matches content', ok: m === doc.manifest, detail: m === doc.manifest ? m : `computed ${m}, file says ${doc.manifest}` });
  const errs = checkRound(doc, { prog, cfg, treasury });
  checks.push({ name: 'schema, amounts from program.json, recipients, advisories, window', ok: errs.length === 0, detail: errs.join('; ') || `${doc.recipients?.length ?? 0} recipient(s), ${doc.total} wei` });
  checks.push(...verifyRoundChain(file));
  let signed = null;
  const sig = readSig(file);
  if (ownerPubkey) {
    const v = verifyRoundSignature(doc, sig, ownerPubkey);
    signed = v.ok;
    checks.push({ name: 'owner signature (.sig) verifies for the pinned owner key', ok: v.ok, detail: v.ok ? `${String(sig.publicKey).slice(0, 16)}… signed ${sig.signedAt}` : v.why });
  } else { signed = false; checks.push({ name: 'owner signature (.sig) verifies for the pinned owner key', ok: false, detail: NOT_PINNED }); }
  return { ok: checks.every((c) => c.ok !== false), signed, checks, doc };
}

/* ---------- publication ---------- */

/**
 * Public listing of every committed round for the site (site/break-leeway/rounds.json). Every round is verified first
 * (verifyRoundFile with the pinned owner key and the treasury); a round that fails throws, so nothing unverified is ever
 * published, and `signed` means "the owner signature verified". `journals`: id -> paid tx list.
 */
export function buildRoundsListing(roundsDir, { generatedAt, journals = () => [], prog, cfg, ownerPubkey = cfg?.ownerPublicKey ?? null, treasury = null } = {}) {
  if (!ownerPubkey) throw new Error(NOT_PINNED);
  if (!prog || !cfg) throw new Error('publish needs program.json and bounty/config.json to verify every round');
  const files = fs.existsSync(roundsDir) ? fs.readdirSync(roundsDir).filter((f) => /^round-\d+\.json$/.test(f)).sort((a, b) => roundNumber(a.replace('.json', '')) - roundNumber(b.replace('.json', ''))) : [];
  const rounds = files.map((f) => {
    const file = path.join(roundsDir, f);
    const v = verifyRoundFile(file, { prog, cfg, ownerPubkey, treasury });
    if (!v.ok || v.signed !== true) throw new Error(`${f} does not verify: ${v.checks.filter((c) => c.ok !== true).map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('; ')}; nothing published`);
    const d = v.doc;
    if (d.id !== f.replace(/\.json$/, '')) throw new Error(`${f} holds round ${d.id}; nothing published`);
    const sig = readSig(file);
    const awards = d.recipients.flatMap((r) => r.awards.map((a) => ({ severity: a.severity, advisory: a.advisory, handle: r.handle, tokens: a.tokens, wallet: r.address })));
    return {
      id: d.id, start: d.meta.round.start, end: d.meta.round.end, scope: d.meta.round.scope, tiers: d.meta.tiers, manifest: d.manifest, prevManifest: d.prevManifest,
      signed: true, signer: sig.publicKey, recipients: d.recipients.length, totalTokens: (BigInt(d.total) / 10n ** BigInt(d.decimals)).toString(), awards, credits: d.meta.credits || [], paid: journals(d.id),
    };
  });
  return { generatedAt, program: 'break-leeway', token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, rounds };
}

export { stableJson, writeFileAtomic, loadProgram, GENESIS };
