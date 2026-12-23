// x402 Endpoint Facts, merchant statements (method 2.2.0), offline: the merchant is an in-process fake that serves its
// 402s and /.well-known/leeway-merchant.json (no network). Checks the fetch rules (https only, 64 KB cap, no redirect,
// 404 = none, robots.txt), the verification with the serving domain, the per-endpoint facts (valid, pay-to swapped,
// price above the maximum), what probe() hands to build(), the key history build() keeps, and that delta() asks a person
// about a merchant key change. Node built-ins only (and the server's own merchant modules).
import crypto from 'node:crypto';
import { fetchStatement, endpointStatement, statementOrigins, STATEMENT_STATUSES } from '../merchant.mjs';
import { probe } from '../probe.mjs';
import { build, mergeMerchant, normStatement, toCsv, serialize } from '../build.mjs';
import { delta } from '../delta.mjs';
import { signStatement } from '../../../server/src/merchant.js';
import { MAX_DOCUMENT_BYTES } from '../../../server/src/merchant-core.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const section = (s) => console.log(`\n— ${s}`);
const noWait = async () => {};
const DAY = 86_400_000;
const NOW = new Date('2026-12-10T12:00:00Z');
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAY = '0x1111111111111111111111111111111111111111', EVIL = '0x9999999999999999999999999999999999999999';

const { privateKey: mk } = crypto.generateKeyPairSync('ed25519');
const { privateKey: mk2 } = crypto.generateKeyPairSync('ed25519');
const draft = (domain, over = {}) => ({ domain, name: 'Shop', endpoints: [{ method: 'GET', path: '/v1/*', accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, pay_to: PAY, max_amount: '10000' }] }], ...over });
const signed = async (domain, key = mk, at = NOW.getTime() - DAY) => JSON.stringify((await signStatement(draft(domain), { signingKey: key, now: at })).doc);
const docs = {
  'shop.example': await signed('shop.example'),
  'swap.example': await signed('swap.example'),
  'pricey.example': await signed('pricey.example'),
  'mirror.example': await signed('shop.example'), // shop's statement served on another domain
  'expired.example': await signed('expired.example', mk, NOW.getTime() - 40 * DAY),
};
const v1 = (payTo, amount) => JSON.stringify({ x402Version: 1, error: 'X-PAYMENT header is required', accepts: [{ scheme: 'exact', network: 'base', asset: USDC, maxAmountRequired: amount, payTo }] });
const reqs = [];
const merchantFetch = async (url, init = {}) => {
  reqs.push({ url, init });
  const u = new URL(url);
  if (u.pathname === '/robots.txt') return u.host === 'robots.example' ? { status: 200, headers: {}, body: 'User-agent: *\nDisallow: /.well-known/' } : { status: 404, headers: {}, body: '' };
  if (u.pathname === '/.well-known/leeway-merchant.json') {
    if (docs[u.host]) return { status: 200, headers: { 'content-type': 'application/json' }, body: docs[u.host] };
    if (u.host === 'big.example') return { status: 200, headers: {}, body: 'x'.repeat(MAX_DOCUMENT_BYTES + 1).slice(0, init.maxBytes ?? Infinity), truncated: true };
    if (u.host === 'moved.example') return { status: 301, headers: { location: 'https://elsewhere.example/x.json' }, body: '' };
    if (u.host === 'garbage.example') return { status: 200, headers: {}, body: '{"statement": {"payload": 1}, "statement": 2}' };
    if (u.host === 'flaky.example') return { status: 503, headers: {}, body: '' };
    return { status: 404, headers: {}, body: 'not found' };
  }
  if (u.host === 'swap.example') return { status: 402, headers: {}, body: v1(EVIL, '10000') };
  if (u.host === 'pricey.example') return { status: 402, headers: {}, body: v1(PAY, '10001') };
  return { status: 402, headers: {}, body: v1(PAY, '10000') };
};
const at = () => NOW;

