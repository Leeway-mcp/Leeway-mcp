// Types for the parts of leeway-mcp this project uses (the package itself is JavaScript with JSDoc).
declare module 'leeway-mcp/adapters' {
  export type Outcome = { status: 'done' | 'parked' | 'refused' | 'failed'; tool: string; approvalId?: string; reason?: string; data?: unknown; [k: string]: unknown };
  export interface LeewayClient { callTool(name: string, args?: object, opts?: { timeoutMs?: number }): Promise<object>; listTools(): Promise<object[]>; close(): Promise<void> }
  export interface LeewayGuard {
    run(name: string, args?: object, opts?: { key?: string | null; waitMs?: number; signal?: AbortSignal }): Promise<Outcome>;
    status(approvalId: string): Promise<'pending' | 'approved' | 'denied' | 'expired' | 'used' | 'unknown'>;
    waitForApproval(approvalId: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string>;
    recall(key: string | null): { name: string; args: object; outcome: Outcome; parkedOnce?: boolean; parked?: Outcome & { approvalId?: string } | null } | null;
    close(): Promise<void>;
  }
  export const SERVER_ENTRY: string;
  export function connectLeeway(o?: { url?: string; token?: string; command?: string; args?: string[]; env?: Record<string, string | null | undefined>; cwd?: string; name?: string; timeoutMs?: number; stderr?: 'inherit' | 'ignore' | 'pipe' }): Promise<LeewayClient>;
  export function createLeewayGuard(o: { client?: LeewayClient; include?: string[]; exclude?: string[]; waitForOwnerMs?: number; pollMs?: number }): LeewayGuard;
  export function namespacedKey(namespace: string | null | undefined, id: string | null | undefined): string | null;
  export function outcomeForModel(o: Outcome): string;
}
declare module 'leeway-mcp/adapters/vercel-ai' {
  import type { LeewayGuard } from 'leeway-mcp/adapters';
  import type { ToolSet } from 'ai';
  export function leewayAiTools(guard: LeewayGuard, o?: { ai?: object; namespace?: string }): Promise<{ tools: ToolSet; toolApproval: any }>;
}
