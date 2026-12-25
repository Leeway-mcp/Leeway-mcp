// Leeway design system: DOM components. Every piece of data goes in with textContent; innerHTML only ever receives the
// constant icon strings of shell/icons.js. Styles: ds/components.css (classes lw-*). Motion: transform and opacity
// only, shortened to an opacity fade under prefers-reduced-motion (ui/fx.js anim()).
import { icon } from '../shell/icons.js';
import { anim, reduced, EASE } from '../ui/fx.js';

/** h('div.lw-card.is-gold', { onclick, aria-label, dataset }, child, 'text', …) */
export function h(spec, props = null, ...kids) {
  const [tag, ...cls] = String(spec).split('.');
  const el = document.createElement(tag || 'div');
  if (cls.length) el.className = cls.join(' ');
  // h(spec, child, …) without props: a node, a string or a list in the props slot is a child
  if (props != null && (typeof props !== 'object' || Array.isArray(props) || props instanceof Node)) { kids.unshift(props); props = null; }
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'class') el.className = `${el.className} ${v}`.trim();
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = String(v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}

export function ico(name, cls = '') {
  const s = document.createElement('span');
  s.className = `lw-ico-wrap ${cls}`.trim();
  s.innerHTML = icon(name); // constant markup from shell/icons.js
  return s;
}

/* ── type ─────────────────────────────────────────────────────────────────────────────────────────────────────── */

/** Screen header: kicker (mono), title with an optional serif-italic gold accent, a back arrow on child screens. */
export function header({ kicker = '', title = '', accent = '', back = false, brand = false, aside = null } = {}) {
  const top = h('div.lw-head__top',
    back ? h('button.lw-iconbtn.lw-head__back', { type: 'button', 'aria-label': 'Back', 'data-nav-back': '' }, ico('back')) : null,
    brand ? h('span.lw-brand', { 'data-brand-target': '' }, ico('sail'), h('span.lw-mono', { text: 'Leeway' })) : null,
    kicker && !brand ? h('span.lw-kicker', { text: kicker }) : null,
    h('span.lw-head__sp'),
    aside);
  const t = h('h1.lw-title', null, title, accent ? [' ', h('span.lw-serif.lw-gold', { text: accent })] : null);
  return h('header.lw-head', null, top, brand && kicker ? h('p.lw-kicker.lw-head__kicker', { text: kicker }) : null, t);
}

export const section = (title, aside = '') => h('div.lw-sec', null, h('h2', { text: title }), aside ? h('span.lw-mono', { text: aside }) : null);

/* ── atoms ────────────────────────────────────────────────────────────────────────────────────────────────────── */

const TONES = ['gold', 'ok', 'hold', 'no', 'mute', 'fire'];
export function badge(text, tone = 'mute') {
  return h(`span.lw-badge.is-${TONES.includes(tone) ? tone : 'mute'}`, { text });
}

/** Verdict stamp. Paid / Held / Refused (+ Blocked), the words the game and the receipts use. */
const STAMPS = { paid: ['Paid', 'ok'], held: ['Held', 'hold'], pending_approval: ['Held', 'hold'], refused: ['Refused', 'no'], blocked: ['Blocked', 'no'] };
export function stamp(verdict, { land = false } = {}) {
  const [word, tone] = STAMPS[verdict] || STAMPS.refused;
  const el = h(`span.lw-stamp.is-${tone}`, { text: word, role: 'img', 'aria-label': word });
  if (land) requestAnimationFrame(() => landStamp(el));
  return el;
}
export function landStamp(el) {
  return anim(el, [{ opacity: 0, transform: 'rotate(-18deg) scale(2.2)' }, { opacity: 1, transform: 'rotate(-8deg) scale(.95)', offset: 0.7 }, { opacity: 1, transform: 'rotate(-8deg) scale(1)' }],
    { duration: 300, easing: EASE.in });
}

