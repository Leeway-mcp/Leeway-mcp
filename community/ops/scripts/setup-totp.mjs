#!/usr/bin/env node
// TOTP setup for the dashboard (RFC 6238: SHA-1, 6 digits, 30 s; works with any authenticator app).
//   node ops/scripts/setup-totp.mjs                 new 160-bit secret: prints OPS_TOTP_SECRET and the otpauth:// URI
//   node ops/scripts/setup-totp.mjs --check 123456  checks a code against OPS_TOTP_SECRET from the environment
// Paste the URI into an authenticator (most accept it as text, or render it as a QR code locally, e.g.
// `qrencode -t ansiutf8 'otpauth://...'`). Do not use an online QR generator: the URI contains the secret.
import { randomBytes } from 'node:crypto';
import { base32Decode, base32Encode, otpauthUri, verifyTotp } from '../lib/auth.mjs';

const args = process.argv.slice(2);
if (args[0] === '--check') {
  const secret = process.env.OPS_TOTP_SECRET;
  if (!secret) { console.error('Set OPS_TOTP_SECRET in the environment first.'); process.exit(1); }
  const ok = verifyTotp(base32Decode(secret), args[1]) !== null;
  console.log(ok ? 'Code OK.' : 'Code does NOT match (check the phone clock and the secret).');
  process.exit(ok ? 0 : 1);
}
const secret = base32Encode(randomBytes(20));
const account = args.find((a) => a.startsWith('--account='))?.slice(10) || 'owner';
console.log(`OPS_TOTP_SECRET=${secret}`);
console.log('');
console.log('Add this to your authenticator app (keep it private, it is the secret):');
console.log(otpauthUri(secret, { account }));
console.log('');
console.log('Then confirm with: OPS_TOTP_SECRET=... node ops/scripts/setup-totp.mjs --check <code from the app>');
