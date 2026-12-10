// Starts Leeway for this project and runs the owner's steps. Used by agent.ts and owner.ts.
//
// - Testnet only: the chain comes from settings.ts; a chain that is not a known testnet is refused unless
//   ALLOW_MAINNET is true there (assertChain). The environment cannot change either: every LEEWAY_* variable of your
//   shell is dropped for the Leeway processes, which get only what is built here.
// - State: a new folder in the OS temp directory per run (ledger, approvals, the session, the test wallet's key file),
//   used as the Leeway processes' home folder, so ~/.leeway-mcp is never read or written. LEEWAY_DEMO_STATE picks
//   another folder.
// - Limits: leeway.config.env (the format `leeway-mcp init` writes) is copied to <state>/.leeway-mcp/config.env, where
//   Leeway reads it as its config file. Leeway treats that file as untrusted: it can only make the defaults stricter.
// - The wallet: `leeway-mcp init-wallet` makes a throwaway key in the state folder (file mode 600). It holds nothing,
//   it is never printed, and it never enters this process: only the Leeway server reads it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connectLeeway, createLeewayGuard, SERVER_ENTRY, type LeewayGuard } from 'leeway-mcp/adapters';
import { CHAIN, ALLOW_MAINNET } from './settings.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Testnets Leeway knows. Any other chain name counts as a mainnet. */
export const TESTNETS: readonly string[] = Object.freeze(['base-sepolia', 'sepolia', 'polygon-amoy']);

/** Refuses a mainnet chain unless settings.ts says ALLOW_MAINNET = true (exactly true). */
export function assertChain(chain: unknown = CHAIN, allowMainnet: unknown = ALLOW_MAINNET): string {
  if (typeof chain !== 'string' || !/^[a-z0-9-]{1,32}$/.test(chain)) throw new Error(`settings.ts: CHAIN ${JSON.stringify(chain)} is not a chain name`);
  if (TESTNETS.includes(chain)) return chain;
  if (allowMainnet === true) return chain;
  throw new Error(`settings.ts: CHAIN is "${chain}", which is not a testnet (${TESTNETS.join(', ')}). This project is testnet only: nothing was started. To sign on a mainnet, set ALLOW_MAINNET = true in settings.ts after reading "Before mainnet" in the tutorial.`);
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
  };
}

/** For connectLeeway: drop every LEEWAY_* variable of this process (whatever its case), then this project's settings. */
function serverEnv(state: string): Record<string, string | null> {
  const env: Record<string, string | null> = {};
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('LEEWAY_')) env[k] = null;
  return { ...env, ...leewaySettings(state) };
}
function cliEnv(state: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && PASS.includes(k.toUpperCase())) env[k] = v;
  return { ...env, ...leewaySettings(state) };
}

/** The state folder: new under the OS temp directory, or LEEWAY_DEMO_STATE. Holds Leeway's config file, copied in. */
export function prepareState(): string {
  const state = process.env.LEEWAY_DEMO_STATE ? path.resolve(process.env.LEEWAY_DEMO_STATE) : fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402-agent-'));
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
  const client = await connectLeeway({ env: serverEnv(state), args, stderr: 'inherit', name: 'x402-agent-template' });
  const guard = createLeewayGuard({ client, include: tools });
  return { guard, state, address, close: () => guard.close() };
}
