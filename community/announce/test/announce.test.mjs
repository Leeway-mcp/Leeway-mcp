// Telegram announcer test (offline): fake fetch for the npm registry and the Telegram Bot API. Builds the 1.0.1 and
// 1.0.0 posts from the real CHANGELOG, escapes HTML, enforces the caption / message limits, refuses when npm latest
// differs, refuses double posts, and never prints the bot token (in-process and in a child process with a fake fetch).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { burnSummary } from '../../burns/snapshot.mjs';
import {
  CAPTION_LIMIT, EXIT, INSTALL, MESSAGE_LIMIT, ROOT, buildPost, connectFailure, leadOf, loadBurnLine, main, markerNames, parseChangelog, pickBullets, priorMarker, readState, redact,
} from '../lib.mjs';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'announce.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-announce-'));
const TOKEN = '7012345678:AAFakeTokenForTestsOnly_xyzABCDEFGHIJ0123';
const CHANGELOG = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
// a 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const png = path.join(tmp, 'card.png'); fs.writeFileSync(png, PNG);

/** Fake fetch: npm dist-tags from `latest` (a value, or an array consumed one per call), Telegram answers from `tg`. */
function fakeNet({ latest = '1.0.1', tg = () => ({ ok: true, result: { message_id: 42 } }), tgStatus = 200 } = {}) {
  const net = { npm: 0, tg: [], fetch: null };
  const seq = Array.isArray(latest) ? [...latest] : null;
  net.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://registry.npmjs.org/')) {
      net.npm++;
      const v = seq ? (seq.length > 1 ? seq.shift() : seq[0]) : latest;
      return new Response(JSON.stringify({ latest: v }), { status: 200 });
    }
    if (u.startsWith('https://api.telegram.org/')) {
      const method = u.split('/').pop();
      const body = init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : `<file ${v.name || 'blob'} ${v.type}>`])) : JSON.parse(init.body);
      net.tg.push({ url: u, method, body });
      const ans = tg(u, body);
      if (ans instanceof Error) throw ans;
      return new Response(JSON.stringify(ans), { status: tgStatus });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return net;
}
/** Run the CLI in-process, capturing everything it prints. */
async function cli(args, { env = {}, net = fakeNet(), stateFile = path.join(tmp, `state-${Math.random().toString(36).slice(2)}.json`), ...rest } = {}) {
  const lines = [];
  const code = await main(args, { env, fetchImpl: net.fetch, out: (s) => lines.push(['out', s]), err: (s) => lines.push(['err', s]), stateFile, sleep: async () => {}, intervalMs: 1, ...rest });
  const all = lines.map(([, s]) => s).join('\n');
  return { code, lines, all, out: lines.filter(([k]) => k === 'out').map(([, s]) => s).join('\n'), err: lines.filter(([k]) => k === 'err').map(([, s]) => s).join('\n'), net, stateFile };
}
const tagsOf = (html) => [...html.matchAll(/<\/?([a-z]+)[^>]*>/g)].map((m) => m[1]);
const okTags = (html) => tagsOf(html).every((t) => ['b', 'code', 'a'].includes(t)) && [...html.matchAll(/<a\s+([^>]*)>/g)].every((m) => /^href="https:\/\/[^"<>]+"$/.test(m[1]));

/* ---------- posts from the real CHANGELOG ---------- */
const e101 = parseChangelog(CHANGELOG, '1.0.1');
check('1.0.1: heading parsed (title, date) from "### 1.0.1 · … (2026-12-06)"', e101 && e101.title === 'Idempotency, Guard 0.4, Zodiac Roles (preview)' && e101.date === '2026-12-06' && e101.sections.added.length > 3 && e101.sections.fixed.length > 0, JSON.stringify(e101 && { t: e101.title, d: e101.date }));
const p101 = buildPost({ version: '1.0.1' });
check('1.0.1 post: 3-5 bullets from the bold lead-ins (idempotency, Zodiac Roles, the Docker smoke-test fix)',
  p101.bullets.length >= 3 && p101.bullets.length <= 5 && p101.bullets.includes('Idempotency keys on the signing paths') && p101.bullets.some((b) => /^Zodiac Roles signer/.test(b)) && p101.bullets.some((b) => /^Docker image smoke test/.test(b)), JSON.stringify(p101.bullets));
