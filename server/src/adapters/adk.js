// Leeway adapter for Google's Agent Development Kit for TypeScript (`leeway-mcp/adapters/adk`), written against
// @google/adk 2.5 (FunctionTool and the tool confirmation flow, available in ADK TypeScript since 0.2.0).
//
//   const guard = createLeewayGuard({ client: await connectLeeway() });
//   const agent = new LlmAgent({ name, model, instruction, tools: await leewayAdkTools(guard) });
//   for await (const event of runner.runAsync({ userId, sessionId, newMessage })) {
//     for (const c of leewayConfirmations(guard, event)) console.log(c.prompt);          // parked by Leeway
//   }
//   runner.runAsync({ userId, sessionId, newMessage: confirmationMessage(c, true) });   // "look again"
//
// Every tool call runs through Leeway, keyed by ADK's function call id (`toolContext.functionCallId`). Leeway decides
// inside the tool, so a parked spend uses ADK's tool confirmation the way its TypeScript docs describe it: the tool
// calls `toolContext.requestConfirmation({ hint, payload })` (hint = Leeway's reason and approval id) and ADK emits an
// `adk_request_confirmation` function call. The app answers with a FunctionResponse of that name. `confirmed: true`
// never approves the spend: ADK runs the tool again under the same function call id with `toolConfirmation`, and the
// guard retries the same call with the approval id only once the owner approved it in Leeway (else the model is told
// it is still waiting). `confirmed: false` drops the call. ADK's own `requireConfirmation` flag is not used: Leeway,
// not the tool definition, decides whether a call needs the owner.
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt, refused } from './index.js';

/** The name of ADK's confirmation function call (REQUEST_CONFIRMATION_FUNCTION_CALL_NAME in @google/adk). */
export const ADK_REQUEST_CONFIRMATION = 'adk_request_confirmation';

/**
 * Leeway's tools as ADK function tools (`new LlmAgent({ tools })`).
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ adk?: object }} [o] the `@google/adk` module (default: imported from your app)
 * @returns {Promise<object[]>}
 */
export async function leewayAdkTools(guard, { adk } = {}) {
  const m = await frameworkModule(adk, '@google/adk', 'leewayAdkTools');
  const out = [];
  for (const t of await guard.tools()) {
    const schema = modelSchema(t.inputSchema);
    out.push(new m.FunctionTool({
      name: t.name,
      description: t.description,
      // a genai Schema (what ADK sends to the model); ADK does not validate it, Leeway checks the arguments
      parameters: (typeof m.toGeminiSchema === 'function' ? m.toGeminiSchema(schema) : null) ?? geminiSchema(schema),
      execute: leewayAdkExecute(guard, t.name),
    }));
  }
  return out;
}

const GEMINI_TYPES = { string: 'STRING', number: 'NUMBER', integer: 'INTEGER', boolean: 'BOOLEAN', array: 'ARRAY', object: 'OBJECT', null: 'NULL' };
/** A JSON Schema as a genai `Schema` (upper-case types, the keys Gemini reads), when the ADK module has no toGeminiSchema. */
export function geminiSchema(s) {
  if (!s || typeof s !== 'object') return { type: 'OBJECT', properties: {} };
  const out = {};
  const types = (Array.isArray(s.type) ? s.type : [s.type]).filter(Boolean);
  const main = types.find((x) => x !== 'null');
  if (main) out.type = GEMINI_TYPES[main] ?? 'TYPE_UNSPECIFIED';
  if (types.includes('null')) out.nullable = true;
  for (const k of ['description', 'enum', 'format', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'required', 'title', 'default']) if (s[k] !== undefined) out[k] = structuredClone(s[k]);
  if (s.properties && typeof s.properties === 'object') out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, geminiSchema(v)]));
  if (s.items && typeof s.items === 'object' && !Array.isArray(s.items)) out.items = geminiSchema(s.items);
  if (Array.isArray(s.anyOf ?? s.oneOf)) out.anyOf = (s.anyOf ?? s.oneOf).map(geminiSchema);
  if (!out.type && !out.anyOf) out.type = out.properties ? 'OBJECT' : 'TYPE_UNSPECIFIED';
  return out;
}

/** An outcome as an ADK function response (an object: ADK wraps anything else as `{ result }`). */
function responseFor(o) {
  const s = outcomeForModel(o);
  try { const v = JSON.parse(s); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* a read that answered text */ }
  return { result: s };
}

