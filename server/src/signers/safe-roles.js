// Zodiac Roles modifier as the spending path (LEEWAY_SIGNER=safe-roles, preview). The agent's key is a member of one role
// on a Roles modifier (v2, zodiaceco/zodiac-modifier-roles-v2) enabled on a Safe; the Safe owners scoped that role to the
// targets, functions, parameters and allowances the agent may use. A spend request becomes
//   member -> modifier.execTransactionWithRole(to, value, data, Call, roleKey, shouldRevert = true)
// and the Safe (the modifier's avatar) runs the inner call. That exact outer call is what Leeway simulates (the Safe is a
// measured account: every outflow counts), checks (the strict contract rule and the policy see the inner call, as the
// Safe makes it), records (with the role in the ledger) and has the member key sign. The Roles policy is a second fence
// the modifier enforces on chain even if the member key is used without Leeway; Leeway never administers it.
//
// Fail closed, before anything is signed: the modifier's avatar() and target() must both be the configured Safe, the
// modifier must be enabled on the Safe, the member key must be enabled on the modifier, and a dry run of the exact call
// (eth_call from the member) must not revert: a Roles refusal (NoMembership, ConditionViolation(status), a v3 error) or an
// unreadable answer refuses the request with the decoded reason. Design and sources: docs/design/signers-zodiac.md.
import { getAddress } from 'viem';
import { CHAINS } from '../data.js';
import { signerError, sendSequentially } from './common.js';
import { ZERO, isModuleEnabled, rolesAvatar, rolesTarget, rolesMemberEnabled, execWithRoleData, decodeExecWithRole, rolesDryRun, roleLabel } from './safe.js';

const lc = (s) => String(s ?? '').toLowerCase();
const TRANSFER = /^0xa9059cbb0{24}([0-9a-f]{40})([0-9a-f]{64})$/;

