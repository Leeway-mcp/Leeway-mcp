// Gateway presets (src/upstream-presets/*.json): a tool mapping for a known MCP server, with where it came from.
// Imports nothing of Leeway's own, so `scan --suggest` can name the preset of a server it finds without loading the
// gateway. upstreams.js validates the tool mapping itself (readPreset) and builds an upstream entry from a preset.
//
// A preset file:
//   label                 one line: what it is, how it was checked, and that unnamed tools are held
//   product, category     who makes the server and what kind of server it is (product presets only)
//   verification          { status, checked, live_tested, sources: [{ url, checked, what }], notes: [...] }
//                           status: example (a generic illustration), source (tool names and inputs read from the
//                           server's published source), documented (from the vendor's public tool reference)
//   unverified            tools whose mapping could not be checked against a published input schema: each must be
//                           hold or deny, read for a tool that only fetches by its description, or execute for a tool
//                           that signs an action a decided prepare call made (never spend)
//   connect               { stdio: { command, args, env_from } } and/or { http: { url, bearer_env } }: how the
//                           vendor documents starting or reaching the server; secrets stay in named variables
//   match                 { packages: [...], hosts: [...] }: how scan recognises the server in an MCP client config
//   trust_read_only_hint  false in every shipped preset
//   unmapped              optional: "deny" refuses (and does not offer) every tool the preset does not name, for a
//                           server with many tools or one that adds tools often; default "hold" (every call waits)
//   tools                 tool name -> { class: read|spend|hold|deny|execute, ... } (upstreams.js specErrors)
//   inputs                spend tool name -> the input fields its sources document (a nested one as parent.child, parent.* for any key under parent): required
//                           for every spend tool of a product preset. `apply` does not pin a spend tool whose live
//                           schema declares any other field (a fee, a second payee or amount, a destination the mapping
//                           does not read): every call waits for the owner until they accept the schema (red team
//                           1.8.0, P3-1)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRESETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'upstream-presets');
export const PRESET_NAME_RE = /^[a-z0-9-]{1,48}$/;
export const VERIFICATION_STATUSES = ['example', 'source', 'documented'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const line = (v, n) => typeof v === 'string' && v.length > 0 && v.length <= n && !CTRL.test(v);

export function listPresets() {
  try { return fs.readdirSync(PRESETS_DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).filter((n) => PRESET_NAME_RE.test(n)).sort(); } catch { return []; }
}

/** The preset file as JSON (not validated). Throws a readable error for an unknown name. */
export function loadPresetDoc(name) {
  if (!PRESET_NAME_RE.test(String(name))) throw new Error('a preset name is lower-case letters, digits and -');
  try { return JSON.parse(fs.readFileSync(path.join(PRESETS_DIR, `${name}.json`), 'utf8')); } catch { throw new Error(`no preset "${name}" (presets: ${listPresets().join(', ') || 'none'})`); }
}

/** Errors in a preset's metadata (everything but the tool specs, which upstreams.js checks). */
export function presetMetaErrors(doc, name = 'preset') {
  const at = `preset ${name}`;
  const errs = [];
  if (!isObj(doc)) return [`${at}: must be an object`];
  if (!line(doc.label, 400)) errs.push(`${at}: label must be one line of up to 400 characters`);
  if (!isObj(doc.tools) || !Object.keys(doc.tools).length) errs.push(`${at}: has no tools`);
  // what the gateway does with a tool the preset does not name: hold it for the owner (default) or refuse it
  if (doc.unmapped != null && doc.unmapped !== 'hold' && doc.unmapped !== 'deny') errs.push(`${at}: unmapped must be hold or deny`);
  const v = doc.verification;
  // the two original examples (1.6.0) carry no metadata: they are examples by their label
  if (v == null) return errs;
  if (!isObj(v)) return [...errs, `${at}: verification must be an object`];
  if (!VERIFICATION_STATUSES.includes(v.status)) errs.push(`${at}: verification.status must be one of ${VERIFICATION_STATUSES.join(', ')}`);
  if (!DATE_RE.test(String(v.checked ?? ''))) errs.push(`${at}: verification.checked must be a YYYY-MM-DD date`);
  if (typeof v.live_tested !== 'boolean') errs.push(`${at}: verification.live_tested must be true or false`);
  if (!Array.isArray(v.sources) || !v.sources.length) errs.push(`${at}: verification.sources must list where the mapping comes from`);
  else for (const s of v.sources) if (!isObj(s) || !/^https:\/\/[^\s]+$/.test(String(s.url ?? '')) || !DATE_RE.test(String(s.checked ?? '')) || !line(s.what, 300)) errs.push(`${at}: each source needs an https url, a checked date and a short "what"`);
  if (v.notes != null && (!Array.isArray(v.notes) || v.notes.some((n) => !line(n, 600)))) errs.push(`${at}: verification.notes must be single-line strings`);
  if (v.status !== 'example') {
    if (!line(doc.product, 120)) errs.push(`${at}: product must name the server`);
    if (!line(doc.category, 60)) errs.push(`${at}: category must be a short string`);
  }
  if (doc.unverified != null) {
    if (!Array.isArray(doc.unverified)) errs.push(`${at}: unverified must be a list of tool names`);
    else for (const t of doc.unverified) {
      const c = isObj(doc.tools) && Object.hasOwn(doc.tools, t) ? doc.tools[t]?.class : null;
      // an unverified mapping never values money: a money tool waits (hold) or is refused (deny); a tool that only
      // fetches, by its description, may be read (its input schema is pinned when the preset is applied); a tool that
      // signs a prepared action is execute (it signs only an action ID a call the gateway decided returned)
      if (c !== 'hold' && c !== 'deny' && c !== 'read' && c !== 'execute') errs.push(`${at}: unverified tool "${String(t).slice(0, 64)}" must be mapped hold or deny (or read, for a tool that only fetches, or execute, for a tool that signs a prepared action)`);
    }
  }
  if (isObj(doc.tools)) for (const [t, s] of Object.entries(doc.tools)) if (/unverified mapping/.test(String(s?.note ?? '')) && !(doc.unverified ?? []).includes(t)) errs.push(`${at}: tool "${t}" is noted as an unverified mapping but is not in "unverified"`);
  // a field name, or a nested one as `parent.child` (up to 5 levels; `parent.*`: any key under parent)
  const FIELD_RE = /^[A-Za-z0-9_-]{1,64}(\.([A-Za-z0-9_-]{1,64}|\*)){0,4}$/;
  if (doc.inputs != null) {
    if (!isObj(doc.inputs)) errs.push(`${at}: inputs must be an object of spend tool name → its documented input fields`);
    else for (const [t, xs] of Object.entries(doc.inputs)) {
      if (!isObj(doc.tools) || doc.tools[t]?.class !== 'spend') errs.push(`${at}: inputs names "${String(t).slice(0, 64)}", which is not a spend tool of the preset`);
      if (!Array.isArray(xs) || !xs.length || xs.length > 64 || xs.some((x) => typeof x !== 'string' || !FIELD_RE.test(x)) || new Set(xs).size !== xs.length) errs.push(`${at}: inputs of "${String(t).slice(0, 64)}" must be a list of distinct field names`);
    }
  }
  // a product preset says which fields of each spend tool its sources document, so `apply` can hold any other
  if (v.status !== 'example' && isObj(doc.tools)) for (const [t, s] of Object.entries(doc.tools)) if (s?.class === 'spend' && !(isObj(doc.inputs) && Array.isArray(doc.inputs[t]))) errs.push(`${at}: spend tool "${t}" has no documented inputs (inputs.${t})`);
  if (doc.connect != null) {
    if (!isObj(doc.connect) || !Object.keys(doc.connect).length || Object.keys(doc.connect).some((k) => k !== 'stdio' && k !== 'http')) errs.push(`${at}: connect must have stdio and/or http`);
    else {
      const s = doc.connect.stdio, h = doc.connect.http;
      if (s != null && (!isObj(s) || !line(s.command, 200) || (s.args != null && (!Array.isArray(s.args) || s.args.some((a) => !line(a, 300)))) || (s.env_from != null && !Array.isArray(s.env_from)))) errs.push(`${at}: connect.stdio needs a command, and args and env_from as lists`);
      if (h != null && (!isObj(h) || !/^https:\/\//.test(String(h.url ?? '')) || (h.bearer_env != null && typeof h.bearer_env !== 'string'))) errs.push(`${at}: connect.http needs an https url (and bearer_env, a variable name)`);
    }
  }
  if (doc.match != null && (!isObj(doc.match) || !Array.isArray(doc.match.packages ?? []) || !Array.isArray(doc.match.hosts ?? []))) errs.push(`${at}: match must have packages and hosts lists`);
  return errs;
}

/** What `upstream presets` shows for one preset (validated metadata only). */
export function presetSummary(name, doc = loadPresetDoc(name)) {
  const v = doc.verification ?? null;
  const tools = Object.entries(doc.tools ?? {});
  const by = (c) => tools.filter(([, s]) => s?.class === c).map(([t]) => t);
  return {
    name,
    label: String(doc.label ?? ''),
    product: doc.product ?? null,
    category: doc.category ?? null,
    status: v?.status ?? 'example',
    checked: v?.checked ?? null,
    live_tested: v?.live_tested === true,
    sources: v?.sources ?? [],
    notes: v?.notes ?? [],
    unverified: doc.unverified ?? [],
    inputs: isObj(doc.inputs) ? doc.inputs : {},
    connect: doc.connect ?? null,
    unmapped: doc.unmapped === 'deny' ? 'deny' : 'hold',
    classes: { spend: by('spend'), read: by('read'), hold: by('hold'), deny: by('deny'), execute: by('execute') },
  };
}

/**
 * The unverified mappings split by what the gateway does with them: `held` (hold: every call waits for the owner),
 * `read` (forwarded) and `denied` (deny: never forwarded; before, these were shown as held, review 1.8.0 P4-1).
 */
export function unverifiedSplit(s) {
  const reads = new Set(s.classes?.read ?? []);
  const denied = new Set(s.classes?.deny ?? []);
  const executes = new Set(s.classes?.execute ?? []);
  return {
    held: s.unverified.filter((t) => !reads.has(t) && !denied.has(t) && !executes.has(t)),
    read: s.unverified.filter((t) => reads.has(t)),
    denied: s.unverified.filter((t) => denied.has(t)),
    execute: s.unverified.filter((t) => executes.has(t)),
  };
}

/** The status as one short phrase (list output). */
export function statusText(s) {
  if (s.status === 'example') return 'example to adapt, not a product mapping';
  const how = s.status === 'source' ? 'read from published source' : 'from the vendor\'s tool reference';
  const u = unverifiedSplit(s);
  return `${how}, checked ${s.checked}${s.live_tested ? '' : ', not tried against the live server'}${u.held.length ? `, ${u.held.length} unverified (held)` : ''}${u.denied.length ? `, ${u.denied.length} unverified (refused)` : ''}${u.read.length ? `, ${u.read.length} unverified read${u.read.length > 1 ? 's' : ''} (forwarded)` : ''}${u.execute?.length ? `, ${u.execute.length} unverified execute (signs only actions the gateway decided)` : ''}`;
}

const bare = (t) => String(t).replace(/^((?:@[^/]+\/)?[^@]+)@.*$/, '$1').toLowerCase();
// a trailing dot is the same host to DNS (mcp.stripe.com. is mcp.stripe.com)
const hostOf = (t) => { try { const u = new URL(String(t)); return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase().replace(/\.+$/, '') : null; } catch { return null; } };
// the package a token names besides a bare package: `--package=@paypal/mcp` (npx), and a script inside an installed
// package (`.../node_modules/@paypal/mcp/dist/index.js`: the package after the last node_modules on the path)
const packageOf = (t) => {
  const p = /^--package=(.+)$/.exec(t);
  if (p) return p[1];
  const parts = t.split(/[\\/]/), i = parts.lastIndexOf('node_modules');
  if (i < 0 || !parts[i + 1]) return null;
  return parts[i + 1].startsWith('@') ? (parts[i + 2] ? `${parts[i + 1]}/${parts[i + 2]}` : null) : parts[i + 1];
};
const hostMatches = (h, want) => h === want || h.endsWith(`.${want}`);

/**
 * The preset for an MCP client's server entry, or null: by a package on its command line (npx -y @paypal/mcp) or the
 * host of its URL, also when a bridge such as mcp-remote is given the URL as an argument.
 * @param {{command?: string, args?: string[], url?: string}} s
 */
let matchers = null;
export function matchPreset(s) {
  matchers ??= listPresets().flatMap((name) => { try { const m = loadPresetDoc(name).match; return isObj(m) ? [{ name, packages: (m.packages ?? []).map((p) => String(p).toLowerCase()), hosts: (m.hosts ?? []).map((h) => String(h).toLowerCase()) }] : []; } catch { return []; } });
  // a command given as one string ("npx -y @paypal/mcp --tools=all") is read word by word as well
  const cmd = typeof s?.command === 'string' ? s.command : '';
  const tokens = [cmd, ...cmd.trim().split(/\s+/), ...(Array.isArray(s?.args) ? s.args : [])].filter((t) => typeof t === 'string' && t);
  const hosts = [s?.url, ...tokens].map(hostOf).filter(Boolean);
  // npx -p <pkg> / --package <pkg>: the value of the flag
  const flagged = tokens.flatMap((t, i) => ((t === '-p' || t === '--package') && tokens[i + 1] ? [tokens[i + 1]] : []));
  const pkgs = [...tokens, ...flagged, ...tokens.map(packageOf).filter(Boolean)].map(bare);
  for (const m of matchers) {
    if (m.packages.some((p) => pkgs.includes(p))) return m.name;
    if (m.hosts.some((w) => hosts.some((h) => hostMatches(h, w)))) return m.name;
  }
  return null;
}
