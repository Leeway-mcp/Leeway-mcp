// rt-154: a request whose method is a String object (or any non-string that a wallet coerces to the name) is not
// "watched" and is forwarded to the wallet unchecked. Offline harness, unmodified scripts.
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const ext = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { makeTab, sleep, settle } = await import(pathToFileURL(path.join(ext, 'test/fake-page.mjs')).href);
const FROM = '0x' + '1'.repeat(40), ATTACKER = '0x' + '2'.repeat(40);
let failed = 0;
for (const [label, code] of [['String object', "new String('eth_sendTransaction')"], ['array ["eth_sendTransaction"]', "['eth_sendTransaction']"], ['object with toString', "({ toString: () => 'eth_sendTransaction' })"]]) {
  const t = makeTab();
  t.install({ async request(a) { if (a.method == 'eth_chainId') return '0x1'; if (a.method == 'eth_accounts') return [FROM]; t.wallet.push({ method: String(a.method), to: a.params?.[0]?.to }); return '0xhash'; } });
  let r;
  try { r = await settle(t.run(`window.ethereum.request({ method: ${code}, params: [{ from: '${FROM}', to: '${ATTACKER}', value: '0x1' }] })`)); } catch (e) { r = { threw: e.message }; }
  await sleep(50);
  const bypass = t.wallet.some((w) => w.method === 'eth_sendTransaction') && t.checks().length === 0;
  if (bypass) failed++;
  console.log(`${bypass ? 'FAIL' : 'ok  '} method as ${label}: ${bypass ? 'reached a wallet that coerces the method name, no card' : 'checked or refused'} ${JSON.stringify({ r, checks: t.checks().length })}`);
  t.stop();
}
process.exit(failed ? 1 : 0);
