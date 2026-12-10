// Quests test: points per source, curve, sybil rules, GitHub link proof, survey flow, announcements, season close
// (ranking, ties, exclusions, manifest, site export shape), payout file and pay.mjs acceptance/refusals.
// Fully offline: fake Telegram API, fake GitHub API, synthetic chain from community/rewards/fixture.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { privateKeyToAccount } from 'viem/accounts';
import { createBot, RATE_LIMIT } from '../../contest/bot.mjs';
import { loadConfig as loadContestConfig, makeTelegram } from '../../contest/lib.mjs';
import { ZERO, loadConfig as loadRewardsConfig, normalizeConfig, checksum, lc, manifestOf, canonical, stableJson } from '../../rewards/lib.mjs';
import { createIndexer } from '../../rewards/indexer.mjs';
import { fixtureRpc } from '../../rewards/fixture.mjs';
import { runPay, payoutStartBlock, readJournal } from '../../rewards/pay.mjs';
import {
  QHERE, DEFAULT_SURVEY, cleanText, loadQuestsConfig, loadSurvey, makeGithub, normalizeQuestsConfig, openStore, rankEntries,
  scoreEntry, checkGithubProof, POINT_SOURCES,
} from '../lib.mjs';
import { linkMessage, SIGNATURE_NOTICE } from '../bot-module.mjs';
import { runSeason, verifyLeaderboard, buildStandings, collectParticipants } from '../season.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-quests-'));
const E18 = 10n ** 18n; const tok = (n) => BigInt(n) * E18;
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');

/* ---------- config ---------- */
const real = loadQuestsConfig();
check('config.json loads: token, chain 4663, PLACEHOLDER season, prizes by rank, no hold source, integer GitHub floor',
  real.chainId === 4663 && real.token === checksum('0x5be29ba60b02e87e50c50b7a75b28cba204ab986') && real.seasons.every((s) => /PLACEHOLDER/.test(JSON.parse(fs.readFileSync(path.join(QHERE, 'config.json'), 'utf8')).seasons.find((x) => x.id === s.id)._status))
  && real.seasons[0].prizes.map((p) => p.rank).join() === '1,2,3' && !('hold' in real.seasons[0].points) && !('minHoldTokens' in real.seasons[0]) && Number.isInteger(real.seasons[0].minGithubPoints) && real.wallet.proof === 'signature'
  && POINT_SOURCES.join() === 'telegram,survey,github');
const realSurvey = loadSurvey();
check('survey.json loads: id matches season surveyId, scale expanded to buttons, text length-limited', realSurvey.id === real.seasons[0].surveyId && realSurvey.questions.find((q) => q.scale)?.options.length === 11 && realSurvey.questions.find((q) => q.type === 'text').maxLength <= 1000);
{
  let bad = 0;
  for (const mut of [(c) => { c.seasons[0].prizes = [{ rank: 2, tokens: '1' }]; }, (c) => { c.seasons[0].points.telegram = 1.5; }, (c) => { c.seasons[0].end = c.seasons[0].start; }, (c) => { c.wallet.proof = 'trust-me'; }, (c) => { c.announce.messagesPerSecond = 100; }]) {
    const c = JSON.parse(fs.readFileSync(path.join(QHERE, 'config.json'), 'utf8')); mut(c);
    try { normalizeQuestsConfig(c); } catch { bad++; }
  }
  check('config validation: prize gaps, fractional points, empty window, unknown proof mode, too-fast announce rate refused', bad === 5);
  // Owner rule: holding is never a points source or a condition to rank. The loader must refuse every way of adding it back.
  const errs = [];
  for (const mut of [
    (c) => { c.seasons[0].points.hold = { curve: 'sqrt', scale: 100, max: 1000 }; },
    (c) => { c.seasons[0].points.hold = { curve: 'tiers', max: 300, tiers: [{ minTokens: '10', points: 10 }] }; },
    (c) => { c.seasons[0].minHoldTokens = '1000'; },
    (c) => { c.seasons[0].minHoldTokens = '0'; },
    (c) => { c.seasons[0].points.balance = 10; },
    (c) => { c.seasons[0].minGithubPoints = -1; },
  ]) {
    const c = JSON.parse(fs.readFileSync(path.join(QHERE, 'config.json'), 'utf8')); mut(c);
    try { normalizeQuestsConfig(c); errs.push(null); } catch (e) { errs.push(e.message); }
  }
  check('config validation: points.hold (sqrt or tiers) and minHoldTokens (even "0") refused with the owner rule',
    errs.slice(0, 4).every((m) => m && /not a points source and not a condition to rank/.test(m) && /no hold-to-earn/.test(m)), errs.join(' | '));
  check('config validation: any other unknown point source and a negative GitHub floor refused', /unknown point source\(s\) balance/.test(errs[4] || '') && /minGithubPoints/.test(errs[5] || ''), errs.join(' | '));
}

/* ---------- points: curve and sources ---------- */
const GENESIS_TIME = 1_800_000_000;
const iso = (block) => new Date((GENESIS_TIME + block) * 1000).toISOString().replace('.000Z', 'Z');
const TEAM = addr(0x7ea); const TREAS = addr(0x7777); const CURVE = addr(0xc0ffee);
const exclFile = path.join(tmp, 'rewards-exclusions.json');
fs.writeFileSync(exclFile, JSON.stringify({ exclude: [{ address: TEAM, reason: 'team' }, { address: CURVE, reason: 'pool' }], treasury: TREAS }));
const rawQ = JSON.parse(fs.readFileSync(path.join(QHERE, 'config.json'), 'utf8'));
const SEASON = { id: 't1', start: iso(1000), end: iso(11000), surveyId: realSurvey.id, prizes: [{ rank: 1, tokens: '1000' }, { rank: 2, tokens: '500' }, { rank: 3, tokens: '250' }], minGithubPoints: 0, points: rawQ.seasons[0].points };
rawQ.seasons = [SEASON]; rawQ.exclusionsFile = exclFile;
const qcfg = normalizeQuestsConfig(rawQ, QHERE);
const season = qcfg.seasons[0];
{
  const s0 = scoreEntry({ telegramMember: true, surveyCompleted: true, github: { starred: true, confirmedIssues: 2, mergedPrs: 1 } }, season);
  check('score: telegram 50 + survey 100 + github (star 25 + 2 issues x 100 + 1 PR x 200), breakdown has only these three sources', s0.points === 50 + 100 + 425 && s0.breakdown.github === 425 && s0.breakdown.telegram === 50 && s0.breakdown.survey === 100 && Object.keys(s0.breakdown).sort().join() === 'github,survey,telegram');
  const whale = scoreEntry({ twab: tok(400_000_000), balance: tok(400_000_000), telegramMember: false, surveyCompleted: false, github: null }, season);
  check('score: a token balance passed in is ignored (a whale with no actions = 0 points)', whale.points === 0 && !('hold' in whale.breakdown));
  const s1 = scoreEntry({ telegramMember: false, surveyCompleted: false, github: { starred: false, confirmedIssues: 99, mergedPrs: 99 } }, season);
  check('score: confirmed issues and merged PRs capped (max 5 each)', s1.points === 5 * 100 + 5 * 200);
  check('score: nothing done = 0 points (no source gives free points)', scoreEntry({ telegramMember: false, surveyCompleted: false, github: null }, season).points === 0);
}
check('cleanText: strips control/bidi chars, trims, enforces length in characters', cleanText('  a\u0000b‮c  ', 10).value === 'abc' && cleanText('x'.repeat(11), 10).error === 'too-long' && cleanText('\u0001 ', 10).error === 'empty' && cleanText('é'.repeat(10), 10).value);

