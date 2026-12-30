// Receipts (placeholder): the decisions Leeway made for your agents.
import { h, card, stamp, skeleton } from '../../ds/ui.js';
import { comingScreen } from '../coming.js';

export const meta = { id: 'receipts', title: 'Receipts', icon: 'receipts', order: 20, needs: [], parent: 'more' };

export function mount(root, ctx) {
  const preview = card({ attrs: { class: 'scr-receipts__paper' } },
    h('div.scr-receipts__head', null, h('span.lw-mono', { text: 'Leeway · policy check' }), stamp('paid')),
    skeleton({ lines: 3 }));
  return comingScreen(root, ctx, {
    back: true, kicker: 'Receipts', title: 'Every decision,', accent: 'on paper.',
    lede: 'Each payment your agents asked for, what Leeway decided, and the line it printed.',
    preview,
    features: [
      ['receipts', 'One receipt per decision', 'Paid, Held or Refused'],
      ['clock', 'Newest first', 'From your agents\' ledger'],
    ],
  });
}
