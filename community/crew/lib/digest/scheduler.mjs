// Your Crew week scheduler (crew service, CREW_DIGEST=1). Once a week, at CREW_DIGEST_DAY / CREW_DIGEST_UTC_HOUR (UTC, so
// no daylight saving), every member who turned the digest on gets one message, covering the 7 days before that slot.
//
//   - Week key: the UTC date of the slot ("2026-12-27"). A member is done for a week once its key is their last_week.
//   - Jitter: each member's message leaves at slot + a fixed offset in [0, CREW_DIGEST_JITTER_MIN) minutes, from a hash
//     of the member's opaque id: the same every week and after every restart, spread over the hour.
//   - Rate: one message at a time, at most CREW_DIGEST_RATE a second (default 20, under Telegram's ~30/s overall), at
//     most CREW_DIGEST_MAX_PER_RUN per pass (default 500); the pass runs every minute, so the rest follow.
//   - Late start: a slot is caught up for CATCHUP_MS (24 h) after it; a service that was down longer skips that week.
//   - At most once: a send is marked in flight before the Telegram call; a member left in flight by a crash counts as
//     sent. A failed send (network, 5xx after the notifier's own retries) is tried again on the next passes, up to
//     MAX_ATTEMPTS for that week. 403 (the member blocked the bot): store.setBotBlocked, like Wallet Watch, and done.
//   - State lives in crew.db (digest_subs), so a restart neither repeats nor loses a week.
import { createHash } from 'node:crypto';

export const DAYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']); // getUTCDay() order
export const CATCHUP_MS = 24 * 3600_000;
export const MAX_ATTEMPTS = 3;
const WEEK_MS = 7 * 86_400_000;
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/** CREW_DIGEST* -> { cfg, errors }. Off unless CREW_DIGEST=1. */
export function digestConfigFromEnv(env = process.env) {
  const errors = [];
  const cfg = { enabled: env.CREW_DIGEST === '1', day: 'sun', hour: 17, jitterMin: 60, rate: 20, maxPerRun: 500 };
  const day = String(env.CREW_DIGEST_DAY ?? '').trim().toLowerCase().slice(0, 3);
  if (env.CREW_DIGEST_DAY !== undefined && env.CREW_DIGEST_DAY !== '') { if (DAYS.includes(day)) cfg.day = day; else errors.push(`CREW_DIGEST_DAY="${String(env.CREW_DIGEST_DAY).slice(0, 20)}" is not a day (mon..sun): using sun`); }
  const int = (k, key, min, max) => {
    const v = env[k]; if (v === undefined || v === '') return;
    const n = Number(String(v).trim());
    if (Number.isInteger(n) && n >= min && n <= max) cfg[key] = n; else errors.push(`${k}="${String(v).slice(0, 20)}" must be a whole number from ${min} to ${max}: using ${cfg[key]}`);
  };
  int('CREW_DIGEST_UTC_HOUR', 'hour', 0, 23);
  int('CREW_DIGEST_JITTER_MIN', 'jitterMin', 0, 360);
  int('CREW_DIGEST_RATE', 'rate', 1, 25);
  int('CREW_DIGEST_MAX_PER_RUN', 'maxPerRun', 1, 5000);
  return { cfg, errors };
}

/** The latest slot at or before `t` (ms): the configured weekday and hour, :00 UTC. */
export function lastSlot(t, { day = 'sun', hour = 17 } = {}) {
  const d = new Date(t);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour);
  const back = (d.getUTCDay() - DAYS.indexOf(day) + 7) % 7;
  let s = base - back * 86_400_000;
  if (s > t) s -= WEEK_MS;
  return s;
}
export const nextSlot = (t, o) => lastSlot(t, o) + WEEK_MS;
export const weekKey = (slot) => new Date(slot).toISOString().slice(0, 10);
/** The period a slot's digest covers: the 7 days before it, [slot - 7 d, slot). */
export const periodOf = (slot) => ({ from: slot - WEEK_MS, to: slot });
/** The member's fixed offset after the slot, in ms (same every week and after restarts). */
export function jitterMs(memberId, jitterMin = 60) {
  if (!(jitterMin > 0)) return 0;
  const h = createHash('sha256').update(`leeway-digest-jitter/${String(memberId)}`).digest();
  return (h.readUInt32BE(0) % (jitterMin * 60)) * 1000;
}

