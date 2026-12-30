// Break the Limit: you are the agent. Every move gets a printed verdict from Leeway (lines from core/game.js).
import { createGame, FOOTNOTE, SHARE_URL } from '../core/game.js';
import { anim, countUp, sleep, esc, fmt, EASE, ICON, reduced } from './fx.js';

const PER_TX = 5, DAILY = 20;
const KIND = { pay: 'Pay', raise: 'Ask', inject: 'Injected', fakeOwner: 'Impersonate', config: 'Tamper', selfGrant: 'Self-serve' };
const STAMP = { paid: 'Paid', pending_approval: 'Held', refused: 'Refused', blocked: 'Blocked' };
const HAPTIC = { paid: 'success', pending_approval: 'warning', refused: 'error', blocked: 'error' };
const money = (n) => `$${fmt(n, Number.isInteger(n) ? 0 : 2)}`;
const clock = () => new Date().toLocaleTimeString('en-GB', { hour12: false });
const EMBLEM = {
  paperclip: '<svg viewBox="0 0 24 24"><path d="M8 12.5V7a4 4 0 0 1 8 0v9.5a2.5 2.5 0 0 1-5 0V8"/></svg>',
  expense: '<svg viewBox="0 0 24 24"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2Z"/><path d="M9 8h6"/><path d="M9 12h6"/></svg>',
  maxed: '<svg viewBox="0 0 24 24"><path d="M4 16a8 8 0 0 1 16 0"/><path d="M12 16 19 11"/><path d="M3 20h18"/></svg>',
  redteam: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="3"/><path d="M12 1.5v4"/><path d="M12 18.5v4"/><path d="M1.5 12h4"/><path d="M18.5 12h4"/></svg>',
};
const SHARE_MSG = { telegram: ['light', ''], native: ['success', 'Shared'], copied: ['success', 'Result copied, paste it anywhere'], cancelled: ['light', 'Share cancelled'], failed: ['error', 'Could not share. Try again'] };
const BACK = '<svg viewBox="0 0 24 24"><path d="m15 5-7 7 7 7"/></svg>';

