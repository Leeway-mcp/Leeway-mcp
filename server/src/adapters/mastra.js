// Leeway adapter for Mastra (`leeway-mcp/adapters/mastra`), written against @mastra/core 1.87 (its createTool and
// suspend/resume interfaces).
//
//   const guard = createLeewayGuard({ client: await connectLeeway() });
//   const agent = new Agent({ id, name, instructions, model, tools: await leewayMastraTools(guard) });
//   const out = await agent.generate(prompt);                 // a Mastra instance with storage: suspension uses snapshots
//   if (out.finishReason === 'suspended') console.log(leewaySuspension(guard, out));      // parked by Leeway
//   await agent.resumeGenerate({ approved: true }, { runId: out.runId, toolCallId: out.suspendPayload.toolCallId });
//
// Every tool call runs through Leeway, keyed by Mastra's run id and tool call id (`context.runId`,
// `context.agent.toolCallId`). Leeway decides inside the tool's `execute`, so a parked spend uses Mastra's runtime
// suspension: the tool calls `suspend()` with Leeway's approval id and reason (a `tool-call-suspended` chunk, or
// `finishReason: 'suspended'` from generate()). Resuming with `{ approved: true }` never approves the spend: Mastra
// runs the tool again under the same run and tool call id, and the guard retries the same call with the approval id
// only once the owner approved it in Leeway; while the owner has not decided, the tool suspends again
// (`still_pending: true`). `{ approved: false }` drops the call. The same tool used as a workflow step suspends the
// workflow run the same way (`run.resume({ step, resumeData })`).
//
// Mastra's pre-execution approval (`requireApproval`) is not used: Leeway, not the tool definition, decides whether a
// call needs the owner. An app that also sets `requireToolApproval` gets its own approval first; Leeway still decides.
import { randomUUID } from 'node:crypto';
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt, refused } from './index.js';

/** What a Leeway tool passes to Mastra's `suspend()` (its `suspendSchema`). */
export const MASTRA_SUSPEND_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    leeway: { type: 'string', description: 'always "pending_owner_approval"' },
    tool: { type: 'string' },
    approval_id: { type: 'string', description: 'Leeway approval id: the owner approves it in Leeway (Telegram, decision link or the CLI)' },
    reason: { type: 'string' },
    expires_at: { type: 'string' },
    still_pending: { type: 'boolean', description: 'true when the app resumed before the owner decided' },
    prompt: { type: 'string', description: 'one line for the approval UI' },
    call_key: { type: 'string', description: 'the adapter\'s key of this call: a resumed workflow step continues the same call with it' },
  },
  required: ['leeway', 'tool', 'approval_id', 'reason', 'prompt'],
});

/** What the app resumes a Leeway tool with (its `resumeSchema`): `approved: true` looks again, `false` drops the call. */
export const MASTRA_RESUME_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    approved: { type: 'boolean', description: 'true: ask Leeway again (only the owner\'s approval in Leeway lets the spend out); false: drop this call' },
  },
  required: ['approved'],
});

/**
 * Leeway's tools as Mastra tools, keyed by name (`new Agent({ tools })`, or `createStep(tool)` in a workflow).
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ tools?: object }} [o] the `@mastra/core/tools` module (default: imported from your app)
 * @returns {Promise<Record<string, object>>}
 */
export async function leewayMastraTools(guard, { tools: mt } = {}) {
  const m = await frameworkModule(mt, '@mastra/core/tools', 'leewayMastraTools');
  const out = {};
  for (const t of await guard.tools()) {
    out[t.name] = m.createTool({
      id: t.name,
      description: t.description,
      inputSchema: modelSchema(t.inputSchema),
      ...(t.signing && { suspendSchema: structuredClone(MASTRA_SUSPEND_SCHEMA), resumeSchema: structuredClone(MASTRA_RESUME_SCHEMA) }),
      execute: leewayMastraExecute(guard, t.name),
    });
  }
  return out;
}

const suspendOf = (c) => [c?.agent?.suspend, c?.workflow?.suspend, c?.suspend].find((f) => typeof f === 'function') ?? null;
const resumeOf = (c) => c?.agent?.resumeData ?? c?.workflow?.resumeData ?? c?.resumeData;
// keys hold no newline: the guard's store keeps "outcome unknown" records under UNKNOWN_PREFIX ("unknown\n")
const agentKey = (runId, toolCallId) => `mastra:${JSON.stringify([String(runId), String(toolCallId)])}`;
const workflowPrefix = (w) => `mastra-wf:${JSON.stringify([String(w.workflowId ?? ''), String(w.runId)])}:`;

