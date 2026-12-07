// Leeway adapter for the Vercel AI SDK (`leeway-mcp/adapters/vercel-ai`), tested with ai 7.1.
//
//   const guard = createLeewayGuard({ client: await connectLeeway() });
//   const { tools, toolApproval } = await leewayAiTools(guard, { namespace: conversationId });
//   const result = await generateText({ model, tools, toolApproval, prompt });
//
// Every tool call runs through Leeway. When Leeway parks a spend for the owner, `toolApproval` turns it into the AI
// SDK's own approval request (a `tool-approval-request` part, reason = Leeway's reason and approval id). The app's
// answer (a `tool-approval-response`) never approves the spend: "approved" lets the tool look again, and the guard
// retries the same call with the approval id only once the owner approved it in Leeway; otherwise the model is told
// it is still waiting. "denied" means the call is dropped. An automatic 'approved' status set elsewhere cannot get
// past Leeway either: the tool still asks Leeway.
//
// Calls are keyed by the AI SDK's tool call id. The SDK has no run id that lasts across an approval round trip, so a
// guard shared by several conversations or tenants should get a `namespace` per conversation (the same tool call id
// in another namespace is another call); the guard refuses a reused id with other arguments in any case.
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt, namespacedKey, isSameCall } from './index.js';

/**
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ ai?: object, namespace?: string }} [o] the `ai` module (default: imported from your app); a namespace
 *   for the tool call ids (a conversation or tenant id)
 * @returns {Promise<{ tools: Record<string, object>, toolApproval: Function }>}
 */
export async function leewayAiTools(guard, { ai, namespace } = {}) {
  const m = await frameworkModule(ai, 'ai', 'leewayAiTools');
  const tools = {};
  for (const t of await guard.tools()) {
    tools[t.name] = m.tool({
      description: t.description,
      inputSchema: m.jsonSchema(modelSchema(t.inputSchema)),
      execute: async (input, opts) => outcomeForModel(await guard.run(t.name, input, { key: namespacedKey(namespace, opts?.toolCallId), signal: opts?.abortSignal })),
    });
  }
  return { tools, toolApproval: leewayToolApproval(guard, { namespace }) };
}

/**
 * The AI SDK `toolApproval` function (generic form) for Leeway's signing tools. For any other tool it returns
 * undefined ('not-applicable'), so you can chain your own rules: `toolApproval: (o) => leeway(o) ?? mine(o)`.
 * The call goes to Leeway here (the same call the tool would make, remembered by tool call id): allowed or refused,
 * the tool returns that outcome without a second call; parked, the AI SDK asks for approval. Use the same
 * `namespace` as the tools.
 */
export function leewayToolApproval(guard, { namespace } = {}) {
  return async ({ toolCall }) => {
    const name = toolCall?.toolName;
    const key = namespacedKey(namespace, toolCall?.toolCallId);
    if (!name || !key || !guard.isSigning(name)) return undefined;
    const before = guard.recall(key);
    // the same answer for the same call: once parked, it stays an approval request
    if (before?.parkedOnce && isSameCall(before, name, toolCall.input ?? {})) return { type: 'user-approval', reason: approvalPrompt(before.parked) };
    const o = await guard.run(name, toolCall.input ?? {}, { key });
    return o.status === 'parked' ? { type: 'user-approval', reason: approvalPrompt(o) } : undefined;
  };
}
