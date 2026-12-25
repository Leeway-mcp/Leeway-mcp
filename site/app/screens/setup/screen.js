// Setup: protect your agent in 2 minutes. Five steps on the phone, one command on the computer:
//   1 Client   which MCP client runs your agent (the four `setup` writes to), and where its config lives;
//   2 Profile  what the agent may do, and where it may sign;
//   3 Limits   what passes without you, what waits for you, what is refused even with your approval;
//   4 Install  the owner key, the exact command, what to answer to each question, or the config by hand;
//   5 Verify   paste `doctor` and see it scored, and checked against what you chose here.
// Everything it shows is computed by model.js, which test/model.test.mjs proves against the real `setup` code. Nothing
// typed here leaves the phone; the bot token and the passphrase are never asked for here at all.
import { h, ico, header, section, card, button, badge, segmented } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import { getRelease } from '../../core/data.js';
import * as M from './model.js';
import { encodeQr } from './qr.js';
import { planMatch } from './verify.js';
import { STEPS, STEP_FIELDS, restore, limitsSay, presetOf, usd } from './flow.js';
import { scorecard, urgent, DOCS, cmpVersion } from '../health/score.js';
import { saveDoctor, loadDoctor, loadDrill } from '../health/state.js';
import { readConsoleState, EVENT } from '../health/bridge.js';
import { scoreRing, itemCard, cmdLine, statusBadge, svg as svgEl } from '../health/view.js';

import { meta } from './index.js';
import { NEEDS_CONSOLE } from '../../core/versions.js';

export { meta };

const CLIENT_SUB = {
  'claude-desktop': 'The desktop app',
  'claude-code': 'In your terminal',
  cursor: 'The editor',
  vscode: 'Copilot agent mode',
};
const CLIENT_NOTE = {
  'claude-desktop': 'setup writes your user config. If the file does not exist yet, it asks to create it.',
  'claude-code': 'setup updates the project .mcp.json only when the folder already has one. Otherwise add Leeway with the claude mcp add line in step 4: setup does not write ~/.claude.json.',
  cursor: 'setup writes your user config, and the project .cursor/mcp.json when the folder already has one.',
  vscode: 'setup writes your user mcp.json, and the project .vscode/mcp.json when the folder already has one.',
};

const guessPlatform = () => {
  const ua = String(globalThis.navigator?.userAgent ?? '');
  return /Windows/.test(ua) ? 'win32' : /Linux/.test(ua) && !/Android/.test(ua) ? 'linux' : 'darwin';
};

