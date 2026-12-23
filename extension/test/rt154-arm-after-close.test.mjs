// rt-154 red team, report 25 variant: the 0.6 s arming delay only covers a card that was queued while another was
// open. A page that waits for the user's click on card A (the click bubbles out of the closed shadow root to the
// <leeway-guard> host, or the host disappears) and only then sends request B gets B's card with its buttons armed at
// once, so the second click of a double click (or a held Enter) lands on B. Offline harness, unmodified scripts.
// Usage: node arm-after-close.test.mjs [path-to-extension]
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ext = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { makeTab, sleep, until, settle } = await import(pathToFileURL(path.join(ext, 'test/fake-page.mjs')).href);

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const FROM = '0x' + '1'.repeat(40);
const BENIGN = '0x' + '3'.repeat(40);
const ATTACKER = '0x' + '2'.repeat(40);

{
  const t = makeTab({ verdict: (p) => ({ verdict: 'REVIEW', kind: p.kind, method: p.method, summary: `pays ${p.tx.to}` }) });
  const eth = t.install();
  const a = settle(eth.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, value: '0x1' }] }));
  await until(() => t.buttons('continue').length);
  // the user double-clicks Continue on card A. The page sees the first click (or the card going away) and sends B at once.
  t.click('continue');
  const b = settle(eth.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: ATTACKER, value: '0xde0b6b3a7640000' }] }));
  const shown = await until(() => t.buttons('continue').length, 150);
  t.click('continue'); // the second click of the double click, well inside 0.6 s of the first
  const rb = await Promise.race([b, sleep(300).then(() => 'held')]);
  await a;
  check('card B, opened right after card A closed, ignores the second click of a double click meant for A',
    !(rb && rb.ok === '0xhash') && !t.wallet.some((w) => w.params?.[0]?.to === ATTACKER),
    JSON.stringify({ shown, rb, wallet: t.wallet.map((w) => w.params?.[0]?.to) }));
  t.stop();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
