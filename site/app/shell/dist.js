// false in site/; scripts/site-dist.mjs writes `export const DIST = true;` into the dist copy it serves. The local demo
// (shell/demo.js, ?demo=1) answers from test fixtures the dist leaves out, so it stays off there.
export const DIST = false;
