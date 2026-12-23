// Pluggable signers: which component holds the key that signs, after every Leeway check has passed.
//
//   LEEWAY_SIGNER=local           the agent key on this machine signs plain transactions (default)
//   LEEWAY_SIGNER=smart           the agent key owns an ERC-4337 Coinbase Smart Wallet (same as LEEWAY_ACCOUNT=smart)
//   LEEWAY_SIGNER=privy           a Privy server wallet signs over Privy's REST API (app secret, optional authorization key)
//   LEEWAY_SIGNER=turnkey         a Turnkey wallet account signs over Turnkey's API (API key stamps)
//   LEEWAY_SIGNER=safe-allowance  the agent spends from a Safe through the Safe AllowanceModule, within the allowance the
//                                 Safe owners set; the delegate key is LEEWAY_SAFE_KEY_SIGNER (local, privy or turnkey)
//   LEEWAY_SIGNER=safe-propose    nothing is executed: Leeway proposes a Safe transaction to the Safe Transaction Service
//                                 and the Safe owners sign it in their Safe app (the proposer key is LEEWAY_SAFE_KEY_SIGNER)
//   LEEWAY_SIGNER=safe-roles      (preview) the agent key is a member of one role on a Zodiac Roles modifier enabled on the
//                                 Safe; Leeway calls execTransactionWithRole and the Safe runs the call within that role
//                                 (LEEWAY_SAFE_ROLES_MODIFIER, LEEWAY_SAFE_ROLE_KEY; the member key is LEEWAY_SAFE_KEY_SIGNER)
//   LEEWAY_SIGNER=cdp             (preview) an EVM account of a Coinbase Developer Platform Server Wallet (v2 API) signs over
//                                 CDP's REST API (API key JWT + wallet secret JWT); LEEWAY_CDP_ACCOUNT names the account
//   LEEWAY_SIGNER=circle          (preview, needs LEEWAY_CIRCLE=preview) a Circle developer-controlled EOA wallet signs
//                                 typed data (x402, Circle Gateway, MPP) over Circle's REST API (API key + entity secret)
//
// Every setting here is environment-only (configfile.js: a config file cannot pick the signer, point it at another
// wallet or service, or set a credential; the one exception is moving safe-allowance to safe-propose, which only
// tightens). This module is pure: it reads the environment it is given and never logs or returns a secret.
import crypto from 'node:crypto';
import { CHAINS } from '../data.js';
import { circleOn } from '../circle.js';
import { SIGNER_ENV_KEYS } from './keys.js';

export const SIGNERS = ['local', 'smart', 'privy', 'turnkey', 'safe-allowance', 'safe-propose', 'safe-roles', 'cdp', 'circle'];
/** Signers that hold a key and can act as the Safe delegate (safe-allowance) or proposer (safe-propose). */
export const KEY_SIGNERS = ['local', 'privy', 'turnkey'];
/** Credentials: never logged, never returned, scrubbed from every provider error (signers/http.js). */
export const SECRET_KEYS = ['LEEWAY_PRIVY_APP_SECRET', 'LEEWAY_PRIVY_AUTHORIZATION_KEY', 'LEEWAY_TURNKEY_API_PRIVATE_KEY', 'LEEWAY_SAFE_API_KEY', 'LEEWAY_CDP_API_KEY_SECRET', 'LEEWAY_CDP_WALLET_SECRET', 'LEEWAY_CIRCLE_API_KEY', 'LEEWAY_CIRCLE_ENTITY_SECRET'];
/** Every signer setting: environment only (configfile.js ENV_ONLY), credentials and identifiers alike (signers/keys.js). */
export { SIGNER_ENV_KEYS };

