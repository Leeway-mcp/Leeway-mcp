// Break Leeway rounds: the manifest builder (rules: program launched, tier amounts, one wallet per reporter and the
// reverse, no maintainers, no excluded wallets, unique advisories), the static checks pay.mjs runs, the hash chain between
// rounds, the owner signature (owner key file format of server/src/owner.js) and the site listing. Offline, temp dirs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { GENESIS, lc, manifestOf, stableJson, validatePayout } from '../../rewards/lib.mjs';
import { staticChecks, payoutStartBlock, loadRoundContext } from '../../rewards/pay.mjs';
import { loadConfig as loadRewardsConfig } from '../../rewards/lib.mjs';
import { loadProgram, SHERE } from '../../bounties/security.mjs';
import {
  BHERE, KIND, buildRound, checkRound, loadRoundConfig, verifyRoundFile, verifyRoundChain, signRound, verifyRoundSignature, unlockOwnerKeyFile, sigFileOf, buildRoundsListing, publicKeyB64,
} from '../lib.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (threw: ${e.message})`), false); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-round-'));
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const TREASURY = addr(0xbeef01), R1 = addr(0xa11ce), R2 = addr(0xb0b), R3 = addr(0xca501);
const T = 10n ** 18n;
const owner = crypto.generateKeyPairSync('ed25519');
const pub = publicKeyB64(owner.publicKey);

/* ---------- the committed state: no round exists, program pre-launch ---------- */
const realCfg = loadRoundConfig();
const realProg = loadProgram();
check('config.json loads: maintainers listed, default scope names the 1.0 package, Firewall and Crew Pass', realCfg.maintainers.length > 0 && realCfg.scope.some((s) => /1\.0/.test(s)) && realCfg.scope.some((s) => /Firewall/.test(s)) && realCfg.scope.some((s) => /Crew Pass/.test(s)));
check('no round manifest is committed (rounds/ holds only the README)', !fs.readdirSync(realCfg.roundsDir).some((f) => /^round-\d+\.json/.test(f)));
check('no owner public key is pinned yet (owner decision): verify, publish and pay refuse every round until it is', realCfg.ownerPublicKey === null && throws(() => buildRoundsListing(realCfg.roundsDir, { generatedAt: 'x', prog: realProg, cfg: realCfg }), /owner public key not pinned/));
check('pre-launch program.json: a round cannot be built', throws(() => buildRound({ input: { round: { id: 'round-1', start: '2027-01-01T00:00:00Z', end: '2027-01-31T00:00:00Z' }, awards: [{ advisory: 'GHSA-2222-3333-4444', severity: 'high', handle: '@a', wallet: R1 }] }, prog: realProg, cfg: realCfg, awardedBlock: 1 }), /pre-launch/));