/**
 * @param {object} o
 * @param {object} o.subs       createDigestStore()
 * @param {object} o.store      the crew store (getMember, setBotBlocked)
 * @param {Function} o.build    (member, period, slot) -> { html, buttons } for one member
 * @param {Function} o.send     (chatId, html, buttons) -> Promise<{ ok, blocked?, error? }> (watch/notifier.mjs shape)
 * @param {object} o.cfg        digestConfigFromEnv().cfg
 * @param {Function} [o.now], [o.sleep], [o.log]
 */
export function createDigestScheduler(o) {
  const { subs, store, build, send, cfg } = o;
  const now = o.now || Date.now;
  const sleep = o.sleep || sleepReal;
  const log = o.log || (() => {});
  const gapMs = Math.ceil(1000 / Math.max(1, cfg.rate));
  let running = null; let timer = null;
  const stats = { runs: 0, sent: 0, failed: 0, blocked: 0, skipped: 0 };

  /** One pass. -> { week, due, sent, failed, blocked, skipped, capped } (never throws) */
  async function runOnce() {
    if (running) return running;
    running = (async () => {
      const out = { week: null, due: 0, sent: 0, failed: 0, blocked: 0, skipped: 0, capped: false };
      if (!cfg.enabled) return out;
      try {
        const t = now();
        const slot = lastSlot(t, cfg);
        out.week = weekKey(slot);
        if (t - slot > CATCHUP_MS) return out;
        const period = periodOf(slot);
        const due = subs.dueFor(out.week).filter((r) => slot + jitterMs(r.memberId, cfg.jitterMin) <= t);
        out.due = due.length;
        let n = 0; let last = -Infinity;
        for (const r of due) {
          if (n >= cfg.maxPerRun) { out.capped = true; break; }
          if (r.botBlocked) { subs.markDone(r.memberId, out.week); out.skipped++; continue; }
          const member = store.getMember(r.memberId);
          if (!member) continue;
          let msg;
          try { msg = await build(member, period, slot); } catch (e) { log(`digest: could not compose for a member (${String(e?.message).slice(0, 80)})`); subs.markFailed(r.memberId, out.week); out.failed++; continue; }
          const wait = last + gapMs - now();
          if (wait > 0) await sleep(wait);
          subs.markSending(r.memberId, out.week);
          last = now(); n++;
          let res;
          try { res = await send(r.chatId, msg.html, msg.buttons); } catch (e) { res = { ok: false, error: String(e?.message || e) }; }
          if (res?.ok) { subs.markDone(r.memberId, out.week, now()); out.sent++; continue; }
          if (res?.blocked) { try { store.setBotBlocked(r.memberId, true); } catch { /* best effort */ } subs.markDone(r.memberId, out.week); out.blocked++; continue; }
          const tries = subs.markFailed(r.memberId, out.week);
          if (tries >= MAX_ATTEMPTS) subs.markDone(r.memberId, out.week);
          out.failed++;
          log(`digest: a send failed (${String(res?.error || 'error').slice(0, 80)}), try ${tries} of ${MAX_ATTEMPTS}`);
        }
      } catch (e) { log(`digest: pass failed (${String(e?.message).slice(0, 120)})`); }
      stats.runs++; stats.sent += out.sent; stats.failed += out.failed; stats.blocked += out.blocked; stats.skipped += out.skipped;
      if (out.sent || out.failed || out.blocked) log(`digest ${out.week}: ${JSON.stringify(out)}`);
      return out;
    })();
    try { return await running; } finally { running = null; }
  }
  /** Every minute (unref'd). Off: does nothing. */
  function start(everyMs = 60_000) {
    if (!cfg.enabled || timer) return false;
    timer = setInterval(() => { runOnce().catch(() => {}); }, everyMs);
    timer.unref?.();
    setTimeout(() => { runOnce().catch(() => {}); }, 5_000).unref?.();
    return true;
  }
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  return { runOnce, start, stop, stats };
}
