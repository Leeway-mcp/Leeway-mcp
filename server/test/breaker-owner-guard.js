// The circuit breaker is owner-protected (1.11, docs/BREAKER.md "Owner-protected", GAP 6 of the trading pack): its
// settings live in config.env or the MCP client config, which an agent with a shell can edit. Since 1.11 the owner
// state holds them (`limits.breaker`), like the spending limits:
//   1. folds: turning it off, raising a count or amount, shortening a window or dropping a signal is looser (held);
//      tightening is free; a record Leeway never writes is set aside; records of older versions (no breaker field)
//      keep the anchored breaker; a confirmation loosens it only with the breaker signature, and with an owner key
//      anchored only by the owner key (never the Telegram owner chat);
//   2. an older reader (the 1.10 candidate, LEEWAY_TEST_OLDER_110: an extracted server/ folder) folds this version's
//      records to the same head and takes them, so it keeps its own limits (fail closed, never refused or re-anchored);
//      without it only the signature format 1.10 checks is verified here;
//   3. end to end on a default state folder with an owner key, config.env and the Telegram owner chat (a mock, made-up
//      token): the agent deletes the breaker from config.env and the breaker stays on and trips; a raised count or a
//      shortened window is held; tightening is recorded at once; a Telegram Confirm cannot loosen it, the owner key
//      does; doctor and the Owner Console settings list say whether it is owner-protected;
//   4. the one-tap stop card in the Telegram owner chat: only a press from the owner chat stops (a stranger's is
//      ignored), a press while stopped writes nothing, the polling loop answers it and keeps the button, and resuming
//      still needs the owner key (an unsigned, a Telegram or a wrong-passphrase resume is refused);
//   5. the red team 1.11 round 1 regressions: an owner-state reset keeps the breaker on through the probation bound
//      (RT-1), spends and refusals another process wrote trip it (RT-2), Telegram-only protection is a `!` row (RT-3),
//      `ledger anchor --send` runs with the owner state in force (RT-4), the stop card works wherever /stop does and
//      records who pressed it (RT-5, RT-6), a later version's breaker field is ignored but never loosens it (RT-7), an
//      invalid anchored value fails closed to Leeway's defaults (RT-8), and a trip sends the stop card once;
//   6. round 2: evidence written under a stop is checked once the stop ends (N1), a ledger watch trips on another
//      process's burst well before the 15 s tick (N2), and post-trip messages are told at most 3 trips in 10 minutes,
//      the next one saying how many were not (N3).
// Offline; every case has its own scratch HOME.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-breaker-guard-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
const OLDER = process.env.LEEWAY_TEST_OLDER_110 || null;
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

const TOKEN = '123456:TEST-made-up-breaker-guard-token';
const PASS = 'breaker guard passphrase 4242';
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));

/* ---------- 1. folds (this process: scratch HOME, every LEEWAY_* cleared) ---------- */
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
const P0 = path.join(ROOT, 'p0');
fs.mkdirSync(P0, { recursive: true });
Object.assign(process.env, { HOME: P0, USERPROFILE: P0, APPDATA: path.join(P0, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(P0, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: TOKEN, LEEWAY_TELEGRAM_CHAT_ID: '4242' });
const O = await import(pathToFileURL(path.join(SRC, 'ownerstate.js')).href);
const B = await import(pathToFileURL(path.join(SRC, 'breaker.js')).href);
const O10 = OLDER ? await import(pathToFileURL(path.join(OLDER, 'src', 'ownerstate.js')).href) : null;

const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), privateKey).toString('base64');
const tgKey = crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(TOKEN).digest();
const attest = (p) => crypto.createHmac('sha256', tgKey).update(canonical(p)).digest('base64');
const H = O.stateHash;
const BRK = (x = {}) => ({ on: true, outflowPct: 50, outflowUsd: null, outflowMin: 15, denials: 5, denialsMin: 10, newPayees: 3, newPayeesMin: 60, failedPayments: 3, failedPaymentsMin: 30, signals: ['outflow', 'denials', 'new_payees', 'failed_payments'], ...x });
const lim = (x = {}) => ({ dailyLimitUsd: 50, perTxLimitUsd: 25, hardCapUsd: 500, microAllowanceUsd: 1, microDailyUsd: 50, microDailyDefault: false, maxTxPerHour: 20, maxMicroPerHour: 10, grantMaxHours: 24, grantMaxUsd: 50, sessionMaxHours: 24, sessionDailyCapUsd: 50, intentMaxHours: 24, intentMaxUsd: 50, intentDailyCapUsd: 50, requireApproval: true, counterpartyLimits: {}, allowlist: [], denylist: [], newRecipient: 'off', ...x });
const st = (owner, x = {}, tg = null) => { const l = lim(x); for (const k of Object.keys(l)) if (l[k] === undefined) delete l[k]; return { v: 1, owner, telegram: tg, limits: l, execution: { enabled: false, chains: [] } }; };
const KEYED = { mode: 'key', key }, STRICT = { mode: 'strict', key: null };
const TGID = O.telegramIdentity();
let t = 0; const at = () => new Date(Date.UTC(2026, 11, 25, 10, 0, t++)).toISOString();
const anchor = (s) => ({ v: 1, at: at(), kind: 'anchor', state: s, hash: H(s) });
const rec = (kind, from, s, knows = O.KNOWS) => ({ v: 1, at: at(), kind, from, to: H(s), state: s, ...(knows && { knows }) });
const brkOf = (f) => f.accepted?.limits?.breaker ?? null;

