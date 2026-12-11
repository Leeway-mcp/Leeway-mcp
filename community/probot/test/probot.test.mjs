// @LeewayProBot public front door: every command's reply, the keyboards and buttons, groups, rate limits, never-first,
// graceful failures of the chain / npm / GitHub with caches, token-free logs, polling offset and health, and the same
// front door inside the Crew Pass bot. Offline: fake Bot API, fake Robinhood Chain RPC, fake npm and GitHub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOKEN } from '../../burns/snapshot.mjs';
import { CALLBACKS, LINKS, SAFETY, fmtLeft, versionCmp, cached } from '../lib.mjs';
import { ROOT, createSources, releaseBullets } from '../sources.mjs';
import { CREW_ONLY, PUBLIC_COMMANDS, PUBLIC_MENU, createPublicCommands } from '../commands.mjs';
import { HEALTH_MAX_AGE_MS, LIMITS, createProBot, healthy, looksSecret } from '../bot.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-probot-'));
const E18 = 10n ** 18n;
const BOT_TOKEN = '7123456789:AAprobot-SECRET-token-never-in-logs_xyz';
const SECRET_PART = BOT_TOKEN.split(':')[1];
const allText = []; // every reply text, for the rules checks at the end
const textOf = (out) => (out && typeof out === 'object' ? out.text : out);
const keep = (out) => { const t = textOf(out); if (t) allText.push(t); return out; };

/* ---------- fakes: Robinhood Chain RPC (as in info.test.mjs), npm + GitHub, Telegram ---------- */
const rpc = { calls: 0, fail: false, logs: [] };
const pad = (h) => '0x' + h.replace(/^0x/, '').padStart(64, '0');
const DEAD_T = pad('000000000000000000000000000000000000dead');
const TX_A = '0x' + 'a'.repeat(64), TX_B = '0x' + 'b1'.repeat(32);
rpc.logs = [
  { blockNumber: '0x10', logIndex: '0x1', data: pad((1000n * E18).toString(16)), transactionHash: TX_A, topics: ['0xddf2', pad('11'), DEAD_T] },
  { blockNumber: '0x20', logIndex: '0x0', data: pad((24_000_000n * E18 + 5n).toString(16)), transactionHash: TX_B, topics: ['0xddf2', pad('22'), DEAD_T] },
];
const rpcFetch = async (url, init) => {
  rpc.calls++;
  const { method, params } = JSON.parse(init.body);
  if (rpc.fail) throw new TypeError('fetch failed');
  const ok = (result) => ({ status: 200, json: async () => ({ result }) });
  if (method === 'eth_blockNumber') return ok('0x7a1200'); // 8,000,000
  if (method === 'eth_getLogs') { const f = params[0]; return ok(f.address === TOKEN && f.topics[2] === DEAD_T ? rpc.logs : []); }
  if (method === 'eth_getBlockByNumber') return ok({ timestamp: params[0] === '0x10' ? '0x69300000' : '0x69350000' });
  if (method === 'eth_call') return ok(pad((1_000_000_000n * E18).toString(16)));
  return { status: 200, json: async () => ({ error: { message: 'not allowed' } }) };
};
const GH_BODY = [
  '# Leeway 1.0.3 · Payment scheme fixes', '', '**A fixes-only release.**', '', '```bash', 'npx -y leeway-mcp@latest', '```', '',
  '## Highlights', '',
  '- **x402 options Leeway does not pay are refused before signing.** Every scheme except exact and upto is refused by name.',
  '- **Two x402 cases that signed the wrong thing.** An exact option with several payees used to pay payTo the whole amount.',
  '- **<script>alert(1)</script> & "escaped" lead-in.** Must be escaped.',
  '- **A fourth highlight that is not shown.** Only three fit.',
  '', '## Known limits', '', '- **Not a highlight.** Never shown.',
].join('\n');
const RAW_NOTES = '# Leeway 1.0.3 · Payment scheme, EIP-7702 and Robinhood Chain fixes\n\n**Lead.**\n\n## Highlights\n\n- **Refused by name before signing.** Text.\n- **Robinhood Chain simulation fits the public RPC.** Text.\n\n## Known limits\n\n- **Not this.**\n';
const RAW_CHANGELOG = '# Changelog\n\n## Server\n\n### 1.0.3 · Payment scheme, EIP-7702 and Robinhood Chain fixes (2026-12-08)\nA fix release.\n\n#### Fixed\n- **From the changelog.** Text.\n';
const net = { npm: 'ok', gh: 'ok', raw: 'ok', version: '1.0.3', calls: [] };
const netFetch = async (u, init = {}) => {
  net.calls.push(u);
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const text = (status, body) => ({ ok: status < 300, status, text: async () => body, json: async () => JSON.parse(body) });
  if (u.startsWith('https://raw.githubusercontent.com/Leeway-mcp/Leeway-mcp/main/')) {
    if (net.raw !== 'ok') return text(503, '');
    const p = u.slice('https://raw.githubusercontent.com/Leeway-mcp/Leeway-mcp/main/'.length);
    return p === 'docs/releases/v1.0.3.md' ? text(200, RAW_NOTES) : p === 'CHANGELOG.md' ? text(200, RAW_CHANGELOG) : text(404, '404: Not Found');
  }
  if (u === 'https://registry.npmjs.org/leeway-mcp/latest') {
    if (net.npm === 'down') throw new TypeError('fetch failed');
    if (net.npm === '503') return json(503, {});
    return json(200, { name: 'leeway-mcp', version: net.version });
  }
  if (u.startsWith('https://api.github.com/repos/Leeway-mcp/Leeway-mcp/releases/tags/v')) {
    if (!/leeway-probot/.test(init.headers?.['user-agent'] || '')) return json(403, { message: 'no user agent' });
    if (net.gh !== 'ok') return json(404, { message: 'Not Found' });
    return json(200, { name: `Leeway ${net.version} · Payment scheme, EIP-7702 and Robinhood Chain fixes`, published_at: '2026-12-08T18:00:00Z', html_url: `https://github.com/Leeway-mcp/Leeway-mcp/releases/tag/v${net.version}`, body: GH_BODY });
  }
  return json(404, {});
};
function makeTg({ username = 'LeewayProBot' } = {}) {
  const tg = { calls: [], updates: [], fail: null };
  tg.fetch = async (url, init = {}) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body || '{}');
    tg.calls.push({ method, body, url });
    if (tg.fail === 'conflict' && method === 'getUpdates') return { status: 409, json: async () => ({ ok: false, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' }) };
    if (tg.fail === 'send' && method === 'sendMessage') return { status: 400, json: async () => ({ ok: false, description: `Bad Request: chat not found for bot${BOT_TOKEN}` }) };
    const result = method === 'getMe' ? { id: 7123456789, is_bot: true, username } : method === 'getUpdates' ? tg.updates.splice(0) : true;
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  tg.sent = () => tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body);
  tg.acks = () => tg.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.body);
  tg.clear = () => { tg.calls.length = 0; };
  return tg;
}

/* ---------- files: the real repo checkout, plus copies to tamper with ---------- */
const crewCfgFile = path.join(tmp, 'crew-config.json');
const setLaunched = (v) => { const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'community', 'crew', 'config.json'), 'utf8')); c.launched = v; fs.writeFileSync(crewCfgFile, JSON.stringify(c)); };
setLaunched(false);
const snapFile = path.join(tmp, 'burns.json'); // absent at first: no snapshot fallback
const roundDir = (name, mutate) => {
  const d = path.join(tmp, name); fs.mkdirSync(path.join(d, 'rounds'), { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'community', 'bounty', 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ ...cfg, roundsDir: 'rounds' }));
  if (mutate !== 'empty') {
    for (const f of ['round-1-program.json', 'round-1-program.json.sig']) fs.copyFileSync(path.join(ROOT, 'community', 'bounty', 'rounds', f), path.join(d, 'rounds', f));
    if (mutate) { const p = path.join(d, 'rounds', 'round-1-program.json'); const j = JSON.parse(fs.readFileSync(p, 'utf8')); mutate(j); fs.writeFileSync(p, JSON.stringify(j, null, 2)); }
  }
  return path.join(d, 'config.json');
};

