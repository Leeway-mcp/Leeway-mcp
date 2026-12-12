// Preloaded with `node --require` by test/check-listings.js: every fetch fails the way it does with the network off
// (DNS lookup fails), so the CLI can be run end to end without touching the network.
'use strict';
globalThis.fetch = async (url) => {
  const cause = Object.assign(new Error(`getaddrinfo ENOTFOUND ${new URL(String(url)).hostname}`), { code: 'ENOTFOUND' });
  throw Object.assign(new TypeError('fetch failed'), { cause });
};
