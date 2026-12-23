// Leeway cookie consent. One small bottom banner, same on every page.
//   - "necessary" is always on: it is only this choice, kept in localStorage and in a first-party
//     cookie `leeway_consent` (SameSite=Lax, 180 days, Path=/). No third party is involved.
//   - "analytics" is off until the visitor presses "Accept analytics" (or ticks it in Settings).
//     analytics.js waits for that; "Decline" means no event is ever sent.
//   - Global Privacy Control or Do Not Track counts as a decline: no banner, no events.
//   - Any element with [data-consent-open] (the "Cookie settings" link in every footer) reopens it.
// Other scripts: import { getConsent, onConsent } from './consent.js', or listen for the
// `leeway:consent` event on window (detail = { analytics, decided, source }).
// Its texts come in English, Simplified Chinese and Korean (the page's <html lang> picks one; js/i18n.js).
import { t } from './i18n.js';

const KEY = 'leeway_consent';
const MAX_AGE_S = 180 * 24 * 3600;
const VERSION = 1;

export function privacySignal() {
  try {
    if (navigator.globalPrivacyControl === true) return 'gpc';
    const dnt = navigator.doNotTrack ?? window.doNotTrack ?? navigator.msDoNotTrack;
    if (dnt === '1' || dnt === 'yes') return 'dnt';
  } catch { /* ignore */ }
  return '';
}

function readCookie() {
  const m = document.cookie.match(/(?:^|;\s*)leeway_consent=([^;]*)/);
  if (!m) return null;
  // a malformed cookie (a lone "%") must not stop the banner and the analytics choice from loading: read as no choice
  let raw;
  try { raw = decodeURIComponent(m[1]); } catch { return null; }
  const [v, choice] = raw.split(':');
  if (v !== `v${VERSION}` || !/^(analytics|necessary)$/.test(choice)) return null;
  return { analytics: choice === 'analytics' };
}

function readStored() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const d = JSON.parse(raw);
      if (d && d.v === VERSION && typeof d.analytics === 'boolean' && Number.isFinite(d.ts) && Date.now() - d.ts < MAX_AGE_S * 1000) return { analytics: d.analytics };
      localStorage.removeItem(KEY); // expired or malformed: ask again
    }
  } catch { /* storage blocked: fall back to the cookie */ }
  return readCookie();
}

