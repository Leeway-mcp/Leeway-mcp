// Site claims for the Break Leeway bug bounty page (server/scripts/break-leeway-claims.mjs, run by
// check-site-claims.mjs): reward amounts shown must equal community/bounties/program.json, any amount needs a payout
// wallet, placeholders carry no numbers, no amount appears outside the reward slots, pledges stay "coming at launch"
// without a mechanism, the internal red-team count matches CHANGELOG.md, and the Round section states no date (and no
// "live / open / paid") that is not in a committed, self-consistent community/bounty/rounds/round-N.json. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkBreakLeeway, checkBreakLeewayFiles, readRounds, redTeamCount } from '../scripts/break-leeway-claims.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const allOk = (res) => res.length > 0 && res.every((r) => r.ok);
const fails = (res, re) => res.some((r) => !r.ok && re.test(r.name));
const bad = (res) => res.filter((r) => !r.ok).map((r) => `${r.name} (${r.extra})`).join('; ');

const html = fs.readFileSync(path.join(root, 'site', 'break-leeway.html'), 'utf8');
const program = JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounties', 'program.json'), 'utf8'));
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
const PLACE = 'Reward amounts are announced at launch';
const WALLET = '0x00000000000000000000000000000000000Beef1';

/* ---------- the committed page and program ---------- */
const real = checkBreakLeewayFiles(root);
check('committed page + program.json pass every check', allOk(real), bad(real));
check('committed program.json has every amount null (pre-launch)', ['critical', 'high', 'medium', 'low'].every((t) => program.tiers[t].LEEWAY === null && program.tiers[t].USDC === null) && program.pool.LEEWAY === null && program.pool.USDC === null);
check('committed page shows the placeholder in all four tiers', (html.match(new RegExp(PLACE, 'g')) || []).length === 4);
check('red-team count from CHANGELOG.md is a positive number', redTeamCount(changelog) > 0);
check('the page credits @anakintrading94 with the exact CHANGELOG wording', html.includes('Reported by a researcher. Thanks to @anakintrading94 for the report.') && changelog.includes('Reported by a researcher. Thanks to @anakintrading94 for the report.')
  && html.includes('Reported by @anakintrading94 (thanks again)') && changelog.includes('Reported by @anakintrading94 (thanks again)'));

/* ---------- variants ---------- */
const setSlot = (h, slot, inner) => h.replace(new RegExp(`(data-reward="${slot}">)[^<]*(<)`), `$1${inner}$2`);
const launched = (patch = {}) => ({
  ...structuredClone(program),
  payoutWallet: WALLET,
  tiers: { critical: { LEEWAY: '500000', USDC: null }, high: { LEEWAY: '200000', USDC: null }, medium: { LEEWAY: '50000', USDC: null }, low: { LEEWAY: '10000', USDC: null } },
  ...patch,
});