/** Money: "$" + whole part + dimmed cents, tabular figures. Not a number: an em dash, never a made-up value. */
export function amount(value, { currency = '$', decimals = 2, size = 'm', tone = '' } = {}) {
  const el = h(`span.lw-amt.is-${['s', 'm', 'l', 'xl'].includes(size) ? size : 'm'}${tone ? `.is-${tone}` : ''}`);
  setAmount(el, value, { currency, decimals });
  return el;
}
export function setAmount(el, value, { currency = '$', decimals = 2 } = {}) {
  el.textContent = '';
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n)) { el.append(h('span.lw-amt__int', { text: '—' })); el.setAttribute('aria-label', 'unknown'); return el; }
  const [int, dec] = Math.abs(n).toFixed(decimals).split('.');
  // no cents part (decimals 0): nothing appended for it (Element.append would write a literal "null")
  el.append(...[h('span.lw-amt__cur', { text: `${n < 0 ? '−' : ''}${currency}` }), h('span.lw-amt__int', { text: Number(int).toLocaleString('en-US') }), dec ? h('span.lw-amt__dec', { text: `.${dec}` }) : null].filter(Boolean));
  el.setAttribute('aria-label', `${n < 0 ? 'minus ' : ''}${currency}${Number(int).toLocaleString('en-US')}${dec ? `.${dec}` : ''}`);
  return el;
}

/** Live countdown to `until` (Date or ms). Stops on done or when `signal` aborts. `total` (ms) draws a progress bar. */
export function countdown(until, { total = 0, label = '', signal = null, onDone = null } = {}) {
  const end = until instanceof Date ? until.getTime() : Number(until);
  const val = h('span.lw-cd__v.lw-num'), bar = total > 0 ? h('i.lw-cd__fill') : null;
  const el = h('span.lw-cd', { role: 'timer' }, label ? h('span.lw-cd__k', { text: label }) : null, val, bar ? h('span.lw-cd__track', null, bar) : null);
  let t = 0;
  const pad = (x) => String(x).padStart(2, '0');
  const tick = () => {
    const left = Math.max(0, end - Date.now());
    const s = Math.ceil(left / 1000), hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
    val.textContent = Number.isFinite(end) ? (hh ? `${hh}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`) : '—';
    if (bar) bar.style.transform = `scaleX(${Math.min(1, Math.max(0, left / total)).toFixed(4)})`;
    if (!Number.isFinite(end)) return;
    if (left <= 0) { el.classList.add('is-done'); onDone?.(); return; }
    t = setTimeout(tick, (left % 1000) || 1000);
  };
  tick();
  signal?.addEventListener?.('abort', () => clearTimeout(t), { once: true });
  el.stop = () => clearTimeout(t);
  return el;
}

/* ── containers ───────────────────────────────────────────────────────────────────────────────────────────────── */

export const card = (opts = {}, ...kids) => h(`div.lw-card${opts.tone ? `.is-${opts.tone}` : ''}${opts.pad === false ? '.is-flush' : ''}`, opts.attrs || null, ...kids);

/** A list row: icon, title, subtitle, trailing value and/or chevron. A `nav` path makes it a link-like button. */
export function row({ icon: ic = '', title = '', sub = '', value = null, chevron = false, nav = '', href = '', onClick = null, tone = '' } = {}) {
  const tag = nav || href || onClick ? 'button' : 'div';
  const el = h(`${tag}.lw-row${tone ? `.is-${tone}` : ''}`, tag === 'button' ? { type: 'button', 'data-nav': nav || null, 'data-href': href || null } : null,
    ic ? ico(ic, 'lw-row__ico') : null,
    h('span.lw-row__body', null, h('span.lw-row__t', { text: title }), sub ? h('span.lw-row__s', { text: sub }) : null),
    value == null ? null : h('span.lw-row__v', null, value),
    chevron || nav ? ico(href ? 'ext' : 'chevron', 'lw-row__chev') : null);
  if (onClick) el.addEventListener('click', onClick);
  return el;
}
export const list = (...rows) => h('div.lw-list', null, ...rows);

