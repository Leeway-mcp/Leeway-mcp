// Crew Pass screen of the Leeway Mini App (#/crew, #/crew/watch, #/crew/alerts, #/crew/profiles).
// Data: /app-api/crew/* through ctx.api (the shell adds the Telegram session). Everything shown comes from those
// answers; Telegram and API text is set with textContent only (dom.js). Crew Pass gives access to hosted protection
// tools; the open-source Leeway tools never need the token.
import { ICONS, clear, h, icon, s } from './dom.js';
import {
  alertKind, allowanceModel, chainChoices, clockParts, fmtAgo, fmtLeft, fmtUtc, heroModel, isAddress, pausedLabel,
  perkRows, passFirst, plural, profileStatus, progressModel, safeLink, subOf, subOrder, watchLeadModel,
} from './view.js';
import { createDigestCard } from '../settings/digest-card.js';

export const meta = Object.freeze({ id: 'crew', title: 'Crew Pass', icon: 'crew', iconPaths: ICONS.crew, order: 40, needs: Object.freeze(['auth']) });

const TABS = {
  pass: { id: 'pass', label: 'Pass', ico: ICONS.shield },
  watch: { id: 'watch', label: 'Watch', ico: ICONS.eye },
  alerts: { id: 'alerts', label: 'Alerts', ico: ICONS.bell },
  profiles: { id: 'profiles', label: 'Profiles', ico: ICONS.badge },
};
const ANTI = 'Leeway never asks you to send tokens, approve tokens or sign a transaction to join. Only one sign-in message.';
const RING_R = 70; const RING_C = 2 * Math.PI * RING_R;

/**
 * @param {HTMLElement} root
 * @param {object} ctx   the shell's context (CONTRACT.md): api, tg, nav, store, t; optional ctx.sub (initial sub-page)
 */
