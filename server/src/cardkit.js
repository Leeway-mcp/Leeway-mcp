// Shared pieces of Leeway's MCP Apps views (card.js: the approval card; budgetcard.js: the budget card): the text
// cleaning every field goes through, the hash helper for the CSP, and one stylesheet both views pin by hash.
//
// The look: Leeway's dark base (#07070b) with the gold gradient (#fff2c4 -> #e7b94f -> #8a5a17), Instrument Sans and
// JetBrains Mono when the user has them installed, the system fonts otherwise. Nothing is fetched: no @font-face, no
// @import, no url(). A host that says its theme is light (ui/initialize hostContext.theme, or
// ui/notifications/host-context-changed) gets the light variant: the view adds the class `light` to its root element.
// Without a theme from the host the card stays dark. Progress bars are classes in 5 % steps (p0..p20), so the page
// needs no inline style attribute (the CSP pins the one <style> element by hash and allows nothing else).
import crypto from 'node:crypto';

// Request text can carry what an attacker chose (a token symbol, a merchant host, a summary, a memo). Every control,
// format (zero-width, bidi overrides, tags), private-use, unassigned, surrogate and line or paragraph separator code
// point is replaced, plus the invisible letters and marks fonts draw as nothing (Hangul fillers, variation selectors,
// the combining grapheme joiner, Mongolian free variation selectors, the braille blank, musical formatting, the object
// replacement character). Fields are bounded like the notifications (content.js) and rendered as text only.
const BS = String.fromCharCode(92);
const cps = [0x00ad, 0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, [0x180b, 0x180f], 0x2800, 0x3164, [0xfe00, 0xfe0f], 0xffa0, 0xfffc, [0x1d173, 0x1d17a], [0xe0000, 0xe007f], [0xe0100, 0xe01ef]]
  .map((x) => (Array.isArray(x) ? `${String.fromCodePoint(x[0])}-${String.fromCodePoint(x[1])}` : String.fromCodePoint(x))).join('');
