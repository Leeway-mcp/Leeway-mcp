// Leeway Crew Pass states, the hourly re-check and the due sweep.
//
//   none     no linked wallet
//   pending  linked, but the wallets have not held the threshold for the whole window yet (countdown to active)
//   active   the lowest combined balance over the window is at least the threshold: crew perks on
//   grace    the window minimum fell below the threshold: perks stay on until graceEnds = the moment the balance first
//            fell below it + grace. Anchored to that moment (from the chain), not to when a re-check saw it, so a late
//            re-check (an RPC outage) never stretches grace; and store.isCrew() checks graceEnds whenever perks are
//            read, so perks end on time even while re-checks fail.
//   paused   grace ran out (or a wallet the pass needed was removed): perks off, watches beyond the free tier paused
//            (not deleted). Resumes by itself once the window minimum is back at the threshold.
//
// The only way into active, from any state, is windowMin >= threshold, read twice: the first eligible read sets
// eligibleSince, and the pass turns active only on a later eligible read at least cfg.activationConfirmMs (15 min)
// after it (red team AO P2-2: a lagging RPC node can make one read look better than the chain). A read that is not
// eligible, or a reconciliation failure, clears eligibleSince. The due sweep picks the second read up on time.
// The only way into active, from any state, is windowMin >= threshold. A dip stays inside the window for the whole
// window, and grace is shorter than the window (config validation), so a pass that dipped always pauses before it can
// recover, and one bag of tokens can never keep two passes on: the member it moves to waits the full window, the member
// it left pauses before that. Removing a wallet (unlink, or moved to another account after the notice period) pauses
// at once with no grace, otherwise one wallet moved back and forth between two accounts would keep both in grace.
//
// The due sweep (runDue, every minute in server.mjs) evaluates members whose countdown has run out or whose grace has
// ended, and carries out wallet moves whose notice period is over, so nobody waits for the hourly re-check.
import { CHAINS, HOUR, escapeHtml as esc, fmtTokens, isOpen, maskAddr } from './config.mjs';
import { tr } from '../../probot/i18n.mjs';

export const REMOVAL_REASONS = new Set(['unlink', 'moved']);
/** One evaluation per member at a time (the hourly job, the due sweep, /status and the API can overlap), per store. */
const running = new WeakMap();
function serial(store, id, fn) {
  let m = running.get(store); if (!m) running.set(store, (m = new Map()));
  const p = (m.get(id) || Promise.resolve()).then(fn, fn);
  const tail = p.catch(() => {}); m.set(id, tail);
  tail.then(() => { if (m.get(id) === tail) m.delete(id); });
  return p;
}
export const utc = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export const confirmMsOf = (cfg) => cfg.activationConfirmMs ?? 15 * 60_000;
/**
 * Pure state transition. prev: the stored member; m: a measure from holding.measure (with wallets = counted wallets,
 * dipAt = when the combined balance first fell below the threshold inside the window).
 * -> { state, stateSince, graceEnds, everActive, event: null | activated | grace | paused | resumed | recovered | ended }
 */
export function transition(prev, m, { now, cfg, reason = 'recheck' }) {
  const keep = { state: prev.state, stateSince: prev.stateSince, graceEnds: prev.graceEnds ?? null, everActive: !!prev.everActive, event: null };
  if (!isOpen(cfg)) return keep;
  const to = (state, event = null, extra = {}) => ({ state, stateSince: state === prev.state ? prev.stateSince : now, graceEnds: state === 'grace' ? (extra.graceEnds ?? prev.graceEnds) : null, everActive: keep.everActive || state === 'active', event });
  const removal = REMOVAL_REASONS.has(reason);
  if (!m.wallets) return to('none', prev.state === 'active' || prev.state === 'grace' ? 'ended' : null);
  if (m.eligible) {
    if (prev.state === 'active') return to('active');
    const seen = prev.eligibleSince ?? null;
    const wait = confirmMsOf(cfg); // config.json cannot set less than 15 minutes; 0 only in the older state-machine tests
    if (wait > 0 && (seen === null || now - seen < wait)) {
      // first consistent read: wait for the second one (grace still ends on time)
      if (prev.state === 'grace') return removal || now >= (prev.graceEnds ?? 0) ? to('paused', 'paused') : to('grace');
      if (prev.state === 'paused') return to('paused');
      return to('pending');
    }
    return to('active', prev.state === 'grace' ? 'recovered' : prev.state === 'paused' ? 'resumed' : 'activated');
  }
  if (prev.state === 'active') {
    if (removal || cfg.graceMs === 0) return to('paused', 'paused');
    const graceEnds = Math.min(now, m.dipAt ?? now) + cfg.graceMs;
    if (graceEnds <= now) return to('paused', 'paused'); // the dip is older than grace (the re-check came late)
    return to('grace', 'grace', { graceEnds });
  }
  if (prev.state === 'grace') {
    if (removal || now >= (prev.graceEnds ?? 0)) return to('paused', 'paused');
    return to('grace');
  }
  if (prev.state === 'paused') return to('paused');
  return to('pending');
}

