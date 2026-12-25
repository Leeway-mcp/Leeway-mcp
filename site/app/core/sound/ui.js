// Sound controls: the header mute button and the settings panel (More → Settings → Sound). Plain DOM calls, no
// innerHTML, no inline style attributes (the CSP has no 'unsafe-inline'; dynamic values go through CSSOM).
// Styles: sound.css (scoped under .lw-sound*), loaded once by ensureCss().

const ICONS = {
  on: ['M4 9.5h3.2L12 5.5v13l-4.8-4H4z', 'M15.5 9a4 4 0 0 1 0 6', 'M18 6.5a7.5 7.5 0 0 1 0 11'],
  off: ['M4 9.5h3.2L12 5.5v13l-4.8-4H4z', 'M16 9.5l5 5', 'M21 9.5l-5 5'],
  tune: ['M5 7h9', 'M18 7h1', 'M5 17h3', 'M12 17h7', 'M16 5v4', 'M10 15v4'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
};

let cssDone = false;
/** Adds sound.css once (a <link>, allowed by style-src 'self'). */
export function ensureCss(doc = globalThis.document) {
  if (cssDone || !doc?.createElement || !doc.head) return;
  cssDone = true;
  const l = doc.createElement('link');
  l.rel = 'stylesheet';
  l.href = new URL('./sound.css', import.meta.url).href;
  doc.head.append(l);
}

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
// the SVG namespace, taken from an <svg> the HTML parser made (constant markup), so no namespace URL is spelled here
const svgNs = (doc) => { const d = doc.createElement('div'); d.innerHTML = '<svg></svg>'; return d.firstChild.namespaceURI; };
function icon(doc, name) {
  const SVG = svgNs(doc);
  const s = doc.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.setAttribute('class', 'lw-sound-ico');
  for (const d of ICONS[name] || []) { const p = doc.createElementNS(SVG, 'path'); p.setAttribute('d', d); s.append(p); }
  return s;
}

/** The header mute button: one tap mutes or unmutes everything. Returns the <button>; .destroy() unsubscribes. */
export function muteButton(sound, { doc = globalThis.document, cls = '' } = {}) {
  ensureCss(doc);
  const b = el(doc, 'button', `lw-sound-mute${cls ? ` ${cls}` : ''}`);
  b.type = 'button';
  const paint = (p) => {
    b.replaceChildren(icon(doc, p.muted ? 'off' : 'on'));
    b.setAttribute('aria-pressed', p.muted ? 'true' : 'false');
    b.setAttribute('aria-label', p.muted ? 'Sound off. Turn sound on' : 'Sound on. Mute');
    b.title = p.muted ? 'Sound off' : 'Mute';
    b.classList.toggle('is-muted', p.muted);
  };
  paint(sound.get());
  b.addEventListener('click', () => {
    const p = sound.toggleMute();
    if (!p.muted) sound.play('toggleOn', { haptic: false });
  });
  const off = sound.onChange(paint);
  b.destroy = off;
  return b;
}

function switchRow(doc, { title, sub, get, set, sound }) {
  const row = el(doc, 'div', 'lw-sound-row');
  const txt = el(doc, 'div', 'lw-sound-row__txt');
  const id = `lw-sound-${Math.random().toString(36).slice(2, 9)}`;
  const t = el(doc, 'span', 'lw-sound-row__t', title); t.id = id;
  txt.append(t);
  if (sub) txt.append(el(doc, 'span', 'lw-sound-row__s', sub));
  const sw = el(doc, 'button', 'lw-sound-switch');
  sw.type = 'button'; sw.setAttribute('role', 'switch'); sw.setAttribute('aria-labelledby', id);
  sw.append(el(doc, 'i', 'lw-sound-switch__knob'));
  const paint = () => { const on = get(); sw.setAttribute('aria-checked', on ? 'true' : 'false'); sw.classList.toggle('is-on', on); };
  sw.addEventListener('click', () => { const on = !get(); set(on); sound.play(on ? 'toggleOn' : 'toggleOff'); });
  row.append(txt, sw);
  return { row, paint };
}

function slider(doc, { label, get, set, onInput }) {
  const wrap = el(doc, 'label', 'lw-sound-slider');
  const top = el(doc, 'span', 'lw-sound-slider__top');
  const val = el(doc, 'span', 'lw-sound-slider__v');
  top.append(el(doc, 'span', 'lw-sound-slider__t', label), val);
  const r = doc.createElement('input');
  r.type = 'range'; r.min = '0'; r.max = '100'; r.step = '5'; r.className = 'lw-sound-range';
  r.setAttribute('aria-label', label);
  const paint = () => {
    const v = Math.round(get() * 100);
    if (doc.activeElement !== r) r.value = String(v);
    val.textContent = `${v}%`;
    r.setAttribute('aria-valuetext', `${v} percent`);
    r.style.setProperty('--v', `${v}%`);
  };
  r.addEventListener('input', () => { set(Number(r.value) / 100); onInput?.(); });
  wrap.append(top, r);
  return { row: wrap, paint, input: r };
}

/**
 * The settings panel: effects on/off + volume, music on/off + volume + mood, reduce sounds, haptics.
 * Returns { el, destroy() }. Put `el` in a sheet (the shell's ctx.ui.sheet({ title: 'Sound', body: el })) or a page.
 */
export function settingsPanel(sound, { doc = globalThis.document } = {}) {
  ensureCss(doc);
  const root = el(doc, 'div', 'lw-sound');
  let preview = 0;
  const g = () => sound.get();

  const sfx = switchRow(doc, { sound, title: 'Sound effects', sub: 'Taps, verdicts, STOP', get: () => g().sfx, set: (v) => sound.set({ sfx: v }) });
  const sfxVol = slider(doc, {
    label: 'Effects volume', get: () => g().sfxVolume, set: (v) => sound.set({ sfxVolume: v }),
    onInput: () => { const t = Date.now(); if (t - preview > 140) { preview = t; sound.play('tab', { index: Math.round(g().sfxVolume * 4), haptic: false }); } },
  });
  const mus = switchRow(doc, { sound, title: 'Music', sub: 'A calm ambient bed, made live', get: () => g().music, set: (v) => sound.music.set({ on: v }) });
  const musVol = slider(doc, { label: 'Music volume', get: () => g().musicVolume, set: (v) => sound.music.set({ volume: v }) });

  const moods = el(doc, 'div', 'lw-sound-moods');
  moods.setAttribute('role', 'radiogroup'); moods.setAttribute('aria-label', 'Mood');
  const cards = sound.music.moods.map((m) => {
    const c = el(doc, 'button', 'lw-sound-mood');
    c.type = 'button'; c.setAttribute('role', 'radio'); c.dataset.mood = m.id;
    c.append(el(doc, 'span', 'lw-sound-mood__t', m.title), el(doc, 'span', 'lw-sound-mood__s', m.sub), el(doc, 'i', 'lw-sound-mood__eq'));
    c.addEventListener('click', () => { sound.music.set({ mood: m.id, on: true }); sound.play('tab', { index: cards.indexOf(c), haptic: true }); });
    c.addEventListener('keydown', (e) => {
      const i = cards.indexOf(c);
      const j = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? cards.length - 1 : null;
      if (j == null) return;
      e.preventDefault();
      const k = (j + cards.length) % cards.length;
      cards[k].focus(); cards[k].click();
    });
    moods.append(c);
    return c;
  });

  const reduce = switchRow(doc, { sound, title: 'Reduce sounds', sub: 'Only verdicts, STOP, approvals and errors', get: () => g().reduce, set: (v) => sound.set({ reduce: v }) });
  const hap = switchRow(doc, { sound, title: 'Haptics', sub: 'Vibration with each sound', get: () => g().haptics, set: (v) => sound.set({ haptics: v }) });

  const grp = (title, ...kids) => { const s = el(doc, 'section', 'lw-sound-grp'); s.append(el(doc, 'h3', 'lw-sound-grp__h', title), ...kids); return s; };
  const muteNote = el(doc, 'p', 'lw-sound-note lw-sound-note--muted', 'Sound is muted. Tap the speaker to turn it back on.');
  root.append(
    muteNote,
    grp('Effects', sfx.row, sfxVol.row),
    grp('Music', mus.row, musVol.row, moods),
    grp('Comfort', reduce.row, hap.row),
    el(doc, 'p', 'lw-sound-note', 'Every sound is synthesized on your device as you use the app. Nothing is downloaded.'),
  );

  const paint = () => {
    const p = g();
    for (const x of [sfx, sfxVol, mus, musVol, reduce, hap]) x.paint();
    sfxVol.input.disabled = !p.sfx; musVol.input.disabled = !p.music;
    root.classList.toggle('is-muted', p.muted);
    muteNote.hidden = !p.muted;
    for (const c of cards) {
      const on = c.dataset.mood === p.mood;
      c.setAttribute('aria-checked', on ? 'true' : 'false'); c.tabIndex = on ? 0 : -1;
      c.classList.toggle('is-on', on); c.classList.toggle('is-playing', on && p.music && !p.muted);
    }
  };
  paint();
  const off = sound.onChange(paint);
  return { el: root, destroy: off };
}

/**
 * A self-contained sheet with the panel, for pages without the shell's sheets (the legacy app, the dev board).
 * Closes on the scrim, the close button and Escape. Returns { close }.
 */
export function openSettingsSheet(sound, { doc = globalThis.document, title = 'Sound' } = {}) {
  ensureCss(doc);
  const host = el(doc, 'div', 'lw-sound-sheet');
  const scrim = el(doc, 'div', 'lw-sound-sheet__scrim');
  const panel = el(doc, 'div', 'lw-sound-sheet__panel');
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', title);
  const head = el(doc, 'div', 'lw-sound-sheet__head');
  const x = el(doc, 'button', 'lw-sound-sheet__x'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.append(icon(doc, 'close'));
  const h = el(doc, 'h2', 'lw-sound-sheet__title');
  h.append(doc.createTextNode(`${title} `), el(doc, 'em', 'lw-sound-serif', 'settings.'));
  head.append(h, x);
  const p = settingsPanel(sound, { doc });
  panel.append(head, p.el);
  host.append(scrim, panel);
  doc.body.append(host);
  sound.play('sheetOpen');
  requestAnimationFrame(() => host.classList.add('is-open'));
  let closed = false;
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  function close() {
    if (closed) return; closed = true;
    sound.play('sheetClose');
    doc.removeEventListener('keydown', onKey, true);
    host.classList.remove('is-open');
    p.destroy();
    setTimeout(() => host.remove(), 280);
  }
  scrim.addEventListener('click', close); x.addEventListener('click', close);
  doc.addEventListener('keydown', onKey, true);
  setTimeout(() => x.focus(), 30);
  return { close };
}

/** The legacy app's floating pair (mute + settings); the shell puts muteButton() in its header instead. */
export function soundFab(sound, { doc = globalThis.document } = {}) {
  ensureCss(doc);
  const wrap = el(doc, 'div', 'lw-sound-fab');
  const tune = el(doc, 'button', 'lw-sound-mute lw-sound-fab__tune'); tune.type = 'button';
  tune.setAttribute('aria-label', 'Sound settings'); tune.title = 'Sound settings';
  tune.append(icon(doc, 'tune'));
  tune.addEventListener('click', () => openSettingsSheet(sound, { doc }));
  wrap.append(muteButton(sound, { doc }), tune);
  return wrap;
}
