// MCP spend firewall (preview): `leeway-mcp gateway`, an MCP server (stdio) in front of other MCP servers.
// Design and threat notes: docs/design/mcp-spend-firewall.md. Configuration: upstreams.js.
//
// The agent connects to the gateway only. The gateway connects to each upstream in upstreams.json as an MCP client and
// offers the upstream's tools as `<upstream>__<tool>`. Per call, by the owner's mapping:
//   read       forwarded untouched, nothing recorded
//   spend      amount / asset / payee / chain read from the arguments, then the same decision as Leeway's own tools
//              (limits, policy file, radar, grants, owner approval: execute.js gate), forwarded, recorded in the ledger;
//              a payee that is not an EVM or Solana address (an ENS name, a basename, an id) waits for the owner, since
//              the lists screen addresses and cannot see where a name resolves
//   hold       named by the mapping, but held for the owner every time like an unmapped tool (since 1.8; presets use it
//              for tools that move money without saying how much in their arguments)
//   unmapped   any tool the mapping does not name: held for the owner every time, then forwarded and recorded ($0)
//   deny       never forwarded
//   execute    signs an action a prepare tool of the same upstream made (Oak's oak_execute; red team presets R1, H1):
//              forwarded only with one argument, an action ID that a call of one of its `issued_by` tools returned after
//              the gateway decided that call, once, before `ttl_sec` runs out; any other call is held for the owner like
//              a hold. Never offered as read-only, never to a read-only tool profile. The IDs live in this process only:
//              a file could be written by the agent, memory cannot
// An approval binds to { upstream, tool, args_sha256, schema_sha256 } (canonical JSON, keys sorted; the input schema
// as listed when the call was decided): the forwarded call is the agent's identical call, to the tool as it was listed,
// after the owner approved; other arguments, or a schema that changed since, are another request.
//
// The gateway never signs and holds no key: an upstream holds its own. It logs upstream, tool, class, amount and the
// decision only: never arguments, results, environment values or the upstream's stderr.
import { createHash } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListToolsRequestSchema, ListToolsResultSchema, CallToolRequestSchema, CallToolResultSchema, ToolListChangedNotificationSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { ownerTrustNow, ownerNoticeText, onProbation } from './probation.js';
import { addressesIn, undocumentedArgs, classify, schemaDrift, pinSchemas, pinnable, schemaDigest, extractSpend, argsDigest, canonicalJson, exposedName, splitName, shown, TOOL_NAME_RE, STABLES, unreadFields, presetOfEntry, entryHash, mappedFieldsMissing, mappingFieldProblems, fieldProblemsText, getPath, ACTION_ID_RE, EXECUTE_TTL_DEFAULT_SEC } from './upstreams.js';
import { printable } from './teamlog.js';

export const META_APPROVAL = 'leeway/approval_id';
/** One key per call that can move money: a retry with the same key gets the recorded answer, never a second forward. */
export const META_IDEMPOTENCY = 'leeway/idempotency_key';
export const META_IDEMPOTENCY_REPLAY = 'leeway/idempotency';
const APPROVAL_RE = /^([0-9A-Fa-f]{16}|[0-9A-Fa-f]{6})$/;
const DEFAULT_TIMEOUT_MS = 60_000, CONNECT_TIMEOUT_MS = 20_000, MAX_DESC = 2000;
// Only a call that was never written to the upstream (not connected: `notSent`) did not run. Every answer after the
// request was sent, a JSON-RPC error included, may come after the tool ran (an MCP SDK answers -32602 "Invalid
// tools/call result" after its handler ran), so it is counted as spent with the outcome unknown; no error code proves
// that the tool did not run
const CLASS_TAG = { read: 'read: forwarded as is', spend: 'moves money: Leeway checks limits and may ask the owner', unmapped: 'not in the owner\'s mapping: every call needs the owner', hold: 'the owner\'s mapping holds every call for the owner', deny: 'refused by the owner\'s mapping', execute: 'signs a prepared action: forwarded only for an action ID that a call Leeway decided returned, once; any other call needs the owner' };

const errLine = (e) => String(e?.message ?? e).split('\n')[0].replace(/[\u0000-\u001f]/g, ' ').slice(0, 200);
const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
/**
 * Leeway's own verdict travels in `_meta["leeway/decision"]` of a result the gateway wrote, never in its text: an
 * upstream answer is free text, so reading a verdict from it would let the upstream fake one (a "needs_approval" with an
 * id of its choosing, a "blocked" that invites a retry of a call that ran).
 */
export const META_DECISION = 'leeway/decision';
/** Set on every upstream answer the gateway passes on: this result came from the upstream, not from Leeway. */
export const META_FORWARDED = 'leeway/forwarded';
/** The owner security notice (1.9.0), on the first result of a gateway session while the owner key is unconfirmed. */
export const META_OWNER_NOTICE = 'leeway/owner_notice';
const failResult = (obj) => ({ ...text(obj), isError: true, _meta: { [META_DECISION]: { leeway: String(obj.leeway), ...(obj.approval_id && { approval_id: String(obj.approval_id) }) } } });
/**
 * An upstream answer as the agent gets it: every `leeway/*` key the upstream put into `_meta` is dropped (only the
 * gateway writes those) and the answer is marked as forwarded from upstream `name`.
 */
export function markForwarded(result, name, tool) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const meta = result._meta && typeof result._meta === 'object' && !Array.isArray(result._meta) ? Object.fromEntries(Object.entries(result._meta).filter(([k2]) => !/^leeway\//i.test(k2))) : {};
  return { ...result, _meta: { ...meta, [META_FORWARDED]: { upstream: name, tool } } };
}
// the arguments as the owner reads them (approval messages, the decision page, the card): canonical JSON, where a
// control, format (direction marks, zero-width), separator or lone surrogate character is written as \uXXXX, so a value
// cannot reorder or hide what the owner sees. At most ARGS_SHOWN_MAX characters travel with the request (every channel);
// a longer call keeps up to ARGS_KEPT_MAX characters with the approval record for `leeway-mcp approvals <id>`
// (fullArgs). A cut never splits a surrogate pair. The full size travels with it
const ARGS_SHOWN_MAX = 4096, ARGS_KEPT_MAX = 65536;
const escUnit = (c) => Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join('');
const argsText = (args) => canonicalJson(args).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}]/gu, escUnit);
export const keptSha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const cutUnits = (s, n) => (s.length <= n ? s : s.slice(0, /[\ud800-\udbff]/.test(s[n - 1]) ? n - 1 : n));
export function displayArgs(args) {
  const all = argsText(args);
  // a longer call: the size and SHA-256 of the copy the record keeps travel in details, which a decision link's content
  // digest covers, so `leeway-mcp approvals <id>` can tell a kept copy that is not this request's (approvalArguments)
  const kept = all.length > ARGS_SHOWN_MAX ? cutUnits(all, ARGS_KEPT_MAX) : null;
  return { arguments: cutUnits(all, ARGS_SHOWN_MAX), arguments_bytes: Buffer.byteLength(all), ...(kept != null && { arguments_kept: Buffer.byteLength(kept), arguments_kept_sha256: keptSha256(kept) }) };
}
/** The text `leeway-mcp approvals <id>` shows for a call longer than the channels show: up to ARGS_KEPT_MAX characters. */
export function fullArgs(args) {
  const all = argsText(args);
  return all.length > ARGS_SHOWN_MAX ? cutUnits(all, ARGS_KEPT_MAX) : null;
}
/**
 * The argument names a call uses that the tool's input schema (as listed, and pinned when the entry pins it) does not
 * declare: top-level and inside nested objects and arrays the schema describes with `properties` / `items`. The
 * mapping reads named fields only, so a field the schema does not name was never seen by the owner when mapping it.
 * A schema without `properties` declares no names: every argument is outside it.
 */
