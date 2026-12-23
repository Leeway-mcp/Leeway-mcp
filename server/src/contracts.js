// Strict contract calls (0.7.4, on by default). A call with calldata can do things a USD value cannot
// show: hand over ownership, upgrade code, grant rights, burn gas in a loop. So calldata to a contract the
// owner has not allowlisted needs a human decision, whatever its USD value. What stays automatic (still
// inside every limit, and still subject to the allowance / authority checks of the simulation):
//   - plain native value transfers (no calldata)
//   - a plain, well-formed ERC-20 transfer(address,uint256) on a curated or verified token
//   - a genuine revoke, proven against the chain: approve(spender, 0) / decreaseAllowance on a known token,
//     or on an ERC-20 (not ERC-721) where the wallet has a live allowance for that spender;
//     setApprovalForAll(operator, false) / revokeOperator(operator) while that operator is approved on-chain
//   - calls to contracts listed in LEEWAY_CONTRACT_ALLOWLIST ("0xabc…" for every chain, "base:0xabc…" for one;
//     syntax in config.js parseContractAllowlist). Allowlisting a plain contract means trusting its calldata, except
//     allowance, operator and authority changes (ownership, admin, roles, upgrades, owners, modules, guards), which
//     always need a human (onchain.js approvalCalls and the simulation's events), and except methods outside its
//     pins ("base:0xabc…#0xa9059cbb,0x095ea7b3": only those methods sign without a human).
//     A Safe or smart account is protected structurally, not by a list of dangerous methods: when the target is
//     account-like (marked "#account" by the owner, or detected on-chain by eth_call probes: getOwners(),
//     entryPoint(), accountId(), owner() == the agent, getThreshold(); "not an account" is cached only when every
//     probe answered without a match or genuinely reverted, and any other probe error on a contract with code counts
//     as account-like, uncached), only decoded execution calls (execute / executeBatch variants, Safe execTransaction,
//     ERC-7579, multiSend through a pinned MultiSendCallOnly, …) whose calls to the account itself are again decoded
//     execution calls, plus methods the owner pinned, sign without a human. Any other method on the account (a new
//     owner, validator, module, hook, executor, guard …, known or not) needs a human (onchain.js accountWalk); a
//     multiSend entry with to = 0x0 is the account itself. Every call the account makes to another contract with
//     calldata is held to this same strict rule (allowlisted within its pins and #account, a plain transfer on a
//     known token, or a proven revoke of the account's own allowance), or a human decides. Inside, any delegatecall
//     except into a pinned Safe MultiSendCallOnly counts as an authority change, and approvals, operator rights and
//     owner / threshold / module / guard / validator / AllowanceModule events of any account in the wrapper chain
//     count too. The simulation measures, by balance diffs, the value that leaves the sender and every address treated
//     as account-like here (accountTargets: #account entries, detected targets, their wrapper chains) toward the limits,
//     the denylist and the reputation check; balances it cannot measure, and a call through an account whose transfers
//     could not be traced, need a human.
// HyperEVM's CoreWriter is not exempt either, allowlisted or not: its HyperCore actions move balances no simulation sees,
// so onchain.js simulateTx holds every one for a human (hyperCoreActions, red team rt-hyperevm H-1).
// The pinned KyberSwap router is NOT exempt here: only the swap route execute_swap builds and re-checks itself
// is sent to it automatically. LEEWAY_STRICT_CONTRACT_CALLS=off restores the pre-0.7.4 behaviour: unsafe.
import { pinnedApproveCall } from './approvalpins.js';
import { TOKENS, isRevokeCall, accountWalk, rpcFailure } from './onchain.js';
import { TOKENIZED } from './equities.js';
import { CHAINS, X402_USDC_ONLY } from './data.js';
import { configErrors, parseContractAllowlist, formatAllowEntry } from './config.js';
import { isHexBytes } from './hex.js';