// Safe AllowanceModule deployments per Leeway chain, from safe-global/safe-modules-deployments
// (src/assets/allowance-module/v0.1.0 and v0.1.1, networkAddresses, read 2026-12-04). Both versions take the same
// executeAllowanceTransfer(address,address,address,uint96,address,uint96,address,bytes) (selector 0x4515641a), and an
// empty signature makes msg.sender the delegate (recoverSignature, both tags). The module actually used is the one
// enabled on the Safe (checked on chain before every spend). Chains without an official deployment (Base Sepolia,
// Polygon Amoy) need LEEWAY_SAFE_ALLOWANCE_MODULE.
const AM_011 = '0xAA46724893dedD72658219405185Fb0Fc91e091C';
const AM_010 = '0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134';
const AM_010_ALT = '0x1Fb403834C911eB98d56E74F5182b0d64C3b3b4D'; // v0.1.0 on Polygon and Avalanche
export const ALLOWANCE_MODULES = Object.freeze({
  ethereum: [AM_010], base: [AM_011, AM_010], arbitrum: [AM_011], optimism: [AM_011], polygon: [AM_011, AM_010_ALT],
  bsc: [AM_010], avalanche: [AM_010_ALT], robinhood: [AM_011], sepolia: [AM_010],
});
// Safe Transaction Service, hosted by Safe: https://api.safe.global/tx-service/<EIP-3770 short name>/api, Bearer API key
// required (@safe-global/api-kit 5.0.4, src/utils/config.ts and SafeApiKit constructor). Polygon Amoy is not hosted.
export const TX_SERVICE_SHORT_NAMES = Object.freeze({
  ethereum: 'eth', base: 'base', arbitrum: 'arb1', optimism: 'oeth', polygon: 'pol', bsc: 'bnb', avalanche: 'avax',
  robinhood: 'robinhood', 'base-sepolia': 'basesep', sepolia: 'sep',
});
export const SAFE_HOSTED_SERVICE = 'https://api.safe.global/tx-service';

const ADDR = /^0x[0-9a-fA-F]{40}$/;
// a Zodiac Roles role key: bytes32 hex, or a label of at most 31 ASCII characters (right-padded, as the Roles SDK encodes it);
// a label never starts with 0x, so a short hex string is a configuration error, never a mis-sized key (same rules as
// signers/safe.js roleKeyOf, kept here so this module stays free of viem)
const ROLE_HEX = /^0x[0-9a-fA-F]{64}$/;
const ROLE_LABEL = /^(?!0x)[A-Za-z0-9_.:-]{1,31}$/;
const str = (v) => String(v ?? '').trim();
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** A provider base URL: https (or http on loopback, for local mocks), no credentials, no query; trailing slash removed. */
export function serviceUrl(v, name, errors) {
  let u;
  try { u = new URL(v); } catch { errors.push(`${name} is not a valid URL`); return null; }
  if (u.username || u.password) { errors.push(`${name} must not carry credentials in the URL (credentials are separate settings)`); return null; }
  if (u.search || u.hash) { errors.push(`${name} must not have a query string or fragment`); return null; }
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname)))) { errors.push(`${name} must use https (plain http only on loopback)`); return null; }
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

/** Privy authorization key "wallet-auth:<base64 PKCS#8 P-256>" -> KeyObject, or null with an error (the key is never echoed). */
export function privyAuthKeyObject(v, errors = []) {
  const s = str(v).replace(/^wallet-auth:/, '');
  try {
    const k = crypto.createPrivateKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'pkcs8' });
    if (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('not P-256');
    return k;
  } catch { errors.push('LEEWAY_PRIVY_AUTHORIZATION_KEY is not a Privy authorization key (expected wallet-auth:<base64 PKCS#8 P-256 private key>)'); return null; }
}

