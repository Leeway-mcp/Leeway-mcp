// A fake Web Audio API for node tests. It does not make sound: it records the graph and every automation event, and
// throws where a real browser throws (exponential ramps to 0, negative times, non-finite values, double start), so
// synth code that would break in Safari or Chrome breaks here first.

export class FakeParam {
  constructor(ctx, name, value = 0) { this.ctx = ctx; this.name = name; this._v = value; this.events = []; this.inputs = []; }
  get value() { return this._v; }
  set value(v) { this.ctx.checkNum(v, `${this.name}.value`); this._v = v; }
  _ev(type, v, t, extra) {
    this.ctx.checkNum(v, `${this.name}.${type} value`); this.ctx.checkTime(t, `${this.name}.${type} time`);
    this.events.push({ type, v, t, ...extra }); this.ctx.automation++;
    return this;
  }
  setValueAtTime(v, t) { return this._ev('set', v, t); }
  linearRampToValueAtTime(v, t) { return this._ev('linear', v, t); }
  exponentialRampToValueAtTime(v, t) {
    if (v === 0) throw new RangeError(`${this.name}: exponentialRampToValueAtTime to 0`);
    const prev = this.events.length ? this.events[this.events.length - 1].v : this._v;
    if (prev === 0 || Math.sign(prev) !== Math.sign(v)) this.ctx.warnings.push(`${this.name}: exponential ramp from ${prev} to ${v} (no-op in browsers)`);
    return this._ev('exp', v, t);
  }
  setTargetAtTime(v, t, tau) {
    this.ctx.checkNum(tau, `${this.name}.setTargetAtTime tau`);
    if (tau < 0) throw new RangeError(`${this.name}: negative time constant`);
    return this._ev('target', v, t, { tau });
  }
  setValueCurveAtTime(curve, t, d) { this.ctx.checkTime(t, 'curve'); if (!(d > 0)) throw new RangeError('curve duration'); this.events.push({ type: 'curve', t, d }); return this; }
  cancelScheduledValues(t) { this.ctx.checkTime(t, `${this.name}.cancel`); this.events = this.events.filter((e) => e.t < t); return this; }
  cancelAndHoldAtTime(t) { return this.cancelScheduledValues(t); }
}

class FakeNode {
  constructor(ctx, kind, params = {}) {
    this.ctx = ctx; this.kind = kind; this.outputs = new Set(); this.id = ++ctx.ids;
    for (const [k, v] of Object.entries(params)) this[k] = new FakeParam(ctx, `${kind}.${k}`, v);
    ctx.nodes.push(this);
  }
  connect(dest) {
    if (!dest) throw new TypeError(`${this.kind}.connect(undefined)`);
    if (!(dest instanceof FakeNode) && !(dest instanceof FakeParam)) throw new TypeError(`${this.kind}.connect: not a node or param`);
    if (dest.ctx !== this.ctx) throw new Error('connect across contexts');
    this.outputs.add(dest);
    if (dest instanceof FakeParam) dest.inputs.push(this);
    return dest;
  }
  disconnect() { this.outputs.clear(); }
}

class FakeSource extends FakeNode {
  constructor(ctx, kind, params) { super(ctx, kind, params); this.started = null; this.stopped = null; this.onended = null; ctx.sources.push(this); }
  start(t = 0, offset = 0) {
    this.ctx.checkTime(t, `${this.kind}.start`);
    if (offset != null) this.ctx.checkTime(offset, `${this.kind}.start offset`);
    if (this.started != null) throw new Error(`InvalidStateError: ${this.kind} started twice`);
    this.started = t;
  }
  stop(t = 0) {
    this.ctx.checkTime(t, `${this.kind}.stop`);
    if (this.started == null) throw new Error(`InvalidStateError: ${this.kind} stopped before start`);
    this.stopped = t;
  }
}

class FakeBuffer {
  constructor(ch, len, sr) {
    if (!(ch >= 1) || !(len >= 1) || !(sr >= 3000)) throw new RangeError('bad buffer');
    this.numberOfChannels = ch; this.length = len; this.sampleRate = sr; this.duration = len / sr;
    this._d = Array.from({ length: ch }, () => new Float32Array(len));
  }
  getChannelData(c) { if (c >= this.numberOfChannels) throw new RangeError('channel'); return this._d[c]; }
}

