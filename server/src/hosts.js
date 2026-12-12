// Host names: the vendored Public Suffix List and merchant patterns (exact host, host:port or *.suffix).
// Pure (reads only the pinned list next to this file): shared by budget sessions (policy.js) and the policy file
// (policyfile.js), so both canonicalise hosts and refuse wildcards over public suffixes by exactly the same rules.
// The rules themselves are in hosts-core.js (isomorphic, also run by the site's policy playground); this file gives
// them node:url's domainToASCII and the list read from disk.
import fs from 'node:fs';
import { domainToASCII } from 'node:url';
import { createMerchantPatterns } from './hosts-core.js';

export { HOST_RE, IPV4_RE } from './hosts-core.js';
// src/public_suffix_list.dat, refreshed only by scripts/update-psl.mjs. Missing or unreadable list: no wildcard at all.
const pslText = (() => { try { return fs.readFileSync(new URL('./public_suffix_list.dat', import.meta.url), 'utf8'); } catch { return null; } })();
export const { normSessionMerchant, sessionMerchantMatches, publicSuffixList, registrableDomain } = createMerchantPatterns({ domainToASCII, pslText });
