// Canonical JSON-RPC for the firewall (firewall.js). The firewall decides on what it parsed, so what it forwards must
// be exactly that: never the client's bytes. Upstreams read JSON in other ways than JSON.parse does (Go's
// encoding/json matches object keys to struct fields case-insensitively, folding "K" (U+212A) to "k" and "ſ" (U+017F)
// to "s", and the last occurrence wins), so a request that is ambiguous to any reader is refused, and a request that
// is not is rebuilt from the fields the firewall validated:
//   - parseRpcJson: JSON with duplicate keys refused at any depth after Unicode case folding, "__proto__" refused,
//     nesting bounded; numbers that are not exact safe integers are kept as AmbiguousNumber (serialised like
//     JSON.parse would read them, refused wherever an integer is read);
//   - txObject / callObject: transaction fields from a fixed list, canonical quantities and hex, rebuilt;
//   - canonicalTypedData: EIP-712 data validated against its own types (strict addresses, booleans, integers in range,
//     sized bytes, no missing or extra fields), checked and hashed with viem, rebuilt as canonical JSON.
import { isAddress, validateTypedData, hashTypedData } from 'viem';
import { isHexBytes, MAX_HEX_DATA } from './hex.js';
import { delegationFacts, isSetCodeType } from './eip7702-core.js';

/** Thrown for a request the firewall refuses; `kind` is 'invalid' (malformed) or 'refused' (never forwarded). */
export class CanonError extends Error { constructor(message, kind = 'invalid') { super(message); this.kind = kind; } }
const invalid = (m) => new CanonError(m, 'invalid');
const refused = (m) => new CanonError(m, 'refused');

/** Unicode case folding as far as key matching goes (Go encoding/json, case-insensitive matchers). */
export const foldKey = (k) => String(k).toLowerCase().toUpperCase().toLowerCase();

/** A JSON number that is not an exact safe integer (fraction, exponent, or beyond 2^53): serialised as JSON.parse would read it. */
export class AmbiguousNumber {
  constructor(raw) { this.raw = raw; }
  toJSON() { return Number(this.raw); }
}
const MAX_DEPTH = 64;

/**
 * Strict JSON for JSON-RPC bodies. Refuses duplicate keys (case-insensitively, at any depth), "__proto__" keys,
 * nesting deeper than 64 and trailing data. @returns {{value?: any, error?: string}}
 */
export function parseRpcJson(text) {
  const s = String(text);
  let i = 0;
  const fail = (why) => { throw new SyntaxError(`${why} at position ${i}`); };
  const ws = () => { while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++; };
  const str = () => {
    i++;
    let out = '';
    for (;;) {
      if (i >= s.length) fail('unterminated string');
      const ch = s[i];
      if (ch === '"') { i++; return out; }
      if (ch < ' ') fail('control character in a string');
      if (ch === '\\') {
        const e = s[i + 1];
        const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e in map) { out += map[e]; i += 2; continue; }
        if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16)); i += 6; continue; }
        fail('invalid escape in a string');
      }
      out += ch; i++;
    }
  };
  const value = (depth) => {
    if (depth > MAX_DEPTH) fail(`nesting deeper than ${MAX_DEPTH}`);
    ws();
    const ch = s[i];
    if (ch === '{') {
      i++;
      const obj = {}, folded = new Map();
      ws();
      if (s[i] === '}') { i++; return obj; }
      for (;;) {
        ws();
        if (s[i] !== '"') fail('expected a key in double quotes');
        const k = str();
        if (k === '__proto__') fail('a "__proto__" key');
        const f = foldKey(k);
        if (folded.has(f)) fail(folded.get(f) === k ? `duplicate key "${k.slice(0, 64)}"` : `keys "${folded.get(f).slice(0, 64)}" and "${k.slice(0, 64)}" differ only in case`);
        folded.set(f, k);
        ws();
        if (s[i] !== ':') fail('expected ":"');
        i++;
        obj[k] = value(depth + 1);
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return obj; }
        fail('expected "," or "}"');
      }
    }
    if (ch === '[') {
      i++;
      const arr = [];
      ws();
      if (s[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return arr; }
        fail('expected "," or "]"');
      }
    }
    if (ch === '"') return str();
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i, i + 400));
    if (m) {
      i += m[0].length;
      const n = Number(m[0]);
      if (!Number.isFinite(n)) fail('number out of range');
      return !m[2] && !m[3] && Number.isSafeInteger(n) && m[0] !== '-0' ? n : new AmbiguousNumber(m[0]);
    }
    for (const [w, v] of [['true', true], ['false', false], ['null', null]]) if (s.startsWith(w, i)) { i += w.length; return v; }
    fail(i >= s.length ? 'unexpected end of input' : `unexpected "${ch}"`);
  };
  try {
    const v = value(0);
    ws();
    if (i < s.length) fail('unexpected data after the end of the JSON value');
    return { value: v };
  } catch (e) { return { error: e.message }; }
}

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof AmbiguousNumber);
/** Plain data (what parseRpcJson returns) back to plain JSON values; AmbiguousNumber becomes its number. */
export const toPlain = (v) => JSON.parse(JSON.stringify(v));

