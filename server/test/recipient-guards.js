// Recipient guards (1.3.0): the new-recipient rule (LEEWAY_NEW_RECIPIENT=off|approve|deny, and the policy file's
// "recipient" condition) and allowance pins (LEEWAY_APPROVE_ALLOW). Every mode, unattended included; known vs new
// recipients; the micro-allowance, grants, sessions and mandates; pinned approvals within and above the cap, unlimited,
// not pinned, a plain-wallet spender; nothing changes when the settings are unset; env-only vs config-file rules.
// Offline: the policy and executor runs are child processes (fixtures/recipient-guards-*.mjs) with a mocked chain;
// x402 runs over MCP stdio with the chain stub.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rguard-'));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };

const A = (n) => '0x' + n.repeat(40).slice(0, 40);
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const clean = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER') && !k.startsWith('RG_') && !k.startsWith('STUB_')));
const baseEnv = (d) => ({
  ...clean(), HOME: d, USERPROFILE: d, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'),
  LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(d, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(d, 'no-key.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_RADAR: 'off', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_AGENT_KEY: generatePrivateKey(),
});
const runFixture = (name, extra) => {
  const d = fs.mkdtempSync(path.join(dir, `${name}-`));
  const r = spawnSync(process.execPath, [path.join(HERE, 'fixtures', name)], { env: { ...baseEnv(d), ...extra }, encoding: 'utf8', timeout: 240000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { throw new Error(`${name} failed: ${r.stderr.slice(0, 1500)} ${r.stdout.slice(0, 500)}`); }
};
const NR = 'new recipient: ';
const hasNR = (reasons) => (reasons ?? []).some((r) => String(r).startsWith(NR));

/* ================= policy decisions in every mode ================= */
const MANY = Array.from({ length: 64 }, (_, i) => '0x' + (0x1000 + i).toString(16).padStart(4, '0') + 'aa'.repeat(18));
const POL = { LEEWAY_COUNTERPARTY_LIMITS: [`${A('c0')}=100`, ...MANY.map((a) => `${a}=100`)].join(','), LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${A('cc')}`, LEEWAY_APPROVE_ALLOW: `base-sepolia:${A('d1')}:${USDC}:100` };
const pol = {
  off: runFixture('recipient-guards-policy.mjs', POL),
  approve: runFixture('recipient-guards-policy.mjs', { ...POL, LEEWAY_NEW_RECIPIENT: 'approve' }),
  deny: runFixture('recipient-guards-policy.mjs', { ...POL, LEEWAY_NEW_RECIPIENT: 'deny' }),
  unattended: runFixture('recipient-guards-policy.mjs', { ...POL, LEEWAY_NEW_RECIPIENT: 'approve', LEEWAY_UNATTENDED: 'deny' }),
};
check('settings read: off (unset), approve, deny; no configuration error', pol.off._mode === 'off' && pol.approve._mode === 'approve' && pol.deny._mode === 'deny' && Object.values(pol).every((p) => p._errors.length === 0), JSON.stringify(Object.values(pol).map((p) => p._errors)));
const D = (mode, k) => pol[mode][k].decision;
// micro-allowance
check('off: a $0.50 payment to a new address is allowed by the micro-allowance, as before', D('off', 'micro_new') === 'allow' && !hasNR(pol.off.micro_new.reasons));
check('approve: the same micro payment is parked for the owner, with a "new recipient" reason, and the micro-allowance reason is gone', D('approve', 'micro_new') === 'needs_approval' && hasNR(pol.approve.micro_new.reasons) && !pol.approve.micro_new.reasons.some((r) => /micro-payment allowance/.test(r)), JSON.stringify(pol.approve.micro_new.reasons));
check('deny: the same micro payment is refused', D('deny', 'micro_new') === 'deny' && hasNR(pol.deny.micro_new.reasons));
check('unattended: approve reads as deny (refused), and the reason says unattended mode', D('unattended', 'micro_new') === 'deny' && pol.unattended.micro_new.reasons.some((r) => r.startsWith(NR) && /in unattended mode/.test(r) && /refused/.test(r)), JSON.stringify(pol.unattended.micro_new.reasons));
check('every mode: the hit names the address (newRecipients)', ['approve', 'deny', 'unattended'].every((m) => JSON.stringify(pol[m].micro_new.newRecipients) === JSON.stringify([A('7e')])));
check('$3 to a new address: off needs approval only for the owner rule; approve parks with the new-recipient reason; deny refuses', D('off', 'big_new') === 'needs_approval' && !hasNR(pol.off.big_new.reasons) && hasNR(pol.approve.big_new.reasons) && D('deny', 'big_new') === 'deny');
check('a deny stays a deny (hard cap): no new-recipient check is needed', ['off', 'approve', 'deny'].every((m) => D(m, 'over_hard_cap_new') === 'deny' && !hasNR(pol[m].over_hard_cap_new.reasons)));
check('a $0 action to a new address is not a value transfer: allowed in every mode', ['off', 'approve', 'deny', 'unattended'].every((m) => D(m, 'zero_new') === 'allow'));
check('a caller that names no recipients (swaps, older callers) is never checked', ['off', 'approve', 'deny', 'unattended'].every((m) => D(m, 'micro_new_no_recipients') === 'allow' && !pol[m].micro_new_no_recipients.recipientStatus));
// known vs new
const allModes = (k, want = 'allow') => ['off', 'approve', 'deny', 'unattended'].every((m) => D(m, k) === want);
check('known: an owner-approved counterparty passes in every mode (micro-allowance)', allModes('micro_known_approved'));
check('known: a counterparty in LEEWAY_COUNTERPARTY_LIMITS passes in every mode', allModes('micro_conf'));
check('known: a contract on LEEWAY_CONTRACT_ALLOWLIST for this chain passes in every mode', allModes('micro_contract_same_chain'));
check('new: the same contract on another chain (the allowlist entry names base-sepolia) is new', D('approve', 'micro_contract_other_chain') === 'needs_approval' && D('deny', 'micro_contract_other_chain') === 'deny');
check('known: a spender pinned in LEEWAY_APPROVE_ALLOW is an owner-configured counterparty', allModes('micro_pin_spender'));
check('new: an address paid on two days without any owner involvement is NOT known to this rule (the look-alike index knows it)', D('off', 'micro_repeat') === 'allow' && D('approve', 'micro_repeat') === 'needs_approval' && D('deny', 'micro_repeat') === 'deny');
check('a known counterparty with a new recipient behind it (named by the agent) is checked: parked / refused', D('approve', 'micro_known_with_new_behind') === 'needs_approval' && D('deny', 'micro_known_with_new_behind') === 'deny' && JSON.stringify(pol.deny.micro_known_with_new_behind.newRecipients) === JSON.stringify([A('7f')]));
// grants, sessions, mandates
check('grant naming the counterparty: known, and the grant covers $3 in every mode', ['off', 'approve', 'deny', 'unattended'].every((m) => D(m, 'grant_named_big') === 'allow' && pol[m].grant_named_big.grant === pol[m]._grants.named));
check('grant naming the counterparty: a micro payment passes in every mode', allModes('grant_named_micro'));
check('a grant for a contract never covers a new recipient behind it: approve parks and says why, deny refuses; off: covered as before', D('off', 'grant_contract_new_behind') === 'allow' && pol.off.grant_contract_new_behind.grant && D('approve', 'grant_contract_new_behind') === 'needs_approval' && !pol.approve.grant_contract_new_behind.grant && pol.approve.grant_contract_new_behind.reasons.some((r) => /does not cover this payment: a recipient the owner does not know is involved/.test(r)) && D('deny', 'grant_contract_new_behind') === 'deny', JSON.stringify(pol.approve.grant_contract_new_behind.reasons));
check('the grant still covers the contract alone in every mode', ['off', 'approve', 'deny'].every((m) => D(m, 'grant_contract_alone') === 'allow' && pol[m].grant_contract_alone.grant));
check('x402: a merchant a budget session names is known: the session covers $2 in every mode', ['off', 'approve', 'deny', 'unattended'].every((m) => D(m, 'x402_session_host') === 'allow' && pol[m].x402_session_host.session === pol[m]._session));
check('x402: a micro payment to the session merchant passes in every mode', allModes('x402_session_host_micro'));
check('x402: a micro payment to an unknown merchant host: off allowed, approve parked, deny refused (the host is the counterparty)', D('off', 'x402_new_host') === 'allow' && D('approve', 'x402_new_host') === 'needs_approval' && D('deny', 'x402_new_host') === 'deny' && JSON.stringify(pol.deny.x402_new_host.newRecipients) === '["api.new.example"]');
check('intent mandate: an approved mandate\'s counterparty is known in every mode', allModes('mandate_named_micro'));
check('claimMandate: a mandate never covers a first payment to a recipient the owner does not know (rule on)', pol.approve.claim_mandate_new.claim === false && /a mandate never covers a first payment/.test(JSON.stringify(pol.approve.claim_mandate_new.refused)), JSON.stringify(pol.approve.claim_mandate_new));
check('reserveSpend re-evaluates with the recipients the decision carried (a new recipient behind a known counterparty stays held)', pol.approve.reserve_known_new_behind.claim === false && hasNR(pol.approve.reserve_known_new_behind.reasons) && pol.off.reserve_known_new_behind.claim === true, JSON.stringify([pol.approve.reserve_known_new_behind, pol.off.reserve_known_new_behind]));
check('an owner approval records the new recipients it confirmed (confirmed), and they are known afterwards', JSON.stringify(pol.approve.confirmed_entry) === JSON.stringify([A('7f')]) && ['approve', 'deny'].every((m) => D(m, 'after_approval_new_behind') === 'allow'), JSON.stringify(pol.approve.confirmed_entry));
// nothing changes when unset
const extra = ['recipients', 'recipientStatus', 'newRecipients'];
check('unset: no decision carries the new fields (recipients, recipientStatus, newRecipients) unless the policy file tests them', Object.entries(pol.off).filter(([k, v]) => Array.isArray(v?.keys) && !k.startsWith('file_')).every(([, v]) => !v.keys.some((k) => extra.includes(k))), Object.entries(pol.off).filter(([, v]) => Array.isArray(v?.keys) && v.keys.some((k) => extra.includes(k))).map(([k]) => k).join());
// policy file
check('policy file v2 "recipient": "new" denies a first payment with the environment setting off; a known counterparty passes; a swap (no recipients) is not tested', D('off', 'file_new') === 'deny' && D('off', 'file_known') === 'allow' && D('off', 'file_swap') === 'allow', JSON.stringify([pol.off.file_new.reasons, pol.off.file_known.reasons]));

/* ================= send_transaction end to end ================= */
const EXEC = { LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_CONTRACT_ALLOWLIST: ['ab', 'ac', 'b4', '7c', 'a2', 'a3', 'ca'].map((x) => `base-sepolia:${A(x)}`).join(',') };
const PINS = { LEEWAY_APPROVE_ALLOW: `base-sepolia:${A('5a')}:${USDC}:100,base-sepolia:${A('5c')}:${USDC}:100` };
const ex = {
  unset: runFixture('recipient-guards-exec.mjs', EXEC),
  approve: runFixture('recipient-guards-exec.mjs', { ...EXEC, ...PINS, LEEWAY_NEW_RECIPIENT: 'approve' }),
  deny: runFixture('recipient-guards-exec.mjs', { ...EXEC, ...PINS, LEEWAY_NEW_RECIPIENT: 'deny' }),
  unattended: runFixture('recipient-guards-exec.mjs', { ...EXEC, ...PINS, LEEWAY_NEW_RECIPIENT: 'approve', LEEWAY_UNATTENDED: 'deny' }),
  late: runFixture('recipient-guards-exec.mjs', { ...EXEC, ...PINS, LEEWAY_NEW_RECIPIENT: 'approve', RG_UNATTENDED_AT: 'late' }),
};
const S = (mode, k) => ex[mode][k]?.status;
const sentOk = (mode, k) => S(mode, k) === 'sent' && ex[mode][k].sent === 1;
const VALUE_STEPS = ['native_micro_new', 'native_micro_known', 'native_micro_repeat', 'usdc_new', 'usdc_known', 'router_to_new', 'router_to_self', 'pool_supply', 'pool_withdraw_burn', 'grant_named', 'mandate_named', 'late'];
check('unset (no LEEWAY_NEW_RECIPIENT): every value transfer within the limits is sent, as before', VALUE_STEPS.every((k) => sentOk('unset', k)), VALUE_STEPS.filter((k) => !sentOk('unset', k)).map((k) => `${k}:${S('unset', k)}`).join());
check('unset (no LEEWAY_APPROVE_ALLOW): an approve still waits for a human, as before', S('unset', 'approve_pinned_within') === 'pending_approval' && /grants a token allowance/.test(ex.unset.approve_pinned_within.reasons.join()));
for (const m of ['approve', 'deny', 'unattended']) {
  const want = m === 'approve' ? 'pending_approval' : 'blocked';
  check(`${m}: $0.30 native, 3 USDC and a router swap paying a new address are ${want === 'blocked' ? 'refused' : 'parked'}, nothing sent`, ['native_micro_new', 'usdc_new', 'router_to_new', 'native_micro_repeat'].every((k) => S(m, k) === want && ex[m][k].sent === 0 && /new recipient: /.test(ex[m][k].reason + ex[m][k].reasons.join())), ['native_micro_new', 'usdc_new', 'router_to_new'].map((k) => `${k}:${S(m, k)}:${ex[m][k].reason.slice(0, 120)}`).join(' | '));
  check(`${m}: known recipients, a swap back to the sender, an allowlisted pool's own routing, a grant's and a mandate's counterparty are sent`, ['native_micro_known', 'usdc_known', 'router_to_self', 'pool_supply', 'grant_named', 'mandate_named'].every((k) => sentOk(m, k)), ['native_micro_known', 'usdc_known', 'router_to_self', 'pool_supply', 'grant_named', 'mandate_named'].filter((k) => !sentOk(m, k)).map((k) => `${k}:${S(m, k)}:${ex[m][k].reason.slice(0, 160)}`).join(' | '));
}
check('a withdrawal that burns shares (a transfer to the zero address) is never a payment to a new recipient, in every mode', ['approve', 'deny', 'unattended'].every((m) => sentOk(m, 'pool_withdraw_burn')), ['approve', 'deny', 'unattended'].map((m) => `${m}:${S(m, 'pool_withdraw_burn')}:${ex[m].pool_withdraw_burn?.reason.slice(0, 120)}`).join(' | '));
check('a plain transfer of an allowlisted, non-curated token to a known payee: the token contract (called) is not a new recipient', ['approve', 'deny'].every((m) => Array.isArray(ex[m].token_not_recipient) === false), JSON.stringify([ex.approve.token_not_recipient, ex.deny.token_not_recipient]));
check('deny: the refusal is a policy deny (DO_NOT_SIGN), not an approval request', /DO_NOT_SIGN: policy denied: new recipient: /.test(ex.deny.native_micro_new.reason) && !ex.deny.native_micro_new.approval_id, ex.deny.native_micro_new.reason);
check('approve: the owner approves the first payment once; the address is known afterwards (sent under the policy)', S('approve', 'owner_approved_new') === 'sent' && ex.approve.owner_approved_new.approved_by === ex.approve.native_micro_new.approval_id && sentOk('approve', 'after_owner_approval') && ex.approve.after_owner_approval.approved_by === 'policy');
check('approve, then unattended mid-run: a new recipient is refused at once (no approval request), the reason says unattended', S('late', 'late') === 'blocked' && (ex.late.late.unattended || /unattended/.test(ex.late.late.reason)) && S('approve', 'late') === 'pending_approval', `${ex.late.late.reason.slice(0, 200)}`);
// pins
for (const m of ['approve', 'deny', 'unattended', 'late']) {
  check(`${m}: a pinned approve within the cap (50 and exactly 100 USDC) passes without a human, marked pinned`, sentOk(m, 'approve_pinned_within') && sentOk(m, 'approve_pinned_at_cap') && ex[m].approve_pinned_within.approved_by === 'policy' && ex[m]._sim_pinned?.[0]?.pinned_by === 'LEEWAY_APPROVE_ALLOW' && ex[m]._sim_pinned[0].spender === A('5a'), JSON.stringify([ex[m].approve_pinned_within, ex[m]._sim_pinned]));
  const held = m === 'unattended' ? 'blocked' : 'pending_approval'; // deny mode refuses new recipients; approvals still go to the owner
  check(`${m}: above the cap, unlimited and a spender that is not pinned still need a human (${held})`, ['approve_pinned_above', 'approve_pinned_unlimited', 'approve_not_pinned'].every((k) => S(m, k) === held && ex[m][k].sent === 0), ['approve_pinned_above', 'approve_pinned_unlimited', 'approve_not_pinned'].map((k) => `${k}:${S(m, k)}`).join());
  check(`${m}: a pinned spender without contract code (a plain wallet) is refused (drainer pattern)`, S(m, 'approve_pinned_eoa') === 'blocked' && /approval to a wallet \(not a contract\)/.test(ex[m].approve_pinned_eoa.reason));
  check(`${m}: a revoke (approve 0) passes as before`, sentOk(m, 'revoke_pinned'));
}
check('unattended from the start: no approval request was ever created', ex.unattended._approvals === 0, `unattended ${ex.unattended._approvals}`);
check('late: a pinned approve still passes after unattended mode is on', sentOk('late', 'late_pinned'));

/* ================= x402 over MCP (chain stub) ================= */
const parse = (r) => { const t = r?.content?.[0]?.text ?? ''; try { return r?.isError ? { _text: t } : JSON.parse(t); } catch { return { _text: t }; } };
async function mcp(name, extra, calls) {
  const d = fs.mkdtempSync(path.join(dir, `mcp-${name}-`));
  const env = { ...baseEnv(d), LEEWAY_EXECUTION: 'on', LEEWAY_ACCOUNT: 'eoa', STUB_LOG: path.join(d, 'stub.jsonl'), ...extra };
  const client = new Client({ name: 'rguard-agent', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER], env, stderr: 'pipe' }));
  const res = [];
  for (const [tool, args] of calls) {
    const before = fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    const result = parse(await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120000 }));
    const log = fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).slice(before).map((l) => JSON.parse(l)) : [];
    res.push({ result, paid: log.filter((x) => x.kind === 'X402_PAID').length, net: log.filter((x) => x.kind === 'BLOCKED_NETWORK').length });
  }
  await client.close();
  return res;
}
const pay = ['x402_pay', { url: `https://pay.stub/item?pay_to=${A('f7')}&price=50000` }]; // $0.05
const [x0] = await mcp('off', {}, [pay]);
check('MCP x402_pay, unset: a $0.05 payment to a new merchant is paid, as before', x0.paid === 1, JSON.stringify(x0.result).slice(0, 300));
const [x1, x1c] = await mcp('deny', { LEEWAY_NEW_RECIPIENT: 'deny' }, [pay, ['policy_check', { value_usd: 0.05, merchant: 'pay.stub' }]]);
check('MCP x402_pay, deny: the payment to a merchant host the owner never saw is refused, nothing paid; policy_check says so too', x1.paid === 0 && x1.result.status === 'blocked' && /new recipient: pay\.stub/.test(JSON.stringify(x1.result)) && x1c.result.decision === 'deny', JSON.stringify(x1.result).slice(0, 400));
const [x2] = await mcp('allowlisted', { LEEWAY_NEW_RECIPIENT: 'deny', LEEWAY_ALLOWLIST: 'pay.stub' }, [pay]);
check('MCP x402_pay, deny: an allowlisted merchant host is exempt (paid)', x2.paid === 1, JSON.stringify(x2.result).slice(0, 300));
const [x3] = await mcp('unattended', { LEEWAY_NEW_RECIPIENT: 'approve', LEEWAY_UNATTENDED: 'deny' }, [pay]);
check('MCP x402_pay, approve + unattended: refused at once, nothing paid', x3.paid === 0 && x3.result.status === 'blocked' && !x3.result.approval_id, JSON.stringify(x3.result).slice(0, 300));
const [x4] = await mcp('approve', { LEEWAY_NEW_RECIPIENT: 'approve' }, [pay]);
check('MCP x402_pay, approve: parked for the owner (pending_approval), nothing paid', x4.paid === 0 && x4.result.status === 'pending_approval', JSON.stringify(x4.result).slice(0, 300));
check('MCP: nothing tried to reach the network', [x0, x1, x1c, x2, x3, x4].every((r) => !r.net));

