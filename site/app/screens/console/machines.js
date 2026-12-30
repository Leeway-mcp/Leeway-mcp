// Owner Console: the machines this phone is a console of (hands-on review v3 N1, N2). Pure helpers, no DOM, so the
// node tests (test/console.test.mjs) check them directly: which pairing the console shows, the order of the inbox, how
// many requests wait, the name a machine goes by, and the count Home's console card shows.

/** How long the phone waits for Leeway's nonce after its commitment (N3): a terminal that runs `console pair` answers in seconds. */
export const PAIR_NONCE_MS = 120_000;
/** How long it waits for Leeway's answer to its pair-confirm (the terminal asks the owner passphrase); a pairing lasts 10 minutes. */
export const PAIR_CONFIRM_MS = 10 * 60_000;
/** A machine this phone is a console of but does not show is asked every WATCH_MS; every WATCH_STOP_MS while its STOP has no answer. */
export const WATCH_MS = 20_000, WATCH_STOP_MS = 3_000;

/**
 * The pairing the console shows: this session's choice, else the one the owner chose last (`activeAt`, kept with the
 * pairing in IndexedDB, so it survives Telegram closing the app), else the one paired last. Never IndexedDB key order.
 */
export function pickActive(recs, sessionChoice = null) {
  const xs = Array.isArray(recs) ? recs.filter(Boolean) : [];
  if (!xs.length) return null;
  const chosen = sessionChoice ? xs.find((r) => r.machineId === sessionChoice) : null;
  if (chosen) return chosen;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return [...xs].sort((a, b) => (n(b.activeAt) - n(a.activeAt)) || (n(b.pairedAt) - n(a.pairedAt)))[0];
}

/**
 * The inbox order, the same as Leeway's (server approvals.js consolePendingOrder): the largest value first, a request
 * with no known value before every priced one (it can be anything), then the oldest first (it expires first).
 */
export function pendingOrder(a, b) {
  const v = (x) => { const n = x?.value_usd; return n == null || !Number.isFinite(Number(n)) ? Infinity : Number(n); };
  const t = (x) => { const n = Date.parse(x?.created_at); return Number.isFinite(n) ? n : 0; };
  const va = v(a), vb = v(b);
  if (va !== vb) return va === Infinity ? -1 : vb === Infinity ? 1 : vb - va;
  return t(a) - t(b);
}
export const sortPending = (list) => (Array.isArray(list) ? [...list].sort(pendingOrder) : []);

/** How many requests wait on that machine: `pending_total` (Leeway counts every one, N2), else the list a state carries. */
export function pendingCount(state) {
  const listed = Array.isArray(state?.pending) ? state.pending.length : 0;
  const total = Number(state?.pending_total);
  return Number.isSafeInteger(total) && total >= listed ? total : listed;
}

/** The fingerprint as the terminal prints it (8 bytes, 64 bits), or its first `bytes` bytes. */
export const fpShort = (fp, bytes = 8) => String(fp || '').split(':').filter(Boolean).slice(0, bytes).join(':');

/**
 * The name a machine goes by on this phone: the label in its signed state, else the one stored with the pairing (filled
 * from an earlier state, N4), else "Your Leeway" (or, with several machines, "Leeway" and the start of its key).
 */
export function machineName(rec, state = null, { many = false } = {}) {
  const l = typeof state?.machine?.label === 'string' && state.machine.label.trim() ? state.machine.label : typeof rec?.machineLabel === 'string' && rec.machineLabel.trim() ? rec.machineLabel : '';
  if (l) return l.slice(0, 64);
  const fp = fpShort(rec?.machineFp, 2);
  return many && fp ? `Leeway ${fp}` : 'Your Leeway';
}

/**
 * What Home's console card reads ('lw:console:summary', sessionStorage): every machine's count summed, and which
 * machines they wait on (names and counts only: no request, amount or payee). entries = [{name, pending}].
 */
export function summaryOf(entries, at = Date.now()) {
  const xs = (Array.isArray(entries) ? entries : []).filter((x) => x && Number.isSafeInteger(x.pending) && x.pending >= 0);
  const sum = xs.reduce((n, x) => n + x.pending, 0);
  return { pending: Math.min(999, sum), at, machines: xs.filter((x) => x.pending > 0).sort((a, b) => b.pending - a.pending).slice(0, 5).map((x) => ({ name: String(x.name || 'Your Leeway').slice(0, 40), pending: Math.min(999, x.pending) })) };
}
