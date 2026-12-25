// Allowance Guard in headless Chromium, inside the real app shell (index.html), at phone size 390x844, with a fake
// Telegram and a fake /app-api that answers with the engine's real reports for the recorded chains (test/fixtures):
//   - the Guard tab, the empty state and the read-only promise; a bad address is refused in place
//   - a scan reads every chain three at a time and renders as each answers (loading, then results): the wallet verdict,
//     value at risk, counts, rows riskiest first, filters, coverage per chain (full, partial, failed -> tap to retry)
//   - one approval: the reasons, the facts, the revoke read back from its bytes; "Revoke in my wallet" opens MetaMask's
//     dapp link to the in-wallet page with the exact calls in the fragment; copy; "Revoke all dangerous" groups by chain
//   - "Alert me about new approvals" posts a Wallet Watch for the wallet; a linked wallet is scanned by reference
//   - the in-wallet page with a fake EIP-1193 wallet: connect, the account check, chain switch, eth_sendTransaction with
//     exactly the decoded revoke; a tampered link and a wrong account send nothing
//   - info failing -> the error state with "Try again"; no uncaught error, no CSP violation, no request off the origin
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/allowances/test/browser.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, launchChrome, openPage, pageErrors, fakeTelegram, sleep } from '../../../shell/test/_browser.mjs';
import { parsePayload } from '../calldata.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../../..');
const chrome = process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '');
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.log('- Allowance Guard browser smoke skipped (set LEEWAY_CHROME)'); process.exit(0); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const eth = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/ethereum.json'), 'utf8'));
const base = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/base.json'), 'utf8'));
const CHAINS = [['ethereum', 'Ethereum', 1], ['base', 'Base', 8453], ['arbitrum', 'Arbitrum One', 42161], ['optimism', 'OP Mainnet', 10], ['polygon', 'Polygon', 137], ['bsc', 'BNB Chain', 56], ['avalanche', 'Avalanche', 43114], ['robinhood', 'Robinhood Chain', 4663], ['gnosis', 'Gnosis', 100], ['celo', 'Celo', 42220], ['mode', 'Mode', 34443]];
const LINKED = '0x5eed00000000000000000000000000000000b0b0';
const cleanOf = (key, name, id, owner) => ({ ok: true, v: 1, chain: key, chainId: id, name, owner, at: eth.at, days: 90, coverage: { state: 'full', reasons: [], window: { days: 90, fromBlock: 1, toBlock: 2, fromDate: '2026-09-26' }, logFilter: 'all', nft: 'scanned', alwaysRead: 6, logRequests: 9, pairsRead: 6 }, summary: { open: 0, revokeNow: 0, revoke: 0, review: 0, ok: 0, unlimited: 0, nft: 0, usdAtRisk: null, revokedSeen: 0, permit2Expired: 0 }, rows: [] });

