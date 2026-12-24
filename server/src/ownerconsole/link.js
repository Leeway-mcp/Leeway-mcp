// Owner Console (PREVIEW) link: the only part that talks to the network. Outbound HTTPS to the relay
// (LEEWAY_CONSOLE_RELAY) only; Leeway opens no port. The relay is untrusted: every envelope it hands over is checked by
// core.js, every reply and state is signed and encrypted here before it leaves. A relay that is down, slow or hostile can
// only keep the console from working: nothing here blocks the MCP server, the CLI, Telegram or decision links.
//
// Pairing (`leeway-mcp console pair`): openPairing -> awaitHello -> completePairing (the owner types the phone's code and
// the owner passphrase in between). The link (`console run`, or inside the server): runLink.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { machine, readPending, writePending, clearPending, storedDevices, updateDevices, listDevices, deviceRecordPayload, takeLease, dropLease, consolePreview, relaySetting, approveSetting, approveFields, consoleDir, MAX_DEVICES } from './store.js';
import { linkRecorder } from './status.js';
import { b64u, unb64u, idOf, publicFromB64u, pairingString, pairCode, normCode, shapeProblem, envelopeSigned, openBody, keyHashOf, fingerprint, ID_RE, STATE_MAX } from './wire.js';
import { handleEnvelope, sealedState, sealedReply, stateBody } from './core.js';
import { recordConsoleEvent, ledgerConsole } from '../policy.js';
import { ownerKeyConfigured, signAsOwner } from '../owner.js';

const PAIR_TTL_MS = 10 * 60_000;
const RESPONSE_MAX = 2 * 1024 * 1024; // the most of a relay response read (a state of ours is at most 256 KiB)
const ITEMS_MAX = 50; // commands other than stops handled per poll
const STOPS_MAX = 50; // stops handled per poll (all of them come first)
// the shortest time one round of the link (or of the pairing wait) takes: a relay that answers the long-poll at once,
// with nothing or with replays, cannot make it spin and load the MCP server's process and disk (red team RT-C2)
export const MIN_CYCLE_MS = 1000;
const LABEL_RE = /^[\p{L}\p{N} ._'()-]{1,40}$/u;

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
  const p = { v: 1, pair: b64u(crypto.randomBytes(16)), secret: b64u(crypto.randomBytes(16)), mbox: b64u(crypto.randomBytes(16)), tok: b64u(crypto.randomBytes(32)), exp: now + PAIR_TTL_MS, label: label ?? null, machine: m.id };
  await relayCall(relay.url, 'POST', '/pair/open', { body: { pair: p.pair, mbox: p.mbox, tokenHash: crypto.createHash('sha256').update(p.tok, 'utf8').digest('hex'), exp: p.exp }, fetchImpl });
  writePending(p);
  const s = pairingString({ pair: p.pair, secret: p.secret, signPub: m.signPub, boxPub: m.boxPub });
  const link = appLink && /^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\/[A-Za-z0-9_]{1,64}$/.test(String(appLink).trim()) ? `${String(appLink).trim()}?startapp=${s}` : null;
  return { pairing: s, link, exp: p.exp, machine: { id: m.id, fingerprint: fingerprint(m.signPub) } };
}

/** Checks a pair-hello envelope against the pending pairing; returns the device it names, or throws. */
export function readHello(env, p, m) {
  const bad = shapeProblem(env);
  if (bad) throw new Error(`malformed hello: ${bad}`);
  if (env.kind !== 'pair-hello' || env.to !== m.id) throw new Error('not a hello for this machine');
  const body = openBody(env, m.boxPriv);
  if (!body || body.pair !== p.pair || typeof body.signPub !== 'string' || typeof body.boxPub !== 'string') throw new Error('the hello is not for this pairing');
  publicFromB64u(body.signPub); publicFromB64u(body.boxPub);
  if (idOf(body.signPub) !== env.from) throw new Error('the hello device id does not match its key');
  if (!envelopeSigned(env, publicFromB64u(body.signPub))) throw new Error('the hello is not signed by its device key');
  const label = typeof body.label === 'string' && LABEL_RE.test(body.label) ? body.label : 'phone';
  unb64u(body.pinKey, 32, 'pin key');
  return { dev: env.from, signPub: body.signPub, boxPub: body.boxPub, label: p.label ?? label, phoneLabel: label, pinKey: body.pinKey, n: env.n, fingerprint: fingerprint(body.signPub) };
}

