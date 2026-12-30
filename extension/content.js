// Leeway Guard · extension world. Binds the private channel from inject.js, asks the
// background to check each request, and shows the verdict in a closed shadow root that the
// page cannot read or restyle. The user always makes the final call.
// All UI is built with DOM APIs (no innerHTML), so no page-controlled string is ever parsed as HTML.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;

  /* ---------------- channel to inject.js ----------------
     Private both ways: the page can neither read it nor answer on it (THREAT_MODEL G3). The hand-over is synchronous
     and happens at document_start, before any page script exists (see inject.js): this side listens for
     'leeway-guard:main' (a MessagePort from inject.js), asks for it with 'leeway-guard:ext', confirms once and stops
     listening. A browser that does not hand the port across worlds gets a private event channel named by a random
     value instead. Nothing is sent with window.postMessage. */
  const EV_MAIN = 'leeway-guard:main', EV_EXT = 'leeway-guard:ext';
  let mode = null, port = null, evOut = null;
  const onMain = (e) => {
    if (mode) return;
    window.removeEventListener(EV_MAIN, onMain, true);
    const p = e.ports?.[0];
    if (p) {
      mode = 'port'; port = p;
      port.onmessage = (m) => { if (m.data?.type === 'check') handle(m.data.id, m.data.payload); };
      port.postMessage({ type: 'ack' });
      window.dispatchEvent(new CustomEvent(EV_EXT, { detail: 'port' }));
      return;
    }
    const name = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    mode = 'event'; evOut = `leeway-guard:${name}:ext`;
    window.addEventListener(`leeway-guard:${name}:main`, (ev) => {
      let m;
      try { m = JSON.parse(ev.detail); } catch { return; }
      if (m?.type === 'check') handle(m.id, m.payload);
    }, true);
    window.dispatchEvent(new CustomEvent(EV_EXT, { detail: name }));
  };
  window.addEventListener(EV_MAIN, onMain, true);
  window.dispatchEvent(new CustomEvent(EV_EXT)); // inject.js may have run first and be listening: ask it for the port
  const answer = (id, decision) => {
    if (mode === 'port') port?.postMessage({ id, decision });
    else if (mode === 'event') window.dispatchEvent(new CustomEvent(evOut, { detail: JSON.stringify({ id, decision }) }));
  };
  const timeout = (ms) => new Promise((_, bad) => setTimeout(() => bad(new Error('the check took too long')), ms));

  /* ---------------- leeway.icu only: "is Guard installed?" ----------------
     The live demo page (leeway.icu/guard/try/) dispatches 'leeway-guard:ping' and gets 'leeway-guard:pong' back, its
     detail a JSON string { guard: true, version, active } (active is false while Guard is switched off or paused for
     this site, so the page can say that no card will appear). On every other site the ping gets no answer. That only
     means Guard does not announce itself by name (up to 0.4.5 inject.js set a window.__leewayGuard global on every
     page): a page can still notice that its wallet provider is wrapped (see inject.js). Nothing is stored or sent
     anywhere; the answer is only this event, on this page. */
  if (location.hostname === 'leeway.icu') {
    window.addEventListener('leeway-guard:ping', async () => {
      let st = {};
      try { st = await api.runtime.sendMessage({ type: 'state' }); } catch { /* extension reloaded: still answer */ }
      const active = st.enabled !== false && !(st.paused || []).includes(location.host);
      let version = null;
      try { version = api.runtime.getManifest().version; } catch { /* no manifest access: version unknown */ }
      window.dispatchEvent(new CustomEvent('leeway-guard:pong', { detail: JSON.stringify({ guard: true, version, active }) }));
    });
  }

  /* One card at a time: requests that arrive while a card is open wait in order, and the open card says how many are
     waiting, so the user approves the request they read (up to 1.5.3 every request got its own full-screen card on top
     of the others, and Enter went to the newest). A card that follows another accepts no click or Enter for ARM_MS, so
     a double click meant for the first card cannot land on the next. More than MAX_WAITING waiting requests are
     rejected at once. */
  const MAX_WAITING = 5, ARM_MS = 600;
  const pending = [];
  let current = null; // the open card's ui
  // when the last card closed: a page sees the click that closed it (it bubbles out to the host) and can send the next
  // request at once, so a card shown within ARM_MS of the last one keeps Continue disabled for ARM_MS too
  let lastClosed = 0;
  const waitingChanged = () => current?.waiting(pending.length);
  async function handle(id, payload) {
    let st = {};
    try { st = await api.runtime.sendMessage({ type: 'state' }); } catch { /* extension reloaded: still protect */ }
    if (st.enabled === false || (st.paused || []).includes(location.host)) return answer(id, 'continue');
    if (pending.length >= MAX_WAITING) {
      toast({ tone: 'bad', title: 'Request rejected', body: [h('p', null, `This page sent more than ${MAX_WAITING} requests at once. Leeway Guard rejected the extra one; ask the site again if you meant it.`)] });
      return answer(id, 'reject');
    }
    pending.push({ id, payload, behind: !!current });
    waitingChanged();
    if (!current) next();
  }
  async function next() {
    const job = pending.shift();
    if (!job) return;
    try { await review(job); } finally { current = null; next(); }
  }
  async function review({ id, payload, behind }) {
    const ui = overlay(payload, { arm: behind ? ARM_MS : 0 });
    current = ui;
    waitingChanged();
    let result;
    try {
      result = await Promise.race([api.runtime.sendMessage({ type: 'analyze', payload }), timeout(12_000)]);
      if (result?.error) throw new Error(result.error);
    } catch (err) {
      result = { verdict: 'ERROR', error: err.message };
    }
    if (result.verdict === 'UNSUPPORTED' && !ui.finished) {
      ui.close();
      toast({ tone: 'warn', title: 'Not checked', body: [h('p', null, `Chain ${parseInt(result.chainId, 16) || result.chainId || '?'} is not supported yet. The request went to your wallet unchecked.`)] });
      return answer(id, 'continue');
    }
    const decision = await ui.show(result);
    // only the id the background gave this request: it keeps what the request named and acts on that alone
    if (result.request_id) api.runtime.sendMessage({ type: 'decision', decision, request_id: result.request_id }).catch(() => {});
    answer(id, decision);
  }

  /* ---------------- tiny DOM builder ---------------- */
  const SVG = 'http://www.w3.org/2000/svg';
  function h(tag, attrs, ...kids) {
    const svg = attrs?.svg || ['svg', 'g', 'path', 'defs', 'linearGradient', 'stop'].includes(tag);
    const el = svg ? document.createElementNS(SVG, tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false || k === 'svg') continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.setAttribute('class', v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false || kid === '') continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const mark = () => h('svg', { viewBox: '0 0 40 40', 'aria-hidden': 'true' },
    h('defs', null, h('linearGradient', { id: 'lgg', x1: '0', y1: '0', x2: '1', y2: '1' },
      h('stop', { offset: '0', 'stop-color': '#fff2c4' }), h('stop', { offset: '.45', 'stop-color': '#e7b94f' }), h('stop', { offset: '1', 'stop-color': '#8a5a17' }))),
    h('g', { fill: 'url(#lgg)', transform: 'translate(0 -1.2)' },
      h('g', { transform: 'rotate(8 20 20)' }, h('path', { d: 'M10 4V30.5H25Z' }), h('path', { d: 'M14.6 8.4 28.4 30.5H33Z' })),
      h('path', { d: 'M5 34.2h30l-2.6 3H7.6Z' })));

  /* ---------------- UI ---------------- */
  const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
  const money = (v) => (v == null ? '' : v >= 1000 ? '$' + Math.round(v).toLocaleString('en-US') : v >= 1 ? '$' + v.toFixed(2) : v === 0 ? '$0' : '$' + +v.toPrecision(2));
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 1 ? 6 : 4 }) : String(x); };
  const VERDICT = {
    SAFE_TO_SIGN: ['good', 'Looks safe', 'Nothing unusual found in the simulation.'],
    REVIEW: ['warn', 'Review carefully', 'Something here deserves a second look.'],
    DO_NOT_SIGN: ['bad', 'Do not sign', 'This matches a known way to lose funds.'],
    WILL_REVERT: ['bad', 'Will fail', 'The transaction would revert and only burn gas.'],
    ERROR: ['neutral', 'Could not check', 'Leeway could not finish the check. Decide carefully.'],
  };
  const LOADING = { tx: 'Simulating on live chain state', batch: 'Simulating every call in the batch', typed: 'Reading the signature', message: 'Reading the message', authorization: 'Reading the delegation', permissions: 'Reading the permission request' };

  function host() {
    const el = document.createElement('leeway-guard');
    el.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;';
    const root = el.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.append(style);
    (document.body || document.documentElement).appendChild(el);
    return { el, root };
  }
  const header = (origin) => h('header', null, mark(), h('b', null, 'Leeway Guard'), h('span', { class: 'site' }, origin));

  // The page cannot reach into the closed shadow root, but it can remove, move or restyle the host element. The card's
  // host is a child of <html> whose inline style (all:initial !important) beats any page stylesheet; while the card is
  // open, a host that is removed, moved under another element, restyled or given an attribute that hides it is put
  // back each time, and after MAX_TAMPER times the request is rejected, so a page that takes the card away never gets
  // the request through (up to 1.5.3 it waited for inject.js's 300 s timeout, which continued). A card with no
  // decision after DECIDE_MS is rejected too: no timeout ever counts as "continue".
  const HOST_CSS = 'all:initial !important;position:fixed !important;inset:0 !important;z-index:2147483647 !important;';
  const HIDING = ['hidden', 'inert', 'popover'];
  const MAX_TAMPER = 3, DECIDE_MS = 300_000;
  function protect(el, giveUp) {
    const want = el.getAttribute('style');
    let n = 0;
    const mo = new MutationObserver(() => {
      const moved = el.parentNode !== document.documentElement;
      const restyled = el.getAttribute('style') !== want || HIDING.some((a) => el.hasAttribute(a));
      if (!moved && !restyled) return;
      if (++n > MAX_TAMPER) { mo.disconnect(); el.remove(); giveUp(); return; }
      for (const a of HIDING) el.removeAttribute(a);
      if (restyled) el.style.cssText = HOST_CSS;
      if (moved) document.documentElement.appendChild(el);
      mo.takeRecords(); // our own repairs are not tampering
    });
    mo.observe(document, { childList: true, subtree: true });
    mo.observe(el, { attributes: true });
    return mo;
  }

  function overlay(payload, { arm = 0 } = {}) {
    const { el, root } = host();
    el.style.cssText = HOST_CSS;
    document.documentElement.appendChild(el); // not under <body>, which a page may hide or replace
    const queueLine = h('p', { class: 'queue', 'aria-live': 'polite' });
    const card = h('div', { class: 'card is-loading', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Leeway Guard' },
      header(payload.origin), queueLine,
      h('div', { class: 'verdict' }, h('i', { class: 'dot' }), h('div', null, h('b', null, 'Checking…'), h('span', null, LOADING[payload.kind] || LOADING.typed))),
      h('div', { class: 'shimmer' }, h('i'), h('i'), h('i')));
    root.append(h('div', { class: 'bd' }, card));
    let done, finished = false, onKey = null;
    const picked = new Promise((r) => { done = r; });
    let mo = null, timer = null;
    const close = () => { mo?.disconnect(); clearTimeout(timer); el.remove(); };
    const finish = (d) => {
      if (finished) return;
      finished = true;
      lastClosed = Date.now();
      if (onKey) document.removeEventListener('keydown', onKey, true);
      close();
      done(d);
    };
    const giveUp = (why) => { finish('reject'); toast({ tone: 'bad', title: 'Request rejected', body: [h('p', null, why)] }); };
    mo = protect(el, () => giveUp('This page kept removing or hiding Leeway Guard\'s card, so the request was rejected before it reached your wallet.'));
    timer = setTimeout(() => giveUp('No decision in 5 minutes, so the request was rejected. Ask the site again when you are ready.'), DECIDE_MS);
    return {
      close,
      get finished() { return finished; }, // rejected already (the page took the card away)
      waiting(n) { if (n) queueLine.replaceChildren(`${n} more request${n === 1 ? '' : 's'} from this site waiting after this one`); else queueLine.replaceChildren(); },
      show(r) {
        if (finished) return picked;
        const [tone, title, sub] = VERDICT[r.verdict] || VERDICT.REVIEW;
        const bad = tone === 'bad';
        const meta = [r.method, r.chain, r.sender ? `as ${short(r.sender)}` : '', r.gas?.cost_usd != null ? `gas ${money(r.gas.cost_usd)}` : ''].filter(Boolean).join(' · ');
        const warns = r.warnings || [];
        onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish('reject'); } };
        const reject = h('button', { class: `b ${bad ? 'b-primary' : 'b-ghost'}`, 'data-d': 'reject', onclick: () => finish('reject') }, 'Reject');
        const go = h('button', { class: `b ${bad ? 'b-ghost b-small' : 'b-primary'}`, 'data-d': 'continue', onclick: () => finish('continue') }, bad ? 'Sign anyway' : 'Continue to wallet');
        card.className = `card t-${tone}`;
        card.replaceChildren(...[
          header(payload.origin), queueLine,
          h('div', { class: 'verdict' }, h('i', { class: 'dot' }), h('div', null, h('b', null, title), h('span', null, r.error || r.summary || sub))),
          meta ? h('p', { class: 'meta' }, meta) : null,
          r.revert_reason ? h('p', { class: 'revert' }, `↯ ${r.revert_reason}`) : null,
          section(r),
          warns.length ? h('ul', { class: 'warns' }, warns.map((w) => h('li', { class: w.severity === 'high' ? 'hi' : w.severity === 'info' ? 'ok' : 'md' }, w.message))) : null,
          h('footer', null, reject, go),
          h('small', { class: 'foot' }, 'Checked locally · nothing was signed · ', h('span', null, 'See what you sign.')),
        ].filter(Boolean));
        document.addEventListener('keydown', onKey, true);
        const soon = !arm && Date.now() - lastClosed < ARM_MS;
        if (soon) { go.disabled = true; setTimeout(() => { if (!finished) go.disabled = false; }, ARM_MS); }
        if (!arm) (bad || soon ? reject : go).focus();
        else {
          reject.disabled = go.disabled = true; // Escape still rejects
          setTimeout(() => { if (finished) return; reject.disabled = go.disabled = false; (bad ? reject : go).focus(); }, arm);
        }
        return picked;
      },
    };
  }

  const spender = (addr, isContract) => [h('code', null, short(addr)), isContract === false ? [' ', h('em', null, 'wallet')] : null];
  const CALL_TONE = { SAFE_TO_SIGN: 'good', REVIEW: 'warn', WILL_REVERT: 'bad', DO_NOT_SIGN: 'bad' };
  function section(r) {
    const rows = [];
    const tops = (r.calls || []).filter((c) => !c.inner && !c.step).length;
    for (const c of r.calls || []) {
      // a batch call: "Call 2 of 3: …"; an inner call of a Multicall3 / Safe wrapper: "Inner call 2.1: …", indented by depth
      const tone = CALL_TONE[c.verdict] || 'warn';
      // a step of a Universal Router call: "Step 2: Send all USDC to 0x… (not you)", indented by sub-plan depth
      rows.push(c.step
        ? h('div', { class: `row call step d${Math.min(Number(c.depth) || 1, 3)} c-${tone}` }, h('i', null, String(c.ref)), h('b', null, `Step ${c.ref}: ${c.label}`), c.note ? h('span', null, c.note) : null)
        : c.inner
        ? h('div', { class: `row call inner d${Math.min(Number(c.depth) || 1, 3)} c-${tone}` }, h('i', null, String(c.ref)), h('b', null, `Inner call ${c.ref}: ${c.label}`), c.note ? h('span', null, c.note) : null)
        : h('div', { class: `row call c-${tone}` }, h('i', null, String(c.index)), h('b', null, `Call ${c.index} of ${tops}: ${c.label}`), c.note ? h('span', null, c.note) : null));
    }
    for (const c of r.asset_changes || []) {
      rows.push(h('div', { class: `row ${c.direction}` }, h('i', null, c.direction === 'out' ? '−' : '+'), h('b', null, `${num(c.amount)} ${c.symbol}`), h('span', null, money(c.value_usd))));
    }
    // revokes the simulation confirmed for your account or your Safe (approve(x, 0), Permit2 approve(…, 0), Permit2
    // lockdown): calm rows, never the red spender warning
    for (const x of r.revokes || []) {
      rows.push(h('div', { class: 'row rev' }, h('i', null, '↺'), h('b', null, 'Revoke: sets allowance to 0'), h('span', null, `${x.symbol || 'token'}${x.via ? ` via ${x.via}` : ''}${x.account ? ` · account ${short(x.account)}` : ''} · spender `, h('code', null, short(x.spender)))));
    }
    // revoke-shaped calls the simulation did not confirm: a neutral row (the card is at least "Review carefully")
    for (const x of r.revokes_unconfirmed || []) {
      rows.push(h('div', { class: 'row unc' }, h('i', null, '?'), h('b', null, 'Revoke-shaped call · could not confirm your allowance changes'), h('span', null, `${x.symbol || 'token'} · spender `, h('code', null, short(x.spender)))));
    }
    for (const a of r.approvals || []) {
      // approve(x, 0): a revoke. An info row, never the red spender warning (the allowance goes away)
      if (a.type !== 'all_nfts' && !a.operator && a.amount != null && a.amount !== 'unlimited' && Number(a.amount) === 0) {
        rows.push(h('div', { class: 'row rev' }, h('i', null, '↺'), h('b', null, 'Revoke: sets allowance to 0'), h('span', null, `${a.symbol || 'token'} · spender `, h('code', null, short(a.spender)))));
        continue;
      }
      const what = a.type === 'all_nfts' ? `All ${a.collection_name ? `${a.collection_name} ` : ''}NFTs` : `${a.amount === 'unlimited' ? 'Unlimited' : num(a.amount)} ${a.symbol}`;
      rows.push(h('div', { class: 'row appr' }, h('i', null, '!'), h('b', null, what), h('span', null, 'approve → ', spender(a.spender || a.operator, a.spender_is_contract))));
    }
    for (const g of r.grants || []) {
      rows.push(h('div', { class: 'row appr' }, h('i', null, '✎'), h('b', null, `${g.amount === 'unlimited' ? 'Unlimited' : num(g.amount)} ${g.symbol}`),
        // Permit2 grants carry a sentence in plain words (spender, amount, until when, how long the signature can be used)
        g.text ? h('span', null, g.text, g.spender_is_contract === false ? [' ', h('em', null, 'wallet')] : null)
          : h('span', null, `${g.standard} → `, spender(g.spender, g.spender_is_contract), g.valid_until ? ` · until ${g.valid_until}` : null)));
    }
    if (r.message) rows.push(h('div', { class: 'row msg' }, h('pre', null, r.message)));
    for (const d of r.details || []) rows.push(h('div', { class: 'row det' }, h('code', null, d)));
    // "no assets move" only when a complete, traced simulation showed none; a card without one (simulated: false, set by
    // the worker) says the asset changes are unknown
    if (!rows.length && r.kind === 'tx' && r.verdict !== 'ERROR') {
      const unknown = r.simulated === false || r.traced === false;
      rows.push(h('div', { class: 'row det' }, h('span', null, unknown ? 'Asset changes unknown: Guard could not fully simulate this request' : 'No assets leave or enter your wallet')));
    }
    return rows.length ? h('div', { class: 'rows' }, rows) : null;
  }

  function toast({ tone = 'neutral', title, body }) {
    const { el, root } = host();
    el.style.cssText = 'all:initial;position:fixed;right:20px;bottom:20px;z-index:2147483647;';
    root.append(h('div', { class: `toast t-${tone}` },
      h('header', null, mark(), h('b', null, title), h('button', { 'aria-label': 'Close', onclick: () => el.remove() }, '×')),
      body));
    setTimeout(() => el.remove(), 12_000);
    return el;
  }

  let pendingToast = null;
  api.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'leeway-toast') return;
    pendingToast?.remove();
    if (msg.pending) { pendingToast = toast({ title: 'Scanning…', body: [h('p', null, 'Checking the address on 4 chains.')] }); return; }
    pendingToast = null;
    const r = msg.result || {};
    if (r.error) return toast({ title: 'Scan failed', body: [h('p', null, r.error)] });
    if (r.type === 'token') {
      const tone = r.risk_score >= 60 ? 'bad' : r.risk_score >= 30 ? 'warn' : 'good';
      return toast({ tone, title: `${r.symbol} · risk ${r.risk_score}/100`, body: [
        h('p', { class: 'v' }, r.verdict),
        h('p', { class: 'sub' }, `${r.name} on ${r.chain} · ${Number(r.holders).toLocaleString('en-US')} holders`),
        r.flags?.length ? h('ul', { class: 'warns' }, r.flags.slice(0, 4).map((f) => h('li', { class: tone === 'bad' ? 'hi' : 'md' }, f))) : null,
      ] });
    }
    toast({ tone: r.flagged ? 'bad' : 'good', title: r.flagged ? 'Flagged address' : 'Address looks clean', body: [
      h('p', { class: 'sub' }, h('code', null, short(r.address))),
      h('p', null, r.flagged ? r.flags.join(', ') : 'No phishing, drainer or sanctions reports.'),
    ] });
  });

  /* ---------------- "Guarded by Leeway" badge ----------------
     A page that links a Leeway agent profile (https://leeway.icu/agent/<slug>) claims the agent is guarded. The
     background fetches the profile (/agent/<slug>.json) and verifies its signed statement locally with the approved key
     pinned (lib/badge.js, docs/specs/agent-profile-v1.md); this shows the verdict of the first profile the page links, once
     per page load, and names any other profile it links as not checked. The pattern is
     the same as PROFILE_RE in lib/badge.js (content scripts cannot import; test/badge.test.mjs checks they match). */
  const PROFILE_RE = /^https:\/\/leeway\.icu\/agent\/((?![a-z0-9-]*--)[a-z0-9][a-z0-9-]{1,30}[a-z0-9])\/?(?:[?#].*)?$/;
  // NOT_FOUND: leeway.icu answered that no profile is published under this name (a claim nobody backs); UNAVAILABLE:
  // no answer or an unreadable file ("not checked")
  const BADGE_TONE = { VALID: 'good', EXPIRED: 'warn', INVALID: 'bad', NOT_FOUND: 'warn', UNAVAILABLE: 'neutral' };
  const BADGE_TITLE = { UNAVAILABLE: 'not checked', NOT_FOUND: 'no profile found' };
  const fp = (f) => { const x = String(f || '').replace(/:/g, ''); return x.length > 16 ? `${x.slice(0, 8)}…${x.slice(-8)}` : x || '?'; };
  const MAX_SLUGS = 3; // as in lib/badge.js (test/badge.test.mjs checks they match)
  // the distinct profiles the page links, in order: at most MAX_SLUGS + 1, enough to say "more than MAX_SLUGS"
  const pageSlugs = () => {
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) { const m = PROFILE_RE.exec(a.href); if (m && !out.includes(m[1])) { out.push(m[1]); if (out.length > MAX_SLUGS) break; } }
    return out;
  };
  const named = (xs, more = false) => xs.map((x) => `leeway.icu/agent/${x}`).join(', ') + (more ? ', …' : '');
  // one profile is fetched per page load (the first one linked: docs/specs/agent-profile-v1.md section 7). Any other
  // profile the page links, then or later, is named on the card as not checked, and a VALID check is no longer green
  let badgeDone = false, badgeShown = false, checked = null, lateWarned = false, badgeObserver = null;
  async function badgeCheck() {
    if (location.hostname === 'leeway.icu' || lateWarned) return;
    const slugs = pageSlugs();
    if (!slugs.length) return;
    if (badgeDone) { if (badgeShown) lateLink(slugs); return; }
    badgeDone = true;
    const slug = slugs[0], others = slugs.slice(1);
    checked = new Set(slugs);
    let st = {};
    try { st = await api.runtime.sendMessage({ type: 'state' }); } catch { return stopBadgeWatch(); }
    if (st.enabled === false || (st.paused || []).includes(location.host)) return stopBadgeWatch();
    let r;
    try { r = await api.runtime.sendMessage({ type: 'badge', slug }); } catch (e) { r = { status: 'UNAVAILABLE', reason: e.message }; }
    const status = r?.status in BADGE_TONE ? r.status : 'UNAVAILABLE';
    badgeShown = true;
    toast({ tone: others.length && status === 'VALID' ? 'warn' : BADGE_TONE[status], title: `Guarded by Leeway · ${BADGE_TITLE[status] ?? status}`, body: [
      h('p', { class: 'sub' }, 'This page links the profile ', h('code', null, `leeway.icu/agent/${slug}`), r?.name ? [' · ', String(r.name).slice(0, 80)] : null, r?.agent ? [' · agent ', h('code', null, String(r.agent).slice(0, 32))] : null),
      others.length ? h('p', null, `It also links ${others.length === 1 ? 'another profile' : 'other profiles'} (${named(others, slugs.length > MAX_SLUGS)}), not checked: this card is about the first one only.`) : null,
      (status === 'VALID' || status === 'EXPIRED') && r.summary ? h('p', null, String(r.summary).slice(0, 240)) : null,
      status === 'VALID' ? h('p', { class: 'sub' }, `Signed statement, valid until ${String(r.expires_at).slice(0, 10)}, by owner key ${fp(r.fingerprint)}: the key Leeway reviewed for this profile.`) : null,
      status === 'EXPIRED' ? h('p', { class: 'sub' }, `The statement expired on ${String(r.expires_at).slice(0, 10)}: the badge is not current.`) : null,
      status === 'INVALID' ? h('p', null, `The profile does not verify (${r.reason || 'unknown reason'}): treat the badge as decoration.`) : null,
      status === 'UNAVAILABLE' ? h('p', null, `Could not check the badge: ${r?.reason || 'no answer'}.`) : null,
      status === 'NOT_FOUND' ? h('p', null, 'No Leeway profile found for this agent.') : null,
      status === 'NOT_FOUND' ? null : h('p', { class: 'sub' }, 'Checked locally with the Leeway Verified verifier. Not a certification.'),
    ] });
    lateLink(pageSlugs());
  }
  // a profile link the page added after the check: named once, never fetched
  function lateLink(slugs) {
    const added = slugs.filter((x) => !checked.has(x));
    if (!added.length || lateWarned) return;
    lateWarned = true;
    stopBadgeWatch();
    toast({ tone: 'warn', title: 'Guarded by Leeway · another profile linked', body: [
      h('p', null, `After the check, this page added a link to ${named(added)}. It was not checked: the Guarded by Leeway card shown on this page is about the profile checked first only.`),
    ] });
  }
  function stopBadgeWatch() { badgeObserver?.disconnect(); badgeObserver = null; }
  // links rendered by scripts, now or later: a mutation schedules one scan, at most one a second
  let badgeTimer = null;
  const scheduleBadge = () => {
    if (location.hostname === 'leeway.icu') return;
    badgeCheck().catch(() => {});
    if (typeof MutationObserver !== 'function' || badgeObserver) return;
    badgeObserver = new MutationObserver(() => { if (!badgeTimer) badgeTimer = setTimeout(() => { badgeTimer = null; badgeCheck().catch(() => {}); }, 1000); });
    badgeObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scheduleBadge, { once: true }); else scheduleBadge();

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .bd { position: fixed; inset: 0; display: grid; place-items: center; padding: 16px; background: rgba(3, 3, 6, .62); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); animation: fade .2s ease both; font: 14px/1.45 "Inter", system-ui, -apple-system, "Segoe UI", sans-serif; color: #ececf1; }
    .card { position: relative; width: min(420px, 100%); max-height: calc(100vh - 32px); overflow: auto; padding: 18px 18px 14px; border-radius: 16px; border: 1px solid rgba(231, 185, 79, .28); background: radial-gradient(120% 70% at 50% -10%, rgba(231, 185, 79, .14), transparent 60%), linear-gradient(180deg, #121219, #0a0a10); box-shadow: 0 40px 100px -30px rgba(0, 0, 0, .9), 0 0 0 1px rgba(255, 255, 255, .03) inset, 0 0 60px -30px rgba(231, 185, 79, .6); animation: pop .32s cubic-bezier(.2, .9, .2, 1.1) both; }
    header { display: flex; align-items: center; gap: 9px; margin-bottom: 14px; }
    header svg { width: 22px; height: 22px; flex: none; filter: drop-shadow(0 2px 8px rgba(231, 185, 79, .4)); }
    header b { font: 600 13.5px/1 "Instrument Sans", "Inter", system-ui, sans-serif; letter-spacing: .06em; text-transform: uppercase; }
    header .site { margin-left: auto; font: 11.5px/1 "JetBrains Mono", ui-monospace, Consolas, monospace; color: #8a8a99; max-width: 46%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .verdict { display: flex; gap: 12px; align-items: center; padding: 14px; border-radius: 12px; border: 1px solid rgba(255, 255, 255, .08); background: rgba(255, 255, 255, .02); }
    .verdict b { display: block; font: 600 18px/1.2 "Instrument Sans", "Inter", system-ui, sans-serif; letter-spacing: -.01em; }
    .verdict span { display: block; font-size: 12.5px; color: #a6a6b4; margin-top: 2px; }
    .dot { flex: none; width: 12px; height: 12px; border-radius: 50%; background: #8a8a99; box-shadow: 0 0 0 4px rgba(138, 138, 153, .15); }
    .is-loading .dot { background: #e7b94f; box-shadow: 0 0 0 4px rgba(231, 185, 79, .15); animation: pulse 1s ease-in-out infinite; }
    .t-good .verdict { border-color: rgba(33, 211, 107, .35); background: rgba(33, 211, 107, .06); } .t-good .dot { background: #21d36b; box-shadow: 0 0 0 4px rgba(33, 211, 107, .18), 0 0 14px #21d36b; } .t-good .verdict b { color: #3ee084; }
    .t-warn .verdict { border-color: rgba(255, 176, 32, .4); background: rgba(255, 176, 32, .06); } .t-warn .dot { background: #ffb020; box-shadow: 0 0 0 4px rgba(255, 176, 32, .18), 0 0 14px #ffb020; } .t-warn .verdict b { color: #ffc04d; }
    .t-bad { border-color: rgba(255, 70, 70, .45); box-shadow: 0 40px 100px -30px rgba(0, 0, 0, .9), 0 0 70px -25px rgba(255, 59, 59, .55); }
    .t-bad .verdict { border-color: rgba(255, 70, 70, .45); background: rgba(255, 59, 59, .08); } .t-bad .dot { background: #ff4545; box-shadow: 0 0 0 4px rgba(255, 69, 69, .2), 0 0 16px #ff4545; } .t-bad .verdict b { color: #ff6b6b; }
    .queue { margin: -4px 2px 10px; font: 600 11.5px/1.4 "JetBrains Mono", ui-monospace, Consolas, monospace; color: #e7b94f; } .queue:empty { display: none; }
    .b:disabled { opacity: .55; cursor: default; }
    .meta { margin: 10px 2px 0; font: 11.5px/1.5 "JetBrains Mono", ui-monospace, Consolas, monospace; color: #8a8a99; overflow-wrap: anywhere; }
    .revert { margin: 10px 0 0; padding: 9px 11px; border-radius: 9px; font: 12px/1.4 "JetBrains Mono", ui-monospace, Consolas, monospace; color: #ffd0d0; background: rgba(255, 59, 59, .07); border: 1px dashed rgba(255, 59, 59, .4); }
    .rows { display: grid; gap: 6px; margin-top: 12px; }
    .row { display: grid; grid-template-columns: 20px 1fr; gap: 2px 10px; align-items: baseline; padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(255, 255, 255, .07); background: #0c0c13; }
    .row i { font: 700 15px/1 "JetBrains Mono", ui-monospace, Consolas, monospace; font-style: normal; text-align: center; grid-row: span 2; align-self: center; }
    .row b { font: 600 14.5px/1.3 "Instrument Sans", "Inter", system-ui, sans-serif; overflow-wrap: anywhere; }
    .row span { font-size: 12px; color: #9a9aa8; grid-column: 2; }
    .row.out { border-left: 2px solid rgba(255, 69, 69, .7); } .row.out i { color: #ff5a5a; }
    .row.in { border-left: 2px solid rgba(33, 211, 107, .7); } .row.in i { color: #21d36b; }
    .row.appr { border-color: rgba(255, 176, 32, .3); background: repeating-linear-gradient(-45deg, rgba(255, 176, 32, .04) 0 8px, transparent 8px 16px), #0c0c13; } .row.appr i { color: #ffb020; }
    .t-bad .row.appr { border-color: rgba(255, 69, 69, .4); background: repeating-linear-gradient(-45deg, rgba(255, 59, 59, .06) 0 8px, transparent 8px 16px), #0c0c13; } .t-bad .row.appr i, .t-bad .row.appr b { color: #ff8a8a; }
    .row.rev { border-left: 2px solid rgba(120, 160, 255, .6); } .row.rev i { color: #8fb0ff; }
    .row.unc { border-left: 2px solid rgba(160, 160, 175, .6); } .row.unc i { color: #a0a0af; }
    .row.call b { font-size: 13px; } .row.call i { font-size: 12px; color: #8a8a99; }
    .row.step.d2 { margin-left: 12px; } .row.step.d3 { margin-left: 24px; } .row.inner { margin-left: 12px; } .row.inner.d2 { margin-left: 24px; } .row.inner.d3 { margin-left: 36px; } .row.inner i { font-size: 10.5px; }
    .row.c-good { border-left: 2px solid rgba(33, 211, 107, .7); } .row.c-warn { border-left: 2px solid rgba(255, 176, 32, .8); }
    .row.c-bad { border-left: 2px solid rgba(255, 69, 69, .8); background: rgba(255, 59, 59, .05); } .row.c-bad i, .row.c-bad span { color: #ff8a8a; }
    .row.det, .row.msg { grid-template-columns: 1fr; } .row.det code { font-size: 11.5px; color: #c9c9d4; }
    .row.msg pre { margin: 0; max-height: 170px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 11.5px/1.55 "JetBrains Mono", ui-monospace, Consolas, monospace; color: #d6d6de; }
    code { font-family: "JetBrains Mono", ui-monospace, Consolas, monospace; color: #e6e6ee; }
    em { font-style: normal; font: 600 9.5px/1 "JetBrains Mono", ui-monospace, Consolas, monospace; letter-spacing: .06em; text-transform: uppercase; padding: 2px 5px; border-radius: 3px; color: #1a0505; background: #ff5a5a; vertical-align: 1px; }
    .warns { list-style: none; margin: 12px 2px 0; padding: 0; display: grid; gap: 6px; }
    .warns li { position: relative; padding-left: 18px; font-size: 12.5px; color: #d6d6de; overflow-wrap: anywhere; }
    .warns li::before { content: "▲"; position: absolute; left: 0; top: 2px; font-size: 9px; }
    .warns .hi::before { color: #ff4545; } .warns .md::before { color: #ffb020; }
    .warns .ok { color: #a6a6b4; } .warns .ok::before { content: "●"; color: #21d36b; }
    footer { display: flex; gap: 8px; justify-content: flex-end; align-items: center; margin-top: 16px; }
    .b { cursor: pointer; border-radius: 10px; padding: 11px 16px; font: 600 13px/1 "Inter", system-ui, sans-serif; letter-spacing: .02em; border: 1px solid transparent; transition: transform .15s, box-shadow .2s, background .2s; }
    .b:focus-visible { outline: 2px solid #ffdf92; outline-offset: 2px; }
    .b-primary { flex: 1; color: #1a1205; background: linear-gradient(180deg, #fff2c4, #e7b94f 45%, #b98327); box-shadow: 0 10px 26px -10px rgba(231, 185, 79, .8), inset 0 1px 0 rgba(255, 255, 255, .6); }
    .b-primary:hover { transform: translateY(-1px); box-shadow: 0 14px 30px -10px rgba(231, 185, 79, .9), inset 0 1px 0 rgba(255, 255, 255, .6); }
    .b-ghost { color: #e6e6ee; background: rgba(255, 255, 255, .04); border-color: rgba(255, 255, 255, .12); }
    .b-ghost:hover { background: rgba(255, 255, 255, .08); }
    .b-small { flex: none; padding: 11px 12px; font-size: 12px; color: #a6a6b4; }
    .foot { display: block; margin-top: 12px; text-align: center; font: 10.5px/1.4 "JetBrains Mono", ui-monospace, Consolas, monospace; color: #6d6d7d; letter-spacing: .02em; }
    .foot span { color: #c9a24a; }
    .shimmer { display: grid; gap: 6px; margin-top: 12px; }
    .shimmer i { height: 40px; border-radius: 10px; background: linear-gradient(90deg, #0e0e15, #17171f, #0e0e15); background-size: 200% 100%; animation: sh 1.1s linear infinite; }
    .toast { width: 320px; padding: 12px 14px 13px; border-radius: 14px; border: 1px solid rgba(231, 185, 79, .3); background: linear-gradient(180deg, #121219, #0a0a10); box-shadow: 0 24px 60px -20px rgba(0, 0, 0, .9); color: #ececf1; font: 13px/1.45 "Inter", system-ui, sans-serif; animation: pop .3s cubic-bezier(.2, .9, .2, 1.1) both; }
    .toast header { margin-bottom: 8px; } .toast header b { font-size: 12.5px; letter-spacing: .02em; text-transform: none; }
    .toast header button { margin-left: auto; cursor: pointer; border: 0; background: none; color: #8a8a99; font-size: 18px; line-height: 1; }
    .toast p { margin: 0 0 4px; color: #cfcfd8; } .toast .v { font-weight: 600; } .toast .sub { font-size: 12px; color: #8a8a99; }
    .toast.t-good { border-color: rgba(33, 211, 107, .45); } .toast.t-good .v { color: #3ee084; }
    .toast.t-warn { border-color: rgba(255, 176, 32, .5); } .toast.t-warn .v { color: #ffc04d; }
    .toast.t-bad { border-color: rgba(255, 69, 69, .55); } .toast.t-bad .v { color: #ff6b6b; }
    @keyframes fade { from { opacity: 0; } }
    @keyframes pop { from { opacity: 0; transform: translateY(10px) scale(.97); } }
    @keyframes pulse { 50% { opacity: .35; } }
    @keyframes sh { to { background-position: -200% 0; } }
    @media (prefers-reduced-motion: reduce) { .bd, .card, .toast, .shimmer i, .is-loading .dot { animation: none; } }
  `;
})();
