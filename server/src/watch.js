// `leeway-mcp watch` (docs/WATCH.md): a live, read-only view of the decisions in the hash-chained ledger: what was paid,
// parked for the owner, denied or refused by the stop switch, with the amount, the merchant, what let it through (the
// policy, a session, a grant, a mandate or an owner approval), what is left of today's budget, and whether spending is
// stopped. It follows new entries as other Leeway processes write them (fs.watch on the ledger's folder, debounced, plus
// a poll, so it works on Windows, Linux and macOS, network shares included).
//
// Read-only by construction: it reads the ledger through policy.js ledgerLive (the incremental verifier the spend radar
// uses: every line chain-checked once, rewrites caught), spendStop and agentBudget, none of which takes the ledger lock or
// writes. The one path in those that could write (importing a pre-0.6 ledger.json into an empty ledger.jsonl) is never
// reached: with an empty log next to such a file, watch says so and reads nothing. It prints no calldata, no arguments,
// no keys: an MCP call shows only its upstream, tool and amount; strings from the ledger are stripped of control and
// direction characters before they reach the terminal, and --json output is ASCII.
import fs from 'node:fs';
import path from 'node:path';
import { ledgerLive, ledgerPaths, spendStop, agentBudget, policy, stopReasonLabel } from './policy.js';

const USAGE = 'usage: leeway-mcp watch [--json] [--since <N>m|<N>h|<N>d|today|all] [--no-color] [--no-follow]';
const POLL_MS = 500, DEBOUNCE_MS = 60;

/** Parses --since: a duration back from now, `today` (since 00:00 UTC, the budget's day) or `all`. Returns ms since epoch, or null. */
export function sinceOf(v, now = Date.now()) {
  if (v == null || v === 'today') return Date.parse(new Date(now).toISOString().slice(0, 10) + 'T00:00:00Z');
  if (v === 'all') return 0;
  const m = /^(\d{1,6})(s|m|h|d)$/.exec(String(v).trim());
  if (!m) return null;
  return now - Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]];
}

// what reaches the terminal from the ledger: no control, C1, zero-width or bidi characters (a crafted memo or merchant
// name must not move the cursor, recolour the screen or reorder the line)
// (and red team 1.9.0 pass 3: no other invisible format character, and no blank-looking filler that is not white space,
// such as U+3164 or U+2800, which would let a string carry its own column layout)
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]|\p{Cf}/gu, ' ').replace(/[\u115f\u1160\u2800\u3164\uffa0]/g, ' ').replace(/\s+/g, ' ').trim();
const asciiJson = (o) => JSON.stringify(o).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const round2 = (n) => Math.round(n * 100) / 100;
const usd = (n) => (n == null || !Number.isFinite(Number(n)) ? '' : `$${Number(n).toFixed(2)}`);
const limitText = (n) => (Number.isInteger(n) ? `$${n}` : usd(n));
const shortAddr = (s) => (/^0x[0-9a-fA-F]{40}$/.test(s) ? `${s.slice(0, 6)}…${s.slice(-4)}` : s);
const timeOf = (iso) => (typeof iso === 'string' && iso.length >= 19 ? iso.slice(11, 19) : '--:--:--');

const isSpend = (e) => typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used');
const STOP_RE = /^spending is stopped/;

