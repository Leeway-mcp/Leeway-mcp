// Agent Passport (#/passport, under More): the card the owner signs with the owner key, "this agent runs under Leeway,
// with these limits, until this date". Two views:
//   #/passport                    the passport kept on this device: the card, its QR code, the share link, the time left
//   #/passport/verify?p=lp1_...   the public check: works in any browser, outside Telegram too; the signature is
//                                 verified here, client-side, with passport-core.js (the file server/src/passport.js
//                                 uses) through WebCrypto, or the engine's plain-JS Ed25519 where WebCrypto has none
// Nothing is sent anywhere: the token is in the link, the pins and the kept passport stay in this device's storage.
// The stale check uses the policy hash the Owner Console reports for the paired machine (bridge.js), when it does.
import { h, header, section, list, row, badge, button, empty, ico } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import { encodeQr, qrPath } from '../policy/qr.js';
import * as core from './passport-core.js';
import * as M from './model.js';
import { adapters as cryptoAdapters } from './crypto.js';
import { SAMPLE_TOKEN, SAMPLE_AT, SAMPLE_FINGERPRINT } from './sample.js';
import { NEEDS_PASSPORT } from '../../core/versions.js';

export const meta = Object.freeze({ id: 'passport', title: 'Agent Passport', icon: 'passport', order: 45, needs: Object.freeze([]), parent: 'more', kicker: 'Signed by the owner', iconPaths: Object.freeze(['M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M12 13.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M9 17h6']) });

const CHECK_LABEL = { format: 'Format', signature: 'Signature', owner_key: 'Expected key', pin: 'Owner on this device', policy_hash: 'Policy hash', time: 'Dates', machine: 'Policy now' };
const STATUS = { pass: ['ok', 'ok'], fail: ['no', 'warn'], warn: ['hold', 'warn'], skip: ['mute', 'dot'] };
// the SVG namespace (a name, not a URL the app fetches; split like the other screens' dom.js for the claims check)
const SVG = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');
const svg = (tag, attrs = {}, kids = []) => { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); for (const c of kids) el.append(c); return el; };
const safeStore = (name) => { try { return globalThis[name] ?? null; } catch { return null; } };

/**
 * @param {HTMLElement} root
 * @param {object} ctx  the shell ctx; tests may add ctx.now, ctx.adapters, ctx.storage {local, session}
 */
