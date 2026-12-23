// On-chain limits (0.8), execution side: decides how a USDC spend is funded when
// LEEWAY_ONCHAIN_LIMITS=spend-permissions. Loaded lazily by execute.js, console.js, telegram.js and
// tools.js, and only when the flag is on.
//
// For a USDC spend on the permission's chain, after the normal off-chain checks:
//   route "permission"  the stored owner-signed permission covers it: the agent (the permission's spender)
//                       pulls exactly the amount with SpendPermissionManager.spend and pays in the same
//                       batch. Smart account mode: one atomic UserOperation [approveWithSignature?, spend, pay].
//                       EOA mode: the same calls as transactions in order (not atomic, see executePlan notes).
//   route "approval"    it does not (no permission, not signed, revoked, expired, not started, above what is
//                       left this period, owner wallet short of funds, RPC down, or the contract's dry run
//                       refuses): the spend goes through the normal owner approval flow and, if approved, is
//                       paid from the agent wallet's own balance, as without the flag. The agent never asks
//                       for, signs or widens a permission itself.
//   route "block"       same as "approval" but refused outright (LEEWAY_SP_FALLBACK=block).
//   null                not a USDC spend on the permission's chain: unchanged behaviour.
import { createPublicClient, http, formatUnits, isAddressEqual, decodeErrorResult } from 'viem';
import * as OL from './onchainLimits.js';

const msg = (e) => String(e?.shortMessage || e?.message || e).split('\n')[0];
const when = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// viem's array state override → the eth_simulateV1 object form
const rpcOverrides = (so) => Object.fromEntries((so || []).map((o) => [o.address, {
  ...(o.balance != null && { balance: `0x${BigInt(o.balance).toString(16)}` }),
  ...(o.code && { code: o.code }),
  ...(o.stateDiff && { stateDiff: Object.fromEntries(o.stateDiff.map((d) => [d.slot, d.value])) }),
}]));

/**
 * The manager's own verdict on pulling `value`, without sending: eth_call of spend() from the spender, or,
 * when the permission is not registered yet, approveWithSignature + spend in one simulated block
 * (eth_simulateV1), exactly as the batch will run. Returns { ok } or { ok: false, error: <contract error> }.
 */
export async function simulatePull(client, p, value, { signature = null, approved = true, stateOverride } = {}) {
  if (approved || !signature) return OL.simulateSpend(client, p, value, { stateOverride });
  const calls = [OL.buildApproveWithSignatureCall(p, signature), OL.buildSpendCall(p, value)].map((c) => ({ from: p.spender, to: c.to, data: c.data }));
  let res;
  try {
    res = await client.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ calls, ...(stateOverride && { stateOverrides: rpcOverrides(stateOverride) }) }], validation: false }, 'latest'] });
  } catch (e) { return { ok: false, error: `dry run failed: ${msg(e)}` }; }
  const failed = res?.[0]?.calls?.find((c) => c.status !== '0x1');
  if (!failed) return { ok: true };
  for (const data of [failed.returnData, failed.error?.data]) {
    if (typeof data !== 'string' || data.length < 10) continue;
    try {
      const d = decodeErrorResult({ abi: OL.MANAGER_ABI, data });
      return { ok: false, error: d.errorName === 'Error' ? `reverted: ${d.args?.[0]}` : d.errorName };
    } catch { /* not a manager error */ }
  }
  return { ok: false, error: failed.error?.message || 'reverted' };
}

/**
 * Chain access for the planner: status reads and the dry run. `stateOverride` is a test hook (live checks
 * against the real contract with changed storage); production never passes one.
 */
export function realAdapter(cfg, { stateOverride, client } = {}) {
  client ??= createPublicClient({ transport: http(cfg.rpc, { timeout: 15_000, retryCount: 1 }) });
  return {
    client,
    readStatus: (p) => OL.readStatus(client, p, { chainId: cfg.chainId, stateOverride }),
    simulatePull: (p, value, opts) => simulatePull(client, p, value, { ...opts, stateOverride }),
  };
}

/**
 * The planner. `adapter` reads the chain, `send(chain, calls)` signs and sends (wallet.js sendCalls),
 * `policy` gives the cap for the configuration check, `ledgerEntries()` returns ledger entries for
 * reconciliation, `now()` is unix seconds.
 */