const STRIP = new RegExp(`[${['Cc', 'Cf', 'Co', 'Cn', 'Cs', 'Zl', 'Zp'].map((c) => `${BS}p{${c}}`).join('')}${cps}]`, 'gu');
export const cardText = (v, n) => { const s = String(v ?? '').replace(STRIP, ' ').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
export const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
export const list = (xs, k, n) => (Array.isArray(xs) ? xs.slice(0, k).map((x) => cardText(x, n)).filter(Boolean) : []);
export const iso = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
export const sha256 = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;

/** The view CSP: the one inline script and style by hash, nothing from the network, no frames, forms or plugins. */
export const viewCsp = (script, style) => `default-src 'none'; script-src ${sha256(script)}; style-src ${sha256(style)}; img-src 'none'; font-src 'none'; connect-src 'none'; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'`;

/**
 * Resource `_meta.ui`: every CSP domain list empty (the host's most restrictive policy: no network, no remote assets,
 * no frames, base-uri 'self'), no permissions (camera, microphone, geolocation, clipboard), and the card draws its
 * own border. No `domain`: a local stdio server has no URL a host could derive a sandbox origin from.
 */
export const VIEW_RESOURCE_UI = Object.freeze({ csp: Object.freeze({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }), prefersBorder: false });

/** The full HTML document of a view: CSP meta first, then the style, then the script. */
export const viewHtml = ({ title, script, style }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${viewCsp(script, style)}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>${style}</style>
</head>
<body>
<main id="root" class="card" aria-live="polite"></main>
<script>${script}</script>
</body>
</html>
`;

const steps = Array.from({ length: 21 }, (_, i) => `.p${i}{width:${i * 5}%}`).join('');
const SANS = '"Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif';
const MONO = '"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace';

/** One stylesheet for every Leeway view (dark by default, `.card.light` for a light host). */
export const STYLE = `.card{--bg:#07070b;--panel:#0f0f17;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.15);--text:#f4f1ea;--muted:#b3aea3;--dim:#949099;--gold:#e7b94f;--goldtext:#f0cc74;--ink:#1a1205;--up:#3ddc84;--down:#ff8080;--warn:#f5c26b;--track:rgba(255,255,255,.08);--grad:linear-gradient(135deg,#fff2c4 0%,#e7b94f 48%,#8a5a17 100%);--wordmark:linear-gradient(180deg,#fff2c4,#e7b94f 55%,#b98228)}
.card.light{--bg:#fdfcf9;--panel:#f4f1ea;--line:rgba(26,18,5,.09);--line2:rgba(26,18,5,.18);--text:#17130c;--muted:#4f4a40;--dim:#665f53;--gold:#b07a1f;--goldtext:#7a4f12;--up:#127541;--down:#b42318;--warn:#8a5a00;--track:rgba(26,18,5,.08);--grad:linear-gradient(135deg,#e7b94f 0%,#b07a1f 50%,#8a5a17 100%);--wordmark:linear-gradient(180deg,#b07a1f,#8a5a17)}
*{box-sizing:border-box}html,body{margin:0;background:transparent}
body{font:13.5px/1.5 ${SANS};-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.card{position:relative;overflow:hidden;background:var(--bg);color:var(--text);border:1px solid var(--line2);border-radius:12px;padding:15px 16px 12px;max-width:680px}
.card::before{content:"";position:absolute;left:0;right:0;top:0;height:2px;background:var(--grad)}
.head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mark{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:6px;background:var(--grad);color:#1a1205;font:800 12px/1 ${SANS}}
.brand{font:700 11px/1 ${MONO};letter-spacing:.18em;text-transform:uppercase;color:var(--gold);background:var(--wordmark);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.kind{font-size:12px;color:var(--dim)}
.badge{font:600 10.5px/1 ${MONO};padding:4px 8px;border-radius:999px;border:1px solid var(--line2);text-transform:uppercase;letter-spacing:.07em;color:var(--muted);white-space:nowrap}
.badge.pending{color:var(--goldtext);border-color:var(--gold)}
.badge.approved,.badge.active,.badge.sent,.badge.paid,.badge.ok{color:var(--up);border-color:var(--up)}
.badge.used{color:var(--muted);border-color:var(--line2)}
.badge.denied,.badge.expired,.badge.blocked,.badge.error,.badge.used_up,.badge.ended,.badge.bad{color:var(--down);border-color:var(--down)}
.id{margin-left:auto;font:11.5px/1 ${MONO};color:var(--dim)}
h1{font-size:15px;line-height:1.3;font-weight:650;margin:10px 0 2px;letter-spacing:-.005em}
h2{font-size:10.5px;text-transform:uppercase;letter-spacing:.1em;color:var(--dim);margin:0 0 6px;font-weight:650}
.hero{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin:6px 0 4px}
.big{font:700 24px/1.1 ${SANS};letter-spacing:-.01em;color:var(--goldtext);font-variant-numeric:tabular-nums}
.big.unknown{color:var(--warn);font-size:16px}
.sub{color:var(--muted);font-size:12.5px}
.summary{color:var(--muted);margin:0 0 10px;overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 14px;margin:0;padding:10px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
dt{color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.06em;padding-top:2px}
dd{margin:0;overflow-wrap:anywhere;unicode-bidi:isolate}
li,span,code,.summary{unicode-bidi:isolate}
.more{color:var(--warn);font-size:12px}
.amount{font-weight:650;color:var(--goldtext);font-variant-numeric:tabular-nums}
.mono{font-family:${MONO};font-size:12px}
.risk{color:var(--warn)}
.okc{color:var(--up)}
.badc{color:var(--down)}
ul{margin:0;padding-left:18px}
.steps{display:flex;gap:4px;margin:10px 0 8px}
.step{flex:1;min-width:0}
.step .bar{height:3px}
.step .fill{width:0}
.step .lbl{display:block;margin-top:4px;font-size:10.5px;letter-spacing:.04em;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.step.done .fill,.step.now .fill{width:100%}
.step.done .fill{background:var(--gold)}
.step.now .fill{background:var(--grad)}
.step.now .lbl{color:var(--goldtext);font-weight:600}
.step.done .lbl{color:var(--muted)}
.step.bad .fill{width:100%;background:var(--down)}
.step.bad .lbl{color:var(--down);font-weight:600}
.bar{position:relative;height:6px;border-radius:999px;background:var(--track);overflow:hidden}
.fill{display:block;height:100%;border-radius:999px;background:var(--grad)}
.fill.hot{background:var(--warn)}
.fill.over{background:var(--down)}
${steps}
.meter{margin:8px 0 12px}
.meterhead{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:6px}
.meterhead .left{font-size:12.5px;color:var(--muted)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin:0 0 12px}
.kpi{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px 10px;min-width:0}
.kpi .k{display:block;font-size:10.5px;text-transform:uppercase;letter-spacing:.07em;color:var(--dim)}
.kpi .v{display:block;font:600 14px/1.35 ${SANS};font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.section{margin:0 0 12px}
.sess{padding:8px 0;border-top:1px solid var(--line)}
.sess:first-of-type{border-top:0;padding-top:2px}
.sesshead{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:5px}
.sesshead .mono{color:var(--text)}
.small{font-size:11.5px;color:var(--dim);margin:4px 0 0}
.sess .small{margin-top:6px}
.rows{display:grid;grid-template-columns:auto 1fr auto;gap:4px 12px;align-items:baseline}
.rows .t{font:11.5px/1.4 ${MONO};color:var(--dim)}
.rows .c{overflow-wrap:anywhere;unicode-bidi:isolate}
.rows .u{font-variant-numeric:tabular-nums;font-weight:600;text-align:right}
.via{display:inline-block;margin-left:6px;font:10px/1 ${MONO};letter-spacing:.06em;text-transform:uppercase;color:var(--dim);border:1px solid var(--line);border-radius:4px;padding:2px 4px}
.ledger{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--panel);font-size:12.5px}
.ledger .tick{font-weight:700}
.panel{margin-top:12px;padding:10px 12px;border-radius:10px;border:1px solid var(--gold);background:var(--panel)}
.panel .terms{font-weight:600;margin:4px 0 8px;overflow-wrap:anywhere}
.decide{margin-top:12px}
.line{margin:4px 0;color:var(--muted)}
code{font:12px ${MONO};color:var(--goldtext);background:var(--panel);border:1px solid var(--line);border-radius:4px;padding:1px 5px;margin-left:6px;overflow-wrap:anywhere}
code.block{display:block;margin:6px 0 0;padding:7px 9px;white-space:pre-wrap;user-select:all}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
button{font-family:inherit;font-weight:650;font-size:13px;line-height:1;padding:9px 14px;border-radius:7px;border:1px solid var(--line2);background:var(--panel);color:var(--text);cursor:pointer}
button.primary{background:var(--grad);color:#1a1205;border-color:transparent}
button:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
button[disabled]{opacity:.5;cursor:default}
.note{margin:12px 0 0;font-size:11.5px;color:var(--dim)}
.status{margin:6px 0 0;font-size:12px;color:var(--dim);overflow-wrap:anywhere}
@media (max-width:440px){dl{grid-template-columns:1fr;gap:2px}dt{padding-top:6px}.id{margin-left:0}.rows{grid-template-columns:1fr auto}.rows .t{grid-column:1/-1}}
@media (prefers-reduced-motion:no-preference){.fill{transition:width .4s ease}}`;

/**
 * The theme half of a view's script (ES5, inlined into each view): reads `theme` from the host context of
 * ui/initialize and of ui/notifications/host-context-changed, and sets the class of the root element. Only the two
 * spec values count; anything else keeps the current theme.
 */
export const THEME_JS = `var theme = 'dark';
function applyTheme(ctx) {
  var t = ctx && typeof ctx === 'object' ? ctx.theme : null;
  if (t !== 'light' && t !== 'dark') return;
  theme = t;
  root.className = 'card' + (theme === 'light' ? ' light' : '');
}`;
