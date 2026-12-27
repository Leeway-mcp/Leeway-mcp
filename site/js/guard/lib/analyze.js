// GENERATED from extension/lib/analyze.js by `npm run sync-site`. Do not edit here.
// Signature firewall + "Scan with Leeway". Gasless signatures (EIP-2612 Permit, Uniswap
// Permit2, DAI-style permits) are the cheapest way to drain a wallet: one signature, no
// transaction for the victim to inspect. This module turns the typed data into plain facts.
import { tokenMeta, formatUnits, scoreToken, ADDRESS_RE } from './onchain.js';
import { CHAINS, chainName } from './chains.js';
import { isUniversalRouter, when } from './router.js';
import { analyze3009, neverPayeeLine, payeeCheck, uintOf, readChain } from './eip3009.js';
import { analyzeSpendPermission, uptoPayment, uptoFindings } from './agentperms.js';
import { X402_UPTO_PROXY } from './payees-data.js';

const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => { const s = a == null ? '' : String(a); return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '?'; };
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };
const secs = (v) => { const n = Number(v ?? 0); return Number.isFinite(n) && n > 0 ? n : 0; };
const DAY = 86_400;
const NO_END = 253_402_300_799; // 9999-12-31: anything later is "no end date"

/**
 * A typed-data message that names Permit2: by its domain name "Permit2" or by the canonical Permit2 address as the
 * verifying contract. `canonical` only for the canonical address: a "Permit2" domain on any other contract is
 * Permit2-shaped (what it authorises depends on that contract).
 */
function permit2Domain(typed) {
  const d = typed?.domain || {};
  const vc = lc(d.verifyingContract);
  if (vc !== PERMIT2 && d.name !== 'Permit2') return null;
  return { canonical: vc === PERMIT2, verifyingContract: vc || null };
}

/** One allowance a signature would grant. */
function grants(typed) {
  const { primaryType: pt, domain = {}, message: m = {} } = typed;
  const p2 = permit2Domain(typed);
  if (p2) {
    // Permit2 (github.com/Uniswap/permit2): PermitSingle / PermitBatch set an allowance (uint160 amount, uint48
    // expiration) usable until `expiration`, the signature itself until `sigDeadline`; the four *TransferFrom types
    // let the spender pull the amount once, until `deadline`. type(uint160).max and type(uint256).max are "unlimited".
    const out = [];
    const standard = p2.canonical ? 'Permit2' : 'Permit2-shaped';
    const exp = (d) => secs(d?.expiration);
    const one = (d) => d && typeof d === 'object' && !Array.isArray(d);
    if (pt === 'PermitSingle' && one(m.details)) out.push({ standard, token: m.details.token, amount: big(m.details.amount), max: 2n ** 159n, spender: m.spender, deadline: secs(m.sigDeadline), expiry: exp(m.details), expiryZero: big(m.details.expiration) === 0n });
    if (pt === 'PermitBatch' && Array.isArray(m.details)) for (const d of m.details.filter(one)) out.push({ standard, token: d.token, amount: big(d.amount), max: 2n ** 159n, spender: m.spender, deadline: secs(m.sigDeadline), expiry: exp(d), expiryZero: big(d.expiration) === 0n });
    if (/^Permit(Batch)?(Witness)?TransferFrom$/.test(pt || '') && m.permitted) {
      const list = (Array.isArray(m.permitted) ? m.permitted : [m.permitted]).filter(one);
      // transfer-from permits move tokens immediately: the spender takes them in one call
      for (const p of list) out.push({ standard: `${standard} transfer`, token: p.token, amount: big(p.amount), max: 2n ** 159n, spender: m.spender, deadline: secs(m.deadline), transfer: true, witness: /Witness/.test(pt) });
    }
    return out;
  }
  if (pt !== 'Permit') return [];
  // The kind of permit comes from the fields the typed data DECLARES (types.Permit), never from the keys of the message:
  // the wallet hashes only declared fields, so an undeclared `value: "0"` next to a DAI `allowed: true` is not signed,
  // and must not make an unlimited DAI permit read as "0 DAI". A Permit that declares both shapes is read both ways (the
  // worst counts, see permitShape); one that declares neither, or no spender, is not a permit Guard knows.
  const shape = permitShape(typed);
  if (!shape.spender || !m.spender) return [];
  const out = [];
  if (shape.eip2612) out.push({ standard: 'EIP-2612 Permit', token: domain.verifyingContract, amount: permitAmount(m.value), max: 2n ** 255n, spender: m.spender, deadline: Number(m.deadline ?? 0) });
  // DAI-style: allowed = unlimited. Only a real `false` (or 0) is a revoke: wallets encode an EIP-712 bool as "truthy",
  // so the string "false" or "0" is signed as true
  if (shape.dai) out.push({ standard: 'DAI Permit', token: domain.verifyingContract, amount: m.allowed === false || m.allowed === 0 ? 0n : 2n ** 256n - 1n, max: 1n, spender: m.spender, deadline: Number(m.expiry ?? 0) });
  return out;
}

