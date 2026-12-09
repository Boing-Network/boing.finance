/**
 * Create-and-seed factory AccountId (CREATE2 pool + bind + optional register in one call).
 * When set, Create Pool uses a single Express Batch instead of deploy + seed.
 * Deploy the factory from boing.network (`native_dex_create_and_seed_bytecode`) and publish here.
 */

function readEnv(name) {
  try {
    if (typeof process !== 'undefined' && process.env && typeof process.env[name] === 'string') {
      return process.env[name].trim();
    }
  } catch {
    /* ignore */
  }
  return '';
}

/** Normalize 32-byte AccountId hex (optional 0x) → lowercase `0x`+64 or ''. */
export function normalizeCreateAndSeedFactoryHex(raw) {
  const t = String(raw ?? '').trim();
  if (!t) return '';
  const hex = t.startsWith('0x') || t.startsWith('0X') ? t.slice(2) : t;
  if (!/^[0-9a-fA-F]{64}$/.test(hex) || /^0+$/.test(hex)) return '';
  return `0x${hex.toLowerCase()}`;
}

/** @returns {string} factory AccountId or '' when unset / invalid */
export function getCreateAndSeedFactoryHex() {
  return normalizeCreateAndSeedFactoryHex(readEnv('REACT_APP_BOING_NATIVE_CREATE_AND_SEED_FACTORY'));
}

/** True when Finance can offer one-approval create-and-seed. */
export function isCreateAndSeedFactoryConfigured() {
  return Boolean(getCreateAndSeedFactoryHex());
}

/**
 * Canonical native DEX v2 (security review 2026-11, H4): pool factory that only deploys pool v12 with a
 * fixed 30 bps fee and a burned fee admin, plus the pair directory only that factory can write.
 * Deploy from boing.network (`cargo run -p boing-execution --example native_dex_v2_deploy`) and publish both.
 */
export function getPoolFactoryV2Hex() {
  return normalizeCreateAndSeedFactoryHex(readEnv('REACT_APP_BOING_NATIVE_POOL_FACTORY_V2'));
}

/** Directory v2 AccountId (written only by the v2 pool factory). */
export function getNativeDexDirectoryV2Hex() {
  return normalizeCreateAndSeedFactoryHex(readEnv('REACT_APP_BOING_NATIVE_DEX_DIRECTORY_V2'));
}

/**
 * The one account the v2 factory accepts `create_pool` from (baked into its code; on mainnet beta the
 * genesis treasury key). Optional: when set, Finance tells every other account that pools are created by
 * the team instead of letting them sign a batch that can only fail.
 */
export function getPoolFactoryV2CreatorHex() {
  return normalizeCreateAndSeedFactoryHex(readEnv('REACT_APP_BOING_NATIVE_POOL_FACTORY_V2_CREATOR'));
}

/**
 * False only when the v2 factory and its creator are both configured and `account` is not the creator.
 * Unset creator means unknown: let the chain decide.
 */
export function canAccountCreateV2Pool(account) {
  if (!isPoolFactoryV2Configured()) return true;
  const creator = getPoolFactoryV2CreatorHex();
  if (!creator) return true;
  return normalizeCreateAndSeedFactoryHex(account) === creator;
}

/** Shown to accounts that cannot create v2 pools. */
export const POOL_CREATION_RESTRICTED_MESSAGE =
  'New pools are created by the Boing team for now. You can add liquidity to any listed pool from the Pools page.';

/** True when Create Pool can use the v2 factory (both ids published). */
export function isPoolFactoryV2Configured() {
  return Boolean(getPoolFactoryV2Hex() && getNativeDexDirectoryV2Hex());
}

/** True when Create Pool is a single Express batch (v2 factory, or the v1 create-and-seed factory). */
export function isOneShotCreatePoolConfigured() {
  return isPoolFactoryV2Configured() || isCreateAndSeedFactoryConfigured();
}
