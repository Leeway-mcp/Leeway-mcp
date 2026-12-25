// Parallel ledger verification (docs/LEDGER-SCALE.md). Reading a large ledger from the first byte (a server's start, a
// CLI command, a cache that starts over) chain-checks every line; about two thirds of that time is the entry hash and the
// canonical-line check of each line, which do not depend on the line before. Worker threads run those two checks on
// windows of the ledger's bytes (shared memory, no file access) while the main thread does everything else in order:
// parsing, seq and prev, the state the cache builds. A line a worker reports as passing is one whose hash and canonical
// form were checked by the same functions (ledgerhash.js); any other line, and every line of a window a worker could not
// check (an error, a timeout), is checked by the main thread itself as before. So the result is the same as a check on one
// thread, only sooner. The main thread waits for the workers with Atomics.wait (the read stays synchronous).
//
// LEEWAY_LEDGER_VERIFY_THREADS: how many worker threads (0 turns it off). Default: one less than the logical CPUs, at most
// 4, and none on a single CPU. Only reads of at least PARALLEL_MIN_BYTES use them.
import os from 'node:os';
import { Worker } from 'node:worker_threads';

// control layout (Int32Array over a SharedArrayBuffer, one per worker): a doorbell, ready and quit flags, then one slot
// per shared buffer: state, the byte range, what the worker found, and a sequence number (oldest job first)
export const CTRL = { BELL: 0, READY: 1, QUIT: 2, SLOTS: 4 };
export const SLOT = { STATE: 0, FROM: 1, TO: 2, LINES: 3, FIRST_BAD: 4, SEQ: 5 };
export const SLOT_FIELDS = 8;
export const STATE = { IDLE: 0, JOB: 1, DONE: 2 };
export const PARALLEL_MIN_BYTES = 8 << 20;
const WINDOW_BYTES = 32 << 20;
const READY_MS = 5000;

const cpus = () => { try { return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length; } catch { return 1; } };
/**
 * Worker threads to use: LEEWAY_LEDGER_VERIFY_THREADS, 0 to 16, or `auto` (min(4, CPUs - 1)). Unset, empty or anything
 * else: 0, the ledger is verified on the main thread alone, as before (opt-in, docs/LEDGER-SCALE.md).
 */
export function verifyThreads(env = process.env) { return verifyThreadsSetting(env).threads; }
/**
 * verifyThreads with how it was read: `ignored` when the setting is set but is none of 0 to 16 or `auto` (17, 1.5, -1,
 * `max`, `atuo`), so it means off; doctor shows that as a row (hands-on review 1.10, F8: it was silent).
 * @returns {{threads: number, raw: string|null, ignored: boolean}}
 */
export function verifyThreadsSetting(env = process.env) {
  const raw = env.LEEWAY_LEDGER_VERIFY_THREADS == null ? null : String(env.LEEWAY_LEDGER_VERIFY_THREADS);
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'auto') return { threads: Math.max(0, Math.min(4, cpus() - 1)), raw, ignored: false };
  if (v === '') return { threads: 0, raw, ignored: false };
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 16 ? { threads: n, raw, ignored: false } : { threads: 0, raw, ignored: true };
}

/**
 * A set of `threads` workers with two shared windows of `window` bytes (one is checked while the main thread reads the
 * other). Null when no worker could be started in time. `close()` ends them.
 */
export function createVerifier(threads = verifyThreads(), window = WINDOW_BYTES) {
  if (!(threads > 0)) return null;
  const bufs = [new SharedArrayBuffer(window), new SharedArrayBuffer(window)];
  const workers = [];
  let seq = 0, dead = false;
  try {
    for (let i = 0; i < threads; i++) {
      const ctrl = new SharedArrayBuffer(4 * (CTRL.SLOTS + bufs.length * SLOT_FIELDS));
      const w = new Worker(new URL('./ledgerverify-worker.js', import.meta.url), { workerData: { ctrl, bufs }, stdout: true, stderr: true });
      w.unref();
      w.on('error', () => { dead = true; });
      workers.push({ w, ctrl: new Int32Array(ctrl), ready: false });
    }
  } catch { for (const x of workers) x.w.terminate().catch(() => {}); return null; }
  const until = Date.now() + READY_MS;
  for (const x of workers) {
    while (!Atomics.load(x.ctrl, CTRL.READY) && Date.now() < until) Atomics.wait(x.ctrl, CTRL.READY, 0, Math.max(1, until - Date.now()));
    x.ready = Atomics.load(x.ctrl, CTRL.READY) === 1;
  }
  const live = workers.filter((x) => x.ready);
  const close = () => {
    for (const x of workers) { Atomics.store(x.ctrl, CTRL.QUIT, 1); Atomics.add(x.ctrl, CTRL.BELL, 1); Atomics.notify(x.ctrl, CTRL.BELL); x.w.terminate().catch(() => {}); }
  };
  if (!live.length) { close(); return null; }
  const views = bufs.map((b) => Buffer.from(b));
  const at = (x, s, f) => CTRL.SLOTS + s * SLOT_FIELDS + f;
  return {
    window,
    view: (s) => views[s],
    get usable() { return !dead; },
    /**
     * Splits bytes [0, len) of window `s` (len just after a line break) into one range per worker at line breaks and
     * hands them out. Returns the ranges ({ from, to, worker }).
     */
    dispatch(s, len) {
      const buf = views[s], parts = [];
      let from = 0;
      for (let i = 0; i < live.length && from < len; i++) {
        let to = i === live.length - 1 ? len : Math.floor((len * (i + 1)) / live.length);
        if (to < len) { const nl = buf.indexOf(0x0a, Math.max(from, to - 1)); to = nl < 0 || nl >= len ? len : nl + 1; }
        if (to <= from) continue;
        parts.push({ from, to, worker: live[i] });
        from = to;
      }
      seq++;
      for (const p of parts) {
        const c = p.worker.ctrl;
        c[at(null, s, SLOT.FROM)] = p.from; c[at(null, s, SLOT.TO)] = p.to; c[at(null, s, SLOT.SEQ)] = seq;
        Atomics.store(c, at(null, s, SLOT.STATE), STATE.JOB);
        Atomics.add(c, CTRL.BELL, 1);
        Atomics.notify(c, CTRL.BELL);
      }
      return parts;
    },
    /**
     * Waits for the ranges handed out for window `s`: each gets `lines` and `firstBad` (the index of the first line that
     * failed, or -1), or `ok: false` when its worker failed or did not answer in time (the caller checks those itself).
     */
    collect(s, parts, timeoutMs = 60_000) {
      const until = Date.now() + timeoutMs;
      for (const p of parts) {
        const c = p.worker.ctrl, i = at(null, s, SLOT.STATE);
        while (Atomics.load(c, i) === STATE.JOB && !dead && Date.now() < until) Atomics.wait(c, i, STATE.JOB, Math.max(1, Math.min(1000, until - Date.now())));
        if (Atomics.load(c, i) !== STATE.DONE) { dead = true; p.ok = false; continue; }
        p.lines = c[at(null, s, SLOT.LINES)];
        p.firstBad = c[at(null, s, SLOT.FIRST_BAD)];
        p.ok = p.lines >= 0;
        Atomics.store(c, i, STATE.IDLE);
      }
      return parts;
    },
    close,
  };
}