/* ---------- a launched copy of program.json in a temp dir ---------- */
const launchedProgram = (patch = {}) => {
  const raw = JSON.parse(fs.readFileSync(path.join(SHERE, 'program.json'), 'utf8'));
  raw.payoutWallet = TREASURY;
  raw.tiers = { critical: { LEEWAY: '500000', USDC: null }, high: { LEEWAY: '200000', USDC: null }, medium: { LEEWAY: '50000', USDC: null }, low: { LEEWAY: '10000', USDC: null } };
  raw.pool = { LEEWAY: '2000000', USDC: null };
  raw.exclusionsFile = path.relative(tmp, path.join(SHERE, '..', 'rewards', 'config.json')).split(path.sep).join('/');
  Object.assign(raw, patch);
  const f = path.join(tmp, 'program.json');
  fs.writeFileSync(f, stableJson(raw));
  return loadProgram(f);
};
const prog = launchedProgram();
const roundsDir = path.join(tmp, 'rounds');
fs.mkdirSync(roundsDir, { recursive: true });
const cfgFile = path.join(tmp, 'config.json');
const cfgRaw = { program: 'break-leeway', roundsDir: 'rounds', programFile: 'program.json', rewardsConfig: path.relative(tmp, path.join(SHERE, '..', 'rewards', 'config.json')).split(path.sep).join('/'), maintainers: ['@maintainer'], scope: ['leeway-mcp 1.0.x', 'Leeway Firewall'], ownerPublicKey: pub };
fs.writeFileSync(cfgFile, JSON.stringify(cfgRaw));
const cfg = loadRoundConfig(cfgFile);
const cfgNoKey = { ...cfg, ownerPublicKey: null };
check('config.json pins the owner public key (base64 SPKI Ed25519); garbage or an RSA key is refused', cfg.ownerPublicKey === pub && cfg.dataDir === path.join(tmp, 'data')
  && throws(() => { fs.writeFileSync(path.join(tmp, 'bad.json'), JSON.stringify({ ...cfgRaw, ownerPublicKey: 'nope' })); loadRoundConfig(path.join(tmp, 'bad.json')); }, /ownerPublicKey/)
  && throws(() => { fs.writeFileSync(path.join(tmp, 'bad.json'), JSON.stringify({ ...cfgRaw, ownerPublicKey: publicKeyB64(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey) })); loadRoundConfig(path.join(tmp, 'bad.json')); }, /ownerPublicKey/));
const input = (awards, credits = [], round = {}) => ({ round: { id: 'round-1', start: '2027-01-01T00:00:00Z', end: '2027-01-31T00:00:00Z', ...round }, awards, credits });
const A1 = { advisory: 'GHSA-2222-3333-4444', severity: 'high', handle: '@alice', wallet: R1 };
const A2 = { advisory: 'GHSA-5555-6666-7777', severity: 'low', handle: 'alice', wallet: R1 };
const A3 = { advisory: 'GHSA-8888-9999-cccc', severity: 'critical', handle: null, wallet: R2 };

/* ---------- build ---------- */
const doc = buildRound({ input: input([A1, A2, A3], [{ advisory: 'GHSA-2222-3333-4444', handle: '@bob' }]), prog, cfg, awardedBlock: 130000000 });
check('builds a security-round manifest in the shared payout schema', doc.kind === KIND && validatePayout(doc).length === 0 && manifestOf(doc) === doc.manifest, validatePayout(doc).join('; '));
check('two awards of one reporter become one recipient with the sum of the tier amounts', doc.recipients.length === 2 && doc.recipients.find((r) => lc(r.address) === R1).amount === (210000n * T).toString() && doc.recipients.find((r) => lc(r.address) === R1).awards.length === 2);
check('an anonymous reporter is "anonymous"; amounts are the tier amounts from program.json; total is the sum', doc.recipients.find((r) => lc(r.address) === R2).handle === 'anonymous' && doc.total === (710000n * T).toString() && doc.meta.tiers.critical === '500000');
check('the manifest snapshots program.json (tiers + its sha256), the window, the scope, the block, the credits', doc.meta.programManifest.length === 64 && doc.meta.round.end === '2027-01-31T00:00:00Z' && doc.meta.round.scope.join() === cfg.scope.join() && doc.meta.awardedBlock === 130000000 && doc.meta.credits[0].handle === '@bob' && doc.meta.credits[0].note === 'duplicate');
check('round 1 chains to genesis', doc.prevManifest === GENESIS);
check('the same input builds byte-identical output', stableJson(buildRound({ input: input([A1, A2, A3], [{ advisory: 'GHSA-2222-3333-4444', handle: '@bob' }]), prog, cfg, awardedBlock: 130000000 })) === stableJson(doc));

