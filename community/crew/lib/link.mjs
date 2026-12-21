// Leeway Crew Pass wallet linking: join codes, the EIP-4361 (Sign-In with Ethereum) message, single-use nonces and
// signature checks (EOA recovered locally, ERC-1271 contract wallets through a read-only isValidSignature call on
// Robinhood Chain). The service never sees a private key and never asks for a transaction.
//
// Flow: /crew in the bot -> one-time join code (10 minutes, single use, bound to that Telegram account; the account's
// @username or first name is kept with the code so the join page can show whose account it is; only a @username goes
// into the signed message) -> leeway.icu/crew/join.html?c=CODE -> POST /api/crew/nonce {code, address} -> the wallet signs the message ->
// POST /api/crew/link {code, address, message, signature} -> the wallet backs that member's pass. A wallet that
// already backs another member moves only after a notice period (store.linkWallet).
import { randomBytes, randomInt } from 'node:crypto';
import { encodeFunctionData, hashMessage, recoverMessageAddress } from 'viem';
import { createSiweMessage, parseSiweMessage } from 'viem/siwe';
import { CrewError, checksum, isAddr, isOpen, lc, ZERO } from './config.mjs';
import { sha256 } from './store.mjs';

/**
 * Fixed, not configurable: a signature for leeway.icu on chain 4663 can never be replayed on another site or chain.
 * The URI is the resource the sign-in is for (design section 6); the page itself is /crew/join.html.
 */
export const SIWE = Object.freeze({ domain: 'leeway.icu', uri: 'https://leeway.icu/crew', chainId: 4663, version: '1' });
export const JOIN_URL = 'https://leeway.icu/crew/join.html';
export const ANTI_PHISHING = 'Leeway never asks you to send tokens, approve tokens or sign a transaction to join. Only one sign-in message.';
export const CODE_RE = /^[A-Za-z0-9_-]{24}$/;
export const NONCE_RE = /^[A-Za-z0-9]{32}$/;
export const SIG_RE = /^0x(?:[0-9a-fA-F]{2}){0,8192}$/;
export const MAX_MESSAGE = 2000;
const ERC1271_MAGIC = '0x1626ba7e';
const ERC1271_ABI = [{ type: 'function', name: 'isValidSignature', stateMutability: 'view', inputs: [{ name: 'hash', type: 'bytes32' }, { name: 'signature', type: 'bytes' }], outputs: [{ type: 'bytes4' }] }];
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 24 URL-safe characters (144 random bits): the join code in ?c=. Stored only as its SHA-256. */
export const newCode = () => randomBytes(18).toString('base64url');
export const codeHashOf = (code) => sha256(`leeway-crew-code:${code}`);
/** 32 alphanumeric characters (EIP-4361 nonces must be alphanumeric, at least 8). */
export const newNonce = () => Array.from({ length: 32 }, () => ALNUM[randomInt(ALNUM.length)]).join('');
/** A Telegram @username label (the only label form that may start with "@" or go into the signed statement). */
export const USERNAME_LABEL_RE = /^@[A-Za-z0-9_]{4,32}$/;
export const isUsernameLabel = (label) => typeof label === 'string' && USERNAME_LABEL_RE.test(label);
/**
 * The Telegram account as the join page shows it: "@username", else the first name (control, bidi and zero-width
 * characters removed, leading "@" look-alikes removed so it can never pass for a @username, 40 characters at most),
 * else null. Kept only with the join code. A first name never goes into the signed statement (red team AO P2-3): the
 * page shows it next to the numeric id, with a pointer to /myid.
 */
