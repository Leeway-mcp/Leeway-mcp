// Small standard methods that Telegram's web view on iOS 15.0-15.3 lacks (the web view follows the phone's iOS):
// Array/String/TypedArray .at, Object.hasOwn, Array findLast/findLastIndex. The app's own code avoids them
// (miniapp-claims checks), but the bundles generated from server/src (site/app/engine/leeway-engine.js, the Verify
// screen's ledger-tools.js) use them as Node does. main.js imports this first, so they exist before any screen loads.
// Each one is defined only when missing, non-enumerable, with the standard behaviour.

const def = (proto, name, fn) => {
  if (proto && typeof proto[name] !== 'function') Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true, enumerable: false });
};

function relIndex(len, i) {
  let k = Math.trunc(Number(i)) || 0;
  if (k < 0) k += len;
  return k < 0 || k >= len ? -1 : k;
}
function atIndex(i) {
  const o = Object(this);
  const k = relIndex(o.length >>> 0, i);
  return k < 0 ? undefined : o[k];
}

def(Array.prototype, 'at', atIndex);
def(String.prototype, 'at', function at(i) { const s = String(this); const k = relIndex(s.length, i); return k < 0 ? undefined : s.charAt(k); });
if (typeof Int8Array === 'function') def(Object.getPrototypeOf(Int8Array.prototype), 'at', atIndex);

def(Object, 'hasOwn', function hasOwn(obj, key) {
  if (obj == null) throw new TypeError('Cannot convert undefined or null to object');
  return Object.prototype.hasOwnProperty.call(Object(obj), key);
});

def(Array.prototype, 'findLast', function findLast(fn, self) {
  const o = Object(this);
  for (let i = (o.length >>> 0) - 1; i >= 0; i--) if (fn.call(self, o[i], i, o)) return o[i];
  return undefined;
});
def(Array.prototype, 'findLastIndex', function findLastIndex(fn, self) {
  const o = Object(this);
  for (let i = (o.length >>> 0) - 1; i >= 0; i--) if (fn.call(self, o[i], i, o)) return i;
  return -1;
});
