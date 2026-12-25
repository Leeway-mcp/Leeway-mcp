// Merchant Explorer model: grouping the index by host, the filters, freshness, which options Leeway pays in (execute.js
// settleable, with the engine's own tables), the default-limits decision (policy.js evaluate in a fresh engine), the
// price-change history and the Check route. A synthetic index for the edge cases, and the index the site publishes.
// Run: node site/app/screens/merchants/test/model.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import * as M from '../model.js';
import { createLedgerTools } from '../../verify/ledger-tools.js';
import { createEngine } from '../../../engine/leeway-engine.js';
import { siteDir } from './_cdp.mjs';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

const T = createLedgerTools({});
const tables = { pins: T.mod('data.js').X402_USDC, networks: T.mod('x402-networks.js').X402_NETWORKS };
const USDC_BASE = tables.pins.base.address;
const PAY = '0x' + 'ab'.repeat(20);
const NOW = Date.UTC(2026, 11, 24, 12);
const opt = (o = {}) => ({ scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, amount: '10000', pay_to: PAY, ...o });
const ep = (url, o = {}) => ({ key: url, sources: ['bazaar'], listed_now: true, last_probe: { at: '2026-12-20T10:00:00Z', reachable: true, http_status: 402, returned_402: true, readable_402: true, ms: 120, x402_version: 2 }, accepts: [opt()], ...o });
const index = {
  schema: M.SCHEMA, method: '2.0.0', generated_at: '2026-12-20T00:00:00Z',
  endpoints: [
    ep('https://zeta.example/api/b'),
    ep('https://zeta.example/api/a', { accepts: [opt({ amount: '2500000' })] }),
    ep('https://alpha.example/q', { listed_now: false, accepts: [opt({ network: 'solana', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', pay_to: 'So1ana' })] }),
    ep('http://plain.example/x'), // not https: no host
    ep('not a url'),
    ep('https://mid.example/p', { accepts: [opt({ scheme: 'stream' }), opt({ network: 'eip155:137', asset: tables.pins.polygon.address, amount: '500' })], flags: [{ id: 'pay_to_changed', where: 'accepts' }],
      history: [{ at: 'a', up: 1, s: 402, p: 'p1', t: 't1' }, { at: 'b', up: 1, s: 402, p: 'p1', t: 't1' }, { at: 'c', up: 1, s: 402, p: 'p2', t: 't1' }, { at: 'd', up: 0, s: null }, { at: 'e', up: 1, s: 402, p: 'p2', t: 't2' }] }),
  ],
  pay_to: { [`base:${PAY}`]: { address: PAY, is_contract: false, age_days: 40, payers_24h: 3, transfers_24h: 9, as_of: '2026-12-19' } },
};

/* grouping */
const list = M.merchantsOf(index);
check('merchantsOf groups by https host, A to Z; non-https and junk keys are left out', list.map((m) => m.host).join() === 'alpha.example,mid.example,zeta.example', list.map((m) => m.host).join());
const zeta = list.find((m) => m.host === 'zeta.example');
check('endpoints of a host are sorted by path', zeta.endpoints.map((e) => e.path).join() === '/api/a,/api/b');
check('networks, schemes, pay-tos and Base pay-to facts are collected', zeta.networks.join() === 'eip155:8453' && zeta.schemes.join() === 'exact' && zeta.payTos.join() === PAY && zeta.payToFacts[0]?.payers24h === 3 && zeta.payToFacts[0]?.isContract === false);
check('listedNow and readable 402 counts', list.find((m) => m.host === 'alpha.example').listedNow === false && zeta.listedNow === true && zeta.readable === 2);
check('flags are per merchant, deduplicated', list.find((m) => m.host === 'mid.example').flags.join() === 'pay_to_changed');
check('a hostile amount or pay-to is dropped, not passed on', M.merchantsOf({ ...index, endpoints: [ep('https://x.example/', { accepts: [opt({ amount: '1e9' }), opt({ amount: '-5' })] })] })[0].endpoints[0].options.every((o) => o.amount === null));
check('merchantsOf survives an empty or broken index', M.merchantsOf({}).length === 0 && M.merchantsOf(null).length === 0 && M.merchantsOf({ endpoints: [null, 5, 'x'] }).length === 0);

/* prices and payability */
check('usdOf values pinned USDC at $1 a token (6 decimals)', M.usdOf(opt(), tables)?.usd === 0.01 && M.usdOf(opt({ amount: '2500000' }), tables)?.usd === 2.5);
check('usdOf: an asset Leeway does not pin has no USD value', M.usdOf(opt({ asset: '0x' + '11'.repeat(20) }), tables) === null && M.usdOf(opt({ network: 'solana' }), tables) === null);
check('priceRange spans the options Leeway can value', JSON.stringify(M.priceRange(zeta, tables)) === JSON.stringify({ min: 0.01, max: 2.5, n: 2 }));
check('priceRange is null when nothing is valued', M.priceRange(list.find((m) => m.host === 'alpha.example'), tables) === null);
const v = (o, version = 2) => M.optionVerdict(M.merchantsOf({ ...index, endpoints: [ep('https://v.example/', { accepts: [o] })] })[0].endpoints[0].options[0], tables, { version });
check('optionVerdict: exact USDC on Base to an address is payable', v(opt()).payable === true && v(opt()).chain === 'base');
check('optionVerdict: an unknown scheme is out, and says why', v(opt({ scheme: 'stream' })).payable === false && /exact.*upto/.test(v(opt({ scheme: 'stream' })).why));
check('optionVerdict: an asset Leeway does not pay is out', /not an asset Leeway pays/.test(v(opt({ network: 'solana' })).why));
check('optionVerdict: "upto" on x402 v1 is out', v(opt({ scheme: 'upto' }), 1).payable === false);
check('optionVerdict: zero, non-canonical amount, bad or zero pay-to, the token itself are out', [opt({ amount: '0' }), opt({ amount: '0100' }), opt({ pay_to: 'nope' }), opt({ pay_to: '0x' + '0'.repeat(40) }), opt({ pay_to: USDC_BASE })].every((o) => v(o).payable === false));
check('fmtUsd', M.fmtUsd(0) === '$0' && M.fmtUsd(0.001) === '$0.001' && M.fmtUsd(0.01) === '$0.01' && M.fmtUsd(2.5) === '$2.50' && M.fmtUsd(0.1) === '$0.10' && M.fmtUsd(0.125) === '$0.125' && M.fmtUsd(NaN) === '');

/* filters: never re-order */
const names = (xs) => xs.map((m) => m.host).join();
check('filter by text in host or path', names(M.filterMerchants(list, { q: 'ZETA' }, tables)) === 'zeta.example' && names(M.filterMerchants(list, { q: '/p' }, tables)) === 'mid.example');
check('filter by network', names(M.filterMerchants(list, { network: 'solana' }, tables)) === 'alpha.example');
check('filter by price: at least one valued option at or under it', names(M.filterMerchants(list, { maxUsd: 0.001 }, tables)) === 'mid.example' && names(M.filterMerchants(list, { maxUsd: 0.01 }, tables)) === 'mid.example,zeta.example');
check('filter "Leeway pays in" and "listed now"', names(M.filterMerchants(list, { payable: true }, tables)) === 'mid.example,zeta.example' && names(M.filterMerchants(list, { listed: true }, tables)) === 'mid.example,zeta.example');
check('networkCounts by label', JSON.stringify(M.networkCounts(list).map((n) => [n.label, n.n])) === JSON.stringify([['Base', 2], ['Polygon', 1], ['solana', 1]]), JSON.stringify(M.networkCounts(list)));

/* freshness */
check('freshness: 4 days old is fresh', JSON.stringify(M.freshness(index, NOW)) === JSON.stringify({ at: '2026-12-20T00:00:00.000Z', days: 4, stale: false }));
check('freshness: older than 8 days reads as unknown (stale)', M.freshness(index, NOW + 5 * 86_400_000).stale === true && M.freshness({}, NOW).stale === true);

/* history */
const h = M.historyOf(list.find((m) => m.host === 'mid.example').endpoints[0]);
check('historyOf marks a price change and a pay-to change, not the first read or a down probe', h.map((x) => `${x.priceChanged ? 'P' : '-'}${x.payToChanged ? 'T' : '-'}`).join(' ') === '-- -- P- -- -T', h.map((x) => `${x.priceChanged ? 'P' : '-'}${x.payToChanged ? 'T' : '-'}`).join(' '));

/* the decision under default limits: the real policy.js */
const d = (usd) => M.defaultDecision(createEngine, { usd, host: 'zeta.example', payTo: PAY, now: NOW });
check('$0.01: allowed within the micro-payment allowance', d(0.01).decision === 'allow' && d(0.01).reasons.some((r) => /micro-payment allowance/.test(r)), d(0.01).reasons.join('|'));
check('$30: held for the owner (above $25 per transaction)', d(30).decision === 'needs_approval', d(30).reasons.join('|'));
check('$600: refused (above the $500 hard cap)', d(600).decision === 'deny', d(600).reasons.join('|'));
check('DECISION_WORDS has a word for every decision', ['allow', 'needs_approval', 'deny'].every((k) => M.DECISION_WORDS[k]?.word));

/* routes and loading */
check('checkRoute encodes the URL for the Check tab', M.checkRoute('https://a.example/p?x=1&y=2') === 'check?url=https%3A%2F%2Fa.example%2Fp%3Fx%3D1%26y%3D2');
const fake = (res) => async (url, init) => { fake.last = { url, init }; if (res instanceof Error) throw res; return res; };
const ok = await M.loadIndex(fake({ ok: true, json: async () => index }));
check('loadIndex: same-origin URL, no credentials, no redirects', ok === index && fake.last.init.credentials === 'omit' && fake.last.init.redirect === 'error' && fake.last.url.endsWith('/x402-index/index.json'));
const err = async (f) => { try { await M.loadIndex(f); return null; } catch (e) { return e.code; } };
check('loadIndex: HTTP error, not JSON, wrong schema, network error', (await err(fake({ ok: false, status: 404 }))) === 'http_404' && (await err(fake({ ok: true, json: async () => { throw new Error('x'); } }))) === 'bad_response' && (await err(fake({ ok: true, json: async () => ({ schema: 'other', endpoints: [] }) }))) === 'bad_response' && (await err(fake(new Error('down')))) === 'network');

/* the index the site publishes */
const real = JSON.parse(fs.readFileSync(path.join(siteDir, 'x402-index', 'index.json'), 'utf8'));
const rl = M.merchantsOf(real);
const hosts = new Set(real.endpoints.map((e) => { try { const u = new URL(e.key ?? e.url); return u.protocol === 'https:' ? u.host : null; } catch { return null; } }).filter(Boolean));
check(`the published index: ${rl.length} merchants, one per https host, every endpoint kept`, rl.length === hosts.size && rl.reduce((a, m) => a + m.endpoints.length, 0) === real.endpoints.filter((e) => { try { return new URL(e.key ?? e.url).protocol === 'https:'; } catch { return false; } }).length);
check('the published index: some merchants Leeway pays in, some it does not', M.filterMerchants(rl, { payable: true }, tables).length > 0 && M.filterMerchants(rl, { payable: true }, tables).length < rl.length);

// review 18ba F7: no bare chain ids or unit counts
check('F7: a chain id with no name reads "Unknown network (id …)"; a service\'s "Chain 123" too', M.netLabel('eip155:1187947933') === 'Unknown network (id 1187947933)' && M.netLabel('eip155:8453') === 'Base' && M.chainName('Chain 1187947933') === 'Unknown network (id 1187947933)' && M.chainName('Base') === 'Base');
check('F7: an amount Leeway does not value is grouped and says so', M.rawAmount({ amount: '40000' }) === '40,000 base units, no USD value' && M.groupDigits('1234567890123456789') === '1,234,567,890,123,456,789');
// review 18ba F9: tunnel and dynamic-DNS hosts
check('F9: tunnel / dynamic-DNS hosts are temporary (duckdns, pinggy, ngrok, trycloudflare, loca.lt, serveo, localtunnel)', ['olympusai.duckdns.org', 'wxxut-38-190-138-230.run.pinggy-free.link', 'abc.ngrok-free.app', 'x.ngrok.io', 'y.trycloudflare.com', 'z.loca.lt', 'w.serveo.net', 'q.localtunnel.me', 'A.DUCKDNS.ORG.'].every(M.isTemporaryHost) && !['api.example.com', 'rehqwsypjnjirhuiapqh.supabase.co', 'duckdns.org.example', 'notngrok.io'].some(M.isTemporaryHost));
{
  const L = [{ host: 'a.example', endpoints: [], networks: [] }, { host: 'b.duckdns.org', endpoints: [], networks: [] }];
  check('F9: filterMerchants hides them only when asked', M.filterMerchants(L, { hideTemporary: true }).map((m) => m.host).join() === 'a.example' && M.filterMerchants(L, {}).length === 2);
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