/* ================= red team AL regressions ================= */
// AL-2: allowlisted / pinned contracts are known only as the called contract
check('AL-2 (policy): a plain transfer to an allowlisted contract or a pinned spender is a new recipient (parked / refused); calling it with calldata is known', D('approve', 'al2_transfer_to_allowlisted') === 'needs_approval' && D('deny', 'al2_transfer_to_pinned') === 'deny' && D('deny', 'micro_contract_same_chain') === 'allow' && D('deny', 'micro_pin_spender') === 'allow');
check('AL-2 (executor, deny): USDC or native sent straight to the allowlisted router, or USDC to the pinned spender, is refused', ['al2_usdc_to_router', 'al2_native_to_router', 'al2_usdc_to_pinned_spender'].every((k) => S('deny', k) === 'blocked' && ex.deny[k].sent === 0 && /new recipient/.test(ex.deny[k].reason)), ['al2_usdc_to_router', 'al2_native_to_router', 'al2_usdc_to_pinned_spender'].map((k) => `${k}:${S('deny', k)}`).join());
// AL-3
check('AL-3: the 66th candidate is checked (a new address after 64 known ones is refused); 64 known alone pass', D('deny', 'al3_known64_plus_new') === 'deny' && JSON.stringify(pol.deny.al3_known64_plus_new.newRecipients) === JSON.stringify([A('7e')]) && D('deny', 'al3_known64') === 'allow', JSON.stringify(pol.deny.al3_known64_plus_new.reasons));
check('AL-3: more than 4096 candidates, or a list the caller could not complete, fails closed ("too many recipients to check")', ['al3_over_cap', 'al3_incomplete'].every((k) => D('deny', k) === 'deny' && D('approve', k) === 'needs_approval' && D('off', k) === 'allow') && pol.deny.al3_incomplete.reasons.some((r) => /too many recipients to check/.test(r)), JSON.stringify(pol.deny.al3_incomplete.reasons));
// AL-4
check('AL-4 (policy): value without a price to a new address: deny refuses (hard), approve parks with the new-recipient reason; off parks for the unpriced value alone (a human decides unpriced value)', D('deny', 'al4_unpriced_new') === 'deny' && D('approve', 'al4_unpriced_new') === 'needs_approval' && hasNR(pol.approve.al4_unpriced_new.reasons) && D('off', 'al4_unpriced_new') === 'needs_approval' && !hasNR(pol.off.al4_unpriced_new.reasons) && pol.off.al4_unpriced_new.reasons.some((r) => /could not be priced/.test(r)), JSON.stringify(pol.off.al4_unpriced_new.reasons));
// red team AM-3: the rule applies to the unrounded value and to any spend the simulation says moves value
check('AM-3 (policy): a spend with a $0 USD estimate that moves value (movesValue), and $0.0049, to a new address: deny refuses, approve parks with the new-recipient reason, unattended refuses; off: the micro-allowance allows them', ['am3_moves_zero_usd', 'am3_sub_cent'].every((k) => D('deny', k) === 'deny' && hasNR(pol.deny[k].reasons) && D('approve', k) === 'needs_approval' && hasNR(pol.approve[k].reasons) && D('unattended', k) === 'deny' && D('off', k) === 'allow'), JSON.stringify(['am3_moves_zero_usd', 'am3_sub_cent'].map((k) => [D('deny', k), D('approve', k), D('unattended', k), D('off', k)])));
check('AM-3 (policy): a $0 call that moves nothing (movesValue false) is still not a first payment, in every mode', allModes('am3_no_move'));
check('AL-4 (executor): an unpriced token sent to a new address is refused under deny; under approve the owner sees the new-recipient reason next to the unpriced one', S('deny', 'al4_unpriced_new') === 'blocked' && /new recipient/.test(ex.deny.al4_unpriced_new.reason) && S('approve', 'al4_unpriced_new') === 'pending_approval' && hasNR(ex.approve.al4_owner_reasons) && ex.approve.al4_owner_reasons.some((r) => /could not be priced/.test(r)) && S('unset', 'al4_unpriced_new') === 'pending_approval', JSON.stringify([ex.deny.al4_unpriced_new.reason.slice(0, 160), ex.approve.al4_owner_reasons]));
check('AL-4: an owner approval whose request did not name the address in a new-recipient reason confirms nothing (the address stays new); one that did confirms it', pol.approve.confirmed_unshown === null && D('deny', 'after_unshown_approval') === 'deny' && JSON.stringify(pol.approve.confirmed_entry) === JSON.stringify([A('7f')]), JSON.stringify([pol.approve.confirmed_unshown, pol.approve.confirmed_entry]));
check('reserveSpend keeps the called contracts: a call to an allowlisted contract still reserves under deny', pol.deny.reserve_called.claim === true, JSON.stringify(pol.deny.reserve_called));
// AL-1, AL-8, I-1 (executor)
check('AL-1: a router swap whose recipient word has dirty upper bytes is held in every mode (dirty address argument), refused as a new recipient under deny', S('deny', 'al1_router_dirty_word') === 'blocked' && /new recipient: 0x7676/.test(ex.deny.al1_router_dirty_word.reason) && S('unset', 'al1_router_dirty_word') === 'pending_approval' && ex.unset.al1_router_dirty_word.reasons.some((r) => /non-zero upper bytes/.test(r)) && ex.approve.al1_router_dirty_word.sent === 0, JSON.stringify([ex.deny.al1_router_dirty_word.reason.slice(0, 200), ex.unset.al1_router_dirty_word.reasons]));
check('AL-8: a bridge deposit for a new destination-chain recipient (no code, no transfer here) is refused under deny, parked under approve; for a known recipient it is sent', S('deny', 'al8_bridge_new') === 'blocked' && /new recipient: 0x7777/.test(ex.deny.al8_bridge_new.reason) && S('approve', 'al8_bridge_new') === 'pending_approval' && sentOk('deny', 'al8_bridge_known') && sentOk('unset', 'al8_bridge_new'), JSON.stringify([S('deny', 'al8_bridge_new'), ex.deny.al8_bridge_new.reason.slice(0, 160), S('deny', 'al8_bridge_known'), ex.deny.al8_bridge_known.reason.slice(0, 200)]));
check('AL I-1: a pinned approve inside the token\'s multicall with another method is held by the strict contract rule', ['approve', 'deny'].every((m) => S(m, 'i1_pinned_approve_in_multicall') === 'pending_approval' && ex[m].i1_pinned_approve_in_multicall.sent === 0), JSON.stringify(ex.approve.i1_pinned_approve_in_multicall));

