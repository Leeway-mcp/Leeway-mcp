// The signer settings (names only), in a module that imports nothing: configfile.js reads this list while load-config.js
// applies the config file, before any module that builds the chain tables at import (data.js: CHAINS, X402_USDC, with the
// Arc chains only under LEEWAY_CIRCLE=preview) is loaded. Importing signers/config.js there loaded data.js first, so a
// config file's LEEWAY_CIRCLE=off came too late for those tables. signers/config.js re-exports it.

/** Every signer setting: environment only (configfile.js ENV_ONLY), credentials and identifiers alike. */
export const SIGNER_ENV_KEYS = [
  'LEEWAY_SIGNER',
  'LEEWAY_PRIVY_APP_ID', 'LEEWAY_PRIVY_APP_SECRET', 'LEEWAY_PRIVY_WALLET_ID', 'LEEWAY_PRIVY_AUTHORIZATION_KEY', 'LEEWAY_PRIVY_API_URL', 'LEEWAY_PRIVY_BROADCAST',
  'LEEWAY_TURNKEY_ORGANIZATION_ID', 'LEEWAY_TURNKEY_API_PUBLIC_KEY', 'LEEWAY_TURNKEY_API_PRIVATE_KEY', 'LEEWAY_TURNKEY_SIGN_WITH', 'LEEWAY_TURNKEY_API_URL',
  'LEEWAY_SAFE_ADDRESS', 'LEEWAY_SAFE_CHAIN', 'LEEWAY_SAFE_ALLOWANCE_MODULE', 'LEEWAY_SAFE_TX_SERVICE_URL', 'LEEWAY_SAFE_API_KEY', 'LEEWAY_SAFE_KEY_SIGNER',
  'LEEWAY_SAFE_ROLES_MODIFIER', 'LEEWAY_SAFE_ROLE_KEY',
  'LEEWAY_CDP_API_KEY_ID', 'LEEWAY_CDP_API_KEY_SECRET', 'LEEWAY_CDP_WALLET_SECRET', 'LEEWAY_CDP_ACCOUNT', 'LEEWAY_CDP_API_URL', 'LEEWAY_CDP_BROADCAST',
  'LEEWAY_CIRCLE_API_KEY', 'LEEWAY_CIRCLE_ENTITY_SECRET', 'LEEWAY_CIRCLE_WALLET_ID', 'LEEWAY_CIRCLE_WALLET_ADDRESS', 'LEEWAY_CIRCLE_API_URL', 'LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY',
];
