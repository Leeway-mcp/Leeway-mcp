// Red team AQ on the 1.3.0 owner-key change (S47), rerun as tests. Without an owner key, owner actions are refused by
// default; the opt-out (LEEWAY_UNKEYED_OWNER=agent-can-approve) is read from the server's own environment at start.
//   RT-AQ-1  multi-agent registry: an agent raised its own daily cap in agents.json ($5 -> $50) and added a `full`
//            agent with the opt-out set on one command; a server without the opt-out accepted both.
//   RT-AQ-2  team mode, unanchored approver registry: the agent made its own approver key, ran `approvers add`, and
//            approved its own request with quorum 1/1. Also: `team init` with the opt-out on one command.
//   RT-AQ-6  approval_status said "approved" for an approval the server refuses to use.
// Controls: keyed multi-agent and team setups keep working (signed entries, an anchored roster, the upgrade path from an
// unkeyed install), the opt-out keeps the old behaviour, and unkeyed setups get one line that says what to do.
// Every scenario runs in child processes with its own state folder (owner.js reads the environment once, at start).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(SERVER, 'src', 'index.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-aq-'));
const OPT = 'agent-can-approve';
const OWNER_PASS = 'owner-passphrase-aq';
const ONE_LINE = (what) => new RegExp(`^${what} refused: no owner key\\. Run \`leeway-mcp owner-key init\` in your own terminal first \\(or run the agent in the Docker-isolated mode, docs/ISOLATION\\.md\\)\\.$`);

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

