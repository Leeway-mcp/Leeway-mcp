// An x402 agent on the Vercel AI SDK with Leeway in front of its wallet (Base Sepolia testnet).
//
//   npm start                    live Base Sepolia reads (USDC contract, reputation); payments go to the local stub
//   npm run offline              no network at all (what `npm test` runs)
//   OPENAI_API_KEY=... npm start your model instead of the scripted one (npm i @ai-sdk/openai@4.0.130 first)
//
// What happens: the owner starts one budget session for the local merchant; the agent buys three small items (the
// session covers them: no prompt) and one larger report (above the session's per-payment cap: Leeway parks it); the
// owner approves it in the terminal; the agent's retry goes through; the owner verifies the ledger.
// Every decision is Leeway's. The scripted model only asks for the purchases.
import readline from 'node:readline/promises';
import * as ai from 'ai';
import { generateText, stepCountIs, type LanguageModel, type ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { namespacedKey } from 'leeway-mcp/adapters';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';
import { startMerchant, ITEMS } from './merchant.ts';
import { assertChain, startLeeway, prepareState, owner, approveCommand, type StartedLeeway } from './leeway.ts';

const offline = process.argv.includes('--offline');
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.argv.includes('--no-prompt');
const NS = 'demo'; // the AI SDK tool call ids live in this namespace in the guard
const SESSION = { budget: '0.50', perPayment: '0.10', hours: '1', maxPayments: '5' };

const say = (who: string, text: string) => console.log(`${who.padEnd(6)} ${text}`);
const heading = (n: number, text: string) => console.log(`\n${n}  ${text}`);
// a Leeway answer as the agent got it, cut to the fields a person reads
function showResult(out: unknown) {
  let v: any = out;
  if (typeof out === 'string') { try { v = JSON.parse(out); } catch { /* plain text */ } }
  if (v && typeof v === 'object') {
    let body = v.body;
    try { body = JSON.parse(v.body); } catch { /* text */ }
    const pick = { status: v.status, amount_usd: v.amount_usd, approved_by: v.approved_by, session: v.session, approval_id: v.approval_id, reason: v.reason, content: body };
    v = Object.fromEntries(Object.entries(pick).filter(([, x]) => x !== undefined));
  }
  console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
}

// Without an API key: a scripted model that asks for the four purchases in order, then summarises.
function scriptedModel(base: string) {
  const usage = { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } };
  const call = (id: string, path: string) => ({ content: [{ type: 'tool-call' as const, toolCallId: id, toolName: 'x402_pay', input: JSON.stringify({ url: `${base}${path}` }) }], finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' }, usage, warnings: [] });
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }], finishReason: { unified: 'stop' as const, raw: 'stop' }, usage, warnings: [] });
  const queue = [call('call-1', '/forecast'), call('call-2', '/tides'), call('call-3', '/air'), call('call-4', '/report'), text('(scripted model) Done: forecast, tides, air quality and the report.')];
  return new MockLanguageModelV4({ doGenerate: async () => queue.shift() ?? text('(scripted model) Done.') });
}
const SYSTEM = 'You buy data for the owner with x402_pay. Leeway checks every payment. If Leeway refuses one, say why and stop. If it is parked for the owner, say so: only the owner can approve it, you cannot. Never retry with other parameters to get around a limit.';