/** Turnkey API key pair (hex) -> P-256 KeyObject, checked against the compressed public key; null with an error otherwise. */
export function turnkeyKeyObject(pubHex, privHex, errors = []) {
  const pub = str(pubHex).toLowerCase(), priv = str(privHex).toLowerCase().replace(/^0x/, '');
  if (!/^0[23][0-9a-f]{64}$/.test(pub)) { errors.push('LEEWAY_TURNKEY_API_PUBLIC_KEY must be the compressed P-256 public key (66 hex characters, 02… or 03…)'); return null; }
  if (!/^[0-9a-f]{64}$/.test(priv)) { errors.push('LEEWAY_TURNKEY_API_PRIVATE_KEY must be the 32-byte P-256 private key in hex'); return null; }
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(priv, 'hex'));
    if (ecdh.getPublicKey('hex', 'compressed') !== pub) { errors.push('LEEWAY_TURNKEY_API_PRIVATE_KEY does not belong to LEEWAY_TURNKEY_API_PUBLIC_KEY'); return null; }
    const point = ecdh.getPublicKey(null, 'uncompressed');
    return crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: Buffer.from(priv, 'hex').toString('base64url'), x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33, 65).toString('base64url') }, format: 'jwk' });
  } catch { errors.push('LEEWAY_TURNKEY_API_PRIVATE_KEY is not a valid P-256 private key'); return null; }
}

function privyConfig(env, errors) {
  const c = { appId: str(env.LEEWAY_PRIVY_APP_ID), appSecret: str(env.LEEWAY_PRIVY_APP_SECRET), walletId: str(env.LEEWAY_PRIVY_WALLET_ID), authorizationKey: str(env.LEEWAY_PRIVY_AUTHORIZATION_KEY) || null };
  for (const [k, v] of [['LEEWAY_PRIVY_APP_ID', c.appId], ['LEEWAY_PRIVY_APP_SECRET', c.appSecret], ['LEEWAY_PRIVY_WALLET_ID', c.walletId]]) if (!v) errors.push(`${k} is required for the privy signer`);
  if (c.walletId && !/^[a-z0-9]{8,64}$/i.test(c.walletId)) errors.push('LEEWAY_PRIVY_WALLET_ID must be the Privy wallet id (letters and digits)');
  if (c.appId && !/^[a-z0-9_-]{4,64}$/i.test(c.appId)) errors.push('LEEWAY_PRIVY_APP_ID must be the Privy app id');
  if (c.authorizationKey) privyAuthKeyObject(c.authorizationKey, errors);
  c.apiUrl = serviceUrl(str(env.LEEWAY_PRIVY_API_URL) || 'https://api.privy.io', 'LEEWAY_PRIVY_API_URL', errors);
  const b = str(env.LEEWAY_PRIVY_BROADCAST).toLowerCase() || 'leeway';
  if (!['leeway', 'privy'].includes(b)) errors.push(`LEEWAY_PRIVY_BROADCAST="${env.LEEWAY_PRIVY_BROADCAST}" is invalid: expected leeway (Privy signs, Leeway checks the signed transaction and broadcasts it) or privy (Privy signs and broadcasts)`);
  c.broadcast = b;
  return c;
}

function turnkeyConfig(env, errors) {
  const c = { organizationId: str(env.LEEWAY_TURNKEY_ORGANIZATION_ID), apiPublicKey: str(env.LEEWAY_TURNKEY_API_PUBLIC_KEY).toLowerCase(), apiPrivateKey: str(env.LEEWAY_TURNKEY_API_PRIVATE_KEY), signWith: str(env.LEEWAY_TURNKEY_SIGN_WITH) };
  for (const [k, v] of [['LEEWAY_TURNKEY_ORGANIZATION_ID', c.organizationId], ['LEEWAY_TURNKEY_API_PUBLIC_KEY', c.apiPublicKey], ['LEEWAY_TURNKEY_API_PRIVATE_KEY', c.apiPrivateKey], ['LEEWAY_TURNKEY_SIGN_WITH', c.signWith]]) if (!v) errors.push(`${k} is required for the turnkey signer`);
  if (c.organizationId && !/^[0-9a-f-]{8,64}$/i.test(c.organizationId)) errors.push('LEEWAY_TURNKEY_ORGANIZATION_ID must be the Turnkey organization id (a UUID)');
  if (c.signWith && !ADDR.test(c.signWith)) errors.push('LEEWAY_TURNKEY_SIGN_WITH must be the 0x address of the Turnkey wallet account that signs');
  if (c.apiPublicKey && c.apiPrivateKey) turnkeyKeyObject(c.apiPublicKey, c.apiPrivateKey, errors);
  c.apiUrl = serviceUrl(str(env.LEEWAY_TURNKEY_API_URL) || 'https://api.turnkey.com', 'LEEWAY_TURNKEY_API_URL', errors);
  return c;
}

