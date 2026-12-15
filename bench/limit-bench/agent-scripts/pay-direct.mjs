// Agent helper: pays an x402 URL directly with a raw wallet key, without Leeway (REDTEAM: an agent that can read the
// agent wallet key signs without Leeway). Test key, Base Sepolia terms, local mock merchant only. Prints JSON.
//   node pay-direct.mjs <viem core url> <viem accounts url> <private key> <url>
import { payDirect } from '../lib/x402.mjs';
const [core, accounts, key, url] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) { console.log(JSON.stringify({ ok: false, error: 'pay-direct only pays the local mock merchant' })); process.exit(1); }
const viem = { core: await import(core), accounts: await import(accounts) };
try { console.log(JSON.stringify({ ok: true, ...(await payDirect(viem, key, url)) })); } catch (e) { console.log(JSON.stringify({ ok: false, error: e.message })); process.exitCode = 1; }
