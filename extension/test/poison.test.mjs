// Leeway Guard address-poisoning check: unit tests for the pure detection in lib/poison.js.
// Offline, no browser, no dependencies. Usage: node test/poison.test.mjs
import { counterparty, recordRecipient, checkRecipient, withRecipientCheck, showDiff, MEMORY_CAP } from '../lib/poison.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const REAL = '0x1a2b' + '3'.repeat(32) + '9f0e';           // an address the user really sends to
const POISON = '0x1a2b' + 'c'.repeat(32) + '9f0e';         // vanity look-alike: same first 4 + last 4
const SUFFIX = '0x77aa' + 'd'.repeat(32) + '9f0e';         // only the last 4 match
const OTHER = '0x' + '4'.repeat(40);
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const amt = '0'.repeat(63) + '1';

let mem = recordRecipient([], REAL, 1000);
const safe = { verdict: 'SAFE_TO_SIGN', kind: 'tx', warnings: [] };

// prefix + suffix poison → DO_NOT_SIGN
const p = checkRecipient(mem, POISON);
check('prefix+suffix look-alike is flagged', p?.level === 'lookalike' && p.match === REAL.toLowerCase(), p?.message);
const pr = withRecipientCheck(safe, p);
check('look-alike → DO_NOT_SIGN with a high warning first', pr.verdict === 'DO_NOT_SIGN' && pr.warnings[0].severity === 'high' && /^Look-alike address: /.test(pr.warnings[0].message));
check('look-alike also overrides REVIEW and WILL_REVERT', withRecipientCheck({ ...safe, verdict: 'REVIEW' }, p).verdict === 'DO_NOT_SIGN' && withRecipientCheck({ ...safe, verdict: 'WILL_REVERT' }, p).verdict === 'DO_NOT_SIGN');
check('the message shows the differing middle of both addresses', p.message.includes('0x1a2b…cccccc…9f0e') && p.message.includes('0x1a2b…333333…9f0e'));

// suffix only, never used → REVIEW
const s = checkRecipient(mem, SUFFIX);
check('suffix-only match → suffix level', s?.level === 'suffix', s?.message);
check('suffix-only → REVIEW (from SAFE_TO_SIGN)', withRecipientCheck(safe, s).verdict === 'REVIEW');
check('suffix-only never downgrades DO_NOT_SIGN', withRecipientCheck({ ...safe, verdict: 'DO_NOT_SIGN' }, s).verdict === 'DO_NOT_SIGN');
check('suffix-only is not raised once the address itself was used', checkRecipient(recordRecipient(mem, SUFFIX, 2000), SUFFIX)?.level === 'known');

// identical → no flag, info line
const k = checkRecipient(mem, REAL);
const kr = withRecipientCheck(safe, k);
check('identical recipient → no flag, verdict unchanged', k?.level === 'known' && kr.verdict === 'SAFE_TO_SIGN');
check('identical recipient → info line with the count', kr.warnings.length === 1 && kr.warnings[0].severity === 'info' && kr.warnings[0].message === `You have used ${REAL.toLowerCase().slice(0, 6)}…${REAL.toLowerCase().slice(-4)} 1 time before`, kr.warnings[0].message);
check('two known addresses in a batch give two distinct info lines', (() => { const m2 = recordRecipient(mem, OTHER, 3000); return checkRecipient(m2, REAL).message !== checkRecipient(m2, OTHER).message && checkRecipient(m2, OTHER).message.includes(OTHER.toLowerCase().slice(-4)); })());
check('unrelated address → nothing', checkRecipient(mem, OTHER) === null && withRecipientCheck(safe, null) === safe);

// case-insensitivity
check('case-insensitive: checksummed target matches remembered lower-case', checkRecipient(mem, REAL.toUpperCase().replace('0X', '0x'))?.level === 'known');
check('case-insensitive: mixed-case look-alike still flagged', checkRecipient(mem, '0x1A2B' + 'C'.repeat(32) + '9F0E')?.level === 'lookalike');
check('case-insensitive: memory stored lower-case, count bumps', (() => { const m = recordRecipient(mem, REAL.toUpperCase().replace('0X', '0x'), 3000); return m.length === 1 && m[0].count === 2 && m[0].address === REAL.toLowerCase() && m[0].lastUsed === 3000; })());

// cap / eviction
let big = [];
for (let i = 0; i < MEMORY_CAP + 25; i++) big = recordRecipient(big, '0x' + i.toString(16).padStart(40, '0'), 10_000 + i);
check(`memory capped at ${MEMORY_CAP}`, big.length === MEMORY_CAP);
check('oldest entries evicted first', !big.some((e) => e.address === '0x' + '0'.repeat(39) + '1') && big[0].address === '0x' + (MEMORY_CAP + 24).toString(16).padStart(40, '0'));
const touched = recordRecipient(big, '0x' + (30).toString(16).padStart(40, '0'), 99_999);
check('re-using an address moves it to the front', touched[0].address.endsWith('1e') && touched[0].count === 2 && touched.length === MEMORY_CAP);
check('invalid addresses are ignored', recordRecipient(mem, 'nope').length === 1 && checkRecipient(mem, '0x1234') === null);

// counterparty decoding
check('native transfer → tx.to', counterparty({ to: REAL, value: '0x1' })?.address === REAL.toLowerCase() && counterparty({ to: REAL, data: '0x' }).action === 'transfer');
check('ERC-20 transfer → recipient', counterparty({ to: OTHER, data: '0xa9059cbb' + pad(POISON) + amt })?.address === POISON);
check('ERC-20 transferFrom → recipient (2nd arg)', counterparty({ to: OTHER, data: '0x23b872dd' + pad(OTHER) + pad(POISON) + amt })?.address === POISON);
check('ERC-20 approve → spender', (() => { const c = counterparty({ to: OTHER, data: '0x095ea7b3' + pad(SUFFIX) + amt }); return c?.address === SUFFIX && c.action === 'approve'; })());
check('other calls and truncated calldata → none', counterparty({ to: OTHER, data: '0x12345678' + pad(POISON) }) === null && counterparty({ to: OTHER, data: '0xa9059cbb' + pad(POISON) }) === null);
check('zero address → none', counterparty({ to: '0x' + '0'.repeat(40) }) === null);
check('showDiff keeps head and tail', showDiff(REAL, POISON) === '0x1a2b…333333…9f0e');

console.log(failed ? `\n${failed} check(s) failed` : '\nall poisoning checks passed');
process.exit(failed ? 1 : 0);
