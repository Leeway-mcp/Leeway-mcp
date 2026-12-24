// The weekly summary card as a picture (canvas, PNG), drawn from model.js cardModel() only: totals, counts, the median
// decision time and the top merchants, with addresses hidden unless the owner opts in. Made on this phone; it leaves
// only when the owner saves or shares it.
import { usdText, durationText } from './model.js';

const C = { ink: '#07070b', ink3: '#13131c', fg: '#f4f3f7', fg2: '#cbcad4', mute: '#9b9aa8', line: '#ffffff1a', gold: '#e7b94f', goldHi: '#fff2c4', goldLo: '#8a5a17', ok: '#4fe0a0', hold: '#f2c14e', no: '#ff6b4a' };
const SANS = '"Instrument Sans", system-ui, sans-serif', SERIF = '"Instrument Serif", Georgia, serif', MONO = '"JetBrains Mono", ui-monospace, monospace';

/** Draws the card on a new canvas (1080 x 1350). `doc`: the document (tests pass a stub). */
export function drawCard(c, { doc = document } = {}) {
  const W = 1080, H = 1350, P = 84;
  const cv = doc.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  if (!g) return cv;
  g.fillStyle = C.ink; g.fillRect(0, 0, W, H);
  const glow = g.createRadialGradient(W, 0, 0, W, 0, W * 0.9);
  glow.addColorStop(0, '#e7b94f33'); glow.addColorStop(1, '#e7b94f00');
  g.fillStyle = glow; g.fillRect(0, 0, W, H);
  const gold = g.createLinearGradient(P, 0, W - P, 0);
  gold.addColorStop(0, C.goldHi); gold.addColorStop(0.5, C.gold); gold.addColorStop(1, C.goldLo);
  const text = (s, x, y, { font, color = C.fg, align = 'left' } = {}) => { g.font = font; g.fillStyle = color; g.textAlign = align; g.fillText(String(s), x, y); };
  let y = P + 20;
  text('LEEWAY', P, y, { font: `500 30px ${MONO}`, color: C.gold });
  text(c.source === 'sample' ? 'SAMPLE DATA' : c.verified ? 'VERIFIED LEDGER' : 'NOT VERIFIED', W - P, y, { font: `500 26px ${MONO}`, color: c.verified && c.source !== 'sample' ? C.ok : C.mute, align: 'right' });
  y += 110;
  text('Your agents,', P, y, { font: `600 84px ${SANS}` });
  y += 92;
  g.font = `italic 400 96px ${SERIF}`; g.fillStyle = gold; g.textAlign = 'left'; g.fillText(c.span != null && c.span <= 7 ? 'this week.' : c.span != null ? `these ${c.span} days.` : 'so far.', P, y);
  y += 60;
  text(c.period, P, y, { font: `400 30px ${MONO}`, color: C.mute });
  y += 70;
  const rows = [
    ['Paid', C.ok, `${c.paid.count} payment${c.paid.count === 1 ? '' : 's'}`, usdText(c.paid.usd)],
    ['Held for you', C.hold, `${c.held.count} request${c.held.count === 1 ? '' : 's'} · ${c.held.approved} approved · ${c.held.denied} denied`, usdText(c.held.usd)],
    ['Refused by policy', C.no, `${c.refused.count} attempt${c.refused.count === 1 ? '' : 's'}`, usdText(c.refused.usd)],
  ];
  for (const [label, color, sub, val] of rows) {
    g.fillStyle = C.ink3; roundRect(g, P, y, W - 2 * P, 150, 28); g.fill();
    g.strokeStyle = C.line; g.lineWidth = 2; roundRect(g, P, y, W - 2 * P, 150, 28); g.stroke();
    g.fillStyle = color; g.beginPath(); g.arc(P + 46, y + 56, 11, 0, Math.PI * 2); g.fill();
    text(label, P + 74, y + 68, { font: `600 40px ${SANS}` });
    text(sub, P + 74, y + 116, { font: `400 30px ${SANS}`, color: C.fg2 });
    text(val, W - P - 36, y + 92, { font: `600 54px ${SANS}`, align: 'right' });
    y += 168;
  }
  y += 30;
  if (c.median != null) { text('Median time to decide', P, y, { font: `400 32px ${SANS}`, color: C.fg2 }); text(durationText(c.median), W - P, y, { font: `600 36px ${SANS}`, align: 'right' }); y += 64; }
  if (c.top.length) {
    text('TOP MERCHANTS', P, y, { font: `500 24px ${MONO}`, color: C.mute }); y += 50;
    for (const t of c.top) { text(clip(g, t.name, 640, `400 32px ${SANS}`), P, y, { font: `400 32px ${SANS}`, color: C.fg2 }); text(usdText(t.usd), W - P, y, { font: `500 32px ${SANS}`, align: 'right' }); y += 50; }
  }
  text('Prompts are suggestions. Leeway is enforcement.', P, Math.max(H - P + 10, y + 30), { font: `italic 400 34px ${SERIF}`, color: C.mute });
  return cv;
}
function roundRect(g, x, y, w, hh, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + hh, r); g.arcTo(x + w, y + hh, x, y + hh, r); g.arcTo(x, y + hh, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function clip(g, s, max, font) { g.font = font; let t = String(s); if (g.measureText(t).width <= max) return t; while (t.length > 1 && g.measureText(`${t}…`).width > max) t = t.slice(0, -1); return `${t}…`; }
