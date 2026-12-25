// Starts Leeway for this project and runs the owner's steps. Used by agent.ts and owner.ts.
//
// - Testnet only: the chain comes from settings.ts; a chain that is not a known testnet is refused unless
//   ALLOW_MAINNET is true there (assertChain). The environment cannot change either: every LEEWAY_* variable of your
//   shell is dropped for the Leeway processes, which get only what is built here.
// - State: a new folder in the OS temp directory per run (ledger, approvals, the session, the test wallet's key file),
//   used as the Leeway processes' home folder, so ~/.leeway-mcp is never read or written. LEEWAY_DEMO_STATE picks
//   another folder: a new or empty one, or one an earlier run made (it holds the .leeway-demo-state marker); your home
//   folder, Leeway's own state folder and anything inside it are refused.
// - The Leeway server is always this project's own child process over stdio: LEEWAY_MCP_URL / LEEWAY_HTTP_TOKEN in your
//   shell (another Leeway server, possibly on a mainnet) are ignored.
// - Limits: leeway.config.env (the format `leeway-mcp init` writes) is copied to <state>/.leeway-mcp/config.env, where
//   Leeway reads it as its config file. Leeway treats that file as untrusted: it can only make the defaults stricter.
// - The wallet: `leeway-mcp init-wallet` makes a throwaway key in the state folder (file mode 600). It holds nothing,
//   it is never printed, and it never enters this process: only the Leeway server reads it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connectLeeway, createLeewayGuard, SERVER_ENTRY, type LeewayGuard } from 'leeway-mcp/adapters';
import { CHAIN, ALLOW_MAINNET, OWNER_PUBKEY } from './settings.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Testnets Leeway knows. Any other chain name counts as a mainnet. */
export const TESTNETS: readonly string[] = Object.freeze(['base-sepolia', 'sepolia', 'polygon-amoy', 'elysium-testnet']);

/** Refuses a mainnet chain unless settings.ts says ALLOW_MAINNET = true (exactly true). */
export function assertChain(chain: unknown = CHAIN, allowMainnet: unknown = ALLOW_MAINNET): string {
  if (typeof chain !== 'string' || !/^[a-z0-9-]{1,32}$/.test(chain)) throw new Error(`settings.ts: CHAIN ${JSON.stringify(chain)} is not a chain name`);
  if (TESTNETS.includes(chain)) return chain;
  if (allowMainnet === true) return chain;
  throw new Error(`settings.ts: CHAIN is "${chain}", which is not a testnet (${TESTNETS.join(', ')}). This project is testnet only: nothing was started. To sign on a mainnet, set ALLOW_MAINNET = true in settings.ts after reading "Before mainnet" in the tutorial.`);
}

/** OWNER_PUBKEY if it is an Ed25519 key as `leeway-mcp owner-key show` prints it, else null. */
export function validOwnerPubkey(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try { return crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519' ? s : null; } catch { return null; }
}

/** Testnet: the opt-out, so owner steps need no passphrase (throwaway state only). Mainnet: OWNER_PUBKEY pinned, or nothing starts. */
export function ownerKeySettings(chain: string, ownerPubkey: unknown = OWNER_PUBKEY, home: string = os.homedir()): Record<string, string> {
  if (TESTNETS.includes(chain)) return { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  const pub = validOwnerPubkey(ownerPubkey);
  if (!pub) throw new Error(`settings.ts: CHAIN "${chain}" is not a testnet and OWNER_PUBKEY ${ownerPubkey ? 'is not a valid owner key' : 'is empty'}: nothing was started. The demo's opt-out from the owner key (LEEWAY_UNKEYED_OWNER=agent-can-approve) is for testnets only. Do "Before mainnet" in the tutorial: 1. \`npx leeway-mcp owner-key init\` in your own terminal, then OWNER_PUBKEY = what \`owner-key show\` prints; 2. your own wallet or signer, a lasting state folder; 3. remove LEEWAY_SESSION_HTTP_LOOPBACK and the stub; 4. then CHAIN and ALLOW_MAINNET.`);
  return { LEEWAY_OWNER_PUBKEY: pub, LEEWAY_OWNER_KEY_FILE: path.join(home, '.leeway-mcp', 'owner-key.json') };
}

// what a Node process and a terminal need, from your environment; nothing else of it reaches the Leeway CLI
const PASS = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'NO_COLOR'];

/** The Leeway settings of this project (environment of the Leeway processes), after the chain check. */
export function leewaySettings(state: string): Record<string, string> {
  const chain = assertChain();
  return {
    HOME: state, USERPROFILE: state, // ~/.leeway-mcp is <state>/.leeway-mcp
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: chain,
    LEEWAY_SESSION_HTTP_LOOPBACK: 'on', // sessions may name the local stub (http on 127.0.0.1); off by default in Leeway
    ...ownerKeySettings(chain),
  };
}

/** For connectLeeway: drop every LEEWAY_* variable of this process (whatever its case), then this project's settings. */
function serverEnv(state: string): Record<string, string | null> {
  const env: Record<string, string | null> = {};
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('LEEWAY_')) env[k] = null;
  const settings = leewaySettings(state);
  // the demo merchant stub is plain http on 127.0.0.1: since leeway-mcp 1.4.0 x402 merchants are public https only unless
  // LEEWAY_X402_ALLOW_LOOPBACK=on, which the server gets on a testnet only (a mainnet run never reaches this machine)
  return { ...env, ...settings, ...(TESTNETS.includes(settings.LEEWAY_EXECUTION_CHAINS) && { LEEWAY_X402_ALLOW_LOOPBACK: 'on' }) };
}
function cliEnv(state: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && PASS.includes(k.toUpperCase())) env[k] = v;
  return { ...env, ...leewaySettings(state) };
}

