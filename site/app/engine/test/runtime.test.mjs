// runtime.js against Node's own implementations: SHA-256, HMAC-SHA-256, Ed25519 (sign and verify both ways), the
// Buffer encodings, the in-memory file system's semantics and the simulated clock. Offline, no dependency.
//   node site/app/engine/test/runtime.test.mjs
import crypto from 'node:crypto';
import { createRuntime, LwBuffer, sha256 } from '../runtime.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const rt = createRuntime({ seed: 'runtime-test', now: Date.UTC(2026, 11, 24, 9) });
const C = rt.modules['node:crypto'];

// hashes
let ok = true, bad = '';
for (let n = 0; n < 300; n += 7) {
  const data = crypto.randomBytes(n);
  if (Buffer.from(sha256(data)).toString('hex') !== crypto.createHash('sha256').update(data).digest('hex')) { ok = false; bad = `len ${n}`; }
  const h = C.createHash('sha256'); h.update(data.subarray(0, n >> 1)); h.update(data.subarray(n >> 1));
  if (h.digest('hex') !== crypto.createHash('sha256').update(data).digest('hex')) { ok = false; bad = `split len ${n}`; }
  const key = crypto.randomBytes(n % 90);
  if (C.createHmac('sha256', key).update(data).digest('base64') !== crypto.createHmac('sha256', key).update(data).digest('base64')) { ok = false; bad = `hmac len ${n}`; }
}
check('SHA-256 (whole and in parts) and HMAC-SHA-256 equal node:crypto for 0 to 300 bytes', ok, bad);
check('a 1 MB update in pieces', C.createHash('sha256').update('x'.repeat(1 << 20)).digest('hex') === crypto.createHash('sha256').update('x'.repeat(1 << 20)).digest('hex'));

// Ed25519
const pair = crypto.generateKeyPairSync('ed25519');
const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
const pkcs8 = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
const msg = Buffer.from('{"t":"leeway-approval","v":1}');
const nodeSig = crypto.sign(null, msg, pair.privateKey);
const pub = C.createPublicKey({ key: LwBuffer.from(spki), format: 'der', type: 'spki' });
check('createPublicKey reads an Ed25519 SPKI key and exports the same DER', pub.asymmetricKeyType === 'ed25519' && Buffer.from(pub.export({ format: 'der', type: 'spki' })).equals(spki));
check('a Node signature verifies here', C.verify(null, LwBuffer.from(msg), pub, LwBuffer.from(nodeSig)) === true);
check('a changed message or signature does not', C.verify(null, LwBuffer.from('{"t":"leeway-approval","v":2}'), pub, LwBuffer.from(nodeSig)) === false && C.verify(null, LwBuffer.from(msg), pub, LwBuffer.from(Buffer.from(nodeSig).map((b, i) => (i === 5 ? b ^ 1 : b)))) === false);
const priv = C.createPrivateKey({ key: LwBuffer.from(pkcs8), format: 'der', type: 'pkcs8' });
const mySig = C.sign(null, LwBuffer.from(msg), priv);
check('a signature made here is the one Node makes (Ed25519 is deterministic) and verifies in Node', Buffer.from(mySig).equals(nodeSig) && crypto.verify(null, msg, pair.publicKey, Buffer.from(mySig)));
const gen = C.generateKeyPairSync('ed25519');
const genPubNode = crypto.createPublicKey({ key: Buffer.from(gen.publicKey.export({ format: 'der', type: 'spki' })), format: 'der', type: 'spki' });
check('a key pair made here signs what Node verifies', crypto.verify(null, msg, genPubNode, Buffer.from(C.sign(null, LwBuffer.from(msg), gen.privateKey))));
let threw = false; try { C.createPublicKey({ key: LwBuffer.from([1, 2, 3]), format: 'der', type: 'spki' }); } catch { threw = true; }
check('a key that is not Ed25519 SPKI is refused (owner.js reads that as no valid key)', threw);

