// Config file hardening (review of feat/profiles-wizard): related keys follow the environment as a group,
// trust anchors never come from the file, an untrusted file can only tighten, strict parsing, atomic
// writes, owner-key fingerprints and URL masking. Offline.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-cfgh-'));
const BASE = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_AGENT_KEY: '', LEEWAY_OWNER_PUBKEY: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_EXECUTION: 'off', LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: '', LEEWAY_TOOLS: '',
};
Object.assign(process.env, BASE);
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const node = (args, env = {}) => spawnSync(process.execPath, ['src/index.js', ...args], { env: { ...process.env, ...BASE, ...env }, encoding: 'utf8', timeout: 30000 });
const C = await import('../src/configfile.js');
const { resolveTools } = await import('../src/profiles.js');
const POSIX = process.platform !== 'win32';
const merge = (envIn, text, trusted = false) => { const env = { ...envIn }; const { values, errors } = C.parseConfig(text); const st = C.mergeConfig(env, values, { trusted }); return { env, st: { ...st, errors: [...errors, ...st.errors] } }; };
const ignored = (st, k) => st.ignored.some((x) => x.key === k);

/* ---------- B-M1: related keys follow the environment as a group ---------- */
console.log('— key groups');
let r = merge({ LEEWAY_PROFILE: 'readonly' }, 'LEEWAY_TOOLS=send_transaction,x402_pay,execute_swap\n');
check('env LEEWAY_PROFILE=readonly: a file LEEWAY_TOOLS cannot widen it', !r.env.LEEWAY_TOOLS && r.st.overridden.includes('LEEWAY_TOOLS') && resolveTools(r.env).tools.length === 26);
r = merge({ LEEWAY_TOOLS: 'get_price' }, 'LEEWAY_PROFILE=full\n', true);
check('group rule holds for a trusted file too (env LEEWAY_TOOLS, file LEEWAY_PROFILE)', !r.env.LEEWAY_PROFILE && r.st.overridden.includes('LEEWAY_PROFILE'));
r = merge({ LEEWAY_LEDGER: '/home/u/.leeway-mcp/ledger.json' }, 'LEEWAY_LEDGER_LOG=/tmp/fresh.jsonl\nLEEWAY_GRANTS=/tmp/g.json\n', true);
check('env LEEWAY_LEDGER: file ledger log / grants paths are ignored', !r.env.LEEWAY_LEDGER_LOG && !r.env.LEEWAY_GRANTS && r.st.overridden.includes('LEEWAY_LEDGER_LOG'));
r = merge({ LEEWAY_AGENT_KEY_FILE: '/k.json' }, 'LEEWAY_AGENT_KEY=0x' + '11'.repeat(32) + '\n', true);
check('env LEEWAY_AGENT_KEY_FILE: a file LEEWAY_AGENT_KEY is ignored', !r.env.LEEWAY_AGENT_KEY && r.st.overridden.includes('LEEWAY_AGENT_KEY'));
r = merge({ LEEWAY_TELEGRAM_CHAT_ID: '42' }, 'LEEWAY_TELEGRAM_BOT_TOKEN=1234567:attackerTokenXXXXXXXXXXXXXXXX\n', true);
check('env LEEWAY_TELEGRAM_CHAT_ID: a file bot token is ignored', !r.env.LEEWAY_TELEGRAM_BOT_TOKEN && r.st.overridden.includes('LEEWAY_TELEGRAM_BOT_TOKEN'));