/* ================= red team AL re-check regressions ================= */
// N-1: known bridges' destination recipients
const N1_NEW = ['n1_cctp_new', 'n1_cctp_7702', 'n1_cctp_dirty', 'n1_cctp_solana', 'n1_cctp_vanity'];
const why = (m, k) => `${ex[m][k]?.reason ?? ''} ${(ex[m][k]?.reasons ?? []).join(' ')}`;
check('N-1 (deny): a CCTP-style deposit for a new recipient is refused whether the recipient has an EIP-7702 delegation, dirty upper bytes, a non-EVM domain or 10 leading zero bytes', N1_NEW.every((k) => S('deny', k) === 'blocked' && ex.deny[k].sent === 0 && /new recipient: /.test(why('deny', k))), N1_NEW.map((k) => `${k}:${S('deny', k)}:${why('deny', k).slice(0, 140)}`).join(' | '));
check('N-1 (approve): the same deposits are parked for the owner, nothing sent', N1_NEW.every((k) => S('approve', k) === 'pending_approval' && ex.approve[k].sent === 0), N1_NEW.map((k) => `${k}:${S('approve', k)}`).join());
check('N-1: a 32-byte recipient with dirty upper bytes, or a non-EVM destination, is named "destination recipient cannot be verified"', ['n1_cctp_dirty', 'n1_cctp_solana'].every((k) => /destination recipient cannot be verified/.test(why('approve', k)) && /destination recipient cannot be verified/.test(why('deny', k))) && /CCTP domain 5/.test(why('deny', 'n1_cctp_solana')), why('deny', 'n1_cctp_solana').slice(0, 300));
check('N-1: the EIP-7702-delegated recipient and the vanity recipient are named as new recipients (checked despite code here / leading zeros)', /new recipient: 0x7979/.test(why('deny', 'n1_cctp_7702')) && /new recipient: 0x000000000000000000007a7a/.test(why('deny', 'n1_cctp_vanity')), why('deny', 'n1_cctp_7702').slice(0, 200));
check('N-1: an unknown method naming a recipient with an EIP-7702 delegation (code 0xef0100…) treats it as an EOA: refused under deny; unset sends', S('deny', 'n1_generic_7702') === 'blocked' && /new recipient: 0x7979/.test(why('deny', 'n1_generic_7702')) && sentOk('unset', 'n1_generic_7702'), `${S('deny', 'n1_generic_7702')}:${why('deny', 'n1_generic_7702').slice(0, 160)}`);
check('N-1: a bridge deposit to a known recipient or to the sender itself is sent in every mode', ['unset', 'approve', 'deny'].every((m) => sentOk(m, 'n1_cctp_known') && sentOk(m, 'n1_cctp_self')), ['unset', 'approve', 'deny'].map((m) => `${m}:${S(m, 'n1_cctp_known')}/${S(m, 'n1_cctp_self')}:${why(m, 'n1_cctp_known').slice(0, 120)}`).join(' | '));
check('N-1 (unset): every bridge deposit is sent as before (the rule is off; a non-EVM or 32-byte recipient is not parked)', [...N1_NEW, 'n1_cctp_known'].every((k) => sentOk('unset', k)), [...N1_NEW].map((k) => `${k}:${S('unset', k)}`).join());
check('N-1 (firewall batch): a zero-value, no-data call to the recipient before the deposit does not hide it: refused under deny, parked under approve; unset and a known recipient are allowed', ex.deny.n1_batch_dummy_call.status === 'blocked' && /new recipient: 0x7b7b/.test(ex.deny.n1_batch_dummy_call.reason) && ex.approve.n1_batch_dummy_call.ok === false && ex.unset.n1_batch_dummy_call.ok === true && ['unset', 'approve', 'deny'].every((m) => ex[m].n1_batch_known.ok === true), JSON.stringify([ex.deny.n1_batch_dummy_call, ex.approve.n1_batch_dummy_call?.status, ex.deny.n1_batch_known]).slice(0, 400));
// red team AM-3: dust to a new address through send_transaction and through the Firewall (guardCalls)
const AM3X = ['am3_1wei', 'am3_1unit', 'am3_0049'], AM3F = ['am3_fw_1wei', 'am3_fw_1unit', 'am3_fw_0049'];
check('AM-3 (executor): 1 wei, 1 USDC unit and 0.0049 USDC to new addresses are refused under deny and in unattended mode, nothing signed', AM3X.every((k) => S('deny', k) === 'blocked' && ex.deny[k].sent === 0 && /new recipient/.test(ex.deny[k].reason + JSON.stringify(ex.deny[k].reasons)) && S('unattended', k) === 'blocked' && ex.unattended[k].sent === 0), AM3X.map((k) => `${k}:${S('deny', k)}/${S('unattended', k)}`).join());
check('AM-3 (executor): under approve the same dust waits for the owner with the new-recipient reason; unset: signed under the micro-allowance as before', AM3X.every((k) => S('approve', k) === 'pending_approval' && ex.approve[k].sent === 0 && hasNR(ex.approve[k].reasons) && sentOk('unset', k)), AM3X.map((k) => `${k}:${S('approve', k)}/${S('unset', k)}`).join());
check('AM-3 (Firewall): the same dust through guardCalls is refused under deny, waits for the owner under approve, and passes with the rule unset', AM3F.every((k) => ex.deny[k].ok === false && ex.deny[k].status === 'blocked' && /new recipient/.test(ex.deny[k].reason + JSON.stringify(ex.deny[k].reasons)) && ex.approve[k].ok === false && ex.approve[k].status === 'pending_approval' && hasNR(ex.approve[k].reasons) && ex.unattended[k].ok === false && ex.unset[k].ok === true), JSON.stringify(AM3F.map((k) => [ex.deny[k].status, ex.approve[k].status, ex.unattended[k].status, ex.unset[k].status])));
// N-2: calls nested in a Multicall3-style aggregator
check('N-2: a bridge deposit for a new recipient inside an allowlisted aggregate3Value is refused under deny, parked under approve; a known recipient is sent; unset sends', S('deny', 'n2_nested_new') === 'blocked' && /new recipient: 0x7b7b/.test(why('deny', 'n2_nested_new')) && S('approve', 'n2_nested_new') === 'pending_approval' && ['approve', 'deny', 'unset'].every((m) => sentOk(m, 'n2_nested_known')) && sentOk('unset', 'n2_nested_new'), ['approve', 'deny', 'unset'].map((m) => `${m}:${S(m, 'n2_nested_new')}/${S(m, 'n2_nested_known')}:${why(m, 'n2_nested_known').slice(0, 140)}`).join(' | '));
check('N-2: a nested address argument with dirty upper bytes is held in every mode (parked, refused under deny), never sent', ['unset', 'approve', 'deny'].every((m) => ex[m].n2_nested_dirty.sent === 0) && ex.unset.n2_nested_dirty.reasons.some((r) => /non-zero upper bytes/.test(r)) && S('deny', 'n2_nested_dirty') === 'blocked', JSON.stringify(['unset', 'approve', 'deny'].map((m) => [S(m, 'n2_nested_dirty'), why(m, 'n2_nested_dirty').slice(0, 120)])));
// red team AM-1: an approved contract-call mandate never covers a call the simulation held (an address argument with
// non-zero upper bytes), rule off and on; the clean call under the same mandate is sent
const MODES4 = ['unset', 'approve', 'deny', 'unattended'];
const am1Refused = (m, k) => /simulation held it for a human \(.*dirty_address_args/.test(JSON.stringify(ex[m][k]?.mandate_refused ?? ''));
check('AM-1: under an approved contract-call mandate the clean deposit is sent (approved by the mandate) in every mode', MODES4.every((m) => sentOk(m, 'am1_mandate_clean') && /^mandate:/.test(String(ex[m].am1_mandate_clean.approved_by))), MODES4.map((m) => `${m}:${S(m, 'am1_mandate_clean')}:${ex[m].am1_mandate_clean?.approved_by}:${why(m, 'am1_mandate_clean').slice(0, 160)}`).join(' | '));
check('AM-1 (rule off): the same call with dirty upper bytes in the address argument is held for the owner, the mandate refused with the simulation hold, nothing sent', S('unset', 'am1_mandate_dirty') === 'pending_approval' && ex.unset.am1_mandate_dirty.sent === 0 && /non-zero upper bytes/.test(why('unset', 'am1_mandate_dirty')) && am1Refused('unset', 'am1_mandate_dirty') && S('unset', 'am1_mandate_dirty_new') === 'pending_approval' && ex.unset.am1_mandate_dirty_new.sent === 0, JSON.stringify([S('unset', 'am1_mandate_dirty'), ex.unset.am1_mandate_dirty?.mandate_refused, why('unset', 'am1_mandate_dirty').slice(0, 200)]));
check('AM-1 (rule on): approve parks both dirty calls, deny parks the known one and refuses the new one, unattended refuses both; never sent, never approved by the mandate', ['approve', 'deny', 'unattended'].every((m) => ['am1_mandate_dirty', 'am1_mandate_dirty_new'].every((k) => ex[m][k].sent === 0 && ex[m][k].approved_by == null)) && S('approve', 'am1_mandate_dirty') === 'pending_approval' && am1Refused('approve', 'am1_mandate_dirty') && S('approve', 'am1_mandate_dirty_new') === 'pending_approval' && S('deny', 'am1_mandate_dirty') === 'pending_approval' && am1Refused('deny', 'am1_mandate_dirty') && S('deny', 'am1_mandate_dirty_new') === 'blocked' && /new recipient: /.test(why('deny', 'am1_mandate_dirty_new')) && S('unattended', 'am1_mandate_dirty') === 'blocked' && ex.unattended.am1_mandate_dirty.unattended && am1Refused('unattended', 'am1_mandate_dirty') && S('unattended', 'am1_mandate_dirty_new') === 'blocked', JSON.stringify(['approve', 'deny', 'unattended'].map((m) => [m, S(m, 'am1_mandate_dirty'), S(m, 'am1_mandate_dirty_new'), ex[m].am1_mandate_dirty?.mandate_refused, why(m, 'am1_mandate_dirty_new').slice(0, 120)])));
// N-3: a swap whose only return has no price pays the pool
check('N-3: a router swap into a token without a price pays its pool: refused under deny, parked under approve (the pool named); unset sends', S('deny', 'n3_swap_unpriced') === 'blocked' && /new recipient: 0xe1e1/.test(why('deny', 'n3_swap_unpriced')) && S('approve', 'n3_swap_unpriced') === 'pending_approval' && sentOk('unset', 'n3_swap_unpriced'), ['unset', 'approve', 'deny'].map((m) => `${m}:${S(m, 'n3_swap_unpriced')}:${why(m, 'n3_swap_unpriced').slice(0, 160)}`).join(' | '));
// I-B: typed decoding, no false refusals
check('I-B: a V2 swap with amountOutMin >= 2^80 and a V3 swap with sqrtPriceLimitX96 = MAX_SQRT_RATIO - 1 are sent in every mode (no number read as a recipient)', ['unset', 'approve', 'deny'].every((m) => sentOk(m, 'ib_swap_big_min') && sentOk(m, 'ib_v3_price_limit')), ['unset', 'approve', 'deny'].map((m) => `${m}:${S(m, 'ib_swap_big_min')}/${S(m, 'ib_v3_price_limit')}:${why(m, 'ib_v3_price_limit').slice(0, 160)}`).join(' | '));
// I-A: only the zero address, precompiles and 0x…dEaD are never recipients
check('I-A: a router swap paying a vanity address (10 leading zero bytes) is refused under deny; unset sends', S('deny', 'ia_router_to_vanity') === 'blocked' && /new recipient: 0x000000000000000000007a7a/.test(why('deny', 'ia_router_to_vanity')) && sentOk('unset', 'ia_router_to_vanity'), `${S('deny', 'ia_router_to_vanity')}:${why('deny', 'ia_router_to_vanity').slice(0, 160)}`);
{
  const O = await import('../src/onchain.js');
  const w = (n) => BigInt(n).toString(16).padStart(64, '0');
  const p = (a) => a.toLowerCase().slice(2).padStart(64, '0');
  const R = A('7d'), T = A('e9');
  const hasR = (x) => x.addresses.includes(R) && !x.unverified.length;
  const dyn = (hex) => { const b = hex.replace(/^0x/, ''); return w(b.length / 2) + b.padEnd(Math.ceil(b.length / 64) * 64, '0'); };
  const decoded = {
    across: O.bridgeRecipients('0x7b939232' + p(A('99')) + p(R) + p(USDC) + p(USDC) + w(1) + w(1) + w(10) + p(A('5e')) + w(0) + w(0) + w(0) + w(0x180) + w(0)),
    opBridge: O.bridgeRecipients('0x540abf73' + p(USDC) + p(T) + p(R) + w(1) + w(200000) + w(0xc0) + w(0)),
    arbRetryable: O.bridgeRecipients('0x679b6ded' + p(R) + w(0) + w(0) + p(A('99')) + p(A('99')) + w(1) + w(1) + w(0x100) + w(0)),
    hop: O.bridgeRecipients('0xdeace8f5' + w(10) + p(R) + w(1) + w(0) + w(0) + p(A('00')) + w(0)),
    oft: O.bridgeRecipients('0xc7c7f5b3' + w(0x80) + w(1) + w(0) + p(A('99')) + w(30101) + p(R) + w(1) + w(1) + w(0xe0) + w(0x100) + w(0x120) + w(0) + w(0) + w(0)),
    oftDirty: O.bridgeRecipients('0xc7c7f5b3' + w(0x80) + w(1) + w(0) + p(A('99')) + w(30168) + '11'.repeat(32) + w(1) + w(1) + w(0xe0) + w(0x100) + w(0x120) + w(0) + w(0) + w(0)),
    stargateV1Bytes: O.bridgeRecipients('0x1114cd2a' + w(110) + p(A('99')) + w(0xa0) + w(1) + w(1) + dyn(R)),
  };
  // Across depositor (A('99')) and the Arbitrum refund addresses are recipients too: only R must be among them
  const hasOnlyR = (x, extra = []) => hasR(x) && x.addresses.every((a) => a === R || extra.includes(a));
  check('bridgeRecipients: Across depositV3, OP Stack bridgeERC20To, Arbitrum createRetryableTicket, Hop sendToL2, LayerZero OFT send and Stargate v1 swapETH name the destination recipient', hasOnlyR(decoded.across, [A('99')]) && hasOnlyR(decoded.opBridge) && hasOnlyR(decoded.arbRetryable, [A('99')]) && hasOnlyR(decoded.hop) && hasOnlyR(decoded.oft) && hasOnlyR(decoded.stargateV1Bytes), JSON.stringify(decoded));
  check('bridgeRecipients: an OFT SendParam.to with non-zero upper bytes cannot be verified', decoded.oftDirty.addresses.length === 0 && decoded.oftDirty.unverified.length === 1, JSON.stringify(decoded.oftDirty));
  // a bridge call inside a Safe execTransaction, an ERC-7579 batch and a Multicall3 aggregate3
  const inner = '0x9a2ac6d5' + p(R) + w(200000) + w(0x60) + w(0); // depositETHTo(R, gas, "")
  const innerWords = Math.ceil((inner.length - 2) / 64);
  const safeExec = '0x6a761202' + p(A('b5')) + w(1) + w(0x140) + w(0) + w(0) + w(0) + w(0) + p(A('00')) + p(A('00')) + w(0x140 + 32 + innerWords * 32) + dyn(inner) + w(0);
  const exec7579 = '0xe9ae5c53' + '01'.padEnd(64, '0') + w(0x40) + dyn(w(0x20) + w(1) + w(0x20) + p(A('b5')) + w(1) + w(0x60) + dyn(inner));
  const agg3 = '0x82ad56cb' + w(0x20) + w(1) + w(0x20) + p(A('b5')) + w(0) + w(0x60) + dyn(inner);
  check('bridgeRecipients decodes containers: Safe execTransaction, ERC-7579 batch execute, Multicall3 aggregate3', [safeExec, exec7579, agg3].every((d) => hasOnlyR(O.bridgeRecipients(d))), JSON.stringify([safeExec, exec7579, agg3].map((d) => O.bridgeRecipients(d))));
  const v3 = '0x04e45aaf' + p(USDC) + p(T) + w(500) + p(R) + w(1) + w(1) + w(1461446703485210103287273052203988822378723970341n);
  const batched = O.argAddresses('0x34fcd5be' + w(0x20) + w(1) + w(0x20) + p(A('a3')) + w(0) + w(0x60) + dyn(v3));
  check('argAddresses (I-B, N-2): exactInputSingle yields its address members only, never sqrtPriceLimitX96; inside a 4337 executeBatch, the target and the same members', JSON.stringify(O.argAddresses(v3).sort()) === JSON.stringify([USDC, T, R].sort()) && JSON.stringify(batched.sort()) === JSON.stringify([A('a3'), USDC, T, R].sort()), JSON.stringify([O.argAddresses(v3), batched]));
  check('argAddresses (I-A): the zero address, precompiles and 0x…dEaD are skipped; a vanity address with 10 zero bytes in a typed slot is kept', ((x) => x.length === 1 && x[0] === '0x00000000000000000000' + '7a'.repeat(10))(O.argAddresses('0x23b872dd' + p('0x000000000000000000000000000000000000dEaD') + p('0x00000000000000000000' + '7a'.repeat(10)) + w(1))) && O.argAddresses('0xa9059cbb' + p('0x0000000000000000000000000000000000000100') + w(1)).length === 0);
  check('dirtyAddressArgs: a dirty recipient of a known bridge (address argument) or inside a Multicall3 aggregate3 is reported', Boolean(O.dirtyAddressArgs('0x9a2ac6d5' + 'ff'.repeat(12) + R.slice(2) + w(1) + w(0x60) + w(0))) && Boolean(O.dirtyAddressArgs('0x82ad56cb' + w(0x20) + w(1) + w(0x20) + p(A('b5')) + w(0) + w(0x60) + dyn('0xf340fa01' + 'ff'.repeat(12) + R.slice(2)))));
}

// AL-5: an override URL's key never reaches a tool result (LEEWAY_SIGNER=smart, the RPC answers HTTP 429)
{
  const http = await import('node:http');
  const KEY = 'APIKEY0123456789SECRET';
  const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(429, { 'content-type': 'text/plain' }); res.end('rate limited'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const d5 = fs.mkdtempSync(path.join(dir, 'al5-'));
  const client = new Client({ name: 'al5', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...baseEnv(d5), LEEWAY_SIGNER: 'smart', LEEWAY_RPC_BASE_SEPOLIA: `http://127.0.0.1:${srv.address().port}/v2/${KEY}` }, stderr: 'pipe' }));
  const r = await client.callTool({ name: 'wallet_info', arguments: {} });
  const text = r.content?.map((c) => c.text).join('\n') ?? '';
  await client.close(); srv.close();
  check('AL-5: wallet_info with a failing override RPC never shows the URL\'s key (results are scrubbed, errors keep their first line)', text.length > 0 && !text.includes(KEY), text.slice(0, 300));
}
// AL-6: an override spelled in another case is an error, never silently ignored
{
  const env6 = { ...baseEnv(fs.mkdtempSync(path.join(dir, 'al6-'))) };
  for (const k of Object.keys(env6)) if (/^leeway_rpc_/i.test(k)) delete env6[k];
  env6.leeway_rpc_base_sepolia = 'http://127.0.0.1:8545/';
  const r6 = spawnSync(process.execPath, ['--input-type=module', '-e', `const d = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'data.js')).href)}); const c = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'config.js')).href)}); console.log(JSON.stringify({ o: d.RPC_OVERRIDDEN, e: c.configErrors }));`], { env: env6, encoding: 'utf8' });
  const j6 = JSON.parse(r6.stdout.trim() || '{}');
  check('AL-6: leeway_rpc_base_sepolia (lower case) is a configuration error naming the upper-case spelling', (j6.e ?? []).some((x) => /leeway_rpc_base_sepolia is not read: RPC overrides are spelled in upper case \(LEEWAY_RPC_BASE_SEPOLIA\)/i.test(x)), r6.stdout + r6.stderr);
}

