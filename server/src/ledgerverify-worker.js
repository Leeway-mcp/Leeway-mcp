// Worker side of the parallel ledger verifier (ledgerverify.js): checks the lines of the byte ranges it is given, in a
// buffer shared with the main thread, with the checks of a line that do not depend on the line before it (the entry
// hash and the canonical-line check, ledgerhash.js: the same functions policy.js uses). It reports how many lines each
// range holds and the first one that fails; the main thread checks seq and prev itself, and checks again any line not
// reported as passing. Never reads a file and never writes anything but its own result slot.
import { workerData } from 'node:worker_threads';
import { entryHash, canonicalLine, overlong } from './ledgerhash.js';
import { CTRL, SLOT, SLOT_FIELDS, STATE } from './ledgerverify.js';

const ctrl = new Int32Array(workerData.ctrl);
const views = workerData.bufs.map((b) => Buffer.from(b));
const base = (s) => CTRL.SLOTS + s * SLOT_FIELDS;

function run(s) {
  const o = base(s), buf = views[s], from = ctrl[o + SLOT.FROM], to = ctrl[o + SLOT.TO];
  let lines = 0, firstBad = -1;
  for (let p = from; p < to;) {
    let q = buf.indexOf(0x0a, p);
    if (q < 0 || q > to) q = to;
    const line = buf.toString('utf8', p, q);
    p = q + 1;
    if (!line.trim()) continue;
    if (firstBad < 0) {
      let ok = false;
      if (!overlong(line)) {
        try { const e = JSON.parse(line); ok = Boolean(e) && typeof e === 'object' && e.hash === entryHash(e) && canonicalLine(e, line); } catch { ok = false; }
      }
      if (!ok) firstBad = lines;
    }
    lines++;
  }
  ctrl[o + SLOT.LINES] = lines;
  ctrl[o + SLOT.FIRST_BAD] = firstBad;
  Atomics.store(ctrl, o + SLOT.STATE, STATE.DONE);
  Atomics.notify(ctrl, o + SLOT.STATE);
}

Atomics.store(ctrl, CTRL.READY, 1);
Atomics.notify(ctrl, CTRL.READY);
for (;;) {
  const bell = Atomics.load(ctrl, CTRL.BELL);
  if (Atomics.load(ctrl, CTRL.QUIT)) break;
  // the waiting job with the lowest sequence number
  let pick = -1;
  for (let s = 0; s < views.length; s++) if (Atomics.load(ctrl, base(s) + SLOT.STATE) === STATE.JOB && (pick < 0 || ctrl[base(s) + SLOT.SEQ] < ctrl[base(pick) + SLOT.SEQ])) pick = s;
  if (pick < 0) { Atomics.wait(ctrl, CTRL.BELL, bell); continue; }
  try { run(pick); } catch {
    ctrl[base(pick) + SLOT.LINES] = -1; // the main thread checks this range itself
    Atomics.store(ctrl, base(pick) + SLOT.STATE, STATE.DONE);
    Atomics.notify(ctrl, base(pick) + SLOT.STATE);
  }
}
