// Dev page wiring: a stub ctx shaped like CONTRACT.md's, so the Check screen runs on its own (dev.html). The API is the
// page's own origin (/app-api/check); the dev token is accepted only by the test server (test/browser.smoke.mjs).
import { mount } from './index.js';

const ns = 'lw:check:';
const store = { get: (k) => sessionStorage.getItem(ns + k), set: (k, v) => sessionStorage.setItem(ns + k, v), del: (k) => sessionStorage.removeItem(ns + k) };
const toastEl = document.querySelector('.toast');
let toastT = 0;
const ctx = {
  async api(path, { method = 'GET', body } = {}) {
    let res;
    try { res = await fetch(path, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer dev' }, ...(body !== undefined && { body: JSON.stringify(body) }) }); } catch { throw { code: 'network', message: 'No connection. Please try again.' }; }
    const j = await res.json().catch(() => null);
    if (!res.ok && !(res.status === 422 && j)) throw { code: j?.code ?? 'http', message: j?.message ?? `HTTP ${res.status}`, status: res.status };
    return j;
  },
  tg: { haptic() {}, mainButton() { return { native: false }; }, backButton() { return { native: false }; }, theme: {}, user: null, initData: '', inTelegram: false },
  nav() {}, store, t: (k) => k,
  toast(m) { toastEl.textContent = m; toastEl.classList.add('is-on'); clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('is-on'), 1700); },
};
window.__check = mount(document.querySelector('.screen[data-screen="check"]'), ctx);
