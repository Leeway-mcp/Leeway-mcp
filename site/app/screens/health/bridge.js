// The Owner Console's last state, for the health card. The console screen (feat/miniapp-console) opens and checks every
// state envelope with the phone's own keys; after it accepts one it hands the state body here:
//
//   import('../health/bridge.js').then((b) => b.publishConsoleState(m.body)).catch(() => {});
//
// Only the health facts are kept (stop, ledger, owner trust, today's limits, when and from which machine), never a
// pending request, an agent's text, a key or a mailbox. They stay in this tab's sessionStorage, under this screen's
// namespace (lw:health:), and in memory; nothing is sent anywhere.
export const KEY = 'lw:health:console';
export const EVENT = 'lw:health-console';
const MAX_AGE_MS = 24 * 60 * 60_000;
let memory = null;

const store = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
const fin = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const text = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, n) : null);

/** The health facts of a console state body (protocol 4.1), or null when it is not one. */
export function summarize(state, now = Date.now()) {
  if (!state || typeof state !== 'object' || state.kind !== 'state') return null;
  const at = fin(state.generated_at);
  if (at == null) return null;
  const s = state.stop && typeof state.stop === 'object' ? { since: text(state.stop.since, 40), until: text(state.stop.until, 40), by: text(state.stop.by, 30) } : null;
  const l = state.ledger && typeof state.ledger === 'object' ? { ok: state.ledger.ok === true, entries: Number.isSafeInteger(state.ledger.entries) ? state.ledger.entries : null } : null;
  const t = state.trust && typeof state.trust === 'object' ? { label: text(state.trust.label, 40), probation: state.trust.probation === true } : null;
  const d = state.today && typeof state.today === 'object' ? { daily_limit_usd: fin(state.today.daily_limit_usd), per_tx_limit_usd: fin(state.today.per_tx_limit_usd), spent_usd: fin(state.today.spent_usd) } : null;
  return { at, seen: now, machine: text(state.machine?.label, 60), stop: s, ledger: l, trust: t, today: d };
}

/** Called by the console screen with each state it accepted. */
export function publishConsoleState(state, { now = Date.now() } = {}) {
  const sum = summarize(state, now);
  if (!sum) return false;
  memory = sum;
  try { store()?.setItem(KEY, JSON.stringify(sum)); } catch { /* full or blocked: memory only */ }
  try { globalThis.document?.dispatchEvent(new CustomEvent(EVENT, { detail: sum })); } catch { /* no DOM (tests) */ }
  return true;
}

/** The last console health facts, or null (none, unreadable, or older than a day). */
export function readConsoleState({ now = Date.now() } = {}) {
  let sum = memory;
  if (!sum) { try { sum = JSON.parse(store()?.getItem(KEY) ?? 'null'); } catch { sum = null; } }
  if (!sum || !Number.isFinite(sum.at) || now - sum.at > MAX_AGE_MS) return null;
  return sum;
}
export function clearConsoleState() { memory = null; try { store()?.removeItem(KEY); } catch { /* nothing */ } }
