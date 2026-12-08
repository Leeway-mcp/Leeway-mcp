// Site claims, Crew Pass part (offline): site/crew.html shows only what community/crew/config.json says (no threshold
// number while it is null, the exact threshold once set, window, grace, tiers, bot handle), no yield/earn/returns
// wording and no chat or polls on the crew pages, the anti-phishing line, a CSP-friendly join page, the sitemap entry
// and "Crew Pass: Next" on the token page. Also runs the check against the real committed files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LAUNCH_PAGES, LAUNCH_SLOTS, TOKEN_ADDRESS, applyLaunch, checkCrew, jsStrings, parseAlertDays, readCrewFiles } from '../scripts/crew-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failing = (rows) => rows.filter(([, ok]) => !ok).map(([n, , x]) => `${n}${x ? ` (${x})` : ''}`);
const has = (rows, re) => failing(rows).some((n) => re.test(n));

// 1. the committed files pass
const real = readCrewFiles(root);
check('committed crew files pass the claims check', failing(checkCrew(real)).length === 0, failing(checkCrew(real)).join('; '));

// 2. a minimal page, in its "not open yet" form and its open form
const ANTI = 'Leeway never asks you to send tokens, approve tokens or sign a transaction to join. Only one sign-in message.';
// every crew page carries the launch slots, the GoPlus wording and the full contract address (red team J, hands-on P2/P3)
const MUST = `<p>${LAUNCH_SLOTS['launch-hero'][0]} ${LAUNCH_SLOTS['launch-watch'][0]} ${LAUNCH_SLOTS['launch-terms'][0]}.</p><p>Alerts for spenders flagged by GoPlus or on the Leeway blocklist.</p><p>Contract <a href="https://robinhoodchain.blockscout.com/token/${TOKEN_ADDRESS}"><code>${TOKEN_ADDRESS}</code></a>.</p>`;
const page = ({ threshold = '<b data-crew="threshold">announced at launch</b>', bot = '<a data-crew="bot">announced at launch</a>', extra = '' } = {}) => `<html><body><nav><a href="giveaway.html">Giveaway</a></nav><main>${MUST}
<h1>Hold $LEEWAY, join the crew.</h1><p><b>${ANTI}</b></p><p>Hold at least ${threshold} over <span data-crew="window">72 hours</span>, grace <span data-crew="grace">48 hours</span>.</p>
<table><tr><td data-crew="free-tier">1 wallet on 1 chain</td><td><span data-crew="crew-tier">up to 10 wallets</span></td></tr></table><p>Bot: ${bot}</p>${extra}</main></body></html>`;
const JOIN = `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'" /></head><body><main><p><b>${ANTI}</b></p></main><script type="module" src="join.js"></script></body></html>`;
const files = (over = {}) => ({
  config: { thresholdTokens: null, windowHours: 72, graceHours: 48, freeTier: { wallets: 1, chains: 1 }, crewTier: { wallets: 10 }, botUsername: null, ...over.config },
  crewHtml: over.crewHtml ?? page(), joinHtml: over.joinHtml ?? JOIN, joinJs: over.joinJs ?? "const t = 'Wallet linked.';",
  sitemap: over.sitemap ?? '<loc>https://leeway.icu/crew.html</loc>', tokenHtml: over.tokenHtml ?? `<b>Crew Pass: hold to unlock protection perks</b>${LAUNCH_SLOTS['launch-token'][0]}`,
});
check('threshold null + placeholders only: passes', failing(checkCrew(files())).length === 0, failing(checkCrew(files())).join('; '));
let r = checkCrew(files({ crewHtml: page({ threshold: '<b data-crew="threshold">500,000 $LEEWAY</b>' }) }));
check('threshold null but the page shows a threshold number: fails', has(r, /no threshold number while config.thresholdTokens is null/));
r = checkCrew(files({ crewHtml: page({ threshold: '<b data-crew="threshold">about 500k</b>' }) }));
check('threshold null and a shorthand number in the slot: fails', has(r, /no threshold number/));
const OPEN = { config: { thresholdTokens: '500000' } };
check('threshold 500000 + "500,000 $LEEWAY" in the slot: passes', failing(checkCrew(files({ ...OPEN, crewHtml: page({ threshold: '<b data-crew="threshold">500,000 $LEEWAY</b>' }) }))).length === 0);
r = checkCrew(files({ ...OPEN, crewHtml: page({ threshold: '<b data-crew="threshold">400,000 $LEEWAY</b>' }) }));
check('threshold 500000 but the page shows 400,000: fails', has(r, /threshold" shows exactly "500,000 \$LEEWAY"/));
r = checkCrew(files({ ...OPEN, crewHtml: page({ threshold: '<b data-crew="threshold">500,000 $LEEWAY</b>', extra: '<p>Whales hold 2,000,000 $LEEWAY.</p>' }) }));
check('an amount of $LEEWAY outside the threshold slot: fails', has(r, /no \$LEEWAY amount outside/));
r = checkCrew(files({ crewHtml: page({ extra: '<p>No slot here: hold 1M tokens.</p>' }) }));
check('an amount in "tokens" outside the slot: fails', has(r, /no \$LEEWAY amount outside/));
check('a page without any threshold slot: fails', has(checkCrew(files({ crewHtml: page().replace(/<b data-crew="threshold">[^<]*<\/b>/, 'the threshold') })), /has a data-crew="threshold" slot/));
r = checkCrew(files({ config: { windowHours: 96 } }));
check('window in config 96 hours but the page says 72: fails', has(r, /window" shows exactly "96 hours"/));
r = checkCrew(files({ config: { graceHours: 72 } }));
check('grace not shorter than the window in config: fails', has(r, /grace is shorter than the holding window/));
r = checkCrew(files({ config: { crewTier: { wallets: 5 } } }));
check('crew tier 5 in config but the page says 10: fails', has(r, /crew-tier/));

// 3. wording
for (const w of ['earn', 'Earn more', 'yield', 'returns', 'APY', 'passive income']) {
  r = checkCrew(files({ crewHtml: page({ extra: `<p>Hold and ${w} with the crew.</p>` }) }));
  check(`"${w}" on crew.html: fails`, has(r, /crew\.html: no "yield", "earn", "returns"/));
}
check('the nav outside <main> is not checked for wording; "learn" is not "earn"', failing(checkCrew(files({ crewHtml: page({ extra: '<p>Learn more.</p>' }) }))).length === 0);
r = checkCrew(files({ joinJs: "show('Linked. Expect returns soon.');" }));
check('"returns" in a crew/join.js string: fails', has(r, /join\.js: no "yield"/));
check('the JavaScript keyword and comments are not user text', failing(checkCrew(files({ joinJs: "// returns the code\nfunction f() { return 'Wallet linked.'; }" }))).length === 0);
check('jsStrings: skips comments, keeps URLs inside strings', JSON.stringify(jsStrings("// a 'x'\nconst u = 'https://leeway.icu'; /* 'y' */ const v = \"it's\";")) === JSON.stringify(['https://leeway.icu', "it's"]));
for (const w of ['crew chat', 'holders chat', 'polls', 'vote']) {
  r = checkCrew(files({ crewHtml: page({ extra: `<p>Join the ${w}.</p>` }) }));
  check(`"${w}" on crew.html: fails (owner decision: no chat, no polls)`, has(r, /no crew chat and no polls/));
}
check('a crew page without the anti-phishing sentence: fails', has(checkCrew(files({ crewHtml: page().replace(ANTI, 'Be careful.') })), /crew\.html: shows the anti-phishing sentence/));
check('a join page without the anti-phishing sentence: fails', has(checkCrew(files({ joinHtml: JOIN.replace(ANTI, '') })), /crew\/join\.html: shows the anti-phishing sentence/));

// 4. the bot handle
r = checkCrew(files({ crewHtml: page({ bot: '<a data-crew="bot" href="https://t.me/LeewayProBot">@LeewayProBot</a>' }) }));
check('bot handle shown while config.botUsername is null: fails', has(r, /no bot handle while config.botUsername is null/));
const BOT = { config: { botUsername: 'LeewayProBot' } };
check('botUsername LeewayProBot + @LeewayProBot linking to t.me/LeewayProBot: passes', failing(checkCrew(files({ ...BOT, crewHtml: page({ bot: '<a data-crew="bot" href="https://t.me/LeewayProBot">@LeewayProBot</a>' }) }))).length === 0);
r = checkCrew(files({ ...BOT, crewHtml: page({ bot: '<a data-crew="bot" href="https://t.me/LeewayCrewBot">@LeewayCrewBot</a>' }) }));
check('a different handle than the config: fails', has(r, /shows @LeewayProBot/));
r = checkCrew(files({ ...BOT, crewHtml: page({ bot: '<a data-crew="bot" href="https://t.me/LeewayProBot">@LeewayProBot</a>', extra: '<a href="https://t.me/LeewayAirdropBot">claim</a>' }) }));
check('a link to another bot on a crew page: fails', has(r, /links no other bot/));

// 5. the join page stays CSP-friendly
check('an external script on join.html: fails', has(checkCrew(files({ joinHtml: JOIN.replace('src="join.js"', 'src="https://cdn.example/wallet.js"') })), /no external scripts/));
check('an inline script on join.html: fails', has(checkCrew(files({ joinHtml: JOIN.replace('</body>', '<script>alert(1)</script></body>') })), /no inline scripts/));
check('an inline event handler on join.html: fails', has(checkCrew(files({ joinHtml: JOIN.replace('<main>', '<main onclick="x()">') })), /no inline event handlers/));
check('unsafe-inline in the CSP: fails', has(checkCrew(files({ joinHtml: JOIN.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") })), /Content-Security-Policy/));

// 6. sitemap and token page
check('sitemap without crew.html: fails', has(checkCrew(files({ sitemap: '<loc>https://leeway.icu/</loc>' })), /sitemap/));
check('token page without the Crew Pass launch slot: fails', has(checkCrew(files({ tokenHtml: '<b>Crew Pass</b><em class="st st--planned">Planned</em>' })), /token\.html: the Crew Pass line carries the launch slot/));

// 7. privacy.html#crew matches the store's alert retention, names what Wallet Watch sends, and describes agent alerts
//    (M4) and agent profiles (M5) as the code handles them
const STORE = 'export const RETENTION = Object.freeze({ alertDays: 7, auditDays: 365, codeKeepMs: 45 * 60_000, nonceKeepMs: 45 * 60_000 });\nexport const RETENTION_EVERY_MS = 3600_000;';
const WW = 'Wallet Watch reads base-rpc.publicnode.com and rpc.mainnet.chain.robinhood.com, asks GoPlus, DefiLlama and CoinGecko. Join links are deleted within two hours.';
const withPrivacy = (o) => ({ ...files(), ...o });
const AA = (d) => `<h3>Agent alerts</h3><p>Your webhook secret is computed from them: the secret is never stored. The text is deleted as soon as Telegram accepts it and kept at most ${d} days if it cannot be delivered. To refuse replays, SHA-256 hashes of received bodies (not the text) are kept for ${d} days. The payment record is kept, and /delete does not remove it.</p>`;
const AP = '<h3>Agent profiles (public by design)</h3><p>The owner key fingerprint and the statement, only the fields you chose to disclose. Your Telegram id is never on the page. /delete removes it.</p>';
const priv = (days, extra = WW, agent = AA(days) + AP) => `<main><h2 id="crew">7. Crew Pass</h2><ul><li>Alert texts are kept at most ${days} days.</li></ul><p>${extra}</p>${agent}<h2>8. Open source</h2></main>`;
check('privacy says 7 days, the store keeps 7: passes', failing(checkCrew(withPrivacy({ privacyHtml: priv(7), storeSrc: STORE }))).length === 0, failing(checkCrew(withPrivacy({ privacyHtml: priv(7), storeSrc: STORE }))).join('; '));
check('privacy says 7 days, the store keeps 14: fails', has(checkCrew(withPrivacy({ privacyHtml: priv(7), storeSrc: STORE.replace('alertDays: 7', 'alertDays: 14') })), /Alert texts are kept at most 14 days/));
check('privacy says 30 days, the store keeps 7: fails', has(checkCrew(withPrivacy({ privacyHtml: priv(30), storeSrc: STORE })), /Alert texts are kept at most 7 days/));
check('the 7 days only count inside the Crew Pass section', has(checkCrew(withPrivacy({ privacyHtml: `<p>Alert texts are kept at most 7 days.</p>${priv(30)}`, storeSrc: STORE })), /Alert texts are kept at most 7 days/));
check('privacy without what Wallet Watch sends (GoPlus, prices, RPCs): fails', has(checkCrew(withPrivacy({ privacyHtml: priv(7, 'Nothing else.'), storeSrc: STORE })), /says what Wallet Watch sends/));
check('agent alerts part promising 30 days while the store keeps 7: fails', has(checkCrew(withPrivacy({ privacyHtml: priv(7, WW, AA(30) + AP), storeSrc: STORE })), /"Agent alerts" part that matches the relay/));
check('agent alerts part that does not say the burn payment record is kept: fails', has(checkCrew(withPrivacy({ privacyHtml: priv(7, WW, AA(7).replace('/delete does not remove it', 'everything goes') + AP), storeSrc: STORE })), /"Agent alerts" part/));
check('no "Agent profiles (public by design)" part: fails', has(checkCrew(withPrivacy({ privacyHtml: priv(7, WW, AA(7)), storeSrc: STORE })), /Agent profiles \(public by design\)/));
check('parseAlertDays reads the constant from the real store file', parseAlertDays(real.storeSrc) === 7);

// 4. one launch switch: config.launched decides the labels; applyLaunch() rewrites them
{
  const LIVE = { config: { launched: true } };
  check('launched true but the pages still say "launching soon" / "Next": fails', has(checkCrew(files(LIVE)), /launch-hero" shows the live label/) && has(checkCrew(files(LIVE)), /launch-token" shows the live label/));
  const f = files(LIVE);
  check('applyLaunch(): rewrites every launch slot, then the live form passes', failing(checkCrew({ ...f, crewHtml: applyLaunch(f.crewHtml, true), tokenHtml: applyLaunch(f.tokenHtml, true) })).length === 0, failing(checkCrew({ ...f, crewHtml: applyLaunch(f.crewHtml, true), tokenHtml: applyLaunch(f.tokenHtml, true) })).join('; '));
  check('applyLaunch() back to false restores the "launching soon" labels exactly', applyLaunch(applyLaunch(f.crewHtml, true), false) === f.crewHtml);
}
// 5. wording rules from red team J
check('"known drainers" on crew.html: fails (it must name GoPlus and the Leeway blocklist)', has(checkCrew(files({ crewHtml: page({ extra: '<p>Alerts for known drainers.</p>' }) })), /known drainers/));
check('the contract address shortened (0x5be2…b986) without the full address: fails', has(checkCrew(files({ crewHtml: page().replace(MUST, MUST.replace(/<a href=[^>]+><code>[^<]+<\/code><\/a>/, '<code>0x5be2…b986</code>')) })), /full \$LEEWAY contract address/));
{
  const empty = { addresses: [] };
  const withClaim = files({ crewHtml: page({ extra: '<p>Not eligible: burn, pool, team and treasury addresses.</p>' }) });
  check('exclusions list empty and the page claims team/treasury wallets are excluded: fails', has(checkCrew({ ...withClaim, excludedJson: empty }), /excluded\.json is empty/));
  const honest = files({ crewHtml: page({ extra: '<p>The owner publishes excluded addresses in community/supply/excluded.json.</p>' }) });
  check('exclusions list empty and the page says the owner publishes excluded addresses there: passes', !has(checkCrew({ ...honest, excludedJson: empty }), /excluded\.json is empty/));
}

// 8. no Crew Pass status text outside the switch on the other pages (hands-on review P1-2)
{
  const idx = `<main><li id="crew-pass">${LAUNCH_SLOTS['launch-roadmap'][0]}: Leeway Crew Pass. Hold $LEEWAY.</li></main>`;
  const rw = `<main><h2>Leeway Crew Pass · ${LAUNCH_SLOTS['launch-rewards'][0]}</h2></main>`;
  const ok = checkCrew({ ...files(), indexHtml: idx, rewardsHtml: rw, giveawayHtml: '<main><p>Holding only unlocks Leeway Crew Pass.</p></main>' });
  check('index.html and rewards.html with their launch slots and neutral text: pass', failing(ok).length === 0, failing(ok).join('; '));
  const stale = checkCrew({ ...files(), indexHtml: idx, rewardsHtml: rw, giveawayHtml: '<main><p>Holding will unlock Leeway Crew Pass (coming soon).</p></main>' });
  check('"Crew Pass (coming soon)" outside the switch: fails', has(stale, /giveaway\.html: no Crew Pass "coming soon"/));
  const meta = checkCrew({ ...files(), indexHtml: idx, rewardsHtml: rw, giveawayHtml: '<head><meta name="description" content="Crew Pass access, no dates yet." /></head><main></main>' });
  check('"no dates yet" in a meta description: fails too', has(meta, /giveaway\.html: no Crew Pass/));
  check('flipped to launched without --apply-launch: index and rewards slots fail', has(checkCrew({ ...files({ config: { launched: true } }), indexHtml: idx, rewardsHtml: rw }), /index\.html: data-crew="launch-roadmap" shows the live label/));
  // docs.html carries its own slot (feat/crew-launch): "Coming soon" only inside it, "Live, in beta" after the switch
  const docs = `<main><p>${LAUNCH_SLOTS['launch-docs'][0]}: Leeway Crew Pass, where holding $LEEWAY unlocks features.</p></main>`;
  check('docs.html with its launch slot while launched is false: passes', failing(checkCrew({ ...files(), docsHtml: docs })).length === 0, failing(checkCrew({ ...files(), docsHtml: docs })).join('; '));
  check('docs.html "Coming soon: Leeway Crew Pass" outside the slot: fails', has(checkCrew({ ...files(), docsHtml: '<main><p>Coming soon: Leeway Crew Pass, access for holders.</p><p>Leeway Crew Pass is coming soon.</p></main>' }), /docs\.html: (no Crew Pass "coming soon"|data-crew="launch-docs")/));
  check('docs.html flipped to launched without --apply-launch: fails', has(checkCrew({ ...files({ config: { launched: true } }), docsHtml: docs }), /docs\.html: data-crew="launch-docs" shows the live label/));
  check('applyLaunch() on docs.html: the live form passes, and back to false restores it', failing(checkCrew({ ...files({ config: { launched: true } }), crewHtml: applyLaunch(files().crewHtml, true), tokenHtml: applyLaunch(files().tokenHtml, true), docsHtml: applyLaunch(docs, true) })).length === 0 && applyLaunch(applyLaunch(docs, true), false) === docs);
}
// 9. --apply-launch from a checkout whose path has a space (hands-on review P1-1)
{
  const base = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'crew claims '));
  const root2 = path.join(base, 'repo with space');
  fs.mkdirSync(path.join(root2, 'server/scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'server/scripts/crew-claims.mjs'), path.join(root2, 'server/scripts/crew-claims.mjs'));
  fs.mkdirSync(path.join(root2, 'community/crew'), { recursive: true });
  for (const f of Object.keys(LAUNCH_PAGES)) { fs.mkdirSync(path.dirname(path.join(root2, f)), { recursive: true }); fs.copyFileSync(path.join(root, f), path.join(root2, f)); }
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'community/crew/config.json'), 'utf8'));
  fs.writeFileSync(path.join(root2, 'community/crew/config.json'), JSON.stringify({ ...cfg, launched: !cfg.launched }));
  const run = () => spawnSync(process.execPath, [path.join(root2, 'server/scripts/crew-claims.mjs'), '--apply-launch'], { encoding: 'utf8' });
  const r1 = run();
  const live = Object.keys(LAUNCH_PAGES).every((f) => LAUNCH_PAGES[f].every((n) => fs.readFileSync(path.join(root2, f), 'utf8').includes(LAUNCH_SLOTS[n][cfg.launched ? 0 : 1])));
  check('--apply-launch works from a path with spaces: every launch page rewritten', r1.status === 0 && live, `${r1.status} ${r1.stdout}${r1.stderr}`);
  const r2 = run();
  check('--apply-launch with nothing to change: exit 1, "nothing rewritten"', r2.status === 1 && /nothing rewritten/.test(r2.stderr), `${r2.status} ${r2.stderr}`);
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} site-claims crew check(s) failed` : '\nsite-claims crew: all checks passed');
process.exit(failed ? 1 : 0);
