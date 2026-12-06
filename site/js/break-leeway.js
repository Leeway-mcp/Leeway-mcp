// Leeway · Break Leeway page (no dependencies; CSP script-src 'self'). Static content: reward amounts live in the HTML and are checked
// against community/bounties/program.json by server/scripts/check-site-claims.mjs. This file runs the nav, the reveal
// animation, copy buttons, the footer form, and the Round 1 status and leaderboard: both are read from
// break-leeway/round-1.json, which `community/bounty/round.mjs publish` writes from owner-signed, verified files only (the
// claims check compares it with them). Everything from that file is written with textContent; nothing is parsed as HTML.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ---------- nav (same behaviour as the other pages) ---------- */
const nav = $('#nav');
const onScroll = () => nav.classList.toggle('is-scrolled', scrollY > 30);
addEventListener('scroll', onScroll, { passive: true });
onScroll();
const burger = $('#burger');
burger.addEventListener('click', () => {
  const open = !nav.classList.contains('is-open');
  nav.classList.toggle('is-open', open);
  burger.setAttribute('aria-expanded', String(open));
  burger.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
});
$$('#mobileMenu a').forEach((a) => a.addEventListener('click', () => { nav.classList.remove('is-open'); burger.setAttribute('aria-expanded', 'false'); }));

/* ---------- reveal on scroll ---------- */
const groups = new Map();
$$('.reveal').forEach((el) => { const i = groups.get(el.parentElement) || 0; groups.set(el.parentElement, i + 1); el.style.setProperty('--d', `${Math.min(i * 0.08, 0.4)}s`); });
if ('IntersectionObserver' in window) {
  const io = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); } }), { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
  $$('.reveal').forEach((el) => io.observe(el));
} else {
  $$('.reveal').forEach((el) => el.classList.add('is-in'));
}

/* ---------- copy + subscribe ---------- */
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button.copy[data-copy-target]');
  if (!b) return;
  try { await navigator.clipboard.writeText(document.getElementById(b.dataset.copyTarget)?.innerText || ''); } catch { /* blocked */ }
  if (!b.dataset.label) b.dataset.label = b.textContent;
  b.textContent = 'Copied'; b.classList.add('is-done');
  clearTimeout(b._t); b._t = setTimeout(() => { b.textContent = b.dataset.label; b.classList.remove('is-done'); }, 1600);
});
$('#subscribe')?.addEventListener('submit', (e) => { e.preventDefault(); e.target.querySelector('.subscribe__ok').hidden = false; e.target.reset(); });

/* ---------- Round 1: status, window, prizes and the leaderboard, from the published signed files ---------- */
// Nothing from break-leeway/round-1.json is shown unless its owner signatures verify, in this browser (WebCrypto Ed25519),
// against the owner key pinned in this page's <meta name="leeway-owner-key"> (the claims check keeps it equal to
// community/bounty/config.json). A file that does not verify, belongs to another round than this page's, or is older than
// the newest scoreboard this browser already verified, or a browser without Ed25519, shows "Unverified".
const STATUS_SOON = 'Coming soon · dates announced at launch';
const UNVERIFIED = 'Unverified · the published standings do not match the owner signature';
const STALE = 'Unverified · older than the standings this browser already verified; reload later';
const day = (iso) => String(iso).slice(0, 10);
/** Same rule and labels as community/bounty/lib.mjs roundStatus: Coming soon, Upcoming · dates, Open · dates, Closed · triage, Winners. */
export function roundStatus({ program = null, winners = null, scoreboard = null, now = Date.now() } = {}) {
  const start = Date.parse(program?.start), end = Date.parse(program?.end);
  if (!program || !Number.isFinite(start) || !Number.isFinite(end)) return STATUS_SOON;
  if (winners) return 'Winners';
  if (scoreboard?.final && Array.isArray(scoreboard.rows) && scoreboard.rows.length === 0) return 'Closed · no valid findings';
  const span = `${day(program.start)} – ${day(program.end)}`;
  return now < start ? `Upcoming · ${span}` : now < end ? `Open · ${span}` : 'Closed · triage';
}
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
const bytes = (s) => new TextEncoder().encode(s);
const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
/** True when `doc` hashes to its manifest and `sig` is the pinned owner key's Ed25519 signature over { kind, id, manifest }. */
async function verifyDoc(doc, sig, key, pin) {
  if (!doc || typeof doc !== 'object' || !sig || sig.alg !== 'ed25519' || sig.publicKey !== pin) return false;
  const { manifest, ...rest } = doc;
  if (sig.manifest !== manifest || hex(await crypto.subtle.digest('SHA-256', bytes(canonical(rest)))) !== manifest) return false;
  return crypto.subtle.verify({ name: 'Ed25519' }, key, unb64(sig.sig), bytes(canonical({ kind: doc.kind, id: doc.id, manifest })));
}
/** The round this page shows: "round-<n>" from the round section's data-round, else round-1. */
const pageRoundId = () => { const n = document.querySelector('[data-round]')?.dataset?.round; return /^[1-9]\d{0,3}$/.test(String(n ?? '')) ? `round-${n}` : 'round-1'; };
// The newest signed scoreboard this browser has verified for the round (seq and manifest), so an older signed update or a
// file without the scoreboard is never shown as the current standings. Storage may be blocked: then nothing is remembered.
const seenKey = (id) => `leeway-break-leeway-${id}-scoreboard`;
function seenBoard(id) {
  try { const v = JSON.parse(globalThis.localStorage?.getItem(seenKey(id)) ?? 'null'); return v && Number.isSafeInteger(v.seq) && typeof v.manifest === 'string' ? v : null; } catch { return null; }
}
function rememberBoard(id, b) { try { globalThis.localStorage?.setItem(seenKey(id), JSON.stringify({ seq: b.seq, manifest: b.manifest })); } catch { /* storage blocked */ } }
/**
 * The verified parts of a published round file; null when anything present fails to verify or belongs to another round;
 * 'stale' when the file is older than the newest scoreboard this browser already verified (an older seq, or none at all).
 */