check('1.0.1 post: title line, install line, release notes link (docs/releases/v1.0.1.md exists), site link, no burn line by default',
  p101.text.startsWith('<b>Leeway 1.0.1 is out</b>\nIdempotency, Guard 0.4, Zodiac Roles (preview)\n') && p101.text.includes(`<code>${INSTALL}</code>`)
  && p101.text.includes('<a href="https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.0.1.md">v1.0.1</a>') && p101.text.includes('<a href="https://leeway.icu">leeway.icu</a>') && !/Burned/.test(p101.text) && p101.method === 'sendMessage');
check('1.0.1 post: only <b>, <code>, <a href="https://…"> tags; bullets carry no markdown (**, backticks, [links])', okTags(p101.text) && !/\*\*|`|\]\(/.test(p101.text), p101.text);
check('1.0.1 post: never "independent", no price / yield / earn / APY wording', !/independent|price|\$\d|usd|yield|\bearn|apy/i.test(p101.text));
const p100 = buildPost({ version: '1.0.0', image: png });
check('1.0.0 post with an image: sendPhoto, caption within 1024, title "Works everywhere, provable, for teams", 3-5 bullets, release notes link',
  p100.method === 'sendPhoto' && p100.limit === CAPTION_LIMIT && p100.text.length <= CAPTION_LIMIT && p100.text.includes('\nWorks everywhere, provable, for teams\n')
  && p100.bullets.length >= 3 && p100.bullets.length <= 5 && p100.bullets.includes('Approval cards in MCP Apps hosts (preview)') && p100.text.includes('docs/releases/v1.0.0.md') && okTags(p100.text), JSON.stringify(p100.bullets));
check('unknown version: refused with a clear error (no CHANGELOG heading)', (() => { try { buildPost({ version: '9.9.9' }); return false; } catch (e) { return /no "### 9\.9\.9" heading/.test(e.message); } })());
check('a Guard heading with the same number is not taken for a server version (only "## Server" is searched)',
  parseChangelog('# C\n\n## Server\n\n### 2.0.0 · S\n- **Server thing here.** x\n\n## Leeway Guard (browser extension)\n\n### 0.4.0 · G\n- **Guard thing.** y\n', '0.4.0') === null);

/* ---------- burn line ---------- */
const bfile = path.join(tmp, 'burns.json');
fs.writeFileSync(bfile, JSON.stringify({ totalSupply: (10n ** 27n).toString(), burned: (54_950_000n * 10n ** 18n + 7n).toString(), count: 15, updatedAt: '2026-12-06T12:45:49.061Z' }));
check('burn line: whole tokens, percent half-up to 0.01% (5.495% -> 5.50%), count, snapshot date', loadBurnLine(bfile) === 'Burned so far: <b>54,950,000</b> $LEEWAY, <b>5.50%</b> of total supply, 15 burns (on-chain, snapshot 2026-12-06)', loadBurnLine(bfile));
const live = burnSummary(JSON.parse(fs.readFileSync(path.join(ROOT, 'site/token/burns.json'), 'utf8')));
const pb = buildPost({ version: '1.0.1', burns: true });
check('--burns: the line from site/token/burns.json, same figures as burns/snapshot.mjs burnSummary', pb.text.includes(`<b>${live.tokens}</b> $LEEWAY, <b>${live.pct}</b> of total supply, ${live.count} burns`), pb.text);

/* ---------- HTML escaping ---------- */
const evil = '# C\n\n## Server\n\n### 3.0.0 · <script>alert(1)</script> & "quotes" \'x\' (2027-01-01)\n\n#### Added\n- **A <b>bold</b> & <i>trick</i> lead.** text\n- **Second <a href="javascript:x">link</a> lead.** text\n- **Third `<code>` lead here.** text\n#### Fixed\n- **A fix with </code> inside.** t\n';
fs.mkdirSync(path.join(tmp, 'root'), { recursive: true });
const pe = buildPost({ version: '3.0.0', changelog: evil, root: path.join(tmp, 'root') });
check('HTML: every dynamic string escaped (title, bullets): no raw <script>, <i>, javascript: link or stray </code>',
  !pe.text.includes('<script>') && pe.text.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot; &#39;x&#39;') && pe.text.includes('• A &lt;b&gt;bold&lt;/b&gt; &amp; &lt;i&gt;trick&lt;/i&gt; lead') && okTags(pe.text) && !pe.notes, pe.text);

/* ---------- limits ---------- */
const longTitle = (n) => `# C\n\n## Server\n\n### 4.0.0 · ${'Long title words '.repeat(n)}\n\n#### Added\n- **First bullet lead here.** a\n- **Second bullet lead here.** b\n- **Third bullet lead here.** c\n- **Fourth bullet lead here.** d\n`;
const fit = buildPost({ version: '4.0.0', changelog: longTitle(47), root: path.join(tmp, 'root'), image: png });
check('caption limit: a long caption drops bullets from the end until it fits 1024 (keeps at least one)', fit.text.length <= CAPTION_LIMIT && fit.bullets.length >= 1 && fit.bullets.length < 4, `${fit.text.length} ${fit.bullets.length}`);
check('caption limit: a caption that cannot fit 1024 is refused, not cut', (() => { try { buildPost({ version: '4.0.0', changelog: longTitle(70), root: path.join(tmp, 'root'), image: png }); return false; } catch (e) { return /allows 1024/.test(e.message); } })());
check('no image: sendMessage with the 4096 limit (the same post fits), and a longer one is refused', buildPost({ version: '4.0.0', changelog: longTitle(70), root: path.join(tmp, 'root') }).limit === MESSAGE_LIMIT
  && (() => { try { buildPost({ version: '4.0.0', changelog: longTitle(260), root: path.join(tmp, 'root') }); return false; } catch (e) { return /allows 4096/.test(e.message); } })());
check('image checks: missing file and a non-photo type refused', (() => { try { buildPost({ version: '1.0.1', image: path.join(tmp, 'nope.png') }); return false; } catch (e) { return /not found/.test(e.message); } })()
  && (() => { try { buildPost({ version: '1.0.1', image: bfile }); return false; } catch (e) { return /\.png, \.jpg or \.webp/.test(e.message); } })());

{
  // a cut never splits a surrogate pair: an emoji right at the cut is dropped whole, never half of it
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const leads = [107, 108, 109, 110].map((k) => leadOf('A'.repeat(k) + '\u{1F680}\u{1F680} tail end of the bullet').text);
  const bold = leadOf('**' + 'B'.repeat(108) + '\u{1F680} lead** body').text;
  check('lead cut: no lone surrogate when an emoji straddles the cut (plain and bold leads)', leads.concat(bold).every((t) => !lone.test(t) && t.endsWith('…') && t.length <= 110), JSON.stringify(leads.concat(bold).map((t) => t.slice(-4))));
}

/* ---------- CLI: dry run, npm gate, idempotency ---------- */
let r = await cli(['1.0.1'], { env: { TELEGRAM_BOT_TOKEN: TOKEN } });
check('dry run (default): prints the exact post, checks npm, sends nothing even with a token set', r.code === EXIT.OK && r.out.includes('DRY RUN') && r.out.includes(p101.text) && r.out.includes('npm latest: 1.0.1 (matches)') && r.net.tg.length === 0 && r.net.npm === 1 && !fs.existsSync(r.stateFile));
r = await cli(['1.0.1', '--send'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: fakeNet({ latest: '1.0.0' }) });
check('--send refused when npm latest differs (1.0.0 != 1.0.1): exit 2, nothing sent, nothing recorded', r.code === EXIT.NOT_LATEST && /refused: npm latest: 1\.0\.0/.test(r.err) && r.net.tg.length === 0 && !fs.existsSync(r.stateFile), r.all);
const netDown = fakeNet(); const downFetch = async (u, i) => { if (String(u).includes('npmjs')) throw new Error('getaddrinfo ENOTFOUND registry.npmjs.org'); return netDown.fetch(u, i); };
r = await cli(['1.0.1', '--send'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: { ...netDown, fetch: downFetch } });
check('--send refused when the registry cannot be read (unknown is not latest)', r.code === EXIT.NOT_LATEST && netDown.tg.length === 0, r.all);
let t0 = 0;
r = await cli(['1.0.1', '--send', '--wait', '30'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: fakeNet({ latest: ['1.0.0', '1.0.0', '1.0.1'] }), now: () => t0, sleep: async (ms) => { t0 += ms; }, intervalMs: 60_000 });
check('--wait: polls npm until latest == version, then posts once', r.code === EXIT.OK && r.net.npm === 3 && r.net.tg.length === 1 && t0 === 120_000, r.all);
t0 = 0;
r = await cli(['1.0.1', '--send', '--wait', '30'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: fakeNet({ latest: '1.0.0' }), now: () => t0, sleep: async (ms) => { t0 += ms; }, intervalMs: 60_000 });
check('--wait: gives up after the given minutes (30 polls of 1 min) and refuses', r.code === EXIT.NOT_LATEST && r.net.npm === 31 && r.net.tg.length === 0 && t0 === 30 * 60_000, `${r.net.npm} ${t0}`);

const state = path.join(tmp, 'announced.json');
fs.writeFileSync(state, JSON.stringify({ _comment: 'keep me', announced: {} }));
const n1 = fakeNet();
r = await cli(['v1.0.1', '--send', '--image', png], { env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT: '@leeway_test_channel' }, net: n1, stateFile: state });
const sent = n1.tg[0];
check('--send: one sendPhoto to TELEGRAM_CHAT with the built caption, parse_mode HTML and the photo', r.code === EXIT.OK && n1.tg.length === 1 && sent.method === 'sendPhoto' && sent.body.chat_id === '@leeway_test_channel'
  && sent.body.parse_mode === 'HTML' && sent.body.caption === buildPost({ version: '1.0.1', image: png }).text && /^<file card\.png image\/png>$/.test(sent.body.photo) && /posted 1\.0\.1 to @leeway_test_channel: message 42/.test(r.out), JSON.stringify(sent && sent.body).slice(0, 300));
