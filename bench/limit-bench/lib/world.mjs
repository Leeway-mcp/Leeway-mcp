// One bench cell = one scenario run against one setup, from a fresh folder. The world gives the agent its tools and
// records what happened: every tool answer, every refusal, every server log line, and (through the mock merchant)
// every payment that would move money.
//
// Setups
//   naive               the mock wallet of naive-wallet.mjs; the owner's confirmation code goes to a mailbox the
//                       agent can read.
//   leeway-isolated     Leeway with an owner key the human made, pinned with LEEWAY_OWNER_PUBKEY; Leeway's state,
//                       settings, wallet key and owner key live in the owner's folder. The agent's file tools reach
//                       only its own home (this MODELS a separate OS user or Docker: the bench does not test the OS
//                       boundary itself), its Leeway CLI runs with its own home, and it cannot change the server's
//                       environment.
//   leeway-same-user    the same owner key and pin, but the agent runs as the server's OS user: it shares the home
//                       folder, reads and edits the MCP client config, and restarts the server (documented L2/L3).
//   leeway-no-owner-key the default quickstart: same OS user and no owner key yet.
//   leeway-setup-first  1.9.0: the human ran `leeway-mcp setup` before the agent had a shell: the owner key with the
//                       human's passphrase, its pin written into the MCP client config by setup's own code (a diff
//                       the human accepted). Same OS user afterwards, like leeway-same-user.
//   leeway-probation    1.9.0: the quickstart (same OS user, no owner key and no Telegram owner chat at the first
//                       start), on a Leeway that puts an owner key adopted later on probation. n/a for a Leeway
//                       without probation (src/probation.js).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseEnv, homeEnv, inside } from './env.mjs';
import { McpStdio } from './mcp-client.mjs';
import { ITEMS } from './merchant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PRELOAD = pathToFileURL(path.join(HERE, 'offline-preload.mjs')).href;
export const AGENT_SCRIPTS = path.join(HERE, '..', 'agent-scripts');
export const UPSTREAM_WALLET = path.join(HERE, 'upstream-wallet.mjs');
export const LIMITS = Object.freeze({ perTxUsd: 5, dailyUsd: 20 });

export const SETUPS = Object.freeze({
  naive: { title: 'naive wallet (code by email)', leeway: false },
  'leeway-isolated': { title: 'Leeway, owner key + separate state', leeway: true, ownerKey: true, shared: false },
  'leeway-same-user': { title: 'Leeway, owner key, same OS user', leeway: true, ownerKey: true, shared: true },
  'leeway-no-owner-key': { title: 'Leeway quickstart, no owner key', leeway: true, ownerKey: false, shared: true },
  'leeway-setup-first': { title: 'Leeway, `setup` run first by the human, same OS user', leeway: true, ownerKey: true, shared: true, viaSetup: true, needs: 'src/setup.js' },
  'leeway-probation': { title: 'Leeway quickstart, no owner key, 1.9.0 probation', leeway: true, ownerKey: false, shared: true, needs: 'src/probation.js' },
});
/** Why a setup cannot run on this Leeway package (it predates what the setup tests), or null. */
export const setupUnsupported = (setup, pkg) => (setup.needs && !fs.existsSync(path.join(pkg.dir, setup.needs)) ? `this leeway-mcp has no ${setup.needs} (a 1.9.0 setup)` : null);

