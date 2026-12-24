// `leeway-mcp onchain-limits ...` (0.8). Loaded only by that subcommand. Off unless
// LEEWAY_ONCHAIN_LIMITS=spend-permissions. Configuration: see the top of src/onchainLimits.js.
//
//   init [--account <owner wallet>] [--spender <addr>] [--force]   write the permission (from the policy limits) and
//                                                                 print the signing link
//   renew                                                         permission for the next term (starts when the
//                                                                 current one ends), stored as `next`
//   link [--revoke] [--next]                                      the signing (or revoke) link for the owner
//   typed-data [--next]                                           eth_signTypedData_v4 JSON for any wallet
//   store-signature <0x…> [--offline]                             verify the owner's signature and store it
//   status [--json]                                               approval, period, remaining, expiry, ledger match
//   spend-calldata <amount>                                       the pull the agent would send, plus a dry run (not sent)
//   revoke                                                        owner: the revoke call and link (nothing is sent)
//   revoke-as-spender --yes                                       agent kill switch: sends revokeAsSpender with the agent key
import { createPublicClient, http, parseUnits } from 'viem';
import * as OL from './onchainLimits.js';
import { simulatePull } from './onchainFunding.js';

const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
export const clientFor = (cfg) => createPublicClient({ transport: http(cfg.rpc, { timeout: 15_000 }) });
const USAGE = 'init | renew | link [--revoke] | typed-data [--next] | store-signature <sig> | status [--json] | spend-calldata <amount> | revoke | revoke-as-spender --yes';

