// The living styleguide: every design-system component, rendered by ds/ui.js exactly as the app renders it.
// Demo values here are labelled as demos; nothing on this page is live data.
import { h, ico, header, section, badge, stamp, landStamp, amount, countdown, card, row, list, button, skeleton, empty, segmented, createToaster, createSheets } from '../ds/ui.js';
import { ICONS } from '../shell/icons.js';

const root = document.getElementById('sg');
const nav = document.querySelector('.sg-nav');
const toast = createToaster(document.getElementById('toasts'));
const sheet = createSheets(document.getElementById('sheets'));

function sec(id, title, note, ...kids) {
  const el = h('section.sg-sec', { id }, h('h2', { text: title }), note ? h('p', { text: note }) : null, ...kids);
  root.append(el);
  nav.append(h('a', { href: `#${id}`, text: title }));
  return el;
}

// ---- colour ----------------------------------------------------------------------------------------------------------
const SW = [
  ['--lw-ink', 'Ink', 'the base, #07070b'], ['--lw-ink-2', 'Ink 2', 'raised'], ['--lw-ink-3', 'Ink 3', 'sheets, rails'], ['--lw-ink-4', 'Ink 4', 'pressed'],
  ['--lw-gold-hi', 'Gold high', '#fff2c4'], ['--lw-gold', 'Gold', '#e7b94f, Leeway itself'], ['--lw-gold-lo', 'Gold low', '#8a5a17'], ['--lw-gold-grad', 'Gold gradient', 'primary actions, the lit tab'],
  ['--lw-ok', 'Paid', 'a payment inside the limits'], ['--lw-hold', 'Held', 'parked for the owner'], ['--lw-no', 'Refused', 'refused or blocked'], ['--lw-fire-grad', 'Ember', 'burns only'],
  ['--lw-fg', 'Text', 'headings, values'], ['--lw-fg-2', 'Text 2', 'body'], ['--lw-mute', 'Muted', 'labels, captions'], ['--lw-glass', 'Smoked glass', 'cards, lists'],
];
sec('colour', 'Colour', 'Dark ink first. Gold means Leeway: the primary action, the lit tab, a serif accent. The three verdict colours appear only with their words (Paid, Held, Refused). Ember is for burns and nothing else.',
  h('div.sg-grid.is-sw', null, ...SW.map(([v, name, use]) => { const i = h('i'); i.style.background = `var(${v})`; return h('div.sg-sw', null, i, h('p', null, name, h('span', { text: `${v} · ${use}` }))); })));

// ---- type ------------------------------------------------------------------------------------------------------------
sec('type', 'Type', 'Instrument Sans for everything you read, Instrument Serif italic for one accent per heading (never a whole sentence), JetBrains Mono capitals for labels and kickers.',
  h('div.sg-type.sg-phone', null,
    h('p.lw-kicker', { text: 'Kicker · mono 11, gold' }),
    h('h1.lw-title', null, 'Display 40/30 ', h('span.lw-serif.lw-gold', { text: 'with an accent.' })),
    h('div.lw-sec', null, h('h2', { text: 'Section · serif 24' }), h('span.lw-mono', { text: 'aside' })),
    h('p.lw-lede', { text: 'Body 15/1.5, muted for ledes. Short lines, plain words, one idea per sentence.' }),
    h('p.lw-mono', { text: 'Label · mono 11 caps' })));

// ---- header ----------------------------------------------------------------------------------------------------------
sec('header', 'Screen header', 'Every screen opens with one: brand on tab roots, a back arrow on child screens (hidden when Telegram shows its own), a kicker, a title with a serif accent, and one aside (a badge or a chip).',
  h('div.sg-grid', null,
    card({}, header({ brand: true, kicker: 'Owner console', title: 'Your agents,', accent: 'at a glance.', aside: badge('Coming', 'gold') })),
    card({}, header({ back: true, kicker: 'Receipts', title: 'Every decision,', accent: 'on paper.' }))));

