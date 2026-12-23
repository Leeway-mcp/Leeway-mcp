// Memory regression for the ledger cache and the passkey memo (1.5.0, red team round on memory: the cache kept every
// verified entry and the text of the last chunk it read, about +50 MB at 60k forged lines; the passkey memo kept a full
// record per passkey_revoked line). A child process run with --expose-gc builds a ledger of forged, well-chained lines
// (mostly passkey revocations, plus decisions, denials, approval requests and uses, some of the uses with a 64 KiB agent
// or approval id: none of them a spend), reads it through
// every path that keeps state (the cache's first full verification, verify_ledger, passkey state with and without a
// credential filter, the first decisions, the live view and a re-read of its newest entries) and reports what stays on
// the heap and off it after a full GC. Before this change that was about 45 MB for this ledger; now a few MB.
// Offline, every file under a temp folder.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const srcUrl = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const K = 30_000;
const BOUND_MB = 12; // retained heap + external after reading the whole ledger through every path (before: ~45 MB)

const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');

if (process.argv[2] === '--child') {
  const dir = process.argv[3];
  const log = path.join(dir, 'ledger.jsonl');
  const MB = (b) => Math.round(b / 1e4) / 100;
  // V8 releases a dead Buffer's memory (the ledger read buffers) in a sweep it finishes on an event loop turn: read
  // right after gc() in synchronous code, `external` still counted a freed 13 MB buffer in about 1 run in 15 on Linux
  const mem = async () => {
    for (let i = 0; i < 3; i++) { globalThis.gc(); await new Promise((r) => setTimeout(r, 25)); }
    globalThis.gc();
    const m = process.memoryUsage();
    return { heap: m.heapUsed, ext: m.external };
  };
  // the ledger: K forged lines, chained the way any process that can write the file can chain them
  let prev = '0'.repeat(64), size = 0, used = 0;
  const ids = [];
  const BIG = 160, usedId = (n) => n.toString(16).toUpperCase().padStart(16, '0');
  {
    const sig = Buffer.alloc(64, 9).toString('base64'), out = [];
    for (let i = 0; i < K; i++) {
      const at = new Date(Date.now() - (K - i) * 1000).toISOString(), r = i % 20;
      const body = r < 12 ? { kind: 'passkey_revoked', cred: randomBytes(16).toString('hex'), label: `l${i}`, anchor: { seq: 1, hash: 'x' }, proof: { via: 'owner', sig } }
        : r < 14 ? { kind: 'approval_decided', approval: `A${randomBytes(6).toString('hex').toUpperCase()}`, paramsHash: randomBytes(32).toString('hex'), decision: 'approve', by: 'owner', useBy: at, proof: { via: 'owner', sig }, counterparty: 'shop.example' }
          : r < 17 ? { kind: 'policy_denied', reasons: [`per-tx limit ${i}`, 'counterparty not on the allowlist'], counterparty: `shop${i % 40}.example`, usd: 12.5, tool: 'x402_pay' }
            : r < 19 ? { kind: 'approval_requested', approval: `R${i}`, counterparty: `shop${i % 40}.example`, usd: 8, summary: `Pay 8 USDC to shop${i % 40}.example (item ${i})` }
              // approval_used (hands-on review 1.5.1, P3-B): the first BIG of them carry a 64 KiB agent id or a 64 KiB approval
              // id (alternately), which the cache must not keep; the rest are well-formed (16 hex characters, a short agent)
              : (++used <= BIG ? (used % 2 ? { kind: 'approval_used', approval: usedId(used), paramsHash: 'ab'.repeat(32), agentId: 'x'.repeat(65536) } : { kind: 'approval_used', approval: 'F'.repeat(65536 + used), paramsHash: 'ab'.repeat(32), agentId: 'ops' })
                : { kind: 'approval_used', approval: usedId(used), paramsHash: 'ab'.repeat(32), agentId: `agent-${used % 7}` });
      const e = { seq: i + 1, at, day: at.slice(0, 10), ...body, prev };
      e.hash = hashOf(e); prev = e.hash;
      if (body.kind === 'approval_decided' && ids.length < 50) ids.push(body.approval);
      out.push(JSON.stringify(e));
    }
    const text = out.join('\n') + '\n';
    size = Buffer.byteLength(text);
    fs.writeFileSync(log, text);
    fs.writeFileSync(path.join(dir, 'ledger.head.json'), JSON.stringify({ seq: K, hash: prev, at: new Date().toISOString() }));
  }
  const P = await import(srcUrl('policy.js'));
  const m0 = await mem();
  const t0 = performance.now();
  const first = P.ledgerChainState();
  const tFirst = performance.now() - t0;
  const results = (() => {
    const v = P.verifyLedger();
    const pkAll = P.ledgerPasskeys(), pkOnly = P.ledgerPasskeys({ only: new Set() });
    const dec = P.ledgerDecisionsOf(ids);
    const live = P.ledgerLive();
    const tail = live.ok ? live.entriesFrom(live.n - 5) : [];
    // approval_used in the cache: a well-formed one with its agent, an oversized agent id kept as "used, no agent", an
    // oversized approval id not kept at all
    const okUse = P.ledgerApprovalUse(usedId(BIG + 1)), bigAgent = P.ledgerApprovalUse(usedId(1));
    const usedOk = okUse?.agentId === `agent-${(BIG + 1) % 7}` && !okUse.agentInvalid && bigAgent?.agentInvalid === true && bigAgent.agentId === null
      && P.approvalUsedInLedger(usedId(1)) && !P.approvalUsedInLedger('F'.repeat(65536 + 2));
    return { chainOk: first.chainOk && first.lines === K && v.ok, pk: pkAll?.revocations.length ?? -1, pkOnly: pkOnly?.revocations.length ?? -1, dec: dec.size, live: live.ok && live.n === K, tail: tail.length, usedOk };
  })();
  // a second read of everything (the memo and the cache in use, as on every decision page) must not grow it either
  P.ledgerPasskeys({ only: new Set() }); P.ledgerDecisionsOf(ids); P.ledgerLive().entriesFrom(K - 5);
  const m1 = await mem();
  process.stdout.write(`RESULT ${JSON.stringify({ ...results, file: MB(size), heap: MB(m1.heap - m0.heap), ext: MB(m1.ext - m0.ext), firstMs: Math.round(tFirst) })}\n`);
  process.exit(0);
}

