// Health: doctor in your pocket. The eight things that decide whether Leeway protects you, scored from your own
// `leeway-mcp doctor` output (pasted here, parsed on this phone, never sent) and, when the Owner Console is paired, from
// the last state your Leeway sent it. Each item says what it is, why it matters and the exact command that fixes it.
import { h, header, section, card, button, badge } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import { getRelease } from '../../core/data.js';
import { DEFAULT_LIMITS, DOCTOR_CMD } from '../setup/model.js';
import { scorecard, urgent, DOCS } from './score.js';
import { saveDoctor, loadDoctor, forgetDoctor, loadDrill, markDrill, clearDrill } from './state.js';
import { readConsoleState, EVENT } from './bridge.js';
import { scoreRing, itemCard, cmdLine, statusBadge } from './view.js';

import { meta } from './index.js';

export { meta };

const WHY_PASTE = 'Doctor checks your settings, the owner key, the ledger and where Leeway runs. The text stays on this phone.';
const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
const dayTime = (t) => `${new Date(t).toISOString().slice(0, 10)} ${hhmm(t)} UTC`;

export function mount(root, ctx) {
  const copy = async (t) => { const ok = await ctx.tg.copy(t); ctx.ui?.toast?.(ok ? 'Copied' : 'Copy did not work here: press and hold the text', { kind: ok ? 'ok' : 'no' }); ctx.tg.haptic(ok ? 'success' : 'warning'); return ok; };
  let latest = null, saved = loadDoctor(), con = readConsoleState(), drill = loadDrill();
  const body = h('div.lw-stack.hl');
  const head = header({ kicker: 'Health', title: 'Your setup,', accent: 'checked.', back: true });
  root.append(head, body);

  function pasteCard() {
    const ta = h('textarea.hl-paste__ta', { rows: '6', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'Leeway doctor · v…\n  ✓ node …\n  ! owner key …', 'aria-label': 'Doctor output' });
    const msg = h('p.hl-paste__msg', { role: 'status', 'aria-live': 'polite' });
    const check = button({ text: 'Check it', icon: 'check', block: true, onClick: () => run() });
    function run() {
      const doc = saveDoctor(ta.value);
      if (!doc.ok) {
        msg.textContent = doc.why === 'too_long' ? 'That is longer than any doctor output. Paste only what doctor printed.' : doc.why === 'empty' ? 'Paste the output first.' : 'That does not look like doctor output: it has no ✓, ! or ✗ rows.';
        ctx.tg.haptic('error');
        return;
      }
      saved = { doc, at: Date.now() };
      ctx.tg.haptic(doc.rows.some((r) => r.status === 'bad') ? 'warning' : 'success');
      render(true);
    }
    return card({ tone: 'glass', attrs: { class: 'hl-paste' } },
      h('p.lw-card__t', { text: saved ? 'Paste a newer run' : 'Run doctor, paste the output' }),
      h('p.lw-card__b', { text: WHY_PASTE }),
      cmdLine(DOCTOR_CMD, { copy }), ta, msg, check);
  }

  function consoleCard() {
    if (!con) {
      return card({ attrs: { class: 'hl-con' } }, h('div.hl-con__row', null, h('span.lw-mono', { text: 'Owner Console' }), badge('Not paired', 'mute')),
        h('p.lw-card__b', { text: 'Pair the Owner Console and this card also reads the stop switch, the ledger and the owner trust your Leeway reports, signed by it.' }),
        button({ text: 'Open the Owner Console', kind: 'secondary', icon: 'console', block: true, size: 'm', nav: '#/console' }));
    }
    return card({ attrs: { class: 'hl-con' } }, h('div.hl-con__row', null, h('span.lw-mono', { text: 'Owner Console' }), badge('Live', 'ok')),
      h('p.lw-card__b', { text: `${con.machine ? `${con.machine}: ` : ''}last state ${dayTime(con.at)}. Stop, ledger and owner trust below come from it when doctor did not say.` }));
  }

  function drillButtons() {
    if (drill) return h('div.hl-drill', null, h('span.lw-mono', { text: `Drill noted ${dayTime(drill.at)}` }), button({ text: 'Clear my note', kind: 'ghost', size: 'm', onClick: () => { clearDrill(); drill = null; render(); } }));
    return h('div.hl-drill', null, button({ text: 'I ran the drill', kind: 'secondary', icon: 'ok', size: 'm', block: true, onClick: () => { drill = markDrill(); ctx.tg.haptic('success'); render(); } }),
      h('p.hl-drill__n', { text: 'It stops every spend for one minute, then lifts itself. stop --status exits 3 while it holds.' }));
  }

  function render(fresh = false) {
    const sc = scorecard({ doc: saved?.doc ?? null, con, drill, latest, defaults: DEFAULT_LIMITS });
    body.replaceChildren();
    const ring = scoreRing(sc.score);
    const meta2 = [
      saved ? `doctor${sc.version ? ` v${sc.version}` : ''} · pasted ${dayTime(saved.at)}` : 'no doctor output yet',
      `${sc.checked} of ${sc.total} checked`,
      ...(sc.counts ? [`${sc.counts.problems} problem${sc.counts.problems === 1 ? '' : 's'} · ${sc.counts.warnings} warning${sc.counts.warnings === 1 ? '' : 's'}`] : []),
    ];
    const hero = card({ tone: 'gold', attrs: { class: 'hl-hero' } }, h('div.hl-hero__in', null, ring,
      h('div.hl-hero__txt', null, h('p.hl-hero__grade', { text: sc.grade }), ...meta2.map((m) => h('p.hl-hero__m.lw-mono', { text: m })))));
    const todo = urgent(sc.items);
    const next = todo[0];
    const nextCard = next ? card({ attrs: { class: 'hl-next' } }, h('div.hl-con__row', null, h('span.lw-mono', { text: 'Do this next' }), statusBadge(next.status)),
      h('p.hl-next__t', { text: next.title }), h('p.lw-card__b', { text: next.say }), ...(next.cmds ?? []).slice(0, 2).map((c) => cmdLine(c, { copy }))) : null;
    const items = sc.items.map((it, i) => itemCard(it, { copy, open: fresh && it === next, extra: it.id === 'stop' && !/^Stopped|resume/.test(it.say) ? drillButtons() : it.id === 'isolation' ? h('button.hl-link', { type: 'button', 'data-href': `${DOCS}ISOLATION.md`, text: 'Read docs/ISOLATION.md' }) : null }));
    const flagged = sc.flagged.length ? [section('Also flagged', `${sc.flagged.length} row${sc.flagged.length === 1 ? '' : 's'}`),
      h('div.hl-flag', null, ...sc.flagged.slice(0, 30).map((r) => h(`div.hl-flag__r.is-${r.status}`, null,
        h('div.hl-con__row', null, h('b', { text: r.label }), statusBadge(r.status)), h('p.hl-flag__d', { text: r.detail }), r.fix ? h('p.hl-flag__f', { text: `Fix: ${r.fix}` }) : null, ...r.cmds.slice(0, 2).map((c) => cmdLine(c, { copy })))))] : [];
    body.append(hero, ...(nextCard ? [nextCard] : []), consoleCard(), section('The checklist', saved || con ? 'tap for the fix' : 'not checked yet'), h('div.hl-items', null, ...items), ...flagged, section('Check again'), pasteCard(),
      // Element.append(null) would print the text "null": the optional button is spread in only when there is one
      ...(saved ? [button({ text: 'Forget this output', kind: 'ghost', size: 'm', block: true, onClick: () => { forgetDoctor(); saved = null; render(); } })] : []),
      h('p.lw-foot', null, h('span.lw-serif', { text: 'Doctor reads. Leeway enforces.' }), h('span.lw-mono', { text: 'Nothing here leaves your phone' })));
    if (fresh) anim(hero, [{ opacity: 0, transform: 'scale(.97)' }, { opacity: 1, transform: 'none' }], { duration: 420 });
    ctx.ui?.badge?.(todo.some((x) => x.status === 'bad') ? '!' : '');
    root.dataset.score = sc.score == null ? '' : String(sc.score);
  }

  render();
  [head, ...body.children].slice(0, 5).forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: 30 + i * 50 }));
  let alive = true;
  getRelease().then((r) => { if (!alive || !r?.version) return; latest = r.version; render(); }).catch(() => {});
  const onCon = (e) => { con = e.detail ?? readConsoleState(); render(); };
  document.addEventListener(EVENT, onCon, { signal: ctx.signal });
  return { unmount() { alive = false; document.removeEventListener(EVENT, onCon); root.replaceChildren(); } };
}
