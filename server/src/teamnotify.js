// Notifications for distributed-team grants and sessions (preview, LEEWAY_TEAM_GRANTS=preview; teamgrants.js).
//
// When a team grant or session is proposed, reaches its quorum (created), is withdrawn, denied or revoked / ended, the
// team hears about it on the approval channels the server already has (notify.js notifyOwner: the Telegram chat, Slack,
// Discord, email, the signed webhook). Every message says who proposed, the exact terms (amount, counterparty or
// merchants, caps, hours, agent), the votes so far against the quorum, and the command each approver runs on their own
// machine to vote. It is a notice only: no Telegram button, no decision link, nothing in it decides (a team grant vote is
// signed with the approver's own key on their machine), and the message says so.
//
//   - Off unless the preview is on and at least one channel is configured: then nothing is built, sent or written.
//   - Text that came with a request (counterparty, merchants, agent, reasons) is cleaned like the Telegram cards
//     (telegram.js sanitizeRequestText: bidi, zero-width and control characters removed, URLs and host names broken with
//     a zero-width space so no chat client links them) and cut to bounded lengths, then escaped per channel.
//   - Each event is sent once per grant or session (a retry or a second process does not repeat it).
//   - Rate limits, kept in a file next to the proposals (every process on the server shares them): "proposed" notices at
//     most NOTICE_LIMITS.perActorHour an hour per proposer and NOTICE_LIMITS.proposalHour an hour in all. A withdrawal or
//     a deny is announced only for a proposal whose "proposed" notice went out (one closing notice per announced
//     proposal, so they are bounded by the proposals and never charged to the approver who acted: withdrawing another
//     approver's junk cannot use up your own notices). Decision events (created, revoked, ended) at most
//     NOTICE_LIMITS.decisionHour an hour, counted apart so a proposal flood cannot crowd them out. A notice over a limit
//     is dropped (not queued, and not marked sent) and counted; the next one sent says how many were dropped (approvers
//     list everything with `leeway-mcp grant proposals`).
//   - The "this message only notifies" sentence comes right after the title, and the message is budgeted to fit
//     Discord's 2000 characters after Discord's escaping (the merchant list is trimmed first), so no channel cuts it.
// No sender throws: a failed or slow channel never changes a vote, a proposal or a revocation.
import fs from 'node:fs';
import path from 'node:path';
import { notifyOwner, enabledChannels } from './notify.js';
import { fromHtml, formats } from './content.js';
import { sanitizeRequestText } from './telegram.js';
import { teamGrantProposalsFile } from './policy.js';

export const TEAM_NOTICE_EVENTS = ['proposed', 'approved', 'withdrawn', 'denied', 'revoked'];
const CLASS = { proposed: 'proposal', withdrawn: 'proposal', denied: 'proposal', approved: 'decision', revoked: 'decision' };
export const NOTICE_LIMITS = { perActorHour: 3, proposalHour: 10, decisionHour: 30 };
export const DISCORD_BUDGET = 1990; // Discord refuses more than 2000 characters; counted after its escaping
const HOUR_MS = 3600_000, KEEP_KEYS_MS = 8 * 24 * HOUR_MS;
const LOCK_BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

/** Where the rate-limit and once-only state lives: next to the proposals file. */
export const teamNoticeStateFile = () => path.join(path.dirname(teamGrantProposalsFile), 'team-grant-notices.json');

/* ---------------- text ---------------- */
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
// request-carried text: cleaned (one line), cut, then escaped for Telegram HTML; the other channels derive from it
const clean = (v, n) => { const t = sanitizeRequestText(String(v ?? '').replace(/\s+/g, ' ').trim()); return esc(t.length > n ? `${t.slice(0, n - 1)}…` : t); };
// server-made values (ids, amounts, times): escaped and cut only
const plain = (v, n = 64) => { const t = String(v ?? ''); return esc(t.length > n ? `${t.slice(0, n - 1)}…` : t); };
const usd = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? '?' : `$${Number(v).toFixed(2)}`);
const hm = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '?'; };
const ids = (xs) => (Array.isArray(xs) && xs.length ? xs.slice(0, 12).map((x) => clean(x, 32)).join(', ') + (xs.length > 12 ? `, +${xs.length - 12} more` : '') : 'none');

