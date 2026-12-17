// What an approval message says, once, for the channels that are not Telegram: Slack, Discord, email, the signed
// webhook's `text` and the decision page render these lines (request, the agent that asked, value and counterparty,
// assets out / in, allowances, on-chain funding, risk, policy reasons, expiry), each with its own escaping. They are
// the lines of telegram.js approvalText, with the same per-field length bounds, so every channel shows the same
// facts (test/channels.js checks the parity).
//
// Summaries, token symbols, agent names and warnings can carry text an attacker chose (a token named
// "approve at https://…"), so every channel escapes them for its own markup, and the non-Telegram channels also break
// URLs inside them (defang) so the only clickable links in a message are the decision links the server adds.
//
// Every channel names the agent that asked (multi-agent mode, or the LEEWAY_AGENT_ID label) and, in team mode, shows
// the quorum line (quorumLine), Telegram included.
import { formatRule } from './team.js';
import { sessionLine, approvalRecapText, RECAP_LINE_MAX } from './sessiontext.js';
import { CHAINS } from './data.js';

const htmlEsc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
// A zero-width space after a scheme ("https:​//") and before every dot that starts a label ("www​.host​.example/path",
// "host​.io/x") stops Slack, Discord and mail clients from linking a URL, with or without a scheme, that an attacker put
// in a summary, a token symbol or a host. Digits after a dot ("1.50") are left alone; the text reads the same.
export const defang = (s) => String(s).replace(/([a-z][a-z0-9+.-]*):\/\//gi, '$1:\u200b//').replace(/([a-z0-9-])\.(?=[a-z])/gi, '$1\u200b.');
const discordEsc = (s) => defang(s).replace(/[\\*_~`|>[\]()#@<:-]/g, '\\$&');

export const formats = {
  // Telegram HTML (telegram.js renders its own message; this format exists for parity checks)
  telegram: { esc: htmlEsc, bold: (s) => `<b>${htmlEsc(s)}</b>`, code: (s) => `<code>${htmlEsc(s)}</code>` },
  // Slack mrkdwn: & < > are the only control characters; links need <url|text>, which escaping prevents
  slack: { esc: (s) => htmlEsc(defang(s)), bold: (s) => `*${htmlEsc(defang(s)).replace(/\*/g, '')}*`, code: (s) => `\`${htmlEsc(defang(s)).replace(/`/g, '')}\`` },
  // Discord markdown: escape every markdown character (masked links need [ ] ( )); mentions are also
  // disabled in the request (allowed_mentions)
  discord: { esc: discordEsc, bold: (s) => `**${discordEsc(s)}**`, code: (s) => `\`${defang(s).replace(/`/g, '')}\`` },
  // plain text (email body, webhook `text`, the decision page, which HTML-escapes it again)
  plain: { esc: (s) => defang(s), bold: (s) => defang(s), code: (s) => defang(s) },
  // the owner's own terminal (`leeway-mcp approvals`, `approve`): no markup and nothing to defang, so a URL copied from
  // the terminal stays intact (a chat channel keeps the defang above)
  cli: { esc: (s) => String(s), bold: (s) => String(s), code: (s) => String(s) },
};