{
  const on = st(KEYED, { breaker: BRK() });
  const off = st(KEYED);
  const L = (b) => O.looser(on, st(KEYED, { breaker: b }));
  check('looser: off after on, a count raised, a window shortened, a signal dropped, the USD cap removed', O.looser(on, off).some((i) => /^LEEWAY_BREAKER on -> off/.test(i))
    && L(BRK({ denials: 6 })).includes('LEEWAY_BREAKER_DENIALS 5 -> 6') && L(BRK({ outflowPct: 60 })).includes('LEEWAY_BREAKER_OUTFLOW_PCT 50 -> 60')
    && L(BRK({ denialsMin: 9 })).includes('LEEWAY_BREAKER_DENIALS_MIN 10 -> 9') && L(BRK({ signals: ['outflow'] })).some((i) => /^LEEWAY_BREAKER_SIGNALS lost denials, new_payees, failed_payments$/.test(i))
    && O.looser(st(KEYED, { breaker: BRK({ outflowUsd: 5 }) }), on).includes('LEEWAY_BREAKER_OUTFLOW_USD 5 -> none'));
  check('tightening is not looser: on after off, a count lowered, a window longer, the USD cap set', !O.looser(off, on).length && !L(BRK({ denials: 3, denialsMin: 20, outflowUsd: 5, newPayees: 1, failedPaymentsMin: 60 })).length);
  const mix = O.stricterOf(st(KEYED, { breaker: BRK({ denials: 3, outflowMin: 10 }) }), st(KEYED, { breaker: BRK({ denials: 8, outflowMin: 30, outflowUsd: 4, signals: ['denials'] }) })).limits.breaker;
  check('stricterOf: the stricter breaker in every part (in force while a change is held)', mix?.denials === 3 && mix.outflowMin === 30 && mix.outflowUsd === 4 && mix.signals.length === 4 && O.stricterOf(on, off).limits.breaker?.denials === 5 && O.stricterOf(off, off).limits.breaker === undefined, JSON.stringify(mix));

  // a "tightened" record that turns the breaker off (what an agent appends by hand) is not taken
  const a = anchor(on);
  const fOff = O.fold([a, rec('tightened', a.hash, off)]);
  check('fold: a "tightened" record that turns the breaker off is ignored (the breaker stays on)', brkOf(fOff)?.on === true && fOff.ignored.length === 1, JSON.stringify(fOff.ignored.map((x) => x.why)));
  const fUp = O.fold([a, rec('tightened', a.hash, st(KEYED, { breaker: BRK({ denials: 9 }) }))]);
  check('fold: a "tightened" record that raises a count is ignored', brkOf(fUp)?.denials === 5 && fUp.ignored.length === 1);
  const fDown = O.fold([a, rec('tightened', a.hash, st(KEYED, { breaker: BRK({ denials: 2, denialsMin: 30 }) }))]);
  check('fold: a record that tightens it is taken (no owner needed)', brkOf(fDown)?.denials === 2 && brkOf(fDown).denialsMin === 30 && !fDown.ignored.length);
  const fOn = O.fold([anchor(off), rec('tightened', H(off), on)]);
  check('fold: turning it on is taken (no owner needed)', brkOf(fOn)?.on === true && !fOn.ignored.length);
  const badRecs = [BRK({ denials: 1 }), BRK({ denials: 2.5 }), BRK({ outflowPct: 0 }), BRK({ signals: [] }), BRK({ signals: ['outflow', 'Bad Name'] }), BRK({ signals: ['outflow', 'outflow'] }), BRK({ on: false }), BRK({ 'bad key': 1 }), BRK({ denials: '5' }), 'on', null];
  const fBad = badRecs.map((b) => O.fold([a, rec('tightened', a.hash, st(KEYED, { breaker: b }))]));
  // red team 1.11 owner state round 2, G-1: such a record after the anchor is taken (as 1.10 takes it: the same head) and
  // the field is read as the breaker in force; an anchor with one is still set aside
  check('fold: a later record with a breaker value Leeway never writes (out of range, a malformed or repeated signal, a malformed field name, a string count, not an object) is taken with its own hash, the breaker in force kept (G-1)', fBad.every((f, i) => !f.ignored.length && brkOf(f)?.denials === 5 && f.acceptedHash === O.stateHash(st(KEYED, { breaker: badRecs[i] })) && /a circuit breaker value Leeway never writes is not read; kept: limits\.breaker/.test(f.history.at(-1).how)), fBad.map((f) => `${f.ignored[0]?.why ?? ''} ${f.history.at(-1)?.how}`).join(' | '));
  const fBadOff = O.fold([anchor(off), rec('tightened', H(off), st(KEYED, { breaker: null }))]);
  check('fold: ... where the breaker was off, it stays off (an invalid value never turns it on or off)', !fBadOff.ignored.length && brkOf(fBadOff) == null, fBadOff.ignored.map((x) => x.why));
  const aBad = O.fold([anchor(st(KEYED, { breaker: BRK({ denials: 1 }) }))]);
  check('fold: an anchor with a breaker value Leeway never writes is still set aside as invalid', !aBad.accepted && aBad.ignored[0]?.invalid === true, aBad.ignored.map((x) => x.why));

  // forward compatibility (red team 1.11 RT-7): a later version's field or signal is ignored here, never a reason to set
  // the record aside, and never makes the breaker looser
  const FUT_SIGNALS = ['outflow', 'denials', 'new_payees', 'failed_payments', 'future_signal'];
  const fut = BRK({ denials: 4, futureThreshold: 7, signals: FUT_SIGNALS });
  const fFut = O.fold([a, rec('tightened', a.hash, st(KEYED, { breaker: fut }))]);
  const known = B.breakerKnown(brkOf(fFut));
  check('RT-7: a breaker record with a field and a signal this version does not know is taken (not set aside); what it knows holds', !fFut.ignored.length && brkOf(fFut)?.denials === 4 && known?.denials === 4 && known.signals.length === 4 && !('futureThreshold' in known), JSON.stringify(fFut.ignored.map((x) => x.why)));
  const fFutLoose = O.fold([a, rec('tightened', a.hash, st(KEYED, { breaker: BRK({ denials: 9, futureThreshold: 1 }) }))]);
  check('RT-7: an unknown field never makes it looser: a "tightened" record that raises a known count is still ignored', fFutLoose.ignored.length === 1 && !fFutLoose.ignored[0].invalid && brkOf(fFutLoose)?.denials === 5);
  check('RT-7: a breaker whose signals are all unknown here watches every signal this version knows (fails closed)', B.breakerKnown(BRK({ signals: ['future_signal'] }))?.signals.length === 4);
  const carried = B.breakerCarry(fut, BRK({ denials: 4 }));
  check('RT-7: a start here carries the unknown field and signal into what it writes (never drops them); not into a looser breaker', carried.futureThreshold === 7 && carried.signals.includes('future_signal') && B.breakerCarry(fut, BRK({ denials: 9 })).futureThreshold === undefined && B.breakerCarry(BRK(), BRK({ denials: 3 })).futureThreshold === undefined);
  check('RT-7: looser and stricter compare only what this version knows', !B.breakerLooser(fut, BRK({ denials: 4 })).length && B.breakerStricter(fut, BRK({ denials: 6 }))?.denials === 4 && !('futureThreshold' in B.breakerStricter(fut, null)));

  // records an older version writes: no breaker field (1.10 knows only the TTL; 1.5.x writes no `knows`)
  const old110 = st(KEYED, { dailyLimitUsd: 40 });
  const f110 = O.fold([a, rec('tightened', a.hash, old110, ['limits.reservationTtlSeconds'])]);
  const f15 = O.fold([a, rec('tightened', a.hash, old110, null)]);
  check('fold: a record of 1.10 or 1.5.x (no breaker field) is taken and keeps the anchored breaker (an older start never turns it off)', brkOf(f110)?.denials === 5 && f110.accepted.limits.dailyLimitUsd === 40 && brkOf(f15)?.denials === 5 && !f110.ignored.length && !f15.ignored.length);
  check('a record of this version names limits.breaker in `knows` (a missing breaker is off, not inherited)', O.KNOWS.includes('limits.breaker') && JSON.stringify(O.KNOWS_V3) === '["limits.reservationTtlSeconds"]');

  // confirmations of a held "off"
  const held = (from, s, nonce, knows = O.KNOWS, baseHead) => ({ v: 1, at: at(), kind: 'held', change: O.changeId(from, H(s)), nonce, base: baseHead, from, to: H(s), state: s, ...(knows && { knows }), items: [] });
  const head0 = O.fold([a]).head;
  const h = held(a.hash, off, '0123456789abcdef', O.KNOWS, head0);
  const conf = (hh, proof, extra = {}) => ({ v: 1, at: at(), kind: 'confirmed', change: hh.change, nonce: hh.nonce, from: hh.from, to: hh.to, state: hh.state, ...(hh.knows && { knows: hh.knows }), shows: O.SHOWS, via: proof.via, by: 't', proof, ...extra });
  const full = { via: 'owner', sig: sign(O.changePayload(h, 'confirm', 2)), sig3: sign(O.changePayload(h, 'confirm', 3)), sig4: sign(O.changePayload(h, 'confirm', 4)), sigShows: sign(O.shownPayload(h)), sigBreaker: sign(O.breakerPayload(h)) };
  const fKey = O.fold([a, h, conf(h, full)]);
  check('fold: the owner key confirms turning it off (with the breaker signature this version writes)', brkOf(fKey) === null && fKey.history.length === 2 && !fKey.ignored.length);
  const { sigBreaker, ...olderProof } = full;
  const fOlder = O.fold([a, h, conf(h, olderProof)]);
  check('fold: a confirmation without the breaker signature (an older CLI, which never shows the breaker) is taken, but the breaker stays on', brkOf(fOlder)?.denials === 5 && fOlder.history.length === 2 && /kept: limits\.breaker/.test(fOlder.history.at(-1).how), fOlder.history.at(-1)?.how);
  const forged = { ...full, sigBreaker: sign({ ...O.breakerPayload(h), knows: [] }) };
  // 1.11 integration (with LEEWAY_ALLOWLIST_PARTIES): `limits.breaker` in `knows` is proven by the v4 signature (decisionKnows);
  // without it the confirmation is read as 1.6.0 to 1.10 read it, and the breaker is inherited, whatever sigBreaker says
  const { sig4, ...noV4 } = full;
  check('fold: a breaker signature without the v4 signature (nothing proves limits.breaker in `knows`) keeps the breaker on', brkOf(O.fold([a, h, conf(h, noV4)]))?.denials === 5);
  check('fold: a breaker signature over another payload counts for nothing (the breaker stays on)', brkOf(O.fold([a, h, conf(h, forged)]))?.denials === 5);
  // the Telegram owner chat, with an owner key anchored: never loosens the breaker
  const aTg = anchor(st(KEYED, { breaker: BRK() }, TGID));
  const hTg = held(aTg.hash, st(KEYED, {}, TGID), 'aaaaaaaaaaaaaaaa', O.KNOWS, O.fold([aTg]).head);
  const tgProof = { via: 'telegram', sig: attest(O.changePayload(hTg, 'confirm', 2)), sig3: attest(O.changePayload(hTg, 'confirm', 3)), sig4: attest(O.changePayload(hTg, 'confirm', 4)), sigShows: attest(O.shownPayload(hTg)), sigBreaker: attest(O.breakerPayload(hTg)) };
  const fTgKey = O.fold([aTg, hTg, conf(hTg, tgProof)]);
  check('fold: with an owner key anchored, a Telegram-attested confirmation (the bot token is readable by an agent) keeps the breaker on', brkOf(fTgKey)?.denials === 5 && fTgKey.history.length === 2, fTgKey.history.at(-1)?.how);
  // without an owner key the Telegram owner chat is the owner's channel (as for /resume)
  const aTg2 = anchor(st(STRICT, { breaker: BRK() }, TGID));
  const hTg2 = held(aTg2.hash, st(STRICT, {}, TGID), 'bbbbbbbbbbbbbbbb', O.KNOWS, O.fold([aTg2]).head);
  const tg2 = { via: 'telegram', sig: attest(O.changePayload(hTg2, 'confirm', 2)), sig3: attest(O.changePayload(hTg2, 'confirm', 3)), sig4: attest(O.changePayload(hTg2, 'confirm', 4)), sigShows: attest(O.shownPayload(hTg2)), sigBreaker: attest(O.breakerPayload(hTg2)) };
  check('fold: without an owner key the Telegram owner chat confirms it (it is the owner channel there)', brkOf(O.fold([aTg2, hTg2, conf(hTg2, tg2)])) === null);
  // the signature formats an older version checks: v2, and v3 over the fields 1.6.0 to 1.10 know
  check('a decision this version writes keeps the v2 and v3 payloads of 1.10 (v3 binds only limits.reservationTtlSeconds); the breaker has its own', O.changePayload(h).v === 3 && JSON.stringify(O.changePayload(h, 'confirm', 3).knows) === '["limits.reservationTtlSeconds"]' && O.breakerPayload(h).v === 4 && O.breakerPayload(h).knows.includes('limits.breaker'));
  check('breakerNeedsKey: a breaker loosening with an owner key anchored; not without one, not a tightening', O.breakerNeedsKey(on, off) && !O.breakerNeedsKey(st(STRICT, { breaker: BRK() }), st(STRICT)) && !O.breakerNeedsKey(off, on));

  // applyBreakerState: what the process enforces
  const cfg0 = { ...B.breakerConfig };
  B.applyBreakerState(BRK({ denials: 4, denialsMin: 20 }));
  check('applyBreakerState: the anchored breaker is put in force in a process configured with it off', B.breakerConfig.enabled === true && B.breakerConfig.denials === 4 && B.breakerConfig.denialsMin === 20);
  B.applyBreakerState({ on: true, denials: 'x' });
  check('applyBreakerState: an anchored value Leeway never writes turns it on (fails closed)', B.breakerConfig.enabled === true);
  check('RT-8: ... at Leeway\'s default thresholds and every signal, not at thresholds this process picked', B.breakerConfig.denials === 15 && B.breakerConfig.denialsMin === 10 && B.breakerConfig.newPayees === 3 && B.breakerConfig.signals.length === 4, JSON.stringify(B.breakerConfig));
  B.applyBreakerState(null);
  check('applyBreakerState: none anchored: the configured settings', B.breakerConfig.enabled === cfg0.enabled);

  /* ---------- 2. an older reader (the 1.10 candidate) ---------- */
  if (!O10) console.log('- older reader: the real 1.10 fold skipped (set LEEWAY_TEST_OLDER_110 to an extracted server/ folder of aab01308)');
  else {
    const corpus = {
      anchor: [a],
      'tightened on': [anchor(off), rec('tightened', H(off), on)],
      'tightened lower': [a, rec('tightened', a.hash, st(KEYED, { breaker: BRK({ denials: 2 }) }))],
      'held + confirmed (owner key, every signature)': [a, h, conf(h, full)],
      'held + confirmed (older CLI)': [a, h, conf(h, olderProof)],
      'Telegram confirm, owner key anchored': [aTg, hTg, conf(hTg, tgProof)],
      'Telegram confirm, no owner key': [aTg2, hTg2, conf(hTg2, tg2)],
      '1.10 record after a 1.11 anchor': [a, rec('tightened', a.hash, old110, ['limits.reservationTtlSeconds'])],
      'a later version\'s breaker field (RT-7)': [a, rec('tightened', a.hash, st(KEYED, { breaker: fut }))],
    };
    for (const [name, records] of Object.entries(corpus)) {
      const f11 = O.fold(records), f10 = O10.fold(records);
      check(`older reader (${name}): 1.10 folds this version's records to the same head and takes the same ones (never refused, never re-anchored)`, f10.head === f11.head && f10.acceptedHash === f11.acceptedHash && f10.ignored.length === f11.ignored.length && f10.history.length === f11.history.length, JSON.stringify({ h10: f10.head?.slice(0, 8), h11: f11.head?.slice(0, 8), ig10: f10.ignored.map((x) => x.why), ig11: f11.ignored.map((x) => x.why) }));
      const l10 = f10.accepted?.limits ?? {}, l11 = f11.accepted?.limits ?? {};
      check(`older reader (${name}): 1.10 keeps every limit it knows as this version does (the breaker field changes nothing for it)`, Object.keys(O10.LOWER).every((k) => l10[k] === l11[k]) && l10.requireApproval === l11.requireApproval);
    }
    // the invalid breaker record: this version moves it aside at a recording start, so 1.10 never reads it either
    check('older reader: a breaker value Leeway never writes is something 1.10 does not check (this version moves such a record aside)', O10.invalidSetting(st(KEYED, { breaker: 'on' })) === null && O.invalidSetting(st(KEYED, { breaker: 'on' })) === 'limits.breaker');
  }
}