/** The terms as one line: grant (amount, counterparty, per-tx cap) or session (merchants, budget, caps), agent, window. */
export function termsLine(subject, r = {}, { merchants: k = 10 } = {}) {
  const hours = (Date.parse(r.expiresAt) - Date.parse(r.createdAt)) / HOUR_MS;
  const span = `${Number.isFinite(hours) ? `${Number(hours.toFixed(2))}h` : '?h'}, ${hm(r.createdAt)} to ${hm(r.expiresAt)} UTC`;
  const agent = r.agentId ? ` · agent <code>${clean(r.agentId, 64)}</code>` : ' · any agent';
  if (subject === 'session') {
    const ms = Array.isArray(r.merchants) ? r.merchants : [];
    const list = ms.slice(0, k).map((m) => `<code>${clean(m, 100)}</code>`).join(', ') + (ms.length > k ? `${k ? ', ' : ''}+${ms.length - k} more${k ? '' : ' merchants (<code>leeway-mcp grant proposals</code> lists them)'}` : '');
    return `Session: x402 payments to ${list || '?'}, budget <b>${usd(r.maxUsdTotal)}</b>, at most ${usd(r.maxUsdPerPayment)} per payment${r.maxPayments != null ? `, at most ${plain(r.maxPayments, 12)} payments` : ''}${agent} · ${span}`;
  }
  return `Grant: up to <b>${usd(r.maxUsdTotal)}</b> to <code>${clean(r.counterparty, 100)}</code>${r.maxUsdPerTx != null ? ` (at most ${usd(r.maxUsdPerTx)} per transaction)` : ''}${agent} · ${span}`;
}

// the command an approver runs on their own machine (the server URL is theirs: the one they used for `team join`)
const voteCmd = (subject, verb, id) => `leeway-mcp ${subject} ${verb} ${id} --as <you> --server <team server URL>`;
const NOT_A_BUTTON = 'This message only notifies: no button or link approves a team grant. Each vote is signed with the approver\'s own key on their own machine.';
const TITLES = {
  proposed: (s) => `team ${s} proposed`,
  approved: (s) => `team ${s} created (quorum met)`,
  withdrawn: (s) => `team ${s} proposal withdrawn`,
  denied: (s) => `team ${s} proposal denied`,
  revoked: (s) => (s === 'session' ? 'team session ended' : 'team grant revoked'),
};

/**
 * The notice for one event, as Telegram HTML (every value escaped, request text cleaned) plus the webhook body.
 * `n`: {event, subject, id, record, proposedBy, rosterVersion, quorum: {required, approved_by, denied_by, progress},
 * proposalExpiresAt, reason, actor, spentUsd, maxUsdTotal, createdWith}. `suppressed`: notices dropped by the rate limit since the last one.
 */
