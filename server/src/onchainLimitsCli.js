// `leeway-mcp onchain-limits ...` (0.8 spike, read-only). Loaded only by that subcommand.
//
//   onchain-limits init --account <owner smart wallet> [--chain base-sepolia] [--token USDC] [--allowance <units>] [--period <sec>] [--days 30] [--spender <addr>]
//        writes the permission file and prints what the owner signs (EIP-712) or sends (one tx)
//   onchain-limits status [--file <path>]           approval, current period, remaining, exposure
//   onchain-limits typed-data [--file <path>]       eth_signTypedData_v4 JSON for the owner's wallet
//   onchain-limits spend-calldata <amount> [--file]  the call the agent would send (not sent), plus a dry run
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, http, parseUnits } from 'viem';
import {
  onchainLimitsMode, SP_CHAINS, SPEND_PERMISSION_MANAGER, permissionFromPolicy, permissionHash, typedData, readStatus,
  buildSpendCall, buildApproveWithSignatureCall, buildOwnerSetupCall, buildOwnerRevokeCall, checkSpend, simulateSpend,
  permissionFile, serializePermission, loadPermission, formatAmount, tokenInfo,
} from './onchainLimits.js';

const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
export const clientFor = (chain, env = process.env) => createPublicClient({ transport: http(env.LEEWAY_SP_RPC || SP_CHAINS[chain].rpc, { timeout: 15_000 }) });

export async function runCli(args, env = process.env) {
  const sub = args[0] || 'status';
  const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
  let mode;
  try { mode = onchainLimitsMode(env); } catch (e) { console.error(e.message); return 1; }
  if (mode === 'off') {
    console.log('On-chain limits are off. This is a 0.8 preview: set LEEWAY_ONCHAIN_LIMITS=spend-permissions to try it (read-only, nothing is sent).');
    return 0;
  }
  const file = opt('file', permissionFile(env));
  try {
    if (sub === 'init') return await init(opt, file, env, args);
    if (!fs.existsSync(file)) { console.error(`no permission file at ${file}. Run: leeway-mcp onchain-limits init --account <owner smart wallet>`); return 1; }
    const { chain, permission: p, signature } = loadPermission(file);
    const id = SP_CHAINS[chain].id;
    const tok = tokenInfo(chain, p.token);
    if (sub === 'typed-data') { console.log(json(typedData(p, id, { json: true }))); return 0; }
    if (sub === 'status') {
      const s = await readStatus(clientFor(chain, env), p, { chainId: id });
      const amt = (u) => `${formatAmount(u, tok.decimals)} ${tok.symbol}`;
      console.log(`on-chain limits · Coinbase SpendPermissionManager ${SPEND_PERMISSION_MANAGER} on ${chain}`);
      console.log(`  account   ${p.account}  (owner's smart wallet, deployed: ${s.accountDeployed}, manager is owner: ${s.managerIsOwner})`);
      console.log(`  spender   ${p.spender}  (agent)`);
      console.log(`  limit     ${amt(p.allowance)} per ${p.period}s, ${iso(p.start)} → ${iso(p.end)}`);
      console.log(`  hash      ${s.hash}  (matches chain: ${s.hashMatches})`);
      console.log(`  state     approved: ${s.approved}, revoked: ${s.revoked}`);
      if (s.period) console.log(`  period    ${iso(s.period.start)} → ${iso(s.period.end)}: spent ${amt(s.period.spend)}, left ${amt(s.remaining)}, spendable now ${amt(s.spendable)}`);
      if (s.exposure) console.log(`  exposure  if the agent key leaks and nobody revokes: up to ${amt(s.exposure.total)} more (${s.exposure.laterPeriods} later periods)`);
      console.log(s.ok ? '  status    OK: spends within the limit will pass on chain' : `  status    NOT READY: ${s.reason}`);
      if (args.includes('--json')) console.log(json(s));
      return s.ok ? 0 : 2;
    }
    if (sub === 'spend-calldata') {
      const raw = args[1];
      if (!raw || raw.startsWith('--')) { console.error('usage: leeway-mcp onchain-limits spend-calldata <amount in token units>'); return 1; }
      const value = tok.decimals == null ? BigInt(raw) : parseUnits(raw, tok.decimals);
      const client = clientFor(chain, env);
      const s = await readStatus(client, p, { chainId: id });
      const calls = [];
      if (!s.approved && signature) calls.push({ step: 'approveWithSignature (registers the owner signature)', ...buildApproveWithSignatureCall(p, signature) });
      calls.push({ step: `spend ${raw} ${tok.symbol} to the spender`, ...buildSpendCall(p, value) });
      const pre = checkSpend(s, value);
      const sim = await simulateSpend(client, p, value); // eth_call from the spender: the contract's own verdict
      console.log(json({ from: p.spender, chain, calls, preflight: pre, dry_run: sim, sent: false }));
      return 0;
    }
    console.error(`unknown subcommand "${sub}". Use: init | status | typed-data | spend-calldata <amount>`);
    return 1;
  } catch (e) {
    console.error(`onchain-limits: ${String(e.shortMessage || e.message).split('\n')[0]}`);
    return 1;
  }
}