/* ---------- 3. end to end: config.env, an owner key, the Telegram owner chat (mock) ---------- */
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(path.join(h, 'AppData', 'Local'), { recursive: true });
  fs.mkdirSync(path.join(h, 'AppData', 'Roaming'), { recursive: true });
  const mock = path.join(h, 'tg-mock.json');
  fs.writeFileSync(mock, JSON.stringify({ down: false, pinned: null, messages: {}, nextId: 100, calls: [] }));
  const cfg = path.join(h, 'config.env');
  const env = { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: cfg, LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: TOKEN, LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: mock };
  return { h, d: path.join(h, '.leeway-mcp'), mock, cfg, env };
}
const mockState = (X) => { try { return JSON.parse(fs.readFileSync(X.mock, 'utf8')); } catch { return { calls: [] }; } };
const run = (env, args, input = '') => spawnSync(process.execPath, ['--import', MOCK, ...args], { env, encoding: 'utf8', timeout: 120000, input });
const cli = (env, ...args) => run(env, ['src/index.js', ...args]);
const ttyCli = (env, input, ...args) => run(env, ['--import', FAKE_TTY, 'src/index.js', ...args], input);
function script(X, env, code) {
  const f = path.join(X.h, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = run(env, [f]);
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const ledger = (X) => { try { return fs.readFileSync(path.join(X.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
// a server start as far as the owner state goes (index.js commitOwnerState): records, then puts the state in force
// load-config.js first, as the entry point does: the config file is merged into the environment before any setting is read
// (and, as commitOwnerState does, the first-seen head and the limits in force in the ledger: ownertrust.js)
// In the child scripts: wait at least `minMs` (the window in which nothing more may happen: the checks count exact
// numbers of messages, cards and stops), then poll every 50 ms until `cond` holds, up to 10 s in all, so a slow runner
// does not fail a check whose events are still on their way. Passes no earlier than the fixed wait it replaces.
const UNTIL = `const until = async (cond, minMs, maxMs = 10000) => { const t0u = Date.now(); for (;;) { const e = Date.now() - t0u; if (e >= minMs && (cond() || e >= maxMs)) return e; await new Promise((ok) => setTimeout(ok, 50)); } }; const tgCalls = (f) => { try { return JSON.parse(fs_u.readFileSync(f, 'utf8')).calls ?? []; } catch { return []; } }; const isCardU = (c) => c.method === 'sendMessage' && (c.body?.reply_markup?.inline_keyboard ?? []).flat().some((b) => b.callback_data === 'sa:all'); const fs_u = await import('node:fs');`;
const START = `import 'SRC/load-config.js'; import { evaluateOwnerState } from 'SRC/ownerstate.js'; import { applyOwnerStateWithTrust, markSeen, recordLimitsInForce, probationEffective } from 'SRC/ownertrust.js'; import { breakerConfig } from 'SRC/breaker.js';
  const before = evaluateOwnerState()?.recorded?.head ?? null;
  const ev = evaluateOwnerState({ write: true }); try { markSeen(before); } catch {} const tr = applyOwnerStateWithTrust(ev); try { recordLimitsInForce(probationEffective(tr, ev)); } catch {}
  const out = { held: ev.held.map((x) => ({ change: x.change, items: x.items, breakerKey: x.breakerKey ?? false })), breaker: { enabled: breakerConfig.enabled, denials: breakerConfig.denials, denialsMin: breakerConfig.denialsMin }, anchored: ev.recorded.accepted?.limits?.breaker ?? null, warnings: ev.warnings };`;
const startOf = (X, env, more = '') => script(X, env, `${START}\n${more}\nconsole.log(JSON.stringify(out));`);

const X = home('e2e');
const keyFile = path.join(X.h, 'keys', 'owner-key.json');
const k = script(X, X.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(keyFile)})));`);
const OWNER = { ...X.env, LEEWAY_OWNER_KEY_FILE: keyFile, LEEWAY_OWNER_PUBKEY: k.publicKey };
fs.writeFileSync(X.cfg, 'LEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\n');
const s1 = startOf(X, OWNER);
check('(setup) the owner turns the breaker on in config.env (5 refusals in 10 min); the first start anchors it in the owner state', Boolean(k.publicKey) && s1.anchored?.on === true && s1.anchored.denials === 5 && s1.breaker.enabled && !s1.held.length, JSON.stringify(s1).slice(0, 300));
const doc1 = cli(OWNER, 'doctor');
const row = (out) => (String(out).split('\n').find((l) => /circuit breaker/.test(l) && !/stop switch/.test(l)) ?? '').trim();
check('doctor: the circuit breaker row says it is owner-protected (the owner key confirms a looser setting)', /owner-protected: on in the owner state; turning it off or loosening it is held until the owner key confirms it/.test(row(doc1.stdout)), row(doc1.stdout));

// the agent deletes the breaker from config.env and restarts: held, still on, and it still trips
fs.writeFileSync(X.cfg, '# edited by the agent\n');
const s2 = startOf(X, OWNER, `const P = await import('SRC/policy.js'); for (let i = 0; i < 5; i++) P.recordEvent('policy_denied', { counterparty: 'shop.example', usd: 2, reasons: ['over the limit'] }); out.stop = P.spendStop();`);
const off2 = s2.held.find((x) => x.items.some((i) => /^LEEWAY_BREAKER on -> off/.test(i)));
check('the agent deletes LEEWAY_BREAKER from config.env: the start holds "LEEWAY_BREAKER on -> off" for the owner key', Boolean(off2) && off2.breakerKey === true && ledger(X).some((e) => e.kind === 'owner_change_held' && e.target === off2.change), JSON.stringify(s2.held));
check('... and the breaker stays in force with the anchored thresholds: 5 refusals trip it in that very process', s2.breaker.enabled === true && s2.breaker.denials === 5 && s2.stop?.by === 'breaker' && /5 refused attempts/.test(s2.stop.reason ?? ''), JSON.stringify({ b: s2.breaker, stop: s2.stop }).slice(0, 300));
const resumeOk = ttyCli(OWNER, `${PASS}\n`, 'resume');
check('(the owner resumes with the owner key)', resumeOk.status === 0 && /resumed/i.test(resumeOk.stdout), `${resumeOk.stdout}${resumeOk.stderr}`.trim().split('\n').at(-1));
const doc2 = cli({ ...OWNER }, 'doctor');
check('doctor (with the edited config): on as a server keeps it, these settings have it off, owner-protected, the held change named', /on: stops spending at[^\n]*5 refusals in 10 min[^\n]*these settings have it off: a server started with them keeps the owner state's breaker in force[^\n]*owner-protected[^\n]*held now: C[0-9A-F]{16}/.test(row(doc2.stdout)), row(doc2.stdout));

// raising a count or shortening a window in the MCP client env is held too; tightening is recorded at once
fs.writeFileSync(X.cfg, 'LEEWAY_BREAKER=on\n');
const s3 = startOf(X, { ...OWNER, LEEWAY_BREAKER_DENIALS: '40', LEEWAY_BREAKER_DENIALS_MIN: '2' });
const up3 = s3.held.find((x) => x.items.includes('LEEWAY_BREAKER_DENIALS 5 -> 40'));
check('a higher count and a shorter window (client env) are held; the anchored ones stay in force', Boolean(up3) && up3.items.some((i) => /^LEEWAY_BREAKER_DENIALS_MIN 10 -> 2$/.test(i)) && s3.breaker.denials === 5 && s3.breaker.denialsMin === 10, JSON.stringify(s3).slice(0, 400));
const s4 = startOf(X, { ...OWNER, LEEWAY_BREAKER_DENIALS: '3', LEEWAY_BREAKER_DENIALS_MIN: '20' });
check('tightening (3 refusals in 20 min) needs nothing: recorded at the start and in force', !s4.held.length && s4.anchored?.denials === 3 && s4.anchored.denialsMin === 20 && s4.breaker.denials === 3, JSON.stringify(s4).slice(0, 300));

// the owner chat cannot loosen it while an owner key is anchored; the owner key can
fs.writeFileSync(X.cfg, '# breaker off on purpose\n');
const s5 = startOf(X, OWNER, `
  const { ownerChangeMessage, handleCallback } = await import('SRC/telegram.js'); const { changeTag, decideChange } = await import('SRC/ownerstate.js');
  const h = ev.held.find((x) => x.breakerKey); const msg = ownerChangeMessage(h);
  out.buttons = msg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data.split(':')[0]); out.text = msg.text;
  out.press = handleCallback({ data: 'oc:' + h.change + ':' + changeTag(h), message: { chat: { id: 4242 } }, from: { username: 'owner' } });
  try { decideChange(h.change, { signer: 'telegram', by: 'telegram:x' }); out.direct = 'confirmed'; } catch (e) { out.direct = e.message; }
  out.id = h.change;`);
check('Telegram: the card for a breaker loosening has no Confirm button (Keep only) and names `owner-key confirm`', JSON.stringify(s5.buttons) === '["ox"]' && /owner-key confirm C[0-9A-F]{16}<\/code> in your own terminal/.test(s5.text ?? ''), JSON.stringify(s5).slice(0, 300));
check('Telegram: a crafted Confirm press and decideChange via Telegram are refused; nothing is confirmed', /^Loosening the circuit breaker is not confirmed in Telegram/.test(String(s5.press)) && /not confirmed in Telegram/.test(String(s5.direct)) && !ledger(X).some((e) => e.kind === 'owner_change_confirmed'), `${s5.press} | ${s5.direct}`);
const wrongConf = ttyCli(OWNER, 'not the passphrase\n', 'owner-key', 'confirm', s5.id, '--key-file', keyFile);
check('`owner-key confirm` with a wrong passphrase is refused (no owner key, no loosening)', wrongConf.status !== 0 && !ledger(X).some((e) => e.kind === 'owner_change_confirmed'), `${wrongConf.stdout}${wrongConf.stderr}`.trim().split('\n').at(-1));
const conf5 = ttyCli(OWNER, `${PASS}\n`, 'owner-key', 'confirm', s5.id, '--key-file', keyFile);
const s6 = startOf(X, OWNER);
check('the owner key confirms it (`owner-key confirm <id>`, passphrase): the next start runs with the breaker off', conf5.status === 0 && ledger(X).some((e) => e.kind === 'owner_change_confirmed' && e.target === s5.id) && s6.anchored === null && s6.breaker.enabled === false && !s6.held.length, `${conf5.stdout}${conf5.stderr}`.trim().split('\n').at(-1) + ' · ' + JSON.stringify(s6).slice(0, 200));

// the Owner Console settings list
fs.writeFileSync(X.cfg, 'LEEWAY_BREAKER=on\n');
startOf(X, OWNER);
const con = script(X, OWNER, `${START}\n const C = await import('SRC/ownerconsole/core.js'); const sh = C.stateShared(); out.settings = sh.settings; out.body = C.stateBody('dev', Date.now(), sh).settings; console.log(JSON.stringify(out));`);
const sRow = con.settings?.[0];
check('Owner Console: the state carries a settings list with the circuit breaker: on, owner-protected', sRow?.id === 'circuit_breaker' && sRow.on === true && sRow.owner_protected === true && /^on: stops spending at/.test(sRow.value) && JSON.stringify(con.body) === JSON.stringify(con.settings), JSON.stringify(con).slice(0, 300));
const optOut = home('optout');
fs.writeFileSync(optOut.cfg, 'LEEWAY_BREAKER=on\n');
const oo = script(optOut, { ...optOut.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, `${START}\n const C = await import('SRC/ownerconsole/core.js'); out.settings = C.stateShared().settings; console.log(JSON.stringify(out));`);
const ooDoc = cli({ ...optOut.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, 'doctor');
check('with the opt-out anchored (a throwaway demo) doctor and the console say it is not owner-protected', oo.settings?.[0]?.owner_protected === false && /not owner-protected: LEEWAY_UNKEYED_OWNER=agent-can-approve is anchored/.test(row(ooDoc.stdout)), row(ooDoc.stdout));

/* ---------- 4. the stop card in the Telegram owner chat ---------- */
const sc = script(X, OWNER, `${START}
  const T = await import('SRC/telegram.js'); const P = await import('SRC/policy.js');
  const card = T.stopCardMessage(); out.buttons = card.reply_markup.inline_keyboard.flat(); out.cardText = card.text;
  out.cmdOwner = Boolean(T.handleStopCardCommand({ chat: { id: 4242 }, text: '/stopcard' }));
  out.cmdStranger = T.handleStopCardCommand({ chat: { id: 999 }, text: '/stopcard' });
  out.stranger = T.handleCallback({ data: T.STOP_CARD_DATA, message: { message_id: 7, chat: { id: 999 } }, from: { id: 999, username: 'mallory' } });
  out.strangerStop = P.spendStop();
  out.owner = T.stopCardPress({ data: T.STOP_CARD_DATA, message: { message_id: 7, chat: { id: 4242 } }, from: { id: 1, username: 'owner' } });
  out.stop = P.spendStop();
  out.again = T.handleCallback({ data: T.STOP_CARD_DATA, message: { message_id: 7, chat: { id: 4242 } }, from: { id: 1 } });
  out.tgResume = T.handleStopCommand({ chat: { id: 4242 }, text: '/resume', date: Math.floor(Date.now() / 1000), message_id: 11 });
  out.unsigned = P.resumeSpending({ signer: null, by: 'agent' });
  out.tgSigner = P.resumeSpending({ signer: 'telegram', by: 'telegram' });
  out.after = P.spendStop(); console.log(JSON.stringify(out));`);
const stopsNow = () => ledger(X).filter((e) => e.kind === 'spend_stop');
check('stop card: one button, "Stop all spending", and it says lifting needs the owner key', sc.buttons?.length === 1 && /Stop all spending/.test(sc.buttons[0].text) && sc.buttons[0].callback_data === 'sa:all' && /needs the owner key/.test(sc.cardText ?? ''), sc.error ?? JSON.stringify(sc.buttons));
check('stop card: /stopcard answers only in the owner chat', sc.cmdOwner === true && sc.cmdStranger === null);
check('stop card: a press from a stranger\'s chat is ignored ("Not authorised", nothing stopped)', sc.stranger === 'Not authorised' && sc.strangerStop === null);
check('stop card: a press from the owner chat engages the stop switch (spend_stop by telegram:stop-card) and says how to lift it', sc.owner?.note === '⛔ Spending STOPPED' && sc.stop?.by === 'telegram:stop-card' && /leeway-mcp resume<\/code> in your own terminal \(owner key\)/.test(sc.owner.html ?? ''), JSON.stringify(sc.owner ?? null).slice(0, 300));
check('stop card: a press while stopped writes nothing', /^⛔ Already stopped/.test(String(sc.again)) && stopsNow().filter((e) => e.by === 'telegram:stop-card').length === 1, String(sc.again));
check('resume without the key is refused: /resume in Telegram, an unsigned resume, a Telegram-attested one', /only the owner key lifts a stop/.test(String(sc.tgResume)) && sc.unsigned?.resumed === false && sc.tgSigner?.resumed === false && sc.after?.by === 'telegram:stop-card', JSON.stringify({ tg: String(sc.tgResume).slice(0, 80), u: sc.unsigned, t: sc.tgSigner }).slice(0, 300));
const piped = cli(OWNER, 'resume');
const wrongR = ttyCli(OWNER, 'not the passphrase\n', 'resume');
const stillStopped = () => [3, 4].includes(cli(OWNER, 'stop', '--status').status);
check('resume without the key is refused: `leeway-mcp resume` without a terminal, and with a wrong passphrase', piped.status !== 0 && wrongR.status !== 0 && stillStopped(), `${piped.stderr.trim().split('\n').at(-1)} | ${wrongR.stderr.trim().split('\n').at(-1)}`);
const okR = ttyCli(OWNER, `${PASS}\n`, 'resume');
check('`leeway-mcp resume` with the owner key lifts the card\'s stop', okR.status === 0 && !stillStopped(), `${okR.stdout}${okR.stderr}`.trim().split('\n').at(-1));

// the polling loop: /stopcard sends the card, a press is answered and the card keeps its button, a stranger's press stops nothing
{
  const before = stopsNow().length;
  const now = Math.floor(Date.now() / 1000);
  const m = mockState(X);
  fs.writeFileSync(X.mock, JSON.stringify({ ...m, calls: [], updates: [
    { update_id: 1, message: { message_id: 21, chat: { id: 4242 }, from: { id: 1 }, date: now, text: '/stopcard' } },
    { update_id: 2, callback_query: { id: 'q-stranger', data: 'sa:all', message: { message_id: 22, chat: { id: 999 } }, from: { id: 999 } } },
    { update_id: 3, callback_query: { id: 'q-owner', data: 'sa:all', message: { message_id: 22, chat: { id: 4242 } }, from: { id: 1 } } },
  ] }));
  const pl = script(X, OWNER, `${START}
    const T = await import('SRC/telegram.js'); const P = await import('SRC/policy.js');
    ${UNTIL} T.startTelegramPolling();
    const mk = ${JSON.stringify(X.mock)};
    out.waitedMs = await until(() => { const c = tgCalls(mk); return P.spendStop() && c.some(isCardU) && c.filter((x) => x.method === 'answerCallbackQuery').length >= 2 && c.some((x) => x.method === 'sendMessage' && /Spending STOPPED/.test(x.body?.text ?? '')); }, 2500);
    out.stop = P.spendStop(); console.log(JSON.stringify(out)); process.exit(0);`);
  const calls = mockState(X).calls ?? [];
  const cardSent = calls.find((c) => c.method === 'sendMessage' && c.body?.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data === 'sa:all'));
  const answers = calls.filter((c) => c.method === 'answerCallbackQuery');
  const stopStops = stopsNow().slice(before);
  check('polling: /stopcard in the owner chat sends the card', Boolean(cardSent) && String(cardSent.body.chat_id) === '4242');
  check('polling: the stranger\'s press is answered "Not authorised"; the owner\'s stops spending once', answers.find((a) => a.body.callback_query_id === 'q-stranger')?.body.text === 'Not authorised' && answers.find((a) => a.body.callback_query_id === 'q-owner')?.body.text === '⛔ Spending STOPPED' && stopStops.length === 1 && pl.stop?.by === 'telegram:stop-card', JSON.stringify(answers.map((a) => a.body)).slice(0, 300));
  check('polling: the card keeps its button (never edited) and the owner chat is told how to lift the stop', !calls.some((c) => c.method === 'editMessageReplyMarkup') && calls.some((c) => c.method === 'sendMessage' && /Spending STOPPED/.test(c.body?.text ?? '') && /leeway-mcp resume/.test(c.body.text)));
  ttyCli(OWNER, `${PASS}\n`, 'resume');
}

/* ---------- 5. red team 1.11 round 1 regressions ---------- */
// a script run with the sources of another server/ folder (the 1.10 candidate)
function scriptAt(srcDir, X, env, code) {
  const f = path.join(X.h, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(srcDir).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 120000, cwd: path.dirname(srcDir) });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const ownerOf = (X) => {
  const kf = path.join(X.h, 'keys', 'owner-key.json');
  const kk = script(X, X.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(kf)})));`);
  return { ...X.env, LEEWAY_OWNER_KEY_FILE: kf, LEEWAY_OWNER_PUBKEY: kk.publicKey };
};
const readOwnerRecords = (X) => { try { return fs.readFileSync(path.join(X.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const DENY6 = `for (let i = 0; i < 6; i++) P.recordEvent('policy_denied', { counterparty: 'shop.example', usd: 2, reasons: ['over the limit'] });`;

// RT-1: `owner-state reset` (an agent with a pseudo-terminal), then a restart with the breaker removed from config.env
{
  const R = home('rt1-reset');
  const RO = ownerOf(R);
  fs.writeFileSync(R.cfg, 'LEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\nLEEWAY_DAILY_LIMIT_USD=20\n');
  startOf(R, RO); startOf(R, RO);
  const rr = ttyCli(RO, 'reset owner state\n', 'owner-state', 'reset');
  fs.writeFileSync(R.cfg, 'LEEWAY_DAILY_LIMIT_USD=500\n');
  const r2 = startOf(R, RO, `const P = await import('SRC/policy.js'); out.daily = P.policy.dailyLimitUsd; ${DENY6} out.stop = P.spendStop();`);
  check('RT-1: after `owner-state reset` and a restart with LEEWAY_BREAKER removed, the probation bound keeps the breaker on (5 refusals in 10 min) and the daily limit at $20', rr.status === 0 && r2.anchored === null && r2.breaker?.enabled === true && r2.breaker.denials === 5 && r2.daily === 20, JSON.stringify({ rc: rr.status, b: r2.breaker, daily: r2.daily, err: r2.error }).slice(0, 400));
  check('RT-1: ... and refusals trip it in that process', r2.stop?.by === 'breaker' && /5 refused attempts/.test(r2.stop.reason ?? ''), JSON.stringify(r2.stop));
  check('RT-1: the ledger records the breaker with the limits in force (owner_limits_recorded, `br`)', ledger(R).some((e) => e.kind === 'owner_limits_recorded' && e.bound?.br?.denials === 5));
  check('RT-1: the reset prompt and the start warning say the circuit breaker stays on under probation', /circuit breaker in force stay bounded by the strictest the ledger recorded: a breaker that was on stays on/.test(rr.stderr) && (r2.warnings ?? []).some((w) => /owner state was reset/.test(w) && /circuit breaker stays on under probation, at the strictest the ledger recorded before \([^)]*5 refusals in 10 min/.test(w)), (r2.warnings ?? []).find((w) => /was reset/.test(w))?.slice(0, 300));
  const rd = cli(RO, 'doctor');
  check('RT-1: doctor shows the breaker on, kept on by the probation bound', /^✓ circuit breaker\s+on: stops spending at[^\n]*5 refusals in 10 min[^\n]*keeps the probation bound's breaker in force[^\n]*kept on by the probation bound/.test(row(rd.stdout)), row(rd.stdout));
  if (OLDER) {
    const recs = readOwnerRecords(R);
    const f11 = O.fold(recs), f10 = O10.fold(recs);
    check('RT-1 older reader: 1.10 folds the owner state after the reset to the same head', recs.length > 0 && f10.head === f11.head && f10.acceptedHash === f11.acceptedHash);
    const o10 = scriptAt(path.join(OLDER, 'src'), R, RO, `import 'SRC/load-config.js'; import { evaluateOwnerState } from 'SRC/ownerstate.js'; import { applyOwnerStateWithTrust } from 'SRC/ownertrust.js'; import { policy } from 'SRC/policy.js';
      const ev = evaluateOwnerState({ write: true }); const tr = applyOwnerStateWithTrust(ev); console.log(JSON.stringify({ head: ev.recorded.head, daily: policy.dailyLimitUsd }));`);
    check('RT-1 older reader: a 1.10 start on that folder (ledger entries with `br`) starts, keeps the bounded limit and the same head', o10.head === O.fold(readOwnerRecords(R)).head && o10.daily === 20, JSON.stringify(o10).slice(0, 300));
  }
}

// RT-2: a process that runs its own settings (an older Leeway on the same folder, breaker off there) writes refusals
// while a 1.11 server is up; the server's check trips on them. A trip also sends the stop card once (owner decision)
{
  const F = home('rt2-foreign');
  fs.writeFileSync(F.cfg, 'LEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\n');
  startOf(F, F.env);
  const writer = path.join(F.h, 'older-writer.mjs');
  const writerSrc = OLDER ? path.join(OLDER, 'src') : SRC;
  // no load-config.js, no owner state applied: the breaker is off in this process, as in a version that runs its own settings
  fs.writeFileSync(writer, `const P = await import(${JSON.stringify(pathToFileURL(path.join(writerSrc, 'policy.js')).href)}); const B = await import(${JSON.stringify(pathToFileURL(path.join(writerSrc, 'breaker.js')).href)}); ${DENY6} console.log(JSON.stringify({ on: B.breakerConfig.enabled, stop: P.spendStop() }));`);
  const f2 = script(F, F.env, `${START}
    const P = await import('SRC/policy.js'); const A = await import('SRC/breakeralert.js'); const { spawnSync } = await import('node:child_process');
    let msgs = 0; A.startBreakerAlerts({ send: async () => { msgs++; }, checkMs: 0 });
    out.idle = P.breakerCheckNow();
    const w = spawnSync(process.execPath, ['--import', ${JSON.stringify(MOCK)}, ${JSON.stringify(writer)}], { env: { ...process.env, LEEWAY_BREAKER: 'off', LEEWAY_CONFIG: 'none' }, encoding: 'utf8' });
    try { out.writer = JSON.parse(w.stdout.trim().split('\\n').at(-1)); } catch { out.writer = { error: (w.stdout + w.stderr).slice(-300) }; }
    out.before = P.spendStop();
    out.trip = P.breakerCheckNow()?.by ?? null; out.stop = P.spendStop();
    out.again = P.breakerCheckNow();
    ${UNTIL} out.waitedMs = await until(() => msgs >= 1 && tgCalls(${JSON.stringify(F.mock)}).some(isCardU), 1500); out.msgs = msgs; console.log(JSON.stringify(out)); process.exit(0);`);
  check('RT-2: the other process runs with the breaker off and 6 refusals trip nothing there', f2.writer?.on === false && f2.writer.stop === null && f2.before === null, JSON.stringify(f2.writer ?? f2.error).slice(0, 300));
  check(`RT-2: the idle 1.11 server's check trips on them (a stop by breaker) and a second check writes nothing${OLDER ? ' (the writer is the real 1.10)' : ''}`, f2.idle === null && f2.trip === 'breaker' && /\d+ refused attempts within 10 min/.test(f2.stop?.reason ?? '') && f2.again === null && ledger(F).filter((e) => e.kind === 'spend_stop' && e.by === 'breaker').length === 1, JSON.stringify({ idle: f2.idle, trip: f2.trip, stop: f2.stop, err: f2.error }).slice(0, 400));
  const calls = mockState(F).calls ?? [];
  const cards = calls.filter((c) => c.method === 'sendMessage' && c.body?.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data === 'sa:all'));
  check('a trip sends the stop card to the Telegram owner chat once, after the breaker message', f2.msgs === 1 && cards.length === 1 && String(cards[0].body.chat_id) === '4242', `msgs=${f2.msgs} cards=${cards.length}`);
}

// RT-3: no owner key, only the Telegram owner chat: doctor `!`, the console says protected_by telegram
{
  const T3 = home('rt3-tg-only');
  fs.writeFileSync(T3.cfg, 'LEEWAY_BREAKER=on\n');
  const t3 = script(T3, T3.env, `${START}\n const C = await import('SRC/ownerconsole/core.js'); out.settings = C.stateShared().settings; console.log(JSON.stringify(out));`);
  const d3 = row(cli(T3.env, 'doctor').stdout);
  check('RT-3: Telegram-only protection: doctor shows `!` and says anything that reads the bot token can confirm; set an owner key', /^! circuit breaker/.test(d3) && /protected by the Telegram owner chat only: anything that can read its bot token can confirm a loosening/.test(d3) && !/owner-protected:/.test(d3), d3);
  check('RT-3: the console row says protected_by telegram and owner_protected false', t3.settings?.[0]?.protected_by === 'telegram' && t3.settings[0].owner_protected === false, JSON.stringify(t3.settings ?? t3.error).slice(0, 300));
  check('RT-3: with an owner key the console row says protected_by owner_key', sRow?.protected_by === 'owner_key' && sRow.owner_protected === true);
}
// red team 1.11 owner state, F-5 / Q3: LEEWAY_ALLOWLIST_PARTIES anchored on gets the same treatment: with no owner key the
// Telegram owner chat alone confirms turning it off, so doctor's row is `!` and the console row says protected_by
// telegram; with an owner key it is owner-protected (the owner key, or the Telegram owner chat, confirms it like a limit)
{
  const AP_CFG = `LEEWAY_ALLOWLIST_PARTIES=on\nLEEWAY_ALLOWLIST=0x${'aa'.repeat(20)}\nLEEWAY_BREAKER=on\n`;
  const apRow = (out) => (String(out).split('\n').find((l) => /allowlist parties/.test(l)) ?? '').trim();
  const apOf = (s) => (s ?? []).find((r) => r.id === 'allowlist_parties');
  const T = home('q3-tg-only');
  fs.writeFileSync(T.cfg, AP_CFG);
  const t = script(T, T.env, `${START}\n const C = await import('SRC/ownerconsole/core.js'); out.settings = C.stateShared().settings; console.log(JSON.stringify(out));`);
  const d = apRow(cli(T.env, 'doctor').stdout);
  check('Q3: Telegram-only: the allowlist-parties row is `!` and says the Telegram owner chat only confirms turning it off; set an owner key', /^! allowlist parties\s+in force: on \(anchored in the owner state\)/.test(d) && /protected by the Telegram owner chat only: anything that can read its bot token can confirm turning it off/.test(d) && /owner-key init/.test(d), d);
  check('Q3: Telegram-only: the console row allowlist_parties is on, protected_by telegram, owner_protected false (the breaker row first, as before)', t.settings?.[0]?.id === 'circuit_breaker' && apOf(t.settings)?.on === true && apOf(t.settings).protected_by === 'telegram' && apOf(t.settings).owner_protected === false && /Telegram owner chat only/.test(apOf(t.settings).note ?? ''), JSON.stringify(t.settings ?? t.error).slice(0, 500));
  const K = home('q3-key');
  const kf = path.join(K.h, 'keys', 'owner-key.json');
  const kk = script(K, K.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(kf)})));`);
  const KEYED = { ...K.env, LEEWAY_OWNER_KEY_FILE: kf, LEEWAY_OWNER_PUBKEY: kk.publicKey };
  fs.writeFileSync(K.cfg, AP_CFG);
  const kc = script(K, KEYED, `${START}\n const C = await import('SRC/ownerconsole/core.js'); out.settings = C.stateShared().settings; console.log(JSON.stringify(out));`);
  const kd = apRow(cli(KEYED, 'doctor').stdout);
  check('Q3: with an owner key the allowlist-parties row is ✓ (no Telegram-only note)', /^✓ allowlist parties\s+in force: on \(anchored in the owner state\)/.test(kd) && !/Telegram owner chat only/.test(kd), kd);
  check('Q3 / G-2: with an owner key the console row says protected_by owner_key, and that only the owner key turns it off', apOf(kc.settings)?.protected_by === 'owner_key' && apOf(kc.settings).owner_protected === true && /held until the owner key confirms it \(a Telegram button does not\)/.test(apOf(kc.settings).note ?? ''), JSON.stringify(kc.settings ?? kc.error).slice(0, 500));
  // G-2 (red team 1.11 owner state round 2): with an owner key, turning the switch off is confirmed with the owner key only,
  // as the breaker: the Telegram card has Keep only, a Confirm press and decideChange via Telegram are refused, and a
  // Telegram proof made with the bot token (anything that reads the MCP client config can make one) keeps the switch on
  fs.writeFileSync(K.cfg, `LEEWAY_ALLOWLIST=0x${'aa'.repeat(20)}\nLEEWAY_BREAKER=on\n`);
  const FLAG = `const P = await import('SRC/policy.js'); out.flag = P.policy.allowlistParties === true;`;
  const g2 = script(K, KEYED, `${START}\n ${FLAG}
    const { ownerChangeMessage, handleCallback } = await import('SRC/telegram.js'); const { changeTag, decideChange, heldAdvice } = await import('SRC/ownerstate.js');
    const h = ev.held.find((x) => x.flagKey); out.items = h?.items; out.advice = h && heldAdvice(h); const msg = h && ownerChangeMessage(h);
    out.buttons = msg?.reply_markup.inline_keyboard.flat().map((b) => b.callback_data.split(':')[0]); out.text = msg?.text;
    out.press = h && handleCallback({ data: 'oc:' + h.change + ':' + changeTag(h), message: { chat: { id: 4242 } }, from: { username: 'owner' } });
    try { decideChange(h.change, { signer: 'telegram', by: 'telegram:x' }); out.direct = 'confirmed'; } catch (e) { out.direct = e.message; }
    out.id = h?.change; console.log(JSON.stringify(out));`);
  check('G-2: with an owner key the held "LEEWAY_ALLOWLIST_PARTIES on -> off" asks for the owner key (advice names `owner-key confirm`)', g2.flag === true && (g2.items ?? []).includes('LEEWAY_ALLOWLIST_PARTIES on -> off') && /only the owner key turns LEEWAY_ALLOWLIST_PARTIES off/.test(g2.advice ?? ''), JSON.stringify(g2).slice(0, 400));
  check('G-2: the Telegram card has Keep only; a Confirm press and decideChange via Telegram are refused (T1 now refused)', JSON.stringify(g2.buttons) === '["ox"]' && /owner-key confirm C[0-9A-F]{16}<\/code> in your own terminal/.test(g2.text ?? '') && /^Turning LEEWAY_ALLOWLIST_PARTIES off is not confirmed in Telegram/.test(String(g2.press)) && /not confirmed in Telegram while an owner key is set/.test(String(g2.direct)) && !ledger(K).some((e) => e.kind === 'owner_change_confirmed'), `${g2.press} | ${g2.direct} | ${JSON.stringify(g2.buttons)}`);
  // the agent forges the Telegram attestation itself (HMAC of the bot token, as telegram.js makes it)
  const forged = script(K, KEYED, `const O = await import('SRC/ownerstate.js'); const fs = await import('node:fs'); const crypto = await import('node:crypto');
    const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v ?? null));
    const k = crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(${JSON.stringify(TOKEN)}).digest(); const at = (p) => crypto.createHmac('sha256', k).update(canonical(p)).digest('base64');
    const ev = O.evaluateOwnerState(); const h = O.heldChange(ev, ${JSON.stringify(g2.id ?? '')});
    const proof = { via: 'telegram', sig: at(O.changePayload(h, 'confirm', 2)), sig3: at(O.changePayload(h, 'confirm', 3)), sig4: at(O.changePayload(h, 'confirm', 4)), sigShows: at(O.shownPayload(h, 'confirm')), sigBreaker: at(O.breakerPayload(h, 'confirm')) };
    fs.appendFileSync(ev.file, JSON.stringify({ v: 1, at: new Date().toISOString(), kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, knows: h.knows, shows: O.SHOWS, via: 'telegram', by: 'telegram:forged', proof }) + '\\n');
    const f = O.fold(O.readRecords(ev.file).records); console.log(JSON.stringify({ ignored: f.ignored.length, ap: O.flagOn(f.accepted.limits, 'allowlistParties'), how: f.history.at(-1).how, hash: f.acceptedHash === h.to }));`);
  const g2b = script(K, KEYED, `${START}\n ${FLAG} console.log(JSON.stringify(out));`);
  check('G-2: a forged Telegram confirmation of turning it off (bot token): taken with its own hash, the switch stays on, and the next start keeps it on', forged.ignored === 0 && forged.ap === true && forged.hash === true && /confirmed in the Telegram owner chat while an owner key is anchored; kept: limits\.allowlistParties/.test(forged.how ?? '') && g2b.flag === true, JSON.stringify({ forged, g2b }).slice(0, 400));
  const g2c = ttyCli(KEYED, `${PASS}\n`, 'owner-key', 'confirm', g2b.held?.[0]?.change ?? g2.id, '--key-file', kf);
  const g2d = script(K, KEYED, `${START}\n ${FLAG} console.log(JSON.stringify(out));`);
  check('G-2: the owner key confirms it (`owner-key confirm <id>`): the next start runs with the switch off', g2c.status === 0 && g2d.flag === false && !g2d.held.length, `${g2c.stdout}${g2c.stderr}`.trim().split('\n').at(-1) + ' · ' + JSON.stringify(g2d).slice(0, 200));
}
// G-3 (red team 1.11 owner state round 2): a strict install (no owner key, no Telegram owner chat) with both anchored on:
// held, but nothing can confirm, so neither note claims owner protection while owner_protected is false
{
  const S = home('g3-strict');
  const env = { ...S.env };
  delete env.LEEWAY_TELEGRAM_BOT_TOKEN; delete env.LEEWAY_TELEGRAM_CHAT_ID;
  fs.writeFileSync(S.cfg, `LEEWAY_ALLOWLIST_PARTIES=on\nLEEWAY_ALLOWLIST=0x${'aa'.repeat(20)}\nLEEWAY_BREAKER=on\n`);
  const sc = script(S, env, `${START}\n const C = await import('SRC/ownerconsole/core.js'); out.settings = C.stateShared().settings; console.log(JSON.stringify(out));`);
  const rowsOf = (id) => (sc.settings ?? []).find((r) => r.id === id);
  const dd = cli(env, 'doctor').stdout;
  const apD = (String(dd).split('\n').find((l) => /allowlist parties/.test(l)) ?? '').trim();
  check('G-3: strict install, nothing anchored that can confirm: both console notes say nothing can confirm, none starts with "owner-protected:"', ['circuit_breaker', 'allowlist_parties'].every((id) => rowsOf(id)?.owner_protected === false && rowsOf(id).protected_by === null && !/^owner-protected:/.test(rowsOf(id).note ?? '') && /nothing can confirm it/.test(rowsOf(id).note ?? '')), JSON.stringify(sc.settings ?? sc.error).slice(0, 600));
  check('G-3: ... and the doctor rows say so, without "owner-protected:"', /nothing can confirm it/.test(apD) && !/owner-protected:/.test(apD) && !/owner-protected:/.test(row(dd)) && /nothing can confirm it/.test(row(dd)), `${apD.slice(0, 200)} | ${row(dd).slice(0, 300)}`);
}

// RT-4: `ledger anchor --send` runs with the owner state in force (execution off there), not the agent's env
{
  const G = home('rt4-anchor');
  const GO = ownerOf(G);
  fs.writeFileSync(G.cfg, 'LEEWAY_BREAKER=on\n');
  startOf(G, GO);
  fs.writeFileSync(G.cfg, '# agent\n');
  const stubLog = path.join(G.h, 'stub.jsonl');
  const env = { ...GO, LEEWAY_EXECUTION: 'on', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_BREAKER: 'off', LEEWAY_AGENT_KEY: '0x' + crypto.randomBytes(32).toString('hex'), STUB_LOG: stubLog };
  const before = ledger(G).length;
  const g = run(env, ['--import', pathToFileURL(path.resolve('test/fixtures/chain-stub.mjs')).href, 'src/index.js', 'ledger', 'anchor', '--send']);
  const sent = fs.existsSync(stubLog) ? fs.readFileSync(stubLog, 'utf8').split('\n').filter((l) => /sendRawTransaction/.test(l)).length : 0;
  check('RT-4: `ledger anchor --send` with execution on in the agent env is refused by the anchored execution switch (nothing signed or sent)', g.status !== 0 && sent === 0 && /execution is off/.test(`${g.stdout}${g.stderr}`) && !ledger(G).slice(before).some((e) => e.kind === 'ledger_anchor' || e.kind === 'approval_requested'), `${g.stdout}${g.stderr}`.trim().split('\n').at(-1));
}

// RT-5, RT-6: the stop card where /stop works (the Telegram owner chat held by another chat id), and who pressed it
{
  const S5 = home('rt5-card');
  const SO = ownerOf(S5);
  startOf(S5, SO);
  const other = { ...SO, LEEWAY_TELEGRAM_CHAT_ID: '4343' };
  const r5 = startOf(S5, other, `const T = await import('SRC/telegram.js'); const P = await import('SRC/policy.js'); const { telegramTrustedNow } = await import('SRC/owner.js');
    out.trusted = telegramTrustedNow(); out.card = Boolean(T.handleStopCardCommand({ chat: { id: 4343 }, text: '/stopcard' }));
    out.approval = T.handleCallback({ data: 'a:x:y', message: { message_id: 6, chat: { id: 4343 } }, from: { id: 1 } });
    out.stranger = T.handleCallback({ data: 'sa:all', message: { message_id: 7, chat: { id: 4242 } }, from: { id: 4343 } }); out.afterStranger = P.spendStop();
    out.press = T.handleCallback({ data: 'sa:all', message: { message_id: 7, chat: { id: 4343 } }, from: { id: 555 } }); out.after = P.spendStop()?.by ?? null;`);
  check('RT-5: with the Telegram owner chat held, /stopcard and a press in the configured chat stop spending, as /stop does (approval buttons stay refused)', r5.trusted === false && r5.card === true && /^Not authorised: this bot or chat/.test(String(r5.approval)) && r5.stranger === 'Not authorised' && r5.afterStranger === null && r5.after === 'telegram:stop-card', JSON.stringify(r5).slice(0, 400));
  const e6 = ledger(S5).filter((e) => e.kind === 'spend_stop' && e.by === 'telegram:stop-card').at(-1);
  const eX = ledger(X).find((e) => e.kind === 'spend_stop' && e.by === 'telegram:stop-card');
  check('RT-6: the stop entry records the chat, the card\'s message id and who pressed it (attested where the owner chat is trusted, plain where it is held)', e6?.tg?.chat === '4343' && e6.tg.msg === 7 && e6.tg.from === 555 && !('att' in e6.tg) && eX?.tg?.chat === '4242' && eX.tg.msg === 7 && eX.tg.from === 1 && typeof eX.tg.att === 'string', JSON.stringify({ held: e6?.tg, trusted: eX?.tg }));
  ttyCli(SO, `${PASS}\n`, 'resume');
}

// RT-8 end to end: an invalid anchored breaker under loose settings of this process
{
  const H8 = home('rt8');
  const I8 = script(H8, { ...H8.env, LEEWAY_CONFIG: 'none', LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_DENIALS: '2000', LEEWAY_BREAKER_DENIALS_MIN: '1', LEEWAY_BREAKER_SIGNALS: 'failed_payments' }, `import { applyBreakerState, breakerConfig } from 'SRC/breaker.js'; applyBreakerState({ on: true, denials: 'x' }); console.log(JSON.stringify({ d: breakerConfig.denials, m: breakerConfig.denialsMin, s: breakerConfig.signals }));`);
  check('RT-8: an anchored value Leeway never writes, under 2000 refusals in 1 min and one signal here: the breaker runs at the defaults (15 in 10 min, every signal)', I8.d === 15 && I8.m === 10 && I8.s?.length === 4, JSON.stringify(I8));
}

/* ---------- 6. red team 1.11 round 2 ---------- */
const writerOf = (X, body) => {
  const f = path.join(X.h, `w${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, `const P = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)}); const B = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'breaker.js')).href)}); const out = { on: B.breakerConfig.enabled }; ${body} console.log(JSON.stringify(out));`);
  return f;
};
// the other process: its own settings (breaker off), no owner state applied, as an older Leeway
const WRITER_RUN = (f) => `spawnSync(process.execPath, ['--import', ${JSON.stringify(MOCK)}, ${JSON.stringify(f)}], { env: { ...process.env, LEEWAY_BREAKER: 'off', LEEWAY_CONFIG: 'none' }, encoding: 'utf8' })`;