export function accountLabel(from) {
  const u = String(from?.username ?? '');
  if (/^[A-Za-z0-9_]{4,32}$/.test(u)) return `@${u}`;
  const name = [...String(from?.first_name ?? '').normalize('NFKC')].filter((ch) => { const cp = ch.codePointAt(0); return cp >= 0x20 && !(cp >= 0x7f && cp <= 0x9f) && !(cp >= 0x200b && cp <= 0x200f) && !(cp >= 0x202a && cp <= 0x202e) && !(cp >= 0x2066 && cp <= 0x2069) && cp !== 0xfeff && !(cp >= 0xe0000 && cp <= 0xe007f); }).join('')
    .replace(/\s+/g, ' ').replace(/^[\s@＠﹫]+/u, '').trim();
  return name ? [...name].slice(0, 40).join('') : null;
}
/** The part of a label that may go into the one-line EIP-4361 statement: a @username only. */
const statementLabel = (label) => (isUsernameLabel(label) ? label : null);
/** The statement binds the Telegram account (EIP-4361 statements are one line). */
export const statementFor = (tgUserId, label = null) => `This links this wallet to Telegram account ${tgUserId}${statementLabel(label) ? ` (${statementLabel(label)})` : ''} for Leeway Crew Pass. It is not a transaction and cannot move funds.`;

/**
 * The exact message the wallet signs. EIP-4361 fixes the first line ("<domain> wants you to sign in with your Ethereum
 * account:"), so wallets recognise it as a sign-in request and can warn when the page's origin is not leeway.icu.
 */
export function buildMessage({ address, tgUserId, label = null, nonce, issuedAt, expiresAt }) {
  return createSiweMessage({
    domain: SIWE.domain, address: checksum(address), statement: statementFor(tgUserId, label), uri: SIWE.uri, version: SIWE.version,
    chainId: SIWE.chainId, nonce, issuedAt: new Date(issuedAt), expirationTime: new Date(expiresAt),
  });
}

export class LinkError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new LinkError(status, code, message); };

/**
 * Read-only signature checks.
 *   EOA: recoverMessageAddress (EIP-191) of a 65-byte signature must give the address.
 *   EIP-7702 account (code 0xef0100 + delegate): EOA recovery only. Its delegate's isValidSignature is never asked,
 *   so a permissive delegate cannot let anyone link the account.
 *   Contract wallet: eth_getCode non-empty, a signature of at least 65 bytes (an empty or short one is refused before
 *   any call), then isValidSignature(hashMessage(message), signature) via eth_call must return 0x1626ba7e (ERC-1271).
 *   The RPC's chain id is checked once (Robinhood Chain, 4663).
 * -> { ok: true, kind: 'eoa'|'erc1271' } | { ok: false, reason: 'bad_signature'|'chain_unavailable' }
 */
export function makeSignatureVerifier({ rpcUrl, chainId = SIWE.chainId, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  let id = 0; let verified = false;
  async function call(method, params) {
    let r;
    try { r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs) }); } catch (e) { throw Object.assign(new Error(`rpc ${method}: network error (${e.name})`), { network: true }); }
    if (!r.ok) throw Object.assign(new Error(`rpc ${method}: HTTP ${r.status}`), { network: true });
    const j = await r.json();
    if (j.error) throw Object.assign(new Error(`rpc ${method}: ${String(j.error.message || 'error').slice(0, 120)}`), { rpcError: true });
    return j.result;
  }
  return {
    async verify({ address, message, signature }) {
      if (/^0x[0-9a-fA-F]{130}$/.test(signature)) {
        try { if (lc(await recoverMessageAddress({ message, signature })) === lc(address)) return { ok: true, kind: 'eoa' }; } catch { /* not a valid EOA signature: try ERC-1271 */ }
      }
      if (!/^0x(?:[0-9a-fA-F]{2}){65,}$/.test(signature)) return { ok: false, reason: 'bad_signature' }; // ERC-1271 needs >= 65 bytes
      let code;
      try {
        if (!verified) { const cid = Number(BigInt(await call('eth_chainId', []))); if (cid !== chainId) throw Object.assign(new Error(`RPC chain id ${cid} is not ${chainId}`), { network: true }); verified = true; }
        code = await call('eth_getCode', [lc(address), 'latest']);
      } catch (e) { return { ok: false, reason: 'chain_unavailable', error: e.message }; }
      if (typeof code !== 'string' || !/^0x[0-9a-fA-F]*$/.test(code) || code === '0x') return { ok: false, reason: 'bad_signature' };
      if (/^0xef0100[0-9a-fA-F]{40}$/i.test(code)) return { ok: false, reason: 'bad_signature' }; // EIP-7702: EOA recovery only
      let res;
      try {
        res = await call('eth_call', [{ to: lc(address), data: encodeFunctionData({ abi: ERC1271_ABI, functionName: 'isValidSignature', args: [hashMessage(message), signature] }) }, 'latest']);
      } catch (e) { return e.rpcError ? { ok: false, reason: 'bad_signature' } : { ok: false, reason: 'chain_unavailable', error: e.message }; }
      return typeof res === 'string' && res.length === 66 && lc(res).startsWith(ERC1271_MAGIC) ? { ok: true, kind: 'erc1271' } : { ok: false, reason: 'bad_signature' };
    },
  };
}

