// Agent wallet: a small hot wallet the agent can spend from, only through the policy engine.
// The private key never leaves this module: no tool returns it, and it is never logged.
//
// Two account modes:
//   eoa   (default)            the key signs plain transactions
//   smart (LEEWAY_ACCOUNT=smart) an ERC-4337 Coinbase Smart Wallet owned by the key. Calls go to a
//         bundler as one UserOperation, so multi-step actions (approve + swap) are atomic, and gas
//         can be sponsored by a paymaster. Default bundler: Pimlico's public endpoint (testnets,
//         rate-limited, no key); set LEEWAY_BUNDLER_URL for production.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWalletClient, createPublicClient, http } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createBundlerClient, createPaymasterClient, toCoinbaseSmartAccount } from 'viem/account-abstraction';
import { CHAINS } from './data.js';
import { configErrors } from './config.js';
import { ownerKeyConfigured, unkeyedOptOutSet, UNKEYED_ENV, UNKEYED_VALUE } from './owner.js';
import { screenCalls } from './sanctions.js';
import { signerConfig, usesLocalKey } from './signers/config.js';
// stopguard.js (and through it policy.js) is loaded on first send, not on import: wallet.js is imported by tools and tests
// that set the state folder (LEEWAY_LEDGER and the like) after their static imports
const stopguard = () => import('./stopguard.js');
import { registerSecret } from './signers/common.js';
import { keystoreSetting, readKeystoreKey, storeKeystoreKey, createKeystore, metaFileFor, newKeyBytes } from './keystore.js';

const env = process.env;
const list = (v) => (v ? v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : []);
export const keyFile = env.LEEWAY_AGENT_KEY_FILE || path.join(os.homedir(), '.leeway-mcp', 'agent-key.json');
// LEEWAY_AGENT_KEY_STORE=os (keystore.js, docs/KEYSTORE.md): the key comes from the OS keystore (Windows DPAPI, macOS
// Keychain, Linux Secret Service) and never from the key file or LEEWAY_AGENT_KEY; when the keystore cannot be reached
// nothing signs (no fallback to a plain file). An invalid value, or LEEWAY_AGENT_KEY next to it, is a configuration error.
export const keyStore = keystoreSetting(env);
configErrors.push(...keyStore.errors);
/** The reference file that says where the keystore holds the key (no secret in it). */
export const keystoreMetaFile = metaFileFor(keyFile);
/**
 * The agent key reference of the OS keystore (agent-key.keystore.json next to the key file) while this process reads the
 * key from the file (LEEWAY_AGENT_KEY_STORE is not os): {file, address|null}, or null. A key moved into the keystore
 * then looks like "no wallet" to a process started without the variable (a new terminal, a client config not updated
 * yet), and `init-wallet` would make a second, empty plain wallet next to it (hands-on review 1.9.0 pre-final, P3-5).
 */
export function keystoreRefUnused() {
  if (keyStore.mode === 'os') return null;
  let text;
  try { text = fs.readFileSync(keystoreMetaFile, 'utf8'); } catch { return null; }
  let address = null;
  try { const m = JSON.parse(text); if (typeof m?.address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(m.address)) address = m.address; } catch { /* not readable as a reference: still named */ }
  return { file: keystoreMetaFile, address };
}
/** What to do when the agent key is in the OS keystore but this process does not read it (P3-5). */
export const keystoreRefText = (r) => `the agent key is in the OS keystore (${r.address ?? 'address unknown'}, reference ${r.file}), but LEEWAY_AGENT_KEY_STORE=os is not set here, so this process reads no key`;
export const KEYSTORE_SELECT = 'set LEEWAY_AGENT_KEY_STORE=os (in this shell, and in the env block of the MCP client config) to use it; do not run `init-wallet`, which would make a second, empty wallet';
/** The "no wallet" message, for the key source in use. */
export const NO_WALLET = keyStore.mode === 'os'
  ? 'no agent key in the OS keystore (LEEWAY_AGENT_KEY_STORE=os). Run `npx leeway-mcp key import --from-file <key file>` for a key you have, or `npx leeway-mcp init-wallet` for a new one, then fund the address with a small amount'
  : (() => { const r = keystoreRefUnused(); return r ? `no agent wallet in this environment: ${keystoreRefText(r)}. The owner should ${KEYSTORE_SELECT}, then restart the client` : 'no agent wallet configured. Run `npx leeway-mcp init-wallet` (or set LEEWAY_AGENT_KEY), then fund the address with a small amount'; })();