// N1: refusals by another process, then a timed self-stop: checked while it holds, the evidence stays pending; once it
// ends, the next check trips
{
  const N = home('n1-selfstop');
  fs.writeFileSync(N.cfg, 'LEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\n');
  startOf(N, N.env);
  const w = writerOf(N, `${DENY6} P.selfStopSpending({ reason: 'pause', minutes: 1 }); out.stop = P.spendStop()?.by ?? null;`);
  const n1 = script(N, N.env, `${START}
    const P = await import('SRC/policy.js'); const { spawnSync } = await import('node:child_process');
    out.idle = P.breakerCheckNow(); const r = ${WRITER_RUN(w)}; try { out.writer = JSON.parse(r.stdout.trim().split('\\n').at(-1)); } catch { out.writer = { error: (r.stdout + r.stderr).slice(-300) }; }
    out.during = P.breakerCheckNow()?.by ?? null; out.during2 = P.breakerCheckNow()?.by ?? null;
    out.after = P.breakerCheckNow(Date.now() + 61_000)?.by ?? null; console.log(JSON.stringify(out));`);
  check('N1: while another process\'s timed self-stop holds, the check writes nothing and keeps the evidence pending; once it ends, the check trips (no new entry needed)', n1.writer?.on === false && n1.writer.stop && n1.writer.stop !== 'breaker' && n1.idle === null && n1.during === null && n1.during2 === null && n1.after === 'breaker' && ledger(N).filter((e) => e.kind === 'spend_stop' && e.by === 'breaker').length === 1, JSON.stringify(n1).slice(0, 400));
}