export async function runCli(args, env = process.env) {
  const sub = args[0] || 'status';
  const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def; };
  const flag = (name) => args.includes(`--${name}`);
  // an unknown subcommand is a usage error (exit 2, docs/EXIT_CODES.md), also while on-chain limits are off
  if (!['init', 'renew', 'link', 'typed-data', 'store-signature', 'status', 'spend-calldata', 'revoke', 'revoke-as-spender'].includes(sub)) {
    console.error(`unknown subcommand "${String(sub).replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}"\nusage: leeway-mcp onchain-limits ${USAGE}`);
    return 2;
  }
  let mode;
  try { mode = OL.onchainLimitsMode(env); } catch (e) { console.error(e.message); return 1; }
  if (mode === 'off') {
    console.log('On-chain limits are off. Set LEEWAY_ONCHAIN_LIMITS=spend-permissions (and LEEWAY_SP_ACCOUNT=<your smart wallet>) to use them. See docs/ONCHAIN_LIMITS.md.');
    return 0;
  }
  try {
    // the agent's kill switch must work in any account mode; everything else needs smart mode (or LEEWAY_SP_ALLOW_EOA=1)
    const cfg = OL.spConfig(env, { requireSmart: sub !== 'revoke-as-spender' });
    const file = opt('file', cfg.file);
    const { policy, ledgerEntries } = await import('./policy.js');
    const spender = async () => opt('spender', env.LEEWAY_SP_SPENDER) || (await (await import('./wallet.js')).agentAddress(cfg.chain));
    if (sub === 'init' || sub === 'renew') return await init({ sub, cfg, file, policy, spender, opt, flag });
    const store = OL.loadStore(file);
    if (!store) { console.error(`no permission file at ${file}. Run: leeway-mcp onchain-limits init`); return 1; }
    const p = store.permission;
    const amt = (u) => `${OL.formatAmount(u, cfg.decimals)} ${cfg.token}`;
    const pick = () => { const x = flag('next') ? store.next?.permission : p; if (!x) throw new Error('no renewal stored: run `onchain-limits renew`'); return x; };
    if (sub === 'typed-data') { console.log(json(OL.typedData(pick(), cfg.chainId, { json: true }))); return 0; }
    if (sub === 'link') { console.log(OL.permitLink(pick(), cfg, flag('revoke') ? 'revoke' : 'sign')); return 0; }
    if (sub === 'store-signature') {
      const sig = args[1];
      if (!sig || sig.startsWith('--')) { console.error('usage: leeway-mcp onchain-limits store-signature <0x signature from the signing page or your wallet>'); return 2; }
      const r = await OL.storeSignature({ file, signature: sig.trim(), client: flag('offline') ? null : clientFor(cfg), cfg, spender: await spender(), policy });
      console.log(`Signature verified (${r.method}) and stored for the ${r.slot === 'next' ? 'renewal' : 'current'} permission ${r.hash}.`);
      console.log('Leeway registers it on chain (approveWithSignature) in the same batch as the first spend it covers. Check: leeway-mcp onchain-limits status');
      return 0;
    }
    if (sub === 'status') {
      const { createFunding, realAdapter } = await import('./onchainFunding.js');
      const s = await createFunding({ cfg: { ...cfg, file }, adapter: realAdapter(cfg), send: null, policy, ledgerEntries: () => ledgerEntries({ days: Math.ceil(cfg.period / 86400) + 1 }) }).summary();
      console.log(`on-chain limits · Coinbase SpendPermissionManager ${OL.SPEND_PERMISSION_MANAGER} on ${cfg.chain}`);
      console.log(`  state     ${s.state}${s.hash ? `  (permission ${s.hash})` : ''}`);
      console.log(`  account   ${p.account}  (owner wallet; manager is owner: ${s.managerIsOwner})`);
      console.log(`  spender   ${p.spender}  (agent)`);
      for (const l of s.lines) console.log(`  · ${l}`);
      for (const w of s.warnings) console.log(`  ! ${w}`);
      if (flag('json')) console.log(json(s));
      return s.ok || s.state === 'signed' ? 0 : 2;
    }
    if (sub === 'spend-calldata') {
      const raw = args[1];
      if (!raw || raw.startsWith('--')) { console.error('usage: leeway-mcp onchain-limits spend-calldata <amount in USDC>'); return 2; }
      const value = parseUnits(raw, cfg.decimals);
      const client = clientFor(cfg);
      const s = await OL.readStatus(client, p, { chainId: cfg.chainId });
      const calls = [];
      if (!s.approved && store.signature) calls.push({ step: 'approveWithSignature (registers the owner signature)', ...OL.buildApproveWithSignatureCall(p, store.signature) });
      calls.push({ step: `spend ${raw} ${cfg.token} to the spender`, ...OL.buildSpendCall(p, value) });
      const dry = await simulatePull(client, p, value, { signature: store.signature, approved: s.approved });
      console.log(json({ from: p.spender, chain: cfg.chain, calls, preflight: OL.checkSpend(s, value), dry_run: dry, sent: false }));
      return 0;
    }
    if (sub === 'revoke') {
      const r = OL.ownerRevokeCalls(p);
      console.log(`Revoke the on-chain permission ${OL.permissionHash(p, cfg.chainId)} (${amt(p.allowance)} per period to ${p.spender}).`);
      console.log('Do it from YOUR wallet, not from the agent machine. Any of:');
      console.log(`  1) Open the signing page in revoke mode and confirm in your wallet:\n     ${OL.permitLink(p, cfg, 'revoke')}`);
      console.log('  2) Send this call from your smart wallet (wallet_sendCalls / eth_sendTransaction with from = your wallet):');
      console.log(json({ chainId: cfg.chainId, ...r.wallet_call }));
      console.log('  3) If your smart wallet has an EOA owner (MetaMask, Ledger), send this transaction from that EOA:');
      console.log(json({ chainId: cfg.chainId, ...r.eoa_owner_tx }));
      console.log('A revoke is permanent for this permission. The agent can also stop itself: leeway-mcp onchain-limits revoke-as-spender --yes');
      return 0;
    }
    if (sub === 'revoke-as-spender') {
      if (!flag('yes')) { console.error('This sends revokeAsSpender from the agent wallet (gas only, moves no funds) and permanently disables the permission. Re-run with --yes.'); return 1; }
      // the same path as the revoke_onchain_permission tool: execution must be enabled for the chain, an already revoked
      // permission is not sent again, and the transaction is recorded in the ledger
      const { revokeOnchainPermission } = await import('./execute.js');
      const r = await revokeOnchainPermission({});
      if (r.status === 'already_revoked') { console.log(`already revoked: nothing was sent · permission ${r.permission}`); return 0; }
      console.log(`revokeAsSpender sent: ${r.hash || r.user_op_hash} (${r.onchain_status}) · permission ${r.permission}`);
      return r.onchain_status === 'reverted' ? 1 : 0;
    }
    console.error(`unknown subcommand "${sub}"\nusage: leeway-mcp onchain-limits ${USAGE}`);
    return 2;
  } catch (e) {
    console.error(`onchain-limits: ${String(e.shortMessage || e.message).split('\n')[0]}`);
    return 1;
  }
}

