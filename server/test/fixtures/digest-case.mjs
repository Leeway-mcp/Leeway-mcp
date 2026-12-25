// Test helper (test/digest.js): composes and renders the weekly digest in this process, from the ledger the environment
// names, and prints {digest, html, keyboard} as one JSON line. DIGEST_END (ISO) is the send day; DIGEST_NOW the clock.
const D = await import('../../src/digest.js');
const end = Date.parse(process.env.DIGEST_END);
const now = process.env.DIGEST_NOW ? Date.parse(process.env.DIGEST_NOW) : end;
const d = D.composeDigest({ end, now, stopNow: null, owner: null, version: '9.9.9-test' });
const r = D.renderDigest(d, { privateChat: true });
console.log(JSON.stringify({ digest: d, html: r.html, keyboard: r.keyboard }));
