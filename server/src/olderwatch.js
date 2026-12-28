// Live older-version detection (1.13). Every start and doctor name the decision entries an older Leeway version wrote on
// this state folder (entries without the ledger marker, `"lw":1`, after its era: policy.js noteMark, ownerstate.js
// unmarkedRunsOf). A running server notices them too, while it runs:
//   - on its own reads and appends: the ledger cache compares the tail it knows with the file on every read (policy.js
//     sync), so an unmarked decision entry another process appended is counted the next time this server reads or
//     writes the ledger, and onLedgerMarkChange calls check() once after that call;
//   - on a timer at most once a minute (unref()ed), for a server nobody calls: ledgerMarkState reads the tail and the era
//     recorded outside the ledger (ledger.head.json, ledger.era.json and the copies outside the state folder), so a lower
//     era another process recorded counts as well. That is a stat and a few small files, nothing more, when nothing changed.
// When the ranges that warn at start (the switch on, not acknowledged) hold one that was not there when this server
// started or last looked: the same older-version warning is logged, sent to the owner's channels once per incident, and
// recorded in the ledger (older_seen_live) so doctor marks it. An incident ends when none of the ranges it alerted or
// logged waits any more (the owner acknowledged, reset or confirmed them as unmarkedRunsOf says; seen at the next change,
// which then alerts as a new incident) or 24 hours after its alert. New ranges within it are logged and recorded; when
// they add spends, they are sent again at most once an hour (a $0 decision cannot use up the alert), and spends still
// waiting for that hour when the 24 hours end are sent as the next incident. The gap, the 24 hours
// and the hour run on the monotonic clock (performance.now()), so a step of the wall clock changes none of them; it may
// not advance while the machine sleeps, which only makes them longer. Nothing here changes a limit or a decision: the
// server keeps enforcing everything.
// Not a false positive: this server's own entries and those of every other process of 1.12 or later carry the marker
// and are never counted; a rotation, a `ledger join` or a full re-read counts the same ranges again, and only a range
// with an entry this server did not know before is new. 1.11 writes no marker: it counts as an older version
// (documented since 1.12).
// The alert is never muted by anything on disk (a file the agent can write must not mute it): each server process
// sends its own alerts, as above, so two servers on one state folder (stdio and HTTP) each send them.
import { onLedgerMarkChange, ledgerMarkState, recordOlderSeenLive } from './policy.js';
import { evaluateOwnerState, olderLiveWarning } from './ownerstate.js';

export const OLDER_CHECK_EVERY_MS = 60_000;
const MIN_GAP_MS = 2_000; // a burst of older decisions is looked at once per gap, not once per entry
const INCIDENT_MS = 24 * 3_600_000;
const RESEND_MS = 3_600_000; // within an incident, new spends are sent again at most once an hour

const sigOf = (mk) => `${mk?.since ?? ''}|${mk?.first ?? ''}|${(mk?.runs ?? []).map((r) => `${r.from}-${r.to}-${r.n}`).join(',')}`;
// the older-version view as doctor and the next start compute it (ownerstate.js olderAckView), or null
const defaultView = () => evaluateOwnerState().olderRecord ?? null;

/**
 * Starts watching. `baseline`: the start's olderAckView (ownerEval.olderRecord), whose ranges the start already said.
 * `log(line)`, `notify(text, fresh)` (a promise; the owner's channels). Returns {check, stop, state}. Options for tests:
 * `every` (ms, at most OLDER_CHECK_EVERY_MS is used by servers), `gap`, `resend` (at most RESEND_MS), `mono` (the
 * monotonic clock), `view`. Servers pass none of them: no setting an agent can write changes them.
 * The gap, the incident window and the re-send hour run on the monotonic clock (performance.now()), so a step of the wall
 * clock neither stops the checks nor ends, stretches or shortens them; the wall clock only dates the older_seen_live entry.
 */
