// Allowance Guard (#/allowances, #/allowances/<0x address>): every open token approval of a wallet on the chains
// Leeway reads, which ones are dangerous, and the exact revoke for each, sent from the user's own wallet. Data from
// /app-api/allowances (community/crew/lib/miniapp/allowances.mjs: leeway-mcp's allowance watchdog). Leeway signs
// nothing and never sees a key: a revoke opens in the user's wallet (wallet/index.html) or is copied as calldata.
import { h, ico, header, section, badge, card, button, skeleton, empty, segmented, amount } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import { buildModel, filterRows, rowLines, coverageLine, dangerBatch, parseAddress, fmtUsd, fmtAmount, fmtAge, spenderName, VERDICTS } from './model.js';
import { describe, short, encodePayload, walletLinks, eip681, explorerBase, MAX_BATCH } from './calldata.js';

// A shield with a keyhole, so the tab is not mistaken for Crew Pass (shield icon).
const ICON_PATHS = ['M12 3 5 6v5.5c0 4.3 3 7.9 7 9.5 4-1.6 7-5.2 7-9.5V6Z', 'M13.7 10.3a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 0 1 3.4 0Z', 'M12 12v3.4'];
// Not a tab (the bar keeps five): Check's "Approvals" segment mounts it, and #/guard (alias) opens it as a screen under Check
export const meta = { id: 'allowances', title: 'Allowances', icon: 'shield', iconPaths: ICON_PATHS, order: 12, parent: 'check', needs: ['auth'], kicker: 'Allowances' };

const CONCURRENCY = 3;
const WALLET_PAGE = 'screens/allowances/wallet/index.html';
const errText = (e) => (e && typeof e.message === 'string' && e.message ? e.message.slice(0, 200) : 'Something went wrong. Please try again.');