/* ================= fetching a statement ================= */
section('fetching /.well-known/leeway-merchant.json');
{
  const ok = await fetchStatement('https://shop.example', { fetchImpl: merchantFetch, now: at });
  check('a statement served on its own domain: valid, with its id, expiry and key fingerprint', ok.status === 'valid' && /^lm_[0-9a-f]{16}$/.test(ok.statement_id) && ok.key_fingerprint && ok.document?.statement, JSON.stringify(ok).slice(0, 200));
  const req = reqs.find((r) => r.url === 'https://shop.example/.well-known/leeway-merchant.json');
  check('read with a byte cap just above 64 KB (the guarded fetch stops there)', req && req.init.maxBytes === MAX_DOCUMENT_BYTES + 1);
  check('the same document on another domain: invalid (domain)', (await fetchStatement('https://mirror.example', { fetchImpl: merchantFetch, now: at })).error_code === 'domain');
  check('an expired statement: invalid (expired)', (await fetchStatement('https://expired.example', { fetchImpl: merchantFetch, now: at })).error_code === 'expired');
  const none = await fetchStatement('https://plain.example', { fetchImpl: merchantFetch, now: at });
  check('404: none (no statement published)', none.status === 'none' && !none.error_code);
  check('an oversize statement (cut at 64 KB): refused as invalid (too_large), never parsed', (await fetchStatement('https://big.example', { fetchImpl: merchantFetch, now: at })).error_code === 'too_large');
  const mv = await fetchStatement('https://moved.example', { fetchImpl: merchantFetch, now: at });
  check('a redirect: invalid (redirect), not followed', mv.error_code === 'redirect' && !reqs.some((r) => r.url.startsWith('https://elsewhere.example')));
  check('malformed JSON (duplicate keys): invalid (not_json)', (await fetchStatement('https://garbage.example', { fetchImpl: merchantFetch, now: at })).error_code === 'not_json');
  const fl = await fetchStatement('https://flaky.example', { fetchImpl: merchantFetch, now: at });
  check('HTTP 503: unavailable (says nothing about the merchant)', fl.status === 'unavailable' && fl.error_code === 'http' && fl.http_status === 503);
  const n0 = reqs.length;
  check('http:// and private addresses are never fetched', (await fetchStatement('http://shop.example', { fetchImpl: merchantFetch, now: at })).error_code === 'not_https' && (await fetchStatement('https://127.0.0.1', { fetchImpl: merchantFetch, now: at })).error_code === 'not_https' && reqs.length === n0);
  const thrower = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); };
  check('a fetch that throws: unavailable (fetch), never an exception', (await fetchStatement('https://gone.example', { fetchImpl: thrower, now: at })).error_code === 'fetch');
  const robots = async (u) => ({ allowed: u.host !== 'robots.example', why: 'disallowed by robots.txt' });
  const rb = await fetchStatement('https://robots.example', { fetchImpl: merchantFetch, robots, now: at });
  check('robots.txt disallows the path: not fetched, unavailable', rb.status === 'unavailable' && !reqs.some((r) => r.url === 'https://robots.example/.well-known/leeway-merchant.json'));
}

/* ================= per-endpoint facts ================= */
section('the options an endpoint advertised, against the statement');
{
  const rec = await fetchStatement('https://shop.example', { fetchImpl: merchantFetch, now: at });
  const opt = (payTo, amount) => [{ scheme: 'exact', network: 'base', asset: USDC, pay_to: payTo, amount }];
  const ok = endpointStatement(rec, 'https://shop.example/v1/data', opt(PAY, '10000'));
  check('signed pay-to at the signed maximum: valid, both facts true', ok.status === 'valid' && ok.statement_valid === true && ok.pay_to_in_statement === true && ok.price_within_statement === true, JSON.stringify(ok));
  const sw = endpointStatement(rec, 'https://shop.example/v1/data', opt(EVIL, '10000'));
  check('pay-to swapped: mismatch, "pay_to not in merchant statement"', sw.status === 'mismatch' && sw.pay_to_in_statement === false && sw.reason === 'pay_to not in merchant statement', JSON.stringify(sw));
  const hi = endpointStatement(rec, 'https://shop.example/v1/data', opt(PAY, '10001'));
  check('price one unit above the maximum: mismatch, price_within_statement false', hi.status === 'mismatch' && hi.pay_to_in_statement === true && hi.price_within_statement === false);
  const two = endpointStatement(rec, 'https://shop.example/v1/data', [...opt(PAY, '10000'), ...opt(EVIL, '1')]);
  check('one of two options outside the statement makes the endpoint a mismatch', two.status === 'mismatch' && two.pay_to_in_statement === false);
  const off = endpointStatement(rec, 'https://shop.example/v2/data', opt(PAY, '10000'));
  check('a path the statement does not cover: mismatch (endpoint not in merchant statement)', off.status === 'mismatch' && off.reason === 'endpoint not in merchant statement');
  const blank = endpointStatement(rec, 'https://shop.example/v1/data', [{ scheme: 'exact', network: 'base', asset: USDC, pay_to: PAY }]);
  check('an option without an amount: price unknown (null), not true', blank.price_within_statement === null && blank.pay_to_in_statement === true);
  const n = endpointStatement({ status: 'none', checked_at: NOW.toISOString() }, 'https://x.example/v1/a', opt(PAY, '1'));
  check('no statement: none, statement_valid false, the other facts unknown', n.status === 'none' && n.statement_valid === false && n.pay_to_in_statement === null);
  check('an unavailable origin: statement_valid unknown (null), not false', endpointStatement({ status: 'unavailable' }, 'https://x.example/a', []).statement_valid === null);
  check('every status the column shows is one of valid, mismatch, none, invalid, unavailable', [ok, sw, n].every((s) => STATEMENT_STATUSES.includes(s.status)));
}

