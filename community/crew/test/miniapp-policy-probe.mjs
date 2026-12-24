// Child process of miniapp-check.test.mjs: imports leeway-mcp's own code (server/src policy.js evaluate and execute.js
// quoteX402) and answers, as one JSON line on stdout, what it says about the test's fixtures. The test starts it with a
// scratch state folder (HOME, USERPROFILE, APPDATA, LOCALAPPDATA and every LEEWAY_* path under a temp directory, no
// LEEWAY_* from the caller, no owner key), so it never reads or writes a real ~/.leeway-mcp. Nothing here touches the
// network: every merchant answer comes from miniapp-x402-fixtures.mjs. Not run on its own.
//   CHECK_PROBE_SRC   the server/src folder to import
//   CHECK_PROBE_GRID  JSON [[valueUsd, flagged, reputationUnavailable, sanctionedPayTo], ...]
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FIXTURES, OTHER, URL_OF, PAY_TO, fixtureFetch } from './miniapp-x402-fixtures.mjs';

const src = process.env.CHECK_PROBE_SRC;
const imp = (f) => import(pathToFileURL(path.join(src, f)).href);
const P = await imp('policy.js');
const E = await imp('execute.js');
const out = { limits: { daily: P.policy.dailyLimitUsd, perTx: P.policy.perTxLimitUsd, hardCap: P.policy.hardCapUsd, micro: P.policy.microAllowanceUsd, microDaily: P.microDailyCapUsd(), maxTxPerHour: P.policy.maxTxPerHour, requireApproval: P.policy.requireApproval, lookalike: [P.policy.lookalikePrefix, P.policy.lookalikeSuffix] } };

// x402_pay's call (execute.js payX402): merchant host, pay-to as a party, reputation flags, x402
const HOST = 'api.example.com';
const OFAC = '0x7f367cc41522ce07553e823bf3be79a889debe1b';
out.grid = JSON.parse(process.env.CHECK_PROBE_GRID || '[]').map(([valueUsd, flagged, reputationUnavailable, sanctioned]) => {
  const r = P.evaluate({ valueUsd, merchant: HOST, flagged, reputationUnavailable, parties: [sanctioned ? OFAC : PAY_TO], recipients: [], x402: true, x402Host: HOST, action: { type: 'x402', chain: 'base', protocol: 'x402' } });
  return { decision: r.decision, reasons: r.reasons };
});

// x402_quote on every fixture (ctx as tools.js builds it, minus the network)
const ctx = { evaluate: P.evaluate };
out.quotes = [];
for (const [name, fx] of [...FIXTURES, ...OTHER]) {
  try {
    const q = await E.quoteX402(ctx, { url: URL_OF, fetchImpl: fixtureFetch(fx) });
    out.quotes.push({ name, q });
  } catch (e) { out.quotes.push({ name, error: String(e?.message ?? e) }); }
}
process.stdout.write(`${JSON.stringify(out)}\n`);