let clock = Date.parse('2026-12-09T16:12:00Z'); // Round 1 opened at 14:00 UTC today and closes 2026-12-23 14:00 UTC
const now = () => clock;
const logs = [];
const log = (m) => logs.push(String(m));
// Round 1: a copy of the real owner-signed program and its .sig (verified against the real pinned key), so a later round
// in the repo does not change this test. Guard: fixture metrics (as the metrics bot writes them) and a fixture manifest.
const round1Cfg = roundDir('round1');
const metricsFile = path.join(tmp, 'metrics.json');
fs.writeFileSync(metricsFile, JSON.stringify({ schema: 1, metrics: [
  { id: 'cws.version', value: '0.1.3', fetchedAt: '2026-12-07T07:48:49.203Z' }, { id: 'amo.version', value: '0.1.3', fetchedAt: '2026-12-07T07:48:49.253Z' },
] }));
const manifestFile = path.join(tmp, 'manifest.json');
fs.writeFileSync(manifestFile, JSON.stringify({ manifest_version: 3, version: '0.4.1' }));
const mkSources = (over = {}) => createSources({ now, log, rpcFetch, fetchImpl: netFetch, rpcUrl: 'https://rpc.test', files: { crewConfig: crewCfgFile, burnsSnapshot: snapFile, bountyConfig: round1Cfg, metrics: metricsFile, guardManifest: manifestFile, ...(over.files || {}) }, ...over.opts });
const sources = mkSources();
const front = createPublicCommands({ sources, now });

/* ---------- pure helpers ---------- */
check('fmtLeft: two largest units, singular/plural, under a minute', fmtLeft(13 * 86400e3 + 21 * 3600e3 + 48 * 60e3) === '13 days 21 hours' && fmtLeft(3600e3 + 60e3) === '1 hour 1 minute' && fmtLeft(40 * 60e3) === '40 minutes' && fmtLeft(86400e3) === '1 day' && fmtLeft(10e3) === 'less than a minute' && fmtLeft(-5) === 'less than a minute');
check('versionCmp: numeric dotted compare', versionCmp('0.4.1', '0.1.3') === 1 && versionCmp('0.1.3', '0.1.3') === 0 && versionCmp('0.10.0', '0.9.9') === 1 && versionCmp('1.0', '1.0.1') === -1);
check('looksSecret: 12/24-word phrases and 64-hex keys, not ordinary sentences',
  looksSecret('abandon ability able about above absent absorb abstract absurd abuse access accident') && looksSecret(`0x${'ab'.repeat(32)}`) && looksSecret(`my key is ${'cd'.repeat(32)} ok`)
  && !looksSecret('hello is the bot working today for the burns and the bounty please') && !looksSecret('/burns') && !looksSecret(TX_A.slice(0, 40)));
check('releaseBullets: the "## Highlights" leads only, at most 3', JSON.stringify(releaseBullets(GH_BODY)) === JSON.stringify(['x402 options Leeway does not pay are refused before signing', 'Two x402 cases that signed the wrong thing', '<script>alert(1)</script> & "escaped" lead-in']), JSON.stringify(releaseBullets(GH_BODY)));
{
  let t = 0; let n = 0; let fail = false;
  const c = cached(async () => { n++; if (fail) throw new Error('down'); return n; }, { ttlMs: 100, failMs: 50, now: () => t });
  const a = await c.get(); t = 50; const b = await c.get(); t = 150; fail = true; const s = await c.get(); t = 170; const s2 = await c.get(); t = 210; fail = false; const f = await c.get();
  check('cached: fresh within ttl, stale value on failure, no retry within failMs, recovers', a.value === 1 && !a.stale && b.value === 1 && s.value === 1 && s.stale && s2.stale && f.value === 3 && n === 3 && !f.stale, JSON.stringify({ a, b, s, s2, f, n }));
}

/* ---------- /start and its keyboard ---------- */
{
  const r = keep(front.start());
  const kb = r.buttons.flat();
  check('/start: short welcome, what Leeway is, the token in one line, command hints and the safety line',
    /Welcome to Leeway/.test(r.text) && /open-source MCP server/.test(r.text) && /Leeway Guard/.test(r.text) && /\$LEEWAY is the community token, on Robinhood Chain/.test(r.text) && r.text.includes(SAFETY) && /\/burns · \/bounty · \/release · \/guard · \/faq · \/help/.test(r.text), r.text);
  check('/start keyboard: Website · Docs / Break Leeway · Burns / Crew Pass / Community chat · X, in that order',
    JSON.stringify(r.buttons.map((row) => row.map((b) => b.text))) === JSON.stringify([['🌐 Website', '📚 Docs'], ['🐛 Break Leeway (bounty)', '🔥 Burns'], ['⛵ Crew Pass'], ['💬 Community chat', '🐦 X']]), JSON.stringify(r.buttons));
  check('/start keyboard: links go to leeway.icu, the community chat and X; bounty, burns and Crew Pass are buttons that answer here',
    kb[0].url === LINKS.website && kb[1].url === LINKS.docs && kb[2].callback_data === CALLBACKS.bounty && kb[3].callback_data === CALLBACKS.burns && kb[4].callback_data === CALLBACKS.crew && kb[5].url === LINKS.chat && kb[6].url === LINKS.x
    && kb.every((b) => !b.callback_data || Buffer.byteLength(b.callback_data) <= 64));
  check('/start text stays short (under 900 characters)', r.text.length < 900, r.text.length);
  const site = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8');
  const chat = /data-community-chat href="([^"]+)"/.exec(site)?.[1];
  check('community chat link equals site/index.html data-community-chat; X, channel and store links appear on the site', chat === LINKS.chat && site.includes(LINKS.x) && site.includes(LINKS.channel) && site.includes(LINKS.chrome) && site.includes(LINKS.firefox), chat);
}

/* ---------- /help and /faq ---------- */
{
  const h = keep(front.help()).text;
  check('/help: every public command, the Crew Pass line (coming soon while not launched), groups behaviour', PUBLIC_COMMANDS.every((c) => h.includes(c)) && /Crew Pass: coming soon/.test(h) && /In groups I answer commands only/.test(h), h);
  const f = keep(front.faq());
  const qs = f.text.match(/<b>[^<]+\?<\/b>/g) || [];
  check('/faq: 6 to 8 short questions', qs.length >= 6 && qs.length <= 8, qs.length);
  check('/faq: not audited by a firm (internal red teams + public bounty); never holds keys; hardware wallets via a browser wallet extension',
    /Not by an outside audit firm yet/.test(f.text) && /internal red-team reviews/.test(f.text) && /bug bounty, Break Leeway/.test(f.text) && /Your keys stay with you/.test(f.text) && /through a browser wallet extension/.test(f.text) && /Ledger or Trezor/.test(f.text));
  check('/faq: bugs reported privately (GitHub advisory, security email); token: access, burns, bounty; NO holder rewards or staking',
    f.text.includes(LINKS.report) && f.text.includes('security@leeway.icu') && /Access: Crew Pass/.test(f.text) && /Burns:/.test(f.text) && /Bounty:/.test(f.text) && /no holder rewards, no staking and no payouts/.test(f.text));
  check('/faq: the safety line', f.text.includes(SAFETY));
}