/** When a paused (or soon paused) pass comes back at the earliest: the window after the balance is back. */
export function earliestBack(member, cfg, now) {
  const T = cfg.thresholdWei;
  if (T !== null && member?.current !== null && member?.current !== undefined && member.current >= T && member.heldSince) return Math.max(now, member.heldSince + cfg.windowMs);
  return now + cfg.windowMs;
}

/** What /status and the API show. countdownMs: time until active if the wallets keep holding (null when below now). */
export function passView(member, cfg, now) {
  const T = cfg.thresholdWei;
  const v = {
    open: isOpen(cfg), state: member?.state || 'none', crew: false, countdownMs: null, activeAt: null, graceEnds: null, backAt: null,
    threshold: T === null ? null : fmtTokens(T), windowHours: cfg.windowHours, graceHours: cfg.graceHours,
    current: member?.current == null ? null : fmtTokens(member.current), windowMin: member?.windowMin == null ? null : fmtTokens(member.windowMin),
    checkedAt: member?.checkedAt ?? null,
  };
  if (!v.open || !member) return v;
  v.crew = v.state === 'active' || (v.state === 'grace' && (member.graceEnds ?? 0) > now);
  if (v.state === 'grace') { v.graceEnds = member.graceEnds; v.backAt = earliestBack(member, cfg, now); }
  if ((v.state === 'pending' || v.state === 'paused') && member.current !== null && member.current >= T && (member.heldSince || member.eligibleSince)) {
    // eligible once already: active after the confirming read; otherwise once the window has passed
    v.activeAt = Math.max(member.heldSince ? member.heldSince + cfg.windowMs : 0, member.eligibleSince ? member.eligibleSince + confirmMsOf(cfg) : 0);
    v.countdownMs = Math.max(0, v.activeAt - now);
  }
  return v;
}
/** "5 h 12 min", "40 min" (zh "5 小时 12 分钟", ko "5시간 12분"). */
export const fmtDuration = (ms, lang = 'en') => { const t = tr(lang); const m = Math.max(1, Math.ceil(ms / 60_000)); const h = Math.floor(m / 60); return h ? t('fmt.hMin', { h, m: String(m % 60).padStart(2, '0') }) : t('fmt.min', { m }); };

/** The grace sentence (the notice and /status say the same): when the pass pauses, and how it comes back. */
export function graceLine(member, cfg, now, lang = member?.lang) {
  const T = `${fmtTokens(cfg.thresholdWei)} $LEEWAY`;
  return tr(lang)('ev.graceLine', { when: esc(utc(member.graceEnds)), threshold: esc(T), hours: esc(cfg.windowHours), earliest: esc(utc(earliestBack(member, cfg, now))) });
}

