// Owner Console (PREVIEW): what Leeway tells the owner's other channels (the Telegram owner chat, Slack, Discord, email,
// the approval webhook) when the phone acted. Sent from this machine with Leeway's own bot token, never through the
// relay, so a relay (or altered Mini App code) cannot hide it. A STOP and every console APPROVAL are told; a deny is not
// (it only takes power away, and it would be noise).
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const usdText = (v) => (v == null || !Number.isFinite(Number(v)) ? 'no known value' : `$${Number(v).toFixed(2)}`);

/** The owner message for a console stop (`r` from core.js hooks.onStop). */
export const stopMessage = (r) => ({
  html: `<b>Leeway · stop</b>\nSpending STOPPED from the Owner Console (device ${esc(r.device)}, ledger entry ${esc(r.seq)}). Only the owner can resume it, from a terminal.`,
  webhook: { type: 'spend_stop', alerts: ['Spending stopped from the Owner Console'] },
});

/** The owner message for a console approval (`a` from core.js hooks.onApprove). */
export function approveMessage(a) {
  const until = a.useBy ? `${String(a.useBy).slice(11, 16)} UTC` : 'its use-by time';
  return {
    html: `<b>Leeway · approved from the Owner Console</b>\nRequest <code>${esc(a.id)}</code> (${esc(String(a.summary ?? '').slice(0, 200))}, ${esc(usdText(a.usd))}) was APPROVED on the phone "${esc(a.device)}". It can be used once, until ${esc(until)}.\nNot you? Run <code>leeway-mcp console revoke ${esc(String(a.dev ?? '').slice(0, 8))}</code> (its unused approvals are void) and <code>leeway-mcp stop</code>.`,
    webhook: { type: 'console_approval', approval_id: String(a.id ?? ''), device: String(a.dev ?? ''), value_usd: a.usd == null ? null : Number(a.usd), use_by: a.useBy ?? null },
  };
}

/** The hooks for runLink / startConsoleLink: every message goes to `notify` (notify.js notifyOwner); never throws. */
export function consoleAnnouncers(notify) {
  const send = (m) => { try { Promise.resolve(notify(m)).catch(() => {}); } catch { /* best effort */ } };
  return { onStop: (r) => send(stopMessage(r)), onApprove: (a) => send(approveMessage(a)) };
}
