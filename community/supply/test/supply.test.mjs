// Supply snapshot test: RPC mocked (no network). Checks the math (total = totalSupply − burned,
// circulating = total − excluded), that every read is pinned to one block, the exact output format
// (whole tokens, all 18 decimals, no newline), and that bad excluded entries are refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSupply, writeSupply, validateExcluded, formatUnits, ZERO } from '../snapshot.mjs';
import { TOKEN, DEAD } from '../../burns/snapshot.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = async (name, fn, re) => { try { await fn(); check(name, false, 'did not throw'); } catch (e) { check(name, re.test(e.message), e.message); } };
const E18 = 10n ** 18n;
const pad = (v) => '0x' + v.toString(16).padStart(64, '0');
const T1 = '0x00000000000000000000000000000000000000a1';
const T2 = '0x00000000000000000000000000000000000000b2';
const HEAD = 129500000;

function makeRpc({ supply = 1_000_000_000n * E18, balances = {}, decimals = 18n } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ method, params });
    const ok = (result) => ({ status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
    if (method === 'eth_blockNumber') return ok('0x' + HEAD.toString(16));
    if (method === 'eth_getBlockByNumber') return ok({ timestamp: '0x' + (1_780_000_000).toString(16) });
    if (method === 'eth_call') {
      const { to, data } = params[0];
      if (to !== TOKEN) return ok('0x');
      if (data === '0x18160ddd') return ok(pad(supply));
      if (data === '0x313ce567') return ok(pad(decimals));
      if (data.startsWith('0x70a08231')) return ok(pad(balances[data.slice(-40)] ?? 0n));
    }
    return { status: 200, json: async () => ({ error: { message: 'unexpected ' + method } }) };
  };
  return { fetchImpl, calls };
}

/* ---------- formatting ---------- */
check('formatUnits keeps all 18 decimals', formatUnits(1_000_000_000n * E18) === '1000000000.000000000000000000');
check('formatUnits pads small values', formatUnits(5n) === '0.000000000000000005');
check('formatUnits handles zero', formatUnits(0n) === '0.000000000000000000');
check('formatUnits exact for odd values', formatUnits(961146565393625779620309996n) === '961146565.393625779620309996');

/* ---------- happy path: no excluded addresses ---------- */
const burnedDead = 38853434606374220379690004n;
{
  const { fetchImpl, calls } = makeRpc({ balances: { [DEAD.slice(2).toLowerCase()]: burnedDead, [ZERO.slice(2)]: 0n } });
  const d = await readSupply({ fetchImpl, now: () => new Date('2026-12-04T00:00:00Z') });
  const totalRaw = 1_000_000_000n * E18 - burnedDead;
  check('total = totalSupply − dEaD balance', d.breakdown.total.raw === totalRaw.toString(), d.breakdown.total.raw);
  check('total formatted', d.totalSupply === '961146565.393625779620309996', d.totalSupply);
  check('circulating = total when nothing excluded', d.circulatingSupply === d.totalSupply);
  check('onchain total kept in breakdown', d.breakdown.onchainTotalSupply.tokens === '1000000000.000000000000000000');
  check('burn addresses listed', d.breakdown.burned.addresses.map((a) => a.address).join() === [DEAD, ZERO].join());
  check('block and times recorded', d.block === HEAD && d.blockTime === new Date(1_780_000_000_000).toISOString() && d.generatedAt === '2026-12-04T00:00:00.000Z');
  check('method documented', Array.isArray(d.method) && d.method.some((m) => m.startsWith('circulating = total - excluded')));
  const ethCalls = calls.filter((c) => c.method === 'eth_call');
  check('every eth_call pinned to the same block', ethCalls.length > 0 && ethCalls.every((c) => c.params[1] === '0x' + HEAD.toString(16)));
}

