// Owner Console screen (Mini App "next", agent console-ui). The owner's phone as a remote for his own Leeway:
// pending approvals with the full summary, approve (hold + PIN, signed on this phone) or deny, the big STOP, today's
// spend against the limits, sessions, ledger status, history and this phone's pairings.
// Protocol: owner-console/PROTOCOL.md v1 with pairing string v2 and pairing exchange v3 (protocol.js): a code each way;
// this phone sends its PIN key, stores the pairing and goes live only after the owner typed the terminal's code into it. Relay: /app-api/console/* (link.js). Demo: demo.js.
// Leeway decides: this screen shows a decision as done only after Leeway's signed `ok` result (PROTOCOL 4.4).
import { support, parsePairing, isOldPairing, newKeys, makeCommit, openNonce, makeReveal, makeConfirm, terminalCodeOk, newPinSecret, fingerprintOf, newClock, noteStateClock, noteRttClock, clockOffset, makeDecision, makeStop, makePing, STALE_MS, CMD_TTL_MS, PIN_MIN, PIN_MAX, PAIR_PV, validPin, cleanLabel } from './protocol.js';
import { openKeystore, memoryKeystore, nextSeq, loadRecords } from './keystore.js';
import { createRelayLink } from './link.js';
import { createDemo, DEMO_PIN } from './demo.js';
import { DEMO_ROUTE, startLiveDemo, demoWatcher, sendCode, endDemo, demoRibbon, demoTerminal, timelineCard, summaryCard, demoOver, addDemoView } from './livedemo.js';
import { h, icon, usd, valueText, shortId, shortAddr, hhmm, ago, left, shown, holdable, swipeable, sheet, pinPad, reduced } from './ui.js';

// the live demo inside Telegram (screens/home/deeplink.js: startapp=console__live-demo -> #/console/live-demo)
export const LIVE_DEMO_LINK = 'https://t.me/LeewayProBot/app?startapp=console__live-demo';
export const meta = { id: 'console', title: 'Console', icon: 'console', order: 10, needs: [], tab: true, kicker: 'Owner console' };

// Home (screens/home/feed.js readConsoleSummary) reads { pending, at } from here and trusts it for 10 minutes
export const SUMMARY_KEY = 'lw:console:summary';
const STOP_FALLBACK = ['`leeway-mcp stop` in a terminal on that machine', '/stop in your Telegram owner chat'];
const OLD_PAIRING = 'This pairing string comes from an older leeway-mcp (pairing v1), which this console no longer accepts. Update leeway-mcp, then run `leeway-mcp console pair` again.';
const RESULT_TEXT = {
  ok: 'Done.', 'bad-signature': 'Your Leeway did not accept the signature.', 'unknown-device': 'Your Leeway does not know this phone. Pair it again.',
  revoked: 'This phone was revoked on your Leeway. Pair it again from your terminal.', expired: 'The request expired before your decision arrived.',
  replay: 'Your Leeway saw this command before and ignored the copy.', stopped: 'Spending is stopped: nothing is approved until you resume in your terminal.', 'not-found': 'Your Leeway has no such request.', 'not-pending': 'This request was already decided or has expired.',
  changed: 'The request changed after you saw it. Look at it again.', pin: 'Wrong PIN.', mode: 'This Leeway lets the phone deny and stop only.',
  cap: 'Above the console approval cap: approve it in your terminal.', team: 'Team approvals are on: vote with your own key in a terminal.',
  kind: 'The console never approves this kind of request.', 'no-owner-key': 'Your Leeway has no owner key: the console cannot approve.', refused: 'Your Leeway refused it.', internal: 'Your Leeway hit an error. Nothing was decided.',
};
const KIND_LABEL = { x402: 'x402 payment', tx: 'Transfer', swap: 'Swap', proxy_sign: 'Signature', proxy_mcp: 'MCP tool call', roster: 'Team change', bridge: 'Bridge', approve: 'Allowance' };

/** The pairing string from Telegram's start_param (initData is the raw signed string; the shell's startParam stops at 64). */
export function startParamOf(initData) {
  // pairing v2 (lc2_, 200 characters); an old lc1_ string is passed on too, so the screen can say to update leeway-mcp
  try { const v = new URLSearchParams(String(initData || '')).get('start_param'); return v && (/^lc2_[A-Za-z0-9_-]{196}$/.test(v) || /^lc1_[A-Za-z0-9_-]{218}$/.test(v)) ? v : ''; } catch { return ''; }
}

