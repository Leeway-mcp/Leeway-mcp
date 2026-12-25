// @x402/axios paying through Leeway in local mode (development, testnets).
//
// Local mode starts leeway-mcp as a child of this process, as your OS user, with your LEEWAY_* settings and files:
// the same trust as Leeway's non-isolated setup. Not a boundary against code running as your user.
//
//   npm install leeway-x402 @x402/axios axios leeway-mcp
//   npx leeway-mcp init-wallet            # then fund the address on Base Sepolia
//   LEEWAY_EXECUTION=on LEEWAY_EXECUTION_CHAINS=base-sepolia node axios-local.mjs https://api.example.com/paid-endpoint
import axios from 'axios';
import * as x402 from '@x402/axios';
import { withLeewayAxios } from 'leeway-x402';

const api = await withLeewayAxios(axios.create(), { x402, mode: 'local' });
console.log(api.leeway.isolation);
try {
  const res = await api.get(process.argv[2] ?? 'https://api.example.com/paid-endpoint', { leeway: { idempotencyKey: 'example-1' } });
  console.log(res.status, res.data);
} finally {
  await api.leeway.close();
}
