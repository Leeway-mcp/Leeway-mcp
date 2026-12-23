// A Firewall proxy under test: the real `leeway-mcp proxy` as a child process (chain stub preloaded), a fake upstream that
// records every method it receives and answers canned results, a throwaway generated key, and isolated temp state.
// Offline, mocks only. Used by the round 1 Firewall regressions (r1-firewall-*.js, r1-personal-sign.js).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'chain-stub.mjs')).href;
const ANSWERS = { eth_chainId: '0x14a34', eth_signTypedData_v4: '0x' + 'bb'.repeat(65), personal_sign: '0x' + 'cc'.repeat(65), eth_decrypt: 'PLAINTEXT', eth_cancelPrivateTransaction: true };

export async function proxyHarness(prefix = 'leeway-r1-px-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const account = privateKeyToAccount(generatePrivateKey());
  const seen = [];
  const up = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const j = JSON.parse(b);
      seen.push(j.method);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: ANSWERS[j.method] ?? '0x0' }));
    });
  });
  await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
  const upstream = `http://127.0.0.1:${up.address().port}`;
  const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const envFor = (dir, extra = {}) => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_'))),
    LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off',
    LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MICRO_DAILY_USD: '100',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    ...extra,
  });
  const procs = [];
  /** Starts a proxy on its own state folder `name` (with extra settings); resolves to { port, dir } once it listens. */
  async function start(name, extra = {}) {
    const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true });
    const port = await freePort();
    const child = await new Promise((ok, no) => {
      const c = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', upstream, '--port', String(port)], { env: envFor(dir, extra), stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 30000);
      c.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok(c); } });
      c.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
    });
    procs.push(child);
    return { port, dir, approvals: () => JSON.parse(fs.readFileSync(path.join(dir, 'approvals.json'), 'utf8')).items };
  }
  let nextId = 1;
  const rpc = async (port, method, params) => (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }) })).json();
  const close = async () => {
    await Promise.all(procs.map((p) => new Promise((ok) => { if (p.exitCode != null) return ok(); p.once('exit', ok); p.kill(); })));
    up.closeAllConnections?.();
    await new Promise((ok) => up.close(() => ok()));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a temp folder left behind */ }
  };
  return { account, sender: account.address, seen, start, rpc, close };
}