// Pluggable signers (signers/): LEEWAY_SIGNER picks who signs after Leeway's checks. local and smart are this module's
// two account modes; privy, turnkey, safe-allowance, safe-propose and safe-roles live in signers/. A signer setting that is not valid
// is a configuration error (the server refuses to start).
export const signerSettings = signerConfig(env);
configErrors.push(...signerSettings.errors);
export const accountMode = signerSettings.name === 'smart' ? 'smart' : 'eoa';

// LEEWAY_EXECUTION: `on` (or true / 1 / yes, unset or empty) or `off` (or false / 0 / no, as an MCP Bundle boolean
// toggle sends). Any other word (disabled, none, nope…) is a configuration error, and execution stays off.
function executionSwitch() {
  const v = String(env.LEEWAY_EXECUTION ?? '').trim().toLowerCase();
  if (['', 'on', 'true', '1', 'yes'].includes(v)) return true;
  if (['off', 'false', '0', 'no'].includes(v)) return false;
  configErrors.push(`LEEWAY_EXECUTION="${env.LEEWAY_EXECUTION}" is invalid: expected on or off (also true / 1 / yes, false / 0 / no)`);
  return false;
}

// Execution is opt-in per chain. Default: Base Sepolia testnet only. Mainnet needs an explicit list.
export const execution = {
  enabled: executionSwitch(),
  chains: list(env.LEEWAY_EXECUTION_CHAINS ?? 'base-sepolia').filter((c) => CHAINS[c]),
};
// what LEEWAY_EXECUTION asked for, and why the owner state in force keeps execution off when it is on here (set by
// ownerstate.js applyOwnerState and ownertrust.js applyOwnerStateWithTrust): the refusal names that, not the setting
execution.configured = execution.enabled;
execution.offBy = null;
/** Why a signing tool is refused with execution off: LEEWAY_EXECUTION=off, or the owner state in force. */
// the refusal the agent relays to the owner: what turns signing on, not only that it is off (DX walkthrough 1.10, F1)
export const EXECUTION_OFF_TEXT = 'execution is turned off (LEEWAY_EXECUTION=off): nothing can sign. To let the agent pay, the owner removes LEEWAY_EXECUTION=off from the env block of the Leeway entry in the MCP client config and restarts the client (`leeway-mcp doctor` shows the setting and what else is needed)';
export const executionOffText = () => (execution.offBy ? `execution is off: ${execution.offBy}` : EXECUTION_OFF_TEXT);
// The owner-key opt-out is for throwaway testnet setups (1.5.2, red team F4): with execution on a chain that is not a
// testnet and no owner key, it stops the server and every command (doctor still runs and names it). Before, doctor
// reported it and the server started anyway, so an agent that could edit the client config and restart the server got
// self-approval back on real money. An owner key (or keeping LEEWAY_EXECUTION_CHAINS to testnets) is the fix; in the
// Docker-isolated mode without an owner key, approve in the Telegram owner chat instead.
{
  const mains = execution.enabled ? execution.chains.filter((c) => CHAINS[c]?.testnet !== true) : [];
  if (unkeyedOptOutSet() && !ownerKeyConfigured() && mains.length) configErrors.push(`${UNKEYED_ENV}=${UNKEYED_VALUE} is set without an owner key while execution is on for a chain that is not a testnet (${mains.join(', ')}): the opt-out lets anything running as this OS user, including the agent, approve and grant, so it is refused while execution signs on such a chain (the firewall proxy on a mainnet only warns about it). Run \`leeway-mcp owner-key init\` in your own terminal, set LEEWAY_OWNER_PUBKEY to the printed key and remove ${UNKEYED_ENV}; or keep LEEWAY_EXECUTION_CHAINS to testnets (or LEEWAY_EXECUTION=off)`);
}