{
  const h = setSlot(html, 'critical', '500,000 $LEEWAY');
  check('an amount equal to program.json passes', allOk(checkBreakLeeway(h, launched(), changelog)), bad(checkBreakLeeway(h, launched(), changelog)));
  check('an amount on the page while program.json says null fails', fails(checkBreakLeeway(h, program, changelog), /critical.*shows/));
  check('an amount that differs from program.json fails', fails(checkBreakLeeway(setSlot(html, 'critical', '750,000 $LEEWAY'), launched(), changelog), /critical.*shows/));
  check('an amount with program.json lacking a payout wallet fails', fails(checkBreakLeeway(h, launched({ payoutWallet: null }), changelog), /payout wallet/));
  check('program.json with amounts but no payout wallet fails even if the page shows placeholders', fails(checkBreakLeeway(html, launched({ payoutWallet: null }), changelog), /payout wallet/));
  check('a USDC amount is compared to the USDC field', fails(checkBreakLeeway(setSlot(html, 'high', '2,000 USDC'), launched(), changelog), /high.*shows/)
    && allOk(checkBreakLeeway(setSlot(html, 'high', '2,000 USDC'), launched({ tiers: { ...launched().tiers, high: { LEEWAY: '200000', USDC: '2000' } } }), changelog)));
  check('a shorthand amount (500K) fails, even when the value would match', fails(checkBreakLeeway(setSlot(html, 'critical', '500K $LEEWAY'), launched(), changelog), /critical.*shows/));
  check('an invented shorthand amount outside the slots fails (1M $LEEWAY)', fails(checkBreakLeeway(html.replace('</main>', '<p>Up to 1M $LEEWAY</p></main>'), program, changelog), /outside the reward slots/));
  check('a fractional amount fails', fails(checkBreakLeeway(setSlot(html, 'low', '10000.5 $LEEWAY'), launched(), changelog), /low.*shows/));
  check('both currencies in one slot are each checked', allOk(checkBreakLeeway(setSlot(html, 'critical', '500,000 $LEEWAY or 5,000 USDC'), launched({ tiers: { ...launched().tiers, critical: { LEEWAY: '500000', USDC: '5000' } } }), changelog)));
  check('the pool slot is checked against program.json pool', fails(checkBreakLeeway(setSlot(html, 'pool', '9,000,000 $LEEWAY'), launched(), changelog), /pool.*shows/)
    && allOk(checkBreakLeeway(setSlot(html, 'pool', '9,000,000 $LEEWAY'), launched({ pool: { LEEWAY: '9000000', USDC: null } }), changelog)));
}
check('a placeholder with a number in it fails ("up to 1M soon")', fails(checkBreakLeeway(setSlot(html, 'medium', 'Up to 1M, announced at launch'), program, changelog), /medium.*no numbers/));
check('a placeholder that drops "announced at launch" fails', fails(checkBreakLeeway(setSlot(html, 'low', 'TBD'), program, changelog), /low.*announced at launch/));
check('an amount next to a stray number fails', fails(checkBreakLeeway(setSlot(html, 'critical', 'Top 3: 500,000 $LEEWAY'), launched(), changelog), /no number outside/));
check('an invented amount outside the reward slots fails', fails(checkBreakLeeway(html.replace('</main>', '<p>Win up to 1,000,000 $LEEWAY</p></main>'), program, changelog), /outside the reward slots/));
check('a missing reward slot fails', fails(checkBreakLeeway(html.replace('data-reward="low"', 'data-x="low"'), program, changelog), /"low" present/));
check('a payout wallet shown that differs from program.json fails', fails(checkBreakLeeway(html.replace(/(data-payout-wallet>)[^<]*/, '$1<code>0x1111111111111111111111111111111111111111</code>'), launched(), changelog), /payout wallet shown/));
check('the payout wallet shown equal to program.json passes', allOk(checkBreakLeeway(html.replace(/(data-payout-wallet>)[^<]*/, `$1<code>${WALLET}</code>`), launched(), changelog)));
check('pledges shown as live without a mechanism fail', fails(checkBreakLeeway(html.replace('Coming at launch</span>\n', 'Live now</span>\n').replace(/Coming at launch<\/span>\r?\n/, 'Live now</span>\n'), program, changelog), /pledges/));
check('a red-team count that differs from the CHANGELOG fails', fails(checkBreakLeeway(html.replace(/(data-redteam-count>)\d+/, '$199'), program, changelog), /red-team/));
check('redTeamCount counts only bullets under the red-team heading', redTeamCount('x\nFound by an internal red-team review:\n- a\n- b\n\n- c\nFound by an internal red-team review:\n- d\n') === 3);

