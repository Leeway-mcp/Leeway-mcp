// Leeway Crew Pass: configuration, chains, exclusions and small shared helpers.
// The owner sets the threshold, window, grace period, tiers and the bot username in community/crew/config.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { validateExcluded } from '../../supply/snapshot.mjs';

export const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CONFIG = path.join(HERE, 'config.json');
export const DEFAULT_DATA_DIR = path.join(HERE, 'data');
export const EXPECTED = Object.freeze({ token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, decimals: 18 });
export const ZERO = '0x0000000000000000000000000000000000000000';
export const DEAD = '0x000000000000000000000000000000000000dead';
export const HOUR = 3600_000;

/** Chains Wallet Watch knows. launchChains in config.json picks from these. */
export const CHAINS = Object.freeze({
  base: { key: 'base', name: 'Base', chainId: 8453 },
  robinhood: { key: 'robinhood', name: 'Robinhood Chain', chainId: 4663 },
  ethereum: { key: 'ethereum', name: 'Ethereum', chainId: 1 },
  arbitrum: { key: 'arbitrum', name: 'Arbitrum', chainId: 42161 },
  optimism: { key: 'optimism', name: 'Optimism', chainId: 10 },
  polygon: { key: 'polygon', name: 'Polygon', chainId: 137 },
});
const CHAIN_ALIASES = { rh: 'robinhood', 'robinhood-chain': 'robinhood', robinhoodchain: 'robinhood', eth: 'ethereum', mainnet: 'ethereum', arb: 'arbitrum', op: 'optimism', matic: 'polygon' };
/** 'Base' | 'rh' | 'robinhood' -> chain key, or null. */
export const chainKeyOf = (s) => { const k = String(s ?? '').trim().toLowerCase(); const key = CHAIN_ALIASES[k] || k; return CHAINS[key] ? key : null; };

export class CrewError extends Error {
  /** code: ADDRESS | CHAIN | DUPLICATE | LIMIT | NOT_FOUND | RULES | INPUT */
  constructor(code, message, i18n = null) { super(message); this.code = code; if (i18n) this.i18n = i18n; } // i18n: probot/i18n.mjs errText
}

export const lc = (a) => String(a).toLowerCase();
export const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a));
export const checksum = (a) => getAddress(lc(a));
/** 0x1234…abcd: what the bot and the API show for a wallet. */
export const maskAddr = (a) => { const s = checksum(a); return `${s.slice(0, 6)}…${s.slice(-4)}`; };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Whole tokens with thousands separators: 500000000000000000000000n -> "500,000" (fractions are cut, never rounded up). */
export const fmtTokens = (wei, decimals = 18) => (BigInt(wei) / 10n ** BigInt(decimals)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const stripMeta = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));
const posInt = (v, name, { min = 1, max = Infinity } = {}) => {
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`crew config: ${name} must be an integer in ${min}..${max === Infinity ? '∞' : max}`);
  return v;
};

export function loadCrewConfig(file = DEFAULT_CONFIG, env = process.env) {
  return normalizeCrewConfig(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(path.resolve(file)), env);
}

/**
 * Validates config.json. Throws with a clear message on anything unsafe or ambiguous.
 * thresholdTokens: null (Crew Pass not open yet) or a whole number of tokens.
 * graceHours must be shorter than windowHours: a bag moved to another member's wallet needs the full window there,
 * while the member it left stays in grace for less than that, so the two passes can never overlap.
 */