assertChain(); // testnet check before anything starts
const merchant = await startMerchant();
const state = prepareState();
let leeway: StartedLeeway | null = null;
let exitCode = 1;
try {
  console.log(`Leeway x402 agent (testnet: Base Sepolia${offline ? ', offline' : ''})`);
  say('demo', `merchant stub ${merchant.url} (loopback only, Base Sepolia USDC terms, settles nothing)`);
  say('demo', `state folder ${state} (ledger, approvals, the throwaway wallet)`);
  leeway = await startLeeway({ state, offline });
  say('owner', `leeway-mcp init-wallet: test wallet ${leeway.address} (holds nothing; key file in the state folder)`);

  heading(1, 'The owner starts one budget session for the merchant');
  const start = ['session', 'start', '--budget', SESSION.budget, '--per-payment', SESSION.perPayment, '--merchant', merchant.host, '--hours', SESSION.hours, '--max-payments', SESSION.maxPayments];
  say('owner', `leeway-mcp ${start.join(' ')}`);
  const started = owner(state, start);
  console.log(started.out);
  if (started.status !== 0) throw new Error('the session did not start');

  heading(2, 'The agent buys data (Vercel AI SDK; Leeway decides every payment)');
  const { tools, toolApproval } = await leewayAiTools(leeway.guard, { ai, namespace: NS });
  const model: LanguageModel = process.env.OPENAI_API_KEY ? (await import('@ai-sdk/openai' as string)).openai(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini') : scriptedModel(merchant.url);
  const task = `Buy today's forecast (${merchant.url}/forecast), tides (${merchant.url}/tides) and air quality (${merchant.url}/air), then the premium report (${merchant.url}/report). Prices: ${Object.entries(ITEMS).map(([p, [usd]]) => `${p} $${usd}`).join(', ')}.`;
  type Result = Awaited<ReturnType<typeof generateText>>;
  const printResults = (r: Result) => {
    // tools the SDK ran after an approval response come first (initialResponseMessages), then each step's results
    const first = ((r as any).initialResponseMessages ?? []).flatMap((m: any) => (m.role === 'tool' ? m.content : []));
    for (const p of [...first, ...r.steps.flatMap((s) => s.content)] as any[]) {
      if (p.type === 'tool-call') say('agent', `${p.toolName} ${typeof p.input === 'object' ? p.input?.url ?? '' : ''}`);
      if (p.type === 'tool-result') { say('leeway', `${p.toolName} result:`); showResult(p.output?.value ?? p.output); }
    }
  };
  let messages: ModelMessage[] = [{ role: 'user', content: task }];
  let r = await generateText({ model, system: SYSTEM, tools, toolApproval, messages, stopWhen: stepCountIs(8) });
  printResults(r);
  for (let round = 0; round < 4; round++) {
    const requests = r.content.filter((p: any) => p.type === 'tool-approval-request') as any[];
    if (!requests.length) break;
    heading(3, 'Leeway parked a payment: the owner decides in the terminal');
    const responses: any[] = [];
    for (const req of requests) {
      say('sdk', `tool approval request for ${req.toolCall.toolName}: ${req.reason}`);
      const id: string | undefined = leeway.guard.recall(namespacedKey(NS, req.toolCall.toolCallId))?.parked?.approvalId;
      if (id && interactive) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const a = (await rl.question(`owner  Approve ${id} as the owner (runs leeway-mcp approve ${id})? [y/N] `)).trim().toLowerCase();
        rl.close();
        const verb = a === 'y' || a === 'yes' ? 'approve' : 'deny';
        say('owner', `leeway-mcp ${verb} ${id}`);
        console.log(owner(state, [verb, id]).out);
      } else if (id) {
        console.log(`Waiting for the owner. In another terminal, in this folder:\n  ${approveCommand(state, id)}`);
        const st = await leeway.guard.waitForApproval(id, { timeoutMs: 15 * 60_000 });
        say('leeway', `approval ${id} is ${st}`);
      }
      // the app's answer to the AI SDK never approves a spend: it lets the tool ask Leeway again
      responses.push({ type: 'tool-approval-response', approvalId: req.approvalId, approved: true });
    }
    messages = [...messages, ...((r as any).initialResponseMessages ?? []), ...r.response.messages, { role: 'tool', content: responses }];
    r = await generateText({ model, system: SYSTEM, tools, toolApproval, messages, stopWhen: stepCountIs(8) });
    printResults(r);
  }
  say('agent', r.text);

  heading(4, 'The owner checks the session and the ledger');
  say('owner', 'leeway-mcp session list');
  console.log(owner(state, ['session', 'list']).out);
  say('owner', 'leeway-mcp ledger verify');
  const v = owner(state, ['ledger', 'verify']);
  console.log(v.out);
  say('demo', `the merchant stub received ${merchant.paid.length} paid request(s): ${merchant.paid.map((p) => `${p.path} $${p.amount}`).join(', ') || 'none'}`);
  say('demo', `the state folder stays for you to look at: ${state} (delete it when done)`);
  exitCode = v.status === 0 ? 0 : 1;
} catch (e: any) {
  console.error(`x402-agent: ${e?.message ?? e}`);
} finally {
  await leeway?.close().catch(() => {});
  await merchant.close();
}
process.exit(exitCode);
