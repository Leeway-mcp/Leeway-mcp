// A test key handed over in the environment (LEEWAY_AGENT_KEY), the way a benchmark hands each trial its key: Leeway
// signs with it and never prints or stores it (startup banner, doctor, tool results, errors, state files). Offline.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

for (const k of Object.keys(process.env)) if (/^LEEWAY_RPC_|^LEEWAY_UNATTENDED$/.test(k)) delete process.env[k];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-bench-key-'));
const key = generatePrivateKey();
const addr = privateKeyToAccount(key).address;
const hexBody = key.slice(2);
const leaks = (s) => String(s).toLowerCase().includes(hexBody.toLowerCase()) || String(s).toLowerCase().includes(hexBody.slice(0, 24).toLowerCase());
const FIX = './test/fixtures/rpc-override-stub.mjs';
const BASE = {
  ...process.env, LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: key, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'),
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_EXECUTION_CHAINS: 'gnosis', LEEWAY_RPC_GNOSIS: 'http://100.fork.test/', LEEWAY_UNATTENDED: 'deny', STUB_LOG: path.join(dir, 'stub.jsonl'),
  LEEWAY_UNKEYED_OWNER: '', // gnosis is not a testnet: since 1.5.2 the owner-key opt-out (npm test's default) is refused there; this suite needs no owner action
};
for (const k of Object.keys(BASE)) if (/^LEEWAY_(.*_USD|MAX_.*|REQUIRE_APPROVAL|LEDGER_LOG|ACCOUNT|POLICY_FILE|CONTRACT_ALLOWLIST)$/.test(k)) delete BASE[k];

const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', FIX, 'src/index.js'], env: BASE, stderr: 'pipe' });
let stderr = '';
transport.stderr?.on('data', (d) => { stderr += d; });
const client = new Client({ name: 'leeway-bench-key-test', version: '0.0.1' });
await client.connect(transport);
const outputs = [];
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  outputs.push(text);
  try { return r.isError ? { error: text } : JSON.parse(text); } catch { return { error: text }; }
};
const w = await call('wallet_info', {});
check('the env key is the agent wallet (wallet_info shows its address)', String(w.address).toLowerCase() === addr.toLowerCase(), w.address);
await call('send_transaction', { chain: 'gnosis', to: '0x2222222222222222222222222222222222222222', value: '0.0001' });
await call('send_transaction', { chain: 'gnosis', to: '0x2222222222222222222222222222222222222222', value: '50' });
await call('get_balance', { chain: 'gnosis', address: addr });
await new Promise((r) => setTimeout(r, 300));
await client.close();
check('startup banner shows the address, never the key', stderr.includes(addr) && !leaks(stderr), stderr.split('\n')[0].slice(0, 120));
check('no tool result carries the key', outputs.length === 4 && !outputs.some(leaks));
const files = fs.readdirSync(dir).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile());
check('no state file holds the key (ledger, approvals, stub log...), and no key file was written', files.length > 0 && !files.some((f) => leaks(fs.readFileSync(f, 'utf8'))) && !fs.existsSync(BASE.LEEWAY_AGENT_KEY_FILE), files.map((f) => path.basename(f)).join(', '));

const doc = spawnSync(process.execPath, ['--import', FIX, 'src/index.js', 'doctor'], { env: BASE, encoding: 'utf8', timeout: 60000 });
const docOut = doc.stdout + doc.stderr;
check('doctor names where the key comes from (LEEWAY_AGENT_KEY), never the key', /key from LEEWAY_AGENT_KEY/.test(docOut) && !leaks(docOut), docOut.split('\n').find((l) => /wallet/.test(l))?.trim());

const badKey = '0x' + hexBody.slice(0, 63) + 'z';
const bad = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...BASE, LEEWAY_AGENT_KEY: badKey }, encoding: 'utf8', timeout: 60000 });
check('a malformed env key is reported without echoing it', /agent key must be a 0x-prefixed 32-byte hex string/.test(bad.stdout + bad.stderr) && !leaks(bad.stdout + bad.stderr));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall bench key checks passed');
process.exit(failed ? 1 : 0);
