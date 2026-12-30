// The stop switch at the last step before a signature (docs/STOP.md; red team R1 P3-2, R2-3). The gate checks the stop,
// but an executor may await for seconds after it: an on-chain limits recheck, an x402 pull waiting for confirmation, a
// remote signer, a batch sent call by call where each call waits for its receipt. So every sender checks again right
// before each transaction, each element of a sequential batch, each user operation and each typed-data signature:
// signers/index.js screened(), signers/common.js sendSequentially, and wallet.js sendCalls (the on-chain limits path,
// ol.send). While spending is stopped they refuse ('not_sent', nothing signed), except what only takes authority away: a
// plain ERC-20 approve(spender, 0) with no value on a token Leeway knows, the Permit2 allowance to zero (approve(token,
// spender, 0, expiration) on the canonical Permit2), the agent's own kill switch (SpendPermissionManager.revokeAsSpender,
// docs/ONCHAIN_LIMITS.md), and an approve(spender, 0) on another contract that the owner approved during the stop (that call, briefly).
import { spendStop } from './policy.js';
import { knownToken } from './contracts.js';

const APPROVE_ZERO_RE = /^0x095ea7b3000000000000000000000000[0-9a-f]{40}0{64}$/;
const SPM = '0xf85210b21cc50302f477ba56686d2019dc9b67ad', REVOKE_AS_SPENDER = '0xb2c2b019';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const PERMIT2_REVOKE_RE = /^0x87517c45000000000000000000000000[0-9a-f]{40}000000000000000000000000[0-9a-f]{40}0{64}0{52}[0-9a-f]{12}$/;
// owner-approved revokes on contracts Leeway does not know (execute.js gate, after the single-use approval was used):
// chain|to|data -> until; that exact call passes the signer's stop check for two minutes
const once = new Map();
const onceKey = (chain, to, data) => `${chain}|${String(to).toLowerCase()}|${String(data).toLowerCase()}`;
/** Lets an owner-approved approve(spender, 0) on `to` (that exact call) pass the signer's stop check for two minutes. */
export function passRevokeOnce(chain, to, data) { if (APPROVE_ZERO_RE.test(String(data).toLowerCase())) once.set(onceKey(chain, to, data), Date.now() + 120_000); }
const zero = (v) => v == null || v === 0 || v === '0' || v === '0x0' || v === '0x' || v === 0n;
const valueOf = (call) => call?.value ?? call?.valueWei;

/** Whether a call only takes authority away (passes a stop at the signer). */
export function takesAway(chain, call) {
  const to = String(call?.to ?? '').toLowerCase(), data = String(call?.data ?? '').toLowerCase();
  if (!zero(valueOf(call))) return false;
  if (APPROVE_ZERO_RE.test(data) && Boolean(knownToken(chain, to))) return true;
  if (to === PERMIT2 && PERMIT2_REVOKE_RE.test(data)) return true;
  if (to === SPM && data.startsWith(REVOKE_AS_SPENDER)) return true;
  const k = onceKey(chain, to, data), until = once.get(k);
  // the send path checks more than once (screened entry, each call); the owner's approval was single-use already
  if (until && APPROVE_ZERO_RE.test(data)) { if (Date.now() < until) return true; once.delete(k); }
  return false;
}

const refuse = (s) => {
  throw Object.assign(new Error(`refused before signing: spending is stopped${s.mode === 'reduce' ? ' (reduce-only: this call is not an exit the gate let through)' : ''} (${s.by} at ${String(s.since).slice(0, 16).replace('T', ' ')} UTC): nothing is signed until the owner resumes it`), { broadcast: 'not_sent', kind: 'stopped' });
};
// Reduce-only stop (1.15, reduceonly.js): an exit the gate let through registers its exact calls (chain, to, data, value)
// for two minutes; the signer passes them only while the stop in force is still reduce-only (a full stop written since
// refuses them). chain|to|data|value -> until
const exits = new Map();
// the value in one form (a bigint, a decimal or a 0x string: whatever the caller and the signer carry)
const weiText = (v) => { try { return BigInt(v).toString(); } catch { return String(v); } };
const exitKey = (chain, call) => `${String(chain).toLowerCase()}|${String(call?.to ?? '').toLowerCase()}|${String(call?.data ?? '0x').toLowerCase()}|${zero(valueOf(call)) ? '0' : weiText(valueOf(call))}`;
/** Lets these exact calls pass the signer's check of a reduce-only stop for two minutes (execute.js gate, an exit). */
export function passExitOnce(chain, calls) { const until = Date.now() + 120_000; for (const c of Array.isArray(calls) ? calls : [calls]) exits.set(exitKey(chain, c), until); if (exits.size > 512) for (const [k, t] of exits) if (t < Date.now()) exits.delete(k); }
function exitPassed(chain, call) {
  const k = exitKey(chain, call), until = exits.get(k);
  if (!until) return false;
  if (Date.now() < until) return true;
  exits.delete(k);
  return false;
}
/** Throws ('not_sent', kind 'stopped') when spending is stopped and any of `calls` does more than take authority away. */
export function stopCalls(chain, calls) {
  const s = spendStop();
  // reduce-only: a call the gate let through as an exit passes too, while the stop is still reduce-only
  if (s && !(Array.isArray(calls) ? calls : [calls]).every((c) => takesAway(chain, c) || (s.mode === 'reduce' && exitPassed(chain, c)))) refuse(s);
}
/** Throws ('not_sent', kind 'stopped') when spending is stopped (typed data: never exempt). */
export function stopTyped() {
  const s = spendStop();
  if (s) refuse(s);
}
