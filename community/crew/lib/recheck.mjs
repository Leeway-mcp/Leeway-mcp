// Leeway Crew Pass states and the hourly re-check.
//
//   none     no linked wallet
//   pending  linked, but the wallets have not held the threshold for the whole window yet (countdown to active)
//   active   the lowest combined balance over the window is at least the threshold: crew perks on
//   grace    an hourly re-check found the window minimum below the threshold: perks stay on until graceEnds
//   paused   grace ran out (or a wallet the pass needed was removed): perks off, watches beyond the free tier paused
//            (not deleted). Resumes by itself once the window minimum is back at the threshold.
//
// The only way into active, from any state, is windowMin >= threshold. A dip stays inside the window for the whole
// window, and grace is shorter than the window (config validation), so a pass that dipped always pauses before it can
// recover, and one bag of tokens can never keep two passes on: the member it moves to waits the full window, the member
// it left pauses before that. Removing a wallet (unlink, or linked to another account with a fresh signature) pauses at
// once with no grace, otherwise one wallet moved back and forth between two accounts would keep both in grace forever.
import { CHAINS, HOUR, escapeHtml as esc, fmtTokens, isOpen } from './config.mjs';

export const REMOVAL_REASONS = new Set(['unlink', 'moved']);
/** One evaluation per member at a time (the hourly job, /status and the API can overlap), per store. */
const running = new WeakMap();
function serial(store, id, fn) {
  let m = running.get(store); if (!m) running.set(store, (m = new Map()));
  const p = (m.get(id) || Promise.resolve()).then(fn, fn);
  const tail = p.catch(() => {}); m.set(id, tail);
  tail.then(() => { if (m.get(id) === tail) m.delete(id); });
  return p;
}
const utc = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/**
 * Pure state transition. prev: the stored member; m: a measure from holding.measure (with wallets = counted wallets).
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
    return to('active', prev.state === 'grace' ? 'recovered' : prev.state === 'paused' ? 'resumed' : 'activated');
  }
  if (prev.state === 'active') {
    if (removal || cfg.graceMs === 0) return to('paused', 'paused');
    return to('grace', 'grace', { graceEnds: now + cfg.graceMs });
  }
  if (prev.state === 'grace') {
    if (removal || now >= (prev.graceEnds ?? 0)) return to('paused', 'paused');
    return to('grace');
  }
  if (prev.state === 'paused') return to('paused');
  return to('pending');
}

/** What /status and the API show. countdownMs: time until active if the wallets keep holding (null when below now). */
export function passView(member, cfg, now) {
  const T = cfg.thresholdWei;
  const v = {
    open: isOpen(cfg), state: member?.state || 'none', crew: false, countdownMs: null, activeAt: null, graceEnds: null,
    threshold: T === null ? null : fmtTokens(T), windowHours: cfg.windowHours, graceHours: cfg.graceHours,
    current: member?.current == null ? null : fmtTokens(member.current), windowMin: member?.windowMin == null ? null : fmtTokens(member.windowMin),
    checkedAt: member?.checkedAt ?? null,
  };
  if (!v.open || !member) return v;
  v.crew = v.state === 'active' || v.state === 'grace';
  if (v.state === 'grace') v.graceEnds = member.graceEnds;
  if ((v.state === 'pending' || v.state === 'paused') && member.heldSince && member.current !== null && member.current >= T) {
    v.activeAt = member.heldSince + cfg.windowMs;
    v.countdownMs = Math.max(0, v.activeAt - now);
  }
  return v;
}
export const fmtDuration = (ms) => { const m = Math.max(1, Math.ceil(ms / 60_000)); const h = Math.floor(m / 60); return h ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`; };

/** Telegram text for a state change (HTML). */
export function eventMessage(event, member, cfg, { reason = 'recheck' } = {}) {
  const T = `${fmtTokens(cfg.thresholdWei)} $LEEWAY`;
  const W = `${cfg.windowHours} hours`;
  const chains = cfg.launchChains.map((k) => CHAINS[k].name).join(' and ');
  const low = member.windowMin == null ? '' : ` (lowest ${esc(fmtTokens(member.windowMin))}, now ${esc(fmtTokens(member.current ?? 0n))})`;
  switch (event) {
    case 'activated': return `<b>You're crew.</b> Your linked wallets held at least <b>${esc(T)}</b> together for the last ${esc(W)}. Crew perks are on: Wallet Watch for up to ${esc(cfg.crewTier.wallets)} wallets on ${esc(chains)} (/watch), agent alerts (/alerts) and agent profiles (/profile). Your tokens stay in your wallet; nothing is locked.`;
    case 'grace': return [
      '<b>Crew Pass: grace period.</b>',
      `At some point in the last ${esc(W)} your linked wallets held less than ${esc(T)} together${low}.`,
      `Crew perks stay on until <b>${esc(utc(member.graceEnds))}</b>. Then the pass pauses, unless the lowest combined balance over the last ${esc(W)} is back at the threshold by then. Once your wallets hold at least ${esc(T)} for ${esc(W)} in a row, the pass is active again by itself. Nothing to sign or send.`,
    ].join('\n');
    case 'paused': return [
      '<b>Crew Pass paused.</b>',
      REMOVAL_REASONS.has(reason)
        ? 'A wallet the pass needed was unlinked or linked to another Telegram account, so the pass paused at once (the grace period is only for balance changes).'
        : `Your linked wallets did not hold at least ${esc(T)} together for the whole last ${esc(W)}${low}.`,
      `Crew perks are off. Watched wallets beyond the free tier are paused, not deleted. Hosted agent alerts stop (unless a burn-paid period runs: /alerts); published agent profiles stay up but cannot be updated, so they show as expired when their statement runs out. The pass resumes by itself once your linked wallets hold at least ${esc(T)} for ${esc(W)} in a row (/status shows the countdown).`,
    ].join('\n');
    case 'resumed':
    case 'recovered': return `<b>Crew Pass active again.</b> Your linked wallets held at least ${esc(T)} together for the last ${esc(W)}. Crew perks are back on, including every watched wallet up to ${esc(cfg.crewTier.wallets)} and hosted agent alerts.`;
    case 'ended': return 'Your Crew Pass ended: no linked wallet backs it any more. Send /crew to link one.';
    default: return null;
  }
}

