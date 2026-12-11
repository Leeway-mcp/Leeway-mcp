// Crew Pass M4 test (offline): agent alerts, the hosted Radar relay inside the Crew service on @LeewayProBot.
// End to end with a fake Telegram and the real HTTP API: /alerts creates a feed (secret derived like the Radar bot's,
// never stored), the member's server posts signed approval_requested / radar_alert / radar_digest bodies to
// /api/crew/hook/<id>, the text reaches the member's chat and is deleted on delivery. Also: signature, replay,
// freshness, size and rate limits as in the Radar bot; pass gating (a paused pass stops delivery with one notice a day,
// unless a burn-paid period runs); the burn-to-pay path for non-members (plans launching soon; a priced plan paid by a
// burn on a fake chain; owner grants); /alerts new and revoke; delivery failures; 7-day retention; /delete removing
// the feed and queued text from every byte of crew.db; the privacy text; secrets and ids never logged.
import fs from 'node:fs';
import httpMod from 'node:http';
import path from 'node:path';
import { DEAD, TOKEN } from '../../burns/snapshot.mjs';
import { amountForCode } from '../../payments/verify-burn.mjs';
import { NOT_AN_INVESTMENT, defang, feedSecret, parsePlans, signBody } from '../../radar-bot/lib.mjs';
import { createHmac } from 'node:crypto';
import { BILLING_LIMITS, createAlertsBilling } from '../lib/alerts-billing.mjs';
import { usedTxMac } from '../../payments/verify-burn.mjs';
import { ALERT_LIMITS } from '../lib/alerts.mjs';
import { COMMANDS } from '../bot.mjs';
import { RETENTION } from '../lib/store.mjs';
import { FEED_KEY, LEDGER_KEY, OWNER, BOT_TOKEN, makeChecker, makeWorld, tmpRoot } from './m45-world.mjs';
import { ZERO } from './fixtures.mjs';

const t = makeChecker('crew agent alerts (M4)');
const { check } = t;
const DAY = 86400_000;
const envOf = (html) => ({ url: /LEEWAY_APPROVAL_WEBHOOK=(\S+)/.exec(html)?.[1], secret: /LEEWAY_APPROVAL_WEBHOOK_SECRET=([A-Za-z0-9_-]+)/.exec(html)?.[1] });
const hookPath = (url) => new URL(url).pathname;
const tick = (w, sec = 61) => { w.chain.head += Math.ceil(sec / 12); };
const approval = (w, extra = {}) => ({ type: 'approval_requested', approval: { id: `ap_${Math.random().toString(16).slice(2, 10)}`, summary: 'Pay 12 USDC to api.example.com', value_usd: 12, reasons: ['above the micro-allowance'], expires_at: new Date(w.now() + 3600_000).toISOString(), ...extra }, approve_hint: 'npx leeway-mcp approve ap_x' });
const radarAlert = (w, title = 'Spend spike') => ({ type: 'radar_alert', alert: { rule: 'spike', severity: 'warn', title, detail: 'Spent $40 in 10 minutes, 4x the usual.', seqs: [41, 42], at: new Date(w.now()).toISOString() } });
async function post(w, url, body, secret, headers = {}) {
  const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return w.req('POST', hookPath(url), { body: raw, headers: { 'x-leeway-signature': signBody(secret, raw), ...headers } });
}

