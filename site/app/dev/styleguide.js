// The living styleguide: every design-system component, rendered by ds/ui.js exactly as the app renders it.
// The direction is written down in DIRECTION.md (an instrument panel: flat surfaces, one face, gold as a signal).
// Sample values here are labelled as samples; nothing on this page is live data.
import {
  h, ico, header, section, badge, stamp, landStamp, amount, countdown, card, row, list, button, skeleton, empty, segmented, createToaster, createSheets,
  verdict, stat, stats, delta, sparkline, meter, ledgerRow, ledger, timeline, kv, note, chip,
} from '../ds/ui.js';
import { ICONS } from '../shell/icons.js';

const root = document.getElementById('sg');
const nav = document.querySelector('.sg-nav');
const toast = createToaster(document.getElementById('toasts'));
const sheet = createSheets(document.getElementById('sheets'));

function sec(id, title, lede, ...kids) {
  const el = h('section.sg-sec', { id }, h('h2', { text: title }), lede ? h('p', { text: lede }) : null, ...kids);
  root.append(el);
  nav.append(h('a', { href: `#${id}`, text: title }));
  return el;
}
const swatch = (v, name, use) => { const i = h('i'); i.style.background = `var(${v})`; return h('div.sg-sw', null, i, h('p', null, name, h('span', { text: `${v} · ${use}` }))); };

// ---- colour ----------------------------------------------------------------------------------------------------------
sec('colour', 'Colour', 'Ink and three flat surface steps carry everything. Gold is a signal, not a finish: the primary action, the lit tab marker, the limit tick and Leeway\'s own mark. The verdict colours always come with their word. Amber (Held) is not gold.',
  h('h3.sg-h3', { text: 'Surfaces' }),
  h('div.sg-grid.is-sw', null, swatch('--lw-ink', 'Ink', 'the page'), swatch('--lw-surface-1', 'Surface 1', 'cards, lists'), swatch('--lw-surface-2', 'Surface 2', 'inset, icon tiles'), swatch('--lw-surface-3', 'Surface 3', 'selected, pressed'), swatch('--lw-glass-solid', 'Glass', 'floating chrome only')),
  h('h3.sg-h3', { text: 'Text' }),
  h('div.sg-grid.is-sw', null, swatch('--lw-fg', 'Text', 'figures, titles'), swatch('--lw-fg-2', 'Text 2', 'body'), swatch('--lw-mute', 'Muted', 'labels, 6:1'), swatch('--lw-mute-2', 'Muted 2', 'captions, 4.8:1')),
  h('h3.sg-h3', { text: 'Signal' }),
  h('div.sg-grid.is-sw', null, swatch('--lw-gold-btn', 'Gold', 'primary action'), swatch('--lw-gold', 'Gold line', 'tab marker, limit tick'), swatch('--lw-ok', 'Paid', 'inside the limits'), swatch('--lw-hold', 'Held', 'waits for the owner'), swatch('--lw-no', 'Refused', 'refused or blocked'), swatch('--lw-info', 'Info', 'neutral notices'), swatch('--lw-fire-grad', 'Ember', 'burns only')));

// ---- type ------------------------------------------------------------------------------------------------------------
sec('type', 'Type', 'Instrument Sans is the one face, for words and figures alike; figures are tabular so columns line up. Labels are sentence case, never tracked capitals. JetBrains Mono is for machine strings only (addresses, hashes, commands). Instrument Serif italic may set one short phrase of a title, in pale ink.',
  h('div.sg-type.sg-phone', null,
    h('p.lw-kicker', { text: 'Label · 12, muted, sentence case' }),
    h('h1.lw-title', null, 'Display 32 ', h('span.lw-serif', { text: 'one accent.' })),
    section('Section · 17 semibold', 'aside'),
    h('p.lw-lede', { text: 'Body 15/1.5. Short lines, plain words, one idea per sentence.' }),
    h('div.sg-figs', null, h('span', { text: '1,204.50' }), h('span', { text: '880.05' }), h('span', { text: '12.00' })),
    h('p.lw-data', { text: '0x7f36…be1b · machine strings only' })));

// ---- header ----------------------------------------------------------------------------------------------------------
sec('header', 'Screen header', 'Brand on tab roots, a back arrow on child screens (hidden when Telegram shows its own), a label, a title, and at most one aside. No lede longer than two lines.',
  h('div.sg-grid', null,
    card({}, header({ brand: true, kicker: 'Owner console', title: 'Your agents', aside: badge('Coming') })),
    card({}, header({ back: true, kicker: 'Receipts', title: 'Every decision,', accent: 'on paper.' }))));