/** A QR code as one SVG path (dark modules on white, 4-module quiet zone). */
export function qrSvg(text, { label = 'QR code' } = {}) {
  const q = encodeQr(text, { ecl: 'M' });
  const n = q.size + 8;
  let d = '';
  for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (q.modules[y][x]) d += `M${x + 4} ${y + 4}h1v1h-1z`;
  const s = svgEl('svg', { viewBox: `0 0 ${n} ${n}`, class: 'su-qr__svg', role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges' });
  const bg = svgEl('rect', { width: n, height: n, fill: '#fff' });
  const p = svgEl('path', { d, fill: '#07070b' });
  s.append(bg, p);
  return s;
}

export function mount(root, ctx) {
  const store = ctx.store;
  const sget = (k, f) => { try { return store?.get?.(k, f) ?? f; } catch { return f; } };
  const sset = (k, v) => { try { store?.set?.(k, v); } catch { /* memory only */ } };
  // review 18ba F10: inside Telegram, Telegram approvals are on by default, the chat id offered from the Telegram account
  // (in a private chat with your bot the chat id is your user id); outside Telegram both stay as before
  const tgId = ctx.tg?.inTelegram && Number.isSafeInteger(ctx.tg?.user?.id) ? String(ctx.tg.user.id) : '';
  const c = restore(sget('c', null), { ...M.defaults(), platform: guessPlatform(), ...(ctx.tg?.inTelegram ? { telegram: true, chatId: tgId } : {}) });
  const fromSub = (s) => STEPS.findIndex((x) => x.id === s);
  let step = fromSub(ctx.route?.sub?.[0]);
  if (step < 0) step = Math.max(0, Math.min(STEPS.length - 1, Number(sget('step', 0)) || 0));
  let reached = Math.max(step, Number(sget('reached', 0)) || 0);
  let latest = null, alive = true, handOpen = false;
  // the 1.10 agent templates show only once the latest release (the homepage's) is 1.10.0 or later
  const has110 = () => { const v = cmpVersion(latest, '1.10.0'); return v === 0 || v === 1; };
  const save = () => { sset('c', c); sset('step', step); sset('reached', reached); };

  const copy = async (t) => {
    const ok = await ctx.tg.copy(t);
    ctx.ui?.toast?.(ok ? 'Copied' : 'Copy did not work here: press and hold the text', { kind: ok ? 'ok' : 'no' });
    ctx.tg.haptic(ok ? 'success' : 'warning');
    return ok;
  };
  // Telegram's share sheet (Saved Messages opens on your computer too); outside Telegram the system sheet, else a copy
  const share = async (text) => {
    let how = 'failed';
    try { how = await ctx.tg.share?.({ text }); } catch { how = 'failed'; }
    if (how === 'copied') ctx.ui?.toast?.('Copied: paste it on your computer', { kind: 'ok' });
    else if (how === 'failed' || how == null) await copy(text);
  };
  // Sheets open in the shell's sheet layer, outside this screen's root, where setup.css does not reach: their few
  // styles are set through CSSOM (CSP allows that; it has no inline style attributes)
  const css = (el, st) => { Object.assign(el.style, st); return el; };
  const sheetCode = (text) => css(h('pre', { text }), { margin: '12px 0 0', padding: '12px', borderRadius: '12px', background: 'rgba(0, 0, 0, .42)', border: '1px solid rgba(255, 255, 255, .12)', color: '#fff2c4', font: '12px/1.5 "JetBrains Mono", ui-monospace, monospace', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '30vh', overflow: 'auto', userSelect: 'all' });
  function qrSheet(title, text) {
    let svg = null;
    try { svg = qrSvg(text, { label: `QR code: ${title}` }); } catch { svg = null; }
    if (svg) css(svg, { display: 'block', width: '100%', height: 'auto' });
    ctx.ui?.sheet?.({
      title,
      body: h('div', { 'data-qr': '' },
        svg ? css(h('div', null, svg), { width: 'min(72vw, 280px)', margin: '4px auto 0', padding: '10px', borderRadius: '16px', background: '#fff' }) : h('p.lw-card__b', { text: 'Too long for one QR code: copy it instead.' }),
        h('p.lw-card__b', { text: 'Point another device\'s camera at it to get the same text there. Check it before you run it: it must match the text below.' }),
        sheetCode(text)),
      actions: [button({ text: 'Copy', icon: 'copy', block: true, onClick: () => copy(text) })],
    });
  }
  function policySheet() {
    const cmd = `${M.NPX} policy templates`;
    ctx.ui?.sheet?.({
      title: 'Policy file',
      body: h('div', null,
        h('p.lw-card__b', { text: 'Named rules on top of the limits: by chain, action, host, contract, amount and hour. Each one allows, asks you or denies. Start from a template:' }),
        sheetCode(cmd)),
      actions: [button({ text: 'Copy', icon: 'copy', block: true, onClick: () => copy(cmd) }),
        h('button.lw-btn.is-ghost.is-m.is-block', { type: 'button', 'data-href': `${DOCS}POLICY.md` }, ico('ext'), h('span.lw-btn__t', { text: 'Read docs/POLICY.md' }))],
    });
  }
  /** A command or file with Copy, Send and QR. */
  function deliver(text, { title, kind = 'cmd', path = null } = {}) {
    const acts = h('div.su-acts', null,
      button({ text: 'Copy', icon: 'copy', size: 'm', kind: 'secondary', onClick: () => copy(text) }),
      button({ text: 'Send to my chats', icon: 'send', size: 'm', kind: 'ghost', onClick: () => share(text) }),
      button({ text: 'QR', icon: 'spark', size: 'm', kind: 'ghost', onClick: () => qrSheet(title, text) }));
    return h(`div.su-deliver.is-${kind}`, null,
      path ? h('p.su-path', { text: path }) : null,
      kind === 'file' ? h('pre.su-code', { text }) : cmdLine(text, { copy }),
      acts);
  }

  const head = header({ kicker: 'Setup', title: 'Protect your agent', accent: 'in 2 minutes.', back: true });
  const rail = h('ol.su-rail', { 'aria-label': 'Steps' });
  const body = h('div.su-body');
  root.append(head, rail, body);

  // ── fields: inputs keep focus while you type; only their messages and the live summary update ──
  let fields = new Map(), live = [];
  function refresh() {
    const p = M.problems(c);
    for (const [k, f] of fields) { f.err.textContent = p[k] ?? ''; f.wrap.classList.toggle('is-bad', Boolean(p[k])); f.input?.setAttribute('aria-invalid', p[k] ? 'true' : 'false'); }
    for (const fn of live) fn(p);
    save();
  }
  function field(key, label, { hint = '', mode = 'decimal', prefix = '', placeholder = '', area = false } = {}) {
    const input = h(area ? 'textarea.su-in.is-area' : 'input.su-in', {
      id: `su-${key}`, ...(area ? { rows: '2' } : { type: 'text', inputmode: mode }), autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder,
      'aria-describedby': `su-${key}-e`,
    });
    input.value = String(c[key] ?? '');
    input.addEventListener('input', () => { c[key] = input.value.trim(); refresh(); });
    const err = h('p.su-err', { id: `su-${key}-e`, role: 'status', 'aria-live': 'polite' });
    const wrap = h('label.su-field', { for: `su-${key}` }, h('span.su-field__l', { text: label }),
      h('span.su-field__box', null, prefix ? h('span.su-field__pre', { text: prefix }) : null, input),
      hint ? h('span.su-field__h', { text: hint }) : null, err);
    fields.set(key, { input, err, wrap });
    return wrap;
  }
  function toggle(key, label, sub, onChange) {
    const b = h('button.su-tog', { type: 'button', role: 'switch', 'aria-checked': c[key] ? 'true' : 'false' },
      h('span.su-tog__txt', null, h('span.su-tog__t', { text: label }), sub ? h('span.su-tog__s', { text: sub }) : null), h('i.su-tog__k', { 'aria-hidden': 'true' }));
    b.addEventListener('click', () => { c[key] = !c[key]; ctx.tg.haptic('light'); save(); onChange?.(); });
    return b;
  }
  function choice(on, onClick, ...kids) {
    const b = h(`button.su-choice${on ? '.is-on' : ''}`, { type: 'button', 'aria-pressed': on ? 'true' : 'false' }, ...kids);
    b.addEventListener('click', () => { ctx.tg.haptic('light'); onClick(); });
    return b;
  }
  const note = (text, tone = '') => h(`p.su-note${tone ? `.is-${tone}` : ''}`, null, ico(tone === 'warn' ? 'warn' : tone === 'ok' ? 'ok' : 'lock'), h('span', { text }));
  const redo = () => render({ keepScroll: true });

  // ── 1 Client ──
  function stepClient() {
    const cl = M.clientById(c.client);
    const tiles = h('div.su-tiles', null, ...M.CLIENTS.map((x) => choice(x.id === c.client, () => { c.client = x.id; redo(); },
      h('span.su-tile__ic', null, ico(x.icon)), h('span.su-tile__n', { text: x.name }), h('span.su-tile__s', { text: CLIENT_SUB[x.id] }))));
    const paths = M.configPaths(c);
    const where = card({ attrs: { class: 'su-where' } },
      h('p.su-k', { text: 'Where setup writes' }),
      cl.user ? h('div.su-seg', null, segmented(M.PLATFORMS, c.platform, (p) => { c.platform = p; redo(); })) : null,
      paths.user ? h('p.su-path', { text: paths.user }) : null,
      paths.project ? h('p.su-path', { text: paths.project }) : null,
      h('p.lw-card__b', { text: CLIENT_NOTE[cl.id] }),
      note('For each file it shows you the change, asks before writing, and keeps a backup next to it.'));
    return [tiles, where, h('p.su-foot', { text: 'Another client? Leeway runs in any MCP client: the config by hand in step 4 works there too.' })];
  }

  // ── 2 Profile ──
  function stepProfile() {
    const out = [h('div.su-list', null, ...M.PROFILES.map((p) => choice(p.id === c.profile, () => { c.profile = p.id; redo(); },
      h('span.su-row', null, h('span.su-choice__t', { text: p.title }), badge(p.tag, p.id === 'readonly' ? 'ok' : 'gold')),
      h('span.su-choice__s', { text: p.can }), h('span.su-choice__m', { text: `${p.tools} tools` }))))];
    if (!M.canSpend(c)) {
      out.push(note('Signing is off: no wallet, no spend. The best first run. Switch to Payments later with setup again.', 'ok'));
      return out;
    }
    const net = card({ attrs: { class: 'su-net' } }, h('p.su-k', { text: 'Where it may sign' }),
      h('div.su-seg', null, segmented([['testnet', 'Testnet only'], ['mainnet', 'Mainnet']], c.network, (v) => { c.network = v; redo(); })));
    if (c.network !== 'mainnet') net.append(h('p.lw-card__b', { text: `Signing on ${M.TESTNET} only: test funds, nothing real moves. The default.` }));
    else {
      net.append(h('p.lw-card__b', { text: 'Real funds can move. Keep the limits small until they are proven.' }),
        h('div.su-chips', { role: 'group', 'aria-label': 'Mainnet chains' }, ...M.MAINNETS.map((m) => {
          const on = c.chains.includes(m);
          const b = h(`button.su-chip${on ? '.is-on' : ''}`, { type: 'button', 'aria-pressed': on ? 'true' : 'false', text: m });
          b.addEventListener('click', () => { c.chains = on ? c.chains.filter((x) => x !== m) : M.MAINNETS.filter((x) => x === m || c.chains.includes(x)); ctx.tg.haptic('light'); redo(); });
          return b;
        })));
      const err = h('p.su-err', { role: 'status' });
      fields.set('chains', { input: null, err, wrap: net });
      net.append(err);
      net.append(h('p.su-k.is-sub', { text: 'Where Leeway runs' }),
        h('div.su-seg', null, segmented([['same', 'As my OS user'], ['iso', 'Docker or its own user']], c.isolated ? 'iso' : 'same', (v) => { c.isolated = v === 'iso'; redo(); })));
      net.append(c.isolated
        ? note('Setup sees the container or the separate user and asks "Enable signing?". It is a lock only while the agent cannot reach the Docker daemon, root or that user.', 'ok')
        : note('As your OS user, an agent with a shell can read the wallet key or rewrite Leeway\'s files. The owner key stops forged approvals, not that. For real money, isolate Leeway first. Setup makes you type "not isolated" to go on.', 'warn'),
      h('button.su-link', { type: 'button', 'data-href': `${DOCS}ISOLATION.md`, text: 'How to isolate: docs/ISOLATION.md' }));
    }
    out.push(net);
    return out;
  }

  // ── 3 Limits ──
  function stepLimits() {
    const cur = presetOf(c);
    const presets = h('div.su-presets', null, ...M.LIMIT_PRESETS.filter((p) => !p.since || has110()).map((p) => {
      const b = choice(p.id === cur, () => { c.daily = p.daily; c.perTx = p.perTx; c.hard = p.hard; c.preset = p.id; redo(); },
        h('span.su-row', null, h('span.su-choice__t', { text: p.title }), p.since ? badge(`${p.since} template`, 'mute') : badge('Default', 'gold')),
        h('span.su-choice__m', { text: `${usd(p.daily)}/day · ${usd(p.perTx)} per spend · ${usd(p.hard)} cap` }));
      b.dataset.preset = p.id;
      return b;
    }));
    live.push(() => { const id = presetOf(c); for (const b of presets.children) { const on = b.dataset.preset === id; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); } });
    const say = h('ul.su-say');
    live.push((p) => { say.replaceChildren(...(p.daily || p.perTx || p.hard ? [h('li', { text: 'Fix the numbers in red to see what they mean.' })] : limitsSay(c).map((t) => h('li', { text: t })))); });
    const out = [presets,
      ...(has110() ? [h('p.su-foot', { text: 'A template here fills in only its three limits, which setup asks for.' })] : []),
      card({ attrs: { class: 'su-lim' } },
        h('div.su-grid3', null,
          field('daily', 'Daily budget', { prefix: '$' }),
          field('perTx', 'Per spend', { prefix: '$' }),
          field('hard', 'Hard cap', { prefix: '$' })),
        say)];
    if (M.canSpend(c)) {
      const tg = card({ attrs: { class: 'su-opt' } }, toggle('telegram', 'Telegram approvals', 'Approve or deny a held spend from your phone.', redo));
      if (c.telegram) {
        tg.append(field('chatId', 'Your chat id', { mode: 'numeric', placeholder: '123456789', hint: tgId && String(c.chatId).trim() === tgId ? 'Filled in from your Telegram account: in a private chat with your bot, the chat id is your user id. Send /start to your bot once.' : 'Send /start to your bot, then open api.telegram.org/bot<token>/getUpdates in your browser: "chat":{"id":…}.' }),
          note('The bot token is typed only in your terminal, hidden, and setup never writes it to a file. Add LEEWAY_TELEGRAM_BOT_TOKEN to the client env yourself before the client first starts Leeway.'));
      }
      const se = card({ attrs: { class: 'su-opt' } }, toggle('session', 'Approve once', 'A budget session: paid API calls to the hosts you name pass without asking, up to its budget.', redo));
      if (c.session) {
        se.append(field('merchants', 'Merchant hosts', { mode: 'url', placeholder: 'api.example.com, data.example.org', area: true }),
          h('div.su-grid2', null, field('budget', 'Session budget', { prefix: '$' }), field('perPayment', 'Cap per payment', { prefix: '$' }),
            field('maxPayments', 'Payments', { mode: 'numeric' }), field('hours', 'Hours', { hint: 'At most 24' })),
          note('Setup asks your passphrase to sign it: only you can start a session.'));
      }
      out.push(section('Approvals'), tg, se);
    }
    const pol = button({ text: 'Rules beyond limits: Policy Builder', kind: 'ghost', icon: 'bolt', block: true, size: 'm', onClick: () => { if (!ctx.nav('#/policy')) policySheet(); } });
    out.push(pol);
    return out;
  }

  // ── 4 Install ──
  function stepInstall() {
    const cl = M.clientById(c.client);
    const env = M.clientEnv(c);
    const key = card({ tone: 'gold', attrs: { class: 'su-key' } },
      h('p.su-k', { text: 'First, the owner key' }),
      h('p.su-key__why', { text: M.OWNER_KEY_WHY }),
      h('p.lw-card__b', { text: c.hasKey ? 'You have one: setup shows its fingerprint. Compare it with owner-key show, then pin it.' : 'setup asks to create it. Answer y and choose a passphrase only you know. Or create it on its own first:' }),
      c.hasKey ? cmdLine(M.OWNER_KEY_SHOW_CMD, { copy }) : cmdLine(M.OWNER_KEY_CMD, { copy }),
      toggle('hasKey', 'I already have an owner key', null, redo));
    const cmd = card({ attrs: { class: 'su-run' } },
      h('p.su-k', { text: c.client === 'claude-code' ? 'Run in your project folder' : 'Run in your terminal' }),
      deliver(M.setupCommand(c), { title: 'The setup command' }),
      h('p.su-foot', { text: 'Not in your agent\'s chat: setup refuses to run without a real terminal, so an agent cannot answer it for you.' }));
    const ans = M.answers(c);
    const qa = card({ attrs: { class: 'su-qa' } },
      h('div.su-row', null, h('p.su-k', { text: 'What to answer' }), h('span.lw-mono.su-qa__n', { text: `${ans.length} questions` })),
      h('ol.su-qa__list', null, ...ans.map((a) => h(`li.su-qa__i${a.secret ? '.is-secret' : ''}`, null,
        h('span.su-qa__q', { text: a.q }),
        h('span.su-qa__a', null, a.secret ? ico('lock') : null, h('span', { text: a.secret ? `${a.a} (you type it, hidden)` : a.a === '' ? 'Enter' : a.a })),
        a.note ? h('span.su-qa__note', { text: a.note }) : null))),
      h('p.su-foot', { text: 'Then, for each config file, it shows the change: answer y to write it. Ran setup before? It asks "Overwrite it when done?": y uses these answers. Restart the client after.' }));
    const out = [key, cmd, qa];

    // by hand: the exact file setup writes for a new config, and Claude Code's add line
    const hand = h('div.su-hand');
    const paths = M.configPaths(c);
    if (c.client === 'claude-code') {
      hand.append(h('p.lw-card__b', { text: 'Claude Code, user scope: one line adds Leeway with these settings.' }),
        deliver(M.claudeAdd(env), { title: 'claude mcp add' }),
        h('p.lw-card__b', { text: 'Or a project .mcp.json:' }));
    }
    hand.append(deliver(M.configFile(cl, env), { title: `${cl.name} config`, kind: 'file', path: paths.user ?? paths.project }));
    const nw = M.notWritten(env);
    if (nw.length) hand.append(note(`${nw.join(', ')}: setup never writes it. Add it to the env block yourself; the snippet above leaves it out.`));
    if (!c.hasKey || !M.PUBKEY_RE.test(String(c.pubkey).trim())) {
      hand.append(h('p.lw-card__b', { text: 'Paste your owner public key (the "public key" line of owner-key show) to pin it in the file above:' }),
        field('pubkey', 'Owner public key', { mode: 'text', placeholder: 'MCowBQYDK2VwAyEA…', area: true }));
    } else hand.append(note('Pinned: LEEWAY_OWNER_PUBKEY is in the file above.', 'ok'), field('pubkey', 'Owner public key', { mode: 'text', area: true }));
    const pinned = M.PUBKEY_RE.test(String(c.pubkey ?? '').trim());
    live.push(() => { if (M.PUBKEY_RE.test(String(c.pubkey ?? '').trim()) !== pinned) redo(); });
    hand.append(note('By hand you still need the owner key first. Run owner-key init yourself, before the agent gets a shell.'));
    const det = h('details.su-det', { open: handOpen || null }, h('summary.su-det__s', null, h('span', { text: 'Or set it up by hand' }), ico('chevron')), hand);
    det.addEventListener('toggle', () => { handOpen = det.open; });
    out.push(det);
    const t = M.sessionTerms(c);
    if (t) out.push(card({ attrs: { class: 'su-run' } }, h('p.su-k', { text: 'Your approve-once session' }),
      h('p.lw-card__b', { text: 'setup offers to start it at the end. Any later time:' }), cmdLine(M.sessionCommand(t), { copy })));
    return out;
  }

  // ── 5 Verify ──
  function stepVerify() {
    const res = h('div.su-res', { 'aria-live': 'polite' });
    const con = readConsoleState();
    function show(doc, fresh) {
      res.replaceChildren();
      if (!doc) return;
      const sc = scorecard({ doc, con, drill: loadDrill(), latest, defaults: M.DEFAULT_LIMITS });
      const plan = planMatch(doc, c);
      const ring = scoreRing(sc.score, { size: 112 });
      const todo = urgent(sc.items);
      res.append(card({ tone: 'gold', attrs: { class: 'su-score' } },
        h('div.su-score__in', null, ring, h('div.su-score__t', null, h('p.su-score__g', { text: sc.grade }),
          h('p.lw-mono.su-score__m', { text: `${sc.checked} of ${sc.total} checked${sc.counts ? ` · ${sc.counts.problems} problem${sc.counts.problems === 1 ? '' : 's'}` : ''}` }))),
        h('ul.su-plan', null, ...plan.map((p) => h('li.su-plan__i', null, statusBadge(p.status), h('span', null, h('b', { text: `${p.title}. ` }), p.say))))),
      ...(todo.length ? [section('Fix these first', `${todo.length}`), h('div.su-items', null, ...todo.slice(0, 3).map((it, i) => itemCard(it, { copy, open: fresh && i === 0 })))]
        : [note('Nothing to fix in this output. Run the stop drill once, then you are done.', 'ok')]),
      button({ text: 'Open the full health card', kind: 'secondary', icon: 'shield', block: true, nav: '#/health' }));
      if (fresh) anim(res, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 380 });
    }
    const ta = h('textarea.su-in.is-paste', { rows: '6', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'Leeway doctor · v…\n  ✓ node …\n  ! owner key …', 'aria-label': 'Doctor output' });
    const msg = h('p.su-err', { role: 'status', 'aria-live': 'polite' });
    const check = button({ text: 'Check it', icon: 'check', block: true, onClick: () => {
      const doc = saveDoctor(ta.value);
      if (!doc.ok) { msg.textContent = doc.why === 'empty' ? 'Paste the output first.' : doc.why === 'too_long' ? 'That is longer than any doctor output.' : 'That does not look like doctor output: it has no ✓, ! or ✗ rows.'; ctx.tg.haptic('error'); return; }
      msg.textContent = ''; ta.value = '';
      const bad = doc.rows.some((r) => r.status === 'bad');
      if (ctx.sound) ctx.sound.play(bad ? 'held' : 'sparkle', { haptic: bad ? 'warning' : 'success' }); else ctx.tg.haptic(bad ? 'warning' : 'success');
      show(doc, true);
    } });
    const out = [];
    if (con) out.push(card({ attrs: { class: 'su-con' } }, h('div.su-row', null, h('p.su-k', { text: 'Owner Console' }), badge('Live', 'ok')),
      h('p.lw-card__b', { text: `${con.machine ? `${con.machine}: ` : ''}your Leeway reports in. Its stop switch, ledger and owner trust go into the score below.` })));
    out.push(card({ attrs: { class: 'su-doc' } },
      h('p.su-k', { text: 'Run doctor, paste what it prints' }),
      h('p.lw-card__b', { text: 'setup runs it at its end too: paste either. The text stays on this phone.' }),
      cmdLine(M.DOCTOR_CMD, { copy }), ta, msg, check), res);
    const saved = loadDoctor();
    if (saved) show(saved.doc, false);
    if (!con) out.push(note('Pair the Owner Console and this check also reads the live stop switch and ledger, signed by your Leeway.'), button({ text: 'Open the Owner Console', kind: 'ghost', icon: 'console', block: true, size: 'm', nav: '#/console' }));
    return out;
  }

  // ── 6 Phone (review 18ba F10) ──
  const PAIR_LINK = 'https://t.me/LeewayProBot/app?startapp=console__pair';
  function stepPhone() {
    const inTg = Boolean(ctx.tg?.inTelegram);
    const out = [
      h('p.lw-lede', { text: 'Make this phone the Owner Console of your Leeway: approve or deny a held spend with your PIN, and stop every spend with one hold, wherever you are.' }),
      card({ attrs: { class: 'su-run' } }, h('p.su-k', { text: 'On your machine' }),
        h('p.lw-card__b', { text: 'Run this in a terminal. It prints a link and a QR code for this phone.' }), cmdLine('leeway-mcp console pair', { copy }),
        h('details.su-more', null, h('summary', { text: 'Details: the console is off until you turn it on' }),
          h('p.lw-card__b', { text: 'Leeway keeps the Owner Console off unless the environment it runs in turns it on, for the pair command and for the server:' }),
          cmdLine('LEEWAY_CONSOLE=preview leeway-mcp console pair', { copy }))),
      note(`${NEEDS_CONSOLE} on your machine. Older releases have no console pair command.`),
      inTg
        ? button({ text: 'Pair this phone', icon: 'console', block: true, nav: '#/console/pair' })
        : button({ text: 'Open in Telegram to pair', kind: 'secondary', icon: 'console', block: true, onClick: () => { const ok = ctx.tg?.openTelegramLink?.(PAIR_LINK); if (!ok) { try { window.open(PAIR_LINK, '_blank', 'noopener,noreferrer'); } catch { /* blocked */ } } } }),
      inTg ? null : h('p.su-foot', { text: 'The Owner Console runs in the Leeway app inside Telegram: pairing needs your Telegram session.' }),
    ];
    return out.filter(Boolean);
  }

  const BUILD = [stepClient, stepProfile, stepLimits, stepInstall, stepVerify, stepPhone];

  function renderRail() {
    rail.replaceChildren(...STEPS.map((s, i) => {
      const b = h(`button.su-rail__b${i === step ? '.is-on' : ''}${i < step || i <= reached ? '.is-seen' : ''}`, { type: 'button', 'aria-current': i === step ? 'step' : null, 'aria-label': `Step ${i + 1}: ${s.label}` },
        h('span.su-rail__n.lw-mono', { text: i < step ? '' : String(i + 1) }, i < step ? ico('ok') : null), h('span.su-rail__l', { text: s.label }));
      b.addEventListener('click', () => { if (i <= reached || i < step) go(i); else next(i); });
      return h('li.su-rail__i', null, b);
    }));
  }
  // Telegram's buttons: the step changes after the click has been handled, so the handler the next step registers is
  // not called by the same click (a handler list can pick up a handler added while it runs), and a double tap is one step
  let lastMove = 0;
  const later = (fn) => () => { const t = Date.now(); if (t - lastMove < 250) return; lastMove = t; setTimeout(fn, 0); };
  function setButtons() {
    const nxt = STEPS[step + 1], at = step;
    // the last step (Phone): in Telegram the main button pairs the phone; outside it the health card stays one tap away
    ctx.tg.mainButton(nxt ? { text: `Next: ${nxt.label}`, onClick: later(() => next(at + 1)) } : ctx.tg?.inTelegram ? { text: 'Pair this phone', onClick: later(() => ctx.nav('#/console/pair')) } : { text: 'Open the health card', onClick: later(() => ctx.nav('#/health')) });
    ctx.tg.backButton(at > 0 ? later(() => go(at - 1)) : null);
  }
  function render({ keepScroll = false, dir = 0 } = {}) {
    fields = new Map(); live = [];
    const s = STEPS[step];
    const y = keepScroll ? root.scrollTop : 0;
    const top = h('div.su-step__head', null, h('p.su-k.lw-mono', { text: `Step ${step + 1} of ${STEPS.length}` }), h('h2.su-step__t', { text: s.title }));
    const nodes = BUILD[step]();
    const foot = h('div.su-nav', null,
      step > 0 ? button({ text: `Back: ${STEPS[step - 1].label}`, kind: 'ghost', icon: 'back', size: 'm', onClick: () => go(step - 1) }) : h('span'),
      STEPS[step + 1] ? button({ text: `Next: ${STEPS[step + 1].label}`, kind: 'primary', size: 'm', onClick: () => next(step + 1) }) : null);
    const panel = h(`div.su-step.is-${s.id}`, { 'data-step': s.id }, top, ...nodes, foot);
    body.replaceChildren(panel);
    root.dataset.step = s.id;
    root.classList.toggle('is-later', step > 0);
    renderRail(); refresh(); setButtons();
    if (keepScroll) root.scrollTop = y;
    else { try { root.scrollTo?.({ top: 0 }); } catch { root.scrollTop = 0; } }
    if (dir) anim(panel, [{ opacity: 0, transform: `translateX(${dir * 18}px)` }, { opacity: 1, transform: 'none' }], { duration: 360 });
  }
  function go(i) {
    if (i < 0 || i >= STEPS.length || i === step) return;
    const dir = i > step ? 1 : -1;
    step = i; reached = Math.max(reached, i); save();
    if (dir > 0) ctx.sound?.play?.('tap', { haptic: false });
    render({ dir });
  }
  /** Forward: refused while a field of a step on the way has a problem (it is shown and focused). */
  function next(i) {
    const p = M.problems(c);
    for (let k = step; k < i; k++) {
      const bad = STEP_FIELDS[k].find((f) => p[f]);
      if (bad == null) continue;
      if (k !== step) go(k);
      const f = fields.get(bad);
      ctx.ui?.toast?.(p[bad], { kind: 'no' });
      ctx.tg.haptic('error');
      f?.input?.focus?.({ preventScroll: false });
      f?.wrap?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      return;
    }
    go(i);
  }

  render();
  [head, rail, body].forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: 30 + i * 60 }));
  getRelease().then((r) => { if (alive && r?.version) { latest = r.version; if (STEPS[step].id === 'verify' || (STEPS[step].id === 'limits' && has110())) render({ keepScroll: true }); } }).catch(() => {});
  const onCon = () => { if (STEPS[step].id === 'verify') render({ keepScroll: true }); };
  document.addEventListener(EVENT, onCon, { signal: ctx.signal });
  return {
    onRoute(route) { const i = fromSub(route?.sub?.[0]); if (i >= 0) go(i); },
    unmount() { alive = false; document.removeEventListener(EVENT, onCon); root.replaceChildren(); },
  };
}
