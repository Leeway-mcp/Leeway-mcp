// Stub of server/src/passkeys.js for the browser engine (build.mjs). Passkey approvals are a preview
// (LEEWAY_PASSKEY=preview) that needs an owner key; the browser engine runs without either, which is what the server
// does with the preview off: verifyPasskeyProof is false for every proof (server: `!passkeyPreview()` returns false).
export function verifyPasskeyProof() { return false; }
export function notePasskeyUse() {}
export function assertionFields() { return {}; }