/**
 * Which permit a primaryType "Permit" is, from its declared fields: { eip2612 (declares value), dai (declares allowed),
 * spender (declares spender), ambiguous (both or neither), declared (types.Permit was given) }. Without a types.Permit
 * list (no wallet signs that) the message keys are the only clue.
 */
export function permitShape(typed) {
  const list = Array.isArray(typed?.types?.Permit) ? typed.types.Permit : null;
  const m = typed?.message && typeof typed.message === 'object' ? typed.message : {};
  const has = list ? (k) => list.some((f) => f && f.name === k) : (k) => m[k] !== undefined;
  const eip2612 = has('value'), dai = has('allowed');
  return { eip2612, dai, spender: has('spender'), ambiguous: eip2612 === dai, declared: Boolean(list) };
}

/** An EIP-2612 permit amount: a value Guard cannot read as a whole number of at least 0 counts as unlimited. */
function permitAmount(v) {
  try {
    const n = typeof v === 'bigint' ? v : BigInt(typeof v === 'number' && !Number.isSafeInteger(v) ? NaN : v ?? NaN);
    return n < 0n ? 2n ** 256n - 1n : n;
  } catch { return 2n ** 256n - 1n; }
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const RECIPIENT_KEY = /^(to|recipient|receiver)$/i;
/**
 * Addresses a signature names that the look-alike check should compare: every permit spender
 * (EIP-2612, DAI, Permit2 single / batch / transfer-from) and, in any typed data, address fields
 * called to / recipient / receiver (up to two levels deep, e.g. a witness or an order item).
 */
export function signatureTargets(typed) {
  const out = new Map();
  for (const g of grants(typed || {})) if (ADDR.test(g.spender || '')) out.set(lc(g.spender), 'spender');
  const scan = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 2) return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && RECIPIENT_KEY.test(k) && ADDR.test(v)) { if (!out.has(lc(v))) out.set(lc(v), 'recipient'); }
      else if (v && typeof v === 'object') scan(v, depth + 1);
    }
  };
  scan(typed?.message, 0);
  return [...out].filter(([a]) => !/^0x0{40}$/.test(a)).map(([address, role]) => ({ address, role }));
}

async function reputation(ctx, addr) {
  try {
    const r = await ctx.addressSecurity(addr);
    return Object.entries(r || {}).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' '));
  } catch { return []; }
}