const lc = (s) => String(s ?? '').toLowerCase();
const ON = ['on', 'true', '1', 'yes'], OFF = ['off', 'false', '0', 'no'];
const rawStrict = lc(process.env.LEEWAY_STRICT_CONTRACT_CALLS).trim();
if (rawStrict && !ON.includes(rawStrict) && !OFF.includes(rawStrict)) configErrors.push(`LEEWAY_STRICT_CONTRACT_CALLS="${process.env.LEEWAY_STRICT_CONTRACT_CALLS}" is invalid: expected on or off (also true / 1 / yes, false / 0 / no)`);
/** True unless the owner explicitly turned strict contract calls off (an invalid value keeps it on). */
export const strictContractCalls = !OFF.includes(rawStrict);

// "0xabc…,base:0xdef…#account" -> Map "*:0xabc…" / "base:0xdef…" -> { account, methods }; an invalid entry is a
// configuration error. The same address listed twice keeps the tighter flags (account if either says so, the
// intersection of the method pins).
function parseAllowlist(v) {
  const { entries, errors } = parseContractAllowlist(v);
  configErrors.push(...errors);
  const out = new Map();
  for (const e of entries) {
    if (e.chain !== '*' && !CHAINS[e.chain]) { configErrors.push(`LEEWAY_CONTRACT_ALLOWLIST entry "${formatAllowEntry(e)}" is invalid: unknown chain "${e.chain}"`); continue; }
    const k = `${e.chain}:${e.address}`;
    out.set(k, out.has(k) ? tighter(out.get(k), e) : e);
  }
  return out;
}
function tighter(a, b) {
  const methods = a.methods && b.methods ? new Set([...a.methods].filter((m) => b.methods.has(m))) : a.methods ?? b.methods;
  return { ...a, account: a.account || b.account, methods };
}
export const contractAllowEntries = parseAllowlist(process.env.LEEWAY_CONTRACT_ALLOWLIST);
/** The allowlist keys ("*:0xabc…" / "base:0xabc…"). */
export const contractAllowlist = new Set(contractAllowEntries.keys());
/** The allowlist as the owner wrote it, canonical ("base:0xabc…#account+0xa9059cbb"). */
export const contractAllowlistText = () => [...contractAllowEntries.values()].map(formatAllowEntry);
const allowEntry = (chain, t) => {
  const any = contractAllowEntries.get(`*:${t}`), one = contractAllowEntries.get(`${lc(chain)}:${t}`);
  return any && one ? tighter(any, one) : any ?? one ?? null;
};

/* ---------- smart-account detection (allowlisted targets) ---------- */
const PROBE_TTL_MS = 60_000;
const probeCache = new Map();
/** Forgets cached smart-account probe results (tests). */
export const clearAccountProbeCache = () => probeCache.clear();
const hexBody = (r) => (isHexBytes(r) ? r.slice(2).toLowerCase() : '');
const wordN = (h, i) => { const w = h.slice(i * 64, i * 64 + 64); return w.length === 64 ? BigInt('0x' + w) : -1n; };
const isAddrWord = (w) => /^0{24}[0-9a-f]{40}$/.test(w) && /[1-9a-f]/.test(w);
// what a smart account answers (an EOA answers "0x", a token or protocol contract reverts). Selectors: keccak-256.
const PROBES = [
  ['getOwners()', '0xa0e67e2b', (h) => { const n = wordN(h, 1); return wordN(h, 0) === 32n && n >= 1n && n <= 256n && h.length === 128 + Number(n) * 64 && Array.from({ length: Number(n) }, (_, i) => h.slice(128 + i * 64, 192 + i * 64)).every(isAddrWord); }],
  ['entryPoint()', '0xb0d691fe', (h) => h.length === 64 && isAddrWord(h)],
  ['accountId()', '0x9cfd7cff', (h) => { const n = wordN(h, 1); return wordN(h, 0) === 32n && n >= 1n && n <= 256n && h.length >= 128 + Math.ceil(Number(n) / 32) * 64; }],
  ['owner() == the agent', '0x8da5cb5b', (h, from) => Boolean(from) && h === lc(from).replace(/^0x/, '').padStart(64, '0')],
  ['getThreshold()', '0xe75235b8', (h) => h.length === 64 && wordN(h, 0) >= 1n && wordN(h, 0) <= 256n],
];
// a genuine revert: the node ran the probe and the contract reverted (JSON-RPC code 3 or a revert message). Any other
// error (rate limit, "request beyond head block", an unknown code) says nothing about the contract.
const genuineRevert = (e) => e?.code === 3 || /revert/i.test(String(e?.message ?? e ?? ''));
/**
 * Whether an allowlisted target looks like a Safe or smart account, from eth_call probes: { why } when it does, null
 * when it does not. "Not an account" is cached for a minute only when every probe answered (no match) or genuinely
 * reverted. Any other probe error on a contract with code counts as account-like (fail closed, not cached); so does a
 * missing chain reader. An address without code (eth_getCode answers "0x") is not an account, and is not cached.
 */