// ---- data display ----------------------------------------------------------------------------------------------------
sec('data', 'Stats and deltas', 'A figure leads, its label sits above in the label voice, context below. A delta says which way is good: spend going up is not green. Stats sit side by side in one panel split by hairlines, never in nested cards.',
  h('div.sg-phone', null,
    stats(
      stat({ label: 'Spent today', value: amount(12.4, { size: 's' }), sub: 'Sample', delta: delta(18, { suffix: '%', good: 'down' }) }),
      stat({ label: 'Held', value: '2', sub: 'waiting for you' }),
      stat({ label: 'Refused', value: '1', delta: delta(-1, { good: 'down' }) })),
    h('div.sg-gap'),
    card({}, stat({ label: 'Sample figure, large', value: amount(4.2, { size: 'l' }), size: 'l', sub: 'of a $20 day' }))));

sec('meter', 'The limit line', 'Leeway\'s signature. An ink fill for what was used, a gold tick where the limit is. Past the tick the fill turns red; it never animates on its own.',
  h('div.sg-phone.sg-stack', null,
    card({}, meter({ label: 'Sample · per day', value: 12.4, limit: 20, max: 25, text: '$12.40 of $20' })),
    card({}, meter({ label: 'Sample · over the limit', value: 23, limit: 20, max: 25, text: '$23.00 of $20' }))));

sec('spark', 'Sparkline', 'A trend in a line, no axes. A dashed gold rule marks the limit when there is one. The label says what the line is for screen readers.',
  h('div.sg-phone', null, card({}, h('div.sg-spark', null, stat({ label: 'Sample · spend per day', value: amount(12.4, { size: 's' }) }), sparkline([3, 6, 4, 9, 7, 12, 10, 14, 12.4], { limit: 20, label: 'Sample spend per day for nine days, under the limit' })))));

sec('ledger', 'Ledger rows and verdicts', 'A decision is a row: what, when and how much, with the verdict as a rail on the left and its word on the right. The colour never stands alone.',
  h('div.sg-phone', null,
    ledger(
      ledgerRow({ title: 'Sample · dataset purchase', sub: 'research-bot · 14:02', amount: amount(5, { size: 's' }), verdict: 'paid' }),
      ledgerRow({ title: 'Sample · new merchant', sub: 'shop-agent · 13:40', amount: amount(48, { size: 's' }), verdict: 'held', nav: '#/x' }),
      ledgerRow({ title: 'Sample · raise your limit email', sub: 'shop-agent · 13:12', amount: amount(50, { size: 's' }), verdict: 'refused' })),
    h('div.sg-gap'),
    h('div.sg-row', null, verdict('paid'), verdict('held'), verdict('refused'), verdict('blocked'))));

sec('timeline', 'Timeline and read-outs', 'A timeline lists events newest first, dot in the verdict colour. A key/value read-out replaces small tables.',
  h('div.sg-grid', null,
    card({}, timeline([
      { title: 'Sample · approved by the owner', sub: 'Held payment released', at: '14:20', tone: 'ok' },
      { title: 'Sample · parked for the owner', sub: 'Over the per-payment limit', at: '14:02', tone: 'hold' },
      { title: 'Sample · agent asked to pay', at: '14:01' }])),
    h('div', null, kv([['Sample · network', 'Base'], ['Per payment', amount(5, { size: 's' })], ['Owner key', 'held by the human', 'ok'], ['Last check', '—']]))));

// ---- buttons ---------------------------------------------------------------------------------------------------------
const busyBtn = button({ text: 'Approve', kind: 'primary', onClick: () => { busyBtn.busy(true); setTimeout(() => { busyBtn.busy(false); toast('Approved (sample)', { kind: 'ok' }); }, 1400); } });
sec('buttons', 'Buttons', 'One primary (flat gold) action per screen. Inside Telegram it is Telegram\'s MainButton; outside, the shell draws the same bar. A disabled primary goes grey, never a muddy gold. Press: scale .97 in 120 ms.',
  h('div.sg-row', null, busyBtn, button({ text: 'Secondary', kind: 'secondary', icon: 'receipts' }), button({ text: 'Ghost', kind: 'ghost' }), button({ text: 'Refuse', kind: 'danger', icon: 'close' })),
  h('div.sg-row.sg-sizes', null, button({ text: 'Large 52', size: 'l' }), button({ text: 'Medium 44', size: 'm', kind: 'secondary' }), button({ text: 'Small 34', size: 's', kind: 'secondary' })),
  h('p.sg-note', { text: 'Tap Approve: busy state, then a toast' }));

