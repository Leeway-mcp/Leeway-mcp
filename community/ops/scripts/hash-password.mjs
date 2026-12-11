#!/usr/bin/env node
// Prints OPS_ADMIN_HASH for the dashboard password (scrypt, N=32768, r=8, p=1, random salt).
//   node ops/scripts/hash-password.mjs            asks twice, input hidden
//   printf '%s' "$PW" | node ops/scripts/hash-password.mjs   (non-interactive; avoid leaving it in shell history)
// The password itself is never printed or stored. Use at least 12 characters (a passphrase is best).
//
// Pasting works: a terminal delivers a paste as one chunk, often with the Enter inside it. A CR, LF or CRLF anywhere
// ends the entry (CRLF counts once), and whatever follows it answers the next prompt. Piped input loses its trailing
// CR/LF; a line break inside it is refused, because it could never be typed into the sign-in form.
import { hashPassword } from '../lib/auth.mjs';

let carry = ''; // typed or pasted after an Enter, for the next prompt
let skipLf = false; // the previous entry ended with CR: a following LF is the rest of the same CRLF

/** Feed one chunk into the entry: -> true when an Enter ended it (the rest goes to `carry`). */
function feed(entry, chunk) {
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (skipLf) { skipLf = false; if (ch === '\n') continue; }
    if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
    if (ch === '\r' || ch === '\n' || ch === '\u0004') { skipLf = ch === '\r'; carry = chunk.slice(i + 1); return true; }
    if (ch === '\u007f' || ch === '\b') { entry.s = [...entry.s].slice(0, -1).join(''); continue; }
    if (ch === '\u001b') { // escape sequence (arrow keys, bracketed-paste markers): skip it, it is not part of a password
      if (chunk[i + 1] === '[' || chunk[i + 1] === 'O') { i += 2; while (i < chunk.length && !/[@-~]/.test(chunk[i])) i++; }
      continue;
    }
    if (ch < ' ') continue; // any other control character
    entry.s += ch;
  }
  return false;
}

function readHidden(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin; const entry = { s: '' };
    const done = () => { stdin.off('data', onData); stdin.setRawMode(false); stdin.pause(); process.stdout.write('\n'); resolve(entry.s); };
    function onData(chunk) { if (feed(entry, String(chunk))) done(); }
    stdin.setRawMode(true); stdin.setEncoding('utf8');
    const pasted = carry; carry = '';
    if (pasted && feed(entry, pasted)) { stdin.setRawMode(false); process.stdout.write('\n'); resolve(entry.s); return; }
    stdin.on('data', onData); stdin.resume();
  });
}
async function readPiped() {
  let s = ''; for await (const c of process.stdin) s += c;
  s = s.replace(/[\r\n]+$/, '');
  if (/[\r\n]/.test(s)) { console.error('The piped password contains a line break: pass exactly one line.'); process.exit(1); }
  return s;
}

let pw;
if (process.stdin.isTTY) {
  pw = await readHidden('New dashboard password: ');
  const again = await readHidden('Repeat: ');
  if (pw !== again) { console.error('The two entries differ.'); process.exit(1); }
} else pw = await readPiped();
try { console.log(`OPS_ADMIN_HASH=${hashPassword(pw)}`); }
catch (e) { console.error(e.message); process.exit(1); }
