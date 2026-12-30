// Child process of parity.test.mjs: runs leeway-mcp's own server/src on one job and prints the result as one JSON
// line. Started with a scratch state folder (HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP under the job's folder and
// every LEEWAY_* path inside it), so it never reads or writes a real ~/.leeway-mcp. Not run on its own.
//
//   PARITY_SRC   the server/src folder to import
//   PARITY_JOB   a JSON file: { mode, dir, ... }
//     mode 'ledger'   { ledger, head, now }: verifyLedgerFull, ledgerAudit, buildExport (all rows and spends only)
//     mode 'make'     { ledger, now, formats }: exports and signed manifests of a valid ledger (+ an owner key pair)
//     mode 'verify-export' { items: [{manifest, file (base64), key, keys, ledger, allowUnpinned}], now }
//     mode 'receipts' { now }: a real ledger written by policy.record, an owner key, an issuer key, attestations
//     mode 'verify-receipt' { items: [{doc, key, keys, ledger}], now }
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const job = JSON.parse(fs.readFileSync(process.env.PARITY_JOB, 'utf8'));
// the clock: Date.now() and new Date() read job.now (as the bundle's simulated clock does), except for the receipts,
// which are made and checked at the real time
if (job.mode !== 'receipts' && job.mode !== 'verify-receipt' && Number.isFinite(job.now)) {
  const RealDate = globalThis.Date, t = job.now;
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length === 0) super(t); else super(...a); }
    static now() { return t; }
  };
}
const dir = job.dir;
const LOG = path.join(dir, 'ledger.jsonl'), HEAD = path.join(dir, 'ledger.head.json');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: LOG,
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'),
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'),
});
if (job.ledger != null) fs.writeFileSync(LOG, job.ledger);
if (job.head != null) fs.writeFileSync(HEAD, job.head);
const imp = (f) => import(pathToFileURL(path.join(process.env.PARITY_SRC, f)).href);
const out = await run();
process.stdout.write(`${JSON.stringify(out)}\n`);

async function run() {
  const P = await imp('policy.js');
  if (P.stateFiles.ledgerHead !== HEAD || P.ledgerLogFile() !== LOG) return { error: `unexpected state paths ${P.stateFiles.ledgerHead} ${P.ledgerLogFile()}` };
  const E = await imp('ledgerexport.js');
  const now = job.now;
  if (job.mode === 'ledger') {
    const verify = P.verifyLedgerFull();
    const audit = P.ledgerAudit();
    let x = null, spends = null, exportError = null;
    try {
      const snapshot = P.ledgerSnapshot({ readOnly: true });
      x = E.buildExport({ allowBroken: true, allowRewound: true, now, snapshot });
      spends = E.buildExport({ allowBroken: true, allowRewound: true, spendsOnly: true, now, snapshot });
    } catch (e) { exportError = String(e?.message ?? e); }
    return { verify, audit, x, spends, exportError };
  }
  if (job.mode === 'make') {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const other = crypto.generateKeyPairSync('ed25519');
    const fp = (k) => crypto.createHash('sha256').update(k.export({ format: 'der', type: 'spki' })).digest('hex').toUpperCase().match(/../g).join(':');
    const made = [];
    for (const f of job.formats) {
      const r = E.exportLedger({ format: f.format, now, ...(f.since && { since: f.since }), ...(f.agent && { agent: f.agent }), ...(f.spendsOnly && { spendsOnly: true }) });
      const bytes = Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data, 'utf8');
      const payload = E.buildManifest(r.export, bytes, { format: f.format, file: `export.${f.format}`, now });
      const signed = E.signManifest(payload, privateKey, 'owner');
      const otherSigned = E.signManifest(payload, other.privateKey, 'owner');
      const unsigned = E.signManifest(payload, null);
      made.push({ ...f, file: bytes.toString('base64'), manifest: JSON.stringify(signed), otherManifest: JSON.stringify(otherSigned), unsignedManifest: JSON.stringify(unsigned) });
    }
    return { made, fingerprint: fp(publicKey), otherFingerprint: fp(other.publicKey), publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
  }
  if (job.mode === 'verify-export') {
    const res = [];
    for (const it of job.items) {
      let env = null;
      try { env = JSON.parse(it.manifest); } catch { env = null; }
      res.push(await E.verifyExportManifest(env, Buffer.from(it.file, 'base64'), { key: it.key ?? null, keys: it.keys ?? null, ledger: it.ledger ?? null, allowUnpinned: Boolean(it.allowUnpinned), now }));
    }
    return { res };
  }
  if (job.mode === 'receipts') {
    const O = await imp('owner.js'), V = await imp('verified.js');
    const PASS = 'parity owner passphrase';
    const { publicKey: ownerPub } = O.initOwnerKey(PASS);
    const ownerKey = O.unlockOwnerKey(PASS);
    const ownerFp = O.ownerKeyFingerprint(ownerPub);
    V.issuerInit({ signer: ownerKey, publish: 'https://owner.example/.well-known/leeway-verified.json' });
    const seqs = [];
    for (let i = 0; i < 6; i++) seqs.push(P.record({ valueUsd: [0.2, 0.5, 3, 0.05, 12, 0.9][i], counterparty: ['api.data.example', 'img.example.net', '0x1111111111111111111111111111111111111111', 'api.data.example', 'merchant.example', 'llm.example.io'][i], memo: `parity ${i}`, meta: { tool: i % 2 ? 'tx' : 'x402', chain: 'base' } }).seq);
    P.recordEvent('policy_denied', { usd: 600, counterparty: 'merchant.example', reasons: ['exceeds hard cap of $500'] });
    const attestations = [];
    for (const seq of [seqs[0], seqs[2], seqs[4]]) attestations.push(JSON.stringify((await V.attestEntry({ seq, expires: '30d' })).envelope));
    const withCp = JSON.stringify((await V.attestEntry({ seq: seqs[1], disclose: 'counterparty' })).envelope);
    const stmt = JSON.stringify((await V.issueStatement({ signer: ownerKey, expires: '7d' })).envelope);
    const keys = JSON.stringify(V.loadKeyDocument().envelope);
    return { ledger: fs.readFileSync(LOG, 'utf8'), head: fs.existsSync(HEAD) ? fs.readFileSync(HEAD, 'utf8') : null, attestations, withCp, statement: stmt, keys, ownerFp };
  }
  if (job.mode === 'verify-receipt') {
    const core = await imp('verified-core.js'), VV = await imp('verified-verify.js');
    const res = [];
    for (const it of job.items) {
      let env = null;
      try { env = JSON.parse(it.doc); } catch { env = null; }
      const o = { now, verifyEd25519: VV.nodeVerifyEd25519, sha256Hex: VV.nodeSha256Hex };
      if (it.key) o.pinnedKey = it.key;
      if (it.keys != null) o.keys = it.keys;
      if (it.ledger != null) o.ledger = it.ledger;
      res.push(env ? await core.verifyDocument(env, o) : null);
    }
    return { res };
  }
  return { error: `unknown mode ${job.mode}` };
}
