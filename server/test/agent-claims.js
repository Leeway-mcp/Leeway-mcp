// Site claims, agent profile part (Crew Pass M5, offline): the committed site/agent/ page passes; a looser CSP, an
// external or inline script, an HTML sink in agent.js, a script that stops verifying, yield wording or a $LEEWAY
// amount, a drifted verified-core copy, a committed profile whose statement does not verify and an orphan badge all
// fail. Signs throwaway statements with Ed25519 to build valid, expired and tampered profiles.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAgentPages, readAgentFiles } from '../scripts/agent-claims.mjs';
import { signingBytes } from '../src/verified-core.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failing = (rows) => rows.filter(([, ok]) => !ok).map(([n, , x]) => `${n}${x ? ` (${x})` : ''}`);
const has = (rows, re) => failing(rows).some((n) => re.test(n));

const real = readAgentFiles(root);
const base = await checkAgentPages(real);
check('the committed site/agent/ page and verified-core copy pass', failing(base).length === 0, failing(base).join('; '));
check('no profile is committed in site/agent/ (they are generated into CREW_PROFILES_DIR)', real.profileFiles.length === 0 && real.badgeFiles.length === 0);

const run = (over) => checkAgentPages({ ...real, ...over });
let r = await run({ indexHtml: real.indexHtml.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") });
check('a CSP with unsafe-inline fails', has(r, /strict CSP/));
r = await run({ indexHtml: real.indexHtml.replace("connect-src 'self'", 'connect-src https:') });
check('a CSP that lets the page call other sites fails', has(r, /strict CSP/));
r = await run({ indexHtml: real.indexHtml.replace('</head>', '<script src="https://cdn.example.com/x.js"></script></head>') });
check('an external script fails', has(r, /no external scripts/));
r = await run({ indexHtml: real.indexHtml.replace('</body>', '<script>alert(1)</script></body>') });
check('an inline script fails', has(r, /no inline scripts/));
r = await run({ indexHtml: real.indexHtml.replace('<main ', '<main onclick="x()" ') });
check('an inline event handler fails', has(r, /inline event handlers/));
r = await run({ indexHtml: real.indexHtml.replace('</head>', '<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet" /></head>') });
check('an external stylesheet or font fails', has(r, /external stylesheets/));
r = await run({ agentJs: real.agentJs.replace("$('name').textContent = doc.name;", "$('name').innerHTML = doc.name;") });
check('agent.js writing file content as HTML (innerHTML) fails', has(r, /never turns file content into HTML/));
r = await run({ agentJs: real.agentJs.replace(/pinnedKey: doc\.issuer_fingerprint/, 'pinnedKey: undefined') });
check('agent.js no longer pinning the approved key fails', has(r, /verifies with verified-core/));
r = await run({ agentJs: real.agentJs.replace("expired: 'EXPIRED'", "expired: 'VERIFIED'") });
check('agent.js labelling expired statements as verified fails', has(r, /EXPIRED, never VERIFIED/));
r = await run({ indexHtml: real.indexHtml.replace('</main>', '<p>Holders earn a share of fees.</p></main>') });
check('yield wording on the page fails', has(r, /agent\/index\.html: no "yield"/));
r = await run({ agentJs: real.agentJs.replace("'Agent profiles'", "'Agent profiles: hold 500,000 $LEEWAY'") });
check('a $LEEWAY amount in the script strings fails', has(r, /agent\.js strings: no \$LEEWAY amounts/));
r = await run({ siteCoreSrc: real.siteCoreSrc.replace('MAX_VALIDITY_SECONDS = 90', 'MAX_VALIDITY_SECONDS = 900') });
check('a drifted site/js/verified-core.js fails', has(r, /generated copy/));

// committed profiles: only from verified statements
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const der = publicKey.export({ type: 'spki', format: 'der' });
const fp = crypto.createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':');
const now = Date.now();
const payload = (expiresAt) => ({
  type: 'leeway.verified.statement', version: 0, id: `lv_${crypto.randomBytes(8).toString('hex')}`, issued_at: new Date(expiresAt - 7 * 86400_000).toISOString(), expires_at: new Date(expiresAt).toISOString(),
  issuer: { alg: 'Ed25519', public_key: der.toString('base64'), fingerprint: fp }, subject: { agent_id: 'research', mode: 'single-agent' },
  limits: { currency: 'USD', per_tx_usd: 25, daily_usd: 50, hard_cap_usd: 500, micro_allowance_usd: 1, velocity: { max_tx_per_hour: 20, max_micro_per_hour: 10 } },
  approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 500, owner_signature_required: true, channels: ['owner-key-cli'] },
  lists: null, policy_file: null, ledger: { seq: 1, head: 'ab'.repeat(32) }, onchain: null, disclosed: [],
});
const signed = (p) => ({ payload: p, signature: { alg: 'Ed25519', public_key: p.issuer.public_key, value: crypto.sign(null, Buffer.from(signingBytes(p)), privateKey).toString('base64') } });
const profile = (slug, statement, extra = {}) => ({ name: `${slug}.json`, text: JSON.stringify({ type: 'leeway.agent.profile', version: 1, slug, name: 'Research Agent', issuer_fingerprint: fp, published_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(), statement, ...extra }) });
const valid = signed(payload(now + 3 * 86400_000));
r = await run({ profileFiles: [profile('valid-agent', valid)], badgeFiles: ['valid-agent.svg'] });
check('a committed profile with a verified statement (and its badge) passes', failing(r).length === 0, failing(r).join('; '));
r = await run({ profileFiles: [profile('old-agent', signed(payload(now - 86400_000)))] });
check('a committed profile whose statement expired still passes (the page shows it as expired)', failing(r).length === 0, failing(r).join('; '));
const tampered = JSON.parse(JSON.stringify(valid)); tampered.payload.limits.daily_usd = 49;
r = await run({ profileFiles: [profile('bad-agent', tampered)] });
check('a committed profile whose statement was changed after signing fails', has(r, /bad-agent\.json: a profile built from a verified statement.*signature/));
r = await run({ profileFiles: [profile('other-agent', valid, { issuer_fingerprint: 'AB:CD' })] });
check('a committed profile pinned to another key fails', has(r, /other-agent\.json.*issuer/));
r = await run({ profileFiles: [profile('mismatch-agent', valid, { slug: 'someone-else' })] });
check('a committed profile for another name fails', has(r, /mismatch-agent\.json/));
r = await run({ profileFiles: [{ name: 'raw-agent.json', text: JSON.stringify(valid) }] });
check('a bare statement (not a profile document) fails', has(r, /raw-agent\.json/));
r = await run({ badgeFiles: ['ghost-agent.svg'] });
check('a committed badge without a verified profile fails', has(r, /every badge belongs/));

console.log(failed ? `\n${failed} agent profile claim check(s) failed` : '\nagent profile claims: all checks passed');
process.exit(failed ? 1 : 0);