// AL I-E: the spend-permission RPC, bundler and paymaster URLs are scrubbed like RPC overrides
{
  const KEY = 'K3YSECRET0123456789';
  const envE = { ...baseEnv(fs.mkdtempSync(path.join(dir, 'ie-'))), LEEWAY_SP_RPC: `https://sp.example/v2/${KEY}a`, LEEWAY_BUNDLER_URL: `https://bundler.example/rpc?apikey=${KEY}b`, LEEWAY_PAYMASTER_URL: `https://pm.example/${KEY}c/` };
  const rE = spawnSync(process.execPath, ['--input-type=module', '-e', `const d = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'data.js')).href)}); console.log(JSON.stringify(d.scrubRpcUrls('a ' + process.env.LEEWAY_SP_RPC + ' b ' + process.env.LEEWAY_BUNDLER_URL + ' c ' + process.env.LEEWAY_PAYMASTER_URL.slice(0, -1) + ' d')));`], { env: envE, encoding: 'utf8' });
  const outE = String(JSON.parse(rE.stdout.trim() || '""'));
  check('AL I-E: scrubRpcUrls hides LEEWAY_SP_RPC, LEEWAY_BUNDLER_URL and LEEWAY_PAYMASTER_URL (scheme and host kept)', outE.length > 0 && !outE.includes(KEY) && outE.includes('https://sp.example/') && outE.includes('https://bundler.example/') && outE.includes('https://pm.example/'), rE.stdout + rE.stderr);
}