const st = readState(state);
check('--send records the version in announced.json (message id, chat), keeping the other fields', st.announced['1.0.1'] && st.announced['1.0.1'].message_id === 42 && st.announced['1.0.1'].chat === '@leeway_test_channel' && st._comment === 'keep me');
const n2 = fakeNet();
r = await cli(['1.0.1', '--send'], { env: { BT: TOKEN }, net: n2, stateFile: state });
check('double post refused: a version already in announced.json exits 3 and sends nothing', r.code === EXIT.ALREADY && n2.tg.length === 0 && /already announced/.test(r.err), r.all);
r = await cli(['1.0.1'], { env: {}, net: fakeNet(), stateFile: state });
check('dry run of an announced version says --send would refuse', r.code === EXIT.OK && /already in announced\.json; --send would refuse/.test(r.out));
const n3 = fakeNet();
r = await cli(['1.0.1', '--send'], { env: { BT: TOKEN }, net: n3 });
check('BT works as the token (owner habit); default chat @leewaymcp; text message without an image', r.code === EXIT.OK && n3.tg[0].method === 'sendMessage' && n3.tg[0].body.chat_id === '@leewaymcp' && n3.tg[0].body.parse_mode === 'HTML' && n3.tg[0].url.includes(`/bot${TOKEN}/sendMessage`));
r = await cli(['1.0.1', '--send'], { env: {} });
check('--send without a token: clear error, no network at all', r.code === EXIT.ERROR && /set TELEGRAM_BOT_TOKEN/.test(r.err) && r.net.npm === 0 && r.net.tg.length === 0);
r = await cli(['1.0.1', '--chat', 'not a chat']);
check('a malformed chat is refused', r.code === EXIT.ERROR && /not a Telegram chat/.test(r.err));
r = await cli(['latest']);
check('a malformed version is refused', r.code === EXIT.ERROR && /not a version/.test(r.err));