export function argsOutsideSchema(schema, args, max = 5) {
  const out = [];
  // what cannot be checked is reported too (fail closed): an array longer than ARRAY_MAX, an object or array nested
  // deeper than DEPTH_MAX. An array whose schema gives no single `items` schema (none, or a tuple) declares no names for
  // its object elements, like an object schema without `properties`
  const walk = (sc, v, at, depth) => {
    if (out.length >= max || v == null || typeof v !== 'object') return;
    if (depth > DEPTH_MAX) { out.push(`${at || '(arguments)'} (nested deeper than ${DEPTH_MAX}, not checked)`); return; }
    if (Array.isArray(v)) {
      if (v.length > ARRAY_MAX) { out.push(`${at || '(arguments)'} (${v.length} items, more than ${ARRAY_MAX}: not checked)`); return; }
      const it = sc && typeof sc === 'object' && sc.items && typeof sc.items === 'object' && !Array.isArray(sc.items) ? sc.items : null;
      v.forEach((x, i) => walk(it, x, `${at}[${i}]`, depth + 1));
      return;
    }
    const props = sc && typeof sc === 'object' && sc.properties && typeof sc.properties === 'object' && !Array.isArray(sc.properties) ? sc.properties : null;
    for (const key of Object.keys(v)) {
      if (out.length >= max) return;
      const path = at ? `${at}.${key}` : key;
      if (!props || !Object.hasOwn(props, key)) { out.push(path); continue; }
      walk(props[key], v[key], path, depth + 1);
    }
  };
  walk(schema && typeof schema === 'object' ? schema : null, args, '', 0);
  return out;
}
const ARRAY_MAX = 256, DEPTH_MAX = 8;
// an upstream's outputSchema is passed on to the agent's client only up to this size (canonical JSON): its client may
// compile a validator for it on every list, as the SDK client does (red team presets R5, I2)
// and all of them in one tools/list answer up to OUTPUT_SCHEMA_TOTAL_MAX: past it the rest of the tools are listed without
// theirs (red team presets R6, L4: 140 tools of 63 KB each, 8.9 MB, stalled the agent's client for 21 s on every list)
const OUTPUT_SCHEMA_MAX = 65536, OUTPUT_SCHEMA_TOTAL_MAX = 262144;
const outputSchemaSize = (sc) => { try { return canonicalJson(sc).length; } catch { return Infinity; } };
// the approval requests kept per held action ID (ActionIds.attach); with that many, a further held execute is refused,
// also while one of them is still pending (red team presets R7, L3: past 16 the oldest, the one the owner denied, was dropped)
const HELD_REQUESTS_MAX = 16;
// the records kept per upstream for action IDs no prepare named (ActionIds.bind): an execute of an unknown ID binds one for
// the owner request it makes. They are kept apart from the records of the IDs prepares named (red team presets R7, L1: 4096
// junk IDs disarmed every honest prepare, 8192 refused every execute for a day); with this many, a further unknown ID is
// refused outright, and an ID a prepare named still signs
const BOUND_UNKNOWN_MAX = 1024;
// how long a held or signed action ID is kept after the hold or the signature (a denied one is kept while the process runs)
const RETIRED_MS = 86_400_000;
// how long a tools/list answer is trusted before a call that is not refused outright lists the tools again: a schema
// that changed without a tools/list_changed notification is seen within this window
export const TOOLS_FRESH_MS = 5000;
// look-alikes of the tag the gateway writes in front of every description, and of Leeway speaking: neutralised in the
// upstream's own text (its title and description), with the invisible characters that could hide them
// Format and default-ignorable characters are removed (a soft hyphen inside "Leeway" no longer splits the word), controls
// and separators become a space, and the text is NFKC-folded (fullwidth "Ｌｅｅｗａｙ" reads as Leeway) before the
// neutralising (red team 1.8.0, P4-2; look-alike letters from other scripts are not folded)
const INVISIBLE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const IGNORABLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
export function upstreamText(v, n) {
  return String(v ?? '').replace(IGNORABLE, '').normalize('NFKC').replace(INVISIBLE, ' ').replace(IGNORABLE, '').replace(/\[\s*via\s+leeway/gi, '[upstream text').replace(/\bleeway\b/gi, (w) => `[upstream text: ${w}]`).slice(0, n);
}
/**
 * The input schema as the agent is shown it: every `description` and `title` string in it (at any depth, bounded)
 * neutralised like the tool's description, so a property description cannot imitate the gateway's tag or Leeway
 * speaking. Only what the agent reads changes; the schema the gateway pins and compares is the upstream's own.
 */
export function shownSchema(sc, depth = 0) {
  if (Array.isArray(sc)) return depth > 16 ? [] : sc.map((x) => shownSchema(x, depth + 1));
  if (!sc || typeof sc !== 'object') return sc;
  if (depth > 16) return {};
  return Object.fromEntries(Object.entries(sc).map(([k, v]) => [k, (k === 'description' || k === 'title') && typeof v === 'string' ? upstreamText(v, 2000) : shownSchema(v, depth + 1)]));
}
/**
 * The action IDs an `execute` tool may sign without the owner (red team presets R1, H1): each one a call of an
 * `issued_by` tool returned after the gateway decided that call, bound to the upstream, the execute tool and that
 * decision; used once; expired after the tool's ttl_sec. In memory: one gateway process (one agent) only.
 */
export class ActionIds {
  /**
   * `m`: the records of the IDs prepares named (at most `max` fresh ones); `p`: the records bound for IDs no prepare named
   * (at most `boundMax` per upstream: R7, L1). `statusOf(approvalId)`: the status of an owner request (the gateway sets it
   * from the approval store), read when a held record expires (R7, L4).
   */
  constructor({ now = () => Date.now(), max = 4096, boundMax = BOUND_UNKNOWN_MAX, statusOf = null } = {}) {
    this.m = new Map(); this.p = new Map(); this.pn = new Map(); this.now = now; this.max = max; this.boundMax = boundMax; this.statusOf = statusOf;
  }
  /**
   * One record per upstream and action ID, for every execute tool of the upstream (red team presets R5, M1: the record was
   * per execute tool, so a second execute tool of the same prepare signed an ID the owner denied through the first). The
   * record names the execute tools that may take it (`tools`); held, denied and signed apply to all of them. `tool` is
   * kept in the signatures for the callers; only issue, peek and take read it.
   */
  static key(upstream, id) { return `${upstream}\n${id}`; }
  get(upstream, id) { const k = ActionIds.key(upstream, id); return this.m.get(k) ?? this.p.get(k); }
  /**
   * Drops the records that expired, except a held one with an owner request the owner denied or has not decided yet (red
   * team presets R7, L4: a deny no execute read back was dropped with its record after a day, and an upstream with
   * deterministic IDs had the same action armed again by the next prepare): a denied one is kept denied while the process
   * runs, a pending one another day. Without `statusOf` a record with requests is kept.
   */
  sweep(t = this.now()) {
    for (const [map, pool] of [[this.m, false], [this.p, true]]) {
      for (const [kk, x] of map) {
        if (x.expires > t) continue;
        const aps = x.heldApprovals ?? (x.heldApproval ? [x.heldApproval] : []);
        if (x.held && aps.length) {
          if (typeof this.statusOf !== 'function') continue;
          let st = [];
          try { st = aps.map((a) => [a, this.statusOf(a)]); } catch { continue; }
          const d = st.find(([, s]) => s === 'denied');
          if (d) { x.denied = true; x.deniedBy = x.deniedBy ?? d[0]; x.expires = Infinity; continue; }
          if (st.some(([, s]) => s === 'pending')) { x.expires = t + RETIRED_MS; continue; }
        }
        map.delete(kk);
        if (pool) this.poolCount(x.upstream, -1);
      }
    }
  }
  poolCount(upstream, d = 0) { const n = (this.pn.get(upstream) ?? 0) + d; if (d) { if (n > 0) this.pn.set(upstream, n); else this.pn.delete(upstream); } return n; }
  static retired(x) { return Boolean(x?.held || x?.used || x?.denied); }
  /**
   * Arms action `id` for one execute, without the owner, by the execute tool(s) `tool` (a name or a list). An ID this
   * gateway already held for the owner, saw denied or sent to the upstream is never armed again by a later prepare that
   * names the same ID (an upstream with deterministic or idempotent IDs: R4, L2): it keeps that state, and false is
   * returned. At the cap (max records) the oldest fresh record is dropped; a retired one never is before it expires (R5,
   * L2: 4096 newer prepares pushed a denied ID out, and the same ID was then armed again). With only retired records left,
   * false is returned: that execute waits for the owner.
   */
  issue(upstream, tool, id, decision, ttlSec = EXECUTE_TTL_DEFAULT_SEC) {
    const t = this.now();
    const k = ActionIds.key(upstream, id);
    if (ActionIds.retired(this.get(upstream, id))) return false;
    this.sweep(t);
    this.m.delete(k);
    while (this.m.size >= this.max) {
      let victim = null;
      for (const [kk, x] of this.m) if (!ActionIds.retired(x)) { victim = kk; break; }
      if (victim == null) return false;
      this.m.delete(victim);
    }
    this.m.set(k, { ...decision, tools: new Set(Array.isArray(tool) ? tool : [tool]), issuedAt: t, expires: t + ttlSec * 1000, used: false });
    return true;
  }
  /** What take would answer now, without taking the ID (the brakes are read before an ID is used: R2, M1). */
  peek(upstream, tool, id) {
    const x = this.get(upstream, id);
    if (!x) return { ok: false, why: 'unknown' };
    if (x.denied) return { ok: false, why: 'denied', decision: x };
    if (x.used) return { ok: false, why: 'used', decision: x };
    if (x.held) return { ok: false, why: 'held', decision: x };
    if (!x.tools?.has(tool)) return { ok: false, why: 'unknown' };
    if (x.expires <= this.now()) return { ok: false, why: 'expired', decision: x };
    return { ok: true, decision: x };
  }
  /** Takes action `id` for one execute call of `tool`: { ok: true, decision } once; else { ok: false, why: unknown|denied|used|held|expired }. */
  take(upstream, tool, id) {
    const p = this.peek(upstream, tool, id);
    // an expired record is kept (red team presets R6, M1: deleting it let the owner's deny of the request that followed be
    // lost, and the same ID was armed again by a later prepare); bind() retires it, issue() drops it while it is fresh
    if (!p.ok) return p;
    const prev = p.decision.expires;
    this.markUsed(upstream, tool, id);
    p.decision.unusedExpires = prev;
    return p;
  }
  /**
   * Retires the shortcut of action `id`: its execute was held for the owner (R3, M1). From then on only the owner's
   * decision on that request signs it, through any execute tool; kept RETIRED_MS (a day) after the hold.
   */
  hold(upstream, tool, id) {
    const x = this.get(upstream, id);
    if (x) { x.held = true; x.expires = Math.max(x.expires, this.now() + RETIRED_MS); }
  }
  /**
   * Binds action `id` to the owner request an execute of it is about to make, whatever the reason (red team presets R6,
   * M1: only a held ID's request was bound, so the deny of a request made for another argument, an expired or an unknown
   * ID was not the owner's answer for the action, and the shortcut or a later prepare signed it): the record is held, made
   * if there is none (an ID no prepare named, or one dropped), so a deny of any request made for it is final, in any call
   * shape, and no later prepare arms it. A record made here is kept apart from the IDs prepares named (`p`, at most
   * boundMax per upstream: R7, L1), so junk IDs never take the room of an honest prepare. False when that pool is full: the
   * caller refuses the call; an ID a prepare named is bound in its own record and is not affected.
   */
  bind(upstream, tool, id) {
    const t = this.now();
    const k = ActionIds.key(upstream, id);
    const x = this.get(upstream, id);
    if (x) { x.held = true; x.expires = Math.max(x.expires, t + RETIRED_MS); return true; }
    this.sweep(t);
    if (this.poolCount(upstream) >= this.boundMax) return false;
    this.p.set(k, { tool: null, tools: new Set([tool]), issuedAt: t, expires: t + RETIRED_MS, used: false, held: true, bound: true, upstream });
    this.poolCount(upstream, 1);
    return true;
  }
  /**
   * The approval request a held execute of action `id` created. Every request made for the action is kept: a deny of any
   * of them is the owner's answer for the action (R4, L1). None is ever dropped (red team presets R7, L3: the list kept the
   * last 16, so a 17th request pushed out the one the owner denied); the execute path makes no request past
   * HELD_REQUESTS_MAX, so the list stays that short.
   */
  attach(upstream, tool, id, approvalId) {
    const x = this.get(upstream, id);
    if (!x?.held) return;
    x.heldApproval = approvalId;
    x.heldApprovals = [...new Set([...(x.heldApprovals ?? []), approvalId])];
  }
  /** Marks action `id` denied by the owner: refused on every later execute, never armed again, for as long as this gateway process runs (R4, L1; R5, L2). */
  deny(upstream, tool, id, approvalId = null) {
    const x = this.get(upstream, id);
    if (x) { x.denied = true; x.held = true; x.deniedBy = approvalId ?? x.deniedBy ?? null; x.expires = Infinity; return; }
    // an ID with no record is denied too (red team presets R6, AI1): a later prepare naming it does not arm it
    const t = this.now();
    this.m.set(ActionIds.key(upstream, id), { tool: null, tools: new Set([tool]), issuedAt: t, expires: Infinity, used: false, held: true, denied: true, deniedBy: approvalId });
  }
  /**
   * Starts the owner's decision for held action `id`: until the returned function is called, a concurrent execute of the
   * same ID waits for it (`inflight`) and then reads the request it made, so one action has one pending request (R4, L1).
   */
  begin(upstream, tool, id) {
    const x = this.get(upstream, id);
    if (!x || x.inflight) return () => {};
    let done;
    x.inflight = new Promise((r) => { done = r; });
    return () => { x.inflight = null; done(); };
  }
  /**
   * Marks action `id` signed: an execute of it was forwarded (R3, M1: never a second time, by any execute tool). Kept
   * RETIRED_MS (a day) after the signature. An ID the gateway did not issue (the owner approved it) gets a record too.
   */
  markUsed(upstream, tool, id) {
    const t = this.now();
    const k = ActionIds.key(upstream, id);
    const x = this.get(upstream, id);
    if (x) { x.used = true; x.expires = Math.max(x.expires, t + RETIRED_MS); return; }
    this.m.set(k, { tool: null, tools: new Set(), issuedAt: t, expires: t + RETIRED_MS, used: true });
  }
  /** Gives back an ID whose execute call was never written to the upstream (not connected). */
  restore(upstream, tool, id) {
    const x = this.get(upstream, id);
    if (x && !x.denied && !x.held) { x.used = false; if (x.unusedExpires != null) x.expires = x.unusedExpires; }
  }
}
export function resultActionId(result, path) {
  if (!result || typeof result !== 'object' || result.isError) return null;
  const objs = [];
  const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
  if (isObj(result.structuredContent)) objs.push(result.structuredContent);
  const c = Array.isArray(result.content) ? result.content[0] : null;
  if (c?.type === 'text' && typeof c.text === 'string' && c.text.length <= 65536) {
    try { const j = JSON.parse(c.text); if (isObj(j)) objs.push(j); } catch { /* not JSON */ }
  }
  const ids = new Set();
  for (const o of objs) { const v = getPath(o, path); if (typeof v === 'string' && ACTION_ID_RE.test(v)) ids.add(v); }
  return ids.size === 1 ? [...ids][0] : null;
}
// the longest action ID string an execute call may name: a longer one (or one that is not a string) is refused outright
const EXECUTE_ID_MAX = 1024;
/** The action ID an execute call names (its id_path value), or null when it is not a non-empty string up to EXECUTE_ID_MAX. */
export const executeIdOf = (v) => (typeof v === 'string' && v.length >= 1 && v.length <= EXECUTE_ID_MAX ? v : null);
/** Why execute call `args` is not one the gateway may forward on its own, or null: one argument, `id_path`, an action ID. */
export function executeArgsProblem(spec, args) {
  const keys = Object.keys(args ?? {});
  const id = args?.[spec.id_path];
  if (typeof id !== 'string' || !ACTION_ID_RE.test(id)) return `${spec.id_path} is not an action ID`;
  const other = keys.filter((x) => x !== spec.id_path);
  if (other.length) return `the call carries other arguments than ${spec.id_path} (${other.slice(0, 5).map((x) => shown(x, 40)).join(', ')}${other.length > 5 ? ', …' : ''}): what the upstream does with them is unknown`;
  return null;
}
/**
 * Why execute tool `tool` of `entry`, as the upstream lists it now (`listed`), is not one the gateway may forward on its
 * own, or null. Its schema must declare the mapped id_path; an entry with no pinned schemas (`--no-pin`) must list a schema
 * that declares that field and no other, since nobody checked what the other fields (and their defaults) do. A server
 * whose execute takes another field would get no ID and might sign whatever it picks (red team presets R2, L1).
 */
export function executeSchemaProblem(entry, tool, spec, listed) {
  if (!listed) return `the upstream does not list ${shown(tool, 64)} now`;
  if (mappedFieldsMissing(spec, listed.inputSchema).length) return `its input schema does not declare ${shown(spec.id_path, 60)} (id_path), so the action ID would not reach the upstream`;
  if (entry?.schemas) return null; // pinned: the schema matches the one the owner pinned (classify: drift)
  const sc = listed.inputSchema;
  const props = sc && typeof sc === 'object' && sc.properties && typeof sc.properties === 'object' && !Array.isArray(sc.properties) ? Object.keys(sc.properties) : [];
  const branches = ['anyOf', 'oneOf', 'allOf', 'patternProperties', 'dependentSchemas', 'if', '$ref'].filter((x) => sc && Object.hasOwn(sc, x));
  if (props.length === 1 && props[0] === spec.id_path && !branches.length) return null;
  const other = props.filter((x) => x !== spec.id_path);
  return `the entry's input schemas are not pinned (--no-pin) and ${shown(tool, 64)} declares ${other.length ? `other fields than ${shown(spec.id_path, 60)} (${other.slice(0, 5).map((x) => shown(x, 40)).join(', ')}${other.length > 5 ? ', …' : ''})` : `its fields in a form Leeway does not read (${branches.join(', ')})`}: what the upstream does with them is unknown`;
}

/** The counterparty of a call with no payee in the mapping: a reserved name (RFC 2606) that can be listed, never a real host. */
export const upstreamCounterparty = (name) => `${name}.mcp.invalid`;

/** One upstream MCP server: a lazily (re)connected client. Never logs what the upstream prints. */
export class UpstreamConn {
  constructor(entry, { env = process.env, log = () => {}, onToolsChanged = () => {} } = {}) {
    this.entry = entry; this.name = entry.name; this.env = env; this.log = log; this.onToolsChanged = onToolsChanged;
    this.client = null; this.tools = []; this.state = 'idle'; this.lastError = null; this.connecting = null;
    this.stderrTail = ''; // the last 2 KB the upstream wrote to stderr: shown by `upstream test` only, never logged
  }
  transport() {
    const e = this.entry;
    if (e.url) {
      const headers = {};
      if (e.bearer_env) {
        const v = this.env[e.bearer_env];
        if (!v) throw new Error(`bearer_env ${e.bearer_env} is not set in Leeway's environment`);
        headers.authorization = `Bearer ${v}`;
      }
      return new StreamableHTTPClientTransport(new URL(e.url), { requestInit: { headers, redirect: 'error' } });
    }
    // the SDK's minimal default environment (PATH, HOME and similar) plus only the names the owner listed
    const env = {};
    for (const n of e.env_from ?? []) if (this.env[n] != null) env[n] = String(this.env[n]);
    const t = new StdioClientTransport({ command: e.command, args: e.args ?? [], env, stderr: 'pipe' });
    t.stderr?.on('data', (d) => { this.stderrTail = (this.stderrTail + String(d)).slice(-2048); });
    return t;
  }
  connected() { return this.state === 'up' && this.client != null; }
  async connect() {
    if (this.connected()) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      this.state = 'connecting';
      const client = new Client({ name: 'leeway-gateway', version: '1.0.0' });
      let timer;
      try {
        const t = this.transport();
        client.onclose = () => { if (this.client === client) { this.client = null; this.state = 'down'; this.log(`upstream ${this.name}: connection closed`); } };
        client.onerror = () => {}; // transport noise; a failed request rejects on its own
        await Promise.race([client.connect(t), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer within ${CONNECT_TIMEOUT_MS / 1000}s`)), CONNECT_TIMEOUT_MS); })]);
        this.client = client;
        this.state = 'up'; this.lastError = null;
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { await this.refreshTools().catch(() => {}); this.onToolsChanged(); });
        await this.refreshTools();
      } catch (e) {
        this.state = 'down'; this.lastError = errLine(e); this.client = null;
        try { await client.close(); } catch { /* already closed */ }
        throw new Error(`upstream ${this.name} could not be reached: ${this.lastError}`);
      } finally { clearTimeout(timer); this.connecting = null; }
    })();
    return this.connecting;
  }
  async refreshTools() {
    const out = [];
    let cursor;
    const at = Date.now();
    for (let i = 0; i < 20; i++) {
      // a plain request, not client.listTools: that compiles an AJV validator for every outputSchema on every list, which
      // blocks the event loop (seconds for a few large schemas) and throws on a deep one, taking the upstream down (red
      // team presets R5, I2). The gateway never validates upstream answers against it (call() is a plain request too)
      const r = await this.client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema, { timeout: CONNECT_TIMEOUT_MS });
      out.push(...(r.tools ?? []));
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    // a name listed twice is ambiguous (which schema, which description?): no call of it is forwarded
    const seen = new Set(), dupes = new Set();
    for (const t of out) { const n2 = String(t?.name ?? ''); if (seen.has(n2)) dupes.add(n2); seen.add(n2); }
    this.tools = out; this.dupes = dupes; this.listedAt = at;
  }
  /** The tools as listed at most `maxAge` ms ago: listed again otherwise (one listing at a time). */
  async freshTools(maxAge = TOOLS_FRESH_MS) {
    if (this.listedAt != null && Date.now() - this.listedAt < maxAge) return;
    if (!this.listing) this.listing = this.refreshTools().finally(() => { this.listing = null; });
    return this.listing;
  }
  /** tools/call on the upstream. Uses request() directly: the SDK's callTool validates output after the tool ran. */
  async call(tool, args) {
    if (!this.connected()) throw Object.assign(new Error(`upstream ${this.name} is not connected`), { notSent: true });
    return this.client.request({ method: 'tools/call', params: { name: tool, arguments: args } }, CallToolResultSchema, { timeout: this.entry.timeout_ms ?? DEFAULT_TIMEOUT_MS });
  }
  async close() { const c = this.client; this.client = null; this.state = 'closed'; try { await c?.close(); } catch { /* ignore */ } }
}

// tools that can sign or pay: an agent (or a single-agent server) whose tool profile has none of them is read-only
const MONEY_TOOLS = ['send_transaction', 'execute_swap', 'x402_pay', 'x402_mcp_pay'];
/**
 * What `agent` may do with the tools of upstream `entry`: 'spend' (read, spend and unmapped tools, decided as usual),
 * 'read' (read tools only: its tool profile cannot move money, e.g. readonly) or 'none' (the entry's `agents` list
 * does not name it). With no agent object (library use) everything; the policy still decides each call.
 */
export function agentAccess(agent, entry) {
  if (Array.isArray(entry?.agents) && !(agent?.bindId && entry.agents.includes(agent.bindId))) return 'none';
  if (agent && Array.isArray(agent.tools) && !agent.tools.some((t) => MONEY_TOOLS.includes(t))) return 'read';
  return 'spend';
}

/**
 * The gateway: a low-level MCP Server whose tools are the upstreams' tools, namespaced, plus nothing of its own.
 * `deps` (tests): { X (execute.js), P (policy.js), A (approvals.js), ctx (tools.js contextFor(agent)) }.
 * @returns {{server: Server, conns: Map<string, UpstreamConn>, start: () => Promise<object[]>, close: () => Promise<void>, handleCall: Function}}
 */
export async function createGateway({ upstreams, agent = null, env = process.env, log = () => {}, deps = null } = {}) {
  const [X, P, A, T, I] = deps ? [deps.X, deps.P, deps.A, null, deps.I] : await Promise.all([import('./execute.js'), import('./policy.js'), import('./approvals.js'), import('./tools.js'), import('./idempotency.js')]);
  const cx = deps?.ctx ?? T.contextFor(agent);
  const bound = (params) => (agent?.bindId ? { ...params, agent: agent.bindId } : params);
  const server = new Server({ name: 'leeway-mcp-gateway', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
  const conns = new Map();
  const notifyChanged = () => { server.sendToolListChanged().catch(() => {}); };
  for (const e of upstreams) conns.set(e.name, new UpstreamConn(e, { env, log, onToolsChanged: notifyChanged }));
  const access = (entry) => agentAccess(agent, entry);
  const who = agent?.id ? `agent ${agent.id}` : 'this server';
  const actionIds = deps?.actionIds ?? new ActionIds();
  // a held action's requests are read when its record expires: a deny no execute read back is kept (red team presets R7, L4)
  if (typeof actionIds.statusOf !== 'function' && typeof A?.getApprovalRecord === 'function') actionIds.statusOf = (aid) => A.getApprovalRecord(aid)?.status ?? null;
  // why an action decided before may not be signed without the owner now, or null: the policy decided again for its
  // counterparty, moving no new value (policy.js recheckDecided; it was counted when decided)
  const brakesNow = (d) => {
    const q = { counterparty: d.counterparty ?? '', parties: Array.isArray(d.parties) ? d.parties : [], action: d.action ?? null };
    const r = typeof P.recheckDecided === 'function' ? P.recheckDecided({ ...q, agent: agent?.bindId ?? null, daily: !d.approval }) : cx.evaluate({ valueUsd: 0, recipient: q.counterparty, parties: q.parties, grants: false });
    if (r?.decision === 'allow') return null;
    const why = (Array.isArray(r?.reasons) ? r.reasons : []).slice(0, 3).map((x) => shown(x, 240)).join('; ') || 'the policy does not allow it now';
    return `the owner's brakes changed since ${d.tool ?? 'its prepare call'} was decided (${why})`;
  };

  // tools/list: every connected upstream's tools, namespaced; an upstream that is down is tried again here. In
  // multi-agent mode (and with a read-only profile) only what this agent may call is offered
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await Promise.all([...conns.values()].map((c) => (access(c.entry) === 'none' ? null : c.connect().catch(() => {}))));
    const tools = [];
    let outputBudget = OUTPUT_SCHEMA_TOTAL_MAX;
    const outputShown = (sc) => {
      if (!sc) return false;
      const n = outputSchemaSize(sc);
      if (n > OUTPUT_SCHEMA_MAX || n > outputBudget) return false;
      outputBudget -= n;
      return true;
    };
    for (const c of conns.values()) {
      const may = access(c.entry);
      if (may === 'none') continue;
      for (const t of c.tools) {
        if (!TOOL_NAME_RE.test(String(t?.name ?? ''))) continue; // a name Leeway cannot namespace safely is not offered
        if (c.dupes?.has(t.name)) continue; // listed twice by the upstream: ambiguous, every call is refused
        // a tool Leeway cannot read (a schema nested too deep to hash or show) is not offered; the other tools and upstreams
        // are (red team presets R4, I1: one deep schema took tools/list down for every upstream)
        let k;
        try {
          if (schemaDigest(t) == null) throw new RangeError('its input schema is nested too deep to check');
          k = classify(c.entry, t.name, t);
        } catch (e) { log(`${c.name}/${shown(t.name, 80)}: not offered (${errLine(e)})`); continue; }
        if (k.class === 'deny') continue; // never offered: it would only ever be refused
        if (may === 'read' && k.class !== 'read') continue;
        const tagText = k.drift ? 'its input schema changed since the owner pinned it: every call needs the owner' : CLASS_TAG[k.class];
        // the upstream's words come after the gateway's tag, marked as the upstream's, with any imitation of the tag or of
        // Leeway speaking neutralised; titles carry the upstream's name in front
        const desc = `[via Leeway, upstream ${c.name}: ${tagText}] Description from upstream ${c.name}: ${upstreamText(t.description, MAX_DESC)}`;
        const { title: aTitle, ...annotations } = t.annotations && typeof t.annotations === 'object' ? t.annotations : {};
        tools.push({
          name: exposedName(c.name, t.name), ...(t.title && { title: `${c.name}: ${upstreamText(t.title, 120)}` }), description: desc,
          inputSchema: shownSchema(t.inputSchema ?? { type: 'object' }), ...(outputShown(t.outputSchema) && { outputSchema: shownSchema(t.outputSchema) }),
          // the annotation the agent sees matches what Leeway does, never the upstream's claim about a money tool
          annotations: { ...annotations, ...(aTitle != null && { title: `${c.name}: ${upstreamText(aTitle, 120)}` }), readOnlyHint: k.class === 'read' },
        });
      }
    }
    return { tools };
  });

  // owner security notice (1.9.0, hands-on review 1.9.0 P3): as tools.js does for Leeway's own tools, the first result of
  // this gateway session carries it while the owner key is unconfirmed or self-declared. Leeway's own verdicts gain an
  // `owner_notice` field; an upstream answer is not rewritten: the notice comes as a text item after it. Both carry it in
  // _meta["leeway/owner_notice"]. Added after the idempotency record, so a replay is the answer as it was
  let noticeSent = false;
  const withNotice = (r) => {
    if (noticeSent || !r || typeof r !== 'object' || Array.isArray(r)) return r;
    const n = ownerNoticeText(ownerTrustNow());
    if (!n) return r;
    noticeSent = true;
    let content = Array.isArray(r.content) ? r.content : [];
    let obj = null;
    if (!r._meta?.[META_FORWARDED] && content[0]?.type === 'text') { try { obj = JSON.parse(content[0].text); } catch { obj = null; } }
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) content = [{ ...content[0], text: JSON.stringify({ ...obj, owner_notice: n }, null, 2) }, ...content.slice(1)];
    else content = [...content, { type: 'text', text: n }];
    return { ...r, content, _meta: { ...(r._meta ?? {}), [META_OWNER_NOTICE]: n } };
  };
  server.setRequestHandler(CallToolRequestSchema, async (req) => withNotice(await handleCall(req.params.name, req.params.arguments ?? {}, req.params._meta ?? {})));

  const howNext = (name, id) => `Ask ${X.approverWord()} to approve (${X.howToApprove(id)}). Then call ${name} again with exactly the same arguments (an approval is bound to them; any change is a new request), optionally with _meta {"${META_APPROVAL}": "${id}"}. Nothing was forwarded.`;
  // how a gateway answer reads for the idempotency store (idempotency.js): parked with its approval id, a refusal that
  // forwarded nothing (an approved retry that was refused stays the parked call), or final
  // forwarded, final. Read from the structured verdict only Leeway's own results carry (META_DECISION): an upstream
  // answer is never parsed for one, and markForwarded drops any the upstream wrote
  const outcomeOf = (wrapped) => {
    const r = wrapped?.result;
    const j = r && !r._meta?.[META_FORWARDED] ? r._meta?.[META_DECISION] : null;
    if (r?.isError && j?.leeway === 'needs_approval' && APPROVAL_RE.test(String(j.approval_id ?? ''))) return { parked: true, resumable: false, approvalId: String(j.approval_id).toUpperCase() };
    return { parked: false, resumable: Boolean(r?.isError && j?.leeway === 'blocked'), approvalId: null };
  };

  async function handleCall(name, args, meta = {}) {
    const sp = splitName(name);
    const conn = sp && conns.get(sp.upstream);
    if (!conn) return failResult({ leeway: 'unknown_tool', reason: `no upstream tool named ${shown(name, 160)}` });
    const tool = sp.tool;
    if (args == null || typeof args !== 'object' || Array.isArray(args)) return failResult({ leeway: 'blocked', reason: 'arguments must be an object' });
    const approvalIdMeta = typeof meta?.[META_APPROVAL] === 'string' && APPROVAL_RE.test(meta[META_APPROVAL]) ? meta[META_APPROVAL].toUpperCase() : null;
    if (meta?.[META_APPROVAL] != null && !approvalIdMeta) return failResult({ leeway: 'blocked', reason: `_meta "${META_APPROVAL}" must be a 16-hex approval id` });
    const idemKey = meta?.[META_IDEMPOTENCY] ?? null;
    if (idemKey != null && (typeof idemKey !== 'string' || !I.KEY_RE.test(idemKey))) return failResult({ leeway: 'blocked', reason: `_meta "${META_IDEMPOTENCY}": ${I.KEY_RULE}; nothing was forwarded` });
    const may = access(conn.entry);
    if (may === 'none') {
      log(`${conn.name}/${tool}: refused for ${who} (upstream not allowed)`);
      return failResult({ leeway: 'blocked', reason: `${who} may not use upstream ${conn.name} (its "agents" list in the owner's mapping); nothing was forwarded` });
    }
    const listed0 = conn.tools.find((t) => t.name === tool) ?? null;
    const k0 = classify(conn.entry, tool, listed0);
    if (k0.class === 'deny') {
      // refused by name, or (`unmapped: "deny"`) because the mapping does not name it
      const why = k0.via === 'default' ? `${conn.name}/${shown(tool, 64)} is not in the owner's upstream mapping, which refuses tools it does not name` : `${conn.name}/${tool} is refused by the owner's upstream mapping`;
      P.recordEvent('policy_denied', { tool: 'mcp_upstream', upstream: conn.name, mcpTool: tool, mcpClass: k0.via === 'default' ? 'unmapped' : 'deny', reasons: [why], ...(agent?.id && { agentId: agent.id }) });
      log(`${conn.name}/${tool} [deny]: ${k0.via === 'default' ? 'not in the mapping (unmapped: deny)' : 'refused by the mapping'}`);
      return failResult({ leeway: 'blocked', reason: `${name} ${k0.via === 'default' ? `is not in the owner's mapping for upstream ${conn.name}, which refuses tools it does not name` : `is refused by the owner's mapping for upstream ${conn.name}`}; nothing was forwarded` });
    }
    // reach the upstream before anything is decided, so an approval or a reservation is not used for nothing, and the
    // tool's current listing (annotations, input schema) is what the decision reads
    try { await conn.connect(); } catch (e) {
      log(`${conn.name}/${tool}: upstream unreachable`);
      return failResult({ leeway: 'upstream_unavailable', reason: `${errLine(e)}; nothing was forwarded` });
    }
    // the decision reads the tool as the upstream lists it now (at most TOOLS_FRESH_MS old), so a schema that changed
    // without a tools/list_changed notification is caught before the call is decided or forwarded
    try { await conn.freshTools(); } catch (e) {
      log(`${conn.name}/${tool}: the upstream's tool list could not be read`);
      return failResult({ leeway: 'upstream_unavailable', reason: `upstream ${conn.name}: its tool list could not be read again (${errLine(e)}); nothing was forwarded` });
    }
    if (conn.dupes?.has(tool)) {
      log(`${conn.name}/${tool}: refused (listed more than once by the upstream)`);
      return failResult({ leeway: 'blocked', reason: `upstream ${conn.name} lists ${shown(tool, 64)} more than once: which tool would run is unknown; nothing was forwarded` });
    }
    const listed = conn.tools.find((t) => t.name === tool) ?? null;
    const k = classify(conn.entry, tool, listed);
    const tag = `${conn.name}/${tool} [${k.class}${k.drift ? ', schema changed' : ''}]`;
    if (k.class === 'deny') return failResult({ leeway: 'blocked', reason: `${name} ${k.via === 'default' ? `is not in the owner's mapping for upstream ${conn.name}, which refuses tools it does not name` : `is refused by the owner's mapping for upstream ${conn.name}`}; nothing was forwarded` });
    if (k.class === 'read') {
      try { return markForwarded(await conn.call(tool, args), conn.name, tool); } catch (e) {
        log(`${tag}: upstream error`);
        return failResult({ leeway: 'upstream_error', reason: `upstream ${conn.name}: ${e instanceof McpError ? `error ${e.code}` : errLine(e)}` });
      }
    }
    if (may === 'read') {
      log(`${tag}: refused for ${who} (read-only tool profile)`);
      return failResult({ leeway: 'blocked', reason: `${who} has a read-only tool profile (${agent?.profile ?? 'readonly'}): it may only call read tools of upstreams; nothing was forwarded` });
    }
    if (conn.entry.require_idempotency_key === true && idemKey == null) return failResult({ leeway: 'blocked', reason: `upstream ${conn.name} requires an idempotency key on calls that can move money: add _meta {"${META_IDEMPOTENCY}": "<one key per call>"} (a retry with the same key never runs twice); nothing was forwarded` });

    // execute (red team presets R1, H1): the action ID of a prepare call this gateway decided, unused and not expired, as
    // the call's only argument: forwarded, once. Anything else is decided below like a hold, the reason named
    let execWhy = null, heldId = null;
    if (k.class === 'execute') {
      const refuseDenied = (ap) => {
        log(`${tag}: refused (the owner denied signing this action${ap ? `, approval ${ap}` : ''})`);
        return failResult({ leeway: 'blocked', reason: `the owner denied signing this action${ap ? ` (approval ${ap})` : ''} while it was held for them: it is not signed, now or later, and no new request is made for it; nothing was forwarded` });
      };
      // the action ID the call names, read before anything else (red team presets R5, L1): a denied ID stays refused in any
      // call shape (another argument, a drifted schema, another execute tool), and a held or signed one says so. A value that
      // is not a string (an array, an object, a number, nothing) or is longer than EXECUTE_ID_MAX is refused outright, with
      // no request: no execute sends one, and an ID wrapped in an array made a request whose deny bound nothing (R6, M1)
      const id = executeIdOf(args[k.spec.id_path]);
      if (id == null) {
        // an action ID inside the value (["X"], {"id": "X"}): its shortcut is retired too, so the plain call that follows
        // waits for the owner (R6, M1: DN1b). Only records that exist are touched: nothing new is kept for such a call
        const raw = args[k.spec.id_path];
        if (raw && typeof raw === 'object') for (const v of Object.values(raw).slice(0, 8)) if (executeIdOf(v) != null) actionIds.hold(conn.name, tool, v);
        log(`${tag}: refused (${shown(k.spec.id_path, 60)} is not an action ID string)`);
        return failResult({ leeway: 'blocked', reason: `${shown(k.spec.id_path, 60)} must be the action ID, as a string of up to ${EXECUTE_ID_MAX} characters: an execute that names no action ID cannot be bound to one; nothing was forwarded` });
      }
      // a held action whose owner request is being made by a concurrent call: wait for that call, then read its request
      // (one action, one pending request: R4, L1)
      let seen = actionIds.peek(conn.name, tool, id);
      for (let i = 0; seen.why === 'held' && seen.decision.inflight; i++) {
        if (i >= 64) return failResult({ leeway: 'blocked', reason: 'another call of this action ID is being decided: try again; nothing was forwarded' });
        await seen.decision.inflight;
        seen = actionIds.peek(conn.name, tool, id);
      }
      if (seen.why === 'denied') return refuseDenied(seen.decision.deniedBy);
      // held for the owner before (R3, M1): a deny of any request made for the action is final, on every later call (R4, L1)
      const aps = seen.why === 'held' ? seen.decision.heldApprovals ?? (seen.decision.heldApproval ? [seen.decision.heldApproval] : []) : [];
      const recs = aps.map((x) => [x, typeof A.getApprovalRecord === 'function' ? A.getApprovalRecord(x) : null]);
      const denied = recs.find(([, r]) => r?.status === 'denied');
      if (denied) { actionIds.deny(conn.name, tool, id, denied[0]); return refuseDenied(denied[0]); }
      // signed through the gateway already (R3, M1): never forwarded again, also not on an approval the owner gave for it
      // before or after it was signed (red team presets R6, L1: a stale approval forwarded it a second time)
      if (seen.why === 'used') {
        log(`${tag}: refused (this action ID was signed through the gateway already)`);
        return failResult({ leeway: 'blocked', reason: `this action ID was signed through the gateway already (prepared by ${seen.decision.tool ?? 'a call the owner approved'}): an action is signed once, also after an approval, and no new request is made for it; nothing was forwarded` });
      }
      const bad = k.drift ? `its input schema ${k.drift.current && !k.drift.pinned ? 'is not pinned' : 'changed since the owner pinned it'}` : executeArgsProblem(k.spec, args) ?? executeSchemaProblem(conn.entry, tool, k.spec, listed);
      // the owner's brakes as they are now (R2, M1): a radar pause, an agent disabled, a policy-file rule or a list entry
      // added, a ledger that stops spending, since the prepare was decided. Read before the ID is taken (no await in between)
      const brakes = !bad && seen.ok ? brakesNow(seen.decision) : null;
      const pending = recs.find(([, r]) => r?.status === 'pending');
      const tooMany = () => failResult({ leeway: 'blocked', reason: `this action ID was held for the owner and ${aps.length} requests were made for it already: prepare the action again; nothing was forwarded` });
      // every owner request about an execute is bound to the action ID it names (red team presets R6, M1): the ID is held
      // from now on (a record is made if there is none), so the owner's deny of that request is final for the action, in any
      // call shape and through any execute tool, and no later prepare arms the ID again
      const bindHeld = () => {
        if (!actionIds.bind(conn.name, tool, id)) {
          log(`${tag}: refused (no room to bind its action ID)`);
          return failResult({ leeway: 'blocked', reason: `the gateway holds ${actionIds.boundMax} action IDs of ${conn.name} that no call it decided returned, the most it keeps (each for a day): an execute of another such ID cannot be bound to it, so it is not offered to the owner. Prepare the action through the gateway (an ID a decided call returned is not affected); nothing was forwarded` });
        }
        heldId = id;
        return null;
      };
      if (bad) {
        // also while a request is pending (red team presets R7, L3): a further request would be the 17th
        if (seen.why === 'held' && aps.length >= HELD_REQUESTS_MAX) return tooMany();
        // the shortcut does not apply; the request names what the gateway knows of the ID, and it is bound to the ID
        const known = seen.why === 'held' ? `; this action ID was held for the owner before${pending ? ` (approval ${pending[0]} is still waiting)` : ''}: only the owner's decision signs it` : '';
        execWhy = `${bad}${known}`;
        const r = bindHeld();
        if (r) return r;
      } else if (seen.why === 'held') {
        // only the owner's decision signs it: a pending request is the same request; an approved one is used below
        // (approvedFor or the _meta id)
        if (pending && !approvalIdMeta) {
          log(`${tag}: still waiting for the owner (${pending[0]})`);
          return failResult({ leeway: 'needs_approval', approval_id: pending[0], reasons: [`${conn.name}/${tool}: this action was held for the owner, and approval ${pending[0]} is still waiting for their decision; only that decision signs it`], next: howNext(name, pending[0]) });
        }
        if (aps.length >= HELD_REQUESTS_MAX) return tooMany();
        const ap = aps[aps.length - 1] ?? null, rec = recs[recs.length - 1]?.[1] ?? null;
        heldId = id;
        execWhy = `this action ID was held for the owner${ap ? ` (approval ${ap}${rec ? `, ${rec.status}` : ''})` : ''}: only the owner's decision signs it`;
      } else if (brakes) {
        // the shortcut is retired now, for every execute tool: the owner sees a request for this signature, and their
        // decision is the only way left to sign it (a deny is final, a brake that lifts does not re-open the shortcut: R3, M1)
        actionIds.hold(conn.name, tool, id);
        heldId = id;
        execWhy = brakes;
      } else {
        const t = actionIds.take(conn.name, tool, id);
        if (t.ok) {
          try {
            const res = markForwarded(await conn.call(tool, args), conn.name, tool);
            log(`${tag}: forwarded (an action ${t.decision.tool} prepared, decided by ${t.decision.decidedBy}), ${res?.isError ? 'error result' : 'answered'}`);
            return res;
          } catch (e) {
            if (e?.notSent) actionIds.restore(conn.name, tool, id);
            log(`${tag}: upstream error`);
            return failResult({ leeway: e?.notSent ? 'upstream_refused' : 'outcome_unknown', reason: `upstream ${conn.name}: ${e instanceof McpError ? `error ${e.code}` : errLine(e)}${e?.notSent ? '; the tool did not run' : '; the action may have been signed: check the upstream before retrying'}` });
          }
        }
        execWhy = t.why === 'expired' ? `this action ID was prepared by ${t.decision.tool} more than ${Math.round((t.decision.expires - t.decision.issuedAt) / 1000)}s ago (ttl_sec)` : 'no call the gateway decided returned this action ID for this tool (prepared outside the gateway, by another agent, or before the gateway restarted)';
        const r = bindHeld();
        if (r) return r;
      }
    }
    // spend or unmapped: decide, then forward, at most once per idempotency key
    let digest;
    try { digest = argsDigest(args); } catch (e) { return failResult({ leeway: 'blocked', reason: `the arguments cannot be read (${errLine(e)}); nothing was forwarded` }); }
    // the schema as listed now is part of what the owner approves: an approval given before a silent change of the tool's
    // input schema does not match the call after it (a new request, with the change named). So is the upstream entry (its
    // SHA-256: command or URL, mapping, pins): an approval given while the name pointed at one server is not used for
    // another after `upstream add --replace` (red team 1.8.0, P4-1)
    const params = { kind: 'proxy_mcp', upstream: conn.name, tool, args_sha256: digest, schema_sha256: schemaDigest(listed), entry_sha256: entryHash(conn.entry) };
    const approvalId = approvalIdMeta ?? A.approvedFor(bound(params));
    // a held execute: concurrent calls of the same ID wait until this one has made (or used) its request (R4, L1)
    const release = heldId != null ? actionIds.begin(conn.name, tool, heldId) : null;
    let wrapped;
    try {
    wrapped = await I.withIdempotency({
      key: idemKey, scope: `${I.toolScope(agent?.bindId ?? null)}|mcp-gateway`, tool: `mcp:${conn.name}/${tool}`, params: { args_sha256: digest }, approvalId, agentId: agent?.id ?? null,
      outcomeOf,
      refuse: (reason, idem) => ({ jsonrpc: '2.0', result: failResult({ leeway: 'blocked', reason: String(reason).replace(/nothing was run( again)?/g, 'nothing was forwarded$1'), idempotency: idem }) }),
      replay: (outcome, idem) => {
        log(`${tag}: replayed the recorded answer (idempotency key), nothing forwarded`);
        if (outcome && Object.hasOwn(outcome, 'result') && !outcome.result_omitted) return { jsonrpc: '2.0', result: { ...outcome.result, _meta: { ...(outcome.result?._meta ?? {}), [META_IDEMPOTENCY_REPLAY]: idem } } };
        return { jsonrpc: '2.0', result: failResult({ leeway: 'outcome_unknown', reason: 'the first call under this idempotency key was answered, but its answer was too large to keep (kept as a hash only); nothing was forwarded again. Check the upstream, then use a new key', idempotency: idem }) };
      },
      onError: (message, idem) => ({ jsonrpc: '2.0', result: failResult({ leeway: 'outcome_unknown', reason: `the first call under this idempotency key failed after it may have been forwarded (${String(message).slice(0, 300)}): outcome unknown, nothing was forwarded again`, idempotency: idem }) }),
    }, (idem) => decideAndForward({ name, conn, tool, args, k, tag, digest, params, approvalId, idem, listed, execWhy }));
    // a held execute: the approval request it created is the one that decides its action (red team presets R3, M1)
    if (heldId != null) {
      const j = wrapped?.result?._meta?.[META_DECISION];
      if (j?.leeway === 'needs_approval' && j.approval_id) actionIds.attach(conn.name, tool, heldId, j.approval_id);
    }
    } finally { release?.(); }
    return wrapped?.result ?? wrapped;
  }

  // the preset an entry was applied from (its documented inputs), read once per entry
  const presetCache = new WeakMap();
  const presetFor = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    if (!presetCache.has(entry)) presetCache.set(entry, presetOfEntry(entry));
    return presetCache.get(entry);
  };
  async function decideAndForward({ name, conn, tool, args, k, tag, digest, params, approvalId, idem, listed = null, execWhy = null }) {
    const wrap = (result) => ({ jsonrpc: '2.0', result });
    const shownArgs = displayArgs(args);
    const keptArgs = fullArgs(args);
    let valueUsd = 0, unpriced = false, counterparty = upstreamCounterparty(conn.name), payee = null, ex = null, forced = [], action = null, chain = null;
    // 1.9.0 probation (hands-on review 1.9.0, P1-5): a held or unmapped tool moves an unknown value. On probation it is
    // unpriced, so an approval with the unconfirmed owner key (or a Telegram chat paired after it) does not count for it:
    // only a Telegram owner chat anchored before the key appeared decides it (approvals.js, probation.js)
    const probationUnknown = onProbation() && k.class !== 'spend';
    // refused whatever the policy says, and never offered to the owner (a deny): a call the mapping can read only in part
    const refusals = [];
    // a spend whose USD value Leeway could not read (no amount, an asset or chain it cannot read) or price (an asset other
    // than a USD stablecoin): every channel shows its value as unknown, never $0, and the ledger marks it (red team 1.8.0, P2-2)
    let valueUnknown = false;
    // an asset Leeway cannot read at all: counted at one dollar a unit for the hard cap and the limits (extractSpend
    // assumedUsd), but its value is unknown on every channel and in the ledger, never shown as that dollar figure (red team
    // 1.8.0 round 4, R4-2: 100 WETH by address read "Value: $100")
    let assumedUsd = false;
    if (k.class === 'spend') {
      ex = extractSpend(k.spec, args);
      // the payee and the chain as read, also when the amount was not: the lists below screen the payee of every spend
      // call, so a listed payee is refused whatever the amount (red team 1.8.0, P2-2)
      payee = ex.payee ?? null; chain = ex.chain ?? null;
      if (payee) counterparty = payee;
      // a payee Leeway cannot screen (a name), a decimals argument the mapping does not read: every spend tool, every
      // upstream, waits for the owner (the lists below still run on the payee as given, and still refuse)
      for (const h of ex.holds ?? []) forced.push(`${conn.name}/${tool}: ${h}`);
      if (ex.ok) {
        valueUsd = ex.usd ?? 0; unpriced = ex.unpriced; valueUnknown = ex.usd == null;
        action = { type: ex.action, ...(chain && { chain }), assets: [ex.asset], ...(payee && { parties: [payee] }) };
        // a transfer whose mapping reads no payee (circle_x402_pay pays whoever the URL names): who is paid cannot be
        // screened, so no limit, grant or micro-allowance lets it through; a swap has no third party (review 1.8.0, P3-3)
        if (!payee && ex.action === 'transfer') forced.push(`${conn.name}/${tool}: the owner's mapping reads no payee for this tool, so Leeway cannot see or screen who is paid (the denylist and the sanctions and malicious-address lists check addresses); a human decides each call`);
      } else if (ex.refuse) refusals.push(`${conn.name}/${tool}: ${ex.reason}`);
      else {
        // read in part (a payee or chain it cannot read, no amount): the owner decides, and a USD stablecoin amount keeps
        // its value, so the hard cap and the limits still apply and an approved call counts (red team 1.8.0 re-test, N1)
        if (typeof ex.usd === 'number') { valueUsd = ex.usd; if (ex.assumedUsd) { assumedUsd = true; valueUnknown = true; } } else { unpriced = true; valueUnknown = true; }
        forced.push(`${conn.name}/${tool}: ${ex.reason}; a human decides`);
      }
      // the mapping reads a field the listed schema does not declare: written for another schema, so the server's own field
      // for it (a share quantity, a slippage) is read by nobody (red team presets R1, M1)
      // the schema declares an order-size field the mapping does not read (red team presets R2, L2)
      const missing = mappingFieldProblems(k.spec, listed?.inputSchema, presetFor(conn.entry)?.inputs?.[tool] ?? null);
      if (missing.length) forced.push(`${conn.name}/${tool}: ${fieldProblemsText(missing, (x) => shown(x, 60))}; a human decides each call until the mapping is fixed`);
      if (k.drift) forced.push(`${conn.name}/${tool}: ${k.drift.current && !k.drift.pinned ? 'its input schema is not pinned (it was not listed when the entry was pinned, or `presets apply` left it unpinned because it declares fields the preset does not document)' : `its input schema changed since the owner pinned it (${k.drift.current ? 'the upstream lists a different schema' : 'the upstream no longer lists this tool'})`}; a human decides each call until the owner re-pins it (leeway-mcp upstream test ${conn.name} --accept-schema)`);
      // arguments the (pinned) input schema does not declare: the mapping never read them, the upstream may act on them
      else {
        const extra = argsOutsideSchema(listed?.inputSchema, args);
        if (extra.length) forced.push(`${conn.name}/${tool}: the call has arguments its input schema does not declare (${extra.map((x) => shown(x, 60)).join(', ')}${extra.length >= 5 ? ', …' : ''}): what the upstream does with them is unknown, a human decides`);
      }
      // an entry applied from a preset with no pinned schemas (`presets apply --no-pin`): the preset's documented inputs
      // are checked on every call, since no pin holds a schema with fields its sources do not document. An argument
      // outside them (and outside what the mapping reads) waits for the owner (red team 1.8.0 re-test, N3)
      if (!conn.entry?.schemas) {
        const pr = presetFor(conn.entry);
        const documented = Array.isArray(pr?.inputs?.[tool]) ? pr.inputs[tool] : null;
        if (documented) {
          // at any depth: an object where the sources document a plain field carries fields they never name (round 3, R3-2)
          const undocumented = undocumentedArgs(k.spec, args, documented);
          if (undocumented.length) forced.push(`${conn.name}/${tool}: the call has arguments the preset ${pr.name}'s sources do not document (${undocumented.slice(0, 5).map((x) => shown(x, 60)).join(', ')}${undocumented.length > 5 ? ', …' : ''}): the mapping does not read them, so a fee, a second payee or a destination there is neither valued nor screened; a human decides`);
        }
      }
      // without a preset's documented inputs for this tool: a field the input schema declares and the mapping does not
      // read, whose name looks like an amount, a size or a payee (unreadFields, what `upstream add` warns about), set in
      // this call (null included). A second size field (`quantity` beside `notional_usd`) or a fee moves another amount
      // than the one valued, so the call waits for the owner (red team 1.9.0 pass 2, S-1)
      {
        const pr = presetFor(conn.entry);
        if (!Array.isArray(pr?.inputs?.[tool])) {
          const set = unreadFields(k.spec, listed?.inputSchema, null).filter((f) => Object.hasOwn(args, f));
          if (set.length) forced.push(`${conn.name}/${tool}: the call sets ${set.slice(0, 5).map((x) => shown(x, 60)).join(', ')}${set.length > 5 ? ', …' : ''}, which the input schema declares and the owner's mapping does not read: it may change how much moves or who is paid, so a human decides`);
        }
      }
      // multi-agent mode: the agent's chains bound what it may spend on; a chain the call does not name cannot be checked
      if (Array.isArray(agent?.chains) && !ex.refuse && (ex.ok || chain) && !(chain && agent.chains.includes(chain))) {
        const reason = chain ? `${who} may not spend on ${chain} (its chains: ${agent.chains.join(', ') || 'none'})` : `${who} is limited to chains ${agent.chains.join(', ') || '(none)'}, and the owner's mapping of ${conn.name}/${tool} names no chain for this call`;
        P.recordEvent('policy_denied', { tool: 'mcp_upstream', upstream: conn.name, mcpTool: tool, mcpClass: 'spend', reasons: [reason], usd: valueUsd, ...(agent?.id && { agentId: agent.id }) });
        log(`${tag}: refused (chain not allowed for ${who})`);
        return wrap(failResult({ leeway: 'blocked', reason: `${reason}; nothing was forwarded` }));
      }
    } else if (k.class === 'execute') {
      // an action the gateway did not decide (or a call it cannot bind to one): what it signs is unknown to Leeway
      valueUnknown = true;
      forced.push(`${conn.name}/${tool}: signs an action, and ${execWhy ?? 'the call cannot be bound to an action the gateway decided'}: what it signs is unknown to Leeway, a human decides (check the action in the upstream first)`);
    } else if (k.class === 'hold') {
      // the mapping reads no amount: the value is unknown, never shown or recorded as $0 (red team 1.8.0 round 3, R3-3)
      valueUnknown = true;
      forced.push(`${conn.name}/${tool}: the owner's mapping says a human decides every call of this tool${k.spec?.note ? ` (${shown(k.spec.note, 160)})` : ''}`);
    } else {
      valueUnknown = true;
      forced.push(k.via === 'schema_changed'
        ? `${conn.name}/${tool}: its input schema changed since the owner pinned it as a read tool: what it does now is unknown, a human decides each call (re-pin: leeway-mcp upstream test ${conn.name} --accept-schema)`
        : `${conn.name}/${tool} is not in the owner's mapping for this upstream: what it does is unknown, a human decides each call`);
    }
    if (probationUnknown) unpriced = true;
    // the addresses Leeway found beside the payee (inside a payee that is not a string, in a name, where a swap delivers):
    // the lists screen them too, so a listed one is refused by name
    const parties = [...new Set([...(payee ? [payee] : []), ...(ex?.also ?? [])])];
    // every other address in the arguments of a call that can move money (an undocumented fee recipient, a payee in a
    // field the mapping does not read, any argument of a hold or unmapped tool): screened too, so a listed one is refused
    // and never offered to the owner; arguments too large to read in full wait for the owner (red team 1.8.0 round 3, R3-3)
    const scan = addressesIn(args);
    const alsoScreen = scan.found.filter((x) => !parties.includes(x));
    if (scan.tooBig) forced.push(`${conn.name}/${tool}: the call's arguments are too large or too deep for Leeway to read every address in them, or name more addresses than it screens in one call; a human decides`);
    let policy = cx.evaluate({ valueUsd, ...(unpriced && { unpriced: true }), recipient: counterparty, parties, ...(alsoScreen.length && { alsoScreen }), grants: !forced.length && !refusals.length, ...(action && { action }) });
    if (refusals.length) {
      // a deny: no approval, grant or session covers it (execute.js gate refuses a deny before it reads an approval), and the
      // lists' own reasons (a listed payee) are kept beside it
      const { grant, session, coveredReasons, ...rest } = policy;
      policy = { ...rest, decision: 'deny', reasons: [...refusals, ...(policy.decision === 'deny' ? policy.reasons : [])].filter((r, i, a) => a.indexOf(r) === i) };
    } else if (forced.length && policy.decision !== 'deny') {
      const { grant, session, coveredReasons, ...rest } = policy;
      policy = { ...rest, decision: 'needs_approval', reasons: [...forced, ...(policy.decision === 'allow' ? [] : coveredReasons ?? policy.reasons)].filter((r, i, a) => a.indexOf(r) === i) };
    }
    // a spend names what was read of it, its payee included, also when its amount or asset was not (red team 1.8.0, P2-2)
    const valueTxt = ex?.ok ? `${ex.amount} ${ex.asset}` : ex ? `${ex.amount ?? 'amount unknown'}${ex.asset ? ` ${ex.asset}` : ex.amount ? ' (asset unknown)' : ''}` : null;
    const amountTxt = valueTxt ? `${valueTxt}${payee ? ` to ${shown(payee, 60)}` : ''}${chain ? ` on ${chain}` : ''}` : null;
    const summary = `MCP ${conn.name}/${tool}${amountTxt ? `: ${amountTxt}` : k.class === 'unmapped' ? ' (unmapped tool)' : k.class === 'hold' ? ' (held by the mapping)' : k.class === 'execute' ? ' (signs an action Leeway did not decide)' : ''}`;
    // the arguments travel apart from the warnings, so every channel shows them whatever the risk (content.js argumentsLine)
    const details = { out: (ex?.ok || typeof ex?.usd === 'number') && !assumedUsd ? [{ amount: ex.amount, symbol: ex.asset, value_usd: ex.usd }] : [], in: [], approvals: [], ...(valueUnknown && { value_unknown: true }), ...(assumedUsd && { value_counted_usd: valueUsd }), warnings: [...(k.drift || k.via === 'schema_changed' ? ['input schema changed since pinned'] : k.class === 'unmapped' ? ['unmapped upstream tool: check the arguments'] : k.class === 'hold' ? ['the mapping holds this tool: check the arguments'] : k.class === 'execute' ? ['signs an action Leeway did not decide: check the action in the upstream'] : []), ...(ex && !ex.ok ? [ex.reason] : []), ...(shownArgs.arguments_kept != null && shownArgs.arguments_kept < shownArgs.arguments_bytes ? [`arguments over ${ARGS_KEPT_MAX} characters: the end is not shown anywhere; deny what you cannot read`] : [])], risk: null, ...shownArgs };
    const meta2 = { tool: 'mcp_upstream', ...(chain && { chain }), ...((ex?.ok || typeof ex?.usd === 'number') && { asset: ex.asset, amount: ex.amount }), upstream: conn.name, mcpTool: tool, argsDigest: digest, mcpClass: k.class, ...(valueUnknown && { valueUnknown: true }), ...(assumedUsd && { assumedUsd: true }) };
    // 1.9.0 probation with the 1.8.0 gateway holds: a spend call the gateway holds (no payee in the mapping, a payee it
    // cannot screen, a decimals argument the mapping does not read, a changed or unpinned schema, arguments the schema or
    // the preset does not document, arguments too large to screen, or a call read only in part: no payee or chain read, an
    // asset counted at one dollar a unit) is held because Leeway cannot see who is paid or how much leaves. Its priced
    // amount does not bound it, so while approvals are bounded by probation it is unpriced (execute.js gate `unbounded`):
    // an approval with the unconfirmed key does not count for it, only a Telegram owner chat anchored before the key
    // decides it. A refused call is a deny and never reaches an approval. Without probation nothing changes: the owner
    // decides it as in 1.8.0
    const spendHeld = k.class === 'spend' && forced.length > 0;
    const g = await X.gate({
      kind: 'proxy_mcp', params, summary, valueUsd: onProbation() && unpriced ? null : valueUsd, policy, verdict: 'OK', approvalId, details, fullArguments: keptArgs,
      grantable: k.class === 'spend' && ex?.ok && !unpriced && Boolean(payee) && !forced.length, next: (id) => howNext(name, id), agent, meta: meta2, displayChain: chain,
      unbounded: spendHeld ? [payee ? 'gateway_hold' : 'no_payee'] : null,
    });
    if (!g.ok) {
      const o = g.out;
      log(`${tag}${ex?.ok ? ` ${ex.amount} ${ex.asset}` : ''}: ${o.status === 'pending_approval' ? `held for the owner (${o.approval_id})` : 'refused'}`);
      if (o.status === 'pending_approval') return wrap(failResult({ leeway: 'needs_approval', approval_id: o.approval_id, reasons: o.reasons, expires_at: o.expires_at, notified_via: o.notified_via, next: o.next }));
      const extra = (o.policy?.reasons ?? []).filter((r) => !String(o.reason ?? '').includes(r));
      return wrap(failResult({ leeway: 'blocked', reason: [o.reason, ...extra].filter(Boolean).join(': '), ...(o.next && { next: o.next }) }));
    }
    let result = null, outcome;
    try {
      result = markForwarded(await conn.call(tool, args), conn.name, tool);
      outcome = result?.isError ? 'error_result' : 'ok';
    } catch (e) {
      outcome = e?.notSent ? 'not_run' : 'unknown';
      result = failResult({ leeway: outcome === 'not_run' ? 'upstream_refused' : 'outcome_unknown', reason: `upstream ${conn.name}: ${e instanceof McpError ? `error ${e.code}` : errLine(e)}${outcome === 'not_run' ? '; the tool did not run' : '; the call may have run: it is counted as spent, check the upstream before retrying'}` });
    }
    // the upstream answered (or went away): the outcome is recorded under the key now, before the ledger write, so a
    // retry with the key is answered from the record and never forwarded again
    try { idem?.commit(wrap(result)); } catch { log(`${tag}: forwarded, but the idempotency record could not be completed; the key stays refused (outcome unknown)`); }
    // record what may have moved, give back the reservation of what did not
    try {
      if (outcome === 'not_run') P.releaseClaim(g.claim);
      else {
        const note = outcome === 'ok' ? '' : outcome === 'error_result' ? ': upstream returned an error, outcome unknown' : ': an error or no answer from the upstream, outcome unknown';
        const memo = `mcp ${conn.name}/${tool}${amountTxt ? ` ${amountTxt}` : k.class === 'unmapped' ? ' unmapped tool' : k.class === 'hold' ? ' held tool' : k.class === 'execute' ? ' action not decided by Leeway' : ''}${note}`;
        P.record({ valueUsd, counterparty, memo, policy, meta: meta2, grant: g.grant, claim: g.claim, agent: g.agent ?? null, approvedBy: g.approvedBy ?? null, approval: g.approval, sim: g.sim });
      }
    } catch (e) {
      idem?.flag('ledger_write_failed', errLine(e));
      log(`${tag}: FORWARDED BUT NOT RECORDED in the ledger (${errLine(e)}); run leeway-mcp doctor`);
    }
    // an execute forwarded here (the owner approved it, or the policy let a call through): its action ID is used, so no
    // later call signs it again, whatever the upstream does with a second one (red team presets R3, M1)
    if (k.class === 'execute' && outcome !== 'not_run') {
      const xid = args?.[k.spec?.id_path];
      if (executeIdOf(xid) != null) actionIds.markUsed(conn.name, tool, xid);
    }
    // a decided call of a prepare tool (`issued_by` of an execute tool): the action ID its answer names may be signed once,
    // bound to this decision (red team presets R1, H1). Never logged: an ID is part of the answer
    if (outcome === 'ok' && k.class !== 'execute') {
      // one record per action ID, shared by every execute tool this prepare feeds (red team presets R5, M1)
      const byId = new Map();
      for (const [et, es] of Object.entries(conn.entry.tools ?? {})) {
        if (es?.class !== 'execute' || !Array.isArray(es.issued_by) || !es.issued_by.includes(tool)) continue;
        const id = resultActionId(result, es.result_id_path);
        if (!id) { log(`${tag}: its answer names no single action ID at ${es.result_id_path}: ${et} of it will wait for the owner`); continue; }
        const b = byId.get(id) ?? { tools: [], ttl: Infinity };
        b.tools.push(et); b.ttl = Math.min(b.ttl, es.ttl_sec ?? EXECUTE_TTL_DEFAULT_SEC);
        byId.set(id, b);
      }
      // one decided prepare is one action: an answer that names more than one action ID for its execute tools (shared tools
      // reading different result paths) arms none, and each of them waits for the owner (red team presets R6, L2: two
      // actions were signed on one counted decision)
      if (byId.size > 1) { log(`${tag}: its answer names ${byId.size} different action IDs for ${[...byId.values()].flatMap((b) => b.tools).join(', ')}: none is armed, each execute waits for the owner`); byId.clear(); }
      for (const [id, b] of byId) {
        const armed = actionIds.issue(conn.name, b.tools, id, { tool, argsSha256: digest, decidedBy: g.approvedBy ?? 'policy', approval: g.approval ?? null, counterparty, parties, action }, b.ttl);
        log(armed ? `${tag}: its action may be signed once by ${b.tools.join(' or ')}` : `${tag}: its answer names an action ID held for the owner, denied or signed before (or the gateway keeps as many as it can): ${b.tools.join(', ')} of it waits for the owner (or stays refused)`);
      }
    }
    log(`${tag}${ex?.ok ? ` ${ex.amount} ${ex.asset}` : ''}: forwarded (${g.approvedBy ?? 'policy'}), ${outcome === 'ok' ? 'answered' : outcome.replace('_', ' ')}`);
    return wrap(result);
  }

  return {
    server, conns, handleCall,
    /** Connects every upstream; returns one status line per upstream (never throws). */
    async start() {
      return Promise.all([...conns.values()].map(async (c) => {
        try { await c.connect(); return { name: c.name, ok: true, tools: c.tools.length }; } catch (e) { return { name: c.name, ok: false, error: errLine(e) }; }
      }));
    },
    async close() { await Promise.all([...conns.values()].map((c) => c.close())); },
  };
}

