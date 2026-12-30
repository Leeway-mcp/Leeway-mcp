// Owner Console: the LIVE demo agent (#/console/live-demo). Not the offline preview in demo.js: here a real leeway-mcp
// runs for this visitor on the Leeway demo service (community/demo-agent), and this phone pairs with it through the real
// relay with the real protocol. The pairing, the PIN, every approve / deny / STOP and every state go exactly the way
// they go with the owner's own machine (index.js does all of it); this file adds only what a demo needs around that:
//
//   - the start call (/app-api/demo/start) that returns the demo machine's lc2_ pairing string;
//   - the demo terminal: on your own machine you type the confirmation code into `leeway-mcp console pair`; here the
//     demo machine's terminal is a box on this screen, and the code still travels to Leeway, which compares it. The
//     pairing flow comes from the demo service (status.flow, community/demo-agent/lib/pairing.mjs): with two-way
//     pairing (Owner Console v3) the demo machine also shows its own confirmation code (status.machineCode), which this
//     terminal box prints for the visitor to type into the phone's pairing screen, as from a real terminal;
//   - the demo machine is an ADDED machine: it never replaces a pairing this phone already has (addDemoView asks
//     first; the previous machine is remembered and made active again when the demo ends);
//   - the DEMO ribbon, the timeline of what the agent is doing (/app-api/demo/status: the demo script's lines and the
//     fields of Leeway's tool answers), and the end-of-demo summary with "Install on your own agent".
//
// Everything shown here is text from the demo service: rendered with textContent only (ui.js h). The service can
// show the wrong timeline; it can never decide anything, because the decisions are signed on this phone and checked by
// the demo Leeway like any other.
import { h, icon, usd, hhmm, left, shown } from './ui.js';

export const POLL_MS = 1500;
export const DEMO_ROUTE = 'live-demo';
const KIND = { agent: 'Agent', leeway: 'Leeway', owner: 'Owner', demo: 'Demo' };
const TONE = { paid: 'ok', approved: 'ok', held: 'gold', refused: 'no', stopped: 'no', denied: 'no', expired: 'mute', failed: 'no', info: 'mute' };
/** The pairing strings the demo service hands over (the same check as the supervisor's, lib/pairing.mjs). */
export const PAIRING_RE = /^lc2_[A-Za-z0-9_-]{196}$/;
const START_TEXT = {
  demo_off: 'The live demo is switched off right now.',
  demo_unreachable: 'The demo service does not answer. Try again in a minute.',
  busy: 'All demo agents are busy. Try again in a few minutes.',
  rate_limited: 'You started the demo a few times already. Try again later, or install Leeway on your own agent.',
  start_failed: 'The demo agent did not start. Try again.',
  no_session: 'Open the Leeway app from Telegram to start the demo.',
  auth_off: 'Open the Leeway app from Telegram to start the demo.',
};

/** Starts (or resumes) this visitor's demo. Resolves with the demo view; throws { code, message } with words to show. */
export async function startLiveDemo(api) {
  if (typeof api !== 'function') throw Object.assign(new Error(START_TEXT.no_session), { code: 'no_session' });
  try {
    const r = await api('/demo/start', { method: 'POST', body: {} });
    const d = r?.demo;
    if (!d || typeof d.pairing !== 'string' || !PAIRING_RE.test(d.pairing)) {
      if (d && !d.endedAt && d.phase && !d.pairing) throw Object.assign(new Error('Your demo is already paired with this phone. Open the Console.'), { code: 'already' });
      throw Object.assign(new Error(START_TEXT.start_failed), { code: 'start_failed' });
    }
    return d;
  } catch (e) {
    if (e?.code === 'already') throw e;
    throw Object.assign(new Error(START_TEXT[e?.code] || (typeof e?.message === 'string' && e.message.length < 200 ? e.message : START_TEXT.start_failed)), { code: e?.code || 'start_failed' });
  }
}

/**
 * Polls /app-api/demo/status while a demo screen is up. onUpdate(view) after every change: { phase, events (all so far,
 * by seq), summary, error, expiresAt, endedAt, why, device, codeTried, flow, machineCode }.
 */
