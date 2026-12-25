// Crew service metrics: counters, gauges and latency histograms in the Prometheus text format (version 0.0.4), node
// built-ins only. Served at GET /metrics behind a bearer token (lib/obs/ops.mjs); nothing here reads a request body,
// a token, initData, an address or a Telegram id. Route labels are templates (ids, mailboxes and slugs replaced), so a
// caller cannot grow the label set: unknown paths fall into "other".
import { monitorEventLoopDelay } from 'node:perf_hooks';

/** Latency buckets in seconds: 1 ms .. 30 s (long-polls land in the top buckets; they are labelled kind="poll"). */
export const LATENCY_BUCKETS = Object.freeze([0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]);
const MAX_SERIES = 2000; // per metric: a bound on label combinations (route templates x methods x status classes)

const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const labelText = (labels) => { const ks = Object.keys(labels); return ks.length ? `{${ks.map((k) => `${k}="${esc(labels[k])}"`).join(',')}}` : ''; };
const num = (v) => (Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e6) : '0');

export function createRegistry({ prefix = 'crew_' } = {}) {
  const metrics = new Map(); // name -> { type, help, series: Map(labelText -> state), fn? }
  const def = (name, type, help, extra = {}) => {
    const n = prefix + name;
    if (!metrics.has(n)) metrics.set(n, { type, help, series: new Map(), ...extra });
    return metrics.get(n);
  };
  const seriesOf = (m, labels, init) => {
    const k = labelText(labels);
    let s = m.series.get(k);
    if (!s) {
      if (m.series.size >= MAX_SERIES) { const o = labelText({ ...Object.fromEntries(Object.keys(labels).map((x) => [x, 'overflow'])) }); s = m.series.get(o); if (!s) { s = init(); m.series.set(o, s); } return s; }
      s = init(); m.series.set(k, s);
    }
    return s;
  };

  function counter(name, help) {
    const m = def(name, 'counter', help);
    return { inc(labels = {}, by = 1) { seriesOf(m, labels, () => ({ v: 0 })).v += by; }, get(labels = {}) { return m.series.get(labelText(labels))?.v ?? 0; } };
  }
  function gauge(name, help, fn = null) {
    const m = def(name, 'gauge', help, fn ? { fn } : {});
    return { set(labels, v) { if (typeof labels === 'number') { v = labels; labels = {}; } seriesOf(m, labels, () => ({ v: 0 })).v = v; }, inc(labels = {}, by = 1) { seriesOf(m, labels, () => ({ v: 0 })).v += by; }, dec(labels = {}, by = 1) { seriesOf(m, labels, () => ({ v: 0 })).v -= by; } };
  }
  function histogram(name, help, buckets = LATENCY_BUCKETS) {
    const m = def(name, 'histogram', help, { buckets });
    return {
      observe(labels, v) {
        const s = seriesOf(m, labels, () => ({ counts: new Array(buckets.length).fill(0), sum: 0, n: 0 }));
        s.sum += v; s.n++;
        for (let i = 0; i < buckets.length; i++) if (v <= buckets[i]) { s.counts[i]++; break; }
      },
      /** quantile estimate (upper bucket bound) for one label set, for the minute summary log line */
      quantile(labels, q) { const s = m.series.get(labelText(labels)); return s ? quantileOf(buckets, s, q) : null; },
      merged(q, filter = () => true) {
        const acc = { counts: new Array(buckets.length).fill(0), sum: 0, n: 0 };
        for (const [k, s] of m.series) if (filter(k)) { acc.n += s.n; acc.sum += s.sum; s.counts.forEach((c, i) => { acc.counts[i] += c; }); }
        return acc.n ? quantileOf(buckets, acc, q) : null;
      },
    };
  }

  function render() {
    const out = [];
    for (const [name, m] of metrics) {
      out.push(`# HELP ${name} ${m.help}`, `# TYPE ${name} ${m.type}`);
      if (m.fn) {
        let vals;
        try { vals = m.fn(); } catch { vals = null; }
        if (typeof vals === 'number') out.push(`${name} ${num(vals)}`);
        else if (Array.isArray(vals)) for (const [labels, v] of vals) out.push(`${name}${labelText(labels)} ${num(v)}`);
        continue;
      }
      for (const [k, s] of m.series) {
        if (m.type !== 'histogram') { out.push(`${name}${k} ${num(s.v)}`); continue; }
        let cum = 0;
        const inner = k ? k.slice(1, -1) + ',' : '';
        m.buckets.forEach((b, i) => { cum += s.counts[i]; out.push(`${name}_bucket{${inner}le="${b}"} ${cum}`); });
        out.push(`${name}_bucket{${inner}le="+Inf"} ${s.n}`, `${name}_sum${k} ${num(s.sum)}`, `${name}_count${k} ${s.n}`);
      }
    }
    return `${out.join('\n')}\n`;
  }
  return { counter, gauge, histogram, render };
}

