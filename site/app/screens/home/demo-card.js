// Home: the live demo agent card (the Owner Console's #/console/live-demo, community/demo-agent). Shown while this
// visitor has no Leeway of their own paired, so a first-time visitor can see the console work before installing
// anything. Pure: the feed in, a card (model.js shape) or null out.
export const DEMO_CARD_ID = 'demo-agent';
export function demoAgentCard(f) {
  if (!f || Number(f.console?.paired) > 0) return null;
  return {
    id: DEMO_CARD_ID, icon: 'bolt', kicker: 'Live demo', title: 'Try with a demo agent', value: null,
    badge: { tone: 'hold', text: 'Demo' },
    sub: 'A real Leeway runs for you for 20 minutes. Its agent asks to pay: approve with your PIN, deny, or STOP it from this phone. No real money moves.',
    tone: 'gold', rows: [], cta: { text: 'Start the demo', route: '#/console/live-demo' },
  };
}
