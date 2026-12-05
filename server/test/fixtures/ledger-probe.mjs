// Test fixture (test/review-075.js): a fresh process that imports the policy module with the environment it was
// given (so its first-start logic runs), optionally does one thing, and prints what it saw as one JSON line.
//   node ledger-probe.mjs [status | use <approvalId> <paramsHash> | grant <counterparty> | ack | ack-unsigned | append agent|mandate]
import fs from 'node:fs';
const p = await import('../../src/policy.js');
const [cmd = 'status', a1, a2] = process.argv.slice(2);
const out = {};
try {
  if (cmd === 'use') out.use = p.markApprovalUsed(a1, a2);
  if (cmd === 'grant') out.grant = p.createGrant({ counterparty: a1, maxUsdTotal: 5, hours: 1, createdVia: 'test' }).id;
  if (cmd === 'ack') out.ack = p.acknowledgeRewind({ by: 'test' });
  // one entry of a kind only marker-writing versions append (0.9 integration)
  if (cmd === 'append' && a1 === 'agent') out.append = p.recordAgentEvent('agent_added', { agentId: 'probe' }).kind;
  if (cmd === 'append' && a1 === 'mandate') out.append = p.recordMandateCreated({ mandate: 'M' + '1'.repeat(16), scopeHash: 'h', validUntil: new Date(Date.now() + 3600e3).toISOString() }).kind;
} catch (e) { out.error = e.message; }
out.rewind = p.ledgerRewind();
out.head = p.ledgerHead();
out.headFile = fs.existsSync(p.stateFiles.ledgerHead);
out.entries = p.verifyLedger().entries;
console.log(JSON.stringify(out));