function writeStored(analytics) {
  try { localStorage.setItem(KEY, JSON.stringify({ v: VERSION, analytics, ts: Date.now() })); } catch { /* ignore */ }
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${KEY}=${encodeURIComponent(`v${VERSION}:${analytics ? 'analytics' : 'necessary'}`)}; Max-Age=${MAX_AGE_S}; Path=/; SameSite=Lax${secure}`;
}

export function getConsent() {
  const signal = privacySignal();
  if (signal) return { analytics: false, decided: true, source: signal };
  const s = readStored();
  return s ? { analytics: s.analytics, decided: true, source: 'user' } : { analytics: false, decided: false, source: 'none' };
}

const listeners = new Set();
export function onConsent(cb) { listeners.add(cb); return () => listeners.delete(cb); }

function emit() {
  const c = getConsent();
  for (const cb of listeners) { try { cb(c); } catch (e) { console.error(e); } }
  window.dispatchEvent(new CustomEvent('leeway:consent', { detail: c }));
}

export function setConsent(analytics) {
  if (privacySignal()) analytics = false; // a browser privacy signal always wins
  writeStored(Boolean(analytics));
  emit();
}

// ---------- banner ----------
let el = null;
let returnTo = null;
let reopened = false;

const PRIVACY = '/privacy.html#cookies';

function build() {
  el = document.createElement('section');
  el.className = 'lw-consent';
  el.id = 'lwConsent';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'false');
  el.setAttribute('aria-labelledby', 'lwcTitle');
  el.setAttribute('aria-describedby', 'lwcDesc');
  el.tabIndex = -1;
  el.hidden = true;
  el.innerHTML = `
    <div class="lw-consent__body">
      <p class="lw-consent__title" id="lwcTitle">${t('Cookies &amp; analytics', 'Cookie 与统计', '쿠키 및 분석')}</p>
      <p class="lw-consent__desc" id="lwcDesc">${t('One first-party cookie remembers this choice. With your OK we also count page views on our own server: pseudonymous, no cookies, no identifiers stored in your browser. We record the page, referring site, UTM tags, language and screen size, and look up your network (country, provider) from your IP, keeping only a shortened IP. No third parties.', '一个第一方 Cookie 会记住你的这个选择。经你同意后，我们还会在自己的服务器上统计页面浏览量：假名化处理，不使用 Cookie，不在你的浏览器中存储任何标识符。我们会记录页面、来源网站、UTM 标签、语言和屏幕尺寸，并根据你的 IP 查询网络信息（国家、运营商），只保留截短后的 IP。不涉及任何第三方。', '이 선택을 기억하는 데 퍼스트 파티 쿠키 하나를 사용합니다. 동의하시면 저희 서버에서 페이지 조회 수도 집계합니다. 가명으로 처리하며, 쿠키를 쓰지 않고, 브라우저에 식별자를 저장하지 않습니다. 페이지, 유입 사이트, UTM 태그, 언어, 화면 크기를 기록하고 IP로 네트워크(국가, 통신사)를 조회하되, IP는 일부를 잘라낸 형태로만 보관합니다. 제3자는 관여하지 않습니다.')} <a href="${PRIVACY}">${t('Details', '详情（英文）', '자세히(영문)')}</a></p>
      <div class="lw-consent__panel" id="lwcPanel" hidden>
        <label class="lw-consent__opt"><input type="checkbox" checked disabled /><span><b>${t('Necessary', '必要', '필수')}</b><small>${t('Always on. Only remembers this choice.', '始终开启。只用于记住这个选择。', '항상 켜져 있습니다. 이 선택만 기억합니다.')}</small></span></label>
        <label class="lw-consent__opt"><input type="checkbox" id="lwcAnalytics" /><span><b>${t('Analytics', '统计', '분석')}</b><small>${t("Page views counted by leeway.icu's own server: pseudonymous, no cookies, no identifiers stored in your browser. Page, referring site, UTM tags, language, screen size, and a network lookup from your IP (only a shortened IP is kept).", '由 leeway.icu 自己的服务器统计页面浏览量：假名化处理，不使用 Cookie，不在你的浏览器中存储任何标识符。记录页面、来源网站、UTM 标签、语言、屏幕尺寸，并根据你的 IP 查询网络信息（只保留截短后的 IP）。', 'leeway.icu 자체 서버에서 페이지 조회 수를 집계합니다. 가명으로 처리하며, 쿠키를 쓰지 않고, 브라우저에 식별자를 저장하지 않습니다. 페이지, 유입 사이트, UTM 태그, 언어, 화면 크기를 기록하고 IP로 네트워크를 조회합니다(IP는 일부를 잘라낸 형태로만 보관).')}</small></span></label>
        <p class="lw-consent__signal" id="lwcSignal" hidden></p>
      </div>
    </div>
    <div class="lw-consent__actions">
      <button type="button" class="lw-btn lw-btn--ghost" data-act="settings" aria-expanded="false" aria-controls="lwcPanel">${t('Settings', '设置', '설정')}</button>
      <button type="button" class="lw-btn lw-btn--ghost" data-act="decline">${t('Decline', '拒绝', '거부')}</button>
      <button type="button" class="lw-btn lw-btn--gold" data-act="accept">${t('Accept analytics', '接受统计', '분석 허용')}</button>
      <button type="button" class="lw-btn lw-btn--gold" data-act="save" hidden>${t('Save choices', '保存选择', '선택 저장')}</button>
      <button type="button" class="lw-btn lw-btn--ghost" data-act="close" hidden>${t('Close', '关闭', '닫기')}</button>
    </div>`;
  // Right after a skip link if the page has one, otherwise first: reachable early by keyboard.
  const skip = document.body.querySelector(':scope > a[href^="#"]');
  if (skip) skip.after(el); else document.body.prepend(el);

  el.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'accept') { setConsent(true); hide(); }
    else if (act === 'decline') { setConsent(false); hide(); }
    else if (act === 'save') { setConsent(el.querySelector('#lwcAnalytics').checked); hide(); }
    else if (act === 'close') hide();
    else if (act === 'settings') togglePanel();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!el.querySelector('#lwcPanel').hidden && !reopened) { togglePanel(false); el.querySelector('[data-act="settings"]').focus(); }
    else if (reopened) hide();
  });
  new ResizeObserver(() => syncHeight()).observe(el);
}

function syncHeight() {
  const h = el && !el.hidden ? Math.ceil(el.getBoundingClientRect().height) + 12 : 0;
  document.documentElement.style.setProperty('--lw-consent-h', `${h}px`);
  document.documentElement.classList.toggle('lw-consent-open', h > 0);
}

function togglePanel(force) {
  const panel = el.querySelector('#lwcPanel');
  const open = force ?? panel.hidden;
  panel.hidden = !open;
  const btn = el.querySelector('[data-act="settings"]');
  btn.setAttribute('aria-expanded', String(open));
  btn.textContent = open ? t('Hide settings', '收起设置', '설정 닫기') : t('Settings', '设置', '설정');
  const signal = Boolean(privacySignal());
  el.querySelector('[data-act="save"]').hidden = !open || signal;
  el.querySelector('[data-act="accept"]').hidden = open || signal;
  if (open && !signal) el.querySelector('#lwcAnalytics').focus();
}

function show({ fromTrigger = null } = {}) {
  if (!el) build();
  const c = getConsent();
  const signal = privacySignal();
  reopened = Boolean(fromTrigger);
  returnTo = fromTrigger;
  const box = el.querySelector('#lwcAnalytics');
  box.checked = c.analytics;
  box.disabled = Boolean(signal);
  const note = el.querySelector('#lwcSignal');
  note.hidden = !signal;
  note.textContent = signal ? t(`Your browser sends ${signal === 'gpc' ? 'Global Privacy Control' : 'Do Not Track'}, so analytics stays off and nothing is counted.`, `你的浏览器发送了 ${signal === 'gpc' ? 'Global Privacy Control' : 'Do Not Track'} 信号，因此统计保持关闭，不会统计任何数据。`, `브라우저가 ${signal === 'gpc' ? 'Global Privacy Control' : 'Do Not Track'} 신호를 보내고 있어 분석은 꺼진 상태로 유지되며, 아무것도 집계하지 않습니다.`) : '';
  el.querySelector('[data-act="decline"]').hidden = Boolean(signal);
  el.querySelector('[data-act="settings"]').hidden = Boolean(signal);
  el.querySelector('[data-act="close"]').hidden = !reopened;
  el.hidden = false;
  togglePanel(Boolean(signal) || reopened);
  syncHeight();
  requestAnimationFrame(() => el.classList.add('is-in'));
  if (reopened) el.querySelector(signal ? '[data-act="close"]' : '#lwcAnalytics').focus();
}

function hide() {
  if (!el) return;
  const hadFocus = el.contains(document.activeElement);
  el.classList.remove('is-in');
  el.hidden = true;
  syncHeight();
  if (returnTo && document.contains(returnTo)) returnTo.focus();
  else if (hadFocus) {
    const main = document.querySelector('main') || document.body;
    if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
    main.focus({ preventScroll: true });
  }
  returnTo = null;
  reopened = false;
}

export function openConsent(trigger = null) { show({ fromTrigger: trigger || document.activeElement || document.body }); }

function init() {
  document.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target.closest('[data-consent-open]') : null;
    if (!t) return;
    e.preventDefault();
    openConsent(t);
  });
  if (getConsent().decided) return;
  // Wait for the web fonts (max 1.5 s): showing the banner before they swap in would reflow its
  // text and count as a layout shift.
  let shown = false;
  const go = () => { if (!shown && !getConsent().decided) { shown = true; show(); } };
  try { document.fonts.ready.then(go, go); } catch { go(); }
  setTimeout(go, 1500);
}

window.leewayConsent = { get: getConsent, set: setConsent, open: openConsent, onChange: onConsent };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
