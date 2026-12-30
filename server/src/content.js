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
import { ownerTrustNow } from './probation.js';
import { printable } from './teamlog.js';

const htmlEsc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
// A zero-width space after a scheme ("https:​//") and before every dot that starts a label ("www​.host​.example/path",
// "host​.io/x") stops Slack, Discord and mail clients from linking a URL, with or without a scheme, that an attacker put
// in a summary, a token symbol or a host. Digits after a dot ("1.50") are left alone; the text reads the same.
export const defang = (s) => String(s).replace(/([a-z][a-z0-9+.-]*):\/\//gi, '$1:\u200b//').replace(/([a-z0-9-])\.(?=[a-z])/gi, '$1\u200b.');
const discordEsc = (s) => defang(s).replace(/[\\*_~`|>[\]()#@<:-]/g, '\\$&');
// inside a Slack or Discord code span a backtick would end the span, so it is written as \u0060: what the owner reads
// differs from what is sent only in that spelling, never silently. In the arguments (canonical JSON) a backslash in a
// value is always written \\, so a written \u0060 cannot be confused with one that was sent as text
const tick = (s) => s.replace(/`/g, '\\u0060');

export const formats = {
  // Telegram HTML (telegram.js renders its own message; this format exists for parity checks)
  telegram: { esc: htmlEsc, bold: (s) => `<b>${htmlEsc(s)}</b>`, code: (s) => `<code>${htmlEsc(s)}</code>` },
  // Slack mrkdwn: & < > are the only control characters; links need <url|text>, which escaping prevents
  slack: { esc: (s) => htmlEsc(defang(s)), bold: (s) => `*${htmlEsc(defang(s)).replace(/\*/g, '')}*`, code: (s) => `\`${tick(htmlEsc(defang(s)))}\`` },
  // Discord markdown: escape every markdown character (masked links need [ ] ( )); mentions are also
  // disabled in the request (allowed_mentions)
  discord: { esc: discordEsc, bold: (s) => `**${discordEsc(s)}**`, code: (s) => `\`${tick(defang(s))}\`` },
  // plain text (email body, webhook `text`, the decision page, which HTML-escapes it again)
  plain: { esc: (s) => defang(s), bold: (s) => defang(s), code: (s) => defang(s) },
  // the owner's own terminal (`leeway-mcp approvals`, `approve`): no markup and nothing to defang, so a URL copied from
  // the terminal stays intact (a chat channel keeps the defang above)
  cli: { esc: (s) => String(s), bold: (s) => String(s), code: (s) => String(s) },
};
// how much of a call's arguments each channel shows (argumentsLine): the stored text holds up to ARGS_SHOWN_MAX
// characters; Telegram (4096 per message) and Discord (2000) show less. What is not shown is counted, never silent
export const ARGS_SHOWN_MAX = 4096;
/** The label of an x402 POST body on every channel (argumentsLine; the CLI's `approvals <id>` prints it in full). */
export const BODY_LABEL = 'Body (written by the agent)';
const ARGS_SHOWN = new Map([[formats.telegram, 1500], [formats.discord, 700]]);
const utf8len = (s) => new TextEncoder().encode(s).length;

/**
 * The arguments line of an MCP spend firewall request (details.arguments: the call's canonical JSON as the gateway
 * stored it, with control, format and separator characters written as \uXXXX; details.arguments_bytes: its full size).
 * Shown on every channel whatever the risk, so the owner never decides an upstream call blind. Null for other requests.
 */
export function argumentsLine(a, f = formats.plain) {
  const d = a?.details || {};
  if (typeof d.arguments !== 'string') return null;
  const n = ARGS_SHOWN.get(f) ?? ARGS_SHOWN_MAX;
  const s = d.arguments.replace(/[\r\n\t]+/g, ' ');
  const shown = s.length > n ? s.slice(0, /[\ud800-\udbff]/.test(s[n - 1]) ? n - 1 : n) : s; // never half a surrogate pair
  const total = Math.max(Number.isSafeInteger(d.arguments_bytes) ? d.arguments_bytes : 0, utf8len(s));
  const hidden = total - utf8len(shown);
  // where the rest can be read: the stored text (a channel that shows less), or the copy the approval record keeps of a
  // longer call (details.arguments_kept bytes, up to 64 KiB) for `leeway-mcp approvals <id>`
  const kept = Number.isSafeInteger(d.arguments_kept) && d.arguments_kept > 0 ? d.arguments_kept : 0;
  const cmd = `leeway-mcp approvals${/^[0-9A-Za-z]{1,40}$/.test(String(a?.id ?? '')) ? ` ${a.id}` : ''}`;
  const where = hidden <= 0 ? '' : total - utf8len(s) <= 0 || kept >= total ? `; \`${cmd}\` shows them all` : kept > 0 ? `; \`${cmd}\` shows the first ${kept}, the rest is shown nowhere` : '';
  // an x402 POST body (details.request) is labelled as the body the agent wrote (round 2 L6), a firewall call's as arguments
  return `${a?.details?.request ? BODY_LABEL : 'Arguments'}: ${f.code(shown)}${hidden > 0 ? ` ${f.bold(`(${hidden} bytes not shown${where})`)}` : ''}`;
}

/**
 * The request line of an x402 POST (1.13, details.request: x402-post.js requestFacts, checked by approvals.js
 * boundedDetails), on every channel: the method, the body's size and content type, its full SHA-256 (what the approval
 * binds) and what the preview below does not show. Every part is server-written. Null for every other request.
 */
export function requestLine(a, f = formats.plain) {
  const r = a?.details?.request;
  if (!r || r.method !== 'POST' || !/^[0-9a-f]{64}$/.test(String(r.body_sha256 ?? ''))) return null;
  // key names come from the body (agent-written): only [A-Za-z0-9_-] (no dot, so none reads as a domain or link), in
  // code formatting on every channel and labelled as such (round 2 L1); the shapes are server-written labels
  const keys = (r.hidden_keys ?? []).filter((k) => /^[A-Za-z0-9_-]{1,32}$/.test(String(k))).slice(0, 5);
  const kinds = (r.hidden_kinds ?? []).filter((k) => /^[A-Za-z0-9 ()-]{1,48}$/.test(String(k))).slice(0, 4);
  const detail = [...(keys.length ? [`${f.esc('key names from the body: ')}${keys.map((k) => f.code(k)).join(f.esc(', '))}`] : []), ...(kinds.length ? [f.esc(`shapes: ${kinds.join(', ')}`)] : [])];
  const hides = r.preview === 'none' ? f.esc('no body preview (it could not be checked for secrets)')
    : r.hidden > 0 ? `${f.esc(`the preview hides ${r.hidden} secret-looking value${r.hidden === 1 ? '' : 's'}`)}${detail.length ? ` (${detail.join(f.esc('; '))})` : ''}` : null;
  return `Request: ${f.bold('POST')} · ${f.esc(`body ${r.body_bytes} bytes${r.content_type ? ` ${r.content_type}` : ''}`)} · sha256 ${f.code(r.body_sha256)}${hides ? ` · ${hides}` : ''}`;
}

// the bounds of telegram.js approvalText: a request cannot make a message unbounded. Every field is one line: a line
// break or tab in request-carried text (a summary, a reason, a merchant's text) becomes a space, so it cannot start a
// line of its own that reads like one the server wrote (telegram.js cut and rcut do the same)
const cut = (v, n) => { const t = String(v ?? '').replace(/[\r\n\t]+/g, ' '); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// `total`: the full count when the stored list was already cut (approvals.js boundedDetails *_total)
const cutList = (xs, each, k = 10, total = null) => { const n = Math.max(total ?? 0, xs?.length ?? 0); return (xs ?? []).slice(0, k).map((x) => cut(x, each)).join('; ') + (n > Math.min(k, xs?.length ?? 0) ? `; +${n - Math.min(k, xs?.length ?? 0)} more` : ''); };
// A reason longer than `n` keeps its "to allow …" hint (what the owner can do so the spend is not asked about again):
// the text before the hint is cut instead. reasonList: the reasons of a request as every channel shows them, each at
// most 300 characters, at most 10 (telegram.js approvalText uses the same, so every channel shows the same text)
const HINT_RE = /; to allow (?:it|them)\b[^;:(]*/;
export const reasonCut = (v, n) => {
  const t = String(v ?? '').replace(/[\r\n\t]+/g, ' ');
  const m = t.length > n ? HINT_RE.exec(t) : null;
  const hint = m ? m[0].trimEnd() : '';
  if (!m || m.index + hint.length <= n - 1 || hint.length * 2 > n) return cut(t, n);
  return `${t.slice(0, n - 1 - hint.length)}…${hint}`;
};
export const reasonList = (xs) => (xs ?? []).slice(0, 10).map((x) => reasonCut(x, 300)).join('; ') + ((xs?.length ?? 0) > 10 ? `; +${xs.length - 10} more` : '');
const usd = (v) => (v == null ? '?' : `$${Number(v).toFixed(2)}`);
/**
 * Request-carried text the owner decides on (the summary, the counterparty, the reasons and warnings: a payee name, a
 * merchant's or an agent's words) as the CLI prints it (teamlog.js printable): every control, format (bidi overrides and
 * isolates, zero-width characters, the soft hyphen), separator, private-use, unassigned and Default_Ignorable character
 * written as \uXXXX (a line break or tab becomes a space: every field is one line), before the channel's own escaping
 * and defang, so it cannot reorder or hide what the owner reads on Slack, Discord, email or the decision page, and
 * Telegram shows it instead of dropping it (red team 1.8.0, P3-2)
 */
export const shownText = (v) => printable(String(v ?? '').replace(/[\r\n\t]+/g, ' '));
/**
 * The value of a request as every channel names it: `unknown` for an MCP spend firewall call whose USD value the gateway
 * could not read or price (details.value_unknown: no amount, an asset it cannot read or price), never "$0" (red team
 * 1.8.0, P2-2), with what the limits counted when Leeway counted an asset it cannot read at one dollar a unit (round 4,
 * R4-2: never that figure as the value); otherwise the stored USD value.
 */
export const valueText = (a) => (a?.details?.value_unknown === true ? (Number.isFinite(a.details.value_counted_usd) ? `unknown (counted as $${Number(a.details.value_counted_usd).toFixed(2)} for the limits)` : 'unknown') : `$${cut(a?.value_usd ?? '?', 24)}`);

/** The approval message as lines, in format `f` (one of `formats`). `a` is the public approval (approvals.js pub). */
export function approvalLines(a, f = formats.plain) {
  const d = a.details || {};
  const asset = (xs, n, total = null) => { const shown = Math.min(8, xs.length), all = Math.max(total ?? 0, xs.length); return f.esc(cut(xs.slice(0, 8).map((x) => `${cut(x.amount, 40)} ${cut(x.symbol, 48)} (${usd(x.value_usd)})`).join(', ') + (all > shown ? `, +${all - shown} more` : ''), n)); };
  return [
    `${f.bold('Leeway · approval needed')}  ${f.code(cut(a.id, 32))}`,
    agentLine(a, f),
    f.esc(cut(shownText(a.summary), 400)),
    '',
    `Value: ${f.bold(valueText(a))}${a.counterparty ? `  ·  to ${f.code(cut(shownText(a.counterparty), 100))}` : ''}`,
    chainLine(a, f),
    d.out?.length ? `Out: ${asset(d.out, 300, d.out_total)}` : null,
    d.in?.length ? `In: ${asset(d.in, 300, d.in_total)}` : null,
    d.approvals?.length ? `Allowances: ${f.esc(cut(cutList(d.approvals, 160, 10, d.approvals_total), 500))}` : null,
    d.onchain ? `On-chain: ${f.esc(cut(d.onchain, 300))}` : null,
    requestLine(a, f),
    argumentsLine(a, f),
    d.risk ? `Risk: ${f.esc(cut(shownText(d.risk), 250))}${d.warnings?.length ? ` · ${f.esc(cut(cutList(d.warnings.map(shownText), 160, 3, d.warnings_total), 250))}` : ''}`
      : d.warnings?.length ? `Warnings: ${f.esc(cut(cutList(d.warnings.map(shownText), 160, 3, d.warnings_total), 250))}` : null,
    a.reasons?.length ? `Why: ${f.esc(cut(reasonList(a.reasons.map(shownText)), 800))}` : null,
    sessionsLine(a, f),
    recapLine(a, f),
    quorumLine(a, f),
    ownerTrustLine(f),
    `Expires: ${String(a.expires_at).slice(11, 16)} UTC`,
  ].filter((l) => l != null);
}

/**
 * Who the owner is, on every approval card (1.9.0, ownertrust.js), when it is not a confirmed owner key: "Owner key:
 * unconfirmed (probation) ..." or "Owner: self-declared ...". Null for a confirmed key and without an owner key.
 */
export function ownerTrustLine(f = formats.plain) {
  const t = ownerTrustNow();
  if (!t || t.label === 'confirmed' || t.label === 'none') return null;
  if (t.label === 'self-declared') return `Owner: ${f.bold('self-declared')} (${f.code('LEEWAY_OWNER=self')}): the agent may be its own owner`;
  return t.probation
    ? `Owner key: ${f.bold('unconfirmed (probation)')}: approving with it counts only within the limits in force; ${t.confirm_in === 'telegram' ? 'confirm the key in the Telegram owner chat (anchored before it appeared)' : 'nothing on this machine can confirm it (docs/AGENT_PROOF.md)'}`
    : `Owner key: ${f.bold('unconfirmed')}: nothing confirmed that a person created it`;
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
