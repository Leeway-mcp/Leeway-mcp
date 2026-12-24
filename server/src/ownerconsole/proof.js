// Owner Console (PREVIEW) approval proofs: what approvals.js checks when a console approval is decided and again when it
// is used. A console proof is { via: 'console', v: 1, dev, sig, c, n, iat, exp, pin }: the enrolled device's ECDSA
// signature over the decision payload (wire.js decisionPayloadOf) for this approval id, the parameters hash being executed
// and the stored use-by time. It counts only for an approve, only with the preview on and an owner key, only from a device
// that can act now (store.js activeDevice: owner-signed record, ledger enrollment, no revocation), only within the console
// approve mode and cap in force, with a PIN tag that verifies, and (at use) only when the ledger's first approval_decided
// of this id records the same device and nonce. owner.js verifyProof never accepts it, so it can never stand for a grant,
// a session, a resume or anything else an owner signature covers.
import { consolePreview, activeDevice, approveSetting } from './store.js';
import { decisionPayloadOf, verifyWith, pinOk, unb64u, ID_RE, COMMAND_MAX_MS } from './wire.js';
import { ownerKeyConfigured } from '../owner.js';
import { teamRequested } from '../team.js';
import { ledgerFirstDecision, ledgerApprovalRequest } from '../policy.js';

/**
 * Why the console approve rule in force for device `entry` refuses an approval of `usd` (`unpriced`: no value known), or
 * null. The rule is the stricter of the environment and the one the owner signed into the device's enrollment (store.js
 * approveSetting; red team RT-C1): editing the environment can tighten it, never loosen it. No entry: deny-only.
 */
export function approveRuleProblem({ usd, unpriced, entry = null }) {
  const s = approveSetting(entry ?? null);
  const capBy = (max) => (s.env.maxUsd === max ? 'LEEWAY_CONSOLE_APPROVE_MAX_USD' : 'the cap this device was paired with');
  if (s.mode !== 'full') {
    return s.env.mode !== 'full'
      ? `console approvals are deny-only on this machine (LEEWAY_CONSOLE_APPROVE${s.errors.length ? ', unreadable setting' : '=deny-only'})`
      : 'this device was paired deny-only: it can view, deny and stop (to let a phone approve, pair it again with `leeway-mcp console pair --approve full`, owner passphrase)';
  }
  if (s.maxUsd != null) {
    if (unpriced || !(Number.isFinite(Number(usd)))) return `its value is unknown, and console approvals are capped at $${s.maxUsd} (${capBy(s.maxUsd)})`;
    if (Number(usd) > s.maxUsd) return `$${Number(usd)} is above the console approval cap of $${s.maxUsd} (${capBy(s.maxUsd)}): approve it from your terminal`;
  }
  return null;
}

/**
 * True when `proof` is a console approval of `payload` (approvals.js decisionPayload: { t: 'leeway-approval', id,
 * paramsHash, decision: 'approve', useBy }) that counts now. `atUse`: the approval is being used or shown after its
 * decision was recorded (checks the ledger's record of that decision too).
 */
export function verifyConsoleProof(payload, proof, { atUse = false } = {}) {
  try {
    // any team setting (like decision links, team.js linkCanApprove): a console approval carries no approver identity
    if (!consolePreview() || !ownerKeyConfigured() || teamRequested()) return false;
    if (!proof || proof.via !== 'console' || proof.v !== 1 || payload?.t !== 'leeway-approval' || payload?.decision !== 'approve') return false;
    if (!ID_RE.test(String(proof.dev)) || !ID_RE.test(String(proof.n)) || typeof proof.c !== 'string' || typeof proof.sig !== 'string') return false;
    if (!Number.isSafeInteger(proof.iat) || !Number.isSafeInteger(proof.exp) || !(proof.exp > proof.iat) || proof.exp - proof.iat > COMMAND_MAX_MS) return false;
    const d = activeDevice(proof.dev);
    if (!d.entry) return false;
    const signed = decisionPayloadOf({ machine: d.machine.id, dev: proof.dev, approval: String(payload.id), decision: 'approve', paramsHash: String(payload.paramsHash), c: proof.c, useBy: String(payload.useBy), n: proof.n, iat: proof.iat, exp: proof.exp });
    if (!verifyWith(d.signKey, 'decision', signed, proof.sig)) return false;
    let pinKey;
    try { pinKey = unb64u(d.entry.pinKey, 32, 'pin key'); } catch { return false; }
    if (!pinOk(pinKey, signed, proof.pin)) return false;
    const req = ledgerApprovalRequest(payload.id);
    if (approveRuleProblem({ usd: req?.usd ?? null, unpriced: !req || req.unpriced, entry: d.entry })) return false;
    if (atUse) {
      const rec = ledgerFirstDecision(payload.id);
      if (!rec || rec.decision !== 'approve' || !rec.console || rec.console.dev !== proof.dev || rec.console.n !== proof.n || rec.paramsHash !== payload.paramsHash) return false;
    }
    return true;
  } catch { return false; }
}