export function safeRolesSigner(cfg, key, d) {
  const safe = getAddress(cfg.address);
  const modifier = getAddress(cfg.modifier);
  const roleKey = lc(cfg.roleKey);
  const label = roleLabel(roleKey);
  let verified = null; // the chain whose wiring (avatar, target, modules) was last read and passed
  const planned = new Set(); // the exact modifier calldata plan() built and not yet sent (bounded)

  /** The modifier is wired to this Safe and the member is a module of the modifier; { refused } otherwise. */
  async function wiring(rpc, chain, member) {
    let avatar, target, onSafe, onModifier;
    try {
      [avatar, target, onSafe, onModifier] = await Promise.all([rolesAvatar(rpc, chain, modifier), rolesTarget(rpc, chain, modifier), isModuleEnabled(rpc, chain, safe, modifier), rolesMemberEnabled(rpc, chain, modifier, member)]);
    } catch (e) { return { refused: `could not read the Zodiac Roles modifier ${modifier} on ${chain} (${String(e?.message ?? e).slice(0, 120)}): nothing was signed` }; }
    if (lc(avatar) !== lc(safe)) return { refused: `the Roles modifier ${modifier} has avatar ${avatar}, not the configured Safe ${safe}: nothing was signed` };
    if (lc(target) !== lc(safe)) return { refused: `the Roles modifier ${modifier} has target ${target}, not the configured Safe ${safe} (Leeway drives the Safe directly, never another module): nothing was signed` };
    if (onSafe !== true) return { refused: `the Roles modifier ${modifier} is not enabled as a module on Safe ${safe}: the Safe owners enable it and assign the role to the agent key first` };
    if (onModifier !== true) return { refused: `the agent key ${member} is not a member (module) of the Roles modifier ${modifier}: the Safe owners assign it a role first (assignRoles)` };
    verified = chain;
    return null;
  }

  const s = {
    name: 'safe-roles',
    capabilities: { sendTransaction: true, signTransaction: false, signTypedData: false, batch: 'sequential', swaps: false, x402: false, mpp: false, transfersOnly: false, proposes: false },
    chains: [cfg.chain],
    describe: () => ({ signer: 'safe-roles', preview: true, safe, chain: cfg.chain, roles_modifier: modifier, role: label, member_key: key.name }),
    getAddress: async () => safe,
    sender: (chain) => key.getAddress(chain),
    /** Addresses send_transaction never calls with data: the Safe, the modifier, the member key. */
    async accountTargets(chain) {
      const member = await key.getAddress(chain).catch(() => null);
      return [[safe, 'the Safe the agent spends from', true], [modifier, 'the Zodiac Roles modifier of the Safe', false], ...(member ? [[member, 'the role member key', true]] : [])];
    },
    /**
     * The modifier call for a spend request, or { refused }. Any call the role allows: a native transfer, an ERC-20
     * transfer, or another contract call (the strict contract rule and the policy then judge the inner call as the Safe
     * makes it; swaps and x402 stay unavailable). Operation is always Call; shouldRevert is always true.
     */
    async plan(ctx, chain, { to, data = '0x', valueWei = 0n }) {
      if (chain !== cfg.chain) return { refused: `the safe-roles signer spends from Safe ${safe} on ${cfg.chain} only` };
      const d0 = lc(data || '0x');
      const inner = { to: getAddress(to), data: d0, value: BigInt(valueWei) };
      if ([lc(safe), lc(modifier)].includes(lc(inner.to))) return { refused: 'the call targets the Safe or its Roles modifier: account and role administration is never signed by the agent' };
      if (inner.value < 0n) return { refused: 'negative value' };
      if (d0 === '0x' && inner.value === 0n) return { refused: 'a call with no calldata and no value moves nothing: refused' };
      const rpc = ctx?.rpc ?? d.rpc;
      const member = getAddress(await key.getAddress(chain));
      if (lc(inner.to) === lc(member) && d0 !== '0x') return { refused: 'the call targets the role member key with calldata: refused' };
      const w = await wiring(rpc, chain, member);
      if (w) return w;
      const outer = execWithRoleData({ to: inner.to, value: inner.value, data: d0, roleKey });
      planned.add(lc(outer));
      if (planned.size > 64) planned.delete(planned.values().next().value);
      // dry run of the exact call from the member: a Roles refusal is decoded and nothing is signed
      const dry = await rolesDryRun(rpc, chain, { from: member, to: modifier, data: outer });
      if (!dry.ok) return { refused: `the Zodiac Roles modifier refuses this call for role ${label}: ${dry.reason}. Nothing was signed; the Safe owners scope the role` };
      // transfer-shaped inner calls are judged like direct transfers (token, recipient, amount); other calls as the Safe's contract call
      let shape = {};
      if (d0 === '0x' && inner.value > 0n) shape = { token: ZERO, recipient: inner.to, amount: inner.value };
      else { const m = TRANSFER.exec(d0); if (m && inner.value === 0n) shape = { token: inner.to, recipient: getAddress('0x' + m[1]), amount: BigInt('0x' + m[2]) }; }
      const what = d0 === '0x' ? 'native transfer' : shape.token ? 'transfer' : `call ${d0.slice(0, 10)}`;
      return {
        from: member, to: modifier, data: outer, valueWei: 0n,
        safe, module: modifier, modifier, member, roleKey, role: label, inner: { to: inner.to, data: d0, value: inner.value.toString() }, ...shape,
        summary: `${what} → ${shape.recipient ?? inner.to} on ${chain}, from Safe ${safe} through the Zodiac Roles modifier (role ${label})`,
        result: { sender: member, safe, roles_modifier: modifier, role: label },
        ledger: { signer: 'safe-roles', modifier: lc(modifier), role: roleKey },
      };
    },
    async sendTransaction(chain, call) {
      // only the exact modifier calls plan() built (byte for byte): this modifier, this role, a Call, shouldRevert, no value, no self-target
      const x = decodeExecWithRole(call?.data);
      const member = await key.getAddress(chain);
      if (!x || lc(call.to) !== lc(modifier) || lc(x.roleKey) !== roleKey || x.operation !== 0 || x.shouldRevert !== true || BigInt(call.valueWei ?? 0n) !== 0n
        || [lc(safe), lc(modifier)].includes(lc(x.to)) || (lc(x.to) === lc(member) && lc(x.data) !== '0x') || verified !== chain || !planned.has(lc(call.data))) {
        throw signerError('the safe-roles signer only sends the Roles modifier calls it planned for the configured Safe, modifier and role', 'not_sent');
      }
      planned.delete(lc(call.data));
      const sent = await key.sendTransaction(chain, call);
      return { ...sent, account: 'safe-roles', safe, roles_modifier: modifier, role: label };
    },
    sendCalls: (chain, calls) => sendSequentially(s, chain, calls),
    async signTransaction() { throw signerError('the safe-roles signer does not hand out signed transactions', 'not_sent'); },
    async signTypedData() { throw signerError('the safe-roles signer cannot sign typed data: a Safe signs only through its owners', 'not_sent'); },
  };
  return s;
}
export { CHAINS };
