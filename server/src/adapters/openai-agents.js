// Leeway adapter for the OpenAI Agents SDK for JS (`leeway-mcp/adapters/openai-agents`), tested with @openai/agents 0.23.
//
//   const guard = createLeewayGuard({ client: await connectLeeway() });
//   const agent = new Agent({ name, instructions, tools: await leewayAgentTools(guard) });
//   let result = await run(agent, input);
//   for (const item of result.interruptions) console.log(leewayInterruption(guard, item)); // parked by Leeway
//
// Every tool call runs through Leeway. A signing tool's `needsApproval` sends the call to Leeway (the same call the
// tool makes, remembered by call id): allowed or refused, no interruption and the tool returns that outcome; parked,
// the run stops with the SDK's own interruption. `state.approve(item)` never approves the spend: it lets the tool look
// again, and the guard retries the same call with the approval id only once the owner approved it in Leeway (else the
// model is told it is still waiting). `state.reject(item)` drops the call. `alwaysApprove` cannot get past Leeway.
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt } from './index.js';

/**
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ agents?: object }} [o] the `@openai/agents` module (default: imported from your app)
 * @returns {Promise<object[]>} function tools for `new Agent({ tools })`
 */
export async function leewayAgentTools(guard, { agents } = {}) {
  const m = await frameworkModule(agents, '@openai/agents', 'leewayAgentTools');
  const out = [];
  for (const t of await guard.tools()) {
    out.push(m.tool({
      name: t.name,
      description: t.description,
      parameters: modelSchema(t.inputSchema),
      strict: false,
      needsApproval: t.signing ? leewayNeedsApproval(guard, t.name) : false,
      execute: async (input, _runContext, details) => outcomeForModel(await guard.run(t.name, input ?? {}, { key: details?.toolCall?.callId ?? null, signal: details?.signal })),
    }));
  }
  return out;
}

/** `needsApproval` for one Leeway signing tool: true only when Leeway parked this call (and from then on for it). */
export function leewayNeedsApproval(guard, name) {
  return async (_runContext, input, callId) => {
    if (!callId) return false; // without a call id the tool asks Leeway itself and reports a parked call to the model
    if (guard.recall(callId)?.parkedOnce) return true;
    const o = await guard.run(name, input ?? {}, { key: callId });
    return o.status === 'parked';
  };
}

/** What an interruption is about, for the app's approval UI: { approvalId, reason, prompt } or null if Leeway did not park it. */
export function leewayInterruption(guard, item) {
  const rec = guard.recall(item?.rawItem?.callId);
  if (!rec?.parkedOnce) return null;
  const o = rec.parked;
  return { tool: rec.name, args: rec.args, approvalId: o.approvalId, reason: o.reason, expiresAt: o.expiresAt ?? null, current: rec.outcome.status, prompt: approvalPrompt(o) };
}