/**
 * @param {object} o
 * @param {object} o.store        lib/store.mjs
 * @param {object} o.cfg          normalised config
 * @param {object} o.verifier     makeSignatureVerifier(...)
 * @param {Function} o.exclusions makeExclusions(cfg): throws while the exclusions file is malformed (fail closed)
 */
export function createLinker({ store, cfg, verifier, exclusions, now = Date.now, log = () => {}, launched = null, ownerId = '' }) {
  const open = () => { if (!isOpen(cfg)) fail(503, 'closed', 'Crew Pass is not open yet.'); };
  /**
   * The launch switch (red team AO P3-1): while config.json "launched" is false, a join code links only for the owner
   * (CREW_OWNER_ID, soft launch) and accounts that are already members, whatever the bot issued before a rollback.
   * Checked at the link (the step that changes anything); the bot also freezes such codes when the switch goes off.
   */
  const owner = /^\d{1,15}$/.test(String(ownerId ?? '').trim()) ? String(ownerId).trim() : '';
  const launchGate = (c) => {
    if (typeof launched !== 'function' || launched() === true) return;
    // in the crew already (a wallet, a move in, or a pass state); a row made only for burn-paid agent alerts does not count
    if ((owner && String(c.tgUserId) === owner) || (store.isCrewMemberTg ? store.isCrewMemberTg(c.tgUserId) : store.getMemberByTg(c.tgUserId))) return;
    fail(503, 'not_launched', 'Crew Pass is not launched yet. Follow https://t.me/leewaymcp for the launch.');
  };
  const excludedSet = () => { try { return exclusions(); } catch (e) { log(e.message); return fail(503, 'exclusions_invalid', 'Linking is paused for maintenance. Please try again later.'); } };
  const checkAddress = (address) => {
    if (typeof address !== 'string' || !isAddr(address) || lc(address) === ZERO) fail(400, 'bad_address', 'That is not a valid wallet address.');
    if (excludedSet().has(lc(address))) fail(403, 'excluded', 'This address cannot back a Crew Pass (a burn or pool address, the token, or on the published exclusions list).');
  };
  const codeOf = (code) => {
    if (typeof code !== 'string' || !CODE_RE.test(code)) fail(400, 'bad_code', 'This join link is not valid. Send /crew to the bot for a new one.');
    const h = codeHashOf(code); const c = store.getCode(h);
    if (!c) fail(404, 'code_unknown', 'This join link is not valid. Send /crew to the bot for a new one.');
    if (c.revoked) fail(410, 'code_replaced', 'A newer join link replaced this one. Use the latest link the bot sent you.');
    if (c.usedAt) fail(410, 'code_used', 'This join link was already used. Send /crew to the bot for a new one.');
    return c;
  };

  /** A one-time join link for a Telegram user (the bot calls this for /crew). label: accountLabel(msg.from). */
  function issueCode(tgUserId, chatId, label = null, lang = null) {
    open();
    const code = newCode();
    try { const { expiresAt } = store.createCode(tgUserId, chatId, codeHashOf(code), label, lang); return { code, url: `${JOIN_URL}?c=${code}`, expiresAt }; } catch (e) {
      if (e instanceof CrewError) throw Object.assign(new LinkError(429, 'too_many_codes', e.message), e.i18n ? { i18n: e.i18n } : {});
      throw e;
    }
  }

  /**
   * POST /api/crew/nonce {code, address?} -> the SIWE parameters (and the full message when the address is known).
   * The code must still be unused and within its 10 minutes; the nonce is valid for nonceTtlMinutes, never longer
   * than the code, and works once. account: the Telegram account the wallet would be linked to. A frozen code, or a
   * non-member's code while the launch switch is off, is refused here as link() refuses it, so the page never asks the
   * wallet to sign a message that cannot link (launch review K-1).
   */
  function nonce({ code, address } = {}) {
    open();
    const c = codeOf(code);
    launchGate(c);
    if (c.frozen) fail(503, 'not_launched', 'Crew Pass is not launched yet. Follow https://t.me/leewaymcp for the launch.');
    if (c.expiresAt <= now()) fail(410, 'code_expired', 'This join link expired (links work for 10 minutes). Send /crew to the bot for a new one.');
    if (address !== undefined && address !== null && address !== '') checkAddress(address);
    else address = null;
    const issuedAt = Math.floor(now() / 1000) * 1000; const expiresAt = Math.min(issuedAt + cfg.nonceTtlMs, c.expiresAt);
    const n = newNonce();
    try { store.addNonce({ nonce: n, codeHash: c.codeHash, address, issuedAt, expiresAt }); } catch (e) { if (e instanceof CrewError) fail(429, 'too_many_nonces', e.message); throw e; }
    return {
      domain: SIWE.domain, uri: SIWE.uri, version: SIWE.version, chainId: SIWE.chainId, nonce: n,
      statement: statementFor(c.tgUserId, c.label), issuedAt: new Date(issuedAt).toISOString(), expirationTime: new Date(expiresAt).toISOString(),
      account: { id: String(c.tgUserId), label: c.label, username: isUsernameLabel(c.label) }, codeExpiresAt: new Date(c.expiresAt).toISOString(),
      address: address ? checksum(address) : null,
      ...(address && { message: buildMessage({ address, tgUserId: c.tgUserId, label: c.label, nonce: n, issuedAt, expiresAt }) }),
    };
  }

  /**
   * POST /api/crew/link {code, address, message, signature}. Checks, in order: the code (unused), the message fields
   * (domain, URI, version, chain, address), the nonce (exists, made for THIS code, unused, unexpired), the exact
   * message the server would have built (so the Telegram account, times and every line are bound), then the nonce is
   * spent and the signature checked. The code must still be within its 10 minutes. A refused attempt leaves no wallet
   * address in the nonce row. -> { memberId, tgUserId, chatId, address, kind, movedFrom, pendingMove, keptFrom, already }
   */
  async function link({ code, address, message, signature } = {}) {
    open();
    if (typeof message !== 'string' || !message || message.length > MAX_MESSAGE || message.includes('\r')) fail(400, 'bad_message', 'The signed message is missing or malformed.');
    if (typeof signature !== 'string' || !SIG_RE.test(signature)) fail(400, 'bad_signature_format', 'The signature is missing or malformed.');
    if (typeof address !== 'string' || !isAddr(address)) fail(400, 'bad_address', 'That is not a valid wallet address.');
    const c = codeOf(code);
    launchGate(c);
    let p;
    try { p = parseSiweMessage(message); } catch { p = null; }
    if (!p || !p.domain || !p.address || !p.nonce) fail(400, 'bad_message', 'The signed message is not a Leeway sign-in message.');
    if (p.domain !== SIWE.domain) fail(400, 'wrong_domain', `The message was made for ${String(p.domain).slice(0, 60)}, not leeway.icu. Do not sign messages for other sites.`);
    if (p.uri !== SIWE.uri) fail(400, 'wrong_uri', 'The message is for another page.');
    if (p.version !== SIWE.version) fail(400, 'bad_message', 'Unsupported sign-in message version.');
    if (p.chainId !== SIWE.chainId) fail(400, 'wrong_chain', `The message is for chain ${String(p.chainId).slice(0, 12)}, not Robinhood Chain (4663).`);
    if (lc(p.address) !== lc(address)) fail(400, 'wrong_address', 'The message was made for another wallet.');
    const n = NONCE_RE.test(String(p.nonce)) ? store.getNonce(p.nonce) : null;
    if (!n) fail(400, 'nonce_unknown', 'This sign-in request is unknown. Reload the page from your join link and try again.');
    if (n.codeHash !== c.codeHash) fail(403, 'nonce_other_account', 'This sign-in request belongs to another join link. Use the link the bot sent you.');
    try { return await linkWithNonce({ c, n, p, address, message, signature }); } catch (e) {
      if (e instanceof LinkError) try { store.forgetNonceAddress(n.nonce); } catch { /* best effort */ }
      throw e;
    }
  }
  async function linkWithNonce({ c, n, p, address, message, signature }) {
    if (c.frozen) fail(503, 'not_launched', 'Crew Pass is not launched yet. Follow https://t.me/leewaymcp for the launch.');
    if (c.expiresAt <= now()) fail(410, 'code_expired', 'This join link expired (links work for 10 minutes). Send /crew to the bot for a new one.');
    if (n.usedAt) fail(409, 'nonce_used', 'This sign-in request was already used. Reload the page to get a new one.');
    if (n.expiresAt <= now() || (p.expirationTime && p.expirationTime.getTime() <= now())) fail(410, 'nonce_expired', 'This sign-in request expired. Reload the page to get a new one.');
    if (n.address && n.address !== lc(address)) fail(400, 'wrong_address', 'The sign-in request was made for another wallet.');
    const expected = buildMessage({ address, tgUserId: c.tgUserId, label: c.label, nonce: n.nonce, issuedAt: n.issuedAt, expiresAt: n.expiresAt });
    if (message !== expected) fail(400, 'message_mismatch', 'The signed message differs from the one Leeway sent. Sign the message exactly as shown.');
    checkAddress(address);
    const owner = store.walletOwner(address);
    const m = store.getMemberByTg(c.tgUserId);
    if (!(m && owner === m.id) && m && store.walletsOf(m.id).length + store.movesTo(m.id).length >= cfg.linkedWalletsMax) fail(409, 'limit', `You already linked ${cfg.linkedWalletsMax} wallets, the most one member can link. Unlink one first.`);
    if (!store.consumeNonce(n.nonce)) fail(409, 'nonce_used', 'This sign-in request was already used. Reload the page to get a new one.');
    const v = await verifier.verify({ address: checksum(address), message, signature });
    if (!v.ok) {
      if (v.reason === 'chain_unavailable') { log(`signature check: chain unavailable (${String(v.error || '').slice(0, 120)})`); fail(503, 'chain_unavailable', 'Robinhood Chain could not be read to check a contract wallet. Please try again in a few minutes.'); }
      fail(401, 'bad_signature', 'The signature does not match this wallet. Sign with the wallet you connected, without changing the message.');
    }
    let r;
    try { r = store.linkWallet({ codeHash: c.codeHash, tgUserId: c.tgUserId, chatId: c.chatId, address, kind: v.kind, viaUsername: isUsernameLabel(c.label) }); } catch (e) {
      if (e instanceof CrewError && e.code === 'LIMIT') fail(409, 'limit', e.message);
      if (e instanceof CrewError && e.code === 'CODE') fail(410, 'code_used', e.message);
      if (e instanceof CrewError && e.code === 'PENDING') fail(409, 'move_pending', e.message);
      throw e;
    }
    return { memberId: r.member.id, tgUserId: c.tgUserId, chatId: r.member.chatId, label: c.label, address: lc(address), kind: v.kind, movedFrom: r.movedFrom, pendingMove: r.pendingMove, keptFrom: r.keptFrom, already: r.already };
  }

  /**
   * GET /api/crew/status?code=: a code works for status while unexpired, and for 30 minutes after it was used. The
   * answer never carries balances (memberView), so a forwarded link shows no amounts.
   */
  function memberForCode(code) {
    if (typeof code !== 'string' || !CODE_RE.test(code)) fail(400, 'bad_code', 'This join link is not valid.');
    const c = store.getCode(codeHashOf(code));
    const t = now();
    if (!c || ((c.revoked || c.frozen) && !c.usedAt) || (!c.usedAt && c.expiresAt <= t) || (c.usedAt && t - c.usedAt > 30 * 60_000)) fail(404, 'code_unknown', 'This join link is not valid any more. Send /status to the bot.');
    return { code: c, member: store.getMemberByTg(c.tgUserId) };
  }

  return { issueCode, nonce, link, memberForCode };
}
