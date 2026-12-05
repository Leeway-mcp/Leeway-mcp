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
import { frameworkModule, modelSchema, outcomeForModel, approvalPrompt, SIGNING_TOOLS } from './index.js';

/**
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {{ tools?: object }} [o] the `@langchain/core/tools` module (default: imported from your app)
 * @returns {Promise<object[]>} LangChain structured tools
 */
export async function leewayLangChainTools(guard, { tools: lc } = {}) {
  const m = await frameworkModule(lc, '@langchain/core/tools', 'leewayLangChainTools');
  const out = [];
  for (const t of await guard.tools()) {
    out.push(m.tool(
      async (input, config) => outcomeForModel(await guard.run(t.name, input ?? {}, { key: config?.toolCall?.id ?? null, signal: config?.signal })),
      { name: t.name, description: t.description, schema: modelSchema(t.inputSchema) },
    ));
  }
  return out;
}

/**
 * `interruptOn` for `humanInTheLoopMiddleware`: one entry per Leeway signing tool (and signing guard action). Merge
 * your own entries for other tools: `{ ...leewayInterruptOn(guard), my_tool: true }`.
 */
export function leewayInterruptOn(guard, names = null) {
  const list = names ?? [...new Set([...SIGNING_TOOLS, ...Object.keys(guard.actions ?? {}).filter((n) => guard.isSigning(n))])];
  const out = {};
  for (const name of list) {
    out[name] = {
      allowedDecisions: ['approve', 'reject'],
      // runs again when the run resumes: the same answer for the same call (once parked, always an interrupt)
      when: async (request) => {
        const call = request?.toolCall;
        if (!call?.id) return false;
        if (guard.recall(call.id)?.parkedOnce) return true;
        const o = await guard.run(name, call.args ?? {}, { key: call.id });
        return o.status === 'parked';
      },
      description: (toolCall) => approvalPrompt(guard.recall(toolCall?.id)?.parked) || `Leeway: ${name} needs the owner's approval`,
    };
  }
  return out;
}
