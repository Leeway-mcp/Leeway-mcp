// JSON-RPC client for Wallet Watch: request pacing per chain, backoff on rate limits (HTTP 429, Retry-After, the
// JSON-RPC rate-limit codes) and error classes the scanner acts on. Errors never carry the RPC URL: a custom URL may
// hold an API key, and node error texts often embed links, so every message passes through cleanError().

export class RpcError extends Error {
  /** kind: rate_limit | too_large | too_many_selectors | needs_address | timeout | http | rpc | network | malformed */
  constructor(kind, message, { code = null, status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'RpcError';
    this.kind = kind;
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Strips URLs and control characters from an error text and cuts it to size. */
export const cleanError = (s, max = 180) => String(s ?? '').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

const RATE_RE = /rate.?limit|too many requests|request limit|limit reached|throttl|exceeded .*(capacity|quota|credits)|compute units/i;
const SELECTOR_RE = /exceed max topics|selectors specified|too many (topics|addresses)|max(imum)? (number of )?(topics|addresses)/i;
const LARGE_RE = /query returned more than|more than \d+ (results|logs)|block range|range (is )?too (large|wide|big)|exceeds? (the )?(max(imum)?|limit)|response (size|is too)|too many (logs|results)|narrow the (block )?range|only \d+ are allowed|spans? \d+ blocks|ranges? over \d+ blocks|log response size|limit exceeded/i;
/** A node or gateway that ran out of time: retried with backoff, never read as "range too large" (red team AO P1-1). */
export const TIMEOUT_RE = /\btime[ -]?out\b|timed out|took too long|deadline exceeded|ETIMEDOUT|request aborted/i;
const NEEDS_ADDRESS_RE = /specify an address|address (is )?required|must (specify|include|provide) (an |the )?address/i;

/** Maps an HTTP status / JSON-RPC error to an RpcError kind. */
export function classify({ status = null, code = null, message = '' } = {}) {
  const m = String(message);
  if (code === -32701 || NEEDS_ADDRESS_RE.test(m)) return 'needs_address';
  if (SELECTOR_RE.test(m)) return 'too_many_selectors';
  // "query returned more than 10000 results" style answers win over generic limit wording
  if (/query returned more than|more than \d+ (results|logs)|narrow the (block )?range|spans? \d+ blocks|ranges? over \d+ blocks/i.test(m)) return 'too_large';
  if (status === 429 || code === 429 || code === -32029 || code === -32011 || code === -32090 || RATE_RE.test(m)) return 'rate_limit';
  if (TIMEOUT_RE.test(m)) return 'timeout';
  if (code === -32005 || LARGE_RE.test(m)) return 'too_large';
  if (status && status >= 400) return 'http';
  return 'rpc';
}

const retryAfterOf = (res) => {
  const v = res?.headers?.get?.('retry-after');
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.min(120_000, Math.max(0, s * 1000));
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.min(120_000, Math.max(0, t - Date.now())) : null;
};

/**
 * @param {object} o
 * @param {string} o.url
 * @param {Function} [o.fetchImpl]
 * @param {number} [o.minGapMs]      minimum spacing between requests (per client, i.e. per chain)
 * @param {number} [o.maxRetries]    retries after a rate limit or a network error, per request
 * @param {number} [o.baseBackoffMs] first backoff; doubles per retry, capped at maxBackoffMs, +-20 % jitter
 * @param {Function} [o.sleep] [o.now] [o.random]  injectable for tests
 */
export function makeRpc({
  url, fetchImpl = globalThis.fetch, timeoutMs = 20_000, minGapMs = 0, maxRetries = 5, baseBackoffMs = 1000, maxBackoffMs = 30_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, random = Math.random, log = () => {},
} = {}) {
  if (!url) throw new Error('RPC URL missing');
  let id = 0;
  let gap = minGapMs; // grows after a rate limit, decays back on success
  let nextAt = 0;
  let chain = Promise.resolve();
  const stats = { requests: 0, calls: 0, retries: 0, rateLimited: 0, byMethod: {} };

  // one request at a time per client, spaced by `gap`
  const paced = (fn) => {
    const run = chain.then(async () => {
      const wait = nextAt - now();
      if (wait > 0) await sleep(wait);
      try { return await fn(); } finally { nextAt = now() + gap; }
    });
    chain = run.catch(() => {});
    return run;
  };

  async function post(body) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'leeway-crew-watch' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new RpcError('network', `network error (${cleanError(e?.name || e?.message)})`);
    }
    let j = null;
    try { j = await res.json(); } catch { /* handled below */ }
    if (res.status === 429 || (!res.ok && (!j || typeof j !== 'object'))) {
      const msg = cleanError(j?.error?.message || j?.message || `HTTP ${res.status}`);
      const kind = res.status === 429 ? 'rate_limit' : classify({ status: res.status, code: j?.error?.code ?? j?.code, message: msg });
      throw new RpcError(kind, `HTTP ${res.status}: ${msg}`, { status: res.status, retryAfterMs: retryAfterOf(res) });
    }
    if (!j || typeof j !== 'object') throw new RpcError('malformed', `malformed answer (HTTP ${res.status})`, { status: res.status });
    // some gateways answer errors with a non-200 status and a JSON-RPC style body
    if (!res.ok && !Array.isArray(j) && !j.error) {
      const msg = cleanError(j.message || `HTTP ${res.status}`);
      throw new RpcError(classify({ status: res.status, code: j.code, message: msg }), `HTTP ${res.status}: ${msg}`, { status: res.status, code: j.code ?? null });
    }
    return { j, res };
  }

  const toError = (err, status) => {
    const msg = cleanError(err?.message || 'error');
    const code = typeof err?.code === 'number' ? err.code : null;
    return new RpcError(classify({ status, code, message: msg }), `RPC error${code !== null ? ` ${code}` : ''}: ${msg}`, { code, status });
  };

  // retries rate limits, timeouts and network errors; everything else goes straight to the caller
  async function withBackoff(what, fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        const out = await paced(fn);
        if (gap > minGapMs) gap = Math.max(minGapMs, Math.floor(gap * 0.8));
        return out;
      } catch (e) {
        const retryable = e instanceof RpcError && (e.kind === 'rate_limit' || e.kind === 'network' || e.kind === 'timeout');
        if (!retryable || attempt >= maxRetries) throw e;
        stats.retries++;
        if (e.kind === 'rate_limit') { stats.rateLimited++; gap = Math.min(10_000, Math.max(gap * 2, minGapMs || 250, 250)); }
        const backoff = Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt);
        const ms = Math.max(e.retryAfterMs ?? 0, Math.round(backoff * (0.8 + 0.4 * random())));
        log(`rpc ${what}: ${e.kind}, retry ${attempt + 1}/${maxRetries} in ${ms} ms`);
        await sleep(ms);
      }
    }
  }

  return {
    stats,
    /** One JSON-RPC call. */
    call(method, params = []) {
      stats.calls++;
      stats.byMethod[method] = (stats.byMethod[method] || 0) + 1;
      return withBackoff(method, async () => {
        stats.requests++;
        const { j, res } = await post({ jsonrpc: '2.0', id: ++id, method, params });
        if (Array.isArray(j)) throw new RpcError('malformed', 'unexpected batch answer');
        if (j.error) throw toError(j.error, res.status);
        if (!('result' in j)) throw new RpcError('malformed', 'answer without a result');
        return j.result;
      });
    },
    /** One HTTP request carrying several calls (JSON-RPC batch). Returns results in order; a failed item throws. */
    batch(calls) {
      if (!calls.length) return Promise.resolve([]);
      stats.calls += calls.length;
      for (const c of calls) stats.byMethod[c.method] = (stats.byMethod[c.method] || 0) + 1;
      return withBackoff(`batch(${calls.length})`, async () => {
        stats.requests++;
        const first = id + 1;
        const body = calls.map((c) => ({ jsonrpc: '2.0', id: ++id, method: c.method, params: c.params || [] }));
        const { j, res } = await post(body);
        if (!Array.isArray(j)) { if (j.error) throw toError(j.error, res.status); throw new RpcError('malformed', 'batch answer is not a list'); }
        const byId = new Map(j.map((x) => [x?.id, x]));
        return calls.map((_, i) => {
          const x = byId.get(first + i);
          if (!x) throw new RpcError('malformed', 'batch answer is missing an item');
          if (x.error) throw toError(x.error, res.status);
          return x.result;
        });
      });
    },
  };
}
