// Test fixture (run by test/recipient-guards.js in a child process, one per setting): policy decisions for the
// new-recipient rule (LEEWAY_NEW_RECIPIENT) on a ledger and configuration it seeds itself. Prints one JSON object:
// { <case>: { decision, reasons, newRecipients, recipients, recipientStatus, grant, session } }. Offline.
const P = await import('../../src/policy.js');
const I = await import('../../src/intents.js');
const { validatePolicy } = await import('../../src/policyfile.js');
const { configErrors } = await import('../../src/config.js');

const A = (n) => '0x' + n.repeat(40).slice(0, 40);
export const ADDR = {
  NEW: A('7e'), NEW2: A('7f'), KNOWN: A('a1'), CONF: A('c0'), REP: A('b2'), CONTRACT: A('cc'), CONTRACTG: A('cd'),
  PIN: A('d1'), GNEW: A('e1'), MNEW: A('e2'), PAYTO: A('f1'),
};
const { NEW, NEW2, KNOWN, REP, CONTRACT, CONTRACTG, PIN, GNEW, MNEW, PAYTO } = ADDR;
export const MANY = Array.from({ length: 64 }, (_, i) => '0x' + (0x1000 + i).toString(16).padStart(4, '0') + 'aa'.repeat(18)); // in LEEWAY_COUNTERPARTY_LIMITS
const out = { _mode: P.policy.newRecipient, _errors: configErrors };
const view = (r) => ({ decision: r.decision, reasons: r.reasons, newRecipients: r.newRecipients ?? null, recipients: r.recipients ?? null, recipientStatus: r.recipientStatus ?? null, grant: r.grant ?? null, session: r.session ?? null, keys: Object.keys(r) });
const ev = (name, args) => { out[name] = view(P.evaluate(args)); };
const DAY = 86_400_000;

// what the owner knows: an owner-approved payment (KNOWN), a counterparty budget (CONF, environment), two payments on
// two days without any owner involvement (REP: the look-alike index knows it, the new-recipient rule does not)
P.record({ valueUsd: 5, counterparty: KNOWN, memo: 'owner approved', approval: 'ABCDEF12' });
P.record({ valueUsd: 2, counterparty: REP, memo: 'policy', now: Date.now() - DAY });
P.record({ valueUsd: 2, counterparty: REP, memo: 'policy' });
const chainAct = (chain) => ({ type: 'transfer', chain });

