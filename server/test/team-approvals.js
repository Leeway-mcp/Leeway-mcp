// Team approvals (roadmap 1.0): an approver registry, M-of-N quorum rules, one signed vote per approver, deny veto,
// Telegram group presses tied to the approver's Telegram user id, the CLI `--as` signers, ledger entries for every vote,
// and quorum for grants, sessions and intent mandates. Offline: no RPC, no Telegram API (callbacks are fed directly).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-team-'));
const log = path.join(dir, 'ledger.jsonl');
const approversFile = path.join(dir, 'approvers.json');
const approvalsFile = path.join(dir, 'approvals.json');
const grantsFile = path.join(dir, 'grants.json');
const keypair = () => crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const K = { alice: keypair(), bob: keypair(), carol: keypair(), mallory: keypair() };
const TG = { alice: '111', bob: '222', carol: '333', mallory: '999' };
const registry = { approvers: [
  { id: 'alice', name: 'Alice', publicKey: spki(K.alice), telegram: Number(TG.alice), roles: ['treasurer'] },
  { id: 'bob', name: 'Bob', publicKey: spki(K.bob), telegram: TG.bob, roles: ['treasurer'] },
  { id: 'carol', name: 'Carol', publicKey: spki(K.carol), telegram: Number(TG.carol) },
] };
fs.writeFileSync(approversFile, JSON.stringify(registry, null, 2), { mode: 0o600 });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const QUORUM = 'default=1;over:100=2;authority=2;agent:treasury=2;kind:grant=2@treasurer;over:1000=2@treasurer';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: grantsFile, LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: approvalsFile, LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:team-test-token', LEEWAY_TELEGRAM_CHAT_ID: '-100777', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'treasury', tokenHash: sha('t-token'), profile: 'full' }, { id: 'ops', tokenHash: sha('o-token'), profile: 'full' }] }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
  LEEWAY_APPROVERS_FILE: approversFile, LEEWAY_APPROVERS: '', LEEWAY_QUORUM: QUORUM, LEEWAY_QUORUM_DENY_VETO: '',
  LEEWAY_POLICY_FILE: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  // these checks run without an owner key: since 1.3.0 the product counts unsigned approver entries (and approves without
  // a key) only with the owner's explicit opt-out, so they run with it (owner.js, team.js signedOk)
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_MAX') || k.startsWith('LEEWAY_GRANT_MAX_HOURS')) delete process.env[k];