/* ---------- /burns: live, cached, stale, snapshot, down ---------- */
{
  let r = keep(await front.burns());
  check('/burns: total (whole tokens), % of supply, count, latest burn with date and proof link, block and time of the read',
    /Burned: <b>24,001,000 \$LEEWAY<\/b>/.test(r.text) && /Share of total supply: <b>2\.40%<\/b>/.test(r.text) && /Burns: <b>2<\/b> transfers to <code>0x…dEaD<\/code>/.test(r.text)
    && /Latest: <b>24,000,000 \$LEEWAY<\/b> on \d{1,2} Dec 2025/.test(r.text) && r.text.includes(`<a href="https://robinhoodchain.blockscout.com/tx/${TX_B}">0xb1b1…b1b1</a>`)
    && /Read live from Robinhood Chain at block 8,000,000, 9 Dec 2026, 16:12 UTC/.test(r.text) && r.text.includes(LINKS.burns), r.text);
  check('/burns: buttons for the burn ledger and the latest proof', r.buttons[0][0].url === LINKS.burns && r.buttons[0][1].url === `https://robinhoodchain.blockscout.com/tx/${TX_B}`);
  const calls = rpc.calls;
  clock += 60_000; r = await front.burns();
  check('/burns: cached (no chain read within 5 minutes)', rpc.calls === calls && /24,001,000/.test(r.text));
  clock += 5 * 60_000; rpc.fail = true;
  r = keep(await front.burns());
  check('/burns: chain down after a good read → the last read, labelled', /I couldn't reach the chain just now, so this is the last read \(9 Dec 2026, 16:12 UTC\)/.test(r.text) && /24,001,000/.test(r.text), r.text);
  const calls2 = rpc.calls; r = await front.burns();
  check('/burns: after a failure the chain is not asked again for a minute', rpc.calls === calls2);
  const cold = createPublicCommands({ sources: mkSources(), now });
  r = keep(await cold.burns());
  check('/burns: chain down, no read, no snapshot → "couldn\'t read right now" with the ledger link', /I couldn't read the burns from Robinhood Chain right now/.test(r.text) && r.text.includes(LINKS.burns) && !/Burned:/.test(r.text), r.text);
  fs.writeFileSync(snapFile, JSON.stringify({ burned: (29_227_136n * E18).toString(), totalSupply: (1_000_000_000n * E18).toString(), count: 6, updatedAt: '2026-12-03T21:16:27.060Z', burns: [{ time: '2026-12-03T20:00:00.000Z', amount: (5n * E18).toString(), tx: 'not-a-hash' }] }));
  const snap = createPublicCommands({ sources: mkSources(), now });
  r = keep(await snap.burns());
  check('/burns: chain down → the published snapshot, labelled; a malformed tx hash gets no proof link', /last published snapshot \(3 Dec 2026, 21:16 UTC\)/.test(r.text) && /29,227,136/.test(r.text) && /2\.92%/.test(r.text) && !/proof:/.test(r.text) && r.buttons[0].length === 1, r.text);
  fs.rmSync(snapFile);
  rpc.fail = false; clock += 2 * 60_000;
}

/* ---------- /bounty from the signed program ---------- */
{
  let r = keep(front.bounty());
  check('/bounty: Round 1 open, closing time and time left, from the owner-signed program',
    /Break Leeway · Round 1/.test(r.text) && /🟢 Open<\/b> · closes 23 Dec 2026, 14:00 UTC \(<b>13 days 21 hours left<\/b>\)/.test(r.text) && /signature verified/.test(r.text), r.text);
  check('/bounty: the three prizes, points, scope, testnets only', /🥇 1,750,000 · 🥈 1,050,000 · 🥉 700,000/.test(r.text) && /critical 100 · high 40 · medium 15 · low 5 \(\+20%/.test(r.text) && /Scope: leeway-mcp 1\.0\.x on npm, Leeway Firewall, Leeway Guard/.test(r.text) && /testnets and your own wallets/.test(r.text), r.text);
  check('/bounty: how to report privately (GitHub advisory, email), never in public or by DM; link and buttons', r.text.includes(LINKS.report) && /security@leeway\.icu with SECURITY in the subject/.test(r.text) && /Never post a bug in a chat or any public place, and never send it to anyone by DM/.test(r.text) && r.text.includes(LINKS.bounty) && r.buttons.flat().some((b) => b.url === LINKS.report) && r.buttons.flat().some((b) => b.url === LINKS.bounty));
  check('/bounty: never reveals reports (no findings, titles, handles or counts)', !/finding|reported by|@\w+ |valid reports?:|\d+ reports?/i.test(r.text.replace(/Reports stay private: I never show them\./, '')), r.text);
  const save = clock;
  clock = Date.parse('2026-12-09T10:30:00Z'); r = keep(front.bounty());
  check('/bounty: before the start → upcoming, opens in', /🕓 Upcoming<\/b> · opens 9 Dec 2026, 14:00 UTC \(in 3 hours 30 minutes\)/.test(r.text), r.text);
  clock = Date.parse('2026-12-23T13:59:00Z'); r = front.bounty();
  check('/bounty: one minute before the end → "1 minute left"', /\(<b>1 minute left<\/b>\)/.test(r.text), r.text);
  clock = Date.parse('2026-12-24T09:00:00Z'); r = keep(front.bounty());
  check('/bounty: after the end → closed, triage', /🔒 Closed<\/b> since 23 Dec 2026, 14:00 UTC · triage/.test(r.text) && !/left/.test(r.text), r.text);
  clock = save;
  const tampered = createPublicCommands({ sources: mkSources({ files: { bountyConfig: roundDir('tampered', (j) => { j.prizes.first = '9750000'; }) } }), now });
  r = keep(tampered.bounty());
  check('/bounty: a tampered program (signature no longer matches) → no prizes, no dates quoted, says it cannot verify', /couldn't verify the owner-signed round program/.test(r.text) && !/9,750,000|1,750,000|Open/.test(r.text) && r.text.includes(LINKS.report), r.text);
  const empty = createPublicCommands({ sources: mkSources({ files: { bountyConfig: roundDir('empty', 'empty') } }), now });
  r = keep(empty.bounty());
  check('/bounty: no signed round → dates announced at launch, still how to report', /dates are announced at launch/.test(r.text) && r.text.includes(LINKS.report), r.text);
}

/* ---------- /release: npm + GitHub, CHANGELOG fallback, failures ---------- */
{
  let r = keep(await front.release());
  check('/release: the npm version, release date and title from the GitHub release, 3 "what\'s new" leads, install command, notes link',
    /📦 <b>leeway-mcp 1\.0\.3<\/b> · released 8 Dec 2026/.test(r.text) && /<b>Payment scheme, EIP-7702 and Robinhood Chain fixes<\/b>/.test(r.text)
    && /• x402 options Leeway does not pay are refused before signing/.test(r.text) && (r.text.match(/^• /gm) || []).length === 3 && !/fourth highlight|Not a highlight/.test(r.text)
    && r.text.includes('<code>npx -y leeway-mcp@latest</code>') && r.text.includes('https://github.com/Leeway-mcp/Leeway-mcp/releases/tag/v1.0.3'), r.text);
  check('/release: release-note text is HTML-escaped', r.text.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;escaped&quot;') && !r.text.includes('<script>'));
  check('/release: buttons for the notes, npm and the setup guide', r.buttons.flat().map((b) => b.url).join(' ') === `https://github.com/Leeway-mcp/Leeway-mcp/releases/tag/v1.0.3 ${LINKS.npm} ${LINKS.docs}`);
  const n = net.calls.length; clock += 60_000; await front.release();
  check('/release: cached (no npm or GitHub request within 15 minutes)', net.calls.length === n);
  clock += 16 * 60_000; net.npm = 'down';
  r = keep(await front.release());
  check('/release: npm down after a good read → the last answer, labelled', /leeway-mcp 1\.0\.3/.test(r.text) && /npm didn't answer just now; this is what it said at 16:2\d UTC/.test(r.text), r.text);
  net.npm = 'ok'; net.gh = 'down'; net.version = '1.0.2';
  let cl = createPublicCommands({ sources: mkSources(), now });
  r = keep(await cl.release());
  check('/release: no GitHub release → title and leads from docs/releases/v<version>.md in the checkout, the date from CHANGELOG.md, link to the notes',
    /leeway-mcp 1\.0\.2<\/b> · released 7 Dec 2026/.test(r.text) && /<b>Team grants \(preview\), Guard 0\.4\.1<\/b>/.test(r.text) && (r.text.match(/^• /gm) || []).length >= 2
    && r.text.includes('https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.0.2.md') && !net.calls.some((u) => /raw\.githubusercontent\.com.*v1\.0\.2/.test(u)), r.text);
  net.version = '0.7.3';
  cl = createPublicCommands({ sources: mkSources(), now });
  r = await cl.release(); // (not kept for the wording scan: old CHANGELOG text talks about stock-token feed prices)
  check('/release: no release notes file → title and leads from the CHANGELOG entry (no date in that heading: none shown), link to CHANGELOG.md', /leeway-mcp 0\.7\.3<\/b>\n<b>Robinhood stocks, one-click installs<\/b>/.test(r.text) && (r.text.match(/^• /gm) || []).length >= 1 && r.text.includes('https://github.com/Leeway-mcp/Leeway-mcp/blob/main/CHANGELOG.md'), r.text);
  // a checkout older than the release: its own CHANGELOG stops at 1.0.2 and it has no docs/releases/v1.0.3.md
  const oldRoot = path.join(tmp, 'old-checkout'); fs.mkdirSync(oldRoot, { recursive: true });
  fs.writeFileSync(path.join(oldRoot, 'CHANGELOG.md'), '# Changelog\n\n## Server\n\n### 1.0.2 · Older (2026-12-07)\nOlder.\n');
  net.version = '1.0.3'; net.calls.length = 0;
  cl = createPublicCommands({ sources: mkSources({ opts: { root: oldRoot } }), now });
  r = keep(await cl.release());
  check('/release: a checkout older than the release → notes and date from main on GitHub (raw), link to the notes',
    /leeway-mcp 1\.0\.3<\/b> · released 8 Dec 2026/.test(r.text) && /<b>Payment scheme, EIP-7702 and Robinhood Chain fixes<\/b>/.test(r.text) && /• Refused by name before signing\n• Robinhood Chain simulation fits the public RPC\n/.test(r.text) && !/Not this|From the changelog/.test(r.text)
    && r.text.includes('https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.0.3.md') && net.calls.some((u) => u.endsWith('/main/CHANGELOG.md')), r.text);
  net.raw = 'down';
  cl = createPublicCommands({ sources: mkSources({ opts: { root: oldRoot } }), now });
  r = keep(await cl.release());
  check('/release: npm answers but no notes anywhere → version and install command, link to CHANGELOG.md', /leeway-mcp 1\.0\.3<\/b>\n\nInstall or update:/.test(r.text) && r.text.includes('blob/main/CHANGELOG.md'), r.text);
  net.raw = 'ok';
  net.npm = '503';
  const down = createPublicCommands({ sources: mkSources(), now });
  r = keep(await down.release());
  check('/release: npm down with nothing cached → "couldn\'t read right now", still the install command', /I couldn't read the latest version from npm right now/.test(r.text) && r.text.includes('npx -y leeway-mcp@latest') && !/released/.test(r.text), r.text);
  net.npm = 'ok'; net.gh = 'ok'; net.version = '1.0.3';
}

/* ---------- /guard ---------- */
{
  const r = keep(front.guard());
  check('/guard: what it is, both stores live with the store versions, honest note that stores lag the repo, links',
    /Leeway Guard<\/b> · free browser extension/.test(r.text) && /before your wallet opens/.test(r.text) && /Chrome: live · store version 0\.1\.3/.test(r.text) && /Firefox: live · store version 0\.1\.3/.test(r.text)
    && r.text.includes('The open-source repo is at 0.4.1; the stores get each new build after their review') && /not a guarantee/.test(r.text) && r.buttons[0][0].url === LINKS.chrome && r.buttons[0][1].url === LINKS.firefox, r.text);
  const same = path.join(tmp, 'manifest-same.json'); fs.writeFileSync(same, JSON.stringify({ version: '0.1.3' }));
  check('/guard: stores on the repo version → no lag note', !/lag/.test(createPublicCommands({ sources: mkSources({ files: { guardManifest: same } }), now }).guard().text));
  const real = createSources({ now, log: () => {} });
  const rr = real.round(); const rg = real.guard();
  check('the real checkout: the committed round program verifies against the pinned owner key; Guard versions are read', rr.verified === true && /^round-\d+$/.test(rr.id) && rr.program.prizes && /^\d+\.\d+\.\d+$/.test(rg.repo || ''), JSON.stringify({ rr: { ...rr, program: undefined }, rg }));
  const nom = createPublicCommands({ sources: mkSources({ files: { metrics: path.join(tmp, 'missing.json') } }), now });
  const r2 = keep(nom.guard());
  check('/guard: without the metrics snapshot → "live" without versions, no lag claim', /Chrome: live\n/.test(r2.text) && !/store version/.test(r2.text) && !/lag/.test(r2.text), r2.text);
}

/* ---------- the bot: private chats ---------- */
const stateFile = path.join(tmp, 'probot-state.json');
const heartbeat = path.join(tmp, 'probot.alive');
const tg = makeTg();
const botLogs = [];
const bot = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg.fetch, now, log: (m) => botLogs.push(m), stateFile, heartbeatFile: heartbeat });
let uid = 100; let mid = 0;
const dm = (from, text) => bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, date: Math.floor(clock / 1000), chat: { id: from, type: 'private' }, from: { id: from, is_bot: false, first_name: 'A' }, text } });
const inGroup = (chatId, from, text, extra = {}) => bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, date: Math.floor(clock / 1000), chat: { id: chatId, type: 'supergroup' }, from: { id: from, is_bot: false }, text, ...extra } });
const press = (chat, from, data) => bot.handleUpdate({ update_id: ++uid, callback_query: { id: `cq${uid}`, from: { id: from, is_bot: false }, data, message: { message_id: ++mid, chat } } });
const tick = (ms = 11_000) => { clock += ms; };