ev('micro_new', { valueUsd: 0.5, recipient: NEW, recipients: [], action: chainAct('base-sepolia') });
ev('micro_new_no_recipients', { valueUsd: 0.5, recipient: NEW }); // a caller that names no recipients (swaps, older code)
ev('zero_new', { valueUsd: 0, recipient: NEW, recipients: [] });
ev('micro_known_approved', { valueUsd: 0.5, recipient: KNOWN, recipients: [] });
ev('micro_conf', { valueUsd: 0.5, recipient: ADDR.CONF, recipients: [] });
ev('micro_repeat', { valueUsd: 0.5, recipient: REP, recipients: [] });
ev('micro_contract_same_chain', { valueUsd: 0.5, recipient: CONTRACT, recipients: [], called: [CONTRACT], action: { type: 'contract_call', chain: 'base-sepolia' } });
ev('micro_contract_other_chain', { valueUsd: 0.5, recipient: CONTRACT, recipients: [], called: [CONTRACT], action: { type: 'contract_call', chain: 'ethereum' } });
ev('micro_pin_spender', { valueUsd: 0.5, recipient: PIN, recipients: [], called: [PIN], action: { type: 'contract_call', chain: 'base-sepolia' } });
// red team AL-2: an allowlisted contract or a pinned spender is known only as a contract the agent calls with calldata,
// never as the payee of a plain token or native transfer
ev('al2_transfer_to_allowlisted', { valueUsd: 0.5, recipient: CONTRACT, recipients: [], called: [], action: chainAct('base-sepolia') });
ev('al2_transfer_to_pinned', { valueUsd: 0.5, recipient: PIN, recipients: [], action: chainAct('base-sepolia') });
ev('micro_known_with_new_behind', { valueUsd: 0.5, recipient: CONTRACT, recipients: [NEW2], called: [CONTRACT], action: { type: 'contract_call', chain: 'base-sepolia' } });
// red team AL-3: the 66th candidate is checked (the cap is 4096), and an incomplete list or one above the cap fails closed
ev('al3_known64_plus_new', { valueUsd: 0.5, recipient: CONTRACT, recipients: [...MANY, NEW], called: [CONTRACT], action: { type: 'contract_call', chain: 'base-sepolia' } });
ev('al3_known64', { valueUsd: 0.5, recipient: CONTRACT, recipients: MANY, called: [CONTRACT], action: { type: 'contract_call', chain: 'base-sepolia' } });
ev('al3_incomplete', { valueUsd: 0.5, recipient: KNOWN, recipients: [], recipientsIncomplete: true });
ev('al3_over_cap', { valueUsd: 0.5, recipient: KNOWN, recipients: Array.from({ length: 4097 }, (_, i) => '0x' + (0x100000 + i).toString(16).padStart(40, 'b')) });
// red team AL-4: value without a price counts as value
ev('al4_unpriced_new', { valueUsd: 0, unpriced: true, recipient: NEW, recipients: [] });
// red team AM-3: a spend whose USD estimate is $0 or a fraction of a cent still moves value (the simulation says so)
ev('am3_moves_zero_usd', { valueUsd: 0, movesValue: true, recipient: NEW, recipients: [] });
ev('am3_sub_cent', { valueUsd: 0.0049, recipient: NEW, recipients: [] });
ev('am3_no_move', { valueUsd: 0, movesValue: false, recipient: NEW, recipients: [] });
ev('big_new', { valueUsd: 3, recipient: NEW, recipients: [] });
ev('over_hard_cap_new', { valueUsd: 600, recipient: NEW, recipients: [] });

// grants: a grant naming the counterparty makes it known (and covers it); one naming the contract never covers a new
// recipient behind it
const gN = P.createGrant({ counterparty: GNEW, maxUsdTotal: 20, hours: 1 });
const gC = P.createGrant({ counterparty: CONTRACTG, maxUsdTotal: 20, hours: 1 });
out._grants = { named: gN.id, contract: gC.id };
ev('grant_named_big', { valueUsd: 3, recipient: GNEW, recipients: [] });
ev('grant_named_micro', { valueUsd: 0.5, recipient: GNEW, recipients: [] });
ev('grant_contract_new_behind', { valueUsd: 3, recipient: CONTRACTG, recipients: [NEW2] });
ev('grant_contract_alone', { valueUsd: 3, recipient: CONTRACTG, recipients: [] });

// budget sessions (x402): the merchant a session names is known; an unknown merchant host is new
const s = P.createSession({ merchants: ['api.sess.example'], budgetUsd: 20, perPaymentUsd: 5, hours: 1 });
out._session = s.id;
ev('x402_session_host', { valueUsd: 2, merchant: 'api.sess.example', parties: [PAYTO], recipients: [], x402: true, x402Host: 'api.sess.example' });
ev('x402_session_host_micro', { valueUsd: 0.05, merchant: 'api.sess.example', parties: [PAYTO], recipients: [], x402: true, x402Host: 'api.sess.example' });
ev('x402_new_host', { valueUsd: 0.05, merchant: 'api.new.example', parties: [PAYTO], recipients: [], x402: true, x402Host: 'api.new.example' });

// intent mandates: an approved mandate's counterparty is known; a first payment to an unknown recipient is never covered
const unatt = process.env.LEEWAY_UNATTENDED; delete process.env.LEEWAY_UNATTENDED; // the owner set the mandate up before the unattended run
I.decideIntent(I.proposeIntent({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: [MNEW], max_total_usd: 40, max_per_tx_usd: 20, hours: 2, max_transactions: 3, purpose: 'pay the contractor' }).id, 'approve', 'test');
if (unatt != null) process.env.LEEWAY_UNATTENDED = unatt;
ev('mandate_named_micro', { valueUsd: 0.5, recipient: MNEW, recipients: [] });
{
  const prior = P.evaluate({ valueUsd: 3, recipient: NEW, recipients: [] });
  const cm = P.claimMandate({ prior, valueUsd: 3, pick: () => ({ mandate: 'MTEST0000000000000', reason: 'covered' }) });
  out.claim_mandate_new = { claim: Boolean(cm.claim), refused: cm.refused ?? null };
  if (cm.claim) P.releaseClaim(cm.claim);
}

