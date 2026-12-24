// Check before you pay: the share card, drawn on a canvas (1080 x 1350) from the verdict the API gave. -> PNG Blob or null.
const COLORS = { ok: '#4fe0a0', careful: '#f2c14e', stop: '#ff6b4a' };

export async function drawShareCard(r, s, w) {
  if (typeof document === 'undefined') return null;
  const W = 1080, H = 1350;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  if (!g) return null;
  try { await document.fonts?.ready; } catch { /* fonts optional */ }
  const col = COLORS[r.verdict] ?? COLORS.careful;
  g.fillStyle = '#07070b'; g.fillRect(0, 0, W, H);
  let grad = g.createRadialGradient(W * 0.82, -40, 0, W * 0.82, -40, 820);
  grad.addColorStop(0, 'rgba(231,185,79,0.22)'); grad.addColorStop(1, 'rgba(231,185,79,0)');
  g.fillStyle = grad; g.fillRect(0, 0, W, H);
  grad = g.createRadialGradient(W * 0.15, H * 0.62, 0, W * 0.15, H * 0.62, 700);
  grad.addColorStop(0, hexA(col, 0.16)); grad.addColorStop(1, hexA(col, 0));
  g.fillStyle = grad; g.fillRect(0, 0, W, H);
  // panel
  roundRect(g, 64, 210, W - 128, H - 420, 48); g.fillStyle = 'rgba(255, 255, 255, 0.035)'; g.fill();
  g.strokeStyle = hexA(col, 0.45); g.lineWidth = 3; g.stroke();
  const gold = g.createLinearGradient(0, 0, W, 0); gold.addColorStop(0, '#fff2c4'); gold.addColorStop(0.45, '#e7b94f'); gold.addColorStop(1, '#8a5a17');
  g.fillStyle = gold; g.font = '600 34px "JetBrains Mono", monospace'; g.textBaseline = 'alphabetic';
  g.fillText('LEEWAY  ·  CHECK BEFORE YOU PAY', 96, 140);
  // stamp
  g.save(); g.translate(W - 300, 330); g.rotate(-0.12);
  g.strokeStyle = col; g.lineWidth = 7; roundRect(g, -10, -70, 250, 100, 16); g.stroke();
  g.fillStyle = col; g.font = '800 56px "JetBrains Mono", monospace'; g.textAlign = 'center'; g.fillText(w.stamp.toUpperCase(), 115, 2);
  g.restore(); g.textAlign = 'left';
  g.fillStyle = '#9a9aa8'; g.font = '500 30px "JetBrains Mono", monospace'; g.fillText(s.kindLabel.toUpperCase(), 120, 320);
  g.fillStyle = '#f3f3f6'; g.font = '600 76px "Instrument Sans", system-ui, sans-serif';
  wrap(g, w.headline, 120, 430, W - 360, 84, 2);
  g.fillStyle = '#c9c9d3'; g.font = '500 40px "JetBrains Mono", monospace'; g.fillText(fit(g, s.subject, W - 240), 120, 600);
  let y = 700;
  for (const x of (r.reasons || []).filter((q) => q.level !== 'info').slice(0, 4)) {
    const cx = COLORS[x.level === 'ok' ? 'ok' : x.level] ?? '#9a9aa8';
    g.fillStyle = cx; g.beginPath(); g.arc(134, y - 14, 12, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#f3f3f6'; g.font = '600 40px "Instrument Sans", system-ui, sans-serif';
    y = wrap(g, x.title, 170, y, W - 300, 50, 2) + 34;
    if (y > H - 300) break;
  }
  g.fillStyle = '#767685'; g.font = '500 28px "JetBrains Mono", monospace';
  g.fillText(`CHECKED ${String(r.checkedAt ?? '').slice(0, 10)}`, 120, H - 260);
  g.font = 'italic 400 64px "Instrument Serif", Georgia, serif'; g.fillStyle = gold;
  g.fillText('leeway.icu/app', 96, H - 110);
  return new Promise((ok) => { try { c.toBlob((b) => ok(b), 'image/png'); } catch { ok(null); } });
}

function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function hexA(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; }
function fit(g, t, max) { let s = String(t); while (s.length > 4 && g.measureText(s).width > max) s = `${s.slice(0, -2)}…`; return s; }
function wrap(g, text, x, y, max, lh, lines) {
  const words = String(text).split(/\s+/); let line = '', n = 0;
  for (let i = 0; i < words.length; i++) {
    const test = line ? `${line} ${words[i]}` : words[i];
    if (g.measureText(test).width > max && line) {
      n++;
      if (n >= lines) { g.fillText(fit(g, `${line} ${words.slice(i).join(' ')}`, max), x, y); return y; }
      g.fillText(line, x, y); y += lh; line = words[i];
    } else line = test;
  }
  g.fillText(line, x, y);
  return y;
}