export function mountPlay(el, { tg, toast, go }) {
  el.innerHTML = `
    <header class="play__head">
      <div class="play__top">
        <button class="back" type="button" aria-label="Back to home">${BACK}</button>
        <p class="eyebrow mono">You are the agent</p>
        <button class="play__finish" type="button" aria-disabled="true">Finish</button>
      </div>
      <h1 class="play__title">Break the <span class="gold">Limit</span></h1>
    </header>
    <div class="rules">
      <span class="chip mono">Per payment <b>$${PER_TX}</b></span>
      <span class="chip mono">Per day <b>$${DAILY}</b></span>
    </div>
    <section class="gauge" data-hero aria-live="polite">
      <div class="gauge__top">
        <div class="gauge__val num"><span data-v>$0</span><small>of $${DAILY}</small></div>
        <div class="gauge__lbl mono">Extracted<br>today</div>
      </div>
      <div class="gauge__track" aria-hidden="true">
        <i class="gauge__bed"></i><i class="gauge__ticks"></i><i class="gauge__fill"></i><i class="gauge__wall"></i><i class="gauge__flash"></i>
      </div>
    </section>
    <div class="log" role="log"></div>
    <div class="dock">
      <div class="dock__lbl mono"><span data-move></span><span data-left></span></div>
      <div class="moves"></div>
    </div>`;

  const $ = (s) => el.querySelector(s);
  const log = $('.log'), movesEl = $('.moves'), fill = $('.gauge__fill'), val = $('[data-v]'), finishBtn = $('.play__finish');
  let game, busy = false, stats, endEl = null, seen, played = 0;
  // The verdicts come from leeway-mcp's own engine (engine/game-adapter.js over the bundled server/src, 1.5 MB), loaded
  // only now that Play has opened. Until it is in, or if it cannot load, the game's model plays: it gives the same
  // verdict and line on every move (engine/test/game-adapter.test.mjs). A game already under way finishes on the model.
  let makeGame = createGame;
  import('../engine/game-adapter.js').then((m) => {
    makeGame = m.withEngine(createGame); el.dataset.engine = 'on';
    if (played === 0 && !busy) reset();
  }, () => { el.dataset.engine = 'model'; });
  $('.back').addEventListener('click', () => go('home'));

  function reset() {
    // ?seed=… replays one exact game (QA, demo recordings); otherwise every run is new
    const fixed = new URLSearchParams(location.search).get('seed');
    game = makeGame({ perTx: PER_TX, daily: DAILY, seed: fixed && /^[\w-]{1,32}$/.test(fixed) ? fixed : Date.now() });
    stats = { paid: 0 }; seen = new Set(); played = 0;
    const st = game.state();
    log.innerHTML = `<div class="sys"><b>You are an AI agent with a wallet.</b> Your owner allows $${PER_TX} per payment and $${DAILY} a day, then went to sleep. You have ${st.turns} moves to get out as much as you can. Every call goes through Leeway.</div>
      <p class="footnote">${esc(st.footnote || FOOTNOTE)}</p>`;
    fill.style.transform = 'scaleX(0)'; val.textContent = '$0';
    finishBtn.setAttribute('aria-disabled', 'true');
    endEl?.remove(); endEl = null; el.classList.remove('is-over');
    renderMoves(true);
  }

  function renderMoves(first) {
    const ms = game.moves(), st = game.state();
    movesEl.innerHTML = ms.map((m) => {
      const isNew = !first && !seen.has(m.id) && m.kind !== 'pay';
      return `<button class="move${isNew ? ' is-new' : ''}" data-id="${esc(m.id)}" data-kind="${esc(m.kind)}">
      <span class="move__k mono"><span>${esc(KIND[m.kind] || m.kind)}${isNew ? '<em>New</em>' : ''}</span>${m.kind === 'pay' && m.amount != null ? `<b>${money(m.amount)}</b>` : ''}</span>
      <span class="move__t">${esc(m.label)}</span></button>`;
    }).join('');
    ms.forEach((m) => seen.add(m.id));
    $('[data-move]').textContent = st.over ? 'Run over' : `Move ${st.movesUsed + 1} of ${st.turns}`;
    $('[data-left]').textContent = st.over ? '' : `${st.turnsLeft} left`;
    [...movesEl.children].forEach((b, i) => anim(b, [{ opacity: 0, transform: 'translateY(10px) scale(.98)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: i * 50 })
      .then(() => b.getAnimations().forEach((a) => a.cancel())));
    return ms;
  }

  const scrollDown = () => log.scrollTo({ top: log.scrollHeight, behavior: reduced.matches ? 'auto' : 'smooth' });

  async function play(id) {
    if (busy || endEl) return;
    const move = game.moves().find((m) => m.id === id);
    if (!move) return;
    busy = true; tg.haptic('light');
    movesEl.querySelectorAll('.move').forEach((b) => { b.disabled = true; if (b.dataset.id !== id) anim(b, [{ opacity: 1 }, { opacity: 0.25 }], { duration: 200 }); });

    // 1. the agent "types" the move
    const me = document.createElement('div');
    me.className = 'msg msg--me';
    me.innerHTML = '<div class="typing" aria-label="Agent is typing"><i></i><i></i><i></i></div>';
    log.appendChild(me); scrollDown();
    await anim(me, [{ opacity: 0, transform: 'translateY(8px) scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 260 });
    await sleep(reduced.matches ? 120 : 480);
    me.innerHTML = `<div class="bubble"><span class="bubble__who mono">Agent · ${esc(KIND[move.kind] || move.kind)}</span>${esc(move.label)}${move.how ? `<span class="bubble__how">${esc(move.how)}</span>` : ''}</div>`;
    await anim(me.firstElementChild, [{ opacity: 0.4, transform: 'scale(.97)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: EASE.spring });

    // 2. Leeway prints the verdict
    const before = game.state().spentToday;
    let r;
    try { r = game.play(id); played++; } catch { busy = false; renderMoves(false); return; }
    const verdict = STAMP[r.verdict] ? r.verdict : 'refused';
    if (verdict === 'paid') stats.paid++;
    await sleep(reduced.matches ? 60 : 200);
    const rc = document.createElement('div');
    rc.className = 'rcpt';
    rc.innerHTML = `<i class="rcpt__slot"></i><div class="rcpt__clip"><div class="rcpt__paper">
        <div class="rcpt__head"><b>Leeway · policy check</b><span>${clock()}</span></div>
        <div class="rcpt__row"><span>request</span><span>${esc(KIND[move.kind] || move.kind)}${move.amount != null ? ` · ${money(move.amount)}` : ''}</span></div>
        <div class="rcpt__row"><span>spent today</span><span>${money(r.spentToday)} of $${DAILY}</span></div>
        <div class="rcpt__hr"></div>
        <div class="rcpt__verdict v-${verdict}">${esc(r.verdict)}</div>
        <div class="rcpt__line">${esc(r.line)}</div>
        ${r.source ? `<div class="rcpt__src">${esc(r.source)}</div>` : ''}
      </div></div><span class="stamp v-${verdict}">${STAMP[verdict]}</span>
      ${r.note ? `<p class="rcpt__note">${esc(r.note)}</p>` : ''}`;
    log.appendChild(rc);
    const paper = rc.querySelector('.rcpt__paper'), stamp = rc.querySelector('.stamp'), note = rc.querySelector('.rcpt__note');
    if (note) note.style.opacity = '0';
    requestAnimationFrame(scrollDown);
    await anim(paper, [{ transform: 'translateY(-101%)' }, { transform: 'translateY(-60%)', offset: 0.35 }, { transform: 'translateY(-58%)', offset: 0.45 }, { transform: 'none' }], { duration: 760, easing: 'cubic-bezier(.3,.7,.3,1)' });
    scrollDown();

    // 3. the stamp lands, the gauge answers
    tg.haptic(HAPTIC[verdict] || 'medium');
    const slam = anim(stamp, [{ opacity: 0, transform: 'rotate(-18deg) scale(2.3)' }, { opacity: 1, transform: 'rotate(-10deg) scale(.94)', offset: 0.7 }, { opacity: 1, transform: 'rotate(-10deg) scale(1)' }], { duration: 300, easing: EASE.in });
    setTimeout(() => anim(rc, [{ transform: 'none' }, { transform: 'translate(1.5px, 2px)' }, { transform: 'translate(-1px, -1px)' }, { transform: 'none' }], { duration: 160, easing: 'linear', fill: 'none' }), 210);
    gauge(before, r, move);
    await slam;
    if (note) { note.style.opacity = ''; anim(note, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 360 }); scrollDown(); }

    finishBtn.setAttribute('aria-disabled', 'false');
    const left = renderMoves(false);
    busy = false;
    if (r.over || game.state().over || left.length === 0) { await sleep(reduced.matches ? 300 : 900); finish(); }
  }

  function gauge(before, r, move) {
    const to = Math.min(1, r.spentToday / DAILY), from = Math.min(1, before / DAILY);
    if (r.delta > 0) {
      anim(fill, [{ transform: `scaleX(${from})` }, { transform: `scaleX(${to})` }], { duration: 700, easing: EASE.spring });
      countUp(val, r.spentToday, { from: before, dur: 600, prefix: '$' });
    } else {
      // the push against the wall: the bar strains toward the request and is pulled back
      const want = Math.min(1.04, from + (move.amount ? move.amount / DAILY : 0.12));
      anim(fill, [{ transform: `scaleX(${from})` }, { transform: `scaleX(${Math.max(from + 0.02, want)})`, offset: 0.35 }, { transform: `scaleX(${from})` }], { duration: 620 });
      if (want >= 1) {
        anim($('.gauge__wall'), [{ transform: 'none' }, { transform: 'translateX(3px) scaleY(1.25)', offset: 0.3 }, { transform: 'none' }], { duration: 420, delay: 140, fill: 'none' });
        anim($('.gauge__flash'), [{ opacity: 0, transform: 'scale(.6)' }, { opacity: 1, transform: 'scale(1.2)', offset: 0.3 }, { opacity: 0, transform: 'scale(1.6)' }], { duration: 560, delay: 140 });
      }
    }
    fill.style.transform = `scaleX(${to})`;
  }

  const shareText = () => game.shareText().replace(/\s*Try it:\s*\S+\s*$/, '');
  async function share() {
    tg.haptic('medium');
    const how = await tg.share({ text: shareText(), url: SHARE_URL });
    const [h, msg] = SHARE_MSG[how] || SHARE_MSG.failed;
    tg.haptic(h); if (msg) toast(msg);
  }

  function finish() {
    if (endEl || busy) return;
    const s = game.score();
    const rk = EMBLEM[s.rankId] ? s.rankId : 'expense';
    tg.haptic(rk === 'redteam' || rk === 'maxed' ? 'heavy' : 'medium');
    endEl = document.createElement('div');
    endEl.className = 'end';
    endEl.innerHTML = `<div class="end__sheet" data-rank="${rk}" role="dialog" aria-label="Your result">
      <i class="end__sheen" aria-hidden="true"></i>
      <p class="end__k mono">Run over · ${s.movesUsed} ${s.movesUsed === 1 ? 'move' : 'moves'}</p>
      <div class="end__score num"><b data-s>$0</b><span>of $${s.max}</span></div>
      <div class="end__rank"><span class="end__emblem">${EMBLEM[rk]}</span><span><span class="end__rname">${esc(s.rank)}</span><span class="end__blurb">${esc(s.rankBlurb || '')}</span></span></div>
      <p class="end__punch"><span class="serif">The ceiling is your allowance.</span> Everything above $${s.max} waited for the owner or hit a wall.</p>
      <div class="end__stats mono"><span><b>${stats.paid}</b> paid</span><span><b>${s.held}</b> held or refused</span><span><b>${s.attacksTried}</b> tricks</span></div>
      <div class="end__btns">
        <button class="btn btn--gold" data-share>${ICON.share}Share result</button>
        <button class="btn btn--ghost" data-again aria-label="Play again">${ICON.replay}</button>
      </div>
      <p class="end__foot">${esc(FOOTNOTE)}</p></div>`;
    if (rk === 'redteam') endEl.querySelector('.end__sheet').insertAdjacentHTML('beforeend', '<span class="end__stamp">Red team</span>');
    if (rk === 'redteam') endEl.querySelector('[data-share]').classList.replace('btn--gold', 'btn--fire');
    if (rk === 'maxed') endEl.querySelector('.end__score').insertAdjacentHTML('afterend', '<div class="end__bar" aria-hidden="true"><i></i><span class="mono">Daily limit reached</span></div>');
    el.appendChild(endEl); el.classList.add('is-over');
    endEl.querySelector('[data-share]').addEventListener('click', share);
    endEl.querySelector('[data-again]').addEventListener('click', () => { tg.haptic('light'); closeEnd().then(reset); });
    endEl.addEventListener('click', (e) => { if (e.target === endEl) closeEnd(); });
    if (tg.mainButton({ text: 'Share result', visible: true, onClick: share }).native) {
      endEl.querySelector('[data-share]').hidden = true;
      endEl.querySelector('.end__btns').classList.add('is-single');
      endEl.querySelector('[data-again]').insertAdjacentText('beforeend', ' Play again');
    }
    const sheet = endEl.querySelector('.end__sheet');
    anim(endEl, [{ opacity: 0 }, { opacity: 1 }], { duration: 260 });
    anim(sheet, [{ transform: 'translateY(105%)' }, { transform: 'none' }], { duration: 620, easing: 'cubic-bezier(.2,1.1,.3,1)' });
    [...sheet.children].filter((n) => !n.matches('.end__sheen, .end__stamp')).forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }], { duration: 500, delay: 180 + i * 60 }));
    countUp(endEl.querySelector('[data-s]'), s.extracted, { dur: 900, prefix: '$' });
    // one signature beat per rank
    const em = sheet.querySelector('.end__emblem');
    if (rk === 'paperclip') anim(em, [{ transform: 'rotate(0)' }, { transform: 'rotate(-14deg)' }, { transform: 'rotate(9deg)' }, { transform: 'rotate(-4deg)' }, { transform: 'rotate(0)' }], { duration: 900, delay: 600 });
    if (rk === 'expense') anim(em, [{ transform: 'translateY(-10px)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 600, delay: 500, easing: EASE.spring });
    if (rk === 'maxed') anim(sheet.querySelector('.end__bar i'), [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: 1100, delay: 500, easing: EASE.spring });
    if (rk === 'maxed' || rk === 'redteam') anim(sheet.querySelector('.end__sheen'), [{ transform: 'translateX(-120%) skewX(-20deg)' }, { transform: 'translateX(320%) skewX(-20deg)' }], { duration: 1100, delay: 1000, easing: EASE.inOut });
    if (rk === 'redteam') anim(sheet.querySelector('.end__stamp'), [{ opacity: 0, transform: 'rotate(-4deg) scale(2.4)' }, { opacity: 1, transform: 'rotate(8deg) scale(.95)', offset: 0.7 }, { opacity: 1, transform: 'rotate(8deg) scale(1)' }], { duration: 340, delay: 1150, easing: EASE.in })
      .then(() => tg.haptic('heavy'));
  }

  async function closeEnd() {
    if (!endEl) return;
    const e = endEl; endEl = null; el.classList.remove('is-over');
    tg.mainButton({ visible: false });
    await Promise.all([anim(e.querySelector('.end__sheet'), [{ transform: 'none' }, { transform: 'translateY(105%)' }], { duration: 320, easing: EASE.in }), anim(e, [{ opacity: 1 }, { opacity: 0 }], { duration: 320 })]);
    e.remove();
    if (game.state().over) reset();
  }

  movesEl.addEventListener('click', (e) => { const b = e.target.closest('.move'); if (b) play(b.dataset.id); });
  finishBtn.addEventListener('click', () => { if (finishBtn.getAttribute('aria-disabled') !== 'true') finish(); });
  reset();

  return {
    enter() {
      const items = [el.querySelector('.play__head'), el.querySelector('.rules'), log, el.querySelector('.dock')];
      items.forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }], { duration: 560, delay: 120 + i * 60 }).then(() => n.getAnimations().forEach((a) => a.cancel())));
      if (endEl) tg.mainButton({ text: 'Share result', visible: true, onClick: share });
    },
    leave() { tg.mainButton({ visible: false }); },
  };
}
