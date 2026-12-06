// Safe AllowanceModule as the spending path (LEEWAY_SIGNER=safe-allowance). The agent spends from a Safe, within the
// allowance the Safe owners set for its delegate key in the AllowanceModule (Safe{Wallet} "spending limits"). A spend
// request (a native transfer, or an ERC-20 transfer(address,uint256)) becomes
//   delegate -> module.executeAllowanceTransfer(safe, token, to, amount, 0x0, 0, delegate, 0x)
// (an empty signature makes msg.sender the delegate in both module versions). That exact call is what Leeway simulates
// (the Safe is a measured account: its balance diff is the spend), checks, records and has the delegate key sign. The
// on-chain allowance is a cap the module enforces even if the delegate key is used without Leeway.
import { getAddress } from 'viem';
import { CHAINS } from '../data.js';
import { signerError, sendSequentially } from './common.js';
import { ZERO, isModuleEnabled, tokenAllowance, allowanceTransferData, decodeAllowanceTransfer } from './safe.js';

const lc = (s) => String(s ?? '').toLowerCase();
const U96 = (1n << 96n) - 1n;
const TRANSFER = /^0xa9059cbb0{24}([0-9a-f]{40})([0-9a-f]{64})$/;

export function safeAllowanceSigner(cfg, key, d) {
  const safe = getAddress(cfg.address);
  const resolved = new Map(); // chain -> module enabled on the Safe (cached once found)

  async function moduleFor(rpc, chain) {
    if (resolved.has(chain)) return resolved.get(chain);
    const failures = [];
    for (const m of cfg.modules) {
      let on;
      try { on = await isModuleEnabled(rpc, chain, safe, m); } catch (e) { failures.push(`${m}: ${e?.message ?? e}`); continue; }
      if (on === true) { resolved.set(chain, getAddress(m)); return getAddress(m); }
    }
    return { refused: failures.length ? `could not read whether the AllowanceModule is enabled on Safe ${safe} (${failures[0]}): nothing was signed` : `the Safe AllowanceModule (${cfg.modules.join(' or ')}) is not enabled on Safe ${safe} on ${chain}: the Safe owners enable it and set an allowance for the delegate key first` };
  }

  const s = {
    name: 'safe-allowance',
    capabilities: { sendTransaction: true, signTransaction: false, signTypedData: false, batch: 'sequential', swaps: false, x402: false, mpp: false, transfersOnly: true, proposes: false },
    chains: [cfg.chain],
    describe: () => ({ signer: 'safe-allowance', safe, chain: cfg.chain, allowance_module: resolved.get(cfg.chain) ?? cfg.modules, delegate_key: key.name }),
    getAddress: async () => safe,
    sender: (chain) => key.getAddress(chain),
    /**
     * doctor: the Safe, the module enabled on it, the delegate's native allowance and gas, from chain reads only. Signs
     * nothing. The delegate key's own probe (Privy, Turnkey) runs first when it has one.
     */
    async probe(chain = cfg.chain) {
      const out = key.probe ? await key.probe(chain) : [];
      const rpc = d.rpc;
      let delegate;
      try { delegate = getAddress(await key.getAddress(chain)); } catch (e) { return [...out, { status: 'bad', text: `safe-allowance: the delegate key is not usable (${e.message})`, fix: 'fix LEEWAY_SAFE_KEY_SIGNER and its settings' }]; }
      const module = await moduleFor(rpc, chain);
      if (module.refused) return [...out, { status: 'bad', text: `safe-allowance: ${module.refused}`, fix: 'in Safe{Wallet}: Settings, Spending limits: add a limit for the delegate key (this enables the module)' }];
      out.push({ status: 'ok', text: `safe-allowance: Safe ${safe} on ${chain} has AllowanceModule ${module} enabled; delegate ${delegate}` });
      try {
        const a = await tokenAllowance(rpc, chain, module, safe, delegate, ZERO);
        if (a.amount === 0n) out.push({ status: 'warn', text: `safe-allowance: no ${CHAINS[chain].symbol} allowance for the delegate (token allowances are read per spend)`, fix: 'add a spending limit per token the agent should move' });
        else out.push({ status: 'ok', text: `safe-allowance: ${CHAINS[chain].symbol} allowance ${a.amount} base units, ${a.amount > a.spent ? a.amount - a.spent : 0n} left${a.resetTimeMin ? `, resets every ${a.resetTimeMin} min` : ''}` });
      } catch (e) { out.push({ status: 'warn', text: `safe-allowance: could not read the delegate's allowance (${e?.message ?? e})`, fix: 'check the RPC for the Safe chain' }); }
      try {
        const bal = BigInt(await rpc(chain, 'eth_getBalance', [delegate, 'latest']));
        if (bal === 0n) out.push({ status: 'warn', text: `safe-allowance: the delegate ${delegate} holds no ${CHAINS[chain].symbol} for gas: module calls cannot be sent`, fix: 'send the delegate key a little native coin' });
        else out.push({ status: 'ok', text: `safe-allowance: the delegate holds ${bal} wei for gas` });
      } catch { /* the RPC row of doctor reports the chain */ }
      return out;
    },
    /** Addresses send_transaction never calls with data: the Safe, the module, the delegate key. */
    async accountTargets(chain) {
      const delegate = await key.getAddress(chain).catch(() => null);
      return [[safe, 'the Safe the agent spends from', true], ...cfg.modules.map((m) => [m, 'the Safe AllowanceModule', false]), ...(delegate ? [[delegate, 'the Safe delegate key', true]] : [])];
    },
    /**
     * The module call for a spend request, or { refused }. Only plain transfers: a native transfer (no calldata) or an
     * ERC-20 transfer(address,uint256) without value. Reads the module enabled on the Safe and the delegate's remaining
     * allowance for the token first (the simulation then proves the call works).
     */
    async plan(ctx, chain, { to, data = '0x', valueWei = 0n }) {
      if (chain !== cfg.chain) return { refused: `the safe-allowance signer spends from Safe ${safe} on ${cfg.chain} only` };
      const d0 = lc(data || '0x');
      let token, recipient, amount;
      if (d0 === '0x') { token = ZERO; recipient = getAddress(to); amount = BigInt(valueWei); }
      else {
        const m = TRANSFER.exec(d0);
        if (!m || BigInt(valueWei) !== 0n) return { refused: 'the safe-allowance signer only moves funds as AllowanceModule transfers: a native transfer, or an ERC-20 transfer(address,uint256) to a recipient. Other calls (swaps, approvals, contract calls) are not possible from the Safe this way; use LEEWAY_SIGNER=safe-propose to have the Safe owners sign them' };
        token = getAddress(to); recipient = getAddress('0x' + m[1]); amount = BigInt('0x' + m[2]);
      }
      if (amount === 0n) return { refused: 'a zero-amount transfer moves nothing: refused' };
      if (amount > U96) return { refused: 'the amount does not fit the AllowanceModule (uint96): refused' };
      if ([lc(safe), ...cfg.modules.map(lc)].includes(lc(token))) return { refused: 'the token address is the Safe or the AllowanceModule: refused' };
      const rpc = ctx?.rpc ?? d.rpc;
      const delegate = getAddress(await key.getAddress(chain));
      // the Safe never pays the agent's own delegate key (or itself, or the module) through its allowance
      if ([lc(delegate), lc(safe), ...cfg.modules.map(lc)].includes(lc(recipient))) return { refused: `the transfer pays ${lc(recipient) === lc(delegate) ? 'the agent\'s own delegate key' : lc(recipient) === lc(safe) ? 'the Safe itself' : 'the AllowanceModule'} (${recipient}): the Safe never pays the agent through its allowance. Nothing was signed` };
      const module = await moduleFor(rpc, chain);
      if (module.refused) return module;
      let a;
      try { a = await tokenAllowance(rpc, chain, module, safe, delegate, token); } catch (e) { return { refused: `could not read the delegate's allowance from the AllowanceModule (${e?.message ?? e}): nothing was signed` }; }
      const remaining = a.amount > a.spent ? a.amount - a.spent : 0n;
      const what = token === ZERO ? CHAINS[chain].symbol : token;
      if (a.amount === 0n) return { refused: `the Safe owners set no allowance for delegate ${delegate} on ${what} (AllowanceModule ${module}): nothing was signed` };
      if (a.nonce >= 0xffffn) return { refused: 'the delegate used up its AllowanceModule nonces (65535 transfers): the owners must use another delegate' };
      if (amount > remaining) return { refused: `above the Safe allowance: ${amount} base units requested, ${remaining} of ${a.amount} left for delegate ${delegate} on ${what}${a.resetTimeMin ? ` (resets every ${a.resetTimeMin} minutes)` : ''}. Nothing was signed` };
      return {
        from: delegate, to: module, data: allowanceTransferData({ safe, token, to: recipient, amount, delegate }), valueWei: 0n,
        safe, module, delegate, token, recipient, amount, inner: { to: getAddress(to), data: d0 },
        allowance: { amount: a.amount.toString(), spent: a.spent.toString(), remaining: remaining.toString(), reset_minutes: Number(a.resetTimeMin) },
        summary: `${d0 === '0x' ? 'native transfer' : 'transfer'} → ${recipient} on ${chain}, from Safe ${safe} via the AllowanceModule (${remaining} of ${a.amount} base units left)`,
        result: { sender: delegate, safe, allowance_module: module },
        ledger: { signer: 'safe-allowance', modifier: lc(module) },
      };
    },
    async sendTransaction(chain, call) {
      // only the module calls plan() builds: this Safe, this delegate, the enabled module, no payment, no signature
      const x = decodeAllowanceTransfer(call?.data);
      const delegate = await key.getAddress(chain);
      if (!x || lc(call.to) !== lc(resolved.get(chain)) || lc(x.safe) !== lc(safe) || lc(x.delegate) !== lc(delegate) || x.paymentToken !== ZERO || x.payment !== 0n || x.signature !== '0x' || BigInt(call.valueWei ?? 0n) !== 0n) {
        throw signerError('the safe-allowance signer only sends AllowanceModule transfers it planned for the configured Safe', 'not_sent');
      }
      const sent = await key.sendTransaction(chain, call);
      return { ...sent, account: 'safe-allowance', safe, module: call.to };
    },
    sendCalls: (chain, calls) => sendSequentially(s, chain, calls),
    async signTransaction() { throw signerError('the safe-allowance signer does not hand out signed transactions', 'not_sent'); },
    async signTypedData() { throw signerError('the safe-allowance signer cannot sign typed data: a Safe signs only through its owners', 'not_sent'); },
  };
  return s;
}