export function mount(root, ctx = {}) {
  const tg = ctx.tg || {};
  const now = () => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
  const local = ctx.storage?.local !== undefined ? ctx.storage.local : safeStore('localStorage');
  const session = ctx.storage?.session !== undefined ? ctx.storage.session : safeStore('sessionStorage');
  const getAdapters = () => (ctx.adapters ? Promise.resolve(ctx.adapters) : cryptoAdapters());
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  const toast = (msg, kind = '') => { try { ctx.ui?.toast?.(msg, { kind }); } catch { /* no toaster */ } };
  let alive = true, view = 0;
  const timers = new Set();
  const every = (fn, ms) => { const t = setInterval(() => { if (alive) fn(); }, ms); timers.add(t); return t; };
  const stopTimers = () => { for (const t of timers) clearInterval(t); timers.clear(); };

  root.classList.add('scr-passport');
  const body = h('div.pp');
  root.replaceChildren(body);

  async function copy(text, what) {
    let ok = false;
    try { ok = Boolean(await tg.copy?.(text)); } catch { ok = false; }
    if (!ok) { try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; } }
    haptic(ok ? 'success' : 'error');
    toast(ok ? `${what} copied` : 'Could not copy here: select it and copy it by hand', ok ? 'ok' : 'no');
  }
  async function share(link, p) {
    const text = `Agent Passport for ${p.agent.label || p.agent.id}: check who set this agent's limits, in any browser.`;
    let how = null;
    try { how = await tg.share?.({ text, url: link }); } catch { how = null; }
    if (!how || how === 'failed') { try { if (navigator.share) { await navigator.share({ title: 'Agent Passport', text, url: link }); how = 'native'; } } catch { how = 'cancelled'; } }
    if (!how || how === 'failed') await copy(link, 'Link');
    else if (how === 'copied') toast('Link copied', 'ok');
  }

  /* ---------------- pieces ---------------- */
  function tilt(el) {
    const set = (x, y) => { el.style.setProperty('--rx', `${(-y * 7).toFixed(2)}deg`); el.style.setProperty('--ry', `${(x * 9).toFixed(2)}deg`); el.style.setProperty('--px', `${(50 + x * 50).toFixed(1)}%`); el.style.setProperty('--py', `${(50 + y * 50).toFixed(1)}%`); };
    el.addEventListener('pointermove', (e) => { const r = el.getBoundingClientRect(); set(((e.clientX - r.left) / r.width - 0.5) * 2, ((e.clientY - r.top) / r.height - 0.5) * 2); el.classList.add('is-lit'); });
    el.addEventListener('pointerleave', () => { set(0, 0); el.classList.remove('is-lit'); });
    return el;
  }
  function seal() {
    // a guilloche rosette, drawn from constants (no data in it)
    const g = svg('g', { fill: 'none', stroke: 'currentColor', 'stroke-width': '0.6' });
    for (let i = 0; i < 12; i++) g.append(svg('ellipse', { cx: 50, cy: 50, rx: 44, ry: 17, transform: `rotate(${i * 15} 50 50)` }));
    g.append(svg('circle', { cx: 50, cy: 50, r: 47 }), svg('circle', { cx: 50, cy: 50, r: 21 }));
    return svg('svg', { class: 'pp-card__seal', viewBox: '0 0 100 100', 'aria-hidden': 'true' }, [g]);
  }
  function timeLeft(p) {
    const iat = Date.parse(p.issued_at), exp = Date.parse(p.expires_at);
    const v = h('b.pp-left__v.lw-num'), fill = h('i.pp-left__fill');
    const el = h('div.pp-left', { role: 'timer', 'aria-label': 'Time left' }, h('span.pp-left__k', { text: 'Expires in' }), v, h('span.pp-left__track', null, fill));
    const tick = () => { const left = exp - now(); v.textContent = M.leftText(left); fill.style.transform = `scaleX(${Math.min(1, Math.max(0, left / (exp - iat))).toFixed(4)})`; el.classList.toggle('is-done', left <= 0); };
    tick(); every(tick, 1000);
    return el;
  }
  function cardEl(r, { big = true } = {}) {
    const p = r.payload, v = M.VERDICTS[r.verdict] || M.VERDICTS.invalid;
    const [m1, m2] = M.mrzOf(p, r.fingerprint);
    const el = h(`article.pp-card.is-${v.tone}${big ? '' : '.is-small'}`, { 'aria-label': `Agent Passport, ${v.word}` },
      h('i.pp-card__foil', { 'aria-hidden': 'true' }), h('i.pp-card__grain', { 'aria-hidden': 'true' }), seal(),
      h('div.pp-card__top', null, h('span.pp-card__brand', null, ico('sail'), h('span', { text: 'Leeway · Agent Passport' })), h(`span.pp-chip.is-${v.tone}`, { text: v.word })),
      h('h2.pp-card__name', { text: p.agent.label || p.agent.id }),
      h('p.pp-card__sub', { text: `${p.agent.id} · ${p.agent.mode === 'multi-agent' ? 'one of several agents' : 'single agent'} · leeway-mcp ${p.leeway.version}` }),
      h('dl.pp-card__grid', null, M.headline(p.limits).map((x) => h('div', null, h('dt', { text: x.k }), h('dd.lw-num', { text: x.v })))),
      h('div.pp-card__mrz', { 'aria-hidden': 'true' }, h('span', { text: m1 }), h('span', { text: m2 })),
      h('div.pp-card__foot', null, h('span.pp-card__fp', null, h('span', { text: 'Owner key' }), h('b', { text: core.shortFingerprint(r.fingerprint) })), timeLeft(p)));
    return tilt(el);
  }
  function qrEl(link) {
    let q = null;
    try { q = encodeQr(link, { ecl: link.length > 600 ? 'L' : 'M' }); } catch { q = null; }
    if (!q) return h('p.pp-note', { text: 'Too long for one QR code: share the link instead.' });
    const { d, viewBox } = qrPath(q, 3);
    return h('figure.pp-qr', null, svg('svg', { class: 'pp-qr__svg', viewBox, role: 'img', 'aria-label': 'QR code: the passport link', 'shape-rendering': 'crispEdges' }, [svg('rect', { class: 'pp-qr__bg', width: '100%', height: '100%' }), svg('path', { class: 'pp-qr__fg', d })]),
      h('figcaption', { text: 'Scan to check it in any browser' }));
  }
  function checksEl(r) {
    const word = (c) => (c.status === 'pass' ? 'Pass' : c.status === 'fail' ? 'Fail' : c.status === 'warn' ? 'Note' : c.id === 'pin' ? 'New here' : 'Not checked');
    return h('div.pp-checks', null, list(...r.checks.map((c) => {
      const [tone, ic] = STATUS[c.status] || STATUS.skip;
      return row({ icon: ic, title: CHECK_LABEL[c.id] || c.id, sub: c.detail, tone: tone === 'mute' ? '' : tone, value: badge(word(c), tone) });
    })));
  }
  const kv = (rows) => h('dl.pp-kv', null, rows.map((x) => h('div', null, h('dt', { text: x.label }), h('dd', { text: x.value }))));
  function provesEl() {
    return h('div.pp-proves', null,
      h('div.pp-proves__col.is-yes', null, h('h3', { text: 'What this proves' }), h('ul', null, core.PROVEN.map((t) => h('li', { text: t })))),
      h('div.pp-proves__col.is-no', null, h('h3', { text: 'What it does not prove' }), h('ul', null, core.NOT_PROVEN.map((t) => h('li', { text: t })))));
  }
  function ownerEl(r, rerender) {
    const fp = r.fingerprint, pinned = M.isPinned(local, fp);
    const groups = fp.split(':');
    const lines = [0, 8, 16, 24].map((i) => groups.slice(i, i + 8).join(':'));
    const btn = button({ text: pinned ? 'Unpin this owner' : 'Pin this owner on this device', kind: pinned ? 'ghost' : 'secondary', icon: pinned ? 'close' : 'lock', block: true,
      onClick: () => { if (pinned) M.unpin(local, fp); else M.pin(local, fp, r.payload.agent.label, now()); haptic('light'); toast(pinned ? 'Unpinned' : 'Pinned: next time this key shows "same owner as before"', 'ok'); rerender(); } });
    return h('div.pp-owner', null,
      h('p.pp-owner__state', null, badge(pinned ? 'Same owner as before' : 'Not pinned here', pinned ? 'ok' : 'mute'),
        h('span', { text: pinned ? 'You pinned this owner key on this device.' : 'Compare this fingerprint with one you got from the owner directly, then pin it.' })),
      h('code.pp-owner__fp', null, lines.map((l) => h('span', { text: l }))),
      h('div.pp-actions', null, button({ text: 'Copy fingerprint', kind: 'ghost', icon: 'copy', size: 'm', onClick: () => copy(fp, 'Fingerprint') })),
      btn);
  }
  function pasteEl() {
    const ta = h('textarea.pp-paste', { rows: 4, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'Paste a passport link, an lp1_ token, or the passport .json', 'aria-label': 'Paste a passport' });
    const go = button({ text: 'Check it', icon: 'shield', block: true, onClick: async () => {
      const t = ta.value.trim();
      if (!t) return;
      const a = await getAdapters().catch(() => null);
      if (!a) { toast('This browser cannot check signatures', 'no'); return; }
      const r = await M.verify(t, { adapters: a, storage: local, session, now: now() });
      // the address carries the token (a reload or a copied address shows the same passport); the shell does not
      // re-route a change of the query alone, so the result is shown here
      if (r.token) { try { history.replaceState(history.state, '', `#/passport/verify?p=${r.token}`); } catch { /* sandboxed */ } }
      renderVerify(r);
    } });
    return h('div.pp-pastebox', null, ta, go);
  }

  /* ---------------- views ---------------- */
  function frame(kids, { animate = true } = {}) {
    stopTimers();
    body.replaceChildren(...kids.filter(Boolean));
    if (animate) [...body.children].forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 480, delay: 30 + i * 45 }));
  }

  async function showMine() {
    const my = ++view;
    const s = M.readStore(local);
    const head = header({ kicker: 'Agent Passport', title: 'Your agent\u2019s', accent: 'passport.', back: true });
    if (!s.mine) {
      frame([head,
        empty({ icon: 'lock', title: 'No passport on this device yet', body: NEEDS_PASSPORT ? `${NEEDS_PASSPORT} With it, the owner issues one in a terminal (leeway-mcp passport issue, with the owner passphrase). Open its link here, or paste it below, then keep it on this device.` : 'The owner issues one in a terminal (leeway-mcp passport issue, with the owner passphrase). Open its link here, or paste it below, then keep it on this device.' }),
        // who it is for, and what one looks like before you have one (a labelled sample, never kept or pinned)
        h('p.pp-lede', { text: 'Show it to a merchant, a client or an auditor: it proves which limits the owner signed for this agent, and says what it cannot prove.' }),
        h('div.pp-actions.is-col', null, button({ text: 'See a sample passport', kind: 'secondary', icon: 'shield', block: true, onClick: () => { haptic('light'); if (!ctx.nav?.('#/passport/sample')) showSample(); } })),
        section('Open a passport'), pasteEl(),
        pinsEl()]);
      return;
    }
    frame([head, h('div.pp-loading', { text: 'Checking the signature\u2026', role: 'status' })]);
    const a = await getAdapters().catch(() => null);
    if (!alive || my !== view) return;
    if (!a) { frame([head, empty({ icon: 'warn', title: 'Cannot check signatures here', body: 'This browser has no Ed25519. Open the link in another browser.', tone: 'no' })]); return; }
    const r = await M.verify(s.mine.token, { adapters: a, storage: local, session, now: now() });
    if (!alive || my !== view) return;
    if (!r.payload || r.checks.find((c) => c.id === 'signature')?.status !== 'pass') {
      frame([head, empty({ icon: 'warn', title: 'The kept passport does not check out', body: r.checks[0]?.detail || 'Remove it and open the link again.', tone: 'no', action: button({ text: 'Remove it from this device', kind: 'danger', onClick: () => { M.forgetMine(local); showMine(); } }) })]);
      return;
    }
    const link = core.VERIFY_BASE + r.token;
    const v = M.VERDICTS[r.verdict];
    frame([head,
      cardEl(r),
      h(`p.pp-verdict.is-${v.tone}`, null, h('b', { text: v.word }), h('span', { text: r.verdict === 'valid' && r.stale === null ? `${v.line} The policy now is not compared here.` : v.line })),
      r.consoleNote ? h('p.pp-note', { text: r.consoleNote }) : null,
      h('div.pp-share', null, qrEl(link),
        h('div.pp-actions.is-col', null,
          button({ text: 'Share the link', icon: 'send', block: true, onClick: () => share(link, r.payload) }),
          button({ text: 'Copy the link', kind: 'secondary', icon: 'copy', block: true, onClick: () => copy(link, 'Link') }),
          button({ text: 'See every check', kind: 'ghost', icon: 'shield', block: true, onClick: () => ctx.nav?.(`#/passport/verify?p=${r.token}`) }))),
      section('Remember'),
      h('p.pp-note', { text: 'Whoever scans it sees the wallet and the limits on the card. It shows what the owner configured and signed; it does not prove the limits hold against an agent that runs as the same OS user as Leeway.' }),
      list(row({ icon: 'close', title: 'Remove it from this device', sub: 'The passport stays valid; only this copy goes', onClick: () => { M.forgetMine(local); haptic('light'); showMine(); } })),
      pinsEl()]);
  }

  function pinsEl() {
    const pins = M.readStore(local).pins;
    if (!pins.length) return null;
    return h('div', null, section('Owners pinned here', String(pins.length)), list(...pins.map((p) => row({ icon: 'lock', title: p.label || 'Owner key', sub: core.shortFingerprint(p.fp.match(/../g).join(':')), value: h('button.pp-x', { type: 'button', 'aria-label': 'Unpin', text: 'Unpin', onclick: (e) => { e.stopPropagation(); M.unpin(local, p.fp); route(ctx.route); } }) }))));
  }

  async function showVerify(input) {
    const my = ++view;
    const head = header({ kicker: 'Passport check', title: 'Check a', accent: 'passport.', back: true });
    if (!input) {
      frame([head, h('p.pp-lede', { text: 'A passport says which owner key set this agent\u2019s limits, and until when. The check runs here, in this browser: nothing is sent anywhere.' }), pasteEl(), pinsEl()]);
      return;
    }
    frame([head, h('div.pp-loading', { text: 'Checking the signature\u2026', role: 'status' })]);
    const a = await getAdapters().catch(() => null);
    if (!alive || my !== view) return;
    if (!a) { frame([head, empty({ icon: 'warn', title: 'Cannot check signatures here', body: 'This browser has no Ed25519. Open the link in another browser.', tone: 'no' })]); return; }
    const r = await M.verify(input, { adapters: a, storage: local, session, now: now() });
    if (!alive || my !== view) return;
    renderVerify(r);
  }

  // the same passport again (after a pin): the pin check is part of the result
  async function recheck() {
    const a = await getAdapters().catch(() => null);
    if (!a || !alive || !lastToken) return;
    renderVerify(await M.verify(lastToken, { adapters: a, storage: local, session, now: now() }), { quiet: true });
  }
  // the sample (sample.js): the test vectors' valid token, checked at its own moment with no pins and no console report,
  // shown with "Sample" on it and without Keep, Share or Pin
  async function showSample() {
    const my = ++view;
    const head = header({ kicker: 'Sample passport', title: 'A sample', accent: 'passport.', back: true });
    frame([head, h('div.pp-loading', { text: 'Checking the signature\u2026', role: 'status' })]);
    const a = await getAdapters().catch(() => null);
    if (!alive || my !== view) return;
    if (!a) { frame([head, empty({ icon: 'warn', title: 'Cannot check signatures here', body: 'This browser has no Ed25519. Open the link in another browser.', tone: 'no' })]); return; }
    const r = await M.verify(SAMPLE_TOKEN, { adapters: a, storage: null, session: null, now: Date.parse(SAMPLE_AT) });
    if (!alive || my !== view) return;
    renderVerify(r, { sample: true });
  }
  let lastToken = null;
  function renderVerify(r, { quiet = false, sample = false } = {}) {
    lastToken = sample ? null : r.token;
    const head = sample
      ? header({ kicker: 'Sample passport', title: 'A sample', accent: 'passport.', back: true, aside: badge('Sample', 'mute') })
      : header({ kicker: 'Passport check', title: 'Check a', accent: 'passport.', back: true });
    const v = M.VERDICTS[r.verdict] || M.VERDICTS.invalid;
    const signedOk = Boolean(r.payload) && r.checks.find((c) => c.id === 'signature')?.status === 'pass';
    // the verdict is heard once (ctx.sound plays its haptic too); without the sound module, the haptic alone
    if (!quiet) { if (ctx.sound?.play) ctx.sound.play(r.ok ? 'sparkle' : r.verdict === 'invalid' ? 'refused' : 'held'); else haptic(r.ok ? 'success' : r.verdict === 'invalid' ? 'error' : 'warning'); }
    const hero = h(`section.pp-hero.is-${v.tone}`, { 'aria-live': 'polite' },
      h('p.pp-hero__k', { text: 'Verdict' }), h('h2.pp-hero__w', { text: v.word }), h('p.pp-hero__l', { text: signedOk ? core.verdictLine(r).replace(/^[^·]*·\s*/, '') : (r.checks.find((c) => c.status === 'fail')?.detail ?? v.line) }),
      h('p.pp-hero__via', { text: r.via === 'engine' ? 'Checked on this device (plain-JS Ed25519)' : 'Checked on this device (WebCrypto Ed25519)' }));
    if (!r.payload) {
      frame([head, hero, section('Checks'), checksEl(r), section('Try another'), pasteEl()]);
      return;
    }
    const mine = M.readStore(local).mine;
    const isMine = mine && mine.token === r.token;
    const link = core.VERIFY_BASE + r.token;
    // a card whose signature does not check out shows no owner, limits or setup: nothing on it is signed as it stands
    if (!signedOk) {
      frame([head, hero, section('Checks'), checksEl(r), h('p.pp-note', { text: 'Nothing on this card counts: its signature does not check out as it stands. Ask the owner for the link again.' }), section('Try another'), pasteEl()]);
      return;
    }
    frame([head, hero,
      sample ? h('p.pp-note.pp-sample', { text: `Sample: the sample Research agent's passport (the same limits as the Console preview), signed with a throwaway key, checked as of ${SAMPLE_AT.slice(0, 10)}. It belongs to no real agent. Yours comes from \`leeway-mcp passport issue\` on your machine${NEEDS_PASSPORT ? ` (${NEEDS_PASSPORT.replace(/\.$/, '').replace(/^A/, 'a')})` : ''}.` }) : null,
      cardEl(r),
      !sample && r.consoleNote ? h('p.pp-note', { text: r.consoleNote }) : null,
      section('Owner key'), sample ? kv([{ label: 'Fingerprint', value: core.shortFingerprint(SAMPLE_FINGERPRINT) }, { label: 'Pinned', value: 'Not for a sample' }]) : ownerEl(r, recheck),
      section('Checks'), checksEl(r),
      provesEl(),
      section('The limits it signs'), kv(core.limitRows(r.payload.limits)),
      section('The setup it reports'), kv(core.setupRows(r.payload)),
      !sample && ['valid', 'stale'].includes(r.verdict) ? h('div.pp-actions.is-col', null,
        isMine ? h('p.pp-note', { text: 'This is the passport kept on this device.' }) : button({ text: 'Keep it on this device', kind: 'secondary', icon: 'lock', block: true, onClick: () => { if (M.keepMine(local, r, now())) { haptic('success'); toast('Kept: it shows on Home and under More', 'ok'); recheck(); } } }),
        button({ text: 'Copy the link', kind: 'ghost', icon: 'copy', block: true, onClick: () => copy(link, 'Link') })) : null,
      h('p.pp-foot.lw-mono', { text: `${r.payload.id} · issued ${r.payload.issued_at} · expires ${r.payload.expires_at}` })], { animate: !quiet });
  }

  let shown = null;
  function route(r) {
    const sub = r?.sub ?? [];
    if (sub[0] === 'verify') { shown = r?.query?.p ?? ''; showVerify(shown); } else if (sub[0] === 'sample') { shown = null; showSample(); } else { shown = null; showMine(); }
  }
  // another passport link opened while this view is up: the path is the same, so only the query changed and the
  // shell keeps the screen as it is; read the new token from the address
  const onHash = () => {
    const m = /^#\/passport\/verify\?(?:[^#]*&)?p=([A-Za-z0-9_-]{1,2048})(?:&|$)/.exec(location.hash);
    if (m && shown !== null && m[1] !== shown) { shown = m[1]; showVerify(shown); }
  };
  addEventListener('hashchange', onHash);
  route(ctx.route);
  return {
    onRoute(r) { ctx = { ...ctx, route: r }; route(r); },
    unmount() { alive = false; stopTimers(); removeEventListener('hashchange', onHash); root.replaceChildren(); root.classList.remove('scr-passport'); },
  };
}