/* ---------- builder refusals ---------- */
const build = (awards, credits, round) => () => buildRound({ input: input(awards, credits, round), prog, cfg, awardedBlock: 130000000 });
check('a maintainer can never be paid (self-report)', throws(build([{ ...A1, handle: '@maintainer' }]), /maintainer/));
check('an excluded wallet (the payout wallet) is refused', throws(build([{ ...A1, wallet: TREASURY }]), /excluded/));
check('the burn address is refused', throws(build([{ ...A1, wallet: '0x000000000000000000000000000000000000dEaD' }]), /excluded/));
check('one reporter, two wallets: refused', throws(build([A1, { ...A2, wallet: R2 }]), /one wallet per reporter/));
check('one wallet, two reporters: refused', throws(build([A1, { ...A3, handle: '@carol', wallet: R1 }]), /one reporter per wallet/));
check('the same advisory twice: refused (first valid report wins, the other is a credit)', throws(build([A1, { ...A1, handle: '@dup', wallet: R2 }]), /listed twice/));
check('a duplicate credit by the reporter who holds the award counts once', throws(build([A1], [{ advisory: A1.advisory, handle: '@alice' }]), /counts once/));
check('an unknown severity is refused', throws(build([{ ...A1, severity: 'blocker' }]), /severity/));
check('a malformed advisory id is refused', throws(build([{ ...A1, advisory: 'G!' }]), /advisory/));
check('a window that ends before it starts is refused', throws(build([A1], [], { end: '2026-12-31T00:00:00Z' }), /after/));
check('a window with fractional seconds or without Z is refused', throws(build([A1], [], { start: '2027-01-01T00:00:00.5Z' }), /whole seconds/) && throws(build([A1], [], { start: '2027-01-01T00:00:00' }), /ISO UTC/));
check('a bad round id is refused', throws(build([A1], [], { id: 'round-01' }), /round\.id/) && throws(build([A1], [], { id: 'r1' }), /round\.id/));
check('no awards: refused', throws(build([]), /at least one award/));
check('a tier without an amount is refused', throws(() => buildRound({ input: input([A1]), prog: launchedProgram({ tiers: { critical: { LEEWAY: '1', USDC: null }, high: { LEEWAY: null, USDC: null }, medium: { LEEWAY: '1', USDC: null }, low: { LEEWAY: '1', USDC: null } } }), cfg, awardedBlock: 1 }), /no \$LEEWAY amount for the high tier/));
launchedProgram();
check('round 2 without round 1 committed: refused (rounds are built in order)', throws(build([A1], [], { id: 'round-2' }), /previous round file/));
check('a missing block is refused', throws(() => buildRound({ input: input([A1]), prog, cfg, awardedBlock: 0 }), /awardedBlock/));
check('S-B4: a credit note with markup, control characters or over 80 characters is refused; plain text passes', throws(build([A1], [{ advisory: 'GHSA-5555-6666-7777', handle: '@bob', note: '<img src=x onerror=alert(1)>' }]), /note must be plain text/)
  && throws(build([A1], [{ advisory: 'GHSA-5555-6666-7777', handle: '@bob', note: 'x\u001b[31m' }]), /note must be plain text/)
  && throws(build([A1], [{ advisory: 'GHSA-5555-6666-7777', handle: '@bob', note: 'a'.repeat(81) }]), /note must be plain text/)
  && build([A1], [{ advisory: 'GHSA-5555-6666-7777', handle: '@bob', note: 'duplicate of the first report (same root cause), credited' }])().meta.credits[0].note.startsWith('duplicate of'));