export function demoWatcher({ api, onUpdate, pollMs = POLL_MS }) {
  const v = { phase: null, events: [], summary: null, error: null, expiresAt: null, endedAt: null, why: null, device: null, codeTried: false, flow: null, machineCode: null, lastSeq: 0, gone: false };
  let t = null, alive = false, busy = false;
  async function poll() {
    if (!alive || busy) return;
    busy = true;
    try {
      const r = await api(`/demo/status?after=${v.lastSeq}`);
      const d = r?.demo;
      if (!d) { v.gone = true; v.endedAt ||= Date.now(); onUpdate?.(v); stop(); return; }
      let changed = false;
      for (const e of Array.isArray(d.events) ? d.events : []) if (Number(e?.seq) > v.lastSeq) { v.events.push(e); v.lastSeq = Number(e.seq); changed = true; }
      if (v.events.length > 200) v.events.splice(0, v.events.length - 200);
      for (const k of ['phase', 'summary', 'error', 'expiresAt', 'endedAt', 'why', 'device', 'codeTried', 'flow', 'machineCode']) if (JSON.stringify(v[k]) !== JSON.stringify(d[k] ?? null)) { v[k] = d[k] ?? null; changed = true; }
      if (changed) onUpdate?.(v);
      if (d.endedAt) stop();
    } catch { /* keep polling: the relay link has its own status */ } finally { busy = false; }
  }
  function start() { if (alive) return; alive = true; poll(); t = setInterval(poll, pollMs); }
  function stop() { alive = false; clearInterval(t); t = null; }
  return { start, stop, poll, view: () => v };
}

/** The code the visitor typed into the demo terminal goes to the demo Leeway (one try, as in a real terminal). */
export async function sendCode(api, code, { tries = 12, waitMs = 800 } = {}) {
  for (let i = 0; ; i++) {
    try { return await api('/demo/code', { method: 'POST', body: { code: String(code).trim().toUpperCase() } }); } catch (e) {
      // the demo machine may still be reading the phone's reveal: "not now" for a moment
      if (e?.code === 'not_now' && i < tries) { await new Promise((ok) => setTimeout(ok, waitMs)); continue; }
      throw e;
    }
  }
}
export const endDemo = (api) => api('/demo/end', { method: 'POST', body: {} }).catch(() => null);

/* ───────── views ───────── */

/** The DEMO ribbon on every console page while the paired machine is the demo agent. */
export function demoRibbon({ expiresAt, onEnd }) {
  const ms = Number(expiresAt) - Date.now();
  return h('div.cn-livedemo', { role: 'note' },
    h('b', { text: 'Demo' }),
    h('span', { text: `A real Leeway, sandboxed for you · no real money${Number.isFinite(ms) && ms > 0 ? ` · ends in ${left(ms)}` : ''}` }),
    onEnd ? h('button.cn-link', { type: 'button', text: 'End', on: { click: onEnd } }) : null);
}

/**
 * The demo machine's terminal: what `leeway-mcp console pair` shows, and the code box (index.js pairing step "confirm").
 * flow.phoneCode: the visitor types the phone's code here (v2). machineCode: the machine's own code (v3), printed here
 * for the visitor to type into the phone, the way a real terminal prints it.
 */