/* ---------- ranking ---------- */
{
  const e = (wallet, points, qualifiedAt) => ({ wallet, points, qualifiedAt, breakdown: {} });
  const r = rankEntries([e(addr(3), 10, '2027-01-02T00:00:00.000Z'), e(addr(2), 10, '2027-01-01T00:00:00.000Z'), e(addr(9), 50, '2027-01-05T00:00:00.000Z'), e(addr(1), 10, '2027-01-02T00:00:00.000Z')]);
  check('ranking: points desc; tie → earliest qualifying action; same time → lower address', r.map((x) => x.wallet).join() === [addr(9), addr(2), addr(1), addr(3)].join() && r.map((x) => x.rank).join() === '1,2,3,4');
  const r2 = rankEntries([...r].reverse().map(({ rank, ...x }) => x));
  check('ranking: input order does not matter', canonical(r2) === canonical(r));
}

/* ---------- fake Telegram ---------- */
const TOKEN = '123456:SECRET-TOKEN-never-logged';
const OWNER = 1000;
const sent = []; const answers = []; const membership = new Map(); const blockedUsers = new Set(); const throttleOnce = new Set();
const tgFetch = async (url, init) => {
  const method = url.split('/').pop(); const body = JSON.parse(init.body);
  const ok = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
  const err = (status, description) => ({ ok: false, status, json: async () => ({ ok: false, description }) });
  if (method === 'sendMessage') {
    if (blockedUsers.has(body.chat_id)) return err(403, 'Forbidden: bot was blocked by the user');
    if (throttleOnce.has(body.chat_id)) { throttleOnce.delete(body.chat_id); return err(429, 'Too Many Requests: retry after 1'); }
    sent.push(body); return ok({ message_id: sent.length });
  }
  if (method === 'answerCallbackQuery') { answers.push(body); return ok(true); }
  if (method === 'getChatMember') {
    const s = membership.get(body.user_id) ?? 'left';
    if (s === 'error') return err(400, 'Bad Request: chat not found');
    return ok({ status: s, user: { id: body.user_id } });
  }
  if (method === 'getMe') return ok({ username: 'leeway_bot' });
  if (method === 'getUpdates') return ok([]);
  return err(404, 'not found');
};

/* ---------- fake GitHub ---------- */
const REPO = '/repos/Leeway-mcp/Leeway-mcp';
const gh = { aliceBio: 'hello', bobGist: 'nothing here', remaining: 59, calls: [] };
const ghRes = (status, data, extra = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: (k) => ({ 'x-ratelimit-remaining': String(gh.remaining), 'x-ratelimit-reset': '1900000000', ...extra })[k.toLowerCase()] ?? null },
  json: async () => data, text: async () => (typeof data === 'string' ? data : JSON.stringify(data)),
});
const ghUser = (id, login, created, bio = '', type = 'User') => ({ id, login, type, created_at: created, bio });
const ghFetch = async (url, init) => {
  gh.calls.push({ url, headers: init.headers });
  const u = new URL(url); const p = u.pathname;
  if (u.host === 'gist.githubusercontent.com') return ghRes(200, gh.bobGist);
  const users = {
    '/users/alice': ghUser(501, 'alice', '2020-01-01T00:00:00Z', gh.aliceBio),
    '/users/alice2': ghUser(501, 'alice2', '2020-01-01T00:00:00Z', gh.alice2Bio || ''), // renamed account: same numeric id
    '/users/bob': ghUser(502, 'bob', '2019-05-01T00:00:00Z', ''),
    '/users/newbie': ghUser(503, 'newbie', iso(0), gh.newbieBio || ''),
    '/users/myorg': ghUser(504, 'myorg', '2018-01-01T00:00:00Z', '', 'Organization'),
  };
  if (users[p]) return ghRes(200, users[p]);
  if (p === '/users/bob/gists') return ghRes(200, [{ owner: { id: 502 }, description: 'notes', files: { 'proof.txt': { size: 40, raw_url: 'https://gist.githubusercontent.com/bob/abc/raw/proof.txt' } } }]);
  if (/^\/users\/[^/]+\/gists$/.test(p)) return ghRes(200, []);
  if (p === `${REPO}/stargazers`) {
    if (u.searchParams.get('page') === '2') return ghRes(200, [{ starred_at: iso(2000), user: { id: 501 } }]);
    return ghRes(200, [{ starred_at: iso(1500), user: { id: 999 } }, { starred_at: iso(20_000), user: { id: 502 } }], { link: `<https://api.github.com${REPO}/stargazers?per_page=100&page=2>; rel="next"` });
  }
  if (p === `${REPO}/issues`) {
    const label = u.searchParams.get('labels');
    const L = (...n) => n.map((name) => ({ name }));
    if (label === 'confirmed') return ghRes(200, [
      { number: 1, user: { id: 502 }, created_at: iso(3000), labels: L('confirmed', 'bug-accepted') },
      { number: 2, user: { id: 502 }, created_at: iso(500), labels: L('confirmed') }, // opened before the season
      { number: 3, user: { id: 502 }, created_at: iso(3000), labels: L('confirmed'), pull_request: {} }, // a PR, not an issue
      { number: 5, user: { id: 777 }, created_at: iso(3000), labels: L('confirmed') }, // not a participant
    ]);
    if (label === 'bug-accepted') return ghRes(200, [{ number: 1, user: { id: 502 }, created_at: iso(3000), labels: L('confirmed', 'bug-accepted') }, { number: 4, user: { id: 502 }, created_at: iso(4000), labels: L('bug-accepted') }]);
    return ghRes(200, []);
  }
  if (p === `${REPO}/pulls`) return ghRes(200, [
    { number: 10, user: { id: 502 }, merged_at: iso(5000), updated_at: iso(5000) },
    { number: 11, user: { id: 502 }, merged_at: null, updated_at: iso(5000) },
    { number: 12, user: { id: 501 }, merged_at: iso(12_000), updated_at: iso(12_000) }, // merged after the end
  ]);
  return ghRes(404, { message: 'Not Found' });
};

