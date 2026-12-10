// Leeway Crew Pass: link a wallet (leeway.icu/crew/join.html?c=CODE, the one-time link from @LeewayProBot).
// Talks only to the browser wallet (EIP-6963 discovery, window.ethereum as a fallback) and to /api/crew on this site.
// The only wallet requests are eth_requestAccounts and personal_sign of the sign-in message: never a transaction,
// never an approval. No external scripts; every text from the server or a wallet is set with textContent.
// Before any wallet is touched, the page checks the join code (GET /api/crew/status) and shows the Telegram account the
// wallet would be linked to, so a forwarded link is visible as someone else's.
const $ = (id) => document.getElementById(id);
const root = $('main');
const API = (root?.dataset.api || '/api/crew').replace(/\/+$/, '');
const CODE_RE = /^[A-Za-z0-9_-]{24}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ICON_RE = /^data:image\/(png|svg\+xml|webp|jpeg|gif);base64,[A-Za-z0-9+/=]+$/;
const KEY = 'leeway-crew-code';
const BOT = (document.querySelector('[data-crew="bot"]')?.textContent || '@LeewayProBot').trim();
const NEW_LINK = new Set(['bad_code', 'code_unknown', 'code_used', 'code_expired', 'code_replaced', 'too_many_nonces', 'closed']);
const AGAIN = new Set(['nonce_expired', 'nonce_used', 'nonce_unknown', 'message_mismatch', 'bad_signature', 'chain_unavailable']);

const state = { code: null, wallet: null, address: null, message: null, busy: false, expiresAt: null, clockOffset: 0 };
const JOIN_URL = 'https://leeway.icu/crew/join.html';

/** The code from ?c= (then removed from the address bar and kept for this tab only), or from this tab's storage. */
function readCode() {
  const u = new URL(location.href);
  const c = u.searchParams.get('c');
  if (c && CODE_RE.test(c)) {
    try { sessionStorage.setItem(KEY, c); } catch { /* storage blocked: the code stays in memory */ }
    u.searchParams.delete('c');
    try { history.replaceState(null, '', u.pathname + u.search + u.hash); } catch { /* ignore */ }
    return c;
  }
  let s = null;
  try { s = sessionStorage.getItem(KEY); } catch { /* ignore */ }
  return s && CODE_RE.test(s) ? s : null;
}

function show(kind, title, text = '', next = '') {
  const box = $('result');
  box.hidden = false;
  box.className = `cw-result is-${kind}`;
  $('resultTitle').textContent = title;
  $('resultText').textContent = text;
  $('resultNext').textContent = next;
  $('resultNext').hidden = !next;
}
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const duration = (ms) => { const m = Math.max(1, Math.ceil(ms / 60000)); const h = Math.floor(m / 60); return h ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`; };
const utc = (t) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
async function api(path, body) {
  let r;
  try {
    r = body === undefined
      ? await fetch(`${API}${path}`, { method: 'GET', credentials: 'omit', cache: 'no-store' })
      : await fetch(`${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'omit', cache: 'no-store' });
  } catch { throw new ApiError(0, 'network', 'Could not reach leeway.icu. Check your connection and try again.'); }
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  if (!r.ok || !j || j.ok === false) throw new ApiError(r.status, j?.error || 'http', j?.message || `The server answered ${r.status}. Please try again in a minute.`);
  return j;
}

function fail(e) {
  state.busy = false;
  setBusy(false);
  const code = e?.code;
  if (code === 4001 || code === 'ACTION_REJECTED') return show('err', 'Cancelled in your wallet.', 'Nothing was signed. You can try again.');
  if (code === -32002) return show('err', 'Your wallet already has a request open.', 'Open the wallet window and answer it, or close it and try again.');
  if (e instanceof ApiError) {
    const next = NEW_LINK.has(code) ? `Send /crew to ${BOT} for a new link.` : AGAIN.has(code) ? 'Reload this page to get a new sign-in message.' : code === 'rate_limited' ? 'Wait a minute, then try again.' : '';
    return show('err', 'Not linked.', e.message, next);
  }
  return show('err', 'Something went wrong.', String(e?.message || e).slice(0, 200), 'Reload this page and try again.');
}
function setBusy(on) {
  for (const b of document.querySelectorAll('.cw-wallet, #signBtn')) b.disabled = on;
}

