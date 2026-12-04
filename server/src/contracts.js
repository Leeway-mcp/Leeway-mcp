// Strict contract calls (0.7.4, on by default). A call with calldata can do things a USD value cannot
// show: hand over ownership, upgrade code, grant rights, burn gas in a loop. So calldata to a contract the
// owner has not allowlisted needs a human decision, whatever its USD value. What stays automatic (still
// inside every limit, and still subject to the allowance / authority checks of the simulation):
//   - plain native value transfers (no calldata)
//   - a plain, well-formed ERC-20 transfer(address,uint256) on a curated or verified token
//   - a single well-formed revoke (approve 0, setApprovalForAll false, revokeOperator, ...)
//   - calls to the pinned KyberSwap router (execute_swap builds and re-checks those itself)
//   - calls to contracts listed in LEEWAY_CONTRACT_ALLOWLIST ("0xabc…" for every chain, "base:0xabc…" for one)
// LEEWAY_STRICT_CONTRACT_CALLS=off restores the pre-0.7.4 behaviour (any $0 call is a micro-payment): unsafe.
import { TOKENS, pinnedRouter, isRevokeCall } from './onchain.js';
import { TOKENIZED } from './equities.js';
import { CHAINS } from './data.js';
import { configErrors } from './config.js';

const lc = (s) => String(s ?? '').toLowerCase();
const ON = ['on', 'true', '1', 'yes'], OFF = ['off', 'false', '0', 'no'];
const rawStrict = lc(process.env.LEEWAY_STRICT_CONTRACT_CALLS).trim();
if (rawStrict && !ON.includes(rawStrict) && !OFF.includes(rawStrict)) configErrors.push(`LEEWAY_STRICT_CONTRACT_CALLS="${process.env.LEEWAY_STRICT_CONTRACT_CALLS}" is invalid: expected on or off`);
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
/**
 * Why this call needs a human under strict contract calls, or null when it may be decided by the normal
 * limits. Plain value transfers (no calldata) always return null.
 */
export function contractCallCheck(chain, to, data) {
  const d = lc(data || '0x');
  if (!strictContractCalls || d === '0x') return null;
  const t = lc(to);
  if (contractAllowlist.has(`*:${t}`) || contractAllowlist.has(`${lc(chain)}:${t}`)) return null;
  if (pinnedRouter(chain) === t) return null;
  if (isPlainTransfer(d) && knownToken(chain, t)) return null;
  if (isRevokeCall(d)) return null;
  return `${NON_ALLOWLISTED} (${t} on ${chain}): calldata needs a human decision whatever its USD value; the owner can add it to LEEWAY_CONTRACT_ALLOWLIST`;
}
