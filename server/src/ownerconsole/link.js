// Owner Console (PREVIEW) link: the only part that talks to the network. Outbound HTTPS to the relay
// (LEEWAY_CONSOLE_RELAY) only; Leeway opens no port. The relay is untrusted: every envelope it hands over is checked by
// core.js, every reply and state is signed and encrypted here before it leaves. A relay that is down, slow or hostile can
// only keep the console from working: nothing here blocks the MCP server, the CLI, Telegram or decision links.
//
// Pairing (`leeway-mcp console pair`, exchange v3): openPairing -> awaitHello -> confirmCode (the owner types the phone's
// code; the terminal shows its own code for the phone) -> awaitConfirm (the phone proves the owner typed that code into it,
// and only then sends its PIN key) -> completePairing (after the owner passphrase). The link (`console run`, or inside
// the server): runLink.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { machine, readPending, writePending, clearPending, storedDevices, updateDevices, listDevices, deviceRecordPayload, takeLease, dropLease, consolePreview, relaySetting, approveFields, consoleDir, MAX_DEVICES, statMemo } from './store.js';
import { linkRecorder } from './status.js';
import { b64u, unb64u, idOf, publicFromB64u, pairingString, pairCode, pairCode2, pairConfirm, pairCommit, normCode, shapeProblem, envelopeSigned, openBody, seal, keyHashOf, fingerprint, ID_RE, STATE_MAX, PAIR_V, PAIR_PV } from './wire.js';
import { handleEnvelope, sealedState, sealedReply, stateBody, stateShared, stateStamp, refreshPassportState } from './core.js';
import { recordConsoleEvent, ledgerConsole } from '../policy.js';
import { ownerKeyConfigured, signAsOwner } from '../owner.js';

