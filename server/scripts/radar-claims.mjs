// Radar bot price claims for check-site-claims.mjs (offline, no network).
// The site may say the Radar bot "takes no payment" only while community/radar-bot/plans.json has no price, and must
// say so while it has none. Once the owner sets a price (docs/RADAR_BOT-PRICING.md), the "not set" wording has to go
// in the same commit, and the page has to show every price that is on sale, as a $LEEWAY amount.
// checkRadarClaims() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';

const NOT_SET = /prices? (?:are )?not set yet[^.]*?(?:takes no payment|nothing is sold)|takes no payment/i;

/** The Radar item of token.html: from its heading to the end of its block. */
export function radarItem(html) {
  const i = String(html).indexOf('First service: Radar alerts bot');
  if (i < 0) return null;
  const end = String(html).indexOf('</div>', String(html).indexOf('</p>', i));
  return String(html).slice(i, end < 0 ? undefined : end);
}

export function checkRadarClaims({ plans, tokenHtml }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  const list = Array.isArray(plans?.plans) ? plans.plans : [];
  const priced = list.filter((p) => p && p.priceTokens !== null && p.priceTokens !== undefined);
  const item = radarItem(tokenHtml);
  add('token.html has the Radar bot item', item !== null);
  if (item === null) return rows;
  const text = item.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  if (!priced.length) {
    add('Radar bot: no price in plans.json, and token.html says it takes no payment', NOT_SET.test(text), text.slice(0, 160));
    add('Radar bot: token.html shows no Radar price while none is set', !/\d[\d,]*\s*\$LEEWAY\s*(?:per|\/)/i.test(text), text.slice(0, 160));
  } else {
    add('Radar bot: a price is set in plans.json, so token.html no longer says it takes no payment', !NOT_SET.test(text), text.slice(0, 160));
    const missing = priced.filter((p) => !text.includes(`${Number(p.priceTokens).toLocaleString('en-US')} $LEEWAY`)).map((p) => `${p.id}: ${Number(p.priceTokens).toLocaleString('en-US')} $LEEWAY`);
    add('Radar bot: token.html shows every price on sale, as in plans.json', missing.length === 0, missing.join('; '));
  }
  return rows;
}

export function readRadarFiles(root) {
  return {
    plans: JSON.parse(fs.readFileSync(path.join(root, 'community', 'radar-bot', 'plans.json'), 'utf8')),
    tokenHtml: fs.readFileSync(path.join(root, 'site', 'token.html'), 'utf8'),
  };
}