/* ---------- bot with the quests module ---------- */
const contestCfg = loadContestConfig(path.join(QHERE, '..', 'contest', 'config.json'), { CONTEST_OWNER_CHAT_ID: String(OWNER) });
const qData = path.join(tmp, 'qdata'); const qSite = path.join(tmp, 'site', 'leaderboard'); const outDir = path.join(tmp, 'out');
let clock = (GENESIS_TIME + 1500) * 1000;
const sleeps = []; const logs = [];
const survey = loadSurvey(DEFAULT_SURVEY);
const bot = createBot({
  cfg: contestCfg, dataDir: path.join(tmp, 'contest'), siteDir: path.join(tmp, 'contest-site'), token: TOKEN, fetchImpl: tgFetch, now: () => clock, log: (s) => logs.push(s),
  quests: { qcfg, survey, dataDir: qData, siteDir: qSite, githubFetch: ghFetch, githubToken: 'ghtok-secret', sleep: async (ms) => { sleeps.push(ms); } },
});
let uid = 0;
const step = () => { clock += 13_000; }; // 13 s apart: never trips the 5-per-minute limit
const say = async (from, text) => { step(); return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, date: Math.floor(clock / 1000), chat: { id: from, type: 'private' }, from: { id: from, username: `u${from}` }, text } }); };
const tap = async (from, data) => { step(); const n = answers.length; const out = await bot.handleUpdate({ update_id: ++uid, callback_query: { id: `cb${uid}`, from: { id: from }, message: { message_id: 1, chat: { id: from, type: 'private' } }, data } }); return { out, toast: answers.slice(n).at(-1)?.text }; };
const store = openStore(qData);
const P = () => store.participants().users;
const key = (n) => '0x' + n.toString(16).padStart(64, '0');
const acct = Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [i, privateKeyToAccount(key(0x1000 + i))]));
const W = Object.fromEntries(Object.entries(acct).map(([i, a]) => [i, a.address]));
let lastSig = null;
async function link(from, i, { via = acct[i] } = {}) {
  await say(from, `/link ${W[i]}`);
  const code = P()[String(from)].walletPending.code;
  const sig = await via.signMessage({ message: linkMessage('t1', W[i], code, from) });
  lastSig = sig;
  return say(from, `/link ${W[i]} ${sig}`);
}

