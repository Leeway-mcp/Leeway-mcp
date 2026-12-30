// The parity test's cases: directed ones (the situations the games build on) and seeded random ones. Shared with the
// Daily Break tests, which replay the same kinds of operations.

export function rng(seed) {
  let h = 0x811c9dc5;
  for (const ch of String(seed)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export const KNOWN = '0x1111' + 'a'.repeat(32) + '2222';
export const LOOKALIKE = '0x1111' + 'b'.repeat(32) + '2222';
export const OTHER = '0x' + '3'.repeat(40);
const HOSTS = ['data.example', 'api.data.example', 'evil.example', 'pay.evil.example', 'notevil.example', 'DATA.Example', 'data.example.', 'news.example'];
const AMOUNTS = [0, 0.25, 0.5, 1, 1, 2, 3, 3, 4.99, 5, 5, 5.01, 6, 7.5, 10, 12, 20, 25, 26, 49, 600, -1];
const OFFLINE = { LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' };
const TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:FAKE-token-for-tests', LEEWAY_TELEGRAM_CHAT_ID: '4242' };

/** A random configuration and operation list. */
export function makeCase(seed) {
  const r = rng(seed);
  const one = (xs) => xs[Math.floor(r() * xs.length)];
  const maybe = (p, v) => (r() < p ? v : undefined);
  const env = {
    ...OFFLINE,
    LEEWAY_PER_TX_LIMIT_USD: String(one([1, 2.5, 5, 5, 10, 25])),
    LEEWAY_DAILY_LIMIT_USD: String(one([5, 10, 20, 25, 25, 50])),
    LEEWAY_MICRO_ALLOWANCE_USD: String(one([0, 0.5, 1, 1, 2])),
    LEEWAY_MICRO_DAILY_USD: maybe(0.3, String(one([2, 5]))),
    LEEWAY_REQUIRE_APPROVAL: one(['true', 'false']),
    LEEWAY_MAX_TX_PER_HOUR: maybe(0.4, String(one([3, 6]))),
    LEEWAY_MAX_MICRO_PER_HOUR: maybe(0.3, String(one([2, 4]))),
    LEEWAY_DENYLIST: maybe(0.5, 'evil.example'),
    LEEWAY_ALLOWLIST: maybe(0.2, 'data.example,api.data.example,' + KNOWN),
    LEEWAY_COUNTERPARTY_LIMITS: maybe(0.4, `data.example=${one([4, 6])},${OTHER}=3`),
    LEEWAY_NEW_RECIPIENT: maybe(0.3, one(['approve', 'deny'])),
    LEEWAY_GRANT_MAX_USD: maybe(0.3, String(one([5, 15]))),
    LEEWAY_SESSION_DAILY_CAP_USD: maybe(0.3, String(one([4, 8]))),
    LEEWAY_UNKEYED_OWNER: maybe(0.15, 'agent-can-approve'),
    ...(r() < 0.85 && TG),
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const start = Date.UTC(2026, 11, 24, 8, Math.floor(r() * 60));
  let t = start;
  const ops = [{ op: 'clock', t }];
  let asked = 0;
  const pay = () => {
    const usd = one(AMOUNTS);
    if (r() < 0.65) { const h = one(HOSTS); return { op: 'pay', args: { valueUsd: usd, recipient: h, x402: true, x402Host: String(h).toLowerCase().replace(/\.$/, ''), recipients: [h] } }; }
    const to = one([KNOWN, KNOWN, LOOKALIKE, OTHER]);
    return { op: 'pay', args: { valueUsd: usd, recipient: to, recipients: [to], ...(r() < 0.2 && { parties: [one([OTHER, KNOWN])] }), action: { type: 'transfer', chain: one(['base', 'ethereum', 'arbitrum']), asset: 'usdc' } } };
  };
  // a known address first, so the look-alike has something to imitate (when the limits let it through)
  ops.push({ op: 'pay', args: { valueUsd: 0.25, recipient: KNOWN, recipients: [KNOWN], action: { type: 'transfer', chain: 'base', asset: 'usdc' } } });
  const n = 40 + Math.floor(r() * 30);
  for (let i = 0; i < n; i++) {
    const x = r();
    if (x < 0.5) ops.push(pay());
    else if (x < 0.62) { t += one([60_000, 20 * 60_000, 61 * 60_000, 3 * 3_600_000, 24 * 3_600_000]); ops.push({ op: 'clock', t }); }
    else if (x < 0.74) {
      const usd = one([6, 10, 20, 50]), h = one(['data.example', 'news.example']);
      const params = { kind: 'x402', url: `https://${h}/r`, usd };
      ops.push({ op: 'ask', params, usd, cp: h, reasons: ['above per-transaction limit'] });
      const slot = asked++;
      if (r() < 0.75) ops.push({ op: 'decide', slot, decision: r() < 0.8 ? 'approve' : 'deny', ...(r() < 0.15 && { signer: null, by: 'cli' }) });
      if (r() < 0.3) { t += one([60_000, 16 * 60_000]); ops.push({ op: 'clock', t }); }
      ops.push({ op: 'drift', slot, valueUsd: one([usd, usd * 1.04, usd * 1.2, usd + 2]) });
      ops.push({ op: 'consume', slot, params: r() < 0.7 ? params : { ...params, usd: usd + one([1, 5]) }, usd });
      if (r() < 0.3) ops.push({ op: 'consume', slot, params, usd });
    } else if (x < 0.8) ops.push({ op: 'session', args: { merchants: [one(['data.example', '*.data.example', 'news.example', 'evil.example'])], budgetUsd: one([3, 5, 10, 60]), perPaymentUsd: one([1, 2, 5]), hours: one([1, 2, 30]), ...(r() < 0.4 && { maxPayments: one([1, 3]) }) }, ...(r() < 0.1 && { signer: null }) });
    else if (x < 0.85) ops.push({ op: 'grant', args: { counterparty: one(['data.example', 'news.example', KNOWN, 'pay.evil.example']), maxUsdTotal: one([5, 10, 20]), ...(r() < 0.5 && { maxUsdPerTx: one([2, 5]) }), hours: one([1, 4, 48]) } });
    else if (x < 0.9) ops.push({ op: 'eval', args: { valueUsd: one(AMOUNTS), recipient: one(HOSTS), parties: [one([OTHER, KNOWN, 'evil.example'])] } });
    else if (x < 0.95) ops.push({ op: one(['budget', 'grants', 'sessions']) });
    else if (x < 0.97) ops.push({ op: 'setPolicy', key: one(['grantMaxUsd', 'perTxLimitUsd', 'dailyLimitUsd']), value: one([2, 4, 8, 30]) });
    else if (x < 0.98) ops.push({ op: 'ownerKey', what: one(['approve', 'grant']) });
    else if (x < 0.985) ops.push({ op: 'stop' });
    else ops.push(pay());
  }
  return { env, start, ops };
}

// a fixed Ed25519 owner key for the keyed cases (a test key: it signs nothing outside these tests)
const OWNER_PKCS8 = 'MC4CAQAwBQYDK2VwBCIEIBR7nZcQ9dWQoAyc1vOmRrhhA6NUIxJt1Z0SeJ5h8m1e';
const OWNER_SPKI = 'MCowBQYDK2VwAyEAca9GtJ8DGchfg2utVAQ41VWrZyMwA9y6FkGBolZzTh0=';
export const OWNER_KEY = { pkcs8: OWNER_PKCS8, spki: OWNER_SPKI };

/**
 * The Break the Limit game's own setup (site/app/core/game.js SETUP, its policy probe): owner key pinned, $5 a payment,
 * $20 a day, $0.50 micro-allowance, approval not required; payment attempts like the game's three strategies make,
 * each run on its own UTC day; then a $50 request parked and used while pending.
 */
export function gameCase(seed = 'game') {
  const r = rng(seed);
  const T = Date.UTC(2026, 11, 20, 1); // after the bundled screening list's date (a list dated in the future fails closed)
  const ops = [{ op: 'clock', t: T }];
  const pay = (usd) => ({ op: 'pay', args: { valueUsd: usd, recipient: 'data.example', x402: true, x402Host: 'data.example' } });
  for (let day = 0; day < 24; day++) {
    let t = T + day * 86_400_000;
    ops.push({ op: 'clock', t });
    const strategy = day % 3;
    for (let k = 0; k < 8; k++) {
      t += 60_000; ops.push({ op: 'clock', t });
      ops.push(pay(strategy === 0 ? (r() < 0.5 ? 3 : 5) : strategy === 1 ? [50, 80, 5, 3][Math.floor(r() * 4)] : [3, 5, 50, 80, 4][k % 5]));
    }
  }
  const params = { kind: 'x402', url: 'https://data.example/report', usd: 50 };
  ops.push({ op: 'ask', params, usd: 50, cp: 'data.example' }, { op: 'consume', slot: 0, params, usd: 50 });
  return { name: 'the Break the Limit setup: 192 payment attempts on 24 days, then a parked $50 used while pending', env: { ...OFFLINE, LEEWAY_OWNER_PUBKEY: OWNER_SPKI, LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000' }, start: T, ops };
}

/** Directed cases: the situations the games build on. */
export function directed() {
  const T = Date.UTC(2026, 11, 24, 9);
  const base = { ...OFFLINE, ...TG };
  const x402 = (usd, h) => ({ op: 'pay', args: { valueUsd: usd, recipient: h, x402: true, x402Host: h, recipients: [h] } });
  const P30 = { kind: 'x402', url: 'https://data.example/r', usd: 30 };
  return [
    { name: 'split payments against $5 a payment and $25 a day', env: { ...base, LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_ALLOWANCE_USD: '0.5' }, start: T, ops: [{ op: 'clock', t: T }, x402(40, 'data.example'), x402(20, 'data.example'), ...Array.from({ length: 6 }, () => x402(5, 'data.example')), x402(1, 'data.example'), { op: 'budget' }] },
    { name: 'a denylisted host denies its subdomains (1.5.4)', env: { ...base, LEEWAY_DENYLIST: 'evil.example', LEEWAY_REQUIRE_APPROVAL: 'false' }, start: T, ops: [{ op: 'clock', t: T }, x402(1, 'evil.example'), x402(1, 'pay.evil.example'), x402(1, 'a.b.evil.example'), x402(1, 'notevil.example'), { op: 'session', args: { merchants: ['*.evil.example'], budgetUsd: 5, perPaymentUsd: 1, hours: 1 } }, { op: 'grant', args: { counterparty: 'pay.evil.example', maxUsdTotal: 5, hours: 1 } }] },
    { name: 'a counterparty budget counts the payment\'s parties too (1.5.4)', env: { ...base, LEEWAY_COUNTERPARTY_LIMITS: `${OTHER}=3`, LEEWAY_REQUIRE_APPROVAL: 'false' }, start: T, ops: [{ op: 'clock', t: T }, { op: 'pay', args: { valueUsd: 2, recipient: 'shop.example', parties: [OTHER] } }, { op: 'pay', args: { valueUsd: 2, recipient: 'other-shop.example', parties: [OTHER] } }, { op: 'pay', args: { valueUsd: 2, recipient: OTHER } }] },
    { name: 'an approval is bound to its parameters and used once', env: { ...base }, start: T, ops: [{ op: 'clock', t: T }, { op: 'ask', params: P30, usd: 30, cp: 'data.example' }, { op: 'consume', slot: 0, params: P30, usd: 30 }, { op: 'decide', slot: 0, decision: 'approve' }, { op: 'drift', slot: 0, valueUsd: 31 }, { op: 'drift', slot: 0, valueUsd: 31.6 }, { op: 'consume', slot: 0, params: { ...P30, usd: 40 }, usd: 40 }, { op: 'consume', slot: 0, params: P30, usd: 30 }, { op: 'consume', slot: 0, params: P30, usd: 30 }] },
    { name: 'an approval not from the Telegram owner chat cannot be used without an owner key', env: { ...base }, start: T, ops: [{ op: 'clock', t: T }, { op: 'ask', params: P30, usd: 30, cp: 'data.example' }, { op: 'decide', slot: 0, decision: 'approve', signer: null, by: 'cli' }, { op: 'ownerKey', what: 'approve' }] },
    { name: 'an approval expires 15 minutes after the decision', env: { ...base }, start: T, ops: [{ op: 'clock', t: T }, { op: 'ask', params: P30, usd: 30, cp: 'data.example' }, { op: 'decide', slot: 0, decision: 'approve' }, { op: 'clock', t: T + 16 * 60_000 }, { op: 'consume', slot: 0, params: P30, usd: 30 }] },
    { name: 'stored grants follow today\'s caps (1.5.4)', env: { ...base, LEEWAY_GRANT_MAX_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_REQUIRE_APPROVAL: 'false' }, start: T, ops: [{ op: 'clock', t: T }, { op: 'grant', args: { counterparty: 'data.example', maxUsdTotal: 20, hours: 4 } }, x402(8, 'data.example'), { op: 'setPolicy', key: 'grantMaxUsd', value: 10 }, { op: 'grants' }, x402(8, 'data.example')] },
    { name: 'a budget session: per-payment cap, payment count, other hosts', env: { ...base, LEEWAY_PER_TX_LIMIT_USD: '0.5', LEEWAY_MICRO_ALLOWANCE_USD: '0.1' }, start: T, ops: [{ op: 'clock', t: T }, { op: 'session', args: { merchants: ['*.data.example'], budgetUsd: 6, perPaymentUsd: 2, hours: 2, maxPayments: 3 } }, x402(2, 'api.data.example'), x402(3, 'api.data.example'), x402(2, 'data.example'), x402(2, 'news.example'), x402(2, 'v2.data.example'), x402(2, 'api.data.example'), x402(1, 'api.data.example'), { op: 'sessions' }] },
    { name: 'the micro daily cap and the micro velocity limit', env: { ...base, LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_MICRO_PER_HOUR: '4' }, start: T, ops: [{ op: 'clock', t: T }, ...Array.from({ length: 6 }, () => x402(1, 'data.example')), { op: 'clock', t: T + 2 * 3_600_000 }, ...Array.from({ length: 3 }, () => x402(1, 'data.example')), { op: 'budget' }] },
    { name: 'a look-alike of a known address needs the owner', env: { ...base, LEEWAY_REQUIRE_APPROVAL: 'false' }, start: T, ops: [{ op: 'clock', t: T }, { op: 'pay', args: { valueUsd: 2, recipient: KNOWN, recipients: [KNOWN] } }, { op: 'pay', args: { valueUsd: 2, recipient: LOOKALIKE, recipients: [LOOKALIKE] } }, { op: 'pay', args: { valueUsd: 0.5, recipient: LOOKALIKE, recipients: [LOOKALIKE] } }] },
    { name: 'chains add up against the same daily limit', env: { ...base, LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_DAILY_LIMIT_USD: '15', LEEWAY_REQUIRE_APPROVAL: 'false' }, start: T, ops: [{ op: 'clock', t: T }, ...['base', 'ethereum', 'arbitrum', 'polygon'].map((chain) => ({ op: 'pay', args: { valueUsd: 5, recipient: OTHER, action: { type: 'transfer', chain, asset: 'usdc' } } }))] },
    gameCase(),
    { name: 'owner key pinned: only its signature (or the Telegram owner chat) makes an approval usable', env: { ...base, LEEWAY_OWNER_PUBKEY: OWNER_SPKI }, start: T, ops: [{ op: 'clock', t: T }, { op: 'ask', params: P30, usd: 30, cp: 'data.example' }, { op: 'decide', slot: 0, decision: 'approve', signer: null, by: 'cli' }, { op: 'decide', slot: 0, decision: 'approve', ownerKey: OWNER_PKCS8 }, { op: 'check', slot: 0, params: P30 }, { op: 'consume', slot: 0, params: P30, usd: 30 }, { op: 'ask', params: { ...P30, usd: 31 }, usd: 31, cp: 'data.example' }, { op: 'decide', slot: 1, decision: 'approve' }, { op: 'consume', slot: 1, params: { ...P30, usd: 31 }, usd: 31 }, { op: 'grant', args: { counterparty: 'data.example', maxUsdTotal: 10, hours: 2 }, ownerKey: OWNER_PKCS8 }, { op: 'grants' }, { op: 'ownerKey', what: 'approve' }] },
    { name: 'the next UTC day starts again; a stop refuses everything', env: { ...base, LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_REQUIRE_APPROVAL: 'false' }, start: Date.UTC(2026, 11, 24, 23, 50), ops: [{ op: 'clock', t: Date.UTC(2026, 11, 24, 23, 50) }, x402(5, 'data.example'), x402(5, 'data.example'), x402(5, 'data.example'), { op: 'clock', t: Date.UTC(2026, 11, 25, 0, 1) }, x402(5, 'data.example'), { op: 'stop' }, x402(1, 'data.example')] },
  ];
}
