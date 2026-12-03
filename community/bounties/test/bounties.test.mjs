// Bounties test: registry validation, read-only GitHub sync (status per issue), winner award rules (GitHub proof by
// numeric id + signature-proven wallet + merged PR by that account, award history on --replace), payout file (kind
// "bounty"), pay.mjs acceptance and refusals (amount mismatch, double pay, wrong recipient, one transfer = one payout,
// concurrent runs, git-clean registry/awards), the public site export (privacy) and the /bounties command.
// Fully offline: fake GitHub API, fake Telegram API, fake chain adapter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { createBot, RATE_LIMIT } from '../../contest/bot.mjs';
import { loadConfig as loadContestConfig, verifyEvents } from '../../contest/lib.mjs';
import { checksum, lc, manifestOf, normalizeConfig, loadConfig as loadRewardsConfig, stableJson, validatePayout } from '../../rewards/lib.mjs';
import { runPay, payoutStartBlock, readJournal } from '../../rewards/pay.mjs';
import { makeGithub, openStore } from '../../quests/lib.mjs';
import {
  BHERE, awardsOf, buildBountyPayout, checkBountyPayout, loadRegistry, normalizeRegistry, openBountyStore, reconcilePaid, siteExport,
} from '../lib.mjs';
import { awardBounty, bountyExcluded, makePayout, runExport, runSync } from '../bounties.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-bounties-'));
const E18 = 10n ** 18n; const tok = (n) => BigInt(n) * E18;
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const key = (n) => '0x' + n.toString(16).padStart(64, '0');
const W = Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [i, privateKeyToAccount(key(0x2000 + i)).address]));
const TEAM = checksum(addr(0x7ea)); const TREAS = checksum(addr(0x7777));
const canonical = (v) => JSON.stringify(v);