{
  const me = await bot.start();
  const menu = tg.calls.find((c) => c.method === 'setMyCommands');
  check('start(): getMe checks the username; the menu is set to the public commands', me.username === 'LeewayProBot' && menu && JSON.stringify(menu.body.commands.map((c) => `/${c.command}`)) === JSON.stringify(PUBLIC_COMMANDS) && menu.body.commands.every((c) => c.description.length <= 256));
  const wrong = createProBot({ token: BOT_TOKEN, front, fetchImpl: makeTg({ username: 'SomeOtherBot' }).fetch, now, log: () => {} });
  let e = null; try { await wrong.start(); } catch (x) { e = x; }
  check('start(): a token of another bot is refused', e && /belongs to @SomeOtherBot, not @LeewayProBot/.test(e.message));
  tg.clear();
  const t = keep(await dm(501, '/start'));
  const s = tg.sent()[0];
  check('private /start: welcome with the inline keyboard, HTML, no link previews, to the same chat', /Welcome to Leeway/.test(t) && s.chat_id === 501 && s.parse_mode === 'HTML' && s.link_preview_options?.is_disabled === true && s.reply_markup.inline_keyboard.flat().length === 7 && !s.reply_parameters);
  tick(); for (const c of ['/burns', '/bounty', '/release', '/guard', '/faq', '/help']) { tick(); const out = keep(await dm(500 + PUBLIC_COMMANDS.indexOf(c) + 10, c)); check(`private ${c}: answered`, typeof out === 'string' && out.length > 50, out); }
  tick(); const dl = await dm(530, '/start bounty');
  check('/start bounty (deep link t.me/LeewayProBot?start=bounty) opens /bounty', /Break Leeway · Round 1/.test(dl));
  tick(); const cmdAt = await dm(531, '/burns@LeewayProBot');
  check('/burns@LeewayProBot works in private too', /Burned:/.test(cmdAt));
  tick(); const crewCmd = keep(await dm(532, '/watch 0xabc'));
  check('Crew Pass commands (/crew, /watch, …) in bot-only mode → "coming soon", nothing stored', /Crew Pass<\/b> is coming soon/.test(crewCmd) && CREW_ONLY.includes('/crew') && CREW_ONLY.includes('/watch'), crewCmd);
  tick(); const unk = keep(await dm(533, '/moon'));
  check('unknown command in private → pointer to /help', /I don't know that command/.test(unk) && /\/help/.test(unk));
  tick(); const plain = keep(await dm(534, 'hello?'));
  check('plain text in private → "I answer commands"', /I'm a bot and I answer commands/.test(plain));
  tick(); botLogs.length = 0;
  const seed = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  const warn = keep(await dm(535, seed));
  check('a seed phrase in private → a warning to delete it; the words are never logged', /looks like a seed phrase or a private key/.test(warn) && /Delete the message now/.test(warn) && !botLogs.join('\n').includes('abandon'), warn);
}

/* ---------- rate limit (private) ---------- */
{
  tg.clear(); clock += 61_000;
  const u = 777; const outs = [];
  for (let i = 0; i < LIMITS.user.max + 3; i++) { clock += 1000; outs.push(await dm(u, '/help')); }
  const sent = tg.sent().filter((m) => m.chat_id === u);
  check(`private rate limit: ${LIMITS.user.max} per minute, then one warning, then silence`, outs.slice(0, LIMITS.user.max).every((x) => /Leeway bot/.test(x)) && outs.slice(LIMITS.user.max).every((x) => x === null) && sent.length === LIMITS.user.max + 1 && /Too many messages\. Please wait a minute/.test(sent.at(-1).text), JSON.stringify(outs.map((x) => (x || 'null').slice(0, 20))));
  clock += LIMITS.user.windowMs + 1000;
  check('private rate limit: answered again after a minute', /Leeway bot/.test(await dm(u, '/help')));
  tg.clear(); const b = []; for (let i = 0; i < LIMITS.user.max + 2; i++) { clock += 500; b.push(await press({ id: 778, type: 'private' }, 778, CALLBACKS.faq)); }
  check('button presses count against the same per-user limit (popup "Too many taps")', tg.acks().some((a) => /Too many taps/.test(a.text || '')) && tg.sent().length === LIMITS.user.max);
  clock += LIMITS.user.windowMs + 1000;
}

/* ---------- buttons ---------- */
{
  tg.clear();
  const r = await press({ id: 601, type: 'private' }, 601, CALLBACKS.burns);
  check('🔥 Burns button → the /burns reply in the same chat, the spinner answered', /Burned:/.test(r) && tg.sent()[0].chat_id === 601 && tg.acks().length === 1);
  tick(); tg.clear();
  const b = await press({ id: 602, type: 'private' }, 602, CALLBACKS.bounty);
  check('🐛 Break Leeway button → the /bounty reply', /Round 1/.test(b) && tg.sent().length === 1);
  tick(); tg.clear();
  const c = await press({ id: 603, type: 'private' }, 603, CALLBACKS.crew);
  const ack = tg.acks()[0];
  check('⛵ Crew Pass button while not launched → a "coming soon" popup, nothing posted', /coming soon/.test(c) && ack.show_alert === true && /Crew Pass is coming soon/.test(ack.text) && tg.sent().length === 0);
  setLaunched(true); tick(); tg.clear();
  const c2 = keep(await press({ id: 604, type: 'private' }, 604, CALLBACKS.crew));
  check('⛵ Crew Pass button once launched → the Crew Pass page link', /Crew Pass is live/.test(c2) && c2.includes(LINKS.crew) && tg.sent()[0].reply_markup.inline_keyboard[0][0].url === LINKS.crew);
  check('/help once launched says Crew Pass is live', /Crew Pass is live/.test(front.help().text));
  setLaunched(false); tick(); tg.clear();
  const junk = await press({ id: 605, type: 'private' }, 605, 'evil:data');
  check('unknown button data → spinner answered, nothing posted', junk === null && tg.acks().length === 1 && tg.sent().length === 0);
  tick(); tg.clear();
  const chan = await press({ id: -1009, type: 'channel' }, 606, CALLBACKS.burns);
  check('a button in a channel → ignored (answered, nothing posted)', chan === null && tg.sent().length === 0);
}

/* ---------- groups ---------- */
{
  const G = -100123; tg.clear();
  check('group: plain chatter is ignored', (await inGroup(G, 11, 'gm everyone, when moon?')) === null);
  check('group: a reply to the bot without a mention is ignored', (await inGroup(G, 11, 'thanks bot', { reply_to_message: { message_id: 1, from: { id: 7123456789, is_bot: true } } })) === null);
  check('group: /burns@OtherBot is ignored', (await inGroup(G, 11, '/burns@OtherBot')) === null);
  check('group: an unknown command is ignored (no "I don\'t know")', (await inGroup(G, 11, '/price')) === null);
  check('group: nothing sent so far', tg.sent().length === 0);
  const r = await inGroup(G, 12, '/burns');
  const s = tg.sent()[0];
  check('group: /burns is answered in the group, as a reply to the command', /Burned:/.test(r) && s.chat_id === G && s.reply_parameters?.message_id === mid && s.reply_parameters.allow_sending_without_reply === true);
  check('group: the same command within 30 s is dropped (no repeat spam)', (await inGroup(G, 13, '/burns')) === null && tg.sent().length === 1);
  clock += LIMITS.groupRepeatMs + 1000;
  check('group: answered again after 30 s', /Burned:/.test(await inGroup(G, 13, '/burns@LeewayProBot')));
  tg.clear();
  const hi = await inGroup(G, 14, 'hey @LeewayProBot what can you do?');
  check('group: a mention gets a short hello with the commands', /Hi! I'm the official Leeway bot/.test(hi) && tg.sent()[0].chat_id === G && !tg.sent()[0].reply_markup);
  const ent = await inGroup(-100999, 15, 'yo @leewayprobot', { entities: [{ type: 'mention', offset: 3, length: 13 }] });
  check('group: mention matching is case-insensitive', /Hi!/.test(ent));
  tg.clear();
  const old = await bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, date: Math.floor(clock / 1000) - LIMITS.staleGroupSec - 5, chat: { id: G, type: 'group' }, from: { id: 16 }, text: '/faq' } });
  check('group: a command older than 15 minutes (backlog after a restart) is not answered', old === null && tg.sent().length === 0);
  const g2 = -100777; tg.clear(); const cmds = ['/help', '/faq', '/guard', '/bounty', '/release', '/start', '/burns', '/crew', '/status', '/watch', '/watches', '/alerts'];
  for (let i = 0; i < cmds.length; i++) { clock += 1000; await inGroup(g2, 200 + i, cmds[i]); }
  check(`group: at most ${LIMITS.group.max} replies per minute per group, silently`, tg.sent().filter((m) => m.chat_id === g2).length === LIMITS.group.max && !tg.sent().some((m) => /Too many/.test(m.text)));
  clock += LIMITS.group.windowMs + 1000; tg.clear();
  const u = 300; for (let i = 0; i < LIMITS.user.max + 2; i++) { clock += 1000; await inGroup(-100500 - i, u, '/help'); }
  check('group: the per-user limit applies across groups, and never posts a warning in a group', tg.sent().length === LIMITS.user.max && !tg.sent().some((m) => /Too many/.test(m.text)));
  clock += LIMITS.user.windowMs + 1000; tg.clear();
  const gb = await press({ id: G, type: 'supergroup' }, 21, CALLBACKS.bounty);
  const gb2 = await press({ id: G, type: 'supergroup' }, 22, CALLBACKS.bounty);
  check('group: a button answers in the group; the same button again within 30 s → popup "Just posted above"', /Round 1/.test(gb) && tg.sent().filter((m) => m.chat_id === G).length === 1 && gb2 === null && tg.acks().some((a) => /Just posted above/.test(a.text || '')));
  tg.clear();
  check('channel posts are ignored', (await bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, chat: { id: -100321, type: 'channel' }, from: { id: 1 }, text: '/burns' } })) === null && tg.sent().length === 0);
  // /ca, /contract and a bare "ca": the contract address
  const CA = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
  clock += LIMITS.group.windowMs + LIMITS.user.windowMs; tg.clear();
  const ca = keep(front.contract()).text;
  check('/ca reply: bold title, the address in <code>, chain line, Blockscout / chart / token page links, safety line', ca.startsWith('📜 <b>$LEEWAY contract</b>') && ca.includes(`<code>${CA}</code>`) && ca.includes('Robinhood Chain · Uniswap v4 (ETH)')
    && ca.includes(`<a href="https://robinhoodchain.blockscout.com/token/${CA}">Blockscout</a>`) && ca.includes('<a href="https://www.geckoterminal.com/robinhood/pools/0xd81560543a5221a49e12267ba4032fd05d58ba0bcd348156cecbbe0410084552">Chart</a>')
    && ca.includes('<a href="https://leeway.icu/token.html">leeway.icu/token.html</a>') && ca.includes('Always check the address here or on leeway.icu. Admins never DM first.'), ca);
  const pca = keep(await dm(4101, '/ca')); clock += 2000;
  const pcon = keep(await dm(4102, '/contract'));
  check('/ca and /contract in a private chat → the address', pca?.includes(`<code>${CA}</code>`) && pcon?.includes(`<code>${CA}</code>`));
  const GC = -100424242; tg.clear(); clock += 2000;
  const gca = await inGroup(GC, 4103, '/ca@LeewayProBot');
  check('/ca in a group → the address, as a reply', gca?.includes(CA) && tg.sent()[0].chat_id === GC && tg.sent()[0].reply_parameters?.message_id === mid);
  clock += 2000;
  check('group: "ca", /contract or /ca again within 30 s → silence (one per 30 s per group)', (await inGroup(GC, 4104, 'ca')) === null && (await inGroup(GC, 4105, '/contract')) === null && tg.sent().length === 1);
  clock += LIMITS.groupRepeatMs + 1000;
  const bare = await inGroup(GC, 4106, 'CA');
  check('group: a message that is exactly "CA" (any case) → the address', bare?.includes(`<code>${CA}</code>`) && tg.sent().length === 2);
  clock += LIMITS.groupRepeatMs + 1000; tg.clear();
  const nots = [];
  for (const t of ['can you send the ca?', 'ca?', 'cat', 'the ca', 'CA pls', 'arcade']) { clock += 1000; nots.push(await inGroup(-100434343, 4107, t)); }
  check('group: only the whole message "ca" triggers it ("can you…", "ca?", "the ca" do not)', nots.every((x) => x === null) && tg.sent().length === 0);
  clock += LIMITS.user.windowMs;
  check('the /help list and the menu carry /ca', /\/ca · the \$LEEWAY contract address \(also \/contract\)/.test(front.help().text) && PUBLIC_MENU.some(([c]) => c === 'ca'));
  check('messages from bots are ignored', (await bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, chat: { id: 900, type: 'private' }, from: { id: 900, is_bot: true }, text: '/start' } })) === null);
}

