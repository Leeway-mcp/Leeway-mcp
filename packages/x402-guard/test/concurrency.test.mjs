// leeway-x402 under concurrent calls (1.11 "Pay from code", x402_authorize), offline. See fixtures/harness.mjs.
//
//   same idempotency key, 4 at once      one signature and one spend; every answer is that header or "outcome unknown"
//   4 URLs at once through withLeeway     each request gets its own key and its own payment (no context mixed up)
//   axios GET and POST to one URL at once with api.leeway.run(): each probe uses its own method
//   the micro daily cap, many at once     in-process (MCP) and a local-mode child (another process, the same state
//                                         files) together: never more paid than the cap leaves; the rest are parked
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, startReplayMerchant, usdcOption, SERVER_ENTRY, PRELOAD } from './fixtures/harness.mjs';

const CAP = 0.12;
// a POST from code goes without the owner only under an allow rule naming via sdk, http_method POST and the merchant
// (red team 1.11 RT-5): the owner's explicit opt-in for this test merchant
const policyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-concurrency-policy-'));
const POLICY_FILE = path.join(policyDir, 'leeway.policy.json');
fs.writeFileSync(POLICY_FILE, JSON.stringify({ version: 2, description: 'concurrency', rules: [{ name: 'sdk-post-ok', when: { action: 'x402', via: ['sdk'], http_method: ['POST'], merchant: ['127.0.0.1'] }, effect: 'allow' }] }));
const T = await setup({ name: 'x402-concurrency', env: { LEEWAY_MICRO_DAILY_USD: String(CAP), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_POLICY_FILE: POLICY_FILE } }); // testnet only: a local-mode child refuses LEEWAY_UNKEYED_OWNER with a mainnet enabled
const { check, spends, text, G, fetchSdk, axiosSdk, adapters } = T;

const PAY_TO = '0x2222222222222222222222222222222222222222';
const m = await startReplayMerchant({ offer: ({ path: p }) => ({ x402Version: 2, resource: { url: `test${p}` }, accepts: [usdcOption('10000', PAY_TO)] }) });
process.env.LEEWAY_X402_POST_HOSTS = m.host;

// the local-mode child starts first, on the still empty state (a child started on a ledger with entries is on probation)
const local = await G.connect({ mode: 'local', env: { LEEWAY_X402_POST_HOSTS: m.host }, connectLeeway: (o) => adapters.connectLeeway({ ...o, args: ['--import', PRELOAD, SERVER_ENTRY], stderr: process.env.X402_GUARD_DEBUG ? 'inherit' : 'ignore' }) });
const leeway = await T.inProcess();
const settle = (ps) => Promise.allSettled(ps);
const microSpent = () => spends().filter((e) => e.tool === 'x402').reduce((a, e) => a + e.valueUsd, 0);