/* ---------- excluded addresses ---------- */
{
  const ex = validateExcluded({ addresses: [
    { address: T1, label: 'Team vesting', reason: 'locked until 2027', source: 'https://example.org/lock' },
    { address: T2.toUpperCase().replace('0X', '0x'), label: 'Treasury', reason: 'multisig, not for sale', source: 'https://example.org/treasury' },
  ] });
  const { fetchImpl } = makeRpc({ balances: { [DEAD.slice(2).toLowerCase()]: 100n * E18, [ZERO.slice(2)]: 1n * E18, [T1.slice(2)]: 50_000_000n * E18, [T2.slice(2)]: 12_345n * E18 + 6n } });
  const d = await readSupply({ excluded: ex, fetchImpl });
  check('burned = dEaD + zero', d.breakdown.burned.raw === (101n * E18).toString());
  check('total = supply − burned', d.totalSupply === '999999899.000000000000000000', d.totalSupply);
  check('excluded sum', d.breakdown.excluded.raw === (50_012_345n * E18 + 6n).toString());
  check('circulating = total − excluded', d.circulatingSupply === '949987553.999999999999999994', d.circulatingSupply);
  check('excluded rows carry label/reason/source', d.breakdown.excluded.addresses[1].label === 'Treasury' && d.breakdown.excluded.addresses[1].address === T2);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-'));
  writeSupply(d, dir);
  const rd = (p) => fs.readFileSync(path.join(dir, p), 'utf8');
  check('total.txt is the bare number, no newline', rd('api/supply/total.txt') === '999999899.000000000000000000');
  check('circulating.txt is the bare number', rd('api/supply/circulating.txt') === '949987553.999999999999999994');
  check('circulating.json parses as a JSON number', typeof JSON.parse(rd('api/supply/circulating.json')) === 'number');
  check('total.json parses as a JSON number', Math.round(JSON.parse(rd('api/supply/total.json'))) === 999999899);
  const full = JSON.parse(rd('api/supply.json'));
  check('supply.json matches the txt files', full.totalSupply === rd('api/supply/total.txt') && full.circulatingSupply === rd('api/supply/circulating.txt'));
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------- refusals ---------- */
const good = { address: T1, label: 'x', reason: 'y', source: 'https://z' };
check('empty list is valid', validateExcluded({ addresses: [] }).length === 0);
check('committed excluded.json is valid', Array.isArray(validateExcluded(JSON.parse(fs.readFileSync(new URL('../excluded.json', import.meta.url), 'utf8')))));
await throws('missing source refused', () => validateExcluded({ addresses: [{ ...good, source: '' }] }), /source/);
await throws('missing reason refused', () => validateExcluded({ addresses: [{ address: T1, label: 'x', source: 's' }] }), /reason/);
await throws('bad address refused', () => validateExcluded({ addresses: [{ ...good, address: '0x123' }] }), /address/);
await throws('duplicate refused', () => validateExcluded({ addresses: [good, { ...good, address: T1.toUpperCase().replace('0X', '0x') }] }), /duplicate/);
await throws('dEaD refused (already in burned)', () => validateExcluded({ addresses: [{ ...good, address: DEAD }] }), /burn/);
await throws('token contract refused', () => validateExcluded({ addresses: [{ ...good, address: TOKEN }] }), /token contract/);
await throws('wrong decimals refused', () => readSupply({ fetchImpl: makeRpc({ decimals: 9n }).fetchImpl }), /decimals/);
await throws('excluded above total refused', () => readSupply({ excluded: [good], fetchImpl: makeRpc({ supply: 10n, balances: { [T1.slice(2)]: 11n } }).fetchImpl }), /exceed/);
await throws('RPC error surfaces', () => readSupply({ fetchImpl: async () => ({ status: 200, json: async () => ({ error: { message: 'down' } }) }) }), /down/);

console.log(failed ? `\n${failed} check(s) failed` : '\nall supply checks passed');
process.exit(failed ? 1 : 0);