/* ================= settings and the config file ================= */
const C = await import('../src/configfile.js');
const cfg = await import('../src/config.js');
const merge = (env, values, trusted = false) => { const e = { ...env }; const st = C.mergeConfig(e, values, { trusted }); return { e, st }; };
const ign = (st, k) => st.ignored.some((x) => x.key === k);
check('both settings are known keys (config-hardening lists every LEEWAY_* name)', C.KNOWN_KEYS.has('LEEWAY_NEW_RECIPIENT') && C.KNOWN_KEYS.has('LEEWAY_APPROVE_ALLOW'));
check('newRecipientSetting: unset / empty / off is off; approve; deny; anything else is an error read as deny', cfg.newRecipientSetting({}).mode === 'off' && cfg.newRecipientSetting({ LEEWAY_NEW_RECIPIENT: ' ' }).mode === 'off' && cfg.newRecipientSetting({ LEEWAY_NEW_RECIPIENT: 'APPROVE' }).mode === 'approve' && cfg.newRecipientSetting({ LEEWAY_NEW_RECIPIENT: 'deny' }).mode === 'deny' && ((r) => r.mode === 'deny' && /LEEWAY_NEW_RECIPIENT="yes" is invalid/.test(r.error))(cfg.newRecipientSetting({ LEEWAY_NEW_RECIPIENT: 'yes' })));
let m = merge({}, { LEEWAY_NEW_RECIPIENT: 'deny' });
check('untrusted config file: LEEWAY_NEW_RECIPIENT may be turned on (off → deny)', m.e.LEEWAY_NEW_RECIPIENT === 'deny');
m = merge({ LEEWAY_NEW_RECIPIENT: 'approve' }, { LEEWAY_NEW_RECIPIENT: 'deny' });
check('untrusted config file: approve → deny (tighter) is applied', m.e.LEEWAY_NEW_RECIPIENT === 'deny');
m = merge({ LEEWAY_NEW_RECIPIENT: 'deny' }, { LEEWAY_NEW_RECIPIENT: 'off' });
check('untrusted config file: deny → off (looser) is ignored', m.e.LEEWAY_NEW_RECIPIENT === 'deny' && ign(m.st, 'LEEWAY_NEW_RECIPIENT'));
m = merge({ LEEWAY_NEW_RECIPIENT: 'deny' }, { LEEWAY_NEW_RECIPIENT: 'approve' });
check('untrusted config file: deny → approve (looser) is ignored', m.e.LEEWAY_NEW_RECIPIENT === 'deny');
m = merge({}, { LEEWAY_NEW_RECIPIENT: 'sometimes' });
check('untrusted config file: an invalid value is an error', m.st.errors.some((x) => /LEEWAY_NEW_RECIPIENT/.test(x)));
const P1 = `base-sepolia:${A('5a')}:${USDC}:100`;
m = merge({}, { LEEWAY_APPROVE_ALLOW: P1 });
check('untrusted config file: allowance pins cannot be added without the environment', !m.e.LEEWAY_APPROVE_ALLOW && ign(m.st, 'LEEWAY_APPROVE_ALLOW'));
m = merge({ LEEWAY_APPROVE_ALLOW: P1 }, { LEEWAY_APPROVE_ALLOW: `base-sepolia:${A('5a')}:${USDC}:40,base-sepolia:${A('5b')}:${USDC}:100` });
check('untrusted config file: it can only narrow the environment\'s pins (env ∩ file, the lower max; a new spender is dropped)', m.e.LEEWAY_APPROVE_ALLOW === `base-sepolia:${A('5a')}:${USDC}:40`, m.e.LEEWAY_APPROVE_ALLOW);
m = merge({ LEEWAY_APPROVE_ALLOW: P1 }, { LEEWAY_APPROVE_ALLOW: `base-sepolia:${A('5a')}:${USDC}:500` });
check('untrusted config file: a higher max for the same pin keeps the environment\'s', m.e.LEEWAY_APPROVE_ALLOW === P1, m.e.LEEWAY_APPROVE_ALLOW);
m = merge({ LEEWAY_APPROVE_ALLOW: P1 }, { LEEWAY_APPROVE_ALLOW: 'nonsense' });
check('untrusted config file: a malformed pin is an error', m.st.errors.some((x) => /LEEWAY_APPROVE_ALLOW in the config file entry "nonsense" is invalid/.test(x)), JSON.stringify(m.st.errors));
m = merge({}, { LEEWAY_APPROVE_ALLOW: P1, LEEWAY_NEW_RECIPIENT: 'approve' }, true);
check('trusted config file: may set both', m.e.LEEWAY_APPROVE_ALLOW === P1 && m.e.LEEWAY_NEW_RECIPIENT === 'approve');
const pp = cfg.parseApprovePins(`base-sepolia:${A('5a')}:${USDC}:10, base:${A('5a')}:${USDC}:5 base:${A('5a')}:${USDC}:3 base:${A('5a')}:${USDC}:0 bad:entry base:0x12:${USDC}:1 base:${A('5a')}:${USDC}:1e3`);
check('parseApprovePins: chain pins, the lower max for a repeat, zero / malformed / bad addresses / exponents refused', pp.pins.length === 2 && pp.pins.find((p) => p.chain === 'base')?.max === '3' && pp.errors.length === 4, JSON.stringify(pp));
const noChain = cfg.parseApprovePins(`${A('5a')}:${USDC}:10`);
check('AL I-2: a pin without a chain is refused (an address may be someone else\'s contract on another chain)', noChain.pins.length === 0 && /name the chain/.test(noChain.errors[0] ?? ''), JSON.stringify(noChain));
const AP = await import('../src/approvalpins.js');
const pins = AP.parseApprovePins(`base-sepolia:${A('5a')}:${USDC}:1.5`).pins;
check('pinAllows: atomic compare in the token\'s decimals (1.5 USDC = 1500000), zero and unlimited never, unknown decimals never, other chain never', AP.pinAllows('base-sepolia', USDC, A('5a'), 1_500_000n, 6, pins) && !AP.pinAllows('base-sepolia', USDC, A('5a'), 1_500_001n, 6, pins) && !AP.pinAllows('base-sepolia', USDC, A('5a'), 0n, 6, pins) && !AP.pinAllows('base-sepolia', USDC, A('5a'), 2n ** 255n, 6, pins) && !AP.pinAllows('base-sepolia', USDC, A('5a'), 1n, null, pins) && !AP.pinAllows('base', USDC, A('5a'), 1n, 6, pins) && !AP.pinAllows('base-sepolia', USDC, A('5b'), 1n, 6, pins));
const boot = spawnSync(process.execPath, [SERVER, 'doctor'], { env: { ...baseEnv(fs.mkdtempSync(path.join(dir, 'doc-'))), LEEWAY_NEW_RECIPIENT: 'maybe', LEEWAY_APPROVE_ALLOW: `mars:${A('5a')}:${USDC}:1` }, encoding: 'utf8', timeout: 60000 });
check('the server reports invalid values (LEEWAY_NEW_RECIPIENT, an unknown chain in a pin) and refuses to start', /LEEWAY_NEW_RECIPIENT="maybe" is invalid/.test(boot.stdout + boot.stderr) && /LEEWAY_APPROVE_ALLOW entry ".*" is invalid: unknown chain "mars"/.test(boot.stdout + boot.stderr), (boot.stdout + boot.stderr).slice(0, 500));
const doc2 = spawnSync(process.execPath, [SERVER, 'doctor'], { env: { ...baseEnv(fs.mkdtempSync(path.join(dir, 'doc-'))), LEEWAY_NEW_RECIPIENT: 'deny', LEEWAY_APPROVE_ALLOW: P1 }, encoding: 'utf8', timeout: 60000 });
const doc0 = spawnSync(process.execPath, [SERVER, 'doctor'], { env: baseEnv(fs.mkdtempSync(path.join(dir, 'doc-'))), encoding: 'utf8', timeout: 60000 });
check('doctor shows both settings when set, and neither line when unset', /new recipients .*LEEWAY_NEW_RECIPIENT=deny/.test(doc2.stdout) && /allowance pins .*0x5a5a/.test(doc2.stdout) && !/new recipients|allowance pins/.test(doc0.stdout), doc2.stdout.slice(0, 200));

