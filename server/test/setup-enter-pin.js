// Pressing Enter all the way through `leeway-mcp setup` ends with the owner key pinned (hands-on review 1.9.0 final, C).
// Before, every client-config question defaulted to n, so Enter-through left an unpinned key and the advice ("run setup
// again, answer y to pin") stopped at the wizard's "Overwrite it when done? (n)". Now, while no client config carries the
// pin, the first one that can take it defaults to y; one that pins another key, or has an entry that only looks like
// Leeway, still defaults to n, and so does every write after the pin is in one. A rerun with the pin already in a config
// is not "NOT pinned". runSetup with Enter for every answer, all files in a scratch folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSetup, setupTargets } from '../src/setup.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-setup-enter-'));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const PIN = 'MCowBQYDK2VwAyEAbV0lxkW9JzhVYzQUEw8pVt9i3JbVbq0f7yQnJ9vTjJ0=';
const OTHER = 'MCowBQYDK2VwAyEAq1v0x8b6c0b1ZbqE7v1XgqzQ0m0fWJqk2pYdN1o7l1c=';
const ENV = { LEEWAY_PROFILE: 'payments', LEEWAY_EXECUTION: 'off', LEEWAY_OWNER_PUBKEY: PIN };
const json = (o) => JSON.stringify(o, null, 2) + '\n';
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
let n = 0;
// a fresh home and project with the client files `files` sets up; every answer is Enter
async function enterThrough(files = {}, { env = ENV } = {}) {
  const dir = path.join(ROOT, `run${++n}`), H = path.join(dir, 'home'), PROJ = path.join(dir, 'proj');
  fs.mkdirSync(H, { recursive: true }); fs.mkdirSync(PROJ, { recursive: true });
  const targets = setupTargets({ platform: 'win32', home: H, env: { APPDATA: path.join(H, 'AppData', 'Roaming') }, project: PROJ });
  const t = (client) => targets.find((x) => x.client === client && x.scope === 'user') ?? targets.find((x) => x.client === client);
  for (const [client, content] of Object.entries(files)) {
    const f = t(client).path;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (content !== null) fs.writeFileSync(f, typeof content === 'string' ? content : json(content));
  }
  const asked = [], lines = [];
  const r = await runSetup({ ask: async (q) => { asked.push(q); return ''; }, out: (l) => lines.push(l), targets, wizard: async () => ({ written: true, clientEnv: { ...env }, ownerKeyCreated: path.join(H, '.leeway-mcp', 'owner-key.json') }), doctor: async () => ({ code: 0, text: 'doc' }), ownerState: () => null, isolation: () => ({}) });
  return { r, asked, text: lines.join('\n'), t, targets, H, PROJ };
}

console.log('-- Enter through: the first client config that can take the pin is written');
{
  // the review's repro: Claude Desktop has a config without Leeway, Cursor is installed (its folder) without mcp.json
  const a = await enterThrough({ 'Claude Desktop': { mcpServers: { other: { command: 'x' } } }, Cursor: null });
  const desk = a.t('Claude Desktop').path, cursor = a.t('Cursor').path;
  check('the first question (add a Leeway server to Claude Desktop) defaults to y', /has no server that runs leeway-mcp.*\[y\/n\] \(y\): $/.test(a.asked[0] ?? ''), a.asked.join(' | '));
  check('its write question defaults to y too', a.asked.some((q) => /Write this change to .*claude_desktop_config\.json.*\(y\): $/.test(q)), a.asked.join(' | '));
  check('Claude Desktop is written with the pin, the other server kept, a backup made', a.r.written.length === 1 && a.r.written[0].file === desk && read(desk).mcpServers.leeway?.env?.LEEWAY_OWNER_PUBKEY === PIN && read(desk).mcpServers.other?.command === 'x' && fs.existsSync(a.r.written[0].backup ?? ''), JSON.stringify(a.r.written));
  check('once the pin is in one config, the next one defaults to n: Cursor is not created', a.asked.some((q) => /Cursor: .* does not exist\. Create it with a Leeway server\? \[y\/n\] \(n\): $/.test(q)) && !fs.existsSync(cursor), a.asked.join(' | '));
  check('setup ends pinned: no NOT pinned WARNING, it says where', a.r.pinned === true && !/NOT pinned/.test(a.text) && /The owner key is pinned \(LEEWAY_OWNER_PUBKEY\) in /.test(a.text), a.text.slice(-500));

  // the rerun with Enter: the file already has these settings, so it is pinned, nothing else is written
  const asked2 = [], lines2 = [];
  const r2 = await runSetup({ ask: async (q) => { asked2.push(q); return ''; }, out: (l) => lines2.push(l), targets: a.targets, wizard: async () => ({ written: true, clientEnv: { ...ENV } }), doctor: async () => ({ code: 0, text: 'doc' }), ownerState: () => null, isolation: () => ({}) });
  const t2 = lines2.join('\n');
  check('a rerun: the pinned file is up to date and counts as pinned (no NOT pinned WARNING)', r2.pinned === true && r2.written.length === 0 && r2.skipped.some((s) => s.file === desk && s.why === 'up to date') && !/NOT pinned/.test(t2), t2.slice(-500));
  check('... and with the pin in a config, the other client questions default to n', asked2.length > 0 && asked2.every((q) => /\(n\): $/.test(q)) && !fs.existsSync(cursor), asked2.join(' | '));
}

console.log('-- Enter through: an existing Leeway entry without the pin');
{
  const a = await enterThrough({ 'Claude Desktop': { mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'] } } } });
  const desk = a.t('Claude Desktop').path;
  check('the write question defaults to y and the pin is written', a.asked.length >= 1 && /Write this change to .*\(y\): $/.test(a.asked[0]) && read(desk).mcpServers.leeway.env?.LEEWAY_OWNER_PUBKEY === PIN && a.r.pinned === true, a.asked.join(' | '));
}

console.log('-- Enter through still writes nothing where a person must look first');
{
  const a = await enterThrough({ 'Claude Desktop': { mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'], env: { LEEWAY_OWNER_PUBKEY: OTHER } } } } });
  const desk = a.t('Claude Desktop').path;
  check('a config that pins ANOTHER owner key: the WARNING is shown and the write defaults to n', /pins another owner key now/.test(a.text) && a.asked.some((q) => /Write this change to .*claude_desktop_config\.json.*\(n\): $/.test(q)) && read(desk).mcpServers.leeway.env.LEEWAY_OWNER_PUBKEY === OTHER && a.r.written.length === 0, a.asked.join(' | '));
  check('... so setup ends NOT pinned, and the advice names the wizard\'s first question', a.r.pinned === false && /NOT pinned/.test(a.text) && /answer y to "Overwrite it when done\?"/.test(a.text), a.text.slice(-600));

  const b = await enterThrough({ 'Claude Desktop': { mcpServers: { leeway: { command: 'node', args: ['C:/somewhere/else.js'] } } } });
  check('a config whose only "leeway" entry is not Leeway: adding a second server defaults to n', b.asked.length >= 1 && /Add a second, with these settings\? \[y\/n\] \(n\): $/.test(b.asked[0]) && b.r.written.length === 0, b.asked.join(' | '));

  const c = await enterThrough({ 'Claude Desktop': { mcpServers: {} } }, { env: { LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off' } });
  check('no owner key to pin: every client question still defaults to n, nothing is written', c.asked.length >= 1 && c.asked.every((q) => /\(n\): $/.test(q)) && c.r.written.length === 0, c.asked.join(' | '));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
