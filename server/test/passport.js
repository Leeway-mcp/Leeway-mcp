// Agent Passport (docs/PASSPORT.md, src/passport.js, src/passport-core.js). Offline, a scratch HOME and state folder, a
// scratch owner key (never the real one):
//   - the format: canonical JSON, the lp1_ token (strict, canonical, at most 2000 characters), links and files as input;
//   - issue: owner key required, the environment limits and the policy file's budgets on the card, a passport_issued
//     ledger entry before the file is stored, refused on a broken ledger, --days 1..30;
//   - verify: valid; tampered (a limit, the policy hash, the token), expired, not yet valid, longer than 30 days, wrong key
//     (another owner, an expected key that differs), stale (the machine reports another policy hash: "the owner has
//     changed the policy since"), pinned ("same owner as before");
//   - Node crypto and WebCrypto give the same verdict on 120 random passports and their tampered copies;
//   - the CLI: issue only from a terminal with the passphrase, show (stale after a limit change), verify (offline, also
//     with a broken local config), --key, --json, a link;
//   - the settings: LEEWAY_PASSPORT_DIR and LEEWAY_PASSPORT_HEADER are env-only, an invalid header value stops the CLI.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-passport-'));
const home = path.join(dir, 'home');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming')]) fs.mkdirSync(d, { recursive: true });
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
const policyFile = path.join(dir, 'leeway.policy.json');
fs.writeFileSync(policyFile, JSON.stringify({ version: 2, rules: [
  { name: 'api-weekly', when: { action: 'x402' }, effect: 'allow', budget: { weekly_usd: 20, per: 'counterparty', over: 'needs_approval' } },
  { name: 'daily-ceiling', effect: 'allow', budget: { daily_usd: 40, over: 'deny' } },
  { name: 'no-saturday', when: { days: ['sat'] }, effect: 'deny' },
] }, null, 2));
const ENV = {
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_PASSPORT_DIR: path.join(dir, 'passport'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'),
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,base',
  LEEWAY_DAILY_LIMIT_USD: '30', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '0.5',
  LEEWAY_DENYLIST: 'evil.example,bad.example', LEEWAY_POLICY_FILE: policyFile, LEEWAY_RADAR: 'off', LEEWAY_ONCHAIN_LIMITS: 'off',
};
Object.assign(process.env, ENV);

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re.test(e.message); } };
const clone = (x) => JSON.parse(JSON.stringify(x));

const PASS = 'correct horse battery staple';
const core = await import('../src/passport-core.js');
const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const P = await import('../src/passport.js');
const { initWallet } = await import('../src/wallet.js');
const node = P.nodeAdapters;
const web = core.webCryptoAdapters((globalThis.crypto ?? crypto.webcrypto).subtle); // Node 18 has no global crypto

/* ---------------- the format ---------------- */
check('canonical JSON sorts keys, drops undefined, keeps array order', core.canonicalize({ b: 1, a: [3, { d: undefined, c: 'x' }] }) === '{"a":[3,{"c":"x"}],"b":1}');
check('canonical JSON refuses non-finite numbers', (() => { try { core.canonicalize({ a: Infinity }); return false; } catch { return true; } })());
check('base64url round trip, non-canonical text refused', core.b64urlEncode(core.b64urlDecode('AQID')) === 'AQID' && (() => { try { core.b64urlDecode('AQJ'); return false; } catch { return true; } })());

/* ---------------- before an owner key ---------------- */
check('no owner key: building a passport is refused', await rejects(P.buildPassport({}), /needs an owner key/));
check('issuePassport without the unlocked owner key is refused and writes nothing', await rejects(P.issuePassport({}), /needs the owner key/) && !fs.existsSync(ENV.LEEWAY_PASSPORT_DIR));
check('--days must be 1 to 30', [0, 31, 'x', '7.5', -1].every((d) => { try { P.parseDays(d); return false; } catch (e) { return /1 to 30 days/.test(e.message); } }) && P.parseDays('30') === 30 && P.parseDays() === 7);

