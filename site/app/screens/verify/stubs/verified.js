// Stub of server/src/verified.js for the verifier bundle (screens/verify/build.mjs). ledgerexport.js imports only
// issuerKeyFile from it, to refuse an --out path onto the issuer key: writing files never happens in the browser, and
// the rest of verified.js (statements, the issuer key, wallets and signers) is not needed to verify anything here.
// The path is where verified.js puts it when LEEWAY_VERIFIED_ISSUER_KEY_FILE is unset.
import path from 'node:path';
import os from 'node:os';

export const issuerKeyFile = () => path.join(os.homedir(), '.leeway-mcp', 'verified', 'issuer-key.json');