export function demoTerminal({ code, device, sent, error, onSubmit, flow = null, machineCode = null }) {
  const phoneCode = flow?.phoneCode !== false;
  const input = h('input.cn-term__in.mono', { value: '', maxlength: '11', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'XXXXX-XXXXX', 'aria-label': 'Type the code into the demo terminal' });
  const go = () => { const v = input.value.trim().toUpperCase(); if (v) onSubmit?.(v); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  const line = (t, cls = '') => h(`div.cn-term__l${cls}`, { text: t });
  return h('section.cn-term', { 'aria-label': 'Demo terminal' },
    h('div.cn-term__bar', null, h('i'), h('i'), h('i'), h('span.mono', { text: 'demo terminal · Leeway demo agent' })),
    h('div.cn-term__body.mono', null,
      line('$ leeway-mcp console pair --approve full --max-usd 10', '.cn-term__cmd'),
      line('This device: the phone may APPROVE held requests with its PIN, up to $10 each.'),
      line(device?.label ? `A phone started the pairing (${shown(device.label, 40)}, ${shown(device.id, 8)}).` : 'Waiting for the phone…'),
      device?.fingerprint ? line(`Phone key fingerprint: ${shown(device.fingerprint, 40)}`, '.cn-term__mute') : null,
      phoneCode ? line('Type the code shown on the phone:') : null,
      !phoneCode ? null : sent ? line(`> ${shown(sent, 11)}`, '.cn-term__typed') : h('div.cn-term__row', null, h('span', { text: '>' }), input,
        h('button.cn-btn.cn-btn--gold.cn-term__go', { type: 'button', on: { click: go } }, h('span', { text: 'Enter' }))),
      error ? line(shown(error, 200), '.cn-term__err') : null,
      // two-way pairing (v3): once the phone's code matched, the machine prints its own code for the phone, in the
      // order a real terminal prints it; v2 enrolls right after the phone's code
      sent && !error && !machineCode ? line(flow?.machineCode ? 'Checking the code…' : 'Checking the code, signing the enrollment with the demo owner key…', '.cn-term__mute') : null,
      machineCode && phoneCode ? line('The code matches.', '.cn-term__typed') : null,
      machineCode ? line('Type this code into the phone:') : null,
      machineCode ? line(shown(machineCode, 16), '.cn-term__code') : null,
      machineCode ? line('Waiting for the phone to confirm it, then enrolling with the demo owner key…', '.cn-term__mute') : null),
    phoneCode && !sent ? h('button.cn-link.cn-term__fill', { type: 'button', on: { click: () => { input.value = code || ''; input.focus(); } } }, 'Type the code from this screen for me') : null,
    h('p.cn-foot', { text: 'On your own machine this is your terminal. The code proves the phone and the machine saw the same keys: a relay in the middle cannot fake it.' }));
}

/** What the agent is doing: the newest lines last. */
// the demo agent's lines in plain English: "(session:S4F8…)" is "(from your budget session)", "(approval:…)" is
// "(you approved it)", an x402_pay line with a URL is "API call to" its host. Nothing else is changed.
const BY = { session: 'from your budget session', approval: 'you approved it', grant: 'from a standing grant', mandate: 'from a mandate' };
export function plainLine(t) {
  return String(t ?? '')
    .replace(/\((session|approval|grant|mandate):[A-Za-z0-9_-]+\)/g, (m, k) => `(${BY[k]})`)
    .replace(/\bx402_pay (https?:\/\/[^\s)]+)/g, (m, u) => { try { return `API call to ${new URL(u).host}`; } catch { return 'API call'; } })
    .replace(/\s*\((?:set )?LEEWAY_[A-Z0-9_]+(?:=[^)]*)?\)/g, '');
}
export function timelineCard({ events, phase }) {
  const list = (events || []).slice(-14);
  return h('section.cn-sec.cn-tl', null,
    h('div.cn-sec__head', null, h('h2', null, 'What the agent is doing'), h('span.cn-mute.cn-hint', { text: phase === 'done' ? 'Finished' : phase === 'running' ? 'Live' : '…' })),
    list.length ? h('ol.cn-tl__list', null, list.map((e) => h(`li.cn-tl__it.cn-tl__it--${TONE[e.status] || (e.kind === 'agent' ? 'agent' : 'mute')}`, null,
      h('i.cn-tl__dot', { 'aria-hidden': 'true' }),
      h('div.cn-tl__main', null,
        h('div.cn-tl__top', null, h('span.cn-tl__who', { text: KIND[e.kind] || 'Demo' }), h('span.cn-mute.num', { text: hhmm(new Date(Number(e.at) || Date.now()).toISOString()) })),
        h('b.cn-tl__t', { text: shown(plainLine(e.text), 220) }),
        e.detail ? h('span.cn-tl__d', { text: shown(plainLine(e.detail), 220) }) : null),
      Number.isFinite(Number(e.usd)) && e.usd != null && e.kind === 'leeway' ? h('span.cn-tl__usd.num', { text: usd(e.usd) }) : null)))
      : h('div.cn-empty.cn-empty--small', null, h('i.cn-spin'), h('p', { text: 'The agent starts in a moment.' })));
}