/* ---------------- issue ---------------- */
const { publicKey } = owner.initOwnerKey(PASS);
const ownerKey = owner.unlockOwnerKey(PASS);
const FP = owner.ownerKeyFingerprint(publicKey);
initWallet();
const walletAddr = (await (await import('viem/accounts')).privateKeyToAccount(JSON.parse(fs.readFileSync(ENV.LEEWAY_AGENT_KEY_FILE, 'utf8')).privateKey).address).toLowerCase();
policy.record({ valueUsd: 0.25, counterparty: 'api.example.com', memo: 'one' });
const NOW = Date.now();
const issued = await P.issuePassport({ signer: ownerKey, days: 7, label: 'Research \u202Ebot\u200B', now: NOW });
const env1 = issued.envelope, p1 = env1.passport;
check('issue writes LEEWAY_PASSPORT_DIR/<agent>.json with {passport, signature}', issued.file === path.join(ENV.LEEWAY_PASSPORT_DIR, 'default.json') && JSON.stringify(JSON.parse(fs.readFileSync(issued.file, 'utf8'))) === JSON.stringify(env1) && Object.keys(env1).sort().join() === 'passport,signature');
check('it names the owner key, the agent, the version and the times (7 days, to the second)', p1.owner.public_key === publicKey && p1.agent.id === 'default' && p1.agent.mode === 'single-agent' && p1.leeway.version === JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
  && Date.parse(p1.expires_at) - Date.parse(p1.issued_at) === 7 * 86400_000 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(p1.issued_at) && /^lp_[0-9a-f]{16}$/.test(p1.id) && /^[A-Za-z0-9_-]{22}$/.test(p1.nonce));
check('the label is cleaned: bidi and zero-width characters dropped', p1.agent.label === 'Research bot', JSON.stringify(p1.agent.label));
const L = p1.limits;
check('the limits are the environment ones: $5 per payment, $30 a day, refused above $100, approval above the $0.5 micro-allowance', L.per_payment_usd === 5 && L.daily_usd === 30 && L.hard_cap_usd === 100 && L.micro_allowance_usd === 0.5 && L.approval.above_usd === 0.5 && L.approval.denied_above_usd === 100 && L.approval.every_payment === true && L.approval.new_recipient === 'off', JSON.stringify(L));
check('the policy file\'s budget rules are on the card (weekly per counterparty, a daily ceiling), its sha256 and rule count too', L.budgets.length === 2 && L.budgets[0].rule === 'api-weekly' && L.budgets[0].weekly_usd === 20 && L.budgets[0].window === 'calendar' && L.budgets[0].per.join() === 'counterparty' && L.budgets[1].daily_usd === 40 && L.budgets[1].over === 'deny'
  && L.policy_file.rules === 3 && L.policy_file.sha256 === policy.activePolicyFile().doc.sha256, JSON.stringify(L.budgets));
