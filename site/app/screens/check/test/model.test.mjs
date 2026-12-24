// Check before you pay: node tests of the screen's pure parts (no DOM, no network). The typing hint is compared with
// the API's own classifier (community/crew/lib/miniapp/check-input.mjs) so the hint never promises what the API refuses.
// Run: node site/app/screens/check/test/model.test.mjs
import { hintOf, prefillOf, short, summarize, shareText, verdictWords, levelIcon, HISTORY_MAX, SAVED_MAX } from '../model.js';
import { meta } from '../index.js';
import { classify } from '../../../../../community/crew/lib/miniapp/check-input.mjs';

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { if (ok) { pass++; console.log(`✓ ${name}`); } else { fail++; console.log(`✕ ${name}${extra ? `  · ${extra}` : ''}`); } };

const A = '0x2a7d1f1a5b9a4b8e8d3c4f5e6a7b8c9d0e1f2a3b';
const B = `0x2a7d${'5'.repeat(32)}2a3b`;

check('meta follows CONTRACT.md (id, title, icon, order, needs)', meta.id === 'check' && meta.title === 'Check' && typeof meta.icon === 'string' && Number.isInteger(meta.order) && Array.isArray(meta.needs));

// the hint and the API agree on what is an address, a payment link, a URL
const API_KIND = { address: 'address', payment_link: 'link', url: 'url' };
const SAMPLES = [
  A, A.toUpperCase().replace('0X', '0x'), `eip155:8453:${A}`, `base:${A}`, `ethereum:${A}`, `ethereum:${A}@8453`,
  `ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=${A}&uint256=1e6`,
  'https://api.example.com/paid', 'http://api.example.com/x',
];
for (const s of SAMPLES) {
  const h = hintOf(s), c = classify(s);
  check(`hint and API agree: ${s.slice(0, 48)}`, h.ok && API_KIND[c.kind] === h.kind, `hint ${h.kind} · api ${c.kind}`);
}
for (const s of ['', '   ', 'hello', '0x12', 'ftp://x.y/z']) check(`not checkable yet: ${JSON.stringify(s)}`, hintOf(s).ok === false);
check('a partial address counts its hex characters', hintOf('0x1234').label === '4 of 40 hex characters');

// short forms never hide a look-alike: 8 + 8 hex, more than the 4 + 4 the look-alike rule matches
check('short keeps 8 + 8 hex characters', short(A) === '0x2a7d1f1a…0e1f2a3b');
check('a 4 + 4 look-alike has a different short form', short(A) !== short(B) && A.slice(0, 6) === B.slice(0, 6) && A.slice(-4) === B.slice(-4));
check('short leaves non-addresses alone', short('api.example.com') === 'api.example.com' && short(null) === '');

// the card summary
const addr = { kind: 'address', verdict: 'careful', address: { address: A, chainsChecked: 8 }, reasons: [{ level: 'careful', title: 'Look-alike address' }] };
const sa = summarize(addr);
check('an address card shows the full address and offers to save it', sa.subject === A && sa.saveable === A && sa.chips.includes('wallet') && sa.kindLabel === 'Address');
const link = { kind: 'payment_link', verdict: 'stop', link: { chain: 'base', token: { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' } }, address: { address: A, chainsChecked: 8 }, reasons: [{ level: 'stop', title: 'Flagged by GoPlus Security' }] };
const sl = summarize(link);
check('a payment-link card names the chain and token', sl.chips[0] === 'base' && sl.chips[1] === 'USDC' && sl.kindLabel === 'Payment link');
const x = { kind: 'x402', verdict: 'ok', x402: { host: 'api.example.com', url: 'https://api.example.com/paid', settles: { amountUsd: 0.01, symbol: 'USDC', chain: 'base', payTo: A } }, reasons: [{ level: 'ok', title: 'Leeway would pay this on its own' }] };
const sx = summarize(x);
check('an x402 card shows the host, the amount, the chain and who is paid', sx.subject === 'api.example.com' && sx.chips[0] === '$0.01 USDC' && sx.chips[1] === 'base' && sx.chips[2] === `to ${short(A)}` && sx.saveable === A);
check('whole-dollar amounts drop the cents', summarize({ ...x, x402: { ...x.x402, settles: { ...x.x402.settles, amountUsd: 5 } } }).chips[0] === '$5 USDC');
check('chips are capped at 4', summarize({ kind: 'payment_link', link: { chain: 'a', token: { symbol: 'b' } }, address: { address: A, tokens: [{ symbol: 'c' }] } }).chips.length <= 4);

// share text: verdict + strongest reason, nothing about the user
check('share text for an address', shareText(addr) === `Leeway check: CAREFUL for ${short(A)}: look-alike address. Check before you pay:`);
check('share text for an x402 URL', shareText(x) === 'Leeway check: OK for api.example.com: leeway would pay this on its own. Check before you pay:');
check('share text without reasons', shareText({ kind: 'address', verdict: 'stop', address: { address: A } }) === `Leeway check: STOP for ${short(A)}. Check before you pay:`);

check('verdict words', verdictWords('ok').stamp === 'OK' && verdictWords('stop').headline === 'Do not pay this' && verdictWords('nonsense').stamp === 'Careful');
check('level icons', levelIcon('stop') === '✕' && levelIcon('ok') === '✓' && levelIcon('x') === '·');
{
  const U = 'https://api.shop.example/v1/data?x=1';
  const enc = encodeURIComponent(U);
  check('prefill: route.query.url (the shell router) fills the field', prefillOf({ query: { url: U } }) === U);
  check('prefill: location.hash #/check?url= when the route has none', prefillOf({ query: {} }, `#/check?url=${enc}`) === U && prefillOf(null, `#/check?url=${enc}&tgWebAppVersion=8.0`) === U);
  check('prefill: an address or payment link works too', prefillOf({ query: { url: A } }) === A);
  check('prefill: nothing Check cannot check, nothing from another screen\'s hash, nothing over 2048', prefillOf({ query: { url: 'javascript:alert(1)' } }) === '' && prefillOf(null, `#/crew?url=${enc}`) === '' && prefillOf({ query: { url: 'https://x.example/' + 'a'.repeat(2048) } }) === '' && prefillOf(undefined, undefined) === '' && prefillOf({ query: { url: 5 } }) === '');
}
check('history and saved caps', HISTORY_MAX === 12 && SAVED_MAX === 200);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