// Buffer
const s = 'Leeway · 限额 ✓ \u{1F600}';
check('Buffer utf8, hex, base64, base64url and latin1 round trips equal Node', ['utf8', 'hex', 'base64', 'base64url', 'latin1'].every((e) => LwBuffer.from(s).toString(e) === Buffer.from(s).toString(e) && LwBuffer.from(Buffer.from(s).toString(e), e).toString() === Buffer.from(Buffer.from(s).toString(e), e).toString()));
check('Buffer.byteLength, concat, subarray, slice view, equals, indexOf', LwBuffer.byteLength(s) === Buffer.byteLength(s) && LwBuffer.concat([LwBuffer.from('ab'), LwBuffer.from('cd')]).toString() === 'abcd' && LwBuffer.from('abcdef').slice(1, 3).toString() === 'bc' && LwBuffer.from('a\nb').indexOf(10) === 1 && LwBuffer.from('xyz').equals(LwBuffer.from('xyz')) && LwBuffer.from('hello').indexOf('ll') === 2);
check('base64 decoding skips what Node skips and stops at "="', ['QUJD', 'QU JD', 'QUJD=', 'QUI=', 'QUI', '@@QUJD', 'QUJD==QUJD'].every((x) => LwBuffer.from(x, 'base64').toString('hex') === Buffer.from(x, 'base64').toString('hex')));

// file system
const fs = rt.fs;
fs.mkdirSync('/home/agent/.leeway-mcp', { recursive: true });
fs.writeFileSync('/home/agent/.leeway-mcp/a.json', '{"x":1}');
let e1; try { fs.writeFileSync('/home/agent/.leeway-mcp/a.json', 'y', { flag: 'wx' }); } catch (e) { e1 = e.code; }
let e2; try { fs.readFileSync('/nope'); } catch (e) { e2 = e.code; }
fs.appendFileSync('/home/agent/.leeway-mcp/a.json', '\n{"x":2}');
const fd = fs.openSync('/home/agent/.leeway-mcp/a.json', 'r');
const buf = LwBuffer.alloc(4); const n = fs.readSync(fd, buf, 0, 4, 2); fs.closeSync(fd);
fs.linkSync('/home/agent/.leeway-mcp/a.json', '/home/agent/.leeway-mcp/b.json');
fs.renameSync('/home/agent/.leeway-mcp/b.json', '/home/agent/.leeway-mcp/c.json');
check('files: create, wx refuses an existing file (EEXIST), ENOENT, append, positioned read, link, rename, readdir', e1 === 'EEXIST' && e2 === 'ENOENT' && fs.readFileSync('/home/agent/.leeway-mcp/a.json', 'utf8') === '{"x":1}\n{"x":2}' && n === 4 && buf.toString() === 'x":1' && JSON.stringify(fs.readdirSync('/home/agent/.leeway-mcp')) === '["a.json","c.json"]');
const t0 = fs.statSync('/home/agent/.leeway-mcp/a.json').mtimeMs;
rt.clock.t += 5000; fs.appendFileSync('/home/agent/.leeway-mcp/a.json', 'z');
check('mtimes come from the simulated clock', fs.statSync('/home/agent/.leeway-mcp/a.json').mtimeMs === t0 + 5000);
check('nothing in the engine sees the real disk', !fs.existsSync(process.cwd()) || process.cwd() === '/');

// clock, process, randomness
check('Date.now() and new Date() read the simulated clock', rt.Date.now() === rt.clock.t && new rt.Date().getTime() === rt.clock.t && new rt.Date(0).getTime() === 0);
check('Atomics.wait advances the clock instead of blocking', (() => { const a = rt.clock.t; rt.Atomics.wait(new Int32Array(new rt.SharedArrayBuffer(4)), 0, 0, 25); return rt.clock.t === a + 25; })());
check('process.env is the engine\'s own (nothing from the real environment)', Object.keys(createRuntime().process.env).length === 0);
const r1 = createRuntime({ seed: 's' }).modules['node:crypto'].randomBytes(16).toString('hex'), r2 = createRuntime({ seed: 's' }).modules['node:crypto'].randomBytes(16).toString('hex'), r3 = createRuntime({ seed: 't' }).modules['node:crypto'].randomBytes(16).toString('hex');
check('random bytes are seeded: the same seed gives the same ids, another seed others', r1 === r2 && r1 !== r3);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