/** Big action button. kind: primary (gold) | secondary (glass) | ghost | danger. el.busy(true) shows a spinner. */
export function button({ text = '', kind = 'primary', icon: ic = '', block = false, size = 'l', onClick = null, nav = '' } = {}) {
  const el = h(`button.lw-btn.is-${kind}.is-${size}${block ? '.is-block' : ''}`, { type: 'button', 'data-nav': nav || null },
    ic ? ico(ic) : null, h('span.lw-btn__t', { text }), h('i.lw-spin', { 'aria-hidden': 'true' }));
  if (onClick) el.addEventListener('click', onClick);
  el.busy = (on) => { el.classList.toggle('is-busy', Boolean(on)); el.disabled = Boolean(on); el.setAttribute('aria-busy', on ? 'true' : 'false'); };
  return el;
}

/** Skeleton placeholder: `lines` text bars, or a block of the given height. */
export function skeleton({ lines = 3, block = 0, label = 'Loading' } = {}) {
  const el = h('div.lw-sk', { role: 'status', 'aria-label': label });
  if (block) { const b = h('i.lw-sk__block'); b.style.height = `${Math.min(400, Math.max(8, Number(block) || 0))}px`; el.append(b); }
  for (let i = 0; i < lines; i++) el.append(h('i.lw-sk__line'));
  return el;
}

/** Empty / coming / error state. */
export function empty({ icon: ic = 'dot', title = '', body = '', action = null, tone = '' } = {}) {
  return h(`div.lw-empty${tone ? `.is-${tone}` : ''}`, null, ico(ic, 'lw-empty__ico'), h('p.lw-empty__t', { text: title }), body ? h('p.lw-empty__b', { text: body }) : null, action);
}