/** Waits (long-poll) for the phone's hello in the pending pairing's mailbox. Resolves with the device. */
export async function awaitHello({ relay = relaySetting(), fetchImpl, now = () => Date.now(), waitS = 20 } = {}) {
  const p = readPending();
  const m = machine();
  if (!p || !m || p.machine !== m.id) throw new Error('no pairing is open: run `leeway-mcp console pair` again');
  let after = null;
  while (now() < p.exp) {
    const cycleAt = Date.now();
    const pace = async () => { const left = MIN_CYCLE_MS - (Date.now() - cycleAt); if (left > 0) await new Promise((ok) => setTimeout(ok, left)); };
    let r;
    try { r = await relayCall(relay.url, 'GET', `/m/${p.mbox}/inbox?wait=${waitS}${after ? `&after=${encodeURIComponent(after)}` : ''}`, { token: p.tok, timeoutMs: (waitS + 10) * 1000, fetchImpl }); } catch (e) { if (e.status === 404 || e.status === 403) throw new Error(`the relay refused this pairing (HTTP ${e.status})`); await new Promise((ok) => setTimeout(ok, 2000)); continue; }
    if (typeof r?.cursor === 'string') after = r.cursor;
    for (const it of Array.isArray(r?.items) ? r.items.slice(0, ITEMS_MAX) : []) {
      try { return { ...readHello(it.env, p, m), machine: m }; } catch { /* not ours: keep waiting */ }
    }
    await pace();
  }
  throw new Error('the pairing expired before the phone answered: run `leeway-mcp console pair` again');
}

/** The code the phone must show for this hello (wire.js pairCode over both sides' keys). */
export function expectedCode(hello, p = readPending(), m = machine()) {
  return pairCode({ secret: p.secret, pair: p.pair, machine: { id: m.id, signPub: m.signPub, boxPub: m.boxPub }, device: { id: hello.dev, signPub: hello.signPub, boxPub: hello.boxPub, label: hello.phoneLabel } });
}

/**
 * Finishes a pairing: the code the owner typed must be the one the phone shows; `signer` is the unlocked owner key. The
 * ledger records the enrollment first, then the device store. Sends the first state and the pairing result.
 */
