// Check before you pay (placeholder until the check branch lands).
import { h, card, stamp, skeleton } from '../../ds/ui.js';
import { comingScreen } from '../coming.js';

export const meta = { id: 'check', title: 'Check', icon: 'check', order: 20, needs: [], tab: true };

export function mount(root, ctx) {
  const preview = card({},
    h('div.scr-check__field', null, h('span.lw-mono', { text: 'Address or payment link' }), skeleton({ lines: 1 })),
    h('div.scr-check__stamps', null, stamp('paid'), stamp('held'), stamp('refused')));
  return comingScreen(root, ctx, {
    kicker: 'Check before you pay', title: 'Look first,', accent: 'pay second.',
    lede: 'Paste where your agent wants to send money and see what Leeway would do with it, before anything moves.',
    preview,
    features: [
      ['check', 'Look up an address or a payment request', 'Before your agent pays it'],
      ['spark', 'A plain verdict', 'Paid, Held or Refused, with the reason'],
      ['lock', 'Nothing is sent from here', 'A check never moves money'],
    ],
  });
}
