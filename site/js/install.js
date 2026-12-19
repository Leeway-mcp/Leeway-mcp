// One-click install block (index #install, docs #quickstart): client tabs and the copy button.
// The install links themselves are plain hrefs in the HTML, so they work without this script.
// The copy button keeps the label the page gives it (translated on /zh/ and /ko/) and says it copied in that language.
import { t } from './i18n.js';
for (const box of document.querySelectorAll('[data-install]')) {
  const tabs = [...box.querySelectorAll('[data-ib-tab]')];
  const panels = [...box.querySelectorAll('[data-ib-panel]')];
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.classList.toggle('is-on', on);
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    }
    for (const p of panels) {
      const on = p.dataset.ibPanel === tab.dataset.ibTab;
      p.classList.toggle('is-on', on);
      p.hidden = !on;
    }
    if (focus) tab.focus();
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (step) { e.preventDefault(); select(tabs[(i + step + tabs.length) % tabs.length], true); }
      else if (e.key === 'Home') { e.preventDefault(); select(tabs[0], true); }
      else if (e.key === 'End') { e.preventDefault(); select(tabs[tabs.length - 1], true); }
    });
  });
  for (const b of box.querySelectorAll('[data-ib-copy]')) {
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(b.dataset.ibCopy); } catch {}
      const label = b.dataset.ibLabel || (b.dataset.ibLabel = b.textContent);
      b.textContent = t('Copied', '已复制', '복사됨'); b.classList.add('is-done');
      setTimeout(() => { b.textContent = label; b.classList.remove('is-done'); }, 1500);
    });
  }
}