export function mount(root, ctx) {
  const tg = ctx.tg || {};
  // review 18ba F5: with no sub asked for, the tab opens on its default for this person (Wallet Watch unless they already
  // use the token); st.auto says the default is still to be settled once crew/me is in. A segment the user picked is
  // remembered under 'seg' (the old 'sub' key also held the default and is not read).
  const asked = ctx.sub || ctx.store?.get?.('seg');
  const st = { sub: subOf(asked), auto: !asked || subOf(asked) !== asked, me: null, watches: null, alerts: null, profiles: null, err: {}, busy: new Set(), skew: 0, joined: null, chain: null, confirm: null };
  let alive = true; let tick = 0; let refreshT = 0;
  const now = () => Date.now() + st.skew;
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  const openExternal = (url) => {
    const u = safeLink(url); if (!u) return;
    if (typeof tg.openLink === 'function') tg.openLink(u);
    else window.open(u, '_blank', 'noopener,noreferrer');
  };
  const openBot = () => { const b = st.me?.bot; if (!b || !/^[A-Za-z0-9_]{4,32}$/.test(b)) return; const u = `https://t.me/${b}`; if (typeof tg.openTelegramLink === 'function') tg.openTelegramLink(u); else openExternal(u); };

  root.classList.add('scr-crew');
  clear(root);
  const top = h('header.cw-top', {}, [
    h('div.cw-brand', {}, [icon(ICONS.shield, 'cw-brand__ico'), h('span.cw-mono', { attrs: { 'data-role': 'brand' }, text: 'Crew' })]),
    h('div.cw-top__right', {}, [
      h('span.cw-chip', { attrs: { 'data-role': 'chip' } }, [h('i'), h('span', { text: 'Beta' })]),
      h('button.cw-iconbtn', { attrs: { type: 'button', 'aria-label': 'Refresh' }, on: { click: () => { haptic('select'); load(true); } } }, [icon(['M20 11a8 8 0 1 0-2.3 5.7', 'M20 5v6h-6'])]),
    ]),
  ]);
  const seg = h('nav.cw-seg', { attrs: { 'aria-label': 'Crew sections', role: 'tablist' } }, [h('i.cw-seg__ind', { attrs: { 'aria-hidden': 'true' } })]);
  let order = '';
  /** The segments in this person's order; for someone without the token, Pass comes last and says it is optional. */
  function buildSeg() {
    const ids = subOrder(st.me); const key = ids.join();
    if (key === order) return ids;
    order = key;
    const opt = !passFirst(st.me);
    seg.replaceChildren(seg.firstChild, ...ids.map((id) => {
      const t = TABS[id]; const optional = opt && id === 'pass';
      return h(`button.cw-seg__btn${optional ? '.cw-seg__btn--opt' : ''}`, { attrs: { type: 'button', role: 'tab', ...(optional ? { 'aria-label': 'Crew Pass (optional)' } : {}) }, data: { sub: t.id }, on: { click: () => show(t.id, true) } },
        [icon(t.ico, 'cw-seg__ico'), optional ? h('span.cw-seg__two', {}, [h('span', { text: t.label }), h('small', { text: 'optional' })]) : h('span', { text: t.label })]);
    }));
    const brand = top.querySelector('[data-role="brand"]'); if (brand) brand.textContent = opt ? 'Crew' : 'Crew Pass';
    return ids;
  }
  function markSeg() {
    const ids = buildSeg();
    for (const b of seg.querySelectorAll('.cw-seg__btn')) { const on = b.dataset.sub === st.sub; b.setAttribute('aria-selected', String(on)); b.classList.toggle('is-on', on); }
    seg.style.setProperty('--i', String(Math.max(0, ids.indexOf(st.sub))));
  }
  const body = h('div.cw-body', { attrs: { 'aria-live': 'polite' } });
  root.append(top, seg, body);
  const digest = createDigestCard(ctx, { compact: true }); // the weekly summary in the bot (screens/settings), shown in Alerts

  /* ---------------- data ---------------- */
  async function get(key, path) {
    st.busy.add(key);
    try {
      const r = await ctx.api(path);
      if (key === 'me' && Number.isFinite(r?.now)) st.skew = r.now - Date.now();
      st[key] = r; delete st.err[key];
    } catch (e) { st.err[key] = { code: e?.code || 'error', message: String(e?.message || 'Could not load. Please try again.') }; }
    finally { st.busy.delete(key); }
  }
  const NEED = { pass: ['me'], watch: ['me', 'watches'], alerts: ['me', 'alerts'], profiles: ['me', 'profiles'] };
  const PATH = { me: 'crew/me', watches: 'crew/watches', alerts: 'crew/alerts', profiles: 'crew/profiles' };
  async function load(force = false) {
    if (st.auto && !st.me && !st.err.me) {
      // the default segment depends on who this is: read crew/me first, then settle it
      render();
      await get('me', PATH.me);
      if (!alive) return;
      if (st.auto) { st.sub = subOf(undefined, st.me); markSeg(); }
    }
    const keys = NEED[st.sub].filter((k) => force || (!st[k] && !st.err[k]));
    if (!keys.length) { render(); return; }
    render();
    await Promise.all(keys.map((k) => get(k, PATH[k])));
    if (alive) render();
  }

  /* ---------------- navigation ---------------- */
  function show(sub, user = false) {
    const next = subOf(sub, st.me);
    if (user && next !== st.sub) haptic('select');
    st.auto = !user && next !== sub;
    st.sub = next; st.confirm = null;
    if (user) { try { ctx.store?.set?.('seg', next); } catch { /* storage off */ } }
    if (user && typeof ctx.nav === 'function') { try { ctx.nav(next === subOf(undefined, st.me) ? 'crew' : `crew/${next}`); } catch { /* shell refused */ } }
    markSeg();
    body.scrollTop = 0;
    load();
  }

  /* ---------------- render ---------------- */
  function render() {
    if (!alive) return;
    const chip = top.querySelector('[data-role="chip"]');
    const me = st.me;
    chip.classList.toggle('is-live', !!me?.launched);
    chip.lastChild.textContent = me ? (me.launched ? 'Beta · live' : 'Beta · coming soon') : 'Beta';
    markSeg();
    clear(body);
    const view = { pass: renderPass, watch: renderWatch, alerts: renderAlerts, profiles: renderProfiles }[st.sub];
    body.appendChild(view());
    syncMainButton();
  }

  const skeleton = (n = 3) => h('div.cw-stack', {}, Array.from({ length: n }, (_, i) => h(`div.cw-card.cw-skel${i === 0 ? '.cw-skel--tall' : ''}`, { attrs: { 'aria-hidden': 'true' } })));
  const errorCard = (key) => h('div.cw-card.cw-error', {}, [
    h('p.cw-error__t', { text: 'Could not load this right now.' }),
    h('p.cw-dim', { text: st.err[key]?.message || '' }),
    h('button.cw-btn.cw-btn--ghost', { attrs: { type: 'button' }, on: { click: () => { delete st.err[key]; load(true); } } }, ['Try again']),
  ]);
  const gate = (keys) => {
    for (const k of keys) if (st.err[k]) return errorCard(k);
    if (keys.some((k) => !st[k])) return skeleton(keys.length > 1 ? 3 : 4);
    return null;
  };
  const sectionHead = (eyebrow, title, extra = null) => h('div.cw-head', {}, [h('p.cw-eyebrow.cw-mono', { text: eyebrow }), h('h2.cw-h2', {}, title), extra]);

  /* ---- Pass ---- */
  function renderPass() {
    const g = gate(['me']); if (g) return g;
    const me = st.me; const hero = heroModel(me, now());
    // a non-holder opens the tab on Wallet Watch (review 18ba F5); here the pass says it is optional
    const lead = watchLeadModel(me);
    return h('div.cw-stack', {}, [
      lead ? h('div.cw-split', { data: { role: 'pass-optional' } }, [h('p.cw-eyebrow.cw-mono', { text: 'Optional · Crew Pass' }), h('p.cw-dim.cw-small', { text: 'More watches and hosted alerts for people who hold the token. Wallet Watch, alerts and profiles work without it, and so do Leeway MCP and Guard.' })]) : null,
      heroCard(hero, me, !!lead),
      me.open && !me.preview ? progressCard(me) : null,
      me.open && !me.preview ? walletsCard(me) : null,
      perksCard(me),
      me.claimCodes ? claimCard() : null,
      howCard(me),
      h('p.cw-fine', { text: 'Hold $LEEWAY to unlock Crew Pass perks. No staking, no lockups, nothing leaves your wallet. Perks may change during the beta. Leeway MCP and Guard stay free for everyone and never need the token.' }),
    ]);
  }

  function watchLeadCard(m, cta = true) {
    return h('section.cw-card.cw-lead', { data: { role: 'watch-lead' } }, [
      h('p.cw-eyebrow.cw-mono', {}, [icon(ICONS.eye, 'cw-lead__ico'), m.kicker]),
      h('h1.cw-lead__t', { text: m.title }),
      h('p.cw-lead__line', { text: m.line }),
      h('ul.cw-lead__list', {}, m.alerts.map((a) => h('li', {}, [icon(ICONS.bell, 'cw-lead__bul'), h('span', { text: a })]))),
      cta ? h('button.cw-btn.cw-btn--gold', { attrs: { type: 'button' }, data: { role: 'watch-lead-cta' }, on: { click: () => show('watch', true) } }, [icon(ICONS.eye), m.cta]) : null,
      h('p.cw-dim.cw-small', { text: m.free }),
    ]);
  }

  function heroCard(m, me, second = false) {
    const ring = s('svg.cw-ring', { attrs: { viewBox: '0 0 160 160', 'aria-hidden': 'true' } }, [
      s('defs', {}, [s('linearGradient', { attrs: { id: 'cwGold', x1: '0', y1: '0', x2: '1', y2: '1' } }, [
        s('stop', { attrs: { offset: '0', 'stop-color': '#fff2c4' } }), s('stop', { attrs: { offset: '.5', 'stop-color': '#e7b94f' } }), s('stop', { attrs: { offset: '1', 'stop-color': '#8a5a17' } }),
      ])]),
      s('circle.cw-ring__track', { attrs: { cx: '80', cy: '80', r: String(RING_R) } }),
      s('circle.cw-ring__ticks', { attrs: { cx: '80', cy: '80', r: String(RING_R + 9) } }),
      s('circle.cw-ring__arc', { attrs: { cx: '80', cy: '80', r: String(RING_R), 'stroke-dasharray': RING_C.toFixed(2), 'stroke-dashoffset': RING_C.toFixed(2), transform: 'rotate(-90 80 80)' } }),
    ]);
    const center = h('div.cw-ring__center');
    if (m.clockTo) {
      const p = clockParts(m.clockTo - now());
      center.append(h('div.cw-clock.cw-num', { attrs: { 'data-role': 'clock' } }, [h('b', { text: p.h }), h('i', { text: ':' }), h('b', { text: p.m }), h('i', { text: ':' }), h('b', { text: p.s })]), h('div.cw-clock__l.cw-mono', { text: m.clockLabel }));
    } else {
      center.append(icon(m.tone === 'crew' ? ICONS.shield : m.tone === 'paused' ? ICONS.lock : ICONS.shield, `cw-emblem cw-emblem--${m.tone}`));
    }
    const card = h(`section.cw-card.cw-hero.cw-hero--${m.tone}${second ? '.cw-hero--second' : ''}`, {}, [
      h('div.cw-hero__glow', { attrs: { 'aria-hidden': 'true' } }),
      h('p.cw-eyebrow.cw-mono', { text: m.kicker }),
      h('h1.cw-hero__t', {}, [h('span.cw-serif.cw-gold', { text: m.title })]),
      h('div.cw-hero__ring', {}, [ring, center]),
      h('p.cw-hero__line', { text: m.line }),
      m.cta === 'link' ? joinBlock(me, second) : null,
      m.cta === 'more' ? h('div.cw-row', {}, [
        h('button.cw-btn.cw-btn--ghost', { attrs: { type: 'button' }, on: { click: () => show('watch', true) } }, [icon(ICONS.eye), 'Wallet Watch']),
        h('button.cw-btn.cw-btn--ghost', { attrs: { type: 'button' }, on: { click: () => joinNow() } }, [icon(ICONS.plus), 'Link another']),
      ]) : null,
    ]);
    // the arc fills in after the card is in the page (CSS transition on stroke-dashoffset)
    const arc = ring.querySelector('.cw-ring__arc');
    const target = m.ring === null || m.ring === undefined ? null : RING_C * (1 - Math.max(0, Math.min(1, m.ring)));
    if (target === null) arc.classList.add('is-off');
    else requestAnimationFrame(() => requestAnimationFrame(() => arc.style.setProperty('stroke-dashoffset', target.toFixed(2))));
    return card;
  }

  function joinBlock(me, second = false) {
    const busy = st.busy.has('join');
    const j = st.joined;
    return h('div.cw-join', {}, [
      h(`button.cw-btn.${second ? 'cw-btn--ghost.cw-btn--wide' : 'cw-btn--gold'}`, { attrs: { type: 'button', disabled: busy }, data: { role: 'join' }, on: { click: () => joinNow() } }, [icon(ICONS.wallet), busy ? 'Getting your link…' : (st.me?.wallets?.length ? 'Link another wallet' : 'Link a wallet')]),
      j?.error ? h('p.cw-note.cw-note--bad', { text: j.error }) : null,
      j?.url ? h('div.cw-note', {}, [
        h('p', { text: `Your one-time link opened in the browser. It works once, for ${fmtLeft(j.expiresAt - j.at) || 'a few minutes'}, for this Telegram account only.` }),
        h('button.cw-link', { attrs: { type: 'button' }, on: { click: () => openExternal(j.url) } }, ['Open it again']),
        h('button.cw-link', { attrs: { type: 'button' }, on: { click: () => { st.joined = null; load(true); } } }, ['I signed: refresh']),
      ]) : null,
      h('p.cw-anti', {}, [icon(ICONS.lock, 'cw-anti__ico'), h('b', { text: ANTI })]),
      me && !me.wallets?.length ? h('p.cw-dim', { text: 'You sign one plain-text message on leeway.icu: no transaction, no gas. Tokens stay in your wallet.' }) : null,
    ]);
  }

  async function joinNow() {
    if (st.busy.has('join')) return;
    st.busy.add('join'); st.joined = null; render();
    try {
      const r = await ctx.api('crew/join', { method: 'POST', body: {} });
      st.joined = { url: r.url, expiresAt: r.expiresAt, at: now() };
      haptic('success');
      openExternal(r.url);
    } catch (e) { st.joined = { error: String(e?.message || 'Could not get a join link. Please try again.') }; haptic('error'); }
    finally { st.busy.delete('join'); if (alive) render(); }
  }

  function progressCard(me) {
    const pm = progressModel(me);
    if (!pm) return null;
    return h('section.cw-card', {}, [
      sectionHead('Threshold', [h('span.cw-num', { text: pm.threshold }), ' ', h('span.cw-dim', { text: '$LEEWAY' })]),
      ...pm.rows.map((r) => h('div.cw-meter', { data: { k: r.key } }, [
        h('div.cw-meter__top', {}, [h('span', { text: r.label }), h('span.cw-num', { text: r.pct === null ? r.value : `${r.value} · ${r.pct}%` })]),
        h('div.cw-meter__bar', {}, [h('i', { vars: { '--p': String((r.pct ?? 0) / 100) } })]),
      ])),
      h('p.cw-dim.cw-small', { text: pm.checkedAt ? `Measured from public chain data, ${fmtAgo(pm.checkedAt, now())}. Re-checked every hour.` : 'Measured from public chain data. Re-checked every hour.' }),
    ]);
  }

  function walletsCard(me) {
    const ws = me.wallets || [];
    const moves = [...(me.moves?.out || []).map((x) => ({ ...x, dir: 'out' })), ...(me.moves?.in || []).map((x) => ({ ...x, dir: 'in' }))];
    if (!ws.length && !moves.length) return null;
    return h('section.cw-card', {}, [
      sectionHead('Linked wallets', [h('span.cw-num', { text: String(ws.length) }), ' ', h('span.cw-dim', { text: ws.length === 1 ? 'wallet' : 'wallets' })]),
      h('ul.cw-list', {}, [
        ...ws.map((w) => h('li.cw-item', {}, [
          h('span.cw-item__ico', {}, [icon(ICONS.wallet)]),
          h('div.cw-item__main', {}, [h('b.cw-num', { text: w.wallet }), h('span.cw-dim.cw-small', { text: `Linked ${fmtUtc(w.linkedAt).split(',')[0]}${w.kind === 'erc1271' ? ' · contract wallet' : ''}` })]),
          h('span.cw-pill.cw-pill--ok', { text: 'Linked' }),
        ])),
        ...moves.map((mv) => h('li.cw-item', {}, [
          h('span.cw-item__ico', {}, [icon(ICONS.arrow)]),
          h('div.cw-item__main', {}, [h('b.cw-num', { text: mv.wallet }), h('span.cw-dim.cw-small', { text: mv.dir === 'out' ? `Another account asked for it. It moves ${fmtUtc(mv.effectiveAt)} unless you keep it with /keep in the bot.` : `Joins your pass ${fmtUtc(mv.effectiveAt)}.` })]),
          h(`span.cw-pill.cw-pill--${mv.dir === 'out' ? 'warn' : 'mute'}`, { text: mv.dir === 'out' ? 'Moving' : 'Incoming' }),
        ])),
      ]),
      h('p.cw-dim.cw-small', { text: 'Wallets are shown shortened. Unlink one with /unlink in the bot.' }),
    ]);
  }

  function perksCard(me) {
    const crew = !!me.pass?.crew;
    const cell = (c) => h('span.cw-perk__v', {}, [c.yes ? icon(ICONS.check, 'cw-yes') : null, c.text ? h('span', { text: c.text }) : null]);
    return h('section.cw-card.cw-perks', {}, [
      sectionHead('Free vs Crew', 'What the pass unlocks'),
      h('div.cw-perks__head', {}, [h('span'), h(`span.cw-mono${crew ? '' : '.is-you'}`, { text: 'Free' }), h(`span.cw-mono.cw-gold-t${crew ? '.is-you' : ''}`, { text: 'Crew Pass' })]),
      ...perkRows(me.perks).map((r) => h('div.cw-perk', {}, [
        h('div.cw-perk__t', {}, [h('b', { text: r.title }), r.note ? h('span.cw-dim.cw-small', { text: r.note }) : null]),
        h(`div.cw-perk__c${crew ? '' : '.is-you'}`, {}, [cell(r.free)]),
        h(`div.cw-perk__c.cw-perk__c--crew${crew ? '.is-you' : ''}`, {}, [cell(r.crew)]),
      ])),
      h('p.cw-dim.cw-small', { text: `Wallet Watch chains now: ${(me.perks?.chains || []).map((c) => c.name).join(' and ')}. Perks may change during the beta.` }),
    ]);
  }

  function claimCard() {
    const input = h('input.cw-input.cw-num', { attrs: { type: 'text', inputmode: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '24', placeholder: '24-character code', 'aria-label': 'Claim code' } });
    const out = h('p.cw-note', { attrs: { hidden: true } });
    const btn = h('button.cw-btn.cw-btn--ghost', { attrs: { type: 'button' } }, ['Claim']);
    btn.addEventListener('click', async () => {
      const code = input.value.trim();
      if (!/^[A-Za-z0-9_-]{24}$/.test(code)) { out.hidden = false; out.className = 'cw-note cw-note--bad'; out.textContent = 'A claim code is 24 letters, digits, - or _.'; haptic('error'); return; }
      btn.disabled = true;
      try {
        const r = await ctx.api('crew/claim', { method: 'POST', body: { code } });
        out.hidden = false; out.className = 'cw-note'; out.textContent = `Granted Crew Pass on until ${fmtUtc(r.grant.until)}.`; haptic('success'); input.value = '';
        st.me = null; load(true);
      } catch (e) { out.hidden = false; out.className = 'cw-note cw-note--bad'; out.textContent = String(e?.message || 'That code does not work.'); haptic('error'); }
      finally { btn.disabled = false; }
    });
    return h('section.cw-card', {}, [sectionHead('Have a claim code?', 'Redeem it here'), h('div.cw-row.cw-row--form', {}, [input, btn]), out, h('p.cw-dim.cw-small', { text: 'Codes from the Leeway team work once, for your own Telegram account. The team never DMs first.' })]);
  }

  function howCard(me) {
    const th = me.pass?.threshold ? `${me.pass.threshold} $LEEWAY` : 'the threshold';
    const steps = [
      ['Link', 'Get a one-time link here and sign one message on leeway.icu. No transaction, no gas.'],
      ['Hold', `Your linked wallets together keep ${th} for ${me.pass?.windowHours ?? '-'} hours. The lowest balance in that window counts.`],
      ['Protected', 'Crew perks switch on by themselves. Sell below the threshold and they stay on for a grace period first.'],
    ];
    return h('section.cw-card', {}, [
      sectionHead('How it works', 'Three steps, no lockups'),
      h('ol.cw-steps', {}, steps.map(([t, d], i) => h('li', {}, [h('span.cw-steps__n.cw-num', { text: String(i + 1) }), h('div', {}, [h('b', { text: t }), h('span.cw-dim', { text: d })])]))),
    ]);
  }

  /* ---- Watch ---- */
  function renderWatch() {
    const g = gate(['me', 'watches']); if (g) return g;
    const me = st.me; const w = st.watches; const am = allowanceModel(w);
    if (me.preview) return previewCard();
    const choices = chainChoices(w);
    if (!st.chain || !choices.some((c) => c.key === st.chain)) st.chain = choices[0]?.key || null;
    const pct = am.max ? Math.min(1, am.used / am.max) : 0;
    const lead = (w.items || []).length ? null : watchLeadModel(me);
    return h('div.cw-stack', {}, [
      lead ? watchLeadCard(lead, false) : null,
      h('section.cw-card.cw-allow', {}, [
        sectionHead(am.tier === 'crew' ? 'Crew allowance' : 'Free tier', [h('span.cw-num.cw-big', { text: String(am.used) }), h('span.cw-dim', { text: ` / ${am.max} ${am.max === 1 ? 'wallet' : 'wallets'}` })]),
        h('div.cw-meter__bar.cw-meter__bar--lg', {}, [h('i', { vars: { '--p': String(pct) } })]),
        h('p.cw-dim.cw-small', { text: am.needsWallet ? 'Wallet Watch needs one linked wallet first (any wallet you own; no tokens needed for the free tier).' : `${plural(am.chainsMax, 'chain')} covered · alerts arrive in your chat with the bot, each with a fix link.` }),
        am.needsWallet ? h('button.cw-btn.cw-btn--gold', { attrs: { type: 'button' }, on: { click: () => { show('pass', true); joinNow(); } } }, [icon(ICONS.wallet), 'Link a wallet']) : null,
        am.tier !== 'crew' && !am.needsWallet ? h('p.cw-upsell', {}, [icon(ICONS.spark, 'cw-upsell__ico'), h('span', { text: `Crew Pass watches up to ${plural(me.perks?.crew?.wallets, 'wallet')} on every supported chain.` })]) : null,
      ]),
      am.needsWallet ? null : addForm(choices, am),
      watchList(w.items || []),
    ]);
  }

  function addForm(choices, am) {
    const input = h('input.cw-input.cw-num', { attrs: { type: 'text', inputmode: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '42', placeholder: '0x… wallet to watch', 'aria-label': 'Wallet address to watch' } });
    const out = h('p.cw-note', { attrs: { hidden: true } });
    const chips = h('div.cw-chips', { attrs: { role: 'radiogroup', 'aria-label': 'Chain' } }, choices.map((c) => h(`button.cw-chipbtn${c.key === st.chain ? '.is-on' : ''}`, { attrs: { type: 'button', role: 'radio', 'aria-checked': String(c.key === st.chain) }, data: { chain: c.key }, on: { click: (ev) => { st.chain = c.key; haptic('select'); for (const b of chips.children) { const on = b === ev.currentTarget; b.classList.toggle('is-on', on); b.setAttribute('aria-checked', String(on)); } } } }, [c.label])));
    const btn = h('button.cw-btn.cw-btn--gold', { attrs: { type: 'button', disabled: am.full } }, [icon(ICONS.plus), 'Watch']);
    btn.addEventListener('click', async () => {
      const address = input.value.trim();
      if (!isAddress(address)) { out.hidden = false; out.className = 'cw-note cw-note--bad'; out.textContent = 'That is not a wallet address (0x followed by 40 hex characters).'; haptic('error'); return; }
      btn.disabled = true;
      try {
        const r = await ctx.api('crew/watches', { method: 'POST', body: { address, chain: st.chain } });
        haptic('success');
        st.watches = null; st.me = null;
        await load(true);
        const note = r.note?.message || (r.skipped?.length ? 'Already watched on one of the chains.' : '');
        if (note) toastLine(note);
      } catch (e) { out.hidden = false; out.className = 'cw-note cw-note--bad'; out.textContent = String(e?.message || 'Not added. Please try again.'); haptic('error'); btn.disabled = false; }
    });
    return h('section.cw-card', {}, [
      sectionHead('Add a wallet', 'Watch for risky activity'),
      input, chips,
      h('div.cw-row', {}, [btn]),
      out,
      am.full ? h('p.cw-dim.cw-small', { text: 'Your allowance is full. Remove a watch to add another.' }) : null,
      h('p.cw-dim.cw-small', { text: 'Alerts: new and unlimited approvals, approvals to flagged or brand-new contracts, large outflows, address poisoning and known drainers.' }),
    ]);
  }

  function watchList(items) {
    if (!items.length) return h('section.cw-card.cw-empty', {}, [icon(ICONS.eye, 'cw-empty__ico'), h('b', { text: 'No wallets watched yet' }), h('span.cw-dim', { text: 'Add one above. You can also send /watch 0x… to the bot.' })]);
    return h('section.cw-card', {}, [
      sectionHead('Watching', [h('span.cw-num', { text: String(items.length) }), ' ', h('span.cw-dim', { text: items.length === 1 ? 'watch' : 'watches' })]),
      h('ul.cw-list', {}, items.map((w) => {
        const conf = st.confirm === w.id;
        return h(`li.cw-item${w.active ? '' : '.is-paused'}`, { data: { id: w.id } }, [
          h(`span.cw-item__ico${w.active ? '.is-live' : ''}`, {}, [icon(ICONS.eye)]),
          h('div.cw-item__main', {}, [
            h('b.cw-num', { text: w.wallet }),
            h('span.cw-dim.cw-small', { text: `${w.chainName} · large outflow over $${Number(w.largeOutflowUsd || 0).toLocaleString('en-US')}` }),
            h(`span.cw-state${w.active ? '.is-on' : ''}`, { text: pausedLabel(w.pausedBy) }),
          ]),
          h(`button.cw-iconbtn${conf ? '.is-danger' : ''}`, { attrs: { type: 'button', 'aria-label': conf ? 'Confirm: stop watching' : 'Stop watching' }, on: { click: () => removeWatch(w.id) } }, conf ? [h('span.cw-small', { text: 'Remove' })] : [icon(ICONS.x)]),
        ]);
      })),
    ]);
  }

  let confirmT = 0;
  async function removeWatch(id) {
    if (st.confirm !== id) { st.confirm = id; haptic('warning'); render(); clearTimeout(confirmT); confirmT = setTimeout(() => { if (st.confirm === id) { st.confirm = null; render(); } }, 3500); return; }
    st.confirm = null;
    try { await ctx.api(`crew/watches/${encodeURIComponent(String(id))}`, { method: 'DELETE' }); haptic('success'); st.watches = null; st.me = null; await load(true); } catch (e) { toastLine(String(e?.message || 'Could not remove it.')); haptic('error'); render(); }
  }

  /* ---- Alerts ---- */
  function renderAlerts() {
    const g = gate(['me', 'alerts']); if (g) return g;
    if (st.me.preview) return previewCard();
    const a = st.alerts; const items = a.items || [];
    const agent = a.agentAlerts || {};
    digest.load();
    return h('div.cw-stack', {}, [
      h('section.cw-card.cw-agent', {}, [
        h('div.cw-agent__row', {}, [
          h('span.cw-item__ico', {}, [icon(ICONS.bell)]),
          h('div.cw-item__main', {}, [h('b', { text: 'Agent alerts' }), h('span.cw-dim.cw-small', { text: agent.on ? (agent.connected ? 'Your Leeway server is connected: Spend radar alerts and the daily digest arrive in the bot.' : 'Relay Spend radar alerts and the daily digest from your own Leeway server to Telegram.') : 'The hosted relay is not switched on yet.' })]),
          h(`span.cw-pill.cw-pill--${agent.connected ? 'ok' : 'mute'}`, { text: agent.connected ? 'Connected' : 'Not set up' }),
        ]),
        agent.on && !agent.connected ? h('button.cw-btn.cw-btn--ghost', { attrs: { type: 'button' }, on: { click: openBot } }, ['Set up with /alerts in the bot']) : null,
      ]),
      digest.el,
      items.length ? h('section.cw-card', {}, [
        sectionHead(`Wallet Watch · last ${a.keepDays} days`, [h('span.cw-num', { text: String(items.length) }), ' ', h('span.cw-dim', { text: items.length === 1 ? 'alert' : 'alerts' })]),
        h('ul.cw-feed', {}, items.map((x) => {
          const k = alertKind(x.kind); const tx = safeLink(x.tx);
          return h(`li.cw-alert.cw-alert--${k.tone}`, {}, [
            h('div.cw-alert__top', {}, [h('b', { text: k.label }), h('span.cw-dim.cw-small', { text: fmtAgo(x.created, now()) })]),
            h('span.cw-dim.cw-small', { text: `${x.wallet} · ${x.chainName}` }),
            h('p.cw-alert__sum.cw-num', { text: x.summary }),
            tx ? h('button.cw-link', { attrs: { type: 'button' }, on: { click: () => openExternal(tx) } }, ['View transaction']) : null,
          ]);
        })),
        h('p.cw-dim.cw-small', { text: `The bot keeps alert text for ${a.keepDays} days, then deletes it.` }),
      ]) : h('section.cw-card.cw-empty', {}, [icon(ICONS.check, 'cw-empty__ico'), h('b', { text: 'All quiet' }), h('span.cw-dim', { text: `No Wallet Watch alerts in the last ${a.keepDays} days.` })]),
    ]);
  }

  /* ---- Profiles ---- */
  function renderProfiles() {
    const g = gate(['me', 'profiles']); if (g) return g;
    if (st.me.preview) return previewCard();
    const p = st.profiles; const items = p.items || [];
    return h('div.cw-stack', {}, [
      h('section.cw-card.cw-hero.cw-hero--mini', {}, [
        h('p.cw-eyebrow.cw-mono', { text: 'Guarded by Leeway' }),
        h('h2.cw-h2', {}, [h('span.cw-serif.cw-gold', { text: 'Show your agent\'s limits' })]),
        h('p.cw-dim', { text: `A public page per agent at leeway.icu/agent/<name>: its limits, who approves spends and the statement's expiry, verified in the visitor's browser. Crew members publish up to ${plural(p.limit, 'profile')}.` }),
      ]),
      items.length ? h('section.cw-card', {}, [
        sectionHead('Your profiles', [h('span.cw-num', { text: `${items.length} / ${p.limit}` })]),
        h('ul.cw-list', {}, items.map((x) => {
          const stt = profileStatus(x, now()); const url = safeLink(x.url);
          return h('li.cw-item', {}, [
            h('span.cw-item__ico', {}, [icon(ICONS.badge)]),
            h('div.cw-item__main', {}, [h('b', { text: x.name }), h('span.cw-dim.cw-small.cw-num', { text: `leeway.icu/agent/${x.slug}` }), x.expiresAt ? h('span.cw-dim.cw-small', { text: `Statement ${x.expired ? 'expired' : 'valid until'} ${fmtUtc(x.expiresAt).split(',')[0]}` }) : null, url ? h('button.cw-link', { attrs: { type: 'button' }, on: { click: () => openExternal(url) } }, ['Open page']) : null]),
            h(`span.cw-pill.cw-pill--${stt.tone}`, { text: stt.label }),
          ]);
        })),
      ]) : null,
      h('section.cw-card', {}, [
        sectionHead('Publish one', p.crew ? 'Two commands' : 'Crew only'),
        h('ol.cw-steps', {}, [
          h('li', {}, [h('span.cw-steps__n.cw-num', { text: '1' }), h('div', {}, [h('b', { text: 'Issue a statement' }), h('code.cw-code', { text: 'leeway-mcp verified issue' })])]),
          h('li', {}, [h('span.cw-steps__n.cw-num', { text: '2' }), h('div', {}, [h('b', { text: 'Send it to the bot' }), h('code.cw-code', { text: '/profile new <name> <Display Name>' })])]),
          h('li', {}, [h('span.cw-steps__n.cw-num', { text: '3' }), h('div', {}, [h('b', { text: 'Reviewed, then live' }), h('span.cw-dim', { text: 'Names are checked against impersonation. Expired statements show as expired, never as valid.' })])]),
        ]),
        h('button.cw-btn.cw-btn--ghost', { attrs: { type: 'button' }, on: { click: openBot } }, ['Open the bot']),
        p.crew ? null : h('p.cw-dim.cw-small', { text: 'Profiles are part of Crew Pass, to keep spam out.' }),
      ]),
    ]);
  }

  function previewCard() {
    return h('section.cw-card.cw-empty', {}, [icon(ICONS.spark, 'cw-empty__ico'), h('b', { text: 'Launching soon' }), h('span.cw-dim', { text: 'Crew Pass tools open here at launch.' })]);
  }

  /* ---- small things ---- */
  let toastT = 0;
  const toastEl = h('div.cw-toast', { attrs: { role: 'status' } });
  root.appendChild(toastEl);
  function toastLine(text) { toastEl.textContent = text; toastEl.classList.add('is-on'); clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('is-on'), 2600); }

  let mainOn = false;
  function syncMainButton() {
    if (typeof tg.mainButton !== 'function') return;
    const want = st.sub === 'pass' && st.me && heroModel(st.me, now()).cta === 'link' && !st.busy.has('join');
    const lead = st.sub === 'pass' && st.me ? watchLeadModel(st.me) : null;
    if (lead) { tg.mainButton({ text: lead.cta, onClick: () => show('watch', true), show: true }); mainOn = true; }
    else if (want) { tg.mainButton({ text: st.me.wallets?.length ? 'Link another wallet' : 'Link a wallet', onClick: joinNow, show: true }); mainOn = true; }
    else if (mainOn) { tg.mainButton({ show: false }); mainOn = false; }
  }

  // the big clock ticks every second (text only); the data refreshes every minute while the screen is open
  tick = setInterval(() => {
    const el = body.querySelector('[data-role="clock"]'); if (!el || !st.me) return;
    const m = heroModel(st.me, now()); if (!m.clockTo) return;
    const left = m.clockTo - now();
    if (left <= 0) { st.me = null; load(true); return; }
    const p = clockParts(left); const b = el.querySelectorAll('b');
    if (b[0].textContent !== p.h) b[0].textContent = p.h; if (b[1].textContent !== p.m) b[1].textContent = p.m; b[2].textContent = p.s;
  }, 1000);
  refreshT = setInterval(() => { if (document.visibilityState === 'visible' && st.sub === 'pass') get('me', PATH.me).then(() => { if (alive && !body.querySelector('input:focus')) render(); }); }, 60_000);

  show(asked);

  return {
    show: (sub) => show(sub),
    unmount() {
      alive = false; digest.destroy(); clearInterval(tick); clearInterval(refreshT); clearTimeout(toastT); clearTimeout(confirmT);
      if (mainOn && typeof tg.mainButton === 'function') tg.mainButton({ show: false });
      clear(root); root.classList.remove('scr-crew');
    },
  };
}
