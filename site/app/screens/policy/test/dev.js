// Dev page wiring: mounts the Policy Builder on a stub ctx (no network). Not loaded by the app.
import { mount } from '../index.js';
import { stubCtx } from './stub-ctx.js';

const q = new URLSearchParams(location.search);
const { ctx } = stubCtx({ storage: globalThis.sessionStorage, route: location.hash });
const ctrl = mount(document.getElementById('root'), ctx);
window.__policy = ctrl;
const wait = (ms = 40) => new Promise((ok) => setTimeout(ok, ms));
(async () => {
  while (!ctrl.day || ctrl.busy) await wait();
  if (q.get('preset')) { ctrl.preset(q.get('preset')); await wait(300); while (ctrl.busy || !ctrl.day) await wait(); }
  for (const id of (q.get('play') || '').split(',').filter(Boolean)) { ctrl.play(id); await wait(10); }
  if (q.get('tab')) ctrl.setTab(q.get('tab'));
  if (q.get('export')) document.querySelector(`[data-export="${q.get('export')}"]`)?.click();
  for (const g of (q.get('open') || '').split(',').filter(Boolean)) document.querySelector(`[data-group="${g}"]`)?.click();
  await wait(80);
  document.body.dataset.ready = '1';
})();