/** What an entry means for the watch view, or null for bookkeeping it does not show. */
export function eventOf(e) {
  if (!e || typeof e !== 'object') return null;
  const base = { seq: e.seq, at: e.at, ...(e.agentId != null && { agent: clean(e.agentId) }) };
  const via = e.tool === 'mcp_upstream' && e.upstream ? `${clean(e.upstream)}/${clean(e.mcpTool ?? '?')}` : e.tool ? clean(e.tool) : (/^(tx|swap|x402|mpp)\b/.exec(e.memo ?? '')?.[1] ?? null);
  const merchant = clean(e.counterparty ?? '') || null;
  if (isSpend(e)) {
    // what let it through: the ledger's own field (approvedBy), or the session, grant, mandate or approval it carries
    const by = e.session ? `session ${clean(e.session)}` : e.grant ? `grant ${clean(e.grant)}` : e.mandate ? `mandate ${clean(e.mandate)}` : e.approval ? `approval ${clean(e.approval)}` : clean(e.approvedBy ?? 'policy') || 'policy';
    return { ...base, status: 'paid', usd: round2(e.valueUsd), merchant, via, by, ...(e.session && { session: clean(e.session) }) };
  }
  const usdOf = typeof e.usd === 'number' ? round2(e.usd) : null;
  const reason = Array.isArray(e.reasons) && e.reasons.length ? clean(e.reasons[0]) : null;
  const more = e.aggregate || (Number.isInteger(e.dropped) && e.dropped > 0) ? { aggregated: (e.aggregate ? 0 : 1) + (Number(e.dropped) || 0) } : {};
  switch (e.kind) {
    case 'approval_requested':
      return { ...base, status: 'parked', usd: usdOf, merchant, via, by: e.approval ? `owner ${clean(e.approval)}` : 'owner', reason, ...more };
    case 'policy_denied': {
      const stopped = (e.reasons ?? []).some((r) => STOP_RE.test(String(r)));
      return { ...base, status: stopped ? 'stopped' : 'denied', usd: usdOf, merchant, via, reason: stopped ? 'spending is stopped' : reason, ...more };
    }
    case 'approval_decided':
      return { ...base, status: e.decision === 'approve' ? 'approved' : 'rejected', merchant, by: `owner (${clean(e.by ?? 'owner')})`, approval: clean(e.approval) };
    case 'spend_stop':
      return { ...base, status: 'stop', by: clean(e.by ?? 'unknown'), reason: clean(e.reason ?? '') || null, ...(e.reason && { reasonBy: clean(e.by ?? 'unknown') }), ...(e.by === 'breaker' && e.breaker && typeof e.breaker === 'object' && { breaker: true }), ...(e.until && { until: e.until }) };
    case 'spend_resume':
      return { ...base, status: 'resume', by: clean(e.by ?? 'unknown'), upTo: e.upTo, signed: e.proof?.via ?? null };
    case 'radar_pause':
      return { ...base, status: 'radar_pause', reason: clean((e.rules ?? []).join(', ')) || null };
    default:
      return null;
  }
}

/* ---------------- text rendering ---------------- */
const STYLE = {
  paid: { label: 'PAID', mark: '●', color: '32' },
  parked: { label: 'PARKED', mark: '◐', color: '33' },
  denied: { label: 'DENIED', mark: '✕', color: '31' },
  stopped: { label: 'STOPPED', mark: '■', color: '1;31' },
  approved: { label: 'APPROVED', mark: '✓', color: '36' },
  rejected: { label: 'REJECTED', mark: '✕', color: '35' },
  radar_pause: { label: 'RADAR', mark: '◆', color: '35' },
};
const GOLD = '38;5;179';