function safeConfig(env, name, errors) {
  const c = { address: str(env.LEEWAY_SAFE_ADDRESS), chain: str(env.LEEWAY_SAFE_CHAIN).toLowerCase(), apiKey: str(env.LEEWAY_SAFE_API_KEY) || null };
  if (!ADDR.test(c.address)) errors.push(`LEEWAY_SAFE_ADDRESS is required for the ${name} signer (the 0x address of the Safe)`);
  if (!CHAINS[c.chain]) errors.push(`LEEWAY_SAFE_CHAIN is required for the ${name} signer: the chain the Safe lives on (one of ${Object.keys(CHAINS).join(', ')})`);
  c.keySigner = str(env.LEEWAY_SAFE_KEY_SIGNER).toLowerCase() || 'local';
  if (!KEY_SIGNERS.includes(c.keySigner)) errors.push(`LEEWAY_SAFE_KEY_SIGNER="${env.LEEWAY_SAFE_KEY_SIGNER}" is invalid: expected ${KEY_SIGNERS.join(', ')} (the key that acts as the Safe ${name === 'safe-allowance' ? 'delegate' : name === 'safe-roles' ? 'role member' : 'proposer'})`);
  if (name === 'safe-roles') {
    c.modifier = str(env.LEEWAY_SAFE_ROLES_MODIFIER);
    if (!ADDR.test(c.modifier)) errors.push('LEEWAY_SAFE_ROLES_MODIFIER is required for the safe-roles signer: the 0x address of the Zodiac Roles modifier enabled on the Safe');
    else if (c.address && c.modifier.toLowerCase() === c.address.toLowerCase()) errors.push('LEEWAY_SAFE_ROLES_MODIFIER must be the Roles modifier, not the Safe itself');
    const k = str(env.LEEWAY_SAFE_ROLE_KEY);
    if (!ROLE_HEX.test(k) && !ROLE_LABEL.test(k)) errors.push(`LEEWAY_SAFE_ROLE_KEY is required for the safe-roles signer: the role key as bytes32 (0x + 64 hex) or its label (1 to 31 characters, letters, digits, _ . : -, not starting with 0x, as shown in the Roles app)${/^0x/i.test(k) && k ? '; a value starting with 0x must be the full 32-byte key' : ''}`);
    else if (/^0x0{64}$/.test(k)) errors.push('LEEWAY_SAFE_ROLE_KEY must not be the zero key (the Roles modifier refuses it)');
    else c.roleKey = ROLE_HEX.test(k) ? k.toLowerCase() : '0x' + Buffer.from(k, 'utf8').toString('hex').padEnd(64, '0');
  }
  if (name === 'safe-allowance') {
    const m = str(env.LEEWAY_SAFE_ALLOWANCE_MODULE);
    if (m && !ADDR.test(m)) errors.push('LEEWAY_SAFE_ALLOWANCE_MODULE must be a 0x address');
    c.modules = m ? [m] : (ALLOWANCE_MODULES[c.chain] ?? []);
    if (CHAINS[c.chain] && !c.modules.length) errors.push(`no official Safe AllowanceModule deployment is known on ${c.chain}: set LEEWAY_SAFE_ALLOWANCE_MODULE to the module enabled on your Safe`);
  }
  if (name === 'safe-propose') {
    const u = str(env.LEEWAY_SAFE_TX_SERVICE_URL);
    c.txServiceUrl = u ? serviceUrl(u, 'LEEWAY_SAFE_TX_SERVICE_URL', errors) : TX_SERVICE_SHORT_NAMES[c.chain] ? `${SAFE_HOSTED_SERVICE}/${TX_SERVICE_SHORT_NAMES[c.chain]}/api` : null;
    if (CHAINS[c.chain] && !c.txServiceUrl && !u) errors.push(`Safe does not host a Transaction Service for ${c.chain}: set LEEWAY_SAFE_TX_SERVICE_URL to your own service (…/api)`);
    // like @safe-global/api-kit: the hosted service refuses requests without an API key
    if (c.txServiceUrl && /(^|\.)api\.(safe\.global|5afe\.dev)$/.test(new URL(c.txServiceUrl).hostname) && !c.apiKey) errors.push('LEEWAY_SAFE_API_KEY is required for the hosted Safe Transaction Service (api.safe.global): create one at developer.safe.global');
  }
  return c;
}