export async function verifyRound(r) {
  const pin = document.querySelector('meta[name="leeway-owner-key"]')?.content?.trim();
  if (!pin || !globalThis.crypto?.subtle) return null;
  const key = await crypto.subtle.importKey('spki', unb64(pin), { name: 'Ed25519' }, false, ['verify']);
  const s = r.sigs || {};
  const id = pageRoundId();
  if (!(await verifyDoc(r.program, s.program, key, pin)) || r.program.kind !== 'security-round-program' || r.program.id !== id || (r.id !== undefined && r.id !== id)) return null;
  let scoreboard = null, winners = null;
  if (r.scoreboard) {
    const b = r.scoreboard;
    if (!(await verifyDoc(b, s.scoreboard, key, pin)) || b.kind !== 'security-round-scoreboard' || b.id !== id || b.programManifest !== r.program.manifest || !Number.isSafeInteger(b.seq) || b.seq < 1) return null;
    scoreboard = b;
  }
  if (r.winners) {
    const doc = r.winners.doc;
    if (!(await verifyDoc(doc, s.winners, key, pin)) || doc.kind !== 'security-round' || doc.id !== id || !scoreboard || scoreboard.final !== true || doc.meta?.scoreboardManifest !== scoreboard.manifest) return null;
    winners = doc;
  }
  const seen = seenBoard(id);
  if (seen && (!scoreboard || scoreboard.seq < seen.seq || (scoreboard.seq === seen.seq && scoreboard.manifest !== seen.manifest))) return 'stale';
  if (scoreboard && (!seen || scoreboard.seq > seen.seq)) rememberBoard(id, scoreboard);
  return { program: r.program, scoreboard, winners };
}
const set = (sel, value) => { const el = $(sel); if (el) el.textContent = value; };
const tokens = (v) => `${String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} $LEEWAY`;
function cell(tr, value, cls, label) { const td = document.createElement('td'); if (cls) td.className = cls; if (label) td.dataset.label = label; td.textContent = String(value); tr.appendChild(td); return td; }
/** The short line in the hero badge for each status (the static HTML keeps the pre-launch line). */
function badgeFor(status, p) {
  if (status.startsWith('Upcoming')) return `Round 1 starts ${day(p.start)} (UTC). Only reports sent after the start score points.`;
  if (status.startsWith('Open')) return `Round 1: ${day(p.start)} to ${day(p.end)} (UTC). Only reports sent inside the window score points.`;
  if (status === 'Closed · triage') return 'Round 1 has closed: triage, then the final standings.';
  if (status === 'Closed · no valid findings') return 'Round 1 has closed with no valid findings.';
  if (status === 'Winners') return 'Round 1 is over: final standings and the signed top 3 below.';
  return null;
}
async function renderRound(raw) {
  if (!raw || typeof raw !== 'object' || !raw.program) return;
  let r = null;
  try { r = await verifyRound(raw); } catch { r = null; }
  if (r === 'stale') { set('[data-round-status]', STALE); return; }
  if (!r) { set('[data-round-status]', UNVERIFIED); return; }
  const p = r.program;
  const status = roundStatus({ program: p, winners: r.winners, scoreboard: r.scoreboard });
  set('[data-round-status]', status);
  set('[data-round-label]', `Ranked contest · ${status}`);
  const badge = badgeFor(status, p);
  if (badge) set('[data-round-badge]', badge);
  if (/^\d{4}-\d{2}-\d{2}T/.test(p.start) && /^\d{4}-\d{2}-\d{2}T/.test(p.end)) { set('[data-round-window]', `${p.start.slice(0, 10)} to ${p.end.slice(0, 10)} (UTC)`); $$('[data-dates-note]').forEach((el) => { el.hidden = true; }); }
  const prized = ['first', 'second', 'third'].filter((k) => /^[1-9]\d*$/.test(String(p.prizes?.[k])));
  for (const k of prized) set(`[data-prize="${k}"]`, tokens(p.prizes[k]));
  if (prized.length === 3) { $$('[data-launch-note]').forEach((el) => { el.hidden = true; }); $$('[data-launch-done]').forEach((el) => { el.hidden = false; }); }
  const b = r.scoreboard;
  if (!b || !Array.isArray(b.rows)) return;
  const body = $('[data-board-rows]'), table = $('[data-board-table]'), empty = $('[data-board-empty]'), meta = $('[data-board-meta]');
  if (!body || !table) return;
  body.textContent = '';
  for (const row of b.rows.slice(0, 200)) {
    const tr = document.createElement('tr');
    if (b.final && row.rank <= 3) tr.className = 'bl-win';
    // data-label: the column name shown next to each number on narrow screens (break-leeway.css)
    cell(tr, `#${Number(row.rank)}`); cell(tr, row.handle); cell(tr, `${Number(row.points)}`, 'lb-num', 'Points');
    for (const [k, l] of [['critical', 'Critical'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']]) cell(tr, Number(row.counts?.[k] ?? 0), 'lb-num', l);
    cell(tr, Number(row.fixed), 'lb-num', 'Fixed'); cell(tr, Number(row.pending), 'lb-num', 'Pending');
    const tb = cell(tr, typeof row.tiebreakAt === 'string' ? row.tiebreakAt.replace('T', ' ').replace('Z', '') : '', '', 'Tie-break (UTC)'); if (!tb.textContent) tb.classList.add('is-empty');
    const adv = cell(tr, '', '', 'Advisories');
    // the scoreboard lists an advisory only once its fix shipped and the advisory is published
    for (const id of (Array.isArray(row.advisories) ? row.advisories : []).filter((x) => /^GHSA(-[0-9a-z]{4}){3}$/.test(x))) {
      const a = document.createElement('a');
      a.className = 'bl-a'; a.rel = 'noopener'; a.target = '_blank'; a.href = `https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/${id}`; a.textContent = id;
      adv.appendChild(a); adv.appendChild(document.createTextNode(' '));
    }
    if (!adv.textContent) adv.classList.add('is-empty');
    body.appendChild(tr);
  }
  if (b.rows.length) { table.hidden = false; if (empty) empty.hidden = true; } else if (empty) empty.textContent = 'Nobody has scored yet.';
  renderWinners(r.winners);
  if (meta) { meta.hidden = false; meta.textContent = `${b.final ? 'Final standings' : 'Standings'} · update ${Number(b.seq)} · ${String(b.updatedAt)}${b.reason ? ` · ${String(b.reason)}` : ''} · signature verified · ${String(b.manifest).slice(0, 16)}…`; }
}
/** The signed top 3 (from the verified payout file only): rank, handle, points, prize and the wallet it is paid to. */
function renderWinners(doc) {
  const box = $('[data-winners]');
  if (!box || !doc || !Array.isArray(doc.recipients)) return;
  box.textContent = '';
  const h = document.createElement('h3'); h.textContent = 'The signed top 3'; box.appendChild(h);
  const ol = document.createElement('ol');
  const decimals = BigInt(Number.isSafeInteger(doc.decimals) ? doc.decimals : 18);
  for (const x of doc.recipients.slice(0, 3)) {
    const li = document.createElement('li');
    let whole = ''; try { whole = (BigInt(String(x.amount)) / 10n ** decimals).toString(); } catch { whole = '?'; }
    const b = document.createElement('b'); b.textContent = `#${Number(x.rank)} ${String(x.handle)}`; li.appendChild(b);
    li.appendChild(document.createTextNode(` · ${Number(x.points)} points · ${tokens(whole)} · `));
    const a = document.createElement('a'); a.className = 'bl-a'; a.rel = 'noopener'; a.target = '_blank';
    if (/^0x[0-9a-fA-F]{40}$/.test(String(x.address))) { a.href = `https://robinhoodchain.blockscout.com/address/${x.address}`; a.textContent = String(x.address); li.appendChild(a); }
    ol.appendChild(li);
  }
  box.appendChild(ol);
  const note = document.createElement('p'); note.textContent = 'Each prize is a plain $LEEWAY transfer from the owner\'s payout wallet to the address above; look it up on the explorer.'; box.appendChild(note);
  box.hidden = false;
}
// no pinned owner key, nothing to verify and nothing published (round.mjs publish needs the key): no request at all,
// so a visit before launch does not log a 404 for round-1.json
const pinnedKey = typeof document !== 'undefined' ? String(document.querySelector('meta[name="leeway-owner-key"]')?.getAttribute('content') ?? '').trim() : '';
if (typeof fetch === 'function' && typeof document !== 'undefined' && pinnedKey) {
  fetch('break-leeway/round-1.json', { cache: 'no-store' }).then((res) => (res.ok ? res.json() : null)).then(renderRound).catch(() => { /* nothing published yet: the page keeps its "announced at launch" text */ });
}