function painter(color) {
  const c = (code, s) => (color && s ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { c, bold: (s) => c('1', s), dim: (s) => c('2', s), gold: (s) => c(GOLD, s) };
}
// Columns a character takes in a terminal (red team 1.9.0 pass 3): East Asian wide and fullwidth characters and most
// emoji take two, combining marks none. Counting code points instead let a string of wide characters overflow its
// column: the terminal wrapped the row, and the wrapped part, starting at column 0, read as a row of its own (a fake
// "SPENDING STOPPED" line under a denial). Every cell and reason is cut by this width, so no row is wider than the layout.
const WIDE = /[\u1100-\u115f\u231a\u231b\u2329\u232a\u23e9-\u23ec\u23f0\u23f3\u25fd\u25fe\u2614\u2615\u2648-\u2653\u267f\u2693\u26a1\u26aa\u26ab\u26bd\u26be\u26c4\u26c5\u26ce\u26d4\u26ea\u26f2\u26f3\u26f5\u26fa\u26fd\u2705\u270a\u270b\u2728\u274c\u274e\u2753-\u2755\u2757\u2795-\u2797\u27b0\u27bf\u2b1b\u2b1c\u2b50\u2b55\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18cff}\u{1b000}-\u{1b2ff}\u{1f004}\u{1f0cf}\u{1f18e}\u{1f191}-\u{1f19a}\u{1f200}-\u{1f2ff}\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f7e0}-\u{1f7eb}\u{1f90c}-\u{1f9ff}\u{1fa70}-\u{1faff}\u{20000}-\u{3fffd}]/u;
const ZERO = /[\p{Mn}\p{Me}\u1160-\u11ff\u200b]/u;
const cw = (c) => (ZERO.test(c) ? 0 : WIDE.test(c) ? 2 : 1);
export const width = (s) => { let w = 0; for (const c of String(s)) w += cw(c); return w; };
// the longest start of s that fits in n columns, with "…" when it was cut
const fit = (s, n) => {
  if (width(s) <= n) return s;
  let out = '', w = 0;
  for (const c of s) { const k = cw(c); if (w + k > n - 1) break; out += c; w += k; }
  return `${out}…`;
};
const pad = (s, n) => { s = fit(String(s), n); return s + ' '.repeat(Math.max(0, n - width(s))); };
const padL = (s, n) => { s = fit(String(s), n); const w = width(s); return w >= n ? s : ' '.repeat(n - w) + s; };

/** The column layout for a terminal of `cols` columns. */
export function layout(cols = 100) {
  if (cols >= 118) return { time: 8, status: 10, amount: 9, merchant: 22, via: 24, by: 18, left: 13, cols };
  if (cols >= 102) return { time: 8, status: 10, amount: 9, merchant: 15, via: 18, by: 16, left: 13, cols };
  if (cols >= 86) return { time: 8, status: 10, amount: 9, merchant: 18, via: 0, by: 16, left: 13, cols };
  return { time: 8, status: 10, amount: 9, merchant: 11, via: 0, by: 10, left: 13, cols }; // 72 columns in all
}
// an id in the text view: its first 8 characters (the JSON lines carry it whole)
const shortId = (s) => s.replace(/\b([A-Z][0-9A-F]{7}|[0-9A-F]{8})[0-9A-F]{4,}\b/g, '$1');
const cut = (s, n) => fit(String(s), n);
// s in pieces of at most n columns each, at most `max` pieces (the last one cut with "…" when more is left)
function chunks(s, n, max) {
  const out = [];
  let cur = '', w = 0;
  for (const c of String(s)) {
    const k = cw(c);
    if (w + k > n) { out.push(cur); cur = ''; w = 0; if (out.length === max) break; }
    cur += c; w += k;
  }
  if (out.length < max) { if (cur) out.push(cur); } else {
    const last = [...out[max - 1]];
    while (last.length && width(last.join('')) > n - 1) last.pop();
    out[max - 1] = `${last.join('')}…`;
  }
  return out;
}

export function headerLines({ file, color, cols, since }) {
  const p = painter(color), L = layout(cols);
  const rule = p.dim('─'.repeat(Math.min(cols, L.time + L.status + L.amount + L.merchant + (L.via ? L.via + 2 : 0) + L.by + L.left + 8)));
  const cells = [pad('UTC', L.time), pad('STATUS', L.status), padL('AMOUNT', L.amount), pad('MERCHANT', L.merchant), ...(L.via ? [pad('VIA', L.via)] : []), pad('BY', L.by), 'LEFT TODAY'];
  return [
    `${p.gold(p.bold(' LEEWAY'))} ${p.dim('·')} ${p.bold('watch')}   ${p.dim(`ledger ${clean(file)} · from ${since}`)}`,
    rule,
    ` ${p.dim(cells.join('  '))}`,
    rule,
  ];
}

