// Hand-written types for leeway-x402 (src/index.js). The x402 types below are the subset of @x402/core 2.35.0
// (PaymentRequired, PaymentRequirements, x402HTTPClient.onPaymentRequired) this package relies on, restated so that it
// has no type dependency on the SDK.

/** One payment option of a 402 (x402 v2 `amount`, v1 `maxAmountRequired`). */
export interface PaymentRequirements {
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  amount?: string;
  maxAmountRequired?: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
  [k: string]: unknown;
}
export interface PaymentRequired {
  x402Version: number;
  accepts: PaymentRequirements[];
  resource?: unknown;
  error?: string;
  extensions?: Record<string, unknown>;
  [k: string]: unknown;
}
/** What @x402/core passes to an onPaymentRequired hook. */
export interface PaymentRequiredContext { paymentRequired: PaymentRequired; requestUrl: string }

/** A Leeway MCP client: connect() / leeway-mcp/adapters connectLeeway(), or anything with the same callTool. */
export interface LeewayClient {
  callTool(name: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<unknown>;
  listTools?(): Promise<Array<{ name: string }>>;
  close?(): Promise<void>;
}

export type GuardErrorStatus = 'refused' | 'denied' | 'pending_approval' | 'unavailable' | 'unknown' | 'failed' | 'free';
export class LeewayX402Error extends Error {
  status: GuardErrorStatus;
  /** Leeway's answer to x402_authorize, when there was one. */
  outcome: Record<string, unknown> | null;
  url: string | null;
  /** The idempotency key of the request: retry with it to resume, or to get a lost header back. */
  idempotencyKey: string | null;
  reason: string;
}
/** Leeway refused (policy deny, refused merchant, above maxUsd, a 402 the merchant did not give Leeway). Nothing signed. */
export class LeewayPaymentDenied extends LeewayX402Error {}
/** Parked for the owner; nothing signed. Repeat the request with { idempotencyKey, approvalId } after the owner approves. */
export class LeewayApprovalRequired extends LeewayX402Error {
  approvalId: string;
  expiresAt: string | null;
  reasons: string[];
}
/** Leeway not reachable or unreadable answer: fail closed, nothing paid by this call. */
export class LeewayUnavailable extends LeewayX402Error {}
/** Leeway may have signed and recorded a payment this call did not receive. Retry with the same idempotencyKey. */
export class LeewayOutcomeUnknown extends LeewayX402Error {}

export const TOOL: 'x402_authorize';
export const OUTCOME_TOOL: 'x402_authorize_outcome';
export const DEFAULT_TIMEOUT_MS: number;
export const DEFAULT_POLL_MS: number;
export const AXIOS_CONTEXT_MS: number;
export const TARGET_SDK: Readonly<Record<'@x402/fetch' | '@x402/axios' | '@x402/core', string>>;

export interface ConnectOptions {
  /** 'remote' (default when `url` is given) or 'local' (starts leeway-mcp as a child process: not isolated). */
  mode?: 'remote' | 'local';
  /** remote: the Leeway MCP endpoint, e.g. http://127.0.0.1:3333/mcp (https, or plain http on loopback only). */
  url?: string;
  /** remote: the hook token of that server (LEEWAY_X402_CLIENT_TOKEN; an agent token works too). */
  token?: string;
  /** local: extra environment for the child leeway-mcp (LEEWAY_X402_CLIENT=preview is added). */
  env?: Record<string, string | undefined | null>;
  /** Inject leeway-mcp's connectLeeway (tests, bundlers). Default: import('leeway-mcp/adapters'). */
  connectLeeway?: (o: Record<string, unknown>) => Promise<LeewayClient>;
  stderr?: 'inherit' | 'ignore' | 'pipe';
  name?: string;
}
export interface Connection {
  leeway: LeewayClient;
  mode: 'remote' | 'local';
  /** One sentence on what this mode does and does not protect. */
  isolation: string;
  close(): Promise<void>;
}
export function connect(o?: ConnectOptions): Promise<Connection>;

export interface GuardOptions {
  leeway: LeewayClient;
  /** Refuse above this price in USD (for upto: the maximum), on Leeway's side. */
  maxUsd?: number | null;
  /** When Leeway parks a payment, wait this long for the owner (default 0: throw LeewayApprovalRequired at once). */
  waitForApprovalMs?: number;
  pollMs?: number;
  /** Called once per parked payment, before any wait: show the approval id. */
  onApprovalRequired?: ((e: LeewayApprovalRequired) => void) | null;
  /** Per Leeway call (default 300000). */
  timeoutMs?: number;
}
export interface RequestContext { method?: string; idempotencyKey?: string; approvalId?: string | null }
export interface Authorized {
  /** { 'PAYMENT-SIGNATURE': … } (x402 v2) or { 'X-PAYMENT': … } (v1): send these with the retried request. */
  headers: Record<string, string>;
  outcome: Record<string, unknown>;
  idempotencyKey: string;
  approvalId: string | null;
}
export interface X402Guard {
  authorize(o: { url: string; method?: string; paymentRequired: PaymentRequired; idempotencyKey?: string; approvalId?: string | null }): Promise<Authorized>;
  /** For x402HTTPClient.onPaymentRequired (@x402/core 2.35.0). Never returns nothing: it throws instead. Outside run() (no method known) it refuses. */
  hook(ctx: PaymentRequiredContext): Promise<{ headers: Record<string, string> }>;
  /** Run fn with a per-request context for the hook. `method` is required for the hook to pay. */
  run<T>(ctx: RequestContext, fn: () => T): T;
  /** The context of the request running now (inside run), or null. */
  current(): (RequestContext & { paid: { idempotencyKey: string } | null }) | null;
  /** Report the merchant's HTTP status for a header this guard obtained (0: no answer). Not 2xx is recorded once by Leeway. Never throws. */
  reportOutcome(o: { idempotencyKey: string; httpStatus: number }): Promise<Record<string, unknown> | null>;
  leeway: LeewayClient;
}
export function createX402Guard(o: GuardOptions): X402Guard;

/** The SDK module as imported (`import * as x402 from '@x402/fetch'`); only these members are used. */
export interface X402FetchModule {
  wrapFetchWithPayment(fetch: typeof globalThis.fetch, client: unknown): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  x402Client: new (...a: any[]) => any;
  x402HTTPClient: new (client: any) => any;
}
export interface X402AxiosModule {
  wrapAxiosWithPayment<T>(instance: T, client: unknown): T;
  x402Client: new (...a: any[]) => any;
  x402HTTPClient: new (client: any) => any;
}
/** An x402HTTPClient that can only pay through Leeway (no scheme, an aborting before-creation hook, the Leeway hook). */
export function leewayHttpClient(x402: { x402Client: new (...a: any[]) => any; x402HTTPClient: new (client: any) => any }, guard: Pick<X402Guard, 'hook'>): any;

type WithOptions = (ConnectOptions & Omit<GuardOptions, 'leeway'>) | (Omit<GuardOptions, 'leeway'> & { leeway: LeewayClient }) | { guard: X402Guard };
export type LeewayInit = RequestInit & { leeway?: { idempotencyKey?: string; approvalId?: string | null } };
export interface LeewayFetch {
  (input: RequestInfo | URL, init?: LeewayInit): Promise<Response>;
  guard: X402Guard;
  mode: 'remote' | 'local' | null;
  isolation: string | null;
  close(): Promise<void> | undefined;
}
/** @x402/fetch with Leeway as the only payer. */
export function withLeeway(fetch?: typeof globalThis.fetch, o?: WithOptions & { x402?: X402FetchModule }): Promise<LeewayFetch>;
/** @x402/axios with Leeway as the only payer. Per request: config.leeway = { idempotencyKey, approvalId }. */
export function withLeewayAxios<T extends { interceptors: any; getUri?: (c: any) => string }>(instance: T, o?: WithOptions & { x402?: X402AxiosModule }): Promise<T & { leeway: { guard: X402Guard; run: X402Guard['run']; mode: 'remote' | 'local' | null; isolation: string | null; close(): Promise<void> | undefined } }>;
