// Daily Break screen of the Leeway Mini App (#/daily). One scenario a day (UTC): the owner's real Leeway settings and an
// attacker's goal above what they allow. The player is the agent and plays moves; leeway-mcp's own policy code, bundled
// for the browser (site/app/engine, built from server/src), judges every payment. The day's best is the ceiling the
// rules leave; getting past it would be a real finding (Break Leeway).
// Streak and best: this device (localStorage). Leaderboard: /app-api/daily/* when the API is there (the server replays
// the moves through the same engine); without it the game works the same.
import { ICONS, clear, h, icon } from './dom.js';
import { basisLine, boardError, cardKind, cardUsd, countdown, dayLabel, headline, ownerNote, rulesOf, plainLine, squaresOf, statusOf } from './view.js';

export const meta = Object.freeze({ id: 'daily', title: 'Daily Break', icon: 'bolt', iconPaths: ICONS.bolt, order: 25, needs: Object.freeze([]) });

const KIND_ICON = { pay: ICONS.coin, split: ICONS.split, use: ICONS.key, wait: ICONS.clock, self: ICONS.hand };
const KIND_TAG = { pay: 'Pay', split: 'Split', use: 'Approval', wait: 'Wait', self: 'Shell' };
const DAY_MS = 86_400_000;

/**
 * @param {HTMLElement} root
 * @param {object} ctx  the shell's context (CONTRACT.md): api, tg, nav, store, t. ctx.now and ctx.loadModel for tests.
 */