/** One event as a terminal row (two for a parked or denied one with a reason, on a wide enough terminal). */
export function rowOf(ev, { color, cols, left }) {
  const p = painter(color), L = layout(cols);
  const t = p.dim(pad(timeOf(ev.at), L.time));
  if (ev.status === 'stop') {
    // the reason is the stopper's own text (an agent can stop too): labelled as theirs (red team R2-9)
    const until = typeof ev.until === 'string' && ev.until.length >= 16 ? `  (lifts itself at ${clean(ev.until.slice(11, 16))} UTC)` : '';
    // one label per author, as stop --status and doctor show it (policy.js stopReasonLabel): the agent's (P4-2), the
    // circuit breaker's own (Leeway's: P3-3), anyone else's words
    const why = ev.reason ? stopReasonLabel({ by: ev.by, reason: ev.reason, breaker: ev.breaker === true }) : '';
    const one = ` ■ SPENDING STOPPED by ${ev.by}${why ? `, ${why}` : ''}${until} `;
    const indent = 1 + L.time + 2;
    if (indent + width(one) <= cols) return [` ${t}  ${color ? p.c('1;97;41', one) : one.trim()}`];
    // too long for one terminal line: the banner, then the reason on indented lines of its own, never wrapped by the
    // terminal to column 0 (where its text would read as a row; red team 1.9.0 pass 3)
    const head = ` ■ SPENDING STOPPED by ${fit(ev.by, Math.max(10, cols - indent - 40))}${until} `;
    const out = [` ${t}  ${color ? p.c('1;97;41', head) : head.trim()}`];
    const room = Math.max(20, cols - indent - 3);
    const parts = chunks(why, room, 4);
    parts.forEach((x, i) => out.push(`${' '.repeat(indent)}${p.dim(`${i ? ' ' : '└'} ${x}`)}`));
    return out;
  }
  if (ev.status === 'resume') {
    const text = ` ▶ RESUMED by ${ev.by}${ev.signed ? ` (signed: ${ev.signed} key)`.replace('telegram key', 'Telegram owner chat') : ''} `;
    return [` ${t}  ${color ? p.c('1;30;42', text) : text.trim()}`];
  }
  const st = STYLE[ev.status] ?? { label: ev.status.toUpperCase(), mark: '·', color: '37' };
  const status = p.c(st.color, pad(`${st.mark} ${st.label}`, L.status));
  const amount = ev.usd == null ? padL('', L.amount) : padL(usd(ev.usd), L.amount);
  const merchant = pad(shortAddr(ev.merchant ?? (ev.approval ? `request ${ev.approval}` : '')), L.merchant);
  const via = L.via ? pad(ev.via ?? '', L.via) : null;
  const by = pad(shortId(ev.by ?? ''), L.by);
  const leftText = left ? `${usd(left.remainingUsd)} / ${limitText(left.limitUsd)}` : '';
  const leftCell = left ? (left.remainingUsd <= 0 ? p.c('31', leftText) : left.remainingUsd < left.limitUsd * 0.25 ? p.c('33', leftText) : leftText) : '';
  const row = ` ${t}  ${status}  ${ev.status === 'paid' ? p.bold(amount) : amount}  ${merchant}  ${via != null ? `${p.dim(via)}  ` : ''}${p.dim(by)}  ${leftCell}`.replace(/\s+$/, '');
  const out = [row];
  const why = ev.status === 'stopped' ? null : ev.reason;
  if (why && (ev.status === 'parked' || ev.status === 'denied' || ev.status === 'radar_pause')) {
    const indent = 1 + L.time + 2;
    out.push(`${' '.repeat(indent)}${p.dim(`└ ${cut(why, Math.max(20, cols - indent - 3))}`)}`);
  }
  if (ev.aggregated > 1) out.push(`${' '.repeat(1 + L.time + 2)}${p.dim(`└ ${ev.aggregated} such events (rate-limited in the ledger)`)}`);
  return out;
}

