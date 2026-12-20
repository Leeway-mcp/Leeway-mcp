// Leeway flywheel: an interactive wheel of products, each leading to the next (no dependencies).
// Status lives in one attribute per node: data-status="live|launching|built|soon" on .fw-node.
// This script mirrors it to the node's panel and shows the panel's "open" link (data-href) only while live.
import { t } from './i18n.js';
const root = document.getElementById('fw');
if (root) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const nodes = [...root.querySelectorAll('.fw-node')];
  const panels = nodes.map((n) => document.getElementById(n.getAttribute('aria-controls')));
  const wheel = document.getElementById('fwWheel');
  const stage = document.getElementById('fwStage');
  const START = -135; // angle of the first node; nodes sit every 45° clockwise
  const OPEN = {
    'fw-t-quiz': t('Play Sign or Don\'t', '玩 Sign or Don\'t', 'Sign or Don\'t 플레이'),
    'fw-t-glass': t('Try the Glass Agent', '试试 Glass Agent', 'Glass Agent 체험하기'),
    'fw-t-crew': t('Get Crew Pass', '获取 Crew Pass', 'Crew Pass 받기'),
  };

  nodes.forEach((n, i) => {
    const p = panels[i];
    if (!p) return;
    p.dataset.status = n.dataset.status || '';
    const slot = p.querySelector('[data-cta]');
    if (slot && n.dataset.status === 'live' && n.dataset.href) {
      const a = document.createElement('a');
      a.className = 'btn btn--gold';
      a.href = n.dataset.href;
      a.textContent = `${OPEN[n.id] || t('Open', '打开', '열기')} `;
      const i2 = document.createElement('i');
      i2.textContent = '→';
      a.append(i2);
      slot.append(a);
    }
  });

  let cur = 0;
  let angle = START; // cumulative, so the orbit keeps turning clockwise
  let touched = false;

  function show(i, { focus = false, clockwise = false } = {}) {
    i = (i + nodes.length) % nodes.length;
    const target = START + i * 45;
    let d = (((target - angle) % 360) + 360) % 360; // clockwise distance
    if (!clockwise && d > 180) d -= 360; // a pick by hand takes the short way
    angle += d;
    cur = i;
    nodes.forEach((n, k) => {
      const on = k === i;
      n.setAttribute('aria-selected', String(on));
      n.tabIndex = on ? 0 : -1;
      if (panels[k]) panels[k].hidden = !on;
    });
    wheel.style.setProperty('--fw-a', `${angle + 90}deg`);
    wheel.style.setProperty('--fw-sweep', String(Math.max(0.01, i * 45)));
    if (stage) stage.textContent = nodes[i].dataset.stage || '';
    if (focus) nodes[i].focus();
  }

  const stop = () => { touched = true; };
  nodes.forEach((n, i) => {
    n.addEventListener('click', () => { stop(); show(i); });
    // hover intent: a pointer crossing the wheel on its way to the panel does not flip the example
    let hover = 0;
    n.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse') return;
      hover = setTimeout(() => { stop(); if (cur !== i) show(i); }, 140);
    });
    n.addEventListener('pointerleave', () => clearTimeout(hover));
    n.addEventListener('keydown', (e) => {
      const k = e.key;
      let to = null;
      if (k === 'ArrowRight' || k === 'ArrowDown') to = i + 1;
      else if (k === 'ArrowLeft' || k === 'ArrowUp') to = i - 1;
      else if (k === 'Home') to = 0;
      else if (k === 'End') to = nodes.length - 1;
      if (to === null) return;
      e.preventDefault();
      stop();
      show(to, { focus: true });
    });
  });
  const next = document.getElementById('fwNext');
  if (next) next.addEventListener('click', () => { stop(); show(cur + 1, { clockwise: true }); });
  root.addEventListener('focusin', stop);

  show(0);

  // a slow guided turn while the wheel is on screen, until someone touches it (never with reduced motion)
  if (!reduced && 'IntersectionObserver' in window) {
    let timer = 0;
    const tick = () => { if (!touched && !document.hidden) show(cur + 1, { clockwise: true }); };
    new IntersectionObserver((entries) => {
      const vis = entries.some((e) => e.isIntersecting);
      clearInterval(timer);
      if (vis && !touched) timer = setInterval(() => { if (touched) clearInterval(timer); else tick(); }, 4800);
    }, { threshold: 0.45 }).observe(wheel);
  }
}
