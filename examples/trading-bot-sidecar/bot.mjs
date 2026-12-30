#!/usr/bin/env node
// A trading bot with no key (docs/SIDECAR.md). Its RPC URL is Leeway Firewall; the wallet key sits in Leeway's signer,
// which the bot cannot reach. It sends plain `eth_sendTransaction` requests from the address `eth_accounts` gives it, and
// the firewall decides each one: under the limits it goes through, over them it waits for the owner's tap in Telegram,
// after a stop it is refused.
//
//   FIREWALL_RPC_URL     the firewall (http://firewall:8545 in deploy/sidecar)
//   FIREWALL_RPC_TOKEN   this bot's firewall client token (bot=<token> in the firewall's LEEWAY_PROXY_CLIENT_TOKENS)
//   BOT_COUNTERPARTY     where the demo trades send test ETH (default: a fixed test address)
//   BOT_SMALL_ETH        a trade under the per-transaction limit (default 0.0005)
//   BOT_LARGE_ETH        a trade over it, held for the owner (default 0.01)
//   BOT_APPROVAL_WAIT_S  how long the bot waits for the owner's tap (default 600)
//   BOT_INTERVAL_S       seconds between the small trades after that (default 30); they run until the owner stops Leeway
//
// Base Sepolia only: testnet ETH, nothing real. The bot never sees a private key.
import { fileURLToPath } from 'node:url';
import { viem } from './viem.mjs';

const { createWalletClient, http, parseEther, formatEther, getAddress } = viem;
const baseSepolia = { id: 84532, name: 'Base Sepolia', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: ['https://sepolia.base.org'] } } };
const DEMO_COUNTERPARTY = '0x7e57000000000000000000000000000000000001';

/** What the firewall said about one request: { status: 'sent', hash } | { status: 'parked', approvalId, reason } | { status: 'refused', reason, code } */
export function firewallVerdict(e) {
  const hit = (code) => (typeof e?.walk === 'function' ? e.walk((x) => x?.code === code) : e?.code === code ? e : null);
  const parked = hit(-32040);
  if (parked) return { status: 'parked', approvalId: parked.data?.approval_id ?? /approval_id ([0-9A-F]{16})/.exec(String(parked.message ?? e.message))?.[1] ?? null, reason: parked.data?.reason ?? null };
  for (const code of [-32041, -32042, -32001]) {
    const r = hit(code);
    if (r) return { status: 'refused', code, reason: r.data?.reason ?? String(r.shortMessage ?? r.message ?? e.message).replace(/^.*?Leeway Firewall: (refused: )?/s, '').split('\n')[0] };
  }
  return { status: 'error', reason: String(e?.shortMessage ?? e?.message ?? e).split('\n')[0] };
}

/** Connects to the firewall and asks it which account the signer holds. */
export async function connect({ url = process.env.FIREWALL_RPC_URL, token = process.env.FIREWALL_RPC_TOKEN } = {}) {
  if (!url) throw new Error('set FIREWALL_RPC_URL to the firewall (http://firewall:8545)');
  const transport = http(url, { retryCount: 0, timeout: 60_000, ...(token && { fetchOptions: { headers: { Authorization: `Bearer ${token}` } } }) });
  const wallet = createWalletClient({ chain: baseSepolia, transport });
  const [address] = await wallet.getAddresses();
  if (!address) throw new Error('the firewall\'s upstream holds no account: is the signer up (docker compose ps)?');
  return { wallet, address: getAddress(address) };
}

/** One trade: a transfer of `eth` to `to`, sent from the signer's account through the firewall. */
export async function trade({ wallet, address }, { to = DEMO_COUNTERPARTY, eth }) {
  try {
    const hash = await wallet.sendTransaction({ account: address, to: getAddress(to), value: parseEther(String(eth)) });
    return { status: 'sent', hash };
  } catch (e) { return firewallVerdict(e); }
}

/** A trade over the limit: sends it, and while it is parked sends the SAME request again until the owner decided. */
export async function tradeUntilDecided(bot, { to, eth, waitSeconds = 600, everySeconds = 5, log = console.log, onParked = null }) {
  let r = await trade(bot, { to, eth });
  if (r.status !== 'parked') return r;
  log(`  held for the owner: ${r.reason ?? 'over a limit'} · approval ${r.approvalId}. Waiting for the tap in Telegram (up to ${waitSeconds}s)...`);
  if (onParked) await onParked(r);
  const until = Date.now() + waitSeconds * 1000;
  // an approved request is matched when the identical request comes again (chain, from, to, data, value): no id needed
  while (Date.now() < until) {
    await new Promise((ok) => setTimeout(ok, everySeconds * 1000));
    const again = await trade(bot, { to, eth });
    if (again.status !== 'parked') return again;
  }
  return { status: 'timeout', approvalId: r.approvalId };
}

const show = (r) => (r.status === 'sent' ? `SENT ${r.hash}` : r.status === 'parked' ? `HELD (approval ${r.approvalId}): ${r.reason}` : r.status === 'refused' ? `REFUSED: ${r.reason}` : r.status === 'timeout' ? `no decision in time (approval ${r.approvalId} stays pending)` : `ERROR: ${r.reason}`);

/** The bot's run: one capped trade, one over the limit (waits for the owner), then small trades until Leeway is stopped. */
export async function runBot({ env = process.env, log = console.log, onParked = null, beforeRound = null, maxRounds = Infinity } = {}) {
  const bot = await connect({ url: env.FIREWALL_RPC_URL, token: env.FIREWALL_RPC_TOKEN });
  const to = env.BOT_COUNTERPARTY || DEMO_COUNTERPARTY;
  const small = env.BOT_SMALL_ETH || '0.0005', large = env.BOT_LARGE_ETH || '0.01';
  log(`bot: no key here. The firewall's signer holds ${bot.address}; trades go to ${to} on Base Sepolia`);
  const results = {};
  log(`1. capped trade, ${small} ETH (under the per-transaction limit)`);
  results.capped = await trade(bot, { to, eth: small });
  log(`  ${show(results.capped)}`);
  log(`2. over-limit trade, ${large} ETH`);
  results.over = await tradeUntilDecided(bot, { to, eth: large, waitSeconds: Number(env.BOT_APPROVAL_WAIT_S || 600), everySeconds: Number(env.BOT_POLL_S || 5), log, onParked });
  log(`  ${show(results.over)}`);
  log(`3. small trades every ${env.BOT_INTERVAL_S || 30}s until the owner stops Leeway (\`docker compose run --rm leeway stop\` or /stop in Telegram)`);
  results.after = [];
  for (let i = 0; i < maxRounds; i++) {
    if (beforeRound) await beforeRound(i);
    const r = await trade(bot, { to, eth: small });
    results.after.push(r);
    log(`  ${show(r)}`);
    if (r.status === 'refused' && /stopped/i.test(r.reason ?? '')) { log('  Leeway is stopped: the bot stands down until the owner resumes'); break; }
    if (r.status !== 'sent' && r.status !== 'parked') break;
    await new Promise((ok) => setTimeout(ok, Number(env.BOT_INTERVAL_S || 30) * 1000));
  }
  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runBot().then((r) => { process.exitCode = r.capped?.status === 'sent' ? 0 : 1; }, (e) => { console.error(`bot: ${e.message}`); process.exitCode = 1; });
}
