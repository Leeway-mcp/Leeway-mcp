// GENERATED from extension/lib/delegation.js by `npm run sync-site`. Do not edit here.
// EIP-7702 delegations, ERC-7710 delegations and ERC-7715 permission requests in Leeway Guard. A delegation signature
// is the most dangerous signature in EIP-7702: once a signed authorization is in any transaction (anyone can submit
// it), every call to your account runs the delegate's code with your funds, tokens and approvals. EIP-7702 itself says
// wallets should not offer app-suggested delegations ("There is no safe way to provide this interface").
// Verdicts: an app-requested delegation is "Do not sign" unless the delegate is a known implementation
// (lib/eip7702-core.js KNOWN_DELEGATES, each entry grounded in its publisher's deployment record) that has code on this
// chain; then "Review carefully", never "Looks safe". A sanctioned or look-alike delegate is "Do not sign" whatever it is.
// Guard informs: the wallet and the user decide.
import { delegationFacts, knownDelegate, decodeAuthorizationPreimage, delegateLabel, delegateOf } from './eip7702-core.js';

const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
const ZERO = '0x' + '0'.repeat(40);
const ADDR = /^0x[0-9a-f]{40}$/;
export const DELEGATION_SUMMARY = 'This hands your account to the delegate: its code would run as your account, with your funds and approvals. Wallets normally do this in their own settings, not at a site\'s request.';

/**
 * An EIP-7702 delegation a site asks for: a transaction with an authorizationList or type 0x4, an authorization
 * signature request, or a message that is the authorization pre-image. `list`: the tuples as sent (may be empty).
 * `ctx.rpc` is used for one eth_getCode per known delegate (no code on this chain → Do not sign).
 * @returns {Promise<object>} a Guard result (verdict, kind, method, warnings, details, delegation)
 */
export async function analyzeDelegation(ctx, chain, { list, from = null, chainId = null, method = 'EIP-7702 delegation' }) {
  const f = delegationFacts(list, { chainId, account: from });
  const warnings = [{ severity: 'high', message: f.sentence }];
  const details = f.entries.map((e) => `delegate ${delegateLabel(e.address, { full: true })} · chain id ${e.chainId ?? '?'}${e.chainId === 0n ? ' (every chain)' : ''} · nonce ${e.nonce ?? '?'}`);
  if (f.more) details.push(`${f.more} more authorization(s) not listed`);
  let verdict = 'DO_NOT_SIGN', summary = DELEGATION_SUMMARY;
  // judged over every tuple read (f.all), not only the ones listed
  const real = f.all.filter((e) => e.address !== ZERO);
  if (f.conflict) warnings.push({ severity: 'high', message: 'an authorization names two different delegates (address and contractAddress): Guard cannot tell which one would be signed' });
  if (f.more) warnings.push({ severity: 'high', message: `${f.total} authorizations in one request (Guard lists ${f.total - f.more}): more than any wallet flow needs` });
  if (f.conflict || f.more) { /* Do not sign: the delegate that would be signed cannot be stated, or the list is too long to show */ }
  else if (!f.total) warnings.push({ severity: 'high', message: 'a set-code transaction (type 0x4) without a readable authorization list: the delegate cannot be named' });
  else if (f.clearsOnly) {
    verdict = 'REVIEW';
    warnings[0] = { severity: 'medium', message: f.sentence };
    summary = 'This removes the code delegated to your account (address 0). Make sure you meant to undo a delegation.';
  } else if (real.every((e) => e.address && knownDelegate(e.address))) {
    // every delegate is a known implementation: Review carefully, if it has code here (a known address with no code on
    // this chain is not that implementation here)
    const codes = chain && ctx?.rpc ? await Promise.all(real.map((e) => ctx.rpc(chain, 'eth_getCode', [e.address, 'latest']).catch(() => null))) : real.map(() => null);
    const empty = real.filter((e, i) => codes[i] === '0x');
    if (empty.length) warnings.push({ severity: 'high', message: `${empty.map((e) => short(e.address)).join(', ')} has no code on ${chain}: it is not the known implementation here` });
    else {
      verdict = 'REVIEW';
      warnings[0] = { severity: 'medium', message: f.sentence };
      warnings.push({ severity: 'medium', message: `${[...new Set(real.map((e) => knownDelegate(e.address).name))].join(', ')} is a known delegate implementation; a site asking for it is still not your wallet's own upgrade flow${codes.some((c) => c == null) ? '. Guard could not read its code on this chain' : ''}` });
    }
  } else {
    const unknown = f.all.filter((e) => !e.address || (e.address !== ZERO && !knownDelegate(e.address)));
    warnings.push({ severity: 'high', message: `${unknown.length === 1 ? 'the delegate is' : 'delegates are'} not a known implementation (${unknown.slice(0, 3).map((e) => (e.address ? short(e.address) : 'unreadable')).join(', ')}): whatever its code does, it would do as your account` });
  }
  if (f.anyChain) warnings.push({ severity: f.clearsOnly ? 'medium' : 'high', message: 'chain id 0: the authorization is valid on every chain, not only this one' });
  if (f.otherChain) warnings.push({ severity: 'medium', message: `an authorization names another chain than this one (${chainId != null ? `chain id ${BigInt(chainId)}` : 'this chain'}): it would be valid there` });
  return { verdict, kind: 'delegation', chain, method, summary, warnings, details, delegation: { delegates: f.delegates, any_chain: f.anyChain, known: !f.conflict && !f.more && real.length > 0 && real.every((e) => e.address && knownDelegate(e.address)) } };
}

