// Leeway adapter for LangChain.js (`leeway-mcp/adapters/langchain`), tested with langchain 1.6 / @langchain/core 1.5.
//
//   const guard = createLeewayGuard({ client: await connectLeeway() });
//   const tools = await leewayLangChainTools(guard);
//   const agent = createAgent({ model, tools, checkpointer,
//     middleware: [humanInTheLoopMiddleware({ interruptOn: leewayInterruptOn(guard) })] });
//
// Every tool call runs through Leeway. With the human-in-the-loop middleware, a signing tool's `when` predicate sends
// the call to Leeway (the same call the tool makes, remembered by tool call id): allowed or refused, no interrupt and
// the tool returns that outcome; parked, the graph stops with LangChain's own approval interrupt (description =
// Leeway's reason and approval id). Resuming with `{ type: "approve" }` never approves the spend: the tool looks
// again and the guard retries the same call with the approval id only once the owner approved it in Leeway (else the
// model is told it is still waiting). `reject` drops the call. Only approve and reject are offered: an edited call
// would be a new call, which Leeway decides afresh anyway.
//
// Calls are keyed by the LangGraph thread (`configurable.thread_id`, which the tool and the `when` predicate both see)
// with the tool call id, so the same tool call id in another thread is another call; pass `namespace` to both functions
// to key by something else. The guard refuses a reused id with other arguments in any case.
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt, SIGNING_TOOLS, namespacedKey, isSameCall } from './index.js';

// the namespace of a call: the one the app passed, else the LangGraph thread id
const nsOf = (namespace, configurable) => namespace ?? configurable?.thread_id ?? null;

/**
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ tools?: object, namespace?: string }} [o] the `@langchain/core/tools` module (default: imported from your app);
 *   a namespace for the tool call ids (default: the LangGraph thread id)
 * @returns {Promise<object[]>} LangChain structured tools
 */
export async function leewayLangChainTools(guard, { tools: lc, namespace } = {}) {
  const m = await frameworkModule(lc, '@langchain/core/tools', 'leewayLangChainTools');
  const out = [];
  for (const t of await guard.tools()) {
    out.push(m.tool(
      async (input, config) => outcomeForModel(await guard.run(t.name, input ?? {}, { key: namespacedKey(nsOf(namespace, config?.configurable), config?.toolCall?.id), signal: config?.signal })),
      { name: t.name, description: t.description, schema: modelSchema(t.inputSchema) },
    ));
  }
  return out;
}

/**
 * `interruptOn` for `humanInTheLoopMiddleware`: one entry per Leeway signing tool (and signing guard action). Merge
 * your own entries for other tools: `{ ...leewayInterruptOn(guard), my_tool: true }`. Options: `{ names, namespace }` (the same
 * namespace as the tools; an array as the second argument is `names`).
 */
export function leewayInterruptOn(guard, opts = null) {
  const { names = null, namespace } = Array.isArray(opts) || opts === null ? { names: opts } : opts;
  const list = names ?? [...new Set([...SIGNING_TOOLS, ...Object.keys(guard.actions ?? {}).filter((n) => guard.isSigning(n))])];
  const out = {};
  for (const name of list) {
    out[name] = {
      allowedDecisions: ['approve', 'reject'],
      // runs again when the run resumes: the same answer for the same call (once parked, always an interrupt)
      when: async (request) => {
        const call = request?.toolCall;
        const key = namespacedKey(nsOf(namespace, request?.runtime?.configurable), call?.id);
        if (!key) return false;
        const rec = guard.recall(key);
        if (rec?.parkedOnce && isSameCall(rec, name, call.args ?? {})) return true;
        const o = await guard.run(name, call.args ?? {}, { key });
        return o.status === 'parked';
      },
      description: (toolCall, _state, runtime) => approvalPrompt(guard.recall(namespacedKey(nsOf(namespace, runtime?.configurable), toolCall?.id))?.parked) || `Leeway: ${name} needs the owner's approval`,
    };
  }
  return out;
}
