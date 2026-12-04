// Test fixture (`node --import`): GoPlus answers "known, not flagged" for every address and token, offline.
// Everything else goes to the real fetch. For tests whose subject is not reputation, so a rate-limited
// public GoPlus endpoint (which Leeway now treats as "reputation unavailable", fail closed) cannot change
// their outcome. Reputation failures are covered by test/security-074.js and test/redteam.js.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(typeof input === 'string' ? input : input?.url ?? input);
  if (url.includes('api.gopluslabs.io/api/v1/address_security')) return new Response(JSON.stringify({ code: 1, message: 'OK', result: { phishing_activities: '0', sanctioned: '0', contract_address: '0' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  return realFetch(input, init);
};
