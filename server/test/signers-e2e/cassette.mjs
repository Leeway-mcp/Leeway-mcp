// Record/replay cassettes for the signer E2E harness (test/signers-e2e/run.mjs). A cassette holds every provider HTTP
// exchange and every chain JSON-RPC exchange one scenario made, with credentials stripped (header values are never
// stored, registered secrets are redacted from everything written), so the scenario replays offline and the request
// shapes Leeway sends today can be compared with the ones recorded against the provider. Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { redact } from '../../src/signers/common.js';

export const CASSETTE_VERSION = 1;
// request fields whose values are stable across runs of one configuration; every other field is compared by presence
const STABLE = [
  'method', 'caip2', 'chain_type', 'params.transaction.to', 'params.transaction.data', 'params.transaction.value', 'params.transaction.chain_id', 'params.transaction.type', 'params.typed_data.primary_type',
  'type', 'parameters.type', 'parameters.encoding', 'parameters.hashFunction',
  'to', 'value', 'data', 'operation', 'safeTxGas', 'baseGas', 'gasPrice', 'gasToken', 'refundReceiver',
  'network', 'primaryType', // CDP send/transaction and sign/typed-data
];

const get = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
const keysOf = (o, depth = 0, prefix = '') => (o && typeof o === 'object' && !Array.isArray(o) && depth < 3 ? Object.keys(o).sort().flatMap((k) => [prefix + k, ...keysOf(o[k], depth + 1, `${prefix}${k}.`)]) : []);
const parse = (body) => {
  if (body == null) return null;
  const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
  try { return JSON.parse(text); } catch { return text.slice(0, 400); }
};
const pathOf = (url) => { const u = new URL(url); return u.pathname + u.search; };
const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `0x${x.toString(16)}` : x)));
const headerNames = (h) => {
  const names = [];
  if (h && typeof h.forEach === 'function') h.forEach((_, k) => names.push(k.toLowerCase()));
  else if (h) names.push(...Object.keys(h).map((k) => k.toLowerCase()));
  return names.sort();
};

/** The stable shape of one request: method, path and query, every key up to depth 3, and the values of the stable fields. */
export function shapeOf(method, url, body) {
  const b = typeof body === 'string' || body instanceof Uint8Array ? parse(body) : body ?? null;
  const fields = {};
  if (b && typeof b === 'object') for (const p of STABLE) { const v = get(b, p); if (v !== undefined) fields[p] = v; }
  return { method: String(method || 'GET').toUpperCase(), path: pathOf(url), keys: keysOf(b), fields };
}
export const sameShape = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A cassette being recorded. `fetchWith(real)` and `rpcWith(real)` wrap the real transports; `save(file)` writes the
 * cassette with every registered secret redacted and returns its SHA-256.
 */
export function recorder(meta = {}) {
  const cassette = { version: CASSETTE_VERSION, recorded_at: new Date().toISOString(), ...meta, http: [], rpc: [] };
  const fetchWith = (real) => async (url, init = {}) => {
    const request = { method: String(init.method || 'GET').toUpperCase(), url: String(url), header_names: headerNames(init.headers), body: parse(init.body), shape: shapeOf(init.method, url, init.body) };
    const t = Date.now();
    let res;
    try { res = await real(url, init); } catch (e) { cassette.http.push({ request, error: String(e?.message ?? e), ms: Date.now() - t }); throw e; }
    const text = await res.text();
    cassette.http.push({ request, status: res.status, response: text ? parse(text) : null, ms: Date.now() - t });
    return new Response([204, 205, 304].includes(res.status) ? null : text, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
  };
  const rpcWith = (real) => async (chain, method, params = []) => {
    try { const result = await real(chain, method, params); cassette.rpc.push(plain({ chain, method, params, result })); return result; }
    catch (e) { cassette.rpc.push(plain({ chain, method, params, error: { message: String(e?.message ?? e), ...(typeof e?.code === 'number' && { code: e.code }) } })); throw e; }
  };
  const save = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify(JSON.parse(redact(JSON.stringify(cassette), Infinity)), null, 1) + '\n';
    fs.writeFileSync(file, text);
    return { file, sha256: crypto.createHash('sha256').update(text).digest('hex') };
  };
  return { cassette, fetchWith, rpcWith, save };
}

export const loadCassette = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * Replays a cassette. `fetch`: the next recorded exchange for the same method and path (the Nth call gets the Nth
 * answer, the last one repeats), after the live request's shape is compared with the recorded one (mismatches are
 * collected; the test fails on any). `rpc`: the recorded result for the same chain, method and params, else `fallback`.
 * faults: { timeout(request) -> bool: the request never answers (the caller's AbortSignal ends it);
 *           mutate(exchange, request) -> exchange: a tampered answer }.
 */
export function replayer(cassette, { fallback, faults = {} } = {}) {
  const http = new Map();
  for (const x of cassette.http) { const k = `${x.request.method} ${pathOf(x.request.url)}`; if (!http.has(k)) http.set(k, []); http.get(k).push(x); }
  const rpcQ = new Map();
  for (const x of cassette.rpc) { const k = `${x.chain} ${x.method} ${JSON.stringify(x.params)}`; if (!rpcQ.has(k)) rpcQ.set(k, []); rpcQ.get(k).push(x); }
  const state = { mismatches: [], unmatched: [], served: 0, rpcServed: 0, rpcFallback: 0 };
  const next = (q) => (q.length > 1 ? q.shift() : q[0]);
  const fetch = async (url, init = {}) => {
    const shape = shapeOf(init.method, url, init.body);
    const request = { method: shape.method, url: String(url), path: shape.path, body: parse(init.body) };
    if (faults.timeout?.(request)) {
      // the caller's AbortSignal.timeout ends the wait; its timer is unref'd in Node, so a ref'd timer keeps the process alive
      return new Promise((_, bad) => {
        let t = null;
        const abort = () => { clearTimeout(t); bad(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })); };
        t = setTimeout(abort, 3000);
        if (init.signal?.aborted) abort(); else init.signal?.addEventListener('abort', abort, { once: true });
      });
    }
    const q = http.get(`${shape.method} ${shape.path}`);
    if (!q?.length) { state.unmatched.push(`${shape.method} ${shape.path}`); throw Object.assign(new TypeError(`fetch failed: the cassette has no answer for ${shape.method} ${shape.path}`), { cause: { code: 'ECONNREFUSED' } }); }
    let x = next(q);
    if (!sameShape(shape, x.request.shape)) state.mismatches.push({ live: shape, recorded: x.request.shape });
    if (faults.mutate) x = faults.mutate(structuredClone(x), request) ?? x;
    state.served++;
    if (x.error) throw Object.assign(new TypeError(x.error), { cause: { code: 'ECONNREFUSED' } });
    const body = x.response == null ? '' : typeof x.response === 'string' ? x.response : JSON.stringify(x.response);
    return new Response([204, 205, 304].includes(x.status) ? null : body, { status: x.status, headers: { 'content-type': 'application/json' } });
  };
  const rpc = async (chain, method, params = []) => {
    const q = rpcQ.get(`${chain} ${method} ${JSON.stringify(plain(params))}`);
    if (q?.length) {
      state.rpcServed++;
      const x = next(q);
      if (x.error) throw Object.assign(new Error(x.error.message), x.error.code != null ? { code: x.error.code } : {});
      return x.result;
    }
    state.rpcFallback++;
    if (!fallback) throw new Error(`the cassette has no answer for ${method}`);
    return fallback(chain, method, params);
  };
  return { fetch, rpc, state };
}

/** SHA-256 of a file, for evidence records. */
export const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
