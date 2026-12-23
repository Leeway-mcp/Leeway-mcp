// 1.6.0 review fixes, portable mandates, merchant statements and the budget card: the policy digest the server
// publishes and what `mandate issue`, `mandate list` and doctor compare with it; issue signs exactly the previewed
// document; `mandate verify` fails without a pinned key unless --allow-unpinned; strict JSON and lone surrogates; a
// revoked mandate (an ended intent) no longer makes its payees known; wording; `merchant verify` URL rules; the budget
// card's as-of time. Offline; every LEEWAY_* path is scratch, set before any import.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-review160m-'));
const { publicKey, privateKey: ownerKey } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idem.json'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_MANDATES_FILE: path.join(dir, 'mandates.json'), LEEWAY_MANDATES: 'preview',
  LEEWAY_POLICY_DIGEST_FILE: path.join(dir, 'policy-digest.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: PUB,
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_UPSTREAMS_FILE: path.join(dir, 'upstreams.json'), LEEWAY_EXECUTION: 'off',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_NEW_RECIPIENT: 'approve', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
});

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (!cond) failed++; };
const section = (t) => console.log(`\n— ${t}`);
const rejects = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message); } };
const cli = (args, env = {}) => spawnSync(process.execPath, ['src/index.js', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 90000 });

const P = await import('../src/policy.js');
const M = await import('../src/mandates.js');
const MC = await import('../src/mandate-core.js');
const I = await import('../src/intents.js');
const terms = { amount: 5, period: 'day', maxPerPayment: 3, payees: ['shop.example'], rails: ['x402'], chains: ['base-sepolia'], expires: '7d', purpose: 'data feed' };

