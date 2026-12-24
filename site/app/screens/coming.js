// A "coming" screen: header, what the screen will do, a layout preview with no data, and a way to something live.
// Placeholders only; the real screens replace their folder's index.js.
import { h, header, badge, card, row, list, button, section, skeleton } from '../ds/ui.js';
import { anim } from '../ui/fx.js';

export function comingScreen(root, ctx, { kicker, title, accent, lede, preview = null, features = [], brand = false, back = false }) {
  const name = ctx.tg.user?.firstName;
  const head = header({ kicker: brand && name ? `Hi, ${name}` : kicker, title, accent, brand, back, aside: badge(ctx.t('state.coming'), 'gold') });
  const body = h('div.lw-stack',
    null,
    h('p.lw-lede', { text: lede }),
    preview ? h('div.lw-preview', null, preview, h('p.lw-preview__cap.lw-mono', { text: 'Layout preview · no data yet' })) : null,
    features.length ? [section('What it will do'), list(...features.map(([ic, t, s]) => row({ icon: ic, title: t, sub: s })))] : null,
    card({ tone: 'glass' }, h('p.lw-card__t', { text: 'Live now' }), h('p.lw-card__b', { text: 'Break the Limit: you are the agent, Leeway holds the line.' }),
      button({ text: 'Play Break the Limit', kind: 'secondary', icon: 'play', block: true, nav: '#/play' })));
  root.append(head, body);
  const items = [head, ...body.children];
  items.forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }], { duration: 560, delay: 40 + i * 60 }));
  return { unmount() { root.replaceChildren(); } };
}

export const ghostRows = (n = 3) => h('div.lw-ghost', null, ...Array.from({ length: n }, () => h('div.lw-ghost__row', null, h('i.lw-ghost__dot'), skeleton({ lines: 2 }), h('i.lw-ghost__end'))));
