// Owner Console screen (Mini App "next", agent console-ui). The owner's phone as a remote for his own Leeway:
// pending approvals with the full summary, approve (hold + PIN, signed on this phone) or deny, the big STOP, today's
// spend against the limits, sessions, ledger status, history and this phone's pairings.
// Protocol: owner-console/PROTOCOL.md v1 with pairing v2 (protocol.js). Relay: /app-api/console/* (link.js). Demo: demo.js.
// Leeway decides: this screen shows a decision as done only after Leeway's signed `ok` result (PROTOCOL 4.4).
import { support, parsePairing, isOldPairing, newKeys, makeCommit, openNonce, makeReveal, noteClock, makeDecision, makeStop, makePing, STALE_MS, CMD_TTL_MS, PIN_MIN, PIN_MAX, validPin, cleanLabel } from './protocol.js';
import { openKeystore, memoryKeystore, nextSeq } from './keystore.js';
import { createRelayLink } from './link.js';
import { createDemo, DEMO_PIN } from './demo.js';
import { DEMO_ROUTE, startLiveDemo, demoWatcher, sendCode, endDemo, demoRibbon, demoTerminal, timelineCard, summaryCard, demoOver, demoEntry, addDemoView } from './livedemo.js';
import { h, icon, usd, valueText, shortId, shortAddr, hhmm, ago, left, shown, holdable, swipeable, sheet, pinPad, reduced } from './ui.js';

export const meta = { id: 'console', title: 'Console', icon: 'console', order: 10, needs: [], tab: true, kicker: 'Owner console' };

