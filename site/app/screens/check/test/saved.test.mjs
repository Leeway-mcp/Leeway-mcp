// Check before you pay: saved addresses in Telegram CloudStorage (inside Telegram) or sessionStorage (browser).
// Pure node, no DOM, no network: a fake CloudStorage with Telegram's documented callback shape and limits.
// Run: node site/app/screens/check/test/saved.test.mjs
import { CLOUD_KEYS, CLOUD_VALUE_MAX, cleanSaved, encodeSaved, decodeSaved, cloudStorageOf, createSavedStore } from '../saved.js';
import { SAVED_MAX } from '../model.js';

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { if (ok) { pass++; console.log(`✓ ${name}`); } else { fail++; console.log(`✕ ${name}${extra ? `  · ${extra}` : ''}`); } };

const addr = (i) => `0x${i.toString(16).padStart(4, '0')}${'aB'.repeat(18)}`;
const T0 = Date.parse('2026-12-24T20:00:00Z');
const list = (n) => Array.from({ length: n }, (_, i) => ({ address: addr(i), at: T0 - i * 60_000 }));

/** Telegram's CloudStorage: key 1-128 of [A-Za-z0-9_-], value <= 4096 characters, callbacks (err, result). */
function fakeCloud({ fail: failing = false, silent = false } = {}) {
  const data = new Map(); const writes = [];
  const keyOk = (k) => typeof k === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(k);
  return {
    data, writes,
    getItems(keys, cb) { if (silent) return; setTimeout(() => { if (failing) return cb('UNKNOWN_ERROR'); if (!keys.every(keyOk)) return cb('KEY_INVALID'); cb(null, Object.fromEntries(keys.map((k) => [k, data.get(k) ?? '']))); }, 1); },
    setItem(k, v, cb) { if (silent) return; setTimeout(() => { if (failing) return cb('UNKNOWN_ERROR'); if (!keyOk(k)) return cb('KEY_INVALID'); if (typeof v !== 'string' || v.length > CLOUD_VALUE_MAX) return cb('VALUE_INVALID'); data.set(k, v); writes.push(k); cb(null, true); }, 1); },
  };
}
const memLocal = () => { let v = null; return { get: () => v, set: (x) => { v = x; }, peek: () => v }; };

// ---- packing -----------------------------------------------------------------------------------------------------
check('keys follow CloudStorage rules (1-128 of A-Z a-z 0-9 _ -)', CLOUD_KEYS.every((k) => /^[A-Za-z0-9_-]{1,128}$/.test(k)));
const full = list(SAVED_MAX);
const chunks = encodeSaved(full, SAVED_MAX);
check(`every packed value fits ${CLOUD_VALUE_MAX} characters`, chunks.every((c) => c.length <= CLOUD_VALUE_MAX), chunks.map((c) => c.length).join(','));
const back = decodeSaved(chunks, SAVED_MAX);
check(`${SAVED_MAX} saved addresses survive a round trip (address case kept, time to the second)`, back.length === SAVED_MAX && back.every((x, i) => x.address === full[i].address && x.at === Math.floor(full[i].at / 1000) * 1000));
check('newest first is kept', back[0].address === full[0].address);
const many = encodeSaved(list(600), 600);
check('more than fits: the oldest are dropped, nothing overflows', many.every((c) => c.length <= CLOUD_VALUE_MAX) && decodeSaved(many, 600).length < 600 && decodeSaved(many, 600)[0].address === addr(0));
check('clean: duplicates (any case), non-addresses and junk are dropped', cleanSaved([{ address: addr(1), at: 1 }, { address: addr(1).toUpperCase().replace('0X', '0x'), at: 2 }, { address: 'nope' }, null, 7, { address: `${addr(2)}00` }]).length === 1);
check('decode: hostile values are skipped, not trusted', decodeSaved(['<img src=x>,zz.1,' + 'g'.repeat(40) + '.1', `${'ab'.repeat(20)}.${'z'.repeat(12)}`, 42]).length === 0);
check('decode accepts the object getItems returns', decodeSaved(Object.fromEntries(CLOUD_KEYS.map((k, i) => [k, chunks[i]])), SAVED_MAX).length === SAVED_MAX);

// ---- where it lives ------------------------------------------------------------------------------------------------
const webApp = (o = {}) => ({ Telegram: { WebApp: { initData: 'query_id=1&user=%7B%7D&auth_date=1&hash=00', platform: 'ios', isVersionAtLeast: (v) => Number(v) <= Number(o.version ?? 9.6), CloudStorage: fakeCloud(), ...o.W } } });
check('inside Telegram 6.9+: CloudStorage', cloudStorageOf(webApp()) !== null);
check('Telegram older than 6.9: no CloudStorage (sessionStorage instead)', cloudStorageOf(webApp({ version: 6.7 })) === null);
check('a browser (no initData, platform unknown): no CloudStorage', cloudStorageOf(webApp({ W: { initData: '', platform: 'unknown' } })) === null && cloudStorageOf({}) === null);
check('a WebApp without CloudStorage: none', cloudStorageOf(webApp({ W: { CloudStorage: undefined } })) === null);

// ---- the store ------------------------------------------------------------------------------------------------------
{
  const cloud = fakeCloud(); const local = memLocal();
  const s = createSavedStore({ cloud, local, max: SAVED_MAX });
  check('cloud store says cloud', s.kind() === 'cloud');
  check('empty cloud loads as []', (await s.load()).length === 0);
  check('save writes to CloudStorage', await s.save(list(3)) && cloud.data.get(CLOUD_KEYS[0]).split(',').length === 3);
  check('nothing goes to sessionStorage while in Telegram', local.peek() === null);
  const before = cloud.writes.length;
  await s.save(list(3));
  check('saving the same list writes no key', cloud.writes.length === before);
  await s.save(list(4));
  check('a change writes only the key that changed', cloud.writes.length === before + 1);
  const s2 = createSavedStore({ cloud, local: memLocal(), max: SAVED_MAX });
  const again = await s2.load();
  check('another launch (or device) reads the same list back', again.length === 4 && again[3].address === addr(3));
}
{
  const local = memLocal();
  const s = createSavedStore({ cloud: null, local, max: SAVED_MAX });
  check('browser store says session', s.kind() === 'session');
  await s.save(list(2));
  check('browser: saved to the tab (sessionStorage via ctx.store)', Array.isArray(local.peek()) && local.peek().length === 2);
  check('browser: loads back', (await s.load()).length === 2);
}
{
  const local = memLocal(); local.set(list(1));
  const s = createSavedStore({ cloud: fakeCloud({ fail: true }), local, max: SAVED_MAX });
  const v = await s.load();
  check('CloudStorage error: falls back to the tab and says so', s.kind() === 'session' && v.length === 1);
}
{
  const s = createSavedStore({ cloud: fakeCloud({ silent: true }), local: memLocal(), max: SAVED_MAX, timeoutMs: 30 });
  const t = Date.now(); const v = await s.load();
  check('CloudStorage never answers: load gives up after the timeout (a check is never blocked)', Date.now() - t < 1000 && v.length === 0 && s.kind() === 'session');
}
{
  const cloud = fakeCloud(); const s = createSavedStore({ cloud, local: memLocal(), max: SAVED_MAX });
  await s.load(); cloud.setItem = (k, v, cb) => setTimeout(() => cb('UNKNOWN_ERROR'), 1);
  check('a failed write reports false (no throw)', (await s.save(list(2))) === false);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