/* ================= policy file: the recipient condition ================= */
const PF = await import('../src/policyfile.js');
const v1 = PF.validatePolicy({ version: 1, rules: [{ name: 'r', when: { recipient: 'new' }, effect: 'deny' }] });
const vb = PF.validatePolicy({ version: 2, rules: [{ name: 'r', when: { recipient: 'unknown' }, effect: 'deny' }] });
const v2 = PF.validatePolicy({ version: 2, rules: [{ name: 'first-pay', when: { recipient: 'new' }, effect: 'needs_approval' }] });
check('policy file: "recipient" needs version 2; only "new" or "known"', !v1.doc && /needs "version": 2/.test(v1.errors.join()) && !vb.doc && /expected "new"/.test(vb.errors.join()) && v2.doc?.rules[0].when.recipient === 'new');
check('policy file: describeRule names it', /recipient new/.test(PF.describeRule(v2.doc.rules[0])));
const ar = (input, opts) => PF.applyRules(v2.doc, input, opts);
check('applyRules: new matches, known does not; unknown status fails closed for a transfer, not for a swap', ar({ type: 'transfer', recipient: 'new', valueUsd: 1, at: Date.now() }).decision === 'needs_approval' && ar({ type: 'transfer', recipient: 'known', valueUsd: 1, at: Date.now() }).decision === 'allow' && ar({ type: 'transfer', valueUsd: 1, at: Date.now() }).decision === 'needs_approval' && ar({ type: 'swap', valueUsd: 1, at: Date.now() }).decision === 'allow');
const { replayEntries } = await import('../src/policycli.js');
const rows = replayEntries(v2.doc, [
  { seq: 1, at: new Date().toISOString(), valueUsd: 1, counterparty: A('11'), action: { type: 'transfer' }, approval: 'ABCDEF12' },
  { seq: 2, at: new Date().toISOString(), valueUsd: 1, counterparty: A('11'), action: { type: 'transfer' } },
  { seq: 3, at: new Date().toISOString(), valueUsd: 1, counterparty: A('22'), action: { type: 'transfer' } },
  { seq: 4, at: new Date().toISOString(), valueUsd: 1, counterparty: A('33'), action: { type: 'transfer' } },
], { knownConfig: [A('33')] });
check('policy replay: the status is rebuilt from earlier owner-approved entries and the configured counterparties', rows.map((r) => r.decision).join() === 'needs_approval,allow,needs_approval,allow', rows.map((r) => r.decision).join());

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} of ${passed + failed} recipient-guard checks FAILED` : `all ${passed} recipient-guard checks passed`}`);
if (failed) process.exit(1);