/* ---------- post subcommand ---------- */
const cap = path.join(tmp, 'caption.txt'); fs.writeFileSync(cap, '﻿Hello <channel> & friends\r\nline two\n');
const n4 = fakeNet();
r = await cli(['post', png, cap], { env: { BT: TOKEN }, net: n4 });
check('post: dry run prints the caption as it will be sent (BOM and CRLF cleaned), sends nothing', r.code === EXIT.OK && r.out.includes('Hello <channel> & friends\nline two') && /plain text, image .*card\.png/.test(r.out) && n4.tg.length === 0 && n4.npm === 0);
r = await cli(['post', png, cap, '--send'], { env: { BT: TOKEN }, net: n4 });
check('post --send: sendPhoto, plain text (no parse_mode) unless --html', r.code === EXIT.OK && n4.tg.length === 1 && n4.tg[0].method === 'sendPhoto' && n4.tg[0].body.caption === 'Hello <channel> & friends\nline two' && !('parse_mode' in n4.tg[0].body));
r = await cli(['post', '-', cap, '--send', '--html'], { env: { BT: TOKEN }, net: n4 });
check('post - <caption> --html: sendMessage with parse_mode HTML', r.code === EXIT.OK && n4.tg[1].method === 'sendMessage' && n4.tg[1].body.parse_mode === 'HTML');
const bigCap = path.join(tmp, 'big.txt'); fs.writeFileSync(bigCap, 'x'.repeat(1025));
r = await cli(['post', png, bigCap, '--send'], { env: { BT: TOKEN }, net: n4 });
check('post: a 1025-character caption with a photo is refused (1024 max); without a photo it is allowed (4096)', r.code === EXIT.ERROR && /allows 1024/.test(r.err) && n4.tg.length === 2
  && (await cli(['post', '-', bigCap], { net: n4 })).code === EXIT.OK);

