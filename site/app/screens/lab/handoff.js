// A ledger handed to the Policy Lab by another screen (Insights' "Test a policy on this history"): kept in memory for
// the one navigation, taken once, never stored. Small on purpose: Insights imports it without the engine.
let slot = null;
/** Insights: the ledger text it read (the sample comes with { sample: true } and its own text), then ctx.nav('#/lab'). */
export function offerLedger({ text = null, label = '', sample = false } = {}) {
  slot = sample ? { sample: true, text: typeof text === 'string' && text ? text : null, at: Date.now() } : typeof text === 'string' && text ? { text, label: String(label).slice(0, 60), at: Date.now() } : null;
  return Boolean(slot);
}
/** The Lab, on mount: what was offered in the last minute, once. */
export function takeHandoff(now = Date.now()) {
  const s = slot; slot = null;
  return s && now - s.at < 60_000 ? s : null;
}