/** Telegram text for a state change (HTML), in the member's language (member.lang; opts.lang overrides). */
export function eventMessage(event, member, cfg, { reason = 'recheck', now = Date.now(), lang = member?.lang } = {}) {
  if (!member) return null;
  const t = tr(lang);
  const threshold = esc(`${fmtTokens(cfg.thresholdWei)} $LEEWAY`);
  const window = esc(t.n(cfg.windowHours, 'hour'));
  const chains = esc(t.list(cfg.launchChains.map((k) => CHAINS[k].name)));
  const low = member.windowMin == null ? '' : t('ev.low', { min: esc(fmtTokens(member.windowMin)), current: esc(fmtTokens(member.current ?? 0n)) });
  switch (event) {
    case 'activated': return t('ev.activated', { threshold, window, wallets: esc(cfg.crewTier.wallets), chains });
    case 'grace': return t('ev.grace', { window, threshold, low, line: graceLine(member, cfg, now, lang) });
    case 'paused': return t('ev.paused', {
      why: REMOVAL_REASONS.has(reason) ? t('ev.pausedRemoval') : t('ev.pausedBelow', { threshold, window, low }),
      hours: esc(cfg.windowHours), threshold,
    });
    case 'resumed':
    case 'recovered': return t('ev.recovered', { threshold, window, wallets: esc(cfg.crewTier.wallets) });
    case 'ended': return t('ev.ended');
    default: return null;
  }
}

/**
 * Telegram texts about a wallet move (HTML), in the receiving member's language (lang). kind: 'notice' (to the member
 * the wallet would leave), 'incoming' (to the member it would join), 'done-from', 'done-to', 'cancelled' (to the member
 * it would have joined).
 */
export function moveMessage(kind, { address, effectiveAt = null, label = null, signToKeep = false, lang = 'en' } = {}) {
  const t = tr(lang);
  const wallet = `<code>${esc(maskAddr(address))}</code>`;
  const when = esc(utc(effectiveAt));
  switch (kind) {
    case 'notice': return t('mv.notice', {
      who: label ? t('mv.who', { label: esc(label) }) : '', wallet, when,
      keep: signToKeep ? t('mv.signToKeep') : t('mv.keep', { short: esc(maskAddr(address)) }),
    });
    case 'incoming': return t('mv.incoming', { wallet, when });
    case 'done-from': return t('mv.doneFrom', { wallet });
    case 'done-to': return t('mv.doneTo', { wallet });
    case 'cancelled': return t('mv.cancelled', { wallet });
    default: return null;
  }
}

/**
 * Measures one member and applies the transition. Fails closed: when the exclusions file is malformed or the chain
 * cannot be read, nothing changes. A member deleted while the chain was being read is left alone (no row, no audit,
 * no notice). -> { ok, member, measure, event } | { ok: false, error }
 */
export function evaluateMember(o) { return serial(o.store, o.memberId, () => evaluateOnce(o)); }
async function evaluateOnce({ store, holding, cfg, exclusions, memberId, reason: asked = 'recheck', now = Date.now, snap = null, notify = null, log = () => {} }) {
  const prev = store.getMember(memberId);
  if (!prev) return { ok: false, error: 'unknown member' };
  if (!isOpen(cfg)) return { ok: true, member: prev, measure: null, event: null };
  let excluded;
  try { excluded = exclusions(); } catch (e) { log(e.message); return { ok: false, error: 'exclusions-invalid' }; }
  let m;
  try { m = await holding.measure(store.walletsOf(memberId).map((w) => w.address), { excluded, snap }); } catch (e) {
    log(`holding read failed: ${String(e.message).slice(0, 160)}`);
    if (e?.kind === 'busy') return { ok: false, error: 'busy' };
    if (e?.kind === 'mismatch') { if (store.clearEligible) store.clearEligible(memberId); return { ok: false, error: 'chain-inconsistent' }; }
    return { ok: false, error: 'chain-unavailable' };
  }
  const cur = store.getMember(memberId);
  if (!cur) return { ok: false, error: 'deleted' }; // /delete ran while the chain was read
  const t = now();
  // A wallet left this member (unlink, or moved after the notice period) since the last evaluation: no grace.
  const reason = !REMOVAL_REASONS.has(asked) && cur.removalPending > 0 ? 'moved' : asked;
  const tr = transition(cur, m, { now: t, cfg, reason });
  const eligibleSince = m.eligible ? (cur.eligibleSince ?? t) : null;
  if (!store.setPass(memberId, { state: tr.state, stateSince: tr.stateSince, graceEnds: tr.graceEnds, everActive: tr.everActive, heldSince: m.heldSince, windowMin: m.windowMin, current: m.current, checkedAt: t, checkedBlock: m.head, removalSeen: cur.removalPending, eligibleSince })) return { ok: false, error: 'deleted' };
  const member = store.getMember(memberId);
  if (!member) return { ok: false, error: 'deleted' };
  if (tr.event) {
    store.audit(`pass.${tr.event}`, memberId, `reason=${reason} wallets=${m.wallets}`);
    if (notify) { const text = eventMessage(tr.event, member, cfg, { reason, now: t }); if (text) await notify(member.chatId, text); }
  }
  return { ok: true, member, measure: m, event: tr.event };
}

