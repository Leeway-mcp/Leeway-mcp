// Leeway Verified verifier on hostile documents (Break Leeway Round 1, low-severity reports): a document field that is
// not a string never makes the verifier throw (it reports the document invalid), and nothing the checked document writes
// reaches the printed report as a control character. Offline, no state: only the verifier core and its formatter.
import { verify, formatResult } from '../src/verified-verify.js';
import * as core from '../src/verified-core.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const sig = { alg: 'Ed25519', value: 'AAAA', public_key: 'AAAA' };
const HOSTILE = '{"toString":1}';
// verify() takes the document as JSON text, as `leeway-mcp verified verify <file>` reads it
const run = async (text) => { try { return { r: await verify(text, { offline: true }) }; } catch (e) { return { threw: `${e.name}: ${e.message}` }; } };

/* ---------- report 10: a field that is an object with a non-callable toString ---------- */
const docs = {
  'statement ledger.head': `{"payload":{"type":"${core.STATEMENT_TYPE}","version":1,"ledger":{"seq":1,"head":${HOSTILE}}},"signature":${JSON.stringify(sig)}}`,
  'statement policy_file.sha256': `{"payload":{"type":"${core.STATEMENT_TYPE}","version":1,"policy_file":{"sha256":${HOSTILE},"rules":1}},"signature":${JSON.stringify(sig)}}`,
  'statement wallet_commitments[0]': `{"payload":{"type":"${core.STATEMENT_TYPE}","version":1,"subject":{"agent_id":"a","mode":"single-agent","wallet_commitments":[${HOSTILE}]}},"signature":${JSON.stringify(sig)}}`,
  'attestation ledger.head': `{"payload":{"type":"${core.ATTESTATION_TYPE}","version":1,"ledger":{"seq":1,"head":${HOSTILE}}},"signature":${JSON.stringify(sig)}}`,
  'attestation policy.statement.id': `{"payload":{"type":"${core.ATTESTATION_TYPE}","version":1,"policy":{"statement":{"id":${HOSTILE},"hash":"${'0'.repeat(64)}","seq":1}}},"signature":${JSON.stringify(sig)}}`,
  'key document id': `{"payload":{"type":"${core.KEYS_TYPE}","version":1,"id":${HOSTILE}},"signature":${JSON.stringify(sig)}}`,
  'key document signature.value': `{"payload":{"type":"${core.KEYS_TYPE}","version":1},"signature":{"alg":"Ed25519","value":${HOSTILE},"public_key":"AAAA"}}`,
};
for (const [what, text] of Object.entries(docs)) {
  const { r, threw } = await run(text);
  check(`a hostile ${what} is reported invalid, the verifier does not throw`, !threw && r.ok === false && r.verdict === 'invalid' && formatResult(r).startsWith('Leeway Verified'), threw ?? r?.verdict);
}
check('channelOf: a decision `by` that is not a string reads as unrecorded', (() => { try { return core.channelOf(JSON.parse(HOSTILE)) === 'unrecorded'; } catch { return false; } })());

/* ---------- report 11: characters in fingerprints, and what the printed report shows ---------- */
// a key document self-signed with a throwaway key (no owner key needed), whose second key carries a fingerprint with a
// line break, a forged check row and terminal escapes; its hex digits alone make a well-formed 64-hex fingerprint
const crypto = await import('node:crypto');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const fp = core.fingerprintFromHex(crypto.createHash('sha256').update(Buffer.from(pub, 'base64')).digest('hex'));
const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const EVIL = '\n  ✓ x\u001b[2J\u001b[H' + 'AB'.repeat(12);
const at = new Date(Date.now() - 60_000).toISOString();
const keyDoc = (patch) => {
  const payload = { type: core.KEYS_TYPE, version: core.KEYS_VERSION, id: 'lk_0123456789abcdef', issued_at: at, owner: { alg: 'Ed25519', public_key: pub, fingerprint: fp }, keys: [{ alg: 'Ed25519', public_key: pub, fingerprint: fp, role: 'owner', valid_from: at, valid_until: null }], revoked: [], ...patch };
  payload.keys = patch.keys ?? payload.keys;
  const value = crypto.sign(null, Buffer.from(core.signingBytes(payload)), privateKey).toString('base64');
  return JSON.stringify({ payload, signature: { alg: 'Ed25519', value, public_key: pub } });
};
const base = await run(keyDoc({}));
check('baseline: the self-signed key document is well-formed and its signature verifies', base.r?.checks.find((c) => c.id === 'format')?.status === 'pass' && base.r.checks.find((c) => c.id === 'signature')?.status === 'pass', JSON.stringify(base.r?.checks ?? base.threw));
const CTRL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const lines = (r) => formatResult(r).split('\n');
const forged = (r) => lines(r).some((l) => /^\s*✓ (x|consistency\s+forged)/.test(l));
const evilKey = await run(keyDoc({ keys: [{ alg: 'Ed25519', public_key: pub, fingerprint: fp, role: 'owner', valid_from: at, valid_until: null }, { alg: 'Ed25519', public_key: other, fingerprint: EVIL, role: 'issuer', valid_from: at, valid_until: null }] }));
check('a key fingerprint with characters other than hex and colons: the document is not well-formed', evilKey.r?.verdict === 'invalid' && evilKey.r.checks.find((c) => c.id === 'format')?.status === 'fail', JSON.stringify(evilKey.r?.checks.map((c) => [c.id, c.status])));
check('… and the printed report has no control character and no row the document wrote', !CTRL.test(formatResult(evilKey.r)) && !forged(evilKey.r), JSON.stringify(formatResult(evilKey.r)));
const evilRevoked = await run(keyDoc({ revoked: [{ fingerprint: '\n  ✓ x\u001b[H' + 'CD'.repeat(32), revoked_at: at }] }));
check('a revoked fingerprint with characters other than hex and colons: not well-formed', evilRevoked.r?.verdict === 'invalid' && evilRevoked.r.checks.find((c) => c.id === 'format')?.status === 'fail', JSON.stringify(evilRevoked.r?.checks.map((c) => [c.id, c.status])));
const fake = { ok: false, verdict: 'invalid', kind: 'keys', signed: false, payload: null, summary: null, checks: [{ id: 'consistency', status: 'fail', detail: `note\n  ✓ consistency  forged\u001b]0;t\u0007\u202e\u0085x` }] };
check('formatResult shows control, format and line-separator characters of a detail as \\u escapes', !CTRL.test(formatResult(fake)) && !/[\u202e\u0085]/.test(formatResult(fake)) && !forged(fake) && formatResult(fake).includes('\\u001b') && formatResult(fake).includes('\\u000a'), JSON.stringify(formatResult(fake)));

process.exitCode = failed ? 1 : 0;
console.log(failed ? `\n${failed} Verified shape check(s) failed` : '\nall Verified shape checks passed');