// keys hold no newline: the guard's store keeps "outcome unknown" records under UNKNOWN_PREFIX ("unknown\n")
const callKey = (invocationId, functionCallId) => `adk:${JSON.stringify([String(invocationId), String(functionCallId)])}`;

/**
 * The key of one ADK tool call: the invocation the model made the call in, with its function call id. A model may
 * supply its own ids ("call_0"), which repeat across sessions and agents; invocation ids do not. The invocation is
 * read from the session's event that holds the original function call, so the call re-invoked after the app's
 * confirmation (which ADK runs in a new invocation) keeps its key; else the current invocation; else the id alone.
 */
export function adkCallKey(toolContext) {
  const id = toolContext?.functionCallId;
  if (!id) return null;
  let inv = null;
  let events = null;
  try { events = toolContext.invocationContext?.session?.events; } catch { events = null; }
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0 && !inv; i--) {
      const e = events[i];
      if ((e?.content?.parts ?? []).some((p) => p?.functionCall?.id === id && p.functionCall.name !== ADK_REQUEST_CONFIRMATION) && e.invocationId) inv = e.invocationId;
    }
  }
  if (!inv) { try { inv = toolContext.invocationId ?? null; } catch { inv = null; } }
  return inv ? callKey(inv, id) : String(id);
}

/** The `execute(input, toolContext)` of one Leeway tool. */
export function leewayAdkExecute(guard, name) {
  return async (input, toolContext) => {
    const key = adkCallKey(toolContext);
    const confirmation = toolContext?.toolConfirmation ?? null;
    const rec = key ? guard.recall(key) : null;
    // the app answered confirmed: false for a parked call: nothing was signed; the request stays open in Leeway
    if (confirmation && confirmation.confirmed !== true && rec?.parkedOnce && rec.outcome?.status === 'parked') {
      return responseFor(refused(name, `the app declined this call; Leeway approval ${rec.outcome.approvalId} stays open in Leeway until it expires and nothing was signed`));
    }
    const o = await guard.run(name, input ?? {}, { key, signal: toolContext?.abortSignal });
    if (o.status === 'parked' && key && !confirmation && guard.isSigning(name) && typeof toolContext?.requestConfirmation === 'function') {
      const first = guard.recall(key)?.parked ?? o;
      toolContext.requestConfirmation({
        hint: approvalPrompt(first),
        payload: { leeway: 'pending_owner_approval', tool: name, approval_id: o.approvalId, reason: first.reason, ...(first.expiresAt && { expires_at: String(first.expiresAt) }), call_key: key },
      });
      // as ADK's own confirmation gate does: no model turn until the app answered
      try { if (toolContext.actions) toolContext.actions.skipSummarization = true; } catch { /* read-only actions */ }
    }
    return responseFor(o);
  };
}

/**
 * The Leeway confirmations an ADK event asks for, for the app's approval UI: one entry per `adk_request_confirmation`
 * call whose original call Leeway parked: { requestId, functionCallId, tool, args, approvalId, reason, prompt }.
 */
export function leewayConfirmations(guard, event) {
  const parts = event?.content?.parts ?? [];
  const out = [];
  for (const p of parts) {
    const fc = p?.functionCall;
    if (fc?.name !== ADK_REQUEST_CONFIRMATION) continue;
    const callId = fc.args?.originalFunctionCall?.id;
    const carried = fc.args?.toolConfirmation?.payload?.call_key;
    const rec = guard.recall(typeof carried === 'string' ? carried : callId && event?.invocationId ? callKey(event.invocationId, callId) : callId);
    if (!rec?.parkedOnce || (fc.args?.originalFunctionCall?.name && rec.name !== fc.args.originalFunctionCall.name)) continue;
    const o = rec.parked;
    out.push({ requestId: fc.id, functionCallId: callId, tool: rec.name, args: rec.args, approvalId: o.approvalId, reason: o.reason, expiresAt: o.expiresAt ?? null, current: rec.outcome.status, prompt: approvalPrompt(o) });
  }
  return out;
}

/**
 * The user message that answers one confirmation request (`runner.runAsync({ newMessage })`). `confirmed: true` only
 * lets the tool look again; only the owner's approval in Leeway lets the spend out.
 */
export function confirmationMessage(request, confirmed) {
  const id = typeof request === 'string' ? request : request?.requestId;
  if (!id) throw new Error('confirmationMessage needs the adk_request_confirmation call id (requestId from leewayConfirmations)');
  return { role: 'user', parts: [{ functionResponse: { id, name: ADK_REQUEST_CONFIRMATION, response: { confirmed: Boolean(confirmed) } } }] };
}
