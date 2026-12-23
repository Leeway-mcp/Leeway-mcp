// Break Leeway Round 1, report 70: the Firewall's personal_sign approval showed the first 160 characters of the message
// and the rest was in no channel, so two messages with the same long prefix read the same to the owner. Now a long one
// shows its start and end and its length, and the details carry its length, sha256, how much is left out and its end.
// Through the real proxy (test/fixtures/proxy-harness.mjs: fake upstream, throwaway key, isolated state; offline).
import crypto from 'node:crypto';
import { proxyHarness } from './fixtures/proxy-harness.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const hex = (s) => '0x' + Buffer.from(s).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const h = await proxyHarness('leeway-r1-ps-');
try {
  const B = await h.start('b', { LEEWAY_REQUIRE_APPROVAL: 'true' });
  const PREFIX = 'x'.repeat(160);
  const msgA = PREFIX + ' A harmless tail', msgB = PREFIX + ' I authorize withdrawal of all funds';
  await h.rpc(B.port, 'personal_sign', [hex(msgA), h.sender]);
  const a = B.approvals().at(-1);
  await h.rpc(B.port, 'personal_sign', [hex(msgB), h.sender]);
  const b = B.approvals().at(-1);
  check('two messages with the same 160-character prefix give different owner summaries', a.id !== b.id && a.summary !== b.summary, `${a.summary.slice(-70)} | ${b.summary.slice(-70)}`);
  check('the end of the message is in the owner summary, with its length', b.summary.includes('withdrawal of all funds') && b.summary.includes(`(${msgB.length} characters)`), b.summary);
  check('the details carry the full length and the sha256', (b.details?.risk ?? '').includes(`${msgB.length} characters`) && b.details.risk.includes(sha(msgB)), JSON.stringify(b.details));
  check('the details say how much the summary leaves out and show the end', (b.details?.warnings ?? []).some((w) => /hidden in between/.test(w)) && (b.details?.warnings ?? []).some((w) => w.includes('withdrawal of all funds')), JSON.stringify(b.details?.warnings));
  await h.rpc(B.port, 'personal_sign', [hex('Hello Leeway'), h.sender]);
  const c = B.approvals().at(-1);
  check('a short message is shown whole, with its sha256', c.summary.includes('personal_sign "Hello Leeway" from') && (c.details?.risk ?? '').includes(sha('Hello Leeway')), c.summary);
} finally { await h.close(); }

console.log(failed ? `\n${failed} check(s) failed` : '\nall personal_sign display checks pass');
// exitCode, not process.exit(): the fetch client's sockets close on their own (an exit while they close can trip a libuv assertion on Windows)
process.exitCode = failed ? 1 : 0;
