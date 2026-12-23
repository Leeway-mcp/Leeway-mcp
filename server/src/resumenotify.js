// Stop switch (docs/STOP.md): the owner is told about every resume in the ledger, whoever wrote it and however (red team
// R1 P2-1: a resume written through the library, or by hand with the bot token's attestation, used to be silent). Every
// server process with an owner channel checks the shared ledger cache every few seconds, and once at start, so a resume
// written while no server ran is announced by the next one to start (red team R2-6). Which resumes were announced is
// recorded in the ledger (`resume_announced`, under the ledger lock: one process announces each resume). The notice says
// whether each proof counts here, newest first, a few lines at most (red team R2 I-1).
import { claimResumeAnnouncements } from './policy.js';
import { notifyOwner, ownerChannels } from './notify.js';

const EVERY_MS = 3000;
const MAX_LINES = 8;
let started = false;
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const how = (r) => (r.via === 'owner' ? 'owner-key signature' : r.via === 'telegram' ? 'Telegram owner-chat attestation' : r.via ? esc(r.via) : 'unsigned');
const check = (r) => (r.check === 'verifies' ? 'the proof verifies here' : r.check === 'unchecked' ? 'cannot be checked here (no bot token): servers with the token may treat spending as resumed' : 'the proof does NOT verify here: this resume does not count here');

/** The owner message for these resume entries (one message for all of them, newest first). */
export function resumeNotice(rs) {
  const sorted = [...rs].sort((a, b) => b.seq - a.seq);
  const lines = sorted.slice(0, MAX_LINES).map((r) => `seq ${r.seq} at ${String(r.at).slice(0, 19).replace('T', ' ')} UTC by ${esc(r.by)}, lifting stop ${r.upTo} (${how(r)}; ${check(r)})`);
  const more = sorted.length > MAX_LINES ? `\n…and ${sorted.length - MAX_LINES} more resume entries (leeway-mcp watch --since all)` : '';
  return { html: `<b>Leeway · spending RESUMED</b>\nIf this was not you: send /stop or run <code>leeway-mcp stop</code> now.\n${lines.join('\n')}${more}`, webhook: { type: 'spend_resume', alerts: lines.map((l) => `Spending resumed: ${l}`) } };
}

export function startResumeNotifier({ every = EVERY_MS } = {}) {
  if (started || !ownerChannels().length) return;
  started = true;
  const tick = () => {
    let rs = [];
    try { rs = claimResumeAnnouncements(); } catch { return; } // the ledger is locked or unreadable: next tick
    if (rs.length) notifyOwner(resumeNotice(rs)).catch(() => {});
  };
  tick();
  setInterval(tick, every).unref?.();
}
