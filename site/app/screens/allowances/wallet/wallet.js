// Allowance Guard: the page a wallet opens in its own browser (MetaMask, Trust Wallet, Coinbase Wallet or any other
// wallet browser with an EIP-1193 provider). It reads the revoke calls from the URL fragment (never sent to a server),
// decodes each one from its bytes (../calldata.js), refuses the whole link if any call is not a plain revoke, and asks the
// connected wallet to send them one by one with eth_sendTransaction. The wallet shows the call and the user confirms
// there. Leeway signs nothing, holds no key and makes no network request from this page.
import { parsePayload, describe, short, CHAIN_NAMES } from '../calldata.js';

const app = document.getElementById('app');
const lc = (s) => String(s ?? '').toLowerCase();
function h(tag, props = {}, ...kids) {
  const [t, ...cls] = tag.split('.');
  const el = document.createElement(t || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const P = 'scr-allowances-wallet';

const payload = parsePayload(location.hash);
const eth = typeof window.ethereum === 'object' && window.ethereum && typeof window.ethereum.request === 'function' ? window.ethereum : null;
const state = { account: null, sent: new Map(), busy: false, note: '' };

function render() {
  app.replaceChildren();
  app.append(h(`header.${P}__head`, {}, h(`span.${P}__kicker`, { text: 'Leeway · Allowance Guard' }), h(`h1.${P}__title`, {}, 'Revoke in ', h(`span.${P}__accent`, { text: 'your wallet' }))));
  app.append(h(`p.${P}__trust`, {}, h('b', { text: 'Leeway never signs and never sees your keys. ' }), 'Your wallet shows each call and asks you to confirm it. Nothing else is sent.'));
  if (!payload) {
    app.append(h(`div.${P}__card.is-no`, {}, h('b', { text: 'This link does not hold a revoke.' }), h('p', { text: 'Every call on this page must only remove an approval. This one does not, or the link was cut. Nothing will be sent. Open Allowance Guard in the Leeway Mini App and try again.' })));
    return;
  }
  const { owner, txs } = payload;
  app.append(h(`div.${P}__card`, {},
    h(`p.${P}__lbl`, { text: 'Approvals of' }), h(`p.${P}__mono`, { text: owner }),
    h(`p.${P}__lbl`, { text: `${txs.length} transaction${txs.length === 1 ? '' : 's'} · value 0 · gas set by your wallet` })));
  const list = h(`ol.${P}__txs`);
  txs.forEach((tx, i) => {
    const sent = state.sent.get(i);
    list.append(h(`li.${P}__tx${sent ? '.is-sent' : ''}`, {},
      h(`div.${P}__txtop`, {}, h('b', { text: `${i + 1}. ${CHAIN_NAMES[tx.chainId] || `Unknown network (id ${tx.chainId})`}` }), h(`span.${P}__badge${sent ? '.is-ok' : ''}`, { text: sent ? 'Sent' : 'Not sent' })),
      h(`p.${P}__call`, { text: describe(tx.decoded) }),
      h(`p.${P}__mono.is-small`, { text: `to ${tx.to}` }),
      tx.decoded.kind === 'lockdown' ? h(`ul.${P}__pairs`, {}, ...tx.decoded.pairs.map((p) => h('li', { text: `token ${short(p.token)} · spender ${short(p.spender)}` }))) : null,
      // the hash, not a link: this page bundles no explorer host and takes none from the link it was opened with
      sent ? h(`p.${P}__mono.is-small.${P}__hash`, { text: `transaction ${sent}` }) : null,
      !sent ? h(`button.${P}__btn${state.account ? '' : '.is-off'}`, { type: 'button', disabled: !state.account || state.busy, onclick: () => send(i) }, state.account ? `Send ${i + 1} of ${txs.length}` : 'Connect first') : null));
  });
  if (!eth) {
    app.append(h(`div.${P}__card.is-hold`, {}, h('b', { text: 'No wallet here.' }), h('p', { text: 'Open this page in your wallet app\'s own browser (MetaMask, Trust Wallet, Coinbase Wallet…). The link holds the calls; nothing is stored anywhere else.' })));
  } else if (!state.account) {
    app.append(h(`button.${P}__btn.is-primary`, { type: 'button', disabled: state.busy, onclick: connect }, `Connect ${short(owner)}`));
  } else {
    app.append(h(`p.${P}__ok`, { text: `Connected: ${short(state.account)}` }));
  }
  app.append(list);
  if (state.note) app.append(h(`p.${P}__note`, { text: state.note }));
}

const say = (t) => { state.note = t; render(); };
async function connect() {
  state.busy = true; render();
  try {
    const accounts = await eth.request({ method: 'eth_requestAccounts' });
    const a = lc(Array.isArray(accounts) ? accounts[0] : '');
    if (a !== payload.owner) { state.account = null; say(`This wallet is ${short(a) || 'not connected'}, but these approvals belong to ${short(payload.owner)}. Switch to that account in your wallet and connect again.`); return; }
    state.account = a; state.note = '';
  } catch (e) { state.note = e?.code === 4001 ? 'You cancelled the connection in your wallet.' : 'The wallet did not connect.'; } finally { state.busy = false; render(); }
}
async function send(i) {
  const tx = payload.txs[i];
  // read the bytes back once more right before handing them over: only a plain revoke ever reaches the wallet
  const again = parsePayload(location.hash);
  if (!again || again.txs[i]?.data !== tx.data || again.txs[i]?.to !== tx.to) { say('The link changed. Nothing was sent.'); return; }
  state.busy = true; render();
  try {
    const want = `0x${tx.chainId.toString(16)}`;
    const cur = lc(await eth.request({ method: 'eth_chainId' }));
    if (cur !== want) {
      try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] }); } catch (e) {
        say(e?.code === 4902 ? `Add ${CHAIN_NAMES[tx.chainId] || `chain ${tx.chainId}`} to your wallet first, then try again.` : `Switch your wallet to ${CHAIN_NAMES[tx.chainId] || `chain ${tx.chainId}`} and try again.`); return;
      }
    }
    const hash = await eth.request({ method: 'eth_sendTransaction', params: [{ from: state.account, to: tx.to, data: tx.data, value: '0x0' }] });
    if (typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash)) { state.sent.set(i, lc(hash)); state.note = 'Sent. It takes effect once the network includes it; your wallet shows its status.'; }
    else state.note = 'The wallet sent back no transaction hash.';
  } catch (e) { state.note = e?.code === 4001 ? 'You rejected it in your wallet. Nothing was sent.' : `The wallet refused: ${String(e?.message || 'unknown error').slice(0, 160)}`; } finally { state.busy = false; render(); }
}

render();
window.addEventListener('hashchange', () => location.reload());