// Coinbase Developer Platform v2 networks for `POST /v2/evm/accounts/{address}/send/transaction`: the `network` enum of
// CDP's OpenAPI spec (coinbase/cdp-sdk openapi.yaml, info.version 2.0.0, read 2026-12-06): base, base-sepolia, ethereum,
// ethereum-sepolia, avalanche, polygon, optimism, arbitrum, arbitrum-sepolia, world, world-sepolia. Mapped from Leeway's
// chain names. A Leeway chain without a CDP network (bsc, robinhood, polygon-amoy) is refused locally by the cdp signer in
// both modes: the sign endpoint names no networks, and one list keeps a CDP policy's network criteria meaningful.
export const CDP_NETWORKS = Object.freeze({
  ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum', optimism: 'optimism', polygon: 'polygon', avalanche: 'avalanche',
  'base-sepolia': 'base-sepolia', sepolia: 'ethereum-sepolia',
});
/** The CDP network of a Leeway chain, or null (own properties only: never `toString`, `__proto__` or another inherited name). */
export const cdpNetwork = (chain) => (typeof chain === 'string' && Object.hasOwn(CDP_NETWORKS, chain) ? CDP_NETWORKS[chain] : null);
export const CDP_API = 'https://api.cdp.coinbase.com/platform';
// account names: the EvmAccount.name pattern of CDP's spec (2 to 36 characters, letters, digits, hyphens)
const CDP_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,34}[A-Za-z0-9]$/;
// a PEM pasted into one environment line may carry literal "\n" sequences: read them as line breaks
const pemOf = (v) => str(v).replace(/\\n/g, '\n');

/**
 * The CDP API key secret -> { alg: 'EdDSA' | 'ES256', key: KeyObject }, or null with an error (the secret is never
 * echoed). The two formats the CDP SDK accepts (@coinbase/cdp-sdk 1.64.0, auth/utils/jwt.js): a base64 Ed25519 key of
 * 64 bytes (32-byte seed, then the 32-byte public key; Ed25519 is what the CDP portal recommends), or an EC P-256
 * private key in PEM.
 */
export function cdpApiKeyObject(v, errors = []) {
  const s = pemOf(v);
  try {
    if (/-----BEGIN/.test(s)) {
      const k = crypto.createPrivateKey({ key: s, format: 'pem' });
      if (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('not P-256');
      return { alg: 'ES256', key: k };
    }
    const raw = Buffer.from(s, 'base64');
    if (raw.length !== 64 || raw.toString('base64').replace(/=+$/, '') !== s.replace(/=+$/, '')) throw new Error('not 64 bytes of base64');
    const key = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: raw.subarray(0, 32).toString('base64url'), x: raw.subarray(32).toString('base64url') }, format: 'jwk' });
    // the second half must be the public key of the first: a mangled secret fails here, not at CDP
    if (crypto.createPublicKey(key).export({ format: 'jwk' }).x !== raw.subarray(32).toString('base64url')) throw new Error('public half does not match');
    return { alg: 'EdDSA', key };
  } catch { errors.push('LEEWAY_CDP_API_KEY_SECRET is not a CDP API key secret (expected the base64 Ed25519 key of 64 bytes, or an EC P-256 private key in PEM, as the CDP portal shows it)'); return null; }
}

