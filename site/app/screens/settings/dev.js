// Dev page wiring: mounts the Settings screen on the digest stub (test/fixtures.js). Not loaded by the app.
import { mount } from './index.js';
import { digestStub } from './test/fixtures.js';

const q = new URLSearchParams(location.search);
const s = q.get('s') || 'off';
const fail = new Set((q.get('fail') || '').split(',').filter(Boolean));
if (s === 'error') fail.add('settings');
const stub = digestStub({ available: s !== 'unavailable', member: s !== 'start', on: s === 'on', quiet: q.get('quiet') === '1', hostile: q.get('hostile') === '1', fail, delay: Number(q.get('delay') || 250) });
const haptics = [];
const ctx = {
  api: stub.api,
  tg: { inTelegram: q.get('tg') !== '0', // ?tg=0: as opened in a plain browser (no weekly card, a link to the bot)
     haptic: (k) => haptics.push(k), openLink: (u) => haptics.push(`open:${u}`), openTelegramLink: (u) => haptics.push(`open:${u}`) },
  nav() {}, store: { get: () => null, set() {} }, t: (k) => k, signal: null,
};
// ?music=offer: a sound whose music is off, so the "Play calm music?" offer shows; its calls are recorded
const musicCalls = [];
if (q.get('music') === 'offer') {
  let on = false;
  ctx.sound = { muted: false, get: () => ({ music: on, sfx: true }), play: () => false, music: { set: (p) => { musicCalls.push(p); if (typeof p.on === 'boolean') on = p.on; }, moods: [] } };
}
const root = document.querySelector('.screen[data-screen="settings"]');
window.__settings = { calls: stub.calls, haptics, musicCalls, state: stub.state, ctrl: mount(root, ctx) };