/* ---------- registry ---------- */
const realRaw = JSON.parse(fs.readFileSync(path.join(BHERE, 'bounties.json'), 'utf8'));
const real = loadRegistry();
check('bounties.json loads: $LEEWAY on 4663, label "bounty", every example entry is marked PLACEHOLDER and has a registry title',
  real.chainId === 4663 && lc(real.token) === '0x5be29ba60b02e87e50c50b7a75b28cba204ab986' && real.label === 'bounty' && real.bounties.length > 0
  && real.bounties.every((b) => b.placeholder && b.title && !/^Issue #/.test(b.title)) && realRaw.bounties.every((b) => /PLACEHOLDER/.test(b._status)));
check('awards.json (public, committed) exists and is empty until the first award', JSON.parse(fs.readFileSync(path.join(BHERE, 'awards.json'), 'utf8')).bounties && Object.keys(JSON.parse(fs.readFileSync(path.join(BHERE, 'awards.json'), 'utf8')).bounties).length === 0);
{
  let bad = 0;
  const muts = [
    (c) => { c.bounties[0].tokens = '999999999'; }, (c) => { c.bounties[1].id = c.bounties[0].id; }, (c) => { c.bounties[1].issue = c.bounties[0].issue; },
    (c) => { c.token = addr(0x1111); }, (c) => { c.chainId = 1; }, (c) => { c.bounties[0].tokens = '0'; }, (c) => { c.bounties[0].tokens = '1.5'; },
    (c) => { c.bounties[0].id = 'Bad Id!'; }, (c) => { c.bounties[0].title = 'x'.repeat(121); },
  ];
  for (const m of muts) { const c = structuredClone(realRaw); m(c); try { normalizeRegistry(c); } catch { bad++; } }
  check('registry validation: cap, duplicate id/issue, wrong token/chain, zero/fractional amount, bad id, over-long title refused', bad === muts.length);
}

/* ---------- test registry + exclusions ---------- */
const exclFile = path.join(tmp, 'rewards-exclusions.json');
fs.writeFileSync(exclFile, JSON.stringify({ exclude: [{ address: TEAM, reason: 'team' }], treasury: TREAS }));
const regRaw = {
  ...structuredClone(realRaw), exclusionsFile: exclFile,
  bounties: [
    { id: 'b-open', issue: 11, tokens: '5000', title: 'Translate the docs to Russian' },
    { id: 'b-claimed', issue: 12, tokens: '7000', title: 'Guard test for Permit2' },
    { id: 'b-review', issue: 13, tokens: '9000', title: 'Repro for nonce bug' },
    { id: 'b-closed', issue: 14, tokens: '1000' },
    { id: 'b-nolabel', issue: 15, tokens: '1000' },
    { id: 'b-evil', issue: 16, tokens: '2500', title: '<script>alert(1)</script> & "quotes"' },
    { id: 'b-cancel', issue: 17, tokens: '3000', cancelled: true },
    { id: 'b-ph', issue: 18, tokens: '4000', _status: 'PLACEHOLDER example' },
    { id: 'b-merged', issue: 19, tokens: '6000', title: 'Merged, waiting for award' },
    { id: 'b-merged-closed', issue: 20, tokens: '6000', title: 'Merged and issue closed' },
    { id: 'b-twin-a', issue: 21, tokens: '5000', title: 'Twin A' },
    { id: 'b-twin-b', issue: 22, tokens: '5000', title: 'Twin B' },
  ],
};
const regFile = path.join(tmp, 'bounties.json'); fs.writeFileSync(regFile, JSON.stringify(regRaw));
const reg = loadRegistry(regFile);

/* ---------- fake GitHub (read-only) ---------- */
const REPO = '/repos/Leeway-mcp/Leeway-mcp';
const ghCalls = [];
const L = (...n) => n.map((name) => ({ name }));
const ISSUES = {
  11: { number: 11, title: 'Translate the docs', state: 'open', labels: L('bounty'), assignees: [] },
  12: { number: 12, title: 'Guard test for Permit2', state: 'open', labels: L('bounty', 'good first issue'), assignee: { login: 'bob' }, assignees: [{ login: 'bob' }] },
  13: { number: 13, title: 'Repro for nonce bug', state: 'open', labels: L('bounty'), assignees: [] },
  14: { number: 14, title: 'Old task', state: 'closed', labels: L('bounty'), assignees: [] },
  15: { number: 15, title: 'Not labelled', state: 'open', labels: L('enhancement'), assignees: [] },
  16: { number: 16, title: 'GITHUB-SIDE TITLE (never published)', state: 'open', labels: L('Bounty'), assignees: [] },
  17: { number: 17, title: 'Cancelled one', state: 'open', labels: L('bounty'), assignees: [] },
  18: { number: 18, title: 'Placeholder', state: 'open', labels: L('bounty'), assignees: [] },
  19: { number: 19, title: 'merged', state: 'open', labels: L('bounty'), assignee: { login: 'alice' }, assignees: [{ login: 'alice' }] },
  20: { number: 20, title: 'merged closed', state: 'closed', labels: L('bounty'), assignees: [] },
  21: { number: 21, title: 'twin a', state: 'open', labels: L('bounty'), assignees: [] },
  22: { number: 22, title: 'twin b', state: 'open', labels: L('bounty'), assignees: [] },
  99: { number: 99, title: 'Labelled but not registered', state: 'open', labels: L('bounty'), assignees: [] },
};
const PULLS = {
  40: { number: 40, merged_at: null, user: { id: 501, login: 'alice' } },
  41: { number: 41, merged_at: '2027-01-01T00:00:00Z', user: { id: 777, login: 'mallory' } },
  42: { number: 42, merged_at: '2027-01-02T00:00:00Z', user: { id: 501, login: 'alice' } },
  44: { number: 44, merged_at: '2027-01-02T00:00:00Z', user: { id: 501, login: 'alice' } },
};
const GHUSERS = { alice: 501, bob: 502, carol: 503, dave: 504, eve: 505, mallory: 777, oldname: 889, newname: 506 };
const res = (status, data) => ({ ok: status < 300, status, headers: { get: (k) => ({ 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': '1900000000' })[k.toLowerCase()] ?? null }, json: async () => data, text: async () => JSON.stringify(data) });
const ghFetch = async (url, init) => {
  ghCalls.push({ url, method: init?.method || 'GET' });
  const u = new URL(url); const p = u.pathname;
  if (p === `${REPO}/issues`) {
    const label = lc(u.searchParams.get('labels'));
    return res(200, Object.values(ISSUES).filter((i) => i.labels.some((l) => lc(l.name) === label)).concat([{ number: 50, title: 'a PR', state: 'open', labels: L('bounty'), pull_request: {} }]));
  }
  let m = /^\/repos\/Leeway-mcp\/Leeway-mcp\/issues\/(\d+)$/.exec(p);
  if (m) return ISSUES[m[1]] ? res(200, ISSUES[m[1]]) : res(404, {});
  if (p === `${REPO}/pulls` && u.searchParams.get('state') === 'open') return res(200, [{ number: 60, title: 'Add repro', body: 'This PR fixes #13 for real' }, { number: 61, title: 'unrelated', body: 'mentions #113 and #1' }]);
  if (p === `${REPO}/pulls` && u.searchParams.get('state') === 'closed') return res(200, [
    { number: 70, title: 'Translate', body: 'Closes #19', merged_at: '2027-01-03T00:00:00Z', updated_at: '2027-01-03T00:00:00Z' },
    { number: 71, title: 'fix', body: 'Fixes #20', merged_at: '2027-01-03T00:00:00Z', updated_at: '2027-01-03T00:00:00Z' },
    { number: 72, title: 'not merged', body: 'Fixes #11', merged_at: null, updated_at: '2027-01-03T00:00:00Z' },
  ]);
  m = /^\/repos\/Leeway-mcp\/Leeway-mcp\/pulls\/(\d+)$/.exec(p);
  if (m) return PULLS[m[1]] ? res(200, PULLS[m[1]]) : res(404, {});
  m = /^\/users\/([^/]+)$/.exec(p);
  if (m) return GHUSERS[m[1]] ? res(200, { id: GHUSERS[m[1]], login: m[1], type: 'User', created_at: '2019-01-01T00:00:00Z' }) : res(404, {});
  return res(404, {});
};
const gh = makeGithub({ fetchImpl: ghFetch, token: null });

/* ---------- quests bot users (GitHub + wallet proofs) ---------- */
const qData = path.join(tmp, 'qdata');
const qstore = openStore(qData);
const at = '2027-01-01T00:00:00.000Z';
qstore.saveParticipants({ users: {
  201: { userId: 201, github: { login: 'alice', id: 501, public: true, verifiedAt: at }, wallet: { address: W[1], proof: 'signature', linkedAt: at } },
  202: { userId: 202, github: { login: 'bob', id: 502, public: false, verifiedAt: at }, wallet: { address: W[2], proof: 'signature', linkedAt: at } },
  203: { userId: 203, github: { login: 'carol', id: 503, public: true, verifiedAt: at }, wallet: { address: W[3], proof: 'none', linkedAt: at } },
  204: { userId: 204, github: { login: 'dave', id: 504, public: true, verifiedAt: at } },
  205: { userId: 205, github: { login: 'eve', id: 505, public: true, verifiedAt: at }, wallet: { address: TEAM, proof: 'signature', linkedAt: at } },
  206: { userId: 206, github: { login: 'oldname', id: 506, public: false, verifiedAt: at }, wallet: { address: W[6], proof: 'signature', linkedAt: at } },
} });
const users = () => qstore.participants().users;

/* ---------- sync ---------- */
const bData = path.join(tmp, 'bdata'); const bSite = path.join(tmp, 'site', 'bounties'); const JD = path.join(tmp, 'journals');
const store = openBountyStore(bData);
let clock = Date.parse('2027-01-05T00:00:00Z');
const now = () => clock;
const sync = await runSync({ reg, store, users: users(), gh, siteDir: bSite, journalDir: JD, now });
const S = () => store.state().bounties;
const A = () => store.awards().bounties;
check('awards live in a public awards.json next to the data dir (not in the private state)', store.files.awards === path.join(tmp, 'awards.json'));
check('sync: open / claimed (assignee) / in-review (open PR "fixes #13") / closed / cancelled → closed / no label → unlisted',
  S()['b-open'].status === 'open' && S()['b-claimed'].status === 'claimed' && S()['b-review'].status === 'in-review' && S()['b-closed'].status === 'closed'
  && S()['b-cancel'].status === 'closed' && S()['b-nolabel'].status === 'unlisted' && S()['b-evil'].status === 'open', canonical(Object.fromEntries(Object.entries(S()).map(([k, v]) => [k, v.status]))));
check('B-L6: a merged PR saying "Closes #N" keeps the bounty in-review until the award (even when the issue was closed by it); an unmerged one does not',
  S()['b-merged'].status === 'in-review' && S()['b-merged-closed'].status === 'in-review' && S()['b-open'].status === 'open');
check('sync: "#113" / "#1" in another PR does not match issue #13 or #11; label match is case-insensitive', S()['b-open'].status === 'open' && S()['b-evil'].status === 'open');
check('sync: labelled issue not in the registry is reported, never listed (amount only from the registry)', canonical(sync.state.unregistered) === '[99]' && !sync.slim.bounties.some((b) => b.issue === 99));
check('sync: GitHub is only read (every request is a GET to api.github.com)', ghCalls.length > 0 && ghCalls.every((c) => c.method === 'GET' && c.url.startsWith('https://api.github.com/')));
check('B-L5: public titles come from the registry, never from GitHub issue titles', sync.slim.bounties.find((b) => b.id === 'b-evil').title === regRaw.bounties[5].title && sync.slim.bounties.find((b) => b.id === 'b-closed').title === 'Issue #14'
  && !fs.readFileSync(path.join(bSite, 'latest.json'), 'utf8').includes('GITHUB-SIDE TITLE'));

/* ---------- /bounties in the bot ---------- */
const OWNER = 1000; const sent = [];
const tgFetch = async (url, init) => {
  const method = url.split('/').pop(); const body = JSON.parse(init.body);
  if (method === 'sendMessage') sent.push(body);
  return { ok: true, status: 200, json: async () => ({ ok: true, result: method === 'getMe' ? { username: 'leeway_bot' } : true }) };
};
const contestCfg = loadContestConfig(path.join(BHERE, '..', 'contest', 'config.json'), { CONTEST_OWNER_CHAT_ID: String(OWNER) });
let botClock = Date.parse('2027-01-05T00:00:00Z');
const bot = createBot({ cfg: contestCfg, dataDir: path.join(tmp, 'contest'), siteDir: null, token: '1:SECRET', fetchImpl: tgFetch, now: () => botClock, log: () => {}, bounties: { reg, dataDir: bData } });
let uid = 0;
const say = async (from, text) => { botClock += 13_000; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, date: Math.floor(botClock / 1000), chat: { id: from, type: 'private' }, from: { id: from }, text } }); };
let r = await say(301, '/bounties');
check('/bounties: lists open bounties with issue links and registry amounts', r.includes('href="https://github.com/Leeway-mcp/Leeway-mcp/issues/11"') && /5,000 \$LEEWAY/.test(r) && r.includes('issues/16'));
check('/bounties: registry titles are HTML-escaped; GitHub issue titles are not shown', r.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;') && !r.includes('<script>') && !r.includes('GITHUB-SIDE'));
check('/bounties: claimed / in-review / closed / unlisted / cancelled / PLACEHOLDER not listed as open; busy count shown',
  !r.includes('issues/12') && !r.includes('issues/13') && !r.includes('issues/14') && !r.includes('issues/15') && !r.includes('issues/17') && !r.includes('issues/18') && /4 more already claimed or in review/.test(r), r);
check('/bounties: explains the payment rule (GitHub + signature wallet, amount from the registry) and safety', /\/github/.test(r) && /\/link/.test(r) && /registry/.test(r) && /never asks for a seed phrase/.test(r));
check('/bounties appears in the help list', /\/bounties/.test(await say(301, 'hello')));
{
  let n = 0; for (let i = 0; i < RATE_LIMIT.max + 2; i++) { const out = await bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: 302, type: 'private' }, from: { id: 302 }, text: '/bounties' } }); if (out) n++; }
  check('/bounties is rate-limited like every bot command', n === RATE_LIMIT.max);
}

/* ---------- award ---------- */
let head = 5000;
const chainHead = async () => head;
const excluded = bountyExcluded(reg);
let treasuryHistory = [];
const treasuryTransfers = async (from) => treasuryHistory.filter((t) => t.block >= from);
const award = (id, login, extra = {}) => awardBounty({ reg, store, users: users(), gh, chainHead, id, login, excluded, journalDir: JD, treasuryTransfers, now, ...extra });
const refusals = [
  ['unknown bounty', () => award('nope', 'alice', { pr: 42 }), /not in the registry/],
  ['PLACEHOLDER bounty', () => award('b-ph', 'alice', { pr: 42 }), /PLACEHOLDER/],
  ['cancelled bounty', () => award('b-cancel', 'alice', { pr: 42 }), /cancelled/],
  ['issue without the label', () => award('b-nolabel', 'alice', { pr: 42 }), /not listed/],
  ['GitHub account not linked in the bot', () => award('b-open', 'mallory', { pr: 41 }), /not linked in the bot/],
  ['GitHub account does not exist', () => award('b-open', 'ghost', { noPr: true }), /not found/],
  ['GitHub linked but no wallet', () => award('b-open', 'dave', { noPr: true }), /no wallet linked/],
  ['wallet not proven with a signature', () => award('b-open', 'carol', { noPr: true }), /not proven with a signature/],
  ['winner wallet is an excluded (team) address', () => award('b-open', 'eve', { noPr: true }), /excluded address/],
  ['no --pr and no --no-pr', () => award('b-open', 'alice'), /pass --pr/],
  ['PR not merged', () => award('b-open', 'alice', { pr: 40 }), /not merged/],
  ['PR opened by someone else', () => award('b-open', 'alice', { pr: 41 }), /opened by mallory/],
  ['PR does not exist', () => award('b-open', 'alice', { pr: 4040 }), /not found/],
  ['invalid login', () => award('b-open', 'bad login!', { pr: 42 }), /valid GitHub login/],
  ['B-L1: --no-pr with a login that now belongs to someone else (stored login is stale)', () => award('b-open', 'oldname', { noPr: true }), /not linked in the bot/],
];
const badAwards = [];
for (const [name, fn, re] of refusals) { const x = await fn(); if (x.ok || !re.test(x.message)) badAwards.push(`${name}: ${x.message}`); }
check(`award: ${refusals.length} invalid awards refused (registry, label, GitHub proof by numeric id, signature wallet, exclusions, merged PR by the winner)`, badAwards.length === 0 && !A()['b-open'], badAwards.join(' || '));
r = await award('b-closed', 'newname', { noPr: true });
check('B-L1: the winner is found by the numeric id GET /users/<login> returns (renamed account "newname" = id 506)', r.ok && A()['b-closed'].githubId === 506 && A()['b-closed'].wallet === W[6] && A()['b-closed'].githubLogin === 'newname', r.message);
r = await award('b-open', 'alice', { pr: 42 });
check('award: alice (GitHub proof + signature wallet, merged PR #42 by her) → recorded in awards.json with GitHub id + login, wallet, PR, block',
  r.ok && A()['b-open'].githubId === 501 && A()['b-open'].githubLogin === 'alice' && A()['b-open'].wallet === W[1] && A()['b-open'].pr === 42 && A()['b-open'].awardedBlock === 5000 && A()['b-open'].firstAwardBlock === 5000 && S()['b-open'].status === 'in-review' && !S()['b-open'].award);
r = await award('b-open', 'bob', { noPr: true });
check('award: a second winner is refused without --replace', !r.ok && /already has a winner/.test(r.message) && A()['b-open'].githubId === 501);
head = 5100;
r = await award('b-review', 'bob', { noPr: true });
check('award: --no-pr for work that is not a pull request (bob, hidden GitHub name)', r.ok && A()['b-review'].wallet === W[2] && A()['b-review'].pr === null);
check('award: every decision is in the hash-chained events log', verifyEvents(store.files.events).ok && verifyEvents(store.files.events).entries === 3);
{
  // B-M3: --replace keeps a history and refuses when an earlier winner was already paid this amount (lost journal)
  head = 5150;
  await award('b-merged', 'alice', { pr: 44 });
  treasuryHistory = [{ to: lc(W[1]), value: tok(6000), txHash: '0x' + 'e'.repeat(64), block: 5160 }];
  const r1 = await award('b-merged', 'bob', { noPr: true, replace: true });
  const r0 = await award('b-merged', 'bob', { noPr: true, replace: true, treasuryTransfers: null });
  treasuryHistory = [];
  head = 5200;
  const r2 = await award('b-merged', 'bob', { noPr: true, replace: true });
  check('B-M3: --replace refused when the previous winner already received the bounty amount from the treasury (no journal explains it), or without the treasury scan',
    !r1.ok && /already received 6000 LEEWAY/.test(r1.message) && !r0.ok && /needs the treasury transfer scan/.test(r0.message));
  check('B-M3: --replace otherwise records the award history and keeps the first award block (start of every later scan)',
    r2.ok && A()['b-merged'].wallet === W[2] && A()['b-merged'].history.length === 1 && A()['b-merged'].history[0].wallet === W[1] && A()['b-merged'].firstAwardBlock === 5150 && A()['b-merged'].awardedBlock === 5200);
}

/* ---------- payout file ---------- */
const { doc: payout, file: payoutFile } = makePayout({ reg, store, ids: ['b-open'] });
check('payout: kind "bounty", id = bounty id, one recipient = awarded wallet, amount = registry amount, meta.bounties + awardedBlock, manifest',
  payout.kind === 'bounty' && payout.id === 'b-open' && payout.recipients.length === 1 && payout.recipients[0].address === W[1] && payout.recipients[0].amount === tok(5000).toString()
  && payout.recipients[0].bounty === 'b-open' && payout.meta.bounties[0].issue === 11 && payout.meta.bounties[0].githubId === 501 && payout.meta.awardedBlock === 5000
  && payout.total === tok(5000).toString() && payout.manifest === manifestOf(payout) && validatePayout(payout).length === 0 && fs.existsSync(payoutFile));
check('pay: treasury scan for a bounty file starts at meta.awardedBlock', payoutStartBlock(payout) === 5000);
check('B-M4: the expected payout manifest can be rebuilt from the committed registry + awards.json alone', buildBountyPayout(loadRegistry(regFile), JSON.parse(fs.readFileSync(store.files.awards, 'utf8')), ['b-open']).manifest === payout.manifest);
check('payout of a replaced winner starts its scan at the FIRST award block', buildBountyPayout(reg, store.awards(), ['b-merged']).meta.awardedBlock === 5150);
const batch = buildBountyPayout(reg, store.awards(), ['b-review', 'b-open']);
check('payout: batch of two bounties → sorted, id batch-<hash>, total = sum of registry amounts, awardedBlock = earliest', /^batch-[0-9a-f]{12}$/.test(batch.id) && batch.recipients.map((x) => x.bounty).join() === 'b-open,b-review' && batch.total === tok(14_000).toString() && batch.meta.awardedBlock === 5000);
{
  const msgs = [];
  for (const ids of [['b-claimed'], ['b-ph'], ['b-cancel'], ['nope']]) { try { buildBountyPayout(reg, store.awards(), ids); msgs.push('built!'); } catch (e) { msgs.push(e.message); } }
  check('payout: no winner / PLACEHOLDER / cancelled / unknown bounty refused', /no winner/.test(msgs[0]) && /PLACEHOLDER/.test(msgs[1]) && /cancelled/.test(msgs[2]) && /not in the registry/.test(msgs[3]), msgs.join(' | '));
  head = 5200;
  const ok44 = await award('b-claimed', 'alice', { pr: 44 });
  let dupMsg = ''; try { buildBountyPayout(reg, store.awards(), ['b-open', 'b-claimed']); } catch (e) { dupMsg = e.message; }
  check('payout: the same wallet winning two bounties in one batch → one file per bounty', ok44.ok && /one payout file per bounty/.test(dupMsg));
}

/* ---------- site export ---------- */
{
  const out = runExport({ reg, store, users: users(), siteDir: bSite, journalDir: JD, now });
  const txt = fs.readFileSync(path.join(bSite, 'latest.json'), 'utf8'); const j = JSON.parse(txt);
  const byId = Object.fromEntries(j.bounties.map((b) => [b.id, b]));
  check('site export: public shape {generatedAt, repo, label, token, chainId, counts, openTokens, paidTokens, bounties[{id, issue, url, title, tokens, status, winner, paidTx}]}',
    j.repo === 'Leeway-mcp/Leeway-mcp' && j.chainId === 4663 && Array.isArray(j.bounties) && typeof j.counts.open === 'number'
    && Object.keys(byId['b-open']).sort().join() === 'id,issue,paidTx,status,title,tokens,url,winner' && byId['b-open'].url === 'https://github.com/Leeway-mcp/Leeway-mcp/issues/11' && out.file);
  check('site export: winner wallet only shortened; GitHub login only when the winner chose public (alice yes, bob no)',
    byId['b-open'].winner.wallet === `${W[1].slice(0, 6)}…${W[1].slice(-4)}` && byId['b-open'].winner.github === 'alice' && byId['b-review'].winner.github === undefined && !txt.includes(W[1]) && !txt.includes(W[2]) && !txt.toLowerCase().includes(lc(W[1])));
  check('site export: no Telegram ids, no GitHub ids, no unlisted / PLACEHOLDER bounties', !/\b20[1-6]\b/.test(txt) && !txt.includes('501') && !byId['b-nolabel'] && !byId['b-ph'] && byId['b-cancel'].status === 'closed');
  const withPh = siteExport(reg, store.state(), store.awards(), users(), 'x', { allowPlaceholders: true });
  check('site export: PLACEHOLDER entries only with --allow-placeholders (local demo)', withPh.bounties.some((b) => b.id === 'b-ph'));
}

/* ---------- pay.mjs: kind "bounty" ---------- */
const rewardsCfg = normalizeConfig({ ...loadRewardsConfig(), treasury: TREAS, exclude: [...loadRewardsConfig().exclude, { address: TEAM, reason: 'team' }] });
/** Fake chain. strictNonce: a second tx with a nonce already in use is rejected, like a real node. */
function fakeChain({ address = TREAS, balance = tok(1_000_000), history = [], shared = null, sendDelay = 0, strictNonce = true } = {}) {
  const st = shared || { nonce: 0, mempool: 0, txs: new Map(), paid: [], balance, sends: 0, calls: 0, history: [...history], used: new Set() };
  const c = {
    st, address,
    chainId: async () => 4663, tokenDecimals: async () => 18, tokenBalance: async () => st.balance, ethBalance: async () => E18,
    gasPrice: async () => 10_000_000n, estimateTransferGas: async () => 60_000n,
    nonce: async (_o, tag) => (tag === 'pending' ? st.nonce + st.mempool : st.nonce),
    transfersFrom: async (token, owner, fromBlock) => st.history.filter((h) => h.block >= fromBlock),
    signTransfer: async ({ to, amount, nonce }) => { const raw = JSON.stringify({ to, amount: String(amount), nonce }); return { raw, hash: '0x' + createHash('sha256').update(raw).digest('hex') }; },
    sendRaw: async (raw) => {
      const x = JSON.parse(raw); const hash = '0x' + createHash('sha256').update(raw).digest('hex');
      if (strictNonce && (st.used.has(x.nonce) || x.nonce < st.nonce)) throw new Error('replacement transaction underpriced');
      st.used.add(x.nonce); st.mempool++;
      if (sendDelay) await new Promise((ok) => setTimeout(ok, sendDelay));
      st.mempool--; st.sends++; st.nonce++; st.balance -= BigInt(x.amount); st.paid.push(lc(x.to));
      st.history.push({ to: lc(x.to), value: BigInt(x.amount), txHash: hash, block: 6000 + st.nonce }); st.txs.set(hash, { status: 'success', blockNumber: 6000 + st.nonce });
    },
    receipt: async (h) => st.txs.get(h) || null,
    waitReceipt: async (h) => { for (let i = 0; i < 200 && !st.txs.has(h); i++) await new Promise((ok) => setTimeout(ok, 5)); if (!st.txs.has(h)) throw new Error('timeout waiting for receipt'); return st.txs.get(h); },
    txKnown: async (h) => st.txs.has(h),
  };
  for (const k of Object.keys(c)) if (typeof c[k] === 'function') { const f = c[k]; c[k] = (...a) => { st.calls++; return f(...a); }; }
  return c;
}
{
  const payDir = path.join(tmp, 'pay'); fs.mkdirSync(payDir);
  const file = path.join(payDir, 'bounty-b-open.json'); fs.writeFileSync(file, stableJson(payout));
  let jn = 0; const jdir = () => path.join(tmp, 'pj', String(jn++));
  const ctx0 = () => ({ registry: reg, awards: awardsOf(store.awards()), users: users() });
  const lines0 = [];
  const base = { config: rewardsCfg, log: () => {}, confirm: async () => payout.manifest.slice(0, 8), expectManifest: payout.manifest };
  const forge = (mut, d0 = payout) => { const d = structuredClone(d0); mut(d); d.manifest = manifestOf(d); const f = path.join(payDir, `forged-${jn++}.json`); fs.writeFileSync(f, JSON.stringify(d)); return { f, d }; };
  const writeDoc = (d, name) => { const f = path.join(payDir, name); fs.writeFileSync(f, stableJson(d)); return f; };
  const sendWith = async (f, d, ctx, journalDir = jdir(), extra = {}) => { const c = extra.chain || fakeChain(); const rr = await runPay({ ...base, bountyContext: ctx, file: f, chain: c, send: true, expectManifest: d.manifest, confirm: async () => d.manifest.slice(0, 8), journalDir, ...extra }); return { rr, c }; };

  const dry = await runPay({ ...base, bountyContext: ctx0(), file, chain: fakeChain(), journalDir: jdir(), expectManifest: undefined, log: (l) => lines0.push(l) });
  check('pay: bounty payout passes the dry run (registry amount, awarded wallet = signature-proven wallet of the winning GitHub account)', dry.ok && dry.remaining === 1, dry.lines.filter((l) => /✕/.test(l)).join(' | '));
  check('B-M4: the dry run lists every recipient: bounty, issue, FULL address, GitHub login and id', dry.lines.some((l) => l.includes('bounty b-open (issue #11)') && l.includes(W[1]) && l.includes('GitHub alice (id 501)')));
  {
    let prompt = '';
    const c = fakeChain();
    await runPay({ ...base, bountyContext: ctx0(), file, chain: c, send: true, journalDir: jdir(), confirm: async (q) => { prompt = q; return 'nope'; } });
    check('B-M4: the confirmation prompt lists every recipient too (and nothing is sent on a wrong answer)', prompt.includes(W[1]) && prompt.includes('GitHub alice (id 501)') && c.st.sends === 0);
    const dirty = await runPay({ ...base, bountyContext: { ...ctx0(), registryFile: regFile, awardsFile: store.files.awards }, gitCheck: (f) => (f === regFile ? { ok: false, why: 'has uncommitted changes' } : { ok: true }), file, chain: fakeChain(), journalDir: jdir() });
    const clean = await runPay({ ...base, bountyContext: { ...ctx0(), registryFile: regFile, awardsFile: store.files.awards }, gitCheck: () => ({ ok: true }), file, chain: fakeChain(), journalDir: jdir() });
    check('B-M4: pay refuses while bounties.json (or awards.json) has uncommitted changes; passes once committed', !dirty.ok && dirty.lines.some((l) => /bounties\.json has uncommitted changes/.test(l)) && clean.ok);
  }

  const refusals = [
    ['amount above the registry (total too)', (d) => { d.recipients[0].amount = tok(50_000).toString(); d.total = d.recipients[0].amount; }, null, /registry amount/],
    ['amount below the registry (total too)', (d) => { d.recipients[0].amount = tok(1).toString(); d.total = d.recipients[0].amount; }, null, /registry amount/],
    ['recipient swapped to another linked, signature-proven wallet (bob)', (d) => { d.recipients[0].address = W[2]; }, null, /not the awarded wallet/],
    ['recipient AND award changed to a wallet the winner never proved', (d) => { d.recipients[0].address = W[4]; }, (c) => { c.awards['b-open'] = { ...c.awards['b-open'], wallet: W[4] }; }, /not the wallet linked to the winning GitHub account/],
    ['winner switched wallets after the award', null, (c) => { c.users = structuredClone(c.users); c.users['201'].wallet.address = W[4]; }, /not the wallet linked to the winning GitHub account/],
    ['winner wallet proof downgraded to "none"', null, (c) => { c.users = structuredClone(c.users); c.users['201'].wallet.proof = 'none'; }, /no signature-proven wallet/],
    ['meta githubId differs from the award', (d) => { d.meta.bounties[0].githubId = 502; }, null, /meta githubId/],
    ['unknown bounty id', (d) => { d.recipients[0].bounty = 'nope'; d.meta.bounties[0].id = 'nope'; }, null, /not in the registry/],
    ['cancelled bounty', (d) => { d.recipients[0].bounty = 'b-cancel'; d.meta.bounties[0].id = 'b-cancel'; d.meta.bounties[0].issue = 17; d.recipients[0].amount = tok(3000).toString(); d.total = d.recipients[0].amount; }, null, /cancelled/],
    ['PLACEHOLDER bounty', (d) => { d.recipients[0].bounty = 'b-ph'; d.meta.bounties[0].id = 'b-ph'; d.meta.bounties[0].issue = 18; d.recipients[0].amount = tok(4000).toString(); d.total = d.recipients[0].amount; }, null, /PLACEHOLDER/],
    ['no award recorded', null, (c) => { c.awards = {}; }, /no award/],
    ['awardedBlock moved after the award (would skip the on-chain scan)', (d) => { d.meta.awardedBlock = 999_999; }, null, /after the earliest award block/],
    ['meta.bounties missing', (d) => { delete d.meta.bounties; }, null, /meta\.bounties/],
    ['wrong issue number', (d) => { d.meta.bounties[0].issue = 12; }, null, /registry issue/],
    ['excluded (team) wallet as recipient', (d) => { d.recipients[0].address = TEAM; }, null, /must never be paid/],
    ['B-L2: winner wallet excluded by the bounties registry (excludedAddresses)', null, (c) => { c.registry = normalizeRegistry({ ...regRaw, excludedAddresses: [...regRaw.excludedAddresses, W[1]] }, tmp); }, /excluded by the bounties registry/],
    ['registry amount changed since the file was built', null, (c) => { c.registry = loadRegistry(regFile); c.registry.bounties.find((b) => b.id === 'b-open').wei = tok(6000); }, /registry amount/],
    ['no registry available', null, (c) => { c.registry = null; }, /registry not available/],
  ];
  const badOnes = [];
  for (const [name, mutDoc, mutCtx, re] of refusals) {
    const { f, d } = mutDoc ? forge(mutDoc) : { f: file, d: payout };
    const ctx = ctx0(); if (mutCtx) mutCtx(ctx);
    const { rr, c } = await sendWith(f, d, ctx);
    if (rr.ok || c.st.sends !== 0 || c.st.calls !== 0 || !rr.lines.some((l) => re.test(l))) badOnes.push(`${name}: ${rr.lines.filter((l) => /✕/.test(l)).join(' | ')}`);
  }
  check(`pay: ${refusals.length} bad bounty files / contexts refused before any network call (amount mismatch, wrong recipient, award + proof rules, registry exclusions)`, badOnes.length === 0, badOnes.join(' || '));
  const nm = await runPay({ ...base, bountyContext: ctx0(), file, chain: fakeChain(), send: true, expectManifest: undefined, journalDir: jdir() });
  check('pay: --send still requires --expect-manifest for bounty files', !nm.ok && nm.lines.some((l) => /requires --expect-manifest/.test(l)));

  // pay it
  const chain = fakeChain();
  const paid = await runPay({ ...base, bountyContext: ctx0(), file, chain, send: true, journalDir: JD });
  const jr = readJournal(path.join(JD, 'bounty-b-open.jsonl'));
  check('pay: --send pays the winner the registry amount; journal payouts/bounty-<id>.jsonl records the bounty id', paid.ok && paid.sent === 1 && chain.st.paid.join() === lc(W[1]) && jr.some((e) => e.status === 'confirmed' && e.bounty === 'b-open'), paid.lines.filter((l) => /✕/.test(l)).join(' | '));
  check('B-M1: the lock file is released after the run', !fs.existsSync(path.join(JD, '.pay.lock')));
  const again = await runPay({ ...base, bountyContext: ctx0(), file, chain, send: true, journalDir: JD });
  check('pay: re-run pays nobody', again.ok && again.sent === 0 && chain.st.sends === 1);
  const LJ = jdir();
  const lost = await runPay({ ...base, bountyContext: ctx0(), file, chain, send: true, journalDir: LJ });
  const txB = chain.st.history[0].txHash;
  check('B-M2: lost journal → the matching chain transfer is NOT silently counted: the run stops and names the tx for --accept-chain-match', !lost.ok && chain.st.sends === 1 && lost.lines.some((l) => l.includes(`--accept-chain-match ${txB}`)));
  const acc = await runPay({ ...base, bountyContext: ctx0(), file, chain, send: true, journalDir: LJ, acceptChainMatch: [txB] });
  check('B-M2: with --accept-chain-match <tx> the transfer is recorded (source chain-accepted) and nothing is sent', acc.ok && acc.sent === 0 && chain.st.sends === 1 && readJournal(path.join(LJ, 'bounty-b-open.jsonl')).some((e) => e.source === 'chain-accepted' && e.txHash === txB));
  const diff = fakeChain({ history: [{ to: lc(W[1]), value: tok(1), txHash: '0x' + '3'.repeat(64), block: 5050 }] });
  const rd = await runPay({ ...base, bountyContext: ctx0(), file, chain: diff, send: true, journalDir: jdir() });
  check('pay: treasury already sent the winner a different amount after the award → refuse, nothing sent', !rd.ok && diff.st.sends === 0);

  // double pay through ANOTHER file (batch containing the same bounty), with awards not yet reconciled
  const bf = writeDoc(batch, 'batch.json');
  const { rr: rb, c: cb } = await sendWith(bf, batch, ctx0(), JD);
  check('pay: a bounty already in another bounty journal (paid by a different file) is refused before any network call', !rb.ok && cb.st.calls === 0 && rb.lines.some((l) => /b-open is already confirmed in bounty-b-open\.jsonl/.test(l)));

  // reconcile → paid
  const marked = reconcilePaid(store, JD, now);
  check('reconcile: journals mark the bounty paid in awards.json with its tx; event logged', marked.join() === 'b-open' && A()['b-open'].paid.txHash === jr.find((e) => e.status === 'confirmed').txHash && S()['b-open'].status === 'paid' && verifyEvents(store.files.events).ok);
  const after = await runPay({ ...base, bountyContext: ctx0(), file, chain: fakeChain(), journalDir: jdir() });
  check('pay: once marked paid, the bounty is refused even with a fresh journal dir and chain', !after.ok && after.lines.some((l) => /already paid/.test(l)));
  let paidMsg = ''; try { buildBountyPayout(reg, store.awards(), ['b-open']); } catch (e) { paidMsg = e.message; }
  check('payout: a paid bounty cannot be put in a new payout file; award refused too', /already paid/.test(paidMsg) && /already paid/.test((await award('b-open', 'bob', { noPr: true, replace: true })).message));
  const ex = runExport({ reg, store, users: users(), siteDir: bSite, journalDir: JD, now }).slim;
  const pb = ex.bounties.find((b) => b.id === 'b-open');
  check('site export: paid bounty shows status "paid" and the payment tx (public on chain); paidTokens updated', pb.status === 'paid' && pb.paidTx === A()['b-open'].paid.txHash && ex.paidTokens === '5000' && ex.counts.paid === 1);
  check('checkBountyPayout is pure: ok on a valid unpaid file', checkBountyPayout(buildBountyPayout(reg, store.awards(), ['b-review']), ctx0()).length === 0);

  /* B-M2: two bounties, same wallet, same amount, separate files (the reviewer's PoC) */
  {
    head = 5300;
    await award('b-twin-a', 'bob', { noPr: true }); await award('b-twin-b', 'bob', { noPr: true });
    const TJ = jdir(); const tc = fakeChain();
    const da = buildBountyPayout(reg, store.awards(), ['b-twin-a']); const db = buildBountyPayout(reg, store.awards(), ['b-twin-b']);
    const ra = await sendWith(writeDoc(da, 'twin-a.json'), da, ctx0(), TJ, { chain: tc });
    const rb2 = await sendWith(writeDoc(db, 'twin-b.json'), db, ctx0(), TJ, { chain: tc });
    const jb = readJournal(path.join(TJ, 'bounty-b-twin-b.jsonl')).filter((e) => e.status === 'confirmed');
    check('B-M2: a second equal bounty to the same wallet is really paid (2 transfers), not "recovered" from the first bounty\'s tx',
      ra.rr.ok && rb2.rr.ok && rb2.rr.sent === 1 && tc.st.sends === 2 && jb.length === 1 && jb[0].txHash !== readJournal(path.join(TJ, 'bounty-b-twin-a.jsonl')).find((e) => e.status === 'confirmed').txHash, rb2.rr.lines.filter((l) => /✕/.test(l)).join(' | '));
    // the reviewer's x→z case: an earlier, different-amount transfer recorded for another payout is not a conflict
    head = 5400;
    const okR = await award('b-merged-closed', 'bob', { noPr: true });
    const dm = buildBountyPayout(reg, store.awards(), ['b-merged-closed']);
    const rm = await sendWith(writeDoc(dm, 'mc.json'), dm, ctx0(), TJ, { chain: tc });
    check('B-M2: transfers already recorded for other payouts (other amounts) do not block a later payout to the same wallet', okR.ok && rm.rr.ok && rm.rr.sent === 1 && tc.st.sends === 3, rm.rr.lines.filter((l) => /✕/.test(l)).join(' | '));
  }

  /* B-M3 in pay: a replaced winner who was already paid blocks the payout to the new winner */
  {
    const dm = buildBountyPayout(reg, store.awards(), ['b-merged']);
    const c = fakeChain({ history: [{ to: lc(W[1]), value: tok(6000), txHash: '0x' + 'f'.repeat(64), block: 5170 }] });
    const r3 = await sendWith(writeDoc(dm, 'merged.json'), dm, ctx0(), jdir(), { chain: c });
    check('B-M3: pay refuses when an earlier (replaced) winner already received the bounty amount since the first award', !r3.rr.ok && c.st.sends === 0 && r3.rr.lines.some((l) => /earlier winner/.test(l) && l.includes(W[1])), r3.rr.lines.filter((l) => /✕/.test(l)).join(' | '));
  }

  /* B-M1: concurrent runs */
  {
    head = 5500;
    const dz = buildBountyPayout(reg, store.awards(), ['b-claimed']); const fz = writeDoc(dz, 'z.json');
    const shared = fakeChain().st; const CJ = jdir();
    const [a, b] = await Promise.all([sendWith(fz, dz, ctx0(), CJ, { chain: fakeChain({ shared, sendDelay: 30 }) }), sendWith(fz, dz, ctx0(), CJ, { chain: fakeChain({ shared, sendDelay: 30 }) })]);
    check('B-M1: two runs on the same journal directory at once → the second is refused by the lock; one transfer', shared.sends === 1 && [a, b].filter((x) => !x.rr.ok && x.rr.lines.some((l) => /another pay run is active/.test(l))).length === 1);
    const shared2 = fakeChain().st;
    const outs = await Promise.allSettled([sendWith(fz, dz, ctx0(), jdir(), { chain: fakeChain({ shared: shared2, sendDelay: 30 }) }), sendWith(fz, dz, ctx0(), jdir(), { chain: fakeChain({ shared: shared2, sendDelay: 30 }) })]);
    check('B-M1: two runs from two checkouts at once → at most one transfer (pending-nonce check + same nonce)', shared2.sends === 1 && outs.some((o) => o.status === 'rejected' || !o.value.rr.ok), outs.map((o) => o.status).join());
    const busy = fakeChain(); busy.st.mempool = 1;
    const rbz = await sendWith(fz, dz, ctx0(), jdir(), { chain: busy });
    check('B-M1: the treasury has a pending tx this run did not send (latest != pending nonce) → stop before signing', !rbz.rr.ok && busy.st.sends === 0 && rbz.rr.lines.some((l) => /pending transaction/.test(l)));
    // a transfer that appears between the initial scan and the send (another machine paid meanwhile)
    const sneaky = fakeChain(); let n = 0;
    const orig = sneaky.transfersFrom;
    sneaky.transfersFrom = async (...x) => { n++; if (n === 2) sneaky.st.history.push({ to: lc(W[1]), value: tok(7000), txHash: '0x' + 'd'.repeat(64), block: 6500 }); return orig(...x); };
    const rs = await sendWith(fz, dz, ctx0(), jdir(), { chain: sneaky });
    check('B-M1: the treasury scan is repeated right before each send; a transfer that appeared meanwhile stops the run', !rs.rr.ok && sneaky.st.sends === 0 && rs.rr.lines.some((l) => /appeared during this run/.test(l)));
    fs.mkdirSync(path.join(tmp, 'stale'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'stale', '.pay.lock'), JSON.stringify({ pid: 999999, host: os.hostname(), at: new Date().toISOString() }));
    const rst = await sendWith(fz, dz, ctx0(), path.join(tmp, 'stale'));
    check('B-M1: a stale lock (its process is gone) is taken over', rst.rr.ok && rst.rr.sent === 1);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall bounties checks passed');
process.exit(failed ? 1 : 0);
