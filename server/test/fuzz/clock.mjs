// Invariant fuzzer (test/invariant-fuzz.js): a movable clock for the worker processes, loaded with `node --import`
// before anything of src/ is imported. Date.now(), new Date() and Date() read the real clock plus an offset the
// orchestrator sets (every worker gets the same offset, changed only while no worker is inside an operation), so a
// run can cross UTC day boundaries and let approvals, claims, grants and reservations expire without waiting.
// Only Date is moved: performance.now(), process.uptime() and file times stay real.
const RealDate = Date;
let off = Number(process.env.FUZZ_CLOCK_OFF) || 0;
function FakeDate(...a) {
  if (!new.target) return new RealDate(RealDate.now() + off).toString();
  return a.length ? new RealDate(...a) : new RealDate(RealDate.now() + off);
}
FakeDate.prototype = RealDate.prototype;
FakeDate.now = () => RealDate.now() + off;
FakeDate.parse = RealDate.parse;
FakeDate.UTC = RealDate.UTC;
Object.defineProperty(FakeDate, Symbol.hasInstance, { value: (x) => x instanceof RealDate });
globalThis.Date = FakeDate;
globalThis.__fuzzClock = { set: (ms) => { off = Number(ms) || 0; }, get: () => off, RealDate };
