// Pluggable signers (LEEWAY_SIGNER): the last step of every action. execute.js runs simulation (balance diffs), strict
// contract calls, the policy (environment limits, grants, sessions, mandates, the policy file, the radar pause), human
// approval, the reservation and the ledger first; only then does a request reach the signer. A signer implements:
//   name, capabilities, describe()                 what it is and can do (never a secret)
//   getAddress(chain)                              the account whose funds move (the Safe for safe-*)
//   sender?(chain)                                 the key that sends, when it is another address (Safe delegate / proposer)
//   signTransaction(chain, call) -> signed tx      sendTransaction(chain, call) -> { hash, onchain_status, ... }
//   sendCalls(chain, calls)                        several calls (atomic for smart, else one by one)
//   signTypedData(chain, typedData) -> signature
//   plan?(ctx, chain, call)                        safe-allowance: the module call that is simulated and sent instead
//   propose?(ctx, chain, call), reconcile?(ctx)     safe-propose: the proposal instead of execution, and its settlement
//   (safe-roles: plan() builds the Zodiac Roles execTransactionWithRole call the member key sends; preview)
//   (cdp: a CDP Server Wallet v2 EVM account signs, or signs and sends with LEEWAY_CDP_BROADCAST=cdp; preview)
//   (circle: a Circle developer-controlled EOA wallet signs typed data only; preview behind LEEWAY_CIRCLE=preview)
// Errors carry `broadcast` ('not_sent' | 'maybe') so the executor releases a reservation only when nothing can have
// reached the network.
import * as data from '../data.js';
import { execution, executionOffText, loadAccount, NO_WALLET } from '../wallet.js';
import { signerConfig, usesLocalKey } from './config.js';
import { localSigner, smartSigner, localKeySigner } from './local.js';
import { privySigner } from './privy.js';
import { turnkeySigner } from './turnkey.js';
import { cdpSigner } from './cdp.js';
import { circleSigner } from './circle.js';
import { safeAllowanceSigner } from './safe-allowance.js';
import { safeProposeSigner } from './safe-propose.js';
import { safeRolesSigner } from './safe-roles.js';
import { signerError } from './common.js';
import { screenCalls, screenPayload } from '../sanctions.js';
import { stopCalls, stopTyped } from '../stopguard.js';
import { anyCallGrant, anyCallGrantReason, anyCallTypedParty } from '../payees.js';

export { signerConfig } from './config.js';

function refusing(cfg) {
  const why = `the signer configuration is invalid: ${cfg.errors[0] ?? 'unknown signer'}`;
  const no = async () => { throw signerError(why, 'not_sent'); };
  return { name: cfg.name, capabilities: {}, describe: () => ({ signer: cfg.name, errors: cfg.errors }), getAddress: no, sendTransaction: no, sendCalls: no, signTransaction: no, signTypedData: no };
}

/**
 * Builds the signer `cfg` describes. `deps` (tests, or a host with its own transport): rpc(chain, method, params),
 * fetch, now(), receipt ({ timeoutMs, intervalMs }), turnkeyPolls / turnkeyPollMs, safeReplaceGraceMs (safe-propose:
 * how long after a proposal's nonce was first seen used, with no execution event for it, it is settled as replaced),
 * providerTimeoutMs (one provider HTTP request; default 20 s).
 */
export function createSigner(cfg = signerConfig(process.env), deps = {}) {
  const d = { rpc: deps.rpc ?? data.rpc, fetch: deps.fetch ?? ((...a) => globalThis.fetch(...a)), now: deps.now ?? Date.now, receipt: deps.receipt ?? {}, turnkeyPolls: deps.turnkeyPolls, turnkeyPollMs: deps.turnkeyPollMs, safeReplaceGraceMs: deps.safeReplaceGraceMs, providerTimeoutMs: deps.providerTimeoutMs };
  if (cfg.errors.length) return Object.assign(refusing(cfg), { cfg });
  const keySigner = (name) => (name === 'privy' ? privySigner(cfg.privy, d) : name === 'turnkey' ? turnkeySigner(cfg.turnkey, d) : localKeySigner(d));
  let s;
  switch (cfg.name) {
    case 'local': s = localSigner(d); break;
    case 'smart': s = smartSigner(d); break;
    case 'privy': s = privySigner(cfg.privy, d); break;
    case 'turnkey': s = turnkeySigner(cfg.turnkey, d); break;
    case 'cdp': s = cdpSigner(cfg.cdp, d); break;
    case 'circle': s = circleSigner(cfg.circle, d); break;
    case 'safe-allowance': s = safeAllowanceSigner(cfg.safe, keySigner(cfg.safe.keySigner), d); break;
    case 'safe-propose': s = safeProposeSigner(cfg.safe, keySigner(cfg.safe.keySigner), d); break;
    case 'safe-roles': s = safeRolesSigner(cfg.safe, keySigner(cfg.safe.keySigner), d); break;
    default: s = refusing(cfg);
  }
  return screened(Object.assign(s, { cfg }));
}

/**
 * Recipient screening at the last step (sanctions.js): every transaction, batch, proposal, module plan and typed-data
 * signature a signer is asked for is screened first, whatever path reached it, and refused ('not_sent', nothing signed)
 * when it targets or names a listed address (a plain revoke excepted). The executors screened it already through the
 * policy (simulated recipients); this layer holds even for a path that skipped that. One wrapper (a Proxy: every other
 * property is the signer's own, read live) per signer object.
 */
