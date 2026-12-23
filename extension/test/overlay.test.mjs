// Leeway Guard card (content.js) against a hostile page, offline: the unmodified inject.js and content.js run in a fake
// tab (test/fake-page.mjs), with a stub background and a fake wallet. No browser, no network, mocks only.
// Covers what Break Leeway Round 1 found in the card:
//   1. a page that removes or hides the card never gets the request through; no timeout counts as "continue"
//   2. one card at a time: concurrent requests wait in order, the user approves the one they read
// Usage: node test/overlay.test.mjs
import { makeTab, sleep, until, settle } from './fake-page.mjs';

const FROM = '0x' + '1'.repeat(40);
const ATTACKER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const ONE_ETH = '0xde0b6b3a7640000';
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const drain = (eth) => settle(eth.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] }));
const host = (t) => t.hosts().find((h) => h.isConnected && h.shadow.all((n) => (n.attrs.class || '').includes('card')).length);
const toasts = (t) => t.hosts().filter((h) => h.isConnected && h.shadow.all((n) => (n.attrs.class || '').includes('toast')).length);
const fast = (ms) => (ms >= 300_000 ? ms / 10_000 : ms); // the 5-minute card timer runs in 30 ms here, the backstop in 0.24 s

console.log('1. a page that removes or hides the card');
{
  const t = makeTab();
  const eth = t.install();
  const out = drain(eth);
  await until(() => t.buttons('reject').length);
  host(t).remove();
  await sleep(20);
  const back = !!host(t) && t.buttons('reject').length === 1;
  t.click('reject');
  const r = await Promise.race([out, sleep(2000).then(() => 'held')]);
  check('the page removes the card once: it is put back, the user\'s Reject is the answer (4001), the wallet sees nothing', back && r.code === 4001 && !t.wallet.length, JSON.stringify(r));
  t.stop();
}
{
  const t = makeTab();
  const eth = t.install();
  const out = drain(eth);
  await until(() => t.buttons('reject').length);
  const h = host(t);
  h.setAttribute('style', 'display:none !important');
  h.setAttribute('hidden', '');
  await sleep(20);
  const restored = h.isConnected && h.getAttribute('style').includes('position:fixed !important') && !h.hasAttribute('hidden');
  const hiddenBox = t.document.createElement('div'); hiddenBox.setAttribute('style', 'display:none'); t.document.body.appendChild(hiddenBox);
  hiddenBox.appendChild(h); // moved under an element the page hides
  await sleep(20);
  const movedBack = h.parentNode === t.document.documentElement;
  t.click('reject');
  const r = await Promise.race([out, sleep(2000).then(() => 'held')]);
  check('the page hides the card (style, hidden, a hidden parent): its style is restored, the attribute removed, the card moved back', restored && movedBack && r.code === 4001 && !t.wallet.length, JSON.stringify(h.attrs));
  t.stop();
}
{
  const t = makeTab();
  const eth = t.install();
  const out = drain(eth);
  await until(() => t.buttons('reject').length);
  for (let i = 0; i < 6 && host(t); i++) { host(t).remove(); await sleep(10); }
  const r = await Promise.race([out, sleep(2000).then(() => 'held')]);
  check('the page keeps removing the card: the request is rejected (4001) without reaching the wallet, a toast says why', r.code === 4001 && !t.wallet.length && !host(t) && toasts(t).length === 1 && t.decisions().includes('reject'), JSON.stringify(r));
  t.stop();
}
{
  // removed while the check is still running ("Checking…"): rejected once the check answers
  let release;
  const t = makeTab({ verdict: (p) => new Promise((r) => { release = () => r({ verdict: 'SAFE_TO_SIGN', kind: p.kind }); }) });
  const eth = t.install();
  const out = drain(eth);
  await until(() => t.hosts().some((h) => h.isConnected));
  for (let i = 0; i < 6; i++) { const h = t.hosts().find((x) => x.isConnected && x.shadow.all((n) => (n.attrs.class || '').includes('card')).length); if (!h) break; h.remove(); await sleep(10); }
  release?.();
  const r = await Promise.race([out, sleep(2000).then(() => 'held')]);
  check('removed while still checking: rejected (4001), never continued', r.code === 4001 && !t.wallet.length, JSON.stringify(r));
  t.stop();
}
{
  // reports 05 / 83: no decision ever. Up to 1.5.3 inject.js continued after 300 s; now the card rejects at 5 minutes
  const t = makeTab({ timerScale: fast });
  const eth = t.install();
  const out = drain(eth);
  await until(() => t.buttons('reject').length);
  host(t).remove(); // once: the card is put back, but the user never decides
  const r = await Promise.race([out, sleep(3000).then(() => 'held')]);
  check('no decision within 5 minutes: rejected (4001) with a toast, never "continue"', r.code === 4001 && !t.wallet.length && toasts(t).length === 1, JSON.stringify(r));
  t.stop();
}
{
  // connected but the extension side never answers at all (the background is gone): inject.js's backstop rejects too
  const t = makeTab({ timerScale: fast, state: () => new Promise(() => {}) });
  const eth = t.install();
  const r = await Promise.race([drain(eth), sleep(3000).then(() => 'held')]);
  check('connected and no answer at all: inject.js rejects at its backstop (4001), never "continue"', r.code === 4001 && !t.wallet.length, JSON.stringify(r));
  t.stop();
}
{
  // control: a paused site and a closed card that the page did not touch are unchanged
  const t = makeTab({ state: { enabled: true, paused: ['dapp.example'] } });
  const eth = t.install();
  const r = await drain(eth);
  check('control: a paused site still goes straight to the wallet', r.ok === '0xhash' && t.wallet.length === 1);
  t.stop();
}

