// Self-hosted Base Account SDK for site/permit.html (passkey wallets: Coinbase Smart Wallet / Base Account).
// The signing page no longer loads it from a CDN: it serves site/vendor/base-account-2.6.0.min.js from
// leeway.icu itself, still with a subresource-integrity hash.
//
//   node scripts/vendor-base-account.mjs           download @base-org/account@2.6.0 from the npm registry,
//                                                   check the tarball against the pinned npm integrity (sha512),
//                                                   extract dist/base-account.min.js, check its sha384, write it
//   node scripts/vendor-base-account.mjs --check   offline: the vendored file matches the pinned sha384 and the
//                                                   SRI in site/js/permit.js (part of `npm test`)
//
// To move to another version: change VERSION, NPM_INTEGRITY (from `npm view @base-org/account@<v> dist.integrity`)
// and FILE_SRI (printed by a run with --print-sri), then update BASE_SDK in site/js/permit.js.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PKG = '@base-org/account';
export const VERSION = '2.6.0';
export const TARBALL = `https://registry.npmjs.org/${PKG}/-/account-${VERSION}.tgz`;
export const NPM_INTEGRITY = 'sha512-bLI815ZcE+YNEbbAMA5mb+yT6gQjl4AvfrH8h3numQjdcbPkRmrqCRKJHhVinBdMwxGHAwbEm5QuMDW8bP3LCg==';
export const FILE_IN_TAR = 'package/dist/base-account.min.js';
export const FILE_SRI = 'sha384-DNBwtXm4do92aT9ti14+PEDNkrikClcyGA7x7UolT2UoB0+wSKTqs6jBSH837C9H';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OUT = path.join(root, 'site', 'vendor', `base-account-${VERSION}.min.js`);
const PERMIT_JS = path.join(root, 'site', 'js', 'permit.js');
const hash = (alg, buf) => `${alg}-${crypto.createHash(alg).update(buf).digest('base64')}`;

/** Minimal ustar reader: returns the bytes of `name` from an uncompressed tar, or null. */
function tarFile(tar, name) {
  for (let off = 0; off + 512 <= tar.length;) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const prefix = str(345, 500);
    const full = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
    const size = parseInt(str(124, 136).trim() || '0', 8);
    if (full === name && (h[156] === 0x30 || h[156] === 0)) return tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

function check() {
  const problems = [];
  if (!fs.existsSync(OUT)) problems.push(`${path.relative(root, OUT)} is missing: run \`node scripts/vendor-base-account.mjs\``);
  else if (hash('sha384', fs.readFileSync(OUT)) !== FILE_SRI) problems.push(`${path.relative(root, OUT)} does not match the pinned ${FILE_SRI}`);
  const pj = fs.readFileSync(PERMIT_JS, 'utf8');
  if (!pj.includes(`integrity: '${FILE_SRI}'`)) problems.push('site/js/permit.js does not pin the same SRI hash');
  if (!pj.includes(`/vendor/base-account-${VERSION}.min.js`)) problems.push(`site/js/permit.js does not load /vendor/base-account-${VERSION}.min.js`);
  if (/cdn\.jsdelivr\.net|unpkg\.com/.test(pj) || /cdn\.jsdelivr\.net|unpkg\.com/.test(fs.readFileSync(path.join(root, 'site', 'permit.html'), 'utf8'))) problems.push('the signing page still references a CDN');
  if (problems.length) { for (const p of problems) console.error(`✕ ${p}`); process.exitCode = 1; return; }
  console.log(`site/vendor/base-account-${VERSION}.min.js matches ${FILE_SRI} (pinned in permit.js)`);
}

async function vendor() {
  const meta = await (await fetch(`https://registry.npmjs.org/${PKG}/${VERSION}`)).json();
  if (meta.dist?.integrity !== NPM_INTEGRITY) throw new Error(`npm registry integrity for ${PKG}@${VERSION} changed: ${meta.dist?.integrity} (pinned ${NPM_INTEGRITY})`);
  const tgz = Buffer.from(await (await fetch(TARBALL)).arrayBuffer());
  const got = hash('sha512', tgz);
  if (got !== NPM_INTEGRITY) throw new Error(`tarball integrity mismatch: ${got}`);
  console.log(`✓ ${TARBALL}\n  npm integrity ${got} (pinned, matches the registry metadata)`);
  const file = tarFile(zlib.gunzipSync(tgz), FILE_IN_TAR);
  if (!file) throw new Error(`${FILE_IN_TAR} not found in the tarball`);
  const sri = hash('sha384', file);
  console.log(`  ${FILE_IN_TAR}: ${file.length} bytes, ${sri}`);
  if (process.argv.includes('--print-sri')) return;
  if (sri !== FILE_SRI) throw new Error(`file SRI ${sri} differs from the pinned ${FILE_SRI}`);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, file);
  console.log(`✓ wrote ${path.relative(root, OUT)} (SRI ${sri})`);
}

if (process.argv.includes('--check')) check();
else await vendor().catch((e) => { console.error(`✕ ${e.message}`); process.exitCode = 1; });