export async function analyzeTypedData(ctx, { chainId, from, typed }) {
  // the chain Guard reads: the signature's own (domain.chainId) when it names one Guard has an RPC for; none at all when
  // it names a chain Guard does not know or cannot read (rather than the wallet's chain, whose contracts at the same
  // addresses are other contracts); the wallet's chain when the signature names none
  const nameOf = (id) => { try { return chainName(id); } catch { return null; } };
  const walletChain = chainId == null ? null : nameOf(chainId);
  const rawDomainChain = typed?.domain?.chainId ?? null;
  const read = rawDomainChain == null ? { chain: walletChain, note: null } : readChain(rawDomainChain, uintOf(typeof rawDomainChain === 'number' ? rawDomainChain : String(rawDomainChain)), walletChain);
  const chain = read.chain;
  const warnings = [];
  const warn = (severity, message) => warnings.push({ severity, message });
  const list = grants(typed || {});
  const now = Math.floor(Date.now() / 1000);
  // a "Permit2" domain on a contract that is not the canonical Permit2: whatever it authorises, it is not Permit2
  const p2 = permit2Domain(typed);
  const shaped = p2 && !p2.canonical
    ? `verifying contract ${p2.verifyingContract ?? '(none)'} is not the canonical Permit2 (${PERMIT2})`
    : null;
  if (shaped) warn('medium', `This signature claims to be for Permit2, but its ${shaped}: what it authorises depends on that contract`);
  if (!p2 && typed?.primaryType === 'Permit') {
    const shape = permitShape(typed);
    if (shape.eip2612 && shape.dai) warn('medium', 'this Permit declares both an amount (value) and an on/off allowance (allowed): Guard shows it both ways, the worst one counts');
    // fields in the message that types.Permit does not declare are not signed: a site can use them to mislead a reader
    const declared = shape.declared ? new Set(typed.types.Permit.map((f) => f?.name)) : null;
    const extra = declared ? Object.keys(typed.message || {}).filter((k) => !declared.has(k)) : [];
    if (extra.length) warn('medium', `the message carries fields the signature does not include (${extra.slice(0, 4).map((k) => String(k).slice(0, 30)).join(', ')}${extra.length > 4 ? ', …' : ''}): read what your wallet shows, not the site`);
  }

  // EIP-3009 payments (x402 "exact", Circle Gateway) and Coinbase SpendPermission, in plain words (lib/eip3009.js,
  // lib/agentperms.js), before the "unrecognised" fallback
  if (!list.length) {
    const named = (await analyze3009(ctx, { chainId, from, typed, chain: walletChain })) ?? (await analyzeSpendPermission(ctx, { chainId, from, typed, chain: walletChain }));
    if (named) {
      // the lines found above (a "Permit2" domain on another contract, …) stay on the card; they only add Review
      if (warnings.length) {
        named.warnings = [...warnings, ...named.warnings];
        if (named.verdict === 'SAFE_TO_SIGN') named.verdict = 'REVIEW';
        if (shaped) named.details = [shaped, ...(named.details || [])];
      }
      return named;
    }
  }
  if (read.note) warn('medium', read.note);
  if (!list.length) {
    const d = typed?.domain || {};
    const fields = Object.entries(typed?.message || {}).slice(0, 6).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v).slice(0, 60) : String(v).slice(0, 60)}`);
    warn('medium', 'unrecognised signature type: read it carefully, signatures can authorise transfers');
    return { verdict: 'REVIEW', kind: 'signature', chain, method: `${typed?.primaryType ?? 'unknown'} · ${d.name ?? 'unknown app'}${d.verifyingContract ? ` (${short(d.verifyingContract)})` : ''}`, details: [...(shaped ? [shaped] : []), ...fields], grants: [], warnings };
  }
  if (from && typed?.message?.owner && lc(typed.message.owner) !== lc(from)) warn('medium', `the signature is for ${short(typed.message.owner)}, not the connected account`);

  // a uint256 answer of an eth_call (totalSupply, balanceOf), or null
  const word = (hex) => (typeof hex === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(hex) ? BigInt(hex) : null);
  const readToken = (token, data) => (chain && ADDRESS_RE.test(token || '') ? ctx.rpc(chain, 'eth_call', [{ to: token, data }, 'latest']).then(word).catch(() => null) : null);
  // a Permit2 witness transfer to the x402 upto proxy (an x402 "upto" payment): the proxy is named, and the recipient it
  // pays (witness.to) is shown and checked (lib/agentperms.js), in place of the unknown-spender lines
  const upto = uptoPayment(typed);
  const extra = [];
  let summary = null, uptoShown = false;
  const out = await Promise.all(list.map(async (g) => {
    const capped = g.amount >= g.max;
    const [meta, code, flags, supply, balance] = await Promise.all([
      chain && ADDRESS_RE.test(g.token || '') ? tokenMeta(ctx, chain, g.token).catch(() => null) : null,
      chain && ADDRESS_RE.test(g.spender || '') ? ctx.rpc(chain, 'eth_getCode', [g.spender, 'latest']).catch(() => null) : null,
      ADDRESS_RE.test(g.spender || '') ? reputation(ctx, g.spender) : [],
      !capped && g.amount > 0n ? readToken(g.token, '0x18160ddd') : null, // totalSupply()
      !capped && g.amount > 0n && ADDRESS_RE.test(from || '') ? readToken(g.token, '0x70a08231' + lc(from).slice(2).padStart(64, '0')) : null, // balanceOf(you)
    ]);
    const symbol = meta?.symbol ?? short(g.token);
    // an amount above the token's total supply, or above your balance when it is known, covers everything: in effect
    // unlimited, whatever its number says (a drainer picks 2^159 - 1 to stay under the "unlimited" mark)
    const beyond = capped ? null : supply != null && supply > 0n && g.amount > supply ? 'supply' : balance != null && g.amount > balance ? 'balance' : null;
    const unlimited = capped || beyond != null;
    // no code, or an EIP-7702 delegation (0xef0100…): an account whose own key still signs, as onchain.js isNoCode
    const isEoa = code === '0x' || /^0xef0100/i.test(code || '');
    const amount = capped ? 'unlimited' : meta ? formatUnits(g.amount, meta.decimals) : g.amount.toString();
    const effect = beyond === 'supply' ? " (more than the token's total supply: in effect unlimited)" : beyond === 'balance' ? ' (more than your balance: in effect all of it)' : '';
    const longest = Math.max(g.deadline || 0, g.expiry || 0);
    const lasting = longest > now + 30 * DAY;
    // the canonical Universal Router on this chain is the one spender Guard knows: it only moves tokens for the account
    // that calls it. An unlimited Permit2 allowance to it that ends within 30 days is how the Uniswap app swaps.
    const router = g.standard.startsWith('Permit2') && p2?.canonical && chain && ADDRESS_RE.test(g.spender || '') && isUniversalRouter(chain, g.spender);
    const viaUpto = Boolean(upto?.canonical && g.transfer && !isEoa && lc(g.spender) === X402_UPTO_PROXY);
    // GoPlus lists the canonical Universal Router as flagged (drainers route through it too); a Permit2 allowance to it
    // can only be used by a router call you make yourself, so for it the flag is an information line
    if (flags.length && router && !isEoa) warn('info', `GoPlus flags ${short(g.spender)} (${flags.join(', ')}), but it is the canonical Uniswap Universal Router: it can use this allowance only in a transaction you send`);
    else if (flags.length) warn('high', `spender ${short(g.spender)} is flagged: ${flags.join(', ')}`);
    // a spender that is not written as a 0x address (no prefix, 0X, spaces, a number) skips every check below, but a
    // wallet may still sign it as an address (ethers reads bare hex as one): never let that read as Looks safe
    if (!ADDRESS_RE.test(typeof g.spender === 'string' ? g.spender : '')) warn('medium', `the spender (${String(g.spender ?? 'none').slice(0, 50)}) is not written as a 0x address, so Guard could not check who could use this signature: your wallet may still sign it as an address`);
    if (isEoa) warn('high', `${symbol} ${g.transfer ? 'transfer' : 'allowance'} to ${code === '0x' ? 'a plain wallet' : 'an EIP-7702 delegated account'} ${short(g.spender)}, not a contract: a classic drainer pattern`);
    else if (unlimited && router && !g.transfer && !lasting) warn('info', `unlimited ${symbol} allowance to the Universal Router (${short(g.spender)}), ending ${when(longest, now)}`);
    else if (unlimited) warn('medium', capped ? `unlimited ${symbol} allowance to contract ${short(g.spender)}` : `${symbol} allowance of more than ${beyond === 'supply' ? "the token's total supply" : 'your balance'} to contract ${short(g.spender)}: in effect unlimited`);
    // the canonical Universal Router is the only spender Guard knows: a grant to anything else is at least "Review
    // carefully", whatever its amount or duration (a small, short permit to a drainer contract is still a drain)
    if (!router && !viaUpto && !isEoa && g.amount > 0n && ADDRESS_RE.test(g.spender || '')) warn('medium', `${symbol} ${g.transfer ? 'transfer permit' : 'allowance'} to ${short(g.spender)}, a spender Guard does not know (only the canonical Universal Router is): sign only for a contract you trust`);
    if (g.transfer && !isEoa && !viaUpto) warn('medium', `${symbol} can be pulled from your wallet immediately by ${short(g.spender)}`);
    const uf = viaUpto ? uptoFindings(upto, { now, symbol: meta?.symbol ?? null, decimals: meta?.decimals ?? null, curated: Boolean(meta?.curated), capped }) : null;
    if (uf) { warnings.push(...uf.warnings); extra.push(...uf.details); summary = uf.summary; uptoShown = true; }
    if (lasting && !viaUpto) warn('medium', longest > NO_END ? `${g.standard} has no end date` : `${g.standard} stays valid for ${Math.round((longest - now) / DAY)} days`);
    const who = router ? `the Universal Router (${short(g.spender)})` : short(g.spender);
    const ends = (t) => (t ? `until ${when(t, now)}` : 'with a deadline already past');
    // the row in plain words: who may spend what, until when, and how long the signature itself can be used
    const text = !g.standard.startsWith('Permit2') ? null
      : uf ? uf.text
      : g.transfer
        ? `${g.standard === 'Permit2 transfer' ? 'Permit2' : 'Permit2-shaped'}: let ${who} take ${capped ? 'any amount of' : 'up to'} ${capped ? symbol : `${amount} ${symbol}${effect}`} from your wallet in one transfer, ${ends(g.deadline)}${g.witness ? ' (with extra conditions set by the app)' : ''}`
        : `${g.standard}: allow ${who} to spend ${capped ? 'unlimited' : amount} ${symbol}${effect} ${g.expiryZero ? 'only in the block the signature is used' : ends(g.expiry)}; the signature can be used ${ends(g.deadline)}`;
    return { standard: g.standard, symbol, token: g.token, amount, spender: g.spender, spender_is_contract: code == null ? null : !isEoa, valid_until: longest ? when(longest, now) : null, ...(text && { text }) };
  }));
  // any other witness transfer to the upto proxy (a "Permit2" domain on another contract, a batch, a proxy with no code
  // on this chain): its witness.to is still never paid when it is never a payee, as the server refuses it
  const never = upto && !uptoShown && upto.payTo ? payeeCheck(chain, upto.payTo) : null;
  if (never) warn('high', neverPayeeLine(never, 'This x402 upto payment'));
  const high = warnings.some((w) => w.severity === 'high');
  const verdict = high ? 'DO_NOT_SIGN' : warnings.some((w) => w.severity !== 'info') ? 'REVIEW' : 'SAFE_TO_SIGN';
  const details = [...(shaped ? [shaped] : []), ...new Set(extra)];
  return { verdict, kind: 'signature', chain, method: upto?.canonical && out.some((g) => g.text?.startsWith('x402 upto payment')) ? 'x402 upto payment (Permit2 witness transfer)' : `${list[0].standard} signature`, grants: out, warnings, ...(details.length && { details }), ...((summary || never) && { summary: never ? 'This payment goes to an address that is never a payee: the money would not reach a merchant.' : summary }) };
}

/* ---------------- message signatures: personal_sign / eth_sign ---------------- */
const SIWE_HEAD = /^(?:(?<scheme>[a-zA-Z][a-zA-Z0-9+.-]*):\/\/)?(?<domain>[^\s/]+) wants you to sign in with your Ethereum account:\n(?<address>0x[a-fA-F0-9]{40})/;

function decodeMessage(msg) {
  const s = String(msg ?? '');
  if (!/^0x[0-9a-fA-F]*$/.test(s) || s.length % 2) return { text: s, bytes: null }; // no repeated group: megabytes never overflow the regex stack
  const bytes = new Uint8Array(s.slice(2).match(/../g)?.map((b) => parseInt(b, 16)) ?? []);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // mostly printable? control characters other than whitespace mean binary data
    const ctrl = (text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g) || []).length;
    return ctrl === 0 && text.length ? { text, bytes } : { text: null, bytes };
  } catch { return { text: null, bytes }; }
}

/** SIWE (EIP-4361) fields we show and verify. */
function parseSiwe(text) {
  const m = text.match(SIWE_HEAD);
  if (!m) return null;
  const field = (name) => text.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1]?.trim() ?? null;
  return { domain: m.groups.domain, address: m.groups.address, uri: field('URI'), chainId: field('Chain ID'), nonce: field('Nonce'), issuedAt: field('Issued At'), expiresAt: field('Expiration Time') };
}

export function analyzeMessage({ method, message, from, origin }) {
  const warnings = [];
  const warn = (severity, text) => warnings.push({ severity, message: text });
  if (method === 'eth_sign') {
    warn('high', 'blind signature of a raw hash: it can authorise anything, including a transaction that moves your funds or an EIP-7702 delegation that hands your whole account to a contract');
    return { verdict: 'DO_NOT_SIGN', kind: 'message', method: 'eth_sign · raw hash', details: [`hash: ${String(message ?? '').slice(0, 66)}`], warnings, summary: 'No legitimate dApp needs this today.' };
  }
  const { text, bytes } = decodeMessage(message);
  if (text == null) {
    warn('medium', bytes?.length === 32 ? 'the message is a 32-byte value, possibly a hash of something you cannot see' : 'the message is binary data that cannot be read');
    return { verdict: 'REVIEW', kind: 'message', method: 'personal_sign · binary', details: [`${bytes?.length ?? 0} bytes: ${String(message).slice(0, 66)}${String(message).length > 66 ? '…' : ''}`], warnings };
  }
  const shown = text.length > 1200 ? `${text.slice(0, 1200)}…` : text;
  const siwe = parseSiwe(text);
  if (siwe) {
    const site = String(origin || '').toLowerCase();
    const details = [`domain: ${siwe.domain}`, `account: ${short(siwe.address)}`, siwe.uri ? `uri: ${siwe.uri.slice(0, 120)}` : null, siwe.chainId ? `chain id: ${siwe.chainId}` : null, siwe.expiresAt ? `expires: ${siwe.expiresAt}` : null].filter(Boolean);
    if (lc(siwe.domain) !== site) {
      warn('high', `this sign-in is for ${siwe.domain}, but you are on ${origin}: a phishing site may be trying to log in to ${siwe.domain} as you`);
      return { verdict: 'DO_NOT_SIGN', kind: 'message', method: 'Sign-In with Ethereum', message: shown, details, warnings, siwe };
    }
    if (from && lc(siwe.address) !== lc(from)) warn('medium', `the sign-in names ${short(siwe.address)}, not the connected account`);
    // EIP-4361: the URI is the resource the sign-in is for, under the same authority as the domain
    if (siwe.uri) {
      let host = null;
      try { host = new URL(siwe.uri).host.toLowerCase(); } catch { /* not a URL */ }
      if (host == null) warn('medium', `the sign-in's URI (${siwe.uri.slice(0, 80)}) cannot be read`);
      else if (host && host !== lc(siwe.domain)) warn('medium', `the sign-in is for ${siwe.domain}, but its URI points to ${host}: a site may be collecting a sign-in for somewhere else`);
    }
    if (siwe.expiresAt) {
      const t = Date.parse(siwe.expiresAt);
      if (!Number.isFinite(t)) warn('medium', `the sign-in's expiration time (${siwe.expiresAt.slice(0, 40)}) cannot be read`);
      else if (t <= Date.now()) warn('medium', `the sign-in expired at ${new Date(t).toISOString().replace('.000', '')}: no site needs an expired sign-in signed`);
    }
    return { verdict: warnings.length ? 'REVIEW' : 'SAFE_TO_SIGN', kind: 'message', method: 'Sign-In with Ethereum', message: shown, details, warnings, siwe, summary: 'A sign-in request for this site. No funds move.' };
  }
  return { verdict: 'SAFE_TO_SIGN', kind: 'message', method: 'personal_sign · text', message: shown, warnings, summary: 'A plain text message. Signing it cannot move funds by itself; make sure you agree with what it says.' };
}

/** Right-click "Scan with Leeway": token risk on the first chain with data, else address reputation. */
export async function scanAddress(ctx, text) {
  const address = String(text || '').match(/0x[a-fA-F0-9]{40}/)?.[0];
  if (!address) return { error: 'no 0x address in the selection' };
  const chains = ['ethereum', 'base', 'bsc', 'arbitrum'];
  const hits = await Promise.all(chains.map((c) => ctx.tokenSecurity(c, address).then((s) => (s && s.token_symbol ? { c, s } : null)).catch(() => null)));
  const hit = hits.find(Boolean);
  if (hit) {
    const r = scoreToken(hit.s);
    return { type: 'token', address, chain: hit.c, name: hit.s.token_name, symbol: hit.s.token_symbol, holders: Number(hit.s.holder_count || 0), ...r };
  }
  const flags = await reputation(ctx, address);
  return { type: 'address', address, flagged: flags.length > 0, flags, verdict: flags.length ? 'FLAGGED' : 'No malicious activity reported' };
}
export { CHAINS };