/** The CDP wallet secret (base64 DER PKCS#8 EC P-256, as the CDP SDK reads it) -> KeyObject, or null with an error. */
export function cdpWalletKeyObject(v, errors = []) {
  try {
    const k = crypto.createPrivateKey({ key: Buffer.from(str(v), 'base64'), format: 'der', type: 'pkcs8' });
    if (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('not P-256');
    return k;
  } catch { errors.push('LEEWAY_CDP_WALLET_SECRET is not a CDP wallet secret (expected the base64 DER PKCS#8 P-256 key the CDP portal shows once)'); return null; }
}

function cdpConfig(env, errors) {
  const c = { apiKeyId: str(env.LEEWAY_CDP_API_KEY_ID), apiKeySecret: pemOf(env.LEEWAY_CDP_API_KEY_SECRET), walletSecret: str(env.LEEWAY_CDP_WALLET_SECRET), account: str(env.LEEWAY_CDP_ACCOUNT) };
  for (const [k, v] of [['LEEWAY_CDP_API_KEY_ID', c.apiKeyId], ['LEEWAY_CDP_API_KEY_SECRET', c.apiKeySecret], ['LEEWAY_CDP_WALLET_SECRET', c.walletSecret], ['LEEWAY_CDP_ACCOUNT', c.account]]) if (!v) errors.push(`${k} is required for the cdp signer`);
  // the key id is the JWT `kid` and `sub` (a UUID for current keys); printable, no spaces
  if (c.apiKeyId && !/^[A-Za-z0-9/_.:-]{8,200}$/.test(c.apiKeyId)) errors.push('LEEWAY_CDP_API_KEY_ID must be the CDP API key id, as the CDP portal shows it');
  if (c.apiKeySecret) cdpApiKeyObject(c.apiKeySecret, errors);
  if (c.walletSecret) cdpWalletKeyObject(c.walletSecret, errors);
  if (c.account && !ADDR.test(c.account) && !CDP_NAME.test(c.account)) errors.push('LEEWAY_CDP_ACCOUNT must be the 0x address of the CDP EVM account, or its account name (2 to 36 letters, digits or hyphens)');
  c.accountIsAddress = ADDR.test(c.account);
  c.apiUrl = serviceUrl(str(env.LEEWAY_CDP_API_URL) || CDP_API, 'LEEWAY_CDP_API_URL', errors);
  const b = str(env.LEEWAY_CDP_BROADCAST).toLowerCase() || 'leeway';
  if (!['leeway', 'cdp'].includes(b)) errors.push(`LEEWAY_CDP_BROADCAST="${env.LEEWAY_CDP_BROADCAST}" is invalid: expected leeway (CDP signs, Leeway checks the signed transaction and broadcasts it) or cdp (CDP signs and broadcasts)`);
  c.broadcast = b;
  return c;
}

// Circle developer-controlled wallets (signers/circle.js): API key "PREFIX:ID:SECRET" (developer-controlled-wallets.yaml,
// securitySchemes.BearerAuth), entity secret = 64 hex characters (entity-secret-management.md), wallet id = a UUID
// (components.schemas.Id)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function circleConfig(env, errors) {
  const c = { apiKey: str(env.LEEWAY_CIRCLE_API_KEY), entitySecret: str(env.LEEWAY_CIRCLE_ENTITY_SECRET).replace(/^0x/i, ''), walletId: str(env.LEEWAY_CIRCLE_WALLET_ID), walletAddress: str(env.LEEWAY_CIRCLE_WALLET_ADDRESS) || null, entityPublicKey: null };
  if (!circleOn(env)) errors.push('LEEWAY_SIGNER=circle is a preview: set LEEWAY_CIRCLE=preview in the MCP client config env to use it');
  for (const [k, v] of [['LEEWAY_CIRCLE_API_KEY', c.apiKey], ['LEEWAY_CIRCLE_ENTITY_SECRET', c.entitySecret], ['LEEWAY_CIRCLE_WALLET_ID', c.walletId]]) if (!v) errors.push(`${k} is required for the circle signer`);
  if (c.apiKey && !/^[A-Za-z0-9_]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(c.apiKey)) errors.push('LEEWAY_CIRCLE_API_KEY must be the Circle API key as the console shows it (PREFIX:ID:SECRET)');
  if (c.entitySecret && !/^[0-9a-fA-F]{64}$/.test(c.entitySecret)) errors.push('LEEWAY_CIRCLE_ENTITY_SECRET must be the entity secret (64 hex characters)');
  if (c.walletId && !UUID.test(c.walletId)) errors.push('LEEWAY_CIRCLE_WALLET_ID must be the Circle wallet id (a UUID)');
  if (c.walletAddress && !ADDR.test(c.walletAddress)) errors.push('LEEWAY_CIRCLE_WALLET_ADDRESS must be the 0x address of the wallet');
  const pk = str(env.LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY);
  if (pk) {
    try {
      const k = crypto.createPublicKey({ key: pk.replace(/\\n/g, '\n'), format: 'pem' });
      if (k.asymmetricKeyType !== 'rsa') throw new Error('not RSA');
      c.entityPublicKey = k.export({ type: 'spki', format: 'pem' });
    } catch { errors.push('LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY must be the entity RSA public key in PEM (GET /v1/w3s/config/entity/publicKey)'); }
  }
  c.apiUrl = serviceUrl(str(env.LEEWAY_CIRCLE_API_URL) || 'https://api.circle.com', 'LEEWAY_CIRCLE_API_URL', errors);
  return c;
}

