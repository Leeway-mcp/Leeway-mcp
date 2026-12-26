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
import { liveDemoOn } from './demo-on.js';
import { DEMO_ROUTE, startLiveDemo, demoWatcher, sendCode, endDemo, demoRibbon, demoTerminal, timelineCard, summaryCard, demoOver, addDemoView } from './livedemo.js';
import { h, icon, usd, valueText, shortId, shortAddr, hhmm, ago, left, shown, holdable, swipeable, sheet, pinPad, reduced } from './ui.js';
import { pickActive, sortPending, pendingCount, machineName, fpShort, summaryOf, PAIR_NONCE_MS, PAIR_CONFIRM_MS, WATCH_MS, WATCH_STOP_MS } from './machines.js';
import { NEEDS_CONSOLE, CONSOLE_PAIR_NOTE, SINCE_ON_NPM } from '../../core/versions.js';

// the live demo inside Telegram (screens/home/deeplink.js: startapp=console__live-demo -> #/console/live-demo)
export const LIVE_DEMO_LINK = 'https://t.me/LeewayProBot/app?startapp=console__live-demo';
// pairing outside Telegram opens the app there, on the pairing step (setup's Phone step uses the same link)
export const PAIR_LINK = 'https://t.me/LeewayProBot/app?startapp=console__pair';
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
// engine text on the phone without setting names: "(LEEWAY_CONSOLE_APPROVE_MAX_USD)" is for the terminal, not the owner
export const plainEngine = (t) => String(t ?? '').replace(/\s*\((?:set )?LEEWAY_[A-Z0-9_]+(?:=[^)]*)?\)/g, '').replace(/\bconsole approval cap\b/g, 'phone approval cap');
// "Pay 4 USDC to ..." / "Pay $4 USDC" read as "Pay $4 (USDC) ..." (dollar stablecoins only); "x402 exact on base, pay-to 0x..."
// as "Paid on base to 0x12...ab". The raw line stays under Details.
export const plainSummary = (t) => plainEngine(t).replace(/\bPay \$?(\d+(?:\.\d+)?) (USDC|USDT|DAI|PYUSD|USDG)\b/g, (m, n, sym) => `Pay $${n} (${sym})`);
export const plainOnchain = (t) => { const m = /^x402 \S+ on ([\w-]+), pay-to (0x[0-9a-fA-F]{6,})/.exec(String(t ?? '')); return m ? `Paid on ${m[1]} to ${m[2].slice(0, 6)}\u2026${m[2].slice(-4)}` : plainEngine(t); };
const KIND_LABEL = { x402: 'Paid API call', tx: 'Transfer', swap: 'Swap', proxy_sign: 'Signature', proxy_mcp: 'MCP tool call', roster: 'Team change', bridge: 'Bridge', approve: 'Allowance' };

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
    // hands-on review v3 N1: every pairing of this phone (S.rec is the one shown); the others are watched at a slow pace
    // (S.others: machineId -> watch), each with its state and its STOP, so a STOP reaches every paired machine from home
    recs: [], others: new Map(), clocks: new Map(),
    pairLink: null, // the link of a pairing in progress; the console's own link keeps running beside it (N3)
  };
  // test hooks may shorten the pairing waits (dev.html ?pairwait=); the app uses the defaults
  const T_NONCE = Number(ctx?.timing?.pairNonceMs) > 0 ? Number(ctx.timing.pairNonceMs) : PAIR_NONCE_MS;
  const T_CONFIRM = Number(ctx?.timing?.pairConfirmMs) > 0 ? Number(ctx.timing.pairConfirmMs) : PAIR_CONFIRM_MS;
  let alive = true, tick = null, toastT = 0;
  const view = () => S.stack[S.stack.length - 1];
  // whether the live demo agent is on (demo-on.js: the crew service's /app-api/demo/health). Asked inside Telegram only
  // (outside there is no sign-in to ask with), at most once a minute; "Try it now" offers the live demo only when it is on
  let demoAsk = null;
  function demoOn() {
    if (!tg.inTelegram) return Promise.resolve(false);
    if (!demoAsk || Date.now() - demoAsk.at > 60_000) demoAsk = { at: Date.now(), p: liveDemoOn(ctx.api) };
    return demoAsk.p;
  }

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
    stopWatches(); endPairLink(); clearPairTimer();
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
    // pairings always win over a demo one when nothing is marked active this session
    const over = (x) => x.demo && Number(x.demo.expiresAt) + 60_000 < Date.now();
    for (const r of loaded.filter(over)) { try { await S.ks.del(r.machineId); } catch { /* */ } if (store.get('active') === r.machineId) restoreActive(); }
    const recs = loaded.filter((x) => !over(x));
    S.recs = recs;
    const own = recs.filter((r) => !r.demo);
    // N1: the machine the owner chose last (kept with its pairing in IndexedDB), not whichever record sorts first
    const active = pickActive(recs.filter((r) => !r.demo || r.machineId === store.get('active')), store.get('active')) || pickActive(recs);
    if (sub[0] === DEMO_ROUTE && !tg.inTelegram) { S.mode = 'welcome'; render(); tryChoice(); return; }
    if (sub[0] === DEMO_ROUTE) {
      const demoRec = recs.find((r) => r.demo);
      if (demoRec) return startLive(demoRec);
    }
    // the live demo is off (or does not answer): #/console/live-demo opens the offline sample instead of a screen that
    // can only say so; a phone with its own pairing just shows its console
    const demoNow = sub[0] === DEMO_ROUTE ? await demoOn() : false;
    if (!alive) return;
    if (sub[0] === DEMO_ROUTE && !demoNow) {
      leaveDemoRoute();
      if (!own.length && wcOk) return startDemo();
    } else if (sub[0] === DEMO_ROUTE) {
      // already paired: the demo machine is ADDED, never a silent switch; ask first
      if (own.length) { S.rec = null; S.mode = 'adddemo'; S.addOwn = active && !active.demo ? active : pickActive(own); return render(); }
      return beginLiveDemo();
    }
    if (active) startLive(active);
    // F1: a pairing link while this phone has a console never switches it: the owner is asked first, and the console
    // keeps running meanwhile (N3)
    if (fromLink) return active ? offerAnother(fromLink, active) : beginPair(fromLink);
    // #/console/pair (Setup's last step, review 18ba F10): straight to the pairing, inside Telegram and with no console yet
    if (!active && sub[0] === 'pair' && tg.inTelegram) return beginPair('');
    if (!active) { S.mode = old.length ? 'repair' : 'welcome'; render(); demoOn(); } // asked now: the welcome's "Try it now" needs it
  }

  /* ───────── live ───────── */
  function startLive(rec) {
    stopLink();
    endPairLink(); clearPairTimer();
    S.pair = null;
    // a machine watched until now: its last verified state shows at once, and its watch makes way for the full link
    const w = S.others.get(rec.machineId); stopWatch(rec.machineId);
    S.rec = rec; S.mode = 'live'; S.demo = null; S.state = w?.rec === rec ? w.state : null; S.stateAt = w?.rec === rec ? w.stateAt : 0; S.stack = [{ v: 'home' }];
    S.status = { relay: 'unknown', online: w?.rec === rec ? w.status.online : null }; S.refused = null;
    if (!S.clocks.has(rec.machineId)) S.clocks.set(rec.machineId, newClock());
    if (S.clockFor !== rec.machineId) S.log = []; // "From this phone" lists what was sent to the machine shown
    S.clock = S.clocks.get(rec.machineId); S.clockFor = rec.machineId;
    store.set('active', rec.machineId);
    // N1: the choice survives a new session (Telegram drops the session store when it closes the app)
    rec.activeAt = Date.now(); S.ks?.put(rec).catch(() => {});
    if (!S.recs.includes(rec)) S.recs = [...S.recs.filter((x) => x.machineId !== rec.machineId), rec];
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
    syncWatches();
    if (rec.demo) watchDemo(); else stopDemoWatch();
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
  function stopDemoWatch() { try { S.watch?.stop(); } catch { /* */ } S.watch = null; }
  async function beginLiveDemo() {
    if (S.live?.busy) return;
    stopLink(); stopDemoWatch();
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
  function installOwn() { haptic('select'); stopDemoWatch(); if (!ctx?.nav?.('#/setup')) location.hash = '#/setup'; }
  async function leaveDemo() {
    const btn = h('button.cn-btn.cn-btn--deny', { type: 'button', text: 'End the demo' });
    const s = openSheet(h('div.cn-confirm', null, h('h3', { text: 'End the demo now?' }), h('p', { text: 'The demo agent and its sandbox are deleted. You keep the summary.' }), btn), { label: 'End the demo' });
    btn.addEventListener('click', async () => { btn.disabled = true; await endDemo(ctx.api); s.close(); toast('Ending the demo…'); S.watch?.poll(); });
  }
  async function forgetDemoRec() { const id = S.rec?.machineId; S.recs = S.recs.filter((x) => x.machineId !== id); try { if (id) await S.ks.del(id); } catch { /* gone */ } if (store.get('active') === id) restoreActive(); }
  // the demo ended: this phone's own machine (if it had one) is the active one again
  function restoreActive() { const prev = store.get('demo-prev'); store.remove('demo-prev'); if (prev) store.set('active', prev); else store.remove('active'); }
  function addDemo() {
    const r = S.addOwn;
    return addDemoView({ own: r ? { label: r.machineLabel || r.machine?.label || 'Your Leeway', id: shortId(r.machineId, 6) } : null, busy: Boolean(S.live?.busy), error: S.live?.error || '',
      onAdd: () => beginLiveDemo(), onBack: () => { const own = S.addOwn; S.addOwn = null; S.live = null; leaveDemoRoute(); if (own) startLive(own); else boot({ ignoreRoute: true }); } });
  }
  function leaveDemoRoute() { try { if (/live-demo/.test(location.hash)) history.replaceState(history.state, '', '#/console'); } catch { /* the shell's own router keeps its route */ }
  }
  async function startDemo() {
    stopLink(); stopWatches(); endPairLink(); clearPairTimer();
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

  /* ───────── the other machines (hands-on review v3 N1) ───────── */
  // Each pairing this phone does not show gets a paced watch: a poll every WATCH_MS (every WATCH_STOP_MS while its STOP
  // waits for an answer) instead of a long-poll, so up to the relay's 8 pairings per account stay within its poll limits.
  // A watch keeps that machine's last verified state (its name, whether it is stopped, how many requests wait) and the
  // answers to commands this phone sent it. It can STOP that machine; approving and denying happen after "Show".
  const many = () => S.recs.length > 1;
  // review 18ba F6: with two or more machines on the console home, the big STOP stops them all (fail closed)
  const allMachines = () => (S.mode === 'live' && S.rec && S.recs.length > 1 ? 1 + S.others.size : 1);
  const nameOf = (rec, state) => machineName(rec, state, { many: many() });
  function syncWatches() {
    for (const [id, w] of [...S.others]) if (!S.recs.includes(w.rec) || (S.rec && id === S.rec.machineId && S.mode !== 'demo')) stopWatch(id);
    if (S.mode === 'demo' || S.demo) return;
    for (const r of S.recs) if (!(S.rec && r.machineId === S.rec.machineId) && !S.others.has(r.machineId)) startWatch(r);
  }
  function stopWatch(id) { const w = S.others.get(id); if (!w) return; S.others.delete(id); try { w.link?.stop(); } catch { /* already */ } }
  function stopWatches() { for (const id of [...S.others.keys()]) stopWatch(id); }
  function startWatch(rec) {
    const id = rec.machineId;
    if (!S.clocks.has(id)) S.clocks.set(id, newClock());
    const w = { rec, link: null, state: null, stateAt: 0, status: { relay: 'unknown', online: null }, out: new Map(), stop: null, gone: false, refused: null, clock: S.clocks.get(id) };
    // F4 for watches too: a command sent and not answered yet (also one sent while this machine was shown) is waited for
    for (const c of Array.isArray(rec.out) ? rec.out : []) {
      if (!c || typeof c.n !== 'string' || !(Date.now() - Number(c.at) < OUT_MS)) continue;
      w.out.set(c.n, { ...c, status: 'sent' });
      if (c.kind === 'stop') w.stop = { n: c.n, at: c.at, status: 'sent' };
    }
    w.link = createRelayLink({
      api: ctx.api, rec, cursor: store.get(`cursor-${id}`, ''), saveCursor: (c) => store.set(`cursor-${id}`, c),
      saveSeq: async () => { try { await S.ks.put(rec); } catch { /* memory copy */ } },
      waitS: 0, pauseMs: w.stop ? WATCH_STOP_MS : WATCH_MS, now: () => Date.now() + clockOffset(w.clock),
      onEnv: (m) => watchEnv(w, m),
      onStatus: (st) => { const was = w.status; w.status = { ...w.status, ...st }; if (was.relay !== w.status.relay || was.online !== w.status.online) soft(); },
      onRefused: (r) => { w.refused = { ...r, at: Date.now() }; soft(); },
      // a live demo machine that ended while another machine was shown: forgotten, not listed as a lost pairing
      onGone: () => { if (rec.demo) { stopWatch(id); S.recs = S.recs.filter((x) => x !== rec); S.ks?.del(id).catch(() => {}); soft(); return; } w.gone = true; soft(); },
    });
    S.others.set(id, w);
    w.link.start();
    return w;
  }
  function watchEnv(w, m) {
    if (S.others.get(w.rec.machineId) !== w) { if (S.rec === w.rec && S.mode !== 'demo') onEnv(m); return; } // now the machine shown
    const name = nameOf(w.rec, w.state);
    if (m.kind === 'state') {
      const before = w.state ? new Set((w.state.pending || []).map((a) => a.id)) : null;
      w.state = m.body; w.stateAt = Date.now();
      noteLabel(w.rec, m.body);
      noteStateClock(w.clock, { generatedAt: m.body?.generated_at, arrivedAt: w.stateAt, seq: m.seq, online: m.online });
      const fresh = before ? (m.body?.pending || []).filter((a) => !before.has(a.id)) : [];
      if (fresh.length) { incoming(); toast(`${shown(nameOf(w.rec, w.state), 30)}: ${fresh.length > 1 ? `${fresh.length} new requests are waiting` : 'a new request is waiting'}`, 'gold'); }
      publishAll(); soft(); return;
    }
    if (m.kind !== 'result') return;
    const r = m.body, c = w.out.get(r?.ref);
    // F4: only the answer to a command this phone sent that machine, and is waiting for, confirms anything
    if (!c || !(c.status === 'sending' || c.status === 'sent')) {
      if (r?.kind === 'stop' && w.stop && w.stop.n !== r?.ref && w.stop.status !== 'ok') { w.stop = { ...w.stop, message: 'Not confirmed: check the terminal. An answer to an earlier STOP arrived, not to this one.' }; toast(`${shown(name, 30)}: STOP not confirmed: check the terminal`, 'no'); soft(); }
      return;
    }
    if (c.local) noteRttClock(w.clock, { machineAt: m.iat, sentAt: c.at, arrivedAt: Date.now() });
    let res = r;
    if (!r?.ok && r?.code === 'replay') {
      if (r.outcome && r.outcome.ok === true) res = { ...r, ...r.outcome, ok: true, message: r.message };
      else { c.message = r.message || 'Your Leeway already has this command; waiting for its answer.'; soft(); return; }
    }
    w.out.delete(r.ref);
    if (!res.ok && res.code === 'expired' && c.kind === 'stop' && !c.resent) { saveWatchOut(w); stopOther(w, { resent: true }); return; }
    const text = res?.message || RESULT_TEXT[res?.code] || (res?.ok ? 'Done.' : 'Refused.');
    if (c.kind === 'stop') {
      if (w.stop && w.stop.n === r.ref) w.stop = { ...w.stop, status: res.ok ? 'ok' : 'failed', message: text };
      w.link.pace({ pauseMs: WATCH_MS });
    }
    saveWatchOut(w);
    if (res.ok) { haptic('success'); toast(`${shown(name, 30)}: ${c.kind === 'stop' ? 'Stopped. Confirmed by your Leeway.' : res.approval?.status === 'approved' ? 'Approved. Confirmed by your Leeway.' : res.approval?.status === 'denied' ? 'Denied. Confirmed by your Leeway.' : 'Confirmed by your Leeway'}`, 'ok'); }
    else { haptic('error'); toast(`${shown(name, 30)}: ${text}`, 'no'); }
    soft();
  }
  function saveWatchOut(w) {
    w.rec.out = [...w.out.values()].filter((c) => (c.status === 'sending' || c.status === 'sent') && Date.now() - c.at < OUT_MS).slice(-20).map(({ n, at, iat, kind, id, decision }) => ({ n, at, iat, kind, id: id ?? null, decision: decision ?? null }));
    S.ks?.put(w.rec).catch(() => {});
  }
  /** STOP a machine this phone is a console of but does not show (N1): signed with that pairing's key, through its mailbox. */
  async function stopOther(w, { resent = false } = {}) {
    try {
      const seq = await nextSeq(S.ks, w.rec);
      const iat = resent ? Date.now() : Date.now() + clockOffset(w.clock);
      const { env, n } = await makeStop({ machine: w.rec.machine, device: w.rec.device }, { reason: 'from the Owner Console', seq, iat });
      const c = { n, at: Date.now(), iat: env.iat ?? iat, local: true, status: 'sending', kind: 'stop', resent };
      w.out.set(n, c); w.stop = { n, at: c.at, status: 'sending', message: resent ? 'Sent again on this phone\'s own clock (the first one was refused as expired).' : '' };
      soft();
      try { await w.link.send(env); c.status = 'sent'; w.stop = { ...w.stop, status: 'sent' }; }
      catch (e) { c.status = 'unsent'; w.stop = { ...w.stop, status: 'unsent', message: e?.message || 'The relay did not take it.' }; haptic('error'); }
      saveWatchOut(w);
      w.link.pace({ pauseMs: WATCH_STOP_MS }); w.link.poke();
    } catch (e) { w.stop = { status: 'unsent', message: e?.message || 'Could not sign.' }; haptic('error'); }
    soft();
    return w.stop;
  }
  /** The machine's own label from its signed state, kept with the pairing (N4): screens name it before its first state. */
  function noteLabel(rec, body) {
    if (!rec || rec.demo || S.demo) return;
    const l = typeof body?.machine?.label === 'string' ? body.machine.label.slice(0, 64) : '';
    if (l && l !== rec.machineLabel) { rec.machineLabel = l; S.ks?.put(rec).catch(() => {}); }
  }
  /** Re-render, but never over a pairing step with a field or the PIN pad in it (the console runs beside a pairing: N3). */
  // a state or result that lands while the owner is holding "Hold to approve" / "Hold to stop" waits for the hold to
  // end: a re-render would replace the button under the finger and cancel the hold (a new request arriving did that)
  let softLater = 0;
  function soft() {
    if (S.mode === 'pair' && S.pair && ['code', 'error', 'check', 'confirm', 'pin', 'pin2'].includes(S.pair.step)) { refreshStrip(); return; }
    if (root.querySelector('.is-holding')) { if (!softLater) softLater = setTimeout(() => { softLater = 0; if (alive) soft(); }, 200); return; }
    render();
  }

  function onStatus(s) {
    const was = S.status;
    S.status = { ...S.status, ...s };
    if (s.arrived) { incoming(); toast('A new request is waiting for you', 'gold'); }
    if (was.relay !== S.status.relay || was.online !== S.status.online) soft();
  }
  // Home's console card (screens/home/feed.js): every machine's count summed, with the machines they wait on (N1, N2);
  // counts and names only (no request, amount or payee), this tab only; never from the demo
  function publishAll() {
    if (S.demo || S.mode === 'demo') return;
    const xs = [];
    if (S.rec && S.link && S.state && !S.rec.demo) xs.push({ name: nameOf(S.rec, S.state), pending: pendingCount(S.state) });
    for (const w of S.others.values()) if (w.state && !w.rec.demo) xs.push({ name: nameOf(w.rec, w.state), pending: pendingCount(w.state) });
    if (!xs.length) return;
    try { sessionStorage.setItem(SUMMARY_KEY, JSON.stringify(summaryOf(xs))); } catch { /* storage off */ }
  }
  function publishSummary(pending) {
    try {
      if (pending == null) sessionStorage.removeItem(SUMMARY_KEY);
      else sessionStorage.setItem(SUMMARY_KEY, JSON.stringify({ pending: Math.min(999, pending), at: Date.now() }));
    } catch { /* storage off */ }
  }
  function onRefused(r) { S.refused = { ...r, at: Date.now() }; haptic('error'); soft(); }
  function onEnv(m) {
    if (m.kind === 'state') {
      const before = new Set((S.state?.pending || []).map((a) => a.id));
      S.state = m.body; S.stateAt = Date.now();
      noteLabel(S.rec, m.body);
      // the counts for Home's console card (N2: Leeway's pending_total, which counts every pending request)
      if (S.mode === 'live' || S.mode === 'pair') publishAll();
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
      soft(); return;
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
      soft(); return;
    }
    // the round trip of this phone's own command bounds the clock offset (F5)
    if (c.local) noteRttClock(S.clock, { machineAt: m.iat, sentAt: c.at, arrivedAt: Date.now() });
    let res = r;
    if (!r?.ok && r?.code === 'replay') {
      // F8: Leeway had this command already (it may have restarted before answering): its outcome, read back from its ledger
      if (r.outcome && r.outcome.ok === true) res = { ...r, ...r.outcome, ok: true, message: r.message };
      else { c.status = 'sent'; c.message = r.message || 'Your Leeway already has this command; waiting for its answer.'; soft(); return; }
    }
    // F5: a STOP answered "expired" (this phone's clock or offset is off) goes again at once, on the phone's own clock
    if (!res.ok && res.code === 'expired' && c.kind === 'stop' && !c.resent) { c.status = 'failed'; saveOut(); resendStop(c); return; }
    const text = res?.message || RESULT_TEXT[res?.code] || (res?.ok ? 'Done.' : 'Refused.');
    S.log.unshift({ at: Date.now(), kind: res?.kind, ok: Boolean(res?.ok), code: res?.code, message: text, approval: res?.approval || null, cmd: c });
    c.status = res.ok ? 'ok' : 'failed'; c.code = res.code; c.message = text;
    saveOut();
    if (res?.kind === 'stop' && S.stopCmd && S.stopCmd.n === r.ref) S.stopCmd = { ...S.stopCmd, status: res.ok ? 'ok' : 'failed', message: text, stop: res.stop || null };
    if (res?.ok && res.kind === 'ping') { haptic('success'); toast('Your Leeway answered: the whole path works', 'ok'); soft(); return; }
    if (res?.ok) { haptic('success'); toast(res.kind === 'stop' ? 'Stopped. Confirmed by your Leeway.' : res.approval?.status === 'approved' ? 'Approved. Confirmed by your Leeway.' : res.approval?.status === 'denied' ? 'Denied. Confirmed by your Leeway.' : 'Confirmed by your Leeway', 'ok'); }
    else { haptic('error'); toast(text, 'no'); }
    if (c?.id && view().v === 'approval' && view().id === c.id && res.ok) S.stack.pop();
    soft();
  }
  async function resendStop(old) {
    try {
      const c = await sendCmd((seq) => makeStop(pairingOf(), { reason: 'from the Owner Console', seq, iat: Date.now() }), { kind: 'stop', resent: true });
      S.stopCmd = { n: c.n, at: c.at, status: c.status === 'unsent' ? 'unsent' : 'sent', message: 'Sent again on this phone\'s own clock (the first one was refused as expired).' };
    } catch (e) { S.stopCmd = { status: 'unsent', message: e?.message || 'Could not sign.' }; }
    void old; soft();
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
    soft();
    try { await S.link.send(env); c.status = 'sent'; }
    catch (e) { c.status = 'unsent'; c.message = e?.message || 'The relay did not take it.'; haptic('error'); }
    saveOut();
    soft();
    return c;
  }
  const pairingOf = () => ({ machine: S.rec.machine, device: S.rec.device });
  const nowL = () => Date.now() + (S.demo ? 0 : clockOffset(S.clock));
  const cmdFor = (id) => [...S.cmds.values()].reverse().find((c) => c.id === id && (c.status === 'sending' || c.status === 'sent'));

  function approveFlow(a) {
    if (!a.can_approve || S.state?.console?.mode === 'deny-only') return toast(a.why_not ? shown(plainEngine(a.why_not), 160) : RESULT_TEXT.mode);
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
  // the console's own STOP (the machine shown); w: a watched machine (N1), stopped through its own pairing
  async function stopShown() {
    try {
      const c = await sendCmd((seq, iat) => makeStop(pairingOf(), { reason: 'from the Owner Console', seq, iat }), { kind: 'stop' });
      S.stopCmd = { n: c.n, at: c.at, status: c.status === 'unsent' ? 'unsent' : 'sent', message: c.message };
    } catch (e) { S.stopCmd = { status: 'unsent', message: e?.message || 'Could not sign.' }; }
  }
  function stopFlow(w = null) {
    const hold = h('button.cn-hold.cn-hold--stop', { type: 'button', 'aria-label': 'Hold to stop all spending' }, h('i.cn-hold__fill'), h('span.cn-hold__txt', null, icon('stop'), h('b', { text: 'Hold to stop' })));
    const s = openSheet(h('div.cn-confirm.cn-confirm--stop', null,
      h('div.cn-stopmark', null, icon('stop')),
      h('h3', { text: many() ? `Stop ${shown(w ? nameOf(w.rec, w.state) : nameOf(S.rec, S.state), 40)}?` : 'Stop all agent spending?' }),
      w ? machineChip(w.rec, w.state) : machineChip(),
      h('p', { text: `Every payment, transfer, swap and signature on ${many() ? shown(w ? nameOf(w.rec, w.state) : nameOf(S.rec, S.state), 40) : 'this Leeway'} is refused until you resume.` }),
      h('p.cn-mute', null, 'Resume only from your terminal: ', h('code', { text: 'leeway-mcp resume' }), '. The phone cannot resume.'),
      hold), { tone: 'stop', label: many() ? `Stop ${w ? nameOf(w.rec, w.state) : nameOf(S.rec, S.state)}` : 'Stop all spending' });
    try { sound?.play('stopArm'); } catch { /* sound is optional */ }
    holdable(hold, {
      ms: 1200, haptic, voice: sound ? () => sound.hold('stopConfirm') : null,
      onDone: async () => {
        if (w) await stopOther(w); else await stopShown();
        s.close();
        if (S.mode === 'pair') refreshStrip(); else render({ top: true });
      },
    });
  }
  /** One hold stops every machine this phone is a console of (N1). Each STOP is confirmed, or not, by its own machine. */
  function stopAllFlow() {
    const ws = [...S.others.values()];
    const hold = h('button.cn-hold.cn-hold--stop', { type: 'button', 'aria-label': `Hold to stop all ${ws.length + 1} machines` }, h('i.cn-hold__fill'), h('span.cn-hold__txt', null, icon('stop'), h('b', { text: `Hold to stop all ${ws.length + 1}` })));
    const s = openSheet(h('div.cn-confirm.cn-confirm--stop', null,
      h('div.cn-stopmark', null, icon('stop')),
      h('h3', { text: `Stop all ${ws.length + 1} machines?` }),
      h('div.cn-chipcol', null, machineChip(), ...ws.map((x) => machineChip(x.rec, x.state))),
      h('p', { text: 'Every payment, transfer, swap and signature on each of these machines is refused until you resume it there.' }),
      h('p.cn-mute', null, 'Resume only from each terminal: ', h('code', { text: 'leeway-mcp resume' }), '. The phone cannot resume.'),
      hold), { tone: 'stop', label: `Stop all ${ws.length + 1} machines` });
    try { sound?.play('stopArm'); } catch { /* sound is optional */ }
    holdable(hold, {
      ms: 1200, haptic, voice: sound ? () => sound.hold('stopConfirm') : null,
      onDone: async () => {
        await Promise.all([stopShown(), ...ws.map((x) => stopOther(x))]);
        s.close(); toast(`STOP sent to ${ws.length + 1} machines. Each one confirms on its own.`, 'gold');
        if (S.mode === 'pair') refreshStrip(); else render({ top: true });
      },
    });
  }

  /* ───────── pairing (exchange v3: a code each way) ───────── */
  // steps: code (paste or scan) -> check (the machine key, compared with the terminal; name this phone) -> sending ->
  // nonce -> confirm (show this phone's code; type the terminal's code) -> pin -> pin2 -> finishing (pair-confirm sent,
  // waiting for Leeway's answer to it) -> live, or "added" (a second machine: show it now or keep the current one).
  // Nothing is stored and nothing secret is sent before the terminal's code matched; the pairing becomes a console of
  // this phone only on Leeway's signed answer to the pair-confirm. The console this phone already is keeps running
  // meanwhile, with its STOP on the strip above the pairing (hands-on review v3 N3); a machine that does not answer ends
  // the wait after T_NONCE ("timeout"), and the link it claimed is dropped at the relay.
  const current = () => (S.rec && !S.demo && !S.rec.demo ? S.rec : null);
  async function beginPair(text) {
    const parsed = text ? await parsePairing(text) : null;
    clearPairTimer(); endPairLink();
    S.mode = 'pair'; S.stack = [{ v: 'home' }];
    const cur = current();
    S.pair = { step: parsed ? 'check' : 'code', parsed, fp: parsed ? await fingerprintOf(parsed.machine.signPub) : '', err: text && !parsed ? pairErr(text) : '', label: defaultLabel(), tries: 0,
      adding: Boolean(cur), same: Boolean(parsed && cur && parsed.machine.id === cur.machineId) || Boolean(parsed && S.recs.some((r) => r.machineId === parsed.machine.id)) };
    render({ top: true });
  }
  // a pairing link while a console exists (F1): "Add another machine?", with both machines named; never a silent switch
  async function offerAnother(text, active) {
    const parsed = await parsePairing(text);
    if (!parsed) return beginPair(text);
    S.mode = 'pair'; S.stack = [{ v: 'home' }];
    if (!active.machineFp) active.machineFp = await fingerprintOf(active.machine.signPub).catch(() => '');
    S.pair = { step: 'another', parsed, fp: await fingerprintOf(parsed.machine.signPub), label: defaultLabel(), tries: 0, err: '', adding: true,
      same: S.recs.some((r) => r.machineId === parsed.machine.id) };
    render({ top: true });
  }
  /** The pairing's own link: stopped, and its relay mailbox dropped when the pairing did not complete (a claimed mailbox counts against the account's 8). */
  function endPairLink({ forget = true } = {}) {
    const l = S.pairLink; S.pairLink = null;
    if (!l) return;
    try { l.stop(); } catch { /* already */ }
    if (forget) l.forget().catch(() => {});
  }
  function clearPairTimer() { clearTimeout(S.pair?.timer); if (S.pair) S.pair.timer = null; }
  function armPairTimer(ms, why) {
    clearPairTimer();
    const p = S.pair;
    p.timer = setTimeout(() => { if (S.pair === p && (why === 'nonce' ? p.step === 'nonce' : p.step === 'finishing')) pairTimeout(p, why); }, ms);
  }
  function pairTimeout(p, why) {
    endPairLink();
    p.step = 'timeout'; p.why = why; haptic('error');
    render({ top: true });
  }
  // back out of a pairing: the console this phone had (if any) is still running, untouched
  function leavePair() {
    clearPairTimer(); endPairLink({ forget: !S.pair?.done });
    // backing out of the live demo's pairing ends the demo; this phone's own machine (if any) is the active one again
    if (S.pair?.live) { S.pair = null; stopDemoWatch(); endDemo(ctx.api); S.live = null; restoreActive(); leaveDemoRoute(); return boot({ ignoreRoute: true }); }
    S.pair = null;
    if (S.rec && S.link && !S.demo && !S.rec.demo) { S.mode = 'live'; syncWatches(); render({ top: true }); return; }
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
    clearPairTimer(); endPairLink();
    p.step = 'sending'; render();
    try {
      const device = await newKeys({ extractable: false });
      device.pinSecret = await newPinSecret();
      const { env, pending } = await makeCommit(device, p.parsed, { label: p.label });
      const r = await ctx.api('/console/pair/claim', { method: 'POST', body: { pair: p.parsed.pair, env } });
      if (!r || typeof r.mbox !== 'string') throw new Error('The relay did not open a mailbox.');
      if (S.pair !== p) { ctx.api(`/console/m/${r.mbox}`, { method: 'DELETE' }).catch(() => {}); return; } // backed out while the claim was on its way
      const rec = { machineId: p.parsed.machine.id, machine: p.parsed.machine, device, mbox: r.mbox, seq: 1, lastStateSeq: 0, label: pending.label, machineLabel: p.live ? 'Leeway demo agent' : '', machineFp: p.fp, pairedAt: Date.now(), pv: PAIR_PV, confirmed: false, ...(p.live && { demo: { id: p.live.id, expiresAt: p.live.expiresAt } }) };
      p.step = 'nonce'; p.rec = rec; p.pending = pending;
      render();
      // the live link of the console this phone already is keeps running (N3): the pairing gets a link of its own
      startPairWait(rec, { parsed: p.parsed, pending });
      armPairTimer(T_NONCE, 'nonce');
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
    if (p.tries >= 5) { p.step = 'error'; p.err = 'Five codes did not match. Nothing was sent to that machine and nothing was stored. If your terminal showed no code, this pairing did not come from your Leeway.'; endPairLink(); }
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
      await S.pairLink.send(env);
      armPairTimer(T_CONFIRM, 'confirm');
    } catch (e) { p.step = 'error'; p.err = e?.message || 'Pairing failed.'; haptic('error'); render(); }
  }
  async function pairDone(rec) {
    const p = S.pair;
    if (!p || p.done) return;
    p.done = true; clearPairTimer();
    rec.confirmed = true; rec.code = p.code || null; rec.code2 = p.code2 ? String(p.code2).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{5})(.{5})$/, '$1-$2') : null;
    try { await S.ks.put(rec); } catch { /* the console still runs from memory this session */ }
    endPairLink({ forget: false });
    // the new pairing replaces an older one of the same machine (IndexedDB keeps one record per machine)
    stopWatch(rec.machineId);
    S.recs = [...S.recs.filter((x) => x.machineId !== rec.machineId), rec];
    haptic('success'); toast(rec.demo ? (store.get('demo-prev') ? 'Demo agent added. Your own Leeway stays paired.' : 'Paired with the demo agent.') : 'Paired. This phone is now a console of that Leeway.', 'ok');
    const cur = current();
    // N1: a second machine: the owner says which one the console shows; both stay paired and both can be stopped from home
    if (!rec.demo && cur && cur.machineId !== rec.machineId && S.link) { p.step = 'added'; p.newRec = rec; syncWatches(); render({ top: true }); return; }
    startLive(rec);
  }
  function startPairWait(rec, { parsed, pending } = {}) {
    // exchange v3: Leeway answers the commitment with its nonce (for this commitment only); then this phone reveals and
    // shows its code. The terminal then shows its own code, which the owner types here; only after that does the phone
    // send its PIN key (pair-confirm). Leeway's signed answer to that pair-confirm (and nothing else) completes it
    let revealed = false;
    const p = S.pair;
    p.waiting = true;
    const link = createRelayLink({
      api: ctx.api, rec, pairing: true, confirmN: () => (S.pair === p ? p.confirmN ?? null : null),
      onPairNonce: async (env) => {
        if (revealed || !pending || S.pair !== p) return;
        let nm;
        try { nm = await openNonce(parsed, rec.device, env, pending); } catch (e) { onRefused({ code: e.code || 'pair', message: e.message }); return; }
        revealed = true; clearPairTimer();
        try {
          const rv = await makeReveal(rec.device, parsed, pending, nm);
          await link.send(rv.env);
          rec.seq = 2;
          p.step = 'confirm'; p.code = rv.code;
          haptic('success');
        } catch (e) { p.step = 'error'; p.err = e?.message || 'Pairing failed.'; haptic('error'); }
        if (S.pair === p) render();
      },
      onStatus: () => {}, onRefused,
      onGone: () => { if (S.pair === p && !p.done) { clearPairTimer(); p.step = 'error'; p.err = 'The pairing was cancelled on your Leeway (or a code did not match). Run `leeway-mcp console pair` again.'; render(); } },
      onEnv: (m) => {
        if (m.kind !== 'result' || m.body?.kind !== 'pair' || S.pair !== p) return;
        if (m.body.ok) pairDone(rec);
        else { clearPairTimer(); p.step = 'error'; p.err = m.body.message || 'Your Leeway refused the pairing.'; render(); }
      },
    });
    S.pairLink = link;
    link.start();
  }
  /** "Added": which machine the console shows from now on (N1). The other stays paired, watched, and stoppable from home. */
  function chooseAdded(showNew) {
    const p = S.pair; if (!p?.newRec) return;
    const rec = p.newRec;
    if (showNew) { startLive(rec); toast(`Showing ${shown(nameOf(rec, S.others.get(rec.machineId)?.state), 40)}`, 'ok'); return; }
    S.pair = null; S.mode = 'live'; syncWatches(); render({ top: true });
  }

  /** Which machine a screen shows (F1): its name and its key fingerprint, all 8 bytes as the terminal prints them (N5). */
  function machineChip(rec = S.rec, state = rec === S.rec ? S.state : null) {
    if (!rec) return null;
    const name = S.mode === 'demo' && rec === S.rec ? (state?.machine?.label || 'Demo Leeway') : nameOf(rec, state);
    const fp = fpShort(rec.machineFp);
    return h('div.cn-mchip', { 'aria-label': `Machine ${name}, key ${fp}` }, icon('shield'), h('span', { text: shown(name, 40) }), fp ? h('code', { text: fp }) : null);
  }
  /** Above a pairing: the console this phone already is, still running, with its STOP (N3). Refreshed in place. */
  function pairStrip() {
    const el = h('div.cn-pstrip');
    fillStrip(el);
    return el;
  }
  function fillStrip(el) {
    const cur = current();
    if (!cur || !S.link || S.pair?.step === 'added') { el.replaceChildren(); el.hidden = true; return; }
    el.hidden = false;
    const st = S.state?.stop ? 'Spending is stopped' : S.state ? `${pendingCount(S.state)} waiting` : 'Connecting';
    const sc = S.stopCmd && (S.stopCmd.status === 'sent' || S.stopCmd.status === 'sending') ? ' · STOP sent, not confirmed yet' : S.stopCmd?.status === 'ok' ? ' · STOP confirmed' : '';
    el.replaceChildren(
      h('div.cn-pstrip__txt', null, h('b', { text: shown(nameOf(cur, S.state), 40) }), h('span', { text: `Console still running · ${st}${sc}` })),
      h('button.cn-pstrip__stop', { type: 'button', 'aria-label': `Stop ${nameOf(cur, S.state)}`, on: { click: () => stopFlow() } }, icon('stop'), h('span', { text: 'STOP' })));
  }
  function refreshStrip() { const el = scroll.querySelector('.cn-pstrip'); if (el) fillStrip(el); }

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
    const name = S.mode === 'demo' ? (S.state?.machine?.label || 'Demo Leeway') : S.rec ? nameOf(S.rec, S.state) : 'Your Leeway';
    return h('header.cn-top', null,
      h('div.cn-top__row', null,
        h('div.cn-brand', null, icon('shield', 'cn-brand__ico'), h('span.cn-kicker', { text: 'Owner Console' })),
        h(`span.cn-pill.cn-pill--${st.tone}`, { role: 'status' }, h('i'), h('span', { text: st.text }))),
      h('h1.cn-title', null, h('span.serif.gold', { text: name }), S.state?.machine?.version && S.state.machine.version !== 'demo' ? h('span.cn-ver', { text: `v${String(S.state.machine.version).slice(0, 16)}` }) : null),
      S.rec?.machineFp ? h('div.cn-topfp.mono', { text: `key ${fpShort(S.rec.machineFp)}` }) : null,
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
        h('div', null, h('b', { text: many() && S.rec ? `Spending is stopped on ${shown(nameOf(S.rec, S.state), 40)}` : 'Spending is stopped' }),
          h('p', { text: `Since ${hhmm(st.since)}${st.by ? ` · by ${shown(st.by, 40)}` : ''}${st.until ? ` · until ${hhmm(st.until)}` : ''}` }),
          st.reason ? h('p.cn-mute', { text: shown(st.reason, 200) }) : null,
          h('p.cn-mute', null, 'Resume from your terminal: ', h('code', { text: 'leeway-mcp resume' }))));
    }
    const pending = c && (c.status === 'sent' || c.status === 'sending' || c.status === 'unsent' || c.status === 'failed');
    const n = allMachines();
    // the machine is named once on the console home, in the header (name + key); the STOP sheet and approvals carry the chip
    return h('section.cn-stopwrap', null,
      pending ? h(`div.cn-banner.cn-banner--${c.status === 'sent' || c.status === 'sending' ? 'warn' : 'no'}`, null, icon('stop'), h('div', null,
        h('b', { text: c.status === 'sent' || c.status === 'sending' ? 'STOP sent, not confirmed yet' : 'STOP did not get through' }),
        h('p', { text: c.message ? c.message : 'Your Leeway confirms with a signed answer. Until then, to be sure:' }),
        h('ul.cn-fallback', null, STOP_FALLBACK.map((t) => h('li', { text: t }))))) : null,
      n > 1
        ? h('button.cn-stop.cn-stop--all', { type: 'button', on: { click: () => stopAllFlow() }, 'aria-label': `Stop all agent spending on ${n} machines` },
          h('span.cn-stop__ring', null, icon('stop')),
          h('span.cn-stop__txt', null, h('b', { text: 'STOP' }), h('span', { text: `all agent spending on ${n} machines` })))
        : h('button.cn-stop', { type: 'button', on: { click: () => stopFlow() }, 'aria-label': 'Stop all agent spending' },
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
  // review 18ba F7: the card's risk chip is the short tag ("new recipient"); the full line is on the request page
  function riskTag(risk) {
    const t = String(risk ?? ''); const i = t.indexOf(': ');
    return shown(i > 0 && i <= 32 ? t.slice(0, i) : t, 48);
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
        h('p.cn-appr__sum', { text: shown(plainSummary(a.summary), 220) }),
        h('div.cn-chips', null,
          h('span.cn-chip', { text: KIND_LABEL[a.kind] || shown(a.kind, 24) }),
          a.chain ? h('span.cn-chip', { text: shown(a.chain, 32) }) : null,
          a.agent_name || a.agent_label ? h('span.cn-chip', null, icon('agent'), shown(a.agent_name || a.agent_label, 32)) : null,
          risk ? h('span.cn-chip.cn-chip--risk', { text: riskTag(risk), title: shown(risk, 200) }) : null),
        a.reasons?.length ? h('p.cn-appr__why', null, h('b', { text: 'Held: ' }), shown(a.reasons[0], 160)) : null,
        c ? h('div.cn-appr__wait', null, h('i.cn-spin'), h('span', { text: c.status === 'sending' ? 'Signing and sending…' : `${c.decision === 'approve' ? 'Approval' : 'Deny'} sent · waiting for your Leeway` })) : null,
        !a.can_approve ? h('p.cn-appr__note', { text: a.why_not ? `Deny only: ${shown(plainEngine(a.why_not), 140)}` : 'Deny only from the phone' }) : null));
    card.addEventListener('click', () => { if (card.dataset.swiped) return; go('approval', { id: a.id }); });
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter') go('approval', { id: a.id }); });
    swipeable(card, { haptic, onLeft: () => denyFlow(a), onRight: () => { go('approval', { id: a.id }); } });
    return card;
  }
  function inbox() {
    // N2: every pending request Leeway listed, in its order (value, then age); pending_total counts the ones it left out
    const list = sortPending(S.state?.pending || []);
    const total = pendingCount(S.state);
    const head = h('div.cn-sec__head', null, h('h2', null, 'Waiting for you', total ? h('span.cn-count.num', { text: String(total) }) : null), list.length ? h('span.cn-mute.cn-hint', { text: 'Swipe left to deny' }) : null);
    if (!S.state) return h('section.cn-sec', null, head, h('div.cn-skel'), h('div.cn-skel.cn-skel--short'));
    if (!list.length) return h('section.cn-sec', null, head, h('div.cn-empty', null, icon('shield', 'cn-empty__ico'), ...(['live', 'demo'].includes(statusOf().tone) ? [h('b', { text: 'Nothing is waiting' }), h('p', { text: 'When Leeway holds a payment for you, it shows up here.' })] : [h('b', { text: `Nothing waiting at ${hhmm(S.state.generated_at)}` }), h('p', { text: 'That was the last update. New requests show up once the link is back.' })])));
    const more = total - list.length;
    return h('section.cn-sec', null, head, h('div.cn-inbox', null, list.map(approvalCard)),
      more > 0 ? h('div.cn-more', null, icon('ledger'), h('div', null, h('b', { text: `+${more} more waiting` }),
        h('p', null, `The phone shows the ${list.length} that matter most (largest value first, then the oldest). See every one in your terminal: `,
          h('button.cn-code', { type: 'button', text: 'leeway-mcp approvals', on: { click: () => copyText('leeway-mcp approvals') } })))) : null);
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
    const sub = !S.state ? '…' : paid ? `${Number(ins.days_window || 14)} days · ${Number(paid.count || 0)} paid · ${usd(paid.usd)}` : S.demo ? 'The last 14 days' : 'Insights are off on this Leeway · how to turn on';
    return h('button.cn-tile.cn-tile--wide', { type: 'button', on: { click: () => { haptic('select'); if (ctx?.nav?.('#/insights', { push: true }) !== true) location.hash = '#/insights'; } } }, icon('insights'), h('b', { text: 'Insights' }), h('span', { text: sub }));
  }
  /**
   * Every machine this phone is a console of (N1), when there is more than one: its name, key fingerprint, whether it is
   * live, offline or stopped, how many requests wait, "Show" to switch the console to it, and its own STOP. One hold
   * stops them all. Only the machine shown approves and denies.
   */
  function machinesCard() {
    if (S.mode !== 'live' || !S.rec || S.recs.length < 2) return null;
    const rows = [{ rec: S.rec, state: S.state, status: S.status, stop: S.stopCmd, shown: true }, ...[...S.others.values()].map((w) => ({ rec: w.rec, state: w.state, status: w.status, stop: w.stop, gone: w.gone, w }))];
    const pill = (x) => {
      if (x.gone) return ['off', 'Pairing gone'];
      if (x.state?.stop) return ['stop', 'Stopped'];
      if (x.stop && (x.stop.status === 'sent' || x.stop.status === 'sending')) return ['warn', 'STOP sent, not confirmed'];
      if (x.stop && (x.stop.status === 'unsent' || x.stop.status === 'failed')) return ['off', 'STOP did not get through'];
      if (x.status?.relay === 'down') return ['off', 'Relay unreachable'];
      if (!x.state) return ['wait', 'Connecting'];
      const age = Date.now() - Number(x.state.generated_at || 0);
      if (x.status?.online === false) return ['warn', `Offline · ${ago(age)}`];
      if (age > STALE_MS * (x.shown ? 1 : 2)) return ['warn', `Stale · ${ago(age)}`];
      return ['live', 'Live'];
    };
    const row = (x) => {
      const [tone, text] = pill(x);
      const n = x.state ? pendingCount(x.state) : null;
      return h(`div.cn-mrow${x.shown ? '.is-shown' : ''}`, { dataset: { machine: x.rec.machineId } },
        h('div.cn-mrow__main', null,
          h('div.cn-mrow__name', null, h('b', { text: shown(nameOf(x.rec, x.state), 40) }), x.shown ? h('span.cn-mrow__tag', { text: 'Shown' }) : null),
          h('code.cn-mrow__fp', { text: fpShort(x.rec.machineFp) || '…' }),
          h('div.cn-mrow__meta', null, h(`span.cn-pill.cn-pill--${tone}`, null, h('i'), h('span', { text: text })), n != null ? h('span.cn-mute.num', { text: n ? `${n} waiting` : 'nothing waiting' }) : null)),
        h('div.cn-mrow__acts', null,
          x.shown ? null : h('button.cn-mrow__show', { type: 'button', 'aria-label': `Show ${nameOf(x.rec, x.state)}`, on: { click: () => { haptic('select'); startLive(x.rec); toast(`Showing ${shown(nameOf(x.rec, x.state), 40)}`); } } }, h('span', { text: 'Show' })),
          h('button.cn-mrow__stop', { type: 'button', 'aria-label': `Stop ${nameOf(x.rec, x.state)}`, disabled: Boolean(x.state?.stop) || x.gone, on: { click: () => stopFlow(x.w || null) } }, icon('stop'), h('span', { text: 'STOP' }))));
    };
    return h('section.cn-card.cn-machines', null,
      h('div.cn-card__row', null, h('span.cn-kicker', { text: `Your machines · ${rows.length}` })),
      h('div.cn-mlist', null, rows.map(row)),
      // the big STOP below stops them all; while the shown machine is stopped (no big STOP), this button does
      S.state?.stop ? h('button.cn-btn.cn-btn--deny.cn-stopall', { type: 'button', on: { click: () => stopAllFlow() } }, icon('stop'), h('span', { text: `Stop all ${rows.length} machines` })) : null);
  }
  function home() {
    const s = S.state;
    return [top(), ...banners(), machinesCard(),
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
    const sessPlain = (a.sessions || []).slice(0, 3).map((x) => `${usd(x.left_usd)} of ${usd(x.budget_usd)} left${Number.isFinite(x.payments_left) ? ` (${x.payments_left} payments left)` : ''}, max ${usd(x.per_payment_usd)} per payment, ends ${hhmm(x.expires_at)}`).join('; ');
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
      h('p.cn-summary', { text: shown(plainSummary(a.summary), 400) }),
      h('dl.cn-lines', null,
        row('Agent', a.agent_name || a.agent_id ? shown(a.agent_name || a.agent_id, 64) : a.agent_label ? shown(a.agent_label, 64) : null),
        row('Kind', KIND_LABEL[a.kind] || shown(a.kind, 32)),
        row('Value', valueText(a)),
        row('Chain', a.chain ? h('code', { text: shown(a.chain, 32) }) : null),
        row('Out', d.out?.length ? assets(d.out) : null),
        row('In', d.in?.length ? assets(d.in) : null),
        row('Allowances', d.approvals?.length ? d.approvals.slice(0, 10).map((x) => shown(x, 160)).join('; ') : null),
        row('On-chain', d.onchain ? shown(plainOnchain(d.onchain), 300) : null),
        row('Arguments', d.arguments ? h('code.cn-args', { text: shown(d.arguments, 600) }) : null),
        row('Risk', d.risk ? shown(d.risk, 250) : null, '.cn-line--risk'),
        row('Warnings', d.warnings?.length ? d.warnings.slice(0, 3).map((x) => shown(x, 160)).join('; ') : null, '.cn-line--risk'),
        row('Why held', a.reasons?.length ? h('ul', null, a.reasons.slice(0, 10).map((x) => h('li', { text: shown(plainEngine(x), 300) }))) : null),
        row('Sessions', sessPlain ? `Not covered by your ${a.sessions.length > 1 ? 'sessions' : 'session'} for this merchant (see Why held): ${sessPlain}` : null),
        row('Merchant', a.session_host ? h('code', { text: shown(a.session_host, 80) }) : null),
        row('Expires', `${hhmm(a.expires_at)} (${new Date(a.expires_at).toISOString().slice(11, 16)} UTC) · ${left(Date.parse(a.expires_at) - Date.now())} left`)),
      // the raw values (ids, the engine's kind, session ids) stay one tap away for whoever wants to match them in a terminal
      h('details.cn-raw', null, h('summary', { text: 'Details' }), h('dl.cn-lines', null,
        row('Request id', h('code', { text: shown(a.id, 64) })),
        row('Agent id', a.agent_id ? h('code', { text: shown(a.agent_id, 64) }) : null),
        row('Kind', h('code', { text: shown(a.kind, 32) })),
        row('Summary', a.summary && plainSummary(a.summary) !== a.summary ? h('code', { text: shown(a.summary, 400) }) : null),
        row('On-chain', d.onchain && plainOnchain(d.onchain) !== d.onchain ? h('code', { text: shown(d.onchain, 300) }) : null),
        row('Sessions', sessLine ? h('code', { text: sessLine }) : null))),
      a.truncated ? h('div.cn-banner.cn-banner--warn', null, icon('ledger'), h('div', null, h('b', { text: 'Details too long for the phone' }), h('p', { text: 'Your Leeway left the details out of this state. Read them in a terminal before you approve.' }))) : null,
      !a.can_approve && a.why_not ? h('div.cn-banner.cn-banner--info', null, icon('shield'), h('div', null, h('b', { text: 'The phone can only deny this one' }), h('p', { text: shown(plainEngine(a.why_not), 240) }))) : null,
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
            // review 18ba F7: no session id on the phone (it is for the terminal); the merchants name the session
            h('div.cn-card__row', null, h('b', { text: (x.merchants || []).slice(0, 3).map((m) => shown(m, 48)).join(', ') || 'Any merchant' })),
            h('div.cn-gauge.cn-gauge--thin', { style: { '--p': String(p) } }, h('i')),
            h('div.cn-card__row.cn-mute', null, h('span.num', { text: `${usd(x.left_usd)} of ${usd(x.budget_usd)} left` }), h('span.num', { text: `${Number.isFinite(Number(x.per_payment_usd)) ? `max ${usd(x.per_payment_usd)} per payment · ` : ''}ends ${hhmm(x.expires_at)}` })));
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
        S.mode !== 'demo' && S.recs.length > 1 ? row('Also a console of', `${S.recs.length - 1} other ${S.recs.length === 2 ? 'machine' : 'machines'}`) : null,
        relayInfo ? row('Relay', `${relayInfo.online ? 'Leeway connected' : 'Leeway not connected'}${relayInfo.last_state_at ? ` · last state ${ago(Date.now() - relayInfo.last_state_at)}` : ''}`) : null),
      h('p.cn-foot', null, 'To revoke this phone on your Leeway (its signatures stop counting at once): ', h('button.cn-code', { type: 'button', text: `leeway-mcp console revoke ${String(r?.device?.id || '').slice(0, 8)}`, on: { click: () => copyText(`leeway-mcp console revoke ${String(r?.device?.id || '').slice(0, 8)}`) } })),
      h('button.cn-btn', { type: 'button', on: { click: async () => { try { await sendCmd((seq, iat) => makePing(pairingOf(), { seq, iat }), { kind: 'ping' }); toast('Ping sent…'); } catch (e) { toast(e?.message || 'Could not send', 'no'); } } } }, icon('wifi'), h('span', { text: 'Check the connection' })),
      // N1: the other machines this phone is a console of, each one tap away (home lists them with their STOP)
      ...(S.mode !== 'demo' ? [...S.others.values()].map((w) => h('button.cn-btn.cn-switch', { type: 'button', on: { click: () => { startLive(w.rec); toast(`Showing ${shown(nameOf(w.rec, w.state), 40)}`); } } }, icon('devices'), h('span', { text: `Show ${shown(nameOf(w.rec, w.state), 30)} · key ${fpShort(w.rec.machineFp, 4)}` }))) : []),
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
      S.recs = S.recs.filter((x) => x !== S.rec);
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
        // one way in to try it (polish wave): the choice between the live demo and the sample opens from "Try it now".
        // Pairing needs the Telegram sign-in: outside Telegram it is not the gold button, and it says where it opens
        // (review 18ba F12); "Try it now" (no install) leads there instead.
        // before leeway-mcp 1.10 is on npm nobody can pair yet: "Try it now" leads everywhere (core/versions.js)
        h('div.cn-cta', null, ...(canPair() && SINCE_ON_NPM ? [pairBtn(), tryBtn(false)] : [tryBtn(true), pairBtn()])),
        S.live?.error ? h('p.cn-mute.cn-try__err', { role: 'status', text: S.live.error }) : null,
        h('p.cn-mute.cn-needs', { text: SINCE_ON_NPM ? `Pairing your own machine: ${NEEDS_CONSOLE.replace(/^N/, 'n')}. Trying it needs nothing.` : `${NEEDS_CONSOLE}: the release on npm today cannot pair yet. Trying it needs nothing.` })),
    ];
  }
  function tryBtn(lead) {
    const busy = Boolean(S.live?.busy);
    return h(`button.cn-btn.cn-try.cn-btn--two${lead ? '.cn-btn--gold' : '.cn-btn--live'}`, { type: 'button', disabled: busy, 'aria-label': busy ? 'Starting the demo agent' : 'Try it now, no install', on: { click: tryChoice } },
      busy ? h('i.cn-spin') : icon('bolt'), h('span.cn-btn__two', null, h('span', { text: busy ? 'Starting the demo agent…' : 'Try it now' }), busy ? null : h('small', { text: 'No install' })));
  }
  function pairBtn() {
    if (canPair()) return h(`button.cn-btn${SINCE_ON_NPM ? '.cn-btn--gold' : ''}.cn-pairbtn`, { type: 'button', on: { click: () => beginPair('') } }, icon('scan'), h('span', { text: 'Pair with my Leeway' }));
    return h('button.cn-btn.cn-pairbtn.cn-btn--two', { type: 'button', 'data-link': PAIR_LINK, 'aria-label': 'Pair with my Leeway, opens in Telegram', on: { click: () => openOut(PAIR_LINK) } },
      icon('scan'), h('span.cn-btn__two', null, h('span', { text: 'Pair with my Leeway' }), h('small', { text: 'Opens in Telegram' })));
  }
  /**
   * "Try it now": inside Telegram, a real Leeway for 20 minutes (the live demo) first and the sample (the offline preview)
   * second, while the live demo is on (demoOn); with it off, the sample alone. Outside Telegram the live demo cannot
   * sign in, so its button opens it in Telegram (a t.me link to #/console/live-demo, which opens the sample when the
   * live demo is off) instead of ending on an error.
   */
  // pairing needs a sign-in: Telegram's, or the dev page's test relay (?api=1)
  function canPair() { return Boolean(tg.inTelegram) || ctx?.signedIn === true; }
  function openOut(link) {
    haptic('light');
    try { if (tg.openTelegramLink?.(link) !== false) return; } catch { /* old shell */ }
    try { if (tg.openLink?.(link) !== false) return; } catch { /* */ }
    globalThis.open?.(link, '_blank', 'noopener');
  }
  let trying = false;
  async function tryChoice() {
    if (S.live?.busy || trying) return;
    const inTg = Boolean(tg.inTelegram);
    // inside Telegram with the live demo off: the sample leads and the live demo is not listed
    trying = true;
    const liveOn = inTg ? await demoOn() : false;
    trying = false;
    if (!alive) return;
    if (inTg && !liveOn) {
      const btn = h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => { s.close(); startDemo(); } } }, icon('bolt'), h('span', { text: 'Look at a sample' }));
      const s = openSheet(h('div.cn-confirm.cn-trysheet', null,
        h('h3', { text: 'Try it on a sample' }),
        h('p', { text: 'A sample Leeway runs in this page. Its agent asks to pay: approve with a PIN, deny, or STOP it. No real money moves.' }),
        btn), { label: 'Try it now' });
      return;
    }
    const openTg = () => openOut(LIVE_DEMO_LINK);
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
      return demoOver({ watch: S.watch?.view(), onInstall: installOwn, backText: store.get('demo-prev') || S.hadOwn ? 'Back to your Leeway' : 'Back to the Console', onAgain: () => { const rec = S.rec; S.rec = null; S.state = null; stopDemoWatch(); if (rec) beginLiveDemo(); }, onDone: () => { S.rec = null; S.state = null; S.hadOwn = false; stopDemoWatch(); leaveDemoRoute(); boot({ ignoreRoute: true }); } });
    }
    return [top(), h('div.cn-empty', null, icon('x', 'cn-empty__ico'), h('b', { text: 'This pairing is gone' }),
      h('p', { text: 'The relay no longer has it: it was revoked on your Leeway or forgotten. Pair again with `leeway-mcp console pair`.' }),
      h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: async () => { try { await S.ks.del(S.rec.machineId); } catch { /* */ } S.recs = S.recs.filter((x) => x !== S.rec); S.rec = null; store.remove('active'); boot(); } } }, h('span', { text: 'Start over' })))];
  }
  function pairView() {
    const p = S.pair;
    const steps = ['code', 'check', 'nonce', 'confirm', 'pin', 'finishing'];
    const map = { error: 'code', another: 'code', sending: 'nonce', pin2: 'pin', timeout: 'nonce', added: 'finishing' };
    const at = Math.max(0, steps.indexOf(map[p.step] ?? p.step));
    const head = h('div.cn-pagehead', null, h('span.cn-kicker', { text: p.live ? 'Demo · pair with the Leeway demo agent' : 'Pair with your Leeway' }), h('div.cn-steps', { 'aria-hidden': 'true' }, steps.slice(1).map((_, i) => h(`i${i < at ? '.is-on' : ''}`))));
    const keyCard = (title) => h('section.cn-card.cn-pairm', null, icon('shield', 'cn-pairm__ico'), h('div', null, h('b', { text: title }), h('p', null, 'Machine key ', h('code.cn-fp', { text: p.fp || '…' }))));
    const cur = current();
    // the machine this link names, when this phone is already its console (the link's keys are public: anyone can build one)
    const known = p.parsed ? S.recs.find((r) => r.machineId === p.parsed.machine.id) : null;
    if (p.step === 'another') {
      return [head,
        h('h2.cn-h2', null, 'Add ', h('span.serif.gold', { text: 'another machine?' })),
        h('p.cn-lede', { text: known ? `This link names ${shown(nameOf(known, known === S.rec ? S.state : S.others.get(known.machineId)?.state), 40)}, which this phone already controls. Go on only if you just ran \`leeway-mcp console pair\` on it yourself: a machine's keys are in every pairing link it ever printed, so anyone can build a link like this one. Pairing again replaces this phone's key for it.` : `This phone already is the console of ${shown(nameOf(cur, S.state), 40)}. A pairing link adds another machine; your current console keeps running, and it stays the one shown unless you choose the new one once it is paired.` }),
        h('section.cn-card.cn-pairm', null, icon('devices', 'cn-pairm__ico'), h('div', null, h('b', { text: `Now: ${shown(cur ? nameOf(cur, S.state) : 'Your Leeway', 40)}` }), h('p', null, 'Machine key ', h('code.cn-fp', { text: cur?.machineFp || '…' })))),
        keyCard('The link names this machine'),
        h('div.cn-banner.cn-banner--warn', null, icon('key'), h('div', null, h('b', { text: 'Only if you started it yourself' }), h('p', { text: 'Go on only if you just ran `leeway-mcp console pair` on that machine and its terminal shows this key. A link someone sent you is not your Leeway.' }))),
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => { p.step = 'check'; haptic('select'); render({ top: true }); } } }, h('span', { text: 'Add this machine' })),
          h('button.cn-btn', { type: 'button', on: { click: () => leavePair() } }, h('span', { text: 'Not now' })))];
    }
    if (p.step === 'code' || p.step === 'error') {
      const ta = h('textarea.cn-input', { rows: '4', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'lc2_…', 'aria-label': 'Pairing string' });
      const goOn = async () => { const parsed = await parsePairing(ta.value); if (!parsed) { p.err = pairErr(ta.value); p.step = 'error'; haptic('error'); render(); return; } p.parsed = parsed; p.fp = await fingerprintOf(parsed.machine.signPub); p.err = ''; p.tries = 0; p.step = 'check'; haptic('success'); render({ top: true }); };
      const canScan = Boolean(globalThis.Telegram?.WebApp?.showScanQrPopup);
      return [head,
        h('h2.cn-h2', null, 'Bring the code ', h('span.serif.gold', { text: 'from your terminal' })),
        h('ol.cn-howto', null,
          h('li', null, 'On your machine run ', h('code', { text: 'leeway-mcp console pair' })),
          h('li', { text: 'Open the link it prints in Telegram, scan its QR code, or paste the lc2_ line here.' })),
        // review 18ba F7: plain words first; the setting that turns the console on is behind Details
        h('details.cn-raw.cn-howto__more', null, h('summary', { text: 'Details: the console is off until you turn it on' }),
          h('p.cn-mute', { text: 'Leeway keeps the Owner Console off unless the environment it runs in turns it on, for the pair command and for the server. Set this where Leeway runs, then pair:' }),
          h('code.cn-block', { text: 'LEEWAY_CONSOLE=preview leeway-mcp console pair' })),
        h('p.cn-mute.cn-needs', { text: CONSOLE_PAIR_NOTE }),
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
          h('button.cn-btn', { type: 'button', on: { click: () => leavePair() } }, h('span', { text: 'Cancel' })))];
    }
    if (p.step === 'sending') return [head, h('div.cn-empty', null, h('i.cn-spin.cn-spin--big'), h('b', { text: 'Making this phone\'s key…' }), h('p', { text: 'The key is created inside the browser engine and never leaves it. Then this phone commits to it with your Leeway.' }))];
    if (p.step === 'nonce') return [head, h('div.cn-empty', null, h('i.cn-spin.cn-spin--big'), h('b', { text: p.live ? 'Waiting for the demo Leeway…' : 'Waiting for your Leeway…' }), h('p', { text: p.live ? 'It answers your phone\'s commitment with its own random number, signed with its key.' : `Your terminal answers within a few seconds. Keep \`leeway-mcp console pair\` running. This phone gives up after ${Math.round(T_NONCE / 60_000) || 1} minute${Math.round(T_NONCE / 60_000) > 1 ? 's' : ''}.` }),
      h('button.cn-btn', { type: 'button', on: { click: () => leavePair() } }, h('span', { text: 'Cancel' })))];
    if (p.step === 'timeout') {
      const same = Boolean(known);
      const what = p.why === 'confirm'
        ? 'Your Leeway did not answer the pairing before it expired (10 minutes). Nothing was stored on this phone.'
        : same ? `This link names ${shown(nameOf(known, known === S.rec ? S.state : S.others.get(known.machineId)?.state), 40)}, which this phone already controls, but that machine never answered it. If you did not just run \`leeway-mcp console pair\` on it, someone built this link from its public keys: they are in every pairing link it printed. Nothing changed: this phone is still its console, with the key it had.`
          : `That machine did not answer within ${Math.round(T_NONCE / 60_000) || 1} minute${Math.round(T_NONCE / 60_000) > 1 ? 's' : ''}. If you did not just run \`leeway-mcp console pair\` yourself, this link did not come from your Leeway. Nothing secret was sent to it and nothing was stored.`;
      return [head,
        h('h2.cn-h2', null, 'No answer ', h('span.serif.gold', { text: 'from that Leeway' })),
        h('div.cn-banner.cn-banner--warn', null, icon('clock'), h('div', null, h('b', { text: same && p.why !== 'confirm' ? 'Not from your Leeway, or not running' : 'The pairing stopped waiting' }), h('p', { text: what }))),
        h('p.cn-lede', null, 'To pair: run ', h('code', { text: 'leeway-mcp console pair' }), ' on that machine. It prints a new link (each one works once); open it or paste it here, and keep the terminal open until both codes match.'),
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => { clearPairTimer(); S.pair = { step: 'code', parsed: null, fp: '', err: '', label: p.label, tries: 0, adding: p.adding }; haptic('select'); render({ top: true }); } } }, h('span', { text: 'Paste a new pairing string' })),
          h('button.cn-btn', { type: 'button', on: { click: () => leavePair() } }, h('span', { text: cur ? `Back to ${shown(nameOf(cur, S.state), 30)}` : 'Cancel' })))];
    }
    if (p.step === 'added') {
      const nr = p.newRec, w = S.others.get(nr?.machineId);
      const newName = nr ? nameOf(nr, w?.state) : 'the new machine';
      return [head,
        h('h2.cn-h2', null, 'Paired with ', h('span.serif.gold', { text: shown(newName, 40) })),
        h('section.cn-card.cn-pairm', null, icon('shield', 'cn-pairm__ico'), h('div', null, h('b', { text: shown(newName, 40) }), h('p', null, 'Machine key ', h('code.cn-fp', { text: nr?.machineFp || '…' })))),
        h('p.cn-lede', { text: `This phone is now a console of both. Which one should the console show? The other stays paired: home lists it with its STOP, and you can switch any time.` }),
        h('div.cn-cta', null,
          h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: () => chooseAdded(true) } }, h('span', { text: `Show ${shown(newName, 30)}` })),
          h('button.cn-btn', { type: 'button', on: { click: () => chooseAdded(false) } }, h('span', { text: `Keep showing ${shown(cur ? nameOf(cur, S.state) : 'Your Leeway', 30)}` })))];
    }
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
        // N5: the code a stranger's machine could compute itself is only worth something if someone talks the owner into typing it
        h('div.cn-banner.cn-banner--warn.cn-nosend', null, icon('key'), h('div', null, h('b', { text: 'Nobody will ever send you this code' }), h('p', { text: 'Read it from your own terminal. Leeway support, a chat or an email never asks you to type one. If someone sends you a code, stop here.' }))),
        p.code2Err ? h('div.cn-banner.cn-banner--no', null, icon('x'), h('div', null, h('b', { text: 'Not the terminal\'s code' }), h('p', { text: p.code2Err }))) : null,
        inp,
        h('div.cn-cta', null, h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: go } }, h('span', { text: 'Check the code' })), h('button.cn-btn', { type: 'button', on: { click: () => leavePair() } }, h('span', { text: 'Cancel' })))];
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
    else if (S.mode === 'pair' && S.pair) kids = [pairStrip(), ...pairView()];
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
    // review 18ba F2: the pairing's PIN pad ("Choose a device PIN") is inline, not in a sheet, so the tab bar stays over
    // the bottom of this scroller. On entry the whole pad is scrolled into view above it (.cn-scroll's
    // scroll-padding-bottom is the tab bar plus the safe area): every key, ⌫ 0 ✓ included, is reachable without a scroll
    if (S.mode === 'pair' && (S.pair?.step === 'pin' || S.pair?.step === 'pin2')) revealPad(page.querySelector('.cn-pin'));
    if (toTop && !reduced()) page.animate?.([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.22,1,.36,1)' });
    paintRings();
    syncBack();
    try { tg.mainButton?.({ show: false }); } catch { /* */ }
  }
  function revealPad(el) {
    if (!el) return;
    const once = () => { try { el.scrollIntoView({ block: 'end', inline: 'nearest', behavior: 'instant' }); } catch { try { el.scrollIntoView(false); } catch { /* old engine */ } } return scroll.scrollTop; };
    let at = once();
    // the text above the keys can still grow (web fonts arriving, a wrap): the pad is kept in view until the owner scrolls
    const again = () => { if (el.isConnected && scroll.scrollTop === at) at = once(); };
    requestAnimationFrame(again);
    document.fonts?.ready?.then(again).catch(() => {});
    if (typeof ResizeObserver === 'function') { const ro = new ResizeObserver(again); ro.observe(el); setTimeout(() => ro.disconnect(), 2000); }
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
  tick = setInterval(() => { if (S.mode === 'pair') return; if (paintRings() && S.state) { const kept = S.state.pending.filter((a) => Date.parse(a.expires_at) > Date.now()); S.state = { ...S.state, pending: kept, ...(Number.isSafeInteger(S.state.pending_total) && { pending_total: Math.max(kept.length, S.state.pending_total - (S.state.pending.length - kept.length)) }) }; render(); } else if (S.state && view().v === 'home') { const pill = scroll.querySelector('.cn-pill span'); const st = statusOf(); if (pill && pill.textContent !== st.text) render(); } }, 1000);
  const onLine = () => { S.offline = false; S.link?.poke(); render(); };
  const offLine = () => { S.offline = true; render(); };
  addEventListener('online', onLine); addEventListener('offline', offLine);

  boot();
  return {
    unmount() {
      alive = false; clearInterval(tick); stopLink(); stopDemoWatch(); stopWatches(); clearPairTimer(); endPairLink(); closeSheets();
      removeEventListener('online', onLine); removeEventListener('offline', offLine);
      try { tg.backButton?.(null); tg.mainButton?.({ show: false }); } catch { /* */ }
      root.replaceChildren(); root.classList.remove('scr-console');
    },
    onRoute(route) { if (route?.sub?.[0] === 'pair' && tg.inTelegram && ['welcome', 'repair'].includes(S.mode)) beginPair(''); else if (route?.sub?.[0] === 'demo' && S.mode !== 'demo') startDemo(); else if (route?.sub?.[0] === DEMO_ROUTE && !S.rec?.demo && !S.pair?.live && S.ks && S.mode !== 'adddemo') boot(); },
    show() { S.link?.poke(); for (const w of S.others.values()) w.link?.poke(); render(); },
    // the lit Console tab tapped again (shell onTab, review 18ba F3): from a request, Budgets, Ledger, History or This
    // phone back to the console's home; a pairing in progress is not cancelled by it (its own Cancel and Back do that)
    toRoot() {
      const had = sheets.length > 0 || S.stack.length > 1;
      closeSheets();
      if (S.stack.length > 1) { S.stack = [S.stack[0]]; render({ top: true }); }
      return had;
    },
    // test hooks (dev/dev.html, browser shots): not used by the app
    _debug: { S, go, render, back, startDemo, beginPair, finishPair, checkTerminalCode, sendConfirm, onResult, startLive, stopAllFlow, beginLiveDemo },
  };
}
