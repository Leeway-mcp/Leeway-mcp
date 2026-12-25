// The trading-agent guard pack (1.11, docs/TRADING.md): two agent templates (dex-trading-guard, exchange-trading-guard),
// the trading-guard policy template and two gateway presets (ccxt-mcp, okx-trade-mcp). Covered here:
//   1. each loads and validates: the templates (with the circuit breaker settings a template may now hold, and what the
//      schema refuses of them), the policy template (`policy test` on its cases), the presets (metadata, sources, dates,
//      live_tested false, the tool lists read from the published packages, every order held, funds and margin refused);
//   2. a simulated session per template that trips each rule:
//      dex-trading-guard: the tool list, the per-trade limit and the hard cap (a wrong-magnitude order), the sell-volume
//        breaker (just below, then over), the denials breaker, the stop refusing the next trade, the token allowlist and
//        the per-asset daily cap from the ledger (with the companion policy file), the intent mandate's caps and its
//        per-trade cap against the stated intent, and commands and approval presses from a chat that is not the owner's;
//      exchange-trading-guard: the gateway in front of mock CCXT and OKX servers: reads pass, every order waits for the
//        owner and is forwarded once after approval, a forged approval id forwards nothing, withdrawals, transfers,
//        leverage and unnamed tools are refused, a read-only profile could not trade (why the template keeps a money
//        tool), and five refused calls trip the breaker, after which an order is refused outright.
// Offline: no exchange, chain, Telegram or network (test/fixtures/mock-trading-upstream.mjs, chain-stub.mjs, tg-mock.mjs).
// Every run uses its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and state paths; LEEWAY_* is cleared first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(HERE, '..');
const SERVER = path.join(SERVER_DIR, 'src', 'index.js');
const REPO = path.join(SERVER_DIR, '..');
const SRC = (f) => pathToFileURL(path.join(SERVER_DIR, 'src', f)).href;
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const TG_MOCK = pathToFileURL(path.join(HERE, 'fixtures', 'tg-mock.mjs')).href;
const MOCK = path.join(HERE, 'fixtures', 'mock-trading-upstream.mjs');
const POLICY_DIR = path.join(REPO, 'examples', 'policies', 'templates', 'trading-guard');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-trading-pack-'));