/* ---------- overall limit ---------- */
{
  const tg2 = makeTg(); const lg = [];
  const b2 = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg2.fetch, now, log: (m) => lg.push(m), username: 'LeewayProBot' });
  for (let i = 0; i < LIMITS.global.max + 5; i++) await b2.handleUpdate({ update_id: i, message: { message_id: i, chat: { id: 10_000 + i, type: 'private' }, from: { id: 10_000 + i }, text: '/help' } });
  check(`overall limit: at most ${LIMITS.global.max} replies a minute, logged once`, tg2.sent().length === LIMITS.global.max && lg.filter((l) => /overall reply limit/.test(l)).length === 1);
}

/* ---------- never first; polling; offset; heartbeat; errors; token-free logs ---------- */
{
  const sources2 = new Set(); // every chat an update came from
  for (const c of tg.calls) if (c.method === 'sendMessage') sources2.add(c.body.chat_id);
  const chatsSeen = new Set();
  // re-run a short session with bookkeeping of where updates came from
  const tg3 = makeTg(); const b3 = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg3.fetch, now, log: () => {}, username: 'LeewayProBot' });
  const ups = [
    { message: { message_id: 1, chat: { id: 41, type: 'private' }, from: { id: 41 }, text: '/start' } },
    { message: { message_id: 2, chat: { id: -10041, type: 'group' }, from: { id: 42 }, text: '/bounty', date: Math.floor(clock / 1000) } },
    { callback_query: { id: 'x', from: { id: 43 }, data: CALLBACKS.burns, message: { message_id: 3, chat: { id: -10043, type: 'supergroup' } } } },
    { message: { message_id: 4, chat: { id: -10044, type: 'supergroup' }, from: { id: 44 }, text: 'hi @LeewayProBot', date: Math.floor(clock / 1000) } },
  ];
  for (const [i, u] of ups.entries()) { chatsSeen.add((u.message || u.callback_query.message).chat.id); await b3.handleUpdate({ update_id: 5000 + i, ...u }); }
  const targets = tg3.sent().map((m) => m.chat_id);
  check('never first: every message goes to the chat the update came from, never to a user id taken from a group', targets.length === 4 && targets.every((t) => chatsSeen.has(t)) && !targets.includes(42) && !targets.includes(43) && !targets.includes(44));
  check('the bot module has exactly one sendMessage call site (answer())', (fs.readFileSync(path.join(HERE, '..', 'bot.mjs'), 'utf8').match(/'sendMessage'/g) || []).length === 1);

  const tg4 = makeTg(); const l4 = [];
  const b4 = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg4.fetch, now, log: (m) => l4.push(m), stateFile, heartbeatFile: heartbeat });
  tg4.updates.push({ update_id: 9001, message: { message_id: 1, chat: { id: 51, type: 'private' }, from: { id: 51 }, text: '/help' } }, { update_id: 9002, message: { message_id: 2, chat: { id: 52, type: 'private' }, from: { id: 52 }, text: '/faq' } });
  const n = await b4.pollOnce({ timeout: 0 });
  const gu = tg4.calls.find((c) => c.method === 'getUpdates');
  check('pollOnce: long polling for messages and button presses; both updates answered', n === 2 && JSON.stringify(gu.body.allowed_updates) === JSON.stringify(['message', 'callback_query']) && tg4.sent().length === 2);
  check('pollOnce: the offset is saved after each update', JSON.parse(fs.readFileSync(stateFile, 'utf8')).offset === 9003);
  const tg5 = makeTg(); const b5 = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg5.fetch, now, log: () => {}, stateFile });
  await b5.pollOnce({ timeout: 0 });
  check('restart: polling resumes from the saved offset (no replay)', tg5.calls.find((c) => c.method === 'getUpdates').body.offset === 9003);
  check('heartbeat: written after a poll; --health is ok while fresh, stale after 3 minutes', healthy(heartbeat, clock + 1000) && !healthy(heartbeat, clock + HEALTH_MAX_AGE_MS + 1) && !healthy(path.join(tmp, 'nope'), clock));

  tg4.fail = 'send'; l4.length = 0;
  await b4.handleUpdate({ update_id: 9100, message: { message_id: 3, chat: { id: 53, type: 'private' }, from: { id: 53 }, text: '/help' } });
  tg4.fail = 'conflict';
  let pe = null; try { await b4.pollOnce({ timeout: 0 }); } catch (e) { pe = e; }
  check('a failed reply is logged and the bot carries on; 409 Conflict surfaces from getUpdates', l4.some((l) => /reply failed/.test(l)) && pe && /Conflict/.test(pe.message));
  const failingFront = { ...front, commands: { ...front.commands, '/faq': () => { throw new Error(`boom bot${BOT_TOKEN} ${BOT_TOKEN}`); } } };
  const tg6 = makeTg(); const l6 = [];
  const b6 = createProBot({ token: BOT_TOKEN, front: failingFront, fetchImpl: tg6.fetch, now, log: (m) => l6.push(m), username: 'LeewayProBot' });
  const fr = await b6.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 61, type: 'private' }, from: { id: 61 }, text: '/faq' } });
  check('a command that throws → a friendly "try again" reply, the error logged', /Something went wrong on my side/.test(fr) && l6.some((l) => /command \/faq failed/.test(l)));
  const everyLog = [...logs, ...botLogs, ...l4, ...l6];
  check('logs never contain the token (not even inside an error message)', everyLog.length > 0 && everyLog.every((l) => !l.includes(SECRET_PART) && !l.includes(BOT_TOKEN)), everyLog.filter((l) => l.includes(SECRET_PART)).join(' | '));
  check('logs never contain message texts or Telegram user ids', !everyLog.some((l) => /gm everyone|hello\?|\b501\b|\b777\b/.test(l)));
}

