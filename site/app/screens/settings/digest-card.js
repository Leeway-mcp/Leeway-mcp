// The "Your Crew week" card (the community summary in the bot): a switch for the weekly digest (POST /app-api/digest/settings) and this week's
// preview (GET /app-api/digest/preview). Used by the Settings screen and, compact, by the Crew screen's Alerts tab.
// Everything from the server goes in with textContent. Its stylesheet (digest-card.css, classes dgc-*) is added once.
import { PATHS, digestState, errorText, previewLines, toggled } from './model.js';
import { BOT_URL } from '../../shell/copy.js';

const CSS_ID = 'lw-digest-card-css';
const SVG = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/'); // as screens/crew/dom.js (no URL literal in the app)
// a calendar with a gold dot: the week
const CAL = ['M7 3v3', 'M17 3v3', 'M4 9h16', 'M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z', 'M15.5 15.5h.01'];

function ensureCss() {
  if (typeof document === 'undefined' || document.getElementById(CSS_ID)) return;
  const l = document.createElement('link');
  l.id = CSS_ID; l.rel = 'stylesheet'; l.href = new URL('./digest-card.css', import.meta.url).href;
  document.head.append(l);
}
function el(tag, cls = '', text = null, attrs = null) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}
function glyph(paths) {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.setAttribute('class', 'dgc-glyph');
  for (const d of paths) { const p = document.createElementNS(SVG, 'path'); p.setAttribute('d', d); s.append(p); }
  return s;
}

/**
 * @param {object} ctx   the shell's ctx (api, tg) or a stub with the same api(path, { method, body })
 * @param {object} opts  compact: the Crew version (preview behind a button); autoPreview: load the preview with the state
 * @returns {{ el: HTMLElement, load(force?): Promise<void>, destroy(): void, state(): object|null }}
 */
