// Radar bot price claims (offline): token.html says "takes no payment" exactly while plans.json has no price, and shows
// every price once the owner sets one.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRadarClaims, readRadarFiles } from '../scripts/radar-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failing = (rows) => rows.filter(([, ok]) => !ok).map(([n, , e]) => `${n}${e ? ` (${e})` : ''}`);

const real = readRadarFiles(root);
check('committed plans.json and token.html agree', failing(checkRadarClaims(real)).length === 0, failing(checkRadarClaims(real)).join('; '));

const unpriced = { plans: [{ id: 'month', priceTokens: null }, { id: 'year', priceTokens: null }] };
const priced = { launched: true, hostedBy: 'crew', plans: [{ id: 'month', priceTokens: 50000 }, { id: 'year', priceTokens: null }] };
const pricedOff = { ...priced, launched: false };
const pricedNoSeller = { ...priced, hostedBy: undefined };
const item = (p) => `<div class="tu-item__top"><b>First service: Radar alerts bot</b><em>Next</em></div><p>${p}</p></div>`;
const NOT_SET = item('A hosted Telegram bot. Priced in $LEEWAY; prices not set yet, so it takes no payment. Every purchase will go to 0x…dEaD.');
const SET = item('A hosted Telegram bot. 50,000 $LEEWAY per 30 days, burned to 0x…dEaD.');

check('no price + "takes no payment" passes', failing(checkRadarClaims({ plans: unpriced, tokenHtml: NOT_SET })).length === 0);
check('no price + a price on the page fails', failing(checkRadarClaims({ plans: unpriced, tokenHtml: SET })).length > 0);
check('a price set + the page still says "takes no payment" fails', failing(checkRadarClaims({ plans: priced, tokenHtml: NOT_SET })).some((n) => /no longer says/.test(n)));
check('a price set + the page shows it passes', failing(checkRadarClaims({ plans: priced, tokenHtml: SET })).length === 0);
check('a price set + the page shows another amount fails', failing(checkRadarClaims({ plans: priced, tokenHtml: SET.replace('50,000', '40,000') })).some((n) => /every price on sale/.test(n)));
check('a price set but the launch switch off + "takes no payment" passes', failing(checkRadarClaims({ plans: pricedOff, tokenHtml: NOT_SET })).length === 0);
check('a price set but the launch switch off + a price on the page fails (no price before the launch)', failing(checkRadarClaims({ plans: pricedOff, tokenHtml: SET })).length > 0);
check('a price and the switch on but no hosted seller counts as not on sale', failing(checkRadarClaims({ plans: pricedNoSeller, tokenHtml: NOT_SET })).length === 0 && failing(checkRadarClaims({ plans: pricedNoSeller, tokenHtml: SET })).length > 0);
check('a page without the Radar item fails', failing(checkRadarClaims({ plans: unpriced, tokenHtml: '<p>nothing</p>' })).length > 0);

console.log(failed ? `\n${failed} radar claim check(s) failed` : '\nall radar claim checks passed');
process.exit(failed ? 1 : 0);
