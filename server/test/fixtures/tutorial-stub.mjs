// Test fixture for test/tutorials.js, loaded with `node --import` into the Leeway processes a tutorial starts.
// The offline chain stub (chain-stub.mjs: Base Sepolia RPC, prices, reputation answered locally, nothing broadcast),
// plus loopback: a local x402 merchant on 127.0.0.1 (the Python examples' --spend) is reached for real, so a
// tutorial's payment flow runs end to end with no network.
const realFetch = globalThis.fetch;
await import('./chain-stub.mjs');
const stubFetch = globalThis.fetch;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  return LOOPBACK.has(url.hostname) ? realFetch(input, init) : stubFetch(input, init);
};
