// Leeway Ops dashboard helpers (same origin, no dependencies). Progressive: every page works without this file.
// 1. [data-copy] buttons copy the target field (the GitHub issue title and body).
// 2. The live tile refreshes from /ops/api/live every 30 seconds while the tab is visible. The server does not count
//    these requests as activity, so an unattended tab still signs out after 60 idle minutes.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  const el = document.getElementById(b.dataset.copy);
  if (!el) return;
  const label = b.dataset.label || b.textContent;
  try { await navigator.clipboard.writeText(el.value); b.textContent = 'Copied'; }
  catch { el.select(); document.execCommand('copy'); b.textContent = 'Copied'; }
  setTimeout(() => { b.textContent = label; }, 1600);
});

const live = document.getElementById('live');
if (live) {
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const tick = async () => {
    if (document.hidden) return;
    try {
      const r = await fetch(live.dataset.live, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
      if (r.type === 'opaqueredirect' || r.status === 303) { location.reload(); return; } // session ended: show the sign-in page
      if (!r.ok) return;
      const j = await r.json();
      for (const el of live.querySelectorAll('[data-k]')) el.textContent = fmt(j[el.dataset.k]);
    } catch { /* offline: keep the last numbers */ }
  };
  setInterval(tick, 30_000);
}
