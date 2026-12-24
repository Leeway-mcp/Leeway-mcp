// The one hook between the sound module and the app (kept apart so the shell can swap it for its own wiring):
// creates the controller, puts it on ctx.sound, adds the mute + settings pair, and gives the tab bar its soft notes.
// The shell (site/miniapp-shell) does the same in shell.js instead: see SOUND.md, "Shell integration".
import { createSound } from './index.js';
import { soundFab } from './ui.js';

export function attachSound(ctx, { win = window } = {}) {
  const sound = createSound({ win, tg: ctx.tg });
  ctx.sound = sound;
  const doc = win.document;
  (doc.getElementById('app') || doc.body).append(soundFab(sound, { doc }));
  // the tab bar already fires its own haptic: sound only
  const tabs = () => [...doc.querySelectorAll('.tab')];
  doc.addEventListener('click', (e) => {
    const tab = e.target?.closest?.('.tab');
    if (tab && tab.getAttribute('aria-current') !== 'page') sound.play('tab', { index: tabs().indexOf(tab), haptic: false });
  }, true);
  win.__lwSound = sound; // for the browser checks
  return sound;
}