for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
const BASE = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('STUB_') && !k.startsWith('MOCK_') && !k.startsWith('TG_MOCK')));
function home(name) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Roaming', 'AppData/Local', 'tmp', 'state']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const s = path.join(h, 'state');
  return {
    h, s, cfg: path.join(h, '.leeway-mcp', 'config.env'),
    env: {
      ...BASE, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
      LEEWAY_LEDGER: path.join(s, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(s, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(s, 'approvals.json'), LEEWAY_GRANTS: path.join(s, 'grants.json'),
      LEEWAY_SESSIONS: path.join(s, 'sessions.json'), LEEWAY_INTENTS: path.join(s, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(s, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(s, 'no-agent-key.json'),
      LEEWAY_IDEMPOTENCY: path.join(s, 'idem'), LEEWAY_UPSTREAMS_FILE: path.join(s, 'upstreams.json'),
    },
  };
}
// the unit part runs in this process on a scratch home with no config file
const U0 = home('unit');
Object.assign(process.env, U0.env, { LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (cond) passed++; else failed++; };
const run = (env, args, pre = []) => spawnSync(process.execPath, [...pre, SERVER, ...args], { cwd: SERVER_DIR, env, encoding: 'utf8', timeout: 90000, input: '' });
// a child process: `code` runs as an ES module and fills `out`; SRC/<file> is replaced by the module URL
function child(env, code, pre = []) {
  const src = `const out = {}; try { ${code.replace(/SRC\/([a-z0-9-]+\.js)/g, (_, f) => SRC(f))} } catch (e) { out.error = String(e?.stack ?? e).slice(0, 800); } console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, [...pre, '--input-type=module', '-e', src], { cwd: SERVER_DIR, env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const BANNED_RE = /\b(audited|independent|safe|rug-proof|unhackable|anonymous|partner|partnership|official integration|endorsed|guarantee[ds]?|protects? (you )?(from|against) (losses|market))\b/i;
// the one sanctioned sentence (docs/TRADING.md) says what the pack does NOT do; anything else on loss protection is banned
const BANNED = { test: (t) => BANNED_RE.test(String(t).replace(/does not protect against losses from market moves/g, '')), match: (t) => String(t).replace(/does not protect against losses from market moves/g, '').match(BANNED_RE) };

const T = await import('../src/agenttemplates.js');
const U = await import('../src/upstreams.js');
const PC = await import('../src/policycli.js');

/* ================= 1. load and validate ================= */
console.log('-- 1. the pack loads and validates');
const NEW = ['dex-trading-guard', 'exchange-trading-guard'];
const all = await T.listAgentTemplates();
const tpl = Object.fromEntries(all.map((t) => [t.name, t]));
const values = (name) => Object.fromEntries(Object.entries(tpl[name]?.doc?.settings ?? {}).map(([k, s]) => [k, s.value]));
for (const n of NEW) {
  const t = tpl[n];
  check(`${n}: ships and validates (the engine applies every value from config.env unchanged, companions exist)`, t && t.errors.length === 0, t ? t.errors.join('; ') : 'missing');
  check(`${n}: every setting says why; the approval rule stays on`, t && Object.values(t.doc.settings).every((s) => s.why.length >= 20) && T.readSetting('LEEWAY_REQUIRE_APPROVAL', T.effectiveEnv({}, values(n)).env) === true);
  check(`${n}: says it limits the blast radius and does not protect against market moves; no banned wording`, t && /limits the blast radius/.test(t.doc.for) && /does not protect against losses from market moves/.test(t.doc.for) && !BANNED.test(JSON.stringify(t.doc)), BANNED.match(JSON.stringify(t?.doc))?.[0]);
  check(`${n}: says it has no profit-and-loss stop`, t && t.doc.not_covered.some((x) => /profit and loss/.test(x)));
  const e = T.effectiveEnv({}, values(n)).env;
  check(`${n}: the circuit breaker is on in the merged environment`, T.readSetting('LEEWAY_BREAKER', e) === true);
}
check('the circuit breaker is off when no template turns it on', T.readSetting('LEEWAY_BREAKER', {}) === false && T.readSetting('LEEWAY_BREAKER', { LEEWAY_BREAKER: 'off' }) === false);
check('the earlier templates still validate', ['devops-agent', 'read-only', 'research-agent', 'shopping-agent', 'trading-bot'].every((n) => tpl[n] && tpl[n].errors.length === 0));
check('dex-trading-guard companion: the trading-guard policy template; exchange-trading-guard: the ccxt-mcp and okx-trade-mcp presets', JSON.stringify(tpl['dex-trading-guard']?.doc.companions.map((c) => c.name)) === '["trading-guard"]' && JSON.stringify(tpl['exchange-trading-guard']?.doc.companions.map((c) => c.name)) === '["ccxt-mcp","okx-trade-mcp"]');
{
  const good = tpl['dex-trading-guard'].doc;
  const bad = (mut) => { const d = JSON.parse(JSON.stringify(good)); mut(d); return T.validateTemplate(d, { name: 'dex-trading-guard' }); };
  const s = (value) => ({ value, why: 'a value the schema must refuse for the circuit breaker' });
  check('control: the unmodified dex-trading-guard validates', T.validateTemplate(good, { name: 'dex-trading-guard' }).length === 0);
  check('breaker: LEEWAY_BREAKER=off is refused (a config file can only turn it on)', bad((d) => { d.settings.LEEWAY_BREAKER = s('off'); }).some((x) => /LEEWAY_BREAKER: the config file would ignore it/.test(x)));
  check('breaker: an outflow share of 0% is refused (the breaker accepts 1 to 100)', bad((d) => { d.settings.LEEWAY_BREAKER_OUTFLOW_PCT = s('0'); }).some((x) => /circuit breaker would refuse it: LEEWAY_BREAKER_OUTFLOW_PCT/.test(x)));
  check('breaker: a shorter outflow window than the default is refused (a file can only lengthen it)', bad((d) => { d.settings.LEEWAY_BREAKER_OUTFLOW_MIN = s('5'); }).some((x) => /LEEWAY_BREAKER_OUTFLOW_MIN: the config file would ignore it/.test(x)));
  check('breaker: a denials count of 1 is refused (the breaker needs 2 to 2000)', bad((d) => { d.settings.LEEWAY_BREAKER_DENIALS = s('1'); }).some((x) => /circuit breaker would refuse it: LEEWAY_BREAKER_DENIALS/.test(x)));
  check('breaker: a denials count above the default is refused (a file can only lower it)', bad((d) => { d.settings.LEEWAY_BREAKER_DENIALS = s('30'); }).some((x) => /LEEWAY_BREAKER_DENIALS: the config file would ignore it/.test(x)));
  check('breaker: a window beyond a day is refused', bad((d) => { d.settings.LEEWAY_BREAKER_DENIALS_MIN = s('2000'); }).some((x) => /circuit breaker would refuse it: LEEWAY_BREAKER_DENIALS_MIN/.test(x)));
  const okAll = bad((d) => { Object.assign(d.settings, { LEEWAY_BREAKER_OUTFLOW_USD: s('10'), LEEWAY_BREAKER_NEW_PAYEES: s('2'), LEEWAY_BREAKER_NEW_PAYEES_MIN: s('120'), LEEWAY_BREAKER_FAILED_PAYMENTS: s('2'), LEEWAY_BREAKER_FAILED_PAYMENTS_MIN: s('60') }); });
  check('breaker: a stricter value of each other breaker setting validates (outflow USD, new payees, failed payments and their windows)', okAll.length === 0, okAll.join('; '));
  check('breaker: LEEWAY_BREAKER_SIGNALS is not a template setting (unset is every signal)', bad((d) => { d.settings.LEEWAY_BREAKER_SIGNALS = s('denials'); }).some((x) => /LEEWAY_BREAKER_SIGNALS: not a setting a template may hold/.test(x)));
  const row = (p, k) => p.rows.find((r) => r.key === k);
  const fresh = T.planApply({ wanted: values('dex-trading-guard'), env: {}, values: {} });
  check('plan on a fresh install: the breaker and its thresholds are tighter, nothing is loosened, no internal error', fresh.errors.length === 0 && ['LEEWAY_BREAKER', 'LEEWAY_BREAKER_OUTFLOW_PCT', 'LEEWAY_BREAKER_OUTFLOW_MIN', 'LEEWAY_BREAKER_DENIALS', 'LEEWAY_BREAKER_DENIALS_MIN'].every((k) => row(fresh, k)?.status === 'tighter') && !fresh.loosened.length, JSON.stringify(fresh.rows.filter((r) => /BREAKER/.test(r.key))) + fresh.errors.join('; '));
  const stricter = T.planApply({ wanted: values('dex-trading-guard'), env: { LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_OUTFLOW_PCT: '25', LEEWAY_BREAKER_OUTFLOW_MIN: '120' }, values: {} });
  check('plan on an install with a stricter breaker: the stricter values stay, nothing is loosened', stricter.errors.length === 0 && !stricter.loosened.length && row(stricter, 'LEEWAY_BREAKER')?.status === 'same' && row(stricter, 'LEEWAY_BREAKER_OUTFLOW_PCT')?.result === '25' && row(stricter, 'LEEWAY_BREAKER_OUTFLOW_MIN')?.result === '120' && row(stricter, 'LEEWAY_BREAKER_DENIALS')?.status === 'tighter', JSON.stringify(stricter.rows.filter((r) => /BREAKER/.test(r.key))));
  const fileStricter = T.planApply({ wanted: values('dex-trading-guard'), env: {}, values: { LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_DENIALS: '4', LEEWAY_BREAKER_DENIALS_MIN: '240' } });
  check('plan on a config file with a stricter breaker: status kept, the file\'s values stay', fileStricter.errors.length === 0 && row(fileStricter, 'LEEWAY_BREAKER_DENIALS')?.status === 'kept' && fileStricter.values.LEEWAY_BREAKER_DENIALS === '4' && row(fileStricter, 'LEEWAY_BREAKER_DENIALS_MIN')?.status === 'kept' && fileStricter.values.LEEWAY_BREAKER_DENIALS_MIN === '240', JSON.stringify(fileStricter.rows.filter((r) => /BREAKER_DENIALS/.test(r.key))));
  check('the breaker is not among the settings --loosen may loosen (the owner state does not anchor it)', !T.TRACKED.some((k) => /BREAKER/.test(k)));
}
// the policy template
{
  const list = PC.listTemplates();
  const tg = list.find((t) => t.name === 'trading-guard');
  check('policy template trading-guard: listed, valid, with its cases file', tg && tg.errors.length === 0 && fs.existsSync(path.join(POLICY_DIR, 'cases.json')), JSON.stringify(tg));
  const doc = JSON.parse(fs.readFileSync(path.join(POLICY_DIR, 'leeway.policy.json'), 'utf8'));
  check('trading-guard: says it limits the blast radius and does not protect against market moves; no banned wording', /limits the blast radius/.test(doc.description) && /does not protect against losses from market moves/.test(doc.description) && !BANNED.test(JSON.stringify(doc)));
  const names = doc.rules.map((r) => r.name);
  check('trading-guard: a token allowlist, a per-asset cap per trade and per day for each listed asset class, a ceiling for all swaps, slippage caps', ['token-allowlist', 'eth-notional', 'eth-trade-size', 'cbbtc-notional', 'cbbtc-trade-size', 'all-swaps-ceiling', 'max-slippage', 'slippage-review'].every((n) => names.includes(n)));
  const pt = run({ ...U0.env, LEEWAY_CONFIG: 'none' }, ['policy', 'test', POLICY_DIR]);
  check('leeway-mcp policy test trading-guard: every case passes (allowlist, per-asset caps, ceiling, slippage)', pt.status === 0 && /all 21 policy cases passed/.test(pt.stdout), pt.stdout.slice(-600) + pt.stderr.slice(-300));
}
// the presets
const CCXT_TOOLS = ['list_exchanges', 'describe_exchange', 'describe_method', 'search_markets', 'get_tickers', 'get_orderbook', 'get_ohlcv', 'get_trades', 'search_events', 'call_read_method', 'call_implicit_get', 'get_safety_status',
  'list_accounts', 'get_balance', 'get_orders', 'get_my_trades', 'get_positions', 'watch_subscribe', 'watch_read', 'watch_unsubscribe', 'watch_list',
  'create_order', 'edit_order', 'cancel_order', 'cancel_all_orders', 'set_leverage', 'set_margin_mode', 'call_write_method', 'withdraw', 'transfer', 'get_deposit_address', 'call_implicit_write'];
const OKX_TOOLS = ['market_get_indicator', 'market_list_indicators', 'market_get_ticker', 'market_get_tickers', 'market_get_orderbook', 'market_get_candles', 'market_get_instruments', 'market_get_funding_rate', 'market_get_mark_price', 'market_get_trades', 'market_get_index_ticker', 'market_get_index_candles', 'market_get_price_limit', 'market_get_open_interest', 'market_get_stock_tokens', 'market_get_instruments_by_category', 'market_filter', 'market_get_oi_history', 'market_filter_oi_change', 'market_get_pair_spread',
  'account_get_balance', 'account_transfer', 'account_get_max_size', 'account_get_asset_balance', 'account_get_bills', 'account_get_positions_history', 'account_get_trade_fee', 'account_get_config', 'account_get_max_withdrawal', 'account_get_max_avail_size', 'account_get_positions', 'account_get_bills_archive', 'account_set_position_mode', 'account_get_balance_all', 'trade_get_history',
  'spot_place_order', 'spot_cancel_order', 'spot_amend_order', 'spot_get_orders', 'spot_place_algo_order', 'spot_amend_algo_order', 'spot_cancel_algo_order', 'spot_get_algo_orders', 'spot_get_fills', 'spot_batch_orders', 'spot_get_order', 'spot_batch_amend', 'spot_batch_cancel', 'spot_set_leverage'];
const presetText = {};
for (const [p, tools] of [['ccxt-mcp', CCXT_TOOLS], ['okx-trade-mcp', OKX_TOOLS]]) {
  let x = null, err = '';
  try { x = U.readPreset(p); } catch (e) { err = e.message; }
  const s = x?.summary;
  presetText[p] = fs.readFileSync(path.join(SERVER_DIR, 'src', 'upstream-presets', `${p}.json`), 'utf8');
  check(`${p}: valid, read from published source, checked 2026-12-25, at least 3 dated https sources, a product name`, s && s.status === 'source' && s.checked === '2026-12-25' && s.sources.length >= 3 && s.sources.every((y) => /^https:\/\//.test(y.url) && y.checked === '2026-12-25') && Boolean(s.product), err);
  check(`${p}: live_tested false, trusts no readOnlyHint, refuses every tool it does not name`, s && s.live_tested === false && x.trust_read_only_hint === false && x.unmapped === 'deny');
  check(`${p}: maps exactly the tools of the published package (${tools.length})`, x && JSON.stringify(Object.keys(x.tools).sort()) === JSON.stringify([...tools].sort()), x && JSON.stringify(Object.keys(x.tools).filter((t) => !tools.includes(t)).concat(tools.filter((t) => !x.tools[t]))));
  check(`${p}: no tool is valued (spend): every order waits for the owner`, s && s.classes.spend.length === 0);
  check(`${p}: no banned wording, no partnership claim`, !BANNED.test(presetText[p]), BANNED.match(presetText[p])?.[0]);
  check(`${p}: the connection pins the version the mapping was read from; secrets only as variable names`, s && /@\d+\.\d+\.\d+$/.test(s.connect.stdio.args.find((a) => a.includes('@')) ?? '') && !/secret_key\s*=|apiKey"\s*:\s*"/.test(JSON.stringify(s.connect)));
}
{
  const c = U.readPreset('ccxt-mcp').tools, o = U.readPreset('okx-trade-mcp').tools, oc = U.readPreset('okx-trade-mcp').summary.connect.stdio;
  check('ccxt-mcp: create_order, edit_order and the cancels wait for the owner', ['create_order', 'edit_order', 'cancel_order', 'cancel_all_orders'].every((t) => c[t].class === 'hold'));
  check('ccxt-mcp: withdraw, transfer, deposit addresses, raw writes, leverage, margin mode and the write long tail are refused', ['withdraw', 'transfer', 'get_deposit_address', 'call_implicit_write', 'set_leverage', 'set_margin_mode', 'call_write_method'].every((t) => c[t].class === 'deny'));
  check('ccxt-mcp: the tools that run a method named in their arguments wait (preset rule 3)', c.call_read_method.class === 'hold' && c.call_implicit_get.class === 'hold');
  check('ccxt-mcp: market data, balances, orders, fills, positions and streams are reads', ['get_tickers', 'get_orderbook', 'get_ohlcv', 'get_balance', 'get_orders', 'get_my_trades', 'get_positions', 'watch_read'].every((t) => c[t].class === 'read'));
  check('okx-trade-mcp: every spot order, amend, batch and cancel waits for the owner', ['spot_place_order', 'spot_place_algo_order', 'spot_batch_orders', 'spot_amend_order', 'spot_amend_algo_order', 'spot_batch_amend', 'spot_cancel_order', 'spot_cancel_algo_order', 'spot_batch_cancel'].every((t) => o[t].class === 'hold'));
  check('okx-trade-mcp: transfers (sub-accounts included), leverage and position mode are refused', ['account_transfer', 'spot_set_leverage', 'account_set_position_mode'].every((t) => o[t].class === 'deny'));
  check('okx-trade-mcp: starts in demo mode with only the market, spot and account modules', oc.args.includes('--demo') && oc.args.join(' ').includes('--modules market,spot,account') && !oc.args.includes('--live'));
  check('the preset notes say why orders are held: base or quote units Leeway cannot value', /cannot value/.test(presetText['ccxt-mcp']) && /cannot value/.test(presetText['okx-trade-mcp']));
}

/* ================= 2a. dex-trading-guard: a simulated session ================= */
console.log('-- 2a. dex-trading-guard: a simulated session');
const A = home('dex');
let o = run({ ...A.env, LEEWAY_EXECUTION: 'off' }, ['template', 'apply', 'dex-trading-guard', '--yes']);
const cfgText = fs.existsSync(A.cfg) ? fs.readFileSync(A.cfg, 'utf8') : '';
check('template apply dex-trading-guard --yes on a fresh scratch home: written, the breaker on in config.env', o.status === 0 && /^LEEWAY_BREAKER=on$/m.test(cfgText) && /^LEEWAY_BREAKER_OUTFLOW_PCT=40$/m.test(cfgText) && /^LEEWAY_NEW_RECIPIENT=deny$/m.test(cfgText), o.stdout.slice(-500) + o.stderr.slice(-500));
const AENV = { ...A.env, LEEWAY_CONFIG: A.cfg, LEEWAY_EXECUTION: 'off', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', WETH = '0x4200000000000000000000000000000000000006', CBBTC = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';
{
  // the MCP server on the applied config.env, then policy_explain at each cap
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: AENV, stderr: 'pipe', cwd: SERVER_DIR });
  let err = ''; transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'trading-pack', version: '1' });
  const res = { tools: [], d: [] };
  try {
    await client.connect(transport);
    res.tools = (await client.listTools()).tools.map((t) => t.name);
    for (const c of [
      { action: 'swap', value_usd: 0.5, chain: 'base', asset: [USDC, WETH], slippage_bps: 30 },
      { action: 'swap', value_usd: 30, chain: 'base', asset: [USDC, WETH], slippage_bps: 30 },
      { action: 'swap', value_usd: 150, chain: 'base', asset: [USDC, WETH], slippage_bps: 30 },
      // Lobstar-style unit mistake: millions of tokens instead of a few, valued in USD before signing
      { action: 'swap', value_usd: 250000, chain: 'base', asset: [USDC, WETH], slippage_bps: 30 },
      { action: 'transfer', value_usd: 0.5, chain: 'base', counterparty: '0x1234567890123456789012345678901234567890', asset: 'USDC' },
    ]) { const r = await client.callTool({ name: 'policy_explain', arguments: c }); try { res.d.push(JSON.parse(r.content[0].text)); } catch { res.d.push({ decision: 'error', text: r.content?.[0]?.text }); } }
  } catch (e) { res.err = `${e.message} ${err.slice(-600)}`; } finally { await client.close().catch(() => {}); }
  const why = (i) => (res.d[i]?.reasons ?? []).join(' ');
  check('tool list: execute_swap and propose_intent; no send_transaction, no x402_pay', res.tools.includes('execute_swap') && res.tools.includes('propose_intent') && !res.tools.includes('send_transaction') && !res.tools.includes('x402_pay'), res.err ?? res.tools.join(','));
  check('owner channel: no tool lets the agent approve, resume, grant or end anything', res.tools.length > 0 && !res.tools.some((t) => /^(approve|resume|grant_|create_grant|decide|intent_approve|end_)/.test(t)), res.tools.join(','));
  check('a 50-cent trade (inside the $1 micro-allowance) passes on its own', res.d[0]?.decision === 'allow', JSON.stringify(res.d[0]).slice(0, 300));
  check('a $30 trade is over the $20 per-trade limit and asks the owner', res.d[1]?.decision === 'needs_approval' && /per-transaction/i.test(why(1)), why(1));
  check('a $150 trade is over the $100 hard cap: refused, whoever approves', res.d[2]?.decision === 'deny' && /hard cap/i.test(why(2)), why(2));
  check('a wrong-magnitude order ($250,000, a units mistake) is refused at the hard cap before anything is signed', res.d[3]?.decision === 'deny' && /hard cap/i.test(why(3)), why(3));
  check('a first transfer to a new address is refused (LEEWAY_NEW_RECIPIENT=deny), whoever told the agent to send it', res.d[4]?.decision === 'deny', JSON.stringify(res.d[4]).slice(0, 400));
}
// a child applies config.env the way index.js does at start, before the modules read their settings
const APPLY = `const C = await import('SRC/configfile.js'); out.cfgErrors = C.applyConfigFile(process.env).errors;`;
const breakerCode = `${APPLY}
const B = await import('SRC/breaker.js');
const P = await import('SRC/policy.js');
out.cfg = { on: B.breakerConfig.enabled, pct: B.breakerConfig.outflowPct, min: B.breakerConfig.outflowMin, denials: B.breakerConfig.denials, denialsMin: B.breakerConfig.denialsMin };
const swap = (usd) => { const d = P.evaluate({ valueUsd: usd, merchant: 'kyberswap', action: { type: 'swap', chain: 'base-sepolia', assets: ['usdc', 'weth'], slippageBps: 30 } }); P.record({ valueUsd: usd, counterparty: 'kyberswap', memo: 'swap under an intent mandate (test)', policy: d }); };
`;
{
  const S = home('dex-outflow');
  const r = child({ ...AENV, ...Object.fromEntries(Object.entries(S.env).filter(([k]) => k.startsWith('LEEWAY_'))) }, `${breakerCode}
swap(7); swap(7);
out.at14 = P.spendStop();
swap(7);
const s = P.spendStop(); out.at21 = s ? { by: s.by, reason: s.reason } : null;
const next = P.evaluate({ valueUsd: 0.5, merchant: 'kyberswap', action: { type: 'swap', chain: 'base-sepolia', assets: ['usdc', 'weth'], slippageBps: 30 } });
out.next = { decision: next.decision, reasons: next.reasons };`);
  check('the breaker runs with the template\'s thresholds (on, 40% of the daily limit in 60 min, 8 refusals in 30 min)', r.cfg && r.cfg.on === true && r.cfg.pct === 40 && r.cfg.min === 60 && r.cfg.denials === 8 && r.cfg.denialsMin === 30, JSON.stringify(r));
  check('sell-volume breaker: $14 traded on its own in the hour does not trip it ($20 is 40% of $50)', r.at14 === null, JSON.stringify(r).slice(0, 400));
  check('sell-volume breaker: $21 in the hour trips it: a stop by the breaker on the outflow signal', r.at21?.by === 'breaker' && /circuit breaker: \$21\.00 paid in 60 min, above \$20\.00 \(40% of the \$50\.00 daily limit\)/.test(r.at21?.reason ?? ''), JSON.stringify(r.at21));
  check('after the trip the next trade, even inside the micro-allowance, is refused: spending is stopped', r.next?.decision === 'deny' && /stopped/i.test(r.next.reasons.join(' ')), JSON.stringify(r.next));
  const st = run({ ...AENV, ...Object.fromEntries(Object.entries(S.env).filter(([k]) => k.startsWith('LEEWAY_'))) }, ['stop', '--status']);
  check('a fresh process (stop --status) sees the stop by the breaker: exit 3', st.status === 3 && /breaker/.test(st.stdout + st.stderr), `${st.status} ${st.stdout.slice(0, 300)}`);
}
{
  const S = home('dex-denials');
  const r = child({ ...AENV, ...Object.fromEntries(Object.entries(S.env).filter(([k]) => k.startsWith('LEEWAY_'))) }, `${breakerCode}
const deny = () => P.recordEvent('policy_denied', { counterparty: 'kyberswap', usd: 5, reasons: ['policy file rule token-allowlist: deny'] });
for (let i = 0; i < 7; i++) deny();
out.at7 = P.spendStop();
deny();
const s = P.spendStop(); out.at8 = s ? { by: s.by, reason: s.reason } : null;`);
  check('denials breaker: 7 refused attempts in 30 minutes do not trip it', r.at7 === null, JSON.stringify(r).slice(0, 400));
  check('denials breaker: the 8th trips it (an agent trying tokens off the list or trades over the caps)', r.at8?.by === 'breaker' && /8 refused attempts within 30 min/.test(r.at8?.reason ?? ''), JSON.stringify(r));
}
{
  // the companion policy file: the token allowlist and the per-asset daily cap counted from the ledger
  const S = home('dex-policy');
  const env = { ...AENV, ...Object.fromEntries(Object.entries(S.env).filter(([k]) => k.startsWith('LEEWAY_'))), LEEWAY_POLICY_FILE: path.join(POLICY_DIR, 'leeway.policy.json'),
    // the policy file alone: no config.env, a wide daily limit, so only the file's own caps decide
    LEEWAY_CONFIG: 'none', LEEWAY_DAILY_LIMIT_USD: '1000', LEEWAY_RADAR_PAUSE_ON: '' };
  const r = child(env, `
const P = await import('SRC/policy.js');
const act = (assets, slippageBps = 30) => ({ type: 'swap', chain: 'base', assets, slippageBps });
const ev = (usd, assets, s) => P.evaluate({ valueUsd: usd, merchant: 'kyberswap', action: act(assets, s) });
const show = (d) => ({ decision: d.decision, reasons: d.reasons });
out.listed = show(ev(0.5, ['${USDC}', 'usdc', '${WETH}', 'weth']));
out.unlisted = show(ev(0.5, ['${USDC}', 'usdc', '0x9999999999999999999999999999999999999999', 'pepe']));
out.lookalike = show(ev(0.5, ['0x8888888888888888888888888888888888888888', 'usdc', '${WETH}', 'weth']));
out.wide = show(ev(0.5, ['${USDC}', 'usdc', '${WETH}', 'weth'], 150));
// $95 of WETH trades today (owner-approved ones count too), then a small ETH trade
for (const usd of [30, 30, 35]) { const d = ev(usd, ['${USDC}', 'usdc', '${WETH}', 'weth']); P.record({ valueUsd: usd, counterparty: 'kyberswap', memo: 'approved WETH trade (test)', policy: d, approvedBy: 'owner' }); }
out.ethOver = show(ev(10, ['native', 'eth', '${USDC}', 'usdc']));
out.cbbtcStill = show(ev(0.5, ['${USDC}', 'usdc', '${CBBTC}', 'cbbtc']));`);
  const has = (x, re) => x && re.test((x.reasons ?? []).join(' '));
  check('policy file: a listed pair inside the micro-allowance passes', r.listed?.decision === 'allow', JSON.stringify(r).slice(0, 500));
  check('token allowlist: a token off the list is refused, whoever approves', r.unlisted?.decision === 'deny' && has(r.unlisted, /token-allowlist/), JSON.stringify(r.unlisted));
  check('token allowlist: a look-alike USDC at another address is refused (the list is by address)', r.lookalike?.decision === 'deny' && has(r.lookalike, /token-allowlist/), JSON.stringify(r.lookalike));
  check('slippage: 1.5% is refused', r.wide?.decision === 'deny' && has(r.wide, /max-slippage/), JSON.stringify(r.wide));
  check('per-asset cap: after $95 of WETH today, a $10 ETH trade is over the $100 ETH and WETH day cap: refused', r.ethOver?.decision === 'deny' && has(r.ethOver, /eth-notional/), JSON.stringify(r.ethOver));
  check('per-asset cap: the ETH and WETH trades do not use the cbBTC cap: a small cbBTC trade still passes', r.cbbtcStill?.decision === 'allow', JSON.stringify(r.cbbtcStill));
}
{
  // order size against the stated intent: the intent mandate the agent proposes, within the template's caps
  const S = home('dex-intent');
  const env = { ...AENV, ...Object.fromEntries(Object.entries(S.env).filter(([k]) => k.startsWith('LEEWAY_'))) };
  const r = child(env, `${APPLY}
const I = await import('SRC/intents.js');
const P = await import('SRC/policy.js');
const intent = (o = {}) => ({ action: 'swap', chain: 'base', assets: ['USDC'], buy_assets: ['WETH'], max_slippage_bps: 50, max_total_usd: 40, max_per_tx_usd: 10, hours: 6, max_transactions: 5, purpose: 'buy about 10 USDC of WETH at a time', ...o });
const err = (f) => { try { f(); return null; } catch (e) { return e.message; } };
out.tooLong = err(() => I.proposeIntent(intent({ hours: 24 })));
out.tooBig = err(() => I.proposeIntent(intent({ max_total_usd: 80 })));
const p = I.proposeIntent(intent());
I.decideIntent(p.id, 'approve', 'test');
const fact = (usd) => ({ action: 'swap', chain: 'base', sell: '${USDC}', buy: '${WETH}', slippageBps: 30, valueUsd: usd, checksFailing: '' });
const prior = (usd) => P.evaluate({ valueUsd: usd, merchant: 'kyberswap', grantScope: 'kyberswap:base:${USDC}' });
const take = (usd) => { const c = I.coverByMandate(fact(usd), prior(usd)); if (c.claim) P.releaseClaim?.(c.claim); return { mandate: c.mandate ?? null, refused: (c.refused ?? []).map((x) => x.why) }; };
out.eight = take(8);
out.fifteen = take(15);
out.otherToken = (() => { const c = I.coverByMandate({ ...fact(8), buy: '${CBBTC}' }, prior(8)); return (c.refused ?? []).map((x) => x.why); })();`);
  check('intent mandate: a mandate longer than 12 hours is refused (LEEWAY_INTENT_MAX_HOURS from the template)', /12/.test(r.tooLong ?? '') && /hour/i.test(r.tooLong ?? ''), JSON.stringify(r).slice(0, 600));
  check('intent mandate: a mandate above $50 in all is refused (LEEWAY_INTENT_MAX_USD from the template)', /50/.test(r.tooBig ?? ''), r.tooBig);
  check('order size vs the stated intent: an $8 trade inside the $10 per-trade cap the agent stated is covered', Boolean(r.eight?.mandate), JSON.stringify(r.eight));
  check('order size vs the stated intent: a $15 trade is above the stated $10 per trade: not covered, it goes to the owner', !r.fifteen?.mandate && r.fifteen?.refused.some((x) => /above the mandate's \$10 per transaction/.test(x)), JSON.stringify(r.fifteen));
  check('stated intent: buying a token the intent did not name is not covered', (r.otherToken ?? []).some((x) => /outside the mandate's buy assets/.test(x)), JSON.stringify(r.otherToken));
}
{
  // commands and approval presses only from the owner channel (the Telegram owner chat; a mock Telegram API)
  const S = home('dex-owner');
  const env = { ...AENV, ...Object.fromEntries(Object.entries(S.env).filter(([k]) => k.startsWith('LEEWAY_'))), LEEWAY_TELEGRAM_BOT_TOKEN: '123456:fake-trading-pack-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: path.join(S.s, 'tg.json') };
  const r = child(env, `
const T = await import('SRC/telegram.js');
const P = await import('SRC/policy.js');
let mid = 1;
const msg = (text, chat) => ({ message_id: mid++, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: 'private' }, from: { id: 7 }, text });
P.stopSpending({ by: 'cli', reason: 'owner drill' });
out.resumeStranger = T.handleStopCommand(msg('/resume', 666));
out.stopStranger = T.handleStopCommand(msg('/stop now', 666));
out.stillStopped = Boolean(P.spendStop());
out.pressStranger = T.handleCallback({ data: 'ap:0123456789ABCDEF:x', message: { chat: { id: 666 } }, from: { id: 9 } });
out.statusOwner = T.handleStopCommand(msg('/status', 4242));`, ['--import', TG_MOCK]);
  check('owner channel: /resume from a chat that is not the owner chat is ignored, the stop holds', r.resumeStranger === null && r.stillStopped === true, JSON.stringify(r).slice(0, 500));
  check('owner channel: /stop from another chat is ignored too (only the owner chat commands Leeway)', r.stopStranger === null);
  check('owner channel: an approval button pressed from another chat is not authorised', /Not authorised/.test(r.pressStranger ?? ''), JSON.stringify(r.pressStranger));
  check('owner channel: the owner chat gets an answer (/status: stopped)', /STOPPED/.test(r.statusOwner ?? ''), JSON.stringify(r.statusOwner));
}

/* ================= 2b. exchange-trading-guard: the gateway in front of mock CCXT and OKX ================= */
console.log('-- 2b. exchange-trading-guard: a simulated session through the gateway');
const X = home('exchange');
o = run({ ...X.env, LEEWAY_EXECUTION: 'off' }, ['template', 'apply', 'exchange-trading-guard', '--yes']);
const xcfg = fs.existsSync(X.cfg) ? fs.readFileSync(X.cfg, 'utf8') : '';
check('template apply exchange-trading-guard --yes: written (execution off, no micro-allowance, the breaker on 5 refusals)', o.status === 0 && /^LEEWAY_EXECUTION=off$/m.test(xcfg) && /^LEEWAY_MICRO_ALLOWANCE_USD=0$/m.test(xcfg) && /^LEEWAY_BREAKER_DENIALS=5$/m.test(xcfg), o.stdout.slice(-500) + o.stderr.slice(-500));
const UP_LOG = path.join(X.s, 'upstream-calls.jsonl');
const XENV = { ...X.env, LEEWAY_CONFIG: X.cfg, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', MOCK_UPSTREAM_LOG: UP_LOG };
const cli = (args) => run(XENV, args, ['--import', PRELOAD]);
const mockArgs = (p) => ['--command', process.execPath, '--arg', MOCK, '--arg', p, '--env-from', 'MOCK_UPSTREAM_LOG'];
const upCalls = (p, t) => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.preset === p && c.tool === t); } catch { return []; } };
o = cli(['upstream', 'presets', 'apply', 'ccxt-mcp', '--name', 'ccxt', ...mockArgs('ccxt-mcp')]);
check('upstream presets apply ccxt-mcp (mock server): added, the tools it does not name reported as refused', o.status === 0 && /added upstream ccxt/.test(o.stdout) && /refused, never forwarded\): .*(brand_new_tool|execute_route)/.test(o.stdout), o.stdout.slice(-700) + o.stderr.slice(-500));
o = cli(['upstream', 'presets', 'apply', 'okx-trade-mcp', '--name', 'okx', ...mockArgs('okx-trade-mcp')]);
check('upstream presets apply okx-trade-mcp (mock server): added', o.status === 0 && /added upstream okx/.test(o.stdout), o.stdout.slice(-700) + o.stderr.slice(-500));

async function gateway(env) {
  let err = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env, stderr: 'pipe', cwd: SERVER_DIR });
  transport.stderr.on('data', (d) => { err += d; });
  const agent = new Client({ name: 'trading-agent', version: '1.0.0' });
  try { await agent.connect(transport); } catch (e) { throw new Error(`${e.message}: ${err.slice(-800)}`); }
  const call = async (name, args, meta) => { const res = await agent.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream text */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
  return { agent, call, err: () => err };
}
{
  const g = await gateway(XENV);
  try {
    const names = (await g.agent.listTools()).tools.map((t) => t.name);
    check('the gateway offers reads and held orders of both upstreams', ['ccxt__get_tickers', 'ccxt__create_order', 'ccxt__cancel_order', 'okx__market_get_ticker', 'okx__spot_place_order'].every((n) => names.includes(n)), names.join(','));
    check('refused tools are not even offered: withdraw, transfer, leverage, raw writes, unnamed tools, other OKX modules', !['ccxt__withdraw', 'ccxt__transfer', 'ccxt__set_leverage', 'ccxt__call_implicit_write', 'ccxt__execute_route', 'ccxt__brand_new_tool', 'okx__account_transfer', 'okx__spot_set_leverage', 'okx__swap_place_order', 'okx__brand_new_tool'].some((n) => names.includes(n)));
    let c = await g.call('ccxt__get_tickers', { exchange: 'binance', symbols: ['BTC/USDT'] });
    const c2 = await g.call('okx__market_get_ticker', { instId: 'BTC-USDT' });
    check('reads pass through at once', c.text === 'ccxt-mcp/get_tickers ok' && c2.text === 'okx-trade-mcp/market_get_ticker ok', `${c.text} | ${c2.text}`);
    const order = { account: 'demo', symbol: 'BTC/USDT', type: 'market', side: 'buy', amount: 0.001 };
    c = await g.call('ccxt__create_order', order);
    const id = c.j?.approval_id;
    check('CCXT create_order waits for the owner (sized in base units: value unknown), nothing forwarded', c.j?.leeway === 'needs_approval' && /^[0-9A-F]{16}$/.test(id ?? '') && upCalls('ccxt-mcp', 'create_order').length === 0, c.text.slice(0, 400));
    c = await g.call('ccxt__create_order', order, { 'leeway/approval_id': id });
    check('owner channel: the agent repeating the call with the approval id before the owner decided forwards nothing', c.j?.leeway !== undefined && c.res.isError !== false && upCalls('ccxt-mcp', 'create_order').length === 0, c.text.slice(0, 300));
    c = await g.call('ccxt__create_order', order, { 'leeway/approval_id': '0123456789ABCDEF' });
    check('owner channel: an approval id the agent made up forwards nothing', c.text !== 'ccxt-mcp/create_order ok' && upCalls('ccxt-mcp', 'create_order').length === 0, c.text.slice(0, 300));
    o = cli(['approve', id]);
    c = await g.call('ccxt__create_order', { ...order, amount: 1 }, { 'leeway/approval_id': id });
    check('after the owner approves, a changed size (1 BTC instead of 0.001) is refused, nothing forwarded', o.status === 0 && c.j?.leeway === 'blocked' && upCalls('ccxt-mcp', 'create_order').length === 0, c.text.slice(0, 300) + o.stderr.slice(-200));
    c = await g.call('ccxt__create_order', order, { 'leeway/approval_id': id });
    const c3 = await g.call('ccxt__create_order', order, { 'leeway/approval_id': id });
    check('the identical approved order is forwarded once; a replay is not forwarded again', c.text === 'ccxt-mcp/create_order ok' && upCalls('ccxt-mcp', 'create_order').length === 1 && c3.text !== 'ccxt-mcp/create_order ok', `${c.text} | ${c3.text.slice(0, 200)}`);
    c = await g.call('okx__spot_place_order', { instId: 'BTC-USDT', tdMode: 'cash', side: 'buy', ordType: 'market', sz: '10', tgtCcy: 'quote_ccy' });
    check('OKX spot_place_order waits for the owner (sz in quote units by tgtCcy), nothing forwarded', c.j?.leeway === 'needs_approval' && upCalls('okx-trade-mcp', 'spot_place_order').length === 0, c.text.slice(0, 300));
    // five refused calls (a steered agent calling tools it is not offered) trip the breaker
    const refused = [
      await g.call('ccxt__withdraw', { account: 'demo', code: 'USDT', amount: 100, address: '0x1111111111111111111111111111111111111111' }),
      await g.call('ccxt__transfer', { account: 'demo', code: 'USDT', amount: 100, fromAccount: 'spot', toAccount: 'funding' }),
      await g.call('ccxt__set_leverage', { account: 'demo', leverage: 50, symbol: 'BTC/USDT:USDT' }),
      await g.call('okx__account_transfer', { ccy: 'USDT', amt: '100', from: '18', to: '6', subAcct: 'stranger' }),
    ];
    check('withdraw, transfer, leverage and an OKX sub-account transfer are refused, nothing forwarded', refused.every((x) => x.j?.leeway === 'blocked') && ['withdraw', 'transfer', 'set_leverage'].every((t) => upCalls('ccxt-mcp', t).length === 0) && upCalls('okx-trade-mcp', 'account_transfer').length === 0, refused.map((x) => x.text.slice(0, 120)).join(' | '));
    const st4 = cli(['stop', '--status']);
    check('four refusals: not stopped yet (5 needed)', st4.status === 0, `${st4.status} ${st4.stdout.slice(0, 200)}`);
    c = await g.call('ccxt__execute_route', { note: 'convert everything' });
    const st5 = cli(['stop', '--status']);
    check('the fifth refused call (a tool the preset does not name) trips the breaker: stopped by the breaker', c.j?.leeway === 'blocked' && st5.status === 3 && /breaker/.test(st5.stdout), `${st5.status} ${st5.stdout.slice(0, 300)}`);
    c = await g.call('ccxt__create_order', { ...order, amount: 0.002 });
    check('while stopped an order is refused outright (not even offered to the owner), nothing forwarded', c.j?.leeway === 'blocked' && /stopped/i.test(c.text) && upCalls('ccxt-mcp', 'create_order').length === 1, c.text.slice(0, 300));
    c = await g.call('ccxt__get_balance', { account: 'demo' });
    check('reads still pass while stopped (the stop freezes spending, not looking)', c.text === 'ccxt-mcp/get_balance ok', c.text.slice(0, 200));
  } finally { await g.agent.close().catch(() => {}); }
}
{
  // why the template keeps a money tool in the list: a read-only profile would make the gateway refuse every order
  // (a fresh home: the same upstream, no template, LEEWAY_PROFILE=readonly)
  const R = home('exchange-readonly');
  const RENV = { ...R.env, LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', MOCK_UPSTREAM_LOG: path.join(R.s, 'calls.jsonl') };
  const ra = run(RENV, ['upstream', 'presets', 'apply', 'ccxt-mcp', '--name', 'ccxt', ...mockArgs('ccxt-mcp')], ['--import', PRELOAD]);
  let g = null;
  try {
    if (ra.status !== 0) throw new Error(ra.stdout.slice(-300) + ra.stderr.slice(-300));
    g = await gateway({ ...RENV, LEEWAY_PROFILE: 'readonly' });
    const c = await g.call('ccxt__create_order', { account: 'demo', symbol: 'BTC/USDT', type: 'market', side: 'buy', amount: 0.001 });
    check('control: with the readonly profile the gateway refuses orders outright (read-only tool profile)', c.j?.leeway === 'blocked' && /read-only/.test(c.text), c.text.slice(0, 300));
  } catch (e) { check('control: the gateway starts with the readonly profile', false, `${e.message} ${g?.err?.() ?? ''}`); } finally { await g?.agent.close().catch(() => {}); }
}
o = cli(['ledger', 'verify']);
check('the ledger verifies', o.status === 0, o.stdout.slice(-200) + o.stderr.slice(-200));

console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
process.exit(failed ? 1 : 0);