export async function completePairing(hello, { code, signer, approve = approveSetting(), relay = relaySetting(), fetchImpl, now = Date.now() } = {}) {
  const p = readPending();
  const m = machine();
  if (!p || !m || p.machine !== m.id || !(now <= p.exp)) throw new Error('the pairing expired or was replaced: nothing was enrolled');
  const want = normCode(expectedCode(hello, p, m));
  const a = Buffer.from(normCode(code)), b = Buffer.from(want);
  if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) { clearPending(); throw new Error('the code does not match the one on the phone: nothing was enrolled (if you did not open the pairing on your own phone, someone else did). Run `leeway-mcp console pair` again'); }
  if (!ownerKeyConfigured() || !signer || typeof signer !== 'object') throw new Error('an owner key is needed: the enrollment is signed with it');
  // a revoked device key stays revoked (the ledger): enrolling it again would say "Paired" for a device that can never act
  let led = null;
  try { led = ledgerConsole(); } catch { led = null; }
  if (led?.revoked.has(hello.dev)) { clearPending(); throw new Error(`this phone key (device ${hello.dev.slice(0, 8)}) was revoked on this machine: nothing was enrolled. In the Mini App, forget this machine's pairing so it makes new keys, then run \`leeway-mcp console pair\` again`); }
  // the approve rule (mode and cap) is signed into the record with the device keys: the environment can tighten it later,
  // never loosen it (red team RT-C1). `approve` defaults to the environment's setting at pairing; the terminal shows it
  if (!approve || (approve.mode !== 'full' && approve.mode !== 'deny-only') || (approve.maxUsd != null && !(Number.isFinite(Number(approve.maxUsd)) && Number(approve.maxUsd) >= 0))) throw new Error('the approve rule for this device is not readable: nothing was enrolled');
  const record = { dev: hello.dev, machine: m.id, signPub: hello.signPub, boxPub: hello.boxPub, label: hello.label, mbox: p.mbox, createdAt: new Date(now).toISOString(), ...approveFields(approve) };
  const proof = { via: 'owner', sig: signAsOwner(signer, deviceRecordPayload(record)) };
  recordConsoleEvent('console_enrolled', { dev: record.dev, keyHash: keyHashOf(record.signPub), label: record.label }, now);
  updateDevices((d) => { d.devices = d.devices.filter((x) => x.record?.dev !== record.dev); d.devices.push({ record, proof, tok: p.tok, pinKey: hello.pinKey, pinFails: 0 }); });
  clearPending();
  try {
    await relayCall(relay.url, 'POST', `/m/${p.mbox}/outbox`, { token: p.tok, body: { env: sealedReply(record.dev, { ref: hello.n, kind: 'pair', ok: true, code: 'ok', message: `paired with ${m.label}` }) }, fetchImpl });
    await relayCall(relay.url, 'PUT', `/m/${p.mbox}/state`, { token: p.tok, body: { env: sealedState(record.dev) }, fetchImpl });
  } catch { /* the link sends them later */ }
  return record;
}

/* ---------------- the link ---------------- */

/**
 * Runs the link until `signal` aborts: for every device that can act, polls its mailbox, handles the commands (stops
 * first), sends each answer and pushes the state when it changed (and at least every `refreshMs`). Never throws.
 * `log(line)`: what to tell the owner (rate-limited here). `onStop`: called after a console stop was written.
 */