/** Segmented control. Returns the element; el.value is the current key. */
export function segmented(options, value, onChange) {
  const el = h('div.lw-seg', { role: 'tablist' });
  const set = (k) => {
    el.value = k;
    for (const b of el.children) { const on = b.dataset.k === k; b.setAttribute('aria-selected', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; }
  };
  for (const [k, label] of options) el.append(h('button.lw-seg__b', { type: 'button', role: 'tab', 'data-k': k, text: label, onclick: () => { if (el.value !== k) { set(k); onChange?.(k); } } }));
  set(value ?? options[0]?.[0]);
  // roving tabindex: arrows (and Home/End) move between options
  el.addEventListener('keydown', (e) => {
    const bs = [...el.children], i = bs.indexOf(document.activeElement);
    if (i < 0) return;
    const j = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? (i + 1) % bs.length
      : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? (i - 1 + bs.length) % bs.length
        : e.key === 'Home' ? 0 : e.key === 'End' ? bs.length - 1 : -1;
    if (j < 0) return;
    e.preventDefault(); bs[j].focus(); bs[j].click();
  });
  return el;
}

/* ── toasts ───────────────────────────────────────────────────────────────────────────────────────────────────── */

export function createToaster(host) {
  let cur = null, t = 0;
  return function toast(msg, { kind = '', ms = 1900 } = {}) {
    if (!host || !msg) return;
    clearTimeout(t);
    if (cur) { const old = cur; anim(old, [{ opacity: 1 }, { opacity: 0, transform: 'translateY(-6px) scale(.98)' }], { duration: 160 }).then(() => old.remove()); }
    const el = h(`div.lw-toast${kind ? `.is-${kind}` : ''}`, null, kind ? ico(kind === 'ok' ? 'ok' : 'warn') : null, h('span', { text: String(msg).slice(0, 140) }));
    host.append(el); cur = el;
    anim(el, [{ opacity: 0, transform: 'translateY(12px) scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 340, easing: EASE.spring });
    t = setTimeout(() => {
      if (cur !== el) return; cur = null;
      anim(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(8px)' }], { duration: 220, easing: EASE.in }).then(() => el.remove());
    }, ms);
  };
}

/* ── sheets ───────────────────────────────────────────────────────────────────────────────────────────────────── */

/**
 * Bottom sheet over the app. Closes on the backdrop, Escape, the Telegram back button (via `takeBack`), or a drag down
 * on the grabber. Resolves `closed` with the value passed to close(v).
 * takeBack(fn|null): the shell's hook to route Back to this sheet while it is open.
 */
// onClose: called as a sheet starts to close (the shell plays its close sound there)
export function createSheets(host, { takeBack = null, haptic = null, onClose = null } = {}) {
  return function sheet({ title = '', body = null, actions = [], label = '' } = {}) {
    let done, closing = false;
    const closed = new Promise((r) => { done = r; });
    const panel = h('div.lw-sheet__panel', { role: 'dialog', 'aria-modal': 'true', 'aria-label': label || title || 'Sheet', tabindex: '-1' },
      h('i.lw-sheet__grab', { 'aria-hidden': 'true' }),
      title ? h('h2.lw-sheet__t', { text: title }) : null,
      h('div.lw-sheet__body', null, body),
      actions.length ? h('div.lw-sheet__acts', null, ...actions) : null);
    const back = h('div.lw-sheet__scrim');
    const root = h('div.lw-sheet', null, back, panel);
    const prevFocus = document.activeElement;
    host.append(root);
    host.hidden = false;
    anim(back, [{ opacity: 0 }, { opacity: 1 }], { duration: 260 });
    anim(panel, [{ transform: 'translateY(100%)' }, { transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.2,1,.3,1)' });
    panel.focus({ preventScroll: true });
    haptic?.('light');

    const close = async (v) => {
      if (closing) return; closing = true;
      takeBack?.(null);
      try { onClose?.(); } catch { /* a sound hook never breaks a sheet */ }
      removeEventListener('keydown', onKey);
      await Promise.all([
        anim(back, [{ opacity: 1 }, { opacity: 0 }], { duration: 220 }),
        anim(panel, [{ transform: getComputedStyle(panel).transform === 'none' ? 'none' : getComputedStyle(panel).transform }, { transform: 'translateY(100%)' }], { duration: 260, easing: EASE.in }),
      ]);
      root.remove();
      if (!host.children.length) host.hidden = true;
      try { prevFocus?.focus?.({ preventScroll: true }); } catch { /* gone */ }
      done(v);
    };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    addEventListener('keydown', onKey);
    back.addEventListener('click', () => close(null));
    takeBack?.(() => close(null));

    // drag down to dismiss: past a quarter of the height or a quick flick
    let y0 = null, t0 = 0, dy = 0;
    const grab = panel.querySelector('.lw-sheet__grab');
    const down = (e) => { if (e.target !== grab && !(e.target === panel || e.target.closest('.lw-sheet__t'))) return; y0 = e.clientY; t0 = performance.now(); dy = 0; panel.setPointerCapture?.(e.pointerId); };
    const move = (e) => { if (y0 == null) return; dy = Math.max(0, e.clientY - y0); panel.style.transform = `translateY(${dy}px)`; };
    const up = () => {
      if (y0 == null) return;
      const v = dy / Math.max(1, performance.now() - t0); y0 = null;
      if (dy > panel.offsetHeight / 4 || v > 0.6) close(null);
      else if (dy > 0) { anim(panel, [{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 280, easing: EASE.spring }).then(() => { panel.style.transform = ''; }); }
    };
    if (!reduced.matches) { panel.addEventListener('pointerdown', down); panel.addEventListener('pointermove', move); panel.addEventListener('pointerup', up); panel.addEventListener('pointercancel', up); }
    return { close, closed, el: panel };
  };
}