let passed = 0, failed = 0;
const check = (label, ok, detail = '') => { if (ok) { passed++; console.log(`✓ ${label}`); } else { failed++; console.log(`✗ ${label}${detail ? `  · ${detail}` : ''}`); } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ledgermem-'));
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete env[k];
Object.assign(env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENTS: '', LEEWAY_AGENT_ID: '',
});
const r = await new Promise((res) => {
  const c = spawn(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--child', dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('exit', (code) => { const line = out.split('\n').find((l) => l.startsWith('RESULT ')); res(line ? JSON.parse(line.slice(7)) : { error: `exit ${code}: ${err.slice(-600)}` }); });
});
check('the child ran (node --expose-gc)', !r.error, r.error);
if (!r.error) {
  const kept = r.pk === K * 12 / 20 && r.pkOnly === 0 && r.dec === 50 && r.live && r.tail === 5;
  check(`control: ${K} forged lines (${r.file} MB) verify, and every read path answers from the compact state`, r.chainOk && kept, JSON.stringify(r));
  check('approval_used: a well-formed entry keeps its agent; a 64 KiB agent id reads as used with no agent; a 64 KiB approval id is not kept (P3-B)', r.usedOk === true, JSON.stringify(r));
  check(`retained after the first full verification and every read path: ${r.heap} MB heap + ${r.ext} MB external, under ${BOUND_MB} MB (first load ${r.firstMs} ms)`, r.heap + r.ext < BOUND_MB, JSON.stringify(r));
  check('the cache does not keep the ledger\'s text (external memory under a quarter of the file)', r.ext < r.file / 4, JSON.stringify(r));
}
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
console.log(`\nledger memory: ${failed ? `${failed} check(s) failed, ${passed} passed` : `all ${passed} checks passed`}`);
process.exit(failed ? 1 : 0);