/* ---------------- F5: the policy digest the server runs ---------------- */
section('F5: the server publishes its policy; issue, list and doctor compare with it');
{
  check('nothing published yet: unknown', M.policyVsServer(M.policyNow()).state === 'unknown' && M.publishedPolicy() === null);
  const b0 = await M.buildMandate(terms);
  check('issue without a reference (no publication, no payment): a WARNING says so', b0.notes.some((n) => /^WARNING: no reference policy/.test(n)), b0.notes.join(' | '));
  const { createServer } = await import('../src/tools.js');
  createServer();
  const pub = M.publishedPolicy();
  check('a server started with LEEWAY_MANDATES=preview publishes the policy it runs', pub && pub.env_digest === M.policyNow().env_digest && pub.file_sha256 === M.policyNow().file_sha256 && /^\d{4}-/.test(pub.at ?? ''), JSON.stringify(pub));
  const b1 = await M.buildMandate(terms);
  check('the same policy here and there: no warning', !b1.notes.some((n) => /^WARNING/.test(n)), b1.notes.join(' | '));
  // the server runs other limits (the MCP client's configuration): the published digest differs from this terminal's
  const real = fs.readFileSync(process.env.LEEWAY_POLICY_DIGEST_FILE, 'utf8');
  fs.writeFileSync(process.env.LEEWAY_POLICY_DIGEST_FILE, JSON.stringify({ v: 1, digests: { server: { env_digest: 'f'.repeat(64), file_sha256: null, at: '2026-12-13T10:00:00.000Z' } } }));
  const b2 = await M.buildMandate(terms);
  check('another policy on the server: issue warns before signing that the mandate would cover nothing there', b2.notes.some((n) => /^WARNING: the MCP server published limits digest ffffffffffff… \(2026-12-13 10:00 UTC\).*policy_changed/.test(n)), b2.notes.join(' | '));
  check('policyVsServer: differs', M.policyVsServer(M.policyNow()).state === 'differs');
  const r = await M.issueMandate({ signer: ownerKey, ...terms });
  const list = cli(['mandate', 'list']);
  check('`mandate list` marks an active mandate the server would see as policy_changed', list.status === 0 && /! the MCP server runs another policy \(published 2026-12-13 10:00 UTC\)/.test(list.stdout), list.stdout + list.stderr);
  const doc = cli(['doctor']);
  check('doctor: a mandates row with counts by status, warning that the server runs another policy', /mandates/.test(doc.stdout) && /1 active/.test(doc.stdout) && /published another policy/.test(doc.stdout), doc.stdout.split('\n').filter((l) => /mandates/.test(l)).join(' | '));
  fs.writeFileSync(process.env.LEEWAY_POLICY_DIGEST_FILE, real);
  const doc2 = cli(['doctor']);
  check('doctor: the same policy: an ok row that says so', /this terminal's policy matches the one the MCP server published/.test(doc2.stdout), doc2.stdout.split('\n').filter((l) => /mandates/.test(l)).join(' | '));
  M.revokeMandate(r.envelope.payload.id);
}

/* ---------------- F14: issue signs what was shown ---------------- */
section('F14: the signed mandate is the previewed one');
{
  const preview = await M.buildMandate(terms);
  const r = await M.issueMandate({ signer: ownerKey, ...terms, expect: preview.payload });
  check('id, nonce, times and every term of the signed document equal the preview', JSON.stringify(r.envelope.payload) === JSON.stringify(preview.payload), r.envelope.payload.id);
  const before = M.listMandates().length;
  check('terms that differ from the preview: refused, nothing signed or stored', await rejects(async () => M.issueMandate({ signer: ownerKey, ...terms, amount: 4, expect: (await M.buildMandate(terms)).payload }), /differs from what was shown/) && M.listMandates().length === before);
  check('a malformed id or nonce is refused', await rejects(() => M.buildMandate({ ...terms, id: 'lm_xyz' }), /mandate id/) && await rejects(() => M.buildMandate({ ...terms, nonce: '12' }), /nonce/));
  M.revokeMandate(r.envelope.payload.id);
}

/* ---------------- F12: a revoked mandate, an ended intent ---------------- */
section('F12: payees of a revoked mandate (an ended intent) are new again');
{
  const x402 = (host) => P.evaluate({ valueUsd: 0.05, merchant: host, parties: ['0x' + 'f1'.repeat(20)], recipients: [], x402: true, x402Host: host });
  const isNew = (r) => r.reasons.some((x) => P.isNewRecipientReason(x));
  check('baseline: a host nobody named is a new recipient (LEEWAY_NEW_RECIPIENT=approve)', isNew(x402('other.example')));
  const r = await M.issueMandate({ signer: ownerKey, ...terms, payees: ['feed.example'] });
  check('an active mandate naming the host makes it known', !isNew(x402('feed.example')), JSON.stringify(x402('feed.example').reasons));
  M.revokeMandate(r.envelope.payload.id);
  check('revoked: the host is new again', isNew(x402('feed.example')), JSON.stringify(x402('feed.example').reasons));
  const NEWADDR = '0x' + 'e2'.repeat(20);
  const tx = () => P.evaluate({ valueUsd: 0.5, recipient: NEWADDR, recipients: [], action: { type: 'transfer', chain: 'base-sepolia' } });
  const intent = I.proposeIntent({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: [NEWADDR], max_total_usd: 40, max_per_tx_usd: 20, hours: 2, max_transactions: 3, purpose: 'pay the contractor' });
  let decided = null;
  try { decided = I.decideIntent(intent.id, 'approve', 'test', { signer: ownerKey }); } catch (e) { decided = { error: e.message }; }
  check('an approved intent mandate makes its counterparty known', !decided?.error && !isNew(tx()), decided?.error ?? JSON.stringify(tx().reasons));
  I.endIntent(intent.id, 'owner');
  check('ended by the owner: the counterparty is new again', isNew(tx()), JSON.stringify(tx().reasons));
  // grants and budget sessions the same way (re-review F12): revoked or ended, the payee is new again
  const GADDR = '0x' + 'e3'.repeat(20);
  const gtx = () => P.evaluate({ valueUsd: 0.5, recipient: GADDR, recipients: [], action: { type: 'transfer', chain: 'base-sepolia' } });
  let g = null;
  try { g = P.createGrant({ counterparty: GADDR, maxUsdTotal: 0.2, maxUsdPerTx: 0.1, hours: 2, signer: ownerKey }); } catch (e) { g = { error: e.message }; }
  check('an owner grant naming the address makes it known (even for a payment above what it covers)', g?.id && !isNew(gtx()), g?.error ?? JSON.stringify(gtx().reasons));
  if (g?.id) P.revokeGrant(g.id, 'owner');
  check('the grant revoked: the address is new again', isNew(gtx()), JSON.stringify(gtx().reasons));
  let s = null;
  try { s = P.createSession({ merchants: ['sess.example'], budgetUsd: 0.02, perPaymentUsd: 0.01, hours: 2, maxPayments: 2, signer: ownerKey }); } catch (e) { s = { error: e.message }; }
  check('a budget session naming the merchant makes it known', s?.id && !isNew(x402('sess.example')), s?.error ?? JSON.stringify(x402('sess.example').reasons));
  if (s?.id) P.endSession(s.id, 'owner');
  check('the session ended: the merchant is new again', isNew(x402('sess.example')), JSON.stringify(x402('sess.example').reasons));
}

/* ---------------- F13: strict JSON, lone surrogates ---------------- */
section('F13: strict JSON and lone surrogates');
{
  const r = await M.issueMandate({ signer: ownerKey, ...terms });
  const text = JSON.stringify(r.envelope);
  const dup = text.replace('"payload":{', '"payload":{"budget":{"amount":999,"asset":"USD","period":"day","max_per_payment":999},');
  check('parseDocumentJson refuses a duplicate key', /duplicate key "budget"/.test(MC.parseDocumentJson(dup).error ?? ''));
  const v = await M.verifyMandateFile(dup, { key: PUB });
  check('mandate verify: a document with a duplicate key is INVALID (not strict JSON), whatever the signature', !v.ok && v.checks[0]?.detail?.startsWith('not strict JSON'), JSON.stringify(v.checks[0]));
  check('… the same document without the duplicate verifies', (await M.verifyMandateFile(text, { key: PUB })).ok);
  const lone = structuredClone(r.envelope); lone.payload.purpose = 'pay \uD800 feed';
  check('a purpose with an unpaired surrogate is malformed', MC.mandateShapeErrors(lone).some((e) => /unpaired surrogates/.test(e)));
  const b = await M.buildMandate({ ...terms, purpose: 'pay \uDC00 feed' });
  check('issue replaces an unpaired surrogate in --purpose (U+FFFD)', b.payload.purpose === 'pay � feed');
  M.revokeMandate(r.envelope.payload.id);
}

/* ---------------- F7: mandate verify without a pinned key ---------------- */
section('F7: mandate verify exits 1 without --key');
{
  const r = await M.issueMandate({ signer: ownerKey, ...terms });
  const file = path.join(dir, 'm.json');
  fs.writeFileSync(file, JSON.stringify(r.envelope));
  let o = cli(['mandate', 'verify', file]);
  check('valid signature, no --key: exit 1, and the output says why', o.status === 1 && /exit 1: a valid signature by an unpinned key/.test(o.stdout), o.stdout);
  o = cli(['mandate', 'verify', file, '--allow-unpinned']);
  check('--allow-unpinned: exit 0, with the note', o.status === 0 && /--allow-unpinned: exit 0/.test(o.stdout), o.stdout);
  o = cli(['mandate', 'verify', file, '--key', r.envelope.payload.issuer.fingerprint.replace(/:/g, '')]);
  check('--key with the owner fingerprint: exit 0', o.status === 0, o.stdout + o.stderr);
  o = cli(['mandate', 'verify', file, '--json']);
  check('--json without --key: exit 1, key_pinned false', o.status === 1 && JSON.parse(o.stdout).key_pinned === false);
  M.revokeMandate(r.envelope.payload.id);
}

/* ---------------- F20: wording ---------------- */
section('F20: wording');
{
  check('a payee that is neither an address nor a host is named as such (not "session merchant")', await rejects(() => M.buildMandate({ ...terms, payees: ['not a host!'] }), /is not an 0x address or a merchant host/));
  check('a daily budget reads "today (UTC)"', MC.periodWords('day') === 'today (UTC)' && MC.periodWords('total') === 'in total' && MC.periodWords('week') === 'this week');
  const r = await M.issueMandate({ signer: ownerKey, ...terms });
  const o = cli(['mandate', 'list']);
  check('`mandate list`: "$5 of $5 left today (UTC)"', /5 of 5 left today \(UTC\)/.test(o.stdout) && !/this day/.test(o.stdout), o.stdout.split('\n')[0]);
  M.revokeMandate(r.envelope.payload.id);
}

/* ---------------- F21: the budget card says when ---------------- */
section('F21: budget card as-of time');
{
  const { budgetCard, budgetText } = await import('../src/budgetcard.js');
  const now = Date.parse('2026-12-13T14:05:30.000Z');
  const m = budgetCard({ now });
  check('the card data carries as_of', m.as_of === '2026-12-13T14:05:30.000Z', m.as_of);
  check('the text line says "as of 14:05 UTC"', /as of 14:05 UTC/.test(budgetText({ ...m, day: '2026-12-13' })), budgetText({ ...m, day: '2026-12-13' }).split('\n')[0]);
}

/* ---------------- F15: merchant verify ---------------- */
section('F15: merchant verify URL rules');
{
  let o = cli(['merchant', 'verify', 'https://shop.example/.well-known/leeway-merchant.json', '--domain', 'other.example']);
  check('--domain cannot replace the host of the URL', o.status === 1 && /--domain other\.example is not the host of the URL \(shop\.example\)/.test(o.stderr), o.stderr);
  o = cli(['merchant', 'verify', 'https://shop.example/files/statement.json']);
  check('a URL that is not the well-known path is refused', o.status === 1 && /is read at https:\/\/shop\.example\/\.well-known\/leeway-merchant\.json/.test(o.stderr), o.stderr);
  const big = path.join(dir, 'big.json'); fs.writeFileSync(big, `{"x":"${'a'.repeat(70 * 1024)}"}`);
  o = cli(['merchant', 'verify', big]);
  check('a local file over 64 KB: INVALID (too_large), with its size', o.status === 1 && /INVALID \(too_large\)/.test(o.stdout) && /the file is \d+ bytes/.test(o.stdout), o.stdout);
}

/* ---------------- N7: payees a URL parser would read as another address ---------------- */
section('N7: hex and number payees are refused, not read as IP hosts');
{
  const refused = (p) => { try { M.normPayee(p); return false; } catch { return true; } };
  check('"0xABC" and "0x7f000001" (0x, not 40 hex characters) are refused', refused('0xABC') && refused('0x7f000001') && refused(`0x${'a'.repeat(39)}`) && refused(`0x${'a'.repeat(41)}`));
  check('"2130706433", "0x7f.1", "017.0.0.1" and "10.0.0.01" (forms the parser reads as another IPv4) are refused', refused('2130706433') && refused('0x7f.1') && refused('017.0.0.1') && refused('10.0.0.01'));
  // re-review R1: a host that starts with 0x is a host
  check('hosts that start with 0x are kept: 0x.org, 0xsplits.xyz, 0xproject.com:443', M.normPayee('0x.org') === '0x.org' && M.normPayee('0xsplits.xyz') === '0xsplits.xyz' && M.normPayee('0xProject.com:443') === '0xproject.com', [M.normPayee('0x.org'), M.normPayee('0xsplits.xyz'), M.normPayee('0xProject.com:443')].join(' '));
  check('an address, a host, host:port and a dotted IPv4 written as it is are kept', M.normPayee(`0x${'A'.repeat(40)}`) === `0x${'a'.repeat(40)}` && M.normPayee('Shop.Example') === 'shop.example' && M.normPayee('127.0.0.1:8080') === '127.0.0.1:8080');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall review-160 mandate checks passed');
process.exit(failed ? 1 : 0);