async function init(opt, file, env, args) {
  const chain = opt('chain', env.LEEWAY_SP_CHAIN || 'base-sepolia');
  if (!SP_CHAINS[chain]) throw new Error(`unsupported chain ${chain}`);
  const account = opt('account', env.LEEWAY_SP_ACCOUNT);
  if (!account) throw new Error('usage: leeway-mcp onchain-limits init --account <owner smart wallet> [--spender <agent>] [--token USDC] [--allowance <units>] [--period 86400] [--days 30]');
  let spender = opt('spender', env.LEEWAY_SP_SPENDER);
  if (!spender) { const { agentAddress } = await import('./wallet.js'); spender = await agentAddress(chain); }
  if (!spender) throw new Error('no agent wallet: run `leeway-mcp init-wallet` or pass --spender');
  const { policy } = await import('./policy.js');
  const p = permissionFromPolicy({ policy, chain, account, spender, token: opt('token', 'USDC'), allowance: opt('allowance'), period: Number(opt('period', 86400)), days: Number(opt('days', 30)) });
  const id = SP_CHAINS[chain].id;
  if (fs.existsSync(file) && !args.includes('--force')) throw new Error(`${file} exists; pass --force to replace it`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, json(serializePermission(p, { chain, hash: permissionHash(p, id), createdAt: new Date().toISOString() })) + '\n');
  let managerIsOwner = null;
  try { managerIsOwner = (await readStatus(clientFor(chain, env), p, { chainId: id })).managerIsOwner; } catch { /* offline: show both */ }
  const tok = tokenInfo(chain, p.token);
  console.log(`Wrote ${file}\n`);
  console.log(`Permission: ${p.spender} may pull up to ${formatAmount(p.allowance, tok.decimals)} ${tok.symbol} per ${p.period}s from ${p.account}, ${iso(p.start)} → ${iso(p.end)}.`);
  console.log(`Hash: ${permissionHash(p, id)}\n`);
  console.log('Owner, choose one (from your own wallet, never from the agent machine):');
  console.log('  A) Coinbase Smart Wallet / Base Account: sign this EIP-712 message (eth_signTypedData_v4), then give the signature to Leeway:');
  console.log(json(typedData(p, id, { json: true })));
  console.log(`\n  B) EOA owner of the smart wallet: send this one transaction from that EOA (adds the manager as owner if needed, approves):`);
  console.log(json({ chainId: id, ...buildOwnerSetupCall(p, { managerIsOwner: managerIsOwner === true }) }));
  console.log('\nTo revoke later (from the owner):');
  console.log(json({ chainId: id, ...buildOwnerRevokeCall(p) }));
  return 0;
}