/** The end-of-demo summary (from the demo Leeway's own answers and its ledger check). */
export function summaryCard({ summary, onInstall, onAgain }) {
  const s = summary || {};
  const chip = (k, v, tone = '') => h(`div.cn-stat${tone ? `.cn-stat--${tone}` : ''}`, null, h('span', { text: k }), h('b.num', { text: v }));
  const held = s.held || {};
  return h('section.cn-card.cn-sum', null,
    h('span.cn-kicker', { text: 'Demo summary' }),
    h('h2.cn-sum__line.serif.gold', { text: shown(s.line || 'The demo ended.', 200) }),
    h('div.cn-stats', null,
      chip('Paid', `${Number(s.paid?.count) || 0} · ${usd(s.paid?.usd || 0)}`, 'ok'),
      chip('Held for you', held.count ? `${held.count}${held.approved ? ` · ${held.approved} approved` : ''}${held.denied ? ` · ${held.denied} denied` : ''}` : '0', 'gold'),
      chip('Refused by policy', String(Number(s.refused?.count) || 0), 'no'),
      chip('After your STOP', String(Number(s.stopped?.count) || 0), 'no')),
    s.ledger ? h('p.cn-mute', { text: s.ledger.ok ? `Leeway's ledger verifies: ${Number(s.ledger.entries) || 0} hash-chained entries.` : 'Leeway\'s ledger did not verify.' }) : null,
    s.network ? h('p.cn-mute', { text: `Nothing left the demo: ${Number(s.network.merchant_calls) || 0} merchant calls answered inside it, ${shown(s.network.settlement || 'simulated settlement', 80)}.` }) : null,
    h('div.cn-cta', null,
      h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: onInstall } }, icon('shield'), h('span', { text: 'Install on your own agent' })),
      onAgain ? h('button.cn-btn', { type: 'button', on: { click: onAgain } }, icon('bolt'), h('span', { text: 'Run the demo again' })) : null));
}

/** The page after the demo machine is gone (TTL, end): summary first, then the timeline. */
export function demoOver({ watch, onInstall, onAgain, onDone, backText = 'Back to the Console' }) {
  const v = watch || {};
  const why = { ttl: 'Its 20 minutes are over.', visitor: 'You ended it.', done: 'The agent finished its script.', cpu: 'It used too much CPU and was ended.', memory: 'It used too much memory and was ended.', pair_timeout: 'The pairing was not finished in time.', pair_failed: 'The pairing did not complete.', code_mismatch: 'The code did not match, so nothing was paired.' }[v.why || v.error?.code] || 'The demo agent has stopped.';
  return [
    h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'Demo · Leeway demo agent' })),
    h('h2.cn-h2', null, 'Demo ', h('span.serif.gold', { text: 'over' })),
    h('p.cn-lede', { text: `${why} Its sandbox, ledger and keys were deleted; this phone forgets the pairing.` }),
    v.summary ? summaryCard({ summary: v.summary, onInstall, onAgain }) : h('div.cn-cta', null,
      h('button.cn-btn.cn-btn--gold', { type: 'button', on: { click: onInstall } }, icon('shield'), h('span', { text: 'Install on your own agent' })),
      onAgain ? h('button.cn-btn', { type: 'button', on: { click: onAgain } }, icon('bolt'), h('span', { text: 'Run the demo again' })) : null),
    v.events?.length ? timelineCard({ events: v.events, phase: 'done' }) : null,
    h('button.cn-btn', { type: 'button', on: { click: onDone } }, h('span', { text: backText })),
  ];
}

/**
 * Before the demo machine is added to a phone that is already paired: it is added next to the owner's own machine and
 * never replaces it. own: what this phone shows for its current machine (label, short id).
 */
export function addDemoView({ own, onAdd, onBack, busy = false, error = '' }) {
  return [
    h('div.cn-pagehead', null, h('span.cn-kicker', { text: 'Demo · add a machine' })),
    h('h2.cn-h2', null, 'Add the ', h('span.serif.gold', { text: 'Leeway demo agent?' })),
    h('section.cn-card.cn-pairm', null, icon('shield', 'cn-pairm__ico'), h('div', null,
      h('b', { text: own?.label ? shown(own.label, 40) : 'Your Leeway' }),
      h('p', null, 'Stays paired on this phone', own?.id ? ' · machine ' : '', own?.id ? h('code', { text: shown(own.id, 12) }) : null))),
    h('p.cn-lede', { text: 'The demo agent is added as a second machine for up to 20 minutes. Your own pairing, its key and its PIN are not touched; when the demo ends this phone goes back to your Leeway.' }),
    error ? h('div.cn-banner.cn-banner--no', null, icon('x'), h('div', null, h('b', { text: 'The demo did not start' }), h('p', { text: shown(error, 200) }))) : null,
    h('div.cn-cta', null,
      h('button.cn-btn.cn-btn--live', { type: 'button', disabled: busy, on: { click: onAdd } }, busy ? h('i.cn-spin') : icon('agent'), h('span', { text: busy ? 'Starting the demo agent…' : 'Add the demo machine' })),
      h('button.cn-btn', { type: 'button', on: { click: onBack } }, h('span', { text: 'Back to my Leeway' }))),
  ];
}