// reserveSpend re-evaluates with the recipients the decision carried
{
  const prior = P.evaluate({ valueUsd: 0.5, recipient: KNOWN, recipients: [NEW2] });
  const okPrior = P.evaluate({ valueUsd: 0.5, recipient: CONTRACT, recipients: [], called: [CONTRACT], action: { type: 'contract_call', chain: 'base-sepolia' } });
  const ok = P.reserveSpend(okPrior, 0.5); // the decision carries `called`: the re-evaluation still knows the contract
  out.reserve_called = { claim: Boolean(ok.claim), decision: ok.policy?.decision ?? null };
  if (ok.claim) P.releaseClaim(ok.claim);
  const r = P.reserveSpend(prior, 0.5);
  out.reserve_known_new_behind = { claim: Boolean(r.claim), decision: r.policy?.decision ?? null, reasons: r.policy?.reasons ?? null };
  if (r.claim) P.releaseClaim(r.claim);
}

// an owner approval confirms only the new recipients its request named in a new-recipient reason (red team AL-4): one
// approved for another reason (unpriced value) confirms nothing; one that showed the reason confirms the address
const fs = await import('node:fs');
const NEW3 = '0x' + '7d'.repeat(20);
fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify({ items: [
  { id: 'ABCDEF98', reasons: ['outgoing value could not be priced: a human decides (the micro-allowance and grants do not apply to unpriced value)'] },
  { id: 'ABCDEF99', reasons: [`new recipient: ${NEW2} is not known to the owner (never paid ...) and LEEWAY_NEW_RECIPIENT=approve: the owner decides a first payment to it`] },
] }));
P.record({ valueUsd: 0, counterparty: CONTRACTG, memo: 'owner approved (unpriced)', approval: 'ABCDEF98', policy: { decision: 'needs_approval', newRecipients: [NEW3] } });
out.confirmed_unshown = P.ledgerSnapshot().entries.filter((e) => e.valueUsd != null).at(-1).confirmed ?? null;
ev('after_unshown_approval', { valueUsd: 0.5, recipient: CONTRACT, recipients: [NEW3], called: [CONTRACT], action: { type: 'contract_call', chain: 'base-sepolia' } });
P.record({ valueUsd: 3, counterparty: CONTRACTG, memo: 'owner approved', approval: 'ABCDEF99', policy: { decision: 'needs_approval', newRecipients: [NEW2] } });
out.confirmed_entry = P.ledgerSnapshot().entries.filter((e) => e.valueUsd != null).at(-1).confirmed ?? null;
ev('after_approval_new_behind', { valueUsd: 0.5, recipient: CONTRACT, recipients: [NEW2], called: [CONTRACT], action: { type: 'contract_call', chain: 'base-sepolia' } });

// the policy file (version 2) can test the same status, with the environment setting off or on
const doc = validatePolicy({ version: 2, rules: [{ name: 'first-payments', when: { recipient: 'new', action: ['transfer', 'x402'] }, effect: 'deny' }] }).doc;
ev('file_new', { valueUsd: 0.5, recipient: NEW, recipients: [], action: chainAct('base-sepolia'), policyDoc: doc });
ev('file_known', { valueUsd: 0.5, recipient: KNOWN, recipients: [], action: chainAct('base-sepolia'), policyDoc: doc });
ev('file_swap', { valueUsd: 0.5, merchant: 'kyberswap', action: { type: 'swap', chain: 'base-sepolia' }, policyDoc: doc }); // no recipients: not tested

console.log(JSON.stringify(out));
