// The weekly owner digest, "Your agents this week" (digest.js, docs/DIGEST.md). Offline: fixture ledgers with real hash chains, each
// read by the digest in one child process and by `leeway-mcp ledger export` in another (the money figures must be the
// export's totals, to the cent); the schedule at week, month and year boundaries (UTC only); once per week across
// restarts and across two processes racing for the same week; failed sends retried at most 3 times; the Telegram Bot API
// is the mock in test/fixtures/tg-mock.mjs with a made-up token (nothing contacts Telegram); the settings' config file
// rules; the doctor row; rendering snapshots (test/fixtures/digest/*.html; DIGEST_UPDATE_SNAPSHOTS=1 rewrites them);
// nothing secret, no full address and no reason text in any message.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-digest-'));
const SRC = pathToFileURL(path.resolve('src')).href;
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const CASE = path.resolve('test/fixtures/digest-case.mjs');
const SNAP = path.resolve('test/fixtures/digest');
const UPDATE = process.env.DIGEST_UPDATE_SNAPSHOTS === '1';
const FAKE_TOKEN = '123456:TEST-digest-made-up-token-not-a-bot';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// every child gets a clean environment: no LEEWAY_* from the caller, a scratch HOME, the defaults of a fresh install
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
function home(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(path.join(h, 'state'), { recursive: true });
  const st = path.join(h, 'state');
  const env = {
    ...base, HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    LEEWAY_LEDGER: path.join(st, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(st, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(st, 'grants.json'),
    LEEWAY_SESSIONS: path.join(st, 'sessions.json'), LEEWAY_APPROVALS: path.join(st, 'approvals.json'), LEEWAY_INTENTS: path.join(st, 'intents.json'),
    LEEWAY_OWNER_KEY_FILE: path.join(h, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(h, 'none.json'),
    LEEWAY_DAILY_LIMIT_USD: '50', ...extra,
  };
  return { h, st, env, log: env.LEEWAY_LEDGER_LOG };
}

/* ---------------- fixture ledgers (real hash chains) ---------------- */
const { entryHash } = await import('../src/ledgerhash.js');
const GENESIS = '0'.repeat(64);
function writeLedger(file, bodies) {
  let prev = GENESIS;
  const lines = [...bodies].sort((a, b) => a.t - b.t).map((b, i) => {
    const { t, ...rest } = b;
    const at = new Date(t).toISOString();
    const e = { seq: i + 1, at, day: at.slice(0, 10), ...rest, prev };
    e.hash = entryHash(e);
    prev = e.hash;
    return JSON.stringify(e);
  });
  fs.writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '');
  // the head marker a real ledger has next to it (policy.js writeMark): without it the ledger reads as gone backwards
  const last = lines.length ? JSON.parse(lines.at(-1)) : null;
  fs.writeFileSync(file.replace(/\.jsonl$/, '.head.json'), JSON.stringify(last ? { seq: last.seq, hash: last.hash, at: last.at } : { seq: 0, hash: GENESIS, at: new Date(0).toISOString() }));
  return lines.length;
}
const SECRET_MEMO = 'memo-SECRET-https://evil.example/pay?key=APIKEY-SECRET';
const ADDR = '0x1234567890abcdef1234567890abcdef12345678';
const ADDR2 = '0xfeedfacecafebeef00000000000000000000beef';
const END = Date.parse('2026-12-21T09:00:00Z'); // Monday: the week is 14..20 Dec 2026
const W0 = Date.parse('2026-12-14T00:00:00Z'), W1 = Date.parse('2026-12-21T00:00:00Z');
const spend = (t, valueUsd, counterparty, extra = {}) => ({ t, valueUsd, counterparty, tool: 'x402', chain: 'base', asset: 'USDC', memo: SECRET_MEMO, ...extra });
const ev = (t, kind, extra = {}) => ({ t, kind, ...extra });
const busy = [
  // before the week (counted nowhere in it, but known to the radar: old.example is not new)
  spend(W0 - 3 * DAY, 4, 'old.example'),
  spend(W0 - 1, 9.99, 'old.example'), // 23:59:59.999 on the 13th: outside
  // inside the week, both edges
  spend(W0, 1.25, 'old.example'), // 00:00:00.000 on the 14th: inside
  spend(W0 + 2 * HOUR, 0.005, 'api.example.com'),
  spend(W0 + 3 * HOUR, 0.005, 'api.example.com'),
  spend(W0 + 4 * HOUR, 0.005, 'api.example.com'),
  spend(W0 + DAY + 5 * HOUR, 2.5, 'api.example.com', { session: 'SESS01' }),
  spend(W0 + DAY + 6 * HOUR, 3.333, 'data.example.org', { session: 'SESS01' }),
  spend(W0 + 2 * DAY, 12.4, ADDR, { tool: 'tx', asset: 'USDC', memo: `tx ${SECRET_MEMO}` }),
  spend(W0 + 3 * DAY, 7.77, 'api.example.com', { kind: 'mandate_used', mandate: 'MND1' }),
  spend(W0 + 4 * DAY, 0, 'free.example'),
  spend(W1 - 1, 1.01, 'old.example'), // 23:59:59.999 on the 20th: inside
  spend(W1, 50, 'next.example'), // 00:00 on the 21st: next week
  ev(W0 + DAY, 'session_started', { session: 'SESS01', merchants: ['api.example.com'], maxUsdTotal: 10, maxUsdPerPayment: 3, maxPayments: null, expiresAt: new Date(W0 + DAY + 4 * HOUR).toISOString(), createdVia: 'telegram' }),
  ev(W0 + 2 * DAY - HOUR, 'approval_requested', { approval: 'A1A1A1A1A1A1A1A1', usd: 12.4, counterparty: ADDR, expiresAt: new Date(W0 + 2 * DAY + 14 * MIN).toISOString() }),
  ev(W0 + 2 * DAY - 50 * MIN, 'approval_decided', { approval: 'A1A1A1A1A1A1A1A1', decision: 'approve', by: 'telegram', useBy: new Date(W0 + 2 * DAY + 10 * MIN).toISOString() }),
  ev(W0 + 2 * DAY - MIN, 'approval_used', { approval: 'A1A1A1A1A1A1A1A1' }),
  ev(W0 + 5 * DAY, 'approval_requested', { approval: 'B2B2B2B2B2B2B2B2', usd: 30, counterparty: ADDR2, expiresAt: new Date(W0 + 5 * DAY + 15 * MIN).toISOString() }),
  ev(W0 + 5 * DAY + MIN, 'approval_decided', { approval: 'B2B2B2B2B2B2B2B2', decision: 'deny', by: 'telegram' }),
  ev(W0 + 6 * DAY, 'approval_requested', { approval: 'C3C3C3C3C3C3C3C3', usd: 20, counterparty: 'api.example.com', expiresAt: new Date(W0 + 6 * DAY + 15 * MIN).toISOString() }),
  ev(W0 + 3 * DAY, 'policy_denied', { usd: 600, counterparty: 'big.example', reasons: ['exceeds hard cap of $500'] }),
  ev(W0 + 3 * DAY + MIN, 'policy_denied', { usd: 5, counterparty: 'bad.example', reasons: [`bad.example is on the denylist (${SECRET_MEMO})`], dropped: 2 }),
  ev(W0 + 3 * DAY + 2 * MIN, 'policy_denied', { usd: 30, counterparty: ADDR2, reasons: ["today's spend ($48.00) is above the daily limit of $50"] }),
  ev(W0 + 3 * DAY + 3 * MIN, 'policy_denied', { usd: 1, counterparty: 'x.example', reasons: ['something new and odd'] }),
  ev(W0 - DAY, 'policy_denied', { usd: 1, counterparty: 'x.example', reasons: ['exceeds hard cap of $500'] }), // outside
  ev(W0 + 4 * DAY, 'spend_stop', { by: 'telegram', reason: 'checking something' }),
  ev(W0 + 4 * DAY + HOUR, 'spend_resume', { upTo: 0, upToHash: GENESIS, by: 'cli' }),
  ev(W0 + 5 * DAY, 'spend_stop', { by: 'breaker' }),
];

/* ---------------- 1. the digest's figures are the export's ---------------- */
console.log('— figures match `ledger export` (separate processes, the same ledger file)');
function digestOf(H, end = END, now = end, extra = {}) {
  const r = spawnSync(process.execPath, [CASE], { env: { ...H.env, DIGEST_END: new Date(end).toISOString(), DIGEST_NOW: new Date(now).toISOString(), ...extra }, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1500) }; }
}
function exportOf(H, since, until) {
  const r = spawnSync(process.execPath, ['src/index.js', 'ledger', 'export', '--format', 'json', '--since', since, '--until', until], { env: H.env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1500) }; }
}
const B = home('busy');
writeLedger(B.log, busy);
const bd = digestOf(B);
const bx = exportOf(B, '2026-12-14', '2026-12-20');
const D = bd.digest;
check('digest composed from the verified fixture ledger', D?.ok === true && D.ledger.ok && D.ledger.entries === busy.length, JSON.stringify(bd).slice(0, 800));
check('ledger export of the same days ran', Array.isArray(bx?.rows), JSON.stringify(bx).slice(0, 400));
check('spends = the export\'s spend count (both week edges in, the day before and the next Monday out)', D?.spent.spends === bx?.totals?.spends && D.spent.spends === 10, `${D?.spent.spends} vs ${bx?.totals?.spends}`);
check('spent USD = the export total, exact and rounded half-up to cents', D?.spent.usdExact === bx?.totals?.usd_exact && D.spent.usd === bx.totals.usd && D.spent.usdExact === '28.278', `${D?.spent.usdExact} ${D?.spent.usd} vs ${bx?.totals?.usd_exact} ${bx?.totals?.usd}`);
const top = [...(bx?.totals?.by_counterparty ?? [])].slice(0, 3);
check('top counterparties = the export\'s by_counterparty order and amounts', JSON.stringify(D?.top.map((g) => g.usd)) === JSON.stringify(top.map((g) => g.usd)) && D.top[0].counterparty === '0x1234…5678' && D.top[1].counterparty === 'api.example.com', JSON.stringify([D?.top, top]));
const big = (bx?.rows ?? []).filter((r) => ['spend', 'mandate_used'].includes(r.kind)).sort((a, b) => Number(b.usd_value) - Number(a.usd_value))[0];
check('biggest payment = the export\'s largest spend row', D?.biggest?.usd === Number(Number(big?.usd_value).toFixed(2)) && D.biggest.seq === big.seq && D.biggest.counterparty === '0x1234…5678');
const bday = [...(bx?.totals?.by_day ?? [])].sort((a, b) => b.usd - a.usd)[0];
check('busiest day = the export\'s by_day maximum', D?.spent.busiestDay?.day === bday?.key && D.spent.busiestDay.usd === bday.usd, JSON.stringify([D?.spent.busiestDay, bday]));
check('held for you: 3 requests in the week, 1 approved, 1 denied, 1 still waiting at the week\'s end or expired', D?.held.requested === 3 && D.held.approved === 1 && D.held.denied === 1 && D.held.expiredUnused + D.held.pending === 1, JSON.stringify(D?.held));
check('refused by policy: 6 (a folded entry counts its dropped ones), by category, the entry before the week not counted', D?.refused.count === 6 && JSON.stringify(D.refused.reasons) === JSON.stringify([{ label: 'denylist', n: 3 }, { label: 'daily limit', n: 1 }, { label: 'hard cap', n: 1 }, { label: 'other', n: 1 }]), JSON.stringify(D?.refused));
check('sessions: 1 started, $5.83 paid through it', D?.sessions.started === 1 && D.sessions.used === 1 && D.sessions.usd === 5.83, JSON.stringify(D?.sessions));
check('STOPs: 2 (Telegram, circuit breaker), 1 lifted', D?.stops.count === 2 && D.stops.resumed === 1 && D.stops.by.map((b) => b.who).join() === 'Telegram,circuit breaker', JSON.stringify(D?.stops));
check('radar over the week: new merchants and the new address counted, old.example not new', D?.unusual.newMerchants === 3 && D.unusual.newCounterparties === 1, JSON.stringify(D?.unusual));
check('the money figures are not floats summed: 3 x $0.005 stays $0.015 in the exact total ($28.278, shown $28.28)', D?.spent.usdExact === '28.278' && D.spent.usd === 28.28);

