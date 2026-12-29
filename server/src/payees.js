// Never a payee (1.12, red team D2 R2): addresses an x402 or MPP payment, or an EIP-3009 transfer authorization signed
// through the firewall, is never made out to, whatever the limits, grants, sessions, mandates or the owner say. A payment
// there is lost: nobody can spend from the address, or it is a contract Leeway itself uses that credits a plain token
// transfer to no one.
//
//   1. burn and zero addresses, on every chain: x402index.js isBurnPayTo (every low address 0x0 to 0xffff: the
//      precompiles and chain system addresses such as the ArbOS precompiles on Arbitrum and Orbit chains; 0x…dEaD; the
//      exact vanity burn addresses in BURN_PAY_TO_EXACT; Solana's system program and incinerator). No key signs for a low
//      address and a contract address is a hash (CREATE / CREATE2), so no merchant account lives there. The index facts
//      use the same set (community/x402-index/lib.mjs keeps a checked copy).
//   2. Leeway's own pinned infrastructure contracts, on every chain: Permit2, the x402 upto proxy (x402UptoPermit2Proxy)
//      and Circle's GatewayWallet (testnet and mainnet). A plain EIP-3009 `to` there is credited to no one.
//   3. The pinned stablecoin contracts, on every chain (not only the option's own chain): every X402_USDC pin (USDC, and
//      USDG on Robinhood Chain), USDC on Arc whether or not LEEWAY_CIRCLE=preview is on, and the curated USDC, USDT and
//      DAI of onchain.js TOKENS. A token contract is never a merchant's account.
//   4. Public executor contracts (public-executors.js), on every chain: contracts anyone can make move the tokens they
//      hold (Multicall3 and the other multicalls, Safe's MultiSendCallOnly, the Uniswap routers' public sweeps, a trusted
//      forwarder that forwards any signed request, the Uniswap and PancakeSwap position managers). A token sent there can
//      be taken by whoever calls it next. The table lists, per address, the chains where its code was read and checked
//      (with the code hash). The address is refused on every chain: on a chain where its code was not read it may hold
//      other code or none, and the refusal says so. The table is pinned by its SHA-256 (PUBLIC_EXECUTORS_SHA256): a table
//      edited without updating its pin stops the module from loading. The entries marked anyCall (they call any contract
//      for any caller: the multicalls, MultiSendCallOnly, the forwarder) are also never the spender of a signed permit
//      (anyCallSpender; the firewall refuses one): an allowance to one can be used by anyone. From 1.13 they are never
//      the spender or operator of a transaction either (anyCallGrant, anyCallSimGrant: approve, increaseAllowance,
//      Permit2 approve, setApprovalForAll and the other allowance setters; send_transaction, the firewall and every
//      signer refuse one), nor of a typed-data signature the firewall does not decode (anyCallTypedParty).
//
// Exact addresses and one fixed range only: no pattern, no heuristic, nothing read from the network. Set 1 matches only
// an address with 36 leading zero hex digits or an exact listed address; sets 2, 3 and 4 are exact addresses. A real
// merchant's address cannot fall into any of them by chance, so this check cannot be turned against a legitimate
// merchant. Not covered (documented limit, docs/POLICY.md): other vanity burns (an address that merely looks like a
// burn is never guessed), and system contracts above 0xffff.
import { createHash } from 'node:crypto';
import { X402_USDC, pinSymbol, CHAINS } from './data.js';
import { GATEWAY_WALLETS, ARC_X402_USDC, ARC_CHAINS } from './circle.js';
import { PUBLIC_EXECUTORS, PUBLIC_EXECUTORS_SHA256 } from './public-executors.js';
import { TOKENS, approvalScan } from './onchain.js';
import { knownToken } from './contracts.js';
import { burnPayToName, BURN_PAY_TO_HINT } from './x402index.js';

const lc = (s) => String(s ?? '').toLowerCase();

/** Permit2 (the same address on every EVM chain). */
export const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
/** The x402 upto proxy (x402UptoPermit2Proxy), the Permit2 spender of every x402 "upto" payment Leeway signs. */
export const X402_UPTO_PROXY = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';