/** The file that marks a folder as a demo state folder (written when the folder is made or first used). */
export const STATE_MARKER = '.leeway-demo-state';
const real = (p: string): string => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const inside = (dir: string, p: string): boolean => {
  const norm = (s: string) => (process.platform === 'win32' ? real(s).toLowerCase() : real(s));
  const rel = path.relative(norm(dir), norm(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * The state folder: new under the OS temp directory, or LEEWAY_DEMO_STATE. Holds Leeway's config file, copied in.
 * LEEWAY_DEMO_STATE must not be your home folder (Leeway would use your own ~/.leeway-mcp), a folder above it, or
 * anything inside ~/.leeway-mcp; it must be new, empty, or a state folder an earlier run made.
 */
export function prepareState({ env = process.env, home = os.homedir() }: { env?: NodeJS.ProcessEnv; home?: string } = {}): string {
  let state: string;
  if (env.LEEWAY_DEMO_STATE) {
    state = path.resolve(env.LEEWAY_DEMO_STATE);
    if (inside(state, home)) throw new Error(`LEEWAY_DEMO_STATE (${state}) is your home folder or a folder above it: Leeway would read and write your own ~/.leeway-mcp. Choose a new folder for the demo.`);
    if (inside(path.join(home, '.leeway-mcp'), state)) throw new Error(`LEEWAY_DEMO_STATE (${state}) is inside Leeway's own state folder (${path.join(home, '.leeway-mcp')}). Choose a new folder for the demo.`);
    if (fs.existsSync(state)) {
      if (fs.lstatSync(state).isSymbolicLink() || !fs.statSync(state).isDirectory()) throw new Error(`LEEWAY_DEMO_STATE (${state}) is not a plain folder`);
      if (fs.readdirSync(state).length && !fs.existsSync(path.join(state, STATE_MARKER))) throw new Error(`LEEWAY_DEMO_STATE (${state}) is a folder with files in it that no demo run made (no ${STATE_MARKER} marker). Choose a new or empty folder.`);
    } else fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  } else state = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-agent-'));
  const marker = path.join(state, STATE_MARKER);
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, 'state folder of the leeway-mcp x402-agent demo (ledger, approvals, a throwaway key)\n', { flag: 'wx', mode: 0o600 });
  fs.mkdirSync(path.join(state, '.leeway-mcp'), { recursive: true, mode: 0o700 });
  const cfg = path.join(state, '.leeway-mcp', 'config.env');
  if (!fs.existsSync(cfg)) fs.writeFileSync(cfg, fs.readFileSync(path.join(HERE, 'leeway.config.env')), { mode: 0o600 });
  return state;
}

/** Run the Leeway CLI as the owner against the state folder: { status, out } (stdout, then stderr). */
export function owner(state: string, args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [SERVER_ENTRY, ...args], { env: cliEnv(state), encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** The owner's approval, as a command for another terminal in this folder. */
export const approveCommand = (state: string, id: string) => `node owner.ts approve ${id} --state "${state}"`;

export interface StartedLeeway { guard: LeewayGuard; state: string; address: string | null; close(): Promise<void> }

/**
 * Start Leeway for the agent: the throwaway wallet, then the MCP server over stdio with the agent's tools only.
 * `offline`: the server runs with offline.mjs preloaded (no network at all).
 */
export async function startLeeway({ state = prepareState(), offline = false, tools = ['x402_pay', 'my_budget', 'list_sessions'] }: { state?: string; offline?: boolean; tools?: string[] } = {}): Promise<StartedLeeway> {
  const wallet = owner(state, ['init-wallet']);
  if (wallet.status !== 0) throw new Error(`leeway-mcp init-wallet failed:\n${wallet.out}`);
  const address = /address\s+(0x[0-9a-fA-F]{40})/.exec(wallet.out)?.[1] ?? null;
  const args = [...(offline ? ['--import', pathToFileURL(path.join(HERE, 'offline.mjs')).href] : []), SERVER_ENTRY];
  // url and token given as '': connectLeeway would otherwise take LEEWAY_MCP_URL / LEEWAY_HTTP_TOKEN from the shell and
  // talk to another Leeway server, where none of this project's settings apply. Always stdio, always this server.
  const client = await connectLeeway({ url: '', token: '', env: serverEnv(state), args, stderr: 'inherit', name: 'x402-agent-template' });
  const guard = createLeewayGuard({ client, include: tools });
  return { guard, state, address, close: () => guard.close() };
}
