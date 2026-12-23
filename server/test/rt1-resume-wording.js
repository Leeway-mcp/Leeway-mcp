// RT1-3 (red team 1.9.0 pass 1): with an owner key the Telegram owner chat can stop spending but cannot resume it, so no
// text Leeway shows (the refusal reason, the agent self-stop message to the owner, the stop_spending tool's answer) may
// still offer "/resume in the Telegram owner chat". Without an owner key the texts name only the ways the install has
// (hands-on review 1.9.0 final, D): the chat when there is one, `leeway-mcp resume` with the unkeyed opt-out, and neither
// "(owner key)" nor the chat when there is no way at all; doctor's fix line under the stop switch too.
// Each case runs in its own child process (the owner key is read once at start), all state in a scratch folder.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = (f) => pathToFileURL(path.join(SERVER, 'src', f)).href;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt1-resume-'));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const pubB64 = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const script = `
const P = await import(${JSON.stringify(SRC('policy.js'))});
const S = await import(${JSON.stringify(SRC('selfstop.js'))});
const O = await import(${JSON.stringify(SRC('owner.js'))});
const stop = { by: 'agent', since: new Date().toISOString(), reason: 'test', until: null };
const msg = S.selfStopMessage({ stop, reason: 'test', before: null, unnotified: 0 });
const tool = await S.agentStopSpending({ reason: 'test' }, { notify: async () => [] });
console.log(JSON.stringify({ keyed: O.ownerKeyConfigured(), reason: P.stopReason(stop), msg, next: tool.next, status: tool.status }));
`;
function run(name, extra) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  const env = {
    ...clean, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_SELF_STOP: '1',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
    LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
    HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'), TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'),
    ...extra,
  };
  fs.mkdirSync(env.TEMP, { recursive: true });
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: SERVER, env, encoding: 'utf8', timeout: 60_000 });
  let o = {};
  try { o = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { console.log(r.stdout, r.stderr); }
  return Object.assign(o, { env });
}
const cli = (env, ...args) => spawnSync(process.execPath, ['src/index.js', ...args], { cwd: SERVER, env, encoding: 'utf8', timeout: 90_000 });
// the stop switch row of doctor and its fix line, after `leeway-mcp stop`
const doctorStopRow = (env) => {
  const st = cli(env, 'stop', '--reason', 'rt1 test');
  const d = cli(env, 'doctor');
  const lines = String(d.stdout ?? '').split('\n');
  const i = lines.findIndex((l) => /stop switch/.test(l));
  return { stopped: st.status === 0, row: i < 0 ? '' : lines.slice(i, i + 2).join('\n'), out: d.stdout + d.stderr };
};

const TG = /\/resume(<\/code>)? in the Telegram owner chat/;
const k = run('keyed', { LEEWAY_OWNER_PUBKEY: pubB64 });
check('keyed: the owner key is in force in the child', k.keyed === true);
check('keyed: the refusal reason names the terminal resume only', /leeway-mcp resume/.test(k.reason ?? '') && !TG.test(k.reason ?? ''), k.reason);
check('keyed: the self-stop message to the owner offers no Telegram /resume', /leeway-mcp resume/.test(k.msg ?? '') && !TG.test(k.msg ?? ''));
check('keyed: the stop_spending answer offers no Telegram /resume', k.status === 'stopped' && /Only the owner can resume/.test(k.next ?? '') && !TG.test(k.next ?? ''), k.next);
check('keyed: the texts say the resume is signed with the owner key', /owner key/.test(k.reason ?? '') && /owner key/.test(k.msg ?? '') && /owner key/.test(k.next ?? ''));

const KEYED = /signed with the owner key|\(owner key\)/;
const u = run('unkeyed', { LEEWAY_OWNER_PUBKEY: '', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
check('no owner key, the opt-out: the key is not in force in the child', u.keyed === false);
check('no owner key, the opt-out, no chat: the refusal reason names `leeway-mcp resume` only', /leeway-mcp resume/.test(u.reason ?? '') && !TG.test(u.reason ?? '') && !KEYED.test(u.reason ?? ''), u.reason);
check('no owner key, the opt-out, no chat: the self-stop message too', /leeway-mcp resume/.test(u.msg ?? '') && !TG.test(u.msg ?? '') && !KEYED.test(u.msg ?? ''));
check('no owner key, the opt-out, no chat: the stop_spending answer too', /Only the owner can resume \(leeway-mcp resume in their terminal\)/.test(u.next ?? '') && !TG.test(u.next ?? '') && !KEYED.test(u.next ?? ''), u.next);

// a Telegram owner chat (a made-up token: nothing is sent, the notifier is a mock)
const t = run('unkeyed-tg', { LEEWAY_OWNER_PUBKEY: '', LEEWAY_TELEGRAM_BOT_TOKEN: '123456:rt1-made-up-token', LEEWAY_TELEGRAM_CHAT_ID: '4242' });
check('no owner key, a Telegram owner chat: the refusal reason offers /resume there, not the terminal', TG.test(t.reason ?? '') && !/leeway-mcp resume/.test(t.reason ?? '') && !KEYED.test(t.reason ?? ''), t.reason);
check('no owner key, a Telegram owner chat: the self-stop message and the stop_spending answer offer it', TG.test(t.msg ?? '') && TG.test(t.next ?? ''), t.next);

const n = run('none', { LEEWAY_OWNER_PUBKEY: '' });
const NONE = /no owner key, no Telegram owner chat and no LEEWAY_UNKEYED_OWNER opt-out/;
check('no owner key, no chat, no opt-out: the refusal reason says nothing can resume yet, with no chat or owner key', NONE.test(n.reason ?? '') && !TG.test(n.reason ?? '') && !KEYED.test(n.reason ?? ''), n.reason);
check('no owner key, no chat, no opt-out: the self-stop message too', NONE.test(n.msg ?? '') && !TG.test(n.msg ?? '') && !KEYED.test(n.msg ?? ''), n.msg);
check('no owner key, no chat, no opt-out: the stop_spending answer too', n.status === 'stopped' && NONE.test(n.next ?? '') && !TG.test(n.next ?? '') && !KEYED.test(n.next ?? ''), n.next);

// doctor's fix line under the stop switch (D): a fresh home with no key and no chat (the chat case is resumeAdvice's,
// covered in ux190-owner-ux.js; a doctor with a bot token would call Telegram)
const dn = doctorStopRow(n.env);
check('doctor, no key and no chat: the stop switch fix line names neither the chat nor "(owner key)"', dn.stopped && /stop switch/.test(dn.row) && !TG.test(dn.row) && !KEYED.test(dn.row) && /nothing on this install/i.test(dn.row), dn.row || dn.out.slice(-600));

fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