// address (lower case) -> what it is, for a refusal. Fixed text, built here from pins: never other input. The Map stays
// private and every row is frozen: other modules get the read-only view INFRA (exported as NEVER_A_PAYEE)
const ROWS = new Map();
const put = (address, what) => { const a = lc(address); if (/^0x[0-9a-f]{40}$/.test(a) && !ROWS.has(a)) ROWS.set(a, Object.freeze(what)); };
put(PERMIT2_ADDRESS, { kind: 'infrastructure', name: 'Permit2' });
put(X402_UPTO_PROXY, { kind: 'infrastructure', name: 'the x402 upto proxy (x402UptoPermit2Proxy)' });
for (const [chain, a] of Object.entries(GATEWAY_WALLETS)) put(a, { kind: 'infrastructure', name: `Circle's GatewayWallet${/testnet|sepolia|amoy/.test(chain) ? ' (testnet)' : ''}` });
for (const [chain, p] of Object.entries({ ...X402_USDC, ...ARC_X402_USDC })) put(p.address, { kind: 'stablecoin', name: `the ${pinSymbol(p)} token contract on ${chain}` });
for (const [chain, list] of Object.entries(TOKENS)) for (const sym of ['USDC', 'USDT', 'DAI']) if (list[sym]) put(list[sym][0], { kind: 'stablecoin', name: `the ${sym} token contract on ${chain}` });