// ---- chips, segments -------------------------------------------------------------------------------------------------
const chips = [chip({ text: 'All networks', on: true }), chip({ text: 'Base', count: 6 }), chip({ text: 'Arbitrum', count: 2 })];
chips.forEach((c) => c.addEventListener('click', () => chips.forEach((o) => o.on(o === c))));
sec('controls', 'Chips and segments', 'Chips filter a list; the chosen one is lit ink, not gold. A segmented control switches two to four views of one thing.',
  h('div.sg-phone.sg-stack', null, h('div.sg-row', null, ...chips), segmented([['today', 'Today'], ['week', 'Week'], ['all', 'All']], 'today', (k) => toast(`Showing ${k} (sample)`))));

// ---- badges and stamps -----------------------------------------------------------------------------------------------
const stamps = h('div.sg-row', null, stamp('paid'), stamp('held'), stamp('refused'), stamp('blocked'));
sec('stamps', 'Badges and stamps', 'Badges are states, in sentence case on a tint. The rubber stamp is the one place that keeps mono capitals: it is printed, not typed. It lands once in 260 ms with a haptic and never loops.',
  h('div.sg-row', null, badge('Live', 'ok'), badge('Coming'), badge('Held', 'hold'), badge('Offline', 'no'), badge('Beta', 'info'), badge('Burns', 'fire')),
  h('div.sg-demo', null, stamps), button({ text: 'Land the stamps', kind: 'secondary', size: 'm', onClick: () => [...stamps.children].forEach((s, i) => setTimeout(() => landStamp(s), i * 120)) }));

// ---- amounts and countdowns ------------------------------------------------------------------------------------------
sec('numbers', 'Amounts and countdowns', 'Money is tabular, the currency sign and cents dimmed. A value that did not load is an em dash, never a guess. Countdowns stop when their screen unmounts.',
  h('div.sg-grid', null,
    card({}, h('p.lw-kicker', { text: 'Sample values' }), h('div.sg-row', null, amount(20, { size: 'xl' }), amount(4.2, { size: 'l' }), amount(5, { size: 'm', tone: 'ok' }), amount(50, { size: 's', tone: 'no' }), amount(Number.NaN, { size: 'm' }))),
    card({}, countdown(Date.now() + 2 * 3600e3 + 14 * 60e3, { label: 'Sample: approval expires in', total: 3 * 3600e3 }), h('p.sg-note', { text: 'Sample timer, starts at page load' }))));

// ---- surfaces --------------------------------------------------------------------------------------------------------
sec('surfaces', 'Cards, lists and notes', 'Flat panels on ink, one level deep. A gold hairline marks the one panel that is Leeway speaking; ember is burns. A note is an inset line with a coloured rail, not another card.',
  h('div.sg-grid', null,
    card({}, h('p.lw-card__t', { text: 'Card' }), h('p.lw-card__b', { text: 'Surface 1, hairline edge.' })),
    card({ tone: 'gold' }, h('p.lw-card__t', { text: 'Leeway card' }), h('p.lw-card__b', { text: 'Gold hairline, one per screen.' })),
    card({ tone: 'fire' }, h('p.lw-card__t', { text: 'Ember card' }), h('p.lw-card__b', { text: 'Burns only.' }))),
  h('div.sg-gap'),
  h('div.sg-phone.sg-stack', null,
    note('Sample: this copy of the index is older than 8 days.', { tone: 'hold' }),
    note('Sample: nothing leaves this phone.', { tone: 'info', icon: 'lock' }),
    list(
      row({ icon: 'console', title: 'Row with a chevron', sub: 'Goes somewhere in the app', nav: '#/x' }),
      row({ icon: 'receipts', title: 'Row with a value', sub: 'Trailing badge or amount', value: verdict('held') }),
      row({ icon: 'send', title: 'External link', sub: 'Opens through Telegram', href: 'https://t.me/LeewayProBot' }))));