// ---- buttons ---------------------------------------------------------------------------------------------------------
const busyBtn = button({ text: 'Approve', kind: 'primary', onClick: () => { busyBtn.busy(true); setTimeout(() => { busyBtn.busy(false); toast('Approved (demo)', { kind: 'ok' }); }, 1400); } });
sec('buttons', 'Buttons', 'One primary (gold) action per screen, at the bottom where the thumb is. Inside Telegram the main action is Telegram\'s own MainButton (ctx.tg.mainButton); outside, the shell draws the same gold bar. Tap: scale .97 in 160 ms.',
  h('div.sg-row', null, busyBtn, button({ text: 'Secondary', kind: 'secondary', icon: 'receipts' }), button({ text: 'Ghost', kind: 'ghost' }), button({ text: 'Refuse', kind: 'danger', icon: 'close' })),
  h('div.sg-row.sg-sizes', null, button({ text: 'Large 54', size: 'l' }), button({ text: 'Medium 44', size: 'm', kind: 'secondary' }), button({ text: 'Small 34', size: 's', kind: 'secondary' })),
  h('p.sg-note', { text: 'Tap Approve: busy state, then a toast' }));

// ---- badges and stamps -----------------------------------------------------------------------------------------------
const stamps = h('div.sg-row', null, stamp('paid'), stamp('held'), stamp('refused'), stamp('blocked'));
sec('stamps', 'Badges and stamps', 'Badges are states (Live, Coming, Offline). Stamps are verdicts, the same words the game and the receipts print: Paid, Held, Refused, Blocked. A stamp lands once (scale 2.2 to 1, 300 ms) with a haptic; it never loops.',
  h('div.sg-row', null, badge('Live', 'ok'), badge('Coming', 'gold'), badge('Held', 'hold'), badge('Offline', 'no'), badge('Burns', 'fire'), badge('Draft', 'mute')),
  h('div.sg-demo', null, stamps), button({ text: 'Land the stamps', kind: 'secondary', size: 'm', onClick: () => [...stamps.children].forEach((s, i) => setTimeout(() => landStamp(s), i * 120)) }));

// ---- amounts and countdowns ------------------------------------------------------------------------------------------
sec('numbers', 'Amounts and countdowns', 'Money is tabular, the currency sign and cents dimmed. A value that did not load is an em dash, never a guess. Countdowns tick each second and stop when their screen unmounts (ctx.signal).',
  h('div.sg-grid', null,
    card({}, h('p.lw-kicker', { text: 'Demo values' }), h('div.sg-row', null, amount(20, { size: 'xl', tone: 'gold' }), amount(4.2, { size: 'l' }), amount(5, { size: 'm', tone: 'ok' }), amount(50, { size: 's', tone: 'no' }), amount(Number.NaN, { size: 'm' }))),
    card({}, countdown(Date.now() + 2 * 3600e3 + 14 * 60e3, { label: 'Demo: approval expires in', total: 3 * 3600e3 }), h('p.sg-note', { text: 'Demo timer, starts at page load' }))));

// ---- surfaces --------------------------------------------------------------------------------------------------------
sec('surfaces', 'Cards and lists', 'Smoked glass on ink. A gold card is Leeway speaking (a total, a pass); an ember card is a burn. Lists group rows in one glass block with hairline separators; a row is at least 60 px tall.',
  h('div.sg-grid', null,
    card({}, h('p.lw-card__t', { text: 'Glass card' }), h('p.lw-card__b', { text: 'The default surface.' })),
    card({ tone: 'gold' }, h('p.lw-card__t', { text: 'Gold card' }), h('p.lw-card__b', { text: 'Leeway speaking.' })),
    card({ tone: 'fire' }, h('p.lw-card__t', { text: 'Ember card' }), h('p.lw-card__b', { text: 'Burns only.' }))),
  h('div.sg-phone', null, list(
    row({ icon: 'console', title: 'Row with a chevron', sub: 'Goes somewhere in the app', nav: '#/x' }),
    row({ icon: 'receipts', title: 'Row with a value', sub: 'Trailing badge or amount', value: badge('Held', 'hold') }),
    row({ icon: 'send', title: 'External link', sub: 'Opens through Telegram', href: 'https://t.me/LeewayProBot' }),
    row({ icon: 'about', title: 'Two-line subtitle', sub: 'Subtitles wrap to two lines at most and then end with an ellipsis, so rows keep a steady rhythm.' }))));

// ---- controls --------------------------------------------------------------------------------------------------------
sec('controls', 'Segmented control', 'For two to four views of one list (Today / Week / All). The selection moves with a 280 ms colour change, no slide.',
  h('div.sg-phone', null, segmented([['today', 'Today'], ['week', 'Week'], ['all', 'All']], 'today', (k) => toast(`Showing ${k} (demo)`))));

