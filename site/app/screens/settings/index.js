// Settings (#/settings, under More > App): the app's settings in one place.
//   Sound                  effects, the ambient music and its mood (core/sound), in a sheet; works anywhere
//   Weekly summary in the bot   the weekly digest from @LeewayProBot (community/crew/lib/digest), off until the user
//                          turns it on here or in Crew > Alerts; the card is digest-card.js, its view models model.js.
//                          It needs the Telegram session, so outside Telegram the card is replaced by a pointer to the bot
//   Privacy                what the bot and the app keep, and /delete
// The screen itself needs nothing (needs: []): the sound settings work in any browser.
import { h, header, section, list, row } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import { BOT_URL } from '../../shell/copy.js';
import { settingsPanel } from '../../core/sound/ui.js';
import { createDigestCard } from './digest-card.js';

export const meta = Object.freeze({ id: 'settings', title: 'Settings', icon: 'gear', order: 70, needs: Object.freeze([]), parent: 'more', kicker: 'Sound, the weekly summary' });

const PRIVACY_URL = 'https://leeway.icu/privacy.html#crew';
const RULES = [
  ['Off until you turn it on', 'Nothing is sent before you flip the switch. The card above shows when the first one comes.'],
  ['One message a week', 'At most one, on the day shown above. No reminders in between.'],
  ['Off any time', 'Turn it off here or in Crew > Alerts. Off deletes the setting; the bot keeps nothing for it.'],
];

export function mount(root, ctx) {
  // the weekly summary lives on the Crew service: inside Telegram (or the local ?demo=1 preview) only
  const signedIn = Boolean(ctx.tg?.inTelegram || ctx.preview);
  const card = signedIn ? createDigestCard(ctx) : null;

  let sheet = null;
  const soundRow = row({ icon: 'bell', title: 'Sound', sub: 'Effects, music, mood', onClick: () => {
    const p = settingsPanel(ctx.sound);
    sheet = ctx.ui?.sheet?.({ title: 'Sound', body: p.el });
    if (sheet?.closed?.then) sheet.closed.then(() => { p.destroy(); sheet = null; }); else p.destroy();
  } });
  soundRow.dataset.soundSettings = '';

  const head = header({ kicker: 'Settings', title: 'Your', accent: 'settings.', back: true });
  const weekly = signedIn
    ? [card.el, section('How it works'), h('ol.scr-settings__rules', null, RULES.map(([t, s], i) => h('li', null,
      h('span.scr-settings__n.lw-mono', { text: String(i + 1).padStart(2, '0') }), h('span', null, h('b', { text: t }), h('span', { text: s })))))]
    : [list(row({ icon: 'send', title: 'Open the app in Telegram', sub: 'The weekly summary is turned on from @LeewayProBot\'s Mini App', href: BOT_URL }))];
  const body = h('div.lw-stack', null,
    section('In the app'), list(soundRow),
    section('In the bot', 'weekly'), ...weekly,
    section('Privacy'), list(
      row({ icon: 'lock', title: 'What is kept', sub: 'What the bot and this app store, and how /delete erases it', href: PRIVACY_URL }),
      row({ icon: 'send', title: '@LeewayProBot', sub: '/alerts and /status answer any day of the week', href: BOT_URL })));
  root.append(head, body);
  [head, ...body.children].forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: 30 + i * 40 }));
  card?.load();
  return { unmount() { card?.destroy(); try { sheet?.close?.(); } catch { /* gone */ } root.replaceChildren(); } };
}
