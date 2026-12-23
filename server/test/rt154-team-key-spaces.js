// 1.5.4 red team (round 1, 39 variant): one Ed25519 key registered twice must never count as two approvers. The 1.5.4 fix
// refuses a non-canonical DER encoding, but parsePublic() trims the text while parseRegistry() compares the raw strings:
// the same canonical key with a space (or a newline) before or after it passes as a second approver, and one private key
// then meets a 2-of-N quorum alone. Own code. Offline, temp state, throwaway keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt154-team-spaces-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_HOME') process.env[k] = '';
const gen = () => crypto.generateKeyPairSync('ed25519');
const owner = gen(), alice = gen(), carol = gen();
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const file = path.join(dir, 'approvers.json');
const approvers = [
  { id: 'alice', name: 'Alice', publicKey: spki(alice) },
  { id: 'bob', name: 'Bob', publicKey: `${spki(alice)} ` }, // alice's own key, with a trailing space
  { id: 'carol', name: 'Carol', publicKey: spki(carol) },
];
fs.writeFileSync(file, JSON.stringify({ approvers }));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: spki(owner),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_APPROVERS_FILE: file, LEEWAY_TEAM_GRANTS: 'preview', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_SANCTIONS: 'off',
});
globalThis.fetch = (url) => Promise.reject(new Error(`network disabled in this test: ${url}`));
const T = await import('../src/team.js');
const G = await import('../src/teamgrants.js');

let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };

for (const v of [` ${spki(alice)}`, `${spki(alice)} `, `${spki(alice)}\n`]) {
  const r = T.parseRegistry(JSON.stringify({ approvers: [approvers[0], { ...approvers[0], id: 'bob', publicKey: v }] }));
  check(`39 variant: the same key with surrounding whitespace (${JSON.stringify(v.replace(/[A-Za-z0-9+/=]+/, 'KEY'))}) is refused as a shared key`, r.errors.some((e) => /share one public key/.test(e)), r.errors);
}
// end to end: if the registry passes, one private key votes as alice and as bob on a 2-of-N team grant
let outcome = 'roster refused';
try {
  T.initRoster({ quorum: 'default=2', signer: owner.privateKey });
  const p = G.proposeTeamGrant('grant', { counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 40, hours: 2 }, { proposer: 'alice', by: 'cli:alice' });
  G.voteTeamGrant(p.id, 'approve', { approver: 'alice', signer: alice.privateKey, by: 'cli:alice' });
  const vote = G.signTeamGrantVote(alice.privateKey, 'bob', 'grant', p.id, p.record, p.ref, 'approve'); // alice's key, as bob
  const r = G.voteTeamGrant(p.id, 'approve', { approver: 'bob', vote, by: 'remote:bob' });
  outcome = JSON.stringify({ status: r?.status ?? r?.proposal?.status, approvedBy: r?.approved_by ?? r?.proposal?.approved_by });
} catch (e) { outcome = `refused: ${e.message.slice(0, 160)}`; }
check('39 variant: one private key cannot meet a 2-of-N quorum as alice and as "bob"', !/approved|active/.test(outcome), outcome);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