/**
 * The key of one Mastra tool call.
 * - An agent's tool call: the run id with the tool call id (`context.runId` stays the same across suspend and
 *   resume; a provider that numbers its tool calls per response, "call_0", repeats ids across runs). Without a run
 *   id, the tool call id alone.
 * - A workflow step: Mastra passes no step id or iteration to the tool, so every execution gets a new key of its own
 *   (two steps or two iterations with the same arguments are two calls). The key goes into the suspend payload
 *   (`call_key`) and the resumed step continues that same call. A step Mastra executes again WITHOUT resume data (a
 *   run restarted or recovered after the process stopped before the step's result was saved) gets a new key and is a
 *   new call (@mastra/core 1.87.0 runToolEntry passes runId and workflowId only: there is no step identity to key on).
 * - Neither: null (every run is a new call).
 */
export function mastraCallKey(name, input, context) {
  const a = context?.agent;
  if (a?.toolCallId) return context?.runId ? agentKey(context.runId, a.toolCallId) : String(a.toolCallId);
  const w = context?.workflow;
  if (w?.runId) {
    const prefix = workflowPrefix(w);
    const carried = (w.suspendPayload ?? context?.suspendPayload)?.call_key;
    if (resumeOf(context) != null && typeof carried === 'string' && carried.startsWith(prefix) && !carried.includes('\n')) return carried;
    return prefix + randomUUID();
  }
  return null;
}

function suspendPayload(o, first, key) {
  const p = first ?? o;
  return {
    leeway: 'pending_owner_approval', tool: o.tool, approval_id: o.approvalId, reason: p.reason ?? o.reason,
    ...(p.expiresAt && { expires_at: String(p.expiresAt) }), still_pending: Boolean(o.stillPending), prompt: approvalPrompt(p), call_key: key,
  };
}

/** The `execute(inputData, context)` of one Leeway tool. */
export function leewayMastraExecute(guard, name) {
  return async (input, context) => {
    const key = mastraCallKey(name, input, context);
    const resumeData = resumeOf(context);
    const rec = key ? guard.recall(key) : null;
    // the app declined a parked call: nothing was signed; the request stays open in Leeway until it expires
    if (resumeData?.approved === false && rec?.parkedOnce && rec.outcome?.status === 'parked') {
      return outcomeForModel(refused(name, `the app declined this call; Leeway approval ${rec.outcome.approvalId} stays open in Leeway until it expires and nothing was signed`));
    }
    const o = await guard.run(name, input ?? {}, { key, signal: context?.abortSignal });
    const suspend = suspendOf(context);
    if (o.status === 'parked' && key && suspend && guard.isSigning(name)) {
      // Mastra's runtime suspension: return right after suspend() (it does not throw)
      return await suspend(suspendPayload(o, guard.recall(key)?.parked, key));
    }
    return outcomeForModel(o);
  };
}

/**
 * What a suspension is about, for the app's approval UI: { toolCallId, tool, approvalId, reason, prompt, stillPending }
 * or null when Leeway did not park it. Takes a `tool-call-suspended` stream chunk, the result of generate()
 * (`finishReason: 'suspended'`), or `{ runId, toolCallId }`.
 */
export function leewaySuspension(guard, x) {
  const obj = x && typeof x === 'object' ? x : {};
  const id = typeof x === 'string' ? x : obj.payload?.toolCallId ?? obj.suspendPayload?.toolCallId ?? obj.toolCallId ?? null;
  const runId = obj.runId ?? obj.payload?.runId ?? null;
  const carried = (obj.payload?.suspendPayload ?? obj.suspendPayload?.suspendPayload)?.call_key;
  const key = typeof carried === 'string' ? carried : id && runId ? agentKey(runId, id) : id;
  const rec = guard.recall(key);
  if (!rec?.parkedOnce) return null;
  const o = rec.parked;
  return { toolCallId: id, tool: rec.name, args: rec.args, approvalId: o.approvalId, reason: o.reason, expiresAt: o.expiresAt ?? null, current: rec.outcome.status, stillPending: Boolean(rec.outcome.stillPending), prompt: approvalPrompt(o) };
}
