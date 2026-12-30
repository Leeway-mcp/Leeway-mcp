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
//   signTypedData, sign of a raw hash, signAuthorization): the firewall never sees them, and an x402 or permit
//   signature is a spend, an EIP-7702 authorization hands over the account;
// - leewayAgentKitActions turns a firewall answer inside an action's result or error into the same short outcome the
//   other adapters give the model (parked with approval id, or refused), and masks agent tokens and URL credentials
//   that viem put into an error text (1.14).
import { firewallOutcome } from './firewall.js';
import { outcomeForModel } from './index.js';

// signing the wallet's local account does without any RPC call: the firewall would never see these. signAuthorization
// signs an EIP-7702 delegation, which any sponsor can submit in its own transaction: the account would be handed over
// without the agent's transaction ever reaching the firewall
const OFF_RPC = ['signMessage', 'signTypedData', 'sign', 'signTransaction', 'signAuthorization'];
// public-client calls that would send or sign around the firewall (AgentKit's public client talks to RPC_URL or the
// chain's public RPC directly)
const PUBLIC_SENDS = ['sendRawTransaction', 'sendRawTransactionSync', 'sendTransaction', 'writeContract', 'deployContract', 'signMessage', 'signTypedData', 'signTransaction', 'signAuthorization'];
const sendingMethod = (m) => /^(eth_send|eth_sign|wallet_|personal_sign$|eth_signTypedData)/.test(String(m ?? ''));
const refuse = (what) => new Error(`Leeway Firewall: refused (${what} would bypass the Leeway Firewall: this wallet only sends transactions through the firewall)`);

/**
 * Wrap an AgentKit wallet provider so that nothing can sign or send around the firewall:
 * - signatures made without an RPC call (signMessage, signTypedData, sign, signTransaction, signAuthorization) are refused;
 * - getPublicClient() returns a client whose send and sign methods (sendRawTransaction, request('eth_send…'),
 *   wallet_*, …) are refused; its reads still go to RPC_URL or the chain's public RPC.
 * Transactions go through the provider's wallet client, i.e. through the firewall when its transport is
 * firewallTransport(). `allow: ['signMessage']` lets a reviewed signature method through.
 */
export function guardWalletProvider(provider, { allow = [] } = {}) {
  if (!provider || typeof provider.sendTransaction !== 'function') throw new Error('guardWalletProvider needs an AgentKit EVM wallet provider (e.g. ViemWalletProvider)');
  const guardPublic = (pc) => (pc && typeof pc === 'object' ? new Proxy(pc, {
    get(t, prop) {
      if (PUBLIC_SENDS.includes(prop)) return async () => { throw refuse(`publicClient.${String(prop)}`); };
      const v = Reflect.get(t, prop, t);
      if (prop === 'request' && typeof v === 'function') return async (args, ...rest) => { if (sendingMethod(args?.method)) throw refuse(`publicClient.request(${String(args?.method)})`); return v.call(t, args, ...rest); };
      return typeof v === 'function' ? v.bind(t) : v;
    },
  }) : pc);
  return new Proxy(provider, {
    get(target, prop) {
      if (OFF_RPC.includes(prop) && !allow.includes(prop)) {
        return async () => { throw new Error(`Leeway Firewall: refused (${String(prop)} signs locally without any RPC call, so Leeway cannot check it; this wallet only sends transactions through the firewall)`); };
      }
      if (prop === 'getPublicClient') return (...a) => guardPublic(target.getPublicClient(...a));
      const v = Reflect.get(target, prop, target); // private fields: methods and getters run on the real provider
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

// AgentKit actions that send or sign (their error text may carry a firewall answer); reads are never rewritten
const SENDING_ACTION = /(transfer|swap|trade|send|wrap|approve|deploy|mint|bridge|withdraw|deposit|supply|borrow|repay|buy|sell|claim|stake|pay|x402|order|execute|sign)/i;
// AgentKit reports a failed action as text that starts with "Error"
const AGENTKIT_ERROR = /^Error\b/;

// Secrets an RPC URL can carry into error text: viem prints the transport URL in its JSON-RPC errors (whole in the
// viem AgentKit 0.11 pins, 2.47.4; 2.57 strips user:pass only), and AgentKit hands the text to the model. Agent tokens
// (lwa_…), URL credentials and a path that looks like a token are masked in what the model reads.
const TOKEN_IN_TEXT = /\blwa_[A-Za-z0-9_-]{16,}/g;
const URL_CREDENTIALS = /(\bhttps?:\/\/)[^\s/@:]*:[^\s/@]*@/gi;
const TOKENISH_PATH = /(\bhttps?:\/\/[^\s/]+\/)[A-Za-z0-9_-]{32,}(?=[\s"'/?#)]|$)/gi;
/** `text` with agent tokens, URL credentials and token-like URL paths masked. */
export function redactSecrets(text) {
  return String(text).replace(TOKEN_IN_TEXT, 'lwa_[redacted]').replace(URL_CREDENTIALS, '$1[redacted]@').replace(TOKENISH_PATH, '$1[redacted]');
}
const redactError = (e) => {
  if (!(e instanceof Error)) return typeof e === 'string' ? redactSecrets(e) : e;
  const m = redactSecrets(e.message);
  if (m === e.message) return e;
  const out = new Error(m);
  for (const k of ['code', 'name']) if (e[k] !== undefined) out[k] = e[k];
  return out; // the cause chain (which holds the raw URL) is dropped on purpose
};
const redactOut = (out) => (typeof out === 'string' ? redactSecrets(out) : out);

/**
 * Map firewall answers in AgentKit's sending actions to the adapter's outcomes. A sending action whose result is an
 * AgentKit error text carrying a Leeway Firewall answer (or that throws one) gives the model
 * `{status: "pending_owner_approval", approval_id, ...}` or `{status: "refused_by_leeway", reason}`. Other actions and
 * other results are returned unchanged.
 */
export function leewayAgentKitActions(actions) {
  return actions.map((a) => (!SENDING_ACTION.test(a.name) ? {
    ...a,
    // reads are never rewritten, except that secrets an RPC URL put into an error text are masked (1.14)
    invoke: async (...args) => {
      try { return redactOut(await a.invoke(...args)); } catch (e) { throw redactError(e); }
    },
  } : {
    ...a,
    invoke: async (...args) => {
      try {
        const out = await a.invoke(...args);
        const o = typeof out === 'string' && AGENTKIT_ERROR.test(out) ? firewallOutcome(out, a.name) : null;
        return o ? outcomeForModel(o) : redactOut(out);
      } catch (e) {
        const o = firewallOutcome(e, a.name);
        if (o) return outcomeForModel(o);
        throw redactError(e);
      }
    },
  }));
}