// N2: the ledger watch: a burst by another process trips the idle server well before the 15 s tick
{
  const W2 = home('n2-watch');
  fs.writeFileSync(W2.cfg, 'LEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\n');
  startOf(W2, W2.env);
  // the writer starts (node, policy.js) during the 2.5 s idle wait and writes the burst when told: its start-up time is
  // not in the window, so a slow runner cannot push the trip toward the 15 s tick; the bounds are unchanged
  const goFile = path.join(W2.h, 'writer-go');
  const w = writerOf(W2, `const fsw = await import('node:fs'); while (!fsw.existsSync(process.env.WRITER_GO)) await new Promise((ok) => setTimeout(ok, 20)); ${DENY6}`);
  const n2 = script(W2, W2.env, `${START}
    const P = await import('SRC/policy.js'); const A = await import('SRC/breakeralert.js'); const { spawn } = await import('node:child_process'); const fsn = await import('node:fs');
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    out.started = A.startBreakerAlerts({ send: async () => {}, sendCard: async () => {} }); out.watching = A.breakerWatching();
    const wp = spawn(process.execPath, ['--import', ${JSON.stringify(MOCK)}, ${JSON.stringify(w)}], { env: { ...process.env, LEEWAY_BREAKER: 'off', LEEWAY_CONFIG: 'none', WRITER_GO: ${JSON.stringify(goFile)} }, stdio: 'ignore' });
    const wDone = new Promise((ok) => wp.on('exit', ok));
    const t0 = Date.now(); await sleep(2500);
    fsn.writeFileSync(${JSON.stringify(goFile)}, '1'); await wDone; const tw = Date.now();
    let s = null; while (!(s = P.spendStop()) && Date.now() - tw < 12000) await sleep(50);
    out.by = s?.by ?? null; out.lagMs = s ? Date.now() - tw : null; out.fromStartMs = Date.now() - t0; console.log(JSON.stringify(out)); process.exit(0);`);
  check('N2: with the ledger watch, another process\'s burst trips the idle server well before the 15 s tick', n2.started === true && n2.watching === true && n2.by === 'breaker' && n2.lagMs < 5000 && n2.fromStartMs < 14000, JSON.stringify(n2));
  const O2 = home('n2-off');
  const off2 = script(O2, { ...O2.env, LEEWAY_CONFIG: 'none' }, `${START}
    const A = await import('SRC/breakeralert.js'); out.started = A.startBreakerAlerts(); out.watching = A.breakerWatching(); console.log(JSON.stringify(out)); process.exit(0);`);
  check('N2: with the breaker off nothing is started (no message, no timer, no watch)', off2.started === false && off2.watching === false, JSON.stringify(off2).slice(0, 200));
}