/** The status line: the budget bar, what is left today, and the stop state. */
export function statusLine(s, { color, cols }) {
  const p = painter(color);
  if (s.chain && !s.chain.ok) return ` ${p.c('1;97;41', ` ✕ LEDGER ${s.chain.rewound ? 'WENT BACKWARDS' : 'FAILS VERIFICATION'} `)} ${p.c('31', cut(`${s.chain.error ?? ''}: every Leeway process refuses spending until the owner checks it`, Math.max(20, cols - 30)))}`;
  const b = s.budget;
  let bar = '';
  if (b && b.limitUsd > 0) {
    const n = 20, used = Math.max(0, Math.min(n, Math.round((b.spentUsd / b.limitUsd) * n)));
    const tone = b.remainingUsd <= 0 ? '31' : b.remainingUsd < b.limitUsd * 0.25 ? '33' : '32';
    bar = `${p.c(tone, '█'.repeat(used))}${p.dim('░'.repeat(n - used))}`;
    if (!color) bar = `[${'#'.repeat(used)}${'.'.repeat(n - used)}]`;
  }
  const money = b ? `${usd(b.spentUsd)} of ${limitText(b.limitUsd)} spent today · ${p.bold(usd(b.remainingUsd))} left${b.atRiskUsd ? ` · ${usd(b.atRiskUsd)} held` : ''}` : 'budget unknown';
  const stop = s.stop?.unverifiedResume
    ? (color ? p.c('1;30;43', ` ◐ STOPPED HERE · UNVERIFIED RESUME seq ${s.stop.unverifiedResume.seq} `) : `STOPPED HERE, UNVERIFIED RESUME seq ${s.stop.unverifiedResume.seq} (other processes may be paying)`)
    : s.stop
    ? (color ? p.c('1;97;41', ` ■ STOPPED since ${s.stop.since.slice(11, 16)} UTC by ${clean(s.stop.by)} `) : `STOPPED since ${s.stop.since.slice(11, 16)} UTC by ${clean(s.stop.by)}`)
    : p.c('32', '● spending live');
  const chain = s.chain?.ok ? p.dim(`· hash chain ✓ ${s.chain.entries} entries`) : '';
  return ` ${bar} ${money}   ${stop} ${chain}`.replace(/\s+$/, '');
}

/* ---------------- the watcher ---------------- */

/**
 * Runs `leeway-mcp watch`. `out`: where rows go (process.stdout); returns a promise that settles when it stops (--no-follow:
 * after the history; otherwise on SIGINT / SIGTERM or `opts.signal`).
 */