/** The EIP-7702 pre-image in a personal_sign message, or null. */
export const preimageOf = (message) => decodeAuthorizationPreimage(message);

/**
 * ERC-7710 delegation as EIP-712 typed data (primaryType "Delegation" with delegate and delegator), or typed data shaped
 * like an EIP-7702 authorization ({ chainId, address | contractAddress, nonce }). null for anything else.
 */
export function typedDelegation(typed) {
  const m = typed?.message && typeof typed.message === 'object' ? typed.message : null;
  if (!m) return null;
  const addr = (v) => (ADDR.test(lc(v)) ? lc(v) : null);
  if (typed.primaryType === 'Delegation' && 'delegate' in m && 'delegator' in m) {
    const caveats = Array.isArray(m.caveats) ? m.caveats.length : null;
    return {
      kind: 'erc7710', delegate: addr(m.delegate), delegator: addr(m.delegator), caveats,
      verdict: caveats === 0 || !addr(m.delegate) ? 'DO_NOT_SIGN' : 'REVIEW',
      warnings: [{ severity: caveats === 0 ? 'high' : 'medium', message: `an ERC-7710 delegation: it lets ${addr(m.delegate) ? short(addr(m.delegate)) : 'an unreadable delegate'} act as ${addr(m.delegator) ? short(addr(m.delegator)) : 'an account'}${caveats === 0 ? ' with no caveats, so without any limit' : caveats != null ? ` within ${caveats} caveat(s) Guard does not read` : ''}` }],
      method: 'Delegation (ERC-7710)',
    };
  }
  const keys = Object.keys(m);
  const d = delegateOf(m);
  const a = d.address;
  if (keys.length <= 4 && 'chainId' in m && 'nonce' in m && d.conflict) {
    return {
      kind: 'eip7702-shaped', delegate: null, verdict: 'DO_NOT_SIGN', method: 'Authorization shaped like EIP-7702',
      warnings: [{ severity: 'high', message: 'shaped like an EIP-7702 authorization that names two different delegates (address and contractAddress): which one a contract would accept cannot be told' }],
    };
  }
  if (keys.length <= 4 && 'chainId' in m && 'nonce' in m && a) {
    return {
      kind: 'eip7702-shaped', delegate: a, verdict: 'REVIEW', method: 'Authorization shaped like EIP-7702',
      warnings: [{ severity: 'medium', message: `shaped like an EIP-7702 authorization for ${short(a)}: a typed-data signature is not a delegation by itself, but a delegate contract may accept it as one` }],
    };
  }
  return null;
}

/**
 * ERC-7715 permission requests (wallet_requestExecutionPermissions, the older wallet_grantPermissions): a standing right
 * for another key (the site's session account) to spend from your account. At least "Review carefully".
 */
export function analyzePermissions({ request, chain }) {
  const list = (Array.isArray(request) ? request : [request]).filter((x) => x && typeof x === 'object').slice(0, 10);
  const warnings = [{ severity: 'medium', message: 'a permission request (ERC-7715): another key could spend from your account later, without asking you again, within the permission' }];
  const details = [];
  let verdict = 'REVIEW';
  for (const p of list) {
    const type = String(p.permission?.type ?? p.permissions?.[0]?.type ?? 'unknown').slice(0, 60);
    const to = lc(p.to ?? p.signer?.data?.address ?? p.signer?.data?.id ?? '');
    const rules = Array.isArray(p.rules) ? p.rules : [];
    const expiry = Number(rules.find((r) => r?.type === 'expiry')?.data?.timestamp ?? p.expiry ?? 0);
    details.push(`${type} → ${ADDR.test(to) ? short(to) : 'unknown key'}${expiry ? ` · until ${new Date(expiry * 1000).toISOString().slice(0, 10)}` : ' · no expiry'}`);
    if (!expiry) warnings.push({ severity: 'medium', message: `the ${type} permission names no expiry` });
    if (!ADDR.test(to)) { verdict = 'DO_NOT_SIGN'; warnings.push({ severity: 'high', message: 'the permission does not name the key that would hold it' }); }
  }
  if (!list.length) { verdict = 'DO_NOT_SIGN'; warnings.push({ severity: 'high', message: 'the permission request could not be read' }); }
  return { verdict, kind: 'permissions', chain, method: 'wallet permission request (ERC-7715)', warnings, details, summary: 'A standing permission: what it allows can be used later without another prompt. Read every limit before you grant it.' };
}