export function teamNotice(n, { suppressed = 0 } = {}) {
  // the merchant list is trimmed until the Discord rendering (the strictest: 2000 characters, every markdown character
  // escaped) fits; every other line is bounded, so the title, the warning, the terms and the command always survive
  let html = '';
  for (const k of [10, 6, 3, 1, 0]) {
    html = noticeHtml(n, suppressed, k);
    if (fromHtml(html, formats.discord).join('\n').length <= DISCORD_BUDGET) break;
  }
  return { html, webhook: webhookOf(n, suppressed, html) };
}
function noticeHtml(n, suppressed, merchants) {
  const subject = n.subject === 'session' ? 'session' : 'grant';
  const id = plain(n.id, 20);
  const q = n.quorum ?? null;
  const lines = [
    `<b>Leeway · ${TITLES[n.event](subject)}</b>  <code>${id}</code>`,
    NOT_A_BUTTON,
    n.proposedBy ? `Proposed by <b>${clean(n.proposedBy, 32)}</b>${n.rosterVersion != null ? ` (roster v${plain(n.rosterVersion, 8)})` : ''}` : null,
    termsLine(subject, n.record ?? {}, { merchants }),
    q ? `Votes so far: ${plain(q.approved_by?.length ?? 0, 4)} of ${plain(q.required ?? '?', 4)} needed · approved by ${ids(q.approved_by)} · denied by ${ids(q.denied_by)}${/ · still needed: /.test(q.progress ?? '') ? ` · ${clean(String(q.progress).split(' · ').slice(1).join(' · '), 300)}` : ''}` : null,
  ];
  if (n.event === 'proposed') {
    lines.push(`Proposal expires: ${hm(n.proposalExpiresAt)} UTC`);
    lines.push(`To vote, each approver runs on their own machine: <code>${esc(voteCmd(subject, 'approve', n.id))}</code> (or <code>${subject} deny</code>; any one approver may <code>${subject} withdraw</code> it). Omit --server if you saved it with <code>team join</code>.`);
  } else if (n.event === 'approved') {
    lines.push(`The ${subject} is active now. Any one approver ${subject === 'session' ? 'ends' : 'revokes'} it alone: <code>${esc(voteCmd(subject, 'revoke', n.id))}</code>`);
  } else if (n.event === 'withdrawn') {
    lines.push(`Withdrawn by <b>${clean(n.actor, 32)}</b>: it takes no more votes.`);
  } else if (n.event === 'denied') {
    lines.push(`Denied${n.reason ? `: ${clean(n.reason, 200)}` : ''}. It takes no more votes.`);
  } else if (n.event === 'revoked') {
    if (Array.isArray(n.createdWith) && n.createdWith.length) lines.push(`Created with the votes of ${ids(n.createdWith)}.`);
    lines.push(`${subject === 'session' ? 'Ended' : 'Revoked'} by <b>${clean(n.actor, 32)}</b> alone${n.spentUsd != null ? `: ${usd(n.spentUsd)} of ${usd(n.maxUsdTotal ?? n.record?.maxUsdTotal)} was used` : ''}. It covers nothing from now on.`);
  }
  if (suppressed > 0) lines.push(`(${plain(suppressed, 6)} earlier team grant notice(s) were not sent: rate limit. List them with <code>leeway-mcp grant proposals</code>.)`);
  return lines.filter((l) => l != null).join('\n');
}
function webhookOf(n, suppressed, html) {
  const subject = n.subject === 'session' ? 'session' : 'grant';
  const q = n.quorum ?? null;
  const r = n.record ?? {};
  return {
    type: 'team_grant_event', event: n.event, subject, id: String(n.id),
    proposed_by: n.proposedBy ?? null, actor: n.actor ?? null, reason: n.reason ?? null,
    terms: subject === 'session'
      ? { merchants: r.merchants ?? [], budget_usd: r.maxUsdTotal ?? null, per_payment_usd: r.maxUsdPerPayment ?? null, max_payments: r.maxPayments ?? null, agent_id: r.agentId ?? null, created_at: r.createdAt ?? null, expires_at: r.expiresAt ?? null }
      : { counterparty: r.counterparty ?? null, max_usd_total: r.maxUsdTotal ?? null, max_usd_per_tx: r.maxUsdPerTx ?? null, agent_id: r.agentId ?? null, created_at: r.createdAt ?? null, expires_at: r.expiresAt ?? null },
    quorum: q ? { required: q.required ?? null, approved_by: q.approved_by ?? [], denied_by: q.denied_by ?? [], progress: q.progress ?? null } : null,
    ...(n.event === 'proposed' && { proposal_expires_at: n.proposalExpiresAt ?? null, vote_command: voteCmd(subject, 'approve', n.id) }),
    ...(n.event === 'revoked' && { spent_usd: n.spentUsd ?? null, created_with: n.createdWith ?? [] }),
    suppressed,
    note: NOT_A_BUTTON,
    text: html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
  };
}