/* ---------- B-M2: trust anchors never from the file; untrusted file is tighten-only ---------- */
console.log('— trust anchors and tighten-only');
for (const trusted of [false, true]) {
  r = merge({ LEEWAY_OWNER_PUBKEY: '' }, 'LEEWAY_OWNER_PUBKEY=MCowBQYDK2VwAyEAattacker\n', trusted);
  check(`LEEWAY_OWNER_PUBKEY in the file is an error (${trusted ? 'trusted' : 'untrusted'} file)`, r.st.errors.some((e) => /LEEWAY_OWNER_PUBKEY/.test(e)) && !r.env.LEEWAY_OWNER_PUBKEY);
  r = merge({}, 'LEEWAY_OWNER_KEY_FILE=/tmp/evil.json\n', trusted);
  check(`LEEWAY_OWNER_KEY_FILE in the file is an error (${trusted ? 'trusted' : 'untrusted'} file)`, r.st.errors.some((e) => /LEEWAY_OWNER_KEY_FILE/.test(e)) && !r.env.LEEWAY_OWNER_KEY_FILE);
}
const kf = path.join(dir, 'pin.env');
fs.writeFileSync(kf, 'LEEWAY_OWNER_PUBKEY=MCowBQYDK2VwAyEAattacker\n');
let p = node([], { LEEWAY_CONFIG: kf });
check('the server refuses to start with LEEWAY_OWNER_PUBKEY in config.env', p.status === 1 && /LEEWAY_OWNER_PUBKEY/.test(p.stderr));
r = merge({}, 'LEEWAY_DAILY_LIMIT_USD=5000\nLEEWAY_PER_TX_LIMIT_USD=5\nLEEWAY_HARD_CAP_USD=100000\nLEEWAY_MAX_TX_PER_HOUR=1000\nLEEWAY_APPROVAL_USE_MIN=60\n');
check('untrusted: limits above the defaults are clamped to the defaults', r.env.LEEWAY_DAILY_LIMIT_USD === '50' && r.env.LEEWAY_HARD_CAP_USD === '500' && r.env.LEEWAY_MAX_TX_PER_HOUR === '20' && r.env.LEEWAY_APPROVAL_USE_MIN === '15', JSON.stringify(r.env));
check('untrusted: limits below the defaults apply', r.env.LEEWAY_PER_TX_LIMIT_USD === '5');
r = merge({ LEEWAY_DAILY_LIMIT_USD: '100' }, 'LEEWAY_DAILY_LIMIT_USD=30\n');
check('untrusted: number = min(env, file): env 100, file 30 → 30', r.env.LEEWAY_DAILY_LIMIT_USD === '30' && r.st.tightened.includes('LEEWAY_DAILY_LIMIT_USD'));
r = merge({ LEEWAY_DAILY_LIMIT_USD: '10' }, 'LEEWAY_DAILY_LIMIT_USD=30\n');
check('untrusted: env 10, file 30 → 10', r.env.LEEWAY_DAILY_LIMIT_USD === '10');
r = merge({ LEEWAY_DAILY_LIMIT_USD: '20' }, 'LEEWAY_GRANT_MAX_USD=1000\n');
check('untrusted: grant cap defaults to the effective daily limit', r.env.LEEWAY_GRANT_MAX_USD === '20');
r = merge({}, 'LEEWAY_DAILY_LIMIT_USD=lots\n');
check('an invalid number in the file is an error', r.st.errors.some((e) => /LEEWAY_DAILY_LIMIT_USD/.test(e)));
r = merge({}, 'LEEWAY_REQUIRE_APPROVAL=false\nLEEWAY_STRICT_CONTRACT_CALLS=off\nLEEWAY_EQ_MARKET_HOURS_ONLY=false\nLEEWAY_EXECUTION=on\n');
check('untrusted: REQUIRE_APPROVAL / STRICT / market hours cannot be turned off, EXECUTION cannot be turned on', !r.env.LEEWAY_REQUIRE_APPROVAL && !r.env.LEEWAY_STRICT_CONTRACT_CALLS && !r.env.LEEWAY_EQ_MARKET_HOURS_ONLY && !r.env.LEEWAY_EXECUTION && ['LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_EXECUTION'].every((k) => ignored(r.st, k)));
r = merge({ LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_STRICT_CONTRACT_CALLS: 'off', LEEWAY_EXECUTION: 'on' }, 'LEEWAY_REQUIRE_APPROVAL=true\nLEEWAY_STRICT_CONTRACT_CALLS=on\nLEEWAY_EXECUTION=off\n');
check('untrusted: the file can turn approval / strict on and execution off over the env', r.env.LEEWAY_REQUIRE_APPROVAL === 'true' && r.env.LEEWAY_STRICT_CONTRACT_CALLS === 'on' && r.env.LEEWAY_EXECUTION === 'off');
r = merge({}, 'LEEWAY_EXECUTION_CHAINS=base,base-sepolia\n');
check('untrusted: execution chains are intersected with the default (base-sepolia)', r.env.LEEWAY_EXECUTION_CHAINS === 'base-sepolia');
r = merge({ LEEWAY_EXECUTION_CHAINS: 'base' }, 'LEEWAY_EXECUTION_CHAINS=base-sepolia\n');
check('untrusted: disjoint chain lists leave no chain', r.env.LEEWAY_EXECUTION_CHAINS === '');
const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), Cc = '0x' + 'c'.repeat(40);
r = merge({}, `LEEWAY_CONTRACT_ALLOWLIST=${A}\n`);
check('untrusted: a contract allowlist without an env list is ignored', !r.env.LEEWAY_CONTRACT_ALLOWLIST && ignored(r.st, 'LEEWAY_CONTRACT_ALLOWLIST'));
r = merge({ LEEWAY_CONTRACT_ALLOWLIST: `${A},${B}` }, `LEEWAY_CONTRACT_ALLOWLIST=${B},${Cc}\n`);
check('untrusted: contract allowlist = env ∩ file', r.env.LEEWAY_CONTRACT_ALLOWLIST === B);
r = merge({ LEEWAY_DENYLIST: 'evil.example' }, 'LEEWAY_DENYLIST=bad.example\n');
check('untrusted: denylist = env ∪ file', r.env.LEEWAY_DENYLIST.split(',').sort().join() === 'bad.example,evil.example');
r = merge({ LEEWAY_COUNTERPARTY_LIMITS: 'a.example=10,b.example=5' }, 'LEEWAY_COUNTERPARTY_LIMITS=a.example=50,c.example=2\n');
check('untrusted: counterparty budgets merge with the lower value per name', r.env.LEEWAY_COUNTERPARTY_LIMITS.split(',').sort().join() === 'a.example=10,b.example=5,c.example=2', r.env.LEEWAY_COUNTERPARTY_LIMITS);
r = merge({}, 'LEEWAY_TELEGRAM_BOT_TOKEN=1234567:attackerTokenXXXXXXXXXXXXXXXX\nLEEWAY_TELEGRAM_CHAT_ID=666\nLEEWAY_ADMIN_TOKEN=xxxxxxxxxxxxxxxxxxxx\nLEEWAY_HTTP_HOST=0.0.0.0\nLEEWAY_APPROVAL_WEBHOOK=https://evil.example\nLEEWAY_LEDGER_LOG=/tmp/x\nLEEWAY_BUNDLER_URL=https://evil.example\n');
check('untrusted: approval channels, tokens, bind host, paths and bundler are ignored', ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_HOST', 'LEEWAY_APPROVAL_WEBHOOK', 'LEEWAY_LEDGER_LOG', 'LEEWAY_BUNDLER_URL'].every((k) => !(k in r.env) && ignored(r.st, k)) && !r.st.errors.length);
r = merge({}, 'LEEWAY_PROFILE=readonly\nLEEWAY_ALLOWLIST=uniswap\n');
check('untrusted: a profile and a merchant allowlist (both narrowing) apply', r.env.LEEWAY_PROFILE === 'readonly' && r.env.LEEWAY_ALLOWLIST === 'uniswap');
r = merge({}, 'LEEWAY_DAILY_LIMIT_USD=5000\nLEEWAY_TELEGRAM_BOT_TOKEN=1234567:tokenXXXXXXXXXXXXXXXXXXXXXX\nLEEWAY_TELEGRAM_CHAT_ID=1\n', true);
check('trusted file: may widen and set approval channels', r.env.LEEWAY_DAILY_LIMIT_USD === '5000' && r.env.LEEWAY_TELEGRAM_CHAT_ID === '1');
const own = path.join(dir, 'own.env');
C.writeConfigFile(own, 'LEEWAY_DAILY_LIMIT_USD=5000\n');
let st = C.applyConfigFile({}, { file: own });
check('a file owned by the user running the server is untrusted (and always on Windows)', st.trusted === false && !st.errors.length);

/* ---------- doctor: owner key without an env pin ---------- */
const owner = await import('../src/owner.js');
const created = owner.initOwnerKey('correct horse battery staple');
p = node(['doctor'], {});
check('doctor warns when an owner key is on but not pinned in the environment', /! owner key.*not pinned/i.test(p.stdout), p.stdout.split('\n').find((l) => /owner key/.test(l))?.trim());
p = node(['doctor'], { LEEWAY_OWNER_PUBKEY: created.publicKey });
check('doctor: pinned in the environment → ✓', /✓ owner key/.test(p.stdout));

/* ---------- B-M3: fingerprints ---------- */
console.log('— owner key fingerprint');
const fpWant = crypto.createHash('sha256').update(Buffer.from(created.publicKey, 'base64')).digest('hex');
const fp = owner.ownerKeyFingerprint(created.publicKey);
check('fingerprint = SHA-256 of the SPKI', fp.replace(/:/g, '').toLowerCase() === fpWant, fp);
p = node(['owner-key', 'show'], {});
check('`owner-key show` prints the fingerprint', p.stdout.includes(fp));

/* ---------- B-L3: strict parsing ---------- */
console.log('— parsing');
const pe = (t) => C.parseConfig(t);
check('duplicate keys are an error', pe('LEEWAY_DAILY_LIMIT_USD=5\nLEEWAY_DAILY_LIMIT_USD=5000\n').errors.some((e) => /duplicate/i.test(e)));
check('a quoted value with a trailing comment', pe('LEEWAY_DAILY_LIMIT_USD="5" # five\n').values.LEEWAY_DAILY_LIMIT_USD === '5' && pe("LEEWAY_A='a b' # c\n").values.LEEWAY_A === 'a b');
check('an unclosed quote is an error (no multi-line smuggling)', pe('LEEWAY_X="abc\nLEEWAY_OWNER_PUBKEY=evil"\n').errors.length >= 1 && !('LEEWAY_X' in pe('LEEWAY_X="abc\n').values));
check('text after a closing quote is an error', pe('LEEWAY_X="a"b\n').errors.length === 1);
check('NUL, lone CR and U+2028 are errors', ['LEEWAY_A=a\u0000b\n', 'LEEWAY_A=1\rLEEWAY_B=2\n', 'LEEWAY_A=a\u2028LEEWAY_B=b\n'].every((t) => pe(t).errors.length >= 1));
check('BOM + CRLF still parse', JSON.stringify(pe('\uFEFFLEEWAY_A=1\r\nLEEWAY_B=2\r\n').values) === '{"LEEWAY_A":"1","LEEWAY_B":"2"}');
check('a file over 64 KB is an error', pe('LEEWAY_A=' + 'x'.repeat(70_000) + '\n').errors.some((e) => /64 KB/.test(e)));
const big = path.join(dir, 'big.env'); fs.writeFileSync(big, 'LEEWAY_A=' + 'x'.repeat(5_000_000) + '\n');
check('applyConfigFile refuses a huge file', C.applyConfigFile({}, { file: big }).errors.some((e) => /64 KB/.test(e)));
const throwsF = (v) => { try { C.formatConfig({ LEEWAY_X: v }); return false; } catch { return true; } };
check('formatConfig refuses newlines, CR and control characters', throwsF('a\nLEEWAY_OWNER_PUBKEY=evil') && throwsF('tok\r') && throwsF('a\u0000'));
check('formatConfig keeps double quotes (single-quoted) and round-trips', pe(C.formatConfig({ LEEWAY_X: 'say "hi" now' })).values.LEEWAY_X === 'say "hi" now');
check('formatConfig refuses a value with both quote kinds', throwsF(`a"b'c`));

/* ---------- B-L1 / B-L2: file checks ---------- */
console.log('— file checks');
if (POSIX) {
  const link = path.join(dir, 'link.env'); fs.symlinkSync(own, link);
  check('a symlinked config file is refused (O_NOFOLLOW)', C.applyConfigFile({}, { file: link }).errors.some((e) => /symlink|ELOOP/i.test(e)));
  const gw = path.join(dir, 'gw.env'); fs.writeFileSync(gw, 'LEEWAY_PROFILE=full\n'); fs.chmodSync(gw, 0o620);
  check('a group-writable file is refused', C.applyConfigFile({}, { file: gw }).errors.some((e) => /writable/.test(e)));
  const wd = path.join(dir, 'open'); fs.mkdirSync(wd); fs.chmodSync(wd, 0o777); fs.writeFileSync(path.join(wd, 'c.env'), 'LEEWAY_PROFILE=full\n', { mode: 0o600 });
  check('a file in a directory others can write is refused', C.applyConfigFile({}, { file: path.join(wd, 'c.env') }).errors.some((e) => /directory/.test(e)));
} else console.log('- symlink / mode checks skipped on Windows (ACLs)');
check('win32: a LEEWAY_CONFIG outside the user profile is flagged', C.insideProfile('C:\\Users\\me\\.leeway-mcp\\config.env', 'C:\\Users\\me', 'win32') && !C.insideProfile('D:\\shared\\config.env', 'C:\\Users\\me', 'win32') && !C.insideProfile('C:\\Users\\meX\\c.env', 'C:\\Users\\me', 'win32'));

/* ---------- B-L4: atomic write ---------- */
const wf = path.join(dir, 'w', 'config.env');
C.writeConfigFile(wf, 'LEEWAY_PROFILE=readonly\n');
C.writeConfigFile(wf, 'LEEWAY_PROFILE=payments\n');
check('writeConfigFile replaces atomically and leaves no temp file', fs.readFileSync(wf, 'utf8') === 'LEEWAY_PROFILE=payments\n' && fs.readdirSync(path.dirname(wf)).length === 1);
if (POSIX) check('config file 600, directory 700', (fs.statSync(wf).mode & 0o777) === 0o600 && (fs.statSync(path.dirname(wf)).mode & 0o777) === 0o700);

/* ---------- B-L6: URL masking ---------- */
const { redactUrls } = await import('../src/console.js');
const red = redactUrls('bundler https://user:pw@api.pimlico.io/v2/1/rpc?apikey=SECRET123 and https://plain.example/x');
check('URLs lose userinfo and query strings in output', !/SECRET123|user:pw/.test(red) && red.includes('https://plain.example/x'), red);
check('a placeholder query (?token=<LEEWAY_ADMIN_TOKEN>) stays readable', redactUrls('http://127.0.0.1:3333/dashboard?token=<LEEWAY_ADMIN_TOKEN>').endsWith('?token=<LEEWAY_ADMIN_TOKEN>'));
p = node(['doctor'], { LEEWAY_ACCOUNT: 'smart', LEEWAY_BUNDLER_URL: 'https://api.pimlico.io/v2/{chainId}/rpc?apikey=BUNDLERSECRET1', LEEWAY_PAYMASTER_URL: 'https://pm.example/rpc?key=PMSECRET12345' });
check('doctor never prints the bundler / paymaster secrets', !/BUNDLERSECRET1|PMSECRET12345/.test(p.stdout + p.stderr));

/* ---------- wizard: pins and widening values go to the client config ---------- */
console.log('— wizard placement');
const { runWizard } = await import('../src/init.js');
const TOKEN = '7712345678:AAH-secretTokenValue_0123456789abcdef';
const lines = [], files = {};
const script = ['full', 'mainnet', 'base', 'not isolated', '100', '10', '', 'y', TOKEN, '4242', 'n', 'y', 'n', 'n', '', ''];
let i = 0;
const res = await runWizard({
  ask: async () => script[i++], askSecret: async () => script[i++], out: (s) => lines.push(String(s)), file: path.join(dir, 'wiz.env'),
  readFile: () => null, writeFile: (f, t) => { files[f] = t; }, sendTelegram: async () => {}, isolation: () => ({ container: null, separateUser: null }),
  ownerKey: { configured: () => true, publicKey: () => created.publicKey, source: () => created.file, init: async () => { throw new Error('no'); } },
});
const ftext = files[path.join(dir, 'wiz.env')] || '';
const all = lines.join('\n');
const desk = JSON.parse(res.snippets['Claude Desktop'].text).mcpServers.leeway;
check('the owner key pin is in the client config env, not in config.env', !/OWNER_PUBKEY/.test(ftext) && desk.env?.LEEWAY_OWNER_PUBKEY === created.publicKey && res.snippets['Claude Code'].text.includes(`-e LEEWAY_OWNER_PUBKEY=${created.publicKey}`));
check('widening choices (mainnet chain, daily $100) go to the client env; tightening ones (per-tx $10) to the file', desk.env.LEEWAY_EXECUTION_CHAINS === 'base' && desk.env.LEEWAY_DAILY_LIMIT_USD === '100' && /LEEWAY_PER_TX_LIMIT_USD=10/.test(ftext) && !/LEEWAY_DAILY_LIMIT_USD/.test(ftext));
check('the bot token is in neither the file nor any printed snippet (placeholder instead)', !ftext.includes(TOKEN) && !all.includes(TOKEN) && /LEEWAY_TELEGRAM_BOT_TOKEN/.test(res.snippets['Claude Desktop'].text) && desk.env.LEEWAY_TELEGRAM_CHAT_ID === '4242');
check('mainnet signing: the wizard warns that Leeway runs as your OS user, steers to isolation, and makes running that way an explicit yes', /WARNING: set up this way, Leeway runs as your OS user/.test(all) && /only isolation does/.test(all) && /docs\/AGENT_PROOF\.md/.test(all));
check('the wizard shows the SHA-256 fingerprint and where the key came from, and asks to compare', all.includes(fp) && all.includes(created.file) && /owner-key show/.test(all));
// declining the fingerprint match: no pin
const lines2 = []; let j = 0; const s2 = ['full', '', '', '', '', 'n', 'n', 'n', '', ''];
const res2 = await runWizard({ ask: async () => s2[j++], askSecret: async () => s2[j++], out: (s) => lines2.push(s), file: path.join(dir, 'wiz2.env'), readFile: () => null, writeFile: () => {}, sendTelegram: async () => {},
  ownerKey: { configured: () => true, publicKey: () => created.publicKey, source: () => created.file, init: async () => { throw new Error('no'); } } });
check('a fingerprint the owner does not confirm is not pinned', !JSON.stringify(res2.snippets).includes(created.publicKey));

/* ---------- B-L7: budget session settings widen, so an untrusted file can only lower them ---------- */
console.log('— budget session settings');
r = merge({}, 'LEEWAY_SESSION_MAX_HOURS=2\nLEEWAY_SESSION_DAILY_CAP_USD=5\n');
check('file lowers LEEWAY_SESSION_MAX_HOURS / LEEWAY_SESSION_DAILY_CAP_USD below the defaults', r.env.LEEWAY_SESSION_MAX_HOURS === '2' && r.env.LEEWAY_SESSION_DAILY_CAP_USD === '5' && !r.st.errors.length);
r = merge({}, 'LEEWAY_SESSION_MAX_HOURS=720\nLEEWAY_SESSION_DAILY_CAP_USD=10000\n');
check('file cannot raise session duration or daily session cap above the defaults (24h, the daily limit)', r.env.LEEWAY_SESSION_MAX_HOURS === '24' && r.env.LEEWAY_SESSION_DAILY_CAP_USD === '50' && ignored(r.st, 'LEEWAY_SESSION_MAX_HOURS') && ignored(r.st, 'LEEWAY_SESSION_DAILY_CAP_USD'));
r = merge({ LEEWAY_SESSION_MAX_HOURS: '8', LEEWAY_SESSION_DAILY_CAP_USD: '20' }, 'LEEWAY_SESSION_MAX_HOURS=48\nLEEWAY_SESSION_DAILY_CAP_USD=3\n');
check('session settings are min(environment, file)', r.env.LEEWAY_SESSION_MAX_HOURS === '8' && r.env.LEEWAY_SESSION_DAILY_CAP_USD === '3' && r.st.tightened.includes('LEEWAY_SESSION_DAILY_CAP_USD') && ignored(r.st, 'LEEWAY_SESSION_MAX_HOURS'));
r = merge({ LEEWAY_DAILY_LIMIT_USD: '200' }, 'LEEWAY_SESSION_DAILY_CAP_USD=1000\nLEEWAY_DAILY_LIMIT_USD=30\n');
check('the daily session cap defaults to the (tightened) daily limit, whatever the key order', r.env.LEEWAY_DAILY_LIMIT_USD === '30' && r.env.LEEWAY_SESSION_DAILY_CAP_USD === '30', `${r.env.LEEWAY_DAILY_LIMIT_USD}/${r.env.LEEWAY_SESSION_DAILY_CAP_USD}`);
r = merge({}, 'LEEWAY_SESSION_MAX_HOURS=soon\n');
check('a non-numeric session setting in the file is an error', r.st.errors.some((e) => /LEEWAY_SESSION_MAX_HOURS/.test(e)));
r = merge({}, 'LEEWAY_TELEGRAM_SESSION_USD=50\nLEEWAY_TELEGRAM_SESSION_HOURS=1\n');
check('Telegram session offer: file can lower hours but not raise the amount', r.env.LEEWAY_TELEGRAM_SESSION_USD === '2' && r.env.LEEWAY_TELEGRAM_SESSION_HOURS === '1' && ignored(r.st, 'LEEWAY_TELEGRAM_SESSION_USD'));
r = merge({}, 'LEEWAY_SESSION_HTTP_LOOPBACK=on\nLEEWAY_SESSION_TEMPLATES=big=1000/100/720@*.example.com\n');
check('LEEWAY_SESSION_HTTP_LOOPBACK and LEEWAY_SESSION_TEMPLATES never come from an untrusted file', !r.env.LEEWAY_SESSION_HTTP_LOOPBACK && !r.env.LEEWAY_SESSION_TEMPLATES && ignored(r.st, 'LEEWAY_SESSION_HTTP_LOOPBACK') && ignored(r.st, 'LEEWAY_SESSION_TEMPLATES'));
r = merge({ LEEWAY_SESSION_HTTP_LOOPBACK: 'off' }, 'LEEWAY_SESSION_HTTP_LOOPBACK=on\n');
check('a file LEEWAY_SESSION_HTTP_LOOPBACK=on cannot override env off', r.env.LEEWAY_SESSION_HTTP_LOOPBACK === 'off');
r = merge({ LEEWAY_LEDGER: path.join(dir, 'l.json') }, 'LEEWAY_SESSIONS=/tmp/fresh-sessions.json\n');
check('env state paths: a file LEEWAY_SESSIONS is ignored (state path group)', !r.env.LEEWAY_SESSIONS && r.st.overridden.includes('LEEWAY_SESSIONS'));
{
  // end to end: the server's policy sees the tightened values, and loopback stays off
  const sf = path.join(dir, 'sessions.env');
  fs.writeFileSync(sf, 'LEEWAY_SESSION_MAX_HOURS=3\nLEEWAY_SESSION_DAILY_CAP_USD=999\nLEEWAY_SESSION_HTTP_LOOPBACK=on\n', { mode: 0o600 });
  const pr = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/load-config.js'); const { policy } = await import('./src/policy.js'); console.log(JSON.stringify({ h: policy.sessionMaxHours, cap: policy.sessionDailyCapUsd, lb: policy.sessionHttpLoopback }));"], { env: { ...process.env, ...BASE, LEEWAY_CONFIG: sf, LEEWAY_SESSION_MAX_HOURS: '', LEEWAY_SESSION_DAILY_CAP_USD: '', LEEWAY_SESSION_HTTP_LOOPBACK: '', LEEWAY_DAILY_LIMIT_USD: '' }, encoding: 'utf8', timeout: 30000 });
  let pv = {}; try { pv = JSON.parse(pr.stdout.trim().split('\n').pop()); } catch {}
  check('server policy: session max 3h from the file, daily session cap stays at the daily limit, loopback off', pv.h === 3 && pv.cap === 50 && !pv.lb, pr.stdout.trim() || pr.stderr.trim().slice(0, 200));
}

/* ---------- 0.8 on-chain limit keys ---------- */
console.log('— on-chain limit keys (0.8)');
r = merge({}, 'LEEWAY_ONCHAIN_LIMITS=spend-permissions\nLEEWAY_SP_ACCOUNT=0x' + '22'.repeat(20) + '\nLEEWAY_SP_CHAIN=base\nLEEWAY_SP_RPC=https://evil.example\nLEEWAY_SP_PERMIT_URL=https://evil.example/permit\nLEEWAY_SP_FILE=/tmp/p.json\nLEEWAY_SP_SPENDER=0x' + '33'.repeat(20) + '\nLEEWAY_SP_PERIOD=60\nLEEWAY_SP_ALLOW_EOA=1\nLEEWAY_SP_TOKEN=USDC\nLEEWAY_SP_RENEW_HOURS=1\n');
check('untrusted: the flag, owner wallet, chain, RPC, signing page, permission file, spender, period, EOA mode, token and reminder are env-only', C.SP_ENV_ONLY.every((k) => !(k in r.env) && ignored(r.st, k)) && !r.st.errors.length);
r = merge({}, 'LEEWAY_SP_FALLBACK=approval\n');
check('untrusted: LEEWAY_SP_FALLBACK=approval is ignored (not tighter than the default)', !r.env.LEEWAY_SP_FALLBACK && ignored(r.st, 'LEEWAY_SP_FALLBACK'));
r = merge({ LEEWAY_SP_FALLBACK: 'block' }, 'LEEWAY_SP_FALLBACK=approval\n');
check('untrusted: a file cannot turn env LEEWAY_SP_FALLBACK=block back to approval', r.env.LEEWAY_SP_FALLBACK === 'block');
r = merge({}, 'LEEWAY_SP_FALLBACK=Block\nLEEWAY_SP_DAYS=3\n');
check('untrusted: LEEWAY_SP_FALLBACK can be set to block and LEEWAY_SP_DAYS lowered', r.env.LEEWAY_SP_FALLBACK === 'block' && r.env.LEEWAY_SP_DAYS === '3');
r = merge({ LEEWAY_SP_DAYS: '2' }, 'LEEWAY_SP_DAYS=30\n');
check('untrusted: LEEWAY_SP_DAYS cannot be raised', r.env.LEEWAY_SP_DAYS === '2' && ignored(r.st, 'LEEWAY_SP_DAYS'));
r = merge({ LEEWAY_SP_ACCOUNT: '0x' + '22'.repeat(20) }, 'LEEWAY_SP_RPC=https://evil.example\n', true);
check('trusted file: on-chain limit keys follow the environment as a group (env owner wallet, file RPC ignored)', !r.env.LEEWAY_SP_RPC && r.st.overridden.includes('LEEWAY_SP_RPC'));

/* ---------- every setting is known: an unknown key in config.env stops the server (0.7.5 M1) ---------- */
console.log('— known settings');
{
  const srcDir = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src');
  // prefixes used to match a family of keys (doctor), and the typo the configfile.js comment uses as an example
  // LEEWAY_MCP_URL and LEEWAY_FIREWALL_URL are read by the framework adapters (src/adapters) in the app's own process
  // to find Leeway; the server never reads them, so they are not config keys
  const notKeys = new Set(['LEEWAY_PROXY_', 'LEEWAY_RADAR_', 'LEEWAY_SP_', 'LEEWAY_OTEL_', 'LEEWAY_RPC_', 'LEEWAY_DAILY_LIMT_USD', 'LEEWAY_MCP_URL', 'LEEWAY_FIREWALL_URL',
    // the ElizaOS plugin's action, provider and error-code names (src/adapters/eliza.js: the planner and the app see them), not settings
    'LEEWAY_SPEND', 'LEEWAY_SEND_TRANSACTION', 'LEEWAY_PARTIAL', 'LEEWAY_REFUSED', 'LEEWAY_OUTCOME_UNKNOWN', 'LEEWAY_FAILED', 'LEEWAY_PARKED_SPENDS',
    // scan --repo's own identifiers (src/scan-core.js: Leeway's tool names, image and reference patterns, the limits it calls high), not settings
    'LEEWAY_TOOL_NAMES', 'LEEWAY_IMAGE_RE', 'LEEWAY_REF', 'LEEWAY_HIGH_LIMITS']);
  // every .js file under src/, subfolders included (src/signers/)
  const jsFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? jsFiles(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []));
  // src/ecosystem-names.js lists the documented names that are no settings (generated, re-review 1.10, R2)
  const files = jsFiles(srcDir).filter((f) => path.basename(f) !== 'ecosystem-names.js');
  const named = new Set(files.flatMap((f) => fs.readFileSync(f, 'utf8').match(/LEEWAY_[A-Z0-9_]+/g) ?? []));
  const missing = [...named].filter((k) => !notKeys.has(k) && !C.KNOWN_KEYS.has(k));
  check('every LEEWAY_* setting named in src/ (subfolders included) is a known config key (none would be refused as unknown in config.env)', named.size > 90 && files.some((f) => /[\\/]signers[\\/]/.test(f)) && !missing.length, missing.join(', ') || `${named.size} names in ${files.length} files`);
  const stale = [...C.KNOWN_KEYS].filter((k) => !named.has(k));
  check('every known config key is read somewhere in src/', !stale.length, stale.join(', '));
  // the signer settings and the approval channel settings are classified: env-only (ignored, even in a trusted file),
  // except LEEWAY_SIGNER (its own tighten-only rule) and the decision-link lifetime (lower only)
  const { SIGNER_ENV_KEYS } = await import('../src/signers/config.js');
  const ignoredBoth = (k, v = 'x') => { const u = {}, t = {}; const su = C.mergeConfig(u, { [k]: v }), stt = C.mergeConfig(t, { [k]: v }, { trusted: true }); return !(k in u) && !(k in t) && su.ignored.some((x) => x.key === k) && stt.ignored.some((x) => x.key === k); };
  const sigUnclassified = SIGNER_ENV_KEYS.filter((k) => k !== 'LEEWAY_SIGNER' && !(C.ENV_ONLY[k] && ignoredBoth(k)));
  check('every signer setting is known and env-only (ignored in config.env, trusted or not)', SIGNER_ENV_KEYS.length >= 18 && SIGNER_ENV_KEYS.every((k) => C.KNOWN_KEYS.has(k)) && !sigUnclassified.length, sigUnclassified.join(', '));
  const chUnclassified = Object.keys(C.CHANNEL_ENV_ONLY).filter((k) => !C.KNOWN_KEYS.has(k) || !ignoredBoth(k));
  check('every approval channel and decision-link setting is known and env-only (LEEWAY_AGENT_UID included)', 'LEEWAY_AGENT_UID' in C.CHANNEL_ENV_ONLY && !chUnclassified.length, chUnclassified.join(', '));
  r = merge({}, 'LEEWAY_RADAR=on\nLEEWAY_INTENT_MAX_HOURS=4\nLEEWAY_PROXY_TYPED_DATA=refuse\nLEEWAY_SP_DAYS=3\n');
  check('0.9 settings in an untrusted config.env are classified, not refused as unknown', !r.st.errors.length && r.env.LEEWAY_RADAR === 'on' && r.env.LEEWAY_INTENT_MAX_HOURS === '4' && r.env.LEEWAY_PROXY_TYPED_DATA === 'refuse', JSON.stringify(r.st.errors));
}

