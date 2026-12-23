// Site claims for the Break Leeway bug bounty page (server/scripts/break-leeway-claims.mjs, run by
// check-site-claims.mjs): reward amounts shown must equal community/bounties/program.json, any amount needs a payout
// wallet, placeholders carry no numbers, no amount appears outside the reward slots, pledges stay "coming at launch"
// without a mechanism, the internal red-team count matches CHANGELOG.md, and the Round section states no date (and no
// "live / open / paid") that is not in a committed, self-consistent community/bounty/rounds/round-N.json. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkBreakLeeway, checkBreakLeewayFiles, checkRoundFiles, readRoundFiles, readRounds, redTeamCount, setRoundSlots, PRIZE_PLACEHOLDER, WINDOW_PLACEHOLDER, STATUS_SOON } from '../scripts/break-leeway-claims.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const allOk = (res) => res.length > 0 && res.every((r) => r.ok);
const fails = (res, re) => res.some((r) => !r.ok && re.test(r.name));
const bad = (res) => res.filter((r) => !r.ok).map((r) => `${r.name} (${r.extra})`).join('; ');

// The committed page changes at launch: `round.mjs publish` writes the signed prizes, the window and the pinned key into it.
// The variant tests below run on its pre-launch view (the same page with those slots reset, setRoundSlots with nothing
// signed), so the owner's launch commit does not break them; the committed page itself is checked against the committed
// files by checkBreakLeewayFiles. The standing program's reward slots are not shown during Round 1; when the page has none,
// a fixture with them is appended so the slot rules keep their tests.
const committedHtml = fs.readFileSync(path.join(root, 'site', 'break-leeway.html'), 'utf8');
const STANDING = '<section data-fixture="standing">'
  + ['critical', 'high', 'medium', 'low'].map((t) => `<span class="bl-amt is-tba" data-reward="${t}">Reward amounts are announced at launch</span>`).join('')
  + '<dd data-reward="pool">Announced at launch</dd><dd data-payout-wallet>Announced at launch</dd><div data-pledges><span class="bl-soon">Coming at launch</span>\n</div></section>';
