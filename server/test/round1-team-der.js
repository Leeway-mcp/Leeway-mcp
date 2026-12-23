// Break Leeway round 1 regression test (39): one Ed25519 key registered twice, once in canonical SPKI DER and once with a
// BER long-form length, must not pass the registry as two approvers. A non-canonical encoding is refused; the same key in
// canonical form twice is still caught as a shared key. Own code. Offline, temp state, throwaway keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-der-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_HOME') process.env[k] = '';
const gen = () => crypto.generateKeyPairSync('ed25519');
const owner = gen(), alice = gen(), carol = gen();
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' });
const b64 = (b) => Buffer.from(b).toString('base64');
const longForm = (der) => Buffer.concat([Buffer.from([0x30, 0x81, der[1]]), der.subarray(2)]); // same key, BER length
const approvers = [
  { id: 'alice', name: 'Alice', publicKey: b64(spki(alice)) },
  { id: 'bob', name: 'Bob', publicKey: b64(longForm(spki(alice))) },
  { id: 'carol', name: 'Carol', publicKey: b64(spki(carol)) },
];
const file = path.join(dir, 'approvers.json');
fs.writeFileSync(file, JSON.stringify({ approvers }));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: b64(spki(owner)),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_APPROVERS_FILE: file, LEEWAY_TEAM_GRANTS: 'preview', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_SANCTIONS: 'off',
});
const T = await import('../src/team.js');

let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };

check('control: BER long form decodes to the same key (the encodings differ)', crypto.createPublicKey({ key: longForm(spki(alice)), format: 'der', type: 'spki' }).export({ format: 'der', type: 'spki' }).equals(spki(alice)) && approvers[0].publicKey !== approvers[1].publicKey);
const long = T.parseRegistry(JSON.stringify({ approvers }));
check('39: the registry refuses the non-canonical key of bob', long.errors.some((e) => /bob/.test(e) && /canonical/.test(e)), long.errors);
check('39: and bob is not an approver', !long.approvers.some((a) => a.id === 'bob'), long.approvers.map((a) => a.id));
const twice = T.parseRegistry(JSON.stringify({ approvers: [approvers[0], { ...approvers[0], id: 'bob' }] })).errors;
check('control: the same canonical key twice is still refused as a shared key', twice.some((e) => /share one public key/.test(e)), twice);
const fine = T.parseRegistry(JSON.stringify({ approvers: [approvers[0], approvers[2]] }));
check('control: canonical keys of two people pass', fine.errors.length === 0 && fine.approvers.length === 2, fine.errors);
let roster = null;
try { T.initRoster({ quorum: 'default=2', signer: owner.privateKey }); roster = 'initialised'; } catch (e) { roster = `refused: ${e.message.slice(0, 160)}`; }
check('39: a roster with the duplicate key in long form cannot be initialised', roster.startsWith('refused'), roster);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} canonical key check(s) failed` : '\nall canonical approver key checks passed');
process.exit(failed ? 1 : 0);
