// Test fixture (test/otel.js), loaded with `node --import` into a leeway-mcp server process: records every outgoing
// TCP connection attempt (host and port) to SOCKET_LOG, so a test can assert that a process opened no socket at all.
// Pipes (stdio, named pipes) are not TCP and are not recorded. Nothing is blocked: the connection proceeds as usual.
import net from 'node:net';
import fs from 'node:fs';

const LOG = process.env.SOCKET_LOG;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  try {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0]; // net.connect passes normalized [options, cb]
    let host = null, port = null;
    if (first && typeof first === 'object') { if (first.path == null && first.port != null) { host = first.host ?? 'localhost'; port = first.port; } }
    else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) { port = first; host = typeof args[1] === 'string' ? args[1] : 'localhost'; }
    if (port != null && LOG) fs.appendFileSync(LOG, JSON.stringify({ host, port: Number(port), at: Date.now() }) + '\n');
  } catch { /* the guard never breaks a connection */ }
  return connect.apply(this, args);
};