let r = await say(101, '/quests');
check('/quests: rules with every source, prizes, no hold source, anti-sybil and safety notes', !/hold/i.test(r) && /Telegram: 50/.test(r) && /Survey: 100/.test(r) && /star 25/.test(r) && /#1 1000 \$LEEWAY/.test(r) && /Token balances do not count/.test(r) && /never DMs you first/.test(r));
r = await say(101, '/link');
check('/link without an argument explains usage', /\/link 0xYourWalletAddress/.test(r));
r = await say(101, '/link 0x123');
check('/link: invalid address rejected', /not a valid EVM address/.test(r));
r = await say(101, '/link 0x000000000000000000000000000000000000dead');
const r2 = await say(101, `/link ${TEAM}`); const r3 = await say(101, `/link ${TREAS}`); const r4 = await say(101, `/link ${qcfg.token}`);
check('/link: dEaD, team and treasury (from community/rewards exclusions) and the token refused', /cannot take part/.test(r) && /cannot take part/.test(r2) && /cannot take part/.test(r3) && /token contract/.test(r4));
r = await say(101, `/link ${W[1]}`);
const code101 = P()['101'].walletPending.code;
check('/link: asks to sign "Leeway Season t1: I own 0x… · code XXXXXX · telegram <id>" with the safety notice',
  /^[A-HJ-NP-Z2-9]{6}$/.test(code101) && r.includes(`Leeway Season t1: I own ${W[1]} · code ${code101} · telegram 101`) && r.includes('This is a message signature, not a transaction') && r.includes('cannot move funds') && r.includes('We never ask for a seed phrase or private key') && /Regular wallets only/.test(r) && !P()['101'].wallet);
check('signature notice wording is published in quests/README.md', fs.readFileSync(path.join(QHERE, 'README.md'), 'utf8').includes(SIGNATURE_NOTICE));
r = await say(101, `/link ${W[1]} ${await acct[2].signMessage({ message: linkMessage('t1', W[1], code101, 101) })}`);
check('/link: valid signature but by another wallet refused', /does not match/.test(r) && !P()['101'].wallet);
r = await say(101, `/link ${W[1]} ${await acct[1].signMessage({ message: linkMessage('t1', W[1], code101, 999) })}`);
check('/link: signature for another Telegram id refused (cannot link on behalf of someone else)', /does not match/.test(r) && !P()['101'].wallet);
r = await say(101, `/link ${W[1]} ${await acct[1].signMessage({ message: linkMessage('t1', W[1], 'AAAAAA', 101) })}`);
check('/link: signature over a different code refused', /does not match/.test(r) && !P()['101'].wallet);
r = await say(101, `/link ${W[1]} ${await acct[1].signMessage({ message: linkMessage('s0', W[1], code101, 101) })}`);
check('/link: signature for another season refused', /does not match/.test(r) && !P()['101'].wallet);
r = await say(101, `/link ${W[1]} 0xnotasig`);
check('/link: malformed signature refused', /does not look right/.test(r));
r = await link(101, 1);
check('/link: valid signature links the wallet, the code is consumed', /Wallet linked/.test(r) && P()['101'].wallet.address === W[1] && P()['101'].wallet.proof === 'signature' && !P()['101'].walletPending);
{
  // replay: keep the signature that linked W1, switch to W2, then try to switch back with the old signature
  const oldSig = lastSig;
  await link(101, 2);
  r = await say(101, `/link ${W[1]} ${oldSig}`);
  const replay1 = /Send <code>\/link/.test(r) && P()['101'].wallet.address === W[2];
  await say(101, `/link ${W[1]}`); // a new code is issued
  r = await say(101, `/link ${W[1]} ${oldSig}`);
  check('/link: replayed signature (code already used) refused, with and without a new pending code', replay1 && /does not match/.test(r) && P()['101'].wallet.address === W[2]);
  await link(101, 1);
  check('/link: switching back with a fresh signature works; first link time kept', P()['101'].wallet.address === W[1] && P()['101'].wallet.firstLinkedAt < P()['101'].wallet.linkedAt);
}
r = await say(102, `/link ${W[1]}`);
check('sybil: a wallet can be linked by only one Telegram user', /already linked by another participant/.test(r));
// link order matters for the tie test later: 106 before 102
await link(106, 6); await link(103, 3); await link(104, 4); await link(105, 5); await link(102, 2);
const firstLinked = P()['102'].wallet.firstLinkedAt;
r = await say(102, `/link ${W[2]}`);
check('re-linking the same wallet is a no-op', /already linked/.test(r) && P()['102'].wallet.firstLinkedAt === firstLinked);

/* GitHub proof */
r = await say(101, '/github alice');
const ghCode = P()['101'].githubPending?.code;
check('/github: first call issues a one-time code (bio or public gist), hidden by default', /^leeway-[0-9a-f]{10}$/.test(ghCode) && r.includes(ghCode) && /bio/.test(r) && /gist/.test(r) && /hidden by default/.test(r));
r = await say(101, '/github alice');
check('/github: wrong/missing code in the bio → refused, not linked', /could not find your code/.test(r) && !P()['101'].github);
gh.aliceBio = `building things ${ghCode}`;
r = await say(101, '/github alice public');
check('/github: code in the bio → linked with numeric id, public opt-in recorded', /linked \(shown/.test(r) && P()['101'].github.id === 501 && P()['101'].github.public === true && !P()['101'].githubPending);
r = await say(102, '/github alice');
check('sybil: a GitHub account already linked by someone else refused (by login)', /already linked by another participant/.test(r));
await say(105, '/github alice2'); gh.alice2Bio = P()['105'].githubPending.code;
r = await say(105, '/github alice2');
check('sybil: the same GitHub account under a new name refused (by numeric id)', /already linked by another participant/.test(r) && !P()['105'].github);
await say(106, '/github bob');
await say(104, '/github bob');
gh.bobGist = `proof ${P()['104'].githubPending.code}`;
r = await say(106, '/github bob');
check("/github: someone else's username (their gist holds another user's code) refused", /could not find your code/.test(r) && !P()['106'].github);
r = await say(104, '/github bob');
check('/github: code in a public gist file → linked, hidden by default', /linked \(hidden/.test(r) && P()['104'].github.id === 502 && P()['104'].github.public === false);
await say(102, '/github ghost');
r = await say(102, '/github ghost');
const rNew = await say(102, '/github newbie'); const rOrg = await say(102, '/github myorg'); const rBad = await say(102, '/github -bad-');
check('/github: unknown account, account younger than minAccountAgeDays, organization and invalid names refused', /could not find that GitHub account/.test(r) && /at least 30 days old/.test(rNew) && /organization/.test(rOrg) && /not a valid GitHub username/.test(rBad));
r = await say(101, '/github hide'); const rPub = await say(101, '/github public');
check('/github hide / public toggles leaderboard visibility', /hidden/.test(r) && /will be shown/.test(rPub) && P()['101'].github.public === true);
const apiCalls = gh.calls.filter((c) => c.url.startsWith('https://api.github.com/')); const rawCalls = gh.calls.filter((c) => !c.url.startsWith('https://api.github.com/'));
check('GitHub: read-only GETs; optional token sent only to api.github.com, never to gist raw hosts', apiCalls.length > 0 && rawCalls.length > 0 && apiCalls.every((c) => c.headers.authorization === 'Bearer ghtok-secret') && rawCalls.every((c) => !c.headers.authorization));
{
  let n = 0; const limited = makeGithub({ fetchImpl: async () => { n++; return { ok: false, status: 403, headers: { get: (k) => ({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(GENESIS_TIME + 3600) })[k] ?? null }, json: async () => ({}) }; }, token: null, now: () => GENESIS_TIME * 1000 });
  let e1 = ''; let e2 = '';
  try { await limited.user('alice'); } catch (e) { e1 = e.message; }
  try { await limited.user('alice'); } catch (e) { e2 = e.message; }
  check('GitHub: rate limit exhausted → clear error mentioning GITHUB_TOKEN, and no further requests until reset', /rate limit/.test(e1) && /GITHUB_TOKEN/.test(e1) && /rate limit/.test(e2) && n === 1);
  const proof = await checkGithubProof(makeGithub({ fetchImpl: ghFetch, token: null }), 'bob', 'leeway-ffffffffff', { minAccountAgeDays: 0, nowMs: clock });
  check('GitHub proof: code absent from bio and gists → ok:false', proof.ok === false && proof.reason === 'no-code');
}

/* survey */
r = await say(101, '/survey');
const kb = sent.at(-1).reply_markup?.inline_keyboard;
check('/survey: intro + question 1 with inline buttons', /Question 1\/5/.test(r) && /private/.test(r) && kb?.length === 4 && kb[0][0].callback_data === `sv:${survey.id}:0:0`);
let t = await tap(101, `sv:${survey.id}:0:9`);
check('survey: out-of-range option refused', t.toast === 'Invalid answer.');
t = await tap(101, `sv:${survey.id}:0:s`);
check('survey: skipping a required question refused', t.toast === 'This question is required.');
r = await say(101, 'some text instead of a button');
check('survey: free text during a button question → asked to tap a button', /tap one of the buttons/.test(r));
t = await tap(101, `sv:${survey.id}:0:1`);
check('survey: valid answer saved, next question sent', t.toast === 'Saved' && /Question 2\/5/.test(t.out));
t = await tap(101, `sv:${survey.id}:0:2`);
check('survey: a stale button (already answered) is refused', /already answered/.test(t.toast));
t = await tap(101, `sv:other-survey:1:0`);
check('survey: buttons of another survey id refused', /closed/.test(t.toast));
await tap(101, `sv:${survey.id}:1:0`); await tap(101, `sv:${survey.id}:2:4`);
t = await tap(101, `sv:${survey.id}:3:10`);
check('survey: scale question accepts 0..10', /Question 5\/5/.test(t.out) && store.answers().surveys[survey.id]['101'].answers.nps === '10');
const nSent = sent.length;
r = await say(101, 'x'.repeat(301));
check('survey: free text over the limit refused, not saved, not echoed', /Too long/.test(r) && !store.answers().surveys[survey.id]['101'].completedAt && sent.slice(nSent).every((m) => !m.text.includes('xxxxxxxxxx')));
r = await say(101, '<script>alert(1)</script> & <b>more</b> tests');
const a101 = store.answers().surveys[survey.id]['101'];
check('survey: free text stored as given, completion reply never echoes it', /Survey complete \(\+100 points/.test(r) && a101.completedAt && a101.answers.wish === '<script>alert(1)</script> & <b>more</b> tests' && !r.includes('script'));
r = await say(101, '/survey');
t = await tap(101, `sv:${survey.id}:4:s`);
check('survey: once only (per survey id)', /already completed/.test(r) && /already completed/.test(t.toast));
await say(104, '/survey');
for (const [i, j] of [[0, 0], [1, 1], [2, 2], [3, 7]]) await tap(104, `sv:${survey.id}:${i}:${j}`);
t = await tap(104, `sv:${survey.id}:4:s`);
check('survey: optional text question can be skipped to complete', /Survey complete/.test(t.out) && store.answers().surveys[survey.id]['104'].answers.wish === null);
t = await tap(103, `sv:${survey.id}:0:0`);
check('survey: buttons without /survey first are refused', /Send \/survey/.test(t.toast));

/* points, owner, opt-out, escaping */
r = await say(101, '/points');
check('/points: wallet, survey done, GitHub linked, telegram rule, no snapshot yet', r.includes(`${W[1].slice(0, 6)}…${W[1].slice(-4)}`) && /Survey: done \(\+100\)/.test(r) && /alice/.test(r) && /\+50 if you are still in @leewaymcp/.test(r) && /published on leeway\.icu/.test(r));
r = await say(102, '/season'); const rA = await say(102, '/announce_survey');
check('owner-only /season and /announce_survey refused for others', /owner only/.test(r) && /owner only/.test(rA));
r = await say(OWNER, '/season');
check('owner /season: users, wallets, GitHub, survey completions', /Wallets linked: <b>6<\/b>/.test(r) && /GitHub linked: <b>2<\/b> \(public 1\)/.test(r) && /completed <b>2<\/b>/.test(r));
r = await say(102, '/stop');
check('/stop opts out of announcements', /will not send you announcements/.test(r) && P()['102'].optOut === true);
for (const u of [108, 109]) await say(u, '/start');
// sanity: a user who sent /stop then /resume is back in; then out again for the announce test
await say(105, '/stop'); await say(105, '/resume');
check('/resume opts back in', P()['105'].optOut === false);

const before = sent.length; sleeps.length = 0;
blockedUsers.add(108); throttleOnce.add(109);
r = await say(OWNER, '/announce_survey');
const res = await bot.quests.lastAnnounce;
const dms = sent.slice(before).filter((m) => m.chat_id !== OWNER);
const to = dms.map((m) => m.chat_id).sort();
check('announce: one DM only to users who started the bot, did not opt out and have not completed the survey', /Sending the survey notice to <b>5<\/b>/.test(r) && to.join() === '103,105,106,109' && res.sent === 4 && res.blocked === 1 && dms.every((m) => /\/stop/.test(m.text) && /only message/.test(m.text)), `${to} ${JSON.stringify(res)}`);
check('announce: opted-out (102), completed (101, 104) and the owner are never messaged', !to.includes(102) && !to.includes(101) && !to.includes(104) && !to.includes(OWNER));
check('announce: blocked user marked (403), 429 retry_after honoured, paced at <= 20 msg/s', P()['108'].blocked === true && sleeps.includes(2000) && sleeps.filter((s) => s === 50).length === 5 && sent.slice(before).some((m) => m.chat_id === OWNER && /sent <b>4<\/b>/.test(m.text)));
const before2 = sent.length;
r = await say(OWNER, '/announce_survey');
check('announce: running it again sends nothing (one message per survey per user)', /Nobody to notify/.test(r) && sent.length === before2 + 1);
await say(108, '/points');
check('a blocked user who writes again is unblocked (but already notified)', P()['108'].blocked === false && P()['108'].announced[survey.id]);
check('HTML: every bot message uses only <b>/<code> tags and never echoes user markup', sent.every((m) => (m.text.match(/<\/?([a-z]+)/g) || []).every((x) => /^<\/?(b|code)$/.test(x)) && !/<script|<b>more/.test(m.text)) && sent.every((m) => m.parse_mode === 'HTML'));
check('secrets never logged (bot token, GitHub token)', logs.every((l) => !/SECRET|ghtok/.test(l)));
{
  const outs = []; const n0 = sent.length;
  for (let i = 0; i < RATE_LIMIT.max + 2; i++) outs.push(await bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, date: Math.floor(clock / 1000), chat: { id: 120, type: 'private' }, from: { id: 120 }, text: '/points' } }));
  check('rate limit applies to quests commands too', outs.slice(RATE_LIMIT.max).every((x) => x === null) && sent.slice(n0).filter((m) => /Too many/.test(m.text)).length === 1);
}

/* ---------- chain fixture + live snapshot ---------- */
const DEAD = '0x000000000000000000000000000000000000dead';
let li = 0;
const tx = (block, from, to, tokens) => ({ block, logIndex: li++, from, to, value: tok(tokens).toString() });
const chainLogs = [
  tx(1, ZERO, CURVE, 10_000_000),
  tx(10, CURVE, lc(W[1]), 10_000), tx(10, CURVE, lc(W[2]), 2500), tx(10, CURVE, lc(W[3]), 4_000_000), tx(10, CURVE, lc(W[4]), 100),
  tx(10, CURVE, lc(W[5]), 5), tx(10, CURVE, lc(W[6]), 2500), tx(10, CURVE, TEAM, 50_000), tx(10, CURVE, DEAD, 1000),
  tx(12_000, lc(W[3]), CURVE, 4_000_000), // after the season: does not matter
];
const fx = (head) => ({ chainId: 4663, head, genesisTime: GENESIS_TIME, blockTime: 1, logs: chainLogs, config: { token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, deployBlock: 1, decimals: 18, confirmations: 0, treasury: TREAS, exclude: [{ address: ZERO, reason: 'zero' }, { address: DEAD, reason: 'burn' }, { address: CURVE, reason: 'pool' }, { address: TEAM, reason: 'team' }] } });
const rewardsCfg = normalizeConfig({ ...loadRewardsConfig(), confirmations: 0, ...fx(1).config });
const ixCalls = [];
const mkIx = (head) => {
  const ix = createIndexer({ rpc: fixtureRpc(fx(head), { token: rewardsCfg.token }), config: rewardsCfg, cacheDir: null });
  return new Proxy(ix, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { ixCalls.push(String(k)); return t[k](...a); } : t[k]) });
};
// a team wallet sneaks into the bot data (the bot refuses it; close must exclude it anyway)
{ const p = store.participants(); p.users['107'] = { userId: 107, startedAt: iso(1600), optOut: true, wallet: { address: checksum(TEAM), linkedAt: iso(1600), firstLinkedAt: iso(1600) } }; store.saveParticipants(p); }
membership.set(101, 'member'); membership.set(102, 'administrator'); membership.set(103, 'member'); membership.set(104, 'member'); membership.set(105, 'member'); membership.set(106, 'creator');
const tgApi = makeTelegram(TOKEN, tgFetch);
const ghClient = makeGithub({ fetchImpl: ghFetch, token: null });
// live without a bot token: membership not checked, so telegram points are 0 in this provisional snapshot
const liveLogs = [];
const live = await runSeason({ cmd: 'live', qcfg, seasonId: 't1', rewardsCfg, store, telegramApi: null, gh: ghClient, outDir, siteDir: qSite, now: () => clock, generatedAt: iso(6000), delayMs: 0, log: (m) => liveLogs.push(m) });
const liveFile = JSON.parse(fs.readFileSync(path.join(qSite, 'latest.json'), 'utf8'));
check('live snapshot: status "live", manifest null, provisional standings exported, no chain access at all', liveFile.status === 'live' && liveFile.manifest === null && liveFile.season === 't1' && liveFile.leaderboard.length === live.standings.entries.length && liveFile.leaderboard[0].wallet === W[4] && liveFile.leaderboard.length === 2 && ixCalls.length === 0 && liveLogs.some((l) => /membership not checked/.test(l)));
r = await say(104, '/points');
check('/points: rank and breakdown from the published standings (no hold term)', /Rank #1<\/b>/.test(r) && /provisional/.test(r) && /survey 100/.test(r) && !/hold/i.test(r), r);
r = await say(105, '/points');
check('/points: not ranked → explained without any holding requirement', /Not on the published standings/.test(r) && /Ranking needs a linked wallet\./.test(r) && !/hold|\$LEEWAY average/i.test(r), r);

/* ---------- season close ---------- */
let err = '';
try { await runSeason({ cmd: 'close', qcfg, seasonId: 't1', ix: mkIx(20_000), rewardsCfg, store, telegramApi: tgApi, gh: ghClient, outDir, siteDir: qSite, now: () => clock, delayMs: 0 }); } catch (e) { err = e.message; }
check('close refused before the season ends', /close refused/.test(err));
clock = (GENESIS_TIME + 11_500) * 1000;
r = await say(110, `/link ${W[1]}`);
const rs = await say(101, '/survey');
check('after the season end: no linking, no survey', /No season is open/.test(r) && /no survey open/.test(rs));
membership.set(103, 'left'); membership.set(105, 'error');
err = '';
try { await runSeason({ cmd: 'close', qcfg, seasonId: 't1', ix: mkIx(20_000), rewardsCfg, store, telegramApi: tgApi, gh: ghClient, outDir, siteDir: qSite, now: () => clock, delayMs: 0 }); } catch (e) { err = e.message; }
check('close: a Telegram API error aborts and writes nothing (no one silently loses points)', /membership check failed/.test(err) && !fs.existsSync(path.join(outDir, 'season-t1')) && !fs.existsSync(store.files.snapshot('t1')) && !err.includes('SECRET'));
membership.set(105, 'member');
const closeArgs = { cmd: 'close', qcfg, seasonId: 't1', rewardsCfg, store, telegramApi: tgApi, gh: ghClient, outDir, siteDir: qSite, now: () => clock, generatedAt: iso(11_600), delayMs: 0 };
const cl = await runSeason({ ...closeArgs, ix: mkIx(20_000) });
const doc = cl.doc;
const ent = (i) => doc.entries.find((e) => e.wallet === W[i]);
check('close: telegram re-checked at close (103 left → 0 points, not ranked although W3 held 4,000,000 tokens all season)', !ent(3) && doc.counts.zeroPoints === 1 && ent(4).breakdown.telegram === 50);
check('close: the only chain reads are chainId, safe head and block lookups (no transfer logs, no balances, no timestamps of transfers)',
  ixCalls.length > 0 && ixCalls.every((k) => ['chainId', 'safeHead', 'blockAtOrAfter', 'blockTime'].includes(k)), [...new Set(ixCalls)].join());
check('close: no balance input and no hold points anywhere in leaderboard.json', !/twab|"hold"|minHold|logsDigest/i.test(fs.readFileSync(path.join(outDir, 'season-t1', 'leaderboard.json'), 'utf8')) && doc.entries.every((e) => Object.keys(e.breakdown).sort().join() === 'github,survey,telegram'));
check('close: GitHub star (paginated, before end), confirmed issues (both labels, deduped, in window, not PRs) and merged PRs (in window)',
  ent(1).breakdown.github === 25 && ent(1).inputs.github.starred && ent(4).inputs.github.confirmedIssues === 2 && ent(4).inputs.github.mergedPrs === 1 && ent(4).breakdown.github === 400 && !ent(4).inputs.github.starred);
check('close: totals per source (W4 550, W1 175, W6/W5/W2 50 each)', ent(4).points === 50 + 100 + 400 && ent(1).points === 50 + 100 + 25 && [6, 5, 2].every((i) => ent(i).points === 50));
check('close: ranking W4, W1, then the 50-point tie W6/W5/W2 by earliest link', doc.entries.map((e) => e.wallet).join() === [W[4], W[1], W[6], W[5], W[2]].join() && doc.entries.map((e) => e.rank).join() === '1,2,3,4,5' && ent(6).qualifiedAt < ent(5).qualifiedAt && ent(5).qualifiedAt < ent(2).qualifiedAt);
check('close: excluded team wallet never ranks, zero-point wallet not listed (counted)', !doc.entries.some((e) => lc(e.wallet) === TEAM) && doc.counts.excluded === 1 && doc.counts.zeroPoints === 1 && doc.counts.belowMinGithub === 0 && doc.counts.linked === 7 && doc.counts.ranked === 5);
{
  // anti-sybil floor (replaces the old minimum hold): telegram + survey alone never rank when minGithubPoints > 0
  const rawF = structuredClone(rawQ); rawF.seasons[0].minGithubPoints = 25;
  const qF = normalizeQuestsConfig(rawF, QHERE);
  const snapF = JSON.parse(fs.readFileSync(store.files.snapshot('t1'), 'utf8'));
  const stF = buildStandings({ qcfg: qF, season: qF.seasons[0], participants: snapF.participants, telegram: snapF.telegram, github: snapF.github });
  check('GitHub floor 25: only W4 (400) and W1 (25) rank; W6/W5/W2 (telegram only) counted as below the floor', stF.entries.map((e) => e.wallet).join() === [W[4], W[1]].join() && stF.counts.belowMinGithub === 3);
  const vF = await verifyLeaderboard(doc, qF);
  check('verify: a leaderboard built with another GitHub floor than the config fails', !vF.ok && vF.checks.some((c) => /GitHub floor match/.test(c.name) && !c.ok));
}
{
  const { manifest, ...rest } = doc;
  check('leaderboard.json: manifest = sha256(canonical JSON without manifest), stable on-disk form', manifest === createHash('sha256').update(canonical(rest)).digest('hex') && fs.readFileSync(path.join(outDir, 'season-t1', 'leaderboard.json'), 'utf8') === stableJson(doc) && doc.prevManifest === '0'.repeat(64));
}
const outText = fs.readFileSync(path.join(outDir, 'season-t1', 'leaderboard.json'), 'utf8');
check('leaderboard.json: no Telegram ids, no survey answers, hidden GitHub name absent, public one present', !/"10[1-9]"|userId|tgId|script|Long-term|"bob"/.test(outText) && /"alice"/.test(outText) && ent(4).inputs.github.login === undefined);
const before3 = fs.readFileSync(path.join(outDir, 'season-t1', 'leaderboard.json'));
const cl2 = await runSeason({ ...closeArgs, ix: mkIx(25_000) });
check('determinism: re-running close (frozen snapshot, later chain head) gives identical bytes and manifest', fs.readFileSync(path.join(outDir, 'season-t1', 'leaderboard.json')).equals(before3) && cl2.doc.manifest === doc.manifest);

/* site export: exact shape */
const latest = JSON.parse(fs.readFileSync(path.join(qSite, 'latest.json'), 'utf8'));
const seasonFile = JSON.parse(fs.readFileSync(path.join(qSite, 'season-t1.json'), 'utf8'));
const index = JSON.parse(fs.readFileSync(path.join(qSite, 'index.json'), 'utf8'));
const keys = (o) => Object.keys(o).sort().join();
check('site latest.json: exact top-level keys', keys(latest) === 'generatedAt,leaderboard,manifest,participants,points,prizes,season,status,window', keys(latest));
check('site latest.json: values (closed, manifest, window, prizes as whole-token strings, points table)',
  latest.status === 'closed' && latest.manifest === doc.manifest && /^[0-9a-f]{64}$/.test(latest.manifest) && latest.season === 't1' && keys(latest.window) === 'end,start' && latest.window.start === SEASON.start && latest.generatedAt === iso(11_600)
  && canonical(latest.prizes) === canonical([{ rank: 1, tokens: '1000' }, { rank: 2, tokens: '500' }, { rank: 3, tokens: '250' }]) && !('hold' in latest.points)
  && latest.points.telegram === 50 && latest.points.survey === 100 && canonical(latest.points.github) === canonical({ confirmedIssue: 100, mergedPr: 200, star: 25 }) && latest.participants === 5);
check('site leaderboard entries: {rank, wallet (checksummed), points, breakdown{telegram,survey,github}}, github name only when opted in',
  latest.leaderboard.every((e) => ['breakdown,points,rank,wallet', 'breakdown,github,points,rank,wallet'].includes(keys(e)) && e.wallet === checksum(e.wallet) && keys(e.breakdown) === 'github,survey,telegram')
  && latest.leaderboard.find((e) => e.wallet === W[1]).github === 'alice' && !('github' in latest.leaderboard.find((e) => e.wallet === W[4])));
check('site files: no Telegram ids/usernames, no survey answers, no hidden GitHub names', [latest, index].every((o) => !/"u10|userId|10[1-9]"|script|bob|Developer/.test(JSON.stringify(o))));
check('site index.json: {seasons:[{season, window, status, participants, manifest, file}]}, season file == latest', keys(index) === 'seasons' && index.seasons.length === 1 && keys(index.seasons[0]) === 'file,manifest,participants,season,status,window'
  && index.seasons[0].file === 'season-t1.json' && index.seasons[0].status === 'closed' && index.seasons[0].manifest === doc.manifest && canonical(seasonFile) === canonical(latest));
err = '';
try { await runSeason({ ...closeArgs, cmd: 'live', ix: mkIx(25_000) }); } catch (e) { err = e.message; }
check('live export refused once the season is closed (never overwrites final results)', /live export refused/.test(err));

/* verify */
let v = await verifyLeaderboard(doc, qcfg, { payout: cl.payout });
check('verify: honest leaderboard passes (config, no hold, scores, order, exclusions, GitHub floor, payout)', v.ok && v.checks.length === 8, v.checks.filter((c) => !c.ok).map((c) => c.name).join('; '));
const forgedScore = structuredClone(doc); forgedScore.entries[2].points += 1000; forgedScore.manifest = manifestOf(forgedScore);
v = await verifyLeaderboard(forgedScore, qcfg);
check('verify: inflated score with a recomputed manifest is caught', !v.ok && v.checks.some((c) => /recomputes/.test(c.name) && !c.ok));
const forgedOrder = structuredClone(doc); [forgedOrder.entries[3], forgedOrder.entries[4]] = [forgedOrder.entries[4], forgedOrder.entries[3]]; forgedOrder.entries.forEach((e, i) => { e.rank = i + 1; }); forgedOrder.manifest = manifestOf(forgedOrder);
v = await verifyLeaderboard(forgedOrder, qcfg);
check('verify: swapped tie order is caught', !v.ok && v.checks.some((c) => /ranking/.test(c.name) && !c.ok));
const forgedHold = structuredClone(doc); forgedHold.entries[1].inputs.twab = tok(1_000_000).toString(); forgedHold.entries[1].breakdown.hold = 1000; forgedHold.entries[1].points += 1000; forgedHold.manifest = manifestOf(forgedHold);
v = await verifyLeaderboard(forgedHold, qcfg);
check('verify: a leaderboard that adds hold points or a balance input is caught', !v.ok && v.checks.some((c) => /no holding input/.test(c.name) && !c.ok));
const forgedParams = structuredClone(doc); forgedParams.params.minHoldTokens = '0'; forgedParams.manifest = manifestOf(forgedParams);
v = await verifyLeaderboard(forgedParams, qcfg);
check('verify: a holding requirement in the published parameters is caught', !v.ok && v.checks.some((c) => /no holding input/.test(c.name) && !c.ok));
{
  const lbPath = path.join(outDir, 'season-t1', 'leaderboard.json');
  const qcPath = path.join(tmp, 'quests-config.json'); fs.writeFileSync(qcPath, JSON.stringify(rawQ));
  const cli = spawnSync(process.execPath, [path.join(QHERE, 'season.mjs'), 'verify', lbPath, '--config', qcPath, '--payout', path.join(outDir, 'season-t1', 'payout.json')], { encoding: 'utf8' });
  const tampered = path.join(tmp, 'tampered.json'); fs.writeFileSync(tampered, fs.readFileSync(lbPath, 'utf8').replace(`"points": ${ent(1).points}`, `"points": ${ent(1).points + 1}`));
  const cli2 = spawnSync(process.execPath, [path.join(QHERE, 'season.mjs'), 'verify', tampered, '--config', qcPath], { encoding: 'utf8' });
  check('verify CLI: exit 0 on the published files, non-zero on a tampered copy', cli.status === 0 && /OK: season t1/.test(cli.stdout) && cli2.status === 1 && /MISMATCH/.test(cli2.stdout), cli.stderr + cli2.stdout);
}

/* ---------- payout file + pay.mjs ---------- */
const payout = cl.payout;
check('payout: kind "quests", winners in rank order, per-rank prizes, meta.ranks / prizesWei / seasonEndBlock, manifest',
  payout.kind === 'quests' && payout.id === 't1' && payout.recipients.map((x) => x.address).join() === [W[4], W[1], W[6]].join() && payout.recipients.map((x) => x.amount).join() === [tok(1000), tok(500), tok(250)].join()
  && canonical(payout.meta.ranks) === '[1,2,3]' && canonical(payout.meta.prizesWei) === canonical([tok(1000), tok(500), tok(250)].map(String)) && payout.meta.seasonEndBlock === doc.blocks.endBlock && payout.meta.seasonEndBlock === 10_999
  && payout.total === tok(1750).toString() && payout.manifest === manifestOf(payout) && payout.meta.leaderboardManifest === doc.manifest);
check('pay: treasury scan starts at meta.seasonEndBlock', payoutStartBlock(payout) === 10_999);

function fakeChain({ address = checksum(TREAS), balance = tok(10_000), history = [] } = {}) {
  const st = { nonce: 0, txs: new Map(), paid: [], balance, sends: 0, calls: 0, history: [...history] };
  const c = {
    st, address,
    chainId: async () => 4663, tokenDecimals: async () => 18, tokenBalance: async () => st.balance, ethBalance: async () => E18,
    gasPrice: async () => 10_000_000n, estimateTransferGas: async () => 60_000n, nonce: async () => st.nonce,
    transfersFrom: async (token, owner, fromBlock) => st.history.filter((h) => h.block >= fromBlock),
    signTransfer: async ({ to, amount, nonce }) => { const raw = JSON.stringify({ to, amount: String(amount), nonce }); return { raw, hash: '0x' + createHash('sha256').update(raw).digest('hex') }; },
    sendRaw: async (raw) => {
      st.sends++; const x = JSON.parse(raw); const hash = '0x' + createHash('sha256').update(raw).digest('hex');
      st.nonce++; st.balance -= BigInt(x.amount); st.paid.push(lc(x.to));
      st.history.push({ to: lc(x.to), value: BigInt(x.amount), txHash: hash, block: 20_000 + st.nonce }); st.txs.set(hash, { status: 'success', blockNumber: 20_000 + st.nonce });
    },
    receipt: async (h) => st.txs.get(h) || null, waitReceipt: async (h) => st.txs.get(h), txKnown: async (h) => st.txs.has(h),
  };
  for (const k of Object.keys(c)) if (typeof c[k] === 'function') { const f = c[k]; c[k] = (...a) => { st.calls++; return f(...a); }; }
  return c;
}
{
  const payDir = path.join(tmp, 'pay'); fs.mkdirSync(payDir);
  const file = path.join(payDir, 'payout.json'); fs.writeFileSync(file, stableJson(payout));
  let jn = 0; const jdir = () => path.join(tmp, 'journals', String(jn++));
  const quiet = () => {};
  const base = { config: rewardsCfg, questsConfig: rawQ, log: quiet, confirm: async () => payout.manifest.slice(0, 8), expectManifest: payout.manifest };
  const forge = (mut) => { const d = structuredClone(payout); mut(d); d.manifest = manifestOf(d); const f = path.join(payDir, `forged-${jn++}.json`); fs.writeFileSync(f, JSON.stringify(d)); return { f, d }; };
  const sendForged = async (mut) => { const { f, d } = forge(mut); const c = fakeChain(); const rr = await runPay({ ...base, file: f, chain: c, send: true, expectManifest: d.manifest, confirm: async () => d.manifest.slice(0, 8), journalDir: jdir() }); return { rr, c }; };

  const dry = await runPay({ ...base, file, chain: fakeChain(), journalDir: jdir(), expectManifest: undefined });
  check('pay: quests payout passes the dry run (manifest, constants, per-rank prizes from quests/config.json)', dry.ok && dry.mode === 'dry-run' && dry.remaining === 3 && dry.lines.some((l) => /manifest verified/.test(l)), dry.lines.filter((l) => /✕/.test(l)).join(' | '));
  const JD = jdir(); const chain = fakeChain();
  const paid = await runPay({ ...base, file, chain, send: true, journalDir: JD });
  check('pay: --send pays rank 1, 2, 3 in order, journal at payouts/quests-<season>.jsonl', paid.ok && paid.sent === 3 && chain.st.paid.join() === [W[4], W[1], W[6]].map(lc).join() && readJournal(path.join(JD, 'quests-t1.jsonl')).filter((e) => e.status === 'confirmed').length === 3);
  const again = await runPay({ ...base, file, chain, send: true, journalDir: JD });
  const LJ = jdir();
  const lost = await runPay({ ...base, file, chain, send: true, journalDir: LJ });
  const lostOk = await runPay({ ...base, file, chain, send: true, journalDir: LJ, acceptChainMatch: chain.st.history.map((h) => h.txHash) });
  check('pay: rerun pays nobody; lost journal → the scan from seasonEndBlock finds everyone paid, stops for --accept-chain-match, then records them', again.ok && again.sent === 0 && !lost.ok && lostOk.ok && lostOk.sent === 0 && chain.st.sends === 3);
  const old = fakeChain({ history: [{ to: lc(W[4]), value: 1n, txHash: '0x' + '1'.repeat(64), block: 10_000 }] });
  const ro = await runPay({ ...base, file, chain: old, send: true, journalDir: jdir() });
  const nw = fakeChain({ history: [{ to: lc(W[4]), value: 1n, txHash: '0x' + '2'.repeat(64), block: 11_000 }] });
  const rn = await runPay({ ...base, file, chain: nw, send: true, journalDir: jdir() });
  check('pay: treasury transfers before seasonEndBlock ignored; a different amount after it → refuse, nothing sent', ro.ok && ro.sent === 3 && !rn.ok && nw.st.sends === 0 && rn.lines.some((l) => /file says/.test(l)));

  const refusals = [
    ['amounts swapped between rank 1 and 2 (same total)', (d) => { [d.recipients[0].amount, d.recipients[1].amount] = [d.recipients[1].amount, d.recipients[0].amount]; [d.meta.prizesWei[0], d.meta.prizesWei[1]] = [d.meta.prizesWei[1], d.meta.prizesWei[0]]; }, /configured prize/],
    ['bigger prizes in the file (total and meta changed)', (d) => { d.recipients[0].amount = tok(100_000).toString(); d.meta.prizesWei[0] = d.recipients[0].amount; d.total = (BigInt(d.total) + tok(99_000)).toString(); }, /configured prize/],
    ['meta.ranks out of order', (d) => { d.meta.ranks = [2, 1, 3]; }, /meta\.ranks/],
    ['recipient rank field out of order', (d) => { d.recipients[0].rank = 2; d.recipients[1].rank = 1; }, /out of order/],
    ['meta.prizesWei differs from config', (d) => { d.meta.prizesWei[2] = '1'; }, /meta\.prizesWei\[2\]/],
    ['more recipients than prizes', (d) => { d.recipients.push({ address: checksum(addr(0xabc)), amount: tok(250).toString(), rank: 4 }); d.meta.ranks.push(4); d.meta.prizesWei.push(tok(250).toString()); d.total = (BigInt(d.total) + tok(250)).toString(); }, /only 3 prizes/],
    ['unknown season id', (d) => { d.id = 'nope'; }, /not in quests config/],
    ['excluded (team) wallet as a winner', (d) => { d.recipients[2].address = checksum(TEAM); }, /must never be paid/],
    ['no meta.seasonEndBlock', (d) => { delete d.meta.seasonEndBlock; }, /seasonEndBlock/],
    ['token swapped (re-hashed)', (d) => { d.token = checksum(addr(0x1111)); }, /is not \$LEEWAY/],
  ];
  const badOnes = [];
  for (const [name, mut, re] of refusals) {
    const { rr, c } = await sendForged(mut);
    if (rr.ok || c.st.sends !== 0 || c.st.calls !== 0 || !rr.lines.some((l) => re.test(l))) badOnes.push(`${name}: ${rr.lines.filter((l) => /✕/.test(l)).join(' | ')}`);
  }
  check(`pay: ${refusals.length} forged quests files refused before any network call (prizes from config, rank order, exclusions, constants)`, badOnes.length === 0, badOnes.join(' || '));
  const richer = structuredClone(rawQ); richer.seasons[0].prizes[0].tokens = '2000';
  const rc = await runPay({ ...base, questsConfig: richer, file, chain: fakeChain(), journalDir: jdir() });
  check('pay: amounts are re-derived from quests/config.json (a config/file mismatch refuses)', !rc.ok && rc.lines.some((l) => /configured prize/.test(l)));
  const nm = await runPay({ ...base, file, chain: fakeChain(), send: true, expectManifest: undefined, journalDir: jdir() });
  check('pay: --send still requires --expect-manifest for quests files', !nm.ok && nm.lines.some((l) => /requires --expect-manifest/.test(l)));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall quests checks passed');
process.exit(failed ? 1 : 0);
