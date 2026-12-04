// Info commands test: /burns (same reader as burns/snapshot.mjs, ~5 min cache, stale + snapshot fallbacks),
// /roadmap (parsed from docs/ROADMAP.md), /verify; HTML escaping and the bot's rate limit. Offline: fake RPC + Telegram.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBot, RATE_LIMIT } from '../../contest/bot.mjs';
import { loadConfig as loadContestConfig } from '../../contest/lib.mjs';
import { TOKEN } from '../../burns/snapshot.mjs';
import { BURNS_CACHE_MS, DEFAULT_ROADMAP, LINKS, createInfoModule, parseRoadmap, wholeTokens } from '../bot-module.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-info-'));
const E18 = 10n ** 18n;
const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ---------- roadmap ---------- */
const rm = parseRoadmap(fs.readFileSync(DEFAULT_ROADMAP, 'utf8'));
check('roadmap: Now / Next / Then parsed from docs/ROADMAP.md (### headings, else table first column), emoji stripped',
  rm.now.length > 0 && rm.next.length > 0 && rm.then.length > 0 && rm.now.some((x) => /0\.7\.4/.test(x)) && rm.next.some((x) => /0\.7\.5/.test(x)) && rm.then.some((x) => /0\.8/.test(x)) && rm.then.some((x) => /audit/i.test(x))
  && [...rm.now, ...rm.next, ...rm.then].every((x) => !/[🔨🧭✅|*`]/u.test(x)) && /^\d{4}-\d{2}-\d{2}$/.test(rm.updated), JSON.stringify(rm));
const evilRoadmap = path.join(tmp, 'ROADMAP.md');
fs.writeFileSync(evilRoadmap, '# R\n\nLast updated 2027-01-01.\n\n## Now 🔨\n\n### <script>x</script> & "fast" 🔨\n\n## Next\n\n| Area | What |\n|---|---|\n| [Linked](http://x) **bold** | y |\n\n## Later\n\n### A\n### B\n### C\n### D\n### E\n### F\n');

/* ---------- fake RPC for readBurns (burns/snapshot.mjs) ---------- */
const rpc = { calls: 0, fail: false, logs: [] };
const pad = (h) => '0x' + h.replace(/^0x/, '').padStart(64, '0');
const DEAD_T = pad('000000000000000000000000000000000000dead');
rpc.logs = [
  { blockNumber: '0x10', logIndex: '0x1', data: pad((1000n * E18).toString(16)), transactionHash: '0x' + 'a'.repeat(64), topics: ['0xddf2', pad('11'), DEAD_T] },
  { blockNumber: '0x20', logIndex: '0x0', data: pad((24_000_000n * E18 + 5n).toString(16)), transactionHash: '0x' + 'b'.repeat(64), topics: ['0xddf2', pad('22'), DEAD_T] },
];
const rpcFetch = async (url, init) => {
  rpc.calls++;
  const { method, params } = JSON.parse(init.body);
  if (rpc.fail) return { status: 500, json: async () => ({ error: { message: 'down' } }) };
  const ok = (result) => ({ status: 200, json: async () => ({ result }) });
  if (method === 'eth_blockNumber') return ok('0x30');
  if (method === 'eth_getLogs') { const f = params[0]; return ok(f.address === TOKEN && f.topics[2] === DEAD_T ? rpc.logs : []); }
  if (method === 'eth_getBlockByNumber') return ok({ timestamp: params[0] === '0x10' ? '0x6a000000' : '0x6a001000' });
  if (method === 'eth_call') return ok(pad((1_000_000_000n * E18).toString(16)));
  return { status: 200, json: async () => ({ error: { message: 'not allowed' } }) };
};

/* ---------- bot ---------- */
const sent = [];
const tgFetch = async (url, init) => { const m = url.split('/').pop(); const body = JSON.parse(init.body); if (m === 'sendMessage') sent.push(body); return { ok: true, status: 200, json: async () => ({ ok: true, result: m === 'getMe' ? { username: 'b' } : true }) }; };
const contestCfg = loadContestConfig(path.join(HERE, '..', '..', 'contest', 'config.json'), { CONTEST_OWNER_CHAT_ID: '1000' });
let clock = Date.parse('2027-03-01T00:00:00Z');
const snapFile = path.join(tmp, 'burns.json');
const bot = createBot({ cfg: contestCfg, dataDir: path.join(tmp, 'c'), siteDir: null, token: '1:SECRET', fetchImpl: tgFetch, now: () => clock, log: () => {}, info: { rpcFetch, rpcUrl: 'https://rpc.test', roadmapFile: evilRoadmap, burnsSnapshotFile: snapFile } });
let uid = 0;
const say = async (from, text) => { clock += 13_000; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, date: Math.floor(clock / 1000), chat: { id: from, type: 'private' }, from: { id: from }, text } }); };

let r = await say(501, '/burns');
check('/burns: total burned (whole tokens), % of supply with 2 decimals, number of burns, last date, ledger link',
  /Burned: <b>24,001,000<\/b> \$LEEWAY \(<b>2\.40%<\/b> of total supply\)/.test(r) && /<b>2<\/b> transfers/.test(r) && /last on 2026-/.test(r) && r.includes(LINKS.burns) && /at block 48/.test(r), r);
check('wholeTokens: exact BigInt formatting', wholeTokens((29_227_136n * E18 + 25n).toString()) === '29,227,136');
const callsAfterFirst = rpc.calls;
clock += BURNS_CACHE_MS - 60_000;
r = await say(502, '/burns');
check('/burns: cached for ~5 minutes (no new RPC calls within the window)', rpc.calls === callsAfterFirst && /24,001,000/.test(r));
clock += 120_000;
rpc.logs.push({ blockNumber: '0x28', logIndex: '0x0', data: pad((999_000n * E18).toString(16)), transactionHash: '0x' + 'c'.repeat(64), topics: ['0xddf2', pad('33'), DEAD_T] });
r = await say(503, '/burns');
check('/burns: re-read from chain after the cache expires', rpc.calls > callsAfterFirst && /25,000,000/.test(r) && /<b>3<\/b> transfers/.test(r));
{
  const m = createInfoModule({ now: () => clock, readBurnsImpl: async () => { await new Promise((ok) => setTimeout(ok, 20)); return { burned: '5', totalSupply: '100', count: 1 }; }, burnsSnapshotFile: null });
  await Promise.all([m.burns(), m.burns(), m.burns()]);
  check('/burns: concurrent requests share one chain read', m.stats.burnReads === 1);
}
clock += BURNS_CACHE_MS + 1;
rpc.fail = true;
r = await say(504, '/burns');
check('/burns: chain down with an expired cache → last read shown, labelled as such', /Chain read failed just now; showing the last read/.test(r) && /25,000,000/.test(r));
{
  fs.writeFileSync(snapFile, JSON.stringify({ burned: (29_227_136n * E18).toString(), totalSupply: (1_000_000_000n * E18).toString(), count: 6, updatedAt: '2026-12-03T21:16:27.060Z', burns: [{ time: '2026-12-03T20:00:00.000Z' }] }));
  const m = createInfoModule({ now: () => clock, readBurnsImpl: async () => { throw new Error('down'); }, burnsSnapshotFile: snapFile });
  const out = await m.commands['/burns']();
  check('/burns: chain down and no cache → last published snapshot, labelled as such', /last published snapshot/.test(out) && /29,227,136/.test(out) && /2\.92%/.test(out));
  fs.writeFileSync(snapFile, JSON.stringify({ burned: '<b>1</b>', totalSupply: '100', count: 1 }));
  const m2 = createInfoModule({ now: () => clock, readBurnsImpl: async () => ({ burned: '<img src=x>', totalSupply: '1', count: 1 }), burnsSnapshotFile: snapFile });
  const out2 = await m2.commands['/burns']();
  check('/burns: malformed data (live or snapshot) is never rendered; honest error with the ledger link', /could not read the burns/.test(out2) && !out2.includes('<img') && !out2.includes('<b>1</b>') && out2.includes(LINKS.burns));
}
rpc.fail = false;

r = await say(505, '/roadmap');
check('/roadmap: Now / Next / Then with links; headings HTML-escaped; markdown links/bold stripped; long sections truncated',
  r.includes('&lt;script&gt;x&lt;/script&gt; &amp; &quot;fast&quot;') && !r.includes('<script>') && /<b>Next<\/b>\n• Linked bold/.test(r) && /<b>Then<\/b>/.test(r) && /… 2 more/.test(r)
  && r.includes(LINKS.roadmap) && r.includes(LINKS.roadmapSource) && /updated 2027-01-01/.test(r), r);
{
  const m = createInfoModule({ roadmapFile: path.join(tmp, 'missing.md') });
  check('/roadmap: missing file → just the link (nothing invented)', m.commands['/roadmap']() === `The roadmap: ${LINKS.roadmap}`);
  const real = createInfoModule({}).commands['/roadmap']();
  check('/roadmap on the real docs/ROADMAP.md', /<b>Now<\/b>/.test(real) && /0\.7\.4/.test(real) && /<b>Next<\/b>/.test(real) && /<b>Then<\/b>/.test(real));
}

r = await say(506, '/verify');
check('/verify: contract address, chain id, Blockscout token + dEaD links, how to re-read burns, manifests, no promises',
  r.includes(`<code>${TOKEN}</code>`) && /4663/.test(r) && r.includes(`https://robinhoodchain.blockscout.com/token/${TOKEN}`) && r.includes('https://robinhoodchain.blockscout.com/address/0x000000000000000000000000000000000000dEaD')
  && /snapshot\.mjs/.test(r) && /manifests/.test(r) && /not a promise of returns|Nothing here is a promise of returns/.test(r) && !/guarantee|profit|moon/i.test(r));
check('info commands are listed in the help reply', /\/burns, \/roadmap, \/verify/.test(await say(507, 'hi')));
{
  let n = 0; const before = rpc.calls;
  for (let i = 0; i < RATE_LIMIT.max + 3; i++) { const out = await bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: 508, type: 'private' }, from: { id: 508 }, text: '/burns' } }); if (out) n++; }
  check('rate limit: /burns /roadmap /verify go through the bot limit (5 per minute per user, then one warning, then silence)', n === RATE_LIMIT.max && sent.filter((s) => s.chat_id === 508 && /Too many messages/.test(s.text)).length === 1 && rpc.calls - before <= 5 * 4);
}
check('replies are sent with parse_mode HTML and no link previews', sent.filter((s) => /burns|roadmap|Check \$LEEWAY/i.test(s.text)).every((s) => s.parse_mode === 'HTML' && s.disable_web_page_preview === true));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall info checks passed');
process.exit(failed ? 1 : 0);
