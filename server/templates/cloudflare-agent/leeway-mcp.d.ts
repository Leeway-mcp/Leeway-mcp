// Types for the parts of leeway-mcp this project uses (the package itself is JavaScript with JSDoc).
declare module 'leeway-mcp/adapters' {
  export interface LeewayClient { callTool(name: string, args?: object, opts?: { timeoutMs?: number }): Promise<any>; close(): Promise<void> }
  export const SERVER_ENTRY: string;
  export function connectLeeway(o?: { url?: string; token?: string; command?: string; args?: string[]; env?: Record<string, string | null | undefined>; cwd?: string; name?: string; timeoutMs?: number; stderr?: 'inherit' | 'ignore' | 'pipe' }): Promise<LeewayClient>;
}
declare module 'leeway-mcp/adapters/x402-mcp' {
  import type { LeewayClient } from 'leeway-mcp/adapters';
  export type PaymentPayload = { x402Version: number; accepted: Record<string, any>; payload: Record<string, any>; [k: string]: unknown };
  export class LeewayPaymentError extends Error {
    constructor(outcome: object);
    outcome: Record<string, any>; status: string; approvalId: string | null; idempotencyKey: string | null;
  }
  export function leewayPayment(o: { leeway: Pick<LeewayClient, 'callTool'>; serverUrl: string; toolName: string; args?: object; paymentRequired: { accepts: object[] }; idempotencyKey: string; approvalId?: string | null; maxUsd?: number | null; timeoutMs?: number }): Promise<PaymentPayload>;
}