/* ---------- rules across every reply ---------- */
{
  const all = allText.join('\n');
  const plain = all.replace(/<[^>]+>/g, '');
  check('no prices, no "buy" pushes, no promises of returns', !/\bbuy\b|\bprice[sd]?\b|\$\s?\d|\bUSD\b|\bprofit|\bto the moon\b|\bpump\b|\bguarantee[sd]? (returns|gains)|\bAPY\b|\bAPR\b|\byield\b|\bstake now\b|\bairdrop\b/i.test(plain), (plain.match(/.{0,40}(\bbuy\b|\bprice[sd]?\b|\$\s?\d|\bUSD\b|profit|yield).{0,40}/i) || [])[0]);
  check('never asks for a seed phrase or key: every mention is a "never" warning', plain.split('\n').filter((l) => /seed phrase|private key/i.test(l)).every((l) => /\b(never|not)\b/i.test(l)), plain.split('\n').filter((l) => /seed phrase|private key/i.test(l) && !/\b(never|not)\b/i.test(l)).join(' | '));
  const hrefs = [...all.matchAll(/https?:\/\/[^\s"<)]+/g)].map((m) => new URL(m[0]).host);
  const allowed = new Set(['leeway.icu', 'github.com', 'www.npmjs.com', 'chromewebstore.google.com', 'addons.mozilla.org', 'robinhoodchain.blockscout.com', 't.me', 'x.com', 'www.geckoterminal.com']);
  check('every link points to leeway.icu, GitHub, npm, the stores, the explorer, the pool chart, or the official Telegram / X', hrefs.length > 10 && hrefs.every((h) => allowed.has(h)), [...new Set(hrefs)].filter((h) => !allowed.has(h)).join(' '));
  check('every reply fits one Telegram message (4096)', allText.every((t) => t.length <= 4096), Math.max(...allText.map((t) => t.length)));
  check('menu: the same commands as /help, descriptions under 256 characters', PUBLIC_MENU.length === 8 && PUBLIC_MENU.every(([c, d]) => /^[a-z]+$/.test(c) && d.length > 3 && d.length <= 256));
}

/* ---------- the same front door inside the Crew Pass bot ---------- */
{
  const { createCrewBot } = await import('../../crew/bot.mjs');
  const { HERE: CREW_HERE, makeExclusions, normalizeCrewConfig } = await import('../../crew/lib/config.mjs');
  const { openStore } = await import('../../crew/lib/store.mjs');
  const exclFile = path.join(tmp, 'excluded.json'); fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
  const RAW = JSON.parse(fs.readFileSync(path.join(CREW_HERE, 'config.json'), 'utf8'));
  const cfg = normalizeCrewConfig({ ...RAW, exclusionsFile: exclFile }, CREW_HERE, {});
  const store = openStore(':memory:', { cfg, now });
  const ctg = makeTg(); const clogs = [];
  const linker = { issueCode: () => ({ url: 'https://leeway.icu/crew/join.html#c=TEST' }) };
  const crew = createCrewBot({ token: BOT_TOKEN, store, cfg, linker, holding: {}, exclusions: makeExclusions(cfg), now, log: (m) => clogs.push(m), fetchImpl: ctg.fetch, front });
  const say = (from, text) => crew.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, chat: { id: from, type: 'private' }, from: { id: from }, text } });
  const st = await say(801, '/start');
  const s = ctg.sent()[0];
  check('Crew Pass bot with the front door: /start is the same welcome with the same 7-button keyboard', /Welcome to Leeway/.test(st) && JSON.stringify(s.reply_markup.inline_keyboard) === JSON.stringify(front.start().buttons));
  check('Crew Pass bot: /burns /bounty /release /guard /faq answered; before the launch /help is the public help', /Burned:/.test(await say(802, '/burns')) && /Round 1/.test(await say(803, '/bounty')) && /leeway-mcp 1\.0\.3/.test(await say(804, '/release')) && /Leeway Guard/.test(await say(805, '/guard')) && /FAQ/.test(await say(806, '/faq')) && (await say(807, '/help')) === front.help().text);
  ctg.clear();
  const b = await crew.handleUpdate({ update_id: ++uid, callback_query: { id: 'c1', from: { id: 809 }, data: CALLBACKS.burns, message: { message_id: 1, chat: { id: 809, type: 'private' } } } });
  check('Crew Pass bot: the 🔥 Burns button answers in the chat', /Burned:/.test(b) && ctg.sent()[0].chat_id === 809 && ctg.acks().length === 1);
  ctg.clear();
  const c = await crew.handleUpdate({ update_id: ++uid, callback_query: { id: 'c2', from: { id: 810 }, data: CALLBACKS.crew, message: { message_id: 1, chat: { id: 810, type: 'private' } } } });
  check('Crew Pass bot: ⛵ Crew Pass while not launched → "coming soon" popup', /coming soon/.test(c) && ctg.acks()[0].show_alert === true && ctg.sent().length === 0);
  setLaunched(true); ctg.clear();
  const c3 = await crew.handleUpdate({ update_id: ++uid, callback_query: { id: 'c3', from: { id: 811, first_name: 'Ann' }, data: CALLBACKS.crew, message: { message_id: 1, chat: { id: 811, type: 'private' } } } });
  check('Crew Pass bot: ⛵ Crew Pass once launched → the /crew reply with the one-time join link', /Leeway Crew Pass/.test(c3) && /join\.html#c=TEST/.test(c3));
  setLaunched(false); ctg.clear();
  const gq = await crew.handleUpdate({ update_id: ++uid, callback_query: { id: 'c4', from: { id: 812 }, data: CALLBACKS.burns, message: { message_id: 1, chat: { id: -100812, type: 'supergroup' } } } });
  check('Crew Pass bot: a button in a group is answered as the bot-only service answers it (public burns, in that group)', /Burned:/.test(gq) && ctg.sent()[0]?.chat_id === -100812);

  // The hand-over from leeway-probot must be invisible: the same updates get the same replies from a standalone
  // bot-only service and from the Crew Pass bot while "launched" is false (except /myid, which the owner needs).
  const ptg = makeTg();
  const solo = createProBot({ token: BOT_TOKEN, front, fetchImpl: ptg.fetch, now, log: () => {}, username: 'LeewayProBot' });
  const NOW_S = Math.floor(clock / 1000);
  const cases = [
    ['private', '/start'], ['private', '/help'], ['private', '/crew'], ['private', '/status'], ['private', '/watch 0x' + '11'.repeat(20)],
    ['private', '/alerts'], ['private', '/privacy'], ['private', '/delete'], ['private', '/faq'], ['private', '/nope'], ['private', 'hello there'],
    ['private', 'abandon ability able about above absent absorb abstract absurd abuse access accident'],
    ['supergroup', '/burns@LeewayProBot'], ['supergroup', '/status'], ['supergroup', '/crew@LeewayProBot'], ['supergroup', 'gm everyone'],
    ['supergroup', 'hey @LeewayProBot what is this'], ['supergroup', '/burns@OtherBot'], ['group', '/faq'],
  ];
  let same = 0; const diffs = [];
  for (const [i, [type, text]] of cases.entries()) {
    const chat = type === 'private' ? { id: 900 + i, type } : { id: -1009000 - i, type };
    const upd = () => ({ update_id: ++uid, message: { message_id: ++mid, date: NOW_S, chat, from: { id: 900 + i, first_name: 'T' }, text } });
    const x = await solo.handleUpdate(upd()); const y = await crew.handleUpdate(upd());
    if (x === y) same++; else diffs.push(`${type} ${text.slice(0, 20)}: ${String(x).slice(0, 60)} | ${String(y).slice(0, 60)}`);
  }
  check(`hand-over: ${cases.length} private and group updates get the same reply from the bot-only service and the Crew Pass bot (not launched)`, same === cases.length, diffs.join(' || '));
  ctg.clear();
  await crew.handleUpdate({ update_id: ++uid, message: { message_id: 77, date: NOW_S, chat: { id: -100777, type: 'supergroup' }, from: { id: 777 }, text: '/burns' } });
  check('Crew Pass bot in a group: the reply is threaded to the command, like the bot-only service', ctg.sent()[0]?.reply_parameters?.message_id === 77);
  const gs = await crew.handleUpdate({ update_id: ++uid, message: { message_id: 78, date: NOW_S, chat: { id: -100778, type: 'supergroup' }, from: { id: 778 }, text: '/status' } });
  check("Crew Pass bot in a group: /status never shows anyone's pass", !/Your Crew Pass|Linked wallets/.test(String(gs)), gs);
  setLaunched(true);
  const live = await say(814, '/crew');
  check('once launched (config re-read, no restart): /crew gives the one-time join link', /join\.html#c=TEST/.test(live), live);
  check('once launched: /help lists the Crew Pass commands and the public ones', /\/crew/.test(await say(815, '/help')) && /Also: \/burns · \/bounty/.test(await say(816, '/help')));
  check('once launched: the FAQ says Crew Pass is live with the page link, and still no payouts', front.faq().text.includes(`hosted Leeway features (${LINKS.crew})`) && /no payouts/.test(front.faq().text));
  setLaunched(false);
  check('not launched: the FAQ says coming soon', /hosted Leeway features, coming soon/.test(front.faq().text));
  ctg.updates.push({ update_id: 1, message: { message_id: 1, chat: { id: 813, type: 'private' }, from: { id: 813 }, text: '/faq' } });
  await crew.pollOnce({ timeout: 0 });
  check('Crew Pass bot with the front door polls for button presses too', JSON.stringify(ctg.calls.find((x) => x.method === 'getUpdates').body.allowed_updates) === JSON.stringify(['message', 'callback_query']));
  check('Crew Pass bot logs stay token-free', clogs.every((l) => !l.includes(SECRET_PART)));

  // red team AO P3-3: more of the hand-over, after the 19 updates above
  const ptg2 = makeTg();
  const solo2 = createProBot({ token: BOT_TOKEN, front, fetchImpl: ptg2.fetch, now, log: () => {}, username: 'LeewayProBot' });
  const both2 = async (u) => [await solo2.handleUpdate({ update_id: ++uid, ...structuredClone(u) }), await crew.handleUpdate({ update_id: ++uid, ...structuredClone(u) })];
  const pm = (id, extra) => ({ message: { message_id: ++mid, date: Math.floor(clock / 1000), chat: { id, type: 'private' }, from: { id, first_name: 'T' }, ...extra } });
  const extra = [
    ['private /burns@OtherBot (a command for another bot)', pm(1801, { text: '/burns@OtherBot' })],
    ['private /crew@OtherBot', pm(1802, { text: '/crew@OtherBot' })],
    ['private photo with a seed-phrase caption', pm(1803, { photo: [{ file_id: 'p' }], caption: 'abandon ability able about above absent absorb abstract absurd abuse access accident' })],
    ['private document without a caption', pm(1804, { document: { file_id: 'd' } })],
    ['private sticker', pm(1805, { sticker: { file_id: 's' } })],
  ];
  const diffs2 = [];
  for (const [name, u] of extra) { const [x, y] = await both2(u); if (String(x) !== String(y)) diffs2.push(`${name}: ${String(x).slice(0, 40)} | ${String(y).slice(0, 40)}`); }
  check('AO P3-3: /cmd@OtherBot, photo captions, a bare document and stickers get the same answer (none) from both services', diffs2.length === 0, diffs2.join(' / '));
  const fx = []; const fy = [];
  for (let i = 0; i < 12; i++) { const [x, y] = await both2(pm(1810, { text: '/faq' })); fx.push(x); fy.push(y); }
  const ans = (xs) => xs.filter((r) => /FAQ/.test(String(r))).length;
  check('AO P3-3: a flood of public commands is answered the same number of times (6 a minute), with the same warning', ans(fx) === LIMITS.user.max && ans(fy) === LIMITS.user.max && ctg.sent().some((m) => m.text === 'Too many messages. Please wait a minute and try again.'), `${ans(fx)} / ${ans(fy)}`);
}

/* ================= red team AO: seed-phrase warning, payout wording ================= */
{
  // the launch switch is read on every call: a rewrite with the same size and the same timestamp is not missed
  const cf = path.join(tmp, 'switch-config.json');
  const put = (v) => { fs.writeFileSync(cf, JSON.stringify({ launched: v, _pad: v ? 'x' : '' })); fs.utimesSync(cf, new Date(1e12), new Date(1e12)); };
  put(false);
  const sw = createSources({ root: ROOT, files: { crewConfig: cf }, fetchImpl: async () => { throw new Error('offline'); }, readBurnsImpl: async () => { throw new Error('offline'); }, rpcFetch: async () => { throw new Error('offline'); } });
  const r0 = sw.crewLaunched(); put(true); const r1 = sw.crewLaunched(); put(false); const r2 = sw.crewLaunched();
  check('AO: the launch switch follows a same-size, same-timestamp rewrite (never a stale "launched")', r0 === false && r1 === true && r2 === false, `${r0} ${r1} ${r2}`);

  const variants = [
    'abandon ability able about above absent absorb abstract absurd abuse access accident',
    '1. abandon 2. ability 3. able 4. about 5. above 6. absent 7. absorb 8. abstract 9. absurd 10. abuse 11. access 12. accident',
    '1) abandon\n2) ability\n3) able\n4) about\n5) above\n6) absent\n7) absorb\n8) abstract\n9) absurd\n10) abuse\n11) access\n12) accident',
    'my seed: abandon ability able about above absent absorb abstract absurd abuse access accident',
    'abandon ability able about above absent absorb abstract absurd abuse access accident.',
    'abandon-ability-able-about-above-absent-absorb-abstract-absurd-abuse-access-accident',
    'Abandon Ability Able About Above Absent Absorb Abstract Absurd Abuse Access Accident',
    'ＡＢＡＮＤＯＮ ability able about above absent absorb abstract absurd abuse access accident',
    '0x' + 'ab'.repeat(32),
  ];
  check('AO P3-2: the seed-phrase warning catches numbered, prefixed, dotted, dashed, capitalised and full-width pastes', variants.every(looksSecret), variants.filter((v) => !looksSecret(v)).map((v) => v.slice(0, 20)).join(' | '));
  const normal = [
    'hi, when does the next round of the bug bounty open and what are the prizes this time?',
    'abandon ability able about above absent absorb abstract absurd abuse access', // 11 words
    'please check my wallet balance because the bot said my pass is pending since yesterday evening',
  ];
  check('AO P3-2: ordinary messages (and 11 words) do not trigger it', normal.every((t) => !looksSecret(t)), normal.filter(looksSecret).join(' | '));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const srcs = ['../bot.mjs', '../commands.mjs', '../lib.mjs', '../sources.mjs', '../../crew/bot.mjs'].map((f) => fs.readFileSync(path.join(here, f), 'utf8'));
  const payout = srcs.flatMap((t) => t.split('\n').filter((l) => /payout/i.test(l) && !/no payouts/i.test(l)));
  check('AO info: the bot texts carry no payout wording except "no payouts"', payout.length === 0, payout.join(' / ').slice(0, 200));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} probot check(s) FAILED` : `all ${passed} probot checks passed`}`);
process.exit(failed ? 1 : 0);