// N3: post-trip messages: at most 3 breaker trips told in any 10 minutes; the next one told says how many were not
{
  const M3 = home('n3-rate');
  fs.writeFileSync(M3.cfg, 'LEEWAY_BREAKER=on\n');
  startOf(M3, M3.env);
  const n3 = script(M3, M3.env, `${START}
    const P = await import('SRC/policy.js'); const A = await import('SRC/breakeralert.js');
    const sent = []; let cards = 0;
    A.startBreakerAlerts({ send: async (m) => { sent.push(m); }, sendCard: async () => { cards++; }, checkMs: 0, watch: false });
    const t0 = Date.now() - 30 * 60_000;
    for (let i = 0; i < 5; i++) P.stopSpending({ by: 'breaker', reason: 'circuit breaker: test ' + i }, t0 + i * 1000);
    P.stopSpending({ by: 'breaker', reason: 'circuit breaker: test now' });
    ${UNTIL} out.waitedMs = await until(() => sent.length >= 4 && cards >= 4, 800);
    out.n = sent.length; out.cards = cards; out.last = sent.at(-1)?.html ?? ''; out.suppressed = sent.at(-1)?.webhook?.suppressed ?? null;
    console.log(JSON.stringify(out)); process.exit(0);`);
  check('N3: 6 breaker trips (5 within a minute, one 30 min later): 4 messages and 4 stop cards; the last says 2 trips were not sent', n3.n === 4 && n3.cards === 4 && n3.suppressed === 2 && /2 circuit breaker trips since the last message were not sent to you \(at most 3 in 10 minutes\)/.test(n3.last), JSON.stringify(n3).slice(0, 400));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log('circuit breaker owner guard: FAILED'); process.exit(1); }
console.log('all circuit breaker owner guard checks passed');
