// Fake outside world for the crew load test: a Telegram Bot API that answers every method (getUpdates long-polls and
// returns nothing) and an EVM JSON-RPC node with a head that moves, empty logs and zero balances. Both on 127.0.0.1.
// Modes for the incident drills: rpc 'ok' | 'slow' (delay) | 'down' (HTTP 503) | 'hang' (never answers).
import http from 'node:http';

const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const readAll = (req) => new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c).toString('utf8'))); });

export async function startFakeWorld({ rpcDelayMs = 0 } = {}) {
  const stats = { tg: Object.create(null), rpc: Object.create(null), rpcHosts: Object.create(null) };
  const state = { rpcMode: 'ok', rpcDelayMs, head: 1_000_000, tgDown: false };
  const pending = new Set();
  const headTimer = setInterval(() => { state.head += 1; }, 2000); headTimer.unref();

  const tg = http.createServer(async (req, res) => {
    const m = /^\/bot[^/]+\/([A-Za-z]+)/.exec(req.url) || /^\/file\/bot[^/]+\//.exec(req.url);
    const method = m?.[1] || 'file';
    stats.tg[method] = (stats.tg[method] || 0) + 1;
    const body = await readAll(req);
    if (state.tgDown) return json(res, 502, { ok: false, description: 'Bad Gateway' });
    if (method === 'getUpdates') {
      let timeout = 1;
      try { timeout = Math.min(5, Number(JSON.parse(body || '{}').timeout) || 0); } catch { /* 1 s */ }
      const t = setTimeout(() => { pending.delete(t); if (!res.destroyed) json(res, 200, { ok: true, result: [] }); }, timeout * 1000);
      pending.add(t);
      return undefined;
    }
    if (method === 'getMe') return json(res, 200, { ok: true, result: { id: 1234567890, is_bot: true, username: 'LeewayProBot', first_name: 'Leeway' } });
    if (method === 'sendMessage') return json(res, 200, { ok: true, result: { message_id: stats.tg.sendMessage, chat: { id: 1 }, date: Math.floor(Date.now() / 1000) } });
    return json(res, 200, { ok: true, result: true });
  });

  const one = (call) => {
    const { method, id } = call || {};
    stats.rpc[method] = (stats.rpc[method] || 0) + 1;
    const r = (result) => ({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'eth_blockNumber': return r(`0x${state.head.toString(16)}`);
      case 'eth_chainId': return r('0x1237');
      case 'eth_getLogs': return r([]);
      case 'eth_call': return r(`0x${'0'.repeat(64)}`);
      case 'eth_getBalance': return r('0x0');
      case 'eth_getCode': return r('0x');
      case 'eth_getTransactionCount': return r('0x0');
      case 'eth_getBlockByNumber': return r({ number: `0x${state.head.toString(16)}`, timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`, hash: `0x${'ab'.repeat(32)}`, transactions: [] });
      default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
    }
  };
  const rpc = http.createServer(async (req, res) => {
    const host = new URL(req.url, 'http://x').searchParams.get('host') || 'direct';
    stats.rpcHosts[host] = (stats.rpcHosts[host] || 0) + 1;
    const body = await readAll(req);
    if (state.rpcMode === 'hang') return undefined; // never answers: the caller's timeout must fire
    if (state.rpcMode === 'down') return json(res, 503, { error: 'down' });
    const go = () => {
      let call; try { call = JSON.parse(body); } catch { return json(res, 400, { error: 'bad json' }); }
      return json(res, 200, Array.isArray(call) ? call.map(one) : one(call));
    };
    const d = state.rpcMode === 'slow' ? Math.max(state.rpcDelayMs, 3000) : state.rpcDelayMs;
    if (d > 0) setTimeout(go, d); else go();
    return undefined;
  });

  const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
  const [tgPort, rpcPort] = await Promise.all([listen(tg), listen(rpc)]);
  return {
    tgUrl: `http://127.0.0.1:${tgPort}`, rpcUrl: `http://127.0.0.1:${rpcPort}`, stats, state,
    close() { clearInterval(headTimer); for (const t of pending) clearTimeout(t); tg.closeAllConnections?.(); rpc.closeAllConnections?.(); tg.close(); rpc.close(); },
  };
}