/* ================= crew member: feed, end-to-end delivery ================= */
const w = await makeWorld();
const ME = 7001;
{
  const { member } = await w.crewMember(ME);
  check('setup: a crew member with an active pass', member.state === 'active' && w.store.isCrew(member));
  const health = await w.req('GET', '/api/crew/health');
  check('health says agent alerts are on', health.status === 200 && health.body.alerts === true && health.body.version === '1.2.0');

  let out = await w.say(ME, '/alerts');
  const env = envOf(out);
  check('/alerts (crew): creates a feed and shows the two env lines, "included with your Crew Pass"', /Included with your Crew Pass/.test(out) && /^https:\/\/leeway\.icu\/api\/crew\/hook\/[0-9a-f]{32}$/.test(env.url || '') && env.secret?.length === 43, out);
  check('/alerts: the secret is shown once, the bot does not store it, approve or deny stays on the member\'s server', /shown <b>once<\/b>/.test(out) && /does not store it/.test(out) && /approve or deny on your own server/.test(out));
  const feedId = hookPath(env.url).split('/').pop();
  check('the secret is the Radar bot derivation: HMAC(CREW_ALERTS_FEED_KEY, feed id + salt)', env.secret === feedSecret(Buffer.from(FEED_KEY, 'hex'), feedId, w.store.getFeed(feedId).salt));
  w.store.checkpoint();
  const dbBytes = Buffer.concat([fs.readFileSync(path.join(w.dir, 'crew.db')), fs.existsSync(path.join(w.dir, 'crew.db-wal')) ? fs.readFileSync(path.join(w.dir, 'crew.db-wal')) : Buffer.alloc(0)]);
  check('crew.db never holds the webhook secret (only the random feed id and salt)', !dbBytes.includes(Buffer.from(env.secret)) && dbBytes.includes(Buffer.from(feedId)));

  out = await w.say(ME, '/alerts');
  check('/alerts again: shows the connected feed, never the secret again', /Connected \(id <code>[0-9a-f]{8}…<\/code>/.test(out) && !out.includes(env.secret) && /\/alerts new/.test(out));

  // approval_requested end to end
  const ap = approval(w);
  let r = await post(w, env.url, ap, env.secret);
  check('POST signed approval_requested -> 202 queued (no Origin header needed: server to server)', r.status === 202 && r.body.queued === true, JSON.stringify(r.body));
  check('the hook answer has no CORS header', !('access-control-allow-origin' in r.headers));
  await w.api.flush();
  const got = w.tg.last(ME);
  check('delivered to the member\'s chat: "approval requested", amount, reason, id, and "approve or deny on your own server"', /Leeway · approval requested/.test(got) && /\(\$12\.00\)/.test(got) && /above the micro-allowance/.test(got) && got.includes(ap.approval.id) && /This bot only relays/.test(got), got);
  check('the text is deleted on delivery (outbox empty)', w.store.outboxItems().length === 0);
  r = await post(w, env.url, ap, env.secret);
  check('exact replay of the same body -> 409 duplicate', r.status === 409);

  // radar_alert with hostile text, radar_digest
  r = await post(w, env.url, radarAlert(w, '<b>Spike</b> <script>x</script>'), env.secret);
  await w.api.flush();
  check('radar_alert -> 202, delivered with every field escaped', r.status === 202 && /Leeway radar · &lt;b&gt;Spike&lt;\/b&gt; &lt;script&gt;x&lt;\/script&gt;/.test(w.tg.last(ME)) && /ledger seq 41, 42/.test(w.tg.last(ME)), w.tg.last(ME));
  const day = new Date(w.now()).toISOString().slice(0, 10);
  r = await post(w, env.url, { type: 'radar_digest', day, spent_usd: 31.5, actions: 4, approvals: { requested: 2, approved: 1, denied: 1, expired_unused: 0 }, ledger: { ok: true, entries: 44 } }, env.secret);
  await w.api.flush();
  check('radar_digest -> 202, delivered (spent, approvals, ledger intact)', r.status === 202 && /daily digest/.test(w.tg.last(ME)) && /Spent \$31\.50 in 4 action/.test(w.tg.last(ME)) && /Ledger: intact · 44 entries/.test(w.tg.last(ME)));

  // the Radar bot's body checks
  tick(w);
  r = await w.req('POST', hookPath(env.url), { body: JSON.stringify(approval(w)), headers: { 'x-leeway-signature': 'sha256=' + 'ab'.repeat(32) } });
  const unknownFeed = await post(w, 'https://leeway.icu/api/crew/hook/' + 'f'.repeat(32), approval(w), env.secret);
  const badId = await post(w, 'https://leeway.icu/api/crew/hook/not-a-feed', approval(w), env.secret);
  check('bad signature, unknown feed and malformed id all answer 401 with the same error (feed ids cannot be probed)', r.status === 401 && unknownFeed.status === 401 && badId.status === 401 && r.body.error === unknownFeed.body.error && unknownFeed.body.error === badId.body.error);
  r = await post(w, env.url, { type: 'radar_alert', alert: { title: 'old', at: new Date(w.now() - 2 * DAY).toISOString() } }, env.secret);
  check('stale radar_alert (2 days old) -> 422', r.status === 422);
  r = await post(w, env.url, { type: 'approval_requested', approval: { id: 'x', expires_at: new Date(w.now() - 1000).toISOString() } }, env.secret);
  check('expired approval request -> 422', r.status === 422);
  r = await post(w, env.url, { type: 'radar_digest', day: '2020-01-01' }, env.secret);
  check('stale digest -> 422', r.status === 422);
  r = await post(w, env.url, { type: 'transfer_funds' }, env.secret);
  check('unknown body type -> 400 (only radar_alert, radar_digest, approval_requested)', r.status === 400 && /radar_alert, radar_digest, approval_requested/.test(r.body.error));
  r = await post(w, env.url, 'not json at all', env.secret);
  check('signed non-JSON -> 400', r.status === 400);
  tick(w);
  const big = JSON.stringify({ ...approval(w), pad: 'x'.repeat(ALERT_LIMITS.maxBody) });
  r = await post(w, env.url, big, env.secret);
  check('body over 16 KB -> 413', r.status === 413);
  r = await w.req('GET', hookPath(env.url));
  check('GET on the hook -> 405', r.status === 405);

  // per-feed rate limit: 10 a minute after the signature check
  tick(w);
  const codes = [];
  for (let i = 0; i < ALERT_LIMITS.hookPerFeedMinute + 1; i++) codes.push((await post(w, env.url, approval(w), env.secret)).status);
  check('rate limit: 10 bodies a minute per feed, then 429', codes.slice(0, 10).every((c) => c === 202) && codes[10] === 429, codes.join(','));
  await w.api.flush();
  check('all accepted bodies were delivered and deleted', w.store.outboxItems().length === 0);

  // Telegram down: queued, retried; then delivered
  tick(w);
  w.tg.fail = 'down';
  r = await post(w, env.url, approval(w, { summary: 'queued while Telegram is down' }), env.secret);
  await w.api.flush();
  const queued = w.store.outboxItems();
  check('Telegram down: the text stays queued with an attempt counted', r.status === 202 && queued.length === 1 && queued[0].attempts === 1);
  out = await w.say(ME, '/alerts');
  check('/alerts shows how many alerts wait', /1 alert\(s\) waiting/.test(out));
  w.tg.fail = null;
  await w.alerts.flush();
  check('Telegram back: delivered and deleted', w.store.outboxItems().length === 0 && /queued while Telegram is down/.test(w.tg.last(ME)));

  // 7-day retention of queued text and replay hashes
  w.tg.fail = 'down';
  tick(w);
  await post(w, env.url, approval(w, { summary: 'never delivered' }), env.secret);
  await w.alerts.flush();
  w.tg.fail = null;
  check('setup: one undelivered alert text', w.store.outboxItems().length === 1);
  w.chain.advanceHours(RETENTION.alertDays * 24 - 0.9);
  const ret = w.store.runRetention();
  check(`hourly retention removes alert text before it is ${RETENTION.alertDays} days old (never kept longer)`, ret.agentAlertText === 1 && w.store.outboxItems().length === 0, JSON.stringify(ret));
  const seenBefore = w.store.db.prepare('SELECT COUNT(*) AS n FROM alert_seen').get().n;
  w.chain.advanceHours(2);
  w.store.runRetention();
  const seenAfter = w.store.db.prepare('SELECT COUNT(*) AS n FROM alert_seen').get().n;
  check('replay hashes (no text) are kept the full 7 days, then removed', seenBefore > 0 && seenAfter < seenBefore);

  // /alerts new replaces, /alerts revoke deletes
  out = await w.say(ME, '/alerts new');
  const env2 = envOf(out);
  check('/alerts new: a new feed and secret; the previous one is revoked', /previous one is revoked/.test(out) && env2.url !== env.url && env2.secret !== env.secret);
  tick(w);
  r = await post(w, env.url, approval(w), env.secret);
  const r2 = await post(w, env2.url, approval(w), env2.secret);
  check('the old feed is refused (401), the new one works (202)', r.status === 401 && r2.status === 202);
  await w.api.flush();
  out = await w.say(ME, '/alerts revoke');
  r = await post(w, env2.url, approval(w), env2.secret);
  check('/alerts revoke: feed deleted, its webhook refused', /feed deleted/.test(out) && r.status === 401 && !w.alerts.feedOf(w.store.getMemberByTg(ME)));
  check('/alerts revoke without a feed says so', /No agent alert feed/.test(await w.say(ME, '/alerts revoke')));

  // a blocked chat: queued text dropped, member marked, further bodies refused
  out = await w.say(ME, '/alerts');
  const env3 = envOf(out);
  w.tg.blockedChats.add(String(ME));
  tick(w);
  r = await post(w, env3.url, approval(w), env3.secret);
  await w.api.flush();
  check('the member blocked the bot: queued text dropped, watches paused as for Wallet Watch', r.status === 202 && w.store.outboxItems().length === 0 && !!w.store.getMemberByTg(ME).botBlockedAt);
  r = await post(w, env3.url, approval(w), env3.secret);
  check('while the bot is blocked, the hook answers 410 (nothing can be delivered)', r.status === 410);
  w.tg.blockedChats.delete(String(ME));
  await w.say(ME, '/status');
  r = await post(w, env3.url, approval(w), env3.secret);
  check('a message to the bot unblocks: bodies are accepted again', r.status === 202);
  await w.api.flush();
}

/* ================= pass gating ================= */
{
  const G = 7002;
  const { account } = await w.crewMember(G);
  const env = envOf(await w.say(G, '/alerts'));
  await w.pausePass(account);
  const m = w.store.getMemberByTg(G);
  check('setup: the pass is paused (grace ran out)', m.state === 'paused' && !w.store.isCrew(m));
  check('the "paused" pass notice says hosted agent alerts stop (no burn-payment pointer while no price is set)', w.tg.to(G).some((x) => /Crew Pass paused/.test(x.text) && /Hosted agent alerts stop;/.test(x.text) && !/burn/.test(x.text)));
  const before = w.tg.to(G).length;
  tick(w);
  let r = await post(w, env.url, approval(w), env.secret);
  await w.api.flush();
  const notices = w.tg.to(G).slice(before).filter((x) => /Agent alerts are paused/.test(x.text));
  check('paused pass: the hook answers 402 and nothing is delivered or kept', r.status === 402 && w.store.outboxItems().length === 0 && !w.tg.to(G).slice(before).some((x) => /approval requested/.test(x.text)));
  check('paused pass: the member gets one notice saying why (and that the text was not kept)', notices.length === 1 && /Crew Pass is not active/.test(notices[0].text) && /text was not kept/.test(notices[0].text) && !/\/alerts plans/.test(notices[0].text) && /run your own relay/.test(notices[0].text));
  tick(w);
  r = await post(w, env.url, approval(w), env.secret);
  await w.api.flush();
  check('a second refused body within a day: 402 again, no second notice', r.status === 402 && w.tg.to(G).slice(before).filter((x) => /Agent alerts are paused/.test(x.text)).length === 1);
  let out = await w.say(G, '/alerts');
  check('/alerts while paused: "hosted delivery is paused", the feed is kept, self-hosting offered (no burn pointer while no price is set)', /hosted delivery is paused/.test(out) && /feed is kept/.test(out) && !/pay by burning/.test(out) && /run your own relay/.test(out), out);
  out = await w.say(G, '/alerts new');
  check('/alerts new while paused makes no new feed', !/LEEWAY_APPROVAL_WEBHOOK=/.test(out) && w.store.feedOfMember(m.id)?.id === hookPath(env.url).split('/').pop());
  // queued before the pause, delivered after: dropped at delivery time
  // burn-paid (owner grant) restores delivery while paused
  out = await w.say(Number(OWNER), `/alerts grant ${G} 30`);
  check('owner /alerts grant: 30 days for beta testers, recorded in the payment ledger', /Granted 30 days/.test(out) && w.billing.verifyLedger().entries === 1);
  check('/alerts grant is owner-only', /I understand/.test(await w.say(G, `/alerts grant ${G} 30`)));
  tick(w);
  r = await post(w, env.url, approval(w, { summary: 'paid while paused' }), env.secret);
  await w.api.flush();
  check('paused pass but a burn-paid period runs: delivered', r.status === 202 && /paid while paused/.test(w.tg.last(G)));
  out = await w.say(G, '/status');
  check('/status shows agent alerts burn-paid and the feed', /Agent alerts: burn-paid until/.test(out) && /feed connected/.test(out), out);
  // pass back to active: crew again
  w.chain.transfer(ZERO, account.address, 5000);
  w.chain.advanceHours(73);
  await w.recheck();
  w.chain.head += 80; await w.recheck(); // the confirming second read, 15 minutes later (red team AO P2-2)
  check('pass active again: coverage says crew', w.alerts.coverage(w.store.getMemberByTg(G)).via === 'crew');
}

{
  // accepted while crew, still queued when the pass pauses: dropped at delivery time, with the notice
  const G2 = 7005;
  const { account } = await w.crewMember(G2);
  const env = envOf(await w.say(G2, '/alerts'));
  w.tg.fail = 'down';
  tick(w);
  const r = await post(w, env.url, approval(w, { summary: 'QUEUED-BEFORE-PAUSE' }), env.secret);
  await w.api.flush();
  w.tg.fail = null;
  check('setup: an alert accepted while crew is still queued (Telegram was down)', r.status === 202 && w.store.outboxItems().length === 1);
  await w.pausePass(account);
  await w.alerts.flush();
  check('the pass paused before delivery: the queued text is dropped, not delivered, and the member is told', w.store.outboxItems().length === 0 && !w.tg.to(G2).some((x) => /QUEUED-BEFORE-PAUSE/.test(x.text)) && w.tg.to(G2).some((x) => /Agent alerts are paused/.test(x.text)));
}

/* ================= non-members: burn-to-pay ================= */
{
  const N = 7003;
  let out = await w.say(N, '/alerts');
  check('/alerts without a pass: included with Crew Pass, or your own relay (burn-to-pay only once prices exist); no feed made', /Included with Crew Pass/.test(out) && /run your own relay/.test(out) && !/pay by burning/.test(out) && !/LEEWAY_APPROVAL_WEBHOOK=/.test(out) && !w.store.getMemberByTg(N));
  out = await w.say(N, '/alerts plans');
  check('/alerts plans (shipped plans.json): every plan "launching soon", nothing payable, no USD figure', /launching soon/.test(out) && /Nothing can be paid now/.test(out) && !/\$\d/.test(out) && /Crew members get the hosted relay included/.test(out));
  out = await w.say(N, '/alerts pay');
  check('/alerts pay while prices are null: refused, "do not burn anything"', /launching soon/.test(out) && /do not burn anything/i.test(out));
  out = await w.say(N, `/alerts verify 0x${'a'.repeat(64)}`);
  check('/alerts verify while prices are null: refused', /launching soon/.test(out));
}
{
  // a priced plan, paid by a burn on a fake Robinhood Chain
  const priced = parsePlans({ plans: [{ id: 'month', name: 'Agent alerts, 30 days', periodDays: 30, priceTokens: 1000, maxPeriodsPerPayment: 3 }], payment: { minConfirmations: 20, codeTtlHours: 24, claimGraceDays: 7, maxTxAgeDays: 8 }, launched: true, hostedBy: 'crew' });
  const word = (h) => '0x' + h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  const burnChain = { head: 5000, txs: new Map(), times: new Map() };
  const rpcFetch = async (_u, init) => {
    const { method, params } = JSON.parse(init.body);
    const ok = (result) => ({ status: 200, json: async () => ({ result }) });
    if (method === 'eth_chainId') return ok('0x1237');
    if (method === 'eth_blockNumber') return ok('0x' + burnChain.head.toString(16));
    if (method === 'eth_getTransactionReceipt') return ok(burnChain.txs.get(params[0]) || null);
    if (method === 'eth_getBlockByNumber') return ok({ timestamp: '0x' + (burnChain.times.get(params[0]) ?? 0).toString(16) });
    return { status: 200, json: async () => ({ error: { message: 'no' } }) };
  };
  const p = await makeWorld({ dir: tmpRoot(), plans: priced, rpcFetch });
  const N = 7004;
  let out = await p.say(N, '/alerts pay month');
  const code = Number(/payment code: <code>(\d{6})<\/code>/.exec(out)?.[1]);
  check('/alerts pay (priced): a 6-digit code and the exact amount to burn to 0x…dEaD', Number.isInteger(code) && out.includes(`1000.${String(code).padStart(6, '0')}`) && out.includes(DEAD) && /\/alerts verify/.test(out), out);
  const tx = '0x' + 'b7'.repeat(32);
  const amount = amountForCode(priced.plans[0].priceWei, code);
  burnChain.txs.set(tx, { transactionHash: tx, status: '0x1', blockNumber: '0xfa0', logs: [{ address: TOKEN, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', word('0x' + '11'.repeat(20)), word(DEAD)], data: word(amount.toString(16)) }] });
  burnChain.times.set('0xfa0', Math.floor(p.now() / 1000) + 30);
  out = await p.say(N, `/alerts verify ${tx}`);
  check('/alerts verify: the burn is checked on chain and 30 days are paid', /Payment accepted/.test(out) && /paid until/.test(out), out);
  out = await p.say(N, `/alerts verify ${tx}`);
  check('the same transaction is never accepted twice', /already used|no open payment code/i.test(out), out);
  out = await p.say(N, '/alerts');
  const env = envOf(out);
  check('a burn-paid non-member gets a feed ("Burn-paid")', /Burn-paid/.test(out) && !!env.secret, out);
  const r = await post(p, env.url, approval(p, { summary: 'non-member alert' }), env.secret);
  await p.api.flush();
  check('burn-paid non-member: delivered', r.status === 202 && /non-member alert/.test(p.tg.last(N)));
  check('the payment record is hash-chained and verifies', p.billing.verifyLedger().ok && p.billing.verifyLedger().entries === 1 && p.billing.keyed);
  // /delete: feed, queued text and open codes go; the payment record stays (documented)
  p.tg.fail = 'down';
  const q = await post(p, env.url, approval(p, { summary: 'SECRET-QUEUED-TEXT-zz9' }), env.secret);
  await p.api.flush();
  p.tg.fail = null;
  check('setup: one alert text queued for the member', q.status === 202 && p.store.outboxItems().length === 1);
  await p.say(N, '/delete');
  out = await p.say(N, '/delete confirm');
  const feedId = hookPath(env.url).split('/').pop();
  check('/delete: the feed and the queued alert text are gone at once', /agent alert feed/.test(out) && !p.store.getFeed(feedId) && p.store.outboxItems().length === 0);
  p.store.checkpoint();
  const bytes = Buffer.concat([fs.readFileSync(path.join(p.dir, 'crew.db')), fs.existsSync(path.join(p.dir, 'crew.db-wal')) ? fs.readFileSync(path.join(p.dir, 'crew.db-wal')) : Buffer.alloc(0)]);
  check('/delete: no byte of the feed id, the alert text or the Telegram id is left in crew.db or its WAL', !bytes.includes(Buffer.from(feedId)) && !bytes.includes(Buffer.from('SECRET-QUEUED-TEXT-zz9')) && !bytes.includes(Buffer.from(String(N))));
  const rr = await post(p, env.url, approval(p), env.secret);
  check('after /delete the old webhook is refused (401)', rr.status === 401);
  check('the burn payment record is kept (it is the record of a payment; privacy.html says so)', fs.readFileSync(p.billing.files.subs, 'utf8').includes(`"userId":"${N}"`));
  await p.close();
}

/* ================= the Radar launch switch in the front door (radar/launch-ready) ================= */
{
  const word = (h) => '0x' + h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  const TRANSFER_SIG = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const E18 = 10n ** 18n;
  const burnChain = { head: 5000, txs: new Map(), times: new Map() };
  const rpcFetch = async (_u, init) => {
    const { method, params } = JSON.parse(init.body);
    const ok = (result) => ({ status: 200, json: async () => ({ result }) });
    if (method === 'eth_chainId') return ok('0x1237');
    if (method === 'eth_blockNumber') return ok('0x' + burnChain.head.toString(16));
    if (method === 'eth_getTransactionReceipt') return ok(burnChain.txs.get(params[0]) || null);
    if (method === 'eth_getBlockByNumber') return ok({ timestamp: '0x' + (burnChain.times.get(params[0]) ?? 0).toString(16) });
    return { status: 200, json: async () => ({ error: { message: 'no' } }) };
  };
  let blk = 4000;
  const burn = (tx, amountWei, timeMs) => { blk++; const b = '0x' + blk.toString(16); burnChain.txs.set(tx, { transactionHash: tx, status: '0x1', blockNumber: b, logs: [{ address: TOKEN, topics: [TRANSFER_SIG, word('0x' + '22'.repeat(20)), word(DEAD)], data: word(amountWei.toString(16)) }] }); burnChain.times.set(b, Math.floor(timeMs / 1000)); };
  const plansOf = (price, top = {}) => parsePlans({ plans: [{ id: 'month', name: 'Agent alerts, 30 days', periodDays: 30, priceTokens: price, maxPeriodsPerPayment: 3 }], payment: { minConfirmations: 20, codeTtlHours: 24, claimGraceDays: 7, maxTxAgeDays: 8 }, launched: true, hostedBy: 'crew', ...top });
  const seq = []; const randomCode = () => (seq.length ? seq.shift() : 424_242);
  const dir = tmpRoot();
  const mk = (plans) => makeWorld({ dir, dbFile: path.join(dir, 'crew.db'), plans, rpcFetch, randomCode, launched: () => false });

  // Crew Pass not launched, Radar switch on: /alerts sells, nothing else of Crew Pass opens
  let p = await mk(plansOf(1000));
  const N = 7301;
  let out = await p.say(N, '/alerts plans');
  check('Crew Pass not launched + Radar on: /alerts plans answers with the price and "not an investment"', /1,000 \$LEEWAY burned per 30 days/.test(out) && /not an investment/.test(out), out);
  out = await p.say(N, '/alerts');
  check('Crew Pass not launched: /alerts says "Included with Crew Pass (coming soon)", never a /crew join hint', /Included with Crew Pass \(coming soon\)/.test(out) && /pay by burning/.test(out), out);
  seq.push(313_131);
  out = await p.say(N, '/alerts pay month');
  check('Crew Pass not launched + Radar on: /alerts pay gives a code and the exact amount', /payment code: <code>313131<\/code>/.test(out) && out.includes('1000.313131'), out);
  check('the code records its quote (price, period, max periods)', (() => { const c = p.store.payCodesOf(N)[0]; return c.priceWei === (1000n * E18).toString() && c.periodDays === 30 && c.maxPeriods === 3; })());
  out = await p.say(N, '/delete');
  check('/delete with an open payment code warns that a burn made for it must be verified first', /open agent alerts payment code/.test(out) && /\/alerts verify/.test(out), out);
  out = await p.say(N, '/crew');
  check('Crew Pass not launched: /crew still answers "coming soon" for that account', /coming soon/i.test(out) && !/join/i.test(out.replace(/coming soon/gi, '')), out);
  const tx1 = '0x' + 'c1'.repeat(32);
  burn(tx1, amountForCode(1000n * E18, 313_131), p.now() + 30_000);
  p.chain.advanceHours(1);
  out = await p.say(N, `/alerts verify ${tx1}`);
  check('burn verified: 30 days paid, payer shown', /Payment accepted/.test(out) && /\+30 days/.test(out) && /0x2222/.test(out), out);
  out = await p.say(N, '/alerts');
  check('a burn-paid account gets its feed before the Crew Pass launch', /LEEWAY_APPROVAL_WEBHOOK=/.test(out) && /Burn-paid/.test(out), out);
  out = await p.say(N, '/crew');
  const out2 = await p.say(N, '/watch 0x' + '33'.repeat(20));
  check('a burn-paid member row does not open Crew Pass early: /crew and /watch still "coming soon"', /coming soon/i.test(out) && /coming soon/i.test(out2), `${out} | ${out2}`);
  out = await p.say(N, '/delete');
  check('a burn-paid account can always reach /delete before the launch', /delete confirm/.test(out), out);

  // a used code stays reserved until its claim window ends
  seq.push(313_131, 515_151);
  out = await p.say(7302, '/alerts pay month');
  check('a used code is not handed out again while its claim window is open (the next user gets other digits)', /515151/.test(out) && !/313131/.test(out), out);
  const tx2 = '0x' + 'c2'.repeat(32);
  burn(tx2, amountForCode(1000n * E18, 313_131), p.now() + 30_000); // N's wallet sends the same amount again
  p.chain.advanceHours(1);
  out = await p.say(7302, `/alerts verify ${tx2}`);
  check('a repeat burn carrying a used code cannot be claimed by another user', /Not accepted/.test(out) && /does not end with your payment code/.test(out), out);

  // the price is raised, then the switch goes off: burns made for issued codes are honoured at their quote
  seq.push(717_171);
  await p.say(7303, '/alerts pay month');
  const tx3 = '0x' + 'c3'.repeat(32);
  burn(tx3, amountForCode(1000n * E18, 717_171), p.now() + 30_000);
  await p.close();
  p = await mk(plansOf(1500));
  p.chain.advanceHours(1);
  out = await p.say(7303, `/alerts verify ${tx3}`);
  check('price raised after the burn: the burn made at the quoted price is accepted (one period)', /Payment accepted/.test(out) && /\+30 days/.test(out), out);
  seq.push(818_181);
  await p.say(7304, '/alerts pay month');
  const c4 = p.store.payCodesOf(7304)[0];
  check('/alerts pay after a price change quotes the new price', c4.priceWei === (1500n * E18).toString());
  const tx4 = '0x' + 'c4'.repeat(32);
  burn(tx4, amountForCode(1500n * E18, 818_181), p.now() + 30_000);
  await p.close();
  p = await mk(plansOf(1500, { launched: false }));
  p.chain.advanceHours(1);
  out = await p.say(7304, `/alerts verify ${tx4}`);
  check('switch turned off after the burn: still accepted at its quote; the account keeps /alerts', /Payment accepted/.test(out), out);
  out = await p.say(7305, '/alerts plans');
  check('switch off: a new account gets "coming soon" for /alerts before the Crew Pass launch', /coming soon/i.test(out) && !/1,500/.test(out), out);
  check('switch off: no new code for anyone', /launching soon/.test(p.billing.pay({ tgUserId: '7306', chatId: '7306' }, 'month')) && p.store.payCodesOf(7306).length === 0);
  await p.close();

  // one seller per plans.json: "hostedBy": "radar-bot" means the crew service sells nothing
  p = await mk(plansOf(1000, { hostedBy: 'radar-bot' }));
  check('hostedBy radar-bot: the crew service sells nothing (one burn can never pay in two services)', !p.billing.onSale() && /not sold in this bot/.test(p.billing.pay({ tgUserId: '7307', chatId: '7307' }, 'month')) && p.store.payCodesOf(7307).length === 0);
  await p.close();
}
{
  // a crew.db from before quotes: the new columns are added at open; an old code is read with no quote
  const { DatabaseSync } = await import('node:sqlite');
  const dir = tmpRoot(); const file = path.join(dir, 'crew.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE alert_pay_codes(id INTEGER PRIMARY KEY, code INTEGER NOT NULL, tg_user_id TEXT NOT NULL, chat_id TEXT NOT NULL, plan TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, claim_until INTEGER NOT NULL, used_tx TEXT)');
  db.prepare('INSERT INTO alert_pay_codes(code, tg_user_id, chat_id, plan, issued_at, expires_at, claim_until) VALUES (?, ?, ?, ?, ?, ?, ?)').run(121212, '7401', '7401', 'month', 1, 2, 9e15);
  db.close();
  const p = await makeWorld({ dir, dbFile: file });
  const c = p.store.payCodesOf(7401)[0];
  check('an older crew.db gets the quote columns at open; its codes read with no quote (current plan, only while on sale)', c && c.code === 121212 && c.priceWei === null && c.periodDays === null && p.store.reservedPayCodes(10).has(121212));
  await p.close();
}

/* ================= texts, privacy, logs ================= */
{
  const out = await w.say(ME, '/privacy');
  check('/privacy: agent alerts (feed id and salt, text deleted on delivery, at most 7 days, hashes 7 days, no server address), the burn record, profiles public by design', /Agent alerts: a random feed id and salt/.test(out) && /webhook secret is never stored/.test(out) && /kept at most 7 days/.test(out) && /hashes of received bodies/.test(out) && /Never your server address/.test(out) && /burn payment record/.test(out) && /Agent profiles are public by design/.test(out));
  const help = await w.say(ME, '/help');
  check('/help lists /alerts and /profile', /\/alerts/.test(help) && /\/profile/.test(help));
  const botMd = fs.readFileSync(path.join(import.meta.dirname, '../../../docs/telegram/BOT.md'), 'utf8');
  const menu = (/```\r?\n(crew - [\s\S]*?)```/.exec(botMd)?.[1] || '').trim().split(/\r?\n/).map((l) => `/${l.split(' - ')[0]}`);
  check('docs/telegram/BOT.md: the BotFather command list equals the bot menu (COMMANDS), /alerts included', menu.join(' ') === COMMANDS.join(' ') && /\| `\/alerts` \|/.test(botMd) && /\| `\/profile` \|/.test(botMd), menu.join(' '));
  const privacyHtml = fs.readFileSync(path.join(import.meta.dirname, '../../../site/privacy.html'), 'utf8');
  const privacyMd = fs.readFileSync(path.join(import.meta.dirname, '../../../PRIVACY.md'), 'utf8');
  for (const [name, text] of [['privacy.html', privacyHtml], ['PRIVACY.md', privacyMd]]) {
    check(`${name}: an agent alerts section that matches the code (secret not stored, text deleted on delivery, 7 days, hashes, burn record kept, /delete)`, /Agent alerts/.test(text) && /secret is never stored/.test(text) && /deleted as soon as Telegram accepts it/.test(text) && /at most 7 days/.test(text) && /hashes/.test(text) && /payment record/.test(text));
  }
  const logs = w.logs.join('\n');
  check('logs never contain the bot token, a webhook secret, a Telegram id or alert text', !logs.includes(BOT_TOKEN) && !logs.includes('CREW-M45') && !/700[1-4]/.test(logs) && !/approval requested|Pay 12 USDC/.test(logs), logs.slice(0, 300));
}

/* ================= webhook hardening (red team L) ================= */
{
  const h = await makeWorld({ dir: tmpRoot() });
  const { member } = await h.crewMember(7101);
  const feed = h.alerts.connect(member);
  const good = (sum = 'pay 5 USDC') => { const b = JSON.stringify(approval(h, { summary: sum })); return { body: b, headers: { 'x-leeway-signature': signBody(feed.secret, b) } }; };
  const call = (ip, x, url = `/api/crew/hook/${feed.id}`) => h.alerts.handleWebhook({ method: 'POST', url, headers: x.headers || {}, body: x.body, ip });
  // junk from many addresses of one IPv6 /64, and from many networks, never blocks a valid feed elsewhere
  for (let i = 0; i < 1300; i++) call(`2001:db8:1:2::${i.toString(16)}`, { body: '{}' }, `/api/crew/hook/${'0'.repeat(32)}`);
  let r = call('198.51.100.7', good());
  check('1,300 unsigned requests from one IPv6 /64 never block a valid signed body from another network', r.status === 202, JSON.stringify(r.body));
  r = call('2001:db8:1:2::ffff', good());
  check('the /64 that sent bad signatures is refused (429), whatever the address inside it', r.status === 429);
  for (let n = 0; n < 1300; n++) call(`10.${(n >> 8) & 255}.${n & 255}.9`, { body: '{}', headers: { 'x-leeway-signature': 'sha256=' + 'ab'.repeat(32) } });
  r = call('203.0.113.50', good('after a distributed flood'));
  check('a distributed flood of bad signatures (1,300 networks) still never blocks a valid feed', r.status === 202, JSON.stringify(r.body));
  r = call('192.0.2.200', { body: '{}', headers: { 'x-leeway-signature': 'sha256=' + 'cd'.repeat(32) } });
  r = call('192.0.2.201', { body: '{}', headers: { 'x-leeway-signature': 'sha256=' + 'cd'.repeat(32) } });
  r = call('192.0.2.202', { body: '{}', headers: { 'x-leeway-signature': 'sha256=' + 'cd'.repeat(32) } });
  r = call('192.0.2.203', good());
  check('during a global flood a network is refused after a few bad signatures (IPv4 grouped by /24)', r.status === 429);
  check('preCheck runs on headers alone (path, method, network limits, feed lookup)', h.alerts.preCheck({ method: 'GET', url: `/api/crew/hook/${feed.id}`, ip: '198.51.100.8' }).status === 405 && h.alerts.preCheck({ method: 'POST', url: `/api/crew/hook/${'e'.repeat(32)}`, ip: '198.51.100.9' }).status === 401 && h.alerts.preCheck({ method: 'POST', url: `/api/crew/hook/${feed.id}`, ip: '198.51.100.10' }).ok === true);
  // the HTTP server answers an unknown feed before reading a large body
  const big = await new Promise((resolve) => {
    const http = httpMod;
    const rq = http.request(`${h.base}/api/crew/hook/${'a'.repeat(32)}`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': 10_000_000 } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    rq.on('error', () => resolve('error'));
    rq.write('x'.repeat(1024)); // the rest never comes: the answer must not wait for it
  });
  check('HTTP: an unknown feed is answered (401) from the headers, without waiting for a 10 MB body', big === 401, String(big));
  // merchant text in the chat is defanged
  await h.alerts.flush();
  const sum = 'Merchant "Support at https://evil.example.com, DM @fake_help, t.me/fakehelp"';
  r = call('198.51.100.7', good(sum));
  await h.alerts.flush();
  const txt = h.tg.last(7101);
  check('relayed merchant text is defanged (no live URL, domain, t.me link or @mention) and carries the merchant note', r.status === 202 && !/https:\/\/|evil\.example|t\.me\/|@fake_help/.test(txt) && /hxxps/.test(txt) && /never follow links in them/.test(txt), txt);
  // the keyed payment ledger
  await h.say(Number(OWNER), '/alerts grant 7101 3');
  const subs = h.billing.files.subs;
  const line = JSON.parse(fs.readFileSync(subs, 'utf8').trim().split('\n').at(-1));
  const { hashOf } = await import('../../contest/lib.mjs');
  const forged = { ...line, until: new Date(h.now() + 3650 * DAY).toISOString() }; delete forged.hash; forged.hash = hashOf(forged);
  fs.writeFileSync(subs, `${JSON.stringify(forged)}\n`);
  check('the payment ledger is keyed (HMAC with CREW_LEDGER_KEY): an entry rewritten with a recomputed plain hash fails', h.billing.keyed && !h.billing.verifyLedger().ok);
  const { createAlertsBilling, ledgerKeyOf } = await import('../lib/alerts-billing.mjs');
  let refused = '';
  try { createAlertsBilling({ store: h.store, dataDir: h.dir, ledgerKey: 'ef'.repeat(32) }); } catch (e) { refused = e.message; }
  check('the service refuses to start on a ledger that fails verification', /fails verification/.test(refused));
  check('CREW_LEDGER_KEY must be 64+ hex characters', (() => { try { ledgerKeyOf('short'); return false; } catch { return true; } })() && ledgerKeyOf('') === null);
  const { ownerIdOf } = await import('../server.mjs');
  check('CREW_OWNER_ID is trimmed and must be 1 to 15 digits', ownerIdOf(' 4242 ') === '4242' && ownerIdOf('42a') === '' && ownerIdOf('@owner') === '' && ownerIdOf('') === '');
  await h.close();
}

/* ================= red team AP: burn-to-pay hardening ================= */
{
  const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const word = (h) => '0x' + h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  const plan = (o = {}, pay = {}) => parsePlans({ plans: [{ id: 'month', name: 'Agent alerts, 30 days', periodDays: 30, priceTokens: 1000, maxPeriodsPerPayment: 3 }], payment: { minConfirmations: 20, codeTtlHours: 24, claimGraceDays: 7, maxTxAgeDays: 8, ...pay }, launched: true, hostedBy: 'crew', ...o });
  const holder = { p: plan() };
  const plans = new Proxy({}, { get: (_o, k) => holder.p[k] });
  const bc = { head: 5000, txs: new Map(), times: new Map(), mode: 'ok', blk: 4000 };
  const rpcFetch = async (_u, init) => {
    const { method, params } = JSON.parse(init.body);
    if (bc.mode === 'hang') return new Promise(() => {});
    const ok = (result) => ({ status: 200, json: async () => ({ result }) });
    if (method === 'eth_chainId') return ok('0x1237');
    if (method === 'eth_blockNumber') return ok('0x' + bc.head.toString(16));
    if (method === 'eth_getTransactionReceipt') return ok(bc.txs.get(params[0]) || null);
    if (method === 'eth_getBlockByNumber') return ok(bc.times.has(params[0]) ? { timestamp: '0x' + bc.times.get(params[0]).toString(16) } : null);
    return { status: 200, json: async () => ({ error: { message: 'no' } }) };
  };
  const burn = (tx, amountWei, timeMs, from = '0x' + '11'.repeat(20)) => { const b = '0x' + (++bc.blk).toString(16); bc.txs.set(tx, { transactionHash: tx, status: '0x1', blockNumber: b, logs: [{ address: TOKEN, topics: [TRANSFER, word(from), word(DEAD)], data: word(amountWei.toString(16)) }] }); bc.times.set(b, Math.floor(timeMs / 1000)); };
  const tx = (n) => '0x' + n.toString(16).padStart(64, '0');
  const price = 1000n * 10n ** 18n;
  const seq = []; const randomCode = () => (seq.length ? seq.shift() : 100_001 + Math.floor(Math.random() * 800_000) * 1 + 1);
  const alarms = []; const sent = [];
  const dir = tmpRoot();
  const p = await makeWorld({ dir, dbFile: path.join(dir, 'crew.db'), plans, rpcFetch, randomCode, billingOptions: { alarm: (x) => alarms.push(x) } });
  const codeOf = (out) => Number(/payment code: <code>(\d{6})<\/code>/.exec(out)?.[1]);
  const V = async (u, h) => { p.chain.advanceHours(0.2); return p.say(u, `/alerts verify ${h}`); };

  // AP-5: codes never end in 0; /delete keeps the digits reserved; a burn may predate its code by 5 s at most
  seq.push(4200, 4210, 4201);
  let out = await p.say(8601, '/alerts pay month');
  check('AP-5: payment codes never end in 0 (a rounded amount cannot hit another person\'s code)', codeOf(out) === 4201, out.slice(0, 200));
  check('AP-4: the pay message warns that wallets may round the decimals, and says instructions only come from /alerts pay', /Check all 6 decimals/.test(out) && /round/.test(out) && /only ever come from \/alerts pay/.test(out));
  burn(tx(1), amountForCode(price, 4201) - 1n * 10n ** 12n + 0n, p.now() + 5_000); // 1000.004200: a wallet that rounded
  out = await V(8601, tx(1));
  check('AP-4: a burn that does not carry the code: refused, with a clear next step (the owner can check and add days)', /does not end with your payment code/.test(out) && /community chat/.test(out) && /add the paid days/.test(out), out);
  await p.say(8601, '/delete'); await p.say(8601, '/delete confirm');
  check('AP-5: /delete removes the Telegram id from the code but keeps its digits reserved until the claim window ends', p.store.payCodesOf('8601').length === 0 && p.store.reservedPayCodes(p.now()).has(4201));
  seq.push(4201, 4202);
  out = await p.say(8602, '/alerts pay month');
  check('AP-5: ...so nobody is given those digits meanwhile', codeOf(out) === 4202, String(codeOf(out)));
  burn(tx(2), amountForCode(price, 4202), p.now() - 30_000);
  out = await V(8602, tx(2));
  check('AP-5: a burn mined 30 s before the code was issued is refused (only 5 s of clock skew allowed)', /before your payment code was issued/.test(out), out);
  // I-6 overpay, I-5 crew notice
  seq.push(4203); await p.say(8603, '/alerts pay month');
  burn(tx(3), price * 5n + 4203n * 10n ** 12n, p.now() + 5_000);
  out = await V(8603, tx(3));
  check('AP I-6: a burn above the most one payment buys says so (3 of 5 periods credited)', /Payment accepted/.test(out) && /\+90 days/.test(out) && /more than 3 periods/.test(out), out);
  await p.crewMember(8604);
  out = await p.say(8604, '/alerts pay month');
  check('AP I-5: a crew member who asks to pay is told agent alerts are already included', /active Crew Pass: agent alerts are already included/.test(out));
  // AP-10: every status with a price says what a burn is
  check('AP-10: /alerts status lines with a price or a period carry the not-an-investment line', p.billing.statusLines('8603').includes(NOT_AN_INVESTMENT) && p.billing.statusLines('8602').includes(NOT_AN_INVESTMENT));
  // AP-8: a code issued with a long claim window is honoured after the owner shortens maxTxAgeDays
  holder.p = plan({}, { codeTtlHours: 168, claimGraceDays: 30, maxTxAgeDays: 40 });
  seq.push(4204); await p.say(8605, '/alerts pay month');
  burn(tx(4), amountForCode(price, 4204), p.now() + 5_000);
  p.chain.advanceHours(24 * 12);
  holder.p = plan();
  out = await V(8605, tx(4));
  check('AP-8: a burn inside its code\'s claim window is never "too old" after the configured maximum is lowered', /Payment accepted/.test(out), out);
  // AP-2: an edited quote in crew.db buys nothing
  seq.push(4205); out = await p.say(8606, '/alerts pay month');
  p.store.db.prepare('UPDATE alert_pay_codes SET price_wei = ?, period_days = ?, max_periods = ? WHERE code = ?').run((10n ** 18n).toString(), 3650, 100, 4205);
  burn(tx(5), amountForCode(10n ** 18n, 4205) * 100n, p.now() + 5_000);
  out = await V(8606, tx(5));
  check('AP-2: a payment code whose quote was edited in crew.db is refused (MAC from CREW_LEDGER_KEY)', !/Payment accepted/.test(out) && p.billing.activeUntil('8606') === 0, out);
  seq.push(4206); await p.say(8607, '/alerts pay month');
  p.store.db.prepare('UPDATE alert_pay_codes SET price_wei = ? WHERE code = ?').run('1000', 4206);
  check('AP-2: a quote outside the plans.json bounds (price below 1 token) is refused even before the MAC', p.billing.statusLines('8607').every((l) => !/per period/.test(l)));
  // AP-1: a hanging RPC: /alerts verify answers "checking" and sends the result later; a global bucket exists
  const later = [];
  const b2 = createAlertsBilling({ store: p.store, dataDir: tmpRoot(), now: p.now, log: () => {}, ledgerKey: LEDGER_KEY, plans, rpcFetch, rpcUrl: 'http://rpc.test', randomCode, waitMs: 60, rpcOptions: { timeoutMs: 200, retries429: 0 }, send: async (chat, text) => { later.push([chat, text]); } });
  seq.push(4207); b2.pay({ tgUserId: '8608', chatId: '8608' }, 'month');
  bc.mode = 'hang';
  const t0 = Date.now();
  out = await b2.verify({ tgUserId: '8608', chatId: '8608' }, tx(6));
  check('AP-1: with a hanging RPC, /alerts verify answers at once that the check goes on', /Checking your burn/.test(out) && Date.now() - t0 < 2000, out);
  await new Promise((r) => setTimeout(r, 600));
  check('AP-1: ...and the result follows as a message when the RPC calls time out (nothing used up)', later.length === 1 && later[0][0] === '8608' && /could not read Robinhood Chain/.test(later[0][1]) && /stays valid/.test(later[0][1]), JSON.stringify(later));
  bc.mode = 'ok';
  check('AP-1: a global verify bucket (60 a minute for everyone) and at most 2 chain checks at once', BILLING_LIMITS.verifyAll.max === 60 && BILLING_LIMITS.verifyConcurrency === 2 && BILLING_LIMITS.rpc.timeoutMs === 8000 && BILLING_LIMITS.rpc.retries429 === 1);
  let refusedAll = 0;
  for (let i = 0; i < 70; i++) { const u = String(8700 + i); b2.pay({ tgUserId: u, chatId: u }, 'month'); const r = await b2.verify({ tgUserId: u, chatId: u }, tx(900 + i)); if (/Many payment checks/.test(r)) refusedAll++; }
  check('AP-1: past 60 checks a minute from many accounts, further checks are refused for a while', refusedAll >= 9, String(refusedAll));
  // AP-2: the start-up repair: only authentic records, re-read on chain, owner told
  await p.close();
  const usedFile = path.join(dir, 'alerts-billing', 'used-txs.jsonl');
  const usedKey = createHmac('sha256', Buffer.from(LEDGER_KEY, 'hex')).update('leeway-used-tx-key-v1').digest();
  const rec = (h, extra) => { const r = { userId: '8610', plan: 'month', code: 4301, priceWei: price.toString(), periodDays: 30, maxPeriods: 3, periods: 1, days: 30, amount: amountForCode(price, 4301).toString(), from: '0x' + '11'.repeat(20), ...extra, tx: h, at: new Date(p.now()).toISOString() }; r.mac = usedTxMac(usedKey, r); return r; };
  burn(tx(10), amountForCode(price, 4301), p.now() - 3600_000);
  burn(tx(11), amountForCode(price, 4302), p.now() - 3600_000);
  fs.appendFileSync(usedFile, [JSON.stringify(rec(tx(10))), JSON.stringify(rec(tx(11), { userId: '8611', code: 4302, periods: 3, days: 90, amount: (price * 3n + 4302n * 10n ** 12n).toString() })), JSON.stringify({ tx: tx(12), userId: '8612', plan: 'month', periods: 100, days: 3650, amount: '1' })].join('\n') + '\n');
  alarms.length = 0;
  const p2 = await makeWorld({ dir, dbFile: path.join(dir, 'crew.db'), plans, rpcFetch, randomCode, billingOptions: { alarm: (x) => alarms.push(x) } });
  const rep = await p2.billing.ready;
  check('AP-2: a crash between "used" and "ledger" is repaired after the burn is read again on chain and matches', rep.repaired === 1 && p2.billing.activeUntil('8610') > p2.now() && p2.billing.verifyLedger().ok, JSON.stringify(rep));
  check('AP-2: a record that does not match its burn (3 periods claimed for 1) is not repaired; the owner is told', p2.billing.activeUntil('8611') === 0 && alarms.some((a) => /does not match its burn/.test(a)));
  check('AP-2: a line written without the key (no MAC) never becomes a paid period; the owner is told', p2.billing.activeUntil('8612') === 0 && alarms.some((a) => /no valid MAC/.test(a)) && !alarms.some((a) => /0x[0-9a-f]{40}/i.test(a)), alarms.join(' | '));
  // AP-3: the reconcile script lists what a restored backup lacks (read-only)
  const { readRecord, onlyIn } = await import('../scripts/reconcile-payments.mjs');
  const backupDir = tmpRoot(); fs.mkdirSync(path.join(backupDir, 'alerts-billing'), { recursive: true });
  for (const f of ['subscriptions.jsonl']) fs.copyFileSync(path.join(dir, 'alerts-billing', f), path.join(backupDir, 'alerts-billing', f));
  fs.writeFileSync(path.join(backupDir, 'alerts-billing', 'used-txs.jsonl'), fs.readFileSync(usedFile, 'utf8').split('\n').filter((l) => l.includes(tx(10))).join('\n') + '\n');
  const key = Buffer.from(LEDGER_KEY, 'hex');
  const live = readRecord(dir, key); const restored = readRecord(backupDir, key);
  const extra = onlyIn(live, restored);
  check('AP-3: reconcile: the live record verifies, and the payments missing from a restored copy are listed (authentic ones flagged)', live.ledger.ok && extra.some((x) => x.tx === tx(11)) && extra.find((x) => x.tx === tx(12))?.authentic === false && live.unauthentic.length === 1, JSON.stringify(extra.map((x) => [x.tx.slice(-4), x.authentic])));
  await p2.close();
  // AP-6: relayed merchant text never carries a full address
  const LOOK = '0x0000000071727De22E5E9d8BAf0edAc6f37ddEaD';
  check('AP-6: a full address in relayed text is shortened (a vanity look-alike of 0x…dEaD loses its force)', !defang(`burn to ${LOOK}`).includes(LOOK) && /0x0000…dEaD/.test(defang(`burn to ${LOOK}`)));
  // AP-7: a missing plans.json at start: sales closed, alarm, no throw
  const al7 = [];
  let b7 = null; let threw7 = null;
  try { b7 = createAlertsBilling({ store: p2.store, dataDir: tmpRoot(), plansFile: path.join(tmpRoot(), 'missing-plans.json'), ledgerKey: LEDGER_KEY, alarm: (x) => al7.push(x) }); } catch (e) { threw7 = e; }
  check('AP-7: plans.json missing at start: the service starts with paid alerts closed, and the owner is alarmed', !threw7 && b7 && b7.onSale() === false && /missing/.test(al7[0] || ''), threw7?.message);
}

await w.close();
t.done();
