// GENERATED from extension/lib/address-check.js by `npm run sync-site`. Do not edit here.
// Leeway Guard · "Check an address" (the popup's check box). One pasted address, CAIP-10 address (eip155:8453:0x…),
// chain-named address (base:0x…) or EIP-681 payment link (ethereum:0x…@8453/transfer?address=0x…&uint256=…), read by
// the Mini App's own parser (lib/check-input.js, vendored), then:
//   local, no network: the bundled screening lists (lib/screen.js, the server's screening core) and the look-alike
//                      check against the counterparties remembered on this device (lib/poison.js, the server's rule);
//   only after the user presses Check: the address's code on the chain (wallet, contract, or a wallet delegated with
//                      EIP-7702: eth_getCode on PublicNode), the token of a payment link (curated, else symbol() and
//                      decimals()), and GoPlus reputation (lib/analyze.js scanAddress, as "Scan with Leeway").
// Every row names where its fact comes from. Nothing here says "safe": the best result is "No flags found". A network
// failure is shown as such, never as a clean result. No browser APIs: the background passes ctx and the memory in.
import { classify, shortAddr } from './check-input.js';
import { chainLabel, CHECK_WHY } from './check-hint.js';
import { screenAddresses, listStatus } from './screen.js';
import { checkRecipient } from './poison.js';
import { tokenMeta, formatUnits } from './onchain.js';
import { scanAddress } from './analyze.js';
import { knownDelegate } from './eip7702-core.js';

/** Chains whose code is read for an address pasted without a chain (two requests, both PublicNode). */
export const PROBE_CHAINS = Object.freeze(['ethereum', 'base']);
const short = shortAddr;
const WHY = CHECK_WHY;

const RANK = { good: 0, neutral: 1, warn: 2, bad: 3 };
const worse = (a, b) => (RANK[b] > RANK[a] ? b : a);

/** The screening lists, named the way the popup's status line names them (WP-1 may add lists: `lists` wins). */
export function listNames(status = listStatus()) {
  const lists = Array.isArray(status?.lists) && status.lists.length ? status.lists : [status];
  return lists.map((l) => `${l.name ?? l.list}${l.list_date ? ` (dated ${l.list_date})` : ''}`).join(' and ');
}

/** The code at `address` on one chain: { chain, type: 'wallet'|'contract'|'delegated'|null, delegate? } (null: could not read). */
async function codeOn(ctx, chain, address) {
  try {
    const code = String(await ctx.rpc(chain, 'eth_getCode', [address, 'latest']) ?? '').toLowerCase();
    if (!/^0x[0-9a-f]*$/.test(code)) return { chain, type: null };
    if (code === '0x') return { chain, type: 'wallet' };
    if (code.startsWith('0xef0100') && code.length === 48) return { chain, type: 'delegated', delegate: `0x${code.slice(8)}` };
    return { chain, type: 'contract' };
  } catch { return { chain, type: null }; }
}

function typeRow(codes, unsupported) {
  if (unsupported) return { key: 'type', tone: 'neutral', label: 'Type', text: `Guard does not read ${unsupported}, so the address's code was not checked.` };
  const read = codes.filter((c) => c.type);
  const on = (list) => list.map((c) => chainLabel(c.chain)).join(' and ');
  const del = read.filter((c) => c.type === 'delegated');
  if (del.length) {
    const d = del[0].delegate, k = knownDelegate(d);
    return { key: 'type', tone: 'warn', label: 'Type', text: `A wallet delegated with EIP-7702 on ${on(del)}: its calls run the code of ${short(d)}${k ? ` (${k.name})` : ' (not a delegate Leeway knows)'}.` };
  }
  const contracts = read.filter((c) => c.type === 'contract'), wallets = read.filter((c) => c.type === 'wallet');
  const parts = [contracts.length ? `a contract on ${on(contracts)}` : null, wallets.length ? `${contracts.length ? 'no contract code' : 'a plain wallet (no contract code)'} on ${on(wallets)}` : null].filter(Boolean);
  const failed = codes.filter((c) => !c.type);
  if (!parts.length) return { key: 'type', tone: 'neutral', label: 'Type', text: `Could not read the address's code (${on(failed)} did not answer).` };
  const text = `${parts.join('; ')}.`;
  return { key: 'type', tone: 'neutral', label: 'Type', text: `${text[0].toUpperCase()}${text.slice(1)}${failed.length ? ` ${on(failed)} did not answer.` : ''}` };
}

