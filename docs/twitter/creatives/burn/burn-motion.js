// Burn motion: everything visible = f(t). Timeline constants are mirrored in burn-audio.py.
const DUR = 12;
const FILL = 0.45, ROW0 = 2.4;
const LOCK = 7.15, VERIFY = 8.0, SHINE = 9.3;
const NROW = window.BURN.rows.length;
// row i ignites at ROW0 + i*ROWSTEP, bar fills in FILL s; the last bar finishes exactly at LOCK whatever the row count
const ROWSTEP = (LOCK - ROW0 - 0.1 - FILL) / Math.max(1, NROW - 1);
window.DUR = DUR;
const B = window.BURN;
const $ = (s) => document.querySelector(s);
const cl = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const eo3 = (x) => 1 - Math.pow(1 - cl(x), 3);
const eo5 = (x) => 1 - Math.pow(1 - cl(x), 5);
const bo = (x) => { x = cl(x); const c = 1.9; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); };
const seg = (t, a, d) => cl((t - a) / d);

$('#logo').innerHTML = LOGO;
const flame = '<svg viewBox="0 0 12 14"><path fill="#ff6a3d" d="M6 0c.6 2.4 3.9 3.9 3.9 7.6A3.9 3.9 0 0 1 6 14a3.9 3.9 0 0 1-3.9-3.9c0-1.7.9-2.7 1.7-3.4 0 1.3.6 2.1 1.4 2.1C5.9 8.8 4.4 5.6 6 0Z"/></svg>';
$('#rows').innerHTML = B.rows.map(r => `
  <div class="row"><div class="heat"></div>
    <span class="num">${flame}BURN #${String(r.n).padStart(2, '0')}</span>
    <span class="dt">${r.date.slice(0, 6)} · ${r.time}<small>block ${r.block.toLocaleString('en-US')}</small></span>
    <span class="amt">${r.amt}</span>
    <span class="tx">${r.tx}</span>
    <span class="pill"><i></i>BURNED FOREVER</span>
    <div class="bar"><span></span><i class="spark"></i></div>
  </div>`).join('');
// spark lives inside .bar (overflow hidden) would clip; move it to the row
document.querySelectorAll('.row').forEach(r => { const s = r.querySelector('.spark'); s.remove(); const d = document.createElement('div'); d.className = 'spark'; r.appendChild(d); });

const el = {
  cam: $('#cam'), brand: $('.brand'), chip: $('.chip-top'), eb: $('.eb'), h1: $('h1'), it: $('h1 .it'),
  tot: $('#tot'), totv: $('#totv'), pct: $('#pct'), pctb: $('#pct b'), pcts: $('#pct span'), meter: $('.meter'), fill: $('.meter .fill'), tick: $('.meter .tick'), mlbl: $('.meter .lbls b'),
  verify: $('.verify'), ledger: $('.ledger'), lh: $('.ledger .lh'), cols: $('.ledger .cols'), lf: $('.ledger .lf'), ftot: $('#ftot'), foot: $('#foot'), shine: $('#shine'),
  rows: [...document.querySelectorAll('.row')],
};
const h1Line = el.h1.firstChild; // text node "29.2M $LEEWAY."
el.h1.innerHTML = '<span class="l1" style="display:inline-block">' + B.short + ' $LEEWAY.</span>' + el.it.outerHTML;
const l1 = $('h1 .l1'), it = $('h1 .it');
const ctx = $('#fx').getContext('2d');
const fmt = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const cum = B.rows.reduce((a, r, i) => (a.push((a[i - 1] || 0) + r.v), a), []);

const show = (e, p, dy = 18, dx = 0) => { e.style.opacity = p; e.style.transform = `translate(${dx * (1 - p)}px, ${dy * (1 - p)}px)`; };