// ---- states ----------------------------------------------------------------------------------------------------------
sec('states', 'Loading, empty and error', 'Skeletons hold the layout. An empty state is an invitation: what goes here, the steps to get it, one button. An error says what happened and the one way forward, without apologising.',
  h('div.sg-grid', null,
    card({}, skeleton({ lines: 0, block: 44 }), h('div.sg-gap'), skeleton({ lines: 3 })),
    empty({ icon: 'receipts', title: 'No receipts yet', body: 'Each payment your agent asks for lands here with its verdict.', steps: ['Install leeway-mcp', 'Set your limits', 'Let your agent ask to pay'], action: button({ text: 'Open the docs', kind: 'secondary', icon: 'about' }) }),
    empty({ icon: 'lock', title: 'Open it in Telegram', body: 'This screen signs you in with your Telegram account.', action: button({ text: 'Open @LeewayProBot', icon: 'send' }) }),
    empty({ icon: 'warn', tone: 'no', title: 'Could not reach leeway.icu', body: 'The figures stay as they were. Check the connection, then try again.', action: button({ text: 'Try again', kind: 'secondary', icon: 'refresh' }) })));

// ---- feedback --------------------------------------------------------------------------------------------------------
sec('feedback', 'Toasts and sheets', 'A toast confirms (Copied, Approved) and goes; it never carries a decision. A sheet asks for one: it rises in 320 ms on the drawer curve and closes on the scrim, Escape, Telegram\'s back button or a drag down.',
  h('div.sg-row', null,
    button({ text: 'Toast', kind: 'secondary', size: 'm', onClick: () => toast('Copied') }),
    button({ text: 'Toast: ok', kind: 'secondary', size: 'm', onClick: () => toast('Approved (sample)', { kind: 'ok' }) }),
    button({ text: 'Toast: error', kind: 'secondary', size: 'm', onClick: () => toast('Could not reach leeway.icu', { kind: 'error' }) }),
    button({ text: 'Open a sheet', size: 'm', onClick: openSheet })));
function openSheet() {
  const s = sheet({
    title: 'Approve this payment?',
    body: h('div.lw-stack', null, kv([['Sample · amount', amount(12.5, { size: 's' })], ['Limit', amount(5, { size: 's' })], ['Verdict', verdict('held')]]), h('p', { text: 'Sample: your agent asked for more than its per-payment limit. Leeway parked it for you.' })),
    actions: [button({ text: 'Approve', block: true, onClick: () => s.close('ok') }), button({ text: 'Refuse', kind: 'danger', block: true, onClick: () => s.close('no') })],
  });
  s.closed.then((v) => { if (v) toast(v === 'ok' ? 'Approved (sample)' : 'Refused (sample)', { kind: v === 'ok' ? 'ok' : 'error' }); });
}

// ---- icons -----------------------------------------------------------------------------------------------------------
sec('icons', 'Icons', '24 px grid, 1.7 px stroke, round caps, drawn in text colour. No emoji and no text glyphs as icons anywhere in the app.',
  h('div.sg-row', null, ...Object.keys(ICONS).filter((k) => k !== 'sail').map((k) => h('span.sg-ico', { title: k }, ico(k), h('span.sg-ico__k', { text: k })))));

// ---- motion ----------------------------------------------------------------------------------------------------------
const MOTION = [
  ['Press', 'scale .97 in 120 ms, ease-out', 'none'],
  ['Tab switch', '120 ms out (8 px), 200 ms in (12 px, 40 ms later), no stagger', 'opacity only'],
  ['Tab marker', '220 ms slide, ease-out, no stretch', 'jumps'],
  ['Push / pop', '320 ms on the drawer curve (.32,.72,0,1); pop out 260 ms', 'opacity only'],
  ['Sheet', '320 ms rise on the drawer curve, 200 ms fall', 'fade'],
  ['Toast', '220 ms in, 160 ms out', 'fade'],
  ['Stamp', '260 ms land (scale 1.5 to 1, rotate -12 to -8 deg)', 'appears'],
  ['Idle', 'nothing loops except a loading shimmer', 'static'],
];
sec('motion', 'Motion', 'Transform and opacity only. Exits are faster than entrances. Things seen tens of times a day (tabs, rows) barely move; rare moments (a stamp) may land. Every animation goes through ui/fx.js anim(), which under reduced motion keeps only a short fade.',
  h('table.sg-table', null, h('thead', null, h('tr', null, h('th', { text: 'What' }), h('th', { text: 'Motion' }), h('th', { text: 'Reduced motion' }))),
    h('tbody', null, ...MOTION.map(([a, b, c]) => h('tr', null, h('td', { text: a }), h('td', { text: b }), h('td', { text: c }))))));
