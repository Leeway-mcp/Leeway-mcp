// leeway-x402 hardening for 1.11 "Pay from code" (x402_authorize, LEEWAY_X402_CLIENT=preview), offline.
//
// The x402 SDKs are NOT installed or run: test/standins/ re-implements the parts of @x402/fetch, @x402/axios and
// @x402/core 2.35.0 the hook relies on. The merchants are local (fixtures/harness.mjs startReplayMerchant): they replay
// a recorded 402 (fixtures/recorded/flopx-2026-12-24-export.json: flopx.xyz, USDG on Robinhood Chain) or synthetic
// ones (Base Sepolia USDC), and can answer the client and Leeway differently. Run with HOME / USERPROFILE / APPDATA /
// LOCALAPPDATA / TEMP in a scratch folder.
//
//   tools/list     flag unset: no x402_authorize, and the list is byte-identical to the flag-on list without it (with
//                  X402_GUARD_BASELINE_SERVER=<a server/ folder>, also byte-identical to that checkout's list)
//   recorded 402   flopx.xyz: the exact USDG option is paid through approval, signed under "Global Dollar" / "1" / 4663;
//                  the floating flopx-transfer amounts moving between the two answers do not matter; a forged pay-to on
//                  the payable option, or on every option, is refused with no approval created
//   provenance     amount raised or lowered between the client's answer and Leeway's: refused; of two options Leeway
//                  pays the one x402_pay would (the merchant's first payable one), and only if the client saw it too
//                  (red team 1.11 RT-3); a pay-to swapped on the way to the client (forged 402): refused, nothing paid
//   merchant       rejects the header (402 again): one Leeway call, one spend, no SDK signature, no reservation left,
//                  the failure reported (x402_client_failed, RT-6); HTTP 500 after settling: the app gets the 500, one
//                  spend, the failure reported
//   reservations   a signer failure after the reservation: failed, released (spent and reserved unchanged); parked,
//                  denied and refused calls reserve nothing; a lost answer: one spend, the retry returns the same header
//   POST           1.10 x402 POST rules: an unlisted host is refused; a payment from code above what the policy file
//                  lifts asks the owner (RT-5, N1; the via-http rule is not what parks it); the approval says the body was not
//                  seen and that the header is for your app's client; the row has httpMethod POST and no digest
//   pay-to check   the 1.10 pay-to check runs on this path: a seller that changed its pay-to and a look-alike pay-to
//                  are parked even under the micro-allowance (x402_pay decides the same); once approved, the new pay-to
//                  is this host's (rows via "sdk" feed the pay-to history)
//   ledger         every hook row has via "sdk", x402_pay's none; verify_ledger ok
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup, startReplayMerchant, usdcOption, recorded, b64, unb64, SERVER, USDG } from './fixtures/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// a policy file whose first rule parks every x402 POST Leeway sends itself (via http): a payment from code is not one
// (the red-team suite tests a POST rule without via on payments from code). Every payment from code asks the owner
// (red team 2 N1) unless an allow rule names via sdk and the merchant: the second rule lifts that for the test merchants
// up to $0.015 (a $0.01 payment goes inside the micro-allowance, a $0.02 one asks the owner)
const policyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-hardening-policy-'));
const POLICY_FILE = path.join(policyDir, 'leeway.policy.json');
fs.writeFileSync(POLICY_FILE, JSON.stringify({ version: 2, description: 'x402 hardening test', rules: [{ name: 'post-needs-owner', when: { action: 'x402', via: ['http'], http_method: ['POST'] }, effect: 'needs_approval' }, { name: 'from-code-test-merchants', effect: 'allow', when: { action: 'x402', via: ['sdk'], merchant: ['127.0.0.1', 'localhost'], usd: { max: 0.015 } } }] }));
const T = await setup({ name: 'x402-hardening', env: { LEEWAY_POLICY_FILE: POLICY_FILE } });
const { check, spends, readLines, approvalsOf, text, G, fetchSdk, spyX402, sdkSigned, approvals, x402client, tools, AGENT } = T;

const PAY_TO = '0x2222222222222222222222222222222222222222';
const NEW_PAY_TO = '0x7777777777777777777777777777777777777777';
const LOOKALIKE = '0x2222999999999999999999999999999999992222'; // same first 4 and last 4 hex characters as PAY_TO
const ATTACKER = '0x9999999999999999999999999999999999999999';