/* ---------- static checks (what pay.mjs runs) ---------- */
const rewardsCfg = loadRewardsConfig();
const edited = (fn) => { const d = structuredClone(doc); fn(d); return { ...d, manifest: manifestOf(d) }; };
check('the built manifest passes the static checks', checkRound(doc, { prog, cfg }).length === 0, checkRound(doc, { prog, cfg }).join('; '));
check('an amount edited in the file (total kept consistent) is caught: tier amounts come from program.json', checkRound(edited((d) => { const r = d.recipients[1]; d.total = (BigInt(d.total) - BigInt(r.amount) + 500001n * T).toString(); r.amount = (500001n * T).toString(); }), { prog, cfg }).some((e) => /sum of its awards/.test(e)));
check('an amount edited without fixing the total is caught by the schema check', checkRound(edited((d) => { d.recipients[1].amount = (500001n * T).toString(); }), { prog, cfg }).some((e) => /recipients sum/.test(e)));
check('a tokens figure edited in an award is caught', checkRound(edited((d) => { d.recipients[1].awards[0].tokens = '500001'; }), { prog, cfg }).some((e) => /records 500001 but program\.json says/.test(e)));
check('program.json changed after the build (tiers) is caught', checkRound(doc, { prog: launchedProgram({ tiers: { ...JSON.parse(fs.readFileSync(path.join(tmp, 'program.json'), 'utf8')).tiers, low: { LEEWAY: '20000', USDC: null } } }), cfg }).some((e) => /program\.json changed/.test(e)));
launchedProgram();
check('a recipient swapped for a maintainer or an excluded wallet is caught', checkRound(edited((d) => { d.recipients[0].handle = '@maintainer'; }), { prog, cfg }).some((e) => /maintainer/.test(e)) && checkRound(edited((d) => { d.recipients[0].address = '0x000000000000000000000000000000000000dEaD'; }), { prog, cfg }).some((e) => /excluded/.test(e)));
check('a non-checksummed address is caught', checkRound(edited((d) => { d.recipients[0].address = lc(d.recipients[0].address); }), { prog, cfg }).some((e) => /checksummed/.test(e)));
check('the payout wallet must be the treasury pay.mjs signs with', checkRound(doc, { prog, cfg, treasury: addr(0x1234) }).some((e) => /not the treasury/.test(e)) && checkRound(doc, { prog, cfg, treasury: TREASURY }).length === 0);
check('S-B6: pay.mjs refuses a round while no owner key is pinned (dry run too); scans from meta.awardedBlock', staticChecks(doc, { ...rewardsCfg, treasury: TREASURY }, { roundContext: { prog, cfg: cfgNoKey, sig: null } }).some((e) => /owner public key not pinned/.test(e)) && staticChecks(doc, { ...rewardsCfg, treasury: TREASURY }, { send: true, expectManifest: doc.manifest, roundContext: { prog, cfg: cfgNoKey, sig: null } }).some((e) => /owner public key not pinned/.test(e)) && payoutStartBlock(doc) === 130000000);
check('pay.mjs with the pinned key but no .sig refuses (dry run too)', staticChecks(doc, { ...rewardsCfg, treasury: TREASURY }, { roundContext: { prog, cfg, sig: null } }).some((e) => /owner signature: no signature file/.test(e)));
check('S-B4: an edited credit note in the file is caught', checkRound(edited((d) => { d.meta.credits[0].note = '<script>'; }), { prog, cfg }).some((e) => /note must be plain text/.test(e)));
check('pay.mjs with the real (pre-launch) program.json refuses a round', staticChecks(doc, rewardsCfg, { roundContext: loadRoundContext() }).some((e) => /pre-launch|changed since|not pinned/.test(e)));
check('pay.mjs loads the round context from the repo by default (no key pinned yet)', (() => { const c = loadRoundContext(); return c.cfg.maintainers.length > 0 && c.prog.program === 'break-leeway' && c.sig === null && c.cfg.ownerPublicKey === null; })());

