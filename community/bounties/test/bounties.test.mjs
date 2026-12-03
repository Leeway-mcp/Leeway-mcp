// Bounties test: registry validation, read-only GitHub sync (status per issue), winner award rules (GitHub proof +
// signature-proven wallet + merged PR by that account), payout file (kind "bounty"), pay.mjs acceptance and refusals
// (amount mismatch, double pay, wrong recipient, ...), the public site export (privacy) and the /bounties command.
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
const W = Object.fromEntries([1, 2, 3, 4].map((i) => [i, privateKeyToAccount(key(0x2000 + i)).address]));
const TEAM = checksum(addr(0x7ea)); const TREAS = checksum(addr(0x7777));

/* ---------- registry ---------- */
const realRaw = JSON.parse(fs.readFileSync(path.join(BHERE, 'bounties.json'), 'utf8'));
const real = loadRegistry();
check('bounties.json loads: $LEEWAY on 4663, label "bounty", every example entry is marked PLACEHOLDER',
  real.chainId === 4663 && lc(real.token) === '0x5be29ba60b02e87e50c50b7a75b28cba204ab986' && real.label === 'bounty' && real.bounties.length > 0
  && real.bounties.every((b) => b.placeholder) && realRaw.bounties.every((b) => /PLACEHOLDER/.test(b._status)));
{
  let bad = 0;
  const muts = [
    (c) => { c.bounties[0].tokens = '999999999'; }, // above maxBountyTokens
    (c) => { c.bounties[1].id = c.bounties[0].id; },
    (c) => { c.bounties[1].issue = c.bounties[0].issue; },
    (c) => { c.token = addr(0x1111); },
    (c) => { c.chainId = 1; },
    (c) => { c.bounties[0].tokens = '0'; },
    (c) => { c.bounties[0].tokens = '1.5'; },
    (c) => { c.bounties[0].id = 'Bad Id!'; },
  ];
  for (const m of muts) { const c = structuredClone(realRaw); m(c); try { normalizeRegistry(c); } catch { bad++; } }
  check('registry validation: cap, duplicate id/issue, wrong token/chain, zero/fractional amount, bad id refused', bad === muts.length);
}

/* ---------- test registry + exclusions ---------- */
const exclFile = path.join(tmp, 'rewards-exclusions.json');
fs.writeFileSync(exclFile, JSON.stringify({ exclude: [{ address: TEAM, reason: 'team' }], treasury: TREAS }));
const regRaw = {
  ...structuredClone(realRaw), exclusionsFile: exclFile,
  bounties: [
    { id: 'b-open', issue: 11, tokens: '5000' },
    { id: 'b-claimed', issue: 12, tokens: '7000' },
    { id: 'b-review', issue: 13, tokens: '9000' },
    { id: 'b-closed', issue: 14, tokens: '1000' },
    { id: 'b-nolabel', issue: 15, tokens: '1000' },
    { id: 'b-evil', issue: 16, tokens: '2500' },
    { id: 'b-cancel', issue: 17, tokens: '3000', cancelled: true },
    { id: 'b-ph', issue: 18, tokens: '4000', _status: 'PLACEHOLDER example' },
  ],
};
const regFile = path.join(tmp, 'bounties.json'); fs.writeFileSync(regFile, JSON.stringify(regRaw));
const reg = loadRegistry(regFile);