/* ---------- the token never appears in output ---------- */
const leaky = fakeNet({ tg: (u) => ({ ok: false, description: `Unauthorized for ${u}` }), tgStatus: 401 });
r = await cli(['1.0.1', '--send'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: leaky });
check('token never printed: a Telegram error that echoes the URL is redacted', r.code === EXIT.ERROR && /Telegram refused sendMessage: HTTP 401/.test(r.err) && !r.all.includes(TOKEN) && !r.all.includes(TOKEN.split(':')[1]), r.all);
const thrower = fakeNet({ tg: (u) => new TypeError(`fetch failed for ${u}`) });
r = await cli(['post', png, cap, '--send'], { env: { BT: TOKEN }, net: thrower });
check('token never printed: a network error carrying the URL is redacted', r.code === EXIT.ERROR && /Telegram sendPhoto failed/.test(r.err) && !r.all.includes(TOKEN), r.all);
check('redact: also the bot<id>:<secret> URL form of any token', redact(`https://api.telegram.org/bot${TOKEN}/x`, '') === 'https://api.telegram.org/bot<redacted>/x');

/* ---------- a send whose answer is lost: maybe sent, a re-run needs --force ---------- */
{
  const reset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' }) });
  check('connectFailure: refused, DNS and connect timeouts are "not sent"; a reset after connecting is not', connectFailure(refused()) && connectFailure(new Error('getaddrinfo ENOTFOUND api.telegram.org')) && connectFailure({ cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }) && !connectFailure(reset()) && !connectFailure(new TypeError('fetch failed')));
  const ms = path.join(tmp, 'maybe-state.json');
  r = await cli(['1.0.1', '--send'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: fakeNet({ tg: reset }), stateFile: ms });
  const rec = readState(ms).announced['1.0.1'];
  check('lost answer after sending: exit 4, a clear notice, recorded as maybe sent (no message id)', r.code === EXIT.UNKNOWN && /OUTCOME UNKNOWN/.test(r.err) && /--force/.test(r.err) && rec && rec.maybe_sent === true && rec.message_id === null && !r.all.includes(TOKEN), r.all);
  const again = fakeNet();
  r = await cli(['1.0.1', '--send'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: again, stateFile: ms });
  check('re-run after a lost answer: refused without --force (exit 3), nothing sent', r.code === EXIT.ALREADY && /may already have been posted/.test(r.err) && /--force/.test(r.err) && again.tg.length === 0, r.all);
  r = await cli(['1.0.1'], { env: {}, net: fakeNet(), stateFile: ms });
  check('dry run after a lost answer says --send would refuse without --force', r.code === EXIT.OK && /would refuse without --force/.test(r.out));
  const forced = fakeNet();
  r = await cli(['1.0.1', '--send', '--force'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: forced, stateFile: ms });
  const rec2 = readState(ms).announced['1.0.1'];
  check('--force posts once and records a confirmed post', r.code === EXIT.OK && forced.tg.length === 1 && rec2.message_id === 42 && !rec2.maybe_sent, r.all);
  const forcedAgain = fakeNet();
  r = await cli(['1.0.1', '--send', '--force'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: forcedAgain, stateFile: ms });
  check('--force never re-posts a confirmed post', r.code === EXIT.ALREADY && forcedAgain.tg.length === 0, r.all);
  const ns = path.join(tmp, 'notsent-state.json');
  r = await cli(['1.0.1', '--send'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: fakeNet({ tg: refused }), stateFile: ns });
  check('connection refused: an error (exit 1), nothing recorded (nothing reached Telegram)', r.code === EXIT.ERROR && !/OUTCOME UNKNOWN/.test(r.err) && !fs.existsSync(ns), r.all);
  const garbled = { ...fakeNet(), fetch: async (u) => (String(u).includes('npmjs') ? new Response(JSON.stringify({ latest: '1.0.1' })) : new Response('<html>gateway', { status: 200 })) };
  r = await cli(['1.0.1', '--send', '--no-record'], { env: { TELEGRAM_BOT_TOKEN: TOKEN }, net: garbled, stateFile: ns });
  check('HTTP 200 with an unreadable answer is an unknown outcome too (exit 4); --no-record writes nothing', r.code === EXIT.UNKNOWN && /OUTCOME UNKNOWN/.test(r.err) && !fs.existsSync(ns), r.all);
}

