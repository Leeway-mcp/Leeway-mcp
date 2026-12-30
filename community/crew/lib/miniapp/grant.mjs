// Mini App: redeem an owner claim code ("/claim <code>" in the bot) from the Crew Pass screen.
//
// SEPARATED ON PURPOSE. The owner-granted pass and its claim codes live on the branch feat/crew-pass-grant
// (community/crew/lib/grants.mjs + store.claimPassCode), which is NOT merged into main yet (owner-pending). This module
// never re-implements them: it uses that code when it is present and answers "not available" (501) when it is not.
// Once feat/crew-pass-grant is merged, nothing here changes: the feature switches itself on.
import { CODE_RE } from '../link.mjs';
import { isOpen } from '../config.mjs';

/**
 * @param {object} o
 * @param {object} o.store    lib/store.mjs (with claimPassCode/grantOf once the grant branch is merged)
 * @param {object} o.cfg
 * @param {Function} [o.load] () => Promise<module|null>: the grants module (tests inject one)
 */
export function createClaimCodes({ store, cfg, load = defaultLoad }) {
  let mod; // undefined = not loaded yet, null = not there
  const ensure = async () => { if (mod === undefined) { try { mod = await load(); } catch { mod = null; } } return mod; };
  const storeHasIt = () => typeof store.claimPassCode === 'function';

  /** -> true when the claim code feature is installed (grants module + store support). */
  async function available() { const m = await ensure(); return !!(m && typeof m.passCodeHashOf === 'function' && storeHasIt()); }

  /** The member's running grant, or null (also when the feature is not installed). */
  function grantOf(memberId, t = Date.now()) {
    if (typeof store.grantOf !== 'function' || !memberId) return null;
    const g = store.grantOf(memberId);
    return g && Number(g.until) > t ? { until: Number(g.until), via: g.via === 'code' ? 'code' : 'owner' } : null;
  }

  /**
   * Spend a claim code for the signed-in account (tgUserId from the session; chatId = the private chat, same id).
   * -> { status, body }. Unknown, used, expired and mistyped codes get the same answer, as in the bot.
   */
  async function claim(tgUserId, code) {
    if (!(await available())) return { status: 501, body: { error: 'claim_unavailable', message: 'Claim codes are not available in the app yet. Send /claim <code> to the bot.' } };
    if (typeof code !== 'string' || !CODE_RE.test(code.trim())) return { status: 400, body: { error: 'claim_bad', message: 'That code does not work. Check it and try again.' } };
    if (!isOpen(cfg)) return { status: 503, body: { error: 'not_open', message: 'Crew Pass is not open yet. Your code stays valid.' } };
    const r = store.claimPassCode(mod.passCodeHashOf(code.trim()), tgUserId, tgUserId);
    if (!r || !r.ok) return { status: 400, body: { error: 'claim_bad', message: 'That code does not work. Check it and try again.' } };
    return { status: 200, body: { ok: true, grant: { until: Number(r.grant.until) } } };
  }
  return { available, claim, grantOf };
}

async function defaultLoad() {
  try { return await import('../grants.mjs'); } catch { return null; }
}
