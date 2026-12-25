// Check before you pay: paste an address, a payment link or a paid (x402) URL and get Leeway's own checks before paying.
// Every verdict comes from the API (/app-api/check, community/crew/lib/miniapp/check.mjs), which runs leeway-mcp's checks;
// this screen only shows them. Everything from the API or the user is set as textContent, never as HTML.
import { hintOf, prefillOf, verdictWords, shareText, summarize, short, HISTORY_MAX, SAVED_MAX } from './model.js';
import { drawShareCard } from './share.js';
import { createSavedStore, cloudStorageOf } from './saved.js';

export const meta = { id: 'check', title: 'Check', icon: 'shield', order: 3, needs: ['auth'] };

const SVG = {
  shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z"/><path d="m9 12 2.2 2.2L15.5 10"/>',
  paste: '<rect x="7" y="4" width="10" height="4" rx="1.5"/><path d="M9 6H6.5A1.5 1.5 0 0 0 5 7.5v12A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-12A1.5 1.5 0 0 0 17.5 6H15"/>',
  scan: '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M4 12h16"/>',
  share: '<path d="M12 3v12"/><path d="m7.5 7.5 4.5-4.5 4.5 4.5"/><path d="M5 13v5.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V13"/>',
  save: '<path d="M6 4h12v16l-6-4-6 4Z"/>',
  back: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  clear: '<path d="m6 6 12 12M18 6 6 18"/>',
  // reason levels (design pass: SVG marks instead of the glyphs in model.levelIcon)
  'lv-stop': '<path d="m8 8 8 8M16 8l-8 8"/>',
  'lv-careful': '<path d="M12 6.5v7"/><path d="M12 17.2v.1"/>',
  'lv-ok': '<path d="m6.5 12.5 3.5 3.5 7.5-8"/>',
  'lv-info': '<path d="M12 11v6"/><path d="M12 7.5v.1"/>',
};
// static markup only (SVG below): a <template> parses <svg> into the SVG namespace, no namespace URL needed
const svgOf = (box, inner, cls = '') => { const t = document.createElement('template'); t.innerHTML = `<svg viewBox="${box}" aria-hidden="true">${inner}</svg>`; const s = t.content.firstElementChild; if (cls) s.setAttribute('class', cls); return s; };
const icon = (name, cls = '') => svgOf('0 0 24 24', SVG[name], cls);
/** h('div.cls', {attr}, ...children): elements with text children only (strings become text nodes). */
function h(tag, attrs, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}