/* ---------------- once per event, rate limits ---------------- */
function withLock(file, fn) {
  const lock = file + '.lock';
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (!LOCK_BUSY.has(e.code)) throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true }); } catch { /* raced */ }
      if (i > 500) throw new Error(`team grant notices are locked: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}
/**
 * Whether this event may be sent now: {send: true, suppressed} (the count of notices dropped since the last one sent,
 * reset here), or {send: false, why: 'duplicate' | 'rate limit' | 'not announced'}. `actor`: the proposer, for a
 * "proposed" notice (the only one charged to an approver). Only a notice that is sent is marked sent: one dropped by a
 * limit can still go out when the same event comes again with room.
 */
export function admitNotice({ event, id, actor }, now = Date.now()) {
  const file = teamNoticeStateFile();
  return withLock(file, () => {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { /* first notice, or unreadable: start over */ }
    const sent = (Array.isArray(s.sent) ? s.sent : []).filter((x) => x && now - Number(x.at) < HOUR_MS);
    const keys = Object.fromEntries(Object.entries(s.keys && typeof s.keys === 'object' ? s.keys : {}).filter(([, at]) => now - Number(at) < KEEP_KEYS_MS));
    let suppressed = Number.isInteger(s.suppressed) && s.suppressed > 0 ? s.suppressed : 0;
    const key = `${String(id).toUpperCase()}:${event}`;
    const cls = CLASS[event];
    const save = () => {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ sent, keys, suppressed }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    };
    if (keys[key]) return { send: false, why: 'duplicate' };
    // a withdrawal or a deny closes a proposal the team heard about: one per announced proposal, charged to nobody
    if (event === 'withdrawn' || event === 'denied') {
      if (!keys[`${String(id).toUpperCase()}:proposed`]) return { send: false, why: 'not announced' };
      if (keys[`${String(id).toUpperCase()}:withdrawn`] || keys[`${String(id).toUpperCase()}:denied`]) return { send: false, why: 'duplicate' };
    }
    const over = cls === 'decision'
      ? sent.filter((x) => x.cls === 'decision').length >= NOTICE_LIMITS.decisionHour
      : event === 'proposed' && (sent.filter((x) => x.event === 'proposed').length >= NOTICE_LIMITS.proposalHour || sent.filter((x) => x.event === 'proposed' && x.actor === String(actor ?? '')).length >= NOTICE_LIMITS.perActorHour);
    if (over) { suppressed++; save(); return { send: false, why: 'rate limit' }; }
    keys[key] = now;
    sent.push({ at: now, cls, event, actor: event === 'proposed' ? String(actor ?? '') : '' });
    const was = suppressed;
    suppressed = 0;
    save();
    return { send: true, suppressed: was };
  });
}

/**
 * Sends the notice for one event to every configured channel. Resolves to the channels that accepted it ([] when the
 * preview is off, no channel is configured, the event was already sent or a rate limit dropped it). Never throws.
 */
export async function notifyTeamGrantEvent(n, { now = Date.now(), enabled = null } = {}) {
  try {
    if (!TEAM_NOTICE_EVENTS.includes(n?.event) || !n.id) return [];
    const on = enabled ?? (String(process.env.LEEWAY_TEAM_GRANTS ?? '').trim().toLowerCase() === 'preview');
    if (!on || !enabledChannels().length) return [];
    // only a "proposed" notice is charged, to its proposer (never to the approver who withdrew or denied it)
    const gate = admitNotice({ event: n.event, id: n.id, actor: n.event === 'proposed' ? n.proposedBy : null }, now);
    if (!gate.send) return [];
    return await notifyOwner(teamNotice(n, { suppressed: gate.suppressed }));
  } catch { return []; }
}
