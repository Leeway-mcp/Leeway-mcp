// Leeway owner signing page (0.8 on-chain limits). Static: no backend, no analytics, nothing leaves the
// browser except what your own wallet sends. The permission comes from the URL fragment that
// `leeway-mcp onchain-limits init` prints (a fragment is never sent to the web server).
//
// It rebuilds the EIP-712 SpendPermission from the fragment, recomputes its hash here (keccak-256 below,
// no library), shows it in plain words, connects YOUR wallet (EIP-6963 / injected EIP-1193 providers, or
// the Base Account SDK for passkey wallets, self-hosted on this site and loaded on demand with SRI), asks it to
// sign the typed data, and shows the signature to paste back: `leeway-mcp onchain-limits store-signature`.
// With action=revoke it asks your wallet to call SpendPermissionManager.revoke(permission) instead.
(function () {
  'use strict';
  var MANAGER = '0xf85210B21cC50302F477BA56686d2019dC9b67Ad';
  var CHAINS = {
    84532: { name: 'Base Sepolia (testnet)', short: 'Base Sepolia', testnet: true, usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', explorer: 'https://sepolia.basescan.org', rpc: 'https://sepolia.base.org' },
    8453: { name: 'Base', short: 'Base', testnet: false, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', explorer: 'https://basescan.org', rpc: 'https://mainnet.base.org' },
  };
  // Base Account SDK (passkey wallets without a browser extension): @base-org/account 2.6.0 from npm, served
  // from this site (no CDN), with subresource integrity. Provenance: server/scripts/vendor-base-account.mjs
  var BASE_SDK = { src: '/vendor/base-account-2.6.0.min.js', version: '2.6.0', integrity: 'sha384-DNBwtXm4do92aT9ti14+PEDNkrikClcyGA7x7UolT2UoB0+wSKTqs6jBSH837C9H' };

  /* ---------------- keccak-256 (Keccak-f[1600], 64-bit lanes as BigInt) ---------------- */
  var RC = ['0x1', '0x8082', '0x800000000000808a', '0x8000000080008000', '0x808b', '0x80000001', '0x8000000080008081', '0x8000000000008009', '0x8a', '0x88', '0x80008009', '0x8000000a', '0x8000808b', '0x800000000000008b', '0x8000000000008089', '0x8000000000008003', '0x8000000000008002', '0x8000000000000080', '0x800a', '0x800000008000000a', '0x8000000080008081', '0x8000000000008080', '0x80000001', '0x8000000080008008'].map(function (h) { return BigInt(h); });
  var ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14]; // index x + 5y
  var M64 = (1n << 64n) - 1n;
  var rotl = function (v, n) { n = BigInt(n); return n === 0n ? v : ((v << n) | (v >> (64n - n))) & M64; };
  function keccakF(s) {
    var C = new Array(5), B = new Array(25);
    for (var r = 0; r < 24; r++) {
      for (var x = 0; x < 5; x++) C[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
      for (x = 0; x < 5; x++) { var D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (var y = 0; y < 25; y += 5) s[x + y] ^= D; }
      for (x = 0; x < 5; x++) for (y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
      for (y = 0; y < 25; y += 5) for (x = 0; x < 5; x++) s[x + y] = B[x + y] ^ (~B[(x + 1) % 5 + y] & M64 & B[(x + 2) % 5 + y]);
      s[0] ^= RC[r];
    }
  }
  function keccak256(bytes) {
    var rate = 136, s = new Array(25).fill(0n);
    var padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
    padded.set(bytes); padded[bytes.length] ^= 0x01; padded[padded.length - 1] ^= 0x80;
    for (var off = 0; off < padded.length; off += rate) {
      for (var i = 0; i < rate / 8; i++) { var lane = 0n; for (var b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b]); s[i] ^= lane; }
      keccakF(s);
    }
    var out = new Uint8Array(32);
    for (i = 0; i < 4; i++) for (b = 0; b < 8; b++) out[i * 8 + b] = Number((s[i] >> BigInt(8 * b)) & 0xffn);
    return out;
  }

  /* ---------------- bytes / ABI helpers ---------------- */
  var hex = function (u8) { return '0x' + Array.from(u8, function (b) { return b.toString(16).padStart(2, '0'); }).join(''); };
  var unhex = function (h) { h = h.replace(/^0x/, ''); var u = new Uint8Array(h.length / 2); for (var i = 0; i < u.length; i++) u[i] = parseInt(h.substr(i * 2, 2), 16); return u; };
  var utf8 = function (s) { return new TextEncoder().encode(s); };
  var concat = function (parts) { var n = parts.reduce(function (a, p) { return a + p.length; }, 0), u = new Uint8Array(n), o = 0; parts.forEach(function (p) { u.set(p, o); o += p.length; }); return u; };
  var word = function (v) { return unhex(BigInt(v).toString(16).padStart(64, '0')); };
  var addrWord = function (a) { return unhex(a.slice(2).toLowerCase().padStart(64, '0')); };
  var k = function (x) { return keccak256(typeof x === 'string' ? utf8(x) : x); };

  var TYPE = 'SpendPermission(address account,address spender,address token,uint160 allowance,uint48 period,uint48 start,uint48 end,uint256 salt,bytes extraData)';
  var DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
  function digest(p, chainId) {
    var ds = k(concat([k(DOMAIN_TYPE), k('Spend Permission Manager'), k('1'), word(chainId), addrWord(MANAGER)]));
    var sh = k(concat([k(TYPE), addrWord(p.account), addrWord(p.spender), addrWord(p.token), word(p.allowance), word(p.period), word(p.start), word(p.end), word(p.salt), k(unhex(p.extraData))]));
    return hex(k(concat([new Uint8Array([0x19, 0x01]), ds, sh])));
  }
  function typedData(p, chainId) {
    return {
      types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
        SpendPermission: [{ name: 'account', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'token', type: 'address' }, { name: 'allowance', type: 'uint160' }, { name: 'period', type: 'uint48' }, { name: 'start', type: 'uint48' }, { name: 'end', type: 'uint48' }, { name: 'salt', type: 'uint256' }, { name: 'extraData', type: 'bytes' }] },
      domain: { name: 'Spend Permission Manager', version: '1', chainId: chainId, verifyingContract: MANAGER },
      primaryType: 'SpendPermission',
      message: { account: p.account, spender: p.spender, token: p.token, allowance: p.allowance.toString(), period: Number(p.period), start: Number(p.start), end: Number(p.end), salt: p.salt.toString(), extraData: p.extraData },
    };
  }
  // revoke((address,address,address,uint160,uint48,uint48,uint48,uint256,bytes)): one dynamic tuple argument
  function revokeCalldata(p) {
    var data = unhex(p.extraData), padLen = Math.ceil(data.length / 32) * 32, body = new Uint8Array(padLen); body.set(data);
    return hex(concat([unhex('78792f76'), word(32), addrWord(p.account), addrWord(p.spender), addrWord(p.token), word(p.allowance), word(p.period), word(p.start), word(p.end), word(p.salt), word(9 * 32), word(data.length), body]));
  }

  /* ---------------- the permission from the fragment ---------------- */
  var ADDR = /^0x[0-9a-fA-F]{40}$/, UINT = /^\d{1,78}$/, HASH = /^0x[0-9a-f]{64}$/;
  // the widths of the SpendPermission fields (uint160 allowance, uint48 period / start / end, uint256 salt): a value
  // outside them would be hashed and shown as one number and signed (or refused by the wallet) as another
  var MAX = { allowance: (1n << 160n) - 1n, period: (1n << 48n) - 1n, start: (1n << 48n) - 1n, end: (1n << 48n) - 1n, salt: (1n << 256n) - 1n };
  var USDC_DECIMALS = 6;
  function parse() {
    var q = new URLSearchParams(location.hash.replace(/^#/, ''));
    if (!q.get('account')) return { empty: true };
    var errs = [];
    var get = function (key, re) { var v = (q.get(key) || '').trim(); if (!re.test(v)) errs.push(key); return v; };
    var p = { account: get('account', ADDR), spender: get('spender', ADDR), token: get('token', ADDR), allowance: get('allowance', UINT), period: get('period', UINT), start: get('start', UINT), end: get('end', UINT), salt: get('salt', UINT), extraData: (q.get('extraData') || '0x').trim() };
    if (p.extraData.length % 2 || !/^0x[0-9a-fA-F]*$/.test(p.extraData)) errs.push('extraData'); // no repeated group: linear on any input
    var chainId = Number(q.get('chainId'));
    if (!CHAINS[chainId]) errs.push('chainId');
    if (errs.length) return { error: 'The link is damaged or incomplete (' + errs.join(', ') + '). Copy it again from the terminal.' };
    p.allowance = BigInt(p.allowance); p.period = BigInt(p.period); p.start = BigInt(p.start); p.end = BigInt(p.end); p.salt = BigInt(p.salt);
    Object.keys(MAX).forEach(function (key) { if (p[key] > MAX[key]) errs.push(key + ' (out of range)'); });
    if (errs.length) return { error: 'The link is damaged or incomplete (' + errs.join(', ') + '). Copy it again from the terminal.' };
    var problems = [];
    if (p.allowance === 0n || p.period === 0n || p.start >= p.end) problems.push('the permission is not valid (zero allowance or period, or it ends before it starts)');
    if (p.account.toLowerCase() === p.spender.toLowerCase()) problems.push('the agent and your wallet are the same address');
    var known = CHAINS[chainId].usdc.toLowerCase() === p.token.toLowerCase();
    if (!known) problems.push('the token is not USDC on ' + CHAINS[chainId].short + ': Leeway only asks for USDC');
    if (p.extraData !== '0x') problems.push('extraData is not empty');
    // the amounts are shown in USDC's own 6 decimals, never in a number the link carries: "decimals" is not part of the
    // signed permission or its hash, so a changed link could show 100,000 USDC a day as 0.0000001 (round 1, report 18)
    var dec = q.get('decimals');
    if (dec != null && dec.trim() !== String(USDC_DECIMALS)) problems.push('the link says the token has ' + dec.trim().slice(0, 12) + ' decimals, but USDC has ' + USDC_DECIMALS + ': the link was changed');
    // the hash is required: leeway-mcp always puts it in the link, so a link without one was cut or changed
    var linkHash = (q.get('hash') || '').trim().toLowerCase();
    if (!linkHash) problems.push('the link has no hash: leeway-mcp always adds one, so the link was cut or changed. Copy it again from the terminal');
    else if (!HASH.test(linkHash)) problems.push('the hash in the link is not a 32-byte hash: the link was changed');
    return { p: p, chainId: chainId, action: q.get('action') === 'revoke' ? 'revoke' : 'sign', linkHash: linkHash, decimals: USDC_DECIMALS, problems: problems };
  }

  /* ---------------- formatting ---------------- */
  var fmtUnits = function (v, d) { var s = v.toString().padStart(d + 1, '0'), i = s.slice(0, -d), f = s.slice(-d).replace(/0+$/, ''); return (i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')) + (f ? '.' + f : ''); };
  var when = function (t) { return new Date(Number(t) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; };
  var per = function (s) { s = Number(s); return s === 86400 ? 'per day' : s === 3600 ? 'per hour' : s === 604800 ? 'per week' : s % 86400 === 0 ? 'every ' + s / 86400 + ' days' : s % 3600 === 0 ? 'every ' + s / 3600 + ' hours' : 'every ' + s + ' seconds'; };
  var span = function (s) { s = Number(s); var d = Math.floor(s / 86400), h = Math.round((s % 86400) / 3600); return d ? d + ' day' + (d > 1 ? 's' : '') + (h ? ' ' + h + 'h' : '') : h + ' hour' + (h === 1 ? '' : 's'); };
  var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var $ = function (id) { return document.getElementById(id); };

  /* ---------------- wallets ---------------- */
  var wallets = [], chosen = null, account = null, state;
  window.addEventListener('eip6963:announceProvider', function (e) {
    var d = e.detail;
    if (!d || !d.info || !d.provider || wallets.some(function (w) { return w.info.uuid === d.info.uuid; })) return;
    wallets.push(d); renderWallets();
  });
  function renderWallets() {
    var box = $('wallets'); if (!box) return;
    var list = wallets.slice();
    if (!list.length && window.ethereum) list.push({ info: { uuid: 'injected', name: 'Browser wallet', icon: '' }, provider: window.ethereum });
    box.innerHTML = '';
    list.forEach(function (w) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'pm-wallet';
      if (w.info.icon && /^data:image\//.test(w.info.icon)) { var img = document.createElement('img'); img.src = w.info.icon; img.alt = ''; b.appendChild(img); }
      b.appendChild(document.createTextNode(w.info.name || 'Wallet'));
      b.addEventListener('click', function () { connect(w.provider, w.info.name); });
      b.disabled = Boolean(state && state.blocked);
      box.appendChild(b);
    });
    var sdk = document.createElement('button');
    sdk.type = 'button'; sdk.className = 'pm-wallet pm-wallet--sdk';
    sdk.textContent = 'Base Account / Coinbase Smart Wallet (passkey)';
    sdk.title = 'Loads the Base Account SDK ' + BASE_SDK.version + ' from this site (pinned version, integrity-checked)';
    sdk.addEventListener('click', connectBaseAccount);
    sdk.disabled = Boolean(state && state.blocked);
    box.appendChild(sdk);
  }
  function loadScript(src, integrity) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.integrity = integrity; s.referrerPolicy = 'no-referrer';
      s.onload = resolve; s.onerror = function () { reject(new Error('could not load the Base Account SDK (blocked or changed)')); };
      document.head.appendChild(s);
    });
  }
  function connectBaseAccount() {
    status('Loading the Base Account SDK…');
    (window.createBaseAccountSDK ? Promise.resolve() : loadScript(BASE_SDK.src, BASE_SDK.integrity)).then(function () {
      var sdk = window.createBaseAccountSDK({ appName: 'Leeway', appChainIds: [state.chainId] });
      return connect(sdk.getProvider(), 'Base Account');
    }).catch(fail);
  }
  function connect(provider, name) {
    chosen = provider;
    status('Asking ' + name + ' for your address…');
    return provider.request({ method: 'eth_requestAccounts' }).then(function (accs) {
      account = (accs && accs[0]) || null;
      if (!account) throw new Error('the wallet returned no address');
      $('connected').textContent = name + ' · ' + account;
      if (account.toLowerCase() !== state.p.account.toLowerCase()) {
        $('act').disabled = true;
        throw new Error('This wallet is ' + account + ', but the permission is for ' + state.p.account + '. Connect the wallet that holds the funds (your smart wallet).');
      }
      return provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x' + state.chainId.toString(16) }] }).catch(function () { /* the wallet may sign for any chain, or ask itself */ });
    }).then(function () {
      if (account && account.toLowerCase() === state.p.account.toLowerCase()) { $('act').disabled = false; status('Connected. Read the permission above, then ' + (state.action === 'revoke' ? 'revoke it.' : 'sign it.')); }
    }).catch(fail);
  }
  function sign() {
    if (!chosen || !account) return;
    $('act').disabled = true;
    status('Check the request in your wallet: it must show “Spend Permission Manager” and the same numbers as this page.');
    chosen.request({ method: 'eth_signTypedData_v4', params: [account, JSON.stringify(typedData(state.p, state.chainId))] }).then(function (sig) {
      if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]+$/.test(sig)) throw new Error('the wallet returned no signature');
      $('sig').value = sig;
      $('cmd').textContent = 'leeway-mcp onchain-limits store-signature ' + sig;
      $('result').hidden = false;
      status('Signed. Copy the command below and run it on the machine where Leeway runs. Leeway checks the signature before it stores it.');
      $('act').disabled = false;
    }).catch(function (e) { $('act').disabled = false; fail(e); });
  }
  function revoke() {
    if (!chosen || !account) return;
    $('act').disabled = true;
    status('Confirm the transaction in your wallet. It calls revoke on the Spend Permission Manager from your wallet.');
    chosen.request({ method: 'eth_sendTransaction', params: [{ from: account, to: MANAGER, value: '0x0', data: revokeCalldata(state.p) }] }).then(function (tx) {
      $('sig').value = tx;
      $('cmd').textContent = CHAINS[state.chainId].explorer + '/tx/' + tx;
      $('result').hidden = false;
      status('Revoke sent. Once it is confirmed the agent cannot pull anything with this permission any more. Check: leeway-mcp onchain-limits status');
    }).catch(function (e) { $('act').disabled = false; fail(e); });
  }
  function status(t) { var s = $('status'); s.className = 'pm-status'; s.textContent = t; }
  function fail(e) { var s = $('status'); s.className = 'pm-status pm-status--bad'; s.textContent = (e && (e.message || e.reason)) || String(e); }

  /* ---------------- render ---------------- */
  function render() {
    state = parse();
    var app = $('app');
    if (state.empty) { app.innerHTML = '<div class="pm-card"><h2>No permission in this link</h2><p>Open this page with the link that <code>leeway-mcp onchain-limits init</code> (or <code>renew</code>, or <code>revoke</code>) prints. The permission travels in the part after <code>#</code>, which never reaches a server.</p></div>'; return; }
    if (state.error) { app.innerHTML = '<div class="pm-card pm-card--bad"><h2>Damaged link</h2><p>' + esc(state.error) + '</p></div>'; return; }
    var p = state.p, c = CHAINS[state.chainId], d = state.decimals;
    var amount = fmtUnits(p.allowance, d) + ' USDC';
    var periods = (p.end - p.start + p.period - 1n) / p.period;
    var local = digest(p, state.chainId);
    var hashOk = state.linkHash === local;
    var revoking = state.action === 'revoke';
    var bad = state.problems.concat(hashOk || !HASH.test(state.linkHash) ? [] : ['the hash in the link does not match the permission: the link was changed']);
    document.title = (revoking ? 'Revoke' : 'Sign') + ' agent spend limit | Leeway';
    $('h1').textContent = revoking ? 'Revoke your agent’s spend permission' : 'Sign your agent’s spend limit';
    app.innerHTML =
      '<div class="pm-card">' +
        '<p class="pm-lead">' + (revoking ? 'Stop agent ' : 'Agent ') + '<code class="pm-addr">' + esc(p.spender) + '</code>' + (revoking ? ' from taking' : ' may take') + ' up to <b>' + esc(amount) + ' ' + esc(per(p.period)) + '</b> from your wallet <code class="pm-addr">' + esc(p.account) + '</code> on <b>' + esc(c.name) + '</b>.</p>' +
        (c.testnet ? '' : '<p class="pm-main">Base mainnet: real funds.</p>') +
        '<dl class="pm-kv">' +
          '<dt>Valid</dt><dd>' + esc(when(p.start)) + ' → ' + esc(when(p.end)) + ' (' + esc(span(p.end - p.start)) + ')</dd>' +
          '<dt>Resets</dt><dd>' + esc(per(p.period)) + ', from ' + esc(when(p.start)) + '</dd>' +
          '<dt>Worst case</dt><dd>' + esc(fmtUnits(p.allowance * periods, d)) + ' USDC over the whole term, if the agent key leaks and you do not revoke</dd>' +
          '<dt>Token</dt><dd><code class="pm-addr">' + esc(p.token) + '</code> (USDC)</dd>' +
          '<dt>Contract</dt><dd><code class="pm-addr">' + esc(MANAGER) + '</code> Coinbase Spend Permission Manager</dd>' +
          '<dt>Hash</dt><dd><code class="pm-addr">' + esc(local) + '</code> ' + (state.linkHash ? (hashOk ? '<span class="pm-ok">matches the link</span>' : '<span class="pm-bad">does not match the link</span>') : '') + '</dd>' +
        '</dl>' +
        (revoking ? '' : '<ul class="pm-facts"><li>The agent can only move this USDC to itself, at most this much per period, and nothing after the end date.</li><li>It cannot touch other tokens, call anything else from your wallet, or change this permission.</li><li>Payments above what is left go to you for approval in Telegram or the CLI; the agent cannot raise this limit.</li><li>You can revoke at any time: <code>leeway-mcp onchain-limits revoke</code>.</li></ul>') +
        (bad.length ? '<div class="pm-problems"><b>Do not ' + (revoking ? 'continue' : 'sign') + ':</b><ul>' + bad.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' : '') +
      '</div>' +
      '<div class="pm-card">' +
        '<h2>1 · Connect the wallet that holds the funds</h2>' +
        '<div class="pm-wallets" id="wallets"></div>' +
        '<p class="pm-dim" id="connected">Not connected.</p>' +
        '<h2>2 · ' + (revoking ? 'Revoke' : 'Sign') + '</h2>' +
        '<button type="button" class="btn btn--gold pm-act" id="act" disabled>' + (revoking ? 'Revoke the permission' : 'Sign the permission') + '</button>' +
        '<p class="pm-status" id="status" role="status" aria-live="polite">' + (bad.length ? '' : 'Choose your wallet above.') + '</p>' +
        '<div id="result" hidden>' +
          '<label class="pm-dim" for="sig">' + (revoking ? 'Transaction' : 'Signature') + '</label>' +
          '<textarea id="sig" readonly rows="3" spellcheck="false"></textarea>' +
          '<p class="pm-dim">' + (revoking ? 'Explorer' : 'Run this where Leeway runs:') + '</p>' +
          '<pre class="pm-cmd"><code id="cmd"></code></pre>' +
          '<button type="button" class="btn btn--ghost" id="copy">Copy</button>' +
        '</div>' +
      '</div>' +
      '<details class="pm-card pm-raw"><summary>What your wallet will be asked to ' + (revoking ? 'send' : 'sign') + '</summary><pre id="raw"></pre></details>';
    $('raw').textContent = revoking ? JSON.stringify({ from: p.account, to: MANAGER, value: '0x0', data: revokeCalldata(p) }, null, 2) : JSON.stringify(typedData(p, state.chainId), null, 2);
    state.blocked = bad.length > 0; // wallets that announce later stay disabled too
    renderWallets();
    $('act').addEventListener('click', revoking ? revoke : sign);
    $('copy').addEventListener('click', function () {
      var t = $('cmd').textContent;
      (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { $('copy').textContent = 'Copied'; }, function () { var ta = $('sig'); ta.value = t; ta.select(); document.execCommand && document.execCommand('copy'); $('copy').textContent = 'Copied'; });
    });
  }

  // for the page test (and anyone checking): the hash and calldata this page computes
  window.leewayPermit = { keccak256: function (s) { return hex(keccak256(utf8(s))); }, digest: function () { return state && state.p ? digest(state.p, state.chainId) : null; }, revokeCalldata: function () { return state && state.p ? revokeCalldata(state.p) : null; }, typedData: function () { return state && state.p ? typedData(state.p, state.chainId) : null; } };
  window.addEventListener('hashchange', render);
  render();
  window.dispatchEvent(new Event('eip6963:requestProvider'));
})();