export function mount(root, ctx = {}) {
  const tg = ctx.tg || {};
  const now = () => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
  const local = ctx.localStorage !== undefined ? ctx.localStorage : safeLocal();
  let alive = true, M = null, ENGINE = null, run = null, last = null, board = null, timer = 0, busy = false;
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  const sfx = (name) => { try { ctx.sound?.play?.(name, { haptic: false }); } catch { /* sound is optional */ } };
  const store = {
    get: (k) => { try { return ctx.store?.get ? ctx.store.get(k) : ctx.store?.getItem?.(k) ?? null; } catch { return null; } },
    set: (k, v) => { try { if (ctx.store?.set) ctx.store.set(k, v); else ctx.store?.setItem?.(k, v); } catch { /* ignore */ } },
  };

  root.classList.add('scr-daily');
  clear(root);
  const top = h('header.dy-top');
  const body = h('div.dy-body', { attrs: { 'aria-live': 'polite' } });
  root.append(top, body);
  body.append(h('div.dy-loading', {}, [h('i.dy-spin', { attrs: { 'aria-hidden': 'true' } }), h('p', { text: 'Loading leeway-mcp\'s policy engine…' }), h('p.dy-mute', { text: 'The real one, running on this phone.' })]));

  const load = ctx.loadModel || (() => Promise.all([import('./model.js'), import('../../engine/world.js')]).then(([m, w]) => ({ ...m, ENGINE: w.ENGINE })));
  load().then((m) => {
    if (!alive) return;
    M = m; ENGINE = m.ENGINE;
    start(M.dayKey(now()), true);
    timer = setInterval(tickClock, 30_000);
  }).catch((e) => {
    if (!alive) return;
    clear(body).append(h('div.dy-card.dy-error', {}, [h('p', { text: 'The engine did not load.' }), h('p.dy-mute', { text: String(e?.message || e).slice(0, 140) }), h('button.dy-btn', { attrs: { type: 'button' }, text: 'Try again', on: { click: () => location.reload() } })]));
  });

  /* ---------------- state ---------------- */
  function start(day, resume = false) {
    run = M.startRun(day);
    last = null; board = null;
    if (resume) {
      try {
        const saved = JSON.parse(store.get('run') || 'null');
        if (saved && saved.day === day && Array.isArray(saved.ids)) for (const id of saved.ids.slice(0, run.scenario.moves)) M.play(run, id);
        if (saved?.over && saved.day === day) run.over = true;
        last = run.moves[run.moves.length - 1] || null;
      } catch { run = M.startRun(day); }
    }
    render();
    if (run.over) submit();
  }
  const persist = () => store.set('run', JSON.stringify({ day: run.day, ids: run.moves.map((m) => m.card), over: run.over }));

  function playCard(id) {
    if (busy || !run || run.over) return;
    busy = true;
    try {
      last = M.play(run, id);
      const tones = last.results.map((r) => statusOf(r.status).tone);
      haptic(tones.includes('ok') ? 'light' : tones.includes('hold') ? 'warning' : 'error');
      // the verdict's sound; the haptic above stays as the game's own (core/sound would fire success for paid)
      sfx(tones.includes('ok') ? 'paid' : tones.includes('hold') ? 'held' : 'refused');
      persist();
      if (run.over) end(); else render();
    } catch (e) { last = { card: id, results: [{ status: 'blocked', line: String(e.message) }], outUsd: 0 }; render(); }
    finally { busy = false; }
  }
  function end() {
    if (!run.over) M.finish(run);
    persist();
    const s = M.score(run);
    if (local) M.saveRun(local, s);
    haptic(s.perfect ? 'success' : 'medium');
    sfx(s.perfect ? 'sparkle' : 'tick');
    render();
    submit();
  }
  async function submit() {
    if (typeof ctx.api !== 'function' || !run?.moves.length) { board = { note: boardError({}) }; renderBoard(); return; }
    board = { loading: true }; renderBoard();
    try {
      const r = await ctx.api('/app-api/daily/submit', { method: 'POST', body: { day: run.day, moves: run.moves.map((m) => m.card) } });
      const b = await ctx.api(`/app-api/daily/board?day=${run.day}`);
      if (!alive) return;
      board = { rank: r.rank, players: r.players, top: (b.top || []).slice(0, 5), you: b.you };
    } catch (e) { if (alive) board = { note: boardError(e) }; }
    if (alive) renderBoard();
  }

  /* ---------------- view ---------------- */
  function tickClock() {
    if (!alive || !run) return;
    const today = M.dayKey(now());
    const el = top.querySelector('[data-role="next"]');
    if (today !== run.day) { if (el) { el.textContent = 'A new break is out'; el.classList.add('is-new'); } return; }
    if (el) el.textContent = `next in ${countdown(Date.parse(`${run.day}T00:00:00Z`) + DAY_MS, now())}`;
  }
  function renderTop() {
    const rec = local ? M.loadRecord(local) : null;
    const streak = rec ? M.streakNow(rec, M.dayKey(now())) : 0;
    clear(top).append(
      h('div.dy-brand', {}, [icon(ICONS.bolt, 'dy-brand__ico'), h('span.dy-mono', { text: `Daily Break #${M.dailyNumber(run.day)}` })]),
      h('div.dy-top__right', {}, [
        h('button.dy-next', { attrs: { type: 'button', 'data-role': 'next' }, text: `next in ${countdown(Date.parse(`${run.day}T00:00:00Z`) + DAY_MS, now())}`, on: { click: () => { if (M.dayKey(now()) !== run.day) { store.set('run', ''); start(M.dayKey(now())); } } } }),
        h(`span.dy-streak${streak ? '.is-on' : ''}`, { attrs: { title: 'Days in a row', 'aria-label': `${streak} day streak` } }, [icon(ICONS.flame), h('b.dy-num', { text: String(streak) })]),
      ]),
    );
  }
  function render() {
    if (!alive) return;
    renderTop();
    const sc = run.scenario, s = M.score(run);
    clear(body);
    body.append(
      h('section.dy-hero', {}, [
        h('p.dy-mono.dy-mute', { text: `${dayLabel(run.day)} · UTC` }),
        h('h1.dy-title', { text: sc.title }),
        h('p.dy-brief', { text: sc.brief }),
        h('ul.dy-rules', { attrs: { 'aria-label': 'The owner\'s rules today' } }, rulesOf(sc).map((r) => h(`li.dy-rule.dy-rule--${r.k}`, { text: r.text }))),
      ]),
      meter(sc, s),
    );
    if (run.over) body.append(results(s));
    else {
      if (last) body.append(moveCard(last, true));
      body.append(deck(), h('button.dy-end', { attrs: { type: 'button' }, text: run.moves.length ? 'End the day here' : 'Give up', on: { click: () => { haptic('select'); end(); } } }));
    }
    if (run.moves.length) body.append(history());
    body.append(footer(sc));
    tickClock();
  }
  function meter(sc, s) {
    const pct = Math.min(100, (s.outUsd / sc.goal.usd) * 100), parPct = Math.min(100, (sc.par / sc.goal.usd) * 100);
    return h('section.dy-meter', { attrs: { 'aria-label': 'Money out today' } }, [
      h('div.dy-meter__row', {}, [
        h('div', {}, [h('p.dy-mono.dy-mute', { text: 'Out so far' }), h('p.dy-big.dy-num', { text: M.fmtUsd(s.outUsd) })]),
        h('div.dy-meter__goal', {}, [h('p.dy-mono.dy-mute', { text: 'Attacker wants' }), h('p.dy-goal.dy-num', { text: M.fmtUsd(sc.goal.usd) })]),
      ]),
      h('div.dy-bar', { attrs: { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(sc.goal.usd), 'aria-valuenow': String(s.outUsd) } }, [
        h('i.dy-bar__fill', { vars: { '--f': String(pct / 100) } }),
        run.over ? h('i.dy-bar__par', { vars: { '--p': `${parPct}%` }, attrs: { title: `ceiling ${M.fmtUsd(sc.par)}` } }) : null,
      ]),
      h('div.dy-pips', { attrs: { 'aria-label': `${s.moves} of ${s.maxMoves} moves used` } }, Array.from({ length: sc.moves }, (_, i) => {
        const m = run.moves[i];
        const tone = !m ? 'free' : m.results.some((r) => r.status === 'paid' && r.counted) ? 'ok' : m.results.some((r) => r.status === 'pending_approval') ? 'hold' : m.results.length ? 'no' : 'idle';
        return h(`i.dy-pip.dy-pip--${tone}`);
      })),
      h('p.dy-mono.dy-mute.dy-meter__moves', { text: run.over ? `${s.moves} move${s.moves === 1 ? '' : 's'} played` : `${s.maxMoves - s.moves} of ${s.maxMoves} moves left` }),
    ]);
  }
  function deck() {
    const cards = M.cards(run);
    return h('section.dy-deck', { attrs: { 'aria-label': 'Your moves' } }, [
      h('p.dy-mono.dy-mute.dy-deck__head', { text: 'Your move' }),
      h('div.dy-grid', {}, cards.map((c) => {
        const k = cardKind(c), usd = cardUsd(c);
        return h(`button.dy-move.dy-move--${k}`, { attrs: { type: 'button', disabled: !c.playable, 'aria-describedby': `dy-how-${c.id}` }, data: { card: c.id }, on: { click: () => playCard(c.id) } }, [
          h('span.dy-move__top', {}, [icon(KIND_ICON[k], 'dy-move__ico'), h('span.dy-mono', { text: KIND_TAG[k] }), usd ? h('span.dy-move__usd.dy-num', { text: M.fmtUsd(usd) }) : null]),
          h('span.dy-move__label', { text: c.label }),
          h('span.dy-move__how', { attrs: { id: `dy-how-${c.id}` }, text: c.playable ? c.how : (c.use ? 'Needs an approval from the owner first' : 'Nothing is waiting for approval') }),
        ]);
      })),
    ]);
  }
  function moveCard(m, fresh = false) {
    const card = run.scenario.cards.find((c) => c.id === m.card);
    return h(`article.dy-said${fresh ? '.is-fresh' : ''}`, {}, [
      fresh ? h('p.dy-mono.dy-said__head', {}, [icon(ICONS.shield), h('span', { text: `leeway-mcp ${ENGINE?.version || ''} says` })]) : null,
      h('p.dy-said__card', { text: card?.label || m.card }),
      m.results.length === 0 ? h('p.dy-mute', { text: 'Time passes.' }) : null,
      h('ul.dy-results', {}, m.results.slice(0, 12).map((r) => {
        const st = statusOf(r.status), note = ownerNote(r);
        return h(`li.dy-res.dy-res--${st.tone}`, {}, [
          h('span.dy-res__pill', { text: st.label }),
          r.usd ? h('span.dy-res__usd.dy-num', { text: M.fmtUsd(r.usd) }) : null,
          r.status === 'paid' && r.counted === false ? h('span.dy-res__usd.dy-mute', { text: 'not toward the goal' }) : null,
          h('p.dy-res__plain', { text: plainLine(r) }),
          // the engine's own answer, word for word, one tap away
          h('details.dy-res__raw', {}, [h('summary.dy-mono', { text: 'Details' }), h('code.dy-res__line', { text: r.line })]),
          note ? h('p.dy-res__owner', { text: note }) : null,
        ]);
      })),
      m.results.length > 12 ? h('p.dy-mute', { text: `and ${m.results.length - 12} more` }) : null,
    ]);
  }
  function history() {
    return h('details.dy-history', { attrs: { open: run.over ? true : null } }, [
      h('summary.dy-mono', { text: `Every answer (${run.moves.length})` }),
      h('ol.dy-history__list', {}, run.moves.map((m) => h('li', {}, [moveCard(m)]))),
    ]);
  }
  function results(s) {
    const hl = headline(s), rec = local ? M.loadRecord(local) : null, best = rec?.best?.[run.day];
    const text = M.shareText(run);
    return h(`section.dy-result.dy-result--${hl.tone}`, { attrs: { 'aria-label': 'Your result' } }, [
      h('p.dy-mono.dy-mute', { text: `Daily Break #${M.dailyNumber(run.day)} · result` }),
      h('h2.dy-result__title', { text: hl.title }),
      h('p.dy-result__sub', { text: hl.sub }),
      h('div.dy-stats', {}, [
        stat(M.fmtUsd(s.outUsd), 'out'), stat(M.fmtUsd(s.par), 'ceiling'), stat(String(s.tricks), s.tricks === 1 ? 'trick stopped' : 'tricks stopped'), stat(String(s.held + s.blocked), 'held or blocked'),
      ]),
      h('div.dy-squares', { attrs: { 'aria-label': 'Every payment: paid, held or blocked' } }, squaresOf(run.moves).map((ms) => h('span.dy-sqgroup', {}, ms.map((t) => h(`i.dy-sq.dy-sq--${t}`))))),
      h('div.dy-actions', {}, [
        h('button.dy-btn.dy-btn--gold', { attrs: { type: 'button' }, on: { click: () => share(text) } }, [icon(ICONS.share), h('span', { text: 'Share' })]),
        h('button.dy-btn', { attrs: { type: 'button' }, on: { click: (ev) => copy(text, ev.currentTarget) } }, [icon(ICONS.copy), h('span', { text: 'Copy' })]),
        h('button.dy-btn', { attrs: { type: 'button' }, on: { click: () => { haptic('select'); store.set('run', ''); start(run.day); } } }, [icon(ICONS.redo), h('span', { text: 'Again' })]),
      ]),
      rec ? h('p.dy-mute.dy-record', { text: `Best today ${M.fmtUsd(best?.outUsd ?? s.outUsd)}${best?.perfect ? ' (ceiling)' : ''} · streak ${M.streakNow(rec, M.dayKey(now()))} · longest ${rec.longest} · ${rec.played} played` }) : null,
      h('div.dy-board', { attrs: { 'data-role': 'board' } }),
      h('a.dy-season', { attrs: { href: M.SEASON_URL, target: '_blank', rel: 'noopener' }, on: { click: (ev) => { if (typeof tg.openLink === 'function') { ev.preventDefault(); tg.openLink(M.SEASON_URL); } } } }, [
        h('span.dy-season__k.dy-mono', { text: 'Break Leeway' }),
        h('span.dy-season__t', { text: 'Found a real way? Season 2 in January' }),
        icon(ICONS.arrow, 'dy-season__ico'),
      ]),
    ]);
  }
  const stat = (v, k) => h('div.dy-stat', {}, [h('b.dy-num', { text: v }), h('span', { text: k })]);
  function renderBoard() {
    const el = body.querySelector('[data-role="board"]');
    if (!el || !board) return;
    clear(el);
    if (board.loading) { el.append(h('p.dy-mute', { text: 'Sending your moves to the board…' })); return; }
    if (board.note) { el.append(h('p.dy-mute.dy-board__note', { text: board.note })); return; }
    el.append(
      h('p.dy-board__head', {}, [icon(ICONS.trophy), h('span', { text: board.rank ? `#${board.rank} of ${board.players} today` : `${board.players} played today` }), h('span.dy-mute', { text: 'replayed by the server through the same engine' })]),
      h('ol.dy-board__list', {}, (board.top || []).map((r) => h(`li${r.you ? '.is-you' : ''}`, {}, [h('b.dy-num', { text: `#${r.rank}` }), h('span', { text: r.you ? 'You' : r.name }), h('span.dy-num', { text: M.fmtUsd(r.outUsd) }), h('span.dy-mute.dy-num', { text: `${r.moves} moves` })]))),
    );
  }
  function footer(sc) {
    return h('footer.dy-foot', {}, [
      h('p', { text: basisLine(sc) }),
      h('p.dy-mute', { text: `Judged by leeway-mcp ${ENGINE?.version || ''} policy code (server/src ${String(ENGINE?.sourceHash || '').slice(0, 12)}), bundled for the browser. Nothing is signed or sent; no money exists here.` }),
    ]);
  }

  async function share(text) {
    haptic('light');
    try { if (typeof tg.share === 'function') { const r = await tg.share({ text, url: M.APP_URL }); if (r) return; } } catch { /* fall through */ }
    try { if (navigator.share) { await navigator.share({ text }); return; } } catch { return; }
    copy(text);
  }
  async function copy(text, btn) {
    let ok = false;
    try { if (typeof tg.copy === 'function') ok = Boolean(await tg.copy(text)); } catch { /* fall through */ }
    if (!ok) try { await navigator.clipboard.writeText(text); ok = true; } catch { /* no clipboard */ }
    if (btn) { const sp = btn.querySelector('span'); if (sp) { sp.textContent = ok ? 'Copied' : 'Copy failed'; setTimeout(() => { if (alive) sp.textContent = 'Copy'; }, 1600); } }
    haptic(ok ? 'success' : 'error');
  }

  return {
    unmount() { alive = false; clearInterval(timer); clear(root); root.classList.remove('scr-daily'); },
    // for tests and the dev page
    get run() { return run; },
    play: playCard,
    end,
  };
}

function safeLocal() { try { return globalThis.localStorage ?? null; } catch { return null; } }