export function createFunding({ cfg, adapter, send: rawSend, policy, ledgerEntries = () => [], now = () => Date.now() / 1000 }) {
  // the stop switch right before every on-chain limits send (stopguard.js; red team R2-3): the executor awaits a recheck
  // (RPC reads) between the gate and this send, and an x402 funded pull sends here before the payer signs. Only a revoke
  // or the agent's own revokeAsSpender passes while stopped
  const send = async (chain, calls) => { (await import('./stopguard.js')).stopCalls(chain, calls); return rawSend(chain, calls); };
  const fmt = (u) => `${formatUnits(u, cfg.decimals)} ${cfg.token}`;
  const covers = (chain, token) => chain === cfg.chain && Boolean(token) && /^0x[0-9a-fA-F]{40}$/.test(String(token)) && isAddressEqual(token, cfg.tokenAddress);

  async function plan({ chain, token, amount, spender }) {
    if (!covers(chain, token)) return null;
    const value = BigInt(amount);
    const amountUsd = Number(formatUnits(value, cfg.decimals)); // USDC: 1 unit = 1 USD
    const fb = (reason, extra = {}) => ({ route: cfg.fallback === 'block' ? 'block' : 'approval', reason, chain, token: cfg.tokenAddress, amount: value, amountUsd, ...extra });
    if (value <= 0n) return fb('amount must be greater than zero');
    let store;
    try { store = OL.loadStore(cfg.file, now()); } catch (e) { return fb(`the permission file cannot be read: ${msg(e)}`); }
    if (!store) return fb('no on-chain spend permission is set up yet (leeway-mcp onchain-limits init)');
    if (store.chain !== cfg.chain) return fb(`the stored permission is for ${store.chain}, LEEWAY_SP_CHAIN is ${cfg.chain}`);
    const p = store.permission;
    const problems = OL.checkPermissionConfig(p, { cfg, spender, policy });
    if (problems.length) return fb(`the stored permission does not match the configuration: ${problems.join('; ')}`);
    let st;
    try { st = await adapter.readStatus(p); } catch (e) { return fb(`could not read the on-chain permission (${msg(e)})`); }
    const base = { permission: p, hash: st.hash, status: st };
    if (!st.hashMatches) return fb(st.reason, base);
    if (st.revoked) return fb('the owner revoked the on-chain permission', base);
    if (!st.period) return fb(st.reason || 'the permission is not in force', base);
    if (!st.approved && !store.signature) return fb('the owner has not signed the on-chain permission yet', base);
    if (st.approved && (!st.accountDeployed || st.managerIsOwner === false)) return fb(st.reason || 'the owner wallet cannot be spent from', base);
    const remaining = p.allowance - BigInt(st.period.spend);
    if (value > remaining) return fb(`${fmt(value)} is above the on-chain allowance left this period (${fmt(remaining)} of ${fmt(p.allowance)}, resets ${when(st.period.end)})`, base);
    if (st.accountBalance != null && value > st.accountBalance) return fb(`the owner wallet holds only ${fmt(st.accountBalance)}`, base);
    // the contract's own verdict, from the spender, before anything is signed
    const sim = await adapter.simulatePull(p, value, { signature: store.signature, approved: st.approved });
    if (!sim.ok) return fb(`the SpendPermissionManager would refuse this pull (${sim.error})`, base);
    const calls = [...(st.approved ? [] : [OL.buildApproveWithSignatureCall(p, store.signature)]), OL.buildSpendCall(p, value)].map((c) => ({ to: c.to, data: c.data, valueWei: 0n }));
    return { route: 'permission', ...base, chain, token: cfg.tokenAddress, account: p.account, amount: value, amountUsd, remainingAfter: remaining - value, periodEnd: st.period.end, registers: !st.approved, calls };
  }

  return {
    cfg, covers, plan, send,
    /** Plans again right before sending: the allowance may have changed since the gate. */
    async recheck(f, spender) {
      const again = await plan({ chain: f.chain, token: f.token, amount: f.amount, spender });
      return again?.route === 'permission' ? { ok: true, plan: again } : { ok: false, reason: again?.reason || 'no longer covered' };
    },
    /**
     * simulateTx option: the pull from the owner wallet is funding, not income; USDC is valued at $1. `calls` are the
     * planner's own pull calls: simulateTx exempts exactly these (and only in the owner-signed shape, see
     * onchain.js spendPermissionPull) from the strict contract-call and authority checks.
     */
    simFunding: (f) => ({ from: f.account, token: f.token, usd: 1, calls: f.calls }),
    /**
     * Route "approval": whatever the policy said, a human decides (never a grant: the agent's own funds
     * pay if approved). A deny stays a deny. When the simulation reverted because the agent wallet cannot
     * fund the payment, or valued it below the USDC amount (USDC has no price source on testnets), the
     * policy is evaluated on the USDC amount itself.
     */
    fallbackPolicy(ctx, f, { policy, valueUsd, recipient = '', merchant = '', parties = [], reverted = false }) {
      let p = policy;
      if (reverted || !p || !((Number(valueUsd) || 0) >= f.amountUsd)) p = ctx.evaluate({ valueUsd: f.amountUsd, recipient, merchant, grants: false, parties, ...(policy?.action && { action: policy.action }), ...(Array.isArray(policy?.recipients) && { recipients: policy.recipients }) }); // the same action: policy-file rules still match
      const v = Math.max(Number(valueUsd) || 0, f.amountUsd);
      if (p.decision === 'deny') return { policy: p, valueUsd: v };
      // neither a spend grant nor a budget session covers an uncovered on-chain spend: a human decides
      const { grant, session, coveredReasons, ...rest } = p;
      return { policy: { ...rest, decision: 'needs_approval', reasons: [...(p.decision === 'allow' ? coveredReasons ?? [] : p.reasons), `on-chain limit: ${f.reason}`] }, valueUsd: v };
    },
    /** One line for the owner's approval message. */
    note(f) {
      if (f.route === 'permission') return `paid from your wallet through the on-chain permission: ${fmt(f.amount)}, ${fmt(f.remainingAfter)} left this period`;
      return `not covered by the on-chain permission (${f.reason}). If you approve, the agent pays from its own wallet balance; it cannot raise the on-chain allowance. You can also pay yourself and deny`;
    },
    /** What the tool result shows. */
    view(f) {
      return f.route === 'permission'
        ? { route: 'spend-permission', pulled: formatUnits(f.amount, cfg.decimals), token: cfg.token, remaining_after: formatUnits(f.remainingAfter, cfg.decimals), period_resets_at: new Date(f.periodEnd * 1000).toISOString(), registers_signature: f.registers, permission: f.hash }
        : { route: f.route === 'block' ? 'blocked' : 'owner-approval', reason: f.reason, ...(f.hash && { permission: f.hash }) };
    },
    /** Ledger field: what was pulled under which permission (for reconciliation). */
    ledgerMeta: (f) => ({ via: 'spend-permission', permission: f.hash, chain: f.chain, token: f.token.toLowerCase(), pulled: f.amount.toString() }),
    /** Full status for the CLI, doctor, dashboard, Telegram and the onchain_limits tool. */
    async summary() {
      const store = (() => { try { return OL.loadStore(cfg.file, now()); } catch { return null; } })();
      if (!store) return OL.summarize({ cfg, store: null });
      let status = null, error = null;
      try { status = await adapter.readStatus(store.permission); } catch (e) { error = msg(e); }
      let recon = null;
      try { recon = status ? OL.reconcile(status, ledgerEntries(), status.hash) : null; } catch { /* ledger unreadable: doctor reports it */ }
      return OL.summarize({ cfg, store, status, error, recon, now: now() });
    },
    /**
     * The agent's kill switch: revokeAsSpender on the stored permission (moves no value). Refused without
     * sending when the permission is already revoked or `spender` (the sending address) is not its spender,
     * so a loop cannot burn gas on calls the manager would refuse or that change nothing.
     */
    async revokeSelf({ spender } = {}) {
      const store = OL.loadStore(cfg.file, now());
      if (!store) throw new Error('no on-chain permission is stored');
      if (spender && !isAddressEqual(store.permission.spender, spender)) throw new Error(`the stored permission's spender ${store.permission.spender} is not this agent (${spender}): nothing to revoke from here`);
      let st = null;
      try { st = await adapter.readStatus(store.permission); } catch { /* unknown: revoking is still allowed */ }
      if (st?.revoked) return { status: 'already_revoked', permission: OL.permissionHash(store.permission, cfg.chainId), note: 'the permission is already revoked: nothing was sent' };
      const c = OL.buildRevokeAsSpenderCall(store.permission);
      const [r] = await send(cfg.chain, [{ to: c.to, data: c.data, valueWei: 0n }]);
      return { ...r, permission: OL.permissionHash(store.permission, cfg.chainId) };
    },
  };
}

/** The production planner: configuration from the environment, public RPC, wallet.js for sending. */
export async function defaultFunding(env = process.env, { requireSmart = true } = {}) {
  OL.onchainLimitsMode(env); // throws on an unsupported value: fail closed
  const cfg = OL.spConfig(env, { requireSmart }); // throws in EOA mode without LEEWAY_SP_ALLOW_EOA=1: fail closed
  const [{ sendCalls }, ledger] = await Promise.all([import('./wallet.js'), import('./policy.js')]);
  return createFunding({ cfg, adapter: realAdapter(cfg), send: sendCalls, policy: ledger.policy, ledgerEntries: () => ledger.ledgerEntries({ days: Math.ceil(cfg.period / 86400) + 1 }) });
}