// A tool name as the upstream lists it, for `upstream test`, doctor and the pin note of `upstream add` / `presets apply`:
// a name the gateway can offer (TOOL_NAME_RE) as it is, any other on one line, escaped as teamlog.js printable escapes
// ledger text (a line break as \u000a, so the upstream cannot start a line of its own in the owner's terminal) and cut to
// 64 characters (review 180d, P3-A). The gateway never offers such a tool (splitName requires TOOL_NAME_RE)
export const toolNameShown = (n) => { const s = String(n ?? ''); return TOOL_NAME_RE.test(s) ? s : printable(s.length > 64 ? `${s.slice(0, 64)}…` : s); };

/**
 * `upstream test` and doctor: connect to one upstream, list its tools and how each is classified. Never calls a tool.
 * @returns {Promise<{ok: boolean, error?: string, tools: {name: string, class: string, via: string}[], missing: string[], stderr: string}>}
 */
export async function testUpstream(entry, { env = process.env } = {}) {
  const c = new UpstreamConn(entry, { env });
  try {
    await c.connect();
    const tools = c.tools.map((t) => ({ name: toolNameShown(t.name), ...(({ class: cl, via, drift }) => ({ class: TOOL_NAME_RE.test(String(t.name)) ? cl : 'skipped (name)', via, ...(drift && { schema_changed: true }) }))(classify(entry, t.name, t)), readOnlyHint: t.annotations?.readOnlyHint === true }));
    const names = new Set(c.tools.map((t) => t.name));
    const missing = Object.keys(entry.tools ?? {}).filter((n) => !names.has(n));
    // mapped tools whose input schema no longer matches the owner's pin (a mapped tool the upstream stopped listing too)
    const drifted = entry.schemas ? Object.entries(entry.tools ?? {}).filter(([n, sp]) => pinnable(sp) && schemaDrift(entry, n, c.tools.find((t) => t.name === n) ?? null)).map(([n]) => n) : [];
    // spend tools whose listed schema declares fields the mapping does not read: with a preset, every field its sources do
    // not document (`documented`); otherwise those that look like an amount or a payee (red team 1.8.0, P3-1)
    const preset = presetOfEntry(entry);
    const unread = {};
    for (const [n, sp] of Object.entries(entry.tools ?? {})) {
      const t = sp?.class === 'spend' ? c.tools.find((x) => x.name === n) : null;
      if (!t) continue;
      const documented = preset?.inputs?.[n] ?? null;
      const fields = unreadFields(sp, t.inputSchema, documented).map(toolNameShown);
      // held: 'all' for a preset tool the owner has not accepted yet (pinned entry, no pin for it: every call waits for the
      // owner); 'used' for a preset entry with no pinned schemas (--no-pin: a call that sets one of them waits, N3)
      if (fields.length) unread[n] = { fields, documented: Boolean(documented), held: !documented ? false : !entry.schemas ? 'used' : !Object.hasOwn(entry.schemas, n) ? 'all' : false };
    }
    // spend and execute tools whose mapping reads a field the listed schema does not declare, or whose schema declares an
    // order-size field the mapping does not read: never pinned, every call held (red team presets R1, M1; R2, L2)
    const missingFields = {};
    for (const [n, sp] of Object.entries(entry.tools ?? {})) {
      const t = sp?.class === 'spend' || sp?.class === 'execute' ? c.tools.find((x) => x.name === n) : null;
      const m = t ? mappingFieldProblems(sp, t.inputSchema, preset?.inputs?.[n] ?? null) : [];
      if (m.length) missingFields[n] = { fields: m, declared: Object.keys(t.inputSchema?.properties ?? {}).slice(0, 24).map(toolNameShown), pinned: Boolean(entry.schemas && Object.hasOwn(entry.schemas, n) && entry.schemas[n]) };
      // a field named in the ERROR is not named again in the note on unread fields
      const sized = new Set(m.filter((f) => f.role === 'unread_size' || f.role === 'unread').map((f) => toolNameShown(f.path)));
      if (sized.size && unread[n] && !unread[n].documented) {
        unread[n].fields = unread[n].fields.filter((f) => !sized.has(f));
        if (!unread[n].fields.length) delete unread[n];
      }
    }
    // a tool whose mapping does not fit its schema is held for that reason, not for a changed schema: --accept-schema does
    // not help it (red team presets R6, I1: "input schema CHANGED" was shown for a tool never pinned for a mapping ERROR)
    const misfit = Object.keys(missingFields);
    for (const t of tools) if (misfit.includes(t.name)) { delete t.schema_changed; t.misfit = true; }
    return { ok: true, tools, missing, drifted: drifted.filter((n) => !misfit.includes(n)), misfit, pinned: Boolean(entry.schemas), pins: pinSchemas(entry, c.tools), unread, missingFields, ...(preset && { preset: preset.name }), stderr: c.stderrTail };
  } catch (e) {
    return { ok: false, error: errLine(e), tools: [], missing: [], drifted: [], misfit: [], pinned: Boolean(entry.schemas), pins: null, unread: {}, missingFields: {}, stderr: c.stderrTail };
  } finally { await c.close(); }
}

export { STABLES };
