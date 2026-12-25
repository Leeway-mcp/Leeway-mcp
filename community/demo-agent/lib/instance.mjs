// One demo instance: a child process of the supervisor (lib/supervisor.mjs, child_process.fork), one per visitor.
// It runs a REAL leeway-mcp (the server/src of a leeway-mcp tree with Owner Console pairing v2) on its own throwaway
// state folder, pairs it with the visitor's phone through the real relay with the real protocol (commit, nonce, reveal,
// the code typed back, an owner-signed enrollment), then lets a scripted agent (lib/script.mjs) call real tools.
//
// Isolation, in order, before any Leeway module loads:
//   - the environment is rebuilt by the supervisor (only PATH-like basics), every LEEWAY_* set here points into the
//     instance folder; HOME/USERPROFILE/APPDATA/TEMP too, so nothing of any real install is ever read or written;
//   - lib/netguard.mjs: sockets and DNS only to the loopback relay port; lib/merchants.mjs answers everything else the
//     demo needs inside this process; any other request is refused (and counted);
//   - the owner key, its passphrase and the agent key are made here, for this instance only; the passphrase stays in
//     memory. No real chain, no funds, no keys of anyone. Telegram, Slack, email, webhooks: off (no token is set).
// Messages to the supervisor (process.send): pairing, phase, event, usage, summary, error. From it: code, end.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { installNetGuard, loopbackEndpoint } from './netguard.mjs';
import { createDemoFetch, CHAIN_ID } from './merchants.mjs';
import { createSettlement } from './settlement.mjs';
import { runScript, summarize } from './script.mjs';
import { createPairing } from './pairing.mjs';

export const MACHINE_LABEL = 'Leeway demo agent';
export const DEMO_LIMITS = Object.freeze({
  LEEWAY_PER_TX_LIMIT_USD: '2',
  LEEWAY_DAILY_LIMIT_USD: '10',
  LEEWAY_MICRO_ALLOWANCE_USD: '0.10',
  LEEWAY_DENYLIST: 'drain.example',
});

const cfg = {
  id: process.env.DEMO_INSTANCE_ID || 'local',
  dir: process.env.DEMO_INSTANCE_DIR,
  mcp: process.env.DEMO_MCP_DIR,
  relay: process.env.DEMO_RELAY_URL,
  ttlMs: Number(process.env.DEMO_INSTANCE_TTL_MS) || 20 * 60_000,
  settlement: process.env.DEMO_SETTLEMENT || 'simulated',
  approveMaxUsd: Number(process.env.DEMO_APPROVE_MAX_USD) || 10,
  pace: Math.max(0.01, Math.min(4, Number(process.env.DEMO_PACE) || 1)),
  decisionWaitMs: Number(process.env.DEMO_DECISION_WAIT_MS) || 4 * 60_000,
  lingerMs: Number(process.env.DEMO_LINGER_MS) || 5 * 60_000,
};
const started = Date.now();
const send = (m) => { try { process.send?.(m); } catch { /* the supervisor is gone: the TTL ends us */ } };
let seq = 0;
const emit = (e) => send({ t: 'event', e: { seq: ++seq, at: Date.now(), ...e } });
const fail = (code, message) => { send({ t: 'error', code, message: String(message).slice(0, 300) }); setTimeout(() => process.exit(1), 50); };
process.on('uncaughtException', (e) => fail('internal', e?.message ?? e));
process.on('unhandledRejection', (e) => fail('internal', e?.message ?? e));

if (!cfg.dir || !cfg.mcp || !cfg.relay) { fail('config', 'DEMO_INSTANCE_DIR, DEMO_MCP_DIR and DEMO_RELAY_URL are required'); }
else await main();