async function detectAccount(chain, to, from, rpc) {
  if (typeof rpc !== 'function') return { why: 'no chain reader to tell whether it is a smart account (fail closed)' };
  const key = `${chain}:${to}:${lc(from)}`;
  const hit = probeCache.get(key);
  if (hit && Date.now() - hit.at < PROBE_TTL_MS) return hit.v;
  const ask = (method, params) => Promise.resolve().then(() => rpc(chain, method, params));
  const res = await Promise.all(PROBES.map(([, data]) => ask('eth_call', [{ to, data }, 'latest']).then((r) => ({ r: hexBody(r) }), (e) => ({ e }))));
  const i = PROBES.findIndex((p, j) => !res[j].e && p[2](res[j].r, from));
  if (i >= 0) {
    const v = { why: `it answers ${PROBES[i][0]} like a smart account` };
    probeCache.set(key, { at: Date.now(), v });
    return v;
  }
  const odd = res.find((x) => x.e && !genuineRevert(x.e));
  if (odd) {
    const code = await ask('eth_getCode', [to, 'latest']).catch(() => null);
    if (code !== '0x') return { why: `the smart-account probes failed on a contract with code (${rpcFailure(odd.e)} error; fail closed)` };
    return null; // no code: not an account, but the probes did not all answer, so nothing is cached
  }
  probeCache.set(key, { at: Date.now(), v: null });
  return null;
}

export const ACCOUNT_CALL = 'call to an allowlisted smart account';
const MAX_INNER_DEPTH = 4;
// An allowlisted target: method pins (only the pinned methods sign without a human), then the structural rule when it
// is account-like (only decoded execution calls and pinned methods), then the strict rule for every call the account
// makes to another contract with calldata: that call acts with the account's assets and rights, so it is held to the
// rule a call by the agent itself is held to (an allowlisted target within its pins and #account, a plain transfer on
// a known token, or a proven revoke of the account's own allowance), or a human decides.
async function allowlistedCheck(chain, t, d, entry, { from, rpc }, depth = 0) {
  const sel = d.slice(0, 10);
  const acct = entry.account ? { why: 'marked #account in LEEWAY_CONTRACT_ALLOWLIST' } : await detectAccount(chain, t, from, rpc);
  const unpinned = entry.methods && !entry.methods.has(sel) ? `method ${sel} is not one of its pinned methods (${[...entry.methods].join(', ')})` : null;
  if (unpinned && !acct) return `allowlisted contract ${t} on ${chain}: ${unpinned}, so calldata needs a human decision (add it to the pins in LEEWAY_CONTRACT_ALLOWLIST if it is safe)`;
  if (!acct) return null;
  const head = `${ACCOUNT_CALL} (${t} on ${chain}, account-like: ${acct.why})`;
  const walked = unpinned ? null : accountWalk(t, d, { pins: entry.methods });
  const problem = unpinned ?? walked.problem;
  if (problem) return `${head}: ${problem}. It may be a possible account or authority change (owners, validators, modules, guards), so a human decides. A method known to be safe can be pinned (${chain}:${t}#account+${sel}; pins list every method that may sign without a human, execution calls included)`;
  for (const c of walked.calls) {
    const why = depth >= MAX_INNER_DEPTH ? 'it is nested too deep to check' : await innerCallCheck(chain, c, { from, rpc }, depth + 1);
    if (why) return `${head}: the account calls ${c.to} (method ${c.data.slice(0, 10)}) and ${why}. A call the account makes is held to the strict contract rule like the agent's own, so a human decides; the owner can allowlist that contract, with method pins, in LEEWAY_CONTRACT_ALLOWLIST`;
  }
  return null;
}
// The strict rule for one call an allowlisted account makes (`caller`: that account; `from`: the agent, for the
// owner() probe). Returns null when it may sign, else why not.
async function innerCallCheck(chain, { caller, to, data }, { from, rpc }, depth) {
  const entry = allowEntry(chain, to);
  if (entry) {
    const why = await allowlistedCheck(chain, to, data, entry, { from, rpc }, depth);
    return why ? `that call needs a human (${why})` : null;
  }
  if (isPlainTransfer(data) && knownToken(chain, to)) return null;
  if (await provenRevoke(chain, to, data, caller, rpc)) return null;
  return 'that contract is not on LEEWAY_CONTRACT_ALLOWLIST (the call is not a plain transfer of a known token or a proven revoke)';
}