// Home (screens/home/feed.js readConsoleSummary) reads { pending, at } from here and trusts it for 10 minutes
export const SUMMARY_KEY = 'lw:console:summary';
const STOP_FALLBACK = ['`leeway-mcp stop` in a terminal on that machine', '/stop in your Telegram owner chat'];
const OLD_PAIRING = 'This pairing string comes from an older leeway-mcp (pairing v1), which this console no longer accepts. Update leeway-mcp, then run `leeway-mcp console pair` again.';
const RESULT_TEXT = {
  ok: 'Done.', 'bad-signature': 'Your Leeway did not accept the signature.', 'unknown-device': 'Your Leeway does not know this phone. Pair it again.',
  revoked: 'This phone was revoked on your Leeway. Pair it again from your terminal.', expired: 'The request expired before your decision arrived.',
  replay: 'Your Leeway saw this command before and ignored the copy.', 'not-found': 'Your Leeway has no such request.', 'not-pending': 'This request was already decided or has expired.',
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
  const store = ctx?.store || { get: (k, d) => d, set() {}, remove() {} };
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  root.classList.add('scr-console');
  const scroll = h('div.cn-scroll');
  const layer = h('div.cn-layer');
  const toastEl = h('div.cn-toast', { role: 'status', 'aria-live': 'polite' });
  root.replaceChildren(scroll, layer, toastEl);

  const S = {
    mode: 'boot', // boot | unsupported | welcome | pair | live | demo | gone | adddemo (the live demo next to an existing pairing)
    ks: null, rec: null, link: null, demo: null,
    state: null, stateAt: 0, status: { relay: 'unknown', online: null }, offline: globalThis.navigator?.onLine === false,
    cmds: new Map(), log: [], refused: null, stopCmd: null,
    clock: null, // offset to Leeway's clock, from signed states (protocol.js noteClock); commands use it for iat
    stack: [{ v: 'home' }], pair: null, relays: null, missing: [],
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
    if (S.mode === 'pair' && S.pair) { S.pair = null; S.mode = S.rec ? (S.demo ? 'demo' : 'live') : 'welcome'; render({ top: true }); return true; }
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
    let recs = [];
    try { recs = await S.ks.list(); } catch { recs = []; }
    // a live demo machine whose time is over (the app was closed while it ran) is forgotten here; the owner's own
    // pairings always win over a demo one when nothing is marked active
    for (const r of recs.filter((x) => x.demo && Number(x.demo.expiresAt) + 60_000 < Date.now())) { try { await S.ks.del(r.machineId); } catch { /* */ } if (store.get('active') === r.machineId) restoreActive(); }
    recs = recs.filter((x) => !(x.demo && Number(x.demo.expiresAt) + 60_000 < Date.now()));
    const own = recs.filter((r) => !r.demo);
    const active = recs.find((r) => r.machineId === store.get('active')) || own[0] || recs[0] || null;
    if (sub[0] === DEMO_ROUTE) {
      const demoRec = recs.find((r) => r.demo);
      if (demoRec) return startLive(demoRec);
      // already paired: the demo machine is ADDED, never a silent switch; ask first
      if (own.length) { S.rec = null; S.mode = 'adddemo'; S.addOwn = active && !active.demo ? active : own[0]; return render(); }
      return beginLiveDemo();
    }
    if (fromLink) { S.rec = active; return beginPair(fromLink); }
    if (active) return startLive(active);
    S.mode = 'welcome'; render();
  }

  /* ───────── live ───────── */
  function startLive(rec) {
    stopLink();
    S.rec = rec; S.mode = 'live'; S.demo = null; S.state = null; S.stack = [{ v: 'home' }];
    store.set('active', rec.machineId);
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

  function exitDemo() { stopLink(); S.demo = null; S.rec = null; S.state = null; S.cmds.clear(); S.log = []; S.stopCmd = null; boot(); }

  function onStatus(s) {
    const was = S.status;
    S.status = { ...S.status, ...s };
    if (s.arrived) { haptic('warning'); toast('A new request is waiting for you', 'gold'); }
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
      if (m.online === true) S.clock = noteClock(S.clock, m.body?.generated_at, S.stateAt);
      // the Health screen (site/app/screens/health/bridge.js) mirrors the live state; a no-op where that screen is absent
      if (!S.demo && !S.rec?.demo) import('../health/bridge.js').then((b) => b.publishConsoleState(m.body)).catch(() => {});
      const fresh = (m.body?.pending || []).filter((a) => !before.has(a.id));
      if (before.size && fresh.length) { haptic('warning'); toast(fresh.length > 1 ? `${fresh.length} new requests are waiting` : 'A new request is waiting for you', 'gold'); }
      render(); return;
    }
    if (m.kind === 'result') onResult(m.body);
  }
  function onResult(r) {
    const c = S.cmds.get(r?.ref);
    // the first `ok` for a command stands: a copy the relay handed over twice gets `replay` from Leeway, and the same ok
    // result delivered again changes nothing (red team UI note)
    if (c && c.status === 'ok') return;
    // `replay` before any answer: Leeway has this command already (a re-sent STOP); its first answer is still to come
    if (c && !r?.ok && r?.code === 'replay') { c.status = 'sent'; c.message = 'Your Leeway already has this command; waiting for its answer.'; render(); return; }
    const text = r?.message || RESULT_TEXT[r?.code] || (r?.ok ? 'Done.' : 'Refused.');
    S.log.unshift({ at: Date.now(), kind: r?.kind, ok: Boolean(r?.ok), code: r?.code, message: text, approval: r?.approval || null, cmd: c || null });
    if (c) { c.status = r.ok ? 'ok' : 'failed'; c.code = r.code; c.message = text; }
    if (r?.kind === 'stop' && S.stopCmd && S.stopCmd.n === r.ref) S.stopCmd = { ...S.stopCmd, status: r.ok ? 'ok' : 'failed', message: text, stop: r.stop || null };
    if (r?.ok && r.kind === 'ping') { haptic('success'); toast('Your Leeway answered: the whole path works', 'ok'); render(); return; }
    if (r?.ok) { haptic('success'); toast(r.kind === 'stop' ? 'Stopped. Confirmed by your Leeway.' : r.approval?.status === 'approved' ? 'Approved. Confirmed by your Leeway.' : r.approval?.status === 'denied' ? 'Denied. Confirmed by your Leeway.' : 'Confirmed by your Leeway', 'ok'); }
    else { haptic('error'); toast(text, 'no'); }
    if (c?.id && view().v === 'approval' && view().id === c.id && r.ok) S.stack.pop();
    render();
  }

  /* ───────── commands ───────── */
  async function sendCmd(build, meta) {
    const seq = S.demo ? ++S.rec.seq : await nextSeq(S.ks, S.rec);
    // iat on Leeway's clock (offset from its signed states), so a phone clock that is minutes off does not make every
    // command arrive "expired" or "issued in the future"
    const { env, n } = await build(seq, nowL());
    const c = { n, at: Date.now(), status: 'sending', ...meta };
    S.cmds.set(n, c);
    render();
    try { await S.link.send(env); c.status = 'sent'; }
    catch (e) { c.status = 'unsent'; c.message = e?.message || 'The relay did not take it.'; haptic('error'); }
    render();
    return c;
  }
  const pairingOf = () => ({ machine: S.rec.machine, device: S.rec.device });
  const nowL = () => Date.now() + (S.demo ? 0 : S.clock ?? 0);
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
      h('p', { text: 'Every payment, transfer, swap and signature on this Leeway is refused until you resume.' }),
      h('p.cn-mute', null, 'Resume only from your terminal: ', h('code', { text: 'leeway-mcp resume' }), '. The phone cannot resume.'),
      hold), { tone: 'stop', label: 'Stop all spending' });
    holdable(hold, {
      ms: 1200, haptic,
      onDone: async () => {
        try {
          const c = await sendCmd((seq, iat) => makeStop(pairingOf(), { reason: 'from the Owner Console', seq, iat }), { kind: 'stop' });
          S.stopCmd = { n: c.n, at: c.at, status: c.status === 'unsent' ? 'unsent' : 'sent', message: c.message };
        } catch (e) { S.stopCmd = { status: 'unsent', message: e?.message || 'Could not sign.' }; }
        s.close(); render({ top: true });
      },
    });
  }

  /* ───────── pairing ───────── */
  async function beginPair(text) {
    const parsed = text ? await parsePairing(text) : null;
    S.mode = 'pair'; S.stack = [{ v: 'home' }];
    S.pair = { step: parsed ? 'pin' : 'code', parsed, err: text && !parsed ? pairErr(text) : '', label: defaultLabel() };
    render({ top: true });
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
  async function finishPair(pin) {
    const p = S.pair;
    p.step = 'sending'; render();
    try {
      // pairing v2: commit to this phone's keys first; the code exists only after Leeway's nonce for that commitment
      const device = await newKeys({ extractable: false });
      const { env, pending } = await makeCommit(device, p.parsed, { label: p.label, pin });
      const r = await ctx.api('/console/pair/claim', { method: 'POST', body: { pair: p.parsed.pair, env } });
      if (!r || typeof r.mbox !== 'string') throw new Error('The relay did not open a mailbox.');
      const rec = { machineId: p.parsed.machine.id, machine: p.parsed.machine, device, mbox: r.mbox, seq: 1, lastStateSeq: 0, label: pending.label, machineLabel: p.live ? 'Leeway demo agent' : '', pairedAt: Date.now(), ...(p.live && { demo: { id: p.live.id, expiresAt: p.live.expiresAt } }) };
      p.step = 'nonce'; p.rec = rec;
      render();
      startPairWait(rec, { parsed: p.parsed, pending });
    } catch (e) {
      p.step = 'error'; p.err = e?.code === 'pair_unknown' || e?.code === 'pair_claimed' ? e.message : e?.message || 'Pairing failed.';
      haptic('error'); render();
    }
  }
  function startPairWait(rec, { parsed, pending } = {}) {
    // pairing v2: Leeway first answers the commitment with its nonce (pair-nonce, for this commitment only); then this
    // phone reveals and shows the code. Leeway answers with result {kind: pair, ok} and the first state once the owner
    // typed the code in the terminal
    let revealed = false;
    S.link = createRelayLink({
      api: ctx.api, rec, saveSeq: async () => { try { await S.ks.put(rec); } catch { /* memory */ } },
      onPairNonce: async (env) => {
        if (revealed || !pending || !S.pair) return;
        let nm;
        try { nm = await openNonce(parsed, rec.device, env, pending); } catch (e) { onRefused({ code: e.code || 'pair', message: e.message }); return; }
        revealed = true;
        try {
          const rv = await makeReveal(rec.device, parsed, pending, nm);
          await S.link.send(rv.env);
          rec.seq = 2; rec.code = rv.code;
          await S.ks.put(rec);
          S.pair.step = 'confirm'; S.pair.code = rv.code;
          haptic('success');
        } catch (e) { S.pair.step = 'error'; S.pair.err = e?.message || 'Pairing failed.'; haptic('error'); }
        render();
      },
      onStatus: () => {}, onRefused,
      onGone: () => { if (S.pair) { S.pair.step = 'error'; S.pair.err = 'The pairing was cancelled on your Leeway (or the code did not match). Run `leeway-mcp console pair` again.'; render(); } },
      onEnv: (m) => {
        if (m.kind === 'result' && m.body?.kind === 'pair') {
          if (m.body.ok) { const l = S.link; S.link = null; l?.stop(); S.pair = null; haptic('success'); toast(rec.demo ? (store.get('demo-prev') ? 'Demo agent added. Your own Leeway stays paired.' : 'Paired with the demo agent.') : 'Paired. This phone is now your console.', 'ok'); startLive(rec); }
          else { S.pair.step = 'error'; S.pair.err = m.body.message || 'Your Leeway refused the pairing.'; render(); }
        } else if (m.kind === 'state' && S.pair) { S.pair.gotState = true; }
      },
    });
    S.link.start();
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
      S.rec?.demo && S.mode !== 'demo' ? demoRibbon({ expiresAt: S.rec.demo.expiresAt, onEnd: leaveDemo }) : null,
      S.mode === 'demo' ? h('div.cn-demo', null, h('b', { text: 'DEMO' }), h('span', { text: 'A simulated Leeway on this phone. Nothing is real and nothing is sent.' }), h('button.cn-link', { type: 'button', text: 'Exit', on: { click: exitDemo } })) : null,
    );
  }
  function banners() {
    const out = [];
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
    return h('section.cn-stopwrap', null,
      pending ? h(`div.cn-banner.cn-banner--${c.status === 'sent' || c.status === 'sending' ? 'warn' : 'no'}`, null, icon('stop'), h('div', null,
        h('b', { text: c.status === 'sent' || c.status === 'sending' ? 'STOP sent, not confirmed yet' : 'STOP did not get through' }),
        h('p', { text: c.message && c.status !== 'sent' ? c.message : 'Your Leeway confirms with a signed answer. Until then, to be sure:' }),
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
    if (canApprove && !c) holdable(hold, { ms: 800, haptic, onDone: () => { approveFlow(a); setTimeout(() => hold.classList.remove('is-done'), 400); } });
    const deny = h('button.cn-btn.cn-btn--deny', { type: 'button', disabled: Boolean(c), on: { click: () => denyFlow(a) } }, icon('x'), h('span', { text: 'Deny' }));
    const tries = Number(S.state?.console?.pin_tries_left);
    return [
      h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'Leeway · approval needed' }), h('button.cn-idchip.mono', { type: 'button', text: shortId(a.id, 6), 'aria-label': 'Copy the request id', on: { click: () => copyText(a.id) } })),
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
        row('Paired', r?.pairedAt ? new Date(r.pairedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—'),
        row('Confirmation code', r?.code ? h('code', { text: r.code }) : '—'),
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
          h('button.cn-btn', { type: 'button', on: { click: startDemo } }, icon('bolt'), h('span', { text: 'Offline preview' }))),
        demoEntry({ onStart: beginLiveDemo, busy: Boolean(S.live?.busy), error: S.live?.error || '' }),
        h('p.cn-foot', null, 'On your machine: ', h('code', { text: 'LEEWAY_CONSOLE=preview leeway-mcp console pair' }), '. Preview: off unless you turn it on.')),
    ];
  }
  function unsupported() {
    return [h('header.cn-top', null, h('div.cn-top__row', null, h('div.cn-brand', null, icon('shield', 'cn-brand__ico'), h('span.cn-kicker', { text: 'Owner Console' })))),
      h('div.cn-empty', null, icon('devices', 'cn-empty__ico'), h('b', { text: 'This Telegram can\'t hold a console key' }),
        h('p', { text: `It lacks ${S.missing.join(' and ') || 'what the console needs'}. Open the Leeway app in Telegram on an up-to-date phone. Your Leeway, the terminal and the Telegram owner chat work as before.` }),
        !S.missing.includes('WebCrypto P-256') ? h('button.cn-btn', { type: 'button', on: { click: startDemo } }, icon('bolt'), h('span', { text: 'Offline preview' })) : null)];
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
    const steps = ['code', 'pin', 'pin2', 'sending', 'nonce', 'confirm'];
    const at = Math.max(0, steps.indexOf(p.step === 'error' ? 'code' : p.step));
    const head = h('div.cn-pagehead', null, h('span.cn-kicker', { text: p.live ? 'DEMO · pair with the Leeway demo agent' : 'Pair with your Leeway' }), h('div.cn-steps', { 'aria-hidden': 'true' }, [0, 1, 2, 3].map((i) => h(`i${i <= Math.min(3, at === 2 ? 1 : at > 2 ? at - 1 : at) ? '.is-on' : ''}`))));
    if (p.step === 'code' || p.step === 'error') {
      const ta = h('textarea.cn-input', { rows: '4', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'lc2_…', 'aria-label': 'Pairing string' });
      const goOn = async () => { const parsed = await parsePairing(ta.value); if (!parsed) { p.err = pairErr(ta.value); p.step = 'error'; haptic('error'); render(); return; } p.parsed = parsed; p.err = ''; p.step = 'pin'; haptic('success'); render({ top: true }); };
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
        h('p.cn-foot', { text: 'The string carries only your Leeway\'s public keys, nothing secret. At the end you type a code from this screen into the terminal: it comes from random numbers both sides fix in turn, so a relay in the middle cannot pair itself.' })];
    }
    if (p.step === 'pin' || p.step === 'pin2') {
      const first = p.step === 'pin';
      const label = h('input.cn-input.cn-input--line', { value: p.label, maxlength: '40', 'aria-label': 'Name of this phone', on: { input: (e) => { p.label = cleanLabel(e.target.value); } } });
      const pad = pinPad({
        title: first ? 'Choose a device PIN' : 'Type it again', sub: first ? `${PIN_MIN} to ${PIN_MAX} digits. Your Leeway checks it on every approval; it is never stored on this phone.` : 'To be sure.', haptic, submitText: 'Next',
        submit: async (pin) => {
          if (first) { p.pin1 = pin; p.step = 'pin2'; render(); return; }
          if (pin !== p.pin1) { p.pin1 = null; p.step = 'pin'; render(); toast('The PINs did not match. Choose it again.', 'no'); return; }
          if (!validPin(pin)) return;
          p.pin1 = null; await finishPair(pin);
        },
      });
      return [head,
        h('section.cn-card.cn-pairm', null, icon('shield', 'cn-pairm__ico'), h('div', null, h('b', { text: p.live ? 'Leeway demo agent found' : 'Leeway found' }), h('p', null, 'Machine ', h('code', { text: shortId(p.parsed.machine.id, 6) })))),
        first ? h('label.cn-field', null, h('span', { text: 'Name this phone' }), label) : null,
        pad.el];
    }
    if (p.step === 'sending') return [head, h('div.cn-empty', null, h('i.cn-spin.cn-spin--big'), h('b', { text: 'Making this phone\'s key…' }), h('p', { text: 'The key is created inside the browser engine and never leaves it. Then this phone commits to it with your Leeway.' }))];
    if (p.step === 'nonce') return [head, h('div.cn-empty', null, h('i.cn-spin.cn-spin--big'), h('b', { text: p.live ? 'Waiting for the demo Leeway…' : 'Waiting for your Leeway…' }), h('p', { text: p.live ? 'It answers your phone\'s commitment with its own random number, signed with its key.' : 'Your terminal answers within a few seconds. Keep `leeway-mcp console pair` running.' }))];
    if (p.step === 'confirm' && p.live) {
      return [head,
        h('h2.cn-h2', null, 'Type this code ', h('span.serif.gold', { text: 'into the demo terminal' })),
        h('div.cn-bigcode.mono', { text: p.code, 'aria-label': `Confirmation code ${p.code.split('').join(' ')}` }),
        h('section.cn-card.cn-pairm', null, icon('shield', 'cn-pairm__ico'), h('div', null, h('b', { text: 'Leeway demo agent' }), h('p', null, 'Machine ', h('code', { text: shortId(p.parsed.machine.id, 6) }), ' · an added machine, for 20 minutes'))),
        demoTerminal({ code: p.code, device: p.device, flow: S.watch?.view().flow, machineCode: S.watch?.view().machineCode, sent: p.sentCode, error: p.codeErr, onSubmit: async (c) => {
          p.sentCode = c; p.codeErr = ''; render();
          try { await sendCode(ctx.api, c); } catch (e) { p.codeErr = e?.message || 'The demo terminal did not take it.'; if (e?.code === 'bad_code') p.sentCode = null; haptic('error'); render(); }
        } }),
        h('div.cn-empty.cn-empty--small', null, h('i.cn-spin'), h('p', { text: 'Waiting for the demo Leeway to confirm…' }))];
    }
    if (p.step === 'confirm') {
      return [head,
        h('h2.cn-h2', null, 'Type this code ', h('span.serif.gold', { text: 'in your terminal' })),
        h('div.cn-bigcode.mono', { text: p.code, 'aria-label': `Confirmation code ${p.code.split('').join(' ')}` }),
        h('p.cn-lede', { text: 'Your terminal asks for it, then for your owner passphrase. If its code does not match, nothing is paired.' }),
        h('div.cn-empty.cn-empty--small', null, h('i.cn-spin'), h('p', { text: 'Waiting for your Leeway to confirm…' }))];
    }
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
    _debug: { S, go, render, back, startDemo, beginLiveDemo },
  };
}
