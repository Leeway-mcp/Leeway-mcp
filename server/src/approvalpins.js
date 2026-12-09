// Allowance pins (LEEWAY_APPROVE_ALLOW): an ERC-20 approve to a protocol spender the owner configured, up to a bounded
// amount, passes without a human. Everything else about allowances is unchanged: an unlimited approval, an approval
// to any other spender, Permit2, permits, NFT and operator rights still need a human, and an approval to a plain
// wallet (no contract code) is refused whatever the pins say (the simulation's drainer-pattern warning).
//
//   LEEWAY_APPROVE_ALLOW="gnosis:0xspender:0xtoken:100, 0xspender2:0xtoken2:25.5"
//
// Each entry: [<chain>:]<spender>:<token>:<max>, comma or space separated. <max> is in whole token units (decimals read
// from the token on chain, like the simulation shows the amount); a fraction finer than the token's decimals is cut
// (stricter). Without a chain the pin holds on every chain. The same spender and token pinned twice keep the LOWER max.
// A malformed entry is a configuration error (the server refuses to start), never silently dropped.
//
// Loosening, so env-only in spirit: an untrusted config file can only narrow pins the environment already sets
// (configfile.js: same spender, token and chain, the lower max), never add one.
import { CHAINS } from './data.js';
import { configErrors, parseApprovePins, formatPin } from './config.js';

const UNLIMITED = 2n ** 255n; // onchain.js: an allowance this large is "unlimited", never pinned
export const APPROVE_SELECTOR = '0x095ea7b3'; // approve(address,uint256)
export { parseApprovePins, formatPin };

const parsed = parseApprovePins(process.env.LEEWAY_APPROVE_ALLOW);
configErrors.push(...parsed.errors);
for (const x of parsed.pins) if (x.chain !== '*' && !Object.hasOwn(CHAINS, x.chain)) configErrors.push(`LEEWAY_APPROVE_ALLOW entry "${formatPin(x)}" is invalid: unknown chain "${x.chain}"`);
/** The pins in force (read once at start; an entry naming an unknown chain is a configuration error and pins nothing). */
export const approvePins = parsed.pins.filter((x) => x.chain === '*' || Object.hasOwn(CHAINS, x.chain));
export const approvePinsText = () => approvePins.map(formatPin);

/** `max` whole token units in atomic units, a fraction finer than `decimals` cut. null when it cannot be computed. */
export function atomicMax(max, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) return null;
  const [i, f = ''] = String(max).split('.');
  try { return BigInt(i || '0') * 10n ** BigInt(decimals) + BigInt((f.slice(0, decimals).padEnd(decimals, '0')) || '0'); } catch { return null; }
}
const matching = (pins, chain, token, spender) => pins.filter((p) => (p.chain === '*' || p.chain === String(chain).toLowerCase()) && p.token === String(token).toLowerCase() && p.spender === String(spender).toLowerCase());
/**
 * True when the owner pinned `spender` for `token` on `chain` and the allowance `raw` (atomic units) is above zero, below
 * "unlimited" and at most the lowest matching pin's max in `decimals`. Unknown decimals never match (fail closed).
 */
export function pinAllows(chain, token, spender, raw, decimals, pins = approvePins) {
  let r;
  try { r = BigInt(raw); } catch { return false; }
  if (!(r > 0n) || r >= UNLIMITED) return false;
  const caps = matching(pins, chain, token, spender).map((p) => atomicMax(p.max, decimals));
  if (!caps.length || caps.some((c) => c == null)) return false;
  return caps.every((c) => r <= c);
}
/** The spenders pinned on `chain` (or on every chain): owner-configured counterparties. */
export const pinSpenders = (chain = null, pins = approvePins) => [...new Set(pins.filter((p) => p.chain === '*' || chain == null || p.chain === String(chain).toLowerCase()).map((p) => p.spender))];

// decimals() per chain and token, read once through the caller's RPC (contracts.js passes it); a failed read is not cached
const decimalsCache = new Map();
async function decimalsOf(chain, token, rpc) {
  const k = `${chain}:${token}`;
  if (decimalsCache.has(k)) return decimalsCache.get(k);
  if (typeof rpc !== 'function') return null;
  try {
    const hex = await rpc(chain, 'eth_call', [{ to: token, data: '0x313ce567' }, 'latest']);
    if (!/^0x[0-9a-f]{1,64}$/i.test(String(hex))) return null;
    const d = Number(BigInt(hex));
    if (!Number.isInteger(d) || d > 77) return null;
    decimalsCache.set(k, d);
    return d;
  } catch { return null; }
}
/**
 * True when `data` sent to `to` is exactly approve(spender, amount) (selector, two words, nothing else) and that allowance
 * is pinned (pinAllows, decimals read from the token). Used by the strict contract-call rule (contracts.js): a pinned
 * approve is the owner's own allowlisting of that one call.
 */
export async function pinnedApproveCall(chain, to, data, { rpc } = {}, pins = approvePins) {
  if (!pins.length) return false;
  const d = String(data ?? '').toLowerCase();
  if (!/^0x095ea7b3[0-9a-f]{128}$/.test(d) || !/^0{24}$/.test(d.slice(10, 34))) return false;
  const spender = '0x' + d.slice(34, 74), amount = BigInt('0x' + d.slice(74, 138)), token = String(to).toLowerCase();
  if (!matching(pins, chain, token, spender).length) return false;
  return pinAllows(chain, token, spender, amount, await decimalsOf(chain, token, rpc), pins);
}
