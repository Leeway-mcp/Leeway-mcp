// Hourly alert caps for Wallet Watch. Fixed one-hour windows per member, started by the member's first alert:
//   - per watched wallet: at most perWatchHour alerts (approvals, poisoning, blocklist, flagged counterparties)
//   - per member:        at most perMemberHour alerts over all their wallets
//   - money leaving (large_outflow, native_outflow) has its own budget, fundsPerMemberHour, so a flood of spam
//     (fake-token approvals, dust) can never use up the alerts that matter most
//   - approvals of curated tokens and Permit2 are never suppressed: over a cap they go out in a one-line form
//     ('brief'), because nobody but the wallet's owner can create them, so spam cannot use this to flood a chat
// What goes over a cap is not sent one by one: when the window ends, the member gets one "+N more alerts" summary
// that names the suppressed approvals and their spenders. At most storeSuppressedPerWatchHour suppressed alerts per
// watch are written to the store (the rest are counted only), and a watch with more than busyPerWatchHour candidate
// alerts in its window is reported as busy (the engine pauses it).
// Across members (per poll): at most perTxPerPoll alerts from one transaction and perTokenPerPoll from one token
// contract, so one spam transaction aimed at many free watches cannot fill the poll; curated approvals and money
// leaving are exempt.
// In memory: a restart resets the windows (soft limits, like the other Leeway bots).

export const FUNDS_KINDS = new Set(['large_outflow', 'native_outflow']);
/** An approval nobody but the owner can create (curated token, or Permit2): never suppressed by a cap. */
export const isProtectedApproval = (a) => a.kind === 'approval' && (a.curated || a.approvalType === 'permit2' || a.approvalType === 'permit2_permit' || a.permit2Spender === true);

export function createCaps({
  perWatchHour = 10, perMemberHour = 30, fundsPerMemberHour = 10, windowMs = 3600_000, now = Date.now,
  storeSuppressedPerWatchHour = 50, busyPerWatchHour = 500, perTxPerPoll = 25, perTokenPerPoll = 50, maxNamedApprovals = 5,
} = {}) {
  const members = new Map(); // memberId -> window
  const ended = []; // summaries of windows that ended while a new alert arrived
  let poll = { tx: new Map(), token: new Map() };
  const summaryOf = (id, w) => ({ memberId: id, chatId: w.chatId, total: w.suppressed, byKind: { ...w.byKind }, wallets: [...w.wallets.values()].sort((a, b) => b.count - a.count), approvals: [...w.approvals] });
  const fresh = (t, chatId) => ({ start: t, chatId, sent: 0, funds: 0, byWatch: new Map(), suppressed: 0, byKind: {}, wallets: new Map(), approvals: [], stored: new Map(), seen: new Map() });
  const windowOf = (alert, chatId) => {
    const t = now();
    const id = String(alert.watch.memberId);
    let w = members.get(id);
    if (!w || t - w.start >= windowMs) {
      if (w && w.suppressed) ended.push(summaryOf(id, w));
      w = fresh(t, chatId);
      members.set(id, w);
    }
    if (chatId !== undefined && chatId !== null) w.chatId = chatId;
    return w;
  };
  const decide = (w, alert) => {
    const funds = FUNDS_KINDS.has(alert.kind);
    const watchCount = w.byWatch.get(alert.watch.watchId) || 0;
    const ok = funds ? w.funds < fundsPerMemberHour : watchCount < perWatchHour && w.sent < perMemberHour;
    if (ok) return 'send';
    return isProtectedApproval(alert) ? 'brief' : 'suppress';
  };

  const api = {
    /** Pure: what admit() would answer now ('send' | 'brief' | 'suppress'). */
    peek(alert, chatId) { return decide(windowOf(alert, chatId), alert); },
    /** Counts one alert that goes out (send or brief). */
    take(alert, chatId) {
      const w = windowOf(alert, chatId);
      if (FUNDS_KINDS.has(alert.kind)) w.funds++;
      else { w.sent++; w.byWatch.set(alert.watch.watchId, (w.byWatch.get(alert.watch.watchId) || 0) + 1); }
    },
    /** Counts one alert held back for the summary. */
    suppress(alert, chatId) {
      const w = windowOf(alert, chatId);
      w.suppressed++;
      w.byKind[alert.kind] = (w.byKind[alert.kind] || 0) + 1;
      const wk = `${alert.watch.chain}:${alert.watch.address}`;
      const prev = w.wallets.get(wk);
      w.wallets.set(wk, { chain: alert.watch.chain, address: alert.watch.address, count: (prev?.count || 0) + 1 });
      if (alert.kind === 'approval' && alert.spender && w.approvals.length < maxNamedApprovals) {
        w.approvals.push({ chain: alert.watch.chain, address: alert.watch.address, token: alert.token ?? null, spender: alert.spender, unlimited: !!alert.unlimited, curated: !!alert.curated });
      }
    },
    /** 'send' | 'brief' | 'suppress', counted (peek, then take or suppress). */
    admit(alert, chatId) {
      const d = api.peek(alert, chatId);
      if (d === 'suppress') api.suppress(alert, chatId); else api.take(alert, chatId);
      return d;
    },
    /** May one more suppressed alert of this watch be written to the store in this window? (counts it) */
    mayStoreSuppressed(alert, chatId) {
      const w = windowOf(alert, chatId);
      const n = w.stored.get(alert.watch.watchId) || 0;
      if (n >= storeSuppressedPerWatchHour) return false;
      w.stored.set(alert.watch.watchId, n + 1);
      return true;
    },
    /** Counts a candidate alert of a watch; true exactly once, when the watch crosses busyPerWatchHour. */
    busy(alert, chatId) {
      const w = windowOf(alert, chatId);
      const n = (w.seen.get(alert.watch.watchId) || 0) + 1;
      w.seen.set(alert.watch.watchId, n);
      return n === busyPerWatchHour + 1;
    },
    /** Per poll, across members: true when this alert is over the per-transaction or per-token cap. */
    crossCapped(alert) {
      if (FUNDS_KINDS.has(alert.kind) || isProtectedApproval(alert)) return false;
      const tx = String(alert.txHash); const token = alert.token || alert.contract || null;
      const nt = (poll.tx.get(tx) || 0) + 1; poll.tx.set(tx, nt);
      let over = nt > perTxPerPoll;
      if (token) { const nk = (poll.token.get(token) || 0) + 1; poll.token.set(token, nk); over = over || nk > perTokenPerPoll; }
      return over;
    },
    newPoll() { poll = { tx: new Map(), token: new Map() }; },
    /** /delete: drop the member's window without a summary (nothing more goes to that chat). */
    forgetMember(memberId) {
      const id = String(memberId);
      members.delete(id);
      for (let i = ended.length - 1; i >= 0; i--) if (ended[i].memberId === id) ended.splice(i, 1);
    },
    /**
     * Summaries whose window has ended (or every pending one with force). Each is returned once and its window
     * closed. @returns {Array<{memberId, chatId, total, byKind, wallets, approvals}>}
     */
    takeDue({ force = false } = {}) {
      const t = now();
      const out = ended.splice(0);
      for (const [id, w] of members) {
        if (!(force || t - w.start >= windowMs)) continue;
        if (w.suppressed) out.push(summaryOf(id, w));
        members.delete(id);
      }
      return out;
    },
    /** Test / status hook. */
    pending() { let n = 0; for (const w of members.values()) n += w.suppressed; return n; },
  };
  return api;
}