/**
 * Every address this host treats as account-like for these steps ([{ to, data }]), for the simulation's balance
 * measurement (onchain.js simulateTx): every #account entry for the chain, every allowlisted target that is marked or
 * detected account-like, the accounts of its wrapper chain (accountWalk), and, recursively, every allowlisted
 * account-like contract those accounts call. Throws only if the chain reader throws in an unexpected way (the
 * simulation then fails closed).
 * @returns {Promise<Set<string>>}
 */
export async function accountTargets(chain, steps, { from, rpc } = {}) {
  const c = lc(chain), out = new Set();
  for (const e of contractAllowEntries.values()) if (e.account && (e.chain === '*' || e.chain === c)) out.add(lc(e.address));
  const seen = new Set();
  const visit = async (to, data, depth) => {
    const t = lc(to), d = lc(data || '0x');
    const entry = allowEntry(c, t);
    if (!entry || d === '0x' || depth > MAX_INNER_DEPTH || seen.has(`${t} ${d}`)) return;
    seen.add(`${t} ${d}`);
    const acct = entry.account || (await detectAccount(c, t, from, rpc));
    if (!acct) return;
    out.add(t);
    const w = accountWalk(t, d, { pins: entry.methods, collect: true });
    for (const a of w.accounts) out.add(a);
    for (const x of w.calls) await visit(x.to, x.data, depth + 1);
  };
  for (const s of steps || []) await visit(s.to, s.data, 0);
  return out;
}

// Tokens whose plain transfer() is a known quantity: the curated list, verified tokenized stocks, x402 USDC. The other
// pinned x402 assets (USDG on Robinhood Chain) are not: x402_pay pays them through its own gate, and a plain transfer
// or approve of one outside x402 needs a human whatever its USD value, as before it was pinned (data.js X402_USDC_ONLY).
/** Known tokens beyond the curated list (x402 USDC, verified tokenized stocks) on `chain`: their balances are measured too. */
export function knownTokenList(chain) {
  const out = new Set();
  if (X402_USDC_ONLY[chain]) out.add(X402_USDC_ONLY[chain]);
  for (const list of Object.values(TOKENIZED)) for (const t of list) if (t.chains?.[chain]) out.add(lc(t.chains[chain]));
  return [...out];
}
/** Known tokens simulateTx reads only when the transaction can touch them: Robinhood Chain stock tokens (the registry
 *  holds more than one eth_simulateV1 of Robinhood's public RPC takes when every measured account reads each of them). */
