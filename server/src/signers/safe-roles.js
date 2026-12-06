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
import { ZERO, isModuleEnabled, rolesAvatar, rolesTarget, rolesMemberEnabled, execWithRoleData, decodeExecWithRole, rolesDryRun, roleLabel, rolesIdentity, ROLES_MASTERCOPY, ROLES_DEPRECATED } from './safe.js';

const lc = (s) => String(s ?? '').toLowerCase();
const TRANSFER = /^0xa9059cbb0{24}([0-9a-f]{40})([0-9a-f]{64})$/;
const TRANSFER_FROM = /^0x23b872dd0{24}([0-9a-f]{40})0{24}([0-9a-f]{40})([0-9a-f]{64})$/;
/** A planned call is sendable for this long after its dry run passed (the gate, an approval round trip and the send fit). */
export const PLAN_TTL_MS = 10 * 60_000;

export function safeRolesSigner(cfg, key, d) {
  const safe = getAddress(cfg.address);
  const modifier = getAddress(cfg.modifier);
  const roleKey = lc(cfg.roleKey);
  const label = roleLabel(roleKey);
  const now = () => (typeof d.now === 'function' ? d.now() : Date.now());
  // the exact modifier calldata whose dry run passed and that was not sent yet: calldata -> planned at (ms); bounded, expiring
  const planned = new Map();
  let mastercopy = undefined; // the modifier's minimal-proxy target, read once (undefined: not read yet; null: not a proxy)
  const addPlan = (data) => { for (const [k, at] of planned) if (now() - at > PLAN_TTL_MS) planned.delete(k); if (planned.size >= 64) planned.delete(planned.keys().next().value); planned.set(lc(data), now()); };
  const sendable = (data) => { const at = planned.get(lc(data)); return at !== undefined && now() - at <= PLAN_TTL_MS; };

  /**
   * The modifier is what it must be, read from the chain every time: deployed, not a deprecated Roles contract, with this
   * Safe as avatar and target, enabled on the Safe, and the member a module of it; { refused } otherwise. Never cached.
   */
  async function wiring(rpc, chain, member) {
    let avatar, target, onSafe, onModifier, identity;
    try {
      [avatar, target, onSafe, onModifier, identity] = await Promise.all([rolesAvatar(rpc, chain, modifier), rolesTarget(rpc, chain, modifier), isModuleEnabled(rpc, chain, safe, modifier), rolesMemberEnabled(rpc, chain, modifier, member), rolesIdentity(rpc, chain, modifier)]);
    } catch (e) { return { refused: `could not read the Zodiac Roles modifier ${modifier} on ${chain} (${String(e?.message ?? e).slice(0, 120)}): nothing was signed` }; }
    if (!identity.code) return { refused: `no contract is deployed at ${modifier} on ${chain}: LEEWAY_SAFE_ROLES_MODIFIER must be the Roles modifier enabled on the Safe` };
    mastercopy = identity.mastercopy;
    if (mastercopy && ROLES_DEPRECATED[mastercopy]) return { refused: `the Roles modifier ${modifier} is a proxy of ${ROLES_DEPRECATED[mastercopy]} (${mastercopy}): the Safe owners deploy a current Roles modifier first. Nothing was signed` };
    if (lc(avatar) !== lc(safe)) return { refused: `the Roles modifier ${modifier} has avatar ${avatar}, not the configured Safe ${safe}: nothing was signed` };
    if (lc(target) !== lc(safe)) return { refused: `the Roles modifier ${modifier} has target ${target}, not the configured Safe ${safe} (Leeway drives the Safe directly, never another module): nothing was signed` };
    if (onSafe !== true) return { refused: `the Roles modifier ${modifier} is not enabled as a module on Safe ${safe}: the Safe owners enable it and assign the role to the agent key first` };
    if (onModifier !== true) return { refused: `the agent key ${member} is not a member (module) of the Roles modifier ${modifier}: the Safe owners assign it a role first (assignRoles)` };
    return null;
  }

  const s = {
    name: 'safe-roles',
    capabilities: { sendTransaction: true, signTransaction: false, signTypedData: false, batch: 'sequential', swaps: false, x402: false, mpp: false, transfersOnly: false, proposes: false },
    chains: [cfg.chain],
    describe: () => ({ signer: 'safe-roles', preview: true, safe, chain: cfg.chain, roles_modifier: modifier, role: label, member_key: key.name, ...(mastercopy !== undefined && { roles_mastercopy: mastercopy ?? 'not a minimal proxy' }) }),
    getAddress: async () => safe,
    sender: (chain) => key.getAddress(chain),
    /** Warnings for `doctor`: the modifier's identity against the Roles v2 contract the README names (read from the chain). */
    async check(chain, rpc = d.rpc) {
      const warnings = [];
      let id;
      try { id = await rolesIdentity(rpc, chain, modifier); } catch (e) { return { warnings: [`the Roles modifier ${modifier} could not be read (${String(e?.message ?? e).slice(0, 80)})`] }; }
      if (id.code) mastercopy = id.mastercopy;
      if (!id.code) warnings.push(`no contract is deployed at ${modifier} on ${chain}`);
      else if (id.mastercopy && ROLES_DEPRECATED[id.mastercopy]) warnings.push(`${modifier} is a proxy of ${ROLES_DEPRECATED[id.mastercopy]} (${id.mastercopy}): every spend will be refused`);
      else if (id.mastercopy !== ROLES_MASTERCOPY) warnings.push(`${modifier} is ${id.mastercopy ? `a proxy of ${id.mastercopy}` : 'not a minimal proxy'}, not of the Roles v2 contract ${ROLES_MASTERCOPY} the Zodiac README names: check it is the modifier the Roles app deployed for your Safe`);
      return { warnings, mastercopy: id.mastercopy };
    },
    /** Forgets a plan that did not lead to a send (the executor calls it on every other outcome). */
    discard(plan) { if (plan?.data) planned.delete(lc(plan.data)); },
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
      // transfer-shaped inner calls are judged like direct transfers (token, recipient, amount); other calls as the Safe's contract call
      let shape = {};
      if (d0 === '0x' && inner.value > 0n) shape = { token: ZERO, recipient: inner.to, amount: inner.value };
      else if (inner.value === 0n) {
        const m = TRANSFER.exec(d0), mf = TRANSFER_FROM.exec(d0);
        if (m) shape = { token: inner.to, recipient: getAddress('0x' + m[1]), amount: BigInt('0x' + m[2]) };
        else if (mf) shape = { token: inner.to, recipient: getAddress('0x' + mf[2]), amount: BigInt('0x' + mf[3]) };
      }
      // the Safe never pays the agent's own key or the accounts around it: a token transfer to the member key, the Safe or the
      // modifier is refused; a plain native top-up of the member key (gas) is the one exception, and a human decides it
      let needsHuman = null;
      if (shape.recipient && [lc(member), lc(safe), lc(modifier)].includes(lc(shape.recipient))) {
        if (shape.token === ZERO && lc(shape.recipient) === lc(member)) needsHuman = `native transfer from the Safe to the agent's own member key ${member} (a gas top-up): the owner decides`;
        else return { refused: `the transfer pays ${lc(shape.recipient) === lc(member) ? 'the agent\'s own member key' : lc(shape.recipient) === lc(safe) ? 'the Safe itself' : 'the Roles modifier'} (${shape.recipient}): the Safe never pays the agent through a role. Nothing was signed` };
      }
      const w = await wiring(rpc, chain, member);
      if (w) return w;
      const outer = execWithRoleData({ to: inner.to, value: inner.value, data: d0, roleKey });
      // dry run of the exact call from the member: a Roles refusal is decoded and nothing is signed; only a call that passed is planned
      const dry = await rolesDryRun(rpc, chain, { from: member, to: modifier, data: outer });
      if (!dry.ok) return { refused: `the Zodiac Roles modifier refuses this call for role ${label}: ${dry.reason}. Nothing was signed; the Safe owners scope the role` };
      addPlan(outer);
      const what = d0 === '0x' ? 'native transfer' : shape.token ? 'transfer' : `call ${d0.slice(0, 10)}`;
      return {
        from: member, to: modifier, data: outer, valueWei: 0n, ...(needsHuman && { needsHuman }),
        safe, module: modifier, modifier, member, roleKey, role: label, inner: { to: inner.to, data: d0, value: inner.value.toString() }, ...shape,
        summary: `${what} → ${shape.recipient ?? inner.to} on ${chain}, from Safe ${safe} through the Zodiac Roles modifier (role ${label})`,
        result: { sender: member, safe, roles_modifier: modifier, role: label },
        ledger: { signer: 'safe-roles', modifier: lc(modifier), role: roleKey },
      };
    },
    async sendTransaction(chain, call) {
      // only the exact modifier calls plan() built (byte for byte, dry run passed, not expired, not discarded): this modifier,
      // this role, a Call, shouldRevert, no value, no self-target; and the wiring is read again right before signing
      const x = decodeExecWithRole(call?.data);
      const member = getAddress(await key.getAddress(chain));
      if (!x || chain !== cfg.chain || lc(call.to) !== lc(modifier) || lc(x.roleKey) !== roleKey || x.operation !== 0 || x.shouldRevert !== true || BigInt(call.valueWei ?? 0n) !== 0n
        || [lc(safe), lc(modifier)].includes(lc(x.to)) || (lc(x.to) === lc(member) && lc(x.data) !== '0x') || !sendable(call.data)) {
        throw signerError('the safe-roles signer only sends the Roles modifier calls it planned (and whose dry run passed) for the configured Safe, modifier and role, within ten minutes', 'not_sent');
      }
      const w = await wiring(d.rpc, chain, member);
      if (w) { planned.delete(lc(call.data)); throw signerError(`refused right before signing: ${w.refused}`, 'not_sent'); }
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
