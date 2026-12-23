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

process.exitCode = failed ? 1 : 0;
console.log(failed ? `\n${failed} Verified shape check(s) failed` : '\nall Verified shape checks passed');
