#!/usr/bin/env node
// Prints OPS_ADMIN_HASH for the dashboard password (scrypt, N=32768, r=8, p=1, random salt).
//   node ops/scripts/hash-password.mjs            asks twice, input hidden
//   printf '%s' "$PW" | node ops/scripts/hash-password.mjs   (non-interactive; avoid leaving it in shell history)
// The password itself is never printed or stored. Use at least 12 characters (a passphrase is best).
import { hashPassword } from '../lib/auth.mjs';

function readHidden(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin; let s = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const onData = (ch) => {
      if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
      if (ch === '\r' || ch === '\n' || ch === '\u0004') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stdout.write('\n'); resolve(s); return; }
      if (ch === '\u007f' || ch === '\b') { s = s.slice(0, -1); return; }
      s += ch;
    };
    stdin.on('data', onData);
  });
}
async function readPiped() { let s = ''; for await (const c of process.stdin) s += c; return s.replace(/\r?\n$/, ''); }

let pw;
if (process.stdin.isTTY) {
  pw = await readHidden('New dashboard password: ');
  const again = await readHidden('Repeat: ');
  if (pw !== again) { console.error('The two entries differ.'); process.exit(1); }
} else pw = await readPiped();
try { console.log(`OPS_ADMIN_HASH=${hashPassword(pw)}`); }
catch (e) { console.error(e.message); process.exit(1); }
