// Leeway Ops dashboard helpers (same origin, no dependencies). Progressive: every page works without this file.
// 1. [data-copy] buttons copy the target textarea (the GitHub issue markdown).
// 2. The live tile refreshes from /ops/api/live every 30 seconds while the tab is visible.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  const el = document.getElementById(b.dataset.copy);
  if (!el) return;
  try { await navigator.clipboard.writeText(el.value); b.textContent = 'Copied'; }
  catch { el.select(); document.execCommand('copy'); b.textContent = 'Copied'; }
  setTimeout(() => { b.textContent = 'Copy as GitHub issue'; }, 1600);
});

const live = document.getElementById('live');
if (live) {
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const tick = async () => {
    if (document.hidden) return;
    try {
      const r = await fetch(live.dataset.live, { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) return;
      const j = await r.json();
      for (const el of live.querySelectorAll('[data-k]')) el.textContent = fmt(j[el.dataset.k]);
    } catch { /* offline: keep the last numbers */ }
  };
  setInterval(tick, 30_000);
}
