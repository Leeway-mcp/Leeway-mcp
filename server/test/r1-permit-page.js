// Break Leeway Round 1, report 18 (site): site/js/permit.js took `decimals` from the link fragment unchecked (it is not
// signed and not in the hash, and the hash was optional), so a changed link showed 100,000 USDC a day as 0.0000001 with
// signing enabled. Now decimals other than USDC's 6 and a missing hash block signing, and uint160 / uint48 fields out of
// range are a damaged link. Offline: the page script runs in node:vm with a small DOM stub; no browser, no wallet.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as OL from '../src/onchainLimits.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, '..', '..', 'site');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const permitSrc = fs.readFileSync(path.join(SITE, 'js', 'permit.js'), 'utf8');
function renderPermit(fragment) {
  const els = {};
  const el = (id) => (els[id] ||= { id, innerHTML: '', textContent: '', hidden: false, disabled: false, value: '', style: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, setAttribute() {}, appendChild() {}, querySelectorAll: () => [], querySelector: () => null });
  const win = { addEventListener() {}, dispatchEvent() {}, ethereum: undefined };
  const ctx = { window: win, location: { hash: '#' + fragment }, document: { getElementById: el, title: '', createElement: () => el('x' + Math.random()), querySelector: () => null, querySelectorAll: () => [], head: { appendChild() {} } }, navigator: {}, Event: class { constructor(t) { this.type = t; } }, URLSearchParams, BigInt, TextEncoder, console, setTimeout, clearTimeout };
  win.document = ctx.document; win.location = ctx.location;
  vm.createContext(ctx); vm.runInContext(permitSrc, ctx);
  const html = els.app?.innerHTML || '';
  return { html, amount: (html.match(/(\d[\d,]*(?:\.\d+)?) USDC/) || [])[1], doNotSign: /Do not sign/.test(html), damaged: /Damaged link/.test(html) };
}
const owner = privateKeyToAccount(generatePrivateKey()).address;
const agent = privateKeyToAccount(generatePrivateKey()).address;
const cfg = { ...OL.spConfig({ LEEWAY_ACCOUNT: 'smart', LEEWAY_SP_ACCOUNT: owner }), permitUrl: 'https://leeway.example/permit.html' };
const perm = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 100000, hardCapUsd: 500 }, chain: 'base-sepolia', account: owner, spender: agent, allowance: 100000n * 10n ** 6n, now: Date.now() / 1000, salt: 42n });
const link = OL.permitLink(perm, cfg);
const frag = link.slice(link.indexOf('#') + 1);
const q = () => new URLSearchParams(frag);
const variant = (fn) => { const u = q(); fn(u); return u.toString(); };

const ok = renderPermit(frag);
check('18: the link leeway-mcp prints renders 100,000 USDC and can be signed', ok.amount === '100,000' && !ok.doNotSign && !ok.damaged, ok.amount);
for (const d of ['18', '30', '0', '6.0', 'x']) {
  const r = renderPermit(variant((u) => u.set('decimals', d)));
  check(`18: decimals=${d} in the link: the amount is still shown in USDC's 6 decimals and signing is blocked`, r.amount === '100,000' && r.doNotSign && /decimals, but USDC has 6/.test(r.html), `${r.amount} · ${r.doNotSign}`);
}
const noDec = renderPermit(variant((u) => u.delete('decimals')));
check('18: no decimals in the link is fine (USDC has 6)', noDec.amount === '100,000' && !noDec.doNotSign);
const noHash = renderPermit(variant((u) => u.delete('hash')));
check('18: a link without its hash blocks signing', noHash.doNotSign && /the link has no hash/.test(noHash.html));
const badHash = renderPermit(variant((u) => u.set('hash', '0x' + '00'.repeat(32))));
check('18: a hash that does not match blocks signing', badHash.doNotSign && /does not match the permission/.test(badHash.html));
for (const [k, v] of [['allowance', String(2n ** 160n)], ['period', String(2n ** 48n)], ['end', String(2n ** 48n + 5n)], ['salt', String(2n ** 256n)]]) {
  const r = renderPermit(variant((u) => u.set(k, v)));
  check(`18: ${k} beyond its uint width is a damaged link`, r.damaged && new RegExp(`${k} \\(out of range\\)`).test(r.html), r.html.slice(0, 160));
}
const rev = renderPermit(OL.permitLink(perm, cfg, 'revoke').split('#')[1]);
check('18: the revoke link leeway-mcp prints is not blocked', !rev.doNotSign && !/Do not continue/.test(rev.html) && !rev.damaged);

console.log(failed ? `\n${failed} check(s) failed` : '\nall permit page checks pass');
process.exit(failed ? 1 : 0);