/**
 * Measures one member and applies the transition. Fails closed: when the exclusions file is malformed or the chain
 * cannot be read, nothing changes. -> { ok, member, measure, event } | { ok: false, error }
 */
export function evaluateMember(o) { return serial(o.store, o.memberId, () => evaluateOnce(o)); }
async function evaluateOnce({ store, holding, cfg, exclusions, memberId, reason: asked = 'recheck', now = Date.now, snap = null, notify = null, log = () => {} }) {
  const prev = store.getMember(memberId);
  if (!prev) return { ok: false, error: 'unknown member' };
  if (!isOpen(cfg)) return { ok: true, member: prev, measure: null, event: null };
  let excluded;
  try { excluded = exclusions(); } catch (e) { log(e.message); return { ok: false, error: 'exclusions-invalid' }; }
  let m;
  try { m = await holding.measure(store.walletsOf(memberId).map((w) => w.address), { excluded, snap }); } catch (e) { log(`holding read failed: ${String(e.message).slice(0, 160)}`); return { ok: false, error: 'chain-unavailable' }; }
  const t = now();
  // A wallet left this member (unlink, or moved with a fresh signature) since the last evaluation: no grace.
  const reason = !REMOVAL_REASONS.has(asked) && prev.removalPending > 0 ? 'moved' : asked;
  const tr = transition(prev, m, { now: t, cfg, reason });
  store.setPass(memberId, { state: tr.state, stateSince: tr.stateSince, graceEnds: tr.graceEnds, everActive: tr.everActive, heldSince: m.heldSince, windowMin: m.windowMin, current: m.current, checkedAt: t, checkedBlock: m.head, removalSeen: prev.removalPending });
  const member = store.getMember(memberId);
  if (tr.event) {
    store.audit(`pass.${tr.event}`, memberId, `reason=${reason} wallets=${m.wallets}`);
    if (notify) { const text = eventMessage(tr.event, member, cfg, { reason }); if (text) await notify(member.chatId, text); }
  }
  return { ok: true, member, measure: m, event: tr.event };
}

/**
 * Hourly re-check of every member with a linked wallet (or a pass state). Telegram notices on activated, grace,
 * paused, resumed, recovered and ended, at most messagesPerSecond. Counts only (never ids) in the result and the audit.
 */
export async function runRecheck({ store, holding, cfg, exclusions, notify = null, now = Date.now, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), messagesPerSecond = 10 }) {
  const res = { checked: 0, activated: 0, grace: 0, paused: 0, resumed: 0, recovered: 0, ended: 0, errors: 0, skipped: null };
  if (!isOpen(cfg)) { res.skipped = 'closed'; return res; }
  try { exclusions(); } catch (e) { log(e.message); res.skipped = 'exclusions-invalid'; store.audit('recheck.skipped', null, 'exclusions file invalid'); return res; }
  let snap;
  try { snap = await holding.snapshot({ maxAgeMs: 0 }); } catch (e) { log(`re-check: chain unavailable (${String(e.message).slice(0, 160)})`); res.skipped = 'chain-unavailable'; res.errors++; store.audit('recheck.skipped', null, 'chain unavailable'); return res; }
  const gap = Math.ceil(1000 / messagesPerSecond);
  for (const m of store.membersForRecheck()) {
    const sent = [];
    const r = await evaluateMember({ store, holding, cfg, exclusions, memberId: m.id, now, snap, log, notify: notify ? async (chat, text) => { sent.push(1); await notify(chat, text); } : null });
    if (!r.ok) { res.errors++; continue; }
    res.checked++;
    if (r.event) res[r.event]++;
    if (sent.length) await sleep(gap);
  }
  store.audit('recheck', null, Object.entries(res).filter(([k, v]) => k !== 'skipped' && v).map(([k, v]) => `${k}=${v}`).join(' ') || 'checked=0');
  return res;
}

export const RECHECK_EVERY_MS = HOUR;