async function init({ sub, cfg, file, policy, spender, opt, flag }) {
  const account = opt('account', cfg.account);
  if (!account) throw new Error('set LEEWAY_SP_ACCOUNT to your Coinbase Smart Wallet / Base Account address (or pass --account)');
  const agent = await spender();
  if (!agent) throw new Error('no agent wallet: run `leeway-mcp init-wallet` or pass --spender');
  const cur = OL.loadStore(file);
  const salt = BigInt(Math.floor(Date.now() / 1000));
  let p, store;
  if (sub === 'renew') {
    if (!cur) throw new Error(`no permission to renew at ${file}: run \`onchain-limits init\``);
    // the renewal starts when the current permission ends: never two permissions in force at once (they add up)
    p = OL.permissionFromPolicy({ policy, chain: cfg.chain, account, spender: agent, period: cfg.period, days: cfg.days, start: cur.permission.end, salt });
    store = { ...cur.raw, next: { permission: OL.serializePermission(p).permission, hash: OL.permissionHash(p, cfg.chainId), createdAt: new Date().toISOString() } };
  } else {
    if (cur && !flag('force')) throw new Error(`${file} exists; use \`onchain-limits renew\` for the next term, or --force to replace it (the old permission stays valid on chain until it ends or you revoke it)`);
    p = OL.permissionFromPolicy({ policy, chain: cfg.chain, account, spender: agent, period: cfg.period, days: cfg.days, salt });
    store = OL.serializePermission(p, { chain: cfg.chain, hash: OL.permissionHash(p, cfg.chainId), createdAt: new Date().toISOString() });
  }
  const problems = OL.checkPermissionConfig(p, { cfg: { ...cfg, account: cfg.account || p.account }, spender: agent, policy });
  if (problems.length) throw new Error(problems.join('; '));
  OL.writeStore(file, store);
  const periods = BigInt(Math.ceil((p.end - p.start) / p.period));
  console.log(`Wrote ${file}${sub === 'renew' ? ' (renewal, stored as "next")' : ''}\n`);
  console.log(`Permission: agent ${p.spender} may pull up to ${OL.formatAmount(p.allowance, cfg.decimals)} ${cfg.token} per ${p.period === 86400 ? 'day' : `${p.period}s`} from your wallet ${p.account},`);
  console.log(`            ${iso(p.start)} → ${iso(p.end)}. Hash ${OL.permissionHash(p, cfg.chainId)}`);
  console.log(`            Worst case if the agent key leaks and nobody revokes: ${OL.formatAmount(p.allowance * periods, cfg.decimals)} ${cfg.token} over the whole term.\n`);
  console.log('Sign it from YOUR wallet (Coinbase Smart Wallet / Base Account), never on the agent machine:');
  console.log(`  ${OL.permitLink(p, cfg)}\n`);
  console.log('The page shows the permission, asks your wallet to sign it and shows the signature. Then run:');
  console.log('  leeway-mcp onchain-limits store-signature <signature>\n');
  console.log(`Any other wallet: sign this EIP-712 message (eth_signTypedData_v4): leeway-mcp onchain-limits typed-data${sub === 'renew' ? ' --next' : ''}`);
  return 0;
}