console.log('2. one card at a time');
{
  // report 25: three requests at once used to stack three cards, Enter went to the newest
  const to = (i) => '0x' + String(i).repeat(40);
  const t = makeTab({ verdict: (p) => ({ verdict: 'SAFE_TO_SIGN', kind: p.kind, method: p.method, summary: `pays ${p.tx.to}` }) });
  const eth = t.install();
  const outs = [1, 2, 3].map((i) => settle(eth.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: to(i), value: '0x1' }] })));
  await until(() => t.buttons('continue').length && t.checks().length >= 1);
  await sleep(30);
  const one = t.cards().length === 1 && t.cards()[0].textContent.includes(`pays ${to(1)}`) && t.cards()[0].textContent.includes('2 more requests from this site waiting');
  check('three requests at once: one card, the first request, saying 2 more are waiting', one, t.cards().map((c) => c.textContent.slice(0, 160)).join(' || '));
  t.key('Enter');
  const r1 = await Promise.race([outs[0], sleep(1000).then(() => 'held')]);
  check('Enter on that card continues the request it shows (the first), not the newest', r1.ok === '0xhash' && t.wallet.length === 1 && t.wallet[0].params[0].to === to(1), JSON.stringify(t.wallet));
  await until(() => t.buttons('reject').length);
  const second = t.cards().length === 1 && t.cards()[0].textContent.includes(`pays ${to(2)}`) && t.cards()[0].textContent.includes('1 more request from this site waiting');
  t.click('continue'); t.key('Enter'); // a double click / double Enter meant for the first card
  await sleep(100);
  const armed = t.wallet.length === 1;
  await sleep(600);
  t.click('reject');
  const r2 = await Promise.race([outs[1], sleep(1000).then(() => 'held')]);
  check('the next card follows (the second request, 1 more waiting); for a moment it ignores a click or Enter meant for the previous one; then Reject → 4001', second && armed && r2.code === 4001 && t.wallet.length === 1, JSON.stringify({ second, armed, r2 }));
  await until(() => t.buttons('reject').length);
  t.key('Escape');
  const r3 = await Promise.race([outs[2], sleep(1000).then(() => 'held')]);
  check('the last card: Escape rejects even while its buttons are not armed yet', r3.code === 4001 && t.wallet.length === 1 && t.cards().length === 0, JSON.stringify(r3));
  t.stop();
}
{
  const t = makeTab();
  const eth = t.install();
  const outs = Array.from({ length: 7 }, (_, i) => settle(eth.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: ATTACKER, value: '0x' + (i + 1).toString(16) }] })));
  const extra = await Promise.race([outs[6], sleep(1500).then(() => 'held')]);
  check('one card open and 5 waiting: a 7th request is rejected at once (4001) with a toast; the others still wait for the user', extra.code === 4001 && t.cards().length === 1 && toasts(t).length === 1 && !t.wallet.length, JSON.stringify(extra));
  t.stop();
}

console.log(failed ? `\n${failed} overlay check(s) failed` : '\nall overlay checks passed');
process.exit(failed ? 1 : 0);