// a second, larger ledger: many fractional amounts over several weeks, the figures still agree at every week
{
  const L = [];
  let seed = 7;
  const r = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let i = 0; i < 400; i++) L.push(spend(Date.parse('2026-11-01T00:00:00Z') + Math.floor(r() * 60 * DAY), Math.round(r() * 1000) / 1000, ['a.example', 'b.example', ADDR, ADDR2][Math.floor(r() * 4)]));
  const H = home('many');
  writeLedger(H.log, L);
  let all = true, detail = '';
  for (const end of ['2026-11-16', '2026-11-30', '2026-12-07', '2026-12-28']) {
    const t = Date.parse(`${end}T09:00:00Z`);
    const d = digestOf(H, t).digest;
    const x = exportOf(H, new Date(t - 7 * DAY).toISOString().slice(0, 10), new Date(t - DAY).toISOString().slice(0, 10));
    if (!x?.totals || !d?.spent || !(d.spent.usdExact === x.totals.usd_exact && d.spent.spends === x.totals.spends && d.spent.usd === x.totals.usd)) { all = false; detail += `${end}: ${d?.spent.usdExact}/${x?.totals?.usd_exact} `; }
  }
  check('400 fractional spends over 9 weeks: every week\'s spends and USD = the export of the same days', all, detail);
}

