// Hourly alert caps for Wallet Watch. Fixed one-hour windows per member, started by the member's first alert:
//   - per watched wallet: at most perWatchHour alerts (approvals, poisoning, blocklist)
//   - per member:        at most perMemberHour alerts over all their wallets
//   - money leaving (large_outflow, native_outflow) has its own budget, fundsPerMemberHour, so a flood of spam
//     (fake-token approvals, dust) can never use up the alerts that matter most
// What goes over a cap is not sent one by one: when the window ends, the member gets one "+N more alerts" summary.
// In memory: a restart resets the windows (soft limits, like the other Leeway bots).

export const FUNDS_KINDS = new Set(['large_outflow', 'native_outflow']);

export function createCaps({ perWatchHour = 10, perMemberHour = 30, fundsPerMemberHour = 10, windowMs = 3600_000, now = Date.now } = {}) {
  const members = new Map(); // memberId -> window
  const ended = []; // summaries of windows that ended while a new alert arrived
  const summaryOf = (id, w) => ({ memberId: id, chatId: w.chatId, total: w.suppressed, byKind: { ...w.byKind }, wallets: [...w.wallets.values()].sort((a, b) => b.count - a.count) });

  const fresh = (t, chatId) => ({ start: t, chatId, sent: 0, funds: 0, byWatch: new Map(), suppressed: 0, byKind: {}, wallets: new Map() });

  return {
    /** 'send' or 'suppress' for one alert (alert.watch carries memberId, watchId, chatId, address, chain). */
    admit(alert, chatId) {
      const t = now();
      const id = String(alert.watch.memberId);
      let w = members.get(id);
      if (!w || t - w.start >= windowMs) {
        if (w && w.suppressed) ended.push(summaryOf(id, w));
        w = fresh(t, chatId);
        members.set(id, w);
      }
      w.chatId = chatId ?? w.chatId;
      const funds = FUNDS_KINDS.has(alert.kind);
      const watchCount = w.byWatch.get(alert.watch.watchId) || 0;
      const ok = funds ? w.funds < fundsPerMemberHour : watchCount < perWatchHour && w.sent < perMemberHour;
      if (ok) {
        if (funds) w.funds++; else { w.sent++; w.byWatch.set(alert.watch.watchId, watchCount + 1); }
        return 'send';
      }
      w.suppressed++;
      w.byKind[alert.kind] = (w.byKind[alert.kind] || 0) + 1;
      const wk = `${alert.watch.chain}:${alert.watch.address}`;
      const prev = w.wallets.get(wk);
      w.wallets.set(wk, { chain: alert.watch.chain, address: alert.watch.address, count: (prev?.count || 0) + 1 });
      return 'suppress';
    },
    /**
     * Summaries whose window has ended (or every pending one with force). Each is returned once and its window
     * closed. @returns {Array<{memberId, chatId, total, byKind, wallets}>}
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
}
