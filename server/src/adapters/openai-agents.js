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
// Calls are keyed by the SDK's call id; a guard shared by several conversations or tenants should get a `namespace` per
// conversation (the same call id in another namespace is another call). The guard refuses a reused id with other
// arguments in any case.
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt, namespacedKey, isSameCall } from './index.js';

/**
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ agents?: object, namespace?: string }} [o] the `@openai/agents` module (default: imported from your app); a
 *   namespace for the call ids (a conversation or tenant id)
 * @returns {Promise<object[]>} function tools for `new Agent({ tools })`
 */
export async function leewayAgentTools(guard, { agents, namespace } = {}) {
  const m = await frameworkModule(agents, '@openai/agents', 'leewayAgentTools');
  const out = [];
  for (const t of await guard.tools()) {
    out.push(m.tool({
      name: t.name,
      description: t.description,
      parameters: modelSchema(t.inputSchema),
      strict: false,
      needsApproval: t.signing ? leewayNeedsApproval(guard, t.name, { namespace }) : false,
      execute: async (input, _runContext, details) => outcomeForModel(await guard.run(t.name, input ?? {}, { key: namespacedKey(namespace, details?.toolCall?.callId), signal: details?.signal })),
    }));
  }
  return out;
}

/** `needsApproval` for one Leeway signing tool: true only when Leeway parked this call (and from then on for it). */
export function leewayNeedsApproval(guard, name, { namespace } = {}) {
  return async (_runContext, input, callId) => {
    const key = namespacedKey(namespace, callId);
    if (!key) return false; // without a call id the tool asks Leeway itself and reports a parked call to the model
    const rec = guard.recall(key);
    if (rec?.parkedOnce && isSameCall(rec, name, input ?? {})) return true;
    const o = await guard.run(name, input ?? {}, { key });
    return o.status === 'parked';
  };
}

/** What an interruption is about, for the app's approval UI: { approvalId, reason, prompt } or null if Leeway did not park it. */
export function leewayInterruption(guard, item, { namespace } = {}) {
  const rec = guard.recall(namespacedKey(namespace, item?.rawItem?.callId));
  if (!rec?.parkedOnce) return null;
  const o = rec.parked;
  return { tool: rec.name, args: rec.args, approvalId: o.approvalId, reason: o.reason, expiresAt: o.expiresAt ?? null, current: rec.outcome.status, prompt: approvalPrompt(o) };
}