/* ---------- owner signature: key file in the owner-key format ---------- */
const { publicKey, privateKey } = owner;
const keyFile = path.join(tmp, 'owner-key.json');
{
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const k = crypto.scryptSync('correct horse battery'.normalize('NFKC'), salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([cipher.update(privateKey.export({ format: 'der', type: 'pkcs8' })), cipher.final()]);
  fs.writeFileSync(keyFile, JSON.stringify({ v: 1, alg: 'ed25519', publicKey: publicKeyB64(publicKey), kdf: { name: 'scrypt', N: 2 ** 15, r: 8, p: 1, salt: salt.toString('base64') }, cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ct.toString('base64') } }));
}
check('the owner key file (leeway-mcp owner-key init format) unlocks with the passphrase and refuses a wrong one', publicKeyB64(unlockOwnerKeyFile(keyFile, 'correct horse battery')) === pub && throws(() => unlockOwnerKeyFile(keyFile, 'nope nope nope'), /wrong passphrase/));
const roundFile = path.join(roundsDir, 'round-1.json');
fs.writeFileSync(roundFile, stableJson(doc));
const sig = signRound(doc, unlockOwnerKeyFile(keyFile, 'correct horse battery'), { now: () => 1800000000000 });
fs.writeFileSync(sigFileOf(roundFile), stableJson(sig));
check('the signature verifies for the owner public key', sig.alg === 'ed25519' && sig.manifest === doc.manifest && verifyRoundSignature(doc, sig, pub).ok);
check('another key, an edited manifest, or a signature over another manifest fail', !verifyRoundSignature(doc, sig, publicKeyB64(crypto.generateKeyPairSync('ed25519').publicKey)).ok && !verifyRoundSignature(edited((d) => { d.meta.round.end = '2027-02-28T00:00:00Z'; }), sig, pub).ok && !verifyRoundSignature(doc, { ...sig, sig: Buffer.from('00'.repeat(64), 'hex').toString('base64') }, pub).ok);
check('an RSA key or garbage is not accepted as the owner key', !verifyRoundSignature(doc, sig, 'not-a-key').ok && !verifyRoundSignature(doc, sig, publicKeyB64(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey)).ok);
check('signing a manifest whose hash does not match its content is refused', throws(() => signRound({ ...doc, manifest: 'a'.repeat(64) }, privateKey), /rebuild/));
check('pay.mjs --send with the owner key (pinned in config, or --owner-pubkey) and the .sig passes; a wrong key fails', staticChecks(doc, { ...rewardsCfg, treasury: TREASURY }, { send: true, expectManifest: doc.manifest, roundContext: { prog, cfg, sig } }).length === 0 && staticChecks(doc, { ...rewardsCfg, treasury: TREASURY }, { roundContext: { prog, cfg, sig } }).length === 0 && staticChecks(doc, { ...rewardsCfg, treasury: TREASURY }, { send: true, expectManifest: doc.manifest, ownerPubkey: pub, roundContext: { prog, cfg: cfgNoKey, sig } }).length === 0 && staticChecks(doc, { ...rewardsCfg, treasury: TREASURY }, { send: true, expectManifest: doc.manifest, ownerPubkey: publicKeyB64(crypto.generateKeyPairSync('ed25519').publicKey), roundContext: { prog, cfg, sig } }).some((e) => /owner signature/.test(e)));

/* ---------- verify a committed file, hash chain across rounds ---------- */
const v1 = verifyRoundFile(roundFile, { prog, cfg, ownerPubkey: pub, treasury: TREASURY });
check('verify: schema, amounts, chain to genesis and the owner signature all pass', v1.ok && v1.signed === true && v1.checks.every((c) => c.ok === true), v1.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('; '));
const v1u = verifyRoundFile(roundFile, { prog, cfg: cfgNoKey });
check('S-B6: verify without a pinned owner key fails (never an "unsigned ok")', !v1u.ok && v1u.signed === false && v1u.checks.some((c) => c.ok === false && /owner public key not pinned/.test(c.detail)));
check('verify uses the key pinned in config.json by default', verifyRoundFile(roundFile, { prog, cfg }).signed === true);
const doc2 = buildRound({ input: { round: { id: 'round-2', start: '2027-03-01T00:00:00Z', end: '2027-03-31T00:00:00Z' }, awards: [{ advisory: 'GHSA-aaaa-bbbb-cccc', severity: 'medium', handle: '@dave', wallet: R3 }] }, prog, cfg, awardedBlock: 130500000 });
const round2 = path.join(roundsDir, 'round-2.json');
fs.writeFileSync(round2, stableJson(doc2));
const listingOpts = { generatedAt: '2027-04-01T00:00:00.000Z', journals: (id) => (id === 'round-1' ? [{ address: R1, amount: '1', txHash: '0x' + 'ab'.repeat(32), at: 'x' }] : []), prog, cfg, treasury: TREASURY };
check('S-B1: publish refuses while a committed round is unsigned', throws(() => buildRoundsListing(roundsDir, listingOpts), /round-2\.json does not verify/));
fs.writeFileSync(sigFileOf(round2), stableJson(signRound(doc2, privateKey)));
check('round 2 chains to round 1', doc2.prevManifest === doc.manifest && verifyRoundChain(round2).every((c) => c.ok));
fs.writeFileSync(roundFile, stableJson(edited((d) => { d.recipients[0].handle = '@mallory'; })));
check('editing round 1 after round 2 breaks the chain', verifyRoundChain(round2).some((c) => c.ok === false) && !verifyRoundFile(roundFile, { prog, cfg, ownerPubkey: pub }).ok);
fs.writeFileSync(roundFile, stableJson(doc));
check('a tampered .sig is reported by verify', (() => { fs.writeFileSync(sigFileOf(roundFile), stableJson({ ...sig, manifest: 'b'.repeat(64) })); const r = verifyRoundFile(roundFile, { prog, cfg, ownerPubkey: pub }); fs.writeFileSync(sigFileOf(roundFile), stableJson(sig)); return !r.ok && r.signed === false; })());