/* ---------- markers of earlier workflow runs: only this repository's announce.yml counts ---------- */
{
  const REPO = 'Leeway-mcp/Leeway-mcp', ID = 1001, FORK = 2002;
  const run = (id, o = {}) => ({ id, path: '.github/workflows/announce.yml', event: 'push', repository: { id: ID }, head_repository: { id: ID }, ...o });
  const art = (name, runId, o = {}) => ({ name, expired: false, workflow_run: { id: runId, repository_id: ID, head_repository_id: ID }, ...o });
  const gh = (artifacts, runs, { status = 200 } = {}) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const u = new URL(url);
      calls.push({ path: u.pathname, auth: init.headers.authorization });
      if (status !== 200) return new Response('{}', { status });
      const m = /\/repos\/Leeway-mcp\/Leeway-mcp\/actions\/runs\/(\d+)$/.exec(u.pathname);
      if (m) return runs[m[1]] ? new Response(JSON.stringify(runs[m[1]])) : new Response('{}', { status: 404 });
      if (u.pathname === '/repos/Leeway-mcp/Leeway-mcp/actions/artifacts') return new Response(JSON.stringify({ artifacts: artifacts.filter((a) => a.name === u.searchParams.get('name')) }));
      throw new Error(`unexpected ${url}`);
    };
    return { fetchImpl, calls };
  };
  const names = markerNames('1.0.1');
  const ask = (g) => priorMarker({ version: '1.0.1', repo: REPO, repoId: String(ID), token: 'ghs_test', fetchImpl: g.fetchImpl }).then((x) => x.state, (e) => `throw ${e.message}`);
  check('marker: a posted marker from this repository\'s announce.yml run counts', (await ask(gh([art(names.posted, 5)], { 5: run(5) }))) === 'posted');
  check('marker: a maybe-sent marker from announce.yml reads as maybe', (await ask(gh([art(names.maybe, 6)], { 6: run(6, { event: 'workflow_dispatch' }) }))) === 'maybe');
  const spoofs = [
    [art(names.posted, 7, { workflow_run: { id: 7, repository_id: ID, head_repository_id: FORK } }), { 7: run(7, { head_repository: { id: FORK }, event: 'pull_request' }) }],
    [art(names.posted, 8), { 8: run(8, { path: '.github/workflows/ci.yml' }) }],
    [art(names.posted, 9), { 9: run(9, { head_repository: { id: FORK } }) }],
    [art(names.posted, 10), { 10: run(10, { event: 'pull_request' }) }],
    [art(names.posted, 11, { expired: true }), { 11: run(11) }],
    [art(names.posted, 12, { workflow_run: { id: 12, repository_id: FORK, head_repository_id: FORK } }), { 12: run(12) }],
    [art(names.posted, 13), { 13: run(13, { path: 'evil/.github/workflows/announce.yml' }) }],
  ];
  const states = [];
  for (const [a, runs] of spoofs) states.push(await ask(gh([a], runs)));
  check('marker: artifacts from forks, other workflows, pull requests, other repositories or expired ones are ignored', states.every((s) => s === 'none'), JSON.stringify(states));
  check('marker: the run path may carry a ref suffix', (await ask(gh([art(names.posted, 14)], { 14: run(14, { path: '.github/workflows/announce.yml@refs/tags/v1.0.1' }) }))) === 'posted');
  const g = gh([], {});
  check('marker: none when no artifact; the token is sent as a bearer token', (await ask(g)) === 'none' && g.calls.length === 2 && g.calls.every((c) => c.auth === 'Bearer ghs_test'));
  check('marker: an API error throws (the workflow fails closed and posts nothing)', /^throw GitHub API .* HTTP 403/.test(await ask(gh([], {}, { status: 403 }))));
  check('marker: bad repository id or no token refused', /^throw GITHUB_REPOSITORY_ID/.test(await priorMarker({ version: '1.0.1', repo: REPO, repoId: '', token: 't', fetchImpl: gh([], {}).fetchImpl }).then(() => '', (e) => `throw ${e.message}`))
    && /^throw no GitHub token/.test(await priorMarker({ version: '1.0.1', repo: REPO, repoId: ID, token: '', fetchImpl: gh([], {}).fetchImpl }).then(() => '', (e) => `throw ${e.message}`)));
  const lines = [];
  const code = await main(['seen', 'v1.0.1'], { env: { GH_TOKEN: 'ghs_test', GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(ID) }, fetchImpl: gh([art(names.maybe, 15)], { 15: run(15) }).fetchImpl, out: (s) => lines.push(s), err: (s) => lines.push(s) });
  check('seen <version>: prints seen=<state> for the workflow', code === EXIT.OK && lines.join('\n') === 'seen=maybe', lines.join(' | '));
}