/* ================= probe -> build -> delta ================= */
section('probe(), build() and delta() with statements');
const T = (url) => ({ key: url, url, listed: true, sources: ['test'] });
const targets = ['https://shop.example/v1/data', 'https://swap.example/v1/data', 'https://pricey.example/v1/data', 'https://plain.example/v1/data', 'https://mirror.example/v1/data'].map(T);
reqs.length = 0;
const off = await probe({ crawlDoc: { endpoints: targets }, fetchImpl: merchantFetch, wait: noWait, now: at });
check('statements off (the default of probe()): no well-known request, no merchants', !reqs.some((r) => r.url.includes('/.well-known/')) && !off.merchants && off.params.statements === false);
reqs.length = 0;
const run = await probe({ crawlDoc: { endpoints: targets }, fetchImpl: merchantFetch, wait: noWait, now: at, statements: true });
const wk = reqs.filter((r) => r.url.endsWith('/.well-known/leeway-merchant.json'));
check('statements on: one well-known request per origin that served a readable 402', wk.length === 5 && new Set(wk.map((r) => r.url)).size === 5, wk.map((r) => r.url).join(' '));
check('no payment header is ever sent, to the endpoints or the well-known path', reqs.every((r) => !JSON.stringify(r.init.headers ?? {}).match(/payment/i)));
const st = (u) => run.results.find((r) => r.url === u)?.statement;
check('probe: shop valid, swap and pricey mismatch, plain none, mirror invalid (domain)', st('https://shop.example/v1/data')?.status === 'valid' && st('https://swap.example/v1/data')?.status === 'mismatch' && st('https://pricey.example/v1/data')?.status === 'mismatch' && st('https://plain.example/v1/data')?.status === 'none' && st('https://mirror.example/v1/data')?.status === 'invalid' && st('https://mirror.example/v1/data')?.error_code === 'domain', JSON.stringify(run.results.map((r) => r.statement?.status)));
check('probe output: merchants per origin, the served document kept for valid ones, the parsed payload not', run.merchants?.['https://shop.example']?.document?.statement && !('payload' in run.merchants['https://shop.example']) && run.merchants['https://plain.example']?.status === 'none');
check('statementOrigins: https origins with a readable 402, sorted, deduplicated', statementOrigins([{ url: 'https://b.example/x', readable_402: true }, { url: 'https://a.example/y', readable_402: true }, { url: 'https://a.example/z', readable_402: true }, { url: 'https://c.example/q', readable_402: false }]).join() === 'https://a.example,https://b.example');