/** Wallet moves whose notice period is over: carried out, both members told. -> Set of member ids to evaluate */
async function applyDueMoves({ store, notify, log }) {
  const ids = new Set();
  let done = [];
  try { done = store.processDueMoves ? store.processDueMoves() : []; } catch (e) { log(`wallet moves failed: ${String(e.message).slice(0, 160)}`); return ids; }
  for (const d of done) {
    for (const [id, kind] of [[d.from, 'done-from'], [d.to, 'done-to']]) {
      if (!id) continue;
      ids.add(id);
      const m = store.getMember(id);
      if (m && notify) await notify(m.chatId, moveMessage(kind, { address: d.address, lang: m.lang }));
    }
  }
  return ids;
}

/**
 * Hourly re-check of every member with a linked wallet (or a pass state). Telegram notices on activated, grace,
 * paused, resumed, recovered and ended, at most messagesPerSecond. Counts only (never ids) in the result and the audit.
 * Every linked wallet is read in one batch first; one member's failure never stops the others.
 */
export async function runRecheck({ store, holding, cfg, exclusions, notify = null, now = Date.now, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), messagesPerSecond = 10 }) {
  const res = { checked: 0, activated: 0, grace: 0, paused: 0, resumed: 0, recovered: 0, ended: 0, errors: 0, busy: 0, inconsistent: 0, moved: 0, skipped: null };
  if (!isOpen(cfg)) { res.skipped = 'closed'; return res; }
  try { exclusions(); } catch (e) { log(e.message); res.skipped = 'exclusions-invalid'; store.audit('recheck.skipped', null, 'exclusions file invalid'); return res; }
  res.moved = (await applyDueMoves({ store, notify, log })).size;
  const wallets = store.allLinkedWallets ? store.allLinkedWallets() : [];
  let snap;
  try {
    snap = await holding.snapshot({ maxAgeMs: 0 });
    if (holding.prepare) await holding.prepare(snap, wallets);
  } catch (e) { log(`re-check: chain unavailable (${String(e.message).slice(0, 160)})`); res.skipped = 'chain-unavailable'; res.errors++; store.audit('recheck.skipped', null, 'chain unavailable'); return res; }
  try { if (holding.forget) holding.forget(new Set(wallets)); } catch (e) { log(`holding cache prune failed: ${String(e.message).slice(0, 120)}`); }
  const gap = Math.ceil(1000 / messagesPerSecond);
  for (const m of store.membersForRecheck()) {
    const sent = [];
    let r;
    try {
      r = await evaluateMember({ store, holding, cfg, exclusions, memberId: m.id, now, snap, log, notify: notify ? async (chat, text) => { sent.push(1); await notify(chat, text); } : null });
    } catch (e) { log(`re-check of one member failed: ${String(e?.message).slice(0, 160)}`); res.errors++; continue; }
    if (!r.ok) {
      // busy (a wallet used up its request budget) and chain-inconsistent: that member stays as it was, the owner is alarmed
      if (r.error === 'busy') res.busy++; else if (r.error === 'chain-inconsistent') res.inconsistent++; else if (r.error !== 'deleted') res.errors++;
      continue;
    }
    res.checked++;
    if (r.event) res[r.event]++;
    if (sent.length) await sleep(gap);
  }
  store.audit('recheck', null, Object.entries(res).filter(([k, v]) => k !== 'skipped' && v).map(([k, v]) => `${k}=${v}`).join(' ') || 'checked=0');
  return res;
}

/**
 * The due sweep: moves whose notice period ended, countdowns that ran out and grace periods that ended, evaluated now.
 * -> { moved, evaluated, events, errors }
 */
