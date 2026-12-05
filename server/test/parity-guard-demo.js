// Parity Guard demo (examples/demos/parity-guard): runs offline on its recorded fixtures with the network disabled
// and a hostile environment, and must print exactly expected-output.txt: one buy allowed by the read-only guard,
// one refused ABOVE_BAND with the exact reason, one refused on a stale feed (fail closed). Nothing is signed or sent.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const dir = fileURLToPath(new URL('../../examples/demos/parity-guard/', import.meta.url));
const demo = path.join(dir, 'demo.mjs');
const expected = fs.readFileSync(path.join(dir, 'expected-output.txt'), 'utf8').replace(/\r\n/g, '\n');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-parity-demo-'));
// the whole network is off for the child: any socket connect throws, so a fixture gap cannot hide behind a live call
const noNet = path.join(scratch, 'no-network.mjs');
fs.writeFileSync(noNet, "import net from 'node:net'; net.Socket.prototype.connect = function () { throw new Error('network disabled by test'); };\n");
// hostile shell: a wide band and a tiny trade cap must not change the printed run; state paths point at scratch
const env = { ...process.env, HOME: scratch, USERPROFILE: scratch, LEEWAY_CONFIG: 'none', LEEWAY_EQ_PARITY_BAND_PCT: '50', LEEWAY_EQ_MAX_TRADE_USD: '1', LEEWAY_EQ_MARKET_HOURS_ONLY: 'false', LEEWAY_EQ_FEED_MAX_AGE_S: '60', TZ: 'Asia/Tokyo' };
const run = (args = [], extra = {}) => spawnSync(process.execPath, ['--import', `file://${noNet.replace(/\\/g, '/')}`, demo, ...args], { env, encoding: 'utf8', cwd: scratch, ...extra });

const r = run();
const out = (r.stdout || '').replace(/\r\n/g, '\n');
check('demo runs offline and exits 0', r.status === 0, (r.stderr || '').trim().split('\n')[0]);
check('expected-output.txt is non-empty and the demo prints exactly it (network off, hostile env, cwd elsewhere, TZ Tokyo)', expected.length > 100 && out === expected,
  out === expected ? `${expected.split('\n').length} lines` : `first difference at line ${out.split('\n').findIndex((l, i) => l !== expected.split('\n')[i]) + 1}`);
const scenarios = out.split(/\n(?=\d\. )/);
check('three scenarios: inside the band allowed, above the band denied, stale feed denied', scenarios.length === 4
  && /=> allow/.test(scenarios[1]) && /within ±0\.5%/.test(scenarios[1])
  && /=> deny/.test(scenarios[2]) && /FAIL parity\s+RHAAPL trades 3\.005% above AAPL \(band 0\.5%\): paying more than the real share/.test(scenarios[2])
  && /=> deny/.test(scenarios[3]) && /NO_PRICE: feed is stale: updated 240984s ago, max 86400s \(heartbeat 86400s\); fails closed, no price means no trade/.test(scenarios[3]));
check('the refusal names the execute_swap result', /\{ status: "blocked", reason: "equity guardrails" \}/.test(out));
check('the guard applied the defaults, not the hostile shell', /band ±0\.5 %, per-trade cap \$100/.test(out) && /\$12\.95 ≤ per-trade cap \$100/.test(out));
check('fail-closed and read-only wording, never a claim of execution', /fails closed, no price means no trade/.test(out) && /nothing is built, signed or sent/i.test(out)
  && !/\b(tx hash|transaction hash|swap executed|status: "sent"|broadcast)\b/i.test(out));
check('the synthetic what-if is labelled', /SYNTHETIC what-if, not a market quote/.test(out));
check('fixtures are the recorded real contracts (AAPL token and feed from the registry)', /0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9/.test(out) && /0x6B22A786bAa607d76728168703a39Ea9C99f2cD0/.test(out));
const bad = run(['--bogus']);
check('an unknown flag exits 2 with usage', bad.status === 2 && /usage/.test(bad.stderr));
const fx = fs.readdirSync(path.join(dir, 'fixtures')).sort();
check('fixtures: Chainlink feed snapshot, DEX quote, reference quotes', fx.join(',') === 'chainlink-feed.json,dex-quote.json,reference-quotes.json');
const refs = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures', 'reference-quotes.json'), 'utf8'));
check('the synthetic reference is marked in the fixture itself', refs.gap_down.AAPL.synthetic === true && /synthetic/.test(refs.gap_down.AAPL.source) && !refs.recorded.AAPL.synthetic);

console.log(failed ? `\n✕ ${failed} parity-guard demo check(s) failed` : '\n✓ all parity-guard demo checks passed');
process.exit(failed ? 1 : 0);
