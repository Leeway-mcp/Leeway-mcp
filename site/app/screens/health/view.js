// Health views shared by the Health screen and the Setup screen's Verify step: the score ring, the status words, an item
// card and a copyable command. DOM through ds/ui.js h() only; every text from doctor goes in through textContent.
import { h, ico } from '../../ds/ui.js';

// the SVG namespace, taken from a constant icon the parser built (shell/icons.js does the same): no URL in app text
let ns = null;
export const svgNs = () => (ns ??= ico('dot').firstElementChild?.namespaceURI);
export const svg = (tag, attrs = {}) => { const el = document.createElementNS(svgNs(), tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); return el; };

/** Status -> [word, tone]. The word is always shown next to the colour. */
export const STATUS = Object.freeze({ ok: ['OK', 'ok'], warn: ['Check', 'hold'], todo: ['To do', 'gold'], bad: ['Problem', 'no'], unknown: ['Not checked', 'mute'] });
export const statusBadge = (s) => { const [w, t] = STATUS[s] ?? STATUS.unknown; return h(`span.lw-badge.is-${t}`, { text: w }); };

/** The score ring: a 0-100 arc drawn with stroke-dashoffset (CSSOM, no inline style attribute). */
export function scoreRing(score, { size = 132, label = 'Health score' } = {}) {
  const r = 52, c = 2 * Math.PI * r;
  const s = svg('svg', { viewBox: '0 0 120 120', width: size, height: size, class: 'hl-ring__svg', 'aria-hidden': 'true' });
  const defs = svg('defs');
  const g = svg('linearGradient', { id: `hlg${Math.random().toString(36).slice(2, 8)}`, x1: '0', y1: '0', x2: '1', y2: '1' });
  for (const [o, col] of [['0', '#fff2c4'], ['.55', '#e7b94f'], ['1', '#8a5a17']]) g.append(svg('stop', { offset: o, 'stop-color': col }));
  defs.append(g);
  const track = svg('circle', { cx: 60, cy: 60, r, class: 'hl-ring__track' });
  const arc = svg('circle', { cx: 60, cy: 60, r, class: 'hl-ring__arc', stroke: `url(#${g.id})`, 'stroke-dasharray': c.toFixed(2), 'stroke-dashoffset': c.toFixed(2), transform: 'rotate(-90 60 60)' });
  s.append(defs, track, arc);
  const n = h('span.hl-ring__n.lw-num', { text: score == null ? '–' : String(score) });
  const el = h('div.hl-ring', { role: 'img', 'aria-label': score == null ? `${label}: not checked yet` : `${label}: ${score} of 100` }, s, h('span.hl-ring__c', null, n, h('span.hl-ring__of.lw-mono', { text: score == null ? 'not checked' : 'of 100' })));
  el.set = (v) => {
    const f = v == null ? 0 : Math.max(0, Math.min(100, v)) / 100;
    arc.style.strokeDashoffset = (c * (1 - f)).toFixed(2);
    n.textContent = v == null ? '–' : String(v);
  };
  requestAnimationFrame(() => requestAnimationFrame(() => el.set(score)));
  return el;
}

/** A command with a copy button. `copy(text)` -> Promise<boolean>. */
export function cmdLine(cmd, { copy, label = 'Copy command' } = {}) {
  const b = h('button.hl-cmd__copy', { type: 'button', 'aria-label': `${label}: ${cmd}` }, ico('copy'));
  b.addEventListener('click', async (e) => { e.stopPropagation(); const ok = await copy?.(cmd); b.classList.toggle('is-done', Boolean(ok)); setTimeout(() => b.classList.remove('is-done'), 1400); });
  return h('div.hl-cmd', null, h('code.hl-cmd__t', { text: cmd }), b);
}

/** One scorecard item: title and status, the one-line verdict, then (open) what it is, why, doctor's words and the fix. */
export function itemCard(it, { copy, extra = null, open = false } = {}) {
  const head = h('button.hl-item__head', { type: 'button', 'aria-expanded': open ? 'true' : 'false' },
    h('span.hl-item__dot', { 'data-s': it.status }),
    h('span.hl-item__body', null, h('span.hl-item__t', { text: it.title }), h('span.hl-item__say', { text: it.say })),
    statusBadge(it.status), ico('chevron', 'hl-item__chev'));
  const src = it.source === 'console' ? 'From your Owner Console' : it.source === 'you' ? 'Your own note' : it.detail ? 'From your doctor output' : null;
  const more = h('div.hl-item__more', null,
    h('p.hl-item__p', null, h('b', { text: 'What it is. ' }), it.what),
    h('p.hl-item__p', null, h('b', { text: 'Why it matters. ' }), it.why),
    it.detail ? h('div.hl-item__doc', null, h('span.lw-mono', { text: src ?? 'Doctor' }), h('p', { text: it.detail })) : src && it.source !== 'doctor' ? h('p.hl-item__src.lw-mono', { text: src }) : null,
    it.fix ? h('p.hl-item__fix', null, h('b', { text: 'Fix. ' }), it.fix) : null,
    ...(it.cmds ?? []).map((c) => cmdLine(c, { copy })),
    extra);
  const el = h(`div.hl-item.is-${it.status}${open ? '.is-open' : ''}`, { 'data-item': it.id }, head, more);
  head.addEventListener('click', () => { const o = !el.classList.contains('is-open'); el.classList.toggle('is-open', o); head.setAttribute('aria-expanded', o ? 'true' : 'false'); });
  return el;
}