const EXAMPLES = [
  { label: 'OFAC-listed address', input: '0x7f367cc41522ce07553e823bf3be79a889debe1b' },
  { label: 'USDC on Base', input: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  { label: 'Payment link', input: 'ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=0x7f367cc41522ce07553e823bf3be79a889debe1b&uint256=1000000' },
];

// each reason's source in plain words; the file and function names (sanctions.js sanctionedEntry, eth_getCode) stay in the
// card's footer under "Details", for whoever wants to read the code
const SOURCE_PLAIN = [
  [/^sanctions\.js/, 'Sanctions list'],
  [/addressSecurity|GoPlus/, 'GoPlus Security'],
  [/tokenSecurity|scoreToken/, 'Token scan'],
  [/^onchain\.js TOKENS/, 'Tokens Leeway knows'],
  [/^eth_getCode$|^data\.js (rpc|CHAINS)/, 'Read from the chain'],
  [/^lookalike/, 'Look-alike check'],
  [/^execute\.js/, 'Leeway\u2019s payment rules'],
  [/^outbound\.js/, 'Leeway\u2019s URL rules'],
  [/^policy\.js/, 'Leeway\u2019s default limits'],
  [/^x402_quote$/, 'The site\u2019s 402 answer'],
];
export function sourceLabel(src) {
  const t = String(src ?? '');
  for (const [re, label] of SOURCE_PLAIN) if (re.test(t)) return label;
  return /\.js\b|^[a-z]+_[a-zA-Z]/.test(t) ? 'Leeway\u2019s own code' : t;
}

// a 0x address in 4-character groups (0x then ten groups): it wraps between groups only, so no line ends with one stray
// character; the groups are spans with no space between them, so a copy is still the address exactly
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
function addrGroups(a) {
  const parts = [a.slice(0, 2)];
  for (let i = 2; i < a.length; i += 4) parts.push(a.slice(i, i + 4));
  return parts.map((p) => h('span.ck-grp', {}, p));
}

export function mount(root, ctx) {
  const store = ctx.store;
  const tg = ctx.tg || {};
  // ctx.sound from the shell; a stand-in that only fires the haptics when there is none (dev pages, node tests)
  const HAPTIC = { paid: 'success', held: 'warning', refused: 'error', error: 'error' };
  const sound = ctx.sound || { play: (n) => { tg.haptic?.(HAPTIC[n]); return false; } };
  const read = (k, d) => { try { const v = store?.get?.(k); return v == null ? d : (typeof v === 'string' ? JSON.parse(v) : v); } catch { return d; } };
  const write = (k, v) => { try { store?.set?.(k, JSON.stringify(v)); } catch { /* storage full or off */ } };
  let history = read('history', []);
  // saved addresses: Telegram CloudStorage inside Telegram, this tab's sessionStorage in a browser (saved.js); never our server
  const cloud = ctx.tg?.cloudStorage && typeof ctx.tg.cloudStorage.getItems === 'function' ? ctx.tg.cloudStorage : cloudStorageOf(window);
  const savedStore = createSavedStore({ cloud, local: { get: () => read('saved', []), set: (v) => write('saved', v) }, max: SAVED_MAX });
  let saved = [];
  let busy = false, last = null, alive = true;
  const savedReady = savedStore.load().then((v) => { if (alive) { saved = v; drawHistory(); } }, () => {});

  root.classList.add('scr-check');
  root.textContent = '';
  const input = h('textarea.ck-in__field', { rows: 3, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: '0x…, ethereum:… or https://…', 'aria-label': 'Address, payment link or paid URL', maxlength: 2048 });
  const hint = h('span.ck-hint.mono', { 'aria-live': 'polite' });
  const clearBtn = h('button.ck-iconbtn', { type: 'button', 'aria-label': 'Clear', hidden: true, on: { click: () => { input.value = ''; onInput(); input.focus(); } } }, icon('clear'));
  const pasteBtn = h('button.ck-tool', { type: 'button', on: { click: paste } }, icon('paste'), h('span', {}, 'Paste'));
  const scanBtn = h('button.ck-tool', { type: 'button', on: { click: scan } }, icon('scan'), h('span', {}, 'Scan QR'));
  const go = h('button.btn.btn--gold.btn--block.ck-go', { type: 'button', on: { click: () => run(input.value) } }, icon('shield'), h('span', {}, 'Check'));
  const examples = h('div.ck-ex', {}, h('span.ck-ex__k.mono', {}, 'Try'), EXAMPLES.map((x) => h('button.ck-chip', { type: 'button', on: { click: () => { input.value = x.input; onInput(); run(x.input); } } }, x.label)));
  const form = h('section.ck-form', {},
    h('header.bar', {}, h('div.brand', {}, svgSail(), h('span.mono', {}, 'Leeway')), h('span.chip.mono', {}, h('i'), h('span', {}, 'Free'))),
    h('p.eyebrow.mono', {}, 'Free check · no wallet needed'),
    h('h1.h-screen', {}, 'Check before you ', h('span.serif.gold', {}, 'pay.')),
    h('p.lede', {}, 'Paste an address, a payment link or a paid URL. Leeway runs the checks it runs before its agents pay.'),
    h('div.ck-in', {}, h('div.ck-in__top', {}, hint, clearBtn), input, h('div.ck-in__tools', {}, pasteBtn, scanBtn)),
    go, examples);
  const out = h('section.ck-out', { 'aria-live': 'polite' });
  const hist = h('section.ck-hist');
  // two segments: Payment (this check) and Allowances (who can spend your tokens: screens/allowances, loaded on first
  // open; it is also its own screen at #/guard). "Approvals" is only the Console's queue of held payments. The segment
  // shown is kept for this session (an older session's 'approvals' value opens Allowances).
  const payPane = h('div.ck-pane', {}, form, out, hist);
  const guardPane = h('div.ck-pane.ck-pane--guard.scr-allowances', { hidden: true });
  let guard = null, guardP = null;
  const showSeg = (k, user = false) => {
    const approvals = k === 'allowances';
    payPane.hidden = approvals; guardPane.hidden = !approvals;
    write('seg', k);
    if (user) { try { sound.play('tab'); } catch { /* sound is optional */ } }
    if (approvals && !guardP) {
      loadCss('screens/allowances/allowances.css');
      guardP = import('../allowances/index.js').then((m) => { if (alive) guard = m.mount(guardPane, ctx); }, () => {
        guardPane.textContent = '';
        guardPane.append(h('p.ck-note', {}, 'Allowance Guard could not load. Check your connection and try again.'));
        guardP = null;
      });
    }
  };
  const firstSeg = ['allowances', 'approvals'].includes(read('seg', 'payment')) ? 'allowances' : 'payment';
  // the design system's segmented control (ds .lw-seg classes), built here: ds/ui.js pulls ui/fx.js, which needs a window
  const seg = h('div.lw-seg.ck-seg', { role: 'tablist', 'aria-label': 'What to check' });
  const segSet = (k) => { for (const b of seg.children) { const on = b.dataset.k === k; b.setAttribute('aria-selected', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; } };
  for (const [k, label] of [['payment', 'Payment'], ['allowances', 'Allowances']]) {
    seg.append(h('button.lw-seg__b', { type: 'button', role: 'tab', 'data-k': k, on: { click: () => { if (seg.querySelector('[aria-selected="true"]')?.dataset.k !== k) { segSet(k); showSeg(k, true); } } } }, label));
  }
  segSet(firstSeg);
  root.append(seg, payPane, guardPane);
  if (firstSeg === 'allowances') showSeg('allowances');

  // one long token (an address, a link) in the field: if the last line would hold only a few characters ("…b"), the
  // field narrows so the lines come out even. Break-all wraps per character, so even lines are a width in characters.
  let chW = 0;
  function balanceField() {
    input.style.maxWidth = '';
    const v = input.value.trim();
    if (!v || /\s/.test(v) || v.length < 16) return;
    if (!chW) { const m = h('span.ck-in__field', {}, 'x'.repeat(40)); Object.assign(m.style, { position: 'absolute', visibility: 'hidden', width: 'auto', whiteSpace: 'pre', minHeight: '0', display: 'inline' }); input.parentNode.append(m); chW = m.getBoundingClientRect().width / 40; m.remove(); }
    if (!chW) return;
    const n = Math.floor(input.clientWidth / chW); const L = v.length;
    if (n < 8 || L <= n) return;
    const lines = Math.ceil(L / n); const tail = L - (lines - 1) * n;
    if (tail >= 6) return;
    input.style.maxWidth = `${Math.ceil(Math.ceil(L / lines) * chW) + 2}px`;
  }
  addEventListener('resize', () => { chW = 0; balanceField(); });
  function onInput() {
    balanceField();
    const k = hintOf(input.value);
    hint.textContent = k.label;
    hint.dataset.kind = k.kind;
    clearBtn.hidden = !input.value;
    go.disabled = k.kind === 'empty';
  }
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(input.value); } });
  onInput();

  async function paste() {
    tg.haptic?.('light');
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { text = ''; }
    if (!text && window.Telegram?.WebApp?.readTextFromClipboard) text = await new Promise((ok) => { try { window.Telegram.WebApp.readTextFromClipboard((t) => ok(t || '')); } catch { ok(''); } });
    if (text) { input.value = text.trim().slice(0, 2048); onInput(); run(input.value); } else input.focus();
  }
  const W = () => window.Telegram?.WebApp;
  const canScan = () => typeof W()?.showScanQrPopup === 'function' && (!W().isVersionAtLeast || W().isVersionAtLeast('6.4'));
  scanBtn.hidden = !canScan();
  function scan() {
    if (!canScan()) return;
    tg.haptic?.('light');
    try {
      W().showScanQrPopup({ text: 'Scan an address, payment link or URL' }, (text) => {
        const t = String(text ?? '').trim();
        if (!hintOf(t).ok) return false; // keep scanning: not something we check
        try { W().closeScanQrPopup(); } catch { /* closed */ }
        input.value = t.slice(0, 2048); onInput(); run(input.value);
        return true;
      });
    } catch { /* not available */ }
  }

  async function run(raw) {
    const text = String(raw ?? '').trim();
    if (!text || busy) return;
    const k = hintOf(text);
    if (!k.ok) { showError({ message: 'Paste an address (0x…), a payment link (ethereum:…) or a paid URL (https://…).' }); return; }
    busy = true; go.disabled = true; root.dataset.state = 'loading';
    showLoading(k);
    tg.haptic?.('medium');
    try {
      await savedReady; // the saved list (bounded by CLOUD_TIMEOUT_MS inside Telegram)
      const r = await ctx.api('/app-api/check', { method: 'POST', body: { input: text, known: saved.map((s) => s.address).slice(0, SAVED_MAX) } });
      if (!alive) return;
      if (!r || r.ok === false) throw { code: r?.code ?? 'bad', message: r?.message ?? 'Something went wrong.' };
      last = { input: text, r };
      showResult(text, r);
      history = [{ input: text, verdict: r.verdict, title: short(summarize(r).subject), at: Date.now() }, ...history.filter((x) => x.input !== text)].slice(0, HISTORY_MAX);
      write('history', history); drawHistory();
      // the verdict's sound with its paired haptic (core/sound: paid = success, held = warning, refused = error)
      sound.play(r.verdict === 'ok' ? 'paid' : r.verdict === 'careful' ? 'held' : 'refused');
    } catch (e) {
      if (!alive) return;
      showError(e);
      sound.play('error');
    } finally { busy = false; go.disabled = false; root.dataset.state = 'idle'; }
  }

  function showLoading(k) {
    out.textContent = '';
    const steps = k.kind === 'url' ? ['Asking the URL what it wants', 'Reading the payment options', 'Screening who gets paid', 'Applying default limits'] : ['Sanctions and malicious lists', 'Reputation (GoPlus Security)', 'Look-alike addresses', 'Wallet or contract, on 8 chains'];
    out.append(h('div.ck-load', {}, h('div.ck-load__ring'), h('ul.ck-load__list', {}, steps.map((s, i) => { const li = h('li', {}, s); li.style.setProperty('--i', String(i)); return li; }))));
    out.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
  function showError(e) {
    out.textContent = '';
    const msg = e?.status === 429 || e?.code === 'rate_limited' || e?.error === 'rate_limited' ? 'Too many checks. Please wait a moment.' : e?.code === 'auth_off' || e?.code === 'no_session' || e?.code === 'bad_session' || e?.status === 401 || e?.status === 503 ? 'Sign-in is not available right now. Open the app from @LeewayProBot and try again.' : String(e?.message || 'Something went wrong. Please try again.');
    out.append(h('div.ck-err', { role: 'alert' }, h('b', {}, 'Could not check'), h('span', {}, msg)));
  }

  function showResult(text, r) {
    out.textContent = '';
    const s = summarize(r);
    const w = verdictWords(r.verdict);
    const card = h(`article.ck-card.ck-card--${r.verdict}`, {},
      h('div.ck-card__head', {},
        h('span.ck-stamp.mono', {}, w.stamp),
        h('span.ck-card__kind.mono', {}, s.kindLabel)),
      h('h2.ck-card__title', {}, w.headline),
      h(`p.ck-card__subject.mono${ADDR_RE.test(s.subject) ? '.is-addr' : ''}`, { title: s.full }, ADDR_RE.test(s.subject) ? addrGroups(s.subject) : s.subject),
      s.chips.length ? h('div.ck-card__chips', {}, s.chips.map((c) => h('span.ck-chip.ck-chip--static', {}, c))) : null,
      h('ul.ck-reasons', {}, r.reasons.map(reasonRow)),
      r.kind === 'x402' && r.x402?.options?.length ? optionsTable(r.x402) : null,
      h('div.ck-card__actions', {},
        h('button.btn.btn--ghost.ck-act', { type: 'button', on: { click: () => share(text, r) } }, icon('share'), h('span', {}, 'Share')),
        s.saveable ? h('button.btn.btn--ghost.ck-act', { type: 'button', dataset: { save: '' }, on: { click: (ev) => save(s.saveable, ev.currentTarget) } }, icon('save'), h('span', {}, isSaved(s.saveable) ? 'Saved' : 'Save')) : null),
      h('footer.ck-card__how', {}, howChecked(r)));
    out.append(card);
    requestAnimationFrame(() => card.classList.add('is-in'));
    card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }
  function reasonRow(x) {
    const li = h(`li.ck-r.ck-r--${x.level}`, {}, h('span.ck-r__ico', { 'aria-hidden': 'true' }, icon(SVG[`lv-${x.level}`] ? `lv-${x.level}` : 'lv-info')), h('div.ck-r__body', {}, h('b.ck-r__t', {}, x.title), h('span.ck-r__d', {}, x.detail),
      Array.isArray(x.pair) && x.pair.length === 2 ? h('div.ck-r__pair', {}, h('code', {}, x.pair[0]), h('span.mono', {}, 'vs'), h('code', {}, x.pair[1])) : null,
      x.engine?.length ? h('details.ck-r__engine', {}, h('summary.mono', {}, 'Leeway\'s words'), h('code', {}, x.engine.join('; '))) : null,
      x.source ? h('span.ck-r__src', {}, sourceLabel(x.source)) : null));
    return li;
  }
  function optionsTable(x) {
    return h('div.ck-opts', {}, h('p.ck-opts__k.mono', {}, `What the 402 asks${x.x402Version ? ` · x402 v${x.x402Version}` : ''}`),
      x.options.slice(0, 6).map((o, i) => h(`div.ck-opt${x.settles?.index === i ? '.is-paid' : ''}${o.payable ? '' : '.is-no'}`, {},
        h('div.ck-opt__row', {}, h('b', {}, o.amountUsd != null ? `$${fmtAmount(o.amountUsd)} ${o.assetSymbol ?? ''}`.trim() : o.amountAtomic ? `${o.amountAtomic} units` : 'no amount'), h('span.mono', {}, [o.scheme, o.chain ?? o.network].filter(Boolean).join(' · '))),
        h('div.ck-opt__row.ck-opt__to', {}, h('span', {}, 'to'), h('code', {}, o.payTo ?? '—')),
        o.problem ? h('p.ck-opt__why', {}, o.problem) : x.settles?.index === i ? h('p.ck-opt__why.ck-opt__why--ok', {}, 'The option Leeway would pay') : null)));
  }
  // the linked wallets' Transfer history (check.mjs counterpartyReasons), when it was read
  function cpText(c) {
    if (!c?.wallets) return null;
    const n = c.chains?.length ?? 0;
    if (!n) return 'your wallet history could not be read';
    return `transfers of ${c.wallets === 1 ? 'your wallet' : `your ${c.wallets} wallets`} on ${n === 1 ? c.chains[0] : `${n} chains`} (last ${c.days} days${c.complete ? '' : ', partly'})`;
  }
  function howChecked(r) {
    const raw = [...new Set((r.reasons || []).map((x) => x.source).filter((v) => v && sourceLabel(v) !== v))];
    const l = r.screening?.lists?.[0];
    const parts = [l ? `${l.list} list dated ${l.date} (${l.count} addresses)` : 'Sanctions list unavailable', r.screening?.malicious ? `malicious-address list dated ${r.screening.malicious.date}` : null, 'GoPlus Security', 'leeway-mcp look-alike rule (4 + 4 hex characters)', cpText(r.counterparties)];
    return [h('span.mono', {}, 'How Leeway checked'), h('span', {}, `${parts.filter(Boolean).join(' · ')}. Checked ${new Date(r.checkedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}.`),
      raw.length ? h('details.ck-card__src', {}, h('summary', {}, 'Details: where in Leeway\u2019s code'), h('code', {}, raw.join(' \u00b7 '))) : null];
  }
  const isSaved = (a) => saved.some((x) => x.address === a);
  function save(address, btn) {
    if (isSaved(address)) { saved = saved.filter((x) => x.address !== address); btn.lastChild.textContent = 'Save'; }
    else { saved = [{ address, at: Date.now() }, ...saved].slice(0, SAVED_MAX); btn.lastChild.textContent = 'Saved'; ctx.toast?.('Saved. Look-alikes of it will be flagged.'); }
    savedStore.save(saved); tg.haptic?.('select'); drawHistory();
  }
  async function share(text, r) {
    tg.haptic?.('light');
    const msg = shareText(r);
    const url = 'https://leeway.icu/app/';
    try {
      const png = await drawShareCard(r, { ...summarize(r), subject: short(summarize(r).subject) }, verdictWords(r.verdict));
      const file = png && typeof File === 'function' ? new File([png], 'leeway-check.png', { type: 'image/png' }) : null;
      if (file && navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], text: `${msg} ${url}` }); return; }
    } catch (e) { if (e?.name === 'AbortError') return; }
    if (tg.share) { await tg.share({ text: msg, url }); return; }
    if (W()?.openTelegramLink) { W().openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(msg)}`); return; }
    try { await navigator.clipboard.writeText(`${msg} ${url}`); ctx.toast?.('Copied'); } catch { /* nothing */ }
  }

  function drawHistory() {
    hist.textContent = '';
    if (saved.length) {
      hist.append(h('p.ck-hist__k.mono', {}, `Saved addresses · ${saved.length}`), h('p.ck-hist__note', {}, `Leeway flags any address that starts and ends like one of these. ${savedStore.kind() === 'cloud' ? 'Kept in your Telegram cloud storage for this bot, not on Leeway\'s servers.' : 'Kept in this browser tab only, not on Leeway\'s servers.'}`),
        h('div.ck-saved', {}, saved.slice(0, 8).map((s) => h('button.ck-chip', { type: 'button', on: { click: () => { input.value = s.address; onInput(); run(s.address); } } }, short(s.address)))));
    }
    if (!history.length) return;
    hist.append(h('p.ck-hist__k.mono', {}, 'Recent checks'), h('ul.ck-hist__list', {}, history.map((x) => h('li', {}, h('button.ck-hrow', { type: 'button', on: { click: () => { input.value = x.input; onInput(); run(x.input); } } },
      h(`span.ck-dot.ck-dot--${x.verdict}`), h('span.ck-hrow__t', {}, x.title), h('span.ck-hrow__v.mono', {}, verdictWords(x.verdict).stamp))))));
  }
  drawHistory();

  // a link may hand Check something to look at (#/check?url=…): it fills the field, the user taps Check
  const pre = prefillOf(ctx.route, typeof location !== 'undefined' ? location.hash : '');
  if (pre) { input.value = pre; onInput(); }
  return {
    unmount() { alive = false; try { guard?.unmount?.(); } catch { /* gone */ } root.textContent = ''; root.classList.remove('scr-check'); },
    run,
    enter() { if (!payPane.hidden) input.focus({ preventScroll: true }); },
  };
}

/** A screen's stylesheet, once (the shell loads it for a screen it mounts; Guard here is mounted by Check). */
function loadCss(href) {
  try {
    if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((l) => l.getAttribute('href') === href)) return;
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.append(l);
  } catch { /* no document */ }
}
const fmtAmount = (n) => (n >= 1 ? n.toFixed(2).replace(/\.00$/, '') : String(Number(n.toFixed(6))));
function svgSail() { return svgOf('0 0 40 40', '<use href="#sail"/>'); }
