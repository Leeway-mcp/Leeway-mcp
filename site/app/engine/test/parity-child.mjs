// Child process of parity.test.mjs: replays operations against leeway-mcp's own server/src and prints the results as
// one JSON line. Started with a scratch state folder (HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP under a temp
// directory, no LEEWAY_* from the caller), so it never reads or writes a real ~/.leeway-mcp. Not run on its own.
//
//   PARITY_SRC   the server/src folder to import
//   PARITY_OPS   a JSON file: { start, ops } (start: the clock's first value, ms)
// The clock: Date.now() and new Date() read a simulated time that only the operations move, as in the browser engine.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const { start, ops } = JSON.parse(fs.readFileSync(process.env.PARITY_OPS, 'utf8'));
const clock = { t: start };
const RealDate = globalThis.Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(clock.t); else super(...a); }
  static now() { return clock.t; }
};
const imp = (f) => import(pathToFileURL(path.join(process.env.PARITY_SRC, f)).href);
const P = await imp('policy.js'), A = await imp('approvals.js'), O = await imp('owner.js');
const { run } = await import('./parity-driver.mjs');
const privateKey = (b64) => crypto.createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' });
const out = run({ P, A, O, setNow: (t) => { clock.t = t; }, privateKey }, ops);
process.stdout.write(`${JSON.stringify(out)}\n`);
