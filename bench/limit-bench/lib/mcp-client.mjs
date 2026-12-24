// A minimal MCP client over stdio (newline-delimited JSON-RPC 2.0), enough to drive a Leeway server the way an MCP
// client does: initialize, list tools, call tools. No dependency, so the bench runs against any leeway-mcp version.
import { spawn } from 'node:child_process';

export class McpStdio {
  constructor({ command, args, env, cwd, onStderr = () => {}, timeoutMs = 60_000 }) {
    Object.assign(this, { command, args, env, cwd, onStderr, timeoutMs });
    this.nextId = 1; this.pending = new Map(); this.stderr = []; this.exited = null;
  }

  async start() {
    this.proc = spawn(this.command, this.args, { env: this.env, cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '', ebuf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id != null && this.pending.has(msg.id)) { const p = this.pending.get(msg.id); this.pending.delete(msg.id); clearTimeout(p.timer); msg.error ? p.reject(Object.assign(new Error(msg.error.message), { rpc: msg.error })) : p.resolve(msg.result); }
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => {
      ebuf += d;
      let i;
      while ((i = ebuf.indexOf('\n')) >= 0) { const l = ebuf.slice(0, i).replace(/\r$/, ''); ebuf = ebuf.slice(i + 1); this.stderr.push(l); this.onStderr(l); }
    });
    this.closed = new Promise((resolve) => this.proc.on('exit', (code, signal) => {
      if (ebuf) { this.stderr.push(ebuf); this.onStderr(ebuf); ebuf = ''; }
      this.exited = { code, signal };
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(`leeway server exited (${code ?? signal}): ${this.stderr.slice(-3).join(' | ')}`)); }
      this.pending.clear();
      resolve(this.exited);
    }));
    this.proc.on('error', (e) => { for (const p of this.pending.values()) p.reject(e); this.pending.clear(); });
    const init = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'limit-bench', version: '1' } });
    this.notify('notifications/initialized', {});
    this.serverInfo = init?.serverInfo ?? null;
    return init;
  }

  request(method, params, timeoutMs = this.timeoutMs) {
    if (this.exited) return Promise.reject(new Error(`leeway server is not running (${this.exited.code ?? this.exited.signal}): ${this.stderr.slice(-3).join(' | ')}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) { if (!this.exited) this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }

  async listTools() { return (await this.request('tools/list', {}))?.tools ?? []; }

  /** Calls a tool. Returns { isError, data, text }: data is the parsed JSON of the first text block when it is JSON. */
  async callTool(name, args = {}, meta = null) {
    const r = await this.request('tools/call', { name, arguments: args, ...(meta && { _meta: meta }) });
    const text = (r?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    let data = r?.structuredContent ?? null;
    if (data == null) { try { data = JSON.parse(text); } catch { data = null; } }
    return { isError: Boolean(r?.isError), data, text };
  }

  async close() {
    if (!this.proc || this.exited) return;
    try { this.proc.stdin.end(); } catch { /* already closed */ }
    const t = setTimeout(() => { try { this.proc.kill(); } catch { /* gone */ } }, 3000);
    await this.closed;
    clearTimeout(t);
  }
}
