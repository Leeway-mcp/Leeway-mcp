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
import { shortAddr } from './check-input.js';
import { chainLabel, CHECK_WHY, classifyInput } from './check-hint.js';
import { screenAddresses, listStatus, brokenListMessage } from './screen.js';
import { checkRecipient } from './poison.js';
import { tokenMeta, formatUnits, cleanTokenText, scoreToken } from './onchain.js';
import { chainName } from './chains.js';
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

const UINT256_MAX = 2n ** 256n - 1n;
/** Text from outside parties (a token's symbol(), GoPlus fields) as Guard shows it: no control, bidi or zero-width characters. */
const clean = (v) => cleanTokenText(String(v ?? '')) ?? '?';

/**
 * One query parameter of an ethereum: link as written (the vendored parser reads `value` only for plain links and
 * `uint256` only for transfers): undefined when absent. The parser has already refused duplicate or undecodable keys.
 */
export function linkParam(text, name) {
  const q = String(text ?? '').trim().slice(0, 2048).split('?').slice(1).join('?');
  for (const part of q.split('&').filter(Boolean).slice(0, 16)) {
    const i = part.indexOf('=');
    try { if (decodeURIComponent(i < 0 ? part : part.slice(0, i)) === name) return decodeURIComponent(i < 0 ? '' : part.slice(i + 1)); } catch { /* the parser refused it already */ }
  }
  return undefined;
}
/** An EIP-681 number (digits, or scientific notation such as 2.5e16) -> BigInt, or null when it is not a whole uint256. */
export function linkNumber(v) {
  if (typeof v !== 'string') return null;
  let s = null;
  if (/^\d{1,78}$/.test(v)) s = v;
  else if (/^\d{1,78}(\.\d{1,78})?e\d{1,2}$/i.test(v)) {
    const [mant, exp] = v.toLowerCase().split('e');
    const [i, f = ''] = mant.split('.');
    if (f.length <= Number(exp)) s = i + f + '0'.repeat(Number(exp) - f.length);
  }
  if (s == null) return null;
  const n = BigInt(s);
  return n <= UINT256_MAX ? n : null;
}

/**
 * Checks pasted text. `memory`: the remembered counterparties (storage.local `recipients`), `status` the lists.
 * -> { ok: true, input, tone, title, summary, rows: [{ key, tone, label, text, brief? }], network: { requests, errors } }
 *  | { ok: false, input, error }
 * Never "No flags found" unless every check ran: a chain Guard does not read, an RPC or GoPlus failure (a GoPlus error
 * answer included) makes it "Partly checked".
 */
