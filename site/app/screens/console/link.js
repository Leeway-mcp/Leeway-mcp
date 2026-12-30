// Owner Console link: the phone's side of the relay (PROTOCOL.md 3.2) over ctx.api. Long-polls the mailbox's outbox,
// fetches the latest state when the relay says a newer one arrived, verifies and decrypts every envelope
// (protocol.js openFromMachine) and hands the bodies to the screen. Nothing the relay says is believed without the
// machine's signature, except the transport facts it reports (online, received_at), which are shown as the relay's.
import { openFromMachine, PAIR_PV } from './protocol.js';

export const POLL_WAIT_S = 10; // below the shell's 15 s API timeout
const BACKOFF = [1000, 2000, 4000, 8000, 15000, 30000];

/**
 * @param {object} o
 * @param {Function} o.api        ctx.api
 * @param {object} o.rec          the keystore record ({mbox, machine, device, lastStateSeq})
 * @param {Function} o.onEnv      ({kind, seq, body, online}) => void   verified, decrypted; `online`: what the relay said
 *                                about Leeway when it handed this state over (states only; the relay's word, for the clock)
 * @param {Function} o.onPairNonce (env) => void   a pairing nonce (pairing v2), checked by the caller (protocol.js openNonce)
 * @param {Function} o.now        () => ms   the clock for expiry checks (local time + the offset to Leeway's clock)
 * @param {Function} o.onStatus   ({relay: 'ok'|'down'|'auth', online, stateAt, error}) => void
 * @param {Function} o.onRefused  ({code, message}) => void   an envelope that failed the checks (shown, never used)
 * @param {Function} o.onGone     () => void   the relay no longer has this pairing (revoked or forgotten)
 * @param {Function} o.saveSeq    async (lastStateSeq) => void
 * @param {number}   o.waitS      long-poll seconds (default POLL_WAIT_S); 0 asks the relay without waiting
 * @param {number}   o.pauseMs    a pause after every poll (default 0): the paced watch of a machine this phone is a console
 *                                of but does not show (hands-on review v3 N1), so several machines stay within the relay's
 *                                per-account poll limits. poke() ends a pause; pace({waitS, pauseMs}) changes both
 * @param {boolean}  o.pairing    the link of a pairing in progress (exchange v3): only the machine nonce and the pairing
 *                                result answering this phone's own pair-confirm (ref = o.confirmN()) are handed on; no
 *                                state, no other result (hands-on review F1: a machine the owner did not confirm in his
 *                                terminal never becomes a console)
 *
 * Without `pairing`, the link runs only for a record whose pairing completed under exchange v3 (rec.pv 3, confirmed):
 * any other record is refused at start (onRefused code `unconfirmed`). A result envelope already handed on (its n) is not
 * handed on again (F4).
 */
