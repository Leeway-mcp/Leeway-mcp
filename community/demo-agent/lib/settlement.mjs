// Settlement backends for the demo merchants (lib/merchants.mjs). Pluggable: DEMO_SETTLEMENT picks one.
//
//   simulated     (default) The merchant checks the agent's x402 payment the way a facilitator's /verify does: the
//                 EIP-3009 TransferWithAuthorization signature recovers to the payer, the amount, the payee, the
//                 validity window and the USDC domain are the ones it asked for, and the nonce was not used before.
//                 Then it answers with a receipt marked simulated (transaction "sim-<hash>", never a chain hash).
//                 No chain, no funds, no keys but the throwaway agent key the instance made for itself.
//   base-sepolia  NOT IMPLEMENTED. Reserved for a later owner decision: settle on the Base Sepolia testnet through a
//                 facilitator. What it would need is listed in DEPLOY.md ("Testnet mode"); selecting it today fails
//                 at start-up with that pointer, so nothing half-works.
//
// A backend is { name, label, verify(payment, ask) -> { ok, reason?, receipt? } }. `payment` is the decoded x402 v2
// PAYMENT-SIGNATURE body, `ask` the payment option the merchant offered (scheme exact, network, amount, asset, payTo).

export const SETTLEMENTS = Object.freeze(['simulated', 'base-sepolia']);

const HEX_ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };

/**
 * @param {string} name                 DEMO_SETTLEMENT value
 * @param {object} o
 * @param {object} o.viem                { verifyTypedData, keccak256, toHex } (the viem module of the leeway-mcp tree)
 * @param {object} o.usdc                { address, name, version, decimals } the pinned USDC domain
 * @param {number} o.chainId
 * @param {() => number} [o.now]         ms
 */
export function createSettlement(name = 'simulated', { viem, usdc, chainId, now = Date.now } = {}) {
  const n = String(name || 'simulated').trim();
  if (n === 'base-sepolia') throw new Error('DEMO_SETTLEMENT=base-sepolia is reserved and not implemented: it needs a funded testnet agent wallet, a facilitator and an outbound allowlist (see DEPLOY.md, "Testnet mode"). Use simulated');
  if (n !== 'simulated') throw new Error(`DEMO_SETTLEMENT must be one of ${SETTLEMENTS.join(', ')}`);
  if (!viem?.verifyTypedData) throw new Error('the simulated settlement needs viem from the leeway-mcp tree');
  const used = new Set();
  return {
    name: 'simulated',
    label: 'simulated settlement (signature checked, no chain)',
    async verify(payment, ask) {
      const a = payment?.payload?.authorization;
      const sig = payment?.payload?.signature;
      if (!a || typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return { ok: false, reason: 'no EIP-3009 authorization in the payment' };
      if (payment?.accepted?.scheme !== 'exact' || payment?.accepted?.network !== ask.network) return { ok: false, reason: 'not the scheme or network offered' };
      if (![a.from, a.to].every((x) => HEX_ADDR.test(String(x))) || !HEX32.test(String(a.nonce))) return { ok: false, reason: 'malformed authorization' };
      if (String(a.to).toLowerCase() !== ask.payTo.toLowerCase()) return { ok: false, reason: 'pays someone else' };
      if (String(a.value) !== String(ask.amount)) return { ok: false, reason: 'not the amount asked' };
      const t = Math.floor(now() / 1000);
      if (!(Number(a.validAfter) <= t && t < Number(a.validBefore))) return { ok: false, reason: 'outside its validity window' };
      if (used.has(String(a.nonce).toLowerCase())) return { ok: false, reason: 'nonce already used' };
      let valid = false;
      try {
        valid = await viem.verifyTypedData({
          address: a.from,
          domain: { name: usdc.name, version: usdc.version, chainId, verifyingContract: usdc.address },
          types: TYPES, primaryType: 'TransferWithAuthorization',
          message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
          signature: sig,
        });
      } catch { valid = false; }
      if (!valid) return { ok: false, reason: 'the signature does not recover to the payer' };
      used.add(String(a.nonce).toLowerCase());
      const id = viem.keccak256 ? viem.keccak256(sig).slice(2, 18) : String(a.nonce).slice(2, 18);
      return { ok: true, receipt: { success: true, network: ask.network, payer: a.from, transaction: `sim-${id}` } };
    },
  };
}
