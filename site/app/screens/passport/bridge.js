// The Owner Console screen hands each live state here (screens/console/index.js, one line): the machine id of the
// pairing and the policy hash that machine reports now, kept in this tab's sessionStorage for the passport's stale
// check. Only the hash and the id: no request, amount or payee. A no-op when the state carries no hash yet.
/** sessionStorage key (model.js reads it). */
export const CONSOLE_KEY = 'lw:passport:console';

/**
 * @param {object} body       the verified console state (ownerconsole stateBody): body.passport.policy_hash when the
 *                            machine's Leeway reports one (passport.js consolePassportState)
 * @param {string} machineId  the paired machine's id (the pairing record)
 */
export function publishConsoleState(body, machineId, { storage = globalThis.sessionStorage, now = Date.now() } = {}) {
  if (typeof machineId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(machineId)) return false;
  const h = body?.passport?.policy_hash;
  const rec = { v: 1, machine_id: machineId, policy_hash: typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) ? h : null, at: now };
  try { storage?.setItem(CONSOLE_KEY, JSON.stringify(rec)); return true; } catch { return false; }
}