let cached;
// a keystore that failed is asked again after a while, not on every call (each ask starts a process)
let failed = null;
export function loadAccount() {
  if (cached !== undefined) return cached;
  if (keyStore.mode === 'os') {
    if (failed && Date.now() - failed.at < 30_000) throw failed.error;
    let r;
    try { r = readKeystoreKey({ keyFile }); } catch (e) { failed = { at: Date.now(), error: e }; throw e; }
    failed = null;
    if (!r) return (cached = null);
    registerSecret(r.hex); // never in an error or a signer result
    cached = Object.assign(privateKeyToAccount(r.hex), { keySource: 'os', keyStore: r.label });
    return cached;
  }
  let pk = env.LEEWAY_AGENT_KEY, source = 'env';
  if (!pk && fs.existsSync(keyFile)) {
    try { pk = JSON.parse(fs.readFileSync(keyFile, 'utf8')).privateKey; source = 'file'; } catch { pk = null; }
  }
  if (pk && !/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error('agent key must be a 0x-prefixed 32-byte hex string');
  cached = pk ? Object.assign(privateKeyToAccount(pk), { keySource: source }) : null;
  return cached;
}

export function initWallet({ force = false } = {}) {
  if (keyStore.mode === 'os') {
    // a new key goes straight into the keystore: no plain file is written
    const have = loadAccount();
    if (have) return { created: false, address: have.address, keyFile: null, keyStore: have.keyStore };
    if (fs.existsSync(keyFile)) throw new Error(`a plain key file is at ${keyFile}: move that key into the OS keystore with \`leeway-mcp key import --from-file ${keyFile} --delete-source\` instead of creating a new wallet (it may hold funds)`);
    const key = newKeyBytes();
    let r;
    try { r = storeKeystoreKey({ key, keyFile, ks: createKeystore() }); } finally { key.fill(0); }
    cached = undefined;
    return { created: true, address: r.address, keyFile: null, keyStore: r.label };
  }
  if (fs.existsSync(keyFile)) return { created: false, address: loadAccount()?.address, keyFile };
  // the agent key is in the OS keystore already: a plain wallet next to it is a second, empty one (P3-5)
  const ref = keystoreRefUnused();
  if (ref && !force) throw new Error(`${keystoreRefText(ref)}. Nothing was created. To use that key, set LEEWAY_AGENT_KEY_STORE=os (in this shell, and in the env block of the MCP client config). To make a second, separate plain wallet anyway: \`leeway-mcp init-wallet --force\``);
  const pk = generatePrivateKey();
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, JSON.stringify({ privateKey: pk, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  cached = undefined;
  return { created: true, address: privateKeyToAccount(pk).address, keyFile };
}

export function assertCanExecute(chain) {
  const account = loadAccount();
  // a remote signer (privy, turnkey, a Safe with such a key) needs no key on this machine: signers/index.js checks it
  if (!account && usesLocalKey(signerSettings)) throw new Error(NO_WALLET);
  if (!execution.enabled) throw new Error(executionOffText());
  if (!execution.chains.includes(chain)) throw new Error(`execution on ${chain} is not enabled. Enabled: ${execution.chains.join(', ') || 'none'}. Set LEEWAY_EXECUTION_CHAINS to opt in`);
  return account;
}

const viemChain = (name) => {
  const c = CHAINS[name];
  return { id: c.id, name, nativeCurrency: { name: c.symbol, symbol: c.symbol, decimals: 18 }, rpcUrls: { default: { http: [c.rpc] } } };
};
export const publicClient = (name) => createPublicClient({ chain: viemChain(name), transport: http(CHAINS[name].rpc) });
const explorer = (name, hash) => (CHAINS[name].explorer ? `${CHAINS[name].explorer}/tx/${hash}` : null);

/* ---------------- smart account (ERC-4337) ---------------- */
const bundlerUrl = (name) => (env.LEEWAY_BUNDLER_URL || 'https://public.pimlico.io/v2/{chainId}/rpc').replace('{chainId}', String(CHAINS[name].id));
const smartCache = new Map();
export async function smartAccount(name) {
  if (!smartCache.has(name)) {
    const owner = loadAccount();
    if (!owner) throw new Error('no agent key: run `npx leeway-mcp init-wallet`');
    smartCache.set(name, toCoinbaseSmartAccount({ client: publicClient(name), owners: [owner], version: '1.1' }));
  }
  return smartCache.get(name);
}

/** The address the agent acts from on this chain: the smart account in smart mode, else the EOA. */
export async function agentAddress(name) {
  if (!['local', 'smart'].includes(signerSettings.name)) return (await import('./signers/index.js')).activeSigner().getAddress(name);
  if (accountMode === 'smart') return (await smartAccount(name)).address;
  return loadAccount()?.address;
}

function bundlerFor(name, account) {
  const url = bundlerUrl(name);
  const pm = env.LEEWAY_PAYMASTER_URL ? createPaymasterClient({ transport: http(env.LEEWAY_PAYMASTER_URL.replace('{chainId}', String(CHAINS[name].id))) }) : undefined;
  return createBundlerClient({
    account, client: publicClient(name), transport: http(url), ...(pm && { paymaster: pm }),
    // Pimlico bundlers price user operations with their own gas oracle
    userOperation: url.includes('pimlico') ? {
      estimateFeesPerGas: async ({ bundlerClient }) => {
        const r = await bundlerClient.request({ method: 'pimlico_getUserOperationGasPrice', params: [] });
        return { maxFeePerGas: BigInt(r.fast.maxFeePerGas), maxPriorityFeePerGas: BigInt(r.fast.maxPriorityFeePerGas) };
      },
    } : undefined,
  });
}

/**
 * Sends one or more calls from the agent. Smart mode: a single atomic UserOperation.
 * EOA mode: one transaction per call, in order, stopping at the first failure.
 * Callers must have run policy + simulation first.
 */
export async function sendCalls(name, calls) {
  assertCanExecute(name);
  screenOrThrow(calls);
  // the stop switch at the last step (stopguard.js; red team R2-3): this is also the on-chain limits sender (ol.send) and
  // the x402 funded pull, which reach it without the screened signer. Checked again before the user operation and before
  // every call of the EOA loop (each waits for the receipt of the one before)
  const { stopCalls } = await stopguard();
  stopCalls(name, calls);
  if (accountMode === 'smart') {
    const account = await smartAccount(name);
    const bundler = bundlerFor(name, account);
    let userOpHash;
    stopCalls(name, calls);
    try {
      userOpHash = await bundler.sendUserOperation({ calls: calls.map((c) => ({ to: c.to, data: c.data || '0x', value: c.valueWei ?? 0n })) });
    } catch (e) {
      const msg = String(e.shortMessage || e.message || e);
      const hint = /AA21|prefund|insufficient|sufficient funds/i.test(msg) ? ` Fund the smart account ${account.address} or set LEEWAY_PAYMASTER_URL for sponsored gas.` : '';
      const err = new Error(`bundler rejected the user operation: ${msg.split('\n')[0]}.${hint}`);
      err.details = e.details;
      throw tag(err, rpcRejected(e) ? 'not_sent' : 'maybe');
    }
    let r = null;
    try { r = await bundler.waitForUserOperationReceipt({ hash: userOpHash, timeout: 60_000 }); } catch { /* still pending */ }
    const hash = r?.receipt?.transactionHash ?? null;
    return [{
      account: 'smart', smart_account: account.address, user_op_hash: userOpHash, hash,
      onchain_status: r ? (r.success ? 'confirmed' : 'reverted') : 'pending', block: r ? Number(r.receipt.blockNumber) : null,
      gas_used: r ? Number(r.actualGasUsed) : null, explorer: hash ? explorer(name, hash) : null, calls: calls.length,
    }];
  }
  const out = [];
  for (const c of calls) {
    let sent;
    // a later step that fails still leaves the earlier ones on chain: the error says so (execute.js failed)
    try { stopCalls(name, [c]); sent = await sendTransaction(name, c); } catch (e) { if (out.length) e.sentBefore = out; throw e; }
    out.push(sent);
    if (sent.onchain_status !== 'confirmed') break;
  }
  return out;
}

/**
 * Prepares (nonce, gas estimate, fees) what sendTransaction would sign for one EOA call and checks the balance against
 * value + gas * max fee, without signing or sending anything. Throws, tagged 'not_sent', when that would fail: a
 * failing gas estimate, or a balance the node would refuse the signed transaction for. execute.js runs it before an owner approval is used, so such a failure does not use it up.
 * Smart accounts: null (the bundler decides when the user operation is sent).
 */
export async function preflightTransaction(name, { to, data = '0x', valueWei = 0n }) {
  if (accountMode === 'smart') return null;
  const account = assertCanExecute(name);
  const wallet = createWalletClient({ account, chain: viemChain(name), transport: http(CHAINS[name].rpc) });
  let req;
  try { req = await wallet.prepareTransactionRequest({ to, data, value: valueWei }); } catch (e) { throw tag(e, 'not_sent'); }
  // the node checks this when the signed transaction arrives (and refuses it): balance >= value + gas * max fee.
  // An L2's L1 data fee comes on top, so this catches the clear cases only.
  let balance = null;
  try { balance = await publicClient(name).getBalance({ address: account.address }); } catch { /* unknown: the send decides */ }
  const want = BigInt(valueWei) + BigInt(req.gas ?? 0n) * BigInt(req.maxFeePerGas ?? req.gasPrice ?? 0n);
  if (balance != null && balance < want) throw tag(Object.assign(new Error(`insufficient funds for gas * price + value: have ${balance} want ${want}`), { shortMessage: 'insufficient funds for gas * price + value', details: `have ${balance} want ${want}` }), 'not_sent');
  return true;
}

// A JSON-RPC error answer (it carries a numeric code) means the node or bundler rejected the request: nothing
// was accepted. No answer at all (timeout, connection reset, HTTP failure) leaves the outcome unknown.
const rpcRejected = (e) => {
  for (let x = e, i = 0; x && i < 8; x = x.cause, i++) if (typeof x.code === 'number' && x.name !== 'TimeoutError' && x.name !== 'HttpRequestError') return true;
  return false;
};
const tag = (e, broadcast) => Object.assign(e instanceof Error ? e : new Error(String(e)), { broadcast });
// recipient screening (sanctions.js) for everything the local key sends, the on-chain limits path included: a listed
// target or a listed address in the calldata is refused before anything is signed
function screenOrThrow(calls) {
  const why = screenCalls(calls);
  if (why) throw tag(Object.assign(new Error(`refused before signing: ${why}`), { kind: 'sanctioned' }), 'not_sent');
}

/**
 * Signs and broadcasts one plain transaction from the EOA, then waits briefly for the receipt. A thrown error
 * carries `broadcast`: 'not_sent' (preparing / signing failed, or the node rejected the raw transaction) or
 * 'maybe' (the broadcast request failed without an answer).
 */
export async function sendTransaction(name, { to, data = '0x', valueWei = 0n }) {
  const account = assertCanExecute(name);
  screenOrThrow([{ to, data }]);
  const wallet = createWalletClient({ account, chain: viemChain(name), transport: http(CHAINS[name].rpc) });
  let serializedTransaction;
  try {
    const request = await wallet.prepareTransactionRequest({ to, data, value: valueWei });
    serializedTransaction = await wallet.signTransaction(request);
  } catch (e) { throw tag(e, 'not_sent'); }
  let hash;
  try { hash = await wallet.sendRawTransaction({ serializedTransaction }); } catch (e) { throw tag(e, rpcRejected(e) ? 'not_sent' : 'maybe'); }
  let receipt = null;
  try { receipt = await publicClient(name).waitForTransactionReceipt({ hash, timeout: 45_000 }); } catch { /* still pending */ }
  return {
    account: 'eoa', hash,
    onchain_status: receipt ? (receipt.status === 'success' ? 'confirmed' : 'reverted') : 'pending',
    block: receipt ? Number(receipt.blockNumber) : null,
    gas_used: receipt ? Number(receipt.gasUsed) : null,
    explorer: explorer(name, hash),
  };
}