const { configErrors } = await import('../src/config.js');
await import('../src/agents.js');
const T = await import('../src/team.js');
const P = await import('../src/policy.js');
const A = await import('../src/approvals.js');
const { handleCallback, approvalButtons, approvalText } = await import('../src/telegram.js');
const { proposeIntent, decideIntent, getIntent, intentCallbackTag } = await import('../src/intents.js');
const { mergeConfig } = await import('../src/configfile.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (threw: ${e.message})`), false); } };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const readItems = () => JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items;
const editItem = (id, fn) => { const d = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')); fn(d.items.find((x) => x.id === id)); fs.writeFileSync(approvalsFile, JSON.stringify(d, null, 2)); };
let n = 0;
const params = (extra = {}) => ({ kind: 'tx', chain: 'base-sepolia', to: '0x' + '1'.repeat(40), data: '0x', value: String(++n), ...extra });
const ask = (valueUsd, { agentId = 'ops', kind = 'tx', authority = false, p = params({ agent: agentId }) } = {}) => ({ p, a: A.createApproval({ kind, params: p, summary: `test $${valueUsd}`, valueUsd, reasons: ['test'], agentId, agentName: agentId, authority }) });
const as = (id) => ({ signer: K[id].privateKey, approver: id });
const press = (who, data, chat = '-100777') => handleCallback({ message: { chat: { id: chat }, message_id: 1 }, from: { id: Number(TG[who]), username: who }, data });

try {
  check('start-up: no configuration error', configErrors.length === 0, configErrors.join('; '));
  /* ---------- registry ---------- */
  check('team mode is on with the registry file', T.teamEnabled() && T.teamErrors().length === 0, T.teamErrors().join('; '));
  check('three active approvers, roles and Telegram ids read', T.listApprovers().filter((a) => a.status === 'active').length === 3 && T.getApprover('alice').roles.includes('treasurer') && T.approverByTelegram(222)?.id === 'bob');
  const pr = T.parseRegistry(JSON.stringify({ approvers: [registry.approvers[0], { ...registry.approvers[1], telegram: TG.alice }, { id: 'x', publicKey: 'AAAA' }, { id: 'Bad Id', publicKey: spki(K.mallory) }] }));
  check('registry: duplicate Telegram id, a non-Ed25519 key and a bad id are errors', pr.errors.length === 3 && pr.errors.some((e) => /Telegram user id/.test(e)) && pr.errors.some((e) => /publicKey/.test(e)) && pr.errors.some((e) => /id must be/.test(e)), pr.errors.join(' | '));
  check('registry: unknown fields are refused', T.parseRegistry(JSON.stringify([{ ...registry.approvers[0], weight: 5 }])).errors.some((e) => /unknown field "weight"/.test(e)));

  /* ---------- quorum rules ---------- */
  check('rules: a small request needs 1', T.needCount(T.requirementFor({ kind: 'tx', valueUsd: 10, agentId: 'ops' })) === 1);
  check('rules: over:100 needs 2', T.needCount(T.requirementFor({ kind: 'tx', valueUsd: 150, agentId: 'ops' })) === 2);
  check('rules: an unpriced value counts as over every threshold (2 treasurers)', T.requirementFor({ kind: 'tx', valueUsd: null }).some((r) => r.key === 'over:1000' && r.role === 'treasurer'));
  check('rules: authority and agent:treasury need 2', T.needCount(T.requirementFor({ valueUsd: 1, authority: true })) === 2 && T.needCount(T.requirementFor({ valueUsd: 1, agentId: 'treasury' })) === 2);
  check('rules only raise: a lower rule next to default=2 still needs 2', (() => { const q = T.parseQuorum('default=2;over:5=1'); return q.errors.length === 0 && q.rules.find((r) => r.key === 'default').n === 2; })());
  check('rules: invalid syntax and N=0 are errors', T.parseQuorum('over:abc=2;default=0;weird=1').errors.length === 3);
  check('rules: the same rule twice keeps the higher N', T.parseQuorum('authority=2;authority=3').rules[0].n === 3);

  /* ---------- quorum met / unmet ---------- */
  const r1 = ask(150);
  check('a team request records its quorum (2) in the ledger at creation', r1.a.quorum?.required === 2 && P.ledgerQuorumNeed(r1.a.id)?.need.some((x) => x.key === 'over:100' && x.n === 2));
  const v1 = A.decide(r1.a.id, 'approve', 'cli:alice', as('alice'));
  check('quorum unmet: one of two approvals leaves it pending', v1.status === 'pending' && v1.quorum.approved_by.join() === 'alice' && !v1.quorum.met, v1.quorum.progress);
  check('quorum unmet: it cannot be used', /is pending/.test(A.consume(r1.a.id, r1.p, 'ops') ?? ''));
  check('the vote is a ledger entry (approval_vote, signature hash; a key vote carries its signature and use-by for offline checks)', lines().some((e) => e.kind === 'approval_vote' && e.subject === 'approval' && e.target === r1.a.id && e.approver === 'alice' && e.decision === 'approve' && /^[0-9a-f]{16}$/.test(e.sigHash) && typeof e.sig === 'string' && sha(e.sig).slice(0, 16) === e.sigHash && e.useBy === readItems().find((x) => x.id === r1.a.id).useBy));
  check('no approval_decided entry before the quorum is met', !lines().some((e) => e.kind === 'approval_decided' && e.approval === r1.a.id));
  /* same approver twice */
  check('the same approver twice is refused (counts once)', throws(() => A.decide(r1.a.id, 'approve', 'cli:alice', as('alice')), /already decided/));
  editItem(r1.a.id, (a) => { a.votes = [a.votes[0], a.votes[0], { ...a.votes[0] }]; });
  check('a vote duplicated in approvals.json still counts once', A.getApproval(r1.a.id).quorum.approved_by.length === 1 && A.getApproval(r1.a.id).status === 'pending');
  check('tally: [v, v] counts one approver', T.tally({ subject: 'approval', id: r1.a.id, hash: readItems().find((x) => x.id === r1.a.id).paramsHash, useBy: readItems().find((x) => x.id === r1.a.id).useBy }, readItems().find((x) => x.id === r1.a.id).votes, [{ key: 'default', n: 2, role: null }]).approvers.length === 1);
  const v2 = A.decide(r1.a.id, 'approve', 'cli:bob', as('bob'));
  check('quorum met: the second approver approves it', v2.status === 'approved' && v2.quorum.met && v2.quorum.approved_by.sort().join() === 'alice,bob', v2.quorum.progress);
  check('one approval_decided entry when the quorum is met', lines().filter((e) => e.kind === 'approval_decided' && e.approval === r1.a.id && e.decision === 'approve').length === 1);
  check('a third vote after approval is refused', throws(() => A.decide(r1.a.id, 'approve', 'cli:carol', as('carol')), /already approved/));
  check('quorum met: it is used once', A.consume(r1.a.id, r1.p, 'ops') === null && /already used/.test(A.consume(r1.a.id, r1.p, 'ops') ?? ''));
  const r2 = ask(10);
  check('a small request is approved by one approver', A.decide(r2.a.id, 'approve', 'cli:carol', as('carol')).status === 'approved' && A.consume(r2.a.id, r2.p, 'ops') === null);
  check('approving without an approver identity is refused in team mode', (() => { const r = ask(10); return throws(() => A.decide(r.a.id, 'approve', 'cli'), /approve as a registered approver/); })());
  check('a CLI vote needs the approver\'s own key', (() => { const r = ask(10); return throws(() => A.decide(r.a.id, 'approve', 'cli:alice', { signer: K.bob.privateKey, approver: 'alice' }), /not approver alice's registered key/) && throws(() => A.decide(r.a.id, 'approve', 'cli:alice', { approver: 'alice' }), /must sign this decision/); })());
  check('an unknown approver id is refused', (() => { const r = ask(10); return throws(() => A.decide(r.a.id, 'approve', 'cli:mallory', as('mallory')), /not an active registered approver/); })());

  /* ---------- authority: the quorum is bound in the ledger, not in the file ---------- */
  const r3 = ask(10, { authority: true });
  check('an authority change needs 2', r3.a.quorum.required === 2);
  editItem(r3.a.id, (a) => { a.authority = false; a.valueUsd = 1; a.need = []; });
  A.decide(r3.a.id, 'approve', 'cli:alice', as('alice'));
  check('editing value / authority in approvals.json does not lower the recorded quorum', A.getApproval(r3.a.id).status === 'pending');

  const r3b = ask(10);
  editItem(r3b.a.id, (a) => { a.useBy = new Date(Date.now() + 30 * 864e5).toISOString(); });
  check('a use-by time stretched in approvals.json before the votes voids the request', throws(() => A.decide(r3b.a.id, 'approve', 'cli:alice', as('alice')), /no quorum recorded/));
  check('the stretched request can still be denied', A.decide(r3b.a.id, 'deny', 'cli:alice', as('alice')).status === 'denied');

  /* ---------- Telegram: group presses tied to the approver registry ---------- */
  const r4 = ask(150);
  const tag = A.callbackTag(r4.a.id, 'ap');
  check('team mode: the message shows the quorum and only Approve / Deny buttons', /Quorum: <b>2<\/b>/.test(approvalText({ ...A.getApproval(r4.a.id), details: {} })) && approvalButtons({ ...A.getApproval(r4.a.id), grantable: true, counterparty: '0x' + '1'.repeat(40) }).flat().every((b) => /^(ap|dn):/.test(b.callback_data)));
  check('a non-approver in the group is refused', /Not authorised: you are not a registered approver/.test(press('mallory', `ap:${r4.a.id}:${tag}`)) && A.getApproval(r4.a.id).quorum.approved_by.length === 0);
  check('an approver pressing in another chat is refused', press('alice', `ap:${r4.a.id}:${tag}`, '42') === 'Not authorised' && A.getApproval(r4.a.id).quorum.approved_by.length === 0);
  const t1 = press('alice', `ap:${r4.a.id}:${tag}`);
  check('first approver\'s press is one vote (the buttons stay: no ✅ yet)', /^Vote recorded for alice: 1\/2/.test(t1), t1);
  check('the same approver pressing again counts once', /already decided/.test(press('alice', `ap:${r4.a.id}:${tag}`)));
  check('a grant button press is refused in team mode', /grants and sessions are created from the CLI/.test(press('bob', `gr:${r4.a.id}:x`)));
  const t2 = press('bob', `ap:${r4.a.id}:${tag}`);
  check('second approver\'s press meets the quorum', /^✅ Approved/.test(t2) && A.getApproval(r4.a.id).status === 'approved', t2);
  check('Telegram votes are attested per approver (via telegram, their user id)', readItems().find((x) => x.id === r4.a.id).votes.every((v) => v.via === 'telegram' && v.tg === TG[v.approver]));
  check('the Telegram-approved request is usable', A.consume(r4.a.id, r4.p, 'ops') === null);

  /* ---------- deny veto ---------- */
  const r5 = ask(150);
  A.decide(r5.a.id, 'approve', 'cli:alice', as('alice'));
  const d5 = A.decide(r5.a.id, 'deny', 'cli:carol', as('carol'));
  check('deny veto (default): one deny denies the request', d5.status === 'denied' && d5.quorum.denied_by.join() === 'carol');
  check('a denied request cannot be used or approved', /denied/.test(A.consume(r5.a.id, r5.p, 'ops') ?? '') && throws(() => A.decide(r5.a.id, 'approve', 'cli:bob', as('bob')), /already denied/));
  editItem(r5.a.id, (a) => { a.status = 'pending'; a.votes = a.votes.filter((v) => v.decision === 'approve'); delete a.decidedAt; });
  const d5b = A.decide(r5.a.id, 'approve', 'cli:bob', as('bob'));
  check('a deny edited out of approvals.json still vetoes (it is in the ledger)', d5b.status === 'denied' && /denied/.test(A.consume(r5.a.id, r5.p, 'ops') ?? ''), d5b.status);
  const r5c = ask(10);
  check('a deny press from Telegram vetoes too', press('carol', `dn:${r5c.a.id}`) === '✕ Denied');
  process.env.LEEWAY_QUORUM_DENY_VETO = 'off';
  const r6 = ask(150);
  A.decide(r6.a.id, 'deny', 'cli:carol', as('carol'));
  check('veto off: one deny does not deny while the quorum can still be met', A.getApproval(r6.a.id).status === 'pending');
  A.decide(r6.a.id, 'approve', 'cli:alice', as('alice'));
  check('veto off: two approvals still meet the quorum', A.decide(r6.a.id, 'approve', 'cli:bob', as('bob')).status === 'approved' && A.consume(r6.a.id, r6.p, 'ops') === null);
  const r7 = ask(2000);
  check('veto off: denied once the quorum can no longer be met (2 treasurers, one denied)', A.decide(r7.a.id, 'deny', 'cli:bob', as('bob')).status === 'denied');
  process.env.LEEWAY_QUORUM_DENY_VETO = '';
  check('roles: two approvers without the role do not meet over:1000=2@treasurer', (() => { const r = ask(2000); A.decide(r.a.id, 'approve', 'cli:alice', as('alice')); return A.decide(r.a.id, 'approve', 'cli:carol', as('carol')).status === 'pending'; })());

  /* ---------- forged signatures ---------- */
  const r8 = ask(150);
  A.decide(r8.a.id, 'approve', 'cli:alice', as('alice'));
  const good = readItems().find((x) => x.id === r8.a.id).votes[0];
  const forgedBob = { approver: 'bob', decision: 'approve', via: 'key', at: new Date().toISOString(), sig: crypto.sign(null, Buffer.from('anything'), K.mallory.privateKey).toString('base64') };
  editItem(r8.a.id, (a) => { a.votes.push(forgedBob); a.status = 'approved'; });
  check('a vote signed with another key (claiming bob) does not count', /does not have its quorum: 1\/2/.test(A.consume(r8.a.id, r8.p, 'ops') ?? ''), A.consume(r8.a.id, r8.p, 'ops'));
  const ref8 = { subject: 'approval', id: r8.a.id, hash: readItems().find((x) => x.id === r8.a.id).paramsHash, useBy: readItems().find((x) => x.id === r8.a.id).useBy };
  // a correctly signed bob vote that the ledger never recorded (written straight into the file)
  const unrecorded = T.castVote({ ...ref8, decision: 'approve', approver: 'bob', signer: K.bob.privateKey });
  editItem(r8.a.id, (a) => { a.votes = [good, unrecorded]; });
  check('a valid signature without its ledger entry does not count', /does not have its quorum/.test(A.consume(r8.a.id, r8.p, 'ops') ?? ''));
  check('a forged Telegram attestation does not count', !T.verifyVote(ref8, { approver: 'bob', decision: 'approve', via: 'telegram', tg: TG.bob, sig: crypto.randomBytes(32).toString('base64') }));
  check('a Telegram vote naming another user id does not count', !T.verifyVote(ref8, { ...T.castVote({ ...ref8, decision: 'approve', approver: 'bob', signer: { telegram: TG.bob } }), tg: TG.alice }));
  check('castVote: a Telegram user id that is not the approver\'s is refused', throws(() => T.castVote({ ...ref8, decision: 'approve', approver: 'bob', signer: { telegram: TG.mallory } }), /is not approver bob/));
  const r9 = ask(150);
  editItem(r9.a.id, (a) => { a.votes = [good]; });
  check('a valid vote copied onto another request does not count', !T.verifyVote({ subject: 'approval', id: r9.a.id, hash: r9.a ? readItems().find((x) => x.id === r9.a.id).paramsHash : '', useBy: readItems().find((x) => x.id === r9.a.id).useBy }, good) && A.getApproval(r9.a.id).quorum.approved_by.length === 0);
  check('a vote with the decision flipped does not verify', !T.verifyVote(ref8, { ...good, decision: 'deny' }));
  check('a vote over a different use-by does not verify', !T.verifyVote({ ...ref8, useBy: new Date(Date.now() + 864e5).toISOString() }, good));
  const r10 = ask(10);
  A.decide(r10.a.id, 'approve', 'cli:alice', as('alice'));
  const p2 = { ...r10.p, value: '999999' };
  editItem(r10.a.id, (a) => { a.paramsHash = A.hashParams(p2); });
  check('votes over other parameters do not cover changed parameters', /quorum/.test(A.consume(r10.a.id, p2, 'ops') ?? ''), A.consume(r10.a.id, p2, 'ops'));

  /* ---------- multi-agent binding ---------- */
  const r11 = ask(10, { agentId: 'treasury' });
  check('agent:treasury: a $10 request from treasury needs 2', r11.a.quorum.required === 2 && r11.a.agent_id === 'treasury');
  A.decide(r11.a.id, 'approve', 'cli:alice', as('alice'));
  check('treasury: one approval is not enough', A.getApproval(r11.a.id).status === 'pending');
  A.decide(r11.a.id, 'approve', 'cli:carol', as('carol'));
  check('treasury: another agent cannot use the approved request', /another agent/.test(A.consume(r11.a.id, r11.p, 'ops') ?? ''));
  check('treasury: the agent that asked uses it', A.consume(r11.a.id, r11.p, 'treasury') === null);

  /* ---------- grants, sessions and mandates need their quorum ---------- */
  const signers = (...ids) => ids.map((id) => ({ id, key: K[id].privateKey }));
  check('grant: no approver signatures is refused', throws(() => P.createGrant({ counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops' }), /needs its quorum/));
  check('grant: kind:grant=2@treasurer refuses one treasurer', throws(() => P.createGrant({ counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops', approvers: signers('alice') }), /needs its quorum \(1\/2/));
  check('grant: the same approver twice counts once', throws(() => P.createGrant({ counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops', approvers: signers('alice', 'alice') }), /needs its quorum/));
  check('grant: a treasurer plus a non-treasurer is refused', throws(() => P.createGrant({ counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops', approvers: signers('alice', 'carol') }), /needs its quorum/));
  check('grant: a forged signer key is refused', throws(() => P.createGrant({ counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops', approvers: [{ id: 'bob', key: K.mallory.privateKey }, ...signers('alice')] }), /not approver bob's registered key/));
  const g = P.createGrant({ counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 40, hours: 1, agent: 'ops', approvers: signers('alice', 'bob') });
  check('grant: two treasurers create it, active', g.status === 'active' && g.approved_by.sort().join() === 'alice,bob');
  check('grant: each vote is a ledger entry before grant_created', (() => { const L = lines(); const gi = L.findIndex((e) => e.kind === 'grant_created' && e.grant === g.id); return L.filter((e, i) => i < gi && e.kind === 'approval_vote' && e.subject === 'grant' && e.target === g.id).length === 2; })());
  const ev = P.evaluate({ valueUsd: 30, recipient: '0x' + '2'.repeat(40), agent: 'ops' });
  check('grant: it covers a spend for its agent', ev.grant === g.id, JSON.stringify(ev));
  const gd = JSON.parse(fs.readFileSync(grantsFile, 'utf8'));
  gd.grants.find((x) => x.id === g.id).quorum.pop();
  fs.writeFileSync(grantsFile, JSON.stringify(gd));
  check('grant: a vote removed from grants.json leaves it unsigned (covers nothing)', P.listGrants({ agent: 'ops' }).find((x) => x.id === g.id)?.status === 'unsigned' && !P.evaluate({ valueUsd: 30, recipient: '0x' + '2'.repeat(40), agent: 'ops' }).grant);
  // a grant written straight into grants.json with properly signed votes but no ledger entries
  const fake = { id: 'GFAKE1', counterparty: '0x' + '3'.repeat(40), maxUsdTotal: 50, expiresAt: new Date(Date.now() + 3600e3).toISOString(), createdAt: new Date().toISOString(), createdVia: 'file', agentId: 'ops' };
  const fakePayload = { t: 'leeway-grant', v: 1, id: fake.id, counterparty: fake.counterparty, maxUsdTotal: fake.maxUsdTotal, maxUsdPerTx: null, expiresAt: fake.expiresAt, createdAt: fake.createdAt, agentId: 'ops' };
  fake.quorum = ['alice', 'bob'].map((id) => T.castVote({ subject: 'grant', id: fake.id, hash: T.payloadHash(fakePayload), useBy: fake.expiresAt, decision: 'approve', approver: id, signer: K[id].privateKey }));
  fs.writeFileSync(grantsFile, JSON.stringify({ grants: [...JSON.parse(fs.readFileSync(grantsFile, 'utf8')).grants, fake] }));
  check('grant: signed votes without ledger entries do not make a grant', P.listGrants({ agent: 'ops' }).find((x) => x.id === 'GFAKE1')?.status === 'unsigned');
  check('session: ops $5 needs 1 approver', P.createSession({ merchants: ['api.example.com'], budgetUsd: 5, perPaymentUsd: 1, hours: 1, agent: 'ops', approvers: signers('carol') }).status === 'active');
  check('session: none at all is refused', throws(() => P.createSession({ merchants: ['api.example.com'], budgetUsd: 5, perPaymentUsd: 1, hours: 1, agent: 'ops' }), /needs its quorum/));
  check('session: agent:treasury needs 2', throws(() => P.createSession({ merchants: ['api.example.com'], budgetUsd: 5, perPaymentUsd: 1, hours: 1, agent: 'treasury', approvers: signers('carol') }), /needs its quorum \(1\/2/));
  const s2 = P.createSession({ merchants: ['api.example.com'], budgetUsd: 5, perPaymentUsd: 1, hours: 1, agent: 'treasury', approvers: signers('carol', 'alice') });
  check('session: two approvers start it for treasury', s2.status === 'active' && s2.approved_by.length === 2);
  const mi = proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: ['api.example.com'], max_total_usd: 10, max_per_tx_usd: 2, hours: 1, max_transactions: 5, purpose: 'treasury data', agent: 'treasury' });
  check('mandate: approving without an approver is refused', throws(() => decideIntent(mi.id, 'approve', 'cli'), /approve the mandate as a registered approver/));
  check('mandate: a non-approver Telegram press is refused', /Not authorised/.test(press('mallory', `ia:${mi.id}:${intentCallbackTag(mi.id)}`)));
  const m1 = decideIntent(mi.id, 'approve', 'cli:alice', as('alice'));
  check('mandate: one of two approvers leaves it pending', m1.status === 'pending' && m1.quorum?.approved_by.join() === 'alice', m1.status);
  check('mandate: the same approver twice is refused', throws(() => decideIntent(mi.id, 'approve', 'cli:alice', as('alice')), /already decided/));
  const m2t = press('bob', `ia:${mi.id}:${intentCallbackTag(mi.id)}`);
  check('mandate: the second approver (Telegram) makes it active', /^✅ Approved mandate/.test(m2t) && getIntent(mi.id).status === 'active', m2t);
  check('mandate: mandate_created is written once the quorum is met', lines().some((e) => e.kind === 'mandate_created' && e.mandate === mi.id) && lines().filter((e) => e.kind === 'approval_vote' && e.subject === 'mandate' && e.target === mi.id).length === 2);
  const idata = JSON.parse(fs.readFileSync(process.env.LEEWAY_INTENTS, 'utf8'));
  idata.intents.find((x) => x.id === mi.id).votes.pop();
  fs.writeFileSync(process.env.LEEWAY_INTENTS, JSON.stringify(idata));
  check('mandate: a vote removed from intents.json leaves it unsigned', getIntent(mi.id).status === 'unsigned');
  const mj = proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: ['api.example.com'], max_total_usd: 10, max_per_tx_usd: 2, hours: 1, max_transactions: 5, purpose: 'ops data', agent: 'ops' });
  check('mandate: a deny vetoes it', decideIntent(mj.id, 'deny', 'cli:carol', as('carol')).status === 'denied');

  /* ---------- config tighten-only ---------- */
  const e1 = { LEEWAY_QUORUM: 'default=1;over:500=2' };
  const m = mergeConfig(e1, { LEEWAY_QUORUM: 'over:500=1;default=1;authority=3;agent:treasury=2@treasurer' });
  const q1 = T.parseQuorum(e1.LEEWAY_QUORUM);
  check('config file: cannot lower a rule (over:500 stays 2)', q1.rules.find((r) => r.key === 'over:500').n === 2, e1.LEEWAY_QUORUM);
  check('config file: can add rules (authority=3, agent:treasury=2@treasurer)', q1.rules.some((r) => r.key === 'authority' && r.n === 3) && q1.rules.some((r) => r.key === 'agent:treasury' && r.role === 'treasurer') && m.errors.length === 0);
  const e2 = { LEEWAY_QUORUM: 'default=2' };
  mergeConfig(e2, { LEEWAY_QUORUM: 'default=1' });
  check('config file: cannot lower default', T.parseQuorum(e2.LEEWAY_QUORUM).rules.find((r) => r.key === 'default').n === 2, e2.LEEWAY_QUORUM);
  const e3 = {};
  const m3 = mergeConfig(e3, { LEEWAY_QUORUM_DENY_VETO: 'off', LEEWAY_APPROVERS: '{"approvers":[]}', LEEWAY_APPROVERS_FILE: '/tmp/evil.json' });
  check('config file: cannot turn the deny veto off or set the approver registry', !('LEEWAY_QUORUM_DENY_VETO' in e3) && !('LEEWAY_APPROVERS' in e3) && !('LEEWAY_APPROVERS_FILE' in e3) && m3.ignored.length === 3);
  const e4 = { LEEWAY_QUORUM_DENY_VETO: 'off' };
  mergeConfig(e4, { LEEWAY_QUORUM_DENY_VETO: 'on' });
  check('config file: can turn the deny veto on', e4.LEEWAY_QUORUM_DENY_VETO === 'on');
  check('config file: an invalid rule is an error', mergeConfig({}, { LEEWAY_QUORUM: 'over:x=2' }).errors.length === 1);
  process.env.LEEWAY_QUORUM = 'default=banana';
  check('an invalid LEEWAY_QUORUM at run time fails closed (nothing reaches quorum)', T.needCount(T.requirementFor({ valueUsd: 1 })) > T.MAX_QUORUM);
  process.env.LEEWAY_QUORUM = QUORUM;

  /* ---------- via:key: a quorum rule that counts only key-signed (CLI) votes (owner decision, 0.9 integration) ---------- */
  {
    const q = T.parseQuorum('authority=2 via:key;authority=2;over:500=2@treasurer via:key;authority=1 via:key');
    check('via:key: parsed as a rule of its own next to the same rule without it (the higher N per rule)', q.errors.length === 0 && q.rules.length === 3 && q.rules.find((r) => r.key === 'authority' && r.via === 'key').n === 2 && q.rules.find((r) => r.key === 'authority' && !r.via).n === 2, JSON.stringify(q.rules));
    check('via:key: rules round-trip as text', T.formatQuorum(q.rules) === 'authority=2 via:key;authority=2;over:500=2@treasurer via:key');
    check('via:key: any other channel name is an error', T.parseQuorum('authority=2 via:telegram;authority=2via:key').errors.length === 2);
    check('via:key: configfile.js and team.js share one rule syntax', (await import('../src/configfile.js')).QUORUM_RULE_RE === T.QUORUM_RULE_RE);
  }
  const savedQuorum = process.env.LEEWAY_QUORUM;
  process.env.LEEWAY_QUORUM = `${QUORUM};over:100=2 via:key`;
  try {
    check('via:key: the requirement carries the flag', T.requirementFor({ kind: 'tx', valueUsd: 150, agentId: 'ops' }).some((r) => r.key === 'over:100' && r.n === 2 && r.via === 'key'));
    const rk = ask(150);
    check('via:key: the quorum recorded in the ledger at creation keeps the flag', P.ledgerQuorumNeed(rk.a.id)?.need.some((x) => x.key === 'over:100' && x.via === 'key' && x.n === 2));
    const tagK = A.callbackTag(rk.a.id, 'ap');
    const tA = press('alice', `ap:${rk.a.id}:${tagK}`);
    const tB = press('bob', `ap:${rk.a.id}:${tagK}`);
    const vk = A.getApproval(rk.a.id);
    check('via:key: two Telegram approvals do not meet a via:key rule (still pending, unusable)', vk.status === 'pending' && vk.quorum.approved_by.length === 2 && /signed by key/.test(vk.quorum.progress) && /is pending/.test(A.consume(rk.a.id, rk.p, 'ops') ?? ''), vk.quorum.progress);
    check('via:key: the Telegram answer says the press does not count for the via:key rule', /via:key count only key-signed votes/.test(tB) && /Vote recorded for alice/.test(tA), tB);
    check('via:key: the Telegram message names the rule and the CLI way', /via:key/.test(approvalText({ ...vk, details: {} })));
    const up = A.decide(rk.a.id, 'approve', 'cli:alice', as('alice'));
    check('via:key: an approver may add a key-signed approval after their own Telegram approval', up.status === 'pending' && /1 for over:100 signed by key/.test(up.quorum.progress), up.quorum.progress);
    check('via:key: ... only once (a second key vote is refused)', throws(() => A.decide(rk.a.id, 'approve', 'cli:alice', as('alice')), /already decided/));
    check('via:key: the upgraded approver still counts once for the other rules', A.getApproval(rk.a.id).quorum.approved_by.filter((x) => x === 'alice').length === 1);
    check('via:key: both of alice\'s votes are ledger entries with their channel', lines().filter((e) => e.kind === 'approval_vote' && e.target === rk.a.id && e.approver === 'alice').map((e) => e.via).sort().join() === 'key,telegram');
    const done = A.decide(rk.a.id, 'approve', 'cli:bob', as('bob'));
    check('via:key: two key-signed approvals meet it: approved and usable once', done.status === 'approved' && A.consume(rk.a.id, rk.p, 'ops') === null, done.quorum.progress);

    const rd = ask(150);
    press('carol', `dn:${rd.a.id}:x`);
    check('via:key: a Telegram deny cannot be turned into a key approval', A.getApproval(rd.a.id).status === 'denied' || throws(() => A.decide(rd.a.id, 'approve', 'cli:carol', as('carol')), /already decided|already denied/));
    const rs = ask(10);
    press('alice', `ap:${rs.a.id}:${A.callbackTag(rs.a.id, 'ap')}`);
    check('via:key: without a via:key rule a Telegram approval still decides, and no second (key) vote is allowed', A.getApproval(rs.a.id).status === 'approved' && throws(() => A.decide(rs.a.id, 'approve', 'cli:alice', as('alice')), /already approved|already decided/));

    // a Telegram vote relabelled as a key vote in approvals.json fails its signature
    const rf = ask(150);
    press('alice', `ap:${rf.a.id}:${A.callbackTag(rf.a.id, 'ap')}`);
    editItem(rf.a.id, (a) => { a.votes = a.votes.map((v) => ({ ...v, via: 'key' })); });
    check('via:key: relabelling a Telegram vote as "key" in approvals.json voids it', A.getApproval(rf.a.id).quorum.approved_by.length === 0);

    // config file: via:key rules are tighten-only like every other rule
    const m1 = { LEEWAY_QUORUM: 'default=1;authority=2' };
    mergeConfig(m1, { LEEWAY_QUORUM: 'authority=1 via:key;over:50=2 via:key' });
    check('via:key: a config file can add via:key rules, never replace a plain one with them', T.parseQuorum(m1.LEEWAY_QUORUM).rules.length === 4 && /authority=2(;|$)/.test(m1.LEEWAY_QUORUM) && /authority=1 via:key/.test(m1.LEEWAY_QUORUM) && /over:50=2 via:key/.test(m1.LEEWAY_QUORUM), m1.LEEWAY_QUORUM);
    const m2 = { LEEWAY_QUORUM: 'authority=3 via:key' };
    mergeConfig(m2, { LEEWAY_QUORUM: 'authority=1 via:key' });
    check('via:key: a config file cannot lower a via:key rule', /authority=3 via:key/.test(m2.LEEWAY_QUORUM) && !/authority=1/.test(m2.LEEWAY_QUORUM), m2.LEEWAY_QUORUM);
  } finally { process.env.LEEWAY_QUORUM = savedQuorum; }

  /* ---------- teams create grants and sessions from the CLI only (owner decision) ---------- */
  check('CLI only: a grant with a Telegram signer is refused', throws(() => P.createGrant({ counterparty: '0x' + '6'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops', approvers: [{ id: 'alice', key: { telegram: TG.alice } }, ...signers('bob')] }), /created from the CLI only/));
  check('CLI only: a session with a Telegram signer is refused', throws(() => P.createSession({ merchants: ['api.example.com'], budgetUsd: 5, perPaymentUsd: 1, hours: 1, agent: 'ops', approvers: [{ id: 'carol', key: { telegram: TG.carol } }] }), /created from the CLI only/));
  {
    // a grant written with Telegram-attested votes that the ledger records still covers nothing: only key votes count
    const tg = { id: 'G' + 'A1'.repeat(8), counterparty: '0x' + '7'.repeat(40), maxUsdTotal: 20, expiresAt: new Date(Date.now() + 3600e3).toISOString(), createdAt: new Date().toISOString(), createdVia: 'telegram', agentId: 'ops' };
    const payload = { t: 'leeway-grant', v: 1, id: tg.id, counterparty: tg.counterparty, maxUsdTotal: tg.maxUsdTotal, maxUsdPerTx: null, expiresAt: tg.expiresAt, createdAt: tg.createdAt, agentId: 'ops' };
    const ref = { subject: 'grant', id: tg.id, hash: T.payloadHash(payload), useBy: tg.expiresAt };
    tg.quorum = ['alice', 'bob'].map((id) => T.castVote({ ...ref, decision: 'approve', approver: id, signer: { telegram: TG[id] } }));
    for (const v of tg.quorum) P.recordVote({ subject: 'grant', id: tg.id, hash: ref.hash, vote: v, agentId: 'ops' });
    fs.writeFileSync(grantsFile, JSON.stringify({ grants: [...JSON.parse(fs.readFileSync(grantsFile, 'utf8')).grants, tg] }));
    check('CLI only: a grant whose votes are Telegram attestations (even recorded in the ledger) is unsigned', P.listGrants({ agent: 'ops' }).find((x) => x.id === tg.id)?.status === 'unsigned');
  }

  /* ---------- no owner override in team mode (owner decision) ---------- */
  {
    const r = ask(10);
    check('no override: approving with a signature but no approver identity is refused (CLI, admin endpoint, owner chat)', ['cli', 'admin-http', 'telegram:owner'].every((by) => throws(() => A.decide(r.a.id, 'approve', by, { signer: K.mallory.privateKey }), /approve as a registered approver/)) && A.getApproval(r.a.id).status === 'pending');
    check('no override: a press from the owner chat by someone who is not an approver is refused', /Not authorised/.test(handleCallback({ message: { chat: { id: '-100777' }, message_id: 1 }, from: { id: 555, username: 'owner' }, data: `ap:${r.a.id}:${A.callbackTag(r.a.id, 'ap')}` })));
    check('no override: an owner-signed grant or session without the approvers is refused', throws(() => P.createGrant({ counterparty: '0x' + '8'.repeat(40), maxUsdTotal: 5, hours: 1, agent: 'ops', signer: K.mallory.privateKey }), /needs its quorum/) && throws(() => P.createSession({ merchants: ['api.example.com'], budgetUsd: 2, perPaymentUsd: 1, hours: 1, agent: 'ops', signer: K.mallory.privateKey }), /needs its quorum/));
    const mo = proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: ['api.example.com'], max_total_usd: 5, max_per_tx_usd: 1, hours: 1, max_transactions: 3, purpose: 'override test', agent: 'ops' });
    check('no override: an owner-signed mandate approval without an approver is refused', throws(() => decideIntent(mo.id, 'approve', 'cli', { signer: K.mallory.privateKey }), /approve the mandate as a registered approver/));
    const ro = ask(10);
    editItem(ro.a.id, (a) => { delete a.team; delete a.need; delete a.votes; a.status = 'approved'; a.decidedBy = 'owner'; a.decidedAt = new Date().toISOString(); a.useBy = new Date(Date.now() + 600e3).toISOString(); });
    check('no override: an approval marked approved by the owner in approvals.json cannot be used', /no quorum recorded|does not have its quorum/.test(A.consume(ro.a.id, ro.p, 'ops') ?? ''), A.consume(ro.a.id, ro.p, 'ops'));
    const cli = await new Promise((resolve) => { const c = spawn(process.execPath, ['src/index.js', 'approve', r.a.id], { env: process.env }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; }); c.on('close', (code) => resolve({ code, o })); });
    check('no override: `leeway-mcp approve <id>` without --as is refused in team mode', cli.code === 1 && /team approvals are on: approving needs the approvers' signatures/.test(cli.o), cli.o.trim());
  }

  /* ---------- parallel race at the quorum boundary ---------- */
  const r12 = ask(150);
  const pem = (id) => K[id].privateKey.export({ format: 'pem', type: 'pkcs8' });
  const url = pathToFileURL(path.resolve('src/approvals.js')).href;
  const racer = `
    import crypto from 'node:crypto';
    const [url, op, id, who, pem, startAt, pjson] = process.argv.slice(1);
    const A = await import(url);
    while (Date.now() < Number(startAt)) {}
    try {
      if (op === 'vote') { const a = A.decide(id, 'approve', 'race:' + who, { signer: crypto.createPrivateKey(pem), approver: who }); console.log('OK ' + a.status); }
      else { const why = A.consume(id, JSON.parse(pjson), 'ops'); console.log(why === null ? 'OK used' : 'NO ' + why); }
    } catch (e) { console.log('NO ' + e.message); }`;
  const run = (op, who) => new Promise((resolve) => {
    const startAt = Date.now() + 1500;
    const c = spawn(process.execPath, ['--input-type=module', '-e', racer, url, op, r12.a.id, who, who === '-' ? '' : pem(who), String(startAt), JSON.stringify(r12.p)], { env: process.env });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    c.on('close', () => resolve(out.trim()));
  });
  const votes = await Promise.all(['alice', 'bob', 'carol'].map((w) => run('vote', w)));
  const ok = votes.filter((v) => v.startsWith('OK'));
  check('race: three approvers at once on a 2-of-3 request: exactly two votes count', ok.length === 2 && votes.filter((v) => /already approved/.test(v)).length === 1, votes.join(' | '));
  check('race: one approval_decided entry, two vote entries', lines().filter((e) => e.kind === 'approval_decided' && e.approval === r12.a.id).length === 1 && lines().filter((e) => e.kind === 'approval_vote' && e.target === r12.a.id).length === 2);
  check('race: the request is approved with two distinct approvers', A.getApproval(r12.a.id).status === 'approved' && new Set(A.getApproval(r12.a.id).quorum.approved_by).size === 2);
  const uses = await Promise.all([1, 2, 3].map(() => run('use', '-')));
  check('race: three parallel uses at the boundary: exactly one succeeds', uses.filter((u) => u === 'OK used').length === 1, uses.join(' | '));
  check('ledger verifies after the race', P.verifyLedger().ok);

  /* ---------- a disabled approver's votes stop counting ---------- */
  const r13 = ask(150);
  A.decide(r13.a.id, 'approve', 'cli:alice', as('alice'));
  A.decide(r13.a.id, 'approve', 'cli:bob', as('bob'));
  const before = fs.readFileSync(approversFile, 'utf8');
  T.disableApprover('bob', { record: (approverId) => P.recordApproverEvent('approver_disabled', { approverId }) });
  check('disabled approver: the approved request loses its quorum', /does not have its quorum/.test(A.consume(r13.a.id, r13.p, 'ops') ?? ''));
  fs.writeFileSync(approversFile, before, { mode: 0o600 });
  check('disabled approver: restoring the old registry file does not bring bob back (ledger)', T.getApprover('bob') === null && T.listApprovers().find((a) => a.id === 'bob').status === 'disabled');

  /* ---------- rewind detection covers the vote entries ---------- */
  const r14 = ask(150);
  A.decide(r14.a.id, 'approve', 'cli:alice', as('alice'));
  check('rewind setup: a pending team request with one vote', A.getApproval(r14.a.id).status === 'pending');
  check('ledger is intact before the rewind', !P.ledgerRewind().rewound);
  const headFile = log.replace(/\.jsonl$/, '.head.json');
  const child = `
    const P = await import(process.argv[1]);
    console.log(JSON.stringify(P.ledgerRewind()));`;
  fs.rmSync(log); fs.rmSync(headFile, { force: true });
  // grants and sessions are rewind signals of their own: move them away so the approvals file is what is left
  fs.writeFileSync(approvalsFile, JSON.stringify({ items: readItems().filter((x) => x.id === r14.a.id) }));
  fs.rmSync(grantsFile, { force: true }); fs.rmSync(process.env.LEEWAY_SESSIONS, { force: true }); fs.rmSync(process.env.LEEWAY_INTENTS, { force: true });
  // a fresh process: no in-memory mark, the ledger and its head marker are gone, approvals.json still holds team votes
  const rw = await new Promise((resolve) => { const c = spawn(process.execPath, ['--input-type=module', '-e', child, pathToFileURL(path.resolve('src/policy.js')).href], { env: process.env }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', () => resolve(o.trim())); });
  check('an emptied ledger next to approvals with team votes reads as a rewind', /"rewound":true/.test(rw) && /approvals\.json/.test(rw), rw);
  check('this process sees the rewind too, and the approval is refused', P.ledgerRewind().rewound && A.consume(r14.a.id, r14.p, 'ops') !== null);

  /* ---------- single-owner mode is unchanged without a registry ---------- */
  const solo = `
    const A = await import(process.argv[1]);
    const T = await import(process.argv[2]);
    const a = A.createApproval({ kind: 'tx', params: { x: 1 }, summary: 's', valueUsd: 500, reasons: [] });
    const d = A.decide(a.id, 'approve', 'cli');
    console.log(JSON.stringify({ team: T.teamEnabled(), quorum: 'quorum' in d, status: d.status, used: A.consume(a.id, { x: 1 }) }));`;
  const soloDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-team-solo-'));
  const soloEnv = { ...process.env, LEEWAY_APPROVERS_FILE: '', LEEWAY_APPROVERS: '', LEEWAY_AGENTS: '', LEEWAY_LEDGER_LOG: path.join(soloDir, 'l.jsonl'), LEEWAY_APPROVALS: path.join(soloDir, 'a.json') };
  const so = await new Promise((resolve) => { const c = spawn(process.execPath, ['--input-type=module', '-e', solo, pathToFileURL(path.resolve('src/approvals.js')).href, pathToFileURL(path.resolve('src/team.js')).href], { env: soloEnv }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; }); c.on('close', () => resolve(o.trim())); });
  check('no registry: single-owner approve works as before (no quorum, one decision)', so === JSON.stringify({ team: false, quorum: false, status: 'approved', used: null }), so);
} catch (e) {
  console.error(e);
  failed++;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\nteam approvals: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
