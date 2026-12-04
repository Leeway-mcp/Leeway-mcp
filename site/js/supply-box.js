// token.html "Supply & allocation": fills total and circulating supply from the public endpoint (api/supply.json).
// If the fetch fails, the links to the plain-text endpoints stay as the source.
const slots = document.querySelectorAll('[data-supply]');
const whole = (s) => { const n = String(s).split('.')[0]; return /^\d+$/.test(n) ? BigInt(n).toLocaleString('en-US') + ' LEEWAY' : null; };
if (slots.length) {
  try {
    const r = await fetch('api/supply.json', { cache: 'no-cache' });
    if (r.ok && /json/.test(r.headers.get('content-type') || '')) {
      const d = await r.json();
      for (const el of slots) { const v = whole(d[el.dataset.supply]); if (v) el.textContent = v; }
    }
  } catch { /* keep the endpoint links */ }
}
