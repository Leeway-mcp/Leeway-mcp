// Strict contract calls (0.7.4, on by default). A call with calldata can do things a USD value cannot
// show: hand over ownership, upgrade code, grant rights, burn gas in a loop. So calldata to a contract the
// owner has not allowlisted needs a human decision, whatever its USD value. What stays automatic (still
// inside every limit, and still subject to the allowance / authority checks of the simulation):
//   - plain native value transfers (no calldata)
//   - a plain, well-formed ERC-20 transfer(address,uint256) on a curated or verified token
//   - a genuine revoke, proven against the chain: approve(spender, 0) / decreaseAllowance on a known token,
//     or on an ERC-20 (not ERC-721) where the wallet has a live allowance for that spender;
//     setApprovalForAll(operator, false) / revokeOperator(operator) while that operator is approved on-chain
//   - calls to contracts listed in LEEWAY_CONTRACT_ALLOWLIST ("0xabc…" for every chain, "base:0xabc…" for one).
//     Allowlisting a contract means trusting ALL calldata sent to it, except allowance, operator and
//     authority changes (ownership, admin, roles, upgrades, owners, modules, guards), which always need a human.
//     Allowlisting a Safe or smart account does NOT exempt its authority changes: wrappers and batches are
//     unwrapped, any delegatecall (except to Safe's MultiSendCallOnly, whose entries are checked) counts as one,
//     and owner / threshold / module / guard events from any touched contract count too (onchain.js approvalCalls).
// The pinned KyberSwap router is NOT exempt here: only the swap route execute_swap builds and re-checks itself
// is sent to it automatically. LEEWAY_STRICT_CONTRACT_CALLS=off restores the pre-0.7.4 behaviour: unsafe.
import { TOKENS, isRevokeCall } from './onchain.js';
import { TOKENIZED } from './equities.js';
import { CHAINS } from './data.js';
import { configErrors } from './config.js';

const lc = (s) => String(s ?? '').toLowerCase();
const ON = ['on', 'true', '1', 'yes'], OFF = ['off', 'false', '0', 'no'];
const rawStrict = lc(process.env.LEEWAY_STRICT_CONTRACT_CALLS).trim();
if (rawStrict && !ON.includes(rawStrict) && !OFF.includes(rawStrict)) configErrors.push(`LEEWAY_STRICT_CONTRACT_CALLS="${process.env.LEEWAY_STRICT_CONTRACT_CALLS}" is invalid: expected on or off (also true / 1 / yes, false / 0 / no)`);
/** True unless the owner explicitly turned strict contract calls off (an invalid value keeps it on). */
export const strictContractCalls = !OFF.includes(rawStrict);

// "0xabc…,base:0xdef…" -> Set of "*:0xabc…" / "base:0xdef…"; an invalid entry is a configuration error
function parseAllowlist(v) {
  const out = new Set();
  for (const item of String(v ?? '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const m = /^(?:([a-z0-9-]+):)?(0x[0-9a-f]{40})$/.exec(item);
    if (!m || (m[1] && !CHAINS[m[1]])) { configErrors.push(`LEEWAY_CONTRACT_ALLOWLIST entry "${item}" is invalid: expected 0x<address> or <chain>:0x<address>`); continue; }
    out.add(`${m[1] ?? '*'}:${m[2]}`);
  }
  return out;
}
export const contractAllowlist = parseAllowlist(process.env.LEEWAY_CONTRACT_ALLOWLIST);

// Tokens whose plain transfer() is a known quantity: the curated list, verified tokenized stocks, x402 USDC.
const X402_USDC = { base: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'base-sepolia': '0x036cbd53842c5426634e7929541ec2318f3dcf7e' };
export function knownToken(chain, address) {
  const a = lc(address);
  if (Object.values(TOKENS[chain] || {}).some(([t]) => lc(t) === a)) return true;
  if (X402_USDC[chain] === a) return true;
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
  if (contractAllowlist.has(`*:${t}`) || contractAllowlist.has(`${lc(chain)}:${t}`)) return null;
  if (isPlainTransfer(d) && knownToken(chain, t)) return null;
  if (await provenRevoke(chain, t, d, from, rpc)) return null;
  return `${NON_ALLOWLISTED} (${t} on ${chain}): calldata needs a human decision whatever its USD value; the owner can add it to LEEWAY_CONTRACT_ALLOWLIST`;
}