const wrapped = new WeakMap();
const refuseListed = (why) => { throw signerError(`refused before signing: ${why}`, 'not_sent', { kind: 'sanctioned' }); };
const checkCalls = (xs) => { const why = screenCalls(xs); if (why) refuseListed(why); };
const checkTyped = (t) => { const why = screenPayload(t); if (why) refuseListed(why); };
// (1.13) an allowance or operator right to a public executor that calls any contract for any caller (payees.js): refused
// at the last step too, whatever path reached the signer (a revocation passes; a router is not such an executor)
const refuseAnyCall = (why) => { throw signerError(`refused before signing: ${why}`, 'not_sent', { kind: 'any_call_grant' }); };
const checkAnyCall = (chain, xs) => { const hit = anyCallGrant(chain, xs); if (hit) refuseAnyCall(anyCallGrantReason(hit)); };
const checkAnyCallTyped = (chain, t) => { const hit = anyCallTypedParty(chain, t); if (hit) refuseAnyCall(`the typed data names ${hit.what} as its ${hit.field}: ${hit.hint}`); };
// The stop switch at the last step (stopguard.js; red team R1 P3-2, R2-3): every transaction, batch and typed-data
// signature is refused while spending is stopped (revokes and the agent's kill switch excepted). A batch sent call by call
// is checked again before each call (signers/common.js sendSequentially).
const GUARDS = {
  sendTransaction: (chain, call) => { stopCalls(chain, [call]); checkCalls([call]); checkAnyCall(chain, [call]); },
  signTransaction: (chain, call) => { stopCalls(chain, [call]); checkCalls([call]); checkAnyCall(chain, [call]); },
  sendCalls: (chain, xs) => { stopCalls(chain, xs); checkCalls(xs); checkAnyCall(chain, xs); },
  signTypedData: (chain, t) => { stopTyped(); checkTyped(t); checkAnyCallTyped(chain, t); },
  plan: (ctx, chain, call) => { stopCalls(chain, [call]); checkCalls([call]); checkAnyCall(chain, [call]); },
  propose: (ctx, chain, call) => { stopCalls(chain, [call]); checkCalls([call]); checkAnyCall(chain, [call]); },
};
/** An account-like payer ({address, signTypedData}) whose typed-data signatures are screened first. */
const screenedPayer = (p) => (p && typeof p.signTypedData === 'function' ? new Proxy(p, { get: (t, k, r) => (k === 'signTypedData' ? async (typed, ...rest) => { stopTyped(); checkTyped(typed); checkAnyCallTyped(null, typed); return t.signTypedData(typed, ...rest); } : Reflect.get(t, k, r)) }) : p);
export function screened(s) {
  if (!s || typeof s !== 'object') return s;
  if (wrapped.has(s)) return wrapped.get(s);
  const w = new Proxy(s, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (typeof v !== 'function') return v;
      // `unscreened`: the signer's own method, for identity checks (execute.js: is wallet.js sendCalls the sender?)
      if (Object.hasOwn(GUARDS, k)) return Object.assign(async (...a) => { GUARDS[k](...a); return v.apply(t, a); }, { unscreened: v });
      if (k === 'payer') return async (...a) => screenedPayer(await v.apply(t, a));
      return v;
    },
  });
  wrapped.set(s, w);
  wrapped.set(w, w);
  return w;
}

let active = null;
/** The signer this process's environment selects (built once). */
export const activeSigner = () => (active ??= createSigner(signerConfig(process.env)));
/** The signer for one execution context: ctx.signer (tests, hosts) or the configured one. */
export const signerFor = (ctx) => {
  const s = ctx?.signer;
  return s && typeof s === 'object' && typeof s.sendTransaction === 'function' && s.capabilities ? screened(s) : activeSigner();
};

/** Whether this signer can be used at all: its configuration is complete and, when it needs one, the local key exists. */
export function signerProblem(signer) {
  const cfg = signer.cfg ?? { errors: [] };
  if (cfg.errors?.length) return `the signer configuration is invalid: ${cfg.errors[0]}`;
  if (usesLocalKey(cfg)) {
    // LEEWAY_AGENT_KEY_STORE=os: a keystore that cannot be reached is the problem (nothing falls back to a plain file)
    let a;
    try { a = loadAccount(); } catch (e) { return `the agent key cannot be loaded: ${e.message}`; }
    if (!a) return NO_WALLET;
  }
  return null;
}
/** True when a signer is configured (read-only mode otherwise). */
export const signerConfigured = (signer = activeSigner()) => signerProblem(signer) == null;

/**
 * The execution gate every signing path starts with (same messages as wallet.js assertCanExecute for the local key):
 * a usable signer, execution on, the chain enabled, and the chain the signer is bound to (a Safe lives on one chain).
 */
export function assertSignerReady(signer, chain) {
  const p = signerProblem(signer);
  if (p) throw new Error(p);
  if (!execution.enabled) throw new Error(executionOffText());
  if (!execution.chains.includes(chain)) throw new Error(`execution on ${chain} is not enabled. Enabled: ${execution.chains.join(', ') || 'none'}. Set LEEWAY_EXECUTION_CHAINS to opt in`);
  if (signer.chains && !signer.chains.includes(chain)) throw new Error(`the ${signer.name} signer works on ${signer.chains.join(', ')} only (LEEWAY_SAFE_CHAIN)`);
  return signer;
}

/** What signs x402 authorizations: { address, signTypedData(typed) }. The local and smart signers use the local key. */
export async function payerFor(signer, chain) {
  signer = screened(signer);
  if (signer.payer) return signer.payer(chain);
  return { address: await signer.getAddress(chain), signTypedData: (typed) => signer.signTypedData(chain, typed) };
}
