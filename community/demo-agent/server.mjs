#!/usr/bin/env node
// Leeway live demo agent: a loopback service that gives each Mini App visitor a real, sandboxed leeway-mcp paired to
// their phone (lib/supervisor.mjs, lib/instance.mjs). Zero dependencies of its own; it runs the leeway-mcp tree named by
// DEMO_MCP_DIR with that tree's node_modules. Deployment: D:/leeway-review/demo-agent/DEPLOY.md (systemd + Caddy).
//
//   DEMO_AGENT_KEY       required, 24+ characters: the bearer key the crew service sends (CREW_DEMO_AGENT_KEY there)
//   DEMO_MCP_DIR         required: a leeway-mcp server/ folder with the Owner Console pairing v2 and its node_modules
//   DEMO_RELAY_URL       required: the relay's machine side on loopback, http://127.0.0.1:<crew port>/app-api/console/v1
//   DEMO_AGENT_PORT      default 8792 (always 127.0.0.1; the crew service has 8791)
//   DEMO_DATA_DIR        default ./demo-data (instance folders under instances/, emptied at start)
//   DEMO_MAX_INSTANCES   default 6;  DEMO_TTL_MIN default 20;  DEMO_APPROVE_MAX_USD default 10
//   DEMO_SETTLEMENT      simulated (default) | base-sepolia (reserved, refused: see DEPLOY.md)
//   DEMO_AGENT_OFF=1     kill switch: no demo starts (health says off)
import http from 'node:http';
import path from 'node:path';
import { createSupervisor, checkMcpDir } from './lib/supervisor.mjs';
import { loopbackEndpoint } from './lib/netguard.mjs';
import { SETTLEMENTS } from './lib/settlement.mjs';

const env = process.env;
const die = (m) => { console.error(`[demo-agent] ${m}`); process.exit(1); };
const key = String(env.DEMO_AGENT_KEY || '');
if (key.length < 24) die('DEMO_AGENT_KEY must be set (24+ random characters, the same as CREW_DEMO_AGENT_KEY)');
let mcpDir;
try { mcpDir = checkMcpDir(env.DEMO_MCP_DIR); } catch (e) { die(e.message); }
try { loopbackEndpoint(env.DEMO_RELAY_URL); } catch (e) { die(`DEMO_RELAY_URL: ${e.message}`); }
const settlement = String(env.DEMO_SETTLEMENT || 'simulated');
if (!SETTLEMENTS.includes(settlement)) die(`DEMO_SETTLEMENT must be one of ${SETTLEMENTS.join(', ')}`);
if (settlement !== 'simulated') die('DEMO_SETTLEMENT=base-sepolia is reserved and not implemented (DEPLOY.md, "Testnet mode")');
const port = Number(env.DEMO_AGENT_PORT || 8792);
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

const sup = createSupervisor({
  mcpDir, relayUrl: env.DEMO_RELAY_URL, key, off: env.DEMO_AGENT_OFF === '1',
  dataDir: path.resolve(env.DEMO_DATA_DIR || 'demo-data'),
  limits: { maxInstances: num(env.DEMO_MAX_INSTANCES, 6), ttlMs: num(env.DEMO_TTL_MIN, 20) * 60_000 },
  instanceEnv: { DEMO_SETTLEMENT: settlement, DEMO_APPROVE_MAX_USD: num(env.DEMO_APPROVE_MAX_USD, 10) },
});
const server = http.createServer((req, res) => { sup.handle(req, res); });
server.headersTimeout = 10_000; server.requestTimeout = 40_000; server.maxConnections = 64;
server.listen(port, '127.0.0.1', () => console.log(`[demo-agent] listening on 127.0.0.1:${port} (leeway-mcp ${mcpDir}, ${settlement} settlement${env.DEMO_AGENT_OFF === '1' ? ', OFF' : ''})`));
const stop = async () => { server.close(); await sup.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
