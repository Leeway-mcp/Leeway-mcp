// Leeway adapter for Coinbase AgentKit (`leeway-mcp/adapters/agentkit`), tested with @coinbase/agentkit 0.10.4.
//
// AgentKit actions sign with the agent's wallet provider directly; AgentKit has no approval step of its own. The
// adapter puts the Leeway Firewall in front of that wallet:
//
//   const walletClient = createWalletClient({ account, chain: baseSepolia, transport: firewallTransport() });
//   const walletProvider = guardWalletProvider(new ViemWalletProvider(walletClient));
//   const agentKit = await AgentKit.from({ walletProvider, actionProviders: [...] });
//   const actions = leewayAgentKitActions(agentKit.getActions());
//
// - every transaction an action sends goes out as eth_sendRawTransaction through the firewall: simulated, checked,
//   parked for the owner or refused, recorded in Leeway's ledger (firewallTransport keeps parked bytes so the
//   approved retry sends exactly what the owner approved);
// - guardWalletProvider refuses the signatures a viem local account makes WITHOUT any RPC call (signMessage,
//   signTypedData, sign of a raw hash): the firewall never sees them, and an x402 or permit signature is a spend;
// - leewayAgentKitActions turns a firewall answer inside an action's result or error into the same short outcome the
//   other adapters give the model (parked with approval id, or refused).
import { firewallOutcome } from './firewall.js';
import { outcomeForModel } from './index.js';

const OFF_RPC = ['signMessage', 'signTypedData', 'sign'];

/**
 * Wrap an AgentKit wallet provider so that signatures made without an RPC call are refused (they would bypass the
 * firewall). Transactions still go through the provider's wallet client, i.e. through the firewall when its transport
 * is firewallTransport(). `allow: ['signMessage']` lets a reviewed method through.
 */
export function guardWalletProvider(provider, { allow = [] } = {}) {
  if (!provider || typeof provider.sendTransaction !== 'function') throw new Error('guardWalletProvider needs an AgentKit EVM wallet provider (e.g. ViemWalletProvider)');
  return new Proxy(provider, {
    get(target, prop) {
      if (OFF_RPC.includes(prop) && !allow.includes(prop)) {
        return async () => { throw new Error(`Leeway Firewall: refused (${String(prop)} signs locally without any RPC call, so Leeway cannot check it; this wallet only sends transactions through the firewall)`); };
      }
      const v = Reflect.get(target, prop, target); // private fields: methods and getters run on the real provider
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/**
 * Map firewall answers in AgentKit actions to the adapter's outcomes. An action that returns or throws a Leeway
 * Firewall error gives the model `{status: "pending_owner_approval", approval_id, ...}` or `{status:
 * "refused_by_leeway", reason}`; anything else is returned unchanged.
 */
export function leewayAgentKitActions(actions) {
  return actions.map((a) => ({
    ...a,
    invoke: async (...args) => {
      try {
        const out = await a.invoke(...args);
        const o = typeof out === 'string' ? firewallOutcome(out, a.name) : null;
        return o ? outcomeForModel(o) : out;
      } catch (e) {
        const o = firewallOutcome(e, a.name);
        if (o) return outcomeForModel(o);
        throw e;
      }
    },
  }));
}