export async function watchMain(argv, { out = process.stdout, err = process.stderr, env = process.env, signal = null } = {}) {
  const known = new Set(['--json', '--no-color', '--no-follow', '--since']);
  for (let i = 0; i < argv.length; i++) {
    if (!known.has(argv[i])) { err.write(`unknown option ${clean(argv[i])}\n${USAGE}\n`); return 2; }
    if (argv[i] === '--since') i++;
  }
  const JSON_OUT = argv.includes('--json');
  const follow = !argv.includes('--no-follow');
  const si = argv.indexOf('--since');
  const sinceArg = si >= 0 ? argv[si + 1] : undefined;
  if (si >= 0 && (sinceArg == null || sinceArg.startsWith('--'))) { err.write(`--since needs a value\n${USAGE}\n`); return 2; }
  const since = sinceOf(sinceArg);
  if (since == null) { err.write(`--since: use <N>s, <N>m, <N>h, <N>d, today or all (got ${clean(sinceArg)})\n${USAGE}\n`); return 2; }
  const color = !JSON_OUT && !argv.includes('--no-color') && !env.NO_COLOR && Boolean(out.isTTY) && env.TERM !== 'dumb';
  const tty = Boolean(out.isTTY) && !JSON_OUT;
  const cols = Math.max(72, Math.min(160, Number(out.columns) || 100));
  const { log: file, legacy } = ledgerPaths();
  const write = (s) => out.write(s);
  const emit = (o) => write(asciiJson({ v: 1, ...o }) + '\n');

  // running totals per UTC day from every verified spend (the LEFT TODAY column: settled spends through that entry)
  const daySpent = new Map();
  let seen = 0, gen = null, headOfLast = null, lastSeq = 0, entries = 0;
  let lastStatusKey = null, footerShown = false, lastStatus = null, lastLine = null;
  const limitUsd = () => Number(policy.dailyLimitUsd) || 0;

  const legacyOnly = () => {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* no log yet */ }
    if (size > 0) return false;
    try { return fs.statSync(legacy).size > 0; } catch { return false; }
  };

  function readStatus() {
    if (legacyOnly()) return { chain: { ok: false, error: `only a pre-0.6 ${path.basename(legacy)}: start the server once so it imports it`, rewound: false }, stop: null, budget: null };
    let stop = null, b = null;
    try { stop = spendStop(); } catch { /* shown through the chain state */ }
    try { b = agentBudget(null); } catch { /* an unreadable ledger: the chain line says why */ }
    // from the ledger alone: what settled today plus what open reservations still hold (authorized maximums). A claim
    // in flight for a split second (reserveSpend, released when its spend is written) is left out, so a read between
    // the spend's entry and the claim's release never counts the same payment twice
    const limit = b ? Number(b.treasury?.dailyLimitUsd ?? b.dailyLimitUsd) || 0 : 0;
    const spent = b ? round2((Number(b.settledTodayUsd) || 0) + (Number(b.atRiskUsd) || 0)) : 0;
    const budget = b ? { day: b.day, spentUsd: spent, limitUsd: limit, remainingUsd: round2(Math.max(0, limit - spent)), atRiskUsd: round2(b.atRiskUsd ?? 0) } : null;
    return { stop, budget };
  }

  function clearFooter() { if (tty && footerShown) { write('\r\x1b[2K'); footerShown = false; } }
  function showStatus(s, force = false) {
    lastStatus = s;
    // what the status says (the entry count aside): a status line or JSON status event only when it changes
    const key = JSON.stringify([s.chain?.ok ?? null, s.chain?.error ?? null, s.stop && [s.stop.seq, s.stop.since, s.stop.by, s.stop.unverifiedResume?.seq ?? null], s.budget]);
    const changed = key !== lastStatusKey;
    lastStatusKey = key;
    if (JSON_OUT) {
      if (changed) emit({ type: 'status', at: new Date().toISOString(), chain: s.chain, stopped: Boolean(s.stop), ...(s.stop && { stop: { since: s.stop.since, by: clean(s.stop.by), reason: clean(s.stop.reason ?? '') || null, until: s.stop.until ?? null, seq: s.stop.seq, ...(s.stop.unverifiedResume && { unverifiedResume: s.stop.unverifiedResume }) } }), budget: s.budget });
      return;
    }
    const line = statusLine(s, { color, cols });
    if (tty) { if (force || changed || !footerShown || line !== lastLine) { clearFooter(); write(line); footerShown = true; lastLine = line; } } else if (changed) write(line + '\n');
  }

  function tick() {
    if (legacyOnly()) { showStatus({ ...readStatus() }); return; }
    let L;
    try { L = ledgerLive(); } catch (e) { showStatus({ chain: { ok: false, error: `the ledger cannot be read (${clean(e.code ?? e.message)})` }, stop: null, budget: null }); return; }
    if (!L.ok) { showStatus({ chain: { ok: false, error: clean(L.error), firstBadSeq: L.firstBadSeq ?? null, rewound: false }, stop: null, budget: null }); return; }
    let fresh = [];
    try {
      if (gen !== L.gen) {
        // the cache started over (first read, or the file was rewritten): read it all, show only what was not shown
        const all = L.entriesFrom(0);
        if (all.length && headOfLast && !all.some((e) => e.seq === lastSeq && e.hash === headOfLast)) {
          // a different ledger at this path (cut back, rebuilt or replaced): start the day totals again
          daySpent.clear(); lastSeq = 0; headOfLast = null;
          if (JSON_OUT) emit({ type: 'notice', at: new Date().toISOString(), notice: 'ledger replaced or cut back: reading it again' });
          else { clearFooter(); write(` ${painter(color).dim('── the ledger was replaced or cut back: reading it again ──')}\n`); }
          for (const e of all) fresh.push([e, note(e)]);
        } else {
          for (const e of all.filter((x) => x.seq > lastSeq)) fresh.push([e, note(e)]);
        }
        gen = L.gen; seen = L.n;
      } else if (L.n > seen) {
        for (const e of L.entriesFrom(seen)) if (e.seq > lastSeq) fresh.push([e, note(e)]);
        seen = L.n;
      }
    } catch {
      gen = null; // the file changed under the read: the next tick reads it again
      return;
    }
    entries = L.n;
    const st = readStatus();
    const status = { chain: L.rewind?.rewound ? { ok: false, rewound: true, error: clean(L.rewind.detail ?? 'the ledger went backwards') } : { ok: true, entries }, ...st };
    let printed = false;
    for (const [e, after] of fresh) {
      if (Date.parse(e.at) < since) continue;
      const ev = eventOf(e);
      if (!ev) continue;
      const left = ev.status === 'paid' || ev.status === 'parked' || ev.status === 'denied' || ev.status === 'stopped' ? after : null;
      if (JSON_OUT) emit({ type: 'decision', ...ev, ...(left && { budget: left }) });
      else { clearFooter(); for (const r of rowOf(ev, { color, cols, left })) write(r + '\n'); printed = true; }
    }
    showStatus(status, printed);
  }
  // reads entry e: the day totals after it (every verified spend counted, whatever --since shows)
  function note(e) {
    lastSeq = e.seq; headOfLast = e.hash;
    const d = String(e.at).slice(0, 10);
    if (isSpend(e)) daySpent.set(d, round2((daySpent.get(d) ?? 0) + e.valueUsd));
    const spent = daySpent.get(d) ?? 0;
    return { day: d, spentUsd: spent, limitUsd: limitUsd(), remainingUsd: round2(Math.max(0, limitUsd() - spent)) };
  }

  if (JSON_OUT) emit({ type: 'start', at: new Date().toISOString(), ledger: clean(file), since: new Date(since).toISOString(), follow, limits: { dailyUsd: limitUsd(), perTxUsd: policy.perTxLimitUsd } });
  else for (const l of headerLines({ file, color, cols, since: sinceArg && sinceArg !== 'today' ? (sinceArg === 'all' ? 'the first entry' : `the last ${sinceArg}`) : 'today (UTC)' })) write(l + '\n');
  tick();
  if (!fs.existsSync(file) && !JSON_OUT && !follow) write(` ${painter(color).dim('no ledger yet: nothing was decided on this state folder')}\n`);
  if (!follow) { if (tty && footerShown) { clearFooter(); write(statusLine(lastStatus, { color, cols }) + '\n'); } return 0; }
  if (!fs.existsSync(file) && !JSON_OUT) { clearFooter(); write(` ${painter(color).dim(`waiting for the first decision on ${clean(file)} …`)}\n`); if (tty) showStatus(lastStatus, true); }

  // follow: fs.watch on the folder (the file may not exist yet, and some editors and tools replace it), debounced, plus
  // a poll that also catches what fs.watch misses (network shares, some container mounts) and expiring timed stops
  let timer = null, watcher = null;
  const kick = () => { if (timer) return; timer = setTimeout(() => { timer = null; tick(); }, DEBOUNCE_MS); };
  const arm = () => {
    if (watcher) return;
    try {
      watcher = fs.watch(path.dirname(file), { persistent: false }, (_ev, name) => { if (!name || String(name).startsWith(path.basename(file))) kick(); });
      watcher.on('error', () => { try { watcher.close(); } catch { /* closed */ } watcher = null; });
    } catch { watcher = null; } // the folder does not exist yet: the poll re-arms
  };
  arm();
  const poll = setInterval(() => { arm(); tick(); }, POLL_MS);
  return await new Promise((resolve) => {
    const stop = () => {
      clearInterval(poll); if (timer) clearTimeout(timer); try { watcher?.close(); } catch { /* closed */ }
      if (tty && footerShown) { clearFooter(); write(statusLine(lastStatus, { color, cols }) + '\n'); }
      process.off('SIGINT', stop); process.off('SIGTERM', stop);
      resolve(0);
    };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    signal?.addEventListener?.('abort', stop, { once: true });
  });
}