export function touchedOnlyTokenList(chain) {
  const out = new Set();
  for (const list of Object.values(TOKENIZED)) for (const t of list) if (t.robinhood && t.chains?.[chain]) out.add(lc(t.chains[chain]));
  return [...out];
}
export function knownToken(chain, address) {
  const a = lc(address);
  if (Object.values(TOKENS[chain] || {}).some(([t]) => lc(t) === a)) return true;
  if (X402_USDC_ONLY[chain] === a) return true;
  return Object.values(TOKENIZED).some((list) => list.some((t) => lc(t.chains[chain]) === a));
}
const isPlainTransfer = (data) => /^0xa9059cbb0{24}[0-9a-f]{40}[0-9a-f]{64}$/.test(lc(data));

export const NON_ALLOWLISTED = 'contract call to a non-allowlisted contract';

const pad = (h) => lc(h).replace(/^0x/, '').padStart(64, '0');
/**
 * True only when revoke-shaped calldata is a genuine revoke of a right the wallet holds today, read from the
 * chain. Anything unproven (no reader, a failed read, an ERC-721 or a contract that is not clearly an ERC-20)
 * is not a revoke: it follows the strict rule.
 */
async function provenRevoke(chain, to, d, from, rpc) {
  if (!isRevokeCall(d) || typeof rpc !== 'function' || !from) return false;
  const sel = d.slice(0, 10), arg0 = '0x' + d.slice(10 + 24, 10 + 64);
  const read = async (data) => {
    try { const r = await rpc(chain, 'eth_call', [{ to, data }, 'latest']); return /^0x[0-9a-fA-F]{64}$/.test(r) ? BigInt(r) : null; } catch { return null; }
  };
  if (sel === '0x095ea7b3' || sel === '0xa457c2d7') { // approve(spender, 0) / decreaseAllowance(spender, x)
    if (knownToken(chain, to)) return true;
    // approve(x, 0) on an ERC-721 approves tokenId 0: an ERC-20 is required, and a live allowance to revoke
    const [is721, decimals, allowance] = await Promise.all([read('0x01ffc9a7' + '80ac58cd'.padEnd(64, '0')), read('0x313ce567'), read('0xdd62ed3e' + pad(from) + pad(arg0))]);
    return is721 !== 1n && decimals != null && decimals <= 255n && allowance != null && allowance > 0n;
  }
  if (sel === '0xa22cb465') return (await read('0xe985e9c5' + pad(from) + pad(arg0))) === 1n; // isApprovedForAll(owner, operator)
  if (sel === '0xfad8b32a') return (await read('0xd95b6371' + pad(arg0) + pad(from))) === 1n; // isOperatorFor(operator, holder)
  return false; // other revoke-shaped calls (bool false, amount 0) on an arbitrary contract: strict rule
}

/**
 * Why this call needs a human under strict contract calls, or null when it may be decided by the normal
 * limits. Plain value transfers (no calldata) always return null. `from` and `rpc` let a revoke be proven
 * on-chain; without them no revoke is exempt.
 * @returns {Promise<string|null>}
 */
export async function contractCallCheck(chain, to, data, { from, rpc } = {}) {
  const d = lc(data || '0x');
  if (!strictContractCalls || d === '0x') return null;
  const t = lc(to);
  // an allowance pin (LEEWAY_APPROVE_ALLOW): exactly approve(spender, amount) on the pinned token, for the pinned spender,
  // within the pinned amount, is the owner's own allowlisting of that one call (approvalpins.js)
  if (await pinnedApproveCall(lc(chain), t, d, { rpc })) return null;
  const entry = allowEntry(chain, t);
  if (entry) return allowlistedCheck(lc(chain), t, d, entry, { from, rpc });
  if (isPlainTransfer(d) && knownToken(chain, t)) return null;
  if (await provenRevoke(chain, t, d, from, rpc)) return null;
  return `${NON_ALLOWLISTED} (${t} on ${chain}): calldata needs a human decision whatever its USD value; the owner can add it to LEEWAY_CONTRACT_ALLOWLIST`;
}