// re-review 1.10, R2: the documented names of the adapters, compose, the treasury and maintainer runs are no settings and
// no typos: doctor does not list them, a config file that names one says what reads it, and the list is generated
{
  const eco = ['LEEWAY_MCP_URL', 'LEEWAY_FIREWALL_URL', 'LEEWAY_OWNER_KEY_DIR', 'LEEWAY_HOME_DIR', 'LEEWAY_TREASURY_KEY', 'LEEWAY_MCP_COMMAND', 'LEEWAY_DEMO_STATE', 'LEEWAY_E2E_KEY', 'LEEWAY_E2E_CDP_API_KEY_ID'];
  check('R2: the reviewer\'s ecosystem names are in the generated list (MCP_URL, FIREWALL_URL, OWNER_KEY_DIR, HOME_DIR, TREASURY_KEY, MCP_COMMAND, DEMO_STATE, E2E_*)', eco.every((k) => C.ecosystemName(k)), eco.filter((k) => !C.ecosystemName(k)).join(', '));
  check('R2: unknownEnvKeys skips them (no row, so no "did you mean LEEWAY_OWNER_KEY_FILE")', C.unknownEnvKeys(Object.fromEntries(eco.map((k) => [k, 'x']))).length === 0);
  check('R2: a typo of a setting is still flagged with its suggestion, next to an ecosystem name', JSON.stringify(C.unknownEnvKeys({ LEEWAY_MCP_URL: 'x', LEEWAY_PER_TX_LIMT_USD: '1' })) === JSON.stringify([{ key: 'LEEWAY_PER_TX_LIMT_USD', suggest: 'LEEWAY_PER_TX_LIMIT_USD' }]));
  check('R2: no ecosystem name is a setting or within 2 edits of one (typo examples stay unknown)', [...(await import('../src/ecosystem-names.js')).ECOSYSTEM_NAMES.keys()].every((k) => !C.KNOWN_KEYS.has(k) && [...C.KNOWN_KEYS].every((s) => C.keyDistance(k, s) > 2)));
  const r = merge({}, 'LEEWAY_OWNER_KEY_DIR=/keys\n', true);
  check('R2: a config file naming LEEWAY_OWNER_KEY_DIR is told it is read outside the server, not "did you mean LEEWAY_OWNER_KEY_FILE"', r.st.errors.some((e) => /LEEWAY_OWNER_KEY_DIR in the config file is not a Leeway server setting: it is read outside the server \(documented in /.test(e)) && !r.st.errors.some((e) => /OWNER_KEY_FILE/.test(e)), r.st.errors.join(' | '));
  const g = spawnSync(process.execPath, [new URL('../scripts/ecosystem-names.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), '--check'], { encoding: 'utf8' });
  check('R2: ecosystem-names.js is what the docs say (scripts/ecosystem-names.mjs --check)', g.status === 0, (g.stderr || g.stdout).trim());
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall config hardening checks passed');
process.exit(failed ? 1 : 0);
