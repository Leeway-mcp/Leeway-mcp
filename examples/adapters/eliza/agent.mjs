// An ElizaOS agent (character.json) whose spends go through Leeway, with Leeway's "parked for the owner" mapped to
// ElizaOS's own confirmation for financial writes (core's requireConfirmation): the agent asks the user to reply yes
// once the owner has approved; a "yes" only lets the plugin look again in Leeway.
//
//   npm run agent                 # a scripted planner (no API key, no model): a refused spend, a parked one, "yes" too early
//   npm run agent -- --wait       # also wait for you to approve the parked spend as the owner, then reply "yes" again
//
// ElizaOS 2.x's planner loop (the model that picks an action and its parameters for each message) ships in
// @elizaos/agent with a model plugin. Here a script plays that part: for each user message it names the action and the
// parameters a planner would pick. They go through ElizaOS's own executor (executePlannedToolCall: parameter
// validation, role and context gates, the handler, callbacks), and every decision about the money is Leeway's.
import fs from 'node:fs';
import * as core from '@elizaos/core';
import { leewayElizaPlugin } from 'leeway-mcp/adapters/eliza';
import { elizaMemoryAdapter } from './memory-adapter.mjs';
import { startDemoLeeway, OVER_CAP, OVER_PER_TX, waitForOwner } from './leeway-demo.mjs';

const wait = process.argv.includes('--wait');
const character = JSON.parse(fs.readFileSync(new URL('./character.json', import.meta.url), 'utf8'));
const id = (s) => core.stringToUuid(`leeway-eliza-example-${s}`);
const AGENT = id('agent'), USER = id('user'), ROOM = id('room');
// one DM room in one world, where the demo user has the USER role (ElizaOS checks the caller's role before an action runs)
const world = { id: id('world'), agentId: AGENT, name: 'demo', metadata: { ownership: { ownerId: id('owner') }, roles: { [USER]: 'USER' } } };

const demo = await startDemoLeeway();
try {
  const plugin = await leewayElizaPlugin(demo.guard, { core }); // pass your own `@elizaos/core` module
  const runtime = new core.AgentRuntime({ agentId: AGENT, character, plugins: [plugin], adapter: elizaMemoryAdapter({ world }), logLevel: 'fatal' });
  await runtime.initialize({ skipMigrations: true }); // runs the plugin's init: it refuses a character that holds a wallet key

  let n = 0;
  // one user message and the action the planner picks for it
  async function say(text, action, params) {
    console.log(`user: ${text}`);
    console.log(`planner: ${action} ${JSON.stringify(params)}`);
    const message = { id: core.stringToUuid(`msg-${Date.now()}-${++n}`), entityId: USER, agentId: AGENT, roomId: ROOM, content: { text, source: 'example' }, createdAt: Date.now() };
    const replies = [];
    const r = await core.executePlannedToolCall(runtime, { message, state: { values: {}, data: {}, text: '' }, activeContexts: ['wallet'], callback: async (c) => { replies.push(c.text); return []; } }, { id: `call-${n}`, name: action, params });
    let forModel = r.text;
    try { forModel = JSON.stringify(JSON.parse(r.text), null, 2); } catch { /* plain text */ }
    console.log(`action result (${action}):\n${forModel}`);
    for (const t of replies) console.log(`${character.name}: ${t}`);
    console.log('');
    return r;
  }

  await say('Send 0.03 ETH to 0x1111111111111111111111111111111111111111', 'LEEWAY_SEND_TRANSACTION', OVER_CAP);
  const parked = await say('Then send 0.002 ETH to the same address', 'LEEWAY_SEND_TRANSACTION', OVER_PER_TX);
  const approvalId = parked.data?.leeway?.approval_id;
  if (!approvalId) process.exitCode = 1;
  else {
    // the user says yes before the owner decided: the plugin asks Leeway, and Leeway still holds it
    await say('yes', 'LEEWAY_SEND_TRANSACTION', OVER_PER_TX);
    if (wait) {
      await waitForOwner(demo, approvalId);
      await say('yes', 'LEEWAY_SEND_TRANSACTION', OVER_PER_TX);
    } else {
      console.log(`(Only the owner's approval in Leeway lets it out. Rerun with --wait to approve it as the owner:\n  ${demo.approveCommand(approvalId)})`);
    }
  }
} finally {
  await demo.close();
}
