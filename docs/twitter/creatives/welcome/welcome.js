// Leeway "Welcome aboard" boarding pass. One DOM, three formats (body class f-16x9 / f-1x1 / f-4x5).
// Every value on the pass traces to the repo: README.md, docs/ROADMAP.md, site/token/burns.json.
(function () {
  const CONTRACT = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986'; // README License line, burns.json "token"
  let _m = 0;
  const markSvg = () => { const id = 'mg' + (_m++); return MARK.replace(/id="mg"/, `id="${id}"`).replace('url(#mg)', `url(#${id})`); };
  const MARK = '<svg viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="mg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".45" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient></defs><g fill="url(#mg)"><g transform="translate(0 -1.2)"><g transform="rotate(8 20 20)"><path d="M10 4V30.5H25Z"/><path d="M14.6 8.4 28.4 30.5H33Z"/></g><path d="M5 34.2h30l-2.6 3H7.6Z"/></g></g></svg>';
  const MARK_INK = '<svg viewBox="0 0 40 40" aria-hidden="true"><g fill="currentColor"><g transform="translate(0 -1.2)"><g transform="rotate(8 20 20)"><path d="M10 4V30.5H25Z"/><path d="M14.6 8.4 28.4 30.5H33Z"/></g><path d="M5 34.2h30l-2.6 3H7.6Z"/></g></g></svg>';

  // Barcode drawn from the real contract address: each hex nibble -> bar + gap widths.
  function barcode() {
    const hex = CONTRACT.slice(2);
    let x = 0, rects = '';
    const bar = (w) => { rects += `<rect x="${x}" y="0" width="${w}" height="100"/>`; x += w; };
    bar(2); x += 2; bar(2); x += 3;
    for (const ch of hex) {
      const v = parseInt(ch, 16);
      bar(1 + (v & 3)); x += 1 + ((v >> 2) & 1) * 2;
      if (v & 8) { bar(1); x += 2; }
    }
    bar(2); x += 2; bar(3);
    return `<svg class="bars" viewBox="0 0 ${x} 100" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>`;
  }

  // Round ink stamp with text on a circle.
  const STAMP = `<svg class="stamp" viewBox="0 0 200 200" aria-hidden="true">
    <defs><path id="sc" d="M100,100 m-74,0 a74,74 0 1,1 148,0 a74,74 0 1,1 -148,0"/></defs>
    <circle cx="100" cy="100" r="94" fill="none" stroke="currentColor" stroke-width="3"/>
    <circle cx="100" cy="100" r="58" fill="none" stroke="currentColor" stroke-width="1.6"/>
    <text font-family="JetBrains Mono" font-size="15.5" font-weight="600" letter-spacing="3.1" fill="currentColor">
      <textPath href="#sc">CREW · WELCOME ABOARD · LEEWAY · OPEN SOURCE ·</textPath></text>
    <g transform="translate(70 66) scale(1.5)" color="currentColor">${MARK_INK.replace('<svg ', '<svg width="40" height="40" ')}</g>
  </svg>`;

  const field = (k, v, cls = '') => `<div class="f ${cls}"><div class="k">${k}</div><div class="v">${v}</div></div>`;

  const steps = [
    ['Read the docs', 'leeway.icu/docs.html'],
    ['Try the playground', 'leeway.icu/#playground'],
    ['Install Leeway Guard', 'leeway.icu/#guard'],
    ['Check the burn ledger', 'leeway.icu/#burns'],
    ['Follow the roadmap', 'leeway.icu/#roadmap'],
  ];

  const html = `
  <div class="bg"><div class="beam"></div><div class="horizon"></div><canvas id="stars"></canvas></div>
  <header class="top">
    <div class="logo">${markSvg()}<span>LEEWAY</span></div>
    <div class="chip"><i></i>CREW MANIFEST · NEW MEMBER</div>
  </header>
  <div class="shadow"><article class="pass">
    <section class="main">
      ${STAMP}
      <div class="phead">
        <div class="brand">${markSvg()}<span>LEEWAY</span></div>
        <div class="kind">BOARDING PASS <b>·</b> CREW</div>
      </div>
      <h1><span class="w">Welcome</span> <span class="a">aboard.</span></h1>
      <p class="tag">Give your agents leeway, not a private key.</p>
      <p class="what">Open-source MCP server for AI agents, plus <b>Leeway Guard</b>, a browser extension that shows what you sign.</p>
      <div class="grid">
        ${field('Board with', '<code>npx -y leeway-mcp</code>', 'span2 cmd')}
        ${field('Cargo', '25 MCP tools')}
        ${field('License', 'MIT')}
        ${field('Guard', 'Chrome · Firefox')}
        ${field('Token', '$LEEWAY')}
        ${field('Port', 'Pons · Robinhood Chain', 'span2')}
        ${field('Contract', `<code>${CONTRACT}</code>`, 'span3 addr')}
        ${field('Burned', '33.7M · <em>3.37%</em>')}
      </div>
      <div class="foot">
        ${barcode()}
        <div class="fcap"><span>$LEEWAY · CHAIN 4663 · SUPPLY 1,000,000,000</span><span>7 BURNS · SENT TO 0x…dEaD</span></div>
      </div>
    </section>
    <section class="stub">
      ${STAMP}
      <div class="shead"><span class="k">START HERE</span><span class="sub">Your first watch</span></div>
      <ol class="steps">
        ${steps.map((s, i) => `<li><span class="box">0${i + 1}</span><div><b>${s[0]}</b><small>${s[1]}</small></div></li>`).join('')}
      </ol>
      <div class="links">
        <div><span class="k">WEB</span>leeway.icu</div>
        <div><span class="k">X</span>@Leewayicu</div>
        <div><span class="k">TG</span>t.me/leewaymcp</div>
        <div><span class="k">GIT</span>Leeway-mcp/Leeway-mcp</div>
      </div>
    </section>
  </article></div>
  <footer class="bottom">MIT open source · Not financial advice · The team never DMs first and never asks for keys</footer>`;

  document.getElementById('c').innerHTML = html;

  // Deterministic star field.
  const cv = document.getElementById('stars');
  const W = cv.clientWidth, H = cv.clientHeight, d = 2;
  cv.width = W * d; cv.height = H * d;
  const g = cv.getContext('2d'); g.scale(d, d);
  let s = 7;
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 260; i++) {
    const x = r() * W, y = r() * H * 0.66, a = 0.15 + r() * 0.55, z = r() < 0.06 ? 1.6 : 0.5 + r() * 0.7;
    g.fillStyle = r() < 0.2 ? `rgba(255,226,160,${a})` : `rgba(220,226,255,${a})`;
    g.beginPath(); g.arc(x, y, z, 0, 7); g.fill();
  }

  document.fonts.ready.then(() => requestAnimationFrame(() => { window.__ready = true; }));
})();