/* ---------- Round 1: dates and status only from a committed manifest ---------- */
const WINDOW_RE = /(data-round-window>)[^<]*/;
const round1 = { id: 'round-1', kind: 'security-round', meta: { round: { id: 'round-1', start: '2027-02-01T00:00:00Z', end: '2027-02-28T00:00:00Z' } } };
check('no round manifest is committed yet (community/bounty/rounds/)', readRounds(root).length === 0);
check('the page has a Round section with a window slot that says "announced at launch" and no digits', html.includes('data-round="1"') && /data-round-window>[^<]*announced at launch/i.test(html) && !/\d/.test(html.match(WINDOW_RE)?.[0].replace('data-round-window>', '') ?? '1'));
check('the page shows no ISO date at all before a manifest is committed', !/\b\d{4}-\d{2}-\d{2}\b/.test(html.replace(/<[^>]*>/g, ' ')));
check('a date in the window slot without a committed manifest fails', fails(checkBreakLeeway(html.replace(WINDOW_RE, '$12027-02-01 to 2027-02-28'), program, changelog), /round-1 has no committed manifest/));
check('a window that drops "announced at launch" fails', fails(checkBreakLeeway(html.replace(WINDOW_RE, '$1Soon'), program, changelog), /round-1 window says dates are announced at launch/));
check('a stray date anywhere on the page fails (not in a committed manifest)', fails(checkBreakLeeway(html.replace('</main>', '<p>Round 1 opens 2027-02-01</p></main>'), program, changelog), /every date on the page/));
check('with a committed manifest, the window must show exactly its start and end', allOk(checkBreakLeeway(html.replace(WINDOW_RE, '$12027-02-01 to 2027-02-28'), program, changelog, [round1]))
  && fails(checkBreakLeeway(html.replace(WINDOW_RE, '$12027-02-01 to 2027-03-15'), program, changelog, [round1]), /window shows exactly/)
  && fails(checkBreakLeeway(html.replace(WINDOW_RE, '$12027-02-01 to 2027-02-28, 3 weeks'), program, changelog, [round1]), /window shows exactly/)
  && fails(checkBreakLeeway(html, program, changelog, [round1]), /window shows exactly/));
check('a committed manifest for round 2 does not license dates for round 1', fails(checkBreakLeeway(html.replace(WINDOW_RE, '$12027-02-01 to 2027-02-28'), program, changelog, [{ ...round1, id: 'round-2' }]), /round-1 has no committed manifest/));
check('"live now" / "paid out" in the round section without a manifest fails', fails(checkBreakLeeway(html.replace('Coming · dates announced at launch', 'Live now'), program, changelog), /not announced as live/)
  && fails(checkBreakLeeway(html.replace('<h3>The round</h3>', '<h3>The round</h3><p>Rewards were paid out.</p>'), program, changelog), /not announced as live/));
