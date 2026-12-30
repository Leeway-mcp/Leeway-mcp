// Setup and Health in headless Chromium on a phone (390x844 @3x): every wizard step, the choices it collects, the
// command and the config it shows (compared with model.js, which model.test.mjs proves against the real setup), Copy,
// the QR sheet, Next refused on a bad field, the Verify step on real doctor output, the Health card, Telegram's main
// and back buttons, no request off the page's origin and no console error. Screenshots with --shots <dir>.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/setup/test/setup.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer, launchChrome, openPage, pageErrors, fakeTelegram, sleep } from '../../../shell/test/_browser.mjs';
import { CONSOLE_PAIR_NOTE } from '../../../core/versions.js';


const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '../../../..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });
const M = await import(pathToFileURL(path.join(here, '..', 'model.js')).href);
const fixture = (n) => fs.readFileSync(path.join(here, '..', '..', 'health', 'test', 'fixtures', `doctor-${n}.txt`), 'utf8');

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); };

// the clipboard and the share sheet, recorded; the intro already seen
const HOOKS = `
  try { localStorage.setItem('lw:intro-seen', '1'); } catch {}
  window.__clip = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__clip.push(String(t)); } }, configurable: true });
  Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
`;
const srv = await startServer(siteDir);
const { origin } = srv;
const browser = await launchChrome(chrome);
const foreign = (p) => p.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
const q = (s) => JSON.stringify(s);
const tap = (sel) => `(() => { const e = document.querySelector(${q(sel)}); if (!e) return false; e.click(); return true; })()`;
const tapText = (sel, text) => `(() => { const e = [...document.querySelectorAll(${q(sel)})].find((x) => x.textContent.trim().startsWith(${q(text)})); if (!e) return false; e.click(); return true; })()`;
const STEP = 'document.querySelector(".scr-setup")?.dataset.step';
const scrollTo = (y) => `(() => { const r = document.querySelector(".screen:not([hidden])"); r.scrollTop = ${y}; return r.scrollHeight; })()`;
// the step buttons take one press per 250 ms (a double tap is one step): presses here are spaced like a person's
const pressMain = async (p) => { await sleep(300); return p.ev(tap('.lw-mainbtn')); };
const pressTg = async (p, b) => { await sleep(300); return p.ev(`window.Telegram.WebApp.${b}.click()`); };
const setField = (key, v) => `(() => { const i = document.querySelector("#su-${key}"); if (!i) return false; i.value = ${q(v)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`;

