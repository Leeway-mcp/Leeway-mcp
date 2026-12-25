// Insights from the paired Leeway: one read of the latest state the Owner Console relay holds, verified and decrypted
// with the Console's own code (screens/console/protocol.js openFromMachine: the machine's signature from the pairing,
// the rollback check against the last state the Console accepted). Read only: this never sends anything to the
// relay, never writes the Console's keystore, and keeps nothing after the screen closes.
import { fromState } from './model.js';

/**
 * The Console's modules, loaded on demand. They exist once the Owner Console screen is part of the app; until then the
 * live source says the Console is not here yet. Tests pass their own.
 */
export async function consoleDeps() {
  try {
    const [ks, pr] = await Promise.all([import('../console/keystore.js'), import('../console/protocol.js')]);
    if (typeof ks.openKeystore !== 'function' || typeof pr.openFromMachine !== 'function') return null;
    return { openKeystore: ks.openKeystore, openFromMachine: pr.openFromMachine };
  } catch { return null; }
}

/**
 * -> { status, ...}:
 *   'no-console'  the Console screen is not in this app        'unpaired'  no phone pairing on this device
 *   'telegram'    the relay needs a Telegram session            'no-state'  the relay has no state yet
 *   'off'         the state carries no insights (older Leeway, or LEEWAY_CONSOLE_INSIGHTS not on)
 *   'refused'     the state failed the checks (message)          'error'     the relay could not be read
 *   'ok'          { insights, state, machine }
 */
export async function readLive({ api, deps, machineId = null }) {
  if (!deps) return { status: 'no-console' };
  let ks;
  try { ks = await deps.openKeystore(); } catch { ks = null; }
  if (!ks) return { status: 'unpaired', reason: 'no-indexeddb' };
  let recs = [];
  try { recs = (await ks.list()).filter((r) => r && r.mbox && r.machine && r.device); } catch { recs = []; }
  if (!recs.length) return { status: 'unpaired' };
  const rec = recs.find((r) => r.machineId === machineId) ?? recs[0];
  const machines = recs.map((r) => ({ id: r.machineId, label: r.machineLabel || 'Your Leeway' }));
  let r;
  try { r = await api(`/console/m/${rec.mbox}/state`); } catch (e) {
    if (e?.code === 'no_telegram' || e?.code === 'auth_failed') return { status: 'telegram', machines };
    if (e?.status === 404) return { status: 'unpaired', reason: 'gone', machines };
    return { status: 'error', message: e?.message || 'the relay did not answer', machines };
  }
  if (!r?.env) return { status: 'no-state', machines };
  let m;
  try { m = await deps.openFromMachine({ machine: rec.machine, device: rec.device }, r.env, { lastStateSeq: Number(rec.lastStateSeq) || 0 }); } catch (e) {
    return { status: 'refused', message: e?.message || 'the state did not pass the checks', machines };
  }
  if (m?.kind !== 'state' || !m.body) return { status: 'refused', message: 'not a state', machines };
  const insights = fromState(m.body);
  if (!insights) return { status: 'off', state: m.body, machines };
  return { status: 'ok', insights, state: m.body, machines, machine: { id: rec.machineId, label: m.body.machine?.label || rec.machineLabel || 'Your Leeway' } };
}