export function mount(root, ctx) {
  const signal = ctx.signal;
  const st = { info: null, infoError: null, target: null, chains: [], filter: 'all', days: 90, runId: 0 };
  const saved = ctx.store.get('last', null);

  /* ---------- static frame ---------- */
  const head = header({ kicker: 'Allowances', title: 'Who can spend', accent: 'your tokens?', brand: false, aside: badge('Read-only', 'gold') });
  const trust = h('div.scr-allowances__trust', null, ico('lock'),
    h('p', null, h('b', { text: 'Leeway never signs and never asks for a key. ' }), 'It reads the chain; every revoke is sent by your own wallet, after you check it there.'));
  const input = h('input.scr-allowances__input', { type: 'text', inputmode: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'Paste a wallet address 0x…', 'aria-label': 'Wallet address', maxlength: '120' });
  const scanBtn = button({ text: 'Scan', kind: 'primary', size: 'm', icon: 'shield', onClick: () => startFromInput() });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') startFromInput(); });
  const linkedHost = h('div.scr-allowances__linked');
  const daysSeg = segmented([['30', '30 days'], ['90', '90 days'], ['365', '1 year']], '90', (k) => { st.days = Number(k); if (st.target) start(st.target); });
  const form = card({ tone: 'gold' },
    h('p.lw-mono.scr-allowances__lbl', { text: 'Wallet to check' }),
    h('div.scr-allowances__field', null, input, scanBtn),
    linkedHost,
    h('div.scr-allowances__win', null, h('span.lw-mono', { text: 'Approval history' }), daysSeg));
  const results = h('div.scr-allowances__results', { 'aria-live': 'polite' });
  const intro = introBlock();
  const body = h('div.lw-stack', null, trust, form, results, intro);
  root.append(head, body);
  [head, trust, form, intro].forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: 30 + i * 60 }));

  /* ---------- info ---------- */
  ctx.api('allowances/info', { signal }).then((j) => {
    st.info = j;
    renderLinked();
    // the local preview's sample (shell/demo.js): labelled, and scanned at once so the screen is never empty there
    if (j?.sample === true) {
      body.insertBefore(card({ attrs: { class: 'scr-allowances__sample' } }, h('p', null, h('b', { text: 'Sample scan. ' }), 'Recorded answers from Leeway\u2019s allowance checker for a test wallet, not yours. In Telegram you paste your own address or pick a linked wallet.')), form);
      start({ wallet: 'sample', label: 'Sample wallet' });
      return;
    }
    const sub = parseAddress(ctx.sub);
    if (sub) { input.value = sub; start({ address: sub, label: short(sub) }); }
    else if (saved?.address && parseAddress(saved.address)) { input.value = saved.address; }
  }, (e) => {
    if (e?.code === 'aborted') return;
    st.infoError = e;
    results.replaceChildren(card({}, empty({ icon: 'warn', tone: 'no', title: 'Allowances are not available right now', body: errText(e), action: button({ text: 'Try again', kind: 'secondary', size: 'm', onClick: () => { results.replaceChildren(); ctx.api('allowances/info', { signal }).then((j) => { st.info = j; renderLinked(); }, (x) => results.replaceChildren(card({}, empty({ icon: 'warn', tone: 'no', title: 'Still not available', body: errText(x) })))); } }) })));
  });

  function renderLinked() {
    const ws = st.info?.linked || [];
    linkedHost.replaceChildren();
    if (!ws.length) return;
    linkedHost.append(h('p.lw-mono.scr-allowances__lbl', { text: 'Your linked wallets' }),
      h('div.scr-allowances__chips', null, ...ws.map((w) => h('button.scr-allowances__chip', { type: 'button', 'data-ref': w.ref, onclick: () => { input.value = ''; start({ wallet: w.ref, label: w.wallet }); } }, ico('crew'), h('span', { text: w.wallet })))));
  }

  function startFromInput() {
    const a = parseAddress(input.value);
    if (!a) { ctx.ui.toast('Paste a wallet address: 0x and 40 hex characters.', { kind: 'no' }); ctx.tg.haptic('error'); input.focus(); return; }
    start({ address: a, label: short(a) });
  }

  /* ---------- scanning: every chain, three at a time, rendered as each answers ---------- */
  function start(target) {
    if (!st.info) return;
    const run = ++st.runId;
    st.target = target; st.filter = 'all';
    if (target.address) ctx.store.set('last', { address: target.address });
    st.chains = st.info.chains.map((c) => ({ key: c.key, name: c.name, id: c.id, watch: c.watch, state: 'queued' }));
    intro.hidden = true;
    scanBtn.busy(true);
    ctx.tg.haptic('light');
    render();
    let next = 0;
    const worker = async () => {
      while (next < st.chains.length && run === st.runId && !signal.aborted) {
        const c = st.chains[next++];
        await scanOne(c, run);
      }
    };
    Promise.all(Array.from({ length: CONCURRENCY }, worker)).then(() => {
      if (run !== st.runId || signal.aborted) return;
      scanBtn.busy(false);
      const m = buildModel(st.chains);
      ctx.ui.badge(m.summary.revokeNow + m.summary.revoke ? String(m.summary.revokeNow + m.summary.revoke) : '');
      ctx.tg.haptic(m.summary.revokeNow ? 'warning' : 'success');
    });
  }
  async function scanOne(c, run, attempt = 0) {
    c.state = 'loading'; render();
    const bodyOf = { ...(st.target.address ? { address: st.target.address } : { wallet: st.target.wallet }), chain: c.key, days: st.days };
    try {
      const r = await ctx.api('allowances/scan', { method: 'POST', body: bodyOf, signal });
      if (run !== st.runId) return;
      c.state = 'done'; c.report = r;
      if (!st.target.owner && r.owner) st.target.owner = r.owner;
    } catch (e) {
      if (run !== st.runId || e?.code === 'aborted') return;
      if ((e?.code === 'too_many_at_once' || e?.code === 'busy') && attempt < 4) { await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1))); return scanOne(c, run, attempt + 1); }
      c.state = 'error'; c.error = { code: e?.code, message: errText(e) };
    }
    render();
  }

  /* ---------- results ---------- */
  function render() {
    if (!st.target) return;
    const m = buildModel(st.chains);
    const s = m.summary;
    const nodes = [];
    // hero: one verdict for the wallet
    const hero = card({ tone: s.tone === 'ok' ? 'gold' : '', attrs: { class: `scr-allowances__hero is-${s.headline}` } },
      h('div.scr-allowances__herotop', null,
        h('span.lw-data.scr-allowances__case', { text: st.target.owner ? short(st.target.owner) : st.target.label || '' }),
        badge(`${s.chainsDone}/${s.chainsTotal} chains`, s.loading ? 'gold' : s.failed.length ? 'hold' : 'mute')),
      h('p.scr-allowances__verdict', { text: s.title }),
      s.lede ? h('p.scr-allowances__lede', { text: s.lede }) : null,
      h('div.scr-allowances__stats', null,
        stat(s.usdAtRisk != null ? usdStat(s.usdAtRisk, s.usdAtRisk > 0 && (s.revokeNow || s.revoke) ? 'no' : '') : h('span.scr-allowances__na', { text: '—' }), s.usdAtRisk != null ? 'Value at risk (listed tokens)' : 'No USD estimate yet'),
        stat(h('span.scr-allowances__big', { text: String(s.open) }), 'Open allowances'),
        stat(h('span.scr-allowances__big', { text: String(s.unlimited) }), 'Unlimited')),
      h('div.scr-allowances__pills', null,
        s.revokeNow ? badge(`${s.revokeNow} revoke now`, 'no') : null,
        s.revoke ? badge(`${s.revoke} revoke`, 'no') : null,
        s.review ? badge(`${s.review} review`, 'hold') : null,
        s.nft ? badge(`${s.nft} NFT`, 'mute') : null,
        s.partial.length ? badge(`${s.partial.length} partial`, 'hold') : null),
      s.loading ? h('i.scr-allowances__bar', null, progressFill(s)) : null);
    nodes.push(hero);
    if (m.danger.length && !s.loading) {
      nodes.push(button({ text: `Revoke all ${m.danger.length} dangerous`, kind: 'danger', icon: 'bolt', block: true, onClick: () => openBatch(m) }));
    }
    // the list
    if (m.rows.length) {
      const seg = segmented([['all', `All ${m.rows.length}`], ['danger', `Revoke ${s.revokeNow + s.revoke}`], ['review', `Review ${s.review}`]], st.filter, (k) => { st.filter = k; render(); });
      nodes.push(section('Open allowances', 'Riskiest first'), seg);
      const shown = filterRows(m.rows, st.filter);
      nodes.push(shown.length ? h('div.scr-allowances__rows', null, ...shown.map((r) => rowEl(r))) : card({}, empty({ icon: 'ok', tone: 'ok', title: 'Nothing in this filter' })));
    } else if (s.loading) {
      nodes.push(section('Open allowances', 'Reading'), h('div.scr-allowances__rows', null, ...[0, 1, 2].map(() => card({}, skeleton({ lines: 2, label: 'Reading allowances' })))));
    } else if (s.chainsDone) {
      nodes.push(card({}, empty({ icon: 'ok', tone: 'ok', title: 'No open allowances', body: s.partial.length ? 'Nothing was found on what could be read. Some chains were read in part: see coverage.' : 'No contract or wallet can spend from this address on the chains below.' })));
    }
    // coverage, per chain, honest about what was cut
    nodes.push(section('Coverage', `${st.days === 365 ? '1 year' : `${st.days} days`} of history`));
    nodes.push(h('div.lw-list.scr-allowances__cov', null, ...st.chains.map((c) => covEl(c))));
    // alerts
    const owner = st.target.owner || st.target.address;
    const watchable = st.chains.filter((c) => c.watch);
    if (owner && watchable.length && !s.loading) nodes.push(watchCard(owner, watchable));
    results.replaceChildren(...nodes.filter(Boolean)); // a null part would print as "null"
  }
  // whole dollars from $1,000 up
  const usdStat = (v, tone) => amount(v >= 1000 ? Math.round(v) : v, { decimals: v >= 1000 ? 0 : 2, size: 'l', tone });
  const stat = (v, label) => h('div.scr-allowances__stat', null, v, h('span.lw-mono', { text: label }));
  function progressFill(s) { const f = h('i.scr-allowances__fill'); f.style.transform = `scaleX(${(s.chainsDone / Math.max(1, s.chainsTotal)).toFixed(3)})`; return f; }

  function rowEl(r) {
    const L = rowLines(r);
    const el = h(`button.scr-allowances__row.is-${r.verdict}`, { type: 'button', 'data-id': r.id, 'data-chain': r.chain, onclick: () => openRow(r) },
      h('span.scr-allowances__tok', { text: (r.token.symbol || '?').slice(0, 3).toUpperCase() }),
      h('span.scr-allowances__rb', null,
        h('span.scr-allowances__rt', null, h('b', { text: L.title }), h('span.scr-allowances__kind', { text: L.kind })),
        h('span.scr-allowances__rs', { text: L.sub }),
        h('span.scr-allowances__rm', null, h('span', { text: L.amount }), L.risk ? h('span.scr-allowances__risk', { text: L.risk }) : null, h('span', { text: L.age }))),
      badge(L.verdict.label, L.verdict.tone));
    return el;
  }
  function covEl(c) {
    const L = coverageLine(c);
    const el = h('button.lw-row.scr-allowances__covrow', { type: 'button', 'data-chain': c.key, onclick: () => (c.state === 'error' ? retry(c) : L.reasons?.length ? openCoverage(c, L) : null) },
      h('span.lw-row__body', null, h('span.lw-row__t', { text: c.name }), h('span.lw-row__s', { text: c.state === 'error' ? `${L.text} · tap to try again` : L.text })),
      h('span.lw-row__v', null, badge(L.label, L.tone)));
    return el;
  }
  function retry(c) { const run = st.runId; scanOne(c, run); }

  function openCoverage(c, L) {
    ctx.ui.sheet({ title: `${c.name}: read in part`, body: h('div.scr-allowances__sheet', null,
      h('ul.scr-allowances__reasons', null, ...L.reasons.map((t) => h('li.is-low', null, ico('warn'), h('span', { text: t })))),
      h('p.scr-allowances__note', { text: `Always read live, whatever the history shows: the ${c.report?.coverage?.alwaysRead ?? 0} pairs of the tokens Leeway lists with Permit2, the pinned KyberSwap router and the x402 upto proxy.` })) });
  }

  /* ---------- one approval ---------- */
  function openRow(r) {
    ctx.tg.haptic('light');
    const v = VERDICTS[r.verdict] ?? VERDICTS.review;
    const facts = [
      ['Token', r.kind === 'nft' ? `${r.token.symbol} (NFT collection)` : `${r.token.symbol}${r.token.known ? '' : ' · not on Leeway\'s token list'}`, r.token.address],
      ['Spender', spenderName(r.spender), r.spender.address],
      ['Spender type', r.spender.type === 'eoa' ? 'A plain wallet (no contract code)' : r.spender.type === 'contract' ? 'A contract' : 'Unknown'],
      ['Reputation', { known: 'Known to Leeway', clean: 'GoPlus: no flags', flagged: `GoPlus: ${r.spender.reputation?.flags?.join(', ')}`, unavailable: 'GoPlus did not answer', not_checked: 'Not looked up this time' }[r.spender.reputation?.status] || 'Not looked up'],
      ['Allowed', fmtAmount(r.amount)],
      ...(r.atRisk?.amount != null ? [['Can take now', `${r.atRisk.amount} ${r.token.symbol}${r.atRisk.usd != null ? ` · ${fmtUsd(r.atRisk.usd)}` : ''}`]] : []),
      ['Last approved', r.lastApproval?.date ? `${r.lastApproval.date}${r.lastApproval.estimated ? ' (about)' : ''} · ${fmtAge(r.ageDays)}` : fmtAge(r.ageDays)],
      ...(r.expiration ? [['Expires', r.expiration.slice(0, 10)]] : []),
      ...(r.dormant ? [['Note', 'Moves nothing until the token is approved to Permit2 again']] : []),
      ['Chain', r.chainName],
    ];
    const explorer = explorerBase(st.info?.chains?.find((c) => c.id === r.chainId)?.explorer);
    const body = h('div.scr-allowances__sheet', null,
      h('div.scr-allowances__sheethead', null, badge(v.label, v.tone), h('span.lw-mono', { text: `${r.chainName} · ${rowLines(r).kind}` })),
      h('ul.scr-allowances__reasons', null, ...r.reasons.map((x) => h(`li.is-${x.severity}`, null, ico(x.severity === 'critical' || x.severity === 'high' ? 'warn' : 'dot'), h('span', { text: x.text })))),
      h('dl.scr-allowances__facts', null, ...facts.flatMap(([k, val, addr]) => [h('dt', { text: k }), h('dd', null, h('span', { text: val }), addr ? h('span.lw-data.scr-allowances__addr', { text: addr }) : null)])),
      revokeBlock(r),
      explorer ? button({ text: 'Spender on the explorer', kind: 'ghost', size: 'm', icon: 'ext', block: true, onClick: () => ctx.tg.openLink(`${explorer}/address/${r.spender.address}`) }) : null);
    ctx.ui.sheet({ title: r.kind === 'nft' ? r.token.symbol : `${r.token.symbol} approval`, body });
  }

  function revokeBlock(r) {
    if (!r.verify.ok) return card({}, empty({ icon: 'warn', tone: 'hold', title: 'No revoke shown', body: `The revoke could not be checked here (${r.verify.why}). Use your wallet's own approvals page.` }));
    const tx = r.verify.tx;
    const owner = st.target.owner || st.target.address;
    const e681 = eip681(tx);
    return h('div.scr-allowances__revoke', null,
      h('p.lw-mono.scr-allowances__lbl', { text: 'The revoke transaction' }),
      h('p.scr-allowances__call', { text: describe(r.verify.decoded) }),
      h('p.scr-allowances__checked', null, ico('ok'), h('span', { text: 'Read back in your browser: this call only removes the approval. It moves no tokens and grants nothing.' })),
      h('dl.scr-allowances__tx', null, h('dt', { text: 'To' }), h('dd.lw-data', { text: tx.to }), h('dt', { text: 'Data' }), h('dd.lw-data.scr-allowances__data', { text: tx.data }), h('dt', { text: 'Value' }), h('dd.lw-data', { text: '0' }), h('dt', { text: 'Chain id' }), h('dd.lw-data', { text: String(tx.chainId) })),
      h('div.scr-allowances__acts', null,
        owner ? button({ text: 'Revoke in my wallet', kind: 'primary', icon: 'send', block: true, onClick: () => openWallet(owner, [tx], `${r.token.symbol} on ${r.chainName}`) }) : null,
        button({ text: 'Copy transaction', kind: 'secondary', size: 'm', icon: 'copy', block: true, onClick: () => copy(JSON.stringify({ chainId: tx.chainId, to: tx.to, data: tx.data, value: '0x0' }), 'Transaction copied') }),
        e681 ? button({ text: 'Copy EIP-681 link', kind: 'ghost', size: 'm', icon: 'copy', block: true, onClick: () => copy(e681, 'EIP-681 link copied') }) : null));
  }

  async function copy(text, done) {
    const ok = await Promise.resolve(ctx.tg.copy(text)).catch(() => false);
    ctx.ui.toast(ok ? done : 'Could not copy here. Select the text instead.', { kind: ok ? 'ok' : 'no' });
  }

  /* ---------- handing a revoke to the user's wallet ---------- */
  function walletUrl(owner, txs) {
    const base = new URL(WALLET_PAGE, new URL('../../', import.meta.url));
    base.hash = encodePayload(owner, txs);
    return base.href;
  }
  function openWallet(owner, txs, what) {
    let url, links;
    try { url = walletUrl(owner, txs); links = walletLinks(url); } catch (e) { ctx.ui.toast(errText(e), { kind: 'no' }); return; }
    // the revoke handed to the wallet: the tap sound with its medium haptic (only the haptic without ctx.sound)
    const go = (u) => { if (ctx.sound) ctx.sound.play('tap', { haptic: 'medium' }); else ctx.tg.haptic('medium'); ctx.tg.openLink(u); };
    const body = h('div.scr-allowances__sheet', null,
      h('p.scr-allowances__lede', { text: `${txs.length === 1 ? 'One transaction' : `${txs.length} transactions`} · ${what}` }),
      h('ol.scr-allowances__steps', null,
        h('li', { text: 'Your wallet app opens a Leeway page in its own browser.' }),
        h('li', { text: 'The page shows each call, read back from its bytes, and refuses anything that is not a revoke.' }),
        h('li', { text: 'You confirm in the wallet. Leeway never sees your keys or your signature.' })),
      h('div.scr-allowances__acts', null,
        button({ text: 'Open in MetaMask', kind: 'primary', block: true, onClick: () => go(links.metamask) }),
        button({ text: 'Open in Trust Wallet', kind: 'secondary', block: true, onClick: () => go(links.trust) }),
        button({ text: 'Open in Coinbase Wallet', kind: 'secondary', block: true, onClick: () => go(links.coinbase) }),
        button({ text: 'Copy link for another wallet', kind: 'ghost', size: 'm', icon: 'copy', block: true, onClick: () => copy(url, 'Link copied: open it in your wallet\'s browser') })),
      h('p.scr-allowances__note', { text: `Connect the wallet ${short(owner)}: the page will not send from any other address.` }));
    ctx.ui.sheet({ title: 'Revoke in your wallet', body });
  }

  function openBatch(m) {
    const owner = st.target.owner || st.target.address;
    const groups = dangerBatch(m.danger);
    const body = h('div.scr-allowances__sheet', null,
      h('p.scr-allowances__lede', { text: 'Grouped by chain. Permit2 allowances of a chain go together in one lockdown call, so you confirm once for all of them.' }),
      ...groups.map((g) => {
        const parts = [];
        for (let i = 0; i < g.txs.length; i += MAX_BATCH) parts.push(g.txs.slice(i, i + MAX_BATCH));
        return card({},
          h('div.scr-allowances__sheethead', null, h('b', { text: g.chainName }), h('span.lw-mono', { text: `${g.rows.length} approval${g.rows.length === 1 ? '' : 's'} · ${g.txs.length} transaction${g.txs.length === 1 ? '' : 's'}` })),
          h('ul.scr-allowances__batch', null, ...g.txs.map((t) => h('li', null, h('span.lw-data.scr-allowances__case', { text: describe(t.decoded) }), h('span', { text: ` on ${short(t.to)}` })))),
          ...parts.map((p, i) => button({ text: parts.length > 1 ? `Revoke part ${i + 1} of ${parts.length} in my wallet` : `Revoke on ${g.chainName} in my wallet`, kind: 'danger', block: true, icon: 'send', onClick: () => openWallet(owner, p, `${g.rows.length} on ${g.chainName}`) })));
      }));
    ctx.ui.sheet({ title: `Revoke ${m.danger.length} dangerous`, body });
  }

  /* ---------- Wallet Watch: alerts on new approvals ---------- */
  function watchCard(owner, chains) {
    const out = card({ attrs: { class: 'scr-allowances__watch' } },
      h('div.scr-allowances__sheethead', null, ico('bolt'), h('b', { text: 'Alert me about new allowances' })),
      h('p.scr-allowances__note', { text: `Wallet Watch messages you in Telegram when this wallet approves a new spender (tokens, NFTs and Permit2) on ${chains.map((c) => c.name).join(' and ')}.` }),
      h('div.scr-allowances__acts.is-row', null, ...chains.map((c) => button({ text: `Watch on ${c.name}`, kind: 'secondary', size: 'm', onClick: async (e) => {
        const b = e.currentTarget; b.busy(true);
        try {
          const j = await ctx.api('crew/watches', { method: 'POST', body: { address: owner, chain: c.key }, signal });
          ctx.ui.toast(j?.added?.length ? `Watching on ${c.name}` : 'Already watched', { kind: 'ok' }); ctx.tg.haptic('success');
        } catch (x) { if (x?.code !== 'aborted') { ctx.ui.toast(errText(x), { kind: 'no', ms: 3600 }); ctx.tg.haptic('error'); } } finally { b.busy(false); }
      } }))),
      button({ text: 'Manage in Crew', kind: 'ghost', size: 'm', nav: '#/crew/watch' }));
    return out;
  }

  function introBlock() {
    const item = (ic, t, s) => h('div.scr-allowances__how', null, ico(ic), h('div', null, h('b', { text: t }), h('p', { text: s })));
    return h('div.scr-allowances__intro', null,
      section('What it checks'),
      card({},
        item('shield', 'Every open allowance', 'Token allowances, NFT approvals for all and Permit2, on every chain Leeway reads. Only what is still live on chain counts.'),
        item('warn', 'Which ones are dangerous', 'Unlimited amounts, plain-wallet spenders, look-alikes of known contracts, flagged and listed addresses, old approvals you forgot.'),
        item('send', 'The exact revoke', 'Built here, read back from its bytes, sent by your own wallet. One tap per chain for all the dangerous ones.')));
  }

  return { unmount() { st.runId++; root.replaceChildren(); }, onRoute(route) { const a = parseAddress(route?.sub?.[0]); if (a && st.info && a !== st.target?.address) { input.value = a; start({ address: a, label: short(a) }); } } };
}