// the bounds of telegram.js approvalText: a request cannot make a message unbounded. Every field is one line: a line
// break or tab in request-carried text (a summary, a reason, a merchant's text) becomes a space, so it cannot start a
// line of its own that reads like one the server wrote (telegram.js cut and rcut do the same)
const cut = (v, n) => { const t = String(v ?? '').replace(/[\r\n\t]+/g, ' '); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// `total`: the full count when the stored list was already cut (approvals.js boundedDetails *_total)
const cutList = (xs, each, k = 10, total = null) => { const n = Math.max(total ?? 0, xs?.length ?? 0); return (xs ?? []).slice(0, k).map((x) => cut(x, each)).join('; ') + (n > Math.min(k, xs?.length ?? 0) ? `; +${n - Math.min(k, xs?.length ?? 0)} more` : ''); };
const usd = (v) => (v == null ? '?' : `$${Number(v).toFixed(2)}`);

/** The approval message as lines, in format `f` (one of `formats`). `a` is the public approval (approvals.js pub). */
export function approvalLines(a, f = formats.plain) {
  const d = a.details || {};
  const asset = (xs, n, total = null) => { const shown = Math.min(8, xs.length), all = Math.max(total ?? 0, xs.length); return f.esc(cut(xs.slice(0, 8).map((x) => `${cut(x.amount, 40)} ${cut(x.symbol, 48)} (${usd(x.value_usd)})`).join(', ') + (all > shown ? `, +${all - shown} more` : ''), n)); };
  return [
    `${f.bold('Leeway · approval needed')}  ${f.code(cut(a.id, 32))}`,
    agentLine(a, f),
    f.esc(cut(a.summary, 400)),
    '',
    `Value: ${f.bold(`$${cut(a.value_usd ?? '?', 24)}`)}${a.counterparty ? `  ·  to ${f.code(cut(a.counterparty, 100))}` : ''}`,
    chainLine(a, f),
    d.out?.length ? `Out: ${asset(d.out, 300, d.out_total)}` : null,
    d.in?.length ? `In: ${asset(d.in, 300, d.in_total)}` : null,
    d.approvals?.length ? `Allowances: ${f.esc(cut(cutList(d.approvals, 160, 10, d.approvals_total), 500))}` : null,
    d.onchain ? `On-chain: ${f.esc(cut(d.onchain, 300))}` : null,
    d.risk ? `Risk: ${f.esc(cut(d.risk, 250))}${d.warnings?.length ? ` · ${f.esc(cut(cutList(d.warnings, 160, 3, d.warnings_total), 250))}` : ''}` : null,
    a.reasons?.length ? `Why: ${f.esc(cut(cutList(a.reasons, 300), 800))}` : null,
    sessionsLine(a, f),
    recapLine(a, f),
    quorumLine(a, f),
    `Expires: ${String(a.expires_at).slice(11, 16)} UTC`,
  ].filter((l) => l != null);
}

/**
 * A pending x402 request: the owner's budget sessions for its merchant (approvals.js `sessions`, read live), the same
 * line on every channel (Telegram renders it too). It says first that they did NOT cover this request (it is here
 * because it needs you; the Why line says why), so it never reads as reassurance: "Not covered by your session for this
 * merchant (see Why): S…: $0.40 of $0.50 left (2 of 5 payments left), max $0.10 per payment, ends … UTC". Null when no
 * session names the merchant.
 */
export function sessionsLine(a, f = formats.plain) {
  const ss = Array.isArray(a?.sessions) ? a.sessions.filter((s) => s && typeof s === 'object').slice(0, 3) : [];
  if (!ss.length) return null;
  return `Not covered by your ${ss.length > 1 ? 'sessions' : 'session'} for this merchant (see Why): ${f.esc(cut(ss.map(sessionLine).join('; '), 600))}`;
}

/**
 * A pending x402 request after a budget session: what that session already bought (count, total, the last items with
 * merchant, amount and time, then "+N more"), the same line on every channel (Telegram renders it too), so the owner
 * decides with that in view. Merchant labels are cleaned (sessiontext.js recapText) and
 * escaped for the channel like any request text. Null when no listed session made a payment.
 */
export function recapLine(a, f = formats.plain) {
  const t = recapFor(a);
  return t ? f.esc(cut(t, RECAP_LINE_MAX)) : null;
}

/**
 * Whether a recap line fits RECAP_LINE_MAX characters after every channel's escaping (Telegram's sanitising and
 * escaping give the Slack form: the recap holds no character it removes). One test for every surface, so a long
 * recap drops the same oldest items everywhere (sessiontext.js recapText) and reads the same on every channel, with its
 * count, total and "+N more" tail, and no channel's own cut ever applies to it.
 */
export const recapFits = (t) => Object.values(formats).every((f) => f.esc(t).length <= RECAP_LINE_MAX);
/** The recap line of approval `a`, unescaped, sized by recapFits (each surface escapes it for its own markup), or null. */
export const recapFor = (a) => approvalRecapText(a, { fits: recapFits });

/**
 * The chain or network of the request (approvals.js `chain`: the tx or swap chain, the x402 network, the chain a
 * firewall signature's typed-data domain names) and whether it is a testnet, the same line on every channel (Telegram
 * renders it too) and on the decision page, so the owner sees mainnet or testnet where the passphrase is typed. Null
 * when the request names none.
 */
export function chainLine(a, f = formats.plain) {
  const c = typeof a?.chain === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(a.chain) ? a.chain : null;
  if (!c) return null;
  const known = Object.hasOwn(CHAINS, c) ? CHAINS[c] : null;
  return `Chain: ${f.code(c)} (${known ? (known.testnet ? 'testnet' : 'mainnet') : 'not a chain Leeway knows'})`;
}

/**
 * The agent that asked, the same line on every channel (Telegram renders it too): the bound agent in multi-agent mode
 * (agent_id, agent_name), or the LEEWAY_AGENT_ID label of a single-agent server (agent_label, display only). Null when
 * the server has neither.
 */
export function agentLine(a, f = formats.plain) {
  const id = a?.agent_id ?? a?.agent_label ?? null;
  if (id == null || id === '') return null;
  return `Agent: ${f.bold(cut(a.agent_name ?? id, 64))} (${f.code(cut(id, 64))})`;
}

/**
 * Team mode (team.js): the quorum the request needs and how approvers decide, the same line on every channel (Telegram
 * renders it too, so the parity check covers it). Null outside team mode. Decision links can only deny in team mode.
 */
export function quorumLine(a, f = formats.plain) {
  if (!a?.quorum) return null;
  const rules = Array.isArray(a.quorum.rules) ? a.quorum.rules : [];
  const keyOnly = rules.some((r) => r?.via === 'key');
  return `Quorum: ${f.bold(String(a.quorum.required ?? '?'))} approver(s) · ${f.esc(cut(rules.map(formatRule).join(', '), 300))} · each approver approves with their own key (${f.code(`leeway-mcp approve ${cut(a.id, 32)} --as <approver>`)}) or their own Telegram button${keyOnly ? '; rules marked via:key count only key-signed votes' : ''}; Slack, Discord and email links can only deny`;
}

/** Lines -> comparable plain text: markup, escapes and defang removed. Used to check parity between channels. */
export function plainOf(text, kind) {
  let s = String(text).replace(/​/g, '');
  if (kind === 'telegram' || kind === 'slack') s = s.replace(/<\/?(b|code)>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  if (kind === 'slack') s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1$2').replace(/`([^`\n]*)`/g, '$1');
  if (kind === 'discord') s = s.replace(/\*\*([^\n]*?)\*\*/g, '$1').replace(/`([^`\n]*)`/g, '$1').replace(/\\(.)/g, '$1');
  return s;
}

/** Radar alerts and digests (HTML the radar already escaped) -> lines in format `f`. */
export function fromHtml(html, f = formats.plain) {
  const text = String(html).replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return text.split('\n').map((l) => f.esc(l));
}