export function createRelayLink(o) {
  const { api, rec } = o;
  const base = `/console/m/${rec.mbox}`;
  let cursor = o.cursor || '';
  let stateAt = 0, stopped = false, fails = 0, timer = null, wake = null;
  let waitS = Number.isFinite(o.waitS) ? Math.max(0, Math.min(POLL_WAIT_S, o.waitS)) : POLL_WAIT_S;
  let pauseMs = Math.max(0, Number(o.pauseMs) || 0);
  const pairing = { machine: rec.machine, device: rec.device };
  const status = (s) => o.onStatus?.(s);
  const live = rec.pv === PAIR_PV && rec.confirmed === true;
  const seenResults = new Set(Array.isArray(rec.seenResults) ? rec.seenResults : []);

  async function take(env, extra = {}) {
    // a stopped link hands nothing on and marks nothing seen: when the console switches machines (hands-on review v3 N1),
    // an answer still in flight on the old link is left for the link that follows it on that mailbox
    if (stopped) return;
    // a nonce only means something during a pairing; while pairing, only results are read (no state before it is done)
    if (env?.kind === 'pair-nonce') { if (o.pairing && o.onPairNonce) await o.onPairNonce(env); return; }
    if (o.pairing && env?.kind !== 'result') return;
    try {
      const m = await openFromMachine(pairing, env, { lastStateSeq: rec.lastStateSeq || 0, now: o.now?.() });
      if (stopped) return;
      if (m.kind === 'result') {
        if (seenResults.has(m.n)) return;
        if (o.pairing && !(m.body?.kind === 'pair' && typeof m.body.ref === 'string' && m.body.ref === o.confirmN?.())) return;
        seenResults.add(m.n);
        rec.seenResults = [...seenResults].slice(-50);
      }
      if (m.kind === 'state') { if (m.seq > (rec.lastStateSeq || 0)) { rec.lastStateSeq = m.seq; await o.saveSeq?.(m.seq); } }
      o.onEnv?.(m.kind === 'state' ? { ...m, online: extra.online } : m);
    } catch (e) { o.onRefused?.({ code: e.code || 'refused', message: e.message }); }
  }
  async function fetchState() {
    const r = await api(`${base}/state`);
    if (r?.env) await take(r.env, { online: r?.online === true });
    stateAt = Number(r?.received_at) || stateAt;
    return r;
  }
  const sleep = (ms) => new Promise((res) => { wake = res; timer = setTimeout(res, ms); });

  async function loop() {
    let first = true;
    while (!stopped) {
      try {
        if (first) { const r = await fetchState(); status({ relay: 'ok', online: Boolean(r?.online), stateAt }); first = false; }
        const q = `${base}/outbox?wait=${waitS}&state_after=${stateAt}${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`;
        const r = await api(q);
        if (stopped) return;
        for (const it of Array.isArray(r?.items) ? r.items : []) await take(it.env);
        if (typeof r?.cursor === 'string' && r.cursor) { cursor = r.cursor; o.saveCursor?.(cursor); }
        if (Number(r?.state_at) > stateAt) await fetchState();
        fails = 0;
        status({ relay: 'ok', online: Boolean(r?.online), stateAt });
        if (pauseMs > 0 && !stopped) await sleep(pauseMs);
      } catch (e) {
        if (stopped) return;
        if (e?.status === 404 && e?.code === 'pairing_gone') { stopped = true; o.onGone?.(); return; }
        fails++;
        status({ relay: e?.status === 401 || e?.code === 'no_telegram' || e?.code === 'auth_failed' ? 'auth' : 'down', online: null, stateAt, error: e?.message || String(e) });
        await sleep(BACKOFF[Math.min(fails - 1, BACKOFF.length - 1)]);
      }
    }
  }

  return {
    start() {
      if (!o.pairing && !live) { stopped = true; o.onRefused?.({ code: 'unconfirmed', message: 'This pairing was not completed with your terminal\'s code (pairing v3). Pair this phone again.' }); return; }
      stopped = false; loop();
    },
    stop() { stopped = true; clearTimeout(timer); wake?.(); },
    /** Retry now (the "Try again" button, coming back online). */
    poke() { fails = 0; clearTimeout(timer); wake?.(); },
    /** A paced watch: how long to wait per poll and to pause after it (a STOP sent from the watch asks for its answer sooner). */
    pace(p = {}) { if (Number.isFinite(p.waitS)) waitS = Math.max(0, Math.min(POLL_WAIT_S, p.waitS)); if (Number.isFinite(p.pauseMs)) pauseMs = Math.max(0, p.pauseMs); },
    async send(env) { const r = await api(`${base}/send`, { method: 'POST', body: { env } }); return r; },
    async forget() { try { await api(base, { method: 'DELETE' }); } catch (e) { if (e?.status !== 404) throw e; } },
    async refresh() { return fetchState(); },
  };
}

/** Relay reachability without a session (the "relay down" state). -> true | false */
export async function relayHealthy(fetchFn = globalThis.fetch) {
  try { const r = await fetchFn('/app-api/console/health', { cache: 'no-store' }); return r.ok; } catch { return false; }
}