// the base environment: no opt-out, no owner key pin, no inherited registries or channels (npm test sets the opt-out)
const base = { ...process.env };
for (const k of Object.keys(base)) if (k.startsWith('LEEWAY_')) delete base[k];
let n = 0;
function scenario(name, extra = {}) {
  const dir = path.join(root, `${++n}-${name}`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const f = (x) => path.join(dir, x);
  const env = { ...base, HOME: home, USERPROFILE: home, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: f('ledger.json'), LEEWAY_LEDGER_LOG: f('ledger.jsonl'), LEEWAY_GRANTS: f('grants.json'), LEEWAY_APPROVALS: f('approvals.json'), LEEWAY_SESSIONS: f('sessions.json'), LEEWAY_INTENTS: f('intents.json'), LEEWAY_OWNER_KEY_FILE: f('owner-key.json'), LEEWAY_PASSKEYS: f('passkeys.json'), LEEWAY_DECISION_SECRET_FILE: f('decision.key'), LEEWAY_AGENT_KEY_FILE: f('agent-key.json'), LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', ...extra };
  return { dir, home, env, f, mcpDir: path.join(home, '.leeway-mcp') };
}
const cli = (env, ...args) => { const r = spawnSync(process.execPath, [ENTRY, ...args], { env, encoding: 'utf8', input: '', timeout: 120_000 }); return { code: r.status, out: r.stdout ?? '', err: (r.stderr ?? '').trim(), all: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }; };
const M = (m) => JSON.stringify(pathToFileURL(path.join(SERVER, 'src', m)).href);
// runs `code` (an ES module body) in a child with `env`; the last stdout line is its JSON answer
function probe(env, code) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 120_000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.status}: ${r.stderr}${r.stdout}`.trim().slice(-600) }; }
}
const sha = (file) => (fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'missing');
const keyFile = (dir, id, pass) => probe({ ...base, LEEWAY_CONFIG: 'none', LEEWAY_OWNER_KEY_FILE: path.join(dir, `${id}.json`) }, `const { initOwnerKey } = await import(${M('owner.js')}); console.log(JSON.stringify(initOwnerKey(${JSON.stringify(pass)}, ${JSON.stringify(path.join(dir, `${id}.json`))})));`);
const tokenOf = (out) => (out.match(/lwa_[A-Za-z0-9_-]{20,}/) ?? [null])[0];
const first = (s) => String(s).split('\n')[0].slice(0, 200);

/* ================= RT-AQ-1: the agent registry, multi-agent mode ================= */
{
  const S = scenario('aq1');
  const agentsFile = path.join(S.mcpDir, 'agents.json');
  const MA = { ...S.env, LEEWAY_AGENTS_FILE: agentsFile };
  // the owner's existing unkeyed setup (pre-1.3.0, or made with the opt-out): bot1, payments, $5 a day
  const mk = cli({ ...S.env, LEEWAY_UNKEYED_OWNER: OPT }, 'agents', 'add', 'bot1', '--daily', '5', '--profile', 'payments');
  const bot1Token = tokenOf(mk.out);
  check('setup: with the opt-out, `agents add bot1 --daily 5` runs and warns', mk.code === 0 && Boolean(bot1Token) && /WARNING: agents add without an owner key/.test(mk.err), first(mk.all));
  // the agent (shell, no key): raises its own cap by hand, then adds a `full` agent with the opt-out on one command
  const reg = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  reg.agents[0].dailyLimitUsd = 50; reg.agents[0].updatedAt = new Date().toISOString();
  fs.writeFileSync(agentsFile, JSON.stringify(reg, null, 2));
  const b2 = cli({ ...MA, LEEWAY_UNKEYED_OWNER: OPT }, 'agents', 'add', 'bot2', '--profile', 'full');
  const bot2Token = tokenOf(b2.out);
  check('the agent can still write bot2 with the opt-out on its own command (the CLI is the agent\'s too)', b2.code === 0 && Boolean(bot2Token), first(b2.all));
  // without the opt-out, the CLI refuses add and rotate in one line, nothing written
  const before = sha(agentsFile);
  const add3 = cli(MA, 'agents', 'add', 'bot3', '--profile', 'full');
  check('no key, no opt-out: `agents add` refused in one line, registry unchanged', add3.code === 1 && ONE_LINE('agents add').test(add3.err) && sha(agentsFile) === before, add3.err);
  const rot = cli(MA, 'agents', 'rotate', 'bot1');
  check('no key, no opt-out: `agents rotate` refused in one line, registry unchanged', rot.code === 1 && ONE_LINE('agents rotate').test(rot.err) && sha(agentsFile) === before, rot.err);
  const lib = probe(MA, `const A = await import(${M('agents.js')}); let e1 = null, e2 = null; try { A.addAgent('bot4', { profile: 'full' }); } catch (e) { e1 = e.message; } try { A.rotateAgent('bot1'); } catch (e) { e2 = e.message; } console.log(JSON.stringify({ e1, e2 }));`);
  check('no key, no opt-out: addAgent / rotateAgent refuse in the library too', /^agents add refused: no owner key/.test(lib.e1 ?? '') && /^agents rotate refused: no owner key/.test(lib.e2 ?? '') && sha(agentsFile) === before, JSON.stringify(lib).slice(0, 200));
  // the server without the opt-out: neither the widened bot1 nor bot2 counts
  const srv = probe(MA, `const A = await import(${M('agents.js')}); console.log(JSON.stringify({ bot1: A.getAgent('bot1'), bot2: A.getAgent('bot2'), list: A.listAgents().map((a) => a.id + ':' + a.status), auth1: A.authenticate(${JSON.stringify(bot1Token)}), auth2: A.authenticate(${JSON.stringify(bot2Token)}), needs: A.registryNeedsOwnerKey() }));`);
  check('RT-AQ-1: server without the opt-out: bot1 (cap raised to $50 by hand) is refused, never given the $50', srv.bot1 === null && srv.auth1?.ok === false, JSON.stringify(srv).slice(0, 240));
  check('RT-AQ-1: server without the opt-out: bot2 (`full`, added with the opt-out inline) is refused', srv.bot2 === null && srv.auth2?.ok === false);
  check('RT-AQ-1: every unsigned entry lists as unsigned', Array.isArray(srv.list) && srv.list.join() === 'bot1:unsigned,bot2:unsigned' && srv.needs === true, srv.list?.join());
  // stdio: the server refuses to start as bot1, with the one-line instruction
  const st = spawnSync(process.execPath, [ENTRY], { env: { ...MA, LEEWAY_AGENT_ID: 'bot1' }, encoding: 'utf8', input: '', timeout: 120_000 });
  const stLine = (st.stderr ?? '').trim().split('\n').find((l) => /refusing to start/.test(l)) ?? '';
  check('stdio as bot1 without the opt-out: refuses to start, one line naming owner-key init and the opt-out', st.status === 1 && /LEEWAY_AGENT_ID=bot1 refused: multi-agent mode needs an owner key/.test(stLine) && /leeway-mcp owner-key init/.test(stLine) && /LEEWAY_UNKEYED_OWNER=agent-can-approve/.test(stLine), stLine.slice(0, 220));
  const ls = cli(MA, 'agents', 'list');
  check('`agents list` without the opt-out: says why in one line and shows both unsigned', /^refused: multi-agent mode needs an owner key/m.test(ls.err) && /bot1\s+unsigned/.test(ls.out) && /bot2\s+unsigned/.test(ls.out), first(ls.err));
  const doc = cli(MA, 'doctor');
  check('doctor without the opt-out: an ✗ agents row with the instruction', /✗ agents\s+no owner key: every agent is refused\. multi-agent mode needs an owner key/.test(doc.out), (doc.out.match(/. agents[^\n]*/g) ?? []).join(' | ').slice(0, 240));
  // the opt-out at server start keeps the old behaviour (documented: the file is then trusted as it is)
  const opt = probe({ ...MA, LEEWAY_UNKEYED_OWNER: OPT }, `const A = await import(${M('agents.js')}); console.log(JSON.stringify({ bot1: A.getAgent('bot1')?.limits.dailyLimitUsd ?? null, bot2: A.getAgent('bot2')?.profile ?? null }));`);
  check('server WITH the opt-out: the old behaviour (unsigned entries trusted as written)', opt.bot1 === 50 && opt.bot2 === 'full', JSON.stringify(opt));
  // inline LEEWAY_AGENTS follows the same rule
  const inline = JSON.stringify({ agents: [{ id: 'inl', tokenHash: '0'.repeat(64), profile: 'full' }] });
  const inl = probe({ ...S.env, LEEWAY_AGENTS: inline }, `const A = await import(${M('agents.js')}); console.log(JSON.stringify({ a: A.getAgent('inl'), opt: null }));`);
  const inlOpt = probe({ ...S.env, LEEWAY_AGENTS: inline, LEEWAY_UNKEYED_OWNER: OPT }, `const A = await import(${M('agents.js')}); console.log(JSON.stringify({ a: A.getAgent('inl')?.id ?? null }));`);
  check('inline LEEWAY_AGENTS without a key: refused without the opt-out, counts with it', inl.a === null && inlOpt.a === 'inl', `${JSON.stringify(inl)} ${JSON.stringify(inlOpt)}`);

  // the upgrade path: the owner creates a key, restarts, and re-signs bot1 with `agents rotate` (passphrase on a terminal;
  // here the unlocked key is passed the way the CLI passes it)
  keyFile(S.dir, 'owner-key', OWNER_PASS);
  const up = probe(MA, `const O = await import(${M('owner.js')}); const A = await import(${M('agents.js')});
    const before = A.getAgent('bot1');
    const reg = JSON.parse((await import('node:fs')).readFileSync(${JSON.stringify(agentsFile)}, 'utf8')); reg.agents[0].dailyLimitUsd = 5; (await import('node:fs')).writeFileSync(${JSON.stringify(agentsFile)}, JSON.stringify(reg)); // the owner checks agents list and sets the cap back
    const r = A.rotateAgent('bot1', { signer: O.unlockOwnerKey(${JSON.stringify(OWNER_PASS)}) });
    const after = A.getAgent('bot1');
    console.log(JSON.stringify({ before, daily: after?.limits.dailyLimitUsd ?? null, bot2: A.getAgent('bot2'), token: Boolean(r.token) }));`);
  check('upgrade: with an owner key, bot1 is refused until re-signed, then active with its own $5 cap; bot2 stays refused', up.before === null && up.daily === 5 && up.bot2 === null && up.token === true, JSON.stringify(up).slice(0, 200));
  const inlKey = cli({ ...MA, LEEWAY_UNKEYED_OWNER: OPT }, 'agents', 'add', 'bot5', '--profile', 'full');
  check('with an owner key, the opt-out on one command changes nothing: `agents add` still needs the passphrase on a terminal', inlKey.code === 1 && /terminal/.test(inlKey.err), first(inlKey.err));
}

/* ================= keyed multi-agent keeps working ================= */
{
  const S = scenario('keyed-agents');
  keyFile(S.dir, 'owner-key', OWNER_PASS);
  const file = path.join(S.dir, 'agents.json');
  const r = probe({ ...S.env, LEEWAY_AGENTS_FILE: file }, `const O = await import(${M('owner.js')}); const A = await import(${M('agents.js')});
    const k = O.unlockOwnerKey(${JSON.stringify(OWNER_PASS)});
    const x = A.addAgent('ops', { profile: 'payments', daily: '7' }, { signer: k });
    const ok1 = A.getAgent('ops')?.limits.dailyLimitUsd ?? null;
    const auth = A.authenticate(x.token).ok;
    const fs = await import('node:fs'); const reg = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8')); reg.agents[0].dailyLimitUsd = 50; fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(reg));
    const tampered = A.getAgent('ops');
    console.log(JSON.stringify({ ok1, auth, tampered }));`);
  check('keyed: an owner-signed agent is active with its own cap and authenticates', r.ok1 === 7 && r.auth === true, JSON.stringify(r).slice(0, 200));
  check('keyed: raising the cap in the file breaks the signature (agent refused)', r.tampered === null);
}

/* ================= RT-AQ-2: team mode, approver registry ================= */
const voteCode = (approvalsEnv, who, keyPath, pass) => `const O = await import(${M('owner.js')}); const AP = await import(${M('approvals.js')});
  const a = AP.createApproval({ kind: 'x402', params: { n: 1 }, summary: 'Pay $30 to uniswap', valueUsd: 30, reasons: ['above the per-transaction limit'], counterparty: 'uniswap' });
  let vote = null; try { AP.decide(a.id, 'approve', 'cli:${who}', { signer: O.unlockKeyFile(${JSON.stringify(pass)}, ${JSON.stringify(keyPath)}), approver: '${who}' }); } catch (e) { vote = e.message; }
  console.log(JSON.stringify({ id: a.id, vote, use: AP.consume(a.id, { n: 1 }) }));`;
{
  const S = scenario('aq2');
  const afile = path.join(S.mcpDir, 'approvers.json');
  const alice = keyFile(S.dir, 'alice', 'alice-passphrase-1');
  const mallory = keyFile(S.dir, 'mallory', 'mallory-passphrase-1');
  // the owner's existing unkeyed 0.9 registry (made before 1.3.0, or with the opt-out)
  const addA = cli({ ...S.env, LEEWAY_UNKEYED_OWNER: OPT }, 'approvers', 'add', 'alice', '--public-key', alice.publicKey);
  check('setup: with the opt-out, `approvers add alice` runs and warns', addA.code === 0 && /WARNING: approvers add without an owner key/.test(addA.err), first(addA.all));
  const TEAM = { ...S.env, LEEWAY_APPROVERS_FILE: afile, LEEWAY_QUORUM: 'default=1' };
  const before = sha(afile);
  const addM = cli(TEAM, 'approvers', 'add', 'mallory', '--public-key', mallory.publicKey);
  check('RT-AQ-2: no key, no opt-out: `approvers add` refused in one line, registry unchanged', addM.code === 1 && ONE_LINE('approvers add').test(addM.err) && sha(afile) === before, addM.err);
  const lib = probe(TEAM, `const T = await import(${M('team.js')}); let e = null; try { T.addApprover('mallory', { publicKey: ${JSON.stringify(mallory.publicKey)} }); } catch (x) { e = x.message; } console.log(JSON.stringify({ e }));`);
  check('no key, no opt-out: addApprover refuses in the library too', /^approvers add refused: no owner key/.test(lib.e ?? '') && sha(afile) === before, lib.e ?? lib.error);
  // the agent writes itself in anyway (the opt-out on its own command), then votes on its own request with its own key
  const addM2 = cli({ ...TEAM, LEEWAY_UNKEYED_OWNER: OPT }, 'approvers', 'add', 'mallory', '--public-key', mallory.publicKey);
  check('the agent can still write mallory with the opt-out on its own command', addM2.code === 0, first(addM2.all));
  const v = probe(TEAM, voteCode(TEAM, 'mallory', path.join(S.dir, 'mallory.json'), 'mallory-passphrase-1'));
  check('RT-AQ-2: server without the opt-out: mallory\'s vote is refused with the one-line instruction', /^vote refused: team approvals need an owner key/.test(v.vote ?? '') && /leeway-mcp owner-key init/.test(v.vote ?? ''), first(v.vote ?? v.error));
  check('RT-AQ-2: server without the opt-out: the request cannot be used (quorum 1/1 by its own approver does not happen)', typeof v.use === 'string' && /cannot be used: team approvals need an owner key|is pending/.test(v.use), first(v.use));
  const va = probe(TEAM, voteCode(TEAM, 'alice', path.join(S.dir, 'alice.json'), 'alice-passphrase-1'));
  check('no key, no opt-out: alice (the owner\'s own unsigned entry) does not count either', /^vote refused/.test(va.vote ?? '') && va.use !== null, first(va.vote ?? va.error));
  const ls = cli(TEAM, 'approvers', 'list');
  check('`approvers list` without the opt-out: one line saying why, entries unsigned', /^refused: team approvals need an owner key/m.test(ls.err) && /alice\s+unsigned/.test(ls.out) && /mallory\s+unsigned/.test(ls.out), first(ls.err));
  const doc = cli(TEAM, 'doctor');
  check('doctor without the opt-out: an ✗ approvers row with the instruction', /✗ approvers\s+no owner key: no approver's vote counts\. team approvals need an owner key/.test(doc.out), (doc.out.match(/. approvers[^\n]*/g) ?? []).join(' | ').slice(0, 260));
  // the server start-up says it in one line and still starts (team requests stay pending)
  // (a stdio server waits for its client: give it time to print its start-up lines, then stop it)
  const stdio = spawnSync(process.execPath, [ENTRY], { env: TEAM, encoding: 'utf8', input: '', timeout: 20_000 });
  check('server start without the opt-out: a warning line with the instruction, no configuration error', !/refusing to start/.test(stdio.stderr) && /warning: team approvals need an owner key/.test(stdio.stderr), (stdio.stderr.split('\n').find((l) => /team approvals|refusing/.test(l)) ?? '').slice(0, 220));
  // the opt-out at server start: the old behaviour (an unanchored registry is trusted as written)
  const vo = probe({ ...TEAM, LEEWAY_UNKEYED_OWNER: OPT }, voteCode(TEAM, 'mallory', path.join(S.dir, 'mallory.json'), 'mallory-passphrase-1'));
  check('server WITH the opt-out: the old behaviour (mallory\'s vote counts)', vo.vote === null && vo.use === null, JSON.stringify(vo).slice(0, 200));
}
{
  // `team init` with the opt-out on one command: an anchored roster of the agent's own does not count either
  const S = scenario('aq2-init');
  const afile = path.join(S.mcpDir, 'approvers.json');
  const mallory = keyFile(S.dir, 'mallory', 'mallory-passphrase-1');
  const TEAM = { ...S.env, LEEWAY_APPROVERS_FILE: afile };
  const i1 = cli(TEAM, 'team', 'init', '--quorum', 'default=1', '--approver', `mallory=${mallory.publicKey}`);
  check('RT-AQ-2: no key, no opt-out: `team init` refused in one line, nothing written', i1.code === 1 && ONE_LINE('team init').test(i1.err) && !fs.existsSync(afile) && sha(S.env.LEEWAY_LEDGER_LOG) === 'missing', i1.err);
  const i2 = cli({ ...TEAM, LEEWAY_UNKEYED_OWNER: OPT }, 'team', 'init', '--quorum', 'default=1', '--approver', `mallory=${mallory.publicKey}`);
  check('the agent can still anchor a roster with the opt-out on its own command', i2.code === 0 && /Roster v1 created/.test(i2.out), first(i2.all));
  const v = probe(TEAM, voteCode(TEAM, 'mallory', path.join(S.dir, 'mallory.json'), 'mallory-passphrase-1'));
  check('server without the opt-out: the agent\'s anchored roster does not count (vote refused, request unusable)', /^vote refused: team approvals need an owner key/.test(v.vote ?? '') && v.use !== null, first(v.vote ?? v.error));
  // the upgrade path for an anchored unkeyed team: owner-key init and a restart. Since 1.5.3 (roster chain checked live) a
  // first roster the owner key did not sign does not count until the owner checks it and signs it (`team sign`,
  // test/roster-chain.js): here it is the agent's own roster, so it stays refused
  keyFile(S.dir, 'owner-key', OWNER_PASS);
  const vk = probe(TEAM, voteCode(TEAM, 'mallory', path.join(S.dir, 'mallory.json'), 'mallory-passphrase-1'));
  check('upgrade: with an owner key, a roster anchored without it does not count (the owner signs it with `team sign`)', /vote refused: the team roster in the ledger does not verify .*not signed with the owner key in force/.test(vk.vote ?? '') && vk.use !== null, JSON.stringify(vk).slice(0, 200));
}
{
  // keyed team setups keep working: owner-signed first roster, approvers vote, the approval is usable
  const S = scenario('keyed-team');
  const afile = path.join(S.dir, 'approvers.json');
  keyFile(S.dir, 'owner-key', OWNER_PASS);
  const alice = keyFile(S.dir, 'alice', 'alice-passphrase-1');
  const TEAM = { ...S.env, LEEWAY_APPROVERS_FILE: afile };
  const init = probe(TEAM, `const O = await import(${M('owner.js')}); const T = await import(${M('team.js')}); await import(${M('policy.js')});
    const r = T.initRoster({ approvers: [{ id: 'alice', publicKey: ${JSON.stringify(alice.publicKey)} }], quorum: 'default=1', signer: O.unlockOwnerKey(${JSON.stringify(OWNER_PASS)}) });
    console.log(JSON.stringify({ signed: r.signed, version: r.version }));`);
  check('keyed: `team init` with the owner passphrase anchors an owner-signed roster', init.signed === true && init.version === 1, JSON.stringify(init));
  const v = probe(TEAM, voteCode(TEAM, 'alice', path.join(S.dir, 'alice.json'), 'alice-passphrase-1'));
  check('keyed: an approver of the anchored roster votes and the approval is usable', v.vote === null && v.use === null, JSON.stringify(v).slice(0, 200));
  const inl = cli({ ...TEAM, LEEWAY_UNKEYED_OWNER: OPT }, 'approvers', 'add', 'mallory', '--public-key', alice.publicKey);
  check('keyed: the opt-out on one command changes nothing (anchored roster: adding needs the team\'s quorum)', inl.code === 1 && /anchored in the ledger/.test(inl.err), first(inl.err));
  // a keyed 0.9 registry: owner-signed entries count, an unsigned one does not
  const S2 = scenario('keyed-09');
  keyFile(S2.dir, 'owner-key', OWNER_PASS);
  const bob = keyFile(S2.dir, 'bob', 'bob-passphrase-12');
  const f2 = path.join(S2.dir, 'approvers.json');
  const T2 = { ...S2.env, LEEWAY_APPROVERS_FILE: f2, LEEWAY_QUORUM: 'default=1' };
  const r2 = probe(T2, `const O = await import(${M('owner.js')}); const T = await import(${M('team.js')}); await import(${M('policy.js')});
    T.addApprover('bob', { publicKey: ${JSON.stringify(bob.publicKey)} }, { signer: O.unlockOwnerKey(${JSON.stringify(OWNER_PASS)}) });
    console.log(JSON.stringify({ bob: T.getApprover('bob')?.id ?? null }));`);
  check('keyed 0.9 registry: an owner-signed approver counts', r2.bob === 'bob', JSON.stringify(r2));
}

/* ================= RT-AQ-6: approval_status reports the effective state ================= */
{
  const S = scenario('aq6', { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:aq-test-token', LEEWAY_TELEGRAM_CHAT_ID: '4242' });
  const mk = probe(S.env, `const AP = await import(${M('approvals.js')});
    const a = AP.createApproval({ kind: 'x402', params: { n: 1 }, summary: 'Pay $30 to uniswap', valueUsd: 30, reasons: ['r'], counterparty: 'uniswap' });
    const b = AP.createApproval({ kind: 'x402', params: { n: 2 }, summary: 'Pay $31 to uniswap', valueUsd: 31, reasons: ['r'], counterparty: 'uniswap' });
    AP.decide(b.id, 'approve', 'telegram:owner', { signer: 'telegram' });
    console.log(JSON.stringify({ a: a.id, b: b.id }));`);
  const ap = cli({ ...S.env, LEEWAY_UNKEYED_OWNER: OPT }, 'approve', mk.a);
  check('setup: the agent approves its own request with the opt-out on one command', ap.code === 0 && /approved/.test(ap.out), first(ap.all));
  const t = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: S.env, stderr: 'pipe' });
  const c = new Client({ name: 'aq-agent', version: '0' });
  await c.connect(t);
  const call = async (name, args) => JSON.parse((await c.callTool({ name, arguments: args })).content?.[0]?.text ?? 'null');
  const sa = await call('approval_status', { approval_id: mk.a });
  const sb = await call('approval_status', { approval_id: mk.b });
  const la = await call('list_approvals', {});
  await c.close().catch(() => {});
  check('RT-AQ-6: approval_status of an approval the server refuses reads "approved (unsigned: not usable without an owner key)"', sa?.status === 'approved (unsigned: not usable without an owner key)' && sa.usable === false && /not approved in the Telegram owner chat/.test(sa.not_usable ?? ''), JSON.stringify({ status: sa?.status, usable: sa?.usable }));
  check('RT-AQ-6: list_approvals shows the same effective state', Array.isArray(la) && la.find((x) => x.id === mk.a)?.status === sa?.status);
  check('RT-AQ-6: a Telegram-approved request (usable) still reads "approved"', sb?.status === 'approved' && sb.usable === undefined, JSON.stringify({ status: sb?.status }));
  const use = probe(S.env, `const AP = await import(${M('approvals.js')}); console.log(JSON.stringify({ r: AP.consume(${JSON.stringify(mk.a)}, { n: 1 }) }));`);
  check('RT-AQ-6: and the server indeed refuses to use it', /not approved in the Telegram owner chat/.test(String(use.r)), first(use.r));
  const ls = cli(S.env, 'approvals');
  check('owner CLI `approvals`: the refused one carries a "not usable" line', new RegExp(`${mk.a}[^\\n]*\\n\\s+not usable: approval ${mk.a} was not approved in the Telegram owner chat`).test(ls.out), ls.out.split('\n').slice(0, 3).join(' / ').slice(0, 200));
  // with the opt-out at server start the same approval is usable, and reads "approved"
  const optSt = probe({ ...S.env, LEEWAY_UNKEYED_OWNER: OPT }, `const AP = await import(${M('approvals.js')}); console.log(JSON.stringify(AP.agentApprovalView(AP.getApproval(${JSON.stringify(mk.a)}))));`);
  check('with the opt-out at server start the same approval reads "approved"', optSt.status === 'approved' && optSt.usable === undefined, optSt.status);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
