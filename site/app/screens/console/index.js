// Owner console (placeholder until the console branch lands).
import { h, card, stamp, skeleton } from '../../ds/ui.js';
import { comingScreen, ghostRows } from '../coming.js';

export const meta = { id: 'console', title: 'Console', icon: 'console', order: 10, needs: [], tab: true };

export function mount(root, ctx) {
  const preview = card({ tone: 'gold' },
    h('div.scr-console__top', null, h('span.lw-kicker', { text: 'Spent today' }), stamp('held')),
    skeleton({ lines: 0, block: 44, label: 'No data yet' }),
    h('div.scr-console__gauge', null, h('i')),
    ghostRows(3));
  return comingScreen(root, ctx, {
    brand: true, kicker: 'Owner console', title: 'Your agents,', accent: 'at a glance.',
    lede: 'What your agents spent today, what waits for your approval, and the limits that hold them, right in Telegram.',
    preview,
    features: [
      ['console', 'Spend against your limits', 'Per payment and per day, as Leeway counts them'],
      ['clock', 'Payments held for you', 'Approve or refuse from your phone'],
      ['receipts', 'Every decision, with its receipt', 'The line Leeway printed, and why'],
    ],
  });
}
