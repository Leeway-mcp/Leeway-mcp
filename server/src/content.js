// What an approval message says, once, for every channel: Telegram, Slack, Discord, email and the
// signed webhook all render these same lines (request, value and counterparty, assets out / in,
// allowances, risk, policy reasons, expiry), each with its own escaping. Only the markup differs.
//
// Summaries, token symbols and warnings can carry text an attacker chose (a token named
// "approve at https://…"), so every channel escapes them for its own markup, and the non-Telegram
// channels also break URLs inside them (defang) so the only clickable links in a message are the
// decision links the server adds.

const htmlEsc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
// a zero-width space after the scheme stops Slack, Discord and mail clients from linking it
export const defang = (s) => String(s).replace(/([a-z][a-z0-9+.-]*):\/\//gi, '$1:​//');

export const formats = {
  // Telegram HTML: exactly what telegram.js always sent
  telegram: { esc: htmlEsc, bold: (s) => `<b>${htmlEsc(s)}</b>`, code: (s) => `<code>${htmlEsc(s)}</code>` },
  // Slack mrkdwn: & < > are the only control characters; links need <url|text>, which escaping prevents
  slack: { esc: (s) => htmlEsc(defang(s)), bold: (s) => `*${htmlEsc(defang(s)).replace(/\*/g, '')}*`, code: (s) => `\`${htmlEsc(defang(s)).replace(/`/g, '')}\`` },
  // Discord markdown: escape every markdown character (masked links need [ ] ( )); mentions are also
  // disabled in the request (allowed_mentions)
  discord: { esc: (s) => defang(s).replace(/[\\*_~`|>[\]()#@<:-]/g, '\\$&'), bold: (s) => `**${defang(s).replace(/[\\*_~`|>[\]()#@<:-]/g, '\\$&')}**`, code: (s) => `\`${defang(s).replace(/`/g, '')}\`` },
  // plain text (email body, webhook `text`)
  plain: { esc: (s) => defang(s), bold: (s) => defang(s), code: (s) => defang(s) },
};

/** The approval message as lines, in format `f` (one of `formats`). */
export function approvalLines(a, f = formats.plain) {
  const d = a.details || {};
  const usd = (v) => (v == null ? '?' : `$${Number(v).toFixed(2)}`);
  const assets = (xs) => xs.map((x) => `${f.esc(x.amount)} ${f.esc(x.symbol)} (${usd(x.value_usd)})`).join(', ');
  return [
    `${f.bold('Leeway · approval needed')}  ${f.code(a.id)}`,
    f.esc(a.summary),
    '',
    `Value: ${f.bold(`$${a.value_usd ?? '?'}`)}${a.counterparty ? `  ·  to ${f.code(a.counterparty)}` : ''}`,
    d.out?.length ? `Out: ${assets(d.out)}` : null,
    d.in?.length ? `In: ${assets(d.in)}` : null,
    d.approvals?.length ? `Allowances: ${f.esc(d.approvals.join('; '))}` : null,
    d.risk ? `Risk: ${f.esc(d.risk)}${d.warnings?.length ? ` · ${f.esc(d.warnings.slice(0, 3).join('; '))}` : ''}` : null,
    a.reasons?.length ? `Why: ${f.esc(a.reasons.join('; '))}` : null,
    `Expires: ${String(a.expires_at).slice(11, 16)} UTC`,
  ].filter((l) => l != null);
}

/** Lines → comparable plain text: markup, escapes and defang removed. Used to check parity between channels. */
export function plainOf(text, kind) {
  let s = String(text).replace(/​/g, '');
  if (kind === 'telegram' || kind === 'slack') s = s.replace(/<\/?(b|code)>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  if (kind === 'slack') s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1$2').replace(/`([^`\n]*)`/g, '$1');
  if (kind === 'discord') s = s.replace(/\*\*([^\n]*?)\*\*/g, '$1').replace(/`([^`\n]*)`/g, '$1').replace(/\\(.)/g, '$1');
  return s;
}