/* ---------------- quantities, hex, addresses ---------------- */
const QTY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
/** A canonical JSON-RPC quantity (0x, no leading zeros, at most 256 bits) as a bigint, or a CanonError. */
export function quantity(v, what) {
  if (typeof v !== 'string' || !QTY.test(v)) throw invalid(`"${what}" must be a canonical hex quantity (0x0, 0x1a: 0x prefix, no leading zeros)`);
  return BigInt(v);
}
const qtyOut = (b) => '0x' + b.toString(16);
// calldata and typed-data bytes: whole bytes, at most MAX_HEX_DATA characters (the request body cap), checked linearly
const hexData = (v) => isHexBytes(v, { max: MAX_HEX_DATA });
/** A strict 0x address: 40 hex digits, all lower or all upper case, or a valid EIP-55 checksum. */
export const strictAddress = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) && isAddress(v, { strict: !/^0x([0-9a-f]{40}|[0-9A-F]{40})$/.test(v) });

/* ---------------- transaction objects ---------------- */
export const TX_KEYS = ['from', 'to', 'value', 'data', 'input', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId', 'type', 'accessList'];
const QTY_KEYS = ['value', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId'];
const TX_TYPES = new Set(['0x0', '0x1', '0x2']);

function accessList(v, what) {
  if (!Array.isArray(v)) throw invalid(`"${what}.accessList" must be a list`);
  if (v.length > 256) throw refused(`"${what}.accessList" has more than 256 entries`);
  return v.map((e, k) => {
    if (!isPlainObject(e)) throw invalid(`${what}.accessList[${k}] must be an object`);
    for (const key of Object.keys(e)) if (key !== 'address' && key !== 'storageKeys') throw invalid(`${what}.accessList[${k}] has an unknown key "${key.slice(0, 64)}" (expected address, storageKeys)`);
    if (!strictAddress(e.address)) throw invalid(`${what}.accessList[${k}].address is not a valid address`);
    if (!Array.isArray(e.storageKeys) || e.storageKeys.length > 1024 || e.storageKeys.some((x) => typeof x !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(x))) throw invalid(`${what}.accessList[${k}].storageKeys must be a list of 32-byte hex values`);
    return { address: e.address.toLowerCase(), storageKeys: e.storageKeys.map((x) => x.toLowerCase()) };
  });
}

/**
 * A transaction object (eth_sendTransaction / eth_signTransaction) rebuilt from the fields the firewall knows. Keys
 * must match exactly; anything else (another spelling, gasLimit, blob or EIP-7702 fields) is refused.
 * @returns {{tx: object, from: string, to: string|null, data: string, valueWei: bigint, chainId: bigint|null}}
 *   `tx` is what is forwarded
 */
export function txObject(raw, what = 'transaction', { allowed = TX_KEYS } = {}) {
  if (!isPlainObject(raw)) throw invalid(`the ${what} must be an object`);
  // EIP-7702: an authorization list (or type 0x4) hands the account to the delegate. Refused outright, with the delegate
  // named, before any other field is read; a delegation is made or removed in the wallet itself, never through the firewall
  if (Object.hasOwn(raw, 'authorizationList') || isSetCodeType(raw.type)) throw refused(delegationRefusal(raw.authorizationList, { chainId: raw.chainId, account: strictAddress(raw.from) ? raw.from : null }));
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) throw invalid(`the ${what} has an unknown field "${k.slice(0, 64)}" (the firewall forwards only ${allowed.join(', ')})`);
  const tx = {};
  if (raw.from != null) {
    if (!strictAddress(raw.from)) throw invalid('"from" must be a valid address: the firewall evaluates the sending account (set the account on the client)');
    tx.from = raw.from.toLowerCase();
  }
  if (raw.to != null && raw.to !== '') {
    if (!strictAddress(raw.to)) throw invalid('"to" is not a valid address (all lower case, or a correct EIP-55 checksum)');
    tx.to = raw.to.toLowerCase();
  }
  for (const k of QTY_KEYS) if (raw[k] != null) tx[k] = qtyOut(quantity(raw[k], k));
  if (raw.type != null) {
    const t = qtyOut(quantity(raw.type, 'type'));
    if (!TX_TYPES.has(t)) throw refused(`transaction type ${t} is not supported through the firewall (0x0, 0x1, 0x2)`);
    tx.type = t;
  }
  for (const k of ['data', 'input']) {
    if (raw[k] == null) continue;
    if (!hexData(raw[k])) throw invalid(`"${k}" must be 0x-prefixed hex bytes`);
    tx[k] = raw[k].toLowerCase();
  }
  if (tx.data != null && tx.input != null && tx.data !== tx.input) throw refused('"data" and "input" differ: a node could run the one the firewall did not check');
  if (raw.accessList != null) tx.accessList = accessList(raw.accessList, what);
  return { tx, from: tx.from ?? null, to: tx.to ?? null, data: tx.input ?? tx.data ?? '0x', valueWei: tx.value != null ? BigInt(tx.value) : 0n, chainId: tx.chainId != null ? BigInt(tx.chainId) : null };
}

/** The refusal text for an EIP-7702 delegation (a transaction's authorizationList or type 0x4, a signed type-4 transaction). */
export const delegationRefusal = (list, opts) => `${delegationFacts(list, opts).sentence}. The firewall never forwards an EIP-7702 delegation: the owner makes or removes one in the wallet itself`;

/* ---------------- EIP-712 typed data ---------------- */
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DOMAIN_FIELDS = { name: 'string', version: 'string', chainId: 'uint256', verifyingContract: 'address', salt: 'bytes32' };
const DOMAIN_ORDER = Object.keys(DOMAIN_FIELDS);
const MAX_TYPES = 64, MAX_FIELDS = 64, MAX_ARRAY = 1024;
const isAtomic = (t) => /^(address|bool|string|bytes)$/.test(t) || (/^bytes([1-9]|[12]\d|3[0-2])$/.test(t)) || (/^u?int(\d+)$/.test(t) && (() => { const n = Number(/(\d+)$/.exec(t)[1]); return n >= 8 && n <= 256 && n % 8 === 0; })());
const DEC = /^(0|[1-9]\d*)$/, NEG = /^-[1-9]\d*$/, HEXINT = /^0x[0-9a-fA-F]{1,64}$/;

/** An EIP-712 integer: a safe-integer JSON number, a decimal string without leading zeros, or a 0x hex string. */
function integer(v, type, where) {
  const signed = type.startsWith('int'), bits = Number(/(\d+)$/.exec(type)[1]);
  let b;
  if (typeof v === 'number' && Number.isSafeInteger(v)) b = BigInt(v);
  else if (typeof v === 'string' && (DEC.test(v) || (signed && NEG.test(v)))) b = BigInt(v);
  else if (typeof v === 'string' && HEXINT.test(v)) b = BigInt(v);
  else throw invalid(`${where} (${type}) must be an integer: a JSON number up to 2^53, a decimal string without leading zeros or sign, or 0x hex`);
  const min = signed ? -(2n ** BigInt(bits - 1)) : 0n, max = signed ? 2n ** BigInt(bits - 1) - 1n : 2n ** BigInt(bits) - 1n;
  if (b < min || b > max) throw invalid(`${where} (${type}) is out of range`);
  return b;
}

/**
 * Validates EIP-712 typed data against its own types and rebuilds it. Refuses: unknown or case-colliding members,
 * malformed or non-EIP-712 types, a domain that does not match EIP712Domain, missing or extra fields, addresses that
 * are not strict 0x addresses (no ENS names, no missing prefix), booleans that are not JSON booleans, integers out of
 * range or in an ambiguous form, wrongly sized bytes. viem validates and hashes the result as a second reader.
 * @returns {{typed: object, hash: string, values: {domain: object, message: object}}} `typed` is canonical JSON
 *   (EIP712Domain included, integers as numbers up to 2^53 and decimal strings above); `values` has bigints
 */
export function canonicalTypedData(t) {
  if (!isPlainObject(t)) throw invalid('the typed data must be an object');
  for (const k of Object.keys(t)) if (!['types', 'primaryType', 'domain', 'message'].includes(k)) throw invalid(`the typed data has an unknown member "${k.slice(0, 64)}" (expected types, primaryType, domain, message)`);
  if (!isPlainObject(t.types)) throw invalid('"types" must be an object');
  const names = Object.keys(t.types);
  if (names.length > MAX_TYPES + 1) throw invalid(`more than ${MAX_TYPES} types`);
  const types = {};
  for (const name of names) {
    if (!IDENT.test(name) || isAtomic(name) || /^u?int$/.test(name)) throw invalid(`type name "${name.slice(0, 64)}" is not an identifier, or redefines an EIP-712 type`);
    const fields = t.types[name];
    if (!Array.isArray(fields) || fields.length > MAX_FIELDS) throw invalid(`type ${name.slice(0, 64)} must be a list of at most ${MAX_FIELDS} fields`);
    const seen = new Set();
    types[name] = fields.map((f, k) => {
      if (!isPlainObject(f) || Object.keys(f).length !== 2 || typeof f.name !== 'string' || typeof f.type !== 'string') throw invalid(`field ${k} of type ${name.slice(0, 64)} must be exactly { "name", "type" }`);
      if (!IDENT.test(f.name)) throw invalid(`field name "${f.name.slice(0, 64)}" in ${name.slice(0, 64)} is not an identifier`);
      if (seen.has(foldKey(f.name))) throw invalid(`type ${name.slice(0, 64)} declares "${f.name.slice(0, 64)}" twice (or twice up to case)`);
      seen.add(foldKey(f.name));
      return { name: f.name, type: f.type };
    });
  }
  for (const [name, fields] of Object.entries(types)) for (const f of fields) {
    const m = /^([A-Za-z_$][A-Za-z0-9_$]*)((\[[1-9]\d*\]|\[\])*)$/.exec(f.type);
    if (!m) throw invalid(`field ${f.name} of ${name.slice(0, 64)} has a malformed type "${f.type.slice(0, 64)}"`);
    if (!isAtomic(m[1]) && (!Object.hasOwn(types, m[1]) || m[1] === 'EIP712Domain')) throw invalid(`field ${f.name} of ${name.slice(0, 64)} has type "${f.type.slice(0, 64)}", which is neither an EIP-712 type nor a struct defined here`);
  }
  if (typeof t.primaryType !== 'string' || !Object.hasOwn(types, t.primaryType) || t.primaryType === 'EIP712Domain') throw invalid('"primaryType" must name a struct defined in "types" (not EIP712Domain)');
  if (!isPlainObject(t.domain)) throw invalid('"domain" must be an object');
  for (const k of Object.keys(t.domain)) if (!Object.hasOwn(DOMAIN_FIELDS, k)) throw invalid(`the domain has an unknown field "${k.slice(0, 64)}" (expected ${DOMAIN_ORDER.join(', ')})`);
  if (types.EIP712Domain) {
    for (const f of types.EIP712Domain) if (DOMAIN_FIELDS[f.name] !== f.type) throw invalid(`EIP712Domain field ${f.name} must be one of ${DOMAIN_ORDER.map((k) => `${k}: ${DOMAIN_FIELDS[k]}`).join(', ')}`);
    const declared = types.EIP712Domain.map((f) => f.name).sort().join(), given = Object.keys(t.domain).sort().join();
    if (declared !== given) throw invalid(`the domain fields (${given || 'none'}) do not match EIP712Domain (${declared || 'none'})`);
  } else types.EIP712Domain = DOMAIN_ORDER.filter((k) => Object.hasOwn(t.domain, k)).map((k) => ({ name: k, type: DOMAIN_FIELDS[k] }));
  if (!isPlainObject(t.message)) throw invalid('"message" must be an object');

  const enc = (type, v, where, depth) => {
    if (depth > 32) throw invalid('typed data nested too deeply');
    const arr = /^(.*)\[(\d*)\]$/.exec(type);
    if (arr) {
      if (!Array.isArray(v)) throw invalid(`${where} (${type}) must be a list`);
      if (v.length > MAX_ARRAY || (arr[2] !== '' && v.length !== Number(arr[2]))) throw invalid(`${where} (${type}) has ${v.length} entries`);
      const out = v.map((x, k) => enc(arr[1], x, `${where}[${k}]`, depth + 1));
      return [out.map((x) => x[0]), out.map((x) => x[1])];
    }
    if (Object.hasOwn(types, type)) {
      if (!isPlainObject(v)) throw invalid(`${where} (${type}) must be an object`);
      const fields = types[type];
      for (const k of Object.keys(v)) if (!fields.some((f) => f.name === k)) throw invalid(`${where} has a field "${k.slice(0, 64)}" that ${type.slice(0, 64)} does not declare`);
      const json = {}, val = {};
      for (const f of fields) {
        if (!Object.hasOwn(v, f.name)) throw invalid(`${where}.${f.name} is missing`);
        [json[f.name], val[f.name]] = enc(f.type, v[f.name], `${where}.${f.name}`, depth + 1);
      }
      return [json, val];
    }
    if (type === 'address') {
      if (!strictAddress(v)) throw invalid(`${where} must be a 0x address (40 hex digits, a valid checksum if mixed case; no ENS names)`);
      return [v.toLowerCase(), v.toLowerCase()];
    }
    if (type === 'bool') { if (typeof v !== 'boolean') throw invalid(`${where} (bool) must be a JSON boolean (true or false)`); return [v, v]; }
    if (type === 'string') { if (typeof v !== 'string') throw invalid(`${where} (string) must be a string`); return [v, v]; }
    if (type.startsWith('bytes')) {
      if (!hexData(v)) throw invalid(`${where} (${type}) must be 0x hex bytes`);
      if (type !== 'bytes' && (v.length - 2) / 2 !== Number(type.slice(5))) throw invalid(`${where} (${type}) must be exactly ${type.slice(5)} bytes`);
      return [v.toLowerCase(), v.toLowerCase()];
    }
    const b = integer(v, type, where);
    return [b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b.toString(), b];
  };
  const [domain, domainV] = enc('EIP712Domain', t.domain, 'domain', 0);
  const [message, messageV] = enc(t.primaryType, t.message, 'message', 0);
  const sorted = Object.fromEntries(Object.keys(types).sort((a, b) => (a === 'EIP712Domain' ? -1 : b === 'EIP712Domain' ? 1 : a < b ? -1 : a > b ? 1 : 0)).map((k) => [k, types[k]]));
  let hash;
  try {
    validateTypedData({ domain: domainV, types: sorted, primaryType: t.primaryType, message: messageV });
    hash = hashTypedData({ domain: domainV, types: sorted, primaryType: t.primaryType, message: messageV });
  } catch (e) { throw invalid(`the typed data does not encode (${String(e?.shortMessage ?? e?.message).split('\n')[0].slice(0, 160)})`); }
  return { typed: { types: sorted, primaryType: t.primaryType, domain, message }, hash, values: { domain: domainV, message: messageV } };
}

/** Legacy eth_signTypedData (v1): a list of { type, name, value }, rebuilt. */
export function canonicalTypedDataV1(list) {
  if (!Array.isArray(list) || !list.length || list.length > MAX_FIELDS) throw invalid(`legacy typed data must be a list of 1 to ${MAX_FIELDS} { type, name, value } entries`);
  return list.map((e, k) => {
    if (!isPlainObject(e) || Object.keys(e).sort().join() !== 'name,type,value') throw invalid(`legacy typed data entry ${k} must be exactly { type, name, value }`);
    if (typeof e.type !== 'string' || typeof e.name !== 'string') throw invalid(`legacy typed data entry ${k}: type and name must be strings`);
    if (!(typeof e.value === 'string' || typeof e.value === 'boolean' || (typeof e.value === 'number' && Number.isSafeInteger(e.value)))) throw invalid(`legacy typed data entry ${k}: value must be a string, a boolean or a safe integer`);
    return { type: e.type, name: e.name, value: e.value };
  });
}