export async function runDue({ store, holding, cfg, exclusions, notify = null, now = Date.now, log = () => {} }) {
  const out = { moved: 0, evaluated: 0, events: 0, errors: 0 };
  if (!isOpen(cfg)) return out;
  const ids = await applyDueMoves({ store, notify, log });
  out.moved = ids.size;
  for (const id of store.dueMembers ? store.dueMembers(now()) : []) ids.add(id);
  for (const id of ids) {
    try {
      const r = await evaluateMember({ store, holding, cfg, exclusions, memberId: id, now, log, notify });
      if (r.ok) { out.evaluated++; if (r.event) out.events++; } else if (!['deleted', 'unknown member', 'busy', 'chain-inconsistent'].includes(r.error)) out.errors++;
    } catch (e) { out.errors++; log(`due check failed: ${String(e?.message).slice(0, 160)}`); }
  }
  return out;
}

/**
 * Re-check health for the owner: one Telegram alert once re-checks have failed for longer than alertAfterMs (the chain
 * could not be read, so passes are frozen as they were), one when they work again. record(result) after each run.
 */
export function createRecheckMonitor({ notifyOwner = null, now = Date.now, alertAfterMs = HOUR, log = () => {} } = {}) {
  let failingSince = null; let alerted = false;
  return {
    record(r) {
      const failed = !r || r.skipped === 'chain-unavailable' || r.skipped === 'exclusions-invalid' || (r.errors > 0 && r.checked === 0);
      const t = now();
      if (failed) {
        if (failingSince === null) failingSince = t;
        if (!alerted && t - failingSince > alertAfterMs) {
          alerted = true;
          const text = `Leeway Crew: the pass re-checks have failed for ${Math.round((t - failingSince) / 60_000)} minutes (${r?.skipped || 'errors'}). Passes are frozen as they were (grace periods still end on time). Check the Robinhood Chain RPC (CREW_RPC_URL) and the service log.`;
          log(text);
          if (notifyOwner) Promise.resolve(notifyOwner(text)).catch(() => {});
        }
      } else {
        if (alerted && notifyOwner) Promise.resolve(notifyOwner(`Leeway Crew: pass re-checks work again after ${Math.round((t - failingSince) / 60_000)} minutes.`)).catch(() => {});
        failingSince = null; alerted = false;
      }
      return { failingSince, alerted };
    },
    failing: () => failingSince !== null,
  };
}

/**
 * Re-check watchdog (red team AO P1-1): one owner alarm when a run takes longer than limitMs (20 minutes), and one
 * when it finally ends. start() when a run begins, stop() when it ends.
 */
export const RECHECK_WATCHDOG_MS = 20 * 60_000;
export function createRecheckWatchdog({ alarm = () => {}, limitMs = RECHECK_WATCHDOG_MS, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {} } = {}) {
  let timer = null; let startedAt = null; let fired = false;
  const say = (text) => { log(text); try { Promise.resolve(alarm(text)).catch(() => {}); } catch { /* best effort */ } };
  return {
    start() {
      if (timer) clearTimer(timer);
      startedAt = now(); fired = false;
      timer = setTimer(() => { fired = true; say(`Leeway Crew: the pass re-check has been running for more than ${Math.round(limitMs / 60_000)} minutes (the Robinhood Chain RPC may be slow, or linked wallets are flooded with transfers). Passes stay as they were until it ends. Check CREW_RPC_URL and the service log (docs/OPS-DEPLOY.md, "Crew alarms").`); }, limitMs);
      timer?.unref?.();
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
      const took = startedAt === null ? 0 : now() - startedAt;
      if (fired) say(`Leeway Crew: the slow pass re-check ended after ${Math.round(took / 60_000)} minutes.`);
      fired = false; startedAt = null;
      return took;
    },
    running: () => startedAt !== null,
  };
}

export const RECHECK_EVERY_MS = HOUR;
/** After a failed re-check, the next try comes this soon (so the owner alert after an hour is accurate). */
export const RECHECK_RETRY_MS = 10 * 60_000;
export const DUE_SWEEP_MS = 60_000;