export async function checkAddress(ctx, text, { memory = [], status = listStatus() } = {}) {
  const input = classifyInput(text);
  if (input.kind === 'unknown') return { ok: false, input, error: WHY[input.why] ?? WHY.unrecognised };
  if (input.kind === 'url') return { ok: false, input, error: `A link to ${input.host}. Guard checks addresses and payment links; to check a paid URL (x402) before paying, use Check in the Leeway Mini App.` };
  const address = input.kind === 'address' ? input.address : input.recipient;
  const token = input.kind === 'payment_link' ? input.token : null;
  const rows = [];
  const errors = [];
  const known = (c) => Boolean(c && ctx.CHAINS?.[c]);
  // the chain as Guard names it: a chain id Guard reads (eip155:999 is HyperEVM) wins over the parser's own short list
  const chain = input.chainId != null ? chainName(input.chainId) : known(input.chain) ? input.chain : null;
  const where = chain ? chainLabel(chain) : chainLabel(input.chain, input.chainId);
  const named = input.chain != null || input.chainId != null;
  const unsupported = named && !known(chain) ? where : null;

  // 1. screening lists (local)
  const hits = screenAddresses([address, token].filter(Boolean));
  if (hits.length) {
    for (const h of hits) {
      const who = h.address === address ? (input.kind === 'payment_link' ? 'The recipient' : 'This address') : 'The token contract';
      // a malicious-list hit names its source as `list` (lib/lists.js): say which list, then the source and its date
      const mal = h.kind === 'malicious';
      const list = mal ? `Leeway malicious-address list (source: ${h.list}${h.list_date ? `, ${h.list_date}` : ''})` : `${h.name ?? h.list} list${h.list_date ? ` (dated ${h.list_date})` : ''}`;
      rows.push({ key: 'lists', tone: 'bad', label: 'Screening', text: `${who} ${short(h.address)} is on the ${list}${!mal && h.source ? `, source: ${h.source}` : ''}, bundled with Guard.`,
        brief: `${who} is on the ${mal ? 'Leeway malicious-address list' : `${h.name ?? h.list} list`}: sending to it, approving it or signing for it is a hard no.` });
    }
  }
  // a list that failed its integrity check on load holds no address (lib/lists.js): say so, never "Not on" it
  const lists = Array.isArray(status?.lists) && status.lists.length ? status.lists : [status];
  const broken = lists.filter((l) => l?.ok === false);
  const used = lists.filter((l) => l?.ok !== false);
  // the background's wording is about a request; here the user pasted an address
  const brokenRow = (l) => brokenListMessage(l).replace(/whether this request names an address on it/, 'whether this address is on it');
  for (const l of broken) rows.push({ key: 'lists', tone: 'neutral', label: 'Screening', text: brokenRow(l) });
  if (!hits.length && used.length) {
    rows.push({ key: 'lists', tone: 'good', label: 'Screening', text: `Not on ${listNames({ lists: used })}, bundled with Guard.${status?.stale ? ' The list is old: update Guard.' : ''}` });
  }

  // 2. look-alike against the counterparties used through Guard on this device (local)
  const mem = (Array.isArray(memory) ? memory : []).filter((e) => /^0x[0-9a-f]{40}$/.test(e?.address || ''));
  const look = checkRecipient(mem, address);
  if (!mem.length) rows.push({ key: 'lookalike', tone: 'neutral', label: 'Look-alike', text: 'Guard remembers no addresses yet: the look-alike check starts once you continue requests through Guard.' });
  else if (!look) rows.push({ key: 'lookalike', tone: 'good', label: 'Look-alike', text: `Not a look-alike of the ${mem.length} address${mem.length === 1 ? '' : 'es'} you used through Guard.` });
  else rows.push({ key: 'lookalike', tone: look.level === 'lookalike' ? 'bad' : look.level === 'suffix' ? 'warn' : 'good', label: 'Look-alike', text: `${look.message}.`,
    ...(look.level === 'lookalike' && { brief: 'It imitates an address you used before: a common address-poisoning scam. Compare the full address.' }),
    ...(look.level === 'suffix' && { brief: 'It ends like an address you used before but is new: compare the full address.' }) });

  // 3. network, only now: code, the payment link's token (metadata and GoPlus), the address's GoPlus reputation
  let requests = 0;
  const counted = { ...ctx,
    rpc: (...a) => { requests++; return ctx.rpc(...a); },
    tokenSecurity: async (...a) => { requests++; try { return await ctx.tokenSecurity(...a); } catch (e) { errors.push('goplus'); throw e; } },
    addressSecurity: async (...a) => { requests++; try { return await ctx.addressSecurity(...a); } catch (e) { errors.push('goplus'); throw e; } } };
  const chains = unsupported ? [] : named ? [chain] : PROBE_CHAINS.filter(known);
  const [codes, meta, rep] = await Promise.all([
    Promise.all(chains.map((c) => codeOn(counted, c, address))),
    token && known(chain) ? tokenMeta(counted, chain, token).catch(() => null) : Promise.resolve(null),
    scanAddress(counted, address).catch(() => null),
  ]);
  if (codes.some((c) => !c.type)) errors.push('rpc');
  // a token Leeway does not know: GoPlus on the token itself (the address check above reads only the recipient)
  let tokenRep;
  if (token && meta && !meta.curated) tokenRep = await counted.tokenSecurity(chain, token).then((s) => s ?? null, () => undefined);

  if (input.kind === 'payment_link') {
    const native = known(chain) ? ctx.CHAINS[chain].symbol : 'native coin';
    const sym = meta ? (meta.curated ? meta.symbol : `"${clean(meta.symbol)}"`) : null;
    const unit = token ? (meta ? { symbol: sym, decimals: meta.decimals } : null) : known(chain) ? { symbol: native, decimals: 18 } : null;
    const rawAmount = linkParam(text, token ? 'uint256' : 'value');
    const n = linkNumber(rawAmount);
    let what;
    if (rawAmount === undefined) what = `${unit?.symbol ?? (token ? `token ${short(token)}` : 'the native coin')} (no amount in the link)`;
    else if (n == null) what = `an amount Guard could not read ("${String(rawAmount).slice(0, 40)}") of ${unit?.symbol ?? (token ? `token ${short(token)}` : 'the native coin')}`;
    else if (unit) what = `${formatUnits(n, unit.decimals, unit.decimals)} ${unit.symbol}`;
    else what = `${n} base units of ${token ? short(token) : 'the native coin'}`;
    let tokenText = '', tone = rawAmount !== undefined && n == null ? 'warn' : 'neutral';
    if (token && !meta) { tokenText = ` Guard could not read ${short(token)} as an ERC-20 token on ${where}: check the token before you pay.`; tone = 'warn'; }
    else if (token && meta.curated) tokenText = ` (token ${meta.symbol} ${short(token)}, a token Leeway knows)`;
    else if (token) { tokenText = ` (token ${short(token)}, which calls itself ${sym}: not a token Leeway knows, and the symbol is self-declared)`; tone = 'warn'; }
    rows.unshift({ key: 'payment', tone, label: 'Payment', text: `Pay ${what} to ${short(address)} on ${where}${tokenText.startsWith(' (') ? `${tokenText}.` : `.${tokenText}`}`,
      ...(token && meta && !meta.curated && { brief: `The token ${short(token)} is not one Leeway knows; it calls itself ${sym}, but any contract can. Check the token contract before you pay.` }) });
    // EIP-681 lets a function link carry `value` too: native coin the wallet would send along to the token contract
    if (token) {
      const rawValue = linkParam(text, 'value');
      const v = linkNumber(rawValue);
      if (rawValue !== undefined && v == null) rows.splice(1, 0, { key: 'value', tone: 'warn', label: 'Value', text: `The link also carries a native-coin value Guard could not read ("${String(rawValue).slice(0, 40)}"), sent to the token contract ${short(token)}. A token transfer never needs one.` });
      else if (v) {
        const amt = `${formatUnits(v, 18, 18)} ${native}`;
        rows.splice(1, 0, { key: 'value', tone: 'warn', label: 'Value', text: `The link also sends ${amt} to the token contract ${short(token)}, not to the recipient. A token transfer never needs native coin: review carefully.`,
          brief: `The link also sends ${amt} to the token contract ${short(token)}: a token transfer never needs native coin.` });
      }
    }
  }

  rows.push(typeRow(codes, unsupported));

  if (!rep) rows.push({ key: 'reputation', tone: 'neutral', label: 'Reputation', text: 'GoPlus could not be reached: no reputation data.' });
  else if (rep.type === 'token') {
    const tone = rep.risk_score >= 60 ? 'bad' : rep.risk_score >= 30 ? 'warn' : 'good';
    rows.push({ key: 'reputation', tone, label: 'Reputation', text: `A token: ${clean(rep.symbol)} on ${chainLabel(rep.chain)}, GoPlus risk ${rep.risk_score}/100 (${rep.verdict})${rep.flags?.length ? `: ${rep.flags.slice(0, 3).map(clean).join(', ')}` : ''}.` });
  } else if (errors.includes('goplus') && !rep.flagged) rows.push({ key: 'reputation', tone: 'neutral', label: 'Reputation', text: 'GoPlus could not be reached or answered with an error: no reputation data.' });
  else if (rep.flagged) rows.push({ key: 'reputation', tone: 'bad', label: 'Reputation', text: `GoPlus reports: ${rep.flags.map(clean).join(', ')}.` });
  else rows.push({ key: 'reputation', tone: 'good', label: 'Reputation', text: 'GoPlus has no phishing, drainer or theft reports for it.' });

  if (tokenRep === undefined && token && meta && !meta.curated) rows.push({ key: 'token', tone: 'neutral', label: 'Token', text: `GoPlus could not be reached for the token ${short(token)}.` });
  else if (tokenRep === null) rows.push({ key: 'token', tone: 'neutral', label: 'Token', text: `GoPlus has no data for the token ${short(token)}.` });
  else if (tokenRep) {
    const r = scoreToken(tokenRep);
    const tone = r.risk_score >= 60 ? 'bad' : r.risk_score >= 30 ? 'warn' : 'neutral';
    rows.push({ key: 'token', tone, label: 'Token', text: `GoPlus risk for the token ${short(token)}: ${r.risk_score}/100 (${r.verdict})${r.flags?.length ? `: ${r.flags.slice(0, 3).map(clean).join(', ')}` : ''}.` });
  }

  const tone = rows.reduce((t, r) => worse(t, r.tone === 'neutral' ? 'good' : r.tone), 'good');
  const partly = tone === 'good' && (errors.length > 0 || !rep || Boolean(unsupported) || broken.length > 0);
  // the summary: the worst row; among equals, native coin sent to a token contract first (the least visible risk)
  const first = rows.find((r) => r.key === 'value' && r.tone === tone && tone !== 'good') ?? rows.find((r) => r.tone === tone && tone !== 'good');
  const title = tone === 'bad' ? 'Flagged: do not send' : tone === 'warn' ? 'Review carefully' : partly ? 'Partly checked' : 'No flags found';
  const reinstall = broken.length ? ` ${broken.length > 1 ? 'Guard\'s screening lists' : `Guard's ${broken[0].kind === 'malicious' ? 'malicious-address list' : `${broken[0].list} list`}`} failed ${broken.length > 1 ? 'their' : 'its'} integrity check and ${broken.length > 1 ? 'were' : 'was'} not used: Reinstall Guard.` : '';
  const summary = (first ? first.brief ?? first.text
    : partly && broken.length ? 'The checks that ran found nothing, but not every list could be used.'
    : partly && unsupported && !errors.length ? `Guard does not read ${unsupported}, so the address's code there was not checked. The other checks found nothing; compare the full address.`
    : partly ? 'The local checks found nothing; part of the network check did not answer. Try again, and compare the full address.'
    : 'Nothing on Guard\'s lists, no look-alike, no reports. That is not a guarantee: compare the full address before you send.') + reinstall;
  return { ok: true, input: { ...input, chain, address, token }, tone: partly ? 'neutral' : tone, title, summary, rows, network: { requests, errors: [...new Set(errors)] } };
}