// synthetic merchant (Base Sepolia USDC): state.offer(n, path) decides each unpaid answer
const S = { amount: '10000', payTo: PAY_TO, offer: null };
const syn = await startReplayMerchant({ offer: ({ path: p, n }) => (p === '/free' ? null : S.offer ? S.offer(n, p) : { x402Version: 2, resource: { url: `test${p}` }, accepts: [usdcOption(S.amount, S.payTo)] }) });
// the recorded flopx.xyz 402, on localhost (another counterparty than 127.0.0.1)
const FLOPX = recorded('flopx-2026-12-24-export');
const flopxPr = unb64(FLOPX.headers['payment-required']);
const F = { leewaySees: null };
const flopx = await startReplayMerchant({ host: 'localhost', offer: ({ n }) => (n % 2 === 1 && F.leewaySees ? F.leewaySees : flopxPr) });
const FLOPX_URL = `${flopx.url}/v1/export?gpu=H100_SXM&format=json`;

const leeway = await T.inProcess();
const authorizeCalls = () => leeway.calls.filter((c) => c.name === 'x402_authorize').length;
const report = async () => text(await leeway.callTool('spending_report', {}));
const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };

try {
  /* ---------- tools/list at the default ---------- */
  console.log('— tools/list');
  const listEnv = (extra) => {
    const e = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
    for (const [k, v] of Object.entries(T.allEnv)) if (k !== 'LEEWAY_X402_CLIENT') e[k] = v;
    return { ...e, ...extra };
  };
  const list = (server, extra = {}) => {
    const r = spawnSync(process.execPath, [path.join(HERE, 'fixtures', 'tools-list.mjs'), server], { env: listEnv(extra), encoding: 'utf8', timeout: 120000 });
    return r.status === 0 ? r.stdout : `ERROR ${r.status}: ${r.stderr.slice(-400)}`;
  };
  const without = (json) => `${JSON.stringify(JSON.parse(json).filter((t) => t.name !== 'x402_authorize' && t.name !== 'x402_authorize_outcome'))}\n`;
  for (const profile of ['', 'payments', 'full', 'readonly']) {
    const p = profile ? { LEEWAY_PROFILE: profile } : {};
    const off = list(SERVER, p), offExplicit = list(SERVER, { ...p, LEEWAY_X402_CLIENT: 'off' }), on = list(SERVER, { ...p, LEEWAY_X402_CLIENT: 'preview' });
    const label = profile || 'default';
    check(`tools/list (${label}), flag unset: no x402_authorize, nothing names the flag`, off.startsWith('[') && !off.includes('x402_authorize') && !off.includes('LEEWAY_X402_CLIENT'), off.slice(0, 200));
    check(`tools/list (${label}): unset and LEEWAY_X402_CLIENT=off are byte-identical`, off === offExplicit);
    check(`tools/list (${label}): the flag adds x402_authorize and x402_authorize_outcome${profile === 'readonly' ? ' nowhere (readonly)' : ''} and changes nothing else (byte-identical without them)`, on.startsWith('[') && without(on) === off && (profile === 'readonly' ? !on.includes('"x402_authorize') : on.includes('"x402_authorize"') && on.includes('"x402_authorize_outcome"')), `${on.length} vs ${off.length}`);
    const base = process.env.X402_GUARD_BASELINE_SERVER;
    if (base) check(`tools/list (${label}), flag unset: byte-identical to the baseline checkout (${base})`, list(base, p) === off);
  }

  // the probe that counts the SDK's own signatures works: a spied client WITH a scheme registered counts one
  const probeMod = spyX402(fetchSdk);
  const probe = new probeMod.x402Client();
  probe.register('eip155:84532', { scheme: 'exact', createPaymentPayload: async () => ({ x402Version: 2, payload: { probe: true } }) });
  const signed0 = sdkSigned();
  await probe.createPaymentPayload({ x402Version: 2, resource: { url: 'test' }, accepts: [usdcOption('1', PAY_TO)] }).catch(() => null);
  check('sanity: the signature probe counts a payload the SDK client signs itself', sdkSigned() === signed0 + 1);
  probe.signedHere = 0; // not one of the guard's clients: leave the count at zero for the checks below

  /* ---------- recorded 402: flopx.xyz, USDG on Robinhood Chain ---------- */
  console.log('— recorded 402 (flopx.xyz 2026-12-24)');
  const seen = [];
  const payF = await G.withLeeway(globalThis.fetch, { x402: spyX402(fetchSdk), leeway, onApprovalRequired: (e) => seen.push(e.approvalId) });
  const a0 = approvalsOf().length;
  const fe = await errOf(payF(FLOPX_URL, { leeway: { idempotencyKey: 'flopx-1' } }));
  check('flopx.xyz ($0.50, above the micro-allowance): parked for the owner, nothing signed', fe instanceof G.LeewayApprovalRequired && flopx.settlements.length === 0 && sdkSigned() === 0, fe?.message);
  const fa = approvalsOf().find((a) => a.id === fe?.approvalId);
  check('the approval: kind x402, counterparty localhost, $0.50', fa?.kind === 'x402' && fa.counterparty === 'localhost' && fa.valueUsd === 0.5 && approvalsOf().length === a0 + 1, JSON.stringify(fa)?.slice(0, 300));
  check('the approval binds the exact USDG option of the recorded 402 (x402_pay\'s parameters plus via "sdk": its own hash domain)', fa?.paramsHash === approvals.hashParams({ kind: 'x402', url: FLOPX_URL, payTo: '0x363f561a75cde69e15306792c217a9c443c1cafe', asset: USDG.toLowerCase(), amount: '500000', network: 'robinhood', via: 'sdk' }), fa?.paramsHash);
  approvals.decide(fe.approvalId, 'approve', 'test-owner');
  const fr = await payF(FLOPX_URL, { leeway: { idempotencyKey: 'flopx-1', approvalId: fe.approvalId } });
  const fs0 = flopx.settlements[0];
  check('approved: paid once, the merchant verified the signature under "Global Dollar" / "1" / chain 4663', fr.status === 200 && flopx.settlements.length === 1 && fs0.domain === 'Global Dollar' && fs0.network === 'eip155:4663' && fs0.asset === USDG.toLowerCase(), JSON.stringify(flopx.log.at(-1)));
  check('...from Leeway\'s wallet, 500000 (0.5 USDG) to the recorded pay-to; the flopx-transfer options were not used', fs0?.from === AGENT && fs0.to === '0x363f561a75cde69e15306792c217a9c443c1cafe' && fs0.value === '500000' && flopx.log.filter((x) => x.paid).every((x) => x.accepted?.scheme === 'exact'));
  const frow = spends().at(-1);
  check('ledger: tool x402, via sdk, chain robinhood, USDG, the recorded pay-to, counterparty localhost, approved', frow.tool === 'x402' && frow.via === 'sdk' && frow.chain === 'robinhood' && frow.asset === 'USDG' && frow.payTo === '0x363f561a75cde69e15306792c217a9c443c1cafe' && frow.counterparty === 'localhost' && frow.valueUsd === 0.5 && frow.approval === fe.approvalId, JSON.stringify(frow));

  // the 2026-12-25 live probe: the ETH and XFLOP flopx-transfer amounts floated, the USDG options did not
  F.leewaySees = { ...flopxPr, accepts: flopxPr.accepts.map((o, i) => (i === 2 ? { ...o, amount: '320506777775683' } : i === 3 ? { ...o, amount: '19028000000000000000000' } : o)) };
  const ff = await errOf(payF(FLOPX_URL, { leeway: { idempotencyKey: 'flopx-2' } }));
  check('floating amounts (ETH, XFLOP) moved between the client\'s answer and Leeway\'s: the shared USDG option still goes to the owner', ff instanceof G.LeewayApprovalRequired && !/not the ones the client saw/.test(ff.message), ff?.message);
  F.leewaySees = null;

  // a forged 402 on the way to the client: the payable option's pay-to swapped (the other three left alone)
  const mitm = (rewrite) => async (input, init) => {
    const res = await globalThis.fetch(input, init);
    const h = res.headers.get('payment-required');
    if (res.status !== 402 || !h) return res;
    return new Response(await res.text(), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(rewrite(unb64(h))) } });
  };
  const forgedOne = await G.withLeeway(mitm((pr) => ({ ...pr, accepts: pr.accepts.map((o, i) => (i === 0 ? { ...o, payTo: ATTACKER } : o)) })), { x402: fetchSdk, leeway });
  const a1 = approvalsOf().length, st1 = flopx.settlements.length, sp1 = spends().length;
  const fo = await errOf(forgedOne(FLOPX_URL));
  check('forged pay-to on the payable option: refused, no approval created, nothing signed or paid', fo instanceof G.LeewayPaymentDenied && approvalsOf().length === a1 && flopx.settlements.length === st1 && spends().length === sp1, fo?.message);
  check('...the refusal says the option x402_pay would pay is not one the client listed (red team 1.11 RT-3)', /the client did not list it/.test(fo?.message ?? ''), fo?.message);
  check('...and no approval anywhere names the forged pay-to', !approvalsOf().some((a) => JSON.stringify(a).toLowerCase().includes(ATTACKER.slice(2))));
  const forgedAll = await G.withLeeway(mitm((pr) => ({ ...pr, accepts: pr.accepts.map((o) => ({ ...o, payTo: ATTACKER })) })), { x402: fetchSdk, leeway });
  const fa2 = await errOf(forgedAll(FLOPX_URL));
  check('forged pay-to on every option: refused as "not the ones the client saw", nothing paid', fa2 instanceof G.LeewayPaymentDenied && /not the ones the client saw/.test(fa2.message) && flopx.settlements.length === st1 && approvalsOf().length === a1, fa2?.message);

  /* ---------- synthetic 402s: provenance ---------- */
  console.log('— provenance (synthetic)');
  const pay = await G.withLeeway(globalThis.fetch, { x402: spyX402(fetchSdk), leeway });
  const r0 = await pay(`${syn.url}/v2/warm`);
  check('baseline: $0.01 to 127.0.0.1 paid through Leeway (inside the micro-allowance)', r0.status === 200 && syn.settlements.length === 1);
  const sp2 = spends().length, a2 = approvalsOf().length, rs2 = (await report()).spentUsd;
  S.offer = (n) => ({ x402Version: 2, accepts: [usdcOption(n % 2 === 1 ? '20000' : '10000', PAY_TO)] });
  const up = await errOf(pay(`${syn.url}/v2/raised`));
  check('the price raised between the client\'s answer ($0.01) and Leeway\'s ($0.02): refused, nothing signed', up instanceof G.LeewayPaymentDenied && /not the ones the client saw/.test(up.message) && spends().length === sp2 && syn.settlements.length === 1, up?.message);
  S.offer = (n) => ({ x402Version: 2, accepts: [usdcOption(n % 2 === 1 ? '5000' : '10000', PAY_TO)] });
  const down = await errOf(pay(`${syn.url}/v2/lowered`));
  check('the price lowered between the two answers: refused too (Leeway pays only what both saw)', down instanceof G.LeewayPaymentDenied && /not the ones the client saw/.test(down.message) && spends().length === sp2, down?.message);
  check('...no approval was created for either, and nothing was reserved', approvalsOf().length === a2 && (await report()).spentUsd === rs2);
  S.offer = (n) => ({ x402Version: 2, accepts: [usdcOption(n % 2 === 1 ? '30000' : '20000', PAY_TO), usdcOption('10000', PAY_TO, { tier: 'b' })] });
  const stTwo = syn.settlements.length, spTwo = spends().length;
  const two = await errOf(pay(`${syn.url}/v2/two-options`));
  check('two options, the first changed between the answers: refused (Leeway pays only the option x402_pay would, the merchant\'s first; the client never saw it), nothing paid', two instanceof G.LeewayPaymentDenied && /the client did not list it/.test(two.message) && syn.settlements.length === stTwo && spends().length === spTwo, two?.message);
  S.offer = () => ({ x402Version: 2, accepts: [usdcOption('10000', PAY_TO), usdcOption('40000', PAY_TO, { tier: 'premium' })] });
  const twoOk = await pay(`${syn.url}/v2/two-same`);
  check('two options both answers name: the first (the one x402_pay pays) is paid, never the dearer one', twoOk.status === 200 && syn.settlements.at(-1).value === '10000', JSON.stringify(syn.log.at(-1)));
  S.offer = null;
  const forged = await G.withLeeway(mitm((pr) => ({ ...pr, accepts: pr.accepts.map((o) => ({ ...o, payTo: ATTACKER })) })), { x402: fetchSdk, leeway });
  const st3 = syn.settlements.length, ph3 = syn.log.filter((x) => x.paid).length;
  const fz = await errOf(forged(`${syn.url}/v2/forged`));
  check('a 402 forged on the way to the client (pay-to swapped): refused, the merchant got no paid request', fz instanceof G.LeewayPaymentDenied && /not the ones the client saw/.test(fz.message) && syn.settlements.length === st3 && syn.log.filter((x) => x.paid).length === ph3, fz?.message);

  /* ---------- POST under the 1.10 x402 POST rules ---------- */
  console.log('— POST (1.10 rules)');
  const sp7 = spends().length, st7 = syn.settlements.length, n7 = syn.log.length;
  const listedHosts = process.env.LEEWAY_X402_POST_HOSTS;
  delete process.env.LEEWAY_X402_POST_HOSTS;
  const pu = await errOf(pay(`${syn.url}/v2/post`, { method: 'POST', body: '{"q":1}', headers: { 'content-type': 'application/json' } }));
  check('POST to a host not in LEEWAY_X402_POST_HOSTS: refused, Leeway sent nothing', pu instanceof G.LeewayPaymentDenied && /LEEWAY_X402_POST_HOSTS/.test(pu.message) && syn.log.length === n7 + 1, pu?.message);
  process.env.LEEWAY_X402_POST_HOSTS = listedHosts;
  S.amount = '20000'; // above what the policy file lifts ($0.015), inside the $0.05 micro-allowance
  const pp = await errOf(pay(`${syn.url}/v2/post`, { method: 'POST', body: '{"q":1}', headers: { 'content-type': 'application/json' } }));
  check('listed host: a POST from code is parked at $0.02, inside the micro-allowance (red team 1.11 RT-5, N1), not by the via-http rule', pp instanceof G.LeewayApprovalRequired && pp.reasons.some((r) => /payment from your app's own HTTP client/.test(r) && /it declared POST/.test(r) && /the body was sent by your own HTTP client/.test(r)) && !pp.reasons.some((r) => /post-needs-owner/.test(r)) && spends().length === sp7 && syn.settlements.length === st7, `${pp?.message} ${JSON.stringify(pp?.reasons)}`);
  const pa = approvalsOf().find((a) => a.id === pp?.approvalId);
  check('the approval says POST, that the header is for your app\'s client and that Leeway did not see the body; its hash is neither an x402_pay POST hash nor a GET one', /for POST http/.test(pa?.summary ?? '') && /your app's HTTP client/.test(pa?.summary ?? '') && /not seen by Leeway/.test(pa?.summary ?? '') && pa?.paramsHash === approvals.hashParams({ kind: 'x402', url: `${syn.url}/v2/post`, payTo: PAY_TO, asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', amount: '20000', network: 'base-sepolia', method: 'POST', body: 'client', via: 'sdk' }), `${pa?.summary} ${pa?.paramsHash}`);
  approvals.decide(pp.approvalId, 'approve', 'test-owner');
  const ppOk = await pay(`${syn.url}/v2/post`, { method: 'POST', body: '{"q":1}', headers: { 'content-type': 'application/json' }, leeway: { idempotencyKey: pp.idempotencyKey, approvalId: pp.approvalId } });
  const postRow = spends().at(-1);
  S.amount = '10000';
  check('approved: paid once; the row has httpMethod POST, via sdk and no body digest', ppOk.status === 200 && syn.settlements.length === st7 + 1 && postRow.httpMethod === 'POST' && postRow.via === 'sdk' && !('bodyDigest' in postRow), JSON.stringify(postRow));

  /* ---------- a merchant that rejects the header ---------- */
  console.log('— merchant rejects the header');
  const c0 = authorizeCalls(), sp4 = spends().length, st4 = syn.settlements.length, sg4 = sdkSigned();
  syn.state.paid = 'reject402';
  const rj = await errOf(pay(`${syn.url}/v2/rejects`));
  syn.state.paid = undefined;
  check('402 again on Leeway\'s header: the SDK falls back to its scheme-less client, which cannot sign', /Failed to create payment payload/.test(rj?.message ?? '') && sdkSigned() === sg4, rj?.message);
  check('...Leeway was asked exactly once (no second header for the same request)', authorizeCalls() === c0 + 1);
  check('...one spend recorded (the header left Leeway; the merchant could still settle it), via sdk, nothing settled', spends().length === sp4 + 1 && spends().at(-1).via === 'sdk' && syn.settlements.length === st4);
  const rep4 = await report();
  check('...and no reservation is left open', rep4.reserved?.open === 0, JSON.stringify(rep4.reserved));
  const failedOf = () => readLines().filter((e) => e.kind === 'x402_client_failed');
  check('...and the hook reported the merchant\'s 402 once (x402_client_failed, red team 1.11 RT-6)', failedOf().length === 1 && failedOf()[0].httpStatus === 402 && failedOf()[0].counterparty === '127.0.0.1', JSON.stringify(failedOf()));
  syn.state.paid = 'fail500';
  const r500 = await pay(`${syn.url}/v2/fails`);
  syn.state.paid = undefined;
  check('HTTP 500 after settling: the app gets the 500, one spend, one settlement, the 500 reported', r500.status === 500 && spends().length === sp4 + 2 && syn.settlements.length === st4 + 1 && failedOf().length === 2 && failedOf()[1].httpStatus === 500);
  const R = await import(new URL(`file:///${path.join(SERVER, 'src', 'radar.js').replace(/\\/g, '/')}`).href);
  const rad = R.spendReport({ period: '1d' });
  check('...spend radar counts both failed paid requests from your app (radar failedPayments)', rad.failedPayments?.fromClient === 2 && rad.failedPayments.count >= 2, JSON.stringify(rad.failedPayments ?? rad).slice(0, 300));
  const again4 = text(await leeway.callTool('x402_authorize_outcome', { idempotency_key: leeway.calls.filter((c) => c.name === 'x402_authorize').at(-1).args.idempotency_key, http_status: 500 }));
  check('...a second report for the same key records nothing more', again4.recorded === false && failedOf().length === 2, JSON.stringify(again4));

  /* ---------- reservations ---------- */
  console.log('— reservations');
  const before = await report();
  const failing = { name: 'test-failing', cfg: { name: 'test-failing', errors: [] }, capabilities: { x402: true }, sendTransaction: async () => { throw new Error('not used'); }, getAddress: async () => AGENT, signTypedData: async () => { throw new Error('test: the signer is down'); } };
  const ctxF = { ...tools.contextFor(null), signer: failing };
  const accepts = [usdcOption('10000', PAY_TO)];
  const sf = await x402client.authorizeX402(ctxF, { url: `${syn.url}/v2/signer-down`, method: 'GET', accepts });
  check('the signer fails after the reservation: failed, "the reservation was released", no header', sf.status === 'failed' && /reservation was released/.test(sf.note ?? '') && !sf.result, JSON.stringify(sf).slice(0, 300));
  const after = await report();
  check('...spent today and the open reservations are unchanged, no ledger spend', after.spentUsd === before.spentUsd && after.reserved?.open === 0 && spends().length === sp4 + 2, `${before.spentUsd} -> ${after.spentUsd}, ${JSON.stringify(after.reserved)}`);
  const P = await import(new URL(`file:///${path.join(SERVER, 'src', 'policy.js').replace(/\\/g, '/')}`).href);
  check('...and the pending-spend journal is empty', P.pendingSpends().length === 0, JSON.stringify(P.pendingSpends()));
  S.amount = '200000';
  const pk = await errOf(pay(`${syn.url}/v2/parked`));
  S.amount = '10000';
  check('a parked payment ($0.20) reserves nothing', pk instanceof G.LeewayApprovalRequired && (await report()).spentUsd === after.spentUsd && (await report()).reserved.open === 0, pk?.message);
  const capped = await G.withLeeway(globalThis.fetch, { x402: fetchSdk, leeway, maxUsd: 0.001 });
  const cx = await errOf(capped(`${syn.url}/v2/capped`));
  check('a refused payment (above maxUsd) reserves nothing', cx instanceof G.LeewayPaymentDenied && (await report()).spentUsd === after.spentUsd, cx?.message);
  // the answer is lost after Leeway signed: one spend, and the retry under the same key returns the same header
  let drop = true;
  const flaky = { callTool: async (n, a, o) => { const r = await leeway.callTool(n, a, o); if (n === 'x402_authorize' && drop) { drop = false; throw new Error('Request timed out'); } return r; } };
  const lostGuard = G.createX402Guard({ leeway: flaky });
  const prLost = { x402Version: 2, accepts: [usdcOption('10000', PAY_TO)] };
  const sp5 = spends().length;
  const lost = await errOf(lostGuard.authorize({ url: `${syn.url}/v2/lost`, paymentRequired: prLost, idempotencyKey: 'lost-real-1' }));
  check('the answer is lost after Leeway signed: LeewayOutcomeUnknown, one spend recorded', lost instanceof G.LeewayOutcomeUnknown && spends().length === sp5 + 1, lost?.message);
  const again = await lostGuard.authorize({ url: `${syn.url}/v2/lost`, paymentRequired: prLost, idempotencyKey: 'lost-real-1' });
  check('...the retry with the same key returns a header, no second spend', again.headers['PAYMENT-SIGNATURE'] && spends().length === sp5 + 1);
  const st5 = syn.settlements.length;
  const sent = await T.realFetch(`${syn.url}/v2/lost`, { headers: again.headers });
  const sent2 = await T.realFetch(`${syn.url}/v2/lost`, { headers: again.headers });
  check('...the merchant settles it once (the replayed header has the same nonce)', sent.status === 200 && sent2.status === 402 && syn.settlements.length === st5 + 1);

  /* ---------- the 1.10 pay-to check on the SDK path ---------- */
  console.log('— pay-to check (1.10)');
  S.payTo = NEW_PAY_TO;
  const sp6 = spends().length, st6 = syn.settlements.length;
  const ch = await errOf(pay(`${syn.url}/v2/changed`, { leeway: { idempotencyKey: 'changed-1' } }));
  check('the seller changed its pay-to (the same in both answers): parked even at $0.01 under the micro-allowance', ch instanceof G.LeewayApprovalRequired && ch.reasons.some((r) => /seller changed pay-to/.test(r)) && spends().length === sp6 && syn.settlements.length === st6, `${ch?.message} ${JSON.stringify(ch?.reasons)}`);
  check('...the reason names the host and both pay-tos (shortened)', ch?.reasons.some((r) => /seller changed pay-to: 127\.0\.0\.1 was paid at 0x2222.*now asks for 0x7777/.test(r)), JSON.stringify(ch?.reasons));
  const viaPay = text(await leeway.callTool('x402_pay', { url: `${syn.url}/v2/changed` }));
  const chAp = approvalsOf().find((a) => a.id === ch?.approvalId), payAp = approvalsOf().find((a) => a.id === viaPay.approval_id);
  const chParams = { kind: 'x402', url: `${syn.url}/v2/changed`, payTo: NEW_PAY_TO, asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', amount: '10000', network: 'base-sepolia' };
  check('...x402_pay decides the same for the same URL and option (parked), each under its own approval hash', viaPay.status === 'pending_approval' && payAp?.paramsHash === approvals.hashParams(chParams) && chAp?.paramsHash === approvals.hashParams({ ...chParams, via: 'sdk' }), JSON.stringify(viaPay).slice(0, 300));
  S.payTo = LOOKALIKE;
  const la = await errOf(pay(`${syn.url}/v2/lookalike`));
  check('a look-alike pay-to (same first and last 4 characters as a pay-to this host was paid at): not paid', (la instanceof G.LeewayApprovalRequired || la instanceof G.LeewayPaymentDenied) && JSON.stringify(la?.outcome ?? {}).includes('look-alike') && syn.settlements.length === st6, `${la?.message}`);
  S.payTo = NEW_PAY_TO;
  approvals.decide(ch.approvalId, 'approve', 'test-owner');
  const chOk = await pay(`${syn.url}/v2/changed`, { leeway: { idempotencyKey: 'changed-1', approvalId: ch.approvalId } });
  check('the owner approves the new pay-to: paid once', chOk.status === 200 && syn.settlements.at(-1).to === NEW_PAY_TO && spends().length === sp6 + 1);
  const next = await pay(`${syn.url}/v2/changed-next`);
  check('...and the next payment to it goes through on its own (the via "sdk" row is in the host\'s pay-to history)', next.status === 200 && spends().length === sp6 + 2);
  S.payTo = PAY_TO;

  /* ---------- ledger ---------- */
  console.log('— ledger');
  const x402Rows = readLines().filter((e) => e.tool === 'x402' && typeof e.valueUsd === 'number' && e.valueUsd > 0 && !e.kind);
  check('every x402 spend in this ledger came from the hook and is a via "sdk" row', x402Rows.length >= 8 && x402Rows.every((e) => e.via === 'sdk'), JSON.stringify(x402Rows.map((e) => e.via ?? null)));
  const vl = text(await leeway.callTool('verify_ledger', {}));
  check('verify_ledger: the hash chain verifies', vl.ok === true, JSON.stringify(vl).slice(0, 200));
} finally {
  await leeway.close().catch(() => {});
  await syn.close();
  await flopx.close();
  fs.rmSync(policyDir, { recursive: true, force: true });
}
T.done();