export function createDigestCard(ctx, { compact = false, autoPreview = !compact, offsetMin = -new Date().getTimezoneOffset(), now = () => Date.now() } = {}) {
  ensureCss();
  const tg = ctx?.tg || {};
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  let alive = true; let st = null; let busy = false; let loaded = false; let loading = null; let pv = null; let pvBusy = false; let pvErr = '';

  const root = el('section', `dgc${compact ? ' is-compact' : ''}`, null, { 'aria-label': 'Your Crew week, in the bot', 'data-role': 'digest' });
  const ico = el('span', 'dgc-ico'); ico.append(glyph(CAL));
  const title = el('b', 'dgc-title', 'Your Crew week');
  const sub = el('span', 'dgc-sub', 'The community summary, once a week from @LeewayProBot: your Wallet Watch alerts, new allowances, Daily Break, Crew Pass and burns.');
  const sw = el('button', 'dgc-switch', null, { type: 'button', role: 'switch', 'aria-checked': 'false', 'aria-label': 'Your Crew week, in the bot', disabled: '' });
  sw.append(el('span', 'dgc-knob', null, { 'aria-hidden': 'true' }));
  const main = el('div', 'dgc-main'); main.append(title, sub);
  const top = el('div', 'dgc-top'); top.append(ico, main, sw);
  const when = el('p', 'dgc-when', '', { 'data-role': 'when' });
  const local = el('span', 'dgc-local', '');
  const next = el('p', 'dgc-next', '', { 'data-role': 'next' });
  const note = el('p', 'dgc-note', '', { 'data-role': 'note', 'aria-live': 'polite' });
  const action = el('button', 'dgc-btn', '', { type: 'button', hidden: '' });
  const pvBtn = el('button', 'dgc-link', 'Preview this week', { type: 'button', hidden: '', 'aria-expanded': 'false' });
  const pvBox = el('div', 'dgc-preview', null, { hidden: '', 'data-role': 'preview' });
  root.append(top, when, next, note, action, pvBtn, pvBox);

  sw.addEventListener('click', () => flip());
  action.addEventListener('click', () => {
    if (st?.state === 'start') { haptic('select'); openBot(); }
    else { haptic('select'); load(true); }
  });
  pvBtn.addEventListener('click', () => {
    const open = pvBox.hidden;
    haptic('select');
    if (!open) { pvBox.hidden = true; pvBtn.setAttribute('aria-expanded', 'false'); pvBtn.textContent = 'Preview this week'; return; }
    pvBox.hidden = false; pvBtn.setAttribute('aria-expanded', 'true'); pvBtn.textContent = 'Hide the preview';
    if (!pv) loadPreview();
  });

  function openBot() {
    try {
      if (typeof tg.openTelegramLink === 'function') tg.openTelegramLink(BOT_URL);
      else if (typeof tg.openLink === 'function') tg.openLink(BOT_URL);
      else window.open(BOT_URL, '_blank', 'noopener,noreferrer');
    } catch { /* blocked */ }
  }

  function paint() {
    if (!alive) return;
    const s = st;
    root.dataset.state = s ? s.state : 'loading';
    root.classList.toggle('is-on', !!s?.on);
    root.classList.toggle('is-busy', busy || !s);
    sw.setAttribute('aria-checked', String(!!s?.on));
    if (s?.canToggle && !busy) sw.removeAttribute('disabled'); else sw.setAttribute('disabled', '');
    sw.setAttribute('aria-busy', String(busy));
    when.replaceChildren();
    if (s?.slot?.utc) { when.append(document.createTextNode(s.slot.utc)); if (s.slot.local) { local.textContent = s.slot.local; when.append(local); } }
    when.hidden = !s?.slot?.utc;
    next.textContent = s ? [s.next, s.last].filter(Boolean).join(' · ') : 'Loading…';
    next.hidden = !next.textContent;
    note.textContent = s?.note || '';
    note.hidden = !note.textContent;
    note.className = `dgc-note${s?.state === 'error' || s?.bad ? ' is-bad' : ''}`;
    const act = s?.state === 'start' ? 'Open @LeewayProBot' : s?.state === 'error' ? 'Try again' : '';
    action.textContent = act; action.hidden = !act;
    const canPeek = s && (s.state === 'on' || s.state === 'off');
    pvBtn.hidden = !canPeek || !compact;
    if (!canPeek) pvBox.hidden = true;
    else if (!compact) pvBox.hidden = false;
    paintPreview();
  }

  function paintPreview() {
    pvBox.replaceChildren();
    if (pvBusy) { pvBox.append(el('p', 'dgc-dim', 'Building the preview…')); return; }
    if (pvErr) {
      const retry = el('button', 'dgc-link', 'Try again', { type: 'button' });
      retry.addEventListener('click', () => loadPreview());
      pvBox.append(el('p', 'dgc-note is-bad', pvErr), retry);
      return;
    }
    if (!pv) return;
    const head = el('div', 'dgc-pv-head');
    head.append(el('span', 'dgc-eyebrow', 'This week so far'), el('span', 'dgc-dim', pv.label));
    const list = el('ul', 'dgc-lines');
    for (const l of pv.lines) {
      const li = el('li', `dgc-line is-${l.k}`);
      li.append(el('span', 'dgc-line-ico', l.icon, { 'aria-hidden': 'true' }), el('b', '', l.label), el('span', 'dgc-line-text', l.text));
      list.append(li);
    }
    pvBox.append(head, list, el('p', 'dgc-dim dgc-small', pv.quiet ? 'A quiet week so far. The bot sends it anyway, so you know all is calm.' : 'The bot sends the full week on the day, with buttons back into the app.'));
  }

  async function load(force = false) {
    if (loading && !force) return loading;
    if (loaded && !force) { paint(); return undefined; }
    st = null; paint();
    loading = (async () => {
      let ns = null;
      try { ns = digestState(await ctx.api(PATHS.settings), { now: now(), offsetMin }); }
      catch (e) { ns = digestState(null, { error: e?.code || 'error', now: now(), offsetMin }); }
      if (!alive) return;
      st = ns; loaded = true; loading = null;
      if (autoPreview && (st.state === 'on' || st.state === 'off') && !pv) loadPreview();
      paint();
    })();
    return loading;
  }

  async function loadPreview() {
    if (pvBusy) return;
    pvBusy = true; pvErr = ''; paintPreview();
    try {
      const p = previewLines(await ctx.api(PATHS.preview));
      if (!p) throw { code: 'bad_reply' };
      pv = p;
    } catch (e) { pvErr = errorText(e?.code || 'error'); }
    finally { pvBusy = false; }
    if (alive) paintPreview();
  }

  async function flip() {
    if (!st?.canToggle || busy) return;
    const before = st;
    const want = !st.on;
    st = toggled(st); busy = true; paint();
    haptic(want ? 'success' : 'select');
    try {
      const r = await ctx.api(PATHS.settings, { method: 'POST', body: { on: want } });
      if (!alive) return;
      st = digestState(r, { now: now(), offsetMin });
      if (st.state === 'error') throw { code: 'bad_reply' };
    } catch (e) {
      if (!alive) return;
      const code = e?.code || 'error';
      // the service turned it off or the chat is gone: show that state; anything else: back to where it was, with why
      st = code === 'digest_off' || code === 'not_member' ? digestState(null, { error: code, offsetMin }) : { ...before, note: errorText(code), bad: true };
      haptic('error');
    } finally { busy = false; }
    paint();
  }

  paint();
  return {
    el: root,
    load,
    state: () => st,
    destroy() { alive = false; root.remove(); },
  };
}
