// Ledger head anchors (anchor.js; docs/specs/leeway-mandate-v1.md section 7): the dry run is deterministic and writes
// nothing; --record and --tx write a ledger_anchor entry; --send goes through the executor (here mocked, and once the
// real gate against test/fixtures/chain-stub.mjs, which refuses every broadcast); exports and their manifests carry the
// anchors, and verify-export --ledger checks them. The verify page's ledger card has every element its script uses.
// Offline: no test here reaches a network (fetch is the chain stub, or refuses).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-anchor-'));
const log = path.join(dir, 'ledger.jsonl');
const { publicKey, privateKey: ownerKey } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const ENV = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idem.json'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_MANDATES_FILE: path.join(dir, 'mandates.json'), LEEWAY_MANDATES: 'preview',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: PUB,
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: '', LEEWAY_TOOLS: '',
};
Object.assign(process.env, ENV);
for (const k of ['LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_POLICY_FILE', 'LEEWAY_NEW_RECIPIENT', 'LEEWAY_UNATTENDED', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_CONTRACT_ALLOWLIST']) delete process.env[k];

await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC and APIs answered locally, broadcasts refused
const stubFetch = globalThis.fetch;
let netCalls = 0;
const noNet = async (...a) => { netCalls++; throw new Error(`network refused in this test: ${String(a[0]).slice(0, 80)}`); };

const P = await import('../src/policy.js');
const AN = await import('../src/anchor.js');
const MC = await import('../src/mandate-core.js');
const E = await import('../src/ledgerexport.js');
const data = await import('../src/data.js');
const { executeTx } = await import('../src/execute.js');
const { agentAddress } = await import('../src/wallet.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const rejects = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message); } };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const bytes = () => fs.readFileSync(log, 'utf8');
const cli = (args) => spawnSync(process.execPath, ['src/index.js', ...args], { cwd: ROOT, env: { ...process.env }, encoding: 'utf8', timeout: 60000 });

// a small ledger: three spends and a registered mandate
globalThis.fetch = noNet;
for (const usd of [0.5, 0.25, 0.75]) P.record({ valueUsd: usd, counterparty: 'api.example.com', memo: 'x402 test' });
const M = await import('../src/mandates.js');
await M.issueMandate({ signer: ownerKey, amount: 5, period: 'day', maxPerPayment: 2, payees: ['api.example.com'], rails: ['x402'], chains: ['base-sepolia'], expires: '2d' });
check('the test ledger verifies (4 entries)', P.verifyLedger().ok && lines().length === 4);

/* ================= dry run ================= */
console.log('— dry run');
const before = bytes();
const d1 = await AN.runAnchor();
const d2 = await AN.runAnchor();
const head = lines().at(-1);
check('dry run anchors the head (entry 4, its hash)', d1.plan.anchor.seq === 4 && d1.plan.anchor.head === head.hash);
check('dry run calldata: "leeway-anchor/v1" + uint64 seq + head (56 bytes)', d1.plan.tx.data === MC.anchorCalldata(4, head.hash) && (d1.plan.tx.data.length - 2) / 2 === 56 && d1.plan.tx.data.startsWith('0x' + Buffer.from('leeway-anchor/v1').toString('hex')));
check('dry run tx: base-sepolia (84532), value 0, to the sink address', d1.plan.chain === 'base-sepolia' && d1.plan.tx.chainId === 84532 && d1.plan.tx.value === '0' && d1.plan.tx.to === AN.ANCHOR_SINK && d1.plan.testnet === true);
check('dry run is deterministic: the same ledger prints the same text and plan', d1.text === d2.text && JSON.stringify(d1.plan) === JSON.stringify(d2.plan));
check('dry run writes nothing', bytes() === before && !lines().some((e) => e.kind === 'ledger_anchor'));
const c1 = cli(['ledger', 'anchor']), c2 = cli(['ledger', 'anchor']);
check('CLI dry run: exit 0, the same output twice, the calldata printed', c1.status === 0 && c1.stdout === c2.stdout && c1.stdout.includes(d1.plan.tx.data) && /dry run: nothing is sent or written/.test(c1.stdout), c1.stderr.trim().split('\n').at(-1));
check('CLI dry run text is the module\'s text', c1.stdout.trim() === d1.text.trim());
const cj = cli(['ledger', 'anchor', '--json']);
check('CLI dry run --json: the plan', cj.status === 0 && JSON.parse(cj.stdout).tx.data === d1.plan.tx.data && JSON.parse(cj.stdout).mode === 'dry-run');
check('CLI dry run wrote nothing either', bytes() === before);
const d3 = await AN.runAnchor({ seq: 2 });
check('--seq 2 anchors entry 2 (its hash), not the head', d3.plan.anchor.seq === 2 && d3.plan.anchor.head === lines()[1].hash && d3.plan.ledger_head.seq === 4);
check('--seq 0 anchors the genesis', (await AN.runAnchor({ seq: 0 })).plan.anchor.head === '0'.repeat(64));
check('--seq beyond the ledger is refused', await rejects(() => AN.runAnchor({ seq: 9 }), /no entry 9/));
check('a mainnet needs --mainnet', await rejects(() => AN.runAnchor({ chain: 'base' }), /mainnet/) && (await AN.runAnchor({ chain: 'base', mainnet: true })).plan.chain_id === 8453);
check('an unknown chain or a bad --to is refused', await rejects(() => AN.runAnchor({ chain: 'nochain' }), /unknown chain/) && await rejects(() => AN.runAnchor({ to: '0x12' }), /not an address/));

/* ================= record, external, send (mocked executor) ================= */
console.log('— record and send');
const rec = await AN.runAnchor({ mode: 'record' });
const re = lines().at(-1);
check('--record writes a ledger_anchor entry (mode recorded, no tx)', rec.mode === 'recorded' && re.kind === 'ledger_anchor' && re.mode === 'recorded' && re.anchor.seq === 4 && re.anchor.head === head.hash && re.data === d1.plan.tx.data && !re.txHash && rec.entry === re.seq);
check('the ledger verifies with the anchor entry', P.verifyLedger().ok);
check('an anchor entry is not a spend (budgets unchanged)', !P.readLedgerSpends().entries.some((e) => e.kind === 'ledger_anchor'));
const TX = '0x' + 'ab'.repeat(32);
const ext = await AN.runAnchor({ mode: 'external', txHash: TX, seq: 4 });
check('--tx records a transaction the owner sent (external), with the explorer link as text', ext.mode === 'external' && lines().at(-1).txHash === TX && ext.explorer_url === `https://sepolia.basescan.org/tx/${TX}`);
check('--tx with a malformed hash is refused', await rejects(() => AN.runAnchor({ mode: 'external', txHash: '0x12' }), /transaction hash/));
let got = null;
const SENT = '0x' + 'cd'.repeat(32);
const sent = await AN.runAnchor({ mode: 'send', seq: 4, send: async (a) => { got = a; return { status: 'sent', hash: SENT, from: '0x1111111111111111111111111111111111111111', approved_by: 'policy' }; } });
check('--send hands the executor exactly the planned tx (chain, sink, calldata, value 0)', got && got.chain === 'base-sepolia' && got.to === AN.ANCHOR_SINK && got.data === MC.anchorCalldata(4, head.hash) && got.valueWei === 0n && !('approvalId' in got));
check('--send: a sent tx is recorded with its hash (mode sent)', sent.mode === 'sent' && lines().at(-1).txHash === SENT && lines().at(-1).mode === 'sent' && lines().at(-1).from === '0x1111111111111111111111111111111111111111');
const n0 = lines().length;
const pend = await AN.runAnchor({ mode: 'send', seq: 4, send: async () => ({ status: 'pending_approval', approval_id: 'ABCDEF0123456789', reasons: ['owner requires approval'] }) });
check('--send waiting for the owner: the approval id and the command to run again, nothing recorded', pend.mode === 'pending_approval' && /--seq 4 --approval ABCDEF0123456789/.test(pend.next) && lines().length === n0);
let gotApproval = null;
await AN.runAnchor({ mode: 'send', seq: 4, approvalId: 'ABCDEF0123456789', send: async (a) => { gotApproval = a.approvalId; return { status: 'blocked', reason: 'test' }; } });
check('--approval is passed to the executor; a blocked send records nothing', gotApproval === 'ABCDEF0123456789' && lines().length === n0);

// the real gate, against the chain stub: the anchor is an ordinary transaction to the executor
globalThis.fetch = stubFetch;
const ctxTool = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate: P.evaluate, contractCallCheck: (await import('../src/contracts.js')).contractCallCheck };
const real = await AN.runAnchor({ mode: 'send', send: (a) => executeTx(ctxTool, a) });
check('--send through the real executor: never recorded unless sent (the stub refuses every broadcast)', real.mode !== 'sent' && !lines().slice(n0).some((e) => e.kind === 'ledger_anchor'), `${real.mode} ${real.status ?? ''} ${real.reason ?? ''}`.slice(0, 160));
const me = await agentAddress();
const self = await AN.runAnchor({ mode: 'send', to: me, send: (a) => executeTx(ctxTool, a) });
check('an anchor to the agent wallet itself is refused by the executor (why the sink address is the default)', self.mode === 'not_sent' && /sending account itself|own account|itself/.test(String(self.reason)), String(self.reason).slice(0, 120));
globalThis.fetch = noNet;

/* ================= exports and manifests ================= */
console.log('— exports');
const csv = E.exportLedger({ format: 'csv' });
const rowAnchor = csv.export.rows.filter((r) => r.kind === 'ledger_anchor');
check('export rows: every anchor entry, with its chain and tx hash', rowAnchor.length === 3 && rowAnchor.some((r) => r.tx_hash === SENT && r.chain === 'base-sepolia') && rowAnchor.every((r) => /anchor of entry 4/.test(r.approved_by)));
check('export rows: the mandate registration is described', csv.export.rows.some((r) => r.kind === 'mandate_issued' && /issued \(owner key/.test(r.approved_by)));
const json = E.exportLedger({ format: 'json' });
const ja = JSON.parse(json.data).anchors;
check('a JSON export carries the anchors (entry, hash, anchored head, chain, tx)', Array.isArray(ja) && ja.length === 3 && ja.at(-1).tx_hash === SENT && ja.every((a) => a.anchored_seq === 4 && a.anchored_head === head.hash));
const NOW = Date.now();
const man = E.signManifest(E.buildManifest(csv.export, csv.data, { format: 'csv', now: NOW }), ownerKey, 'owner');
check('the export manifest carries the anchors', Array.isArray(man.payload.anchors) && man.payload.anchors.length === 3 && man.payload.anchors.at(-1).tx_hash === SENT);
const ledgerText = bytes();
const v = await E.verifyExportManifest(man, csv.data, { key: PUB, ledger: ledgerText });
const va = v.checks.find((c) => c.id === 'anchors');
check('verify-export --ledger: the anchors match the ledger copy', v.ok && va?.status === 'pass', v.checks.filter((c) => c.status !== 'pass').map((c) => `${c.id}:${c.detail}`).join(' | ').slice(0, 300));
const jm = E.signManifest(E.buildManifest(json.export, json.data, { format: 'json', now: NOW }), ownerKey, 'owner');
const vj = await E.verifyExportManifest(jm, json.data, { key: PUB, ledger: ledgerText });
check('a JSON export with anchors is rebuilt byte for byte from the ledger copy', vj.ok && vj.checks.find((c) => c.id === 'rows')?.status === 'pass', vj.checks.filter((c) => c.status !== 'pass').map((c) => `${c.id}:${c.detail}`).join(' | ').slice(0, 300));
const forgedAnchors = man.payload.anchors.map((a, i) => (i === 2 ? { ...a, anchored_head: '11'.repeat(32) } : a));
const fm = E.signManifest({ ...man.payload, signer: undefined, anchors: forgedAnchors }, ownerKey, 'owner');
const vf = await E.verifyExportManifest(fm, csv.data, { key: PUB, ledger: ledgerText });
check('a manifest naming another anchored head fails the anchors check', !vf.ok && vf.checks.find((c) => c.id === 'anchors')?.status === 'fail');
const dropped = E.signManifest({ ...man.payload, signer: undefined, anchors: man.payload.anchors.slice(0, 2) }, ownerKey, 'owner');
check('a manifest that leaves out the latest anchor fails', !(await E.verifyExportManifest(dropped, csv.data, { key: PUB, ledger: ledgerText })).ok);
check('an export manifest of a ledger without anchors carries none (as before)', (() => { const x = { ...csv.export }; delete x.anchors; return !('anchors' in E.buildManifest(x, csv.data, { format: 'csv', now: NOW })); })());

/* ================= the browser verifier reads the same ledger ================= */
console.log('— verify page');
const { ledgerReport } = await import('../../site/js/verify-ledger.js');
const { webCryptoAdapters } = await import('../../site/js/verified-core.js');
const rep = await ledgerReport(ledgerText, { ...webCryptoAdapters(), pinnedKey: PUB });
check('verify page logic: chain intact, the mandate, the anchors (explorer link as text)', rep.ok && /chain intact/.test(rep.chainLine) && rep.mandates.length === 1 && rep.mandates[0].mark === '✓' && rep.anchors.length === 3 && rep.anchors.every((a) => a.mark === '✓') && rep.anchors.some((a) => a.explorer === `https://sepolia.basescan.org/tx/${SENT}`), rep.issues.join(' | '));
const tampered = ledgerText.replace(`"head":"${head.hash}"`, `"head":"${'22'.repeat(32)}"`);
const rep2 = await ledgerReport(tampered, { ...webCryptoAdapters() });
check('verify page logic: an edited anchor breaks the chain', !rep2.ok && /chain broken/.test(rep2.chainLine));
const html = fs.readFileSync(path.join(ROOT, '..', 'site', 'verify.html'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, '..', 'site', 'js', 'verify.js'), 'utf8');
check('verify.html has every element of the ledger card verify.js uses', ['ledgerText', 'ledgerOnlyFile', 'ledgerPin', 'checkLedger', 'ledgerStatus', 'ledgerResult'].every((id) => html.includes(`id="${id}"`) && js.includes(`'${id}'`)));
check('the ledger card makes no request: no fetch or RPC in its code path, the explorer link is text', !/fetch\(|rpcFor\(/.test(js.slice(js.indexOf('ledger export: chain, mandates, anchors'))) && !/<a\b/.test(js.slice(js.indexOf('ledger export: chain, mandates, anchors'))));
check('the page accepts a mandate document (leeway.mandate) in the main box', /MANDATE_TYPE/.test(js) && /verifyMandate\(/.test(js) && html.includes('leeway.mandate'));
check('nothing in this test reached a network', netCalls === 0, `${netCalls}`);

console.log(failed ? `\n${failed} check(s) failed` : '\nanchor checks passed');
process.exit(failed ? 1 : 0);