/* ---------- fake GitHub (read-only) ---------- */
const REPO = '/repos/Leeway-mcp/Leeway-mcp';
const ghCalls = [];
const L = (...n) => n.map((name) => ({ name }));
const ISSUES = {
  11: { number: 11, title: 'Translate the docs to Russian', state: 'open', labels: L('bounty'), assignees: [] },
  12: { number: 12, title: 'Guard test for Permit2', state: 'open', labels: L('bounty', 'good first issue'), assignee: { login: 'bob' }, assignees: [{ login: 'bob' }] },
  13: { number: 13, title: 'Repro for nonce bug', state: 'open', labels: L('bounty'), assignees: [] },
  14: { number: 14, title: 'Old task', state: 'closed', labels: L('bounty'), assignees: [] },
  15: { number: 15, title: 'Not labelled', state: 'open', labels: L('enhancement'), assignees: [] },
  16: { number: 16, title: '<script>alert(1)</script> & "quotes"', state: 'open', labels: L('Bounty'), assignees: [] },
  17: { number: 17, title: 'Cancelled one', state: 'open', labels: L('bounty'), assignees: [] },
  18: { number: 18, title: 'Placeholder', state: 'open', labels: L('bounty'), assignees: [] },
  99: { number: 99, title: 'Labelled but not registered', state: 'open', labels: L('bounty'), assignees: [] },
};
const PULLS = {
  40: { number: 40, merged_at: null, user: { id: 501, login: 'alice' } },
  41: { number: 41, merged_at: '2027-01-01T00:00:00Z', user: { id: 777, login: 'mallory' } },
  42: { number: 42, merged_at: '2027-01-02T00:00:00Z', user: { id: 501, login: 'alice' } },
  44: { number: 44, merged_at: '2027-01-02T00:00:00Z', user: { id: 501, login: 'alice' } },
};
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
  m = /^\/repos\/Leeway-mcp\/Leeway-mcp\/pulls\/(\d+)$/.exec(p);
  if (m) return PULLS[m[1]] ? res(200, PULLS[m[1]]) : res(404, {});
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
} });
const users = () => qstore.participants().users;

/* ---------- sync ---------- */
const bData = path.join(tmp, 'bdata'); const bSite = path.join(tmp, 'site', 'bounties'); const JD = path.join(tmp, 'journals');
const store = openBountyStore(bData);
let clock = Date.parse('2027-01-05T00:00:00Z');
const now = () => clock;
const sync = await runSync({ reg, store, users: users(), gh, siteDir: bSite, journalDir: JD, now });
const S = () => store.state().bounties;
check('sync: open / claimed (assignee) / in-review (open PR "fixes #13") / closed / cancelled → closed / no label → unlisted',
  S()['b-open'].status === 'open' && S()['b-claimed'].status === 'claimed' && S()['b-review'].status === 'in-review' && S()['b-closed'].status === 'closed'
  && S()['b-cancel'].status === 'closed' && S()['b-nolabel'].status === 'unlisted' && S()['b-evil'].status === 'open', JSON.stringify(Object.fromEntries(Object.entries(S()).map(([k, v]) => [k, v.status]))));