/**
 * Checks pasted text. `memory`: the remembered counterparties (storage.local `recipients`), `now` for the list age.
 * -> { ok: true, input, tone, title, summary, rows: [{ key, tone, label, text, brief? }], network: { requests, errors } }
 *  | { ok: false, input, error }
 */
export async function checkAddress(ctx, text, { memory = [], status = listStatus() } = {}) {
  const input = classify(text);
  if (input.kind === 'unknown') return { ok: false, input, error: WHY[input.why] ?? WHY.unrecognised };
  if (input.kind === 'url') return { ok: false, input, error: `A link to ${input.host}. Guard checks addresses and payment links; to check a paid URL (x402) before paying, use Check in the Leeway Mini App.` };
  const address = input.kind === 'address' ? input.address : input.recipient;
  const token = input.kind === 'payment_link' ? input.token : null;
  const rows = [];
  const errors = [];

  // 1. screening lists (local)
  const hits = screenAddresses([address, token].filter(Boolean));
  if (hits.length) {
    for (const h of hits) {
      const who = h.address === address ? (input.kind === 'payment_link' ? 'The recipient' : 'This address') : 'The token contract';
      const list = `${h.name ?? h.list} list${h.list_date ? ` (dated ${h.list_date})` : ''}`;
      rows.push({ key: 'lists', tone: 'bad', label: 'Screening', text: `${who} ${short(h.address)} is on the ${list}${h.source ? `, source: ${h.source}` : ''}, bundled with Guard.`,
        brief: `${who} is on the ${h.name ?? h.list} list: sending to it, approving it or signing for it is a hard no.` });
    }
  } else {
    rows.push({ key: 'lists', tone: 'good', label: 'Screening', text: `Not on ${listNames(status)}, bundled with Guard.${status?.stale ? ' The list is old: update Guard.' : ''}` });
  }

  // 2. look-alike against the counterparties used through Guard on this device (local)
  const mem = (Array.isArray(memory) ? memory : []).filter((e) => /^0x[0-9a-f]{40}$/.test(e?.address || ''));
  const look = checkRecipient(mem, address);
  if (!mem.length) rows.push({ key: 'lookalike', tone: 'neutral', label: 'Look-alike', text: 'Guard remembers no addresses yet: the look-alike check starts once you continue requests through Guard.' });
  else if (!look) rows.push({ key: 'lookalike', tone: 'good', label: 'Look-alike', text: `Not a look-alike of the ${mem.length} address${mem.length === 1 ? '' : 'es'} you used through Guard.` });
  else rows.push({ key: 'lookalike', tone: look.level === 'lookalike' ? 'bad' : look.level === 'suffix' ? 'warn' : 'good', label: 'Look-alike', text: `${look.message}.`,
    ...(look.level === 'lookalike' && { brief: 'It imitates an address you used before: a common address-poisoning scam. Compare the full address.' }),
    ...(look.level === 'suffix' && { brief: 'It ends like an address you used before but is new: compare the full address.' }) });

  // 3. network, only now: code, the payment link's token, GoPlus
  let requests = 0;
  const counted = { ...ctx,
    rpc: (...a) => { requests++; return ctx.rpc(...a); },
    tokenSecurity: async (...a) => { requests++; try { return await ctx.tokenSecurity(...a); } catch (e) { errors.push('goplus'); throw e; } },
    addressSecurity: async (...a) => { requests++; try { return await ctx.addressSecurity(...a); } catch (e) { errors.push('goplus'); throw e; } } };
  const known = (c) => Boolean(c && ctx.CHAINS?.[c]);
  const named = input.chain || input.chainId != null;
  const unsupported = named && !known(input.chain) ? chainLabel(input.chain, input.chainId) : null;
  const chains = unsupported ? [] : named ? [input.chain] : PROBE_CHAINS.filter(known);
  const [codes, meta, rep] = await Promise.all([
    Promise.all(chains.map((c) => codeOn(counted, c, address))),
    token && known(input.chain) ? tokenMeta(counted, input.chain, token).catch(() => null) : Promise.resolve(null),
    scanAddress(counted, address).catch(() => null),
  ]);
  if (codes.some((c) => !c.type)) errors.push('rpc');

  if (input.kind === 'payment_link') {
    const unit = token ? meta : known(input.chain) ? { symbol: ctx.CHAINS[input.chain].symbol, decimals: 18 } : null;
    let amount = null;
    if (input.amountRaw != null && unit) { try { amount = formatUnits(BigInt(input.amountRaw), unit.decimals); } catch { amount = null; } }
    const what = amount != null ? `${amount} ${unit.symbol}` : input.amountRaw != null ? `${input.amountRaw} base units of ${token ? short(token) : 'the native coin'}` : `${unit?.symbol ?? (token ? `token ${short(token)}` : 'the native coin')} (no amount in the link)`;
    const tokenNote = token && !meta ? ` Guard could not read ${short(token)} as an ERC-20 token on ${chainLabel(input.chain, input.chainId)}: check the token before you pay.` : '';
    rows.unshift({ key: 'payment', tone: tokenNote ? 'warn' : 'neutral', label: 'Payment', text: `Pay ${what} to ${short(address)} on ${chainLabel(input.chain, input.chainId)}${token && meta ? ` (token ${meta.symbol} ${short(token)}${meta.curated ? ', a token Leeway knows' : ''})` : ''}.${tokenNote}` });
  }

  rows.push(typeRow(codes, unsupported));

  if (!rep) rows.push({ key: 'reputation', tone: 'neutral', label: 'Reputation', text: 'GoPlus could not be reached: no reputation data.' });
  else if (rep.type === 'token') {
    const tone = rep.risk_score >= 60 ? 'bad' : rep.risk_score >= 30 ? 'warn' : 'good';
    rows.push({ key: 'reputation', tone, label: 'Reputation', text: `A token: ${rep.symbol} on ${chainLabel(rep.chain)}, GoPlus risk ${rep.risk_score}/100 (${rep.verdict})${rep.flags?.length ? `: ${rep.flags.slice(0, 3).join(', ')}` : ''}.` });
  } else if (errors.includes('goplus') && !rep.flagged) rows.push({ key: 'reputation', tone: 'neutral', label: 'Reputation', text: 'GoPlus could not be reached: no reputation data.' });
  else if (rep.flagged) rows.push({ key: 'reputation', tone: 'bad', label: 'Reputation', text: `GoPlus reports: ${rep.flags.join(', ')}.` });
  else rows.push({ key: 'reputation', tone: 'good', label: 'Reputation', text: 'GoPlus has no phishing, drainer or theft reports for it.' });

  const tone = rows.reduce((t, r) => worse(t, r.tone === 'neutral' ? 'good' : r.tone), 'good');
  const partly = tone === 'good' && (errors.length > 0 || !rep);
  const first = rows.find((r) => r.tone === tone && tone !== 'good');
  const title = tone === 'bad' ? 'Flagged: do not send' : tone === 'warn' ? 'Review carefully' : partly ? 'Partly checked' : 'No flags found';
  const summary = first ? first.brief ?? first.text : partly ? 'The local checks found nothing; part of the network check did not answer. Try again, and compare the full address.' : 'Nothing on Guard\'s lists, no look-alike, no reports. That is not a guarantee: compare the full address before you send.';
  return { ok: true, input: { ...input, address, token }, tone: partly ? 'neutral' : tone, title, summary, rows, network: { requests, errors: [...new Set(errors)] } };
}