check('chains and assets: the execution chains with their pinned x402 asset; the denylist as a count', L.chains.join() === 'base-sepolia,base' && L.assets['base-sepolia'] === 'USDC' && L.assets.base === 'USDC' && L.denylist === 2 && L.allowlist === 0);
check('the setup: tool profile, can pay, isolation as doctor reports it (no signal here), owner trust', typeof p1.setup.profile === 'string' && p1.setup.execution === true && core.ISOLATION.includes(p1.setup.isolation) && p1.setup.isolation_detail.length > 0 && p1.setup.team === false, JSON.stringify(p1.setup));
check('the wallet: the agent address, full (the card shows it short)', p1.wallets.length === 1 && p1.wallets[0] === walletAddr && core.shortAddress(p1.wallets[0]) === `${walletAddr.slice(0, 6)}…${walletAddr.slice(-4)}`);
check('no Owner Console in this version: machine is null', p1.machine === null);
check('policy_hash is the hash of the signed limits, and of what this machine reports now', p1.policy_hash === await core.policyHash(L, node.sha256Hex) && p1.policy_hash === await P.currentPolicyHash());
const ledgerLines = () => fs.readFileSync(ENV.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const rec = ledgerLines().filter((e) => e.kind === 'passport_issued');
check('a passport_issued entry: id, hash of the signed bytes, policy hash, expiry, owner fingerprint', rec.length === 1 && rec[0].passport === p1.id && rec[0].passportHash === await core.passportHash(p1, node.sha256Hex) && rec[0].policyHash === p1.policy_hash && rec[0].expiresAt === p1.expires_at && rec[0].owner === FP && issued.ledgerEntry === rec[0].seq);
check('the ledger still verifies, and the entry counts no spend', policy.verifyLedger().ok && policy.ledgerPassportIssued(p1.id)?.seq === rec[0].seq && policy.report({ days: 1 }).spentUsd === 0.25);
check('the token is lp1_, at most 2000 characters, and the link opens the Mini App verify view', issued.token.startsWith('lp1_') && issued.token.length <= core.MAX_TOKEN && issued.link === core.VERIFY_BASE + issued.token, issued.token.length);
console.log(`  (token: ${issued.token.length} characters)`);
const dec = core.decodeToken(issued.token);
check('the token decodes to the same envelope', JSON.stringify(dec) === JSON.stringify(JSON.parse(core.canonicalize(env1))));

/* ---------------- verify ---------------- */
const V = (input, o = {}) => core.verifyPassport(input, { now: NOW + 60_000, ...node, ...o });
const r1 = await V(issued.token);
check('the token verifies: valid, signed by the owner key, policy hash consistent', r1.verdict === 'valid' && r1.ok && r1.fingerprint === FP && r1.checks.find((c) => c.id === 'signature').status === 'pass' && r1.checks.find((c) => c.id === 'policy_hash').status === 'pass', JSON.stringify(r1.checks));
check('without a machine report the result says the policy was not checked against the machine', r1.checks.find((c) => c.id === 'machine').status === 'skip' && /may have changed/.test(r1.checks.find((c) => c.id === 'machine').detail));
check('the result carries what is proven and what is not, word for word', r1.proven === core.PROVEN && r1.not_proven === core.NOT_PROVEN && /same OS user/.test(core.NOT_PROVEN.join(' ')) && !/guarantee|certif|partner/i.test([...core.PROVEN, ...core.NOT_PROVEN].join(' ')));
check('a link and the .json file verify the same way', (await V(issued.link)).verdict === 'valid' && (await V(`look: ${issued.link}`)).verdict === 'valid' && (await V(fs.readFileSync(issued.file, 'utf8'))).verdict === 'valid');
const pinned = await V(issued.token, { pinned: [FP.replace(/:/g, '').toLowerCase()] });
check('pinned before on this device: "same owner as before"', pinned.pin === 'pinned' && /same owner as before/.test(pinned.checks.find((c) => c.id === 'pin').detail) && r1.pin === 'new');
check('expected key: the fingerprint (any form) or the public key passes', (await V(issued.token, { expectKey: FP })).verdict === 'valid' && (await V(issued.token, { expectKey: publicKey })).verdict === 'valid');

const tamper = async (fn) => { const e = clone(env1); fn(e.passport, e); return V(e); };
const t1 = await tamper((p) => { p.limits.daily_usd = 3000; });
check('tampered: a raised daily limit breaks the signature (invalid)', t1.verdict === 'invalid' && t1.checks.find((c) => c.id === 'signature')?.status === 'fail');
const t2 = await tamper(async (p) => { p.limits.daily_usd = 3000; });
const t3e = clone(env1); t3e.passport.limits.daily_usd = 3000; t3e.passport.policy_hash = await core.policyHash(t3e.passport.limits, node.sha256Hex);
const t3 = await V(t3e);
check('tampered: limits and a recomputed policy hash still break the signature', t2.verdict === 'invalid' && t3.verdict === 'invalid' && t3.checks.find((c) => c.id === 'signature')?.status === 'fail');
const t4 = await tamper((p) => { p.wallets = ['0x' + '11'.repeat(20)]; });
const t5 = await tamper((p) => { p.expires_at = new Date(Date.parse(p.expires_at) + 86400_000).toISOString().replace('.000Z', 'Z'); });
const t6 = await tamper((p) => { p.setup.isolation = 'container'; });
check('tampered: the wallet, the expiry, the isolation line: invalid', [t4, t5, t6].every((r) => r.verdict === 'invalid'));
const t7 = await tamper((p) => { p.extra = 1; });
check('an unknown field is refused as malformed (strict shape)', t7.verdict === 'invalid' && t7.checks[0].id === 'format');
const flip = issued.token.slice(0, 40) + (issued.token[40] === 'A' ? 'B' : 'A') + issued.token.slice(41);
check('a token with one character changed is invalid', (await V(flip)).verdict === 'invalid');
const zlib = await import('node:zlib');
const canonBytes = Buffer.from(core.canonicalize(env1));
const viaZlib = core.TOKEN_PREFIX + zlib.deflateRawSync(canonBytes, { level: 9, dictionary: core.tokenDictionary() }).toString('base64url');
check('the token inflates with zlib and the lp1 dictionary to the canonical envelope', zlib.inflateRawSync(Buffer.from(issued.token.slice(4), 'base64url'), { dictionary: core.tokenDictionary() }).equals(canonBytes));
const reEnc = core.TOKEN_PREFIX + Buffer.from(core.deflateRawDict(Buffer.from(JSON.stringify(env1, null, 1)))).toString('base64url');
const rz = await V(viaZlib), rr = await V(reEnc);
check('a token that is not the canonical encoding is refused (other compressor output, pretty JSON)', rz.verdict === 'invalid' && /canonical/.test(rz.checks[0].detail) && rr.verdict === 'invalid' && /canonical/.test(rr.checks[0].detail), rz.checks[0].detail);
const cut = issued.token.slice(0, Math.floor(issued.token.length * 0.6));
check('a token cut short is invalid', (await V(cut)).verdict === 'invalid');
check('a token above 2000 characters is refused', (await V('lp1_' + 'A'.repeat(2100))).verdict === 'invalid');
check('garbage, an empty string and a wrong prefix are invalid (never a throw)', (await V('hello')).verdict === 'invalid' && (await V('')).verdict === 'invalid' && (await V('lp2_AAAA')).verdict === 'invalid' && (await V({})).verdict === 'invalid');

const exp = await V(issued.token, { now: Date.parse(p1.expires_at) + 1000 });
check('after expires_at: expired, with the time', exp.verdict === 'expired' && !exp.ok && /expired at/.test(exp.checks.find((c) => c.id === 'time').detail));
const early = await V(issued.token, { now: Date.parse(p1.issued_at) - 3600_000 });
check('an hour before issued_at (past the 5 min clock skew): not yet valid', early.verdict === 'not-yet-valid');
check('within the clock skew: valid', (await V(issued.token, { now: Date.parse(p1.issued_at) - 60_000 })).verdict === 'valid');

// another owner: a well-formed passport signed by someone else's key
const other = crypto.generateKeyPairSync('ed25519');
const otherPub = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const foreign = clone(p1); foreign.owner.public_key = otherPub;
const foreignEnv = core.envelopeOf(foreign, crypto.sign(null, Buffer.from(core.signingBytes(foreign)), other.privateKey).toString('base64'));
const f1 = await V(foreignEnv);
check('another owner key: the signature verifies, the fingerprint is theirs, not pinned', f1.verdict === 'valid' && f1.fingerprint !== FP && f1.pin === 'new');
const f2 = await V(foreignEnv, { expectKey: FP });
check('wrong key: expecting this owner\'s key, a passport by another key is invalid', f2.verdict === 'invalid' && f2.checks.find((c) => c.id === 'owner_key')?.status === 'fail');
const swapped = clone(env1); swapped.passport.owner.public_key = otherPub;
check('wrong key: this owner\'s signature with another public key in the card is invalid', (await V(swapped)).verdict === 'invalid');
const long = clone(p1); long.expires_at = new Date(Date.parse(long.issued_at) + 31 * 86400_000).toISOString().replace('.000Z', 'Z');
const longR = await V(core.envelopeOf(long, owner.signAsOwner ? crypto.sign(null, Buffer.from(core.signingBytes(long)), ownerKey).toString('base64') : ''));
check('signed by the owner but valid for more than 30 days: invalid', longR.verdict === 'invalid' && /more than 30 days/.test(longR.checks.find((c) => c.id === 'time')?.detail));

const sameHash = await V(issued.token, { machine: { same: true, policy_hash: p1.policy_hash, source: 'the console' } });
check('the machine reports the same policy: valid, and the result says so', sameHash.verdict === 'valid' && sameHash.stale === false && /the same policy is in force now \(from the console\)/.test(sameHash.checks.find((c) => c.id === 'machine').detail));
const stale = await V(issued.token, { machine: { same: true, policy_hash: 'ab'.repeat(32) } });
check('stale: the machine reports another policy hash: "the owner has changed the policy since"', stale.verdict === 'stale' && !stale.ok && stale.stale === true && /the owner has changed the policy since this passport was issued/.test(stale.checks.find((c) => c.id === 'machine').detail));
const otherMachine = await V(issued.token, { machine: { id: 'x'.repeat(22), policy_hash: 'ab'.repeat(32) } });
check('a report from another machine is not compared (no machine on this passport)', otherMachine.verdict === 'valid' && otherMachine.checks.find((c) => c.id === 'machine').status === 'skip');

/* ---------------- Node crypto and WebCrypto agree (randomized) ---------------- */
const rnd = (n) => crypto.randomInt(n);
const pick = (a) => a[rnd(a.length)];
const keys = Array.from({ length: 6 }, () => crypto.generateKeyPairSync('ed25519'));
let same = 0, total = 0, mism = [];
for (let i = 0; i < 120; i++) {
  const k = pick(keys);
  const p = clone(p1);
  p.owner.public_key = k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  p.id = `lp_${crypto.randomBytes(8).toString('hex')}`; p.nonce = crypto.randomBytes(16).toString('base64url');
  const iat = Math.floor((NOW - rnd(40 * 86400) * 1000) / 1000) * 1000;
  p.issued_at = new Date(iat).toISOString().replace('.000Z', 'Z'); p.expires_at = new Date(iat + (1 + rnd(30)) * 86400_000).toISOString().replace('.000Z', 'Z');
  p.agent.label = pick([null, 'Bot', 'Ресерч бот', 'agent \u00e9t\u00e9', 'x'.repeat(40)]);
  p.limits.per_payment_usd = rnd(1000) / 10; p.limits.daily_usd = rnd(100000) / 100; p.limits.denylist = rnd(50);
  p.limits.budgets = p.limits.budgets.slice(0, rnd(3));
  p.wallets = Array.from({ length: rnd(4) }, () => '0x' + crypto.randomBytes(20).toString('hex'));
  p.setup.isolation = pick(core.ISOLATION);
  p.policy_hash = await core.policyHash(p.limits, node.sha256Hex);
  const e = core.envelopeOf(p, crypto.sign(null, Buffer.from(core.signingBytes(p)), k.privateKey).toString('base64'));
  const variants = [e];
  const t = clone(e); t.passport.limits.hard_cap_usd += 1; variants.push(t);
  const s2 = clone(e); const sb = Buffer.from(s2.signature, 'base64'); sb[rnd(64)] ^= 1 << rnd(8); s2.signature = sb.toString('base64'); variants.push(s2);
  const ph = clone(e); ph.passport.policy_hash = 'f'.repeat(64); variants.push(ph);
  for (const v of variants) {
    const machine = rnd(3) === 0 ? { same: true, policy_hash: rnd(2) ? v.passport.policy_hash : 'e'.repeat(64) } : null;
    const a = await core.verifyPassport(core.encodeToken(v), { now: NOW, ...node, machine });
    const b = await core.verifyPassport(core.encodeToken(v), { now: NOW, ...web, machine });
    total++;
    if (a.verdict === b.verdict && JSON.stringify(a.checks) === JSON.stringify(b.checks)) same++; else mism.push([a.verdict, b.verdict]);
  }
}
check(`Node crypto and WebCrypto: the same verdict and checks on 120 random passports and 3 tampered copies of each (${total})`, same === total && total === 480, JSON.stringify(mism.slice(0, 3)));

/* ---------------- broken ledger: nothing is issued ---------------- */
{
  const lines = fs.readFileSync(ENV.LEEWAY_LEDGER_LOG, 'utf8');
  const code = `const P = await import(${JSON.stringify(pathToFileURL(path.join(root, 'src', 'passport.js')).href)}); const O = await import(${JSON.stringify(pathToFileURL(path.join(root, 'src', 'owner.js')).href)});
    try { await P.issuePassport({ signer: O.unlockOwnerKey(process.env.PASS) }); console.log('ISSUED'); } catch (e) { console.log('REFUSED ' + e.message); }`;
  const bdir = path.join(dir, 'broken'); fs.mkdirSync(bdir);
  fs.writeFileSync(path.join(bdir, 'ledger.jsonl'), lines.replace('"valueUsd":0.25', '"valueUsd":0.15'));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, PASS, LEEWAY_LEDGER_LOG: path.join(bdir, 'ledger.jsonl'), LEEWAY_LEDGER: path.join(bdir, 'ledger.json'), LEEWAY_PASSPORT_DIR: path.join(bdir, 'passport') }, encoding: 'utf8', timeout: 60000 });
  check('a ledger whose hash chain does not verify: no passport is issued, nothing is stored', /REFUSED .*(does not verify|fails verification)/.test(r.stdout) && !fs.existsSync(path.join(bdir, 'passport')), r.stdout + r.stderr);
}

