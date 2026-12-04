// $LEEWAY burns, read from Robinhood Chain (4663) with eth_getLogs (community/burns/snapshot.mjs), as of 03 Dec 2026 22:46 UTC, head block 129347645:
// Transfer(address,address,uint256) of 0x5be29ba60b02e87e50c50b7a75b28cba204ab986 with topic2 = 0x…dEaD, from block 129188988.
// Amounts truncated (never rounded up) to 4 decimals. Times are block timestamps, UTC.
window.BURN = {
  total: '33,719,772.8432', totalNum: 33719772.8432, pct: '3.37', supply: '1,000,000,000',
  get pctPct() { return this.pct + '%'; },
  count: 7, short: '33.7M', whole: '33,719,772', asOf: '03 Dec 2026 22:46 UTC', headBlock: 129347645,
  dead: '0x000000000000000000000000000000000000dEaD',
  from: '0xeffb…2ad3',
  rows: [
    { n: 1, date: '03 Dec 2026', time: '18:20', amt: '15,732,111.1872', v: 15732111.1872, tx: '0x6e41…5e4b', txFull: '0x6e415ff24a968dd3940483094fb32cb5b6540f1922e6712466cc2469acef5e4b', block: 129191467 },
    { n: 2, date: '03 Dec 2026', time: '18:39', amt: '764,916.2612', v: 764916.2612, tx: '0x386d…091b', txFull: '0x386da8e17df48505b924345de99195ad91f0dd123715cd27280e6622f788091b', block: 129202784 },
    { n: 3, date: '03 Dec 2026', time: '19:02', amt: '1,214,522.5042', v: 1214522.5042, tx: '0xde57…13ca', txFull: '0xde5751f4ef8ee972439c37ca80f59245b7192220dee674596995e36bf71913ca', block: 129216374 },
    { n: 4, date: '03 Dec 2026', time: '19:58', amt: '2,916,670.2128', v: 2916670.2128, tx: '0x6e4a…83ce', txFull: '0x6e4a15fe201859800d37fba2dc03e41b875150a20bfc5937d32cee989a8e83ce', block: 129249492 },
    { n: 5, date: '03 Dec 2026', time: '20:24', amt: '5,208,770.6146', v: 5208770.6146, tx: '0x10a4…6eea', txFull: '0x10a49bf208bd65d2d8ceea3167ebbdfe77df1fea1449edde0ac349ef239c6eea', block: 129264914 },
    { n: 6, date: '03 Dec 2026', time: '21:08', amt: '3,390,145.2449', v: 3390145.2449, tx: '0xd3c9…8ec4', txFull: '0xd3c9cb15bdf39e6b1244d75a8518034d4ad1a51c11e927a0740a6af2404d8ec4', block: 129291025 },
    { n: 7, date: '03 Dec 2026', time: '22:29', amt: '4,492,636.8179', v: 4492636.8179, tx: '0xe4cc…871f', txFull: '0xe4cc608ad2ecc86aadc98cd6d5bca224770be7217772a72f1433baa13dc1871f', block: 129338219 },
  ],
};
// Seeded ember field (shared by poster, square and motion). draw(ctx, w, h, t, intensity)
window.Embers = (function () {
  let s = 1337; const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const P = Array.from({ length: 170 }, () => ({ x: r(), y: r(), z: 0.35 + r() * 0.65, sp: 0.03 + r() * 0.07, sw: r() * 6.28, sz: 0.6 + r() * 2.1, hue: r() }));
  function draw(c, w, h, t, k = 1, area = { x0: 0, x1: 1 }) {
    c.clearRect(0, 0, w, h);
    c.globalCompositeOperation = 'lighter';
    for (const p of P) {
      const life = (p.y + t * p.sp) % 1;              // 0 at bottom, 1 at top
      const y = h * (1.02 - life * 0.75);
      const x = w * (area.x0 + (area.x1 - area.x0) * p.x) + Math.sin(p.sw + t * 1.3 + life * 5) * 14 * p.z;
      const a = Math.sin(Math.PI * life) * (1 - life) * 0.95 * k * p.z;
      if (a <= 0.01) continue;
      const rad = p.sz * p.z * (1.2 - life * 0.6);
      const col = p.hue < 0.55 ? '255,92,48' : p.hue < 0.85 ? '255,150,70' : '255,214,140';
      const g = c.createRadialGradient(x, y, 0, x, y, rad * 5);
      g.addColorStop(0, `rgba(${col},${a})`); g.addColorStop(0.25, `rgba(${col},${a * 0.45})`); g.addColorStop(1, `rgba(${col},0)`);
      c.fillStyle = g; c.beginPath(); c.arc(x, y, rad * 5, 0, 6.283); c.fill();
    }
    c.globalCompositeOperation = 'source-over';
  }
  return { draw };
})();
window.LOGO = '<svg viewBox="0 0 40 40"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".45" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient></defs><g fill="url(#lg)"><g transform="translate(0 -1.2)"><g transform="rotate(8 20 20)"><path d="M10 4V30.5H25Z"/><path d="M14.6 8.4 28.4 30.5H33Z"/></g><path d="M5 34.2h30l-2.6 3H7.6Z"/></g></g></svg>';
// Fill the static numbers in the pages from window.BURN (runs after the body, before page scripts).
(function () {
  const B = window.BURN;
  document.querySelectorAll('[data-b]').forEach(e => { e.textContent = B[e.dataset.b]; });
  document.querySelectorAll('.meter .fill').forEach(e => { e.style.width = B.pct + '%'; });
  document.querySelectorAll('.meter .tick').forEach(e => { e.style.left = `calc(${B.pct}% - 1px)`; });
})();