export function mount(root, ctx) {
  const tg = ctx?.tg || {};
  const sound = ctx?.sound || null;
  const store = ctx?.store || { get: (k, d) => d, set() {}, remove() {} };
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  // a new request: its chime with the warning haptic it always had (only the haptic without ctx.sound)
  const incoming = () => { if (sound) { try { sound.play('incoming', { haptic: 'warning' }); } catch { haptic('warning'); } } else haptic('warning'); };
  root.classList.add('scr-console');
  const scroll = h('div.cn-scroll');
  const layer = h('div.cn-layer');
  const toastEl = h('div.cn-toast', { role: 'status', 'aria-live': 'polite' });
  root.replaceChildren(scroll, layer, toastEl);

  const S = {
    mode: 'boot', // boot | unsupported | welcome | repair | pair | live | demo | gone | adddemo (the live demo next to an existing pairing)
    ks: null, rec: null, link: null, demo: null,
    state: null, stateAt: 0, status: { relay: 'unknown', online: null }, offline: globalThis.navigator?.onLine === false,
    cmds: new Map(), log: [], refused: null, stopCmd: null,
    clock: newClock(), // offset to Leeway's clock from signed samples (protocol.js clockOffset); commands use it for iat
    stack: [{ v: 'home' }], pair: null, relays: null, missing: [],
    tampered: [], oldRecs: [], // keystore records refused (F9) and records paired before exchange v3
    live: null, watch: null, // the live demo agent (livedemo.js): start state, status watcher
  };
  let alive = true, tick = null, toastT = 0;
  const view = () => S.stack[S.stack.length - 1];

  function toast(text, tone = '') {
    toastEl.textContent = text; toastEl.className = `cn-toast is-on${tone ? ` cn-toast--${tone}` : ''}`;
    clearTimeout(toastT); toastT = setTimeout(() => { toastEl.className = 'cn-toast'; }, 2600);
  }
  async function copyText(t) {
    try { if (tg.copy) { await tg.copy(t); } else await globalThis.navigator?.clipboard?.writeText(t); toast('Copied'); haptic('light'); } catch { toast('Could not copy'); }
  }

  /* ───────── navigation inside the screen ───────── */
  function go(v, opts = {}) { S.stack.push({ v, ...opts }); haptic('select'); render({ top: true }); }
  function back() {
    if (layer.querySelector('.cn-sheet:not(.is-out)')) { closeSheets(); return true; }
    if (S.stack.length > 1) { S.stack.pop(); render({ top: true }); return true; }
    if (S.mode === 'pair' && S.pair) { leavePair(); return true; }
    return false;
  }
  let sheets = [];
  const openSheet = (content, o = {}) => { const s = sheet(layer, content, { ...o, onClose: () => { sheets = sheets.filter((x) => x !== s); o.onClose?.(); syncBack(); } }); sheets.push(s); syncBack(); return s; };
  function closeSheets() { for (const s of [...sheets]) s.close(); }
  function syncBack() {
    const need = sheets.length > 0 || S.stack.length > 1 || (S.mode === 'pair' && Boolean(S.pair));
    try { tg.backButton?.(need ? () => back() : null); } catch { /* old shell */ }
  }

  /* ───────── boot ───────── */
  // ignoreRoute: after a demo ends or is declined the hash may still say #/console/live-demo; that must not start one again
  async function boot({ ignoreRoute = false } = {}) {
    const sup = await support().catch(() => ({ ok: false, missing: ['WebCrypto'] }));
    S.missing = sup.missing;
    const wcOk = !sup.missing.includes('WebCrypto P-256');
    S.ks = sup.ok ? await openKeystore() : null;
    if (!alive) return;
    const sub = ignoreRoute ? [] : ctx?.route?.sub || [];
    const fromLink = ignoreRoute ? null : startParamOf(tg.initData);
    if (sub[0] === 'demo' && wcOk) return startDemo();
    if (!S.ks) { S.mode = 'unsupported'; return render(); }
    // F9: a record whose ids are not its keys' hashes is refused; one paired before exchange v3 is not used live
    const { ok: loaded, old, bad } = await loadRecords(S.ks);
    S.tampered = bad; S.oldRecs = old;
    // a live demo machine whose time is over (the app was closed while it ran) is forgotten here; the owner's own
    // pairings always win over a demo one when nothing is marked active
    const over = (x) => x.demo && Number(x.demo.expiresAt) + 60_000 < Date.now();
    for (const r of loaded.filter(over)) { try { await S.ks.del(r.machineId); } catch { /* */ } if (store.get('active') === r.machineId) restoreActive(); }
    const recs = loaded.filter((x) => !over(x));
    const own = recs.filter((r) => !r.demo);
    const active = recs.find((r) => r.machineId === store.get('active')) || own[0] || recs[0] || null;
    if (sub[0] === DEMO_ROUTE && !tg.inTelegram) { S.mode = 'welcome'; render(); tryChoice(); return; }
    if (sub[0] === DEMO_ROUTE) {
      const demoRec = recs.find((r) => r.demo);
      if (demoRec) return startLive(demoRec);
      // already paired: the demo machine is ADDED, never a silent switch; ask first
      if (own.length) { S.rec = null; S.mode = 'adddemo'; S.addOwn = active && !active.demo ? active : own[0]; return render(); }
      return beginLiveDemo();
    }
    // F1: a pairing link while this phone has a console never switches it: the owner is asked first
    if (fromLink) return active ? offerAnother(fromLink, active) : beginPair(fromLink);
    if (active) return startLive(active);
    S.mode = old.length ? 'repair' : 'welcome'; render();
  }

  /* ───────── live ───────── */
  function startLive(rec) {
    stopLink();
    S.pair = null;
    S.rec = rec; S.mode = 'live'; S.demo = null; S.state = null; S.stack = [{ v: 'home' }];
    if (S.clockFor !== rec.machineId) { S.clock = newClock(); S.clockFor = rec.machineId; }
    store.set('active', rec.machineId);
    if (!rec.machineFp) fingerprintOf(rec.machine.signPub).then((fp) => { rec.machineFp = fp; render(); }).catch(() => {});
    // F4: the commands this phone sent and has no answer for yet survive a reload (only their answers confirm anything)
    S.cmds = new Map(); S.stopCmd = null;
    for (const c of Array.isArray(rec.out) ? rec.out : []) {
      if (!c || typeof c.n !== 'string' || !(Date.now() - Number(c.at) < OUT_MS)) continue;
      S.cmds.set(c.n, { ...c, status: 'sent' });
      if (c.kind === 'stop') S.stopCmd = { n: c.n, at: c.at, status: 'sent' };
    }
    S.link = createRelayLink({
      api: ctx.api, rec, cursor: store.get(`cursor-${rec.machineId}`, ''),
      saveCursor: (c) => store.set(`cursor-${rec.machineId}`, c),
      saveSeq: async () => { try { await S.ks.put(rec); } catch { /* the in-memory copy still refuses rollback */ } },
      onEnv, onStatus, onRefused, now: () => nowL(),
      onGone: () => { S.mode = 'gone'; render(); },
    });
    S.link.start();
    if (rec.demo) watchDemo();
    render();
  }
  /* ───────── the live demo agent (livedemo.js): a real Leeway paired like the owner's own ───────── */
  function watchDemo() {
    if (S.watch) return;
    let last = 0;
    S.watch = demoWatcher({ api: ctx.api, onUpdate: (v) => {
      if (S.pair?.live && v.device) S.pair.device = v.device;
      if (S.pair?.live && v.error?.code && v.endedAt) { S.pair.step = 'error'; S.pair.err = v.error.code === 'code_mismatch' ? 'The code did not match, so nothing was paired. Start the demo again.' : 'The demo agent stopped before the pairing finished. Start it again.'; }
      // a render at most every 400 ms (a burst of events), and never while a sheet (the PIN pad) is open
      const t = Date.now(); if (t - last < 400 || sheets.length) return; last = t; render();
    } });
    S.watch.start();
  }
  function stopWatch() { try { S.watch?.stop(); } catch { /* */ } S.watch = null; }
  async function beginLiveDemo() {
    if (S.live?.busy) return;
    stopLink(); stopWatch();
    const adding = S.mode === 'adddemo';
    S.live = { busy: true, error: '' }; if (!adding) S.mode = 'welcome'; render();
    try {
      const d = await startLiveDemo(ctx.api);
      if (!alive) return;
      S.live = { id: d.id, expiresAt: d.expiresAt, busy: false };
      // the machine this phone goes back to when the demo ends (its record is not touched meanwhile)
      const prev = S.addOwn?.machineId || (S.rec && !S.rec.demo ? S.rec.machineId : null) || store.get('active');
      if (prev) store.set('demo-prev', prev); else store.remove('demo-prev');
      S.addOwn = null;
      await beginPair(d.pairing);
      S.pair.live = { id: d.id, expiresAt: d.expiresAt }; S.pair.label = defaultLabel();
      watchDemo();
      render({ top: true });
    } catch (e) {
      S.live = { busy: false, error: e?.message || 'The demo agent did not start.' };
      if (e?.code === 'already') { boot(); return; }
      haptic('error'); if (!adding) S.mode = 'welcome'; render();
    }
  }
  function installOwn() { haptic('select'); stopWatch(); if (!ctx?.nav?.('#/setup')) location.hash = '#/setup'; }
  async function leaveDemo() {
    const btn = h('button.cn-btn.cn-btn--deny', { type: 'button', text: 'End the demo' });
    const s = openSheet(h('div.cn-confirm', null, h('h3', { text: 'End the demo now?' }), h('p', { text: 'The demo agent and its sandbox are deleted. You keep the summary.' }), btn), { label: 'End the demo' });
    btn.addEventListener('click', async () => { btn.disabled = true; await endDemo(ctx.api); s.close(); toast('Ending the demo…'); S.watch?.poll(); });
  }
  async function forgetDemoRec() { try { if (S.rec?.machineId) await S.ks.del(S.rec.machineId); } catch { /* gone */ } if (store.get('active') === S.rec?.machineId) restoreActive(); }
  // the demo ended: this phone's own machine (if it had one) is the active one again
  function restoreActive() { const prev = store.get('demo-prev'); store.remove('demo-prev'); if (prev) store.set('active', prev); else store.remove('active'); }
  function addDemo() {
    const r = S.addOwn;
    return addDemoView({ own: r ? { label: r.machineLabel || r.machine?.label || 'Your Leeway', id: shortId(r.machineId, 6) } : null, busy: Boolean(S.live?.busy), error: S.live?.error || '',
      onAdd: () => beginLiveDemo(), onBack: () => { const own = S.addOwn; S.addOwn = null; S.live = null; leaveDemoRoute(); if (own) startLive(own); else boot({ ignoreRoute: true }); } });
  }
  function leaveDemoRoute() { try { if (/live-demo/.test(location.hash)) history.replaceState(null, '', '#/console'); } catch { /* the shell's own router keeps its route */ }
  }
  async function startDemo() {
    stopLink();
    S.mode = 'demo'; S.state = null; S.stack = [{ v: 'home' }];
    render();
    try {
      const d = await createDemo({ onEnv, onStatus, onRefused, label: 'This phone' });
      if (!alive) return;
      S.demo = d; S.rec = d.rec; S.link = d.link; d.link.start();
    } catch (e) { S.mode = 'unsupported'; S.missing = ['WebCrypto P-256']; render(); }
  }
  function stopLink() { try { S.link?.stop(); } catch { /* already */ } S.link = null; }
  // the commands without an answer, kept on the record (F4): at most 20, for an hour
  const OUT_MS = 60 * 60_000;
  async function saveOut() {
    if (!S.rec || S.demo) return;
    S.rec.out = [...S.cmds.values()].filter((c) => (c.status === 'sending' || c.status === 'sent') && Date.now() - c.at < OUT_MS).slice(-20).map(({ n, at, iat, kind, id, decision }) => ({ n, at, iat, kind, id: id ?? null, decision: decision ?? null }));
    try { await S.ks.put(S.rec); } catch { /* memory copy */ }
  }
  function exitDemo() { stopLink(); S.demo = null; S.rec = null; S.state = null; S.cmds.clear(); S.log = []; S.stopCmd = null; boot(); }

  function onStatus(s) {
    const was = S.status;
    S.status = { ...S.status, ...s };
    if (s.arrived) { incoming(); toast('A new request is waiting for you', 'gold'); }
    if (was.relay !== S.status.relay || was.online !== S.status.online) render();
  }
  function publishSummary(pending) {
    try {
      if (pending == null) sessionStorage.removeItem(SUMMARY_KEY);
      else sessionStorage.setItem(SUMMARY_KEY, JSON.stringify({ pending: Math.min(999, pending), at: Date.now() }));
    } catch { /* storage off */ }
  }
  function onRefused(r) { S.refused = { ...r, at: Date.now() }; haptic('error'); render(); }
  function onEnv(m) {
    if (m.kind === 'state') {
      const before = new Set((S.state?.pending || []).map((a) => a.id));
      S.state = m.body; S.stateAt = Date.now();
      // the count only (no request, amount or payee) for Home's console card, this tab only; never from the demo
      if (S.mode === 'live') publishSummary((m.body?.pending || []).length);
      // only a state that came while the relay saw Leeway online is fresh enough to measure the clock offset with
      // F5: a sample only from a state newer than any before that came while the relay saw Leeway online (clockOffset
      // uses the median once 3 agree; answers to this phone's own commands count first)
      noteStateClock(S.clock, { generatedAt: m.body?.generated_at, arrivedAt: S.stateAt, seq: m.seq, online: m.online });
      // the Health screen (site/app/screens/health/bridge.js) mirrors the live state; a no-op where that screen is absent
      if (!S.demo && !S.rec?.demo) import('../health/bridge.js').then((b) => b.publishConsoleState(m.body)).catch(() => {});
      // the Agent Passport (screens/passport/bridge.js): the policy hash this machine reports, for the stale check
      if (!S.demo && !S.rec?.demo) import('../passport/bridge.js').then((b) => b.publishConsoleState(m.body, S.rec?.machine?.id)).catch(() => {});
      const fresh = (m.body?.pending || []).filter((a) => !before.has(a.id));
      if (before.size && fresh.length) { incoming(); toast(fresh.length > 1 ? `${fresh.length} new requests are waiting` : 'A new request is waiting for you', 'gold'); }
      render(); return;
    }
    if (m.kind === 'result') onResult(m.body, m);
  }
  function onResult(r, m = {}) {
    const c = S.cmds.get(r?.ref);
    // F4: only the answer to a command this phone sent and is waiting for confirms anything. Any other signed result (an
    // earlier answer the relay hands over again, a pairing result) is logged as such, without success styling
    if (!c || !(c.status === 'sending' || c.status === 'sent') || !(Date.now() - c.at < OUT_MS)) {
      if (r?.kind === 'stop' && S.stopCmd && S.stopCmd.n !== r?.ref && S.stopCmd.status !== 'ok') { S.stopCmd = { ...S.stopCmd, message: 'Not confirmed: check the terminal. An answer to an earlier STOP arrived, not to this one.' }; toast('STOP not confirmed: check the terminal', 'no'); }
      if (!(c && c.status === 'ok')) S.log.unshift({ at: Date.now(), kind: r?.kind, ok: false, code: 'earlier', message: 'An earlier answer from your Leeway, not to a command this phone is waiting for. It confirms nothing.', approval: null, cmd: null });
      render(); return;
    }
    // the round trip of this phone's own command bounds the clock offset (F5)
    if (c.local) noteRttClock(S.clock, { machineAt: m.iat, sentAt: c.at, arrivedAt: Date.now() });
    let res = r;
    if (!r?.ok && r?.code === 'replay') {
      // F8: Leeway had this command already (it may have restarted before answering): its outcome, read back from its ledger
      if (r.outcome && r.outcome.ok === true) res = { ...r, ...r.outcome, ok: true, message: r.message };
      else { c.status = 'sent'; c.message = r.message || 'Your Leeway already has this command; waiting for its answer.'; render(); return; }
    }
    // F5: a STOP answered "expired" (this phone's clock or offset is off) goes again at once, on the phone's own clock
    if (!res.ok && res.code === 'expired' && c.kind === 'stop' && !c.resent) { c.status = 'failed'; saveOut(); resendStop(c); return; }
    const text = res?.message || RESULT_TEXT[res?.code] || (res?.ok ? 'Done.' : 'Refused.');
    S.log.unshift({ at: Date.now(), kind: res?.kind, ok: Boolean(res?.ok), code: res?.code, message: text, approval: res?.approval || null, cmd: c });
    c.status = res.ok ? 'ok' : 'failed'; c.code = res.code; c.message = text;
    saveOut();
    if (res?.kind === 'stop' && S.stopCmd && S.stopCmd.n === r.ref) S.stopCmd = { ...S.stopCmd, status: res.ok ? 'ok' : 'failed', message: text, stop: res.stop || null };
    if (res?.ok && res.kind === 'ping') { haptic('success'); toast('Your Leeway answered: the whole path works', 'ok'); render(); return; }
    if (res?.ok) { haptic('success'); toast(res.kind === 'stop' ? 'Stopped. Confirmed by your Leeway.' : res.approval?.status === 'approved' ? 'Approved. Confirmed by your Leeway.' : res.approval?.status === 'denied' ? 'Denied. Confirmed by your Leeway.' : 'Confirmed by your Leeway', 'ok'); }
    else { haptic('error'); toast(text, 'no'); }
    if (c?.id && view().v === 'approval' && view().id === c.id && res.ok) S.stack.pop();
    render();
  }
  async function resendStop(old) {
    try {
      const c = await sendCmd((seq) => makeStop(pairingOf(), { reason: 'from the Owner Console', seq, iat: Date.now() }), { kind: 'stop', resent: true });
      S.stopCmd = { n: c.n, at: c.at, status: c.status === 'unsent' ? 'unsent' : 'sent', message: 'Sent again on this phone\'s own clock (the first one was refused as expired).' };
    } catch (e) { S.stopCmd = { status: 'unsent', message: e?.message || 'Could not sign.' }; }
    void old; render();
  }

  /* ───────── commands ───────── */
  async function sendCmd(build, meta) {
    const seq = S.demo ? ++S.rec.seq : await nextSeq(S.ks, S.rec);
    // iat on Leeway's clock (offset from its signed states), so a phone clock that is minutes off does not make every
    // command arrive "expired" or "issued in the future"
    const iat = nowL();
    const { env, n } = await build(seq, iat);
    const c = { n, at: Date.now(), iat: env.iat ?? iat, local: true, status: 'sending', ...meta };
    S.cmds.set(n, c);
    render();
    try { await S.link.send(env); c.status = 'sent'; }
    catch (e) { c.status = 'unsent'; c.message = e?.message || 'The relay did not take it.'; haptic('error'); }
    saveOut();
    render();
    return c;
  }
  const pairingOf = () => ({ machine: S.rec.machine, device: S.rec.device });
  const nowL = () => Date.now() + (S.demo ? 0 : clockOffset(S.clock));
  const cmdFor = (id) => [...S.cmds.values()].reverse().find((c) => c.id === id && (c.status === 'sending' || c.status === 'sent'));

  function approveFlow(a) {
    if (!a.can_approve || S.state?.console?.mode === 'deny-only') return toast(a.why_not ? shown(a.why_not, 160) : RESULT_TEXT.mode);
    if (S.state?.stop) return toast('Spending is stopped. Resume in your terminal first.');
    const sum = h('div.cn-sheet__sum', null,
      h('div.cn-sheet__amt.serif.gold', { text: valueText(a) }),
      h('div.cn-sheet__to', null, a.counterparty ? `to ${shortAddr(shown(a.counterparty, 100))}` : shown(a.summary, 90)),
      a.chain ? h('span.cn-chip', { text: a.chain }) : null);
    const pad = pinPad({
      title: 'Enter your device PIN', sub: S.demo ? `Demo PIN: ${DEMO_PIN}` : 'Your Leeway checks it. Five wrong PINs revoke this phone.', min: PIN_MIN, max: PIN_MAX, haptic,
      submit: async (pin) => {
        try {
          await sendCmd((seq, iat) => makeDecision(pairingOf(), { a, decision: 'approve', pin, useMin: Number(S.state?.console?.use_min) || 15, seq, iat }), { kind: 'decision', id: a.id, decision: 'approve' });
          s.close(); toast('Signed and sent. Waiting for your Leeway…', 'gold');
        } catch (e) { pad.error(e?.message || 'Could not sign.'); }
      },
    });
    const s = openSheet(h('div', null, sum, pad.el), { label: 'Approve with PIN' });
  }
  function denyFlow(a) {
    const btn = h('button.cn-btn.cn-btn--deny', { type: 'button' }, icon('x'), h('span', { text: 'Deny this request' }));
    const s = openSheet(h('div.cn-confirm', null,
      h('h3', { text: 'Deny it?' }), h('p', { text: `${valueText(a)} · ${shown(a.summary, 120)}` }),
      h('p.cn-mute', { text: 'Your agent is told no. A deny needs no PIN: it only takes permission away.' }), btn), { label: 'Deny' });
    btn.addEventListener('click', async () => { btn.disabled = true; haptic('medium'); try { await sendCmd((seq, iat) => makeDecision(pairingOf(), { a, decision: 'deny', seq, iat }), { kind: 'decision', id: a.id, decision: 'deny' }); toast('Sent. Waiting for your Leeway…', 'gold'); } catch (e) { toast(e?.message || 'Could not sign.', 'no'); } s.close(); });
  }
  function stopFlow() {
    const hold = h('button.cn-hold.cn-hold--stop', { type: 'button', 'aria-label': 'Hold to stop all spending' }, h('i.cn-hold__fill'), h('span.cn-hold__txt', null, icon('stop'), h('b', { text: 'Hold to stop' })));
    const s = openSheet(h('div.cn-confirm.cn-confirm--stop', null,
      h('div.cn-stopmark', null, icon('stop')),
      h('h3', { text: 'Stop all agent spending?' }),
      machineChip(),
      h('p', { text: 'Every payment, transfer, swap and signature on this Leeway is refused until you resume.' }),
      h('p.cn-mute', null, 'Resume only from your terminal: ', h('code', { text: 'leeway-mcp resume' }), '. The phone cannot resume.'),
      hold), { tone: 'stop', label: 'Stop all spending' });
    try { sound?.play('stopArm'); } catch { /* sound is optional */ }
    holdable(hold, {
      ms: 1200, haptic, voice: sound ? () => sound.hold('stopConfirm') : null,
      onDone: async () => {
        try {
          const c = await sendCmd((seq, iat) => makeStop(pairingOf(), { reason: 'from the Owner Console', seq, iat }), { kind: 'stop' });
          S.stopCmd = { n: c.n, at: c.at, status: c.status === 'unsent' ? 'unsent' : 'sent', message: c.message };
        } catch (e) { S.stopCmd = { status: 'unsent', message: e?.message || 'Could not sign.' }; }
        s.close(); render({ top: true });
      },
    });
  }

  /* ───────── pairing (exchange v3: a code each way) ───────── */
  // steps: code (paste or scan) -> check (the machine key, compared with the terminal; name this phone) -> sending ->
  // nonce -> confirm (show this phone's code; type the terminal's code) -> pin -> pin2 -> finishing (pair-confirm sent,
  // waiting for Leeway's answer to it) -> live. Nothing is stored and nothing secret is sent before the terminal's code
  // matched; the pairing becomes this phone's console only on Leeway's signed answer to the pair-confirm.
  async function beginPair(text) {
    const parsed = text ? await parsePairing(text) : null;
    S.mode = 'pair'; S.stack = [{ v: 'home' }];
    S.pair = { step: parsed ? 'check' : 'code', parsed, fp: parsed ? await fingerprintOf(parsed.machine.signPub) : '', err: text && !parsed ? pairErr(text) : '', label: defaultLabel(), tries: 0 };
    render({ top: true });
  }
  // a pairing link while a console exists (F1): "Add another machine?", with both machines named; never a silent switch
  async function offerAnother(text, active) {
    const parsed = await parsePairing(text);
    if (!parsed) { S.rec = active; return beginPair(text); }
    S.rec = active; S.mode = 'pair'; S.stack = [{ v: 'home' }];
    S.pair = { step: 'another', parsed, fp: await fingerprintOf(parsed.machine.signPub), label: defaultLabel(), tries: 0, err: '',
      current: { name: active.machineLabel || 'Your Leeway', fp: active.machineFp || await fingerprintOf(active.machine.signPub).catch(() => '') }, same: parsed.machine.id === active.machineId };
    render({ top: true });
  }
  // back out of a pairing: the console this phone had (if any) comes back, untouched
  function leavePair() {
    const l = S.link; if (S.pair?.waiting) { S.link = null; try { l?.stop(); } catch { /* */ } }
    // backing out of the live demo's pairing ends the demo; this phone's own machine (if any) is the active one again
    if (S.pair?.live) { S.pair = null; stopWatch(); endDemo(ctx.api); S.live = null; restoreActive(); leaveDemoRoute(); return boot({ ignoreRoute: true }); }
    S.pair = null;
    if (S.rec && !S.demo && !S.rec.demo) return startLive(S.rec);
    S.mode = S.rec ? (S.demo ? 'demo' : 'live') : (S.oldRecs.length ? 'repair' : 'welcome'); render({ top: true });
  }
  const pairErr = (text) => (isOldPairing(text) ? OLD_PAIRING : 'That is not a Leeway pairing string. Run `leeway-mcp console pair` and copy the whole line that starts with lc2_.');
  const defaultLabel = () => { const p = String(tg.platform || ''); return p === 'ios' ? 'iPhone' : p === 'android' || p === 'android_x' ? 'Android phone' : p ? 'Telegram' : 'This phone'; };
  function scanQr(onText) {
    const W = globalThis.Telegram?.WebApp;
    if (!W?.showScanQrPopup || !(W.isVersionAtLeast?.('6.4'))) return false;
    try {
      W.showScanQrPopup({ text: 'Scan the QR code that `leeway-mcp console pair` shows' }, (t) => { if (/lc[12]_/.test(String(t))) { onText(String(t)); return true; } return false; });
      return true;
    } catch { return false; }
  }
  /** Step 1: new device keys (and PIN secret), the commitment, the claim. Nothing is stored yet. */
  async function finishPair() {
    const p = S.pair;
    p.step = 'sending'; render();
    try {
      const device = await newKeys({ extractable: false });
      device.pinSecret = await newPinSecret();
      const { env, pending } = await makeCommit(device, p.parsed, { label: p.label });
      const r = await ctx.api('/console/pair/claim', { method: 'POST', body: { pair: p.parsed.pair, env } });
      if (!r || typeof r.mbox !== 'string') throw new Error('The relay did not open a mailbox.');
      const rec = { machineId: p.parsed.machine.id, machine: p.parsed.machine, device, mbox: r.mbox, seq: 1, lastStateSeq: 0, label: pending.label, machineLabel: p.live ? 'Leeway demo agent' : '', machineFp: p.fp, pairedAt: Date.now(), pv: PAIR_PV, confirmed: false, ...(p.live && { demo: { id: p.live.id, expiresAt: p.live.expiresAt } }) };
      p.step = 'nonce'; p.rec = rec; p.pending = pending;
      render();
      if (S.link && !S.demo) stopLink(); // the live link of the console this phone had: it comes back if the owner backs out
      startPairWait(rec, { parsed: p.parsed, pending });
    } catch (e) {
      p.step = 'error'; p.err = e?.code === 'pair_unknown' || e?.code === 'pair_claimed' ? e.message : e?.message || 'Pairing failed.';
      haptic('error'); render();
    }
  }
  /** Step 5 on the phone: the code the owner read in the terminal. Only the terminal's own code2 lets the pairing go on. */
  async function checkTerminalCode(typed) {
    const p = S.pair;
    if (!p?.rec || !p.pending?.nm) return false;
    if (await terminalCodeOk(p.rec.device, p.parsed, p.pending, typed)) { p.code2 = typed; p.code2Err = ''; p.step = 'pin'; haptic('success'); render({ top: true }); return true; }
    p.tries += 1; haptic('error');
    if (p.tries >= 5) { p.step = 'error'; p.err = 'Five codes did not match. Nothing was sent to that machine and nothing was stored. If your terminal showed no code, this pairing did not come from your Leeway.'; }
    else p.code2Err = 'That is not the code your terminal shows for this pairing. Nothing was sent. If your terminal shows no code, this pairing did not come from your Leeway: stop here.';
    render(); return false;
  }
  /** Step 6: the PIN, chosen now, and the pair-confirm with the PIN key. The answer to it (and only it) makes this a console. */
  async function sendConfirm(pin) {
    const p = S.pair;
    p.step = 'finishing'; render();
    try {
      const { env, n } = await makeConfirm(p.rec.device, p.parsed, p.pending, { code2: p.code2, pin, pinSecret: p.rec.device.pinSecret });
      p.confirmN = n; p.rec.seq = 3;
      await S.link.send(env);
    } catch (e) { p.step = 'error'; p.err = e?.message || 'Pairing failed.'; haptic('error'); render(); }
  }
  async function pairDone(rec) {
    rec.confirmed = true; rec.code = S.pair?.code || null;
    try { await S.ks.put(rec); } catch { /* the console still runs from memory this session */ }
    const l = S.link; S.link = null; l?.stop();
    haptic('success'); toast(rec.demo ? (store.get('demo-prev') ? 'Demo agent added. Your own Leeway stays paired.' : 'Paired with the demo agent.') : 'Paired. This phone is now a console of that Leeway.', 'ok');
    startLive(rec);
  }
  function startPairWait(rec, { parsed, pending } = {}) {
    // exchange v3: Leeway answers the commitment with its nonce (for this commitment only); then this phone reveals and
    // shows its code. The terminal then shows its own code, which the owner types here; only after that does the phone
    // send its PIN key (pair-confirm). Leeway's signed answer to that pair-confirm (and nothing else) completes it
    let revealed = false;
    S.pair.waiting = true;
    S.link = createRelayLink({
      api: ctx.api, rec, pairing: true, confirmN: () => S.pair?.confirmN ?? null,
      onPairNonce: async (env) => {
        if (revealed || !pending || !S.pair) return;
        let nm;
        try { nm = await openNonce(parsed, rec.device, env, pending); } catch (e) { onRefused({ code: e.code || 'pair', message: e.message }); return; }
        revealed = true;
        try {
          const rv = await makeReveal(rec.device, parsed, pending, nm);
          await S.link.send(rv.env);
          rec.seq = 2;
          S.pair.step = 'confirm'; S.pair.code = rv.code;
          haptic('success');
        } catch (e) { S.pair.step = 'error'; S.pair.err = e?.message || 'Pairing failed.'; haptic('error'); }
        render();
      },
      onStatus: () => {}, onRefused,
      onGone: () => { if (S.pair) { S.pair.step = 'error'; S.pair.err = 'The pairing was cancelled on your Leeway (or a code did not match). Run `leeway-mcp console pair` again.'; render(); } },
      onEnv: (m) => {
        if (m.kind !== 'result' || m.body?.kind !== 'pair' || !S.pair) return;
        if (m.body.ok) pairDone(rec);
        else { S.pair.step = 'error'; S.pair.err = m.body.message || 'Your Leeway refused the pairing.'; render(); }
      },
    });
    S.link.start();
  }

  /** Which machine this screen shows (F1): its name and the start of its key fingerprint, as the terminal prints it. */
  function machineChip() {
    if (!S.rec) return null;
    const name = S.state?.machine?.label || S.rec.machineLabel || (S.mode === 'demo' ? 'Demo Leeway' : 'Your Leeway');
    const fp = String(S.rec.machineFp || '').split(':').slice(0, 4).join(':');
    return h('div.cn-mchip', { 'aria-label': `Machine ${name}, key ${fp}` }, icon('shield'), h('span', { text: shown(name, 40) }), fp ? h('code', { text: fp }) : null);
  }

  /* ───────── renderers ───────── */
  function statusOf() {
    if (S.mode === 'demo') return { tone: 'demo', text: 'Demo' };
    if (S.offline) return { tone: 'off', text: 'You are offline' };
    if (S.status.relay === 'down') return { tone: 'off', text: 'Relay unreachable' };
    if (S.status.relay === 'auth') return { tone: 'off', text: 'Open from Telegram' };
    if (!S.state) return { tone: 'wait', text: 'Connecting' };
    const age = Date.now() - Number(S.state.generated_at || 0);
    if (S.status.online === false) return { tone: 'warn', text: `Leeway offline · ${ago(age)}` };
    if (age > STALE_MS) return { tone: 'warn', text: `Stale · ${ago(age)}` };
    return { tone: 'live', text: 'Live' };
  }
  function top() {
    const st = statusOf();
    const name = S.state?.machine?.label || S.rec?.machineLabel || (S.mode === 'demo' ? 'Demo Leeway' : 'Your Leeway');
    return h('header.cn-top', null,
      h('div.cn-top__row', null,
        h('div.cn-brand', null, icon('shield', 'cn-brand__ico'), h('span.cn-kicker', { text: 'Owner Console' })),
        h(`span.cn-pill.cn-pill--${st.tone}`, { role: 'status' }, h('i'), h('span', { text: st.text }))),
      h('h1.cn-title', null, h('span.serif.gold', { text: name }), S.state?.machine?.version && S.state.machine.version !== 'demo' ? h('span.cn-ver', { text: `v${String(S.state.machine.version).slice(0, 16)}` }) : null),
      S.rec?.machineFp ? h('div.cn-topfp.mono', { text: `key ${String(S.rec.machineFp).split(':').slice(0, 4).join(':')}` }) : null,
      S.rec?.demo && S.mode !== 'demo' ? demoRibbon({ expiresAt: S.rec.demo.expiresAt, onEnd: leaveDemo }) : null,
      S.mode === 'demo' ? h('div.cn-demo', null, h('b', { text: 'Demo' }), h('span', { text: 'A simulated Leeway on this phone. Nothing is real and nothing is sent.' }), h('button.cn-link', { type: 'button', text: 'Exit', on: { click: exitDemo } })) : null,
    );
  }
  function banners() {
    const out = [];
    if (S.tampered.length) out.push(h('div.cn-banner.cn-banner--no', null, icon('shield'), h('div', null, h('b', { text: 'A stored pairing was changed and is not used' }), h('p', { text: `Its ids do not match its keys (${shown(S.tampered[0].problem, 120)}). Something on this page's storage edited it. Forget it and pair again.` }))));
    if (S.refused && Date.now() - S.refused.at < 5 * 60_000) out.push(h('div.cn-banner.cn-banner--no', null, icon('shield'), h('div', null, h('b', { text: 'A message was refused' }), h('p', { text: S.refused.message }))));
    if (S.mode === 'live' && S.status.relay === 'down') out.push(h('div.cn-banner.cn-banner--off', null, icon('wifi'), h('div', null, h('b', { text: 'The relay does not answer' }), h('p', { text: 'Your Leeway keeps enforcing your limits on its own. Approvals wait on your machine, and your terminal still decides them.' }), h('button.cn-link', { type: 'button', text: 'Try again', on: { click: () => { S.link?.poke(); toast('Retrying…'); } } }))));
    else if (S.mode === 'live' && S.status.relay === 'auth') out.push(h('div.cn-banner.cn-banner--off', null, icon('key'), h('div', null, h('b', { text: 'Not signed in' }), h('p', { text: 'Open the Leeway app from Telegram to reach your console.' }))));
    else if (S.mode === 'live' && S.state && S.status.online === false) out.push(h('div.cn-banner.cn-banner--warn', null, icon('clock'), h('div', null, h('b', { text: 'Your Leeway is offline' }), h('p', { text: `Last seen ${ago(Date.now() - Number(S.state.generated_at || 0))}. What you see is that last state. A decision sent now counts only if your Leeway reads it within ${Math.round(CMD_TTL_MS / 60_000)} minutes.` }))));
    if (S.offline) out.push(h('div.cn-banner.cn-banner--off', null, icon('wifi'), h('div', null, h('b', { text: 'No internet on this phone' }), h('p', { text: 'Nothing can be sent until it is back.' }))));
    return out;
  }
  function stopBlock() {
    const st = S.state?.stop;
    const c = S.stopCmd;
    if (st) {
      return h('section.cn-stopped', null,
        h('div.cn-stopped__mark', null, icon('stop')),
        h('div', null, h('b', { text: 'Spending is stopped' }),
          h('p', { text: `Since ${hhmm(st.since)}${st.by ? ` · by ${shown(st.by, 40)}` : ''}${st.until ? ` · until ${hhmm(st.until)}` : ''}` }),
          st.reason ? h('p.cn-mute', { text: shown(st.reason, 200) }) : null,
          h('p.cn-mute', null, 'Resume from your terminal: ', h('code', { text: 'leeway-mcp resume' }))));
    }
    const pending = c && (c.status === 'sent' || c.status === 'sending' || c.status === 'unsent' || c.status === 'failed');
    // the machine is named once on the console home, in the header (name + key); the STOP sheet and approvals carry the chip
    return h('section.cn-stopwrap', null,
      pending ? h(`div.cn-banner.cn-banner--${c.status === 'sent' || c.status === 'sending' ? 'warn' : 'no'}`, null, icon('stop'), h('div', null,
        h('b', { text: c.status === 'sent' || c.status === 'sending' ? 'STOP sent, not confirmed yet' : 'STOP did not get through' }),
        h('p', { text: c.message ? c.message : 'Your Leeway confirms with a signed answer. Until then, to be sure:' }),
        h('ul.cn-fallback', null, STOP_FALLBACK.map((t) => h('li', { text: t }))))) : null,
      h('button.cn-stop', { type: 'button', on: { click: stopFlow }, 'aria-label': 'Stop all agent spending' },
        h('span.cn-stop__ring', null, icon('stop')),
        h('span.cn-stop__txt', null, h('b', { text: 'STOP' }), h('span', { text: 'all agent spending' }))));
  }
  function gauge(today) {
    const lim = Number(today?.daily_limit_usd), spent = Number(today?.spent_usd) || 0;
    const p = Number.isFinite(lim) && lim > 0 ? Math.min(1, spent / lim) : 0;
    return h('section.cn-card.cn-spend', { on: { click: () => go('budgets') }, role: 'button', tabindex: '0', 'aria-label': 'Budgets and sessions' },
      h('div.cn-card__row', null, h('span.cn-kicker', { text: 'Spent today' }), h('span.cn-mute.num', { text: `${Number(today?.count) || 0} payments` })),
      h('div.cn-spend__big', null, h('span.serif.gold.num', { text: usd(spent) }), Number.isFinite(lim) ? h('span.cn-spend__of.num', { text: `of ${usd(lim)}` }) : null),
      h('div.cn-gauge', { style: { '--p': String(p) }, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(lim || 0), 'aria-valuenow': String(spent) }, h('i')),
      h('div.cn-card__row.cn-mute', null,
        h('span.num', { text: Number.isFinite(Number(today?.left_usd)) ? `${usd(today.left_usd)} left today` : 'No daily limit set' }),
        Number.isFinite(Number(today?.per_tx_limit_usd)) ? h('span.num', { text: `${usd(today.per_tx_limit_usd)} per payment` }) : null));
  }
  function ring(a) {
    const total = Math.max(1, Date.parse(a.expires_at) - Date.parse(a.created_at));
    return h('span.cn-ring', { dataset: { exp: a.expires_at, total: String(total) }, 'aria-label': 'Time left' },
      h('svg', null), h('b.num', { text: left(Date.parse(a.expires_at) - Date.now()) }));
  }
  function approvalCard(a) {
    const c = cmdFor(a.id);
    const risk = a.details?.risk || (a.details?.warnings || [])[0];
    const card = h(`article.cn-appr${c ? '.is-waiting' : ''}${!a.can_approve ? '.is-denyonly' : ''}`, { tabindex: '0', role: 'button', 'aria-label': `${valueText(a)}: ${shown(a.summary, 80)}` },
      h('div.cn-appr__swipe.cn-appr__swipe--ok', { 'aria-hidden': 'true' }, icon('check'), h('span', { text: 'Review' })),
      h('div.cn-appr__swipe.cn-appr__swipe--no', { 'aria-hidden': 'true' }, h('span', { text: 'Deny' }), icon('x')),
      h('div.cn-appr__face', null,
        h('div.cn-appr__head', null,
          h('div', null, h('div.cn-appr__amt.serif.gold.num', { text: valueText(a) }),
            h('div.cn-appr__to', { text: a.counterparty ? `to ${shortAddr(shown(a.counterparty, 80))}` : (KIND_LABEL[a.kind] || shown(a.kind, 24)) })),
          ring(a)),
        h('p.cn-appr__sum', { text: shown(a.summary, 220) }),
        h('div.cn-chips', null,
          h('span.cn-chip', { text: KIND_LABEL[a.kind] || shown(a.kind, 24) }),
          a.chain ? h('span.cn-chip', { text: shown(a.chain, 32) }) : null,
          a.agent_name || a.agent_label ? h('span.cn-chip', null, icon('agent'), shown(a.agent_name || a.agent_label, 32)) : null,
          risk ? h('span.cn-chip.cn-chip--risk', { text: shown(risk, 48) }) : null),
        a.reasons?.length ? h('p.cn-appr__why', null, h('b', { text: 'Held: ' }), shown(a.reasons[0], 160)) : null,
        c ? h('div.cn-appr__wait', null, h('i.cn-spin'), h('span', { text: c.status === 'sending' ? 'Signing and sending…' : `${c.decision === 'approve' ? 'Approval' : 'Deny'} sent · waiting for your Leeway` })) : null,
        !a.can_approve ? h('p.cn-appr__note', { text: a.why_not ? `Deny only: ${shown(a.why_not, 140)}` : 'Deny only from the phone' }) : null));
    card.addEventListener('click', () => { if (card.dataset.swiped) return; go('approval', { id: a.id }); });
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter') go('approval', { id: a.id }); });
    swipeable(card, { haptic, onLeft: () => denyFlow(a), onRight: () => { go('approval', { id: a.id }); } });
    return card;
  }
  function inbox() {
    const list = S.state?.pending || [];
    const head = h('div.cn-sec__head', null, h('h2', null, 'Waiting for you', list.length ? h('span.cn-count.num', { text: String(list.length) }) : null), list.length ? h('span.cn-mute.cn-hint', { text: 'Swipe left to deny' }) : null);
    if (!S.state) return h('section.cn-sec', null, head, h('div.cn-skel'), h('div.cn-skel.cn-skel--short'));
    if (!list.length) return h('section.cn-sec', null, head, h('div.cn-empty', null, icon('shield', 'cn-empty__ico'), ...(['live', 'demo'].includes(statusOf().tone) ? [h('b', { text: 'Nothing is waiting' }), h('p', { text: 'When Leeway holds a payment for you, it shows up here.' })] : [h('b', { text: `Nothing waiting at ${hhmm(S.state.generated_at)}` }), h('p', { text: 'That was the last update. New requests show up once the link is back.' })])));
    return h('section.cn-sec', null, head, h('div.cn-inbox', null, list.map(approvalCard)));
  }
  function tiles() {
    const s = S.state;
    const tile = (ico, title, sub, v, tone = '') => h(`button.cn-tile${tone ? `.cn-tile--${tone}` : ''}`, { type: 'button', on: { click: () => go(v) } }, icon(ico), h('b', { text: title }), h('span', { text: sub }));
    const sess = s?.sessions?.length || 0;
    return h('section.cn-tiles', null,
      tile('budget', 'Budgets', s ? `${sess} ${sess === 1 ? 'session' : 'sessions'}` : '…', 'budgets'),
      tile('ledger', 'Ledger', !s ? '…' : s.ledger?.ok ? `Verified · ${Number(s.ledger.entries || 0).toLocaleString('en-US')}` : 'Does not verify', 'ledger', s && s.ledger && !s.ledger.ok ? 'no' : ''),
      tile('history', 'History', s ? `${(s.recent || []).length} recent` : '…', 'history'),
      tile('devices', 'This phone', S.rec?.label ? shown(S.rec.label, 24) : 'Pairing', 'devices'),
      insightsTile());
  }
  // the Insights screen (#/insights) reads the same paired record; the state carries `insights` only when the owner set
  // LEEWAY_CONSOLE_INSIGHTS=on on his Leeway, so the line says what the phone will find there
  function insightsTile() {
    const ins = S.state?.insights, paid = ins?.totals?.paid;
    const sub = !S.state ? '…' : paid ? `${Number(ins.days_window || 14)} days · ${Number(paid.count || 0)} paid · ${usd(paid.usd)}` : S.demo ? 'The last 14 days' : 'Off: set LEEWAY_CONSOLE_INSIGHTS=on on your Leeway';
    return h('button.cn-tile.cn-tile--wide', { type: 'button', on: { click: () => { haptic('select'); location.hash = '#/insights'; } } }, icon('insights'), h('b', { text: 'Insights' }), h('span', { text: sub }));
  }
  function home() {
    const s = S.state;
    return [top(), ...banners(),
      s?.console?.mode === 'deny-only' ? h('div.cn-banner.cn-banner--info', null, icon('shield'), h('div', null, h('b', { text: 'Deny and stop only' }), h('p', { text: 'This phone views, denies and stops; it does not approve. New pairings are deny-only. To approve from the phone, pair it again in your terminal with console pair --approve full.' }))) : null,
      s?.trust && s.trust.label !== 'confirmed' ? h('div.cn-banner.cn-banner--warn', null, icon('key'), h('div', null, h('b', { text: `Owner key: ${shown(s.trust.label, 30)}${s.trust.probation ? ' (probation)' : ''}` }), h('p', { text: 'Approvals from this phone count only within the limits in force.' }))) : null,
      stopBlock(), ...liveDemoBlocks('top'), inbox(), ...liveDemoBlocks('timeline'), s ? gauge(s.today) : h('div.cn-skel.cn-skel--tall'), tiles()];
  }
  // the demo's summary above the inbox (the held request stays in view), its timeline below it
  function liveDemoBlocks(where) {
    if (!S.rec?.demo || !S.watch) return [];
    const v = S.watch.view();
    if (where === 'top') return [v.summary ? summaryCard({ summary: v.summary, onInstall: installOwn }) : null];
    return [timelineCard({ events: v.events, phase: v.phase })];
  }

  /* detail: the lines every Leeway channel shows (content.js approvalLines) */
  function detail(id) {
    const a = (S.state?.pending || []).find((x) => x.id === id);
    if (!a) {
      const r = (S.state?.recent || []).find((x) => x.id === id);
      return [h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'Request' }), h('h2', { text: r ? `${shown(r.status, 20)}` : 'No longer pending' })),
        h('div.cn-empty', null, icon('clock', 'cn-empty__ico'), h('b', { text: r ? `This request is ${shown(r.status, 20)}` : 'This request is no longer pending' }), h('p', { text: r ? shown(r.summary, 200) : 'It was decided elsewhere or it expired.' }), h('button.cn-btn', { type: 'button', text: 'Back to the inbox', on: { click: back } }))];
    }
    const d = a.details || {};
    const row = (k, v, cls = '') => (v == null || v === '' ? null : h(`div.cn-line${cls}`, null, h('dt', { text: k }), h('dd', null, v)));
    const assets = (xs) => (xs || []).slice(0, 8).map((x) => `${shown(x.amount, 40)} ${shown(x.symbol, 24)} (${usd(x.value_usd)})`).join(', ') + ((xs || []).length > 8 ? `, +${xs.length - 8} more` : '');
    const sessLine = (a.sessions || []).slice(0, 3).map((x) => `${shortId(x.id, 6)}: ${usd(x.left_usd)} of ${usd(x.budget_usd)} left${Number.isFinite(x.payments_left) ? ` (${x.payments_left} payments left)` : ''}, max ${usd(x.per_payment_usd)} per payment, ends ${hhmm(x.expires_at)}`).join('; ');
    const c = cmdFor(a.id);
    const mode = S.state?.console?.mode;
    const canApprove = a.can_approve && mode !== 'deny-only' && !S.state?.stop;
    const hold = h('button.cn-hold', { type: 'button', disabled: !canApprove || Boolean(c), 'aria-label': `Hold to approve ${valueText(a)}` }, h('i.cn-hold__fill'), h('span.cn-hold__txt', null, icon('key'), h('b', { text: canApprove ? `Hold to approve ${valueText(a)}` : 'Approve in your terminal' })));
    if (canApprove && !c) holdable(hold, { ms: 800, haptic, voice: sound ? () => sound.hold('approve') : null, onDone: () => { approveFlow(a); setTimeout(() => hold.classList.remove('is-done'), 400); } });
    const deny = h('button.cn-btn.cn-btn--deny', { type: 'button', disabled: Boolean(c), on: { click: () => denyFlow(a) } }, icon('x'), h('span', { text: 'Deny' }));
    const tries = Number(S.state?.console?.pin_tries_left);
    return [
      h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'Leeway · approval needed' }), h('button.cn-idchip.mono', { type: 'button', text: shortId(a.id, 6), 'aria-label': 'Copy the request id', on: { click: () => copyText(a.id) } })),
      machineChip(),
      h('section.cn-hero', null,
        h('div.cn-hero__amt.serif.gold.num', { text: valueText(a) }),
        a.counterparty ? h('div.cn-hero__to', null, 'to ', h('code', { text: shown(a.counterparty, 100) })) : null,
        h('div.cn-hero__exp', null, ring(a), h('span', { text: `Expires ${hhmm(a.expires_at)}` }))),
      h('p.cn-summary', { text: shown(a.summary, 400) }),
      h('dl.cn-lines', null,
        row('Agent', a.agent_name || a.agent_id ? `${shown(a.agent_name || a.agent_id, 64)}${a.agent_id ? ` (${shown(a.agent_id, 64)})` : ''}` : a.agent_label ? shown(a.agent_label, 64) : null),
        row('Kind', KIND_LABEL[a.kind] ? `${KIND_LABEL[a.kind]} (${a.kind})` : shown(a.kind, 32)),
        row('Value', valueText(a)),
        row('Chain', a.chain ? h('code', { text: shown(a.chain, 32) }) : null),
        row('Out', d.out?.length ? assets(d.out) : null),
        row('In', d.in?.length ? assets(d.in) : null),
        row('Allowances', d.approvals?.length ? d.approvals.slice(0, 10).map((x) => shown(x, 160)).join('; ') : null),
        row('On-chain', d.onchain ? shown(d.onchain, 300) : null),
        row('Arguments', d.arguments ? h('code.cn-args', { text: shown(d.arguments, 600) }) : null),
        row('Risk', d.risk ? shown(d.risk, 250) : null, '.cn-line--risk'),
        row('Warnings', d.warnings?.length ? d.warnings.slice(0, 3).map((x) => shown(x, 160)).join('; ') : null, '.cn-line--risk'),
        row('Why held', a.reasons?.length ? h('ul', null, a.reasons.slice(0, 10).map((x) => h('li', { text: shown(x, 300) }))) : null),
        row('Sessions', sessLine ? `Not covered by your ${a.sessions.length > 1 ? 'sessions' : 'session'} for this merchant (see Why): ${sessLine}` : null),
        row('Merchant', a.session_host ? h('code', { text: shown(a.session_host, 80) }) : null),
        row('Expires', `${hhmm(a.expires_at)} (${new Date(a.expires_at).toISOString().slice(11, 16)} UTC) · ${left(Date.parse(a.expires_at) - Date.now())} left`)),
      a.truncated ? h('div.cn-banner.cn-banner--warn', null, icon('ledger'), h('div', null, h('b', { text: 'Details too long for the phone' }), h('p', { text: 'Your Leeway left the details out of this state. Read them in a terminal before you approve.' }))) : null,
      !a.can_approve && a.why_not ? h('div.cn-banner.cn-banner--info', null, icon('shield'), h('div', null, h('b', { text: 'The phone can only deny this one' }), h('p', { text: shown(a.why_not, 240) }))) : null,
      S.state?.stop ? h('div.cn-banner.cn-banner--no', null, icon('stop'), h('div', null, h('b', { text: 'Spending is stopped' }), h('p', { text: 'Nothing can be approved until you resume in your terminal. You can still deny.' }))) : null,
      c ? h('div.cn-banner.cn-banner--warn', null, h('i.cn-spin'), h('div', null, h('b', { text: `${c.decision === 'approve' ? 'Approval' : 'Deny'} sent, not confirmed yet` }), h('p', { text: 'It counts only when your Leeway answers. Signed on this phone at ' + hhmm(c.at) + '.' }))) : null,
      h('div.cn-actions', null, hold, deny),
      h('p.cn-foot', null, 'Approving signs the exact request (its parameters hash and what you see here) with this phone\'s key', Number.isFinite(tries) && tries < 5 ? ` · ${tries} PIN ${tries === 1 ? 'try' : 'tries'} left` : '', '. In a terminal: ',
        h('button.cn-code', { type: 'button', text: `leeway-mcp approvals ${shortId(a.id, 6)}`, on: { click: () => copyText(`leeway-mcp approvals ${a.id}`) } })),
    ];
  }
  function budgets() {
    const s = S.state; const t = s?.today || {};
    const stat = (k, v) => h('div.cn-stat', null, h('span', { text: k }), h('b.num', { text: v }));
    return [h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'Budgets and sessions' }), h('h2', { text: 'Today' })),
      s ? gauge(t) : h('div.cn-skel.cn-skel--tall'),
      h('div.cn-stats', null, stat('Daily limit', Number.isFinite(Number(t.daily_limit_usd)) ? usd(t.daily_limit_usd) : 'not set'), stat('Per payment', Number.isFinite(Number(t.per_tx_limit_usd)) ? usd(t.per_tx_limit_usd) : 'not set'), stat('Left today', Number.isFinite(Number(t.left_usd)) ? usd(t.left_usd) : '—'), stat('Payments', String(Number(t.count) || 0))),
      h('div.cn-sec__head', null, h('h2', { text: 'Budget sessions' })),
      !s?.sessions?.length ? h('div.cn-empty.cn-empty--small', null, h('p', { text: 'No budget session is running. Sessions are started at your Leeway, never from the console.' }))
        : h('div.cn-list', null, s.sessions.map((x) => {
          const p = Number(x.budget_usd) > 0 ? Math.max(0, Math.min(1, Number(x.left_usd) / Number(x.budget_usd))) : 0;
          return h('div.cn-card.cn-sess', null,
            h('div.cn-card__row', null, h('b', { text: (x.merchants || []).slice(0, 3).map((m) => shown(m, 48)).join(', ') || 'Any merchant' }), h('code.cn-mute', { text: shortId(x.id, 5) })),
            h('div.cn-gauge.cn-gauge--thin', { style: { '--p': String(p) } }, h('i')),
            h('div.cn-card__row.cn-mute', null, h('span.num', { text: `${usd(x.left_usd)} of ${usd(x.budget_usd)} left` }), h('span.num', { text: `max ${usd(x.per_payment_usd)} · ends ${hhmm(x.expires_at)}` })));
        })),
      h('p.cn-foot', { text: 'The console can see budgets but never change them: limits, sessions and grants are set at the machine.' })];
  }
  function ledger() {
    const s = S.state;
    const L = s?.ledger || {};
    const row = (k, v) => h('div.cn-line', null, h('dt', { text: k }), h('dd', null, v));
    return [h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'Ledger' }), h('h2', { text: L.ok ? 'Verifies' : s ? 'Does not verify' : '…' })),
      h(`section.cn-card.cn-ledger${L.ok ? '.is-ok' : '.is-no'}`, null, icon(L.ok ? 'check' : 'x', 'cn-ledger__ico'),
        h('div', null, h('b.num', { text: Number.isFinite(Number(L.entries)) ? `${Number(L.entries).toLocaleString('en-US')} entries` : '—' }), h('p', { text: L.ok ? 'The hash chain of every spend and decision checks out on your machine.' : shown(L.error || 'Your Leeway reported a ledger problem. Run `leeway-mcp ledger verify` in a terminal.', 240) }))),
      h('dl.cn-lines', null,
        row('Machine', h('code', { text: shortId(S.rec?.machine?.id, 6) })),
        row('Version', shown(s?.machine?.version || '—', 24)),
        row('Owner key', s?.trust ? `${shown(s.trust.label, 30)}${s.trust.probation ? ' (probation)' : ''}` : '—'),
        row('Console mode', s?.console ? `${s.console.mode === 'deny-only' ? 'deny and stop only' : 'approve, deny and stop'}${Number.isFinite(Number(s.console.approve_max_usd)) && s.console.approve_max_usd != null ? ` · cap ${usd(s.console.approve_max_usd)}` : ''}` : '—'),
        row('Use window', s?.console?.use_min ? `${s.console.use_min} min after approval` : '—'),
        row('State', s ? `#${S.rec?.lastStateSeq || 0} · made ${ago(Date.now() - Number(s.generated_at || 0))}` : '—')),
      h('p.cn-foot', { text: 'Every state is signed by your Leeway\'s key from the pairing. An older state than one already shown is refused.' })];
  }
  function history() {
    const s = S.state;
    const ST = { approved: 'ok', used: 'ok', denied: 'no', expired: 'mute' };
    const recent = (s?.recent || []).map((r) => h('div.cn-hist', null, h(`span.cn-dot.cn-dot--${ST[r.status] || 'mute'}`), h('div', null, h('b', { text: shown(r.summary, 140) }), h('span.cn-mute', { text: `${shown(r.status, 16)}${r.decided_by ? ` · ${shown(r.decided_by, 30)}` : ''} · ${shortId(r.id, 4)}` })), h('span.num', { text: usd(r.value_usd) })));
    const mine = S.log.slice(0, 30).map((l) => h('div.cn-hist', null, h(`span.cn-dot.cn-dot--${l.ok ? 'ok' : 'no'}`), h('div', null, h('b', { text: l.kind === 'stop' ? 'STOP' : l.approval ? `${l.approval.status || l.code} · ${shortId(l.approval.id, 4)}` : shown(l.code || l.kind, 30) }), h('span.cn-mute', { text: `${hhmm(l.at)} · ${shown(l.message, 120)}` }))));
    return [h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'History' }), h('h2', { text: 'Decisions' })),
      mine.length ? h('div.cn-sec__head', null, h('h2', { text: 'From this phone' })) : null, mine.length ? h('div.cn-list', null, mine) : null,
      h('div.cn-sec__head', null, h('h2', { text: 'Recent on your Leeway' })),
      recent.length ? h('div.cn-list', null, recent) : h('div.cn-empty.cn-empty--small', null, h('p', { text: s ? 'Nothing decided yet.' : 'Waiting for your Leeway…' }))];
  }
  function devices() {
    const r = S.rec;
    const row = (k, v) => h('div.cn-line', null, h('dt', { text: k }), h('dd', null, v));
    const forget = h('button.cn-btn.cn-btn--deny', { type: 'button', on: { click: forgetFlow } }, icon('x'), h('span', { text: S.mode === 'demo' ? 'Leave the demo' : 'Forget this pairing on this phone' }));
    if (S.mode !== 'demo' && S.relays == null) { S.relays = []; ctx.api?.('/console/pairings').then((x) => { S.relays = Array.isArray(x?.items) ? x.items : []; if (view().v === 'devices') render(); }).catch(() => { S.relays = []; }); }
    const relayInfo = (S.relays || []).find((x) => x.mbox === r?.mbox);
    return [h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'This phone' }), h('h2', { text: shown(r?.label || 'This phone', 40) })),
      h('section.cn-card.cn-dev', null, icon('devices', 'cn-dev__ico'), h('div', null,
        h('b', { text: 'Device key on this phone' }),
        h('p', { text: 'Created here and kept by the browser engine: it signs, it cannot be copied out. Your PIN is never stored.' }))),
      h('dl.cn-lines', null,
        row('Device', h('code', { text: shortId(r?.device?.id, 6) })),
        row('Paired with', h('code', { text: shortId(r?.machine?.id, 6) })),
        row('Machine key', r?.machineFp ? h('code', { text: r.machineFp }) : '—'),
        row('Paired', r?.pairedAt ? new Date(r.pairedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—'),
        row('Confirmation codes', r?.code ? h('code', { text: `${r.code}${r.code2 ? ` · ${r.code2}` : ''}` }) : '—'),
        relayInfo ? row('Relay', `${relayInfo.online ? 'Leeway connected' : 'Leeway not connected'}${relayInfo.last_state_at ? ` · last state ${ago(Date.now() - relayInfo.last_state_at)}` : ''}`) : null),
      h('p.cn-foot', null, 'To revoke this phone on your Leeway (its signatures stop counting at once): ', h('button.cn-code', { type: 'button', text: `leeway-mcp console revoke ${String(r?.device?.id || '').slice(0, 8)}`, on: { click: () => copyText(`leeway-mcp console revoke ${String(r?.device?.id || '').slice(0, 8)}`) } })),
      h('button.cn-btn', { type: 'button', on: { click: async () => { try { await sendCmd((seq, iat) => makePing(pairingOf(), { seq, iat }), { kind: 'ping' }); toast('Ping sent…'); } catch (e) { toast(e?.message || 'Could not send', 'no'); } } } }, icon('wifi'), h('span', { text: 'Check the connection' })),
      S.mode !== 'demo' ? h('button.cn-btn', { type: 'button', on: { click: () => beginPair('') } }, icon('scan'), h('span', { text: 'Pair another Leeway' })) : null,
      forget];
  }
  function forgetFlow() {
    if (S.mode === 'demo') { exitDemo(); return; }
    const btn = h('button.cn-btn.cn-btn--deny', { type: 'button', text: 'Forget it' });
    const s = openSheet(h('div.cn-confirm', null, h('h3', { text: 'Forget this pairing?' }), h('p', { text: 'The device key is deleted from this phone and the relay drops the mailbox. Your Leeway keeps its record until you run `leeway-mcp console revoke`.' }), btn), { label: 'Forget pairing' });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await S.link?.forget(); } catch { /* the local key goes anyway */ }
      stopLink();
      try { await S.ks.del(S.rec.machineId); } catch { /* gone */ }
      store.remove('active'); publishSummary(null); S.rec = null; S.state = null; S.stack = [{ v: 'home' }];
      s.close(); toast('Forgotten on this phone'); boot();
    });
  }

  function welcome() {
    const feat = (ico, b, p) => h('li.cn-feat', null, icon(ico), h('div', null, h('b', { text: b }), h('p', { text: p })));
    return [
      h('header.cn-top', null, h('div.cn-top__row', null, h('div.cn-brand', null, icon('shield', 'cn-brand__ico'), h('span.cn-kicker', { text: 'Owner Console' })))),
      h('section.cn-welcome', null,
        h('h1.cn-display', null, 'Your agents, ', h('span.serif.gold', { text: 'on a short leash.' })),
        h('p.cn-lede', { text: 'Approve or deny what Leeway holds for you, see today\'s spend, and stop everything with one hold. Leeway keeps running on your own machine; this phone only holds a key.' }),
        h('div.cn-preview', { 'aria-hidden': 'true' },
          h('div.cn-preview__card', null, h('span.serif.gold', { text: '$25.00' }), h('i'), h('i.cn-preview__short')),
          h('div.cn-preview__card.cn-preview__card--2', null, h('span.serif.gold', { text: '$12.00' }), h('i'), h('i.cn-preview__short'))),
        h('ul.cn-feats', null,
          feat('key', 'Signed on this phone', 'A key made here, kept non-extractable, plus your PIN. The relay carries only sealed messages.'),
          feat('shield', 'Your Leeway decides', 'It checks every decision against its own records. A tampered request is refused.'),
          feat('stop', 'STOP from anywhere', 'One hold freezes every spend on your Leeway. Resuming stays at your terminal.')),
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => beginPair('') } }, icon('scan'), h('span', { text: 'Pair with my Leeway' })),
          // one way in to try it (polish wave): the choice between the live demo and the sample opens from here
          h('button.cn-btn.cn-btn--live.cn-try', { type: 'button', disabled: Boolean(S.live?.busy), on: { click: tryChoice } }, S.live?.busy ? h('i.cn-spin') : icon('bolt'), h('span', { text: S.live?.busy ? 'Starting the demo agent…' : 'Try it now' }))),
        S.live?.error ? h('p.cn-mute.cn-try__err', { role: 'status', text: S.live.error }) : null),
    ];
  }
  /**
   * "Try it now": inside Telegram, a real Leeway for 20 minutes (the live demo) first and the sample (the offline preview)
   * second; outside Telegram the live demo cannot sign in, so its button opens it in Telegram (a t.me link to
   * #/console/live-demo) instead of ending on an error.
   */
  function tryChoice() {
    if (S.live?.busy) return;
    const inTg = Boolean(tg.inTelegram);
    const openTg = () => {
      haptic('light');
      try { if (tg.openTelegramLink?.(LIVE_DEMO_LINK) !== false) return; } catch { /* old shell */ }
      try { if (tg.openLink?.(LIVE_DEMO_LINK) !== false) return; } catch { /* */ }
      globalThis.open?.(LIVE_DEMO_LINK, '_blank', 'noopener');
    };
    const live = inTg
      ? h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => { s.close(); beginLiveDemo(); } } }, icon('agent'), h('span', { text: 'Run a real Leeway for 20 min' }))
      : h('button.cn-btn.cn-btn--gold', { type: 'button', 'data-link': LIVE_DEMO_LINK, on: { click: openTg } }, icon('agent'), h('span', { text: 'Open in Telegram' }));
    const sample = h('button.cn-btn.cn-try__sample', { type: 'button', on: { click: () => { s.close(); startDemo(); } } }, h('span', { text: 'or look at a sample' }));
    const s = openSheet(h('div.cn-confirm.cn-trysheet', null,
      h('h3', { text: inTg ? 'Run a real Leeway' : 'The live demo runs in Telegram' }),
      h('p', { text: inTg
        ? 'A real Leeway runs for you for 20 minutes. Its agent asks to pay: approve with your PIN, deny, or STOP it from this phone. No real money moves.'
        : 'There a real Leeway runs for you for 20 minutes: its agent asks to pay, you approve with your PIN or STOP it. Here you can look at a sample that runs in this page.' }),
      live, sample), { label: 'Try it now' });
  }
  function unsupported() {
    return [h('header.cn-top', null, h('div.cn-top__row', null, h('div.cn-brand', null, icon('shield', 'cn-brand__ico'), h('span.cn-kicker', { text: 'Owner Console' })))),
      h('div.cn-empty', null, icon('devices', 'cn-empty__ico'), h('b', { text: 'This Telegram can\'t hold a console key' }),
        h('p', { text: `It lacks ${S.missing.join(' and ') || 'what the console needs'}. Open the Leeway app in Telegram on an up-to-date phone. Your Leeway, the terminal and the Telegram owner chat work as before.` }),
        !S.missing.includes('WebCrypto P-256') ? h('button.cn-btn', { type: 'button', on: { click: startDemo } }, icon('bolt'), h('span', { text: 'Look at a sample' })) : null)];
  }
  function repair() {
    return [h('header.cn-top', null, h('div.cn-top__row', null, h('div.cn-brand', null, icon('shield', 'cn-brand__ico'), h('span.cn-kicker', { text: 'Owner Console' })))),
      ...banners(),
      h('div.cn-empty', null, icon('key', 'cn-empty__ico'), h('b', { text: 'Pair this phone again' }),
        h('p', { text: 'This phone was paired before pairing v3, which checks a code in both directions. The console no longer uses that pairing. Run `leeway-mcp console pair` on your machine and pair again; the old pairing is then replaced.' }),
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => beginPair('') } }, icon('scan'), h('span', { text: 'Pair again' })),
          h('button.cn-btn', { type: 'button', on: { click: async () => { for (const r of S.oldRecs) { try { await S.ks.del(r.machineId); } catch { /* */ } } S.oldRecs = []; boot(); } } }, h('span', { text: 'Forget the old pairing' }))))];
  }
  function gone() {
    if (S.rec?.demo) {
      if (store.get('demo-prev')) S.hadOwn = true;
      S.watch?.poll();
      forgetDemoRec();
      return demoOver({ watch: S.watch?.view(), onInstall: installOwn, backText: store.get('demo-prev') || S.hadOwn ? 'Back to your Leeway' : 'Back to the Console', onAgain: () => { const rec = S.rec; S.rec = null; S.state = null; stopWatch(); if (rec) beginLiveDemo(); }, onDone: () => { S.rec = null; S.state = null; S.hadOwn = false; stopWatch(); leaveDemoRoute(); boot({ ignoreRoute: true }); } });
    }
    return [top(), h('div.cn-empty', null, icon('x', 'cn-empty__ico'), h('b', { text: 'This pairing is gone' }),
      h('p', { text: 'The relay no longer has it: it was revoked on your Leeway or forgotten. Pair again with `leeway-mcp console pair`.' }),
      h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: async () => { try { await S.ks.del(S.rec.machineId); } catch { /* */ } S.rec = null; store.remove('active'); boot(); } } }, h('span', { text: 'Start over' })))];
  }
  function pairView() {
    const p = S.pair;
    const steps = ['code', 'check', 'nonce', 'confirm', 'pin', 'finishing'];
    const map = { error: 'code', another: 'code', sending: 'nonce', pin2: 'pin' };
    const at = Math.max(0, steps.indexOf(map[p.step] ?? p.step));
    const head = h('div.cn-pagehead', null, h('span.cn-kicker', { text: p.live ? 'Demo · pair with the Leeway demo agent' : 'Pair with your Leeway' }), h('div.cn-steps', { 'aria-hidden': 'true' }, steps.slice(1).map((_, i) => h(`i${i < at ? '.is-on' : ''}`))));
    const keyCard = (title) => h('section.cn-card.cn-pairm', null, icon('shield', 'cn-pairm__ico'), h('div', null, h('b', { text: title }), h('p', null, 'Machine key ', h('code.cn-fp', { text: p.fp || '…' }))));
    if (p.step === 'another') {
      return [head,
        h('h2.cn-h2', null, 'Add ', h('span.serif.gold', { text: 'another machine?' })),
        h('p.cn-lede', { text: p.same ? 'This pairing link is for the machine this phone already controls. Pairing again replaces this phone\'s key for it.' : 'This phone already is the console of a Leeway. A pairing link adds another machine; your current console stays as it is unless you finish pairing the new one.' }),
        h('section.cn-card.cn-pairm', null, icon('devices', 'cn-pairm__ico'), h('div', null, h('b', { text: `Now: ${shown(p.current?.name || 'Your Leeway', 40)}` }), h('p', null, 'Machine key ', h('code.cn-fp', { text: p.current?.fp || '…' })))),
        keyCard('The link names this machine'),
        h('div.cn-banner.cn-banner--warn', null, icon('key'), h('div', null, h('b', { text: 'Only if you started it yourself' }), h('p', { text: 'Go on only if you just ran `leeway-mcp console pair` on that machine and its terminal shows this key. A link someone sent you is not your Leeway.' }))),
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => { p.step = 'check'; haptic('select'); render({ top: true }); } } }, h('span', { text: 'Add this machine' })),
          h('button.cn-btn', { type: 'button', on: { click: leavePair } }, h('span', { text: 'Not now' })))];
    }
    if (p.step === 'code' || p.step === 'error') {
      const ta = h('textarea.cn-input', { rows: '4', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'lc2_…', 'aria-label': 'Pairing string' });
      const goOn = async () => { const parsed = await parsePairing(ta.value); if (!parsed) { p.err = pairErr(ta.value); p.step = 'error'; haptic('error'); render(); return; } p.parsed = parsed; p.fp = await fingerprintOf(parsed.machine.signPub); p.err = ''; p.tries = 0; p.step = 'check'; haptic('success'); render({ top: true }); };
      const canScan = Boolean(globalThis.Telegram?.WebApp?.showScanQrPopup);
      return [head,
        h('h2.cn-h2', null, 'Bring the code ', h('span.serif.gold', { text: 'from your terminal' })),
        h('ol.cn-howto', null,
          h('li', null, 'On your machine run ', h('code', { text: 'LEEWAY_CONSOLE=preview leeway-mcp console pair' })),
          h('li', { text: 'Open the link it prints in Telegram, scan its QR code, or paste the lc2_ line here.' })),
        p.err ? h('div.cn-banner.cn-banner--no', null, icon('x'), h('div', null, h('b', { text: 'Pairing did not work' }), h('p', { text: p.err }))) : null,
        ta,
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: goOn } }, h('span', { text: 'Continue' })),
          canScan ? h('button.cn-btn', { type: 'button', on: { click: () => scanQr((t) => { ta.value = t; goOn(); }) } }, icon('scan'), h('span', { text: 'Scan QR' })) : null),
        h('p.cn-foot', { text: 'The string carries only your Leeway\'s public keys, nothing secret. You then type a code from this phone into the terminal, and a code from the terminal into this phone. Only then does this phone send anything secret.' })];
    }
    if (p.step === 'check') {
      const label = h('input.cn-input.cn-input--line', { value: p.label, maxlength: '40', 'aria-label': 'Name of this phone', on: { input: (e) => { p.label = cleanLabel(e.target.value); } } });
      return [head,
        keyCard(p.live ? 'Leeway demo agent found' : 'Leeway found'),
        p.live
          ? h('p.cn-lede', { text: 'The demo agent\'s key, read from its pairing string. On your own machine you compare it with the key your terminal prints, and stop if they differ.' })
          : h('p.cn-lede', null, 'Your terminal printed ', h('code', { text: 'Pair your phone with this machine (key …)' }), '. The key must be the same. If it is not, or you did not just run it, stop here.'),
        h('label.cn-field', null, h('span', { text: 'Name this phone' }), label),
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => finishPair() } }, h('span', { text: p.live ? 'Continue' : 'The key matches' })),
          h('button.cn-btn', { type: 'button', on: { click: leavePair } }, h('span', { text: 'Cancel' })))];
    }
    if (p.step === 'sending') return [head, h('div.cn-empty', null, h('i.cn-spin.cn-spin--big'), h('b', { text: 'Making this phone\'s key…' }), h('p', { text: 'The key is created inside the browser engine and never leaves it. Then this phone commits to it with your Leeway.' }))];
    if (p.step === 'nonce') return [head, h('div.cn-empty', null, h('i.cn-spin.cn-spin--big'), h('b', { text: p.live ? 'Waiting for the demo Leeway…' : 'Waiting for your Leeway…' }), h('p', { text: p.live ? 'It answers your phone\'s commitment with its own random number, signed with its key.' : 'Your terminal answers within a few seconds. Keep `leeway-mcp console pair` running.' }))];
    if (p.step === 'confirm') {
      // what was typed survives a re-render (the live demo's status updates re-render this step)
      const inp = h('input.cn-input.cn-input--line.cn-input--code.mono', { value: p.code2Draft || '', maxlength: '11', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', placeholder: 'XXXXX-XXXXX', 'aria-label': 'The code your terminal shows', on: { input: (e) => { p.code2Draft = e.target.value; } } });
      const go = () => checkTerminalCode(inp.value);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      // the live demo: the demo machine's terminal is a box on this screen (livedemo.js); the visitor types the phone's
      // code into it, and it prints the demo machine's own code (status.machineCode) to type back into this phone
      const w = p.live ? S.watch?.view() : null;
      const machineCode = w?.machineCode || null;
      const term = p.live ? demoTerminal({ code: p.code, device: p.device, flow: w?.flow, machineCode, sent: p.sentCode, error: p.codeErr, onSubmit: async (c) => {
        p.sentCode = c; p.codeErr = ''; render();
        try { await sendCode(ctx.api, c); } catch (e) { p.codeErr = e?.message || 'The demo terminal did not take it.'; if (e?.code === 'bad_code') p.sentCode = null; haptic('error'); render(); }
      } }) : null;
      return [head,
        h('h2.cn-h2', null, '1 · Type this code ', h('span.serif.gold', { text: p.live ? 'into the demo terminal' : 'in your terminal' })),
        h('div.cn-bigcode.mono', { text: p.code, 'aria-label': `Confirmation code ${p.code.split('').join(' ')}` }),
        p.live ? h('section.cn-card.cn-pairm', null, icon('shield', 'cn-pairm__ico'), h('div', null, h('b', { text: 'Leeway demo agent' }), h('p', null, 'Machine key ', h('code.cn-fp', { text: p.fp || '…' }), ' · an added machine, for 20 minutes'))) : null,
        term,
        h('h2.cn-h2', null, '2 · Then type ', h('span.serif.gold', { text: p.live ? 'the demo terminal\'s code here' : 'the terminal\'s code here' })),
        h('p.cn-lede', { text: p.live ? 'Once your code matches, the demo terminal above prints its own code. Only that code lets this phone finish, exactly as with your own machine.' : 'Once your code matches, the terminal shows its own code. Only that code lets this phone finish: a pairing link from anyone else never gets one.' }),
        p.live && machineCode ? h('button.cn-link.cn-term__fill', { type: 'button', on: { click: () => { inp.value = machineCode; inp.focus(); } } }, 'Type the demo terminal\'s code for me') : null,
        p.code2Err ? h('div.cn-banner.cn-banner--no', null, icon('x'), h('div', null, h('b', { text: 'Not the terminal\'s code' }), h('p', { text: p.code2Err }))) : null,
        inp,
        h('div.cn-cta', null, h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: go } }, h('span', { text: 'Check the code' })), h('button.cn-btn', { type: 'button', on: { click: leavePair } }, h('span', { text: 'Cancel' })))];
    }
    if (p.step === 'pin' || p.step === 'pin2') {
      const first = p.step === 'pin';
      const pad = pinPad({
        title: first ? 'Choose a device PIN' : 'Type it again', sub: first ? `Both codes matched. ${PIN_MIN} to ${PIN_MAX} digits. Your Leeway checks it on every approval; it is never stored on this phone.` : 'To be sure.', haptic, submitText: 'Next',
        submit: async (pin) => {
          if (first) { p.pin1 = pin; p.step = 'pin2'; render(); return; }
          if (pin !== p.pin1) { p.pin1 = null; p.step = 'pin'; render(); toast('The PINs did not match. Choose it again.', 'no'); return; }
          if (!validPin(pin)) return;
          p.pin1 = null; await sendConfirm(pin);
        },
      });
      return [head, keyCard('Codes matched'), pad.el];
    }
    if (p.step === 'finishing') return [head, h('div.cn-empty', null, h('i.cn-spin.cn-spin--big'), h('b', { text: 'Finishing the pairing…' }), h('p', { text: p.live ? 'The demo Leeway signs the enrollment with its demo owner key. This phone becomes its console when it answers.' : 'Your terminal asks for your owner passphrase now. This phone becomes a console when your Leeway answers.' }))];
    return [head];
  }

  function render({ top: toTop = false } = {}) {
    if (!alive) return;
    const v = view();
    const keep = toTop ? 0 : scroll.scrollTop;
    let kids;
    if (S.mode === 'boot') kids = [h('div.cn-boot', null, h('i.cn-spin.cn-spin--big'))];
    else if (S.mode === 'unsupported') kids = unsupported();
    else if (S.mode === 'welcome') kids = welcome();
    else if (S.mode === 'adddemo') kids = addDemo();
    else if (S.mode === 'gone') kids = gone();
    else if (S.mode === 'repair') kids = repair();
    else if (S.mode === 'pair' && S.pair) kids = pairView();
    else if (v.v === 'approval') kids = detail(v.id);
    else if (v.v === 'budgets') kids = budgets();
    else if (v.v === 'ledger') kids = ledger();
    else if (v.v === 'history') kids = history();
    else if (v.v === 'devices') kids = devices();
    else kids = home();
    scroll.dataset.view = S.mode === 'live' || S.mode === 'demo' ? v.v : S.mode;
    // the live demo is labelled on every page, not only on the console's home
    if (S.rec?.demo && S.mode === 'live' && v.v !== 'home') kids = [demoRibbon({ expiresAt: S.rec.demo.expiresAt, onEnd: leaveDemo }), ...kids];
    const page = h('div.cn-page', null, kids);
    scroll.replaceChildren(page);
    scroll.scrollTop = keep;
    if (toTop && !reduced()) page.animate?.([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.22,1,.36,1)' });
    paintRings();
    syncBack();
    try { tg.mainButton?.({ show: false }); } catch { /* */ }
  }
  function paintRings() {
    const now = Date.now();
    let expired = false;
    for (const r of scroll.querySelectorAll('.cn-ring')) {
      const exp = Date.parse(r.dataset.exp), total = Number(r.dataset.total) || 1;
      const ms = exp - now; const p = Math.max(0, Math.min(1, ms / total));
      r.style.setProperty('--p', String(p));
      r.classList.toggle('is-late', ms < 120_000);
      const b = r.querySelector('b'); if (b) b.textContent = left(ms);
      if (ms <= 0) expired = true;
    }
    return expired;
  }
  tick = setInterval(() => { if (paintRings() && S.state) { S.state = { ...S.state, pending: S.state.pending.filter((a) => Date.parse(a.expires_at) > Date.now()) }; render(); } else if (S.state && view().v === 'home') { const pill = scroll.querySelector('.cn-pill span'); const st = statusOf(); if (pill && pill.textContent !== st.text) render(); } }, 1000);
  const onLine = () => { S.offline = false; S.link?.poke(); render(); };
  const offLine = () => { S.offline = true; render(); };
  addEventListener('online', onLine); addEventListener('offline', offLine);

  boot();
  return {
    unmount() {
      alive = false; clearInterval(tick); stopLink(); stopWatch(); closeSheets();
      removeEventListener('online', onLine); removeEventListener('offline', offLine);
      try { tg.backButton?.(null); tg.mainButton?.({ show: false }); } catch { /* */ }
      root.replaceChildren(); root.classList.remove('scr-console');
    },
    onRoute(route) { if (route?.sub?.[0] === 'demo' && S.mode !== 'demo') startDemo(); else if (route?.sub?.[0] === DEMO_ROUTE && !S.rec?.demo && !S.pair?.live && S.ks && S.mode !== 'adddemo') boot(); },
    show() { S.link?.poke(); render(); },
    // test hooks (dev/dev.html, browser shots): not used by the app
    _debug: { S, go, render, back, startDemo, beginPair, finishPair, checkTerminalCode, sendConfirm, onResult, beginLiveDemo },
  };
}