const PAIR_TTL_MS = 10 * 60_000;
const RESPONSE_MAX = 2 * 1024 * 1024; // the most of a relay response read (a state of ours is at most 256 KiB)
const ITEMS_MAX = 50; // commands other than stops handled per poll
const STOPS_MAX = 50; // stops handled per poll (all of them come first)
// per poll and device (hands-on review F2): at most NEG_MAX answers that only say "no" or "already done" (expired, replay),
// and at most POLL_BUDGET_MS of envelope handling for commands other than stops; what is left waits for the next poll
// (the cursor stays before it). Inbound envelopes other than stops also pass a token bucket per device
const NEG_MAX = 5;
const POLL_BUDGET_MS = 150;
const BUCKET_MAX = 100, BUCKET_PER_S = 20;
const LEASE_RENEW_MS = 10_000; // the lease (30 s) is renewed this often by a timer, not every cycle
// the shortest time one round of the link (or of the pairing wait) takes: a relay that answers the long-poll at once,
// with nothing or with replays, cannot make it spin and load the MCP server's process and disk (red team RT-C2)
export const MIN_CYCLE_MS = 1000;
const LABEL_RE = /^[\p{L}\p{N} ._'()-]{1,40}$/u;
/** The rule a new pairing gets when the owner names none: the phone views, denies and stops (`--approve full` to approve). */
export const DEFAULT_RULE = Object.freeze({ mode: 'deny-only', maxUsd: null });

/** A JSON request to the relay with a timeout and a cap on what is read back. Throws on network errors and non-2xx. */
export async function relayCall(base, method, p, { token = null, body = null, timeoutMs = 15_000, fetchImpl = globalThis.fetch, signal = null } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  t.unref?.();
  const onAbort = () => ac.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    const res = await fetchImpl(`${base}${p}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, ...(body != null && { body: JSON.stringify(body) }), signal: ac.signal, redirect: 'error' });
    let text = '';
    if (res.body?.getReader) {
      const rd = res.body.getReader();
      const chunks = []; let n = 0;
      for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.length; if (n > RESPONSE_MAX) { ac.abort(); throw new Error('the relay response is too large'); } chunks.push(value); }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } else text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`relay ${method} ${p.split('?')[0].replace(/\/m\/[^/]+/, '/m/…')}: HTTP ${res.status}`), { status: res.status });
    return text ? JSON.parse(text) : {};
  } finally { clearTimeout(t); signal?.removeEventListener?.('abort', onAbort); }
}

/* ---------------- pairing ---------------- */

/** Starts a pairing: machine keys (created once), the pending record, the relay mailbox. Returns what the terminal shows. */
export async function openPairing({ label = null, relay = relaySetting(), appLink = process.env.LEEWAY_CONSOLE_APP_LINK, fetchImpl, now = Date.now() } = {}) {
  if (!consolePreview()) throw new Error('the Owner Console is a preview: set LEEWAY_CONSOLE=preview in the environment of this command and of the server');
  if (relay.error) throw new Error(relay.error);
  if (!ownerKeyConfigured()) throw new Error('console pair refused: console devices need an owner key (their enrollment is signed with it). Run `leeway-mcp owner-key init` in your own terminal first');
  if (label != null && !LABEL_RE.test(String(label))) throw new Error('the label must be 1-40 letters, digits, spaces or ._\'()-');
  if (storedDevices().length >= MAX_DEVICES) throw new Error(`${MAX_DEVICES} console devices are paired: revoke one first (leeway-mcp console revoke <id>)`);
  const m = machine({ create: true });
  // pairing v2: no secret in the record or in the string. The machine nonce is drawn in memory by awaitHello, only after
  // the phone's commitment arrived (RT-C9)
  const p = { v: PAIR_PV, pair: b64u(crypto.randomBytes(16)), mbox: b64u(crypto.randomBytes(16)), tok: b64u(crypto.randomBytes(32)), exp: now + PAIR_TTL_MS, label: label ?? null, machine: m.id };
  await relayCall(relay.url, 'POST', '/pair/open', { body: { pair: p.pair, mbox: p.mbox, tokenHash: crypto.createHash('sha256').update(p.tok, 'utf8').digest('hex'), exp: p.exp }, fetchImpl });
  writePending(p);
  const s = pairingString({ pair: p.pair, signPub: m.signPub, boxPub: m.boxPub });
  const link = appLink && /^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\/[A-Za-z0-9_]{1,64}$/.test(String(appLink).trim()) ? `${String(appLink).trim()}?startapp=${s}` : null;
  return { pairing: s, link, exp: p.exp, machine: { id: m.id, fingerprint: fingerprint(m.signPub) } };
}

const pendingOk = (p, m) => p && m && p.v === PAIR_PV && p.machine === m.id && typeof p.pair === 'string';

/** Checks a pair-commit envelope against the pending pairing; returns the device it commits to, or throws. */
export function readCommit(env, p, m) {
  const bad = shapeProblem(env);
  if (bad) throw new Error(`malformed commit: ${bad}`);
  if (env.kind !== 'pair-commit' || env.to !== m.id) throw new Error('not a pairing commit for this machine');
  const body = openBody(env, m.boxPriv);
  if (!body || body.pv !== PAIR_PV || body.pair !== p.pair || typeof body.signPub !== 'string' || typeof body.boxPub !== 'string' || typeof body.commit !== 'string') throw new Error('the commit is not for this pairing');
  publicFromB64u(body.signPub); publicFromB64u(body.boxPub);
  if (idOf(body.signPub) !== env.from) throw new Error('the commit device id does not match its key');
  if (!envelopeSigned(env, publicFromB64u(body.signPub))) throw new Error('the commit is not signed by its device key');
  // the label is part of the commitment and of the code: one Leeway would not accept is refused, not replaced
  if (typeof body.label !== 'string' || !LABEL_RE.test(body.label)) throw new Error('the commit label is not one Leeway accepts');
  unb64u(body.commit, 32, 'commitment');
  return { dev: env.from, signPub: body.signPub, boxPub: body.boxPub, phoneLabel: body.label, commit: body.commit, n: env.n };
}

/** Checks a pair-reveal envelope against the accepted commitment `c` (readCommit); returns the device, or throws. */
export function readReveal(env, p, m, c) {
  const bad = shapeProblem(env);
  if (bad) throw new Error(`malformed reveal: ${bad}`);
  if (env.kind !== 'pair-reveal' || env.to !== m.id || env.from !== c.dev) throw new Error('not the reveal of the committed device');
  if (!envelopeSigned(env, publicFromB64u(c.signPub))) throw new Error('the reveal is not signed by the committed device key');
  const body = openBody(env, m.boxPriv);
  if (!body || body.pv !== PAIR_PV || body.pair !== p.pair || body.commit !== c.commit || typeof body.nd !== 'string') throw new Error('the reveal is not for this commitment');
  // exchange v3: the reveal carries no secret; the PIN key comes only in pair-confirm, after both codes matched
  if ('pinKey' in body) throw new Error('a reveal with a PIN key is from an older Mini App (pairing exchange v2)');
  unb64u(body.nd, 32, 'device nonce');
  const want = pairCommit({ pair: p.pair, device: { id: c.dev, signPub: c.signPub, boxPub: c.boxPub, label: c.phoneLabel }, nd: body.nd });
  const a = Buffer.from(want), b = Buffer.from(body.commit);
  if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) throw new Error('the revealed nonce does not open the commitment');
  return { nd: body.nd, n: env.n };
}

/**
 * Checks a pair-confirm envelope (exchange v3) against the hello whose codes matched: from the committed device, signed by
 * it, for this pairing and commitment, with the proof that the owner typed the terminal's code2 into that phone. Returns
 * { pinKey, n }, or throws.
 */
export function readConfirm(env, hello, p, m) {
  const bad = shapeProblem(env);
  if (bad) throw new Error(`malformed confirmation: ${bad}`);
  if (env.kind !== 'pair-confirm' || env.to !== m.id || env.from !== hello.dev) throw new Error('not the confirmation of the committed device');
  if (!envelopeSigned(env, publicFromB64u(hello.signPub))) throw new Error('the confirmation is not signed by the committed device key');
  const body = openBody(env, m.boxPriv);
  if (!body || body.pv !== PAIR_PV || body.pair !== p.pair || body.commit !== hello.commit || typeof body.confirm !== 'string') throw new Error('the confirmation is not for this pairing');
  const want = Buffer.from(pairConfirm(transcriptOf(hello, p, m), hello.code2)), got = Buffer.from(body.confirm);
  if (!(want.length === got.length && crypto.timingSafeEqual(want, got))) throw new Error('the phone did not confirm this terminal\'s code');
  unb64u(body.pinKey, 32, 'pin key');
  return { pinKey: body.pinKey, n: env.n };
}
const transcriptOf = (hello, p, m) => ({ pair: p.pair, machine: { id: m.id, signPub: m.signPub, boxPub: m.boxPub }, device: { id: hello.dev, signPub: hello.signPub, boxPub: hello.boxPub, label: hello.phoneLabel }, commit: hello.commit, nm: hello.nm, nd: hello.nd });

/**
 * Waits (long-poll) for the phone in the pending pairing's mailbox: its commitment (the first valid one wins, the pairing
 * takes no other), then sends the machine nonce for that commitment, then waits for the reveal that opens it. Resolves
 * with the device (and both nonces, for the code). `onCommit(c)`: told when a commitment was accepted.
 */
export async function awaitHello({ relay = relaySetting(), fetchImpl, now = () => Date.now(), waitS = 20, onCommit = null } = {}) {
  const p = readPending();
  const m = machine();
  if (!pendingOk(p, m)) throw new Error('no pairing is open: run `leeway-mcp console pair` again');
  let after = null, c = null, nm = null, nonceSent = false;
  while (now() < p.exp) {
    const cycleAt = Date.now();
    const pace = async () => { const left = MIN_CYCLE_MS - (Date.now() - cycleAt); if (left > 0) await new Promise((ok) => setTimeout(ok, left)); };
    if (c && !nonceSent) {
      try {
        const env = seal({ kind: 'pair-nonce', from: m.id, to: c.dev, seq: 1, body: { pv: PAIR_PV, pair: p.pair, commit: c.commit, nm }, signPriv: m.signPriv, toBoxPub: c.boxPub, ttlMs: Math.max(60_000, p.exp - Date.now()) });
        await relayCall(relay.url, 'POST', `/m/${p.mbox}/outbox`, { token: p.tok, body: { env }, fetchImpl });
        nonceSent = true;
      } catch (e) { if (e.status === 404 || e.status === 403) throw new Error(`the relay refused this pairing (HTTP ${e.status})`); await new Promise((ok) => setTimeout(ok, 2000)); continue; }
    }
    let r;
    try { r = await relayCall(relay.url, 'GET', `/m/${p.mbox}/inbox?wait=${waitS}${after ? `&after=${encodeURIComponent(after)}` : ''}`, { token: p.tok, timeoutMs: (waitS + 10) * 1000, fetchImpl }); } catch (e) { if (e.status === 404 || e.status === 403) throw new Error(`the relay refused this pairing (HTTP ${e.status})`); await new Promise((ok) => setTimeout(ok, 2000)); continue; }
    // the cursor moves only past what is looked at: a batch longer than ITEMS_MAX (noise put in front of the reveal) does
    // not make the next poll skip the rest (as in runLink, red team RT-C3)
    const items = Array.isArray(r?.items) ? r.items : [];
    const cut = items.length > ITEMS_MAX ? items[ITEMS_MAX - 1]?.cursor : null;
    if (typeof cut === 'string' && cut.length <= 200) after = cut; else if (typeof r?.cursor === 'string' && r.cursor.length <= 200) after = r.cursor;
    for (const it of items.slice(0, ITEMS_MAX)) {
      if (!it || typeof it !== 'object') continue;
      if (!c) {
        try { c = readCommit(it.env, p, m); } catch { continue; /* not ours: keep waiting */ }
        // the machine nonce exists from now on, in this process only: never before a commitment, never on disk
        nm = b64u(crypto.randomBytes(32));
        try { onCommit?.(c); } catch { /* display only */ }
        continue;
      }
      if (!nonceSent) continue; // the reveal can only answer a nonce the phone got: none was sent yet
      try {
        const rv = readReveal(it.env, p, m, c);
        return { dev: c.dev, signPub: c.signPub, boxPub: c.boxPub, label: p.label ?? c.phoneLabel, phoneLabel: c.phoneLabel, n: rv.n, commit: c.commit, nm, nd: rv.nd, fingerprint: fingerprint(c.signPub), machine: m, machineFingerprint: fingerprint(m.signPub), after: it.cursor ?? after };
      } catch { /* a reveal that does not open the commitment, or noise: keep waiting */ }
    }
    if (c && !nonceSent) continue;
    await pace();
  }
  throw new Error(c ? 'the pairing expired before the phone finished it: run `leeway-mcp console pair` again' : 'the pairing expired before the phone answered: run `leeway-mcp console pair` again');
}

/** The code the phone must show for this hello (wire.js pairCode over both sides' keys and both nonces). */
export function expectedCode(hello, p = readPending(), m = machine()) {
  if (typeof hello?.nm !== 'string' || typeof hello?.nd !== 'string' || typeof hello?.commit !== 'string') throw new Error('this pairing has no nonces: it was not completed by the phone');
  return pairCode(transcriptOf(hello, p, m));
}

/**
 * Exchange v3, step 4-5: the code the owner typed must be the one the phone shows (one try: a wrong code ends the
 * pairing). Returns the terminal's code2, which the owner types into the phone (wire.js pairCode2); `hello` remembers it.
 */
export function confirmCode(hello, code, { now = Date.now() } = {}) {
  const p = readPending();
  const m = machine();
  if (!pendingOk(p, m) || !(now <= p.exp)) throw new Error('the pairing expired or was replaced: nothing was enrolled');
  const want = normCode(expectedCode(hello, p, m));
  const a = Buffer.from(normCode(code)), b = Buffer.from(want);
  if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) { clearPending(); throw new Error('the code does not match the one on the phone: nothing was enrolled (if you did not open the pairing on your own phone, someone else did). Run `leeway-mcp console pair` again'); }
  // a revoked device key stays revoked (red team RT-C8): said before the owner types anything into the phone
  let led = null;
  try { led = ledgerConsole(); } catch { led = null; }
  if (led?.revoked.has(hello.dev)) { clearPending(); throw new Error(`this phone key (device ${hello.dev.slice(0, 8)}) was revoked on this machine: nothing was enrolled. In the Mini App, forget this machine's pairing so it makes new keys, then run \`leeway-mcp console pair\` again`); }
  hello.codeOk = true;
  hello.code2 = pairCode2(transcriptOf(hello, p, m));
  return hello.code2;
}

/**
 * Exchange v3, step 6: waits (long-poll, from where awaitHello stopped) for the phone's pair-confirm: the proof that the
 * owner typed this terminal's code2 into it, with its PIN key. Resolves with the hello, now `confirmed`.
 */
export async function awaitConfirm(hello, { relay = relaySetting(), fetchImpl, now = () => Date.now(), waitS = 20 } = {}) {
  if (!hello?.codeOk || typeof hello.code2 !== 'string') throw new Error('the phone\'s code was not checked yet: nothing to confirm');
  const p = readPending();
  const m = machine();
  if (!pendingOk(p, m)) throw new Error('no pairing is open: run `leeway-mcp console pair` again');
  let after = hello.after ?? null;
  while (now() < p.exp) {
    const cycleAt = Date.now();
    let r;
    try { r = await relayCall(relay.url, 'GET', `/m/${p.mbox}/inbox?wait=${waitS}${after ? `&after=${encodeURIComponent(after)}` : ''}`, { token: p.tok, timeoutMs: (waitS + 10) * 1000, fetchImpl }); } catch (e) { if (e.status === 404 || e.status === 403) throw new Error(`the relay refused this pairing (HTTP ${e.status})`); await new Promise((ok) => setTimeout(ok, 2000)); continue; }
    const items = Array.isArray(r?.items) ? r.items : [];
    const cut = items.length > ITEMS_MAX ? items[ITEMS_MAX - 1]?.cursor : null;
    if (typeof cut === 'string' && cut.length <= 200) after = cut; else if (typeof r?.cursor === 'string' && r.cursor.length <= 200) after = r.cursor;
    for (const it of items.slice(0, ITEMS_MAX)) {
      if (!it || typeof it !== 'object' || it.env?.kind !== 'pair-confirm') continue;
      try {
        const cf = readConfirm(it.env, hello, p, m);
        Object.assign(hello, { pinKey: cf.pinKey, confirmN: cf.n, confirmed: true });
        return hello;
      } catch { /* not the committed phone's confirmation: keep waiting */ }
    }
    const left = MIN_CYCLE_MS - (Date.now() - cycleAt);
    if (left > 0) await new Promise((ok) => setTimeout(ok, left));
  }
  throw new Error('the pairing expired before the phone confirmed the terminal\'s code: run `leeway-mcp console pair` again');
}

/**
 * Finishes a pairing whose codes matched both ways (confirmCode, awaitConfirm); `signer` is the unlocked owner key. The
 * ledger records the enrollment first, then the device store. Sends the pairing result and the first state. A `code`
 * (the phone's) is checked here when confirmCode was not called; the phone's confirmation is needed either way.
 */
export async function completePairing(hello, { code = null, signer, approve = DEFAULT_RULE, relay = relaySetting(), fetchImpl, now = Date.now() } = {}) {
  const p = readPending();
  const m = machine();
  if (!pendingOk(p, m) || !(now <= p.exp)) throw new Error('the pairing expired or was replaced: nothing was enrolled');
  if (!hello?.codeOk) { if (code == null) throw new Error('the phone\'s code was not checked: nothing was enrolled'); confirmCode(hello, code, { now }); }
  if (!hello.confirmed || typeof hello.pinKey !== 'string') throw new Error('the phone has not confirmed this terminal\'s code (pairing exchange v3): nothing was enrolled. Type the code the terminal shows into the phone');
  if (!ownerKeyConfigured() || !signer || typeof signer !== 'object') throw new Error('an owner key is needed: the enrollment is signed with it');
  // a revoked device key stays revoked (the ledger): enrolling it again would say "Paired" for a device that can never act
  let led = null;
  try { led = ledgerConsole(); } catch { led = null; }
  if (led?.revoked.has(hello.dev)) { clearPending(); throw new Error(`this phone key (device ${hello.dev.slice(0, 8)}) was revoked on this machine: nothing was enrolled. In the Mini App, forget this machine's pairing so it makes new keys, then run \`leeway-mcp console pair\` again`); }
  // the approve rule (mode and cap) is signed into the record with the device keys: the environment can tighten it later,
  // never loosen it (red team RT-C1). A new pairing is deny-only unless the owner asks for `--approve full`; the terminal
  // shows the rule before the passphrase that signs it
  if (!approve || (approve.mode !== 'full' && approve.mode !== 'deny-only') || (approve.maxUsd != null && !(Number.isFinite(Number(approve.maxUsd)) && Number(approve.maxUsd) >= 0))) throw new Error('the approve rule for this device is not readable: nothing was enrolled');
  const record = { dev: hello.dev, machine: m.id, signPub: hello.signPub, boxPub: hello.boxPub, label: hello.label, mbox: p.mbox, createdAt: new Date(now).toISOString(), ...approveFields(approve), pairing: PAIR_PV };
  const proof = { via: 'owner', sig: signAsOwner(signer, deviceRecordPayload(record)) };
  recordConsoleEvent('console_enrolled', { dev: record.dev, keyHash: keyHashOf(record.signPub), label: record.label }, now);
  updateDevices((d) => { d.devices = d.devices.filter((x) => x.record?.dev !== record.dev); d.devices.push({ record, proof, tok: p.tok, pinKey: hello.pinKey, pinFails: 0 }); });
  clearPending();
  try {
    // the result answers the phone's confirmation (it alone may make the phone go live: its own ref)
    await relayCall(relay.url, 'POST', `/m/${p.mbox}/outbox`, { token: p.tok, body: { env: sealedReply(record.dev, { ref: hello.confirmN, kind: 'pair', ok: true, code: 'ok', message: `paired with ${m.label}` }) }, fetchImpl });
    await refreshPassportState();
    await relayCall(relay.url, 'PUT', `/m/${p.mbox}/state`, { token: p.tok, body: { env: sealedState(record.dev) }, fetchImpl });
  } catch { /* the link sends them later */ }
  return record;
}

/* ---------------- the link ---------------- */

/**
 * Runs the link until `signal` aborts: for every device that can act, polls its mailbox, handles the commands (stops
 * first), sends each answer and pushes the state when it changed (and at least every `refreshMs`). Never throws.
 * `log(line)`: what to tell the owner (rate-limited here). `onStop` / `onApprove`: called after a console stop / approval
 * was written (owner notifications on the other channels, announce.js).
 *
 * Load (hands-on review F2, F3): an envelope is dropped by the cheapest check that refuses it (core.js handleEnvelope),
 * a poll gives at most NEG_MAX "no" answers and spends at most POLL_BUDGET_MS on commands other than stops, and the state
 * is built only when what it is made of changed (core.js stateStamp), then pushed only when its content changed.
 */
export async function runLink({ relay = relaySetting(), log = () => {}, signal = null, fetchImpl = globalThis.fetch, waitS = 20, refreshMs = 30_000, onStop = null, onApprove = null, leaseOwner = `${process.pid}:${crypto.randomBytes(4).toString('hex')}` } = {}) {
  if (!consolePreview() || relay.error) return { started: false, why: relay.error ?? 'LEEWAY_CONSOLE is not preview' };
  const cursors = new Map(), lastState = new Map(), buckets = new Map();
  const said = new Map();
  const say = (k, line) => { const t = Date.now(); if ((said.get(k) ?? 0) + 60_000 > t) return; said.set(k, t); log(line); };
  let backoff = 1000, holding = false;
  // the lease is renewed by its own timer, also while a long-poll is in flight (a relay that holds a poll for most of the
  // lease must not make two runners poll at once: red team RT-C6); one locked write per LEASE_RENEW_MS
  const renew = setInterval(() => { if (holding && !takeLease(leaseOwner)) holding = false; }, LEASE_RENEW_MS);
  renew.unref?.();
  const sleep = (ms) => new Promise((ok) => { const t = setTimeout(ok, ms); t.unref?.(); signal?.addEventListener?.('abort', () => { clearTimeout(t); ok(); }, { once: true }); });
  // a token bucket per device for inbound envelopes other than stops
  const take = (dev) => {
    const t = Date.now(), b = buckets.get(dev) ?? { n: BUCKET_MAX, at: t };
    b.n = Math.min(BUCKET_MAX, b.n + ((t - b.at) / 1000) * BUCKET_PER_S); b.at = t;
    buckets.set(dev, b);
    if (b.n < 1) return false;
    b.n -= 1; return true;
  };
  try {
    while (!signal?.aborted) {
      const cycleAt = Date.now();
      if (!holding) {
        if (!takeLease(leaseOwner)) { await sleep(10_000); continue; }
        holding = true;
      }
      // devices that can act, and those that can still stop while the ledger fails verification (RT-C7)
      const devs = listDevices().filter((x) => !x.problem || x.canStop);
      const entries = storedDevices();
      if (!devs.length) { await sleep(5000); continue; }
      let ok = true;
      // what every device's state shares, built at most once per cycle and only when a state is due
      let shared = null;
      const sharedNow = () => (shared ??= stateShared());
      const pushState = async (dev, mbox, tok, force) => {
        await refreshPassportState({ maxAgeMs: refreshMs });
        const stamp = stateStamp();
        const prev = lastState.get(dev);
        if (!force && prev && prev.stamp === stamp && Date.now() - prev.at <= refreshMs) return;
        const sh = sharedNow();
        let fp = null;
        try { const b = stateBody(dev, sh.now, sh); delete b.generated_at; fp = crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex'); } catch { fp = null; }
        if (!force && prev && fp && prev.fp === fp && Date.now() - prev.at <= refreshMs) { prev.stamp = stamp; return; }
        const env = sealedState(dev, undefined, sh);
        if (env && Buffer.byteLength(JSON.stringify(env)) <= STATE_MAX) { await relayCall(relay.url, 'PUT', `/m/${mbox}/state`, { token: tok, body: { env }, fetchImpl, signal }); lastState.set(dev, { stamp, fp, at: Date.now() }); }
      };
      for (const dv of devs) {
        if (signal?.aborted) break;
        const ent = entries.find((x) => x.record?.dev === dv.dev);
        if (!ent || typeof ent.tok !== 'string' || !ID_RE.test(dv.mbox)) continue;
        const mbox = dv.mbox, tok = ent.tok;
        try {
          // the first state of this run goes out before the first long-poll: the relay marks Leeway online as soon as it
          // polls, and a phone must not take the previous run's state, served as "online", for a fresh one (F5)
          if (!lastState.has(dv.dev)) await pushState(dv.dev, mbox, tok, true);
          const wait = devs.length > 1 ? 0 : waitS;
          const after = cursors.get(mbox);
          const r = await relayCall(relay.url, 'GET', `/m/${mbox}/inbox?wait=${wait}${after ? `&after=${encodeURIComponent(after)}` : ''}`, { token: tok, timeoutMs: (wait + 10) * 1000, fetchImpl, signal });
          const all = (Array.isArray(r?.items) ? r.items : []).filter((it) => it && typeof it === 'object' && it.env && typeof it.env === 'object' && !Array.isArray(it.env));
          // every stop in the answer goes first, whatever order the relay chose and however many other commands came with
          // it; then other commands, up to ITEMS_MAX, the poll's time budget and the device's token bucket. The cursor moves
          // only past a run of items that were all handled or dropped, so nothing queued behind a long batch is skipped for
          // good (red team RT-C3)
          const stops = all.filter((it) => it.env.kind === 'stop').slice(0, STOPS_MAX);
          const rest = all.filter((it) => it.env.kind !== 'stop');
          const done = new Set();
          const budget = { neg: NEG_MAX };
          const t0 = Date.now();
          let acted = false, handled = 0;
          statMemo(true);
          try {
            for (const it of [...stops, ...rest]) {
              const env = it.env;
              if (env.kind !== 'stop' && (handled >= ITEMS_MAX || Date.now() - t0 > POLL_BUDGET_MS || !take(dv.dev))) break;
              if (env.kind !== 'stop') handled++;
              const out = handleEnvelope(env, { mbox, hooks: { onStop, onApprove }, budget });
              if (out.drop) {
                // dropped, also over the answer budget (a "no" answer is not owed: the relay may hand it over again)
                done.add(it);
                say(`drop:${out.drop.replace(/[A-Za-z0-9_-]{8}:/, '')}`, `owner console: ignored an envelope (${out.drop})`);
                continue;
              }
              done.add(it);
              acted = true;
              const sealed = sealedReply(out.dev, out.reply);
              if (sealed) await relayCall(relay.url, 'POST', `/m/${mbox}/outbox`, { token: tok, body: { env: sealed }, fetchImpl, signal }).catch((e) => say('outbox', `owner console: an answer could not be sent (${e.message})`));
            }
          } finally { statMemo(false); }
          let adv = null, allDone = true;
          for (const it of all) { if (done.has(it)) adv = it.cursor; else { allDone = false; break; } }
          const next = allDone ? r?.cursor : adv;
          if (typeof next === 'string' && next.length <= 200) cursors.set(mbox, next);
          // the state, when what it is made of changed or it is old; pushed when its content changed (generated_at aside)
          await pushState(dv.dev, mbox, tok, acted);
        } catch (e) {
          if (signal?.aborted) break;
          ok = false;
          say(`err:${mbox}`, `owner console: the relay is not reachable (${e.message}); local approvals, Telegram and the CLI are not affected`);
        }
      }
      if (ok) { backoff = 1000; await sleep(devs.length > 1 ? 2000 : Math.max(0, MIN_CYCLE_MS - (Date.now() - cycleAt))); } else { await sleep(backoff); backoff = Math.min(backoff * 2, 60_000); }
    }
  } finally { clearInterval(renew); holding = false; dropLease(leaseOwner); }
  return { started: true };
}

/**
 * Starts the link in the background of a server process (stdio, http) when the preview is on. Returns a stop function,
 * or null when the preview is off or the relay setting is unusable (then nothing touches the network or the disk).
 *
 * With a device that can act, the link starts now (`stop.waiting` false). Without one, the function returns a watcher
 * (`stop.waiting` true): it only looks at the console folder's devices.json (stat, every `watchMs`; it creates nothing,
 * opens no connection) and starts the link once a device that can act appears, so a phone paired with
 * `leeway-mcp console pair` while the server runs is picked up without restarting the MCP client. That is no new power:
 * a device counts only with the owner's signature and its ledger entry (store.js deviceProblem), the same check as at
 * start-up, and anything that can restart the server could already start the link that way.
 */
export function startConsoleLink({ log = () => {}, onStop = null, onApprove = null, fetchImpl = globalThis.fetch, watchMs = 2000, waitS = 20 } = {}) {
  if (!consolePreview()) return null;
  const relay = relaySetting();
  if (relay.error) { log(`owner console: not started (${relay.error})`); return null; }
  const canAct = () => { try { return listDevices().some((x) => !x.problem || x.canStop); } catch { return false; } };
  const ac = new AbortController();
  let timer = null;
  const start = () => {
    const rec = linkRecorder({ relayUrl: relay.url, base: fetchImpl });
    runLink({ relay, log, signal: ac.signal, onStop, onApprove, fetchImpl: rec.fetch, waitS }).catch(() => {});
  };
  const stop = () => { if (timer) clearInterval(timer); timer = null; ac.abort(); };
  if (canAct()) { start(); stop.waiting = false; return stop; }
  const devFile = path.join(consoleDir(), 'devices.json');
  const stamp = () => { try { const st = fs.statSync(devFile); return `${st.mtimeMs}:${st.size}`; } catch { return null; } };
  let seen = stamp(), ticks = 0;
  timer = setInterval(() => {
    if (ac.signal.aborted) return;
    const now = stamp();
    // devices.json changed (a pairing), or now and then in case the owner key or the ledger made a stored device valid
    if (now === seen && ++ticks % 15) return;
    seen = now;
    if (!now || !canAct()) return;
    clearInterval(timer); timer = null;
    log('owner console (preview): a paired device appeared: the link to the relay started (outbound only), no restart needed');
    start();
  }, watchMs);
  timer.unref?.();
  stop.waiting = true;
  return stop;
}

/** Tells the relay to drop a revoked device's mailbox (best effort). */
export async function dropMailbox(mbox, tok, { relay = relaySetting(), fetchImpl } = {}) {
  if (relay.error || !mbox || !tok) return false;
  try { await relayCall(relay.url, 'DELETE', `/m/${mbox}`, { token: tok, fetchImpl }); return true; } catch { return false; }
}