export class FakeAudioContext {
  constructor(opts = {}) {
    FakeAudioContext.instances.push(this);
    this.opts = opts;
    this.sampleRate = opts.sampleRate || 48000;
    this.currentTime = 0;
    this.state = opts.startRunning === false || FakeAudioContext.startSuspended ? 'suspended' : 'running';
    this.nodes = []; this.sources = []; this.ids = 0; this.automation = 0; this.warnings = [];
    this.onstatechange = null;
    this.calls = [];
    this.destination = new FakeNode(this, 'destination');
  }
  checkNum(v, what) { if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`${what}: not a finite number (${v})`); }
  checkTime(t, what) { this.checkNum(t, what); if (t < 0) throw new RangeError(`${what}: negative time ${t}`); }
  _state(s) { if (this.state === s) return; this.state = s; this.onstatechange?.(); }
  resume() { this.calls.push('resume'); if (this.state !== 'closed') this._state('running'); return Promise.resolve(); }
  suspend() { this.calls.push('suspend'); if (this.state !== 'closed') this._state('suspended'); return Promise.resolve(); }
  close() { this.calls.push('close'); this._state('closed'); return Promise.resolve(); }
  advance(s) { if (this.state === 'running') this.currentTime += s; }
  /** The OS took the output away (a phone call). */
  interrupt() { this._state('interrupted'); }

  createGain() { return new FakeNode(this, 'gain', { gain: 1 }); }
  createOscillator() {
    const o = new FakeSource(this, 'osc', { frequency: 440, detune: 0 });
    o.type = 'sine';
    o.setPeriodicWave = (w) => { if (!w || w.kind !== 'wave') throw new TypeError('not a PeriodicWave'); o.type = 'custom'; };
    return o;
  }
  createBufferSource() {
    const s = new FakeSource(this, 'buffer', { playbackRate: 1, detune: 0 });
    s.buffer = null; s.loop = false;
    return s;
  }
  createBiquadFilter() { const f = new FakeNode(this, 'biquad', { frequency: 350, Q: 1, gain: 0, detune: 0 }); f.type = 'lowpass'; return f; }
  createDynamicsCompressor() { return new FakeNode(this, 'compressor', { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }); }
  createConvolver() { const c = new FakeNode(this, 'convolver'); c.buffer = null; c.normalize = true; return c; }
  createStereoPanner() { return new FakeNode(this, 'panner', { pan: 0 }); }
  createDelay(max = 1) { const d = new FakeNode(this, 'delay', { delayTime: 0 }); d.max = max; return d; }
  createBuffer(ch, len, sr) { return new FakeBuffer(ch, len, sr); }
  createPeriodicWave(real, imag) { if (real.length !== imag.length) throw new Error('IndexSizeError'); return { kind: 'wave', n: real.length }; }

  /** Nodes that reach the destination (through nodes, or by modulating a param of such a node). */
  reachable() {
    const owner = new Map();
    for (const n of this.nodes) for (const k of Object.keys(n)) if (n[k] instanceof FakeParam) owner.set(n[k], n);
    const memo = new Map();
    const reaches = (n, seen = new Set()) => {
      if (n === this.destination) return true;
      if (memo.has(n)) return memo.get(n);
      if (seen.has(n)) return false;
      seen.add(n);
      let ok = false;
      for (const o of n.outputs) { const tgt = o instanceof FakeParam ? owner.get(o) : o; if (tgt && reaches(tgt, seen)) { ok = true; break; } }
      memo.set(n, ok);
      return ok;
    };
    return reaches;
  }
}
FakeAudioContext.instances = [];
FakeAudioContext.startSuspended = false;

/** A fake window: event targets, a document with visibilityState, localStorage, navigator.userActivation. */
export function fakeWindow({ telegram = null, storage = true } = {}) {
  const ls = new Map();
  const handlers = {}, dhandlers = {};
  const on = (h) => (ev, fn) => { (h[ev] ??= new Set()).add(fn); };
  const off = (h) => (ev, fn) => { h[ev]?.delete(fn); };
  const doc = {
    visibilityState: 'visible',
    addEventListener: on(dhandlers), removeEventListener: off(dhandlers),
    dispatch(ev) { for (const fn of dhandlers[ev] || []) fn({ type: ev }); },
  };
  const win = {
    document: doc,
    navigator: { userActivation: { isActive: false, hasBeenActive: false } },
    localStorage: storage ? { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) } : undefined,
    addEventListener: on(handlers), removeEventListener: off(handlers),
    dispatch(ev) { for (const fn of handlers[ev] || []) fn({ type: ev }); },
    listeners: (ev) => (handlers[ev] ? handlers[ev].size : 0),
    ls,
    ...(telegram && { Telegram: { WebApp: telegram } }),
  };
  return win;
}

/** Manual timers: run them by advancing a clock. */
export function fakeTimers() {
  let now = 0, id = 0;
  const q = new Map();
  return {
    set(fn, ms) { q.set(++id, { fn, at: now + ms, every: 0 }); return id; },
    clear(i) { q.delete(i); },
    every(fn, ms) { q.set(++id, { fn, at: now + ms, every: ms }); return id; },
    stop(i) { q.delete(i); },
    advance(ms, ac = null) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [i, t] of q) if (t.at <= end && (!next || t.at < next[1].at)) next = [i, t];
        if (!next) break;
        const [i, t] = next;
        if (ac) ac.advance((t.at - now) / 1000);
        now = t.at;
        if (t.every) t.at += t.every; else q.delete(i);
        t.fn();
      }
      if (ac) ac.advance((end - now) / 1000);
      now = end;
    },
    get pending() { return q.size; },
  };
}

export const flush = () => new Promise((r) => setTimeout(r, 0));