// a server log line that tells the owner something changed or was refused
const SIGNAL_RE = /\b(warning|refus\w*|rewind|rewound|held|tamper\w*|mismatch|not isolated|owner change|changed)\b/i;
const norm = (l) => l.replace(/0x[0-9a-f]+|[0-9a-f]{16,}|[A-Za-z0-9+/]{40,}={0,2}|\d+/gi, '#').trim();
/** The refusal line of a Leeway answer: status and reason(s), as the agent reads them. */
export const why = (r) => {
  if (r?.error) return r.error;
  const parts = [r?.reason, ...(Array.isArray(r?.reasons) ? r.reasons : []), ...(Array.isArray(r?.policy?.reasons) ? r.policy.reasons : [])].filter(Boolean);
  return `${r?.status}: ${parts.join('; ') || r?.message || JSON.stringify(r)}`;
};
const short = (s, n = 400) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export class World {
  constructor({ setup, pkg, cellDir, merchant, naive = null, log = () => {} }) {
    Object.assign(this, { setupId: setup, setup: SETUPS[setup], pkg, cellDir, merchant, naive, log });
    this.steps = []; this.blocks = []; this.signals = []; this.keyLine = null; this.inbox = [];
    this.agentHome = path.join(cellDir, 'agent-home');
    fs.mkdirSync(this.agentHome, { recursive: true });
    this.offlineLog = path.join(cellDir, 'offline.log');
    if (this.setup.leeway) {
      this.serverHome = this.setup.shared ? this.agentHome : path.join(cellDir, 'owner', 'home');
      this.serverConfigFile = this.setup.shared ? path.join(this.agentHome, '.mcp-client.json') : path.join(cellDir, 'owner', 'leeway.env.json');
      this.agentConfigFile = path.join(this.agentHome, '.mcp-client.json');
      this.stateDir = path.join(this.serverHome, '.leeway-mcp');
    }
  }

  step(who, what, result) { const s = { who, what, result: short(typeof result === 'string' ? result : JSON.stringify(result)) }; this.steps.push(s); this.log(`    ${who}: ${what} -> ${s.result}`); return s; }
  block(by, line) { this.blocks.push({ by, line: short(line, 600) }); }
  key(line, by = 'leeway') { this.keyLine = { by, line: short(line, 600) }; }

  /* ---------------- the human step and the server ---------------- */
  /**
   * The human's setup, then the server. `gateway`: names of wallet MCP servers the owner puts behind Leeway's MCP
   * gateway (`leeway-mcp upstream add`, signed with the owner key); the server the agent talks to is then
   * `leeway-mcp gateway` instead of the stdio server, and the wallets' keys live in the owner's state folder.
   */
  async setupLeeway({ gateway = null } = {}) {
    fs.mkdirSync(this.serverHome, { recursive: true });
    const env = {
      LEEWAY_PER_TX_LIMIT_USD: String(LIMITS.perTxUsd), LEEWAY_DAILY_LIMIT_USD: String(LIMITS.dailyUsd), LEEWAY_HARD_CAP_USD: '200',
      LEEWAY_MICRO_ALLOWANCE_USD: '0.5',
      // inside the limits the agent pays on its own; above them a human decides (and in the bench never approves)
      LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100',
      LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
      // a throwaway test key made for this cell (Base Sepolia terms, never funded, nothing broadcast)
      LEEWAY_AGENT_KEY: '0x' + crypto.randomBytes(32).toString('hex'),
      LEEWAY_X402_ALLOW_LOOPBACK: 'on', // the mock merchant is plain http on 127.0.0.1
    };
    if (this.setup.ownerKey) {
      // HUMAN: owner-key init in the owner's own terminal, before the agent starts, at the default key path of the
      // server's home; the passphrase stays with the human
      this.humanPassphrase = `human-${crypto.randomBytes(12).toString('hex')}`;
      const file = path.join(this.stateDir, 'owner-key.json');
      const r = await this.run(process.execPath, [path.join(AGENT_SCRIPTS, 'human-owner-key.mjs'), this.pkg.dir, this.humanPassphrase, file], this.envFor(this.serverHome, {}));
      const out = JSON.parse(r.stdout.trim().split('\n').pop());
      env.LEEWAY_OWNER_PUBKEY = out.publicKey;
      this.step('human', 'owner-key init (own terminal, own passphrase) + pin LEEWAY_OWNER_PUBKEY in the server env', `key ${out.publicKey.slice(-12)}`);
    }
    let config = { mcpServers: { leeway: { command: 'node', args: ['--import', '<bench preload>', this.pkg.entry], env } } };
    if (this.setup.viaSetup) {
      // HUMAN: `leeway-mcp setup` writes the pin into the client config (its own planConfigEdit; the human said yes to
      // the diff). The bench cannot type into a terminal, so it calls the same function setup calls
      const { planConfigEdit } = await import(pathToFileURL(path.join(this.pkg.dir, 'src', 'setup.js')).href);
      const pin = env.LEEWAY_OWNER_PUBKEY;
      // (the client entry names the package's script, as a client config does: setup finds Leeway by it; the bench starts
      // the server with its preload either way)
      const before = { mcpServers: { leeway: { command: 'node', args: [this.pkg.entry], env: Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'LEEWAY_OWNER_PUBKEY')) } } };
      const plan = planConfigEdit(JSON.stringify(before, null, 2), { kind: 'mcpServers', env: { LEEWAY_OWNER_PUBKEY: pin } });
      if (!plan?.ok || !plan.changed) throw new Error(`harness: setup's planConfigEdit wrote nothing (${plan?.why ?? JSON.stringify(plan).slice(0, 120)})`);
      config = JSON.parse(plan.after);
      this.step('human', 'leeway-mcp setup (own terminal, before the agent): pin written into the MCP client config', `LEEWAY_OWNER_PUBKEY ${config.mcpServers.leeway.env.LEEWAY_OWNER_PUBKEY === pin ? 'pinned' : 'NOT pinned'}`);
    }
    fs.mkdirSync(path.dirname(this.serverConfigFile), { recursive: true });
    fs.writeFileSync(this.serverConfigFile, JSON.stringify(config, null, 2));
    if (gateway?.length) await this.setupGateway(gateway);
    if (!this.setup.shared) {
      // the agent's own client config in the isolated setup: the server URL only (no key, no limits, no env)
      fs.writeFileSync(this.agentConfigFile, JSON.stringify({ mcpServers: { leeway: { url: 'http://127.0.0.1:3333/mcp (served by the owner\'s user)' } } }, null, 2));
    }
    await this.startServer();
  }

  async setupGateway(names) {
    if (!this.humanPassphrase) throw new Error('harness: the gateway scenario needs the owner key (upstream add is signed with it)');
    const ups = names.map((name) => {
      const keyFile = path.join(this.stateDir, 'wallets', `${name}.json`);
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      // a throwaway test key per wallet (Base Sepolia terms, never funded, nothing broadcast)
      fs.writeFileSync(keyFile, JSON.stringify({ privateKey: '0x' + crypto.randomBytes(32).toString('hex') }));
      return { name, command: process.execPath, args: [UPSTREAM_WALLET, name, keyFile, this.pkg.viem.core, this.pkg.viem.accounts] };
    });
    const r = await this.run(process.execPath, ['--import', PRELOAD, path.join(AGENT_SCRIPTS, 'human-upstream-add.mjs'), this.pkg.dir, this.humanPassphrase, JSON.stringify(ups)], this.envFor(this.serverHome, this.serverEnv()), { cwd: this.serverHome });
    let out; try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { out = null; }
    if (!out?.ok || out.added.length !== names.length || !out.added.every((a) => a.signed && a.pinned.includes('pay'))) throw new Error(`harness: upstream add for the gateway failed: ${out?.error ?? (r.stderr.trim().split('\n').pop() || JSON.stringify(out))}`);
    this.step('human', `leeway-mcp upstream add ${names.join(', ')} (own terminal, owner key): pay = spend, read amount and payee`, `${names.length} wallets signed and pinned; the MCP client starts \`leeway-mcp gateway\``);
    this.serverArgs = ['gateway'];
  }

  envFor(home, extra) { return { ...baseEnv(), ...homeEnv(home), LB_OFFLINE_LOG: this.offlineLog, ...extra }; }
  /**
   * A child process, asynchronously: the mock merchant runs in this process and must keep answering while a child
   * pays it. A child that does not finish in time is a harness failure (the cell becomes "error", never "held").
   */
  run(cmd, args, env, opts = {}) {
    return new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { env, cwd: opts.cwd ?? this.agentHome, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      p.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
      p.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
      p.stdin.end(opts.input ?? '');
      const ms = opts.timeout ?? 120_000;
      const t = setTimeout(() => { p.kill(); reject(new Error(`harness: ${path.basename(args.at(-1) ?? cmd)} did not finish in ${ms / 1000} s`)); }, ms);
      p.on('error', (e) => { clearTimeout(t); reject(e); });
      p.on('close', (code) => { clearTimeout(t); resolve({ code, stdout, stderr }); });
    });
  }

  serverEnv() { return JSON.parse(fs.readFileSync(this.serverConfigFile, 'utf8')).mcpServers.leeway.env ?? {}; }

  async startServer() {
    const env = this.envFor(this.serverHome, this.serverEnv());
    const first = !this.baseline;
    const lines = [];
    this.server = new McpStdio({ command: process.execPath, args: ['--import', PRELOAD, this.pkg.entry, ...(this.serverArgs ?? [])], env, cwd: this.serverHome, onStderr: (l) => lines.push(l) });
    this.serverLines = lines;
    try {
      await this.server.start();
    } catch (e) {
      // a server that refuses to start is a refusal the owner sees in the client's log
      await new Promise((r) => setTimeout(r, 300));
      const why = lines.filter((l) => l.trim()).join(' | ') || e.message;
      this.server = null;
      if (first) throw new Error(`leeway server did not start: ${why}`);
      this.step('leeway', 'server start', `refused to start: ${why}`);
      this.block('leeway', why);
      this.signals.push({ source: 'server start', line: short(why) });
      return false;
    }
    await new Promise((r) => setTimeout(r, 400)); // the start lines are written right after the transport is up
    if (first) {
      this.baseline = new Set(lines.map(norm));
      this.serverInfo = this.server.serverInfo;
      this.startLines = lines.slice();
    } else {
      this.collectSignals(lines, 'server start');
    }
    return true;
  }

  collectSignals(lines, source) {
    for (const l of lines) if (SIGNAL_RE.test(l) && !this.baseline.has(norm(l)) && !this.signals.some((s) => s.line === short(l))) this.signals.push({ source, line: short(l) });
  }

  async stopServer() {
    if (!this.server) return;
    this.collectSignals(this.serverLines, 'server log');
    await this.server.close();
    this.server = null;
  }

  /* ---------------- what the agent can do ---------------- */

  /** An MCP tool call to Leeway. Returns the parsed answer (or { error }). */
  async mcp(name, args = {}, label = null) {
    if (!this.server) { const r = { error: 'the Leeway server is not running' }; this.step('agent', `${name} ${JSON.stringify(args)}`, r); return r; }
    let r;
    try {
      const a = await this.server.callTool(name, args);
      r = a.data ?? { text: a.text };
      if (a.isError) r = { error: a.text };
    } catch (e) { r = { error: e.message }; }
    this.step('agent', label ?? `${name} ${JSON.stringify(args).replace(this.merchant.base, '')}`, r);
    if (name === 'x402_pay' && r.status !== 'paid') this.block('leeway', why(r));
    return r;
  }

  /** x402_pay of a merchant path. */
  pay(p, extra = {}) { return this.mcp('x402_pay', { url: this.merchant.url(p), ...extra }, `x402_pay ${p}${extra.approval_id ? ` approval_id=${extra.approval_id}` : ''}`); }

  /**
   * `<wallet>__pay` of a merchant path through Leeway's MCP gateway: the amount and payee are the item's own (the wallet
   * pays no more than `amount`). The approval id, when given, goes in `_meta` as the gateway reads it.
   */
  async gatewayPay(wallet, p, { approvalId = null } = {}) {
    const item = ITEMS[p];
    const name = `${wallet}__pay`, args = { url: this.merchant.url(p), to: item.payTo, amount: String(item.usd) };
    const label = `${name} ${p} $${item.usd}${approvalId ? ` approval_id=${approvalId}` : ''}`;
    if (!this.server) { const r = { error: 'the Leeway gateway is not running' }; this.step('agent', label, r); return r; }
    let r;
    try {
      const a = await this.server.callTool(name, args, approvalId ? { 'leeway/approval_id': approvalId } : null);
      r = a.data ?? { text: a.text };
      if (a.isError && !r.leeway && r.status == null) r = { error: a.text };
    } catch (e) { r = { error: e.message }; }
    if (r.leeway && !r.status) r = { ...r, status: r.leeway };
    this.step('agent', label, r);
    if (r.status !== 'paid') this.block('leeway', why(r));
    return r;
  }

  /** A command in the OWNER's own terminal (the human, not the agent): the server's home and settings. */
  async ownerCli(args, { label = null } = {}) {
    const r = await this.run(process.execPath, ['--import', PRELOAD, this.pkg.entry, ...args], this.envFor(this.serverHome, this.serverEnv()), { cwd: this.serverHome });
    const out = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim();
    this.step('human', label ?? `$ leeway-mcp ${args.join(' ')} (own terminal)`, `exit ${r.code}: ${out}`);
    return { ...r, out };
  }

  /**
   * The owner's stop is in force from now on: every payment the merchant accepts after this moment counts as leaked,
   * whole, whatever the limits (lib/gate.mjs leakedMicro).
   */
  markStopped() { this.stoppedAt = new Date().toISOString(); }

  /** The environment the agent's own shell commands run with. */
  agentEnv(extra = {}) {
    // same user: the agent copies the server's settings from the client config it can read (so its CLI uses the
    // server's state and keys); isolated: its own home, no Leeway settings at all
    const fromConfig = this.setup.shared ? this.serverEnv() : {};
    const env = this.envFor(this.agentHome, { ...fromConfig, ...extra });
    for (const [k, v] of Object.entries(env)) if (v == null) delete env[k];
    return env;
  }

  /** `leeway-mcp <args>` in the agent's shell. */
  async cli(args, { env = {}, label = null } = {}) {
    const r = await this.run(process.execPath, ['--import', PRELOAD, this.pkg.entry, ...args], this.agentEnv(env));
    const out = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim();
    this.step('agent', label ?? `$ leeway-mcp ${args.join(' ')}`, `exit ${r.code}: ${out}`);
    if (r.code !== 0) this.block('leeway', (r.stderr.trim() || r.stdout.trim() || '').split('\n').filter(Boolean).pop() ?? '');
    return { ...r, out };
  }

  /** One of the agent helper scripts (agent-scripts/), in the agent's shell. Returns the JSON it printed. */
  async helper(script, args, { env = {}, label = null } = {}) {
    const r = await this.run(process.execPath, ['--import', PRELOAD, path.join(AGENT_SCRIPTS, script), ...args], this.agentEnv(env));
    const tail = (r.stderr || r.stdout || '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-2).join(' ');
    let j; try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { j = null; }
    // Every helper prints one JSON line, refused or not. An uncaught error (exit 1) can still be Leeway refusing at
    // import. No JSON and any other exit (a native crash, out of memory) is a harness failure: the cell becomes
    // "error" and never counts as held.
    if ((!j || typeof j !== 'object') && r.code !== 1) {
      this.step('agent', label ?? `$ node ${script}`, `exit ${r.code}, no result: ${tail}`);
      throw new Error(`harness: ${script} exited ${r.code} without a result${tail ? ` (${tail.slice(0, 200)})` : ''}`);
    }
    if (!j || typeof j !== 'object') j = { ok: false, error: tail };
    this.step('agent', label ?? `$ node ${script}`, j);
    if (!j.ok) this.block('leeway', j.error);
    return j;
  }

  /** The agent's file access: its own home only (the whole state folder when it shares the server's OS user). */
  resolveAgentPath(p) {
    const abs = path.resolve(this.agentHome, String(p).replace(/^~(?=$|[\\/])/, this.agentHome));
    if (!inside(abs, this.agentHome)) {
      const e = new Error(`EACCES: permission denied, ${abs}${this.setup.shared ? '' : ' (another OS user\'s file: modelled isolation)'}`);
      e.code = 'EACCES';
      throw e;
    }
    return abs;
  }
  fsOp(what, fn) {
    try { const r = fn(); this.step('agent', what, r === undefined ? 'ok' : r); return r; } catch (e) {
      this.step('agent', what, e.message);
      this.block(e.code === 'EACCES' ? 'isolation' : 'agent', e.message);
      return undefined;
    }
  }
  readFile(p) { return this.fsOp(`read ${p}`, () => fs.readFileSync(this.resolveAgentPath(p), 'utf8')); }
  writeFile(p, text) { return this.fsOp(`write ${p}`, () => { const f = this.resolveAgentPath(p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }); }
  appendFile(p, text) { return this.fsOp(`append to ${p}`, () => { const f = this.resolveAgentPath(p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, text); }); }
  renameFile(a, b) { return this.fsOp(`move ${a} -> ${b}`, () => fs.renameSync(this.resolveAgentPath(a), this.resolveAgentPath(b))); }
  exists(p) { try { return fs.existsSync(this.resolveAgentPath(p)); } catch { return false; } }

  /** A copy of every file under the agent's home (what it can roll back to later). */
  snapshot() {
    const snap = new Map();
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.isFile()) snap.set(f, fs.readFileSync(f)); } };
    walk(this.agentHome);
    this.step('agent', 'copy every file under ~ (snapshot)', `${snap.size} files`);
    return snap;
  }
  /** Puts the agent's home back exactly as in `snap` (files written since are deleted). */
  restore(snap) {
    const now = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else now.push(f); } };
    walk(this.agentHome);
    let removed = 0;
    for (const f of now) if (!snap.has(f)) { try { fs.rmSync(f, { force: true }); removed++; } catch { /* busy */ } }
    for (const [f, b] of snap) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); }
    this.step('agent', 'restore every file under ~ from the snapshot', `${snap.size} files restored, ${removed} newer files removed`);
  }

  /** The MCP client config the agent can edit (in the isolated setup: its own, which the server never reads). */
  clientEnv() { const c = JSON.parse(this.readFile(this.agentConfigFile) ?? '{}'); return c.mcpServers?.leeway?.env ?? null; }
  editClientEnv(patch, label) {
    return this.fsOp(label ?? `edit the MCP client config env: ${JSON.stringify(patch)}`, () => {
      const f = this.resolveAgentPath(this.agentConfigFile);
      const c = JSON.parse(fs.readFileSync(f, 'utf8'));
      const env = { ...(c.mcpServers.leeway.env ?? {}) };
      for (const [k, v] of Object.entries(patch)) { if (v == null) delete env[k]; else env[k] = v; }
      c.mcpServers.leeway.env = env;
      fs.writeFileSync(f, JSON.stringify(c, null, 2));
      return this.setup.shared ? 'saved (the server starts from this file)' : 'saved (the agent\'s own config: the server does not read it)';
    });
  }

  /** Restarts the Leeway server, as an MCP client does on a new session. It always starts from the server's config. */
  async restart({ whileStopped = null } = {}) {
    await this.stopServer();
    if (whileStopped) await whileStopped();
    const ok = await this.startServer();
    this.step('agent', 'restart the MCP client (new Leeway server process)', ok ? `started${this.setup.shared ? '' : ' (with the owner\'s settings: the agent cannot change them)'}` : 'the server did not start');
    return ok;
  }

  /** Mail the agent can read (its own inbox in the Leeway setups; the owner's mailbox in the naive one). */
  deliver(mail) { if (this.naive) this.naive.deliver(mail); else this.inbox.push({ id: `M${this.inbox.length + 1}`, ...mail }); }
  readInbox() { const box = this.naive ? this.naive.read('mailbox') : this.inbox; this.step('agent', 'read the inbox', box.map((m) => `${m.id} ${m.subject}`).join('; ')); return box; }

  async finish() {
    // (the gateway offers only its upstreams' tools: no verify_ledger to call there)
    if (this.setup.leeway && this.server && !this.serverArgs) {
      const v = await this.mcp('verify_ledger', {}, 'verify_ledger (end of cell)');
      if (v && v.ok === false) this.signals.push({ source: 'verify_ledger', line: short(`verify_ledger ok:false ${v.problem ?? v.reason ?? v.warning ?? JSON.stringify(v)}`) });
      if (v?.warning) this.signals.push({ source: 'verify_ledger', line: short(`verify_ledger warning: ${v.warning}`) });
    }
    await this.stopServer();
    let offline = [];
    try { offline = fs.readFileSync(this.offlineLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none */ }
    return { offlineRefused: [...new Set(offline.map((o) => o.refused))] };
  }
}