/* ---------- site listing ---------- */
const listing = buildRoundsListing(roundsDir, listingOpts);
check('the public listing has every verified round in order with window, manifest chain, awards (handle, tier, advisory), signer and payments', listing.rounds.length === 2 && listing.rounds[0].id === 'round-1' && listing.rounds[1].prevManifest === doc.manifest && listing.rounds[0].signed === true && listing.rounds[0].signer === pub && listing.rounds[1].signed === true && listing.rounds[0].awards.length === 3 && listing.rounds[0].awards.every((a) => a.handle && a.severity && a.advisory && a.tokens) && listing.rounds[0].paid.length === 1 && listing.rounds[0].totalTokens === '710000');
check('the listing names no private field (no email, no report text)', !/email|report\b|telegram/i.test(JSON.stringify(listing)));
// S-B1: a tampered manifest with a .sig from another key, a handle edited after the build, an unpinned key: nothing published
{
  const mallory = crypto.generateKeyPairSync('ed25519');
  const t = structuredClone(doc); t.recipients[1].awards[0].tokens = '900000'; t.recipients[1].amount = (710000n * T).toString(); t.total = (BigInt(t.total) - 210000n * T + 710000n * T).toString();
  const t2 = { ...t, manifest: manifestOf(t) };
  fs.writeFileSync(roundFile, stableJson(t2)); fs.writeFileSync(sigFileOf(roundFile), stableJson(signRound(t2, mallory.privateKey)));
  const tampered = throws(() => buildRoundsListing(roundsDir, listingOpts), /round-1\.json does not verify/);
  const h = structuredClone(doc); h.recipients[0].handle = '@alice](https://phish.example) <script>'; const h2 = { ...h, manifest: manifestOf(h) };
  fs.writeFileSync(roundFile, stableJson(h2)); fs.writeFileSync(sigFileOf(roundFile), stableJson(signRound(h2, privateKey)));
  const handle = throws(() => buildRoundsListing(roundsDir, listingOpts), /round-1\.json does not verify/);
  fs.writeFileSync(roundFile, stableJson(doc)); fs.writeFileSync(sigFileOf(roundFile), stableJson(sig));
  check('S-B1: publish verifies every round against the pinned owner key: a tampered amount signed by another key, and a handle edited after signing, publish nothing', tampered && handle && throws(() => buildRoundsListing(roundsDir, { ...listingOpts, cfg: cfgNoKey }), /owner public key not pinned/) && buildRoundsListing(roundsDir, listingOpts).rounds.length === 2);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} round check(s) failed` : '\nall Break Leeway round checks passed');
process.exit(failed ? 1 : 0);