// a ledger that fails verification: nothing is computed from it
{
  const H = home('tampered');
  writeLedger(H.log, busy.slice(0, 8));
  const lines = fs.readFileSync(H.log, 'utf8').split('\n');
  lines[4] = lines[4].replace('"valueUsd":0.005', '"valueUsd":0.5');
  fs.writeFileSync(H.log, lines.join('\n'));
  const r = digestOf(H);
  check('tampered ledger: the digest says it fails verification and carries no figure', r.digest?.ok === false && r.digest.ledger.ok === false && !('spent' in r.digest) && /Ledger fails verification/.test(r.html) && !/\$\d/.test(r.html), JSON.stringify(r).slice(0, 500));
}
// an empty ledger: a quiet week
{
  const H = home('empty');
  writeLedger(H.log, []);
  const r = digestOf(H);
  check('empty ledger: a quiet week, no payments, still the ledger line', r.digest?.ok === true && r.digest.spent.spends === 0 && /A quiet week/.test(r.html) && /Ledger: verified · 0 entries/.test(r.html), r.html ?? r.error);
}

/* ---------------- 2. rendering ---------------- */
console.log('— rendering');
const html = bd.html ?? '';
check('title: bold with an emoji, the week as dates', html.startsWith('<b>📬 Your agents this week</b> · 14–20 Dec 2026\n') && !/Leeway Week/.test(html));
check('one blockquote list, an italic version line and an italic call to action', (html.match(/<blockquote>/g) ?? []).length === 1 && /<\/blockquote>\n<i>leeway-mcp 9\.9\.9-test · to update/.test(html) && /<i>The whole week: <code>leeway-mcp radar --days 7<\/code> 👈<\/i>$/.test(html));
check('figures in the message: spent, top, biggest, held, refused, sessions, STOP, radar, ledger', ['<b>$28.28</b> spent in 10 payments', 'daily limit $50.00', 'Top: <code>0x1234…5678</code> $12.40', 'Biggest payment: $12.40 to <code>0x1234…5678</code>', 'Held for you: 3 · 1 approved · 1 denied', 'Refused by policy: 6 · denylist ×3, daily limit ×1, hard cap ×1, other ×1', 'Sessions: 1 started · $5.83 paid through 1 session', 'STOP: 2 (Telegram, circuit breaker) · 1 lifted', 'Radar: 3 new merchants · 1 new counterparty', `Ledger: verified · ${busy.length} entries · head <code>`].every((s) => html.includes(s)), html);
check('privacy: no memo, no URL, no reason text, no full address, no token', !/SECRET|evil\.example|APIKEY|https?:|denylist \(|above the daily limit of|exceeds hard cap/.test(html) && !html.includes(ADDR) && !html.includes(ADDR2) && !html.includes(FAKE_TOKEN));
check('every counterparty sits in <code> (Telegram does not link a host there)', !/[^>]api\.example\.com/.test(html) && html.includes('<code>api.example.com</code>'));
check('under Telegram\'s 4096 characters', html.length < 3500, String(html.length));
const R = await import('../src/digest.js');
{
  const d = { ...D, top: [{ counterparty: '<b>x</b>&amp;\u202e.example', usd: 1, spends: 1 }] };
  const h = R.renderDigest(d, { app: null }).html;
  check('a counterparty with markup and a bidi override is escaped, the override shown as \\u202e', h.includes('<code>&lt;b&gt;x&lt;/b&gt;&amp;amp;\\u202e.example</code>'), h.slice(0, 400));
}
check('no app button without LEEWAY_MINIAPP_URL', JSON.stringify(bd.keyboard) === '[]');
check('app button: a t.me Mini App link opens #insights via startapp (any chat)', JSON.stringify(R.appButton(R.parseAppUrl('https://t.me/LeewayProBot/app'), { privateChat: false })) === JSON.stringify({ text: '📊 Open in app', url: 'https://t.me/LeewayProBot/app?startapp=insights' }));
check('app button: an https web app URL is a web_app button on #/insights in a private chat', JSON.stringify(R.appButton(R.parseAppUrl('https://leeway.icu/app/'), { privateChat: true })) === JSON.stringify({ text: '📊 Open in app', web_app: { url: 'https://leeway.icu/app/#/insights' } }));
check('app button: none for a web app URL in a group chat (Telegram refuses web_app there)', R.appButton(R.parseAppUrl('https://leeway.icu/app/'), { privateChat: false }) === null);
{
  const h = R.renderDigest(D, { app: R.parseAppUrl('https://t.me/LeewayProBot/app') });
  check('with a button the call to action points at it', /<i>Open the app for the whole week 👇<\/i>$/.test(h.html) && h.keyboard[0][0].url.endsWith('?startapp=insights'));
}
check('labels: a week across months and years', R.rangeLabel('2026-11-30', '2026-12-06') === '30 Nov – 6 Dec 2026' && R.rangeLabel('2026-12-28', '2027-01-03') === '28 Dec 2026 – 3 Jan 2027' && R.rangeLabel('2026-12-14', '2026-12-20') === '14–20 Dec 2026');
check('short form: an address as 0x1234…5678, a long host cut to 40', R.shortParty(ADDR) === '0x1234…5678' && R.shortParty(`${'abc.'.repeat(15)}example`).length === 40);
// hands-on review 1.10, F6: per address family, first 4 and last 4 (Stellar: the type letter, then 4); never most of an id
{
  const SOL = '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV', SOL32 = '11111111111111111111111111111111';
  const GST = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H', CST = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';
  check('F6: a Solana id is shown as its first 4 and last 4 (was 39 of 43 characters)', R.shortParty(SOL) === '7EcD…FLtV' && R.shortParty(SOL32) === '1111…1111', R.shortParty(SOL));
  check('F6: a Stellar account or contract id as G or C, 4, …, 4', R.shortParty(GST) === 'GBRPY…OX2H' && R.shortParty(CST) === 'CA3D5…GAXE', `${R.shortParty(GST)} ${R.shortParty(CST)}`);
  check('F6: an EVM address in lower or upper case, as 0x + 4 … 4', R.shortParty(ADDR.toLowerCase()) === R.shortParty(ADDR) && R.shortParty('0x' + 'AB'.repeat(20)) === '0xABAB…ABAB');
  check('F6: an id inside a longer counterparty (kyberswap:<chain>:<token>) is shortened too', R.shortParty('kyberswap:base:0x4200000000000000000000000000000000000006') === 'kyberswap:base:0x4200…0006');
  check('F6: hosts keep their words', R.shortParty('api.example.com') === 'api.example.com' && R.shortParty('merchant.example.com:8443') === 'merchant.example.com:8443');
  const most = [SOL, SOL32, GST, CST, ADDR, '0x' + 'ab'.repeat(20), 'x'.repeat(30)].map((x) => [x, R.shortParty(x)]).filter(([x, y]) => y.replace('…', '').length > 10);
  check('F6: no id keeps more than 9 of its characters', most.length === 0, JSON.stringify(most));
}
check('reason categories', [['exceeds hard cap of $500', 'hard cap'], ['spending is stopped by the owner', 'spending stopped'], ['policy rule "night": no payments at night', 'policy file rule'], ['counterparty 0xab… is a look-alike of 0xab…', 'look-alike address'], ['exceeds the per-transaction limit of $25', 'per-transaction limit'], ['recipient is LISTED (OFAC SDN)', 'sanctions screening'], ['', 'other']].every(([r, c]) => R.reasonCategory(r) === c));

// the radar items: "unusual hours" is left out of the weekly message; a cost-per-call change is never called a price
{
  const H = home('quiet-hours', { LEEWAY_RADAR_QUIET_HOURS_UTC: '22-6' });
  writeLedger(H.log, busy);
  const r = digestOf(H, END, END, { DIGEST_RADAR: '1' });
  check('radar raised unusual_hours over the week (quiet hours 22-6, spends at 00:00-04:00 UTC)', r.radarRules?.includes('unusual_hours'), JSON.stringify(r.radarRules ?? r.error));
  check('"unusual hours" is not in the digest (data or message)', r.digest?.ok === true && !r.digest.unusual.other.some((o) => o.rule === 'unusual_hours') && !/unusual hours/.test(r.html), JSON.stringify(r.digest?.unusual));
  const h = R.renderDigest({ ...D, unusual: { ...D.unusual, priceChanges: 2 } }, { app: null }).html;
  check('a cost-per-call change is worded as such, never "price"', h.includes('2 cost-per-call changes on a paid URL') && !/price/i.test(h), h);
}
// a skipped week: the next message says so when the ledger has entries in it
{
  const r = digestOf(B, END, END, { DIGEST_SKIPPED: '2026-12-14' });
  check('skipped week before: the note names it and counts its ledger entries (3 in 7–13 Dec)', r.digest?.skippedWeek?.label === '7–13 Dec 2026' && r.digest.skippedWeek.entries === 3 && r.html.includes('⚠️ No weekly message is recorded as sent for 7–13 Dec 2026, and the ledger has 3 entries in that week: <code>leeway-mcp radar --days 14</code>'), JSON.stringify(r.digest?.skippedWeek) + (r.html ?? r.error));
  const r3 = digestOf(B, END, END, { DIGEST_SKIPPED: '2026-12-07' });
  check('a skipped key that is not the week just before: no note', r3.digest?.ok === true && r3.digest.skippedWeek === null && !/No weekly message/.test(r3.html));
  check('no skipped week: no note', D.skippedWeek === null && !/No weekly message/.test(html));
  const E = home('quiet-before');
  writeLedger(E.log, busy.filter((b) => b.t >= W0));
  const r4 = digestOf(E, END, END, { DIGEST_SKIPPED: '2026-12-14' });
  check('the week before had no ledger entries: no note (nothing was missed)', r4.digest?.ok === true && r4.digest.skippedWeek === null, JSON.stringify(r4.digest?.skippedWeek));
  const gk = R.weekEndingAt(END);
  const st = (weeks) => ({ v: 1, weeks: Object.fromEntries(Object.entries(weeks).map(([k, status]) => [k, { status, at: '2026-12-01T00:00:00.000Z', attempts: 1, by: 'schedule' }])) });
  check('gap: an earlier week sent, the week before missing', JSON.stringify(R.previousWeekGap(st({ '2026-12-07': 'sent' }), gk)) === JSON.stringify({ key: '2026-12-14' }));
  check('gap: the week before failed every attempt', R.previousWeekGap(st({ '2026-11-30': 'sent', '2026-12-14': 'failed' }), gk)?.key === '2026-12-14');
  check('gap: none when the week before was sent', R.previousWeekGap(st({ '2026-12-07': 'sent', '2026-12-14': 'sent' }), gk) === null);
  check('gap: none for a first digest ever (no earlier week sent)', R.previousWeekGap(st({}), gk) === null && R.previousWeekGap(st({ '2026-12-14': 'failed' }), gk) === null);
}

// snapshots of the rendered messages
fs.mkdirSync(SNAP, { recursive: true });
const snaps = {
  'busy.html': R.renderDigest(D, { app: null }).html,
  'busy-button.html': R.renderDigest(D, { app: R.parseAppUrl('https://t.me/LeewayProBot/app') }).html,
  'quiet.html': R.renderDigest({ ...D, spent: { spends: 0, usd: 0, usdExact: '0', busiestDay: null }, top: [], biggest: null, held: { requested: 0, approved: 0, denied: 0, expiredUnused: 0, pending: 0 }, refused: { count: 0, reasons: [] }, guard: { refused: 0 }, sessions: { started: 0, used: 0, usd: 0 }, stops: { count: 0, by: [], resumed: 0, inForce: false }, unusual: { newMerchants: 0, newCounterparties: 0, priceChanges: 0, other: [] } }, { app: null }).html,
  'broken.html': R.renderDigest({ ...D, ok: false, ledger: { ok: false, firstBadSeq: 5 } }, { app: null }).html,
};
for (const [f, h] of Object.entries(snaps)) {
  const p = path.join(SNAP, f);
  if (UPDATE || !fs.existsSync(p)) fs.writeFileSync(p, `${h}\n`);
  // line endings as committed (a Windows autocrlf checkout makes them CRLF): compared without them
  check(`snapshot ${f}`, fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n') === `${h}\n`, h);
}

/* ---------------- 3. the schedule (UTC; week boundaries) ---------------- */
console.log('— schedule');
const cfg = (day, hour) => ({ ...R.loadDigestConfig({ LEEWAY_TELEGRAM_DIGEST: 'weekly', LEEWAY_TELEGRAM_DIGEST_DAY: day, LEEWAY_TELEGRAM_DIGEST_UTC_HOUR: String(hour) }).cfg });
const iso = (t) => new Date(t).toISOString();
const mon9 = cfg('mon', 9);
check('defaults: off, Monday, 09:00 UTC, no app', JSON.stringify(R.loadDigestConfig({}).cfg) === JSON.stringify({ mode: 'off', day: 1, dayName: 'mon', hour: 9, app: null }));
check('slot: at the send time exactly it is that send time', iso(R.slotAt(Date.parse('2026-12-21T09:00:00Z'), mon9)) === '2026-12-21T09:00:00.000Z');
check('slot: 1 ms before, it is the week before', iso(R.slotAt(Date.parse('2026-12-21T08:59:59.999Z'), mon9)) === '2026-12-14T09:00:00.000Z');
check('slot: on a Sunday night it is the Monday before', iso(R.slotAt(Date.parse('2026-12-27T23:59:59Z'), mon9)) === '2026-12-21T09:00:00.000Z');
check('slot: Sunday 23:00 UTC', iso(R.slotAt(Date.parse('2026-12-27T23:30:00Z'), cfg('sun', 23))) === '2026-12-27T23:00:00.000Z' && iso(R.slotAt(Date.parse('2026-12-27T22:59:00Z'), cfg('sun', 23))) === '2026-12-20T23:00:00.000Z');
check('slot: midnight on a Thursday across a month end', iso(R.slotAt(Date.parse('2026-12-31T00:00:00Z'), cfg('thu', 0))) === '2026-12-31T00:00:00.000Z' && iso(R.slotAt(Date.parse('2027-01-06T12:00:00Z'), cfg('thu', 0))) === '2026-12-31T00:00:00.000Z');
check('slot: across a leap day', iso(R.slotAt(Date.parse('2028-03-01T10:00:00Z'), cfg('tue', 10))) === '2028-02-29T10:00:00.000Z');
check('next send: a week later', iso(R.nextSlotAfter(Date.parse('2026-12-21T09:00:00Z'), mon9)) === '2026-12-28T09:00:00.000Z');
const wk = R.weekEndingAt(Date.parse('2027-01-04T09:00:00Z'));
check('week: the 7 whole UTC days before the send day, across the year end', wk.fromDay === '2026-12-28' && wk.lastDay === '2027-01-03' && wk.key === '2027-01-04' && wk.to - wk.from === 7 * DAY && iso(wk.to) === '2027-01-04T00:00:00.000Z');
check('week: any time on the send day gives the same week', R.weekEndingAt(Date.parse('2026-12-21T00:00:00Z')).key === R.weekEndingAt(Date.parse('2026-12-21T23:59:59.999Z')).key);
check('day names: full names and any case', cfg('Sunday', 5).day === 7 && cfg('WED', 5).day === 3);
const bad = R.loadDigestConfig({ LEEWAY_TELEGRAM_DIGEST: 'daily', LEEWAY_TELEGRAM_DIGEST_DAY: 'someday', LEEWAY_TELEGRAM_DIGEST_UTC_HOUR: '24', LEEWAY_MINIAPP_URL: 'http://leeway.icu/app/' });
check('invalid values are errors (the server refuses to start) and the digest stays off', bad.errors.length === 4 && bad.cfg.mode === 'off' && bad.errors.some((x) => /LEEWAY_TELEGRAM_DIGEST="daily"/.test(x)) && bad.errors.some((x) => /LEEWAY_MINIAPP_URL must be https/.test(x)));
check('LEEWAY_MINIAPP_URL: no query, fragment or user part; a t.me link needs bot and app', ['https://leeway.icu/app/?x=1', 'https://leeway.icu/app/#/x', 'https://u:p@leeway.icu/', 'https://t.me/LeewayProBot', 'javascript:alert(1)'].every((u) => R.loadDigestConfig({ LEEWAY_MINIAPP_URL: u }).errors.length === 1));
check('a valid value with an invalid one next to it still turns the digest off', R.loadDigestConfig({ LEEWAY_TELEGRAM_DIGEST: 'weekly', LEEWAY_TELEGRAM_DIGEST_UTC_HOUR: '7pm' }).cfg.mode === 'off');

/* ---------------- 4. once per week: restarts, retries, two processes ---------------- */
console.log('— once per week');
{
  const H = home('once');
  writeLedger(H.log, busy);
  // in this process: a scratch state file and an injected sender
  const file = path.join(H.st, 'digest.json');
  const sent = [];
  const okSend = async (h, kb) => { sent.push({ h, kb }); return 700 + sent.length; };
  const compose = () => D, render = (d) => R.renderDigest(d, { app: null });
  const t0 = Date.parse('2026-12-21T09:05:00Z');
  let r = await R.deliverWeek({ end: t0, now: t0, file, send: okSend, compose, render });
  check('first send of the week: sent, the message id kept', r.status === 'sent' && r.messageId === 701 && R.readDigestState(file, t0).weeks['2026-12-21'].status === 'sent');
  r = await R.deliverWeek({ end: t0, now: t0 + HOUR, file, send: okSend, compose, render });
  check('the same week again (a restart, another tick): skipped, nothing sent', r.status === 'skipped' && /already sent/.test(r.reason) && sent.length === 1);
  r = await R.deliverWeek({ end: t0, now: t0 + HOUR, file, send: okSend, compose, render, force: true, by: 'send-now' });
  check('send-now --force sends it again and records it', r.status === 'sent' && sent.length === 2 && R.readDigestState(file, t0 + HOUR).weeks['2026-12-21'].by === 'send-now');
  // failures: retried after 15 minutes, at most 3 attempts
  const f2 = path.join(H.st, 'digest-fail.json');
  let tries = 0;
  const down = async () => { tries++; return null; };
  r = await R.deliverWeek({ end: t0, now: t0, file: f2, send: down, compose, render });
  const r2 = await R.deliverWeek({ end: t0, now: t0 + 5 * MIN, file: f2, send: down, compose, render });
  check('a failed send is recorded; tried again only after 15 minutes', r.status === 'failed' && r2.status === 'skipped' && tries === 1 && R.readDigestState(f2, t0).weeks['2026-12-21'].attempts === 1);
  await R.deliverWeek({ end: t0, now: t0 + 16 * MIN, file: f2, send: down, compose, render });
  await R.deliverWeek({ end: t0, now: t0 + 32 * MIN, file: f2, send: down, compose, render });
  const r4 = await R.deliverWeek({ end: t0, now: t0 + 48 * MIN, file: f2, send: down, compose, render });
  check('at most 3 attempts in a week', tries === 3 && r4.status === 'skipped' && R.readDigestState(f2, t0 + HOUR).weeks['2026-12-21']?.attempts === 3);
  const throws = async () => { throw new Error('boom'); };
  const f3 = path.join(H.st, 'digest-throw.json');
  r = await R.deliverWeek({ end: t0, now: t0, file: f3, send: throws, compose, render });
  check('a sender that throws is a failed attempt, never a crash', r.status === 'failed');
  // a send that was in flight when its process died: never repeated
  const f4 = path.join(H.st, 'digest-lost.json');
  fs.writeFileSync(f4, JSON.stringify({ v: 1, weeks: { '2026-12-21': { status: 'sending', at: new Date(t0).toISOString(), attempts: 1, by: 'schedule' } } }));
  r = await R.deliverWeek({ end: t0, now: t0 + HOUR, file: f4, send: okSend, compose, render });
  check('a send lost with its process is not repeated (no two copies)', r.status === 'skipped' && sent.length === 2);
  // a planted record from the future does not silence the week
  const f5 = path.join(H.st, 'digest-future.json');
  fs.writeFileSync(f5, JSON.stringify({ v: 1, weeks: { '2026-12-21': { status: 'sent', at: '2030-01-01T00:00:00Z', attempts: 1 } }, junk: 1 }));
  r = await R.deliverWeek({ end: t0, now: t0, file: f5, send: okSend, compose, render });
  check('a record dated in the future is ignored', r.status === 'sent');
  fs.writeFileSync(f5, '{not json');
  check('an unreadable state file reads as empty', JSON.stringify(R.readDigestState(f5)) === JSON.stringify({ v: 1, weeks: {} }));
  // the gap reaches compose: the week before missing from the state file, an earlier one sent
  const f7 = path.join(H.st, 'digest-gap.json');
  fs.writeFileSync(f7, JSON.stringify({ v: 1, weeks: { '2026-12-07': { status: 'sent', at: '2026-12-07T09:01:00.000Z', attempts: 1, by: 'schedule' } } }));
  const seen = [];
  r = await R.deliverWeek({ end: t0, now: t0, file: f7, send: okSend, compose: (o) => { seen.push(o.skipped); return D; }, render });
  check('deliverWeek: the week before not recorded as sent is passed to compose as skipped', r.status === 'sent' && seen[0]?.key === '2026-12-14', JSON.stringify(seen));
  r = await R.deliverWeek({ end: t0 + 7 * DAY, now: t0 + 7 * DAY, file: f7, send: okSend, compose: (o) => { seen.push(o.skipped); return D; }, render });
  check('deliverWeek: the next week (the week before sent) has no gap', r.status === 'sent' && seen[1] === null, JSON.stringify(seen));
  const dd = R.digestDoctor({ cfg: mon9, enabled: true, privateChat: true, file: f7, now: t0 + 7 * DAY + HOUR });
  check('doctor row names the last week sent', dd[0] === 'ok' && /last sent: 21–27 Dec 2026/.test(dd[1]), dd[1]);
  fs.writeFileSync(f7, JSON.stringify({ v: 1, weeks: { '2026-12-14': { status: 'sent', at: '2026-12-14T09:01:00.000Z', attempts: 1, by: 'schedule' }, '2026-12-21': { status: 'failed', at: '2026-12-21T09:01:00.000Z', attempts: 2, by: 'schedule' } } }));
  const df = R.digestDoctor({ cfg: mon9, enabled: true, privateChat: true, file: f7, now: t0 + HOUR });
  check('doctor row: the last week sent and the failed one after it', df[0] === 'warn' && /last sent: 7–13 Dec 2026 · 14–20 Dec 2026 failed \(2 attempt\(s\)\)/.test(df[1]), df[1]);
  // the tick: due only within 48 hours after the send time, off without Telegram or with mode off
  const tick = (now, over = {}) => R.digestTick({ now, cfg: mon9, enabled: true, file: path.join(H.st, 'digest-tick.json'), send: okSend, compose, render, ...over });
  check('tick before the send time: not due (the week before is past its catch-up window)', (await tick(Date.parse('2026-12-21T08:59:00Z'))).status === 'not-due');
  check('tick 47 h after the send time: catches up and sends', (await tick(Date.parse('2026-12-23T08:00:00Z'))).status === 'sent');
  check('tick 48 h after: not due (never days late)', (await tick(Date.parse('2026-12-23T09:00:00Z'), { file: path.join(H.st, 'digest-late.json') })).status === 'not-due');
  check('tick with mode off, or without a Telegram owner chat: off', (await tick(t0, { cfg: { ...mon9, mode: 'off' } })).status === 'off' && (await tick(t0, { enabled: false })).status === 'off');
  // the state file keeps the last 26 weeks
  const f6 = path.join(H.st, 'digest-keep.json');
  for (let i = 0; i < 30; i++) { const t = t0 + i * 7 * DAY; await R.deliverWeek({ end: t, now: t, file: f6, send: okSend, compose, render }); }
  const kept = Object.keys(R.readDigestState(f6, t0 + 400 * DAY).weeks);
  check('the state file keeps the last 26 weeks only', kept.length === 26 && kept[0] === R.weekEndingAt(t0 + 4 * 7 * DAY).key);
}

// through the real Telegram path (telegram.js sendOwnerCard) against the mock, with a made-up token, in child processes
{
  const H = home('tg', { LEEWAY_TELEGRAM_BOT_TOKEN: FAKE_TOKEN, LEEWAY_TELEGRAM_CHAT_ID: '4242', LEEWAY_MINIAPP_URL: 'https://t.me/LeewayProBot/app', LEEWAY_TELEGRAM_DIGEST: 'weekly' });
  writeLedger(H.log, busy);
  const mock = path.join(H.h, 'tg-mock.json');
  fs.writeFileSync(mock, JSON.stringify({ down: false, pinned: null, messages: {}, nextId: 100, calls: [] }));
  H.env.TG_MOCK_STATE = mock;
  const cli = (...a) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', 'digest', ...a], { env: H.env, encoding: 'utf8', timeout: 60000 });
  let p = cli('send-now', '--json');
  const st = () => JSON.parse(fs.readFileSync(mock, 'utf8'));
  const sends = () => st().calls.filter((c) => c.method === 'sendMessage');
  const s0 = sends()[0]?.body;
  check('send-now: one sendMessage to the owner chat, HTML, no link preview', p.status === 0 && /"status":"sent"/.test(p.stdout) && sends().length === 1 && s0.chat_id === '4242' && s0.parse_mode === 'HTML' && s0.disable_web_page_preview === true, `${p.stdout}${p.stderr}`);
  check('send-now: the message is the digest, with the Open in app button (startapp=insights)', /^<b>📬 Your agents this week<\/b>/.test(s0?.text) && JSON.stringify(s0?.reply_markup) === JSON.stringify({ inline_keyboard: [[{ text: '📊 Open in app', url: 'https://t.me/LeewayProBot/app?startapp=insights' }]] }));
  check('send-now: nothing secret in the request body', !JSON.stringify(s0).includes(FAKE_TOKEN) && !/SECRET|evil\.example/.test(JSON.stringify(s0)));
  p = cli('send-now', '--json');
  check('send-now twice in one week: the second is skipped (exit 0), nothing sent', p.status === 0 && /"status":"skipped"/.test(p.stdout) && sends().length === 1, p.stdout + p.stderr);
  p = cli('send-now', '--force');
  check('send-now --force: sent again', p.status === 0 && /^sent: Your agents this week, /.test(p.stdout) && sends().length === 2, p.stdout + p.stderr);
  // Telegram down: exit 1, recorded as failed, doctor warns
  fs.writeFileSync(mock, JSON.stringify({ ...st(), down: true }));
  const H2 = { ...H, env: { ...H.env, LEEWAY_LEDGER_LOG: H.log } };
  fs.rmSync(path.join(H.st, 'digest.json'), { force: true });
  p = cli('send-now');
  check('Telegram down: not sent, exit 1, the week recorded as failed', p.status === 1 && /not sent: Telegram did not take the message/.test(p.stdout) && R.readDigestState(path.join(H.st, 'digest.json')).weeks[R.weekEndingAt(Date.now()).key]?.status === 'failed', p.stdout + p.stderr);
  const doc = spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', 'doctor'], { env: H2.env, encoding: 'utf8', timeout: 90000 });
  check('doctor: a warning row for the failed week, with the fix', /! weekly digest\s+weekly, mon 09:00 UTC · none sent yet · [^·]+ \d{4} failed \(1 attempt\(s\)\) · app button: Mini App link/.test(doc.stdout) && /digest send-now/.test(doc.stdout), doc.stdout.split('\n').filter((l) => /digest/.test(l)).join('\n') || doc.stdout.slice(-800));
  fs.writeFileSync(mock, JSON.stringify({ ...st(), down: false }));
  // two processes at the same tick, the same week: exactly one message
  const tickCode = path.join(H.h, 'tick.mjs');
  fs.writeFileSync(tickCode, `const D = await import('${SRC}/digest.js');\nconst r = await D.digestTick({ now: Date.parse('2026-12-21T09:01:00Z') });\nconsole.log(JSON.stringify({ status: r.status }));\n`);
  fs.rmSync(path.join(H.st, 'digest.json'), { force: true });
  const before = sends().length;
  const run = () => new Promise((ok) => { const c = spawn(process.execPath, ['--import', MOCK, tickCode], { env: H.env }); let out = ''; c.stdout.on('data', (b) => { out += b; }); c.on('close', () => ok(out.trim())); });
  const outs = await Promise.all([run(), run(), run()]);
  const statuses = outs.map((o) => { try { return JSON.parse(o.split('\n').at(-1)).status; } catch { return o; } }).sort();
  check('three processes at the same tick: one sends, the others skip', sends().length - before === 1 && statuses.join() === 'sent,skipped,skipped', `${statuses.join()} · ${sends().length - before}`);
  // a restart: a new process after the send skips the week
  const later = spawnSync(process.execPath, ['--import', MOCK, tickCode], { env: H.env, encoding: 'utf8', timeout: 60000 });
  check('a restarted process skips the week already sent', /"status":"skipped"/.test(later.stdout) && sends().length - before === 1, later.stdout + later.stderr);
  // preview never sends
  const n = sends().length;
  p = cli('preview');
  check('digest preview prints the digest and the button, sends nothing', p.status === 0 && /📬 Your agents this week · /.test(p.stdout) && /\[button\] 📊 Open in app -> https:\/\/t\.me\/LeewayProBot\/app\?startapp=insights/.test(p.stdout) && /nothing was sent/.test(p.stdout) && sends().length === n, p.stdout + p.stderr);
  p = cli('preview', '--json');
  let pj = null; try { pj = JSON.parse(p.stdout); } catch { /* */ }
  check('digest preview --json: the digest data, the HTML and the keyboard', pj?.digest?.ok === true && typeof pj.html === 'string' && pj.keyboard.length === 1);
  // a group chat: a web_app URL gives no button
  const G = spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', 'digest', 'preview', '--json'], { env: { ...H.env, LEEWAY_TELEGRAM_CHAT_ID: '-100123', LEEWAY_MINIAPP_URL: 'https://leeway.icu/app/' }, encoding: 'utf8', timeout: 60000 });
  let gj = null; try { gj = JSON.parse(G.stdout); } catch { /* */ }
  check('group owner chat + web app URL: no button (web_app works in private chats only)', gj && gj.keyboard.length === 0, G.stdout.slice(0, 300) + G.stderr);
  check('send-now without Telegram: refused, exit 1', spawnSync(process.execPath, ['src/index.js', 'digest', 'send-now'], { env: { ...H.env, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '' }, encoding: 'utf8', timeout: 60000 }).status === 1);
  check('the mock saw only the made-up token', st().calls.length > 0 && !JSON.stringify(st().calls).includes('SECRET'));
}

/* ---------------- 5. config file rules and doctor ---------------- */
console.log('— config file and doctor');
{
  const C = await import('../src/configfile.js');
  const merge = (envIn, text, trusted = false) => { const env = { ...envIn }; const { values, errors } = C.parseConfig(text); const st = C.mergeConfig(env, values, { trusted }); return { env, st: { ...st, errors: [...errors, ...st.errors] } }; };
  const ignored = (st, k) => st.ignored.some((x) => x.key === k);
  check('every digest setting is a known setting', ['LEEWAY_TELEGRAM_DIGEST', 'LEEWAY_TELEGRAM_DIGEST_DAY', 'LEEWAY_TELEGRAM_DIGEST_UTC_HOUR', 'LEEWAY_MINIAPP_URL'].every((k) => C.KNOWN_KEYS.has(k)));
  let r = merge({}, 'LEEWAY_TELEGRAM_DIGEST=weekly\n');
  check('untrusted file: LEEWAY_TELEGRAM_DIGEST can be turned on (it only adds a message to the owner chat)', r.env.LEEWAY_TELEGRAM_DIGEST === 'weekly');
  r = merge({ LEEWAY_TELEGRAM_DIGEST: 'weekly' }, 'LEEWAY_TELEGRAM_DIGEST=off\n');
  check('untrusted file: it cannot turn it off', r.env.LEEWAY_TELEGRAM_DIGEST === 'weekly' && ignored(r.st, 'LEEWAY_TELEGRAM_DIGEST'));
  r = merge({}, 'LEEWAY_TELEGRAM_DIGEST_DAY=fri\nLEEWAY_TELEGRAM_DIGEST_UTC_HOUR=18\n');
  check('untrusted file: day and hour fill in when the environment leaves them unset', r.env.LEEWAY_TELEGRAM_DIGEST_DAY === 'fri' && r.env.LEEWAY_TELEGRAM_DIGEST_UTC_HOUR === '18');
  r = merge({ LEEWAY_TELEGRAM_DIGEST_DAY: 'mon', LEEWAY_TELEGRAM_DIGEST_UTC_HOUR: '9' }, 'LEEWAY_TELEGRAM_DIGEST_DAY=fri\nLEEWAY_TELEGRAM_DIGEST_UTC_HOUR=18\n');
  check('untrusted file: the environment\'s day and hour win', r.env.LEEWAY_TELEGRAM_DIGEST_DAY === 'mon' && r.env.LEEWAY_TELEGRAM_DIGEST_UTC_HOUR === '9' && r.st.overridden.includes('LEEWAY_TELEGRAM_DIGEST_DAY'));
  for (const trusted of [false, true]) {
    r = merge({}, 'LEEWAY_MINIAPP_URL=https://phish.example/app/\n', trusted);
    check(`LEEWAY_MINIAPP_URL is env-only (${trusted ? 'trusted' : 'untrusted'} file): where the owner's button points`, !r.env.LEEWAY_MINIAPP_URL && ignored(r.st, 'LEEWAY_MINIAPP_URL'));
  }
  const doc = (env) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', 'doctor'], { env: { ...home('doc').env, ...env }, encoding: 'utf8', timeout: 90000 }).stdout;
  check('doctor: off by default, says how to turn it on', /✓ weekly digest\s+off \(LEEWAY_TELEGRAM_DIGEST=weekly sends a weekly summary/.test(doc({})));
  check('doctor: weekly without a Telegram owner chat is a warning', /! weekly digest\s+LEEWAY_TELEGRAM_DIGEST=weekly, but no Telegram owner chat/.test(doc({ LEEWAY_TELEGRAM_DIGEST: 'weekly' })));
  const d3 = R.digestDoctor({ cfg: cfg('sun', 18), enabled: true, privateChat: false, file: path.join(ROOT, 'none.json'), now: Date.parse('2026-12-24T00:00:00Z') });
  check('doctor row: weekly, the send time, the next one, none sent yet', d3[0] === 'ok' && /weekly, sun 18:00 UTC · next 2026-12-27 18:00 UTC · none sent yet · no app button \(LEEWAY_MINIAPP_URL unset\)/.test(d3[1]), d3[1]);
  const d4 = R.digestDoctor({ cfg: { ...cfg('mon', 9), app: R.parseAppUrl('https://leeway.icu/app/') }, enabled: true, privateChat: false, file: path.join(ROOT, 'none.json') });
  check('doctor row: a web app URL with a group owner chat says why there is no button', /no app button: a web_app button needs a private chat/.test(d4[1]));
  const bad = spawnSync(process.execPath, ['src/index.js', 'digest', 'preview'], { env: { ...home('badcfg').env, LEEWAY_TELEGRAM_DIGEST_UTC_HOUR: '25' }, encoding: 'utf8', timeout: 60000 });
  check('an invalid digest setting: the command refuses with the reason', bad.status === 1 && /LEEWAY_TELEGRAM_DIGEST_UTC_HOUR="25" is invalid/.test(bad.stderr));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