export function startOlderWatch({ log = () => {}, notify = null, baseline = null, every = OLDER_CHECK_EVERY_MS, gap: gap0 = MIN_GAP_MS, resend: resend0 = RESEND_MS, mono = () => performance.now(), view = defaultView } = {}) {
  const gap = Number.isFinite(gap0) && gap0 > 0 ? Math.min(gap0, OLDER_CHECK_EVERY_MS) : 0;
  const resend = Number.isFinite(resend0) && resend0 >= 0 ? Math.min(resend0, RESEND_MS) : RESEND_MS;
  // what this server knows of each range: its first entry -> its last one (a range that grew since has new entries)
  const known = new Map();
  const learn = (rs) => { for (const r of rs) if (!(known.get(r.from) >= r.to)) known.set(r.from, r.to); };
  learn([...(baseline?.allRuns ?? []), ...(baseline?.runs ?? [])]);
  // no signature yet: the first look (right below) computes one view, so a decision that landed between the start's view
  // (baseline) and this watch is seen at once
  let lastSig = null;
  const st = { incident: null, alerts: 0, seen: 0, checks: 0, views: 0, lastCheck: -Infinity, timer: null, stopped: false };
  let queued = null;
  const send = (text, rs) => { st.alerts++; if (notify) { try { Promise.resolve(notify(text, rs)).catch(() => {}); } catch { /* a channel's own problem */ } } };
  // spends in range `r` the owner was not sent yet in this incident
  const newSpends = (inc, r) => (r.spends ?? 0) > (inc.sent.get(r.from) ?? 0);
  // within an incident: ranges with new entries since the last send hold new spends, and the hour since it passed
  const resendDue = (t) => { const inc = st.incident; return Boolean(inc && inc.held.size && t - inc.sentAt >= resend && [...inc.held.values()].some((r) => newSpends(inc, r))); };
  function check() {
    if (st.stopped) return null;
    const t = mono();
    if (t - st.lastCheck < gap) {
      // looked at moments ago: once more at the end of the gap (a burst of entries is one look); never longer than the gap
      if (!queued) { queued = setTimeout(() => { queued = null; check(); }, Math.min(gap, Math.max(0, gap - (t - st.lastCheck)))); queued.unref?.(); }
      return null;
    }
    st.lastCheck = t; st.checks++;
    let mk;
    try { mk = ledgerMarkState(); } catch { return null; }
    const sig = sigOf(mk);
    if (sig === lastSig && !resendDue(t)) return null;
    let v = null;
    try { v = view(); st.views++; } catch { return null; } // looked at again on the next change or tick
    lastSig = sig;
    const runs = v?.runs ?? [];
    // the incident ends when none of the ranges it alerted or logged still waits (the owner acknowledged, reset or
    // confirmed them): an acknowledgement changes no range, so this is first seen at the next change, and that change is
    // a new incident
    // spends held for a re-send that were not sent when the incident ends (its 24 hours passed first) open the next one
    let carry = [];
    if (st.incident && (t - st.incident.at >= INCIDENT_MS || !runs.some((r) => st.incident.froms.has(r.from)))) {
      const inc = st.incident;
      carry = runs.filter((r) => inc.held.has(r.from) && newSpends(inc, r));
      st.incident = null;
    }
    if (!runs.length) return null;
    const fresh = runs.filter((r) => !(known.get(r.from) >= r.to));
    learn([...(v.allRuns ?? []), ...runs]);
    if (fresh.length) {
      st.seen += fresh.length;
      log(`WARNING: ${olderLiveWarning(v, fresh)}`);
      try { recordOlderSeenLive(fresh, Date.now()); } catch { /* doctor names the ranges anyway */ }
    }
    if (!st.incident) {
      const first = [...fresh, ...carry.filter((r) => !fresh.some((f) => f.from === r.from))];
      if (!first.length) return null;
      st.incident = { at: t, sentAt: t, more: 0, froms: new Set(first.map((r) => r.from)), sent: new Map(first.map((r) => [r.from, r.spends ?? 0])), held: new Map() };
      send(olderLiveWarning(v, first), first);
      return { fresh, sent: true };
    }
    // within the incident: logged and recorded; held for a re-send once an hour passed since the last one, if they spend
    const inc = st.incident;
    for (const r of fresh) inc.froms.add(r.from);
    inc.more += fresh.length;
    for (const r of fresh) inc.held.set(r.from, r);
    for (const from of [...inc.held.keys()]) { const now = runs.find((r) => r.from === from); if (now) inc.held.set(from, now); else inc.held.delete(from); }
    if (resendDue(t)) {
      const again = [...inc.held.values()];
      const text = olderLiveWarning(v, again, { again: true });
      log(`WARNING: ${text}`);
      inc.sentAt = t;
      for (const r of again) inc.sent.set(r.from, r.spends ?? 0);
      inc.held.clear();
      send(text, again);
      return { fresh, sent: true, again: true };
    }
    return fresh.length ? { fresh, sent: false } : null;
  }
  const off = onLedgerMarkChange(() => { check(); });
  st.timer = setInterval(() => { check(); }, Math.max(10, Math.min(every, OLDER_CHECK_EVERY_MS)));
  st.timer.unref?.();
  // the first look does not start a gap: an older decision right after the start is looked at at once, not held back
  check();
  st.lastCheck = -Infinity;
  return {
    check,
    state: st,
    stop() { st.stopped = true; off(); clearInterval(st.timer); if (queued) clearTimeout(queued); },
  };
}
