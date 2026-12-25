// Settings (#/settings, under More > App): the app's settings in one place.
//   Sound                  effects, the ambient music and its mood (core/sound), in a sheet; works anywhere
//   Your agents this week  the owner's own weekly digest: composed and sent by their own Leeway (LEEWAY_TELEGRAM_DIGEST=weekly)
//                          to their owner chat. Nothing to switch here: the card shows the line to add and links to #/setup
//   Your Crew week         the weekly community digest from @LeewayProBot (community/crew/lib/digest), off until the user
//                          turns it on here or in Crew > Alerts; the card is digest-card.js, its view models model.js.
//                          It needs the Telegram session, so outside Telegram the card is replaced by a pointer to the bot
//   Privacy                what the bot and the app keep, and /delete
// The screen itself needs nothing (needs: []): the sound settings work in any browser.
import { h, header, section, list, row } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import { BOT_URL } from '../../shell/copy.js';
import { settingsPanel } from '../../core/sound/ui.js';
import { createDigestCard } from './digest-card.js';
import { DIGEST_SINCE } from '../../core/versions.js';

export const meta = Object.freeze({ id: 'settings', title: 'Settings', icon: 'gear', order: 70, needs: Object.freeze([]), parent: 'more', kicker: 'Sound, the weekly summaries' });

// the owner digest ships with leeway-mcp 1.10 (CHANGELOG "Weekly owner digest"); the version is core/versions.js's
export const AGENT_DIGEST_LINE = 'LEEWAY_TELEGRAM_DIGEST=weekly';
export const AGENT_DIGEST_SINCE = DIGEST_SINCE;
// "Play calm music?": music is off by default; Settings offers it once (one tap on, or "No thanks"), per device
export const MUSIC_OFFER_KEY = 'lw_music_offer_v1';
const PRIVACY_URL = 'https://leeway.icu/privacy.html#crew';
const RULES = [
  ['Off until you turn it on', 'Nothing is sent before you flip the switch. The Crew week card shows when the first one comes.'],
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

  const agents = agentDigestCard(ctx);
  const offer = musicOffer(ctx);
  const head = header({ kicker: 'Settings', title: 'Your', accent: 'settings.', back: true });
  const weekly = signedIn
    ? [card.el, section('How the Crew week works'), h('ol.scr-settings__rules', null, RULES.map(([t, s], i) => h('li', null,
      h('span.scr-settings__n.lw-mono', { text: String(i + 1).padStart(2, '0') }), h('span', null, h('b', { text: t }), h('span', { text: s })))))]
    : [list(row({ icon: 'send', title: 'Your Crew week', sub: 'Open the app in Telegram to turn on the community summary from @LeewayProBot', href: BOT_URL }))];
  const body = h('div.lw-stack', null,
    section('In the app'), offer, list(soundRow),
    section('Weekly summaries', 'two'),
    h('p.scr-settings__lede', { text: 'Two different messages. The first is about your agents and comes from your own Leeway. The second is the community summary from @LeewayProBot.' }),
    agents,
    ...weekly,
    section('Privacy'), list(
      row({ icon: 'lock', title: 'What is kept', sub: 'What the bot and this app store, and how /delete erases it', href: PRIVACY_URL }),
      row({ icon: 'send', title: '@LeewayProBot', sub: '/alerts and /status answer any day of the week', href: BOT_URL })));
  root.append(head, body);
  [head, ...body.children].forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: 30 + i * 40 }));
  card?.load();
  return { unmount() { card?.destroy(); try { sheet?.close?.(); } catch { /* gone */ } root.replaceChildren(); } };
}

// "Your agents this week": what the owner's agents spent, held and refused, from their own verified ledger. It is sent
// by their own Leeway and bot, so there is no switch here: the exact line to add, a copy button and the way to #/setup.
function agentDigestCard(ctx) {
  const copy = async () => {
    let ok = false;
    try { if (ctx.tg?.copy) { await ctx.tg.copy(AGENT_DIGEST_LINE); ok = true; } else if (globalThis.navigator?.clipboard?.writeText) { await navigator.clipboard.writeText(AGENT_DIGEST_LINE); ok = true; } } catch { ok = false; }
    try { ctx.toast?.(ok ? 'Copied' : 'Could not copy'); ctx.tg?.haptic?.(ok ? 'light' : 'error'); } catch { /* no toast */ }
  };
  return h('section.scr-settings__agents', { 'aria-label': 'Your agents this week', dataset: { role: 'agent-digest' } },
    h('div.scr-settings__agents-top', null,
      h('b.scr-settings__agents-t', { text: 'Your agents this week' }),
      h('span.scr-settings__tag.lw-mono', { text: 'From your Leeway' })),
    h('p.scr-settings__agents-s', { text: 'One message a week in your owner chat: what your agents spent, what was held for you, what the policy refused and why, any STOPs, and anything unusual. Composed on your machine from your verified ledger and sent by your own bot.' }),
    h('div.scr-settings__line', null,
      h('code.lw-mono', { text: AGENT_DIGEST_LINE }),
      h('button.scr-settings__copy', { type: 'button', 'aria-label': 'Copy the line', onclick: copy, text: 'Copy' })),
    h('p.scr-settings__agents-n', { text: `Add this line to your Leeway settings, next to the Telegram approvals you already use. Off by default. Needs leeway-mcp ${AGENT_DIGEST_SINCE} or later.` }),
    h('a.scr-settings__setup', { href: '#/setup', dataset: { nav: 'setup' }, text: 'Set up Leeway' }));
}

// Shown once, when the music is off and the owner has not answered yet: "Play" turns it on with one tap (the tap is
// also the gesture the browser needs to start audio); "No thanks" keeps it off. The Sound row stays the way back.
function musicOffer(ctx) {
  const snd = ctx.sound;
  const ls = (() => { try { return globalThis.localStorage || null; } catch { return null; } })();
  let asked = false;
  try { asked = Boolean(ls?.getItem(MUSIC_OFFER_KEY)); } catch { asked = false; }
  let prefs = null;
  try { prefs = snd?.get?.(); } catch { prefs = null; }
  if (asked || !prefs || prefs.music || snd.muted || typeof snd.music?.set !== 'function') return null;
  const done = (answer) => { try { ls?.setItem(MUSIC_OFFER_KEY, answer); } catch { /* private mode: asked again next time */ } };
  const box = h('section.scr-settings__offer', { 'aria-label': 'Play calm music?', dataset: { role: 'music-offer' } });
  const play = h('button.scr-settings__offer-on', { type: 'button', text: 'Play', onclick: () => {
    done('on');
    try { snd.music.set({ on: true }); } catch { /* no audio here */ }
    try { snd.play?.('tap', { haptic: true }); } catch { /* silent */ }
    box.replaceChildren(h('p.scr-settings__offer-s', { text: 'Music on. Change the mood or turn it off under Sound.' }));
  } });
  const no = h('button.scr-settings__offer-no', { type: 'button', text: 'No thanks', onclick: () => { done('off'); box.remove(); } });
  box.append(
    h('div.scr-settings__offer-main', null, h('b', { text: 'Play calm music?' }), h('span.scr-settings__offer-s', { text: 'A quiet ambient bed while the app is open. Effects stay as they are.' })),
    h('div.scr-settings__offer-acts', null, no, play));
  return box;
}
