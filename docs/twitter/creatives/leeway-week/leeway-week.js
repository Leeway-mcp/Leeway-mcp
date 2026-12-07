// Leeway Week creative: fills the template from window.LEEWAY_WEEK (the digest's "card" object) with textContent only,
// picks the square or wide layout from the viewport, shrinks a block's type when its text does not fit, then sets
// window.__ready for shot.js.
(function () {
  'use strict';
  var root = document.documentElement;
  root.classList.add(window.innerWidth / window.innerHeight > 1.3 ? 'wide' : 'sq');
  var D = window.LEEWAY_WEEK;
  var NS = 'http://www.w3.org/2000/svg';

  // The Drift mark (docs/twitter/creatives/brand/leeway-mark-gold.svg): two sails heeled 8 degrees over a hull.
  function mark() {
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 40 40');
    var defs = document.createElementNS(NS, 'defs');
    var lg = document.createElementNS(NS, 'linearGradient');
    lg.setAttribute('id', 'lwg'); lg.setAttribute('x1', '0'); lg.setAttribute('y1', '0'); lg.setAttribute('x2', '1'); lg.setAttribute('y2', '1');
    [['0', '#fff2c4'], ['.45', '#e7b94f'], ['1', '#8a5a17']].forEach(function (s) {
      var st = document.createElementNS(NS, 'stop'); st.setAttribute('offset', s[0]); st.setAttribute('stop-color', s[1]); lg.appendChild(st);
    });
    defs.appendChild(lg); svg.appendChild(defs);
    var g = document.createElementNS(NS, 'g'); g.setAttribute('fill', 'url(#lwg)');
    var lift = document.createElementNS(NS, 'g'); lift.setAttribute('transform', 'translate(0 -1.2)');
    var heel = document.createElementNS(NS, 'g'); heel.setAttribute('transform', 'rotate(8 20 20)');
    ['M10 4V30.5H25Z', 'M14.6 8.4 28.4 30.5H33Z'].forEach(function (d) { var p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); heel.appendChild(p); });
    var hull = document.createElementNS(NS, 'path'); hull.setAttribute('d', 'M5 34.2h30l-2.6 3H7.6Z');
    lift.appendChild(heel); lift.appendChild(hull); g.appendChild(lift); svg.appendChild(g);
    return svg;
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = String(text); return e; }
  function body(id) { return document.querySelector('#' + id + ' .body'); }

  var brand = document.getElementById('brand');
  brand.appendChild(mark()); brand.appendChild(el('span', null, 'LEEWAY'));

  if (!D) {
    document.getElementById('dates').textContent = 'No data: run render.mjs';
    window.__ready = true;
    return;
  }
  var wk = /^(\d{4})-W(\d{2})$/.exec(D.week || '');
  document.getElementById('chip').textContent = wk ? 'Week ' + Number(wk[2]) + ' · ' + wk[1] : (D.week || '');
  document.getElementById('no').textContent = D.number ? '#' + D.number : '';
  document.getElementById('dates').textContent = D.dates;
  document.getElementById('week').textContent = (D.week || '') + ' · UTC';

  // 01 Shipped: "Area · text" lines get the area as a small label
  var ul = el('ul', 'items');
  (D.shipped || []).forEach(function (s) {
    var li = el('li');
    var m = /^(Server|Guard|Site|Community|Docs) · (.*)$/.exec(s);
    if (m) { li.appendChild(el('em', null, m[1])); li.appendChild(document.createTextNode(m[2])); } else li.textContent = s;
    ul.appendChild(li);
  });
  body('c-shipped').appendChild(ul);

  // 02 Burned
  var b = body('c-burned');
  if (D.burned) {
    var big = el('div', 'big gold', D.burned.weekCount ? D.burned.weekTokens : '0');
    big.appendChild(el('small', null, '$LEEWAY'));
    b.appendChild(big);
    b.appendChild(el('div', 'sub', D.burned.weekCount ? 'burned this week in ' + D.burned.weekCount + (D.burned.weekCount === 1 ? ' burn' : ' burns') : 'no burns this week' + (D.burned.covered ? '' : ' so far')));
    var tot = el('div', 'sub');
    tot.appendChild(document.createTextNode('Running total '));
    tot.appendChild(el('b', null, D.burned.totalTokens));
    tot.appendChild(document.createTextNode(' · ' + D.burned.count + ' burns'));
    b.appendChild(tot);
    var pct = parseFloat(D.burned.pct);
    var meter = el('div', 'meter'); var fill = el('span'); fill.style.width = Math.max(0, Math.min(100, pct)) + '%'; meter.appendChild(fill); b.appendChild(meter);
    var ml = el('div', 'meter-l'); ml.appendChild(el('span', null, D.burned.pct + ' of supply')); ml.appendChild(el('span', null, D.burned.snapshot ? 'on-chain · ' + D.burned.snapshot : 'on-chain'));
    b.appendChild(ml);
  } else {
    b.appendChild(el('div', 'sub', 'No burn snapshot in the repo this week.'));
  }

  // 03 Break Leeway
  var k = body('c-break'), bl = D.breakLeeway || {};
  var st = bl.status === 'open' ? 'open' : bl.status === 'soon' ? 'soon' : '';
  var pill = el('span', 'pill ' + st); pill.appendChild(el('i')); pill.appendChild(el('span', null, (bl.label || '').split(' · ')[0]));
  k.appendChild(pill);
  k.appendChild(el('div', 'bl-h', bl.headline || ''));
  if (bl.top && bl.top.length) {
    var board = el('div', 'board');
    bl.top.forEach(function (r) { var row = el('div'); var l = el('span'); l.appendChild(el('b', null, '#' + r.rank)); l.appendChild(document.createTextNode(r.handle)); row.appendChild(l); row.appendChild(el('span', null, r.points + ' pts')); board.appendChild(row); });
    k.appendChild(board);
  } else if (bl.detail) k.appendChild(el('div', 'bl-d', bl.detail));

  // 04 Next
  var ol = el('ol', 'next');
  (D.next || []).forEach(function (n) { ol.appendChild(el('li', null, n)); });
  body('c-next').appendChild(ol);

  // footer: public metrics (unknown values are left out by the digest)
  var stats = document.getElementById('stats');
  (D.metrics || []).forEach(function (m) { var s = el('div', 'stat'); s.appendChild(el('b', null, m.value)); s.appendChild(el('span', null, m.label)); stats.appendChild(s); });

  // every block starts at the largest type and shrinks until its text fits, so thin and busy weeks both fill the cards
  function fit() {
    var max = root.classList.contains('wide') ? 30 : 32;
    Array.prototype.forEach.call(document.querySelectorAll('.card .body'), function (bd) {
      var size = max; bd.style.fontSize = size + 'px';
      while (bd.scrollHeight > bd.clientHeight + 1 && size > 12) { size -= 0.5; bd.style.fontSize = size + 'px'; }
      var big = bd.querySelector('.big');
      while (big && big.scrollWidth > bd.clientWidth + 1 && size > 12) { size -= 0.5; bd.style.fontSize = size + 'px'; }
    });
  }
  var done = function () { fit(); window.__ready = true; };
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(done, done); else setTimeout(done, 800);
})();
