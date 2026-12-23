// 1.5.3 and 1.6.0 take the same owner state records (review r3, R3-1). One corpus of records, folded by both versions'
// own fold() and checked by both invalidSetting(): every record is taken by both or by neither, flagged as a setting
// Leeway never writes by both or by neither, and both end on the same owner state head. The corpus: every anchored number
// 1.6.0 knows with odd values (types, ranges, JSON edge spellings), the flags, lists, new-recipient mode, counterparty
// budgets and execution settings with values of other types, keys neither version knows, records with and without
// 1.6.0's `knows`, on an anchored state with and without a raised reservation TTL, as `tightened`, `adopted` and
// `unprotected` records, and owner decisions with and without `knows` and its v3 signature.
// Needs an installed 1.5.3 package: LEEWAY_TEST_OLDER_153 (a folder with src/), as test/older-versions.js; skipped without.
// Offline, pure folds, scratch HOME.
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OLDER = process.env.LEEWAY_TEST_OLDER_153 || null;
const NEWER = process.env.LEEWAY_TEST_NEWER_160 || path.resolve('.');
if (!OLDER) { console.log('owner state parity: skipped (set LEEWAY_TEST_OLDER_153 to an installed 1.5.3 package)'); process.exit(0); }
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-parity-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, { HOME: ROOT, USERPROFILE: ROOT, APPDATA: path.join(ROOT, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(ROOT, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off' });
const O3 = await import(pathToFileURL(path.join(OLDER, 'src', 'ownerstate.js')).href);
const O6 = await import(pathToFileURL(path.join(NEWER, 'src', 'ownerstate.js')).href);
const v3 = JSON.parse(fs.readFileSync(path.join(OLDER, 'package.json'), 'utf8')).version, v6 = JSON.parse(fs.readFileSync(path.join(NEWER, 'package.json'), 'utf8')).version;

let failed = 0, passed = 0;
const fails = [];
const check = (name, cond, extra = '') => { if (cond) passed++; else { failed++; fails.push(`✕ ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); } };

const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), privateKey).toString('base64');
const H = O6.stateHash;
const lim = (x = {}) => ({ dailyLimitUsd: 50, perTxLimitUsd: 25, hardCapUsd: 500, microAllowanceUsd: 1, microDailyUsd: 5, microDailyDefault: false, maxTxPerHour: 20, maxMicroPerHour: 10, grantMaxHours: 24, grantMaxUsd: 50, sessionMaxHours: 24, sessionDailyCapUsd: 50, intentMaxHours: 24, intentMaxUsd: 50, intentDailyCapUsd: 50, requireApproval: true, counterpartyLimits: { 'api.example': 10 }, allowlist: [], denylist: ['evil.example'], newRecipient: 'off', ...x });
const st = (owner, x = {}) => ({ v: 1, owner, telegram: null, limits: lim(x), execution: { enabled: false, chains: [] } });
const KEYED = { mode: 'key', key }, STRICT = { mode: 'strict' }, OPTOUT = { mode: 'opt-out' };
let t = 0; const at = () => new Date(Date.UTC(2026, 11, 19, 10, 0, t++)).toISOString();
const anchor = (s) => ({ v: 1, at: at(), kind: 'anchor', state: s, hash: H(s) });
const clone = (x) => JSON.parse(JSON.stringify(x));
const PH = '"__PARITY_VALUE__"';
// a record whose state is `base` with `where` (limits.<k>, execution.<k> or <k>) set to the raw JSON text `raw` (or deleted:
// raw === undefined), so 1e400, -0 and the like reach the folds as JSON.parse reads them
function mutated(base, where, raw) {
  const s = clone(base); const [a, b] = where.includes('.') ? where.split('.') : [null, where];
  const obj = a ? s[a] : s;
  if (raw === undefined) delete obj[b]; else obj[b] = '__PARITY_VALUE__';
  return JSON.parse(JSON.stringify(s).replace(PH, raw ?? ''));
}
const rec = (kind, from, s, knows) => ({ v: 1, at: at(), kind, from, to: H(s), state: s, ...(knows && { knows: ['limits.reservationTtlSeconds'] }) });
const short = (h) => (h ? h.slice(0, 8) : h);
function compare(name, records) {
  const f3 = O3.fold(records), f6 = O6.fold(records);
  const inv3 = f3.ignored.filter((x) => x.invalid).map((x) => records.indexOf(x.r)).join(','), inv6 = f6.ignored.filter((x) => x.invalid).map((x) => records.indexOf(x.r)).join(',');
  const ig3 = f3.ignored.map((x) => records.indexOf(x.r)).join(','), ig6 = f6.ignored.map((x) => records.indexOf(x.r)).join(',');
  check(`${name}: same head, same records taken and set aside`, f3.head === f6.head && f3.acceptedHash === f6.acceptedHash && ig3 === ig6 && inv3 === inv6,
    JSON.stringify({ head: [short(f3.head), short(f6.head)], ignored: [ig3, ig6], invalid: [inv3, inv6], why3: f3.ignored.map((x) => x.why), why6: f6.ignored.map((x) => x.why) }));
  return { f3, f6 };
}

// values as JSON text: types, ranges, spellings
const NUM = ['null', '1e400', '-1e400', '-0', '0', '"1e400"', '"5"', '5e1', '4.9e1', '[5]', '{}', 'true', '-1', '9007199254740991', '9007199254740993', '1e300', '0.000001', '"x"', '30', '59', '60', '90.5', '720', '721', '86400', '86401', '900', '3600'];
const KEYS = Object.keys(O6.LOWER).concat(['reservationTtlSeconds']);
const OTHER = {
  'limits.requireApproval': ['true', 'false', '"false"', '0', 'null'],
  'limits.microDailyDefault': ['true', 'false', '"true"', '1', 'null'],
  'limits.allowlist': ['[]', '["a.example"]', '"a.example"', '[1]', 'null', '{}'],
  'limits.denylist': ['[]', '["evil.example"]', '["evil.example","b.example"]', '"evil.example"', '[null]', 'null'],
  'limits.newRecipient': ['"deny"', '"approve"', '"off"', '"sometimes"', 'null', '0'],
  'limits.counterpartyLimits': ['{}', '{"api.example":10}', '{"api.example":5}', '{"api.example":null}', '{"api.example":"x"}', '{"api.example":-1}', '{"api.example":1e400}', '[]', 'null', '{"api.example":20}'],
  'execution.enabled': ['true', 'false', '"yes"', 'null'],
  'execution.chains': ['[]', '["base-sepolia"]', '"base-sepolia"', '[1]', 'null'],
  'limits.futureKey': ['"x"', '{}', '[1]', '5', 'null'],
  'execution.futureKey': ['"x"', '{}'],
  futureTop: ['"x"', '{"a":1}'],
  limits: ['null', '[]', '"x"'],
  execution: ['null', '[]', '"x"'],
  telegram: ['"tg"', 'null', '5'],
};

let cases = 0;
// 1) invalidSetting over every mutated state (both bases)
for (const base of [st(KEYED), st(KEYED, { reservationTtlSeconds: 3600 })]) {
  for (const k of KEYS) for (const v of NUM) { const s = mutated(base, `limits.${k}`, v); cases++; check(`invalidSetting limits.${k}=${v}`, O3.invalidSetting(s) === O6.invalidSetting(s), `${O3.invalidSetting(s)} / ${O6.invalidSetting(s)}`); }
  for (const [w, vs] of Object.entries(OTHER)) for (const v of vs) { const s = mutated(base, w, v); cases++; check(`invalidSetting ${w}=${v}`, O3.invalidSetting(s) === O6.invalidSetting(s), `${O3.invalidSetting(s)} / ${O6.invalidSetting(s)}`); }
}
// 2) folds: anchor, the record (tightened, with and without `knows`), then an ordinary tightening on top of the base
for (const [bname, base] of [['default TTL', st(KEYED)], ['TTL 3600', st(KEYED, { reservationTtlSeconds: 3600 })]]) {
  const muts = [...KEYS.flatMap((k) => NUM.map((v) => [`limits.${k}`, v])), ...KEYS.map((k) => [`limits.${k}`, undefined]), ...Object.entries(OTHER).flatMap(([w, vs]) => vs.map((v) => [w, v]))];
  for (const [w, v] of muts) for (const knows of [false, true]) {
    const a = anchor(base);
    const s = mutated(base, w, v);
    const r = rec('tightened', a.hash, s, knows);
    const tight = st(KEYED, { ...base.limits, dailyLimitUsd: 40 });
    const on = rec('tightened', r.to, tight); // what the next start of a version that took r writes
    const back = rec('tightened', a.hash, tight); // what the next start of a version that did not take r writes
    cases++;
    compare(`${bname} tightened${knows ? '+knows' : ''} ${w}=${v ?? 'absent'}`, [a, r]);
    compare(`${bname} tightened${knows ? '+knows' : ''} ${w}=${v ?? 'absent'} then a start on top`, [a, r, on]);
    compare(`${bname} tightened${knows ? '+knows' : ''} ${w}=${v ?? 'absent'} then a start beside`, [a, r, back]);
  }
}
// 3) adopted (strict anchor, the first owner key) and unprotected (opt-out anchored), with a few mutations
for (const [w, v] of [['limits.dailyLimitUsd', '"x"'], ['limits.reservationTtlSeconds', '"x"'], ['limits.reservationTtlSeconds', '60'], ['limits.reservationTtlSeconds', '3600'], ['limits.dailyLimitUsd', '40'], ['limits.dailyLimitUsd', '60'], ['limits.futureKey', '"x"']]) {
  for (const knows of [false, true]) {
    const a = anchor(st(STRICT)); const s = mutated(st(KEYED), w, v); cases++;
    compare(`adopted${knows ? '+knows' : ''} ${w}=${v}`, [a, rec('adopted', a.hash, s, knows)]);
    const o = anchor(st(OPTOUT)); const so = mutated(st(OPTOUT), w, v); cases++;
    compare(`unprotected${knows ? '+knows' : ''} ${w}=${v}`, [o, rec('unprotected', o.hash, so, knows)]);
  }
}
// 4) owner decisions on a held record with and without `knows`: v2 only, v2 + v3, v3 over other `knows`, stripped `knows`
{
  const nonce = () => crypto.randomBytes(8).toString('hex');
  for (const heldKnows of [false, true]) {
    const a = anchor(st(KEYED, { reservationTtlSeconds: 3600 }));
    const tgt = st(KEYED, { dailyLimitUsd: 80, reservationTtlSeconds: 600 });
    const base = O6.fold([a]).head;
    const h = { v: 1, at: at(), kind: 'held', change: O6.changeId(a.hash, H(tgt)), nonce: nonce(), base, from: a.hash, to: H(tgt), state: tgt, ...(heldKnows && { knows: ['limits.reservationTtlSeconds'] }), items: ['x'] };
    const p2 = { t: 'leeway-owner-change', v: 2, decision: 'confirm', change: h.change, from: h.from, to: h.to, nonce: h.nonce, base: h.base };
    const p3 = { ...p2, v: 3, knows: ['limits.reservationTtlSeconds'] };
    const pS = { ...p2, shows: ['limits.microDailyUsd'] };
    const dec = (x) => ({ v: 1, at: at(), kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, via: 'owner', by: 'cli', ...x });
    const variants = {
      'v2 only, no knows': dec({ proof: { via: 'owner', sig: sign(p2), sigShows: sign(pS) } }),
      'v2 + v3, knows': dec({ knows: ['limits.reservationTtlSeconds'], proof: { via: 'owner', sig: sign(p2), sig3: sign(p3), sigShows: sign(pS) } }),
      'knows, v2 only (sig3 stripped)': dec({ knows: ['limits.reservationTtlSeconds'], proof: { via: 'owner', sig: sign(p2), sigShows: sign(pS) } }),
      'knows, sig3 over the v2 payload': dec({ knows: ['limits.reservationTtlSeconds'], proof: { via: 'owner', sig: sign(p2), sig3: sign(p2) } }),
      'knows of another field': dec({ knows: ['limits.dailyLimitUsd'], proof: { via: 'owner', sig: sign(p2), sig3: sign({ ...p2, v: 3, knows: ['limits.dailyLimitUsd'] }) } }),
      'v2 only, 1.5.2 (no sigShows)': dec({ proof: { via: 'owner', sig: sign(p2) } }),
      'unsigned': dec({ proof: { via: 'owner', sig: 'AAAA' } }),
    };
    for (const [n, d] of Object.entries(variants)) {
      cases++;
      const { f3, f6 } = compare(`decision (held ${heldKnows ? 'with' : 'without'} knows): ${n}`, [a, h, d]);
      const rej = { ...d, kind: 'rejected', state: undefined };
      compare(`rejection (held ${heldKnows ? 'with' : 'without'} knows): ${n}`, [a, h, JSON.parse(JSON.stringify(rej))]);
      void f3; void f6;
    }
  }
}

fs.rmSync(ROOT, { recursive: true, force: true });
// failures by kind of case, then the first ones in full
const kind = (f) => f.replace(/^✕ /, '').replace(/ (limits|execution)\.[^ ]*=.*| [a-z]+=.*|: .*/i, '').replace(/^(default TTL|TTL 3600) /, '');
const by = {}; for (const f of fails) by[kind(f)] = (by[kind(f)] ?? 0) + 1;
if (fails.length) console.log(`failures by kind: ${JSON.stringify(by)}`);
for (const f of fails.slice(0, 40)) console.log(f);
if (fails.length > 40) console.log(`... ${fails.length - 40} more`);
console.log(`\n${cases} corpus cases, 1.5.3 = ${v3} (${OLDER}), 1.6.0 = ${v6}`);
console.log(failed ? `${failed} of ${passed + failed} owner state parity checks FAILED` : `all ${passed} owner state parity checks passed`);
process.exit(failed ? 1 : 0);