function renderAt(t) {
  // camera: slow pull-back across the whole piece
  const z = 1.045 - 0.045 * eo3(t / 10);
  el.cam.style.transform = `scale(${z})`;
  show(el.brand, eo3(seg(t, 0.1, 0.5)), 0, -16);
  show(el.chip, eo3(seg(t, 0.25, 0.5)), 0, 16);
  show(el.eb, eo3(seg(t, 0.3, 0.5)), 10);
  show(l1, eo5(seg(t, 0.4, 0.6)), 40);
  // "Burned forever." ignites: left-to-right wipe with a hot edge
  const w = eo3(seg(t, 1.0, 0.8));
  it.style.clipPath = `inset(-20% ${100 - w * 104}% -20% -2%)`; it.style.opacity = w > 0 ? 1 : 0;
  it.style.filter = `drop-shadow(0 0 ${18 * (1 - seg(t, 1.6, 1.2))}px rgba(255,90,40,.8))`;

  // ledger card rises
  const cp = eo5(seg(t, 1.45, 0.7));
  el.ledger.style.opacity = cp; el.ledger.style.transform = `translateY(${60 * (1 - cp)}px)`;
  // total, pct, meter appear empty, then count with each burn
  show(el.tot, eo3(seg(t, 1.9, 0.5)), 16); show(el.pct, eo3(seg(t, 2.0, 0.5)), 16); show(el.meter, eo3(seg(t, 2.1, 0.5)), 16);

  let total = 0, active = -1;
  el.rows.forEach((r, i) => {
    const a = ROW0 + i * ROWSTEP;
    const chip = r.querySelector('.num'), dt = r.querySelector('.dt'), amt = r.querySelector('.amt'), tx = r.querySelector('.tx'), pill = r.querySelector('.pill'), bar = r.querySelector('.bar span'), spark = r.querySelector('.spark'), heat = r.querySelector('.heat');
    const p0 = bo(seg(t, a, 0.35));
    chip.style.opacity = cl((t - a) / 0.12); chip.style.transform = `scale(${0.6 + 0.4 * p0})`;
    show(dt, eo3(seg(t, a + 0.06, 0.3)), 0, 14); show(amt, eo3(seg(t, a + 0.1, 0.3)), 0, 14); show(tx, eo3(seg(t, a + 0.14, 0.3)), 0, 14);
    const f = eo3(seg(t, a + 0.1, FILL));
    bar.style.width = (f * 100) + '%';
    const barW = 850 - 52;
    spark.style.left = (26 + barW * f) + 'px';
    spark.style.opacity = f > 0 && f < 1 ? 1 : cl(1 - (t - (a + 0.1 + FILL)) / 0.25) * (f >= 1 ? 1 : 0);
    heat.style.opacity = Math.sin(Math.PI * seg(t, a + 0.05, 0.9)) * 0.9;
    const ps = seg(t, a + 0.1 + FILL + 0.03, 0.22);
    pill.style.opacity = cl(ps * 3); pill.style.transform = `scale(${1.5 - 0.5 * eo3(ps)}) rotate(${-4 * (1 - eo3(ps))}deg)`;
    if (t >= a + 0.1) { total = (cum[i - 1] || 0) + B.rows[i].v * f; active = i; }
    r.style.opacity = t >= a - 0.02 ? 1 : 0.0;
  });
  const done = t >= ROW0 + (NROW - 1) * ROWSTEP + 0.1 + FILL;
  el.totv.innerHTML = (done ? B.total : fmt(total)) + '<em>LEEWAY</em>';
  const pc = total / 1e9 * 100;
  el.pctb.textContent = (done ? B.pct : (Math.floor(pc * 100) / 100).toFixed(2)) + '%';
  el.fill.style.width = pc + '%'; el.tick.style.left = `calc(${pc}% - 1px)`;
  el.mlbl.textContent = Math.floor(total).toLocaleString('en-US');
  // lock: footer total + pct punch
  const lk = seg(t, LOCK, 0.4);
  el.lf.style.opacity = eo3(lk);
  el.ftot.innerHTML = B.total + '<em>LEEWAY</em>';
  const punch = Math.sin(Math.PI * seg(t, LOCK, 0.45));
  el.pctb.style.display = 'inline-block'; el.pctb.style.transform = `scale(${1 + 0.12 * punch})`; el.pctb.style.transformOrigin = '0 80%';
  el.totv.style.filter = `drop-shadow(0 0 ${22 * punch}px rgba(231,185,79,.7))`;
  el.pcts.style.opacity = eo3(seg(t, LOCK + 0.2, 0.5));
  // verify block slides in
  show(el.verify, eo5(seg(t, VERIFY, 0.6)), 30);
  show(el.foot, eo3(seg(t, VERIFY + 0.4, 0.6)), 0);
  // final shine across the headline
  const sh = seg(t, SHINE, 0.9);
  el.shine.style.opacity = sh > 0 && sh < 1 ? 1 : 0; el.shine.style.backgroundPosition = `${100 - sh * 100}% 0`;

  // embers: intensity grows with each burn, flare at ignitions
  let k = 0.35 + 0.66 * (active + 1) / NROW;
  for (let i = 0; i < NROW; i++) k += 0.5 * Math.exp(-Math.max(0, t - (ROW0 + i * ROWSTEP + 0.1)) * 3) * (t >= ROW0 + i * ROWSTEP + 0.1);
  k += 0.6 * Math.exp(-Math.max(0, t - LOCK) * 2) * (t >= LOCK);
  Embers.draw(ctx, 1600, 900, t + 2, Math.min(k, 1.6));
}
window.renderAt = renderAt;
renderAt(0);
document.fonts.ready.then(() => { renderAt(0); window.__ready = true; });