function quantileOf(buckets, s, q) {
  const want = s.n * q; let cum = 0;
  for (let i = 0; i < buckets.length; i++) { cum += s.counts[i]; if (cum >= want) return buckets[i]; }
  return Infinity;
}

/**
 * The route label of a request path: a fixed template, never the raw path (mailbox ids, watch ids, alert refs and
 * slugs are replaced). -> { route, kind: 'api' | 'poll' | 'ops' }
 */
export function routeOf(method, rawUrl) {
  const p = String(rawUrl || '').split('?')[0];
  const poll = /[?&]wait=([1-9]|\d{2,})/.test(String(rawUrl || ''));
  let r = 'other';
  if (p === '/healthz' || p === '/metrics') return { route: p, kind: 'ops' };
  if (p.startsWith('/app-api/console/v1/')) {
    const rest = p.slice('/app-api/console/v1/'.length);
    r = rest === 'health' || rest === 'pair/open' ? `/app-api/console/v1/${rest}` : /^m\/[A-Za-z0-9_-]{22}(\/(inbox|state|outbox))?$/.test(rest) ? `/app-api/console/v1/m/:mbox${rest.replace(/^m\/[A-Za-z0-9_-]{22}/, '')}` : '/app-api/console/v1/other';
  } else if (p.startsWith('/app-api/console/')) {
    const rest = p.slice('/app-api/console/'.length);
    r = ['health', 'pair/claim', 'pairings'].includes(rest) ? `/app-api/console/${rest}` : /^m\/[A-Za-z0-9_-]{22}(\/(state|outbox|send))?$/.test(rest) ? `/app-api/console/m/:mbox${rest.replace(/^m\/[A-Za-z0-9_-]{22}/, '')}` : '/app-api/console/other';
  } else if (p.startsWith('/app-api/')) {
    const m = /^\/app-api\/([a-z][a-z0-9-]{0,23})(?:\/([a-z][a-z0-9-]{0,30}))?(\/.*)?$/.exec(p);
    r = m ? `/app-api/${m[1]}${m[2] ? `/${m[2]}` : ''}${m[3] ? '/:id' : ''}` : '/app-api/other';
  } else if (p.startsWith('/api/crew/')) {
    r = p.startsWith('/api/crew/hook/') ? '/api/crew/hook/:feed' : /^\/api\/crew\/[a-z]{1,12}$/.test(p) ? p : '/api/crew/other';
  }
  // only the relay's two long-poll routes count as polls (a ?wait= on any other route changes nothing)
  const isPoll = poll && /^\/app-api\/console\/(v1\/)?m\/:mbox\/(inbox|outbox)$/.test(r);
  return { route: r, kind: isPoll ? 'poll' : 'api', method: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH'].includes(method) ? method : 'OTHER' };
}

/** Event-loop delay (ms), sampled every 10 ms; read() returns { p50, p99, max, mean } since the last read. */
export function loopDelayProbe() {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  let last = { p50: 0, p99: 0, max: 0, mean: 0 };
  return {
    read() { last = { p50: h.percentile(50) / 1e6, p99: h.percentile(99) / 1e6, max: h.max / 1e6, mean: h.mean / 1e6 }; h.reset(); return last; },
    last: () => last,
    stop() { h.disable(); },
  };
}