let infoMode = 'ok', modeFailsLeft = 1, inflight = 0, maxInflight = 0;
const srv = await startServer(siteDir, {
  api: async ({ method, path: p, headers, body }) => {
    if (p === '/app-api/auth') return { status: 200, json: { token: 'fake-session-1', expiresIn: 3600 } };
    if (headers.authorization !== 'Bearer fake-session-1') return { status: 401, json: { error: 'no_session', message: 'sign in' } };
    if (p === '/app-api/allowances/info') {
      if (infoMode === 'fail') return { status: 503, json: { error: 'busy', code: 'busy', message: 'Allowance Guard is busy. Please try again in a minute.' } };
      return { status: 200, json: { ok: true, v: 1, neverSigns: true, chains: CHAINS.map(([key, name, id]) => ({ key, name, id, explorer: key === 'ethereum' ? 'https://etherscan.io' : null, watch: key === 'base' || key === 'robinhood' })), days: [30, 90, 365], defaultDays: 90, linked: [{ ref: 'l0', wallet: '0x5eEd…b0B0', kind: 'eoa' }], screening: { on: true, lists: [] } } };
    }
    if (p === '/app-api/allowances/scan' && method === 'POST') {
      const b = JSON.parse(body || '{}');
      const owner = b.wallet === 'l0' ? LINKED : b.address;
      inflight++; maxInflight = Math.max(maxInflight, inflight);
      await sleep(b.chain === 'ethereum' ? 700 : 160);
      inflight--;
      if (b.chain === 'mode' && modeFailsLeft-- > 0) return { status: 502, json: { ok: false, error: 'timeout', code: 'timeout', message: 'Mode took too long to answer. Try this chain again.' } };
      const c = CHAINS.find((x) => x[0] === b.chain);
      const r = b.chain === 'ethereum' && owner === eth.owner ? eth : b.chain === 'base' && owner === eth.owner ? { ...base, owner } : cleanOf(c[0], c[1], c[2], owner);
      return { status: 200, json: { ...r, owner, wallet: `${owner.slice(0, 6)}…${owner.slice(-4)}`, own: b.wallet === 'l0', cached: false } };
    }
    if (p === '/app-api/crew/watches' && method === 'POST') { const b = JSON.parse(body || '{}'); return { status: 200, json: { ok: true, added: [{ id: 1, chain: b.chain }], skipped: [] } }; }
    return { status: 404, json: { error: 'not_found', message: 'no route' } };
  },
});
const { origin } = srv;
// Escape closes the top sheet; with none open it is the shell's Back (Guard lives under Check), so only press it while one is up
const closeSheets = async (pg) => { for (let i = 0; i < 4 && await pg.ev('document.querySelectorAll(".lw-sheet").length - document.querySelectorAll(".lw-sheet.is-closing").length > 0 && !!document.querySelector(".lw-sheet")'); i++) { await pg.ev('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))'); await sleep(400); } };
const browser = await launchChrome(chrome);
const foreign = (pg) => pg.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
const tap = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`;
const tapText = (sel, re) => `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => ${re}.test(x.textContent)); if (!e) return false; e.click(); return true; })()`;
const text = (sel) => `(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`;
const scrollTo = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.scrollIntoView({ block: 'start' }); return true; })()`;
const apiLog = (p) => srv.log.filter((x) => x.path === p);

try {
  // ==================================================================================================================
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: fakeTelegram() });
  await p.go(`${origin}/app/#/allowances`);
  // the bar keeps five tabs; Guard lives under Check (its Approvals segment, and #/guard / #/allowances as a screen)
  check('Guard is not a tab: the bar is Home, Console, Check, Crew, More, with Check lit', await p.until('[...document.querySelectorAll(".lw-tab")].map((b) => b.dataset.tab).join() === "home,console,check,crew,more" && document.querySelector(".lw-tab[aria-selected=true]")?.dataset.tab === "check"'), await p.ev('[...document.querySelectorAll(".lw-tab")].map((b) => b.dataset.tab).join()'));
  check('the screen mounts behind the Telegram sign-in (needs auth)', await p.until('document.body.dataset.screen === "allowances" && !!document.querySelector(".scr-allowances__input")') && apiLog('/app-api/allowances/info').length === 1 && apiLog('/app-api/auth').length === 1);
  check('empty state: the promise (never signs, never a key) and what it checks', /never signs and never asks for a key/.test(await p.ev(text('.scr-allowances__trust'))) && (await p.ev('document.querySelectorAll(".scr-allowances__how").length')) === 3);
  check('linked wallets appear as chips (masked)', (await p.ev(text('.scr-allowances__chip'))) === '0x5eEd…b0B0');
  await p.shot('guard-01-empty');
  await p.ev('document.querySelector(".scr-allowances__input").value = "0x1234"');
  await p.ev(tapText('.scr-allowances__field .lw-btn', '/Scan/'));
  check('a bad address is refused in place (toast), nothing is asked', await p.until('/40 hex/.test(document.querySelector(".lw-toast")?.textContent || "")') && apiLog('/app-api/allowances/scan').length === 0);
  await p.ev(`(() => { const i = document.querySelector(".scr-allowances__input"); i.value = "  ${eth.owner.toUpperCase().replace('0X', '0x')}  "; })()`);
  await p.ev(tapText('.scr-allowances__field .lw-btn', '/Scan/'));
  check('scan: loading state while chains answer (progress, skeleton rows)', await p.until('!!document.querySelector(".scr-allowances__bar") && /Reading/.test(document.querySelector(".scr-allowances__verdict")?.textContent || "") || !!document.querySelector(".scr-allowances__row")', 3000));
  await p.shot('guard-02-loading', 60);
  check('scan: every chain asked, at most three at a time', await p.until(`document.querySelectorAll('.scr-allowances__covrow').length === ${CHAINS.length} && !document.querySelector('.scr-allowances__bar')`, 15000) && apiLog('/app-api/allowances/scan').length === CHAINS.length && maxInflight <= 3, `inflight ${maxInflight}`);
  const hero = await p.ev(text('.scr-allowances__hero'));
  check('hero: one verdict for the wallet ("2 dangerous approvals"), $7,750 at risk, 7 open, 6 unlimited', /2 dangerous approvals/.test(hero) && /\$7,750/.test(hero) && (await p.ev('[...document.querySelectorAll(".scr-allowances__big")].map((e) => e.textContent).join()')) === '7,6', hero.slice(0, 200));
  check('the Check tab\'s badge counts what to revoke (6)', (await p.ev(text('.lw-tab[data-tab="check"] .lw-tab__badge'))) === '6');
  const rows = await p.ev('[...document.querySelectorAll(".scr-allowances__row")].map((r) => r.className.split(" ").find((c) => c.startsWith("is-")) + "|" + r.querySelector("b").textContent)');
  check('rows: riskiest first (WETH via Permit2, USDT: revoke now), Permit2 itself last (review)', rows.length === 7 && rows[0] === 'is-revoke_now|WETH via Permit2' && rows[1] === 'is-revoke_now|USDT' && rows[6] === 'is-review|WETH', rows.join(' / '));
  await p.shot('guard-03-results');
  await p.ev(scrollTo('.scr-allowances__rows')); await p.shot('guard-04-rows');
  const cov = await p.ev('[...document.querySelectorAll(".scr-allowances__covrow")].map((r) => r.dataset.chain + ":" + r.querySelector(".lw-badge").textContent)');
  check('coverage: Ethereum full, Base partial, Mode failed (said, not hidden)', cov.includes('ethereum:Full') && cov.includes('base:Partial') && cov.includes('mode:Failed'), cov.join(' '));
  await p.ev(scrollTo('.scr-allowances__cov')); await p.shot('guard-05-coverage');
  await p.ev(tap('.scr-allowances__covrow[data-chain="base"]'));
  check('a partial chain explains itself in a sheet', await p.until('/named contracts/.test(document.querySelector(".lw-sheet")?.textContent || "")'));
  await p.shot('guard-06-partial');
  await p.ev('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
  await p.until('!document.querySelector(".lw-sheet")');
  await p.ev(tap('.scr-allowances__covrow[data-chain="mode"]'));
  check('a failed chain: tap to try again, then it is read', await p.until('document.querySelector(".scr-allowances__covrow[data-chain=mode] .lw-badge")?.textContent === "Full"', 4000));
  // filters
  await p.ev(tapText('.scr-allowances__results .lw-seg__b', '/^Review/'));
  check('filter Review: one row', await p.until('document.querySelectorAll(".scr-allowances__row").length === 1'));
  await p.ev(tapText('.scr-allowances__results .lw-seg__b', '/^All/'));
  await p.until('document.querySelectorAll(".scr-allowances__row").length === 7');
  // one approval
  await p.ev('window.scrollTo(0, 0)');
  await p.ev(tap('.scr-allowances__row'));
  check('detail: why (look-alike of the KyberSwap router), the facts, the decoded call read back in the browser', await p.until('/imitates KyberSwap router/.test(document.querySelector(".lw-sheet")?.textContent || "")') && /Permit2\.approve\(0xc02a…6cc2, 0x6131…37b5, 0, 0\)/.test(await p.ev(text('.scr-allowances__call'))) && /Read back in your browser/.test(await p.ev(text('.scr-allowances__checked'))));
  await p.shot('guard-07-detail');
  await p.ev(`(() => { const b = document.querySelector('.lw-sheet__body'); b && b.scrollTo(0, b.scrollHeight); const r = document.querySelector('.scr-allowances__revoke'); r && r.scrollIntoView({ block: 'center' }); })()`);
  await p.shot('guard-08-revoke');
  await p.ev(tapText('.lw-sheet .lw-btn', '/Spender on the explorer/'));
  check('detail: "Spender on the explorer" opens the explorer the API named for this chain', /^https:\/\/etherscan\.io\/address\/0x6131/.test(await p.ev('(window.Telegram.WebApp.calls.filter((c) => c[0] === "openLink").pop() || [])[1] || ""')));
  await p.ev(tapText('.lw-sheet .lw-btn', '/Revoke in my wallet/'));
  check('wallet chooser: MetaMask, Trust Wallet, Coinbase Wallet, copy link; says Leeway never sees keys', await p.until('/Open in MetaMask/.test(document.querySelectorAll(".lw-sheet")[1]?.textContent || "")') && /never sees your keys/.test(await p.ev('document.querySelectorAll(".lw-sheet")[1].textContent')));
  await p.shot('guard-09-wallet');
  await p.ev(tapText('.lw-sheet .lw-btn', '/Open in MetaMask/'));
  const opened = await p.ev('(window.Telegram.WebApp.calls.filter((c) => c[0] === "openLink").pop() || [])[1] || ""');
  const frag = decodeURIComponent(opened.split('#')[1] || '');
  const parsed = parsePayload(frag);
  const p2row = eth.rows[0];
  check('MetaMask: Telegram opens metamask.app.link/dapp/<this origin>/app/screens/allowances/wallet/ with the exact revoke in the fragment', opened.startsWith(`https://metamask.app.link/dapp/${origin.replace('http://', '')}/app/screens/allowances/wallet/index.html#v1.`) && parsed && parsed.owner === eth.owner && parsed.txs.length === 1 && parsed.txs[0].data === p2row.revoke.data && parsed.txs[0].to === p2row.revoke.to && parsed.txs[0].chainId === 1, opened.slice(0, 160));
  await closeSheets(p);
  await p.until('!document.querySelector(".lw-sheet")');
  // revoke all dangerous
  await p.ev(tapText('.scr-allowances__results > .lw-btn', '/Revoke all/'));
  check('revoke all: "Revoke all 6 dangerous", grouped by chain (Ethereum 5 transactions, Base 1)', await p.until('/Revoke 6 dangerous/.test(document.querySelector(".lw-sheet__t")?.textContent || "")') && /5 approvals · 5 transactions/.test(await p.ev(text('.lw-sheet'))) && /1 approval · 1 transaction/.test(await p.ev(text('.lw-sheet'))));
  await p.shot('guard-10-batch');
  await p.ev(tapText('.lw-sheet .lw-btn', '/Revoke on Ethereum/'));
  await p.until('document.querySelectorAll(".lw-sheet").length === 2');
  await p.ev(tapText('.lw-sheet .lw-btn', '/Open in Trust Wallet/'));
  const trust = await p.ev('(window.Telegram.WebApp.calls.filter((c) => c[0] === "openLink").pop() || [])[1] || ""');
  const tp = parsePayload(decodeURIComponent(trust.split('url=')[1] || '').split('#')[1] || '');
  check('batch: Trust Wallet link carries the five Ethereum revokes, each a plain revoke', trust.startsWith('https://link.trustwallet.com/open_url?coin_id=60&url=') && tp && tp.txs.length === 5 && tp.txs.every((t) => t.decoded && t.chainId === 1));
  await closeSheets(p);
  await p.until('!document.querySelector(".lw-sheet")');
  // alerts on new approvals
  await p.ev(scrollTo('.scr-allowances__watch'));
  await p.shot('guard-11-watch');
  await p.ev(tapText('.scr-allowances__watch .lw-btn', '/Watch on Base/'));
  check('"Alert me about new approvals": posts a Wallet Watch for this wallet on Base', await p.until('/Watching on Base/.test(document.querySelector(".lw-toast")?.textContent || "")') && (() => { const w = apiLog('/app-api/crew/watches').pop(); return w && JSON.parse(w.body).address === eth.owner && JSON.parse(w.body).chain === 'base'; })(), `toast: ${await p.ev('document.querySelector(".lw-toast")?.textContent || "none"')} · sheets ${await p.ev('document.querySelectorAll(".lw-sheet").length')} · watch buttons ${await p.ev('[...document.querySelectorAll(".scr-allowances__watch .lw-btn")].map((b) => b.textContent).join("/")')}`);
  // linked wallet
  await p.ev('window.scrollTo(0, 0)');
  const before = apiLog('/app-api/allowances/scan').length;
  await p.ev(tap('.scr-allowances__chip'));
  check('a linked wallet is scanned by reference (wallet: "l0"), never by an address the page holds', await p.until(`document.querySelectorAll('.scr-allowances__covrow').length === ${CHAINS.length} && !document.querySelector('.scr-allowances__bar')`, 15000) && apiLog('/app-api/allowances/scan').slice(before).every((x) => JSON.parse(x.body).wallet === 'l0' && !JSON.parse(x.body).address) && /No open approvals found/.test(await p.ev(text('.scr-allowances__verdict'))));
  await p.shot('guard-12-clean');
  // The one expected network error is the 502 this fake server gives Mode on purpose (the failed-chain case above).
  const phoneErrs = (await pageErrors(p)).filter((e) => !/status of 502 .*\/app-api\/allowances\/scan$/.test(e));
  check('phone: no uncaught error, no CSP violation (the one deliberate Mode 502 aside)', phoneErrs.length === 0 && modeFailsLeft <= 0, phoneErrs.join(' | '));
  check('phone: no request off this origin outside Telegram', foreign(p).length === 0, foreign(p).join(' '));
  await p.close();

  // ==================================================================================================================
  // the in-wallet page with a fake EIP-1193 wallet
  const payload = frag;
  const fakeWallet = (account) => `window.__eth = []; window.ethereum = { request: async ({ method, params }) => { window.__eth.push([method, params]);
    if (method === 'eth_requestAccounts') return [${JSON.stringify(account)}]; if (method === 'eth_chainId') return '0x2105';
    if (method === 'wallet_switchEthereumChain') return null; if (method === 'eth_sendTransaction') return '0x' + 'ab'.repeat(32); throw { code: 4200, message: 'unsupported' }; } };`;
  const w = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: fakeWallet(eth.owner) });
  await w.go(`${origin}/app/screens/allowances/wallet/index.html#${payload}`);
  check('wallet page: shows the owner, the decoded call and the promise; nothing sent before the user acts', await w.until('/Permit2\\.approve/.test(document.body.textContent)') && /never signs and never sees your keys/.test(await w.ev('document.body.textContent')) && (await w.ev('window.__eth.length')) === 0);
  await w.shot('wallet-01-ready');
  await w.ev(tapText('button', '/^Connect/'));
  await w.until('/Connected/.test(document.body.textContent)');
  await w.ev(tapText('button', '/^Send 1 of 1/'));
  check('wallet page: switches to Ethereum, then eth_sendTransaction with exactly the revoke (from the owner, value 0)', await w.until('/Sent/.test(document.querySelector(".scr-allowances-wallet__badge")?.textContent || "")') && (await w.ev('JSON.stringify(window.__eth.map((x) => x[0]))')) === JSON.stringify(['eth_requestAccounts', 'eth_chainId', 'wallet_switchEthereumChain', 'eth_sendTransaction']) && (await w.ev('JSON.stringify(window.__eth[3][1][0])')) === JSON.stringify({ from: eth.owner, to: p2row.revoke.to, data: p2row.revoke.data, value: '0x0' }));
  await w.shot('wallet-02-sent');
  check('wallet page: the transaction hash after sending (no link: no explorer host here), no signing method ever asked', /transaction 0xabab/.test(await w.ev(text('.scr-allowances-wallet__hash'))) && !(await w.ev('document.querySelector("a[href^=http]")')) && !(await w.ev('window.__eth.some((x) => /sign/i.test(x[0]))')));
  const grant = `1-${eth.rows[2].token.address}-0x095ea7b3${eth.rows[2].spender.address.slice(2).padStart(64, '0')}${'f'.repeat(64)}`;
  await w.go(`${origin}/app/screens/allowances/wallet/index.html#${payload}~${grant}`);
  await w.ev('location.reload()'); await w.until('document.readyState === "complete"');
  check('wallet page: a link with a grant in it is refused as a whole, no wallet call', await w.until('/does not hold a revoke/.test(document.body.textContent)') && !(await w.ev('!!document.querySelector("button")')) && (await w.ev('window.__eth.length')) === 0);
  await w.shot('wallet-03-refused');
  check('wallet page: no uncaught error, no CSP violation, no request off this origin', (await pageErrors(w)).length === 0 && foreign(w).length === 0, [...(await pageErrors(w)), ...foreign(w)].join(' | '));
  await w.close();
  const w2 = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: fakeWallet('0x9999999999999999999999999999999999999999') });
  await w2.go(`${origin}/app/screens/allowances/wallet/index.html#${payload}`);
  await w2.ev(tapText('button', '/^Connect/'));
  check('wallet page: another account is refused (names both), nothing sent', await w2.until('/belong to 0x5eed/.test(document.body.textContent)') && !(await w2.ev('window.__eth.some((x) => x[0] === "eth_sendTransaction")')));
  await w2.shot('wallet-04-wrong-account');
  await w2.close();
  const w3 = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots });
  await w3.go(`${origin}/app/screens/allowances/wallet/index.html#${payload}`);
  check('wallet page without a wallet: says to open it in a wallet browser', await w3.until('/No wallet here/.test(document.body.textContent)'));
  await w3.close();

  // ==================================================================================================================
  infoMode = 'fail';
  const e = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: fakeTelegram() });
  await e.go(`${origin}/app/#/allowances`);
  check('info failing: an error card with the server\'s message and "Try again"', await e.until('/not available right now/.test(document.body.textContent) && /Try again/.test(document.body.textContent)'));
  await e.shot('guard-13-error');
  infoMode = 'ok';
  await e.ev(tapText('.scr-allowances__results .lw-btn', '/Try again/'));
  check('"Try again" loads it', await e.until('!/not available/.test(document.querySelector(".scr-allowances__results").textContent) && !!document.querySelector(".scr-allowances__chip")'));
  await e.close();

  // deep link: #/allowances/<address> scans at once
  const d = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: fakeTelegram() });
  await d.go(`${origin}/app/#/allowances/${eth.owner}`);
  check('deep link #/allowances/<address> scans that wallet', await d.until('document.querySelectorAll(".scr-allowances__row").length === 7', 15000));
  await d.close();
  // #/guard (the alias) and Check's Allowances segment
  const g = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: fakeTelegram() });
  await g.go(`${origin}/app/#/guard`);
  check('#/guard opens Allowance Guard', await g.until('document.body.dataset.screen === "allowances" && !!document.querySelector(".scr-allowances__input")', 8000));
  await g.ev('location.hash = "#/check"');
  await g.until('document.body.dataset.screen === "check" && !!document.querySelector(".scr-check .ck-seg")', 8000);
  await g.ev('[...document.querySelectorAll(".scr-check .ck-seg .lw-seg__b")].find((b) => b.dataset.k === "allowances").click()');
  check('Check: the Allowances segment (labelled Allowances, never "Approvals") mounts the scanner in place (the payment check hidden)', await g.until('!!document.querySelector(".scr-check .ck-pane--guard:not([hidden]) .scr-allowances__input") && document.querySelector(".scr-check .ck-pane:not(.ck-pane--guard)").hidden && [...document.querySelectorAll(".scr-check .ck-seg .lw-seg__b")].map((b) => b.textContent).join() === "Payment,Allowances"', 8000));
  await g.shot('guard-15-check-allowances');
  await g.ev('[...document.querySelectorAll(".scr-check .ck-seg .lw-seg__b")].find((b) => b.dataset.k === "payment").click()');
  check('Check: back to Payment, the check is there again', await g.until('!document.querySelector(".scr-check .ck-pane:not(.ck-pane--guard)").hidden && !!document.querySelector(".scr-check .ck-in__field")', 4000));
  check('#/guard and the segment: no page error', (await pageErrors(g)).length === 0, (await pageErrors(g)).join(' | '));
  await g.close();
  // desktop
  const dk = await openPage(browser, { width: 1280, height: 860, mobile: false, scale: 1, reducedMotion: true, shots, extraScript: fakeTelegram() });
  await dk.go(`${origin}/app/#/allowances/${eth.owner}`);
  await dk.until('document.querySelectorAll(".scr-allowances__row").length === 7', 15000);
  await dk.shot('guard-14-desktop');
  check('desktop: renders without errors', (await pageErrors(dk)).length === 0);
  await dk.close();
} finally {
  await browser.close();
  srv.close();
}
console.log(`\nAllowance Guard browser smoke: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