/* ---------- wallets: EIP-6963 discovery, window.ethereum fallback ---------- */
const wallets = new Map();
function addWallet(d) {
  if (!d || !d.info || !d.provider || typeof d.provider.request !== 'function') return;
  const id = String(d.info.uuid || d.info.rdns || d.info.name || wallets.size);
  if (wallets.has(id)) return;
  wallets.set(id, { name: String(d.info.name || 'Wallet').slice(0, 40), icon: typeof d.info.icon === 'string' && ICON_RE.test(d.info.icon) ? d.info.icon : null, provider: d.provider });
  render();
}
function render() {
  const list = $('walletList');
  list.textContent = '';
  for (const [id, w] of wallets) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cw-wallet'; b.dataset.wallet = id;
    if (w.icon) { const img = document.createElement('img'); img.src = w.icon; img.alt = ''; b.append(img); }
    b.append(document.createTextNode(w.name));
    b.addEventListener('click', () => connect(w));
    list.append(b);
  }
  $('walletHint').textContent = wallets.size ? 'Pick the wallet that holds your $LEEWAY (on Robinhood Chain).' : 'Looking for wallets in this browser…';
}

async function connect(w) {
  if (state.busy) return;
  state.busy = true; setBusy(true);
  $('result').hidden = true;
  try {
    const accounts = await w.provider.request({ method: 'eth_requestAccounts' });
    const address = Array.isArray(accounts) ? accounts[0] : null;
    if (!ADDR_RE.test(String(address))) throw new Error('The wallet did not share an account.');
    const p = await api('/nonce', { code: state.code, address });
    if (typeof p.message !== 'string' || !p.message.startsWith('leeway.icu wants you to sign in with your Ethereum account:')) throw new Error('Unexpected sign-in message.');
    Object.assign(state, { wallet: w, address, message: p.message });
    $('addr').textContent = short(address);
    $('msg').textContent = p.message;
    $('stepSign').hidden = false;
    $('signBtn').focus();
  } catch (e) { return fail(e); }
  state.busy = false; setBusy(false);
}

const toHex = (s) => '0x' + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');

async function sign() {
  if (state.busy || !state.wallet || !state.message) return;
  state.busy = true; setBusy(true);
  try {
    const signature = await state.wallet.provider.request({ method: 'personal_sign', params: [toHex(state.message), state.address] });
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]*$/.test(signature)) throw new Error('The wallet sent no signature.');
    show('wait', 'Checking…', 'Verifying the signature and your holding on Robinhood Chain.');
    const r = await api('/link', { code: state.code, address: state.address, message: state.message, signature });
    try { sessionStorage.removeItem(KEY); } catch { /* ignore */ }
    $('stepSign').hidden = true; $('stepWallet').hidden = true;
    const p = r.pass || {};
    const title = r.already ? 'Wallet already linked.' : 'Wallet linked.';
    stopTimer();
    if (r.pendingMove) show('wait', 'Wallet linked, waiting for its notice period.', `${r.wallet} already backs another member's Crew Pass. It moves to your account on ${utc(r.pendingMove.effectiveAt)} unless that member keeps it, and it does not count for your pass until then.`, `${BOT} tells you when it moves. You can close this page.`);
    else if (p.state === 'active') show('ok', "You're crew.", `${r.wallet} is linked and your pass is active: crew perks are on. ${BOT} confirmed it in Telegram too.`, 'In the bot: /watch 0x… adds wallets to Wallet Watch, /status shows your pass.');
    else if (p.state === 'grace') show('wait', title, `${r.wallet} is linked. Your pass is in its grace period until ${utc(p.graceEnds)}.`, `/status in ${BOT} has the details.`);
    else if (r.chain === 'unavailable') show('wait', title, `${r.wallet} is linked. Robinhood Chain could not be read just now, so your holding is not checked yet.`, `${BOT} checks it again within the hour and tells you; /status in ${BOT} shows it too.`);
    else if (p.countdownMs !== null && p.countdownMs !== undefined) show('wait', title, `${r.wallet} is linked. Your pass becomes active in about ${duration(p.countdownMs)} if your linked wallets keep holding at least ${p.threshold} $LEEWAY together.`, `Nothing else to do: you can close this page. ${BOT} tells you when you are crew.`);
    else show('wait', title, `${r.wallet} is linked. To become crew, your linked wallets need at least ${p.threshold} $LEEWAY together for ${p.windowHours} hours in a row.`, `Link more wallets with /crew in ${BOT}; their balances add up.`);
  } catch (e) { return fail(e); }
  state.busy = false; setBusy(false);
}

