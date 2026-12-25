// On-chain counterparties in leeway-mcp's payment screening (LEEWAY_CHAIN_COUNTERPARTIES=on; off by default).
// Before a transaction is signed, the agent wallet's recent Transfer history on that chain is read (counterparty-index.js:
// the last 7 days at most, request, log and time caps, cached), and every recipient the simulation names is compared
// with it. A recipient that imitates an address the wallet really paid or was paid by (same first and last hex
// characters, a different address), one that sent the wallet poison dust, or one of two counterparties that imitate
// each other is held for a human, whatever the amount: no micro-allowance, grant, session or mandate covers it
// (onchain.js simulateTx parks it, and simulationHolds names it "counterparty_lookalike").
// It only ever adds a hold. A scan that fails or is cut short changes nothing (the result says what was covered),
// and the look-alike check on the ledger and the owner's configuration (policy.js) runs as before.
import { configErrors } from './config.js';
import { CHAINS, X402_USDC, rpc as dataRpc } from './data.js';
import { TOKENS } from './onchain.js';
import { showDiff } from './lookalike-core.js';
import { createCounterpartyIndexer, knownTokensFrom, profileSummary, assessTarget } from './counterparty-index.js';
import { policy, ownerKnownAddress } from './policy.js';

/** LEEWAY_CHAIN_COUNTERPARTIES: on or off (default off; unset or empty is off). An invalid value stops the server. */
export function counterpartySetting(env = process.env) {
  const raw = env.LEEWAY_CHAIN_COUNTERPARTIES;
  const v = String(raw ?? '').trim().toLowerCase();
  if (['', 'off', 'false', '0', 'no'].includes(v)) return { on: false };
  if (['on', 'true', '1', 'yes'].includes(v)) return { on: true };
  return { on: true, error: `LEEWAY_CHAIN_COUNTERPARTIES="${raw}" is invalid: expected on or off` };
}
const setting = counterpartySetting();
if (setting.error) configErrors.push(setting.error);

/** The limits of one scan in the payment path: shorter than the Mini App's, since a payment waits for it. */
export const PAYMENT_LIMITS = Object.freeze({ deadlineMs: 5000, timeoutMs: 3000, maxRequests: 16 });

let shared = null;
/** The process's indexer (data.js rpc: LEEWAY_RPC_<CHAIN> overrides apply), or one built from `o` (tests). */
export function counterpartyIndexer(o = null) {
  if (o) return createCounterpartyIndexer({ tokens: knownTokensFrom({ TOKENS, X402_USDC, CHAINS }), prefix: policy.lookalikePrefix, suffix: policy.lookalikeSuffix, ...o, limits: { ...PAYMENT_LIMITS, ...(o.limits || {}) } });
  shared ??= createCounterpartyIndexer({ rpc: dataRpc, tokens: knownTokensFrom({ TOKENS, X402_USDC, CHAINS }), prefix: policy.lookalikePrefix, suffix: policy.lookalikeSuffix, limits: PAYMENT_LIMITS });
  return shared;
}

const TAG = 'on-chain look-alike: ';
/** True for a reason this module wrote. */
export const isChainLookalikeReason = (r) => String(r).startsWith(TAG);
const COVER = 'so a human must compare the full address (no micro-allowance, grant, session or mandate covers it)';
const rule = (pr) => `same first ${pr.prefix} and last ${pr.suffix} hex characters`;
const verb = (ev) => (ev?.sent > 0 ? 'paid' : 'was paid by');

/** The agent-facing reason for a finding (both addresses shortened, as the ledger look-alike reasons are), or null. */
export function findingReason(f, pr) {
  const t = f.address, a = f.imitates;
  switch (f.code) {
    case 'poison_dust': return `${TAG}${showDiff(t, a)} sent this wallet only dust or unverified-token transfers on ${f.chain} and imitates an address the wallet ${verb(f.imitated)} (${showDiff(a, t)}; ${rule(pr)}, a different address): address poisoning, ${COVER}`;
    case 'lookalike_payer': return `${TAG}${showDiff(t, a)} sent this wallet a small payment on ${f.chain} and imitates an address the wallet ${verb(f.imitated)} (${showDiff(a, t)}; ${rule(pr)}, a different address): possible address poisoning, ${COVER}`;
    case 'paid_lookalike': return `${TAG}${showDiff(t, a)} sent this wallet dust on ${f.chain}, was paid by it, and imitates an address the wallet ${verb(f.imitated)} (${showDiff(a, t)}; ${rule(pr)}, a different address): an earlier payment may already have gone to a poisoner, ${COVER}`;
    case 'counterparty_clash': { const o = f.others[0]; return `${TAG}this wallet dealt on ${f.chain} with two addresses that have the ${rule(pr)} (${showDiff(t, o)} and ${showDiff(o, t)}): one may be a poisoner, ${COVER}`; }
    case 'counterparty_lookalike': return `${TAG}${showDiff(t, a)} looks like an address this wallet ${verb(f.imitated)} on ${f.chain} in the last ${pr.days ?? 7} days (${showDiff(a, t)}; ${rule(pr)}, a different address): possible address poisoning, ${COVER}`;
    default: return null;
  }
}
const HOLDS = new Set(['poison_dust', 'lookalike_payer', 'paid_lookalike', 'counterparty_clash', 'counterparty_lookalike']);

/**
 * The simulation hook (execute.js measuring: ctx.counterpartyCheck), or undefined when the setting is off.
 * hook(chain, from, rpc?) starts the scan at once (on the simulation's RPC when given) and resolves to judge(targets) -> { holds: [{ reason, finding }], coverage }.
 * A failed scan resolves to a judge that holds nothing and says so in `coverage`.
 */
export function counterpartyHook({ on = setting.on, indexer = null, isKnown = ownerKnownAddress } = {}) {
  if (!on) return undefined;
  return async (chain, from, rpc = undefined) => {
    let pr = null, error = null;
    try { pr = await (indexer || counterpartyIndexer()).scan(chain, from, typeof rpc === 'function' ? { rpc } : {}); } catch (e) { error = String(e?.message ?? e).slice(0, 160); }
    // an owner-known address (policy.js ownerKnownAddress) silences only a plain look-alike finding, never a hostile one
    const known = (a) => { try { return Boolean(isKnown?.(a)); } catch { return false; } };
    return (targets) => {
      if (!pr) return { holds: [], coverage: { chain, checked: false, error } };
      const holds = [];
      for (const t of [...new Set(targets)]) {
        const f = assessTarget(pr, t, { isKnown: known });
        if (f && HOLDS.has(f.code)) holds.push({ reason: findingReason(f, pr), finding: { address: f.address, code: f.code, chain: f.chain, looks_like: f.imitates ? showDiff(f.imitates, f.address) : f.others?.[0] ? showDiff(f.others[0], f.address) : null } });
      }
      return { holds, coverage: { checked: true, ...profileSummary(pr) } };
    };
  };
}
