// Preload for test/site-claims-retry.js (node --import): a fake npm registry and GitHub release downloads, so
// check-site-claims.mjs runs offline. Configured by FAKE_SITE_API (JSON):
//   versions          the leeway-mcp versions npm has (the test passes the published ones from CHANGELOG.md)
//   release           the version being released (server/package.json)
//   hideReleaseFor    registry fetches of leeway-mcp that do not list `release` yet (0: listed from the start)
//   hide              other versions npm never lists (a version that is not the release: not retried)
//   assetStatus       the status a release download answers while `assetPendingFor` is not used up (default 404)
//   assetPendingFor   HEAD requests answered with assetStatus before 200 (0: 200 from the start)
// Every request is logged to FAKE_SITE_API_LOG (one line each), so the test counts the tries.
import fs from 'node:fs';

const cfg = JSON.parse(process.env.FAKE_SITE_API || '{}');
const logFile = process.env.FAKE_SITE_API_LOG;
let registryCalls = 0, headCalls = 0;
const note = (line) => { if (logFile) fs.appendFileSync(logFile, `${line}\n`); };

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  if (url === 'https://registry.npmjs.org/leeway-mcp') {
    registryCalls++;
    const listed = (cfg.versions ?? []).filter((v) => !(cfg.hide ?? []).includes(v) && v !== cfg.release);
    if (cfg.release && registryCalls > (cfg.hideReleaseFor ?? 0)) listed.push(cfg.release);
    const num = (v) => v.split('.').map(Number);
    listed.sort((a, b) => { const [x, y] = [num(a), num(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; });
    note(`registry ${registryCalls} ${listed.includes(cfg.release) ? 'with' : 'without'} ${cfg.release}`);
    const versions = Object.fromEntries(listed.map((v) => [v, { name: 'leeway-mcp', version: v, bin: { 'leeway-mcp': 'src/index.js' } }]));
    const latest = listed.includes(cfg.release) ? cfg.release : listed.at(-1);
    return new Response(JSON.stringify({ name: 'leeway-mcp', 'dist-tags': { latest }, versions }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.startsWith('https://registry.npmjs.org/')) { note(`registry-other ${url}`); return new Response('{}', { status: 404 }); }
  if (/^https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/releases\//.test(url) && (init.method ?? 'GET') === 'HEAD') {
    headCalls++;
    const status = headCalls > (cfg.assetPendingFor ?? 0) ? 200 : (cfg.assetStatus ?? 404);
    note(`head ${headCalls} ${status} ${url}`);
    return new Response(null, { status });
  }
  note(`refused ${url}`);
  throw new TypeError(`fake site API: no route for ${url}`);
};