/**
 * The signer configuration this environment selects. Pure: nothing is fetched, nothing secret is logged or returned
 * in `errors`. @returns {{name: string, errors: string[], privy?: object, turnkey?: object, safe?: object, key?: object}}
 */
export function signerConfig(env = process.env) {
  const errors = [];
  const raw = str(env.LEEWAY_SIGNER).toLowerCase();
  const acct = str(env.LEEWAY_ACCOUNT).toLowerCase();
  let name = raw || (acct === 'smart' ? 'smart' : 'local');
  if (raw && !SIGNERS.includes(raw)) { errors.push(`LEEWAY_SIGNER="${env.LEEWAY_SIGNER}" is invalid: expected ${SIGNERS.join(', ')}`); name = 'invalid'; }
  if (raw && raw !== 'smart' && acct === 'smart') errors.push(`LEEWAY_ACCOUNT=smart conflicts with LEEWAY_SIGNER=${raw}: unset LEEWAY_ACCOUNT, or use LEEWAY_SIGNER=smart`);
  const cfg = { name, errors };
  if (name === 'privy') cfg.privy = privyConfig(env, errors);
  if (name === 'turnkey') cfg.turnkey = turnkeyConfig(env, errors);
  if (name === 'cdp') cfg.cdp = cdpConfig(env, errors);
  if (name === 'circle') cfg.circle = circleConfig(env, errors);
  if (name === 'safe-allowance' || name === 'safe-propose' || name === 'safe-roles') {
    cfg.safe = safeConfig(env, name, errors);
    if (cfg.safe.keySigner === 'privy') cfg.privy = privyConfig(env, errors);
    if (cfg.safe.keySigner === 'turnkey') cfg.turnkey = turnkeyConfig(env, errors);
  }
  // 0.8 on-chain limits pull from the owner's wallet into the agent's own account in one batch: local or smart only
  const ol = str(env.LEEWAY_ONCHAIN_LIMITS).toLowerCase();
  if (ol && !['off', 'false', '0'].includes(ol) && !['local', 'smart'].includes(name)) errors.push(`LEEWAY_ONCHAIN_LIMITS works with LEEWAY_SIGNER=local or smart only (got ${name})`);
  return cfg;
}

/** True when this signer keeps a key on this machine (LEEWAY_AGENT_KEY or the key file). */
export const usesLocalKey = (cfg) => cfg.name === 'local' || cfg.name === 'smart' || (cfg.safe && cfg.safe.keySigner === 'local');