try {
  // ====================================================================================================================
  // 1. phone, plain browser: the wizard end to end
  {
    const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, extraScript: HOOKS, shots });
    await p.go(`${origin}/app/#/more`);
    check('More lists Setup and Health in Tools, after Verify and Agent Passport', await p.until('[...document.querySelectorAll(".scr-more [data-nav]")].map((e) => e.dataset.nav).join().includes("#/verify,#/passport,#/setup,#/health")', 6000));
    await p.shot('00-more');
    await p.ev(tap('.scr-more [data-nav="#/setup"]'));
    check('setup: opens on step 1, Client', await p.until(`${STEP} === "client" && location.hash === "#/setup"`, 6000));
    check('setup: its CSS is loaded and scoped', await p.ev('[...document.styleSheets].some((s) => (s.href || "").endsWith("screens/setup/setup.css")) && getComputedStyle(document.querySelector(".su-rail")).display === "grid"'));
    check('setup: the rail shows 6 steps (the last pairs the phone), step 1 lit', (await p.ev('[...document.querySelectorAll(".su-rail__b")].map((b) => b.textContent).join("|")')) === '1Client|2Profile|3Limits|4Install|5Verify|6Phone' && (await p.ev('document.querySelector(".su-rail__b.is-on .su-rail__l").textContent')) === 'Client');
    check('setup: the four clients setup writes, nothing else', (await p.ev('[...document.querySelectorAll(".su-tile__n")].map((e) => e.textContent).join()')) === M.CLIENTS.map((c) => c.name).join());
    check('setup: the in-page main button says Next: Profile', await p.until('document.querySelector(".lw-mainbtn__t")?.textContent === "Next: Profile" && !document.querySelector(".lw-mainbtn-host").hidden'));
    await p.ev(tapText('.su-tile__n', 'Cursor'));
    await p.until('document.querySelector(".su-choice.is-on .su-tile__n")?.textContent === "Cursor"');
    await p.ev(tap('.su-seg .lw-seg__b[data-k="win32"]'));
    const paths = await p.ev('[...document.querySelectorAll(".su-path")].map((e) => e.textContent)');
    check('setup: Cursor on Windows shows setup.js\'s two paths, as typed (not upper-cased)', paths.join('|') === `${M.CLIENTS.find((c) => c.id === 'cursor').user.win32}|<project>/.cursor/mcp.json` && (await p.ev('getComputedStyle(document.querySelector(".su-path")).textTransform')) === 'none', paths.join('|'));
    await p.shot('01-client');

    // 2 profile
    await pressMain(p);
    check('setup: Next goes to Profile', await p.until(`${STEP} === "profile"`));
    check('setup: the three profiles with their tool counts', (await p.ev('[...document.querySelectorAll(".su-list .su-choice__m")].map((e) => e.textContent).join()')) === M.PROFILES.map((x) => `${x.tools} tools`).join());
    await p.shot('02-profile');
    await p.ev(tapText('.su-choice__t', 'Payments'));
    check('setup: Payments shows where it may sign, testnet by default', await p.until('Boolean(document.querySelector(".su-net")) && document.querySelector(".su-net .lw-seg__b[aria-selected=true]").dataset.k === "testnet"'));
    await p.ev(tap('.su-net .lw-seg__b[data-k="mainnet"]'));
    await p.until('document.querySelectorAll(".su-chip").length === 11');
    check('setup: mainnet lists the 11 mainnets, and says plainly what running as your OS user means', (await p.ev('[...document.querySelectorAll(".su-chip")].map((e) => e.textContent).join()')) === M.MAINNETS.join() && /not isolated/.test(await p.ev('document.querySelector(".su-note.is-warn").textContent')));
    await p.ev(tap('.su-chip.is-on')); // un-pick base: no chain left
    await p.until('!document.querySelector(".su-chip.is-on")');
    await pressMain(p);
    await sleep(300);
    check('setup: Next is refused with no mainnet chain picked, and says why', (await p.ev(STEP)) === 'profile' && /at least one chain/.test(await p.ev('document.querySelector(".su-net .su-err").textContent')));
    await p.ev(tapText('.su-chip', 'base')); await p.ev(tapText('.su-chip', 'arbitrum'));
    await p.until('document.querySelectorAll(".su-chip.is-on").length === 2');
    await p.ev(scrollTo(400)); await p.shot('03-profile-mainnet');
    await p.ev(tap('.su-net .lw-seg__b[data-k="testnet"]'));
    await p.until('!document.querySelector(".su-chip")');

    // 3 limits
    await pressMain(p);
    check('setup: Limits on 1.9.0 (the homepage\'s latest release): the defaults only, no 1.10 template', await p.until(`${STEP} === "limits"`) && (await sleep(400), (await p.ev('document.querySelectorAll(".su-presets .su-choice").length')) === 1) && (await p.ev('[...document.querySelectorAll(".su-presets .lw-badge")].filter((b) => /1\\.10/.test(b.textContent)).length')) === 0);
    check('setup: the defaults are 50 / 25 / 500, said in words', (await p.ev('[document.querySelector("#su-daily").value, document.querySelector("#su-perTx").value, document.querySelector("#su-hard").value].join()')) === '50,25,500' && /\$25 waits for your approval/.test(await p.ev('document.querySelector(".su-say").textContent')));
    await p.ev(setField('perTx', '80'));
    check('setup: a per-spend limit above the daily budget is shown in red', /At most the daily budget/.test(await p.ev('document.querySelector("#su-perTx-e").textContent')) && (await p.ev('document.querySelector("#su-perTx").closest(".su-field").classList.contains("is-bad")')));
    await pressMain(p); await sleep(300);
    check('setup: and Next is refused while it is', (await p.ev(STEP)) === 'limits');
    await p.ev(setField('daily', '3')); await p.ev(setField('perTx', '0.5')); await p.ev(setField('hard', '2'));
    check('setup: your own three numbers', await p.until('document.querySelector("#su-daily").value === "3" && document.querySelector("#su-perTx").value === "0.5" && document.querySelector("#su-hard").value === "2" && !document.querySelector(".su-field.is-bad")'));
    await p.ev(tapText('.su-tog__t', 'Telegram approvals'));
    await p.until('Boolean(document.querySelector("#su-chatId"))');
    await p.ev(setField('chatId', '123456789'));
    await p.ev(tapText('.su-tog__t', 'Approve once'));
    await p.until('Boolean(document.querySelector("#su-merchants"))');
    await p.ev(setField('merchants', 'api.example.com'));
    check('setup: the bot token is never asked for here', !(await p.ev('Boolean(document.querySelector(".scr-setup input[id*=oken], .scr-setup textarea[id*=oken]"))')) && /never writes it/.test(await p.ev('document.querySelector(".su-opt .su-note").textContent')));
    await p.shot('04-limits');
    await p.ev(scrollTo(900)); await p.shot('05-limits-approvals');
    await p.ev(setField('budget', '5'));
    await pressMain(p);
    check('setup: a session budget above the daily budget is refused', await p.until('/at most \\$2/.test(document.querySelector("#su-budget-e")?.textContent || "")') && (await p.ev(STEP)) === 'limits');
    await p.ev(setField('budget', '1'));
    await p.ev(setField('perPayment', '0.1'));
    await pressMain(p);

    // 4 install: everything shown is model.js's output for these choices
    check('setup: Install', await p.until(`${STEP} === "install"`), await p.ev('[...document.querySelectorAll(".su-err")].map((e) => e.id + ":" + e.textContent).filter((x) => !/:$/.test(x)).join(" | ") + " toast:" + (document.querySelector(".lw-toasts")?.textContent || "")'));
    if (failed) throw new Error('stopping: the wizard did not reach Install');
    const c = { ...M.defaults(), client: 'cursor', platform: 'win32', profile: 'payments', network: 'testnet', chains: ['base', 'arbitrum'], daily: '3', perTx: '0.5', hard: '2', telegram: true, chatId: '123456789', session: true, merchants: 'api.example.com', budget: '1', perPayment: '0.1' };
    const stored = await p.ev('JSON.parse(sessionStorage.getItem("lw:setup:c") || "null")');
    check('setup: the choices are kept in sessionStorage under lw:setup:', stored && stored.client === 'cursor' && stored.profile === 'payments' && stored.chatId === '123456789');
    check('setup: the owner key step, in one sentence', (await p.ev('document.querySelector(".su-key__why").textContent')) === M.OWNER_KEY_WHY && (await p.ev('document.querySelector(".su-key .hl-cmd__t").textContent')) === M.OWNER_KEY_CMD);
    check('setup: the command is setup', (await p.ev('document.querySelector(".su-run .hl-cmd__t").textContent')) === M.setupCommand(c));
    const qa = await p.ev('[...document.querySelectorAll(".su-qa__i")].map((li) => [li.querySelector(".su-qa__q").textContent, li.querySelector(".su-qa__a").textContent])');
    const want = M.answers(c).map((a) => [a.q, a.secret ? `${a.a} (you type it, hidden)` : a.a === '' ? 'Enter' : a.a]);
    check(`setup: the ${want.length} answers are model.js answers() (the real wizard's questions)`, JSON.stringify(qa) === JSON.stringify(want), JSON.stringify(qa.slice(0, 3)));
    await p.shot('06-install');
    await p.ev(tap('.su-run .hl-cmd__copy'));
    check('setup: Copy puts the exact command on the clipboard', await p.until(`window.__clip.at(-1) === ${q(M.setupCommand(c))}`));
    await p.ev(tapText('.su-run .lw-btn', 'QR'));
    check('setup: the QR sheet opens with an SVG code and the same text', await p.until('Boolean(document.querySelector(".lw-sheet [data-qr] svg path")) && document.querySelector(".lw-sheet [data-qr] pre").textContent === ' + q(M.setupCommand(c))));
    await p.shot('07-qr', 500);
    await p.ev('document.querySelector(".lw-sheet__scrim").click()');
    await p.until('!document.querySelector(".lw-sheet")', 3000);
    await p.ev(scrollTo(700)); await p.shot('08-install-answers');
    await p.ev(tap('.su-det__s'));
    const file = await p.ev('document.querySelector(".su-hand .su-code").textContent');
    check('setup: by hand, the file is what setup.js writes for this client (model.configFile, without the bot token)', file === M.configFile(M.clientById('cursor'), M.clientEnv(c)) && !file.includes('BOT_TOKEN') && file.includes('"LEEWAY_TELEGRAM_CHAT_ID": "123456789"'), file);
    check('setup: and says the bot token is not written', /LEEWAY_TELEGRAM_BOT_TOKEN: setup never writes it/.test(await p.ev('document.querySelector(".su-hand").textContent')));
    const key = `MCowBQYDK2VwAyEA${'Bq3'.repeat(14)}x=`;
    await p.ev(setField('pubkey', key));
    check('setup: a pasted owner public key is pinned in that file', await p.until(`(document.querySelector(".su-hand .su-code")?.textContent || "").includes(${q(`"LEEWAY_OWNER_PUBKEY": "${key}"`)}) && document.querySelector(".su-det").open`));
    await p.ev(setField('pubkey', 'not a key'));
    await pressMain(p); await sleep(300);
    check('setup: a malformed key refuses Next', (await p.ev(STEP)) === 'install' && /MCowBQ/.test(await p.ev('document.querySelector("#su-pubkey-e").textContent')));
    await p.ev(setField('pubkey', ''));
    await p.ev(scrollTo(1500)); await p.shot('09-install-by-hand');
    check('setup: the session command is model.sessionCommand', (await p.ev('[...document.querySelectorAll(".su-run .hl-cmd__t")].at(-1).textContent')) === M.sessionCommand(M.sessionTerms(c)));

    // 5 verify with real doctor output
    await pressMain(p);
    check('setup: Verify', await p.until(`${STEP} === "verify"`) && (await p.ev('document.querySelector(".su-doc .hl-cmd__t").textContent')) === M.DOCTOR_CMD);
    await p.shot('10-verify');
    await p.ev(`(() => { const t = document.querySelector(".su-in.is-paste"); t.value = "hello"; })()`);
    await p.ev(tapText('.su-doc .lw-btn', 'Check it'));
    check('setup: text that is not doctor output is refused', /does not look like doctor output/.test(await p.ev('document.querySelector(".su-doc .su-err").textContent')));
    await p.ev(`(() => { const t = document.querySelector(".su-in.is-paste"); t.value = ${q(fixture('payments-stopped'))}; })()`);
    await p.ev(tapText('.su-doc .lw-btn', 'Check it'));
    check('setup: doctor output is scored, with the fixes first', await p.until('Boolean(document.querySelector(".su-score .hl-ring")) && document.querySelectorAll(".su-items .hl-item").length === 3'));
    check('setup: the score ring draws (CSSOM dashoffset, no style attribute in the markup)', await p.until('Number(getComputedStyle(document.querySelector(".su-score .hl-ring__arc")).strokeDashoffset.replace("px", "")) < 300'));
    const plan = await p.ev('[...document.querySelectorAll(".su-plan__i")].map((e) => e.textContent)');
    check('setup: and checked against the plan (payments profile, limits)', plan.length === 2 && /Payments, as you chose/.test(plan[0]), plan.join(' | '));
    await p.ev(scrollTo(500)); await p.shot('11-verify-scored');
    check('setup: after Verify the main button goes on to the phone step (F10)', (await p.ev('document.querySelector(".lw-mainbtn__t").textContent')) === 'Next: Phone');
    await pressMain(p);
    check('setup: on the phone step, the Telegram-less main button opens the health card', await p.until(`${STEP} === "phone" && document.querySelector(".lw-mainbtn__t")?.textContent === "Open the health card"`, 4000));

    // Health, reading the same paste
    await pressMain(p);
    check('health: opens with the paste from Verify, scored', await p.until('document.body.dataset.screen === "health" && /^\\d+$/.test(document.querySelector(".scr-health").dataset.score ?? "") && Boolean(document.querySelector(".scr-health .hl-items"))', 8000));
    const items = await p.ev('[...document.querySelectorAll(".scr-health .hl-item")].map((e) => e.dataset.item + ":" + [...e.classList].find((c) => c.startsWith("is-") && c !== "is-open"))');
    check('health: the eight items', items.length === 8 && items.join().startsWith('owner-key:'), items.join());
    check('health: isolation is not called isolated (same OS user)', /Same OS user/.test(await p.ev('document.querySelector(".hl-item[data-item=isolation] .hl-item__say").textContent')));
    await p.shot('12-health');
    await p.ev(tap('.hl-item[data-item=isolation] .hl-item__head'));
    check('health: an item opens to what, why and the fix command', await p.until('document.querySelector(".hl-item[data-item=isolation]").classList.contains("is-open") && document.querySelector(".hl-item[data-item=isolation] .hl-cmd__t").textContent === "npx -y leeway-mcp isolate"'));
    await p.ev('document.querySelector(".hl-item[data-item=isolation]").scrollIntoView({ block: "start" })'); await p.shot('13-health-item');
    await p.ev(tap('.hl-item[data-item=stop] .hl-item__head'));
    check('health: a doctor that says stopped wins over the drill button', !(await p.ev('Boolean(document.querySelector(".hl-item[data-item=stop] .hl-drill"))')));
    await p.ev(scrollTo(99999)); await p.shot('14-health-end');
    check('health: the badge marks a problem', await p.ev('[...document.querySelectorAll(".lw-tab[data-tab=more] *")].some((e) => /!/.test(e.textContent))'));
    await p.ev(tapText('.scr-health .lw-btn', 'Forget this output'));
    check('health: Forget clears it, back to "not checked"', await p.until('document.querySelector(".scr-health").dataset.score === "" && /Not checked yet/.test(document.querySelector(".hl-hero__grade").textContent)'));
    await p.ev(tap('.hl-item[data-item=stop] .hl-item__head'));
    await p.ev(tapText('.hl-item[data-item=stop] .lw-btn', 'I ran the drill'));
    check('health: the drill note is yours, kept on this phone', await p.until('/Your own note/.test(document.querySelector(".hl-item[data-item=stop]").textContent) && localStorage.getItem("lw:health:drill") !== null'));
    await p.ev(scrollTo(0)); await p.shot('15-health-empty');

    // back in Setup: the step is kept for this session
    await p.go(`${origin}/app/#/setup`);
    check('setup: reopened, it is where you left it (the phone step)', await p.until(`${STEP} === "phone"`, 6000));
    await p.go(`${origin}/app/#/setup/limits`);
    check('setup: #/setup/<step> opens that step', await p.until(`${STEP} === "limits"`, 6000));
    check('phone: no request off the page\'s origin', foreign(p).length === 0, foreign(p).join(', '));
    const errs = await pageErrors(p);
    check('phone: no page error, CSP violation or console error', errs.length === 0, errs.join(' | '));
    check('phone: no inline style attribute in the setup or health markup', await p.ev('[...document.querySelectorAll(".scr-setup [style], .scr-health [style]")].every((e) => e.closest("svg") || e.matches(".hl-ring__arc"))'));
    await p.close();
  }

  // ====================================================================================================================
  // 2. inside (a fake) Telegram: the native main and back buttons drive the steps
  {
    const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, extraScript: fakeTelegram() + HOOKS, shots });
    await p.go(`${origin}/app/#/setup`);
    check('telegram: Setup opens', await p.until(`${STEP} === "client"`, 8000));
    check('telegram: the native main button says Next: Profile', await p.until('window.Telegram.WebApp.MainButton.visible && window.Telegram.WebApp.MainButton.text === "Next: Profile"'));
    await pressTg(p, 'MainButton');
    check('telegram: pressing it goes to Profile, and Back shows', await p.until(`${STEP} === "profile" && window.Telegram.WebApp.BackButton.visible`));
    await pressTg(p, 'BackButton');
    check('telegram: Back goes one step back, not out of Setup', await p.until(`${STEP} === "client" && document.body.dataset.screen === "setup"`));
    await pressTg(p, 'MainButton'); await p.until(`${STEP} === "profile"`);
    await pressTg(p, 'MainButton'); await p.until(`${STEP} === "limits"`);
    await pressTg(p, 'MainButton'); await p.until(`${STEP} === "install"`);
    await p.ev(tapText('.su-run .lw-btn', 'Send to my chats'));
    check('telegram: Send opens Telegram\'s share with the command', await p.until(`window.Telegram.WebApp.calls.some((c) => c[0] === "openTelegramLink" && decodeURIComponent(String(c[1])).includes(${q(M.SETUP_CMD)}))`));
    // review 18ba F10: in Telegram, Telegram approvals are on by default with the chat id from the account
    await pressTg(p, 'BackButton'); await p.until(`${STEP} === "limits"`);
    await pressTg(p, 'BackButton'); await p.until(`${STEP} === "profile"`);
    await p.ev(tapText('.su-choice', 'Payments'));
    await pressTg(p, 'MainButton');
    check('F10 telegram: Limits with Telegram approvals on and the chat id from the Telegram account', await p.until(`${STEP} === "limits" && [...document.querySelectorAll(".su-tog")].some((b) => /Telegram approvals/.test(b.textContent) && b.getAttribute("aria-checked") === "true") && document.querySelector("#su-chatId")?.value === "424242424"`, 4000), await p.ev('document.querySelector("#su-chatId")?.value'));
    await p.shot('40-telegram-limits-approvals-on');
    await pressTg(p, 'MainButton');
    check('F10 telegram: Next is not blocked by the chat id', await p.until(`${STEP} === "install"`, 4000));
    await pressTg(p, 'MainButton'); await p.until(`${STEP} === "verify"`);
    await pressTg(p, 'MainButton');
    check(`F10 telegram: the last step pairs the phone: the command, "${CONSOLE_PAIR_NOTE.slice(0, 36)}…", "Pair this phone"`, await p.until(`${STEP} === "phone" && /leeway-mcp console pair/.test(document.querySelector(".scr-setup").textContent) && document.querySelector(".scr-setup").textContent.includes(${JSON.stringify(CONSOLE_PAIR_NOTE)}) && [...document.querySelectorAll(".scr-setup .lw-btn")].some((b) => b.textContent.trim() === "Pair this phone")`, 4000));
    await p.shot('41-telegram-phone-step');
    await p.ev(tapText('.scr-setup .lw-btn', 'Pair this phone'));
    check('F10 telegram: "Pair this phone" opens the Console\'s pairing (#/console/pair, the paste step)', await p.until('location.hash === "#/console/pair" && document.body.dataset.screen === "console" && !!document.querySelector("textarea.cn-input")', 8000), await p.ev('location.hash + " " + document.body.dataset.screen'));
    await p.shot('42-telegram-console-pair');
    check('telegram: no request off the page\'s origin', foreign(p).length === 0, foreign(p).join(', '));
    const errs = await pageErrors(p);
    check('telegram: no page error', errs.length === 0, errs.join(' | '));
    await p.close();
  }

  // F10 outside Telegram: the phone step offers "Open in Telegram to pair" (pairing needs the Telegram session)
  {
    const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, extraScript: HOOKS, shots });
    await p.go(`${origin}/app/#/setup/phone`);
    check('F10 browser: the phone step says to open Telegram to pair, not a pair button', await p.until(`${STEP} === "phone" && [...document.querySelectorAll(".scr-setup .lw-btn")].some((b) => b.textContent.trim() === "Open in Telegram to pair") && ![...document.querySelectorAll(".scr-setup .lw-btn")].some((b) => b.textContent.trim() === "Pair this phone")`, 8000));
    await p.shot('43-browser-phone-step');
    const errs = await pageErrors(p);
    check('F10 browser: no page error', errs.length === 0, errs.join(' | '));
    await p.close();
  }

  // ====================================================================================================================
  // 3. once the homepage names 1.10.0 or later as the latest release, step 3 offers the five 1.10 agent templates
  {
    const R110 = `try { sessionStorage.setItem('leeway-app:v2:release', JSON.stringify({ at: Date.now(), value: { version: '1.10.0', url: 'https://www.npmjs.com/package/leeway-mcp/v/1.10.0' } })); } catch {}`;
    const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, extraScript: HOOKS + R110, shots });
    await p.go(`${origin}/app/#/setup/limits`);
    check('1.10: Limits with the defaults and the five 1.10 templates labelled', await p.until(`${STEP} === "limits" && document.querySelectorAll(".su-presets .su-choice").length === 6`, 8000) && (await p.ev('[...document.querySelectorAll(".su-presets .lw-badge")].filter((b) => /1\\.10/.test(b.textContent)).length')) === 5);
    await p.ev(tapText('.su-presets .su-choice__t', 'Research agent'));
    check('1.10: a template fills the three numbers', await p.until('document.querySelector("#su-daily").value === "3" && document.querySelector("#su-perTx").value === "0.5" && document.querySelector("#su-hard").value === "2"'));
    await p.shot('30-limits-1.10');
    const errs = await pageErrors(p);
    check('1.10: no page error', errs.length === 0, errs.join(' | '));
    await p.close();
  }
} finally {
  await browser.close();
  srv.close();
}
console.log(`\nsetup + health smoke: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
