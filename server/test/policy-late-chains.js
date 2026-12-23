// Chains Leeway learns after a policy file was written (red team rt-hyperevm H-2). Before hyperevm and elysium were known,
// an action on them had an unknown chain, so a deny rule that lists chains ("every mainnet is refused": the 1.9.0
// testnet-only and conservative templates, as users copied them) applied to it (fail closed). Once the chains were known,
// the same file let them through: not in its list. The MCP gateway reads the chain from an upstream wallet tool's
// arguments, so this needed no LEEWAY_EXECUTION_CHAINS. Now, for the restricting rules of a file that names no chain of a
// later generation (data.js LATE_CHAINS), that chain stays unknown, as when the file was written. A file that names one
// decides itself; allow rules (budgets) see the chain as known. Offline, no network; state in a temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-late-chains-'));
// 1.9.0 testnet-only, as shipped on 114e3d1c (the rule users copied): every mainnet of the day, no hyperevm / elysium
const OLD_TESTNET_ONLY = { version: 1, rules: [
  { name: 'testnets-only', when: { chain: ['ethereum', 'base', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'robinhood', 'gnosis', 'celo', 'mode'] }, effect: 'deny' },
  { name: 'testnet-budget', effect: 'allow', budget: { per_tx_usd: 5, daily_usd: 20, over: 'needs_approval' } },
] };
const policyFile = path.join(dir, 'leeway.policy.json');
fs.writeFileSync(policyFile, JSON.stringify(OLD_TESTNET_ONLY, null, 2));
Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER').forEach((k) => delete process.env[k]);
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_POLICY_FILE: policyFile, LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'),
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_RADAR: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_HARD_CAP_USD: '500',
});
const pf = await import('../src/policyfile.js');
const { LATE_CHAINS, CHAINS } = await import('../src/data.js');
const P = await import('../src/policy.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (!cond) failed++; };
const doc = (o) => { const p = pf.validatePolicy(o); if (!p.doc) throw new Error(p.errors.join('; ')); return p.doc; };
const decide = (d, chain, type = 'transfer', usd = 1) => pf.applyRules(d, { ...pf.normAction({ type, chain, assets: ['native'] }), counterparty: '0x2222222222222222222222222222222222222222', valueUsd: usd }, { base: 'allow' });

check('LATE_CHAINS: hyperevm, elysium and elysium-testnet are generation 1, and every one is a chain', LATE_CHAINS?.hyperevm === 1 && LATE_CHAINS.elysium === 1 && LATE_CHAINS['elysium-testnet'] === 1 && Object.keys(LATE_CHAINS).every((c) => CHAINS[c]));

// a file written before the chains existed: its deny list refuses them, as it did then
const old = doc(OLD_TESTNET_ONLY);
for (const c of ['hyperevm', 'elysium', 'elysium-testnet']) {
  const r = decide(old, c);
  check(`1.9.0 testnet-only: a transfer on ${c} is refused by "testnets-only" (the chain is unknown to this file, as in 1.9.0)`, r.decision === 'deny' && r.matched.some((m) => m.rule === 'testnets-only'), JSON.stringify(r.matched));
}
check('1.9.0 testnet-only: a transfer on ethereum is still refused, one on base-sepolia still allowed', decide(old, 'ethereum').decision === 'deny' && decide(old, 'base-sepolia').decision === 'allow');
check('pf.unknownLateChains names the three for that file', JSON.stringify(pf.unknownLateChains?.(old)) === JSON.stringify(['hyperevm', 'elysium', 'elysium-testnet']));

// the conservative starter of 1.9.0 (deny every chain but Base and the testnets)
const oldCons = doc({ version: 1, rules: [{ name: 'base-and-testnets-only', when: { chain: ['ethereum', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'robinhood', 'gnosis', 'celo', 'mode'] }, effect: 'deny' }] });
check('1.9.0 conservative: hyperevm and elysium are refused', decide(oldCons, 'hyperevm').decision === 'deny' && decide(oldCons, 'elysium').decision === 'deny');

// a needs_approval rule that lists chains fails closed the same way
const oldNa = doc({ version: 1, rules: [{ name: 'mainnets-ask', when: { chain: ['ethereum', 'base'] }, effect: 'needs_approval' }] });
check('1.9.0 needs_approval chain list: hyperevm asks the owner, as an unknown chain did', decide(oldNa, 'hyperevm').decision === 'needs_approval');

// a file that names a chain of the generation decides itself (the shipped templates of this release)
const knows = doc({ version: 1, rules: [
  { name: 'refuse', when: { chain: ['ethereum', 'base', 'hyperevm', 'elysium'] }, effect: 'deny' },
  { name: 'budget', effect: 'allow', budget: { per_tx_usd: 5, over: 'needs_approval' } },
] });
check('a file naming hyperevm: hyperevm and elysium refused by its list, elysium-testnet (not listed) allowed', decide(knows, 'hyperevm').decision === 'deny' && decide(knows, 'elysium').decision === 'deny' && decide(knows, 'elysium-testnet').decision === 'allow', JSON.stringify(decide(knows, 'elysium-testnet').matched));
const shipped = doc(JSON.parse(fs.readFileSync(new URL('../../examples/policies/templates/testnet-only/leeway.policy.json', import.meta.url), 'utf8')));
check('the shipped testnet-only template: hyperevm refused, elysium-testnet allowed within its budget', decide(shipped, 'hyperevm').decision === 'deny' && decide(shipped, 'elysium-testnet').decision === 'allow');
const optIn = doc({ version: 1, rules: [
  { name: 'refuse-eth', when: { chain: ['ethereum'] }, effect: 'deny' },
  { name: 'hype-budget', when: { chain: ['hyperevm'] }, effect: 'allow', budget: { per_tx_usd: 50, over: 'needs_approval' } },
] });
check('a file that names hyperevm in an allow rule only: its deny list (ethereum) does not refuse hyperevm', decide(optIn, 'hyperevm').decision === 'allow');

// not_in lists refused them before and after; allow rules with a budget see the chain as known (stricter)
const notIn = doc({ version: 2, rules: [{ name: 'base-only', when: { chain: { not_in: ['base'] } }, effect: 'deny' }] });
check('a not_in deny rule refuses hyperevm (unchanged)', decide(notIn, 'hyperevm').decision === 'deny');
const budgetNotIn = doc({ version: 2, rules: [{ name: 'off-base-budget', when: { chain: { not_in: ['base'] } }, effect: 'allow', budget: { per_tx_usd: 5, over: 'needs_approval' } }] });
check('an allow rule with a budget over chains not_in [base]: a $10 action on hyperevm is over it (the chain is known to budgets)', decide(budgetNotIn, 'hyperevm', 'transfer', 10).decision === 'needs_approval');

// end to end: the decision the executors and the MCP gateway get (policy.js evaluate with LEEWAY_POLICY_FILE)
for (const c of ['hyperevm', 'elysium']) {
  const r = P.evaluate({ valueUsd: 1, recipient: '0x2222222222222222222222222222222222222222', action: { type: 'transfer', chain: c, assets: ['native'] } });
  check(`evaluate with the 1.9.0 testnet-only file: a $1 transfer on ${c} is denied`, r.decision === 'deny' && (r.reasons || []).some((x) => x.includes('testnets-only')), JSON.stringify([r.decision, r.reasons]));
}
const rb = P.evaluate({ valueUsd: 1, recipient: '0x2222222222222222222222222222222222222222', action: { type: 'transfer', chain: 'base-sepolia', assets: ['native'] } });
check('evaluate with the same file: a $1 transfer on base-sepolia is allowed', rb.decision === 'allow', JSON.stringify([rb.decision, rb.reasons]));

fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nall late-chain policy checks passed');