export async function runLink({ relay = relaySetting(), log = () => {}, signal = null, fetchImpl = globalThis.fetch, waitS = 20, refreshMs = 30_000, onStop = null, leaseOwner = `${process.pid}:${crypto.randomBytes(4).toString('hex')}` } = {}) {
  if (!consolePreview() || relay.error) return { started: false, why: relay.error ?? 'LEEWAY_CONSOLE is not preview' };
  const cursors = new Map(), lastState = new Map();
  // stops already handled by this link (a stop re-delivered after a truncated poll is not answered twice)
  const doneStops = new Set();
  const said = new Map();
  const say = (k, line) => { const t = Date.now(); if ((said.get(k) ?? 0) + 60_000 > t) return; said.set(k, t); log(line); };
  let backoff = 1000;
  const sleep = (ms) => new Promise((ok) => { const t = setTimeout(ok, ms); t.unref?.(); signal?.addEventListener?.('abort', () => { clearTimeout(t); ok(); }, { once: true }); });
  try {
    while (!signal?.aborted) {
      const cycleAt = Date.now();
      if (!takeLease(leaseOwner)) { await sleep(10_000); continue; }
      // devices that can act, and those that can still stop while the ledger fails verification (RT-C7)
      const devs = listDevices().filter((x) => !x.problem || x.canStop);
      const entries = storedDevices();
      if (!devs.length) { await sleep(5000); continue; }
      let ok = true;
      for (const dv of devs) {
        if (signal?.aborted) break;
        const ent = entries.find((x) => x.record?.dev === dv.dev);
        if (!ent || typeof ent.tok !== 'string' || !ID_RE.test(dv.mbox)) continue;
        const mbox = dv.mbox, tok = ent.tok;
        try {
          const wait = devs.length > 1 ? 0 : waitS;
          const after = cursors.get(mbox);
          const r = await relayCall(relay.url, 'GET', `/m/${mbox}/inbox?wait=${wait}${after ? `&after=${encodeURIComponent(after)}` : ''}`, { token: tok, timeoutMs: (wait + 10) * 1000, fetchImpl, signal });
          const all = (Array.isArray(r?.items) ? r.items : []).filter((it) => it && typeof it === 'object' && it.env && typeof it.env === 'object' && !Array.isArray(it.env));
          // every stop in the answer goes first, whatever order the relay chose and however many other commands came with it;
          // then other commands up to ITEMS_MAX, and the cursor moves only past what was handled, so nothing queued behind a
          // long batch is skipped for good (red team RT-C3)
          const stops = all.filter((it) => it.env.kind === 'stop').slice(0, STOPS_MAX);
          const rest = all.filter((it) => it.env.kind !== 'stop');
          const handled = rest.slice(0, ITEMS_MAX);
          const lastCursor = handled.at(-1)?.cursor;
          const next = rest.length > ITEMS_MAX && typeof lastCursor === 'string' ? lastCursor : r?.cursor;
          if (typeof next === 'string' && next.length <= 200) cursors.set(mbox, next);
          const items = [...stops.map((it) => it.env).filter((e) => !doneStops.has(`${e.from}:${e.n}`)), ...handled.map((it) => it.env)];
          let acted = false;
          for (const env of items) {
            const out = handleEnvelope(env, { mbox, hooks: { onStop } });
            if (out.drop) { say(`drop:${out.drop}`, `owner console: ignored an envelope (${out.drop})`); continue; }
            if (env.kind === 'stop' && out.reply?.ok) { doneStops.add(`${env.from}:${env.n}`); if (doneStops.size > 1000) doneStops.delete(doneStops.values().next().value); }
            acted = true;
            const sealed = sealedReply(out.dev, out.reply);
            if (sealed) await relayCall(relay.url, 'POST', `/m/${mbox}/outbox`, { token: tok, body: { env: sealed }, fetchImpl, signal }).catch((e) => say('outbox', `owner console: an answer could not be sent (${e.message})`));
          }
          // the state, when it changed or is old (generated_at aside)
          let fp = null;
          try { const b = stateBody(dv.dev); delete b.generated_at; fp = crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex'); } catch { fp = null; }
          const prev = lastState.get(dv.dev);
          if (acted || !prev || prev.fp !== fp || Date.now() - prev.at > refreshMs) {
            const env = sealedState(dv.dev);
            if (env && Buffer.byteLength(JSON.stringify(env)) <= STATE_MAX) { await relayCall(relay.url, 'PUT', `/m/${mbox}/state`, { token: tok, body: { env }, fetchImpl, signal }); lastState.set(dv.dev, { fp, at: Date.now() }); }
          }
        } catch (e) {
          if (signal?.aborted) break;
          ok = false;
          say(`err:${mbox}`, `owner console: the relay is not reachable (${e.message}); local approvals, Telegram and the CLI are not affected`);
        }
      }
      if (ok) { backoff = 1000; await sleep(devs.length > 1 ? 2000 : Math.max(0, MIN_CYCLE_MS - (Date.now() - cycleAt))); } else { await sleep(backoff); backoff = Math.min(backoff * 2, 60_000); }
    }
  } finally { dropLease(leaseOwner); }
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
export function startConsoleLink({ log = () => {}, onStop = null, fetchImpl = globalThis.fetch, watchMs = 2000, waitS = 20 } = {}) {
  if (!consolePreview()) return null;
  const relay = relaySetting();
  if (relay.error) { log(`owner console: not started (${relay.error})`); return null; }
  const canAct = () => { try { return listDevices().some((x) => !x.problem || x.canStop); } catch { return false; } };
  const ac = new AbortController();
  let timer = null;
  const start = () => {
    const rec = linkRecorder({ relayUrl: relay.url, base: fetchImpl });
    runLink({ relay, log, signal: ac.signal, onStop, fetchImpl: rec.fetch, waitS }).catch(() => {});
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