const doc1 = build({ crawlDoc: { endpoints: targets }, probeDoc: run, now: NOW, exclude: { hosts: new Set(), urls: new Set() } });
const ep = (d, u) => d.endpoints.find((e) => e.key === u);
check('build: each endpoint carries its statement facts', ep(doc1, 'https://shop.example/v1/data')?.statement?.status === 'valid' && ep(doc1, 'https://swap.example/v1/data')?.statement?.reason === 'pay_to not in merchant statement');
check('build: merchants per origin with the key fingerprint and when it was first seen', doc1.merchants?.['https://shop.example']?.key_fingerprint && doc1.merchants['https://shop.example'].key_first_seen_at === NOW.toISOString() && doc1.merchants['https://shop.example'].document);
check('build: summary counts the statements', doc1.summary?.merchant_statements?.valid === 3 && doc1.summary.merchant_statements.none === 1 && doc1.summary.merchant_statements.invalid === 1, JSON.stringify(doc1.summary?.merchant_statements));
check('build: the CSV has a statement column', /,statement$/m.test(toCsv(doc1).split('\n')[0]) && toCsv(doc1).includes(',mismatch'));
check('build: serialize() writes each merchant on its own line', /\n {4}"https:\/\/shop\.example": \{/.test(serialize(doc1)));
check('build is deterministic (same inputs, same file)', serialize(doc1) === serialize(build({ crawlDoc: { endpoints: targets }, probeDoc: run, now: NOW, exclude: { hosts: new Set(), urls: new Set() } })));

// the next run: shop.example signs with a new key
docs['shop.example'] = await signed('shop.example', mk2);
const later = new Date(NOW.getTime() + DAY);
const run2 = await probe({ crawlDoc: { endpoints: targets }, fetchImpl: merchantFetch, wait: noWait, now: () => later, statements: true });
const doc2 = build({ crawlDoc: { endpoints: targets }, probeDoc: run2, prevIndex: doc1, now: later, exclude: { hosts: new Set(), urls: new Set() } });
const m2 = doc2.merchants['https://shop.example'];
check('build: a new merchant key is recorded (fingerprint, key_changed_at, first seen reset)', m2.key_fingerprint !== doc1.merchants['https://shop.example'].key_fingerprint && m2.key_changed_at === later.toISOString() && m2.key_first_seen_at === later.toISOString());
check('build: an unchanged key keeps its first-seen time', doc2.merchants['https://swap.example'].key_first_seen_at === NOW.toISOString() && !doc2.merchants['https://swap.example'].key_changed_at);
const d = delta(doc1, doc2);
check('delta: a merchant key change is a problem for a person to look at', d.problems.some((p) => /merchant key changed on 1 origin\(s\): https:\/\/shop\.example/.test(p)), d.problems.join(' | '));
check('delta: a line on merchant statements', d.lines.some((l) => /^merchant statements: 3 valid of 5 origin\(s\) checked/.test(l)), d.lines.join(' | '));
check('delta: no key change, no merchant problem', !delta(doc1, doc1).problems.some((p) => /merchant key/.test(p)));

// a run without statements keeps the previous records, and an expired statement does not outlive its expiry
const run3 = await probe({ crawlDoc: { endpoints: targets }, fetchImpl: merchantFetch, wait: noWait, now: () => later });
const doc3 = build({ crawlDoc: { endpoints: targets }, probeDoc: run3, prevIndex: doc2, now: later, exclude: { hosts: new Set(), urls: new Set() } });
check('a run without statement checks keeps the previous records and endpoint facts', doc3.merchants['https://shop.example']?.status === 'valid' && ep(doc3, 'https://swap.example/v1/data')?.statement?.status === 'mismatch');
const exp = mergeMerchant(doc2.merchants['https://shop.example'], null, Date.parse(doc2.merchants['https://shop.example'].expires_at) + 1);
check('a carried statement past its expiry: invalid (expired), its document dropped, the key history kept', exp.status === 'invalid' && exp.error_code === 'expired' && !exp.document && exp.key_fingerprint === m2.key_fingerprint);
const far = new Date(Date.parse(m2.expires_at) + DAY);
const doc4 = build({ crawlDoc: { endpoints: targets }, probeDoc: { ...run3, finished_at: far.toISOString() }, prevIndex: doc2, now: far, exclude: { hosts: new Set(), urls: new Set() } });
check('build: endpoint facts of an expired statement turn invalid, never stay valid', ep(doc4, 'https://shop.example/v1/data')?.statement?.status === 'invalid' && ep(doc4, 'https://shop.example/v1/data').statement.pay_to_in_statement === null, JSON.stringify(ep(doc4, 'https://shop.example/v1/data')?.statement));
check('normStatement: unknown statuses, reasons and error codes from a previous file are dropped', normStatement({ status: 'trusted' }) === null && !('reason' in normStatement({ status: 'mismatch', reason: '<b>pay me</b>' })) && !('error_code' in normStatement({ status: 'invalid', error_code: 'hacked' })));
check('mergeMerchant: a record with a status it does not know is dropped', mergeMerchant(null, { status: 'certified' }, NOW.getTime()) === null);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