/* ---------------- CLI ---------------- */
const FAKE_TTY = pathToFileURL(path.join(root, 'test', 'fixtures', 'fake-tty.mjs')).href;
const cli = (args, extraEnv = {}, input = `${PASS}\n`, tty = false) => spawnSync(process.execPath, [...(tty ? ['--import', FAKE_TTY] : []), 'src/index.js', ...args], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8', input, timeout: 120000 });
const before = fs.readFileSync(issued.file, 'utf8');
const piped = cli(['passport', 'issue', '--days', '3']);
check('`passport issue` with piped stdin (no terminal) is refused and writes nothing', piped.status === 1 && /terminal/.test(piped.stderr) && fs.readFileSync(issued.file, 'utf8') === before, piped.stderr.slice(-300));
const noKey = cli(['passport', 'issue'], { LEEWAY_OWNER_KEY_FILE: path.join(dir, 'missing-owner.json') }, '', true);
check('`passport issue` without an owner key is refused', noKey.status === 1 && /needs an owner key/.test(noKey.stderr), noKey.stderr.slice(-300));
const badDays = cli(['passport', 'issue', '--days', '45'], {}, `${PASS}\n`, true);
check('`passport issue --days 45` is refused before the passphrase', badDays.status === 1 && /1 to 30 days/.test(badDays.stderr) && !/Owner passphrase/.test(badDays.stderr));
const wrongPass = cli(['passport', 'issue', '--days', '2'], {}, 'not the passphrase\n', true);
check('a wrong passphrase issues nothing', wrongPass.status === 1 && /wrong passphrase/.test(wrongPass.stderr) && fs.readFileSync(issued.file, 'utf8') === before, wrongPass.stderr.slice(-300));
const outFile = path.join(dir, 'card.json');
const iss = cli(['passport', 'issue', '--days', '2', '--label', 'Buyer', '--out', outFile], {}, `${PASS}\n`, true);
const shownFirst = iss.stdout.indexOf('About to sign') >= 0 && iss.stdout.indexOf('Per payment') >= 0 && /does not prove that the\s+limits hold/.test(iss.stdout.replace(/\n\s+/g, ' '));
check('`passport issue` on a terminal: shows the card and what it does not prove, then signs, records and prints the link', iss.status === 0 && shownFirst && /Issued lp_[0-9a-f]{16}/.test(iss.stdout) && /passport_issued/.test(iss.stdout) && /https:\/\/leeway\.icu\/app\/#\/passport\/verify\?p=lp1_/.test(iss.stdout) && fs.existsSync(outFile), iss.stdout + iss.stderr);
const env2 = JSON.parse(fs.readFileSync(outFile, 'utf8'));
check('the CLI passport: 2 days, the label, the same file in the folder and at --out', env2.passport.agent.label === 'Buyer' && Date.parse(env2.passport.expires_at) - Date.parse(env2.passport.issued_at) === 2 * 86400_000 && fs.readFileSync(issued.file, 'utf8') === fs.readFileSync(outFile, 'utf8'));
check('two passport_issued entries in the ledger now', ledgerLines().filter((e) => e.kind === 'passport_issued').length === 2);
const show = cli(['passport', 'show']);
check('`passport show`: Valid, checked against this machine\'s settings and the ledger record', show.status === 0 && /^Valid/.test(show.stdout) && /the same policy is in force now \(from the settings on this machine\)/.test(show.stdout) && /recorded in this ledger at entry/.test(show.stdout) && /What it does not prove/.test(show.stdout), show.stdout + show.stderr);
const link = cli(['passport', 'show', '--link']);
check('`passport show --link` prints the link only', link.status === 0 && link.stdout.trim() === core.linkOf(env2));
const staleShow = cli(['passport', 'show'], { LEEWAY_DAILY_LIMIT_USD: '45' });
check('after the owner raises the daily limit: `passport show` says stale, "the owner has changed the policy since", exit 1', staleShow.status === 1 && /^Stale/.test(staleShow.stdout) && /the owner has changed the policy since this passport was issued/.test(staleShow.stdout), staleShow.stdout);
const FPHEX = FP.replace(/:/g, '');
const vfile = cli(['passport', 'verify', outFile, '--key', FPHEX]);
check('`passport verify <file> --key <fingerprint>`: Valid, exit 0', vfile.status === 0 && /^Valid/.test(vfile.stdout) && /owner_key\s+signed by the owner key you expected/.test(vfile.stdout), vfile.stdout + vfile.stderr);
const vlink = cli(['passport', 'verify', core.linkOf(env2)]);
check('`passport verify <link>` without --key: Valid, and it says to compare the fingerprint', vlink.status === 0 && /compare the fingerprint above/.test(vlink.stdout));
const vwrong = cli(['passport', 'verify', outFile, '--key', owner.ownerKeyFingerprint(otherPub)]);
check('`passport verify --key <another key>`: Invalid, exit 1', vwrong.status === 1 && /^Invalid/.test(vwrong.stdout));
const tamperedFile = path.join(dir, 'tampered.json');
const te = clone(env2); te.passport.limits.per_payment_usd = 500; fs.writeFileSync(tamperedFile, JSON.stringify(te, null, 2));
const vt = cli(['passport', 'verify', tamperedFile, '--json']);
const vtj = (() => { try { return JSON.parse(vt.stdout); } catch { return null; } })();
check('`passport verify --json` on a tampered file: invalid, the signature check fails, exit 1', vt.status === 1 && vtj?.verdict === 'invalid' && vtj.checks.some((c) => c.id === 'signature' && c.status === 'fail'), vt.stdout.slice(0, 300));
const vbroken = cli(['passport', 'verify', outFile], { LEEWAY_DAILY_LIMIT_USD: 'abc', LEEWAY_PASSPORT_HEADER: 'maybe' });
check('`passport verify` needs no local configuration (a broken one does not stop it)', vbroken.status === 0 && /^Valid/.test(vbroken.stdout), vbroken.stderr.slice(-300));
const vlocal = cli(['passport', 'verify', outFile, '--local'], { LEEWAY_PER_TX_LIMIT_USD: '9' });
check('`passport verify --local` compares with this machine\'s settings: stale after a change', vlocal.status === 1 && /^Stale/.test(vlocal.stdout));
const badHeader = cli(['passport', 'show'], { LEEWAY_PASSPORT_HEADER: 'yes please' });
check('LEEWAY_PASSPORT_HEADER with an invalid value stops the CLI (configuration error)', badHeader.status === 1 && /LEEWAY_PASSPORT_HEADER="yes please" is invalid/.test(badHeader.stderr), badHeader.stderr.slice(-300));
const usage = cli(['passport', 'frobnicate']);
check('an unknown subcommand prints the usage', usage.status === 1 && /usage: leeway-mcp passport issue/.test(usage.stderr));
const help = cli(['passport', '--help']);
check('`passport --help` lists issue, show and verify', /passport issue \[--days 7\]/.test(help.stdout + help.stderr) && /verify <file\|link\|token>/.test(help.stdout + help.stderr));

/* ---------------- never throws (hands-on review 1.10, F4) ---------------- */
// The reviewer's fuzz crash inputs (file form, 5,000 and 9,000 nested arrays in limits.assets / machine.id): a RangeError
// came out of verifyPassport, which promises an invalid verdict for any input. Kept as regression vectors.
{
  const FZ = path.join(root, 'test', 'fixtures', 'passport-fuzz');
  const files = fs.readdirSync(FZ).filter((f) => /^verify-threw-\d+\.json$/.test(f)).sort();
  check('F4: the four fuzz crash inputs are here', files.length === 4, files.join(', '));
  for (const f of files) {
    const text = fs.readFileSync(path.join(FZ, f), 'utf8');
    let r = null, threw = null;
    try { r = await core.verifyPassport(text, { ...node, now: Date.parse('2026-12-25T12:00:00Z') }); } catch (e) { threw = e; }
    check(`F4: ${f} -> an invalid verdict, no throw (format: nested too deep)`, !threw && r?.verdict === 'invalid' && r.checks.some((c) => c.id === 'format' && c.status === 'fail' && /nested more than \d+ levels/.test(c.detail)), threw ? `${threw.name}: ${threw.message}` : JSON.stringify(r?.checks));
    let r2 = null, threw2 = null;
    try { r2 = await core.verifyPassport(JSON.parse(text), { ...node }); } catch (e) { threw2 = e; }
    check(`F4: ${f} as an object -> invalid, no throw`, !threw2 && r2?.verdict === 'invalid', threw2?.message);
  }
  const v = cli(['passport', 'verify', path.join(FZ, files[0]), '--json']);
  const vj = (() => { try { return JSON.parse(v.stdout); } catch { return null; } })();
  check('F4: `passport verify <crash file> --json` gives a verdict (invalid, exit 1), not "Maximum call stack size exceeded"', v.status === 1 && vj?.verdict === 'invalid' && !/Maximum call stack/.test(v.stdout + v.stderr), `${v.status} ${v.stderr.slice(0, 200)}`);

  // arrays (and objects) where the format wants a string are shape errors, never coerced with String()
  const bad = (mut) => { const e = clone(env2); mut(e.passport); return core.payloadProblems(e.passport); };
  const arrayCases = [
    ['limits.assets value [["USDC"]]', (p) => { p.limits.assets = { base: [['USDC']] }; }, /limits\.assets/],
    ['machine.id [["…22 chars…"]]', (p) => { p.machine = { id: [['m1Q2w3E4r5T6y7U8i9O0pA']], sign_pub: `B${'A'.repeat(86)}` }; }, /machine must be/],
    ['machine.sign_pub [["…87 chars…"]]', (p) => { p.machine = { id: 'm1Q2w3E4r5T6y7U8i9O0pA', sign_pub: [[`B${'A'.repeat(86)}`]] }; }, /machine must be/],
    ['limits.chains [["base"]]', (p) => { p.limits.chains = [['base']]; }, /limits\.chains/],
    ['limits.policy_file.sha256 [hex]', (p) => { p.limits.policy_file = { rules: 1, sha256: ['a'.repeat(64)] }; }, /limits\.policy_file/],
    ['owner.public_key [key]', (p) => { p.owner.public_key = [p.owner.public_key]; }, /owner must be/],
    ['limits.budgets entry a string', (p) => { p.limits.budgets = ['daily_usd']; }, /limits\.budgets\[0\]/],
  ];
  for (const [name, mut, re] of arrayCases) {
    let probs = null, threw = null;
    try { probs = bad(mut); } catch (e) { threw = e; }
    check(`F4: payloadProblems refuses ${name}`, !threw && probs.some((x) => re.test(x)), threw ? threw.message : JSON.stringify(probs));
  }
  // depth: a real passport is 5 levels deep; 12 is the cap, checked without recursion
  const deep = (n) => { let x = 'USDC'; for (let i = 0; i < n; i++) x = [x]; return x; };
  const dz = clone(env2); dz.passport.limits.assets = { base: deep(20000) };
  let dr = null, dthrew = null;
  try { dr = await core.verifyPassport(dz, { ...node }); } catch (e) { dthrew = e; }
  check('F4: 20,000 nested arrays as an object -> invalid, no throw', !dthrew && dr?.verdict === 'invalid', dthrew?.message);
  const wide = clone(env2); wide.passport.limits.assets = Object.fromEntries(Array.from({ length: 30000 }, (_, i) => [`c${i}`, 'USDC']));
  check('F4: 30,000 keys -> invalid, no throw', (await core.verifyPassport(wide, { ...node })).verdict === 'invalid');
  check('F4: the issued passport (5 levels deep) still verifies', (await core.verifyPassport(env2, { ...node })).verdict === 'valid');
  // an adapter that throws where nothing catches it: an invalid verdict, not a throw
  let ar = null, athrew = null;
  try { ar = await core.verifyPassport(env2, { verifyEd25519: node.verifyEd25519, sha256Hex: async () => { throw new RangeError('boom'); } }); } catch (e) { athrew = e; }
  check('F4: an exception inside the checks is an invalid verdict (format: could not be checked)', !athrew && ar?.verdict === 'invalid' && /could not be checked \(RangeError\)/.test(ar.checks[0]?.detail ?? ''), athrew?.message ?? JSON.stringify(ar?.checks));
  check('F4: verifyPassport without its adapters still throws (a programming error, not an input)', await rejects(core.verifyPassport(env2, {}), /needs verifyEd25519 and sha256Hex/));
  check('F4: base64 decoders refuse a non-string', (() => { try { core.b64decode([['AAAA']]); return false; } catch (e) { return /not canonical base64/.test(e.message); } })() && (() => { try { core.b64urlDecode({}); return false; } catch (e) { return /base64url/.test(e.message); } })());
}

/* ---------------- settings ---------------- */
const C = await import('../src/configfile.js');
const m = { LEEWAY_DAILY_LIMIT_USD: '30' };
const st = C.mergeConfig(m, { LEEWAY_PASSPORT_HEADER: 'on', LEEWAY_PASSPORT_DIR: path.join(dir, 'elsewhere') });
check('an untrusted config.env cannot turn the header on or move the passport folder', m.LEEWAY_PASSPORT_HEADER === undefined && m.LEEWAY_PASSPORT_DIR === undefined && st.ignored.map((x) => x.key).sort().join() === 'LEEWAY_PASSPORT_DIR,LEEWAY_PASSPORT_HEADER');
const m2 = {};
const st2 = C.mergeConfig(m2, { LEEWAY_PASSPORT_HEADER: 'on' }, { trusted: true });
check('a trusted config file cannot either (env-only)', m2.LEEWAY_PASSPORT_HEADER === undefined && st2.ignored.some((x) => x.key === 'LEEWAY_PASSPORT_HEADER'));
const { passportHeaderSetting } = await import('../src/config.js');
check('the header setting: off by default, on, off; anything else is an error', passportHeaderSetting({}).mode === 'off' && passportHeaderSetting({ LEEWAY_PASSPORT_HEADER: 'on' }).mode === 'on' && passportHeaderSetting({ LEEWAY_PASSPORT_HEADER: 'OFF' }).mode === 'off' && Boolean(passportHeaderSetting({ LEEWAY_PASSPORT_HEADER: '1' }).error));

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
