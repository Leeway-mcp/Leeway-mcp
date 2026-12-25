// Settings (#/settings, under More): app settings that live on the Crew service. For now one: "Weekly summary in the
// bot", the weekly digest from @LeewayProBot (community/crew/lib/digest), off until the user turns it on here or in
// Crew > Alerts. The card itself is digest-card.js; its view models are model.js.
import { h, header, section, list, row } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import { BOT_URL } from '../../shell/copy.js';
import { createDigestCard } from './digest-card.js';

export const meta = { id: 'settings', title: 'Settings', icon: 'clock', order: 70, needs: ['auth'], parent: 'more' };

const RULES = [
  ['Off until you turn it on', 'Nothing is sent before you flip the switch. The card above shows when the first one comes.'],
  ['One message a week', 'At most one, on the day shown above. No reminders in between.'],
  ['Off any time', 'Turn it off here or in Crew > Alerts. Off deletes the setting; the bot keeps nothing for it.'],
];

export function mount(root, ctx) {
  const card = createDigestCard(ctx);
  const head = header({ kicker: 'Settings', title: 'Your', accent: 'settings.', back: true });
  const rules = h('ol.scr-settings__rules', null, RULES.map(([t, s], i) => h('li', null,
    h('span.scr-settings__n.lw-mono', { text: String(i + 1).padStart(2, '0') }), h('span', null, h('b', { text: t }), h('span', { text: s })))));
  const body = h('div.lw-stack', null,
    section('In the bot', 'weekly'), card.el,
    section('How it works'), rules,
    section('Elsewhere'), list(row({ icon: 'send', title: '@LeewayProBot', sub: '/alerts and /status answer any day of the week', href: BOT_URL })));
  root.append(head, body);
  [head, ...body.children].forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: 30 + i * 50 }));
  card.load();
  return { unmount() { card.destroy(); root.replaceChildren(); } };
}