async function main() {
  /* ---- the throwaway environment, before any Leeway module loads ---- */
  const dir = path.resolve(cfg.dir);
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('LEEWAY_')) delete process.env[k];
  const relay = loopbackEndpoint(cfg.relay);
  const agentKey = `0x${crypto.randomBytes(32).toString('hex')}`;
  const sub = (x) => path.join(dir, x);
  Object.assign(process.env, {
    HOME: dir, USERPROFILE: dir, APPDATA: sub('appdata'), LOCALAPPDATA: sub('appdata'), TEMP: sub('tmp'), TMP: sub('tmp'), TMPDIR: sub('tmp'),
    LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: sub('ledger.json'), LEEWAY_GRANTS: sub('grants.json'), LEEWAY_SESSIONS: sub('sessions.json'),
    LEEWAY_APPROVALS: sub('approvals.json'), LEEWAY_INTENTS: sub('intents.json'),
    LEEWAY_OWNER_KEY_FILE: sub('owner-key.json'), LEEWAY_DECISION_SECRET_FILE: sub('decision-link.key'), LEEWAY_PASSKEYS: sub('passkeys.json'),
    LEEWAY_AGENT_KEY_FILE: sub('no-agent-key-file.json'),
    ...DEMO_LIMITS,
    LEEWAY_HARD_CAP_USD: '50', LEEWAY_MAX_TX_PER_HOUR: '60', LEEWAY_MAX_MICRO_PER_HOUR: '20', LEEWAY_REQUIRE_APPROVAL: 'true',
    LEEWAY_APPROVAL_TTL_MIN: '10',
    // the x402 payer: a key made for this instance, in memory and in this process's environment only; Base Sepolia terms
    LEEWAY_AGENT_KEY: agentKey, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
    // the Owner Console (preview), to the relay on loopback; insights on, so the phone's Insights fill in
    LEEWAY_CONSOLE: 'preview', LEEWAY_CONSOLE_DIR: sub('console'), LEEWAY_CONSOLE_RELAY: cfg.relay, LEEWAY_CONSOLE_INSIGHTS: 'on',
  });
  for (const d of ['appdata', 'tmp', 'console']) fs.mkdirSync(sub(d), { recursive: true });

  const guard = installNetGuard(relay);
  const req = createRequire(path.join(cfg.mcp, 'package.json'));
  const viem = req('viem');
  const src = (f) => import(pathToFileURL(path.join(cfg.mcp, 'src', f)).href);
  const esmOf = (spec) => { const p = req.resolve(spec); const esm = p.replace(/([\\/])dist\1cjs\1/, '$1dist$1esm$1'); return import(pathToFileURL(fs.existsSync(esm) ? esm : p).href); };

  const realFetch = globalThis.fetch;
  const { CHAINS, X402_USDC } = await src('data.js');
  const usdc = X402_USDC['base-sepolia'];
  const settlement = createSettlement(cfg.settlement, { viem, usdc, chainId: CHAIN_ID });
  const demo = createDemoFetch({ usdc, rpcUrl: CHAINS['base-sepolia'].rpc, settlement, encode: viem.encodeAbiParameters, relayOrigin: new URL(cfg.relay).origin, realFetch });
  globalThis.fetch = demo.fetch;

  /* ---- Leeway itself ---- */
  await src('load-config.js');
  const { configErrors } = await src('config.js');
  if (configErrors?.length) return fail('config', `the demo configuration was refused: ${configErrors.join('; ')}`);
  const owner = await src('owner.js');
  const policy = await src('policy.js');
  const store = await src('ownerconsole/store.js');
  const wire = await src('ownerconsole/wire.js');
  const link = await src('ownerconsole/link.js');
  let pairing;
  try { pairing = createPairing({ link, store, wire }); } catch (e) { return fail('version', e.message); }
  const { createServer, ctx: toolCtx } = await src('tools.js');
  toolCtx.x402Fetch = demo.fetch;
  const { Client } = await esmOf('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await esmOf('@modelcontextprotocol/sdk/inMemory.js');

  // the demo owner: a key made now, its passphrase in memory only (it signs the phone's enrollment and the session)
  const pass = crypto.randomBytes(24).toString('base64url');
  owner.initOwnerKey(pass);
  const signer = owner.unlockOwnerKey(pass);

  // the machine keys, named for the phone (machine.json `label`, what the state shows as machine.label)
  store.machine({ create: true });
  const mf = path.join(store.consoleDir(), 'machine.json');
  try { const m = JSON.parse(fs.readFileSync(mf, 'utf8')); m.label = MACHINE_LABEL; fs.writeFileSync(mf, JSON.stringify(m, null, 2) + '\n', { mode: 0o600 }); } catch (e) { return fail('internal', `machine label: ${e.message}`); }

  /* ---- lifetime ---- */
  const ac = new AbortController();
  let ending = false;
  const ended = () => ending;
  const sleep = (ms) => new Promise((ok) => { const t = setTimeout(ok, Math.max(0, ms * cfg.pace)); ac.signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true }); });
  let mbox = null, tok = null;
  async function finish(code = 0, why = 'ended') {
    if (ending) return;
    ending = true;
    ac.abort();
    send({ t: 'phase', phase: 'ended', why });
    // the relay forgets the mailbox (the phone sees the pairing gone), best effort
    if (mbox && tok) await link.dropMailbox(mbox, tok, { relay: store.relaySetting() }).catch(() => {});
    setTimeout(() => process.exit(code), 50);
  }
  const ttl = setTimeout(() => finish(0, 'ttl'), Math.max(1000, cfg.ttlMs - (Date.now() - started)));
  ttl.unref?.();
  const usage = setInterval(() => { const c = process.cpuUsage(); send({ t: 'usage', cpuMs: Math.round((c.user + c.system) / 1000), rss: process.memoryUsage().rss, refused: guard.refusedCount() + demo.counts.refused.length }); }, 2000);
  usage.unref?.();
  let codeWaiter = null;
  process.on('message', (m) => {
    if (m?.t === 'end') finish(0, m.why || 'end');
    else if (m?.t === 'code' && codeWaiter) codeWaiter(String(m.code ?? ''));
  });
  process.on('disconnect', () => finish(0, 'supervisor'));

  /* ---- pairing (the same calls as `leeway-mcp console pair --approve full --max-usd N`) ---- */
  // every pairing call goes through lib/pairing.mjs (one adapter per Owner Console pairing version)
  send({ t: 'phase', phase: 'pairing', flow: pairing.flow, pairV: pairing.version });
  const o = await pairing.open();
  mbox = o.mbox; tok = o.tok;
  send({ t: 'pairing', pairing: o.pairing, exp: o.exp, machine: o.machine });
  let hello, device, machineCode;
  try { ({ hello, device, machineCode } = await pairing.awaitPhone({ waitS: 20, onCommit: () => send({ t: 'phase', phase: 'committed' }) })); } catch (e) { send({ t: 'error', code: 'pair_expired', message: e.message }); return finish(1, 'pair_expired'); }
  if (ending) return;
  // the terminal step: Leeway asks the owner to type the code shown on the phone. In the demo the visitor types it into
  // the demo terminal on the same screen; one try, as in the terminal
  send({ t: 'phase', phase: 'code', device, machineCode: machineCode || null });
  const code = await new Promise((ok) => { codeWaiter = ok; const t = setTimeout(() => ok(''), Math.max(1000, Number(o.exp) - Date.now())); t.unref?.(); });
  codeWaiter = null;
  if (ending) return;
  if (!code) { send({ t: 'error', code: 'pair_expired', message: 'the pairing expired before the code was typed' }); return finish(1, 'pair_expired'); }
  try {
    // v3: the machine's own code goes to the page (the demo terminal's output) while it waits for the phone to confirm it
    await pairing.confirm(hello, { code, signer, maxUsd: cfg.approveMaxUsd, onMachineCode: (c) => send({ t: 'phase', phase: 'code', device, machineCode: c }) });
  } catch (e) { send({ t: 'error', code: /does not match/.test(e.message) ? 'code_mismatch' : 'pair_failed', message: e.message }); return finish(1, 'pair_failed'); }
  send({ t: 'phase', phase: 'paired', rule: { mode: 'full', maxUsd: cfg.approveMaxUsd } });
  emit({ kind: 'demo', status: 'info', text: `Paired. Your phone can approve held requests up to $${cfg.approveMaxUsd} each with its PIN, deny, and STOP.` });

  /* ---- the console link, as inside `leeway-mcp stdio` ---- */
  // a short long-poll (3 s instead of the server's 20 s): the link pushes a changed state after each poll, and the demo
  // wants the phone to see a held request within seconds. Still at most one poll a second (link.js MIN_CYCLE_MS)
  link.runLink({
    signal: ac.signal, waitS: 3, refreshMs: 15_000,
    onStop: () => emit({ kind: 'owner', status: 'stopped', text: 'STOP from your phone: Leeway stopped all spending', detail: 'Only the owner\'s terminal can resume (leeway-mcp resume).' }),
    onApprove: () => {},
  }).catch(() => {});

  /* ---- the agent: an MCP client of the real server ---- */
  const server = createServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const agent = new Client({ name: 'leeway-demo-agent', version: '1.0.0' });
  await agent.connect(clientSide);
  async function call(tool, args = {}) {
    try {
      const r = await agent.callTool({ name: tool, arguments: args });
      const text = r.content?.map((c) => c.text ?? '').join('') ?? '';
      if (r.isError) return { error: text.replace(/^Error: /, '') };
      try { return JSON.parse(text); } catch { return { text }; }
    } catch (e) { return { error: e.message }; }
  }
  send({ t: 'phase', phase: 'running' });
  const ownerSession = (t) => policy.createSession({ merchants: [t.merchant], budgetUsd: t.budget_usd, perPaymentUsd: t.per_payment_usd, maxPayments: t.max_payments, hours: t.hours, createdVia: 'owner (Leeway demo)', signer });
  const tally = await runScript({ call, emit, sleep, ownerSession, ended, decisionWaitMs: cfg.decisionWaitMs });
  if (ending) return;
  const v = await call('verify_ledger');
  const summary = summarize(tally, v);
  summary.network = { refused: guard.refusedCount() + demo.counts.refused.length, merchant_calls: demo.counts.merchant, settlement: settlement.label };
  send({ t: 'summary', summary });
  send({ t: 'phase', phase: 'done' });
  emit({ kind: 'demo', status: 'info', text: `Done: ${summary.line}. Leeway's ledger ${v?.ok ? `verifies (${Number(v.entries) || 0} entries)` : 'did not verify'}.` });
  // the console keeps running for a while, so the visitor can look at the ledger, history and insights on the phone
  await sleep(cfg.lingerMs / cfg.pace);
  await agent.close().catch(() => {});
  await server.close().catch(() => {});
  finish(0, 'done');
}
