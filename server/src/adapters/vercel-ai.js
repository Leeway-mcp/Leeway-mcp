// Leeway adapter for the Vercel AI SDK (`leeway-mcp/adapters/vercel-ai`), tested with ai 7.1.
//
//   const guard = createLeewayGuard({ client: await connectLeeway() });
//   const { tools, toolApproval } = await leewayAiTools(guard);
//   const result = await generateText({ model, tools, toolApproval, prompt });
//
// Every tool call runs through Leeway. When Leeway parks a spend for the owner, `toolApproval` turns it into the AI
// SDK's own approval request (a `tool-approval-request` part, reason = Leeway's reason and approval id). The app's
// answer (a `tool-approval-response`) never approves the spend: "approved" lets the tool look again, and the guard
// retries the same call with the approval id only once the owner approved it in Leeway; otherwise the model is told
// it is still waiting. "denied" means the call is dropped. An automatic 'approved' status set elsewhere cannot get
// past Leeway either: the tool still asks Leeway.
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt } from './index.js';

/**
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ ai?: object }} [o] the `ai` module (default: imported from your app)
 * @returns {Promise<{ tools: Record<string, object>, toolApproval: Function }>}
 */
export async function leewayAiTools(guard, { ai } = {}) {
  const m = await frameworkModule(ai, 'ai', 'leewayAiTools');
  const tools = {};
  for (const t of await guard.tools()) {
    tools[t.name] = m.tool({
      description: t.description,
      inputSchema: m.jsonSchema(modelSchema(t.inputSchema)),
      execute: async (input, opts) => outcomeForModel(await guard.run(t.name, input, { key: opts?.toolCallId ?? null, signal: opts?.abortSignal })),
    });
  }
  return { tools, toolApproval: leewayToolApproval(guard) };
}

/**
 * The AI SDK `toolApproval` function (generic form) for Leeway's signing tools. For any other tool it returns
 * undefined ('not-applicable'), so you can chain your own rules: `toolApproval: (o) => leeway(o) ?? mine(o)`.
 * The call goes to Leeway here (the same call the tool would make, remembered by tool call id): allowed or refused,
 * the tool returns that outcome without a second call; parked, the AI SDK asks for approval.
 */
export function leewayToolApproval(guard) {
  return async ({ toolCall }) => {
    const name = toolCall?.toolName;
    const key = toolCall?.toolCallId;
    if (!name || !key || !guard.isSigning(name)) return undefined;
    const before = guard.recall(key);
    // the same answer for the same call: once parked, it stays an approval request
    if (before?.parkedOnce) return { type: 'user-approval', reason: approvalPrompt(before.parked) };
    const o = await guard.run(name, toolCall.input ?? {}, { key });
    return o.status === 'parked' ? { type: 'user-approval', reason: approvalPrompt(o) } : undefined;
  };
}
