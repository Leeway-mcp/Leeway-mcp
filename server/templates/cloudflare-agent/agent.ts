// Cloudflare Agents' withX402Client with Leeway deciding every payment (Base Sepolia testnet). Paid MCP tools are a
// preview in Leeway (LEEWAY_PAID_MCP=preview).
//
//   npm start             live Base Sepolia reads (USDC contract, reputation); payments go to the local paid server
//   npm run offline       no network at all (what `npm test` runs)
//   npm start -- --approve   approve the parked payment as the owner right away (no prompt)
//
// What happens: the agent's MCP client calls two paid tools of a local MCP server built with Cloudflare's withX402.
// get_weather ($0.01) is inside Leeway's micro-allowance: Leeway pays it. deep_report ($0.40) is above it: Leeway parks
// it for the owner and nothing is signed. The owner approves in Leeway; the same call (the same idempotency key, with
// the approval) is paid once. The owner then verifies the ledger. Every decision is Leeway's.
import readline from 'node:readline/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LeewayPaymentError } from 'leeway-mcp/adapters/x402-mcp';
import { startPaidServer } from './paid-server.ts';
import { withLeeway, type PaidResult } from './leeway-x402.ts';
import { assertChain, startLeeway, prepareState, owner, approveCommand, type StartedLeeway } from './leeway.ts';

const offline = process.argv.includes('--offline');
const approveNow = process.argv.includes('--approve');
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.argv.includes('--no-prompt');
const say = (who: string, text: string) => console.log(`${who.padEnd(6)} ${text}`);
const heading = (n: number, text: string) => console.log(`\n${n}  ${text}`);
const shown = (r: PaidResult) => JSON.stringify({ paid: r.paid, content: r.result?.content?.[0]?.text, settlement: (r.paymentResponse as any)?.transaction ?? null });
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** The owner's decision, read from Leeway (approval_status, read-only), until decided or `ms` passed. */
async function waitForOwner(leeway: StartedLeeway['leeway'], id: string, ms = 15 * 60_000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    let st = 'unknown';
    try { st = JSON.parse((await leeway.callTool('approval_status', { approval_id: id })).content[0].text).status ?? 'unknown'; } catch { /* unknown */ }
    if ((st !== 'pending' && st !== 'unknown') || Date.now() > end) return st;
    await sleep(1000);
  }
}

const chain = assertChain(); // testnet check before anything starts
const server = await startPaidServer();
const state = prepareState();
let started: StartedLeeway | null = null;
let mcp: Client | null = null;
let exitCode = 1;
try {
  console.log(`Leeway + Cloudflare Agents withX402Client (testnet: ${chain}${offline ? ', offline' : ''}; paid MCP tools: preview)`);
  say('demo', `paid MCP server ${server.url} (Cloudflare withX402, stub facilitator: settles nothing)`);
  say('demo', `state folder ${state} (ledger, approvals, the throwaway wallet)`);
  started = await startLeeway({ state, offline });
  say('owner', `leeway-mcp init-wallet: test wallet ${started.address} (holds nothing; key file in the state folder)`);

  mcp = new Client({ name: 'cloudflare-agent-template', version: '1.0.0' });
  const paid = withLeeway(mcp, { leeway: started.leeway, serverUrl: server.url, network: chain, maxUsd: 1 });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));

  heading(1, 'get_weather ($0.01, inside the micro-allowance): Leeway pays');
  say('agent', `get_weather ${shown(await paid.callTool({ name: 'get_weather', arguments: { city: 'Lisbon' } }))}`);

  heading(2, 'deep_report ($0.40, above the micro-allowance): Leeway parks it');
  const call = { name: 'deep_report', arguments: { topic: 'x402' } };
  const key = `deep-report-${Date.now()}`;
  let id: string | null = null;
  try { await paid.callTool(call, { idempotencyKey: key }); } catch (e) {
    if (!(e instanceof LeewayPaymentError) || e.status !== 'pending_approval' || !e.approvalId) throw e;
    id = e.approvalId;
    say('leeway', `parked for the owner (approval ${id}): ${e.message}`);
  }
  if (!id) throw new Error('deep_report was not parked');

  heading(3, 'The owner decides in Leeway');
  if (approveNow || interactive) {
    let verb = 'approve';
    if (!approveNow) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      verb = /^y(es)?$/i.test((await rl.question(`owner  Approve ${id} as the owner (runs leeway-mcp approve ${id})? [y/N] `)).trim()) ? 'approve' : 'deny';
      rl.close();
    }
    say('owner', `leeway-mcp ${verb} ${id}`);
    console.log(owner(state, [verb, id]).out);
  } else {
    console.log(`Waiting for the owner. In another terminal, in this folder:\n  ${approveCommand(state, id)}`);
    say('leeway', `approval ${id} is ${await waitForOwner(started.leeway, id)}`);
  }

  heading(4, 'deep_report again: the same idempotency key, with the approval');
  try { say('agent', `deep_report ${shown(await paid.callTool(call, { idempotencyKey: key, approvalId: id }))}`); } catch (e) {
    if (!(e instanceof LeewayPaymentError)) throw e;
    say('leeway', `not paid (${e.status}): ${e.message}`);
  }

  heading(5, 'The owner checks the ledger');
  say('owner', 'leeway-mcp ledger verify');
  const v = owner(state, ['ledger', 'verify']);
  console.log(v.out);
  say('demo', `the paid server settled ${server.settlements.length} payment(s) on paper: ${server.settlements.map((s) => `${Number(s.value) / 1e6} USDC`).join(', ') || 'none'}`);
  say('demo', `the state folder stays for you to look at: ${state} (delete it when done)`);
  exitCode = v.status === 0 ? 0 : 1;
} catch (e: any) {
  console.error(`cloudflare-agent: ${e?.message ?? e}`);
} finally {
  await mcp?.close().catch(() => {});
  await started?.close().catch(() => {});
  await server.close();
}
process.exit(exitCode);