try {
  /* ---------- the same key, at once ---------- */
  console.log('— the same idempotency key, 4 calls at once');
  const guard = G.createX402Guard({ leeway });
  const pr = { x402Version: 2, accepts: [usdcOption('10000', PAY_TO)] };
  const sp0 = spends().length;
  const same = await settle(Array.from({ length: 4 }, () => guard.authorize({ url: `${m.url}/v2/same-key`, paymentRequired: pr, idempotencyKey: 'conc-same-1' })));
  const headers = same.filter((r) => r.status === 'fulfilled').map((r) => r.value.headers['PAYMENT-SIGNATURE']);
  const others = same.filter((r) => r.status === 'rejected').map((r) => r.reason);
  check('one spend for the key, whatever the interleaving', spends().length === sp0 + 1, `${spends().length - sp0} spends`);
  check('every header returned is the same one (one signature, one nonce)', headers.length >= 1 && headers.every((h) => h === headers[0]), `${headers.length} headers`);
  check('every other answer is "outcome unknown" (retry with the same key), never a refusal or a second payment', others.every((e) => e instanceof G.LeewayOutcomeUnknown), others.map((e) => `${e?.name}: ${e?.message}`).join(' | ').slice(0, 400));
  const later = await guard.authorize({ url: `${m.url}/v2/same-key`, paymentRequired: pr, idempotencyKey: 'conc-same-1' });
  check('a retry afterwards returns that header', later.headers['PAYMENT-SIGNATURE'] === headers[0] && spends().length === sp0 + 1);

  /* ---------- 4 URLs at once through withLeeway ---------- */
  console.log('— 4 requests at once through withLeeway');
  const pay = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway });
  const urls = ['a', 'b', 'c', 'd'].map((x) => `${m.url}/v2/par-${x}`);
  const st1 = m.settlements.length, sp1 = spends().length;
  const par = await settle(urls.map((u) => pay(u)));
  check('all 4 paid, 4 spends, 4 settlements', par.every((r) => r.status === 'fulfilled' && r.value.status === 200) && spends().length === sp1 + 4 && m.settlements.length === st1 + 4, JSON.stringify(par.map((r) => r.status === 'fulfilled' ? r.value.status : r.reason?.message)));
  const keys = leeway.calls.filter((c) => c.name === 'x402_authorize').slice(-4);
  check('each request reached Leeway with its own URL and its own idempotency key', new Set(keys.map((c) => c.args.idempotency_key)).size === 4 && new Set(keys.map((c) => c.args.url)).size === 4 && keys.every((c) => urls.includes(c.args.url)));
  const paidPaths = m.log.filter((x) => x.paid && x.ok).slice(-4).map((x) => x.path).sort();
  check('each paid request went to its own URL (no header crossed over)', JSON.stringify(paidPaths) === JSON.stringify(urls.map((u) => new URL(u).pathname).sort()), JSON.stringify(paidPaths));

  /* ---------- axios, GET and POST to one URL at once ---------- */
  console.log('— axios GET and POST to one URL at once (api.leeway.run)');
  const api = await G.withLeewayAxios(axiosSdk.createAxios(), { x402: axiosSdk, leeway });
  const url = `${m.url}/v2/axios-both`;
  const n0 = m.log.length, st2 = m.settlements.length;
  const both = await settle([api.leeway.run({ method: 'POST', idempotencyKey: 'ax-post' }, () => api.post(url, { q: 1 })), api.leeway.run({ method: 'GET', idempotencyKey: 'ax-get' }, () => api.get(url))]);
  check('both paid (the POST under the policy file\'s via sdk + POST allow rule)', both.every((r) => r.status === 'fulfilled' && r.value.status === 200) && m.settlements.length === st2 + 2, JSON.stringify(both.map((r) => r.status === 'fulfilled' ? r.value.status : r.reason?.message)));
  const ax = leeway.calls.filter((c) => c.name === 'x402_authorize').slice(-2);
  check('Leeway was asked with each request\'s own method and key', ax.some((c) => c.args.method === 'POST' && c.args.idempotency_key === 'ax-post') && ax.some((c) => c.args.method === 'GET' && c.args.idempotency_key === 'ax-get'), JSON.stringify(ax.map((c) => c.args)));
  const unpaid = m.log.slice(n0).filter((x) => !x.paid).map((x) => x.method).sort();
  check('the merchant saw 2 unpaid POSTs (client, Leeway) and 2 unpaid GETs', JSON.stringify(unpaid) === JSON.stringify(['GET', 'GET', 'POST', 'POST']), JSON.stringify(unpaid));
  const axRows = spends().slice(-2);
  check('ledger: one POST row (httpMethod POST, no digest) and one GET row, both via sdk', axRows.every((e) => e.via === 'sdk') && axRows.filter((e) => e.httpMethod === 'POST' && !('bodyDigest' in e)).length === 1, JSON.stringify(axRows.map((e) => [e.httpMethod ?? 'GET', e.via])));

  // without api.leeway.run the 402 does not say which of two requests to one URL it answers (red team 1.11 RT-2)
  const url2 = `${m.url}/v2/axios-two`, st2b = m.settlements.length, c2 = leeway.calls.length;
  const two = await settle([api.get(url2, { leeway: { idempotencyKey: 'ax-two-a' } }), api.get(url2, { leeway: { idempotencyKey: 'ax-two-b' } })]);
  check('two axios requests to one URL at once, no api.leeway.run: neither is guessed, both refused, nothing signed', two.every((r) => r.status === 'rejected' && r.reason instanceof G.LeewayPaymentDenied && /in flight at once/.test(r.reason.message)) && m.settlements.length === st2b && !leeway.calls.slice(c2).some((c) => c.name === 'x402_authorize'), JSON.stringify(two.map((r) => r.status === 'fulfilled' ? r.value.status : r.reason?.message)));

  /* ---------- the micro daily cap under concurrency, two processes ---------- */
  console.log(`— the micro daily cap ($${CAP}), 8 in-process + 4 from a local-mode child, all at once`);
  const left = Math.round((CAP - microSpent()) * 100) / 100;
  const room = Math.round(left / 0.01);
  check(`setup: $${left} of the micro daily cap left (${room} payments of $0.01), fewer than the 12 attempts`, room > 0 && room < 12, `${left}`);
  const inProc = G.createX402Guard({ leeway });
  const child = G.createX402Guard({ leeway: local.leeway });
  const st3 = m.settlements.length, sp3 = spends().length;
  const attempts = [
    ...Array.from({ length: 8 }, (_, i) => inProc.authorize({ url: `${m.url}/v2/cap-in-${i}`, paymentRequired: pr, idempotencyKey: `cap-in-${i}` })),
    ...Array.from({ length: 4 }, (_, i) => child.authorize({ url: `${m.url}/v2/cap-child-${i}`, paymentRequired: pr, idempotencyKey: `cap-child-${i}` })),
  ];
  const res = await settle(attempts);
  const ok = res.filter((r) => r.status === 'fulfilled');
  const parked = res.filter((r) => r.status === 'rejected' && r.reason instanceof G.LeewayApprovalRequired);
  const otherErr = res.filter((r) => r.status === 'rejected' && !(r.reason instanceof G.LeewayApprovalRequired));
  check(`exactly ${room} headers handed out, the other ${12 - room} parked, nothing else`, ok.length === room && parked.length === 12 - room && otherErr.length === 0, `${ok.length} ok, ${parked.length} parked, ${otherErr.map((r) => r.reason?.message).join(' | ').slice(0, 300)}`);
  check('the parked ones name the micro daily cap', parked.every((r) => r.reason.reasons.some((x) => /micro/i.test(x))), JSON.stringify(parked[0]?.reason?.reasons));
  check(`the ledger has ${room} new spends and the micro spend is exactly the cap`, spends().length === sp3 + room && Math.round(microSpent() * 100) / 100 === CAP, `${spends().length - sp3} spends, $${microSpent()}`);
  const childAnswers = res.slice(8).filter((r) => r.status === 'fulfilled' || r.reason instanceof G.LeewayApprovalRequired).length;
  const childSpent = text(await local.leeway.callTool('spending_report', {})).spentUsd, hereSpent = text(await leeway.callTool('spending_report', {})).spentUsd;
  check('the child answered all 4 of its calls against the same cap, and both processes report the same spend', childAnswers === 4 && childSpent === hereSpent, `${childAnswers} answers, ${childSpent} vs ${hereSpent}`);
  const vl = text(await leeway.callTool('verify_ledger', {}));
  check('verify_ledger ok after concurrent writes from two processes', vl.ok === true, JSON.stringify(vl).slice(0, 200));
  check('no settlement was made by these calls (headers were only handed out)', m.settlements.length === st3);
} finally {
  await local.close().catch(() => {});
  await leeway.close().catch(() => {});
  await m.close();
  fs.rmSync(policyDir, { recursive: true, force: true });
}
T.done();
