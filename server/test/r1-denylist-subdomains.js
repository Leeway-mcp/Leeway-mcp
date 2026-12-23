// Break Leeway Round 1, report 74: LEEWAY_DENYLIST matched only the exact host, so a subdomain of a denied merchant
// (pay.<denied-host>) was paid. A host entry now denies its subdomains on a label boundary; addresses stay exact.
// In process, offline, isolated state.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-r1-deny-'));
const BAD = '0x' + 'ab'.repeat(20);
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off',
  LEEWAY_DENYLIST: `drain.example,${BAD}`, LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_ALLOWANCE_USD: '1',
});
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const P = await import('../src/policy.js');
const ev = (recipient, parties = []) => P.evaluate({ valueUsd: 0.05, recipient, parties, policyDoc: null });

check('control: the denied host itself is denied', ev('drain.example').decision === 'deny');
for (const h of ['pay.drain.example', 'a.b.drain.example', 'PAY.Drain.Example.', 'pay.drain.example:8443']) {
  const r = ev(h);
  check(`a subdomain ${h} of the denied host is denied`, r.decision === 'deny' && r.reasons.some((x) => /is on the denylist \(a subdomain of drain\.example\)/.test(x)), `${r.decision} · ${r.reasons.join('; ')}`);
}
for (const h of ['notdrain.example', 'drain.example.com', 'example', 'drain-example.com']) check(`${h} is not denied by the drain.example entry`, ev(h).decision !== 'deny', ev(h).reasons.join('; '));
check('a denied subdomain among the parties (x402 pay-to, spender) is denied', ev('shop.example', ['api.drain.example']).decision === 'deny');
check('0x entries stay exact', ev(BAD).decision === 'deny' && ev('0x' + 'ab'.repeat(19) + 'ac').decision !== 'deny');
check('deniedBy names the entry', P.deniedBy('x.drain.example') === 'drain.example' && P.deniedBy('drain.example') === 'drain.example' && P.deniedBy('notdrain.example') === null);
let e = null;
try { P.createGrant({ counterparty: 'api.drain.example', maxUsdTotal: 5, hours: 1 }); } catch (x) { e = x; }
check('a grant for a subdomain of a denied host is refused', /is on the denylist \(a subdomain of drain\.example\)/.test(e?.message ?? ''), e?.message);
e = null;
try { P.createSession({ merchants: '*.drain.example', budgetUsd: 1, perPaymentUsd: 0.5, hours: 1 }); } catch (x) { e = x; }
check('a session for *.<denied host> is refused', /drain\.example is on the denylist/.test(e?.message ?? ''), e?.message);
e = null;
try { P.createSession({ merchants: 'api.drain.example', budgetUsd: 1, perPaymentUsd: 0.5, hours: 1 }); } catch (x) { e = x; }
check('a session for a subdomain of a denied host is refused', /is on the denylist \(a subdomain of drain\.example\)/.test(e?.message ?? ''), e?.message);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall denylist subdomain checks pass');
process.exit(failed ? 1 : 0);