check('sync: "#113" / "#1" in another PR does not match issue #13 or #11; label match is case-insensitive', S()['b-open'].status === 'open' && S()['b-evil'].status === 'open');
check('sync: labelled issue not in the registry is reported, never listed (amount only from the registry)', canonical(sync.state.unregistered) === '[99]' && !sync.slim.bounties.some((b) => b.issue === 99));
check('sync: GitHub is only read (every request is a GET to api.github.com)', ghCalls.length > 0 && ghCalls.every((c) => c.method === 'GET' && c.url.startsWith('https://api.github.com/')));
function canonical(v) { return JSON.stringify(v); }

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
check('/bounties: issue titles are HTML-escaped', r.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;') && !r.includes('<script>'));
check('/bounties: claimed / in-review / closed / unlisted / cancelled / PLACEHOLDER not listed as open; busy count shown',
  !r.includes('issues/12') && !r.includes('issues/13') && !r.includes('issues/14') && !r.includes('issues/15') && !r.includes('issues/17') && !r.includes('issues/18') && /2 more already claimed or in review/.test(r));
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
const award = (id, login, extra = {}) => awardBounty({ reg, store, users: users(), gh, chainHead, id, login, excluded, journalDir: JD, now, ...extra });
const refusals = [
  ['unknown bounty', () => award('nope', 'alice', { pr: 42 }), /not in the registry/],
  ['PLACEHOLDER bounty', () => award('b-ph', 'alice', { pr: 42 }), /PLACEHOLDER/],
  ['cancelled bounty', () => award('b-cancel', 'alice', { pr: 42 }), /cancelled/],
  ['issue without the label', () => award('b-nolabel', 'alice', { pr: 42 }), /not listed/],
  ['GitHub account not linked in the bot', () => award('b-open', 'mallory', { pr: 41 }), /not linked in the bot/],
  ['GitHub linked but no wallet', () => award('b-open', 'dave', { noPr: true }), /no wallet linked/],
  ['wallet not proven with a signature', () => award('b-open', 'carol', { noPr: true }), /not proven with a signature/],
  ['winner wallet is an excluded (team) address', () => award('b-open', 'eve', { noPr: true }), /excluded address/],
  ['no --pr and no --no-pr', () => award('b-open', 'alice'), /pass --pr/],
  ['PR not merged', () => award('b-open', 'alice', { pr: 40 }), /not merged/],
  ['PR opened by someone else', () => award('b-open', 'alice', { pr: 41 }), /opened by mallory/],
  ['PR does not exist', () => award('b-open', 'alice', { pr: 4040 }), /not found/],
  ['invalid login', () => award('b-open', 'bad login!', { pr: 42 }), /valid GitHub login/],
];
const badAwards = [];
for (const [name, fn, re] of refusals) { const x = await fn(); if (x.ok || !re.test(x.message)) badAwards.push(`${name}: ${x.message}`); }
check(`award: ${refusals.length} invalid awards refused (registry, label, GitHub proof, signature wallet, exclusions, merged PR by the winner)`, badAwards.length === 0 && !S()['b-open'].award, badAwards.join(' || '));
r = await award('b-open', 'alice', { pr: 42 });
check('award: alice (GitHub proof + signature wallet, merged PR #42 by her) → recorded with GitHub id, wallet, PR and the current block',
  r.ok && S()['b-open'].award.githubId === 501 && S()['b-open'].award.wallet === W[1] && S()['b-open'].award.pr === 42 && S()['b-open'].award.awardedBlock === 5000 && S()['b-open'].status === 'in-review');
r = await award('b-open', 'bob', { noPr: true });
check('award: a second winner is refused without --replace', !r.ok && /already has a winner/.test(r.message) && S()['b-open'].award.githubId === 501);
head = 5100;
r = await award('b-review', 'bob', { noPr: true });
check('award: --no-pr for work that is not a pull request (bob, hidden GitHub name)', r.ok && S()['b-review'].award.wallet === W[2] && S()['b-review'].award.pr === null);
check('award: every decision is in the hash-chained events log', verifyEvents(store.files.events).ok && verifyEvents(store.files.events).entries === 2);

/* ---------- payout file ---------- */
const { doc: payout, file: payoutFile } = makePayout({ reg, store, ids: ['b-open'] });
check('payout: kind "bounty", id = bounty id, one recipient = awarded wallet, amount = registry amount, meta.bounties + awardedBlock, manifest',
  payout.kind === 'bounty' && payout.id === 'b-open' && payout.recipients.length === 1 && payout.recipients[0].address === W[1] && payout.recipients[0].amount === tok(5000).toString()
  && payout.recipients[0].bounty === 'b-open' && payout.meta.bounties[0].issue === 11 && payout.meta.bounties[0].githubId === 501 && payout.meta.awardedBlock === 5000
  && payout.total === tok(5000).toString() && payout.manifest === manifestOf(payout) && validatePayout(payout).length === 0 && fs.existsSync(payoutFile));
check('pay: treasury scan for a bounty file starts at meta.awardedBlock', payoutStartBlock(payout) === 5000);
const batch = buildBountyPayout(reg, store.state(), ['b-review', 'b-open']);
check('payout: batch of two bounties → sorted, id batch-<hash>, total = sum of registry amounts, awardedBlock = earliest', /^batch-[0-9a-f]{12}$/.test(batch.id) && batch.recipients.map((x) => x.bounty).join() === 'b-open,b-review' && batch.total === tok(14_000).toString() && batch.meta.awardedBlock === 5000);
{
  let msgs = [];
  for (const ids of [['b-claimed'], ['b-ph'], ['b-cancel'], ['nope']]) { try { buildBountyPayout(reg, store.state(), ids); msgs.push('built!'); } catch (e) { msgs.push(e.message); } }
  check('payout: no winner / PLACEHOLDER / cancelled / unknown bounty refused', /no winner/.test(msgs[0]) && /PLACEHOLDER/.test(msgs[1]) && /cancelled/.test(msgs[2]) && /not in the registry/.test(msgs[3]), msgs.join(' | '));
  head = 5200;
  const ok44 = await award('b-claimed', 'alice', { pr: 44 });
  let dupMsg = ''; try { buildBountyPayout(reg, store.state(), ['b-open', 'b-claimed']); } catch (e) { dupMsg = e.message; }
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
  check('site export: no Telegram ids, no GitHub ids, no unlisted / PLACEHOLDER bounties', !/\b20[1-5]\b/.test(txt) && !txt.includes('501') && !byId['b-nolabel'] && !byId['b-ph'] && byId['b-cancel'].status === 'closed');
  const withPh = siteExport(reg, store.state(), users(), 'x', { allowPlaceholders: true });
  check('site export: PLACEHOLDER entries only with --allow-placeholders (local demo)', withPh.bounties.some((b) => b.id === 'b-ph'));
}

/* ---------- pay.mjs: kind "bounty" ---------- */
const rewardsCfg = normalizeConfig({ ...loadRewardsConfig(), treasury: TREAS, exclude: [...loadRewardsConfig().exclude, { address: TEAM, reason: 'team' }] });
function fakeChain({ address = TREAS, balance = tok(1_000_000), history = [] } = {}) {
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
      st.history.push({ to: lc(x.to), value: BigInt(x.amount), txHash: hash, block: 6000 + st.nonce }); st.txs.set(hash, { status: 'success', blockNumber: 6000 + st.nonce });
    },
    receipt: async (h) => st.txs.get(h) || null, waitReceipt: async (h) => st.txs.get(h), txKnown: async (h) => st.txs.has(h),
  };
  for (const k of Object.keys(c)) if (typeof c[k] === 'function') { const f = c[k]; c[k] = (...a) => { st.calls++; return f(...a); }; }
  return c;
}
{
  const payDir = path.join(tmp, 'pay'); fs.mkdirSync(payDir);
  const file = path.join(payDir, 'bounty-b-open.json'); fs.writeFileSync(file, stableJson(payout));
  let jn = 0; const jdir = () => path.join(tmp, 'pj', String(jn++));
  const ctx0 = () => ({ registry: reg, awards: awardsOf(store.state()), users: users() });
  const base = { config: rewardsCfg, log: () => {}, confirm: async () => payout.manifest.slice(0, 8), expectManifest: payout.manifest };
  const forge = (mut, d0 = payout) => { const d = structuredClone(d0); mut(d); d.manifest = manifestOf(d); const f = path.join(payDir, `forged-${jn++}.json`); fs.writeFileSync(f, JSON.stringify(d)); return { f, d }; };
  const sendWith = async (f, d, ctx, journalDir = jdir()) => { const c = fakeChain(); const rr = await runPay({ ...base, bountyContext: ctx, file: f, chain: c, send: true, expectManifest: d.manifest, confirm: async () => d.manifest.slice(0, 8), journalDir }); return { rr, c }; };

  const dry = await runPay({ ...base, bountyContext: ctx0(), file, chain: fakeChain(), journalDir: jdir(), expectManifest: undefined });
  check('pay: bounty payout passes the dry run (registry amount, awarded wallet = signature-proven wallet of the winning GitHub account)', dry.ok && dry.remaining === 1, dry.lines.filter((l) => /✕/.test(l)).join(' | '));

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
  check(`pay: ${refusals.length} bad bounty files / contexts refused before any network call (amount mismatch, wrong recipient, award + proof rules)`, badOnes.length === 0, badOnes.join(' || '));
  const nm = await runPay({ ...base, bountyContext: ctx0(), file, chain: fakeChain(), send: true, expectManifest: undefined, journalDir: jdir() });
  check('pay: --send still requires --expect-manifest for bounty files', !nm.ok && nm.lines.some((l) => /requires --expect-manifest/.test(l)));

  // pay it
  const chain = fakeChain();
  const paid = await runPay({ ...base, bountyContext: ctx0(), file, chain, send: true, journalDir: JD });
  const jr = readJournal(path.join(JD, 'bounty-b-open.jsonl'));
  check('pay: --send pays the winner the registry amount; journal payouts/bounty-<id>.jsonl records the bounty id', paid.ok && paid.sent === 1 && chain.st.paid.join() === lc(W[1]) && jr.some((e) => e.status === 'confirmed' && e.bounty === 'b-open'));
  const again = await runPay({ ...base, bountyContext: ctx0(), file, chain, send: true, journalDir: JD });
  const lost = await runPay({ ...base, bountyContext: ctx0(), file, chain, send: true, journalDir: jdir() });
  check('pay: re-run pays nobody; lost journal → on-chain scan from awardedBlock finds the payment', again.ok && again.sent === 0 && lost.ok && lost.sent === 0 && chain.st.sends === 1);
  const diff = fakeChain({ history: [{ to: lc(W[1]), value: tok(1), txHash: '0x' + '3'.repeat(64), block: 5050 }] });
  const rd = await runPay({ ...base, bountyContext: ctx0(), file, chain: diff, send: true, journalDir: jdir() });
  check('pay: treasury already sent the winner a different amount after the award → refuse, nothing sent', !rd.ok && diff.st.sends === 0);

  // double pay through ANOTHER file (batch containing the same bounty), with awards not yet reconciled
  const bf = path.join(payDir, 'batch.json'); fs.writeFileSync(bf, stableJson(batch));
  const ctxBefore = ctx0();
  const { rr: rb, c: cb } = await sendWith(bf, batch, ctxBefore, JD);
  check('pay: a bounty already in another bounty journal (paid by a different file) is refused before any network call', !rb.ok && cb.st.calls === 0 && rb.lines.some((l) => /b-open is already confirmed in bounty-b-open\.jsonl/.test(l)));

  // reconcile → paid
  const marked = reconcilePaid(store, JD, now);
  check('reconcile: journals mark the bounty paid with its tx; event logged', marked.join() === 'b-open' && S()['b-open'].status === 'paid' && S()['b-open'].paid.txHash === jr.find((e) => e.status === 'confirmed').txHash && verifyEvents(store.files.events).ok);
  const after = await runPay({ ...base, bountyContext: ctx0(), file, chain: fakeChain(), journalDir: jdir() });
  check('pay: once marked paid, the bounty is refused even with a fresh journal dir and chain', !after.ok && after.lines.some((l) => /already paid/.test(l)));
  let paidMsg = ''; try { buildBountyPayout(reg, store.state(), ['b-open']); } catch (e) { paidMsg = e.message; }
  check('payout: a paid bounty cannot be put in a new payout file; award refused too', /already paid/.test(paidMsg) && /already paid/.test((await award('b-open', 'bob', { noPr: true, replace: true })).message));
  const ex = runExport({ reg, store, users: users(), siteDir: bSite, journalDir: JD, now }).slim;
  const pb = ex.bounties.find((b) => b.id === 'b-open');
  check('site export: paid bounty shows status "paid" and the payment tx (public on chain); paidTokens updated', pb.status === 'paid' && pb.paidTx === S()['b-open'].paid.txHash && ex.paidTokens === '5000' && ex.counts.paid === 1);
  check('checkBountyPayout is pure: ok on a valid unpaid file', checkBountyPayout(buildBountyPayout(reg, store.state(), ['b-review']), ctx0()).length === 0);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall bounties checks passed');
process.exit(failed ? 1 : 0);
