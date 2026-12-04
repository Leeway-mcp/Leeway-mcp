// Leeway · Break Leeway page (no dependencies). Static content: reward amounts live in the HTML and are checked
// against community/bounties/program.json by server/scripts/check-site-claims.mjs. This file only runs the nav,
// the reveal animation, copy buttons and the footer form.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ---------- nav (same behaviour as the other pages) ---------- */
const nav = $('#nav');
const onScroll = () => nav.classList.toggle('is-scrolled', scrollY > 30);
addEventListener('scroll', onScroll, { passive: true });
onScroll();
const burger = $('#burger');
burger.addEventListener('click', () => {
  const open = !nav.classList.contains('is-open');
  nav.classList.toggle('is-open', open);
  burger.setAttribute('aria-expanded', String(open));
  burger.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
});
$$('#mobileMenu a').forEach((a) => a.addEventListener('click', () => { nav.classList.remove('is-open'); burger.setAttribute('aria-expanded', 'false'); }));

/* ---------- reveal on scroll ---------- */
const groups = new Map();
$$('.reveal').forEach((el) => { const i = groups.get(el.parentElement) || 0; groups.set(el.parentElement, i + 1); el.style.setProperty('--d', `${Math.min(i * 0.08, 0.4)}s`); });
if ('IntersectionObserver' in window) {
  const io = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); } }), { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
  $$('.reveal').forEach((el) => io.observe(el));
} else {
  $$('.reveal').forEach((el) => el.classList.add('is-in'));
}

/* ---------- copy + subscribe ---------- */
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button.copy[data-copy-target]');
  if (!b) return;
  try { await navigator.clipboard.writeText(document.getElementById(b.dataset.copyTarget)?.innerText || ''); } catch { /* blocked */ }
  if (!b.dataset.label) b.dataset.label = b.textContent;
  b.textContent = 'Copied'; b.classList.add('is-done');
  clearTimeout(b._t); b._t = setTimeout(() => { b.textContent = b.dataset.label; b.classList.remove('is-done'); }, 1600);
});
$('#subscribe')?.addEventListener('submit', (e) => { e.preventDefault(); e.target.querySelector('.subscribe__ok').hidden = false; e.target.reset(); });