/** SHA-256 of a public-executor table: one line per deployment, "name\thow\tanyCall\taddress\tchain\tcodehash", sorted. */
export function publicExecutorsDigest(table) {
  const lines = [];
  for (const e of table ?? []) for (const [address, chains] of Object.entries(e?.deployments ?? {})) for (const [chain, hash] of Object.entries(chains ?? {})) lines.push([e.name, e.how, e.anyCall, address, chain, hash].join('\t'));
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}
/** What is wrong with a public-executor table (empty when it is sound and matches `pin`, its SHA-256). */
export function publicExecutorProblems(table, pin) {
  const errors = [], seen = new Set(), chainNames = new Set([...Object.keys(CHAINS), ...Object.keys(ARC_CHAINS)]);
  if (!Array.isArray(table) || !table.length) return ['the public-executor table is empty or not a list'];
  for (const e of table) {
    // the digest joins fields with a tab and lines with a newline: neither may appear in a field
    if (typeof e?.name !== 'string' || !/^[\w .()'-]{2,80}$/.test(e.name) || typeof e.how !== 'string' || !/^[^\t\n\r]{1,200}$/.test(e.how)) { errors.push(`entry ${JSON.stringify(e?.name)}: a name and a "how" (one line, at most 200 characters) are required`); continue; }
    if (typeof e.anyCall !== 'boolean') errors.push(`${e.name}: anyCall must be true or false`);
    const deps = Object.entries(e.deployments ?? {});
    if (!deps.length) errors.push(`${e.name}: no deployment`);
    for (const [address, chains] of deps) {
      if (!/^0x[0-9a-f]{40}$/.test(address)) errors.push(`${e.name}: ${address} is not a lower-case address`);
      if (seen.has(address)) errors.push(`${e.name}: ${address} is listed twice`);
      seen.add(address);
      const list = Object.entries(chains ?? {});
      if (!list.length) errors.push(`${e.name}: ${address} names no chain`);
      for (const [chain, hash] of list) {
        // (a chain removed from data.js CHAINS must leave the table in the same change, or the server does not start)
        if (!chainNames.has(chain)) errors.push(`${e.name}: ${address} names ${chain}, not a Leeway chain`);
        if (!/^0x[0-9a-f]{64}$/.test(String(hash))) errors.push(`${e.name}: ${address} on ${chain}: the code hash is not 32 bytes of hex`);
      }
    }
  }
  const digest = publicExecutorsDigest(table);
  if (digest !== pin) errors.push(`the public-executor table's SHA-256 is ${digest}, the pinned value is ${pin} (the table was edited: reinstall the package)`);
  return errors;
}
{
  const problems = publicExecutorProblems(PUBLIC_EXECUTORS, PUBLIC_EXECUTORS_SHA256);
  if (problems.length) throw new Error(`server/src/public-executors.js: ${problems.join('; ')}`);
}
for (const e of PUBLIC_EXECUTORS) for (const [address, chains] of Object.entries(e.deployments)) put(address, { kind: 'public-executor', name: e.name, how: e.how, chains: Object.freeze(Object.keys(chains).sort()), anyCall: e.anyCall });
// a read-only view of ROWS with the Map's read methods (get, has, keys, values, entries, forEach, size, iteration)
const INFRA = Object.freeze({
  get: (a) => ROWS.get(a), has: (a) => ROWS.has(a), keys: () => ROWS.keys(), values: () => ROWS.values(), entries: () => ROWS.entries(),
  forEach: (f) => ROWS.forEach((v, k) => f(v, k, INFRA)), get size() { return ROWS.size; }, [Symbol.iterator]: () => ROWS.entries(),
});
/** The never-a-payee contracts (sets 2, 3 and 4), read-only (rows frozen): lower-case address -> { kind: 'infrastructure' |
 *  'stablecoin', name } or { kind: 'public-executor', name, how, chains, anyCall } (chains: where its code was read and
 *  checked; it is refused on every chain. anyCall: it calls any contract for any caller). */
export const NEVER_A_PAYEE = INFRA;

const NOT_CREDITED_HINT = 'a token sent there with a transfer authorization is credited to no one, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';

/**
 * Why `address` is never a payee, or null. Every set applies on every chain; `chain` (a Leeway chain name or null) only
 * changes the wording for a public executor on a chain where its code was not read.
 * @returns {{ kind: 'burn' | 'infrastructure' | 'stablecoin' | 'public-executor', what: string, hint: string } | null}
 * `what` names the address ("the burn address 0x…dEaD", "the reserved low address 0x…0064 (…)", "Permit2 (0x0000…8ba3)",
 * "the USDC token contract on base (0x8335…2913)", "Multicall3 (0xca11…ca11)"); fixed text, never other input.
 */
export function neverAPayee(chain, address) {
  if (typeof address !== 'string') return null;
  const burn = burnPayToName(address);
  if (burn) return { kind: 'burn', what: burn, hint: BURN_PAY_TO_HINT };
  const a = lc(address);
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  const c = INFRA.get(a);
  if (c?.kind === 'public-executor') {
    const ask = 'Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';
    // a chain the table does not list it on (its code there was not read, or is other code): the address may
    // hold other code there, or none (the refusal stays)
    if (typeof chain === 'string' && chain && !c.chains.includes(chain)) return { kind: c.kind, what: `the ${c.name} address (${a})`, hint: `this address holds ${c.name}, a public executor, on ${c.chains.join(', ')}: there anyone can make it move tokens it holds (${c.how}). On ${chain} the table does not list it (its code there was not read, or is other code): the address may hold other code there, or none. It is never a payee on any chain. ${ask}` };
    return { kind: c.kind, what: `${c.name} (${a})`, hint: `${c.name}: anyone can make it move tokens it holds (${c.how}), so tokens sent there can be taken by whoever calls it next and a payment there is lost. ${ask}` };
  }
  if (c) return { kind: c.kind, what: `${c.name} (${a})`, hint: c.kind === 'stablecoin' ? `a token contract is never a merchant's account: ${NOT_CREDITED_HINT}` : `a contract Leeway uses to sign payments, not a merchant's account: ${NOT_CREDITED_HINT}` };
  return null;
}

/**
 * Whether `address` is a public executor that calls any contract for any caller (the table's anyCall entries: the
 * multicalls, Safe's MultiSendCallOnly, the forwarder), on every chain, or null. An allowance to one is an allowance to
 * anyone: anyone can make it call transferFrom (or Permit2) for the owner's tokens. A router or a position manager pulls
 * only from its own caller, so an allowance to one is ordinary (null here).
 * @returns {{ what: string, hint: string } | null}
 */
export function anyCallSpender(chain, address) {
  const a = lc(address);
  const c = /^0x[0-9a-f]{40}$/.test(a) ? ROWS.get(a) : null;
  if (c?.kind !== 'public-executor' || !c.anyCall) return null;
  const unread = typeof chain === 'string' && chain && !c.chains.includes(chain) ? ` (on ${chain} the table does not list it: its code there was not read, or is other code; the address is refused as a spender on every chain)` : '';
  return { what: `${c.name} (${a})`, hint: `${c.name}: anyone can make it call any contract (${c.how}), so an allowance to it can be used by anyone to move the owner's tokens${unread}. A permit, an approval or an operator right to it is never signed` };
}

/**
 * (1.13) The first allowance or operator right that these transaction calls grant to an anyCall public executor, or null.
 * Read from the calldata (onchain.js approvalCalls, the same decoder the simulation uses: approve, increaseAllowance and
 * the other allowance setters, Permit2 approve(token, spender, amount, expiration), setApprovalForAll(operator, true),
 * the on-chain permit calls (Permit2 permit(batch) included: the spender behind its tuple offset), and the same calls
 * inside a contract's own multicall or an execution container: a smart account's execute / executeBatch, a Safe's
 * execTransaction and multiSend). Every address argument of a call that grants is checked: for these calls that is the
 * spender or operator, the granting owner and the token, and the owner and the token are never an anyCall executor.
 * - `approve(executor, 0)` is a revocation only on an ERC-20: on an ERC-721 it approves token id 0. It passes only when
 *   the contract it runs on is a token Leeway knows on this chain (`erc20`, default contracts.js knownToken); on any
 *   other contract, or when the contract is not known (an inner call whose target the decoder does not see), it is
 *   refused (fail closed: such a revocation can be made in the wallet itself).
 * - The calldata is read with onchain.js approvalScan: a batch of up to 4,096 entries is read entry by entry (elsewhere
 *   a batch of more than 64 calls counts as undecodable and is held for the owner). A part the decoder cannot read or
 *   that nests calls deeper than it reads (a multicall or execution container more than four levels deep, an
 *   undecodable batch or multiSend payload, a truncated or dirty argument, an unreadable Permit2 batch tuple) is refused
 *   when that part's raw calldata names an anyCall executor's 20-byte address (at a byte boundary). A container's own
 *   target and the parts the decoder read are not scanned: calling Multicall3, or a Safe's delegatecall to
 *   MultiSendCallOnly, grants it nothing.
 * Other revocations grant nothing (setApprovalForAll(operator, false), a Permit2 approve of 0, decreaseAllowance) and
 * are never refused here. A router or a position manager is not anyCall (anyCallSpender): an allowance to one is judged
 * as before.
 * @param {string|null} chain  a Leeway chain name (the known-token lookup, and the wording of the hint)
 * @param {{to?: string, data?: string}[]} calls
 * @param {{ erc20?: (address: string) => boolean }} [opts]  whether a contract is a known ERC-20 on this chain
 * @returns {{ label: string, to: string, what: string, hint: string, malformed?: string } | null}
 */
export function anyCallGrant(chain, calls, { erc20 = (a) => knownToken(chain, a) } = {}) {
  for (const c of Array.isArray(calls) ? calls : []) {
    const to = lc(c?.to);
    const items = approvalScan(c?.data ?? '0x', /^0x[0-9a-f]{40}$/.test(to) ? to : null);
    for (const g of items) {
      if (!Array.isArray(g.parties)) continue;
      if (g.grant) { for (const p of g.parties) { const any = anyCallSpender(chain, p); if (any) return { label: g.label, to: g.target ?? to, ...any }; } continue; }
      // approve(executor, 0): a revocation on an ERC-20, an approval of token id 0 on an ERC-721
      if (g.label === 'approve(address,uint256)' && g.amount === 0n) {
        const any = anyCallSpender(chain, g.parties[0]);
        let isErc20 = false;
        try { isErc20 = typeof g.target === 'string' && Boolean(erc20(g.target)); } catch { isErc20 = false; }
        if (any && !isErc20) return { label: `approve(address,uint256) of 0 (on an ERC-721 it approves token id 0; ${g.target ? 'the contract is not a token Leeway knows on this chain' : 'the contract it runs on is not known'})`, to: g.target ?? to, ...any };
      }
    }
    // a part the decoder could not read (or that nests deeper than it reads): that part's raw calldata decides
    for (const g of items) {
      if (!g.malformed) continue;
      const any = anyCallInRaw(chain, typeof g.raw === 'string' ? g.raw : c?.data);
      if (any) return { label: g.label, malformed: g.malformed, to, ...any };
    }
  }
  return null;
}

// every anyCall executor address (lower case, no 0x): the raw calldata scan for wrappers the decoder cannot read
const ANYCALL_HEX = [...ROWS].filter(([, c]) => c.kind === 'public-executor' && c.anyCall).map(([a]) => a.slice(2));
/** The first anyCall executor whose 20-byte address appears in this calldata at a byte boundary, or null. */
function anyCallInRaw(chain, data) {
  const d = lc(data ?? '');
  if (!/^0x[0-9a-f]*$/.test(d)) return null;
  for (const h of ANYCALL_HEX) {
    for (let i = d.indexOf(h, 2); i !== -1; i = d.indexOf(h, i + 1)) if (i % 2 === 0) return anyCallSpender(chain, '0x' + h);
  }
  return null;
}

/**
 * (1.13) The first allowance or operator right a simulation saw granted (onchain.js simulateTx granted_allowances: the
 * Approval, ApprovalForAll, Permit2 and operator events of the measured accounts, and the calldata grants) whose spender
 * or operator is an anyCall public executor, or null. This holds for a wrapper the calldata decoder does not know.
 * @returns {{ label: string, to: string, what: string, hint: string } | null}
 */
export function anyCallSimGrant(chain, sim) {
  for (const x of Array.isArray(sim?.granted_allowances) ? sim.granted_allowances : []) {
    if (!x || x.authority || typeof x.spender !== 'string') continue;
    const any = anyCallSpender(chain, x.spender);
    if (!any) continue;
    const label = x.from_calldata ?? (x.all ? 'setApprovalForAll (every NFT of the collection)' : x.token_id != null ? `approve (NFT #${String(x.token_id).slice(0, 80)})` : typeof x.operator === 'string' ? x.operator.slice(0, 80) : 'a token allowance');
    return { label, to: lc(x.token), ...any };
  }
  return null;
}

/** The refusal text for an anyCallGrant / anyCallSimGrant hit: what grants the right, on which contract, and why (for a
 *  wrapper the decoder cannot read: that it cannot be read, and that its calldata names the executor). */
export const anyCallGrantReason = (hit) => `${hit.label}${/^0x[0-9a-f]{40}$/.test(hit.to ?? '') ? ` on ${hit.to}` : ''} ${hit.malformed ? `cannot be read (${hit.malformed}) and its calldata names ${hit.what}, so it may grant an allowance or operator right to it` : `grants an allowance or operator right to ${hit.what}`}: ${hit.hint}`;

// typed-data fields that name whom a signature gives a right to: a spender or operator, and the delegation fields of the
// on-chain signature calls the calldata table decodes (Compound III manager, Morpho authorized, Aave credit delegation
// delegatee, BentoBox masterContract, Balancer relayer, ERC-7710 delegate); a leading underscore and the case are ignored
const TYPED_PARTY = /^_?(spender|operator|manager|authorized|delegatee|delegate|mastercontract|relayer)$/i;
// the flag that says whether the right is given (PermitForAll and BentoBox approved, Compound III isAllowed, Morpho
// isAuthorized): a struct whose flags are all JSON false gives nothing to the party fields beside it (a signed
// revocation), unless the struct (or a struct inside it) also carries an amount-like field or an `allowed` flag that is
// not false: { spender, value: max, approved: false } is no revocation. A permit the firewall decodes (EIP-2612, DAI,
// Permit2) is judged before this, whatever its amount or flag
const TYPED_FLAG = /^_?(approved|isallowed|isauthorized)$/i;
const TYPED_AMOUNT = /^_?(value|values|amount|amounts|allowance|allowances|wad|limit|cap)$/i;
const TYPED_ALLOWED = /^_?allowed$/i;
// the walk's bounds: well above the typed-data validator's own (canonical.js: 32 levels, 1,024 list entries, 64 fields);
// typed data beyond them is refused (fail closed), never passed unread
const TYPED_MAX_DEPTH = 64, TYPED_MAX_VALUES = 1_000_000;
/**
 * (1.13) A typed-data signature whose message names an anyCall public executor in a party field (spender, operator,
 * manager, authorized, delegatee, delegate, masterContract, relayer; any case, an optional leading underscore), at any
 * depth (a permit the firewall does not decode, such as PermitForAll(owner, operator, …), a nested details struct), or
 * null. A struct whose approved / isAllowed / isAuthorized flags are all `false`, with no amount-like field (value,
 * amount, allowance, wad, limit, cap) and no `allowed` flag other than `false` in it or in a struct inside it, is a
 * signed revocation: its own party fields are not refused. Legacy eth_signTypedData (v1, a list of {type, name, value}) is read
 * the same way. Typed data nested deeper than 64 levels or holding more than 1,000,000 values is refused unread
 * (`unread: true`). The firewall and the signers refuse such a signature, as they refuse a decoded permit to one.
 * @returns {{ field: string, what: string, hint: string, unread?: boolean } | null}
 */
export function anyCallTypedParty(chain, typed) {
  const hit = (field, v) => { const any = typeof v === 'string' ? anyCallSpender(chain, v) : null; return any ? { field: String(field).slice(0, 64), ...any } : null; };
  // an amount-like field, or an `allowed` flag that is not JSON false, in this struct or a struct inside it (bounded;
  // past the bound it counts as found, so the struct is no revocation)
  const grantsMore = (entries) => {
    let n = 0;
    const look = (es, d) => {
      for (const [k, x] of es) {
        if (++n > 10_000 || d > 16) return true;
        if (TYPED_AMOUNT.test(String(k)) || (TYPED_ALLOWED.test(String(k)) && x !== false)) return true;
        const kids = Array.isArray(x) ? x : x && typeof x === 'object' ? [x] : [];
        for (const y of kids) if (y && typeof y === 'object' && !Array.isArray(y) && look(Object.entries(y), d + 1)) return true;
        for (const y of kids) if (Array.isArray(y) && look(y.map((z, i) => [String(i), z]), d + 1)) return true;
      }
      return false;
    };
    return look(entries, 0);
  };
  const revoked = (entries) => { const f = entries.filter(([k]) => TYPED_FLAG.test(String(k))); return f.length > 0 && f.every(([, v]) => v === false) && !grantsMore(entries); };
  if (Array.isArray(typed)) {
    const list = typed.slice(0, 1024).filter((f) => f && typeof f === 'object');
    if (revoked(list.map((f) => [f.name, f.value]))) return null;
    for (const f of list) if (TYPED_PARTY.test(String(f.name ?? ''))) { const h = hit(f.name, f.value); if (h) return h; }
    return null;
  }
  const UNREAD = { field: 'message', what: 'typed data too large to read for anyCall executors', hint: `the message is nested more than ${TYPED_MAX_DEPTH} levels deep or holds more than ${TYPED_MAX_VALUES} values, so it is not read for a spender or operator that calls any contract for any caller; it is never signed`, unread: true };
  let seen = 0;
  const walk = (v, depth, key) => {
    if (v == null) return null;
    if (++seen > TYPED_MAX_VALUES || depth > TYPED_MAX_DEPTH) return UNREAD;
    if (typeof v === 'string') return key != null && TYPED_PARTY.test(key) ? hit(key, v) : null;
    if (Array.isArray(v)) { for (const x of v) { const h = walk(x, depth + 1, key); if (h) return h; } return null; }
    if (typeof v === 'object') {
      const entries = Object.entries(v);
      const off = revoked(entries);
      for (const [k, x] of entries) { if (off && typeof x === 'string') continue; const h = walk(x, depth + 1, k); if (h) return h; }
    }
    return null;
  };
  const m = typed && typeof typed === 'object' ? typed.message : null;
  return walk(m, 0, null);
}

/** The refusal text for an anyCallTypedParty hit. */
export const anyCallTypedReason = (hit, label = 'the typed data') => (hit.unread ? `${label}: ${hit.what}: ${hit.hint}` : `${label} names ${hit.what} as its ${hit.field}: ${hit.hint}`);
