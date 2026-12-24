// Crew Pass (placeholder until the crew branch lands). Crew Pass = access to hosted protection tools, nothing else.
import { h, ico } from '../../ds/ui.js';
import { comingScreen } from '../coming.js';

export const meta = { id: 'crew', title: 'Crew', icon: 'crew', order: 30, needs: [], tab: true };

export function mount(root, ctx) {
  const preview = h('div.scr-crew__pass', null,
    h('i.scr-crew__sheen', { 'aria-hidden': 'true' }),
    h('div.scr-crew__row', null, h('span.lw-mono', { text: 'Leeway' }), h('span.lw-mono.scr-crew__tag', { text: 'Crew' })),
    ico('sail', 'scr-crew__sail'),
    h('p.scr-crew__name.lw-serif', { text: 'Crew Pass' }),
    h('p.scr-crew__sub.lw-mono', { text: 'Hosted protection tools' }));
  return comingScreen(root, ctx, {
    kicker: 'Crew Pass', title: 'Your crew,', accent: 'your pass.',
    lede: 'Crew Pass opens Leeway\'s hosted protection tools. Soon you will see your pass and link it here.',
    preview,
    features: [
      ['crew', 'Your pass and its status', 'Linked to your Telegram account'],
      ['bolt', 'The hosted tools it opens', 'Each one explained in a line'],
    ],
  });
}