check('a missing round section fails', fails(checkBreakLeeway(html.replace(/\sdata-round="1"/, ''), program, changelog), /round section/));
/* ---------- S-B2: readRounds accepts only complete, self-consistent manifests signed by the pinned owner key ---------- */
{
  const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const spki = (k) => k.export({ format: 'der', type: 'spki' }).toString('base64');
  const owner = crypto.generateKeyPairSync('ed25519'), mallory = crypto.generateKeyPairSync('ed25519');
  const mk = (id) => { const r = { kind: 'security-round', id, token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, decimals: 18, total: '5', recipients: [{ address: '0x00000000000000000000000000000000000A11cE', amount: '5', handle: '@a', awards: [] }], meta: { program: 'break-leeway', round: { id, start: '2027-02-01T00:00:00Z', end: '2027-02-28T00:00:00Z' }, credits: [] }, prevManifest: '0'.repeat(64) }; r.manifest = sha(canonical(r)); return r; };
  const sign = (r, key) => ({ alg: 'ed25519', publicKey: spki(key.publicKey), manifest: r.manifest, sig: crypto.sign(null, Buffer.from(canonical({ kind: r.kind, id: r.id, manifest: r.manifest })), key.privateKey).toString('base64') });
  const setup = (files, pinned = spki(owner.publicKey)) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rounds-'));
    fs.mkdirSync(path.join(dir, 'community', 'bounty', 'rounds'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'community', 'bounty', 'config.json'), JSON.stringify({ ownerPublicKey: pinned }));
    for (const [name, content] of files) fs.writeFileSync(path.join(dir, 'community', 'bounty', 'rounds', name), JSON.stringify(content));
    const r = readRounds(dir); fs.rmSync(dir, { recursive: true, force: true }); return r;
  };
  const r1 = mk('round-1'), r2 = mk('round-2');
  const tampered = { ...r1, total: '6', recipients: [{ ...r1.recipients[0], amount: '6' }] };
  check('S-B2: a complete manifest signed by the pinned owner key is accepted', setup([['round-1.json', r1], ['round-1.json.sig', sign(r1, owner)]]).length === 1);
  check('S-B2: an unsigned manifest (a build output committed before sign) licenses nothing', setup([['round-1.json', r1]]).length === 0);
  check('S-B2: a .sig from another key, a schema-less {id, meta} file, an id that does not match the file, a tampered amount, a manifest for another round, and no pinned key are all rejected',
    setup([['round-1.json', r1], ['round-1.json.sig', sign(r1, mallory)]]).length === 0
    && setup([['round-1.json', { id: 'round-1', meta: { round: { start: '2027-02-01T00:00:00Z', end: '2027-02-28T00:00:00Z' } } }]]).length === 0
    && setup([['round-1.json', r2], ['round-1.json.sig', sign(r2, owner)]]).length === 0
    && setup([['round-1.json', tampered], ['round-1.json.sig', sign(r1, owner)]]).length === 0
    && setup([['round-1.json', r1], ['round-1.json.sig', sign(r1, owner)]], null).length === 0
    && setup([['round-1.json', r1], ['round-1.json.sig', sign(r1, owner)]], 'not-a-key').length === 0);
}

/* ---------- S-B3: wording and date formats that must fail without a committed manifest ---------- */
{
  const variants = {
    'Round 1 is live': html.replace('<h3>The round</h3>', '<h3>The round</h3><p>Round 1 is live.</p>'),
    'now live, accepting reports': html.replace('<h3>The round</h3>', '<h3>The round</h3><p>Now live and accepting reports until the end of the month.</p>'),
    'opens on / closes at': html.replace('<h3>The round</h3>', '<h3>The round</h3><p>The round opens on the first and closes at midnight.</p>'),
    'ongoing / running': html.replace('<h3>The round</h3>', '<h3>The round</h3><p>The round is ongoing and running smoothly.</p>'),
    'guaranteed': html.replace('<h3>The round</h3>', '<h3>The round</h3><p>Every valid report gets paid. Rewards are guaranteed.</p>'),
    'opens 1 February 2027 in the window': html.replace(WINDOW_RE, '$1Opens 1 February 2027, closes 28 February 2027 (announced at launch)'),
    'Feb 1, 2027 anywhere': html.replace('</main>', '<p>Round 1 starts Feb 1, 2027.</p></main>'),
    'February 1st anywhere': html.replace('</main>', '<p>See you on February 1st.</p></main>'),
    '02/01/2027 anywhere': html.replace('</main>', '<p>From 02/01/2027.</p></main>'),
    '01.02.2027 anywhere': html.replace('</main>', '<p>From 01.02.2027.</p></main>'),
    'half a million $LEEWAY': html.replace('</main>', '<p>Up to half a million $LEEWAY for a critical.</p></main>'),
    'two thousand USDC': html.replace('</main>', '<p>Two thousand USDC per report.</p></main>'),
    'ten million LEEWAY': html.replace('</main>', '<p>A pool of ten million LEEWAY.</p></main>'),
  };
  for (const [k, h] of Object.entries(variants)) check(`S-B3: "${k}" fails without a committed manifest`, !allOk(checkBreakLeeway(h, program, changelog)));
  check('S-B3: ordinary wording still passes (pays $LEEWAY, paid in $LEEWAY or USDC, once it ships, Leeway ©2026)', allOk(checkBreakLeeway(html, program, changelog)) && /once it ships/.test(html) && /pays \$LEEWAY/.test(html));
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall break-leeway claim checks passed');
process.exit(failed ? 1 : 0);