export function normalizeCrewConfig(raw, baseDir = HERE, env = {}) {
  const c = stripMeta(raw || {});
  if (lc(c.token) !== EXPECTED.token || c.chainId !== EXPECTED.chainId || c.decimals !== EXPECTED.decimals) throw new Error('crew config: token/chainId/decimals must be $LEEWAY on Robinhood Chain');
  let thresholdWei = null;
  if (c.thresholdTokens !== null && c.thresholdTokens !== undefined) {
    const s = String(c.thresholdTokens).trim();
    if (!/^[1-9]\d{0,15}$/.test(s)) throw new Error('crew config: thresholdTokens must be null (not open yet) or a whole number of $LEEWAY above 0');
    thresholdWei = BigInt(s) * 10n ** 18n;
  }
  const windowHours = c.windowHours ?? 72;
  const graceHours = c.graceHours ?? 48;
  if (!(typeof windowHours === 'number' && windowHours >= 1 && windowHours <= 24 * 30)) throw new Error('crew config: windowHours must be between 1 and 720');
  if (!(typeof graceHours === 'number' && graceHours >= 0 && graceHours < windowHours)) throw new Error('crew config: graceHours must be at least 0 and shorter than windowHours (otherwise one bag could keep two passes on)');
  const freeTier = { wallets: posInt(c.freeTier?.wallets ?? 1, 'freeTier.wallets', { min: 0, max: 100 }), chains: posInt(c.freeTier?.chains ?? 1, 'freeTier.chains', { min: 0, max: 100 }) };
  const crewTier = { wallets: posInt(c.crewTier?.wallets ?? 10, 'crewTier.wallets', { max: 1000 }) };
  if (crewTier.wallets < freeTier.wallets) throw new Error('crew config: crewTier.wallets must be at least freeTier.wallets');
  const launchChains = Array.isArray(c.launchChains) ? c.launchChains.map((k) => String(k)) : [];
  if (!launchChains.length || launchChains.some((k) => !CHAINS[k]) || new Set(launchChains).size !== launchChains.length) throw new Error(`crew config: launchChains must be a non-empty list of ${Object.keys(CHAINS).join(', ')}`);
  if (c.launched !== undefined && typeof c.launched !== 'boolean') throw new Error('crew config: launched must be true or false');
  const botUsername = env.CREW_BOT_USERNAME || c.botUsername || null;
  if (botUsername !== null && !/^[A-Za-z][A-Za-z0-9_]{3,30}[Bb][Oo][Tt]$/.test(String(botUsername).replace(/^@/, ''))) throw new Error('crew config: botUsername (CREW_BOT_USERNAME) must be a Telegram bot username (ends in "bot"), without the @');
  const out = {
    token: lc(c.token), chainId: c.chainId, decimals: c.decimals,
    deployBlock: posInt(c.deployBlock ?? 129188988, 'deployBlock', { min: 0 }),
    rpc: c.rpc || 'https://rpc.mainnet.chain.robinhood.com',
    thresholdTokens: thresholdWei === null ? null : String(c.thresholdTokens).trim(), thresholdWei,
    windowHours, graceHours, windowMs: windowHours * HOUR, graceMs: graceHours * HOUR,
    freeTier, crewTier, launchChains,
    botUsername: botUsername ? String(botUsername).replace(/^@/, '') : null,
    launched: c.launched === true, // the one launch switch: false = Crew Pass "coming soon" on the site and in the bot
    linkedWalletsMax: posInt(c.linkedWalletsMax ?? 10, 'linkedWalletsMax', { max: 50 }),
    codeTtlMs: posInt(c.codeTtlMinutes ?? 10, 'codeTtlMinutes', { max: 60 }) * 60_000,
    nonceTtlMs: posInt(c.nonceTtlMinutes ?? 10, 'nonceTtlMinutes', { max: 60 }) * 60_000,
    maxCodesPerHour: posInt(c.maxCodesPerHour ?? 5, 'maxCodesPerHour', { max: 100 }),
    maxNoncesPerCode: posInt(c.maxNoncesPerCode ?? 5, 'maxNoncesPerCode', { max: 100 }),
    confirmations: posInt(c.confirmations ?? 20, 'confirmations', { min: 0, max: 100_000 }),
    maxHeadLagSeconds: posInt(c.maxHeadLagSeconds ?? 600, 'maxHeadLagSeconds', { min: 10, max: 86_400 }),
    // a pass turns active only after two consistent eligible reads at least this far apart (red team AO P2-2)
    activationConfirmMs: posInt(c.activationConfirmMinutes ?? 15, 'activationConfirmMinutes', { min: 15, max: 360 }) * 60_000,
    watchDefaults: { largeOutflowUsd: validUsd(c.watchDefaults?.largeOutflowUsd ?? 1000, 'watchDefaults.largeOutflowUsd') },
    exclusionsFile: c.exclusionsFile ? path.resolve(baseDir, c.exclusionsFile) : null,
    excludedAddresses: (c.excludedAddresses || []).map((a) => { if (!isAddr(a)) throw new Error(`crew config: bad excluded address ${a}`); return lc(a); }),
  };
  return out;
}
function validUsd(v, name) {
  if (!(typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1e12)) throw new Error(`crew config: ${name} must be a positive number of USD`);
  return v;
}
export const isOpen = (cfg) => cfg.thresholdWei !== null;

/**
 * Exclusions: zero, dEaD, the token, config.excludedAddresses and community/supply/excluded.json if the file exists.
 * Fail closed: a file that exists but does not parse or validate throws, and callers then refuse to link or re-check.
 * The file is re-read when its modification time changes, so the owner can fix it without a restart.
 */
export function makeExclusions(cfg) {
  let cache = null;
  return function exclusions() {
    const base = [ZERO, DEAD, cfg.token, ...cfg.excludedAddresses];
    if (!cfg.exclusionsFile || !fs.existsSync(cfg.exclusionsFile)) return new Set(base);
    const st = fs.statSync(cfg.exclusionsFile);
    const key = `${st.mtimeMs}:${st.size}`;
    if (cache?.key === key) { if (cache.error) throw cache.error; return cache.set; }
    try {
      const list = validateExcluded(JSON.parse(fs.readFileSync(cfg.exclusionsFile, 'utf8')));
      cache = { key, set: new Set([...base, ...list.map((e) => e.address)]) };
      return cache.set;
    } catch (e) {
      cache = { key, error: new Error(`exclusions file is invalid (${String(e.message).slice(0, 160)}): linking and re-checks are stopped until it is fixed`) };
      throw cache.error;
    }
  };
}