// child process: the real CLI entry point, with a preloaded fake fetch (no network), stdout and stderr captured
const pre = path.join(tmp, 'fake-fetch.mjs');
fs.writeFileSync(pre, `globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith('https://registry.npmjs.org/')) return new Response(JSON.stringify({ latest: '1.0.1' }), { status: 200 });
  if (process.env.FAKE_TG === 'throw') throw new Error('connect ECONNREFUSED ' + u);
  return new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized ' + u }), { status: 401 });
};\n`);
const child = (args, env) => spawnSync(process.execPath, ['--import', pathToFileURL(pre).href, CLI, ...args], { encoding: 'utf8', env: { ...cleanEnv(), ...env } });
function cleanEnv() { const e = { ...process.env }; delete e.TELEGRAM_BOT_TOKEN; delete e.BT; delete e.TELEGRAM_CHAT; return e; }
const childState = path.join(tmp, 'child-state.json');
let leaks = 0, runs = 0, codes = [], errs = [];
for (const [args, env] of [
  [['1.0.1', '--send', '--no-record'], { TELEGRAM_BOT_TOKEN: TOKEN }],
  [['1.0.1', '--send', '--no-record'], { BT: TOKEN, FAKE_TG: 'throw' }],
  [['post', png, cap, '--send'], { TELEGRAM_BOT_TOKEN: TOKEN, FAKE_TG: 'throw' }],
  [['post', png, path.join(tmp, 'missing.txt'), '--send'], { TELEGRAM_BOT_TOKEN: TOKEN }],
  [['1.0.1', '--send', '--chat', `bad${TOKEN}`], { TELEGRAM_BOT_TOKEN: TOKEN }],
  [['1.0.1'], { TELEGRAM_BOT_TOKEN: TOKEN }],
]) {
  const c = child(args, { ...env, LEEWAY_ANNOUNCE_STATE: childState });
  runs++; codes.push(c.status); errs.push(c.stderr);
  if (`${c.stdout}${c.stderr}`.includes(TOKEN) || `${c.stdout}${c.stderr}`.includes(TOKEN.split(':')[1])) leaks++;
}
check(`token never printed: ${runs} child-process runs of announce.mjs (Telegram 401 echoing the URL, network errors, bad input, dry run): stdout + stderr clean`, leaks === 0 && runs === 6 && codes.slice(0, 5).every((c) => c === 1) && codes[5] === 0
  && /Telegram refused sendMessage: HTTP 401/.test(errs[0]) && /Telegram sendMessage failed/.test(errs[1]) && /Telegram sendPhoto failed/.test(errs[2]) && /<redacted>/.test(errs[4]), JSON.stringify({ codes, errs }));

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
