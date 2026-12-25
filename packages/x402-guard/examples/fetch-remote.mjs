// @x402/fetch paying through a separately running Leeway (remote mode).
//
//   1. Owner: run Leeway on its own (isolated: docs/ISOLATION.md), for example
//        LEEWAY_X402_CLIENT=preview LEEWAY_HTTP_TOKEN=<agent token> LEEWAY_X402_CLIENT_TOKEN=<hook token> \
//        LEEWAY_X402_POST_HOSTS=api.example.com npx leeway-mcp http --port 3333
//      and, in the policy file, an allow rule naming via sdk and api.example.com, or every payment asks the owner
//   2. Here: npm install leeway-x402 @x402/fetch leeway-mcp
//        LEEWAY_X402_CLIENT_TOKEN=<hook token> node fetch-remote.mjs https://api.example.com/paid-endpoint
//
// This process never holds a wallet key: Leeway decides, signs and records on its side.
import * as x402 from '@x402/fetch';
import { withLeeway, LeewayApprovalRequired, LeewayPaymentDenied } from 'leeway-x402';

const url = process.argv[2] ?? 'https://api.example.com/paid-endpoint';
const pay = await withLeeway(fetch, {
  x402,
  url: process.env.LEEWAY_MCP_URL ?? 'http://127.0.0.1:3333/mcp',
  token: process.env.LEEWAY_X402_CLIENT_TOKEN, // the hook token: x402_authorize only, never the agent token
  waitForApprovalMs: 120_000, // wait up to 2 minutes when Leeway asks the owner
  onApprovalRequired: (e) => console.log(`Leeway asked the owner (approval ${e.approvalId}): ${e.reasons.join('; ')}`),
});
console.log(pay.isolation);
try {
  const res = await pay(url);
  console.log(res.status, await res.text());
} catch (e) {
  if (e instanceof LeewayApprovalRequired) console.log(`Still waiting for the owner: repeat with { leeway: { idempotencyKey: '${e.idempotencyKey}', approvalId: '${e.approvalId}' } }`);
  else if (e instanceof LeewayPaymentDenied) console.log(`Leeway refused: ${e.reason}`);
  else throw e;
} finally {
  await pay.close();
}