/* ---------- the join code: checked first, shown with its account, copyable, with the time left ---------- */
let timer = null;
const stopTimer = () => { if (timer) clearInterval(timer); timer = null; $('timeLeft').textContent = ''; };
// The countdown runs on the server's clock (offset from /status), so a phone with a wrong clock shows the right time.
// It only informs: the server decides whether the link still works, so no step is hidden on this check alone.
function tick() {
  if (!state.expiresAt) return;
  const left = state.expiresAt - (Date.now() + state.clockOffset);
  if (left <= 0) { stopTimer(); $('timeLeft').textContent = `This link has probably expired (links work for 10 minutes). If signing fails, send /crew to ${BOT} for a new one.`; return; }
  $('timeLeft').textContent = `This link works for about ${duration(left)} more.`;
}
async function checkCode() {
  let st;
  try { st = await api(`/status?code=${encodeURIComponent(state.code)}`); } catch (e) {
    if (e instanceof ApiError && e.status === 404) { $('stepWallet').hidden = true; show('err', 'Not linked.', 'This join link is not valid any more (used, replaced by a newer one, or expired).', `Send /crew to ${BOT} for a new link.`); return false; }
    return true; // the check is a convenience: if it cannot run, the sign-in itself still checks everything
  }
  if (st.code?.used) { $('stepWallet').hidden = true; show('err', 'Not linked.', 'This join link was already used.', `Send /crew to ${BOT} for a new link, or /status to see your pass.`); return false; }
  // A @username is shown as is. An account without one is shown by its numeric id (a first name is only a hint, never
  // in @-form), with a pointer to /myid: anyone can pick any first name.
  const label = st.account?.label;
  const id = /^\d{1,20}$/.test(String(st.account?.id ?? '')) ? String(st.account.id) : '';
  if (st.account?.username !== false && /^@[A-Za-z0-9_]{4,32}$/.test(String(label || ''))) {
    $('accountLabel').textContent = label;
    $('accountId').hidden = true;
  } else {
    $('accountLabel').textContent = id ? `with the id ${id}` : 'that asked the bot for this link';
    $('accountId').textContent = `This account has no @username${label ? ` (its first name reads "${String(label).replace(/^[@\uFF20\uFE6B\s]+/u, '')}", which anyone can pick)` : ''}. Send /myid to ${BOT}: the id it shows must be ${id || 'the one above'}. If it is not, do not sign.`;
    $('accountId').hidden = false;
  }
  $('account').hidden = false;
  if (Number.isFinite(st.now)) state.clockOffset = st.now - Date.now();
  if (Number.isFinite(st.code?.expiresAt)) { state.expiresAt = st.code.expiresAt; tick(); timer = setInterval(tick, 15000); }
  return true;
}
async function copyLink() {
  const link = `${JOIN_URL}?c=${state.code}`;
  const field = $('copyField');
  try { await navigator.clipboard.writeText(link); $('copyBtn').textContent = 'Copied. Paste it into your wallet app\'s browser.'; } catch {
    field.hidden = false; field.value = link; field.focus(); field.select();
    $('copyBtn').textContent = 'Copy the link below';
  }
}

async function start() {
  state.code = readCode();
  if (!state.code) {
    $('stepWallet').hidden = true;
    return show('err', 'This page needs your join link.', `Open it from the one-time link ${BOT} sends you after /crew. Links work once, for 10 minutes.`);
  }
  $('copyBtn').addEventListener('click', copyLink);
  if (!(await checkCode())) return;
  $('signBtn').addEventListener('click', sign);
  window.addEventListener('eip6963:announceProvider', (e) => addWallet(e.detail));
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  setTimeout(() => {
    if (wallets.size) return;
    if (window.ethereum && typeof window.ethereum.request === 'function') addWallet({ info: { name: 'Browser wallet', uuid: 'injected' }, provider: window.ethereum });
    else {
      $('walletHint').textContent = '';
      show('err', 'No browser wallet found.', 'Install a wallet extension (for example MetaMask, Rabby or Coinbase Wallet), or open your join link in your wallet app\'s built-in browser: tap "Copy join link" above and paste it there.');
    }
  }, 700);
}
start();