// ---- states ----------------------------------------------------------------------------------------------------------
sec('states', 'Loading, empty, coming, error', 'Skeletons hold the layout while data loads (a 1.4 s shimmer, static under reduced motion). Every empty or failed state says what happened in one line and offers one way forward.',
  h('div.sg-grid', null,
    card({}, skeleton({ lines: 0, block: 44 }), h('div.sg-gap'), skeleton({ lines: 3 })),
    empty({ icon: 'receipts', title: 'No receipts yet', body: 'When your agent asks Leeway to pay, each decision shows up here.', action: button({ text: 'Play Break the Limit', kind: 'secondary', icon: 'play' }) }),
    empty({ icon: 'lock', title: 'Open it in Telegram', body: 'This screen uses your Telegram account to sign you in.', action: button({ text: 'Open @LeewayProBot', icon: 'send' }) }),
    empty({ icon: 'warn', tone: 'no', title: 'This screen did not open', body: 'Something went wrong on our side. Try again, or open another tab.', action: button({ text: 'Try again', kind: 'secondary' }) })));

// ---- feedback --------------------------------------------------------------------------------------------------------
sec('feedback', 'Toasts and sheets', 'A toast confirms (Copied, Approved) and goes after 1.9 s; it never carries a decision. A sheet asks for one: it rises in 480 ms, closes on the scrim, Escape, Telegram\'s back button or a drag down.',
  h('div.sg-row', null,
    button({ text: 'Toast', kind: 'secondary', size: 'm', onClick: () => toast('Copied') }),
    button({ text: 'Toast: ok', kind: 'secondary', size: 'm', onClick: () => toast('Approved (demo)', { kind: 'ok' }) }),
    button({ text: 'Toast: error', kind: 'secondary', size: 'm', onClick: () => toast('Could not reach leeway.icu', { kind: 'error' }) }),
    button({ text: 'Open a sheet', size: 'm', onClick: openSheet })));
function openSheet() {
  const s = sheet({
    title: 'Approve this payment?',
    body: h('div.lw-stack', null, h('div.sg-row', null, amount(12.5, { size: 'l', tone: 'gold' }), stamp('held')), h('p', { text: 'Demo: your agent asked for more than its per-payment limit. Leeway parked it for you.' })),
    actions: [button({ text: 'Approve', block: true, onClick: () => s.close('ok') }), button({ text: 'Refuse', kind: 'danger', block: true, onClick: () => s.close('no') })],
  });
  s.closed.then((v) => { if (v) toast(v === 'ok' ? 'Approved (demo)' : 'Refused (demo)', { kind: v === 'ok' ? 'ok' : 'error' }); });
}

// ---- icons -----------------------------------------------------------------------------------------------------------
sec('icons', 'Icons', '24 px grid, 1.7 px stroke, round caps. Screens pick one by name (meta.icon) or ship their own path data (meta.iconPaths).',
  h('div.sg-row', null, ...Object.keys(ICONS).filter((k) => k !== 'sail').map((k) => h('span.sg-ico', { title: k }, ico(k), h('span.lw-mono', { text: k })))));

// ---- motion ----------------------------------------------------------------------------------------------------------
const MOTION = [
  ['Tab switch', '190 ms out (ease-in, 18 px), 380 ms in (ease-out, 28 px, 60 ms later)', 'opacity only'],
  ['Push / pop (child screen)', '440 ms cubic-bezier(.2,.9,.25,1), the old screen slides 24% and dims to .5', 'opacity only'],
  ['Tab indicator', '480 ms ease-out with a stretch of up to 1.45 mid-way', 'jumps'],
  ['Sheet', '480 ms rise (ease-sheet), 260 ms fall (ease-in), scrim 260 ms', 'fade'],
  ['Toast', '340 ms spring in, 220 ms out, 1.9 s on screen', 'fade'],
  ['Stamp', '300 ms land (scale 2.2 to 1, rotate -18 to -8 deg)', 'appears'],
  ['Press', 'scale .97 (.92 for icon buttons) in 160 ms', 'none'],
  ['Content in', 'translateY 14 px to 0, 560 ms, 60 ms stagger', 'fade'],
];
sec('motion', 'Motion', 'Transform and opacity only, so everything runs on the compositor. Every animation goes through ui/fx.js anim(), which under prefers-reduced-motion keeps only a short opacity fade. Motion explains where things go; nothing idles or loops except a loading shimmer.',
  h('table.sg-table', null, h('thead', null, h('tr', null, h('th', { text: 'What' }), h('th', { text: 'Motion' }), h('th', { text: 'Reduced motion' }))),
    h('tbody', null, ...MOTION.map(([a, b, c]) => h('tr', null, h('td', { text: a }), h('td', { text: b }), h('td', { text: c }))))));