const prelaunch = (h) => { const p = setRoundSlots(h, {}); return /\sdata-reward="/.test(p) ? p : p.replace('</main>', `${STANDING}</main>`); };
const html = prelaunch(committedHtml);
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
check('the standing program slots are optional (not shown during Round 1), but an amount where a slot was still fails', allOk(checkBreakLeeway(html.replace('data-reward="low"', 'data-x="low"'), program, changelog))
  && fails(checkBreakLeeway(setSlot(html, 'low', '10,000 $LEEWAY').replace('data-reward="low"', 'data-x="low"'), launched(), changelog), /outside the reward slots/));
check('a payout wallet shown that differs from program.json fails', fails(checkBreakLeeway(html.replace(/(data-payout-wallet>)[^<]*/, '$1<code>0x1111111111111111111111111111111111111111</code>'), launched(), changelog), /payout wallet shown/));
check('the payout wallet shown equal to program.json passes', allOk(checkBreakLeeway(html.replace(/(data-payout-wallet>)[^<]*/, `$1<code>${WALLET}</code>`), launched(), changelog)));
check('pledges shown as live without a mechanism fail', fails(checkBreakLeeway(html.replace('Coming at launch</span>\n', 'Live now</span>\n').replace(/Coming at launch<\/span>\r?\n/, 'Live now</span>\n'), program, changelog), /pledges/));
check('a red-team count that differs from the CHANGELOG fails', fails(checkBreakLeeway(html.replace(/(data-redteam-count>)\d+/, '$199'), program, changelog), /red-team/));
check('the x402 redirect fix is credited to a separate internal review, as in the CHANGELOG', html.includes('Found by a separate internal review: x402 no longer follows redirects.') && changelog.includes('Found by a separate internal review:')
  && !/independent review|external review/i.test(html.slice(html.indexOf('bl-hof'))));
check('a Hall of Fame "Found by" credit missing from the CHANGELOG fails', fails(checkBreakLeeway(html.replace('Found by a separate internal review:', 'Found by an independent review:'), program, changelog), /Hall of Fame/));
check('redTeamCount counts only bullets under the red-team heading', redTeamCount('x\nFound by an internal red-team review:\n- a\n- b\n\n- c\nFound by an internal red-team review:\n- d\n') === 3);

/* ---------- Round 1: dates and status only from a committed manifest ---------- */
const WINDOW_RE = /(data-round-window>)[^<]*/;
const round1 = { id: 'round-1', kind: 'security-round', meta: { round: { id: 'round-1', start: '2027-02-01T00:00:00Z', end: '2027-02-28T00:00:00Z' } } };
check('round files are committed only once the owner key is pinned (community/bounty/rounds/)', readRounds(root).length === 0 || Boolean(readRoundFiles(root).pub));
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
check('"live now" / "paid out" in the round section without a manifest fails', fails(checkBreakLeeway(html.replace('<h3>The round</h3>', '<h3>The round</h3><p>Live now.</p>'), program, changelog), /not announced as live/)
  && fails(checkBreakLeeway(html.replace('<h3>The round</h3>', '<h3>The round</h3><p>Rewards were paid out.</p>'), program, changelog), /not announced as live/));
check('a missing round section fails', fails(checkBreakLeeway(html.replace(/\sdata-round="1"/, ''), program, changelog), /round section/));
/* ---------- the ranked contest: signed program, signed scoreboard, signed winners; nothing unsigned licenses anything ---------- */
{
  const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const spki = (k) => k.export({ format: 'der', type: 'spki' }).toString('base64');
  const owner = crypto.generateKeyPairSync('ed25519'), mallory = crypto.generateKeyPairSync('ed25519');
  const seal = (r) => { const { manifest, ...rest } = r; return { ...rest, manifest: sha(canonical(rest)) }; };
  const sign = (r, key) => ({ alg: 'ed25519', publicKey: spki(key.publicKey), manifest: r.manifest, sig: crypto.sign(null, Buffer.from(canonical({ kind: r.kind, id: r.id, manifest: r.manifest })), key.privateKey).toString('base64') });
  const prog1 = seal({ kind: 'security-round-program', id: 'round-1', start: '2027-02-01T00:00:00Z', end: '2027-02-28T00:00:00Z', points: { critical: 100, high: 40, medium: 15, low: 5 }, qualityBonusPct: 20, prizes: { first: '500000', second: '250000', third: '100000' }, scope: ['x'], token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, decimals: 18 });
  const row = (rank, handle, points, extra = {}) => ({ rank, handle, points, counts: { critical: 1, high: 0, medium: 0, low: 0 }, fixed: 0, pending: 1, advisories: [], tiebreakAt: null, ...extra });
  const board = (patch = {}) => seal({ kind: 'security-round-scoreboard', id: 'round-1', seq: 1, updatedAt: '2027-03-01T00:00:00Z', final: true, reason: null, programManifest: prog1.manifest, rows: [row(1, '@bob', 120), row(2, '@alice', 100)], prevManifest: '0'.repeat(64), ...patch });
  const b1 = board();
  const W = ['0x00000000000000000000000000000000000B0b00', '0x00000000000000000000000000000000000A11cE'];
  const win = seal({ kind: 'security-round', id: 'round-1', token: prog1.token, chainId: 4663, decimals: 18, total: (750000n * 10n ** 18n).toString(), recipients: [{ address: W[0], amount: (500000n * 10n ** 18n).toString(), handle: '@bob', rank: 1, points: 120 }, { address: W[1], amount: (250000n * 10n ** 18n).toString(), handle: '@alice', rank: 2, points: 100 }], meta: { programManifest: prog1.manifest, scoreboardManifest: b1.manifest }, prevManifest: '0'.repeat(64) });
  const repo = (files, { pinned = spki(owner.publicKey), site = null } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rounds-'));
    fs.mkdirSync(path.join(dir, 'community', 'bounty', 'rounds'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'community', 'bounty', 'config.json'), JSON.stringify({ ownerPublicKey: pinned }));
    for (const [name, doc, key] of files) { fs.writeFileSync(path.join(dir, 'community', 'bounty', 'rounds', name), JSON.stringify(doc)); if (key) fs.writeFileSync(path.join(dir, 'community', 'bounty', 'rounds', `${name}.sig`), JSON.stringify(sign(doc, key))); }
    if (site) { fs.mkdirSync(path.join(dir, 'site', 'break-leeway'), { recursive: true }); fs.writeFileSync(path.join(dir, 'site', 'break-leeway', 'round-1.json'), JSON.stringify(site)); }
    const out = { files: readRoundFiles(dir), rounds: readRounds(dir), checks: checkRoundFiles(dir) };
    fs.rmSync(dir, { recursive: true, force: true }); return out;
  };
  const P = ['round-1-program.json', prog1, owner], B = ['round-1-scoreboard.json', b1, owner], Wn = ['round-1.json', win, owner];

  const good = repo([P, B, Wn]);
  check('a program, a scoreboard and a top-3 manifest signed by the pinned owner key are all accepted', good.files.problems.length === 0 && good.files.programs.size === 1 && good.files.scoreboards.size === 1 && good.files.winners.size === 1 && allOk(good.checks), good.files.problems.join('; '));
  check('only a signed program licenses dates and prizes on the page', good.rounds.length === 1 && good.rounds[0].meta.round.start === prog1.start && good.rounds[0].prizes.first === '500000' && repo([B, Wn]).rounds.length === 0);
  check('S-B2: an unsigned program licenses nothing and fails the check; so does one signed by another key, an edited one, one with no pinned key', [repo([['round-1-program.json', prog1, null]]), repo([['round-1-program.json', prog1, mallory]]), repo([['round-1-program.json', { ...prog1, prizes: { first: '900000', second: '1', third: '1' } }, null], ['round-1-program.json.sig', {}, null]]), repo([P], { pinned: null }), repo([P], { pinned: 'not-a-key' })].every((r) => r.rounds.length === 0 && !allOk(r.checks)));
  check('S-B2: a hand-written {id, meta} file named round-1.json, or a program for another round under this name, fails', !allOk(repo([['round-1.json', { id: 'round-1', meta: { round: { start: '2027-02-01T00:00:00Z', end: '2027-02-28T00:00:00Z' } } }, null]]).checks) && repo([['round-1-program.json', seal({ ...prog1, id: 'round-2' }), owner]]).rounds.length === 0);
  check('an unsigned scoreboard, one signed by another key, and one for another program are refused', [repo([P, ['round-1-scoreboard.json', b1, null]]), repo([P, ['round-1-scoreboard.json', b1, mallory]]), repo([P, ['round-1-scoreboard.json', board({ programManifest: 'f'.repeat(64) }), owner]]), repo([B])].every((r) => r.files.scoreboards.size === 0 && fails(r.checks, /every round file/)));
  check('redaction: a signed scoreboard whose row carries a title, a component, a detail or a non-GHSA "advisory" is refused', [{ title: 'Approval bypass in HTTP mode' }, { component: 'firewall' }, { details: 'x' }, { advisories: ['the x402 redirect bug'] }, { advisories: ['GHSA-2222-3333-4444'] }].every((extra) => fails(repo([P, ['round-1-scoreboard.json', board({ rows: [row(1, '@bob', 120, extra)] }), owner]]).checks, /every round file/))
    && allOk(repo([P, ['round-1-scoreboard.json', board({ rows: [row(1, '@bob', 120, { fixed: 1, pending: 0, advisories: ['GHSA-2222-3333-4444'] })] }), owner]]).checks)
    && fails(repo([P, ['round-1-scoreboard.json', seal({ ...b1, note: 'hello' }), owner]]).checks, /every round file/) && fails(repo([P, ['round-1-scoreboard.json', board({ rows: [row(1, 'bob <b>', 120)] }), owner]]).checks, /every round file/));
  check('a winners manifest that is not exactly the top 3 with the signed prizes, or built on a scoreboard that is not final, is refused', fails(repo([P, B, ['round-1.json', seal({ ...win, recipients: [{ ...win.recipients[0], amount: (900000n * 10n ** 18n).toString() }, win.recipients[1]] }), owner]]).checks, /every round file/)
    && fails(repo([P, B, ['round-1.json', seal({ ...win, recipients: [win.recipients[0]] }), owner]]).checks, /every round file/) && fails(repo([P, B, ['round-1.json', seal({ ...win, recipients: [{ ...win.recipients[0], handle: '@eve' }, win.recipients[1]] }), owner]]).checks, /every round file/)
    && (() => { const nb = board({ final: false }); return fails(repo([P, ['round-1-scoreboard.json', nb, owner], ['round-1.json', seal({ ...win, meta: { ...win.meta, scoreboardManifest: nb.manifest } }), owner]]).checks, /every round file/); })());
  check('V-L1: CI applies the tool rules: a final dated before the end, points that do not fit the counts, a tie order, other decimals in the winners file are all refused', [
    repo([P, ['round-1-scoreboard.json', board({ updatedAt: '2027-02-20T00:00:00Z' }), owner]]),
    repo([P, ['round-1-scoreboard.json', board({ rows: [row(1, '@bob', 99999), row(2, '@alice', 100)] }), owner]]),
    repo([P, ['round-1-scoreboard.json', board({ rows: [row(1, '@bob', 100), row(2, '@alice', 100)] }), owner]]),
    repo([P, B, ['round-1.json', seal({ ...win, decimals: 6 }), owner]]),
    repo([P, B, ['round-1.json', seal({ ...win, recipients: [win.recipients[0], { ...win.recipients[1], address: W[0] }] }), owner]]),
  ].every((r) => fails(r.checks, /every round file/)));
  const site = { id: 'round-1', ownerPublicKey: spki(owner.publicKey), program: prog1, scoreboard: b1, winners: { manifest: win.manifest, scoreboardManifest: b1.manifest, winners: win.recipients.map((r, i) => ({ rank: r.rank, handle: r.handle, points: r.points, prize: ['500000', '250000'][i], wallet: r.address })), paid: [], doc: win }, sigs: { program: sign(prog1, owner), scoreboard: sign(b1, owner), winners: sign(win, owner) } };
  check('the published site file must show exactly the signed files: equal passes; other prizes, another handle on the board, winners without a signed manifest, a board without a signed one all fail', allOk(repo([P, B, Wn], { site }).checks)
    && fails(repo([P, B, Wn], { site: { ...site, program: { ...prog1, prizes: { first: '900000', second: '250000', third: '100000' } } } }).checks, /shows exactly the signed/)
    && fails(repo([P, B, Wn], { site: { ...site, scoreboard: { ...b1, rows: [row(1, '@eve', 120), b1.rows[1]] } } }).checks, /shows exactly the signed/)
    && fails(repo([P, B], { site }).checks, /shows exactly the signed/) && fails(repo([P], { site: { ...site, winners: null } }).checks, /shows exactly the signed/) && fails(repo([], { site: { ...site, winners: null, scoreboard: null } }).checks, /shows exactly the signed/)
    && allOk(repo([P], { site: { ...site, winners: null, scoreboard: null, sigs: { ...site.sigs, scoreboard: null, winners: null } } }).checks)
    && fails(repo([P, B, Wn], { site: { ...site, winners: { ...site.winners, paid: [{ address: W[0], amount: '1', txHash: '0xdead' }] } } }).checks, /shows exactly the signed/)
    && fails(repo([P, B, Wn], { site: { ...site, winners: { ...site.winners, winners: [{ ...site.winners.winners[0], points: 1 }, site.winners.winners[1]] } } }).checks, /shows exactly the signed/)
    && fails(repo([P, B, Wn], { site: { ...site, notice: 'anything' } }).checks, /shows exactly the signed/)
    && fails(repo([P, B, Wn], { site: { ...site, sigs: { ...site.sigs, scoreboard: sign(b1, mallory) } } }).checks, /shows exactly the signed/));

  /* the page: prizes, points and the status label */
  const signedRound = good.rounds;
  const contest = JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounty', 'program.json'), 'utf8'));
  const setPrize = (h, k, v) => h.replace(new RegExp(`(data-prize="${k}">)[^<]*`), `$1${v}`);
  const withWindow = html.replace(WINDOW_RE, '$12027-02-01 to 2027-02-28');
  const launchedPage = setPrize(setPrize(setPrize(withWindow, 'first', '500,000 $LEEWAY'), 'second', '250,000 $LEEWAY'), 'third', '100,000 $LEEWAY');
  check('the owner draft has the prizes; before anything is signed the page shows three placeholder prize slots, the launch note, and no prize value anywhere', contest.prizes.first === 1750000 && ['first', 'second', 'third'].every((k) => html.includes(`data-prize="${k}">${PRIZE_PLACEHOLDER}<`))
    && /data-launch-note>[^<]*Top 3 in \$LEEWAY/i.test(html) && !/1,?750,?000|1,?050,?000|700,?000/.test(html));
  check('publish keeps the page and the signed program in step: setRoundSlots states the signed prizes and window (and the pinned key), and resets them without a program', (() => {
    const signedP = { prizes: { first: '500000', second: '250000', third: '100000' }, start: '2027-02-01T00:00:00Z', end: '2027-02-28T00:00:00Z' };
    const page = setRoundSlots(html, { program: signedP, ownerPublicKey: 'MCowBQYDK2VwAyEA' + 'B'.repeat(43) + '=' });
    const r = [{ id: 'round-1', meta: { round: { start: signedP.start, end: signedP.end } }, prizes: signedP.prizes, points: contest.points, qualityBonusPct: contest.qualityBonusPct, winners: false, paid: false }];
    return allOk(checkBreakLeeway(page, program, changelog, r, contest, { ownerPublicKey: 'MCowBQYDK2VwAyEA' + 'B'.repeat(43) + '=' })) && setRoundSlots(page, {}) === html
      && /data-round-window>2027-02-01 to 2027-02-28 \(UTC\)</.test(page) && page.includes('data-prize="first">500,000 $LEEWAY<') && html.includes(`>${WINDOW_PLACEHOLDER}<`);
  })());
  check('the draft prizes alone license nothing: the amounts on the page without a signed program fail', fails(checkBreakLeeway(setPrize(setPrize(setPrize(html, 'first', '2,600,000 $LEEWAY'), 'second', '1,600,000 $LEEWAY'), 'third', '1,050,000 $LEEWAY'), program, changelog, [], contest), /prize has no numbers/));
  {
    // the owner signs the prizes before the dates: the prizes are licensed, the dates and "open" wording are not
    const undated = [{ id: 'round-1', meta: { round: { start: null, end: null } }, prizes: { first: '2600000', second: '1600000', third: '1050000' } }];
    const prized = setPrize(setPrize(setPrize(html, 'first', '2,600,000 $LEEWAY'), 'second', '1,600,000 $LEEWAY'), 'third', '1,050,000 $LEEWAY');
    check('a signed program without dates: the page must show exactly its prizes and keep the window placeholder and the "Coming soon" label', allOk(checkBreakLeeway(prized, program, changelog, undated, contest)), bad(checkBreakLeeway(prized, program, changelog, undated, contest)));
    check('a signed program without dates licenses no date and no "live / open" wording; other prizes fail', fails(checkBreakLeeway(prized.replace(WINDOW_RE, '$12027-02-01 to 2027-02-15'), program, changelog, undated, contest), /no committed manifest/)
      && fails(checkBreakLeeway(prized.replace('<h3>The round</h3>', '<h3>The round</h3><p>Round 1 is live.</p>'), program, changelog, undated, contest), /not announced as live/)
      && fails(checkBreakLeeway(setPrize(prized, 'third', '1,500,000 $LEEWAY'), program, changelog, undated, contest), /third prize shows exactly/));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-undated-'));
    fs.mkdirSync(path.join(dir, 'community', 'bounty', 'rounds'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'community', 'bounty', 'config.json'), JSON.stringify({ ownerPublicKey: spki(owner.publicKey) }));
    const pu = seal({ ...prog1, start: null, end: null, prizes: undated[0].prizes });
    fs.writeFileSync(path.join(dir, 'community', 'bounty', 'rounds', 'round-1-program.json'), JSON.stringify(pu));
    fs.writeFileSync(path.join(dir, 'community', 'bounty', 'rounds', 'round-1-program.json.sig'), JSON.stringify(sign(pu, owner)));
    const okUndated = readRoundFiles(dir).problems.length === 0 && readRounds(dir)[0]?.prizes.first === '2600000' && readRounds(dir)[0]?.meta.round.start === null;
    const pb = seal({ ...b1, programManifest: pu.manifest });
    fs.writeFileSync(path.join(dir, 'community', 'bounty', 'rounds', 'round-1-scoreboard.json'), JSON.stringify(pb));
    fs.writeFileSync(path.join(dir, 'community', 'bounty', 'rounds', 'round-1-scoreboard.json.sig'), JSON.stringify(sign(pb, owner)));
    const noBoard = /no dates/.test(readRoundFiles(dir).problems.join(' '));
    fs.rmSync(dir, { recursive: true, force: true });
    check('a signed undated program is accepted as a file (prizes only); a scoreboard for it is refused', okUndated && noBoard);
  }
  check('no USD value anywhere on the page ($5,000, 5,000 USD, US$ 5k, 10 dollars)', ['<p>Worth $5,000.</p>', '<p>About 5,000 USD.</p>', '<p>US$ 5k</p>', '<p>Roughly 10 dollars</p>'].every((x) => fails(checkBreakLeeway(html.replace('</main>', `${x}</main>`), program, changelog, [], contest), /no USD value/)) && allOk(checkBreakLeeway(html, program, changelog, [], contest)));
  check('the page carries the beta line (beta testing, small bugs count, testnets only; the Low points come from the points slot)', /Leeway is in beta testing\. Small bugs count too: a Low finding still scores <span data-points="low">\d+<\/span> points\. Test on testnets only\./.test(html));
  check('a prize on the page without a signed program fails (as a number in the slot, and as an amount)', fails(checkBreakLeeway(setPrize(html, 'first', '500,000 $LEEWAY'), program, changelog, [], contest), /first prize has no numbers/) && fails(checkBreakLeeway(html.replace('</main>', '<p>First prize 500,000 $LEEWAY</p></main>'), program, changelog, [], contest), /outside the reward slots/));
  check('with a signed program the page must show exactly its window and its three prizes', allOk(checkBreakLeeway(launchedPage, program, changelog, signedRound, contest), bad(checkBreakLeeway(launchedPage, program, changelog, signedRound, contest)))
    && fails(checkBreakLeeway(setPrize(launchedPage, 'second', '300,000 $LEEWAY'), program, changelog, signedRound, contest), /second prize shows exactly/) && fails(checkBreakLeeway(setPrize(launchedPage, 'third', '100K $LEEWAY'), program, changelog, signedRound, contest), /third prize shows exactly/)
    && fails(checkBreakLeeway(html, program, changelog, signedRound, contest), /prize shows exactly/) && fails(checkBreakLeeway(html.replace('data-prize="third"', 'data-x="third"'), program, changelog, [], contest), /prize slot "third" present/));
  check('points on the page equal program.json (100 / 40 / 15 / 5, bonus 20); another number fails', allOk(checkBreakLeeway(html, program, changelog, [], contest)) && fails(checkBreakLeeway(html.replace('data-points="critical">100<', 'data-points="critical">250<'), program, changelog, [], contest), /points slot "critical"/)
    && fails(checkBreakLeeway(html, program, changelog, [], { ...contest, points: { ...contest.points, low: 10 } }), /points slot "low"/) && fails(checkBreakLeeway(html.replace('data-points="bonus">20<', 'data-points="bonus">50<'), program, changelog, [], contest), /points slot "bonus"/));
  check('the static status label is always the pre-launch one ("Open", "Winners" come only from the published signed files, through the page script)', html.includes(`data-round-status>${STATUS_SOON}<`) && fails(checkBreakLeeway(html.replace(`data-round-status>${STATUS_SOON}`, 'data-round-status>Open'), program, changelog, [], contest), /static status/)
    && fails(checkBreakLeeway(html.replace(`data-round-status>${STATUS_SOON}`, 'data-round-status>Winners'), program, changelog, signedRound, contest), /static status/) && fails(checkBreakLeeway(html.replace(' data-round-status', ''), program, changelog, [], contest), /status slot/));
  check('the page has the take-part rules and a leaderboard section with no standings in the HTML', ['id="take-part"', 'id="leaderboard"', 'data-board-rows></tbody>', 'private vulnerability reporting form', 'at least 30 days old', 'One account per person', 'Sockpuppets', 'only if you finish in the top 3', '72 hours', '90 days'].every((s) => html.includes(s)));
  const js = fs.readFileSync(path.join(root, 'site', 'js', 'break-leeway.js'), 'utf8');
  check('the page script writes text only (no innerHTML, insertAdjacentHTML, document.write or eval), reads only break-leeway/round-1.json and break-leeway/round-1-reports.json, and has the five status labels', !/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(js) && [...js.matchAll(/fetch\('([^']+)'/g)].map((m) => m[1]).join() === 'break-leeway/round-1.json,break-leeway/round-1-reports.json'
    && [STATUS_SOON, '`Upcoming · ${span}`', '`Open · ${span}`', "'Closed · triage'", "'Winners'"].every((s) => js.includes(s)) && !/<script(?![^>]*\ssrc=)[^>]*>[^<]/.test(html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '')));
  check('the committed repo: every round file is signed by the pinned key, a published site file exists only with a signed program, and the file-level checks pass', readRoundFiles(root).problems.length === 0 && (readRoundFiles(root).programs.size > 0 || !fs.existsSync(path.join(root, 'site', 'break-leeway', 'round-1.json'))) && allOk(checkRoundFiles(root)));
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
  check('S-B3: ordinary wording still passes (pays $LEEWAY, paid in $LEEWAY or USDC, once it ships, Leeway ©2026)', allOk(checkBreakLeeway(html, program, changelog)) && /once it ships/.test(html) && /prizes in \$LEEWAY/.test(html));
}

/* ---------- red team V: page-lint bypasses (each must fail with nothing signed) ---------- */
{
  const contest = JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounty', 'program.json'), 'utf8'));
  const HERO = '<p class="lb-hero__lead reveal">';
  const ROUND = '<span data-launch-note>';
  const base = checkBreakLeeway(html, program, changelog, [], contest, { ownerPublicKey: null });
  check('V: the committed page passes with the pinned-key and CSP checks on', allOk(base), bad(base));
  const cases = {
    'data-prize="bonus" outside the round': [HERO, `${HERO}<span data-prize="bonus">5,000,000 $LEEWAY</span> `],
    'a data-prize-x attribute prefix': [HERO, `${HERO}<b data-prizepool>5,250,000 $LEEWAY prize pool</b> `],
    'a second data-prize="first" in the round': [ROUND, `<b data-prize="first">9,999,999 $LEEWAY</b>${ROUND}`],
    'live wording outside the round': [HERO, `${HERO}Round 1 is live now, prizes guaranteed. `],
    '"Open for reports" in the round': [ROUND, `Open for reports. ${ROUND}`],
    '"Winners announced" in the round': [ROUND, `Winners announced. ${ROUND}`],
    'meta description with amount, date and live': ['content="Break Leeway Round 1: a ranked bug bounty contest for the Leeway MCP server', 'content="Round 1 live now: 5,250,000 $LEEWAY, 2027-01-15. Break Leeway Round 1: a ranked bug bounty contest for the Leeway MCP server'],
    'USD 5,000': [HERO, `${HERO}Worth over USD 5,000. `],
    '5 million dollars': [HERO, `${HERO}Worth 5 million dollars. `],
    'a euro sign': [HERO, `${HERO}Worth €5,000. `],
    '$LEEWAY before the number': [HERO, `${HERO}Prize pool: $LEEWAY 5,250,000. `],
    '5.25M tokens': [HERO, `${HERO}5.25M tokens to win. `],
    '5M+ $LEEWAY': [HERO, `${HERO}5M+ $LEEWAY to win. `],
    'January 2027 / Q1 2027': [ROUND, `Starts January 2027 (Q1 2027). ${ROUND}`],
    'a weekday': [ROUND, `Starts on a Monday. ${ROUND}`],
    '"already sent" to the winners': [ROUND, `Prizes already sent to the winners. ${ROUND}`],
    '"paid out"': [ROUND, `Prizes were paid out. ${ROUND}`],
    'img alt with amount, date and live': [HERO, `${HERO}<img alt="5,250,000 $LEEWAY live now 2027-01-15" src="x.png"> `],
    'title / aria-label attribute amounts': [HERO, `${HERO}<span title="Win 2,600,000 $LEEWAY" aria-label="1st prize 2,600,000">x</span> `],
    'a draft prize value as a bare number (M6: only in signed slots)': [HERO, `${HERO}First prize: 1,750,000. `],
    'a prize value without commas': [HERO, `${HERO}Up to 1050000 for third. `],
  };
  for (const [name, [from, to]] of Object.entries(cases)) {
    if (!html.includes(from)) { check(`V regression anchor present for ${name}`, false); continue; }
    check(`V regression: ${name} fails`, !allOk(checkBreakLeeway(html.replace(from, to), program, changelog, [], contest, { ownerPublicKey: null })));
  }
  const dated = [{ id: 'round-1', meta: { round: { start: '2027-02-01T00:00:00Z', end: '2027-02-15T00:00:00Z' } }, prizes: { first: '2600000', second: '1600000', third: '1050000' }, points: contest.points, qualityBonusPct: contest.qualityBonusPct, winners: false, paid: false }];
  const datedPage = ['first', 'second', 'third'].reduce((h, k, i) => h.replace(new RegExp(`(data-prize="${k}">)[^<]*`), `$1${['2,600,000', '1,600,000', '1,050,000'][i]} $LEEWAY`), html.replace(/(data-round-window>)[^<]*/, '$12027-02-01 to 2027-02-15'));
  check('V-M2: with a dated signed program the page passes, but live wording, "winners" and "paid out" still fail without a signed winners manifest (and a confirmed transfer for "paid")', allOk(checkBreakLeeway(datedPage, program, changelog, dated, contest))
    && !allOk(checkBreakLeeway(datedPage.replace(ROUND, `Round 1 is live. ${ROUND}`), program, changelog, dated, contest)) && !allOk(checkBreakLeeway(datedPage.replace(ROUND, `The winners: ${ROUND}`), program, changelog, dated, contest))
    && allOk(checkBreakLeeway(datedPage.replace(ROUND, `The winners: ${ROUND}`), program, changelog, [{ ...dated[0], winners: true }], contest))
    && !allOk(checkBreakLeeway(datedPage.replace(ROUND, `Prizes were paid out. ${ROUND}`), program, changelog, [{ ...dated[0], winners: true }], contest))
    && allOk(checkBreakLeeway(datedPage.replace(ROUND, `Prizes were paid out. ${ROUND}`), program, changelog, [{ ...dated[0], winners: true, paid: true }], contest)), bad(checkBreakLeeway(datedPage, program, changelog, dated, contest)));
  check('V-L4: with a signed program, the points on the page are checked against it, not the draft', fails(checkBreakLeeway(datedPage, program, changelog, [{ ...dated[0], points: { ...contest.points, low: 7 } }], contest), /points slot "low".*signed program/));
  check('V-M7: the pinned owner key in the page must equal config.json, and the CSP must allow scripts from self only', fails(checkBreakLeeway(html, program, changelog, [], contest, { ownerPublicKey: 'MCowBQYDK2VwAyEA' + 'A'.repeat(43) + '=' }), /pins the owner key/)
    && fails(checkBreakLeeway(html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''), program, changelog, [], contest, { ownerPublicKey: null }), /Content-Security-Policy/)
    && html.includes(`content="script-src 'self'`));
  check('V-M1: the OG and twitter descriptions describe the contest, not a per-report payout', !/get paid for the work/i.test((html.match(/<meta (?:property|name)="(?:og|twitter):description" content="[^"]*"/g) || []).join(' ')) && (html.match(/(?:og|twitter):description" content="Break Leeway Round 1: a ranked bug bounty contest/g) || []).length === 2);
}

/* ---------- the page script requests round-1.json only when there can be one (no 404 on every visit before launch) ---------- */
{
  // Runs site/js/break-leeway.js against a minimal DOM stub and counts fetch calls. round.mjs publish needs the pinned
  // owner key, so with the page's meta key empty nothing can be published and the script must not ask for the file.
  const pageKey = (html.match(/<meta name="leeway-owner-key" content="([^"]*)"/) ?? [null, null])[1];
  const el = () => ({ classList: { toggle() {}, contains: () => false, add() {}, remove() {} }, style: { setProperty() {} }, dataset: {}, addEventListener() {}, setAttribute() {}, appendChild() {}, querySelector: () => null, hidden: true, textContent: '' });
  const saved = Object.fromEntries(['document', 'window', 'addEventListener', 'scrollY', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const runPage = async (key, n) => {
    const calls = [];
    const doc = { querySelector: (s) => (s === 'meta[name="leeway-owner-key"]' ? { getAttribute: () => key } : el()), querySelectorAll: () => [], addEventListener() {}, getElementById: () => null, createElement: () => el(), createTextNode: () => ({}) };
    const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    set('document', doc); set('window', {}); set('addEventListener', () => {}); set('scrollY', 0);
    set('fetch', (url) => { calls.push(url); return Promise.resolve({ ok: false, json: async () => null }); });
    try {
      // a .mjs copy: Node 18 does not detect ES module syntax in a .js file outside a "type": "module" package
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-blpage-'));
      const copy = path.join(tmp, 'break-leeway.mjs');
      fs.copyFileSync(fileURLToPath(new URL('../../site/js/break-leeway.js', import.meta.url)), copy);
      try { await import(`${pathToFileURL(copy).href}?run=${n}`); } finally { setTimeout(() => fs.rmSync(tmp, { recursive: true, force: true }), 50); }
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
    }
    return calls;
  };
  let none = null, one = null, err = '';
  try { none = await runPage(pageKey ?? '', 1); one = await runPage('MCowBQYDK2VwAyEAtestkeytestkeytestkeytestkeytestkeytest=', 2); } catch (e) { err = String(e?.stack ?? e); }
  check('the committed page pins no owner key yet, and its script then makes no request for break-leeway/round-1.json', pageKey === '' && Array.isArray(none) && none.length === 0, err || JSON.stringify({ pageKey, none }));
  check('with an owner key pinned, the script fetches break-leeway/round-1.json once, then the reports list once (missing files are handled without an error)', Array.isArray(one) && one.length === 2 && one[0] === 'break-leeway/round-1.json' && one[1] === 'break-leeway/round-1-reports.json', err || JSON.stringify(one));
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall break-leeway claim checks passed');
process.exit(failed ? 1 : 0);
