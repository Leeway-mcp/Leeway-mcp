// Break Leeway round 1 regression test (22, 08): the equity guardrails fail closed on data they cannot trust.
//   22  the per-ticker position cap is not passed when the holdings cannot be read, or are held but cannot be priced
//   08  a token price older than an hour (parityCheck stale) is not a parity pass
// Offline: the reference price, token prices and RPC are injected mocks.
const eq = await import('../src/equities.js');
const NOW = new Date('2026-12-02T15:00:00Z'); // a Wednesday, US market open
const reference = async () => ({ price: 200, source: 'mock' });
const fresh = async (tokens) => Object.fromEntries(tokens.map((x) => [x.token, { price: 200, age_s: 60, source: 'mock' }]));
const stale = async (tokens) => Object.fromEntries(tokens.map((x) => [x.token, { price: 200, age_s: 30 * 86400, source: 'mock' }]));
const noPrice = async () => ({});
const owner = '0x' + '7'.repeat(40);
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
// 50 AAPLx (18 decimals) held: $10,000 at $200, cap $500
const chainHeld = (units) => async (_c, _m, [call]) => (call.data.startsWith('0x70a08231') ? word(units * 10n ** 18n) : word(18));
const chainDown = async () => { throw new Error('429 Too Many Requests'); };
let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
const g = (o) => eq.equityGuard({ ticker: 'AAPL', token: 'AAPLx', valueUsd: 99, chain: 'ethereum', owner, now: NOW, reference, ...o });
const st = (r, c) => r.checks.find((x) => x.check === c);

// 22: position cap
const ctl = await g({ rpc: chainHeld(50n), prices: fresh });
check('22: control: $10,000 held and priced -> position_cap fail, deny', st(ctl, 'position_cap').status === 'fail' && ctl.decision === 'deny', ctl.decision);
const ok = await g({ rpc: chainHeld(0n), prices: fresh });
check('22: control: nothing held, price read -> position_cap pass, allow', st(ok, 'position_cap').status === 'pass' && ok.decision === 'allow', ok.decision);
const down = await g({ rpc: chainDown, prices: fresh });
check('22: balance read throws -> position_cap warn and needs a human (never allow)', st(down, 'position_cap').status === 'warn' && down.decision === 'needs_approval' && /could not be read/.test(st(down, 'position_cap').detail), st(down, 'position_cap'));
const unpriced = await g({ rpc: chainHeld(50n), prices: noPrice });
check('22: tokens held but no price -> position_cap warn (their value is unknown, not $0)', st(unpriced, 'position_cap').status === 'warn' && unpriced.decision !== 'allow' && unpriced.holdings?.value_usd === null, st(unpriced, 'position_cap'));
const noOwner = await g({ rpc: chainDown, prices: fresh, owner: null });
check('22: control: without an owner wallet no holdings are read (as before)', st(noOwner, 'position_cap').status === 'pass', st(noOwner, 'position_cap'));

// 08: stale price
const p = await eq.parityCheck({ ticker: 'AAPL', reference, prices: stale, now: NOW, onlyToken: 'AAPLx' });
check('08: control: parityCheck flags the 30-day-old price as stale', p.tokens[0].stale === true, p.tokens[0].price_age_s);
const s = await g({ rpc: chainHeld(0n), prices: stale });
check('08: equityGuard gives parity warn for a stale price, so the buy needs a human', st(s, 'parity').status === 'warn' && /stale/.test(st(s, 'parity').detail) && s.decision === 'needs_approval', st(s, 'parity'));
const f = await g({ rpc: chainHeld(0n), prices: fresh });
check('08: control: a fresh price within the band is a parity pass', st(f, 'parity').status === 'pass' && f.decision === 'allow', st(f, 'parity'));

console.log(failed ? `\n${failed} round 1 equity check(s) failed` : '\nall round 1 equity checks passed');
process.exit(failed ? 1 : 0);
