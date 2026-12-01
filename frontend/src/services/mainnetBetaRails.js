/**
 * Boing mainnet beta (chain 6914) rails for the DEX UI — security review 2026-11, "Mainnet beta safety rails".
 *
 * Dormant on testnet. When the app is built for mainnet (`REACT_APP_BOING_CHAIN_ID=6914`):
 * - only pool **v12** (on-chain 100 bps fee cap, review M2) with a burned fee admin and a 30 bps fee
 *   may be quoted, swapped or seeded. Canonical pools come from the v2 pool factory, which pins
 *   exactly that, and the v2 pair directory only accepts that factory (review H4);
 * - every swap input and every pool reserve is capped per token (`REACT_APP_MAINNET_BETA_CAPS_JSON`);
 *   a token without a cap entry is refused (fail closed: only the canonical beta tokens trade);
 * - multihop / ledger routers are off (review M13).
 *
 * Mirrors `@boing-network/boing-sdk` `mainnetBeta.ts` (same constants) so this works before the SDK
 * release that ships it.
 */

export const BOING_MAINNET_CHAIN_ID = 6914;
export const MAINNET_BETA_POOL_V12_CODE_HASH =
  '0x6a4e84eb902d1be7766f2ee2c145a330140da9b02b2d6963cc862c1711e7ff84';
export const MAINNET_BETA_NO_FEE_ADMIN =
  '0x4e4f46454541444d494e00000000000000000000000000000000000000000001';
export const MAINNET_BETA_SWAP_FEE_BPS = 30n;
const FEE_BPS_KEY = `0x${'00'.repeat(31)}07`;
const FEE_ADMIN_KEY = `0x${'00'.repeat(31)}08`;
const RESERVE_A_KEY = `0x${'00'.repeat(31)}01`;
const RESERVE_B_KEY = `0x${'00'.repeat(31)}02`;
const TOKEN_A_KEY = `0x${'00'.repeat(31)}04`;
const TOKEN_B_KEY = `0x${'00'.repeat(31)}05`;

/** Label shown next to every mainnet DEX surface. */
export const MAINNET_BETA_LABEL = 'Mainnet beta: limits apply';

function viteEnv() {
  try {
    return import.meta.env || {};
  } catch {
    return {};
  }
}

/** @param {Record<string, string|undefined>} [env] */
export function isMainnetBetaApp(env = viteEnv()) {
  return String(env.REACT_APP_BOING_CHAIN_ID || '').trim() === String(BOING_MAINNET_CHAIN_ID);
}

/**
 * `{"<token 0x hex>": {"maxSwapIn": "<raw units>", "maxPoolReserve": "<raw units>"}}`
 * @param {string|undefined} json
 * @returns {Map<string, { maxSwapIn: bigint, maxPoolReserve: bigint }>}
 */
export function parseMainnetBetaCaps(json) {
  const out = new Map();
  if (!json || !String(json).trim()) return out;
  const raw = JSON.parse(json);
  for (const [token, v] of Object.entries(raw)) {
    const id = token.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(id)) throw new Error(`mainnet beta caps: bad token id ${token}`);
    const maxSwapIn = BigInt(v.maxSwapIn);
    const maxPoolReserve = BigInt(v.maxPoolReserve);
    if (maxSwapIn <= 0n || maxPoolReserve <= 0n) throw new Error(`mainnet beta caps: ${token} caps must be > 0`);
    out.set(id, { maxSwapIn, maxPoolReserve });
  }
  return out;
}

export class MainnetBetaRailError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MainnetBetaRailError';
    this.code = code;
  }
}

const lc = (h) => String(h || '').trim().toLowerCase();

/** Pure pool check over fetched values. Returns a rejection code or null. */
export function checkBetaPool({ codeHash, feeAdminWord, feeBpsWord }) {
  if (!codeHash) return 'no_code';
  if (lc(codeHash) !== MAINNET_BETA_POOL_V12_CODE_HASH) return 'not_pool_v12';
  if (lc(feeAdminWord) !== MAINNET_BETA_NO_FEE_ADMIN) return 'fee_admin_not_burned';
  const fee = BigInt(lc(feeBpsWord) || '0x0');
  if (fee !== 0n && fee !== MAINNET_BETA_SWAP_FEE_BPS) return 'fee_not_30_bps';
  return null;
}

/** Cap check for one swap. */
export function checkBetaSwapCap(caps, tokenInHex, amountIn) {
  const c = caps.get(lc(tokenInHex));
  if (!c) return { code: 'token_not_in_beta', limit: null };
  if (amountIn > c.maxSwapIn) return { code: 'swap_over_cap', limit: c.maxSwapIn };
  return null;
}

/** Cap check for reserves after adding liquidity. */
export function checkBetaReserveCap(caps, tokenHex, reserveAfter) {
  const c = caps.get(lc(tokenHex));
  if (!c) return { code: 'token_not_in_beta', limit: null };
  if (reserveAfter > c.maxPoolReserve) return { code: 'pool_over_cap', limit: c.maxPoolReserve };
  return null;
}

async function readWord(client, poolHex, key) {
  const w = await client.getContractStorage(poolHex, key);
  return lc(w?.value);
}

async function assertPool(client, poolHex) {
  const [code, feeAdminWord, feeBpsWord] = await Promise.all([
    client.getContractCode(poolHex),
    readWord(client, poolHex, FEE_ADMIN_KEY),
    readWord(client, poolHex, FEE_BPS_KEY),
  ]);
  const why = checkBetaPool({ codeHash: code?.code_hash, feeAdminWord, feeBpsWord });
  if (why) {
    throw new MainnetBetaRailError(
      why,
      `This pool is not allowed during the Boing mainnet beta (${why}). Only canonical v12 pools with a fixed 30 bps fee can be used.`,
    );
  }
}

function capsFrom(env) {
  return parseMainnetBetaCaps(env.REACT_APP_MAINNET_BETA_CAPS_JSON);
}

function capError({ code, limit }, what) {
  return new MainnetBetaRailError(
    code,
    code === 'token_not_in_beta'
      ? `${what}: this token is not enabled for the mainnet beta.`
      : `${what}: over the mainnet beta limit of ${limit} (raw units). Limits are published on the beta page.`,
  );
}

/** Throw unless a single-pool swap is allowed. No-op off mainnet. */
export async function assertBetaSwapAllowed(client, { poolHex, tokenInHex, amountIn }, env = viteEnv()) {
  if (!isMainnetBetaApp(env)) return;
  const bad = checkBetaSwapCap(capsFrom(env), tokenInHex, amountIn);
  if (bad) throw capError(bad, 'Swap');
  await assertPool(client, poolHex);
}

/** Throw unless adding liquidity keeps both reserves under their caps. No-op off mainnet. */
export async function assertBetaAddLiquidityAllowed(client, { poolHex, amountA, amountB }, env = viteEnv()) {
  if (!isMainnetBetaApp(env)) return;
  await assertPool(client, poolHex);
  const [ra, rb, ta, tb] = await Promise.all([
    readWord(client, poolHex, RESERVE_A_KEY),
    readWord(client, poolHex, RESERVE_B_KEY),
    readWord(client, poolHex, TOKEN_A_KEY),
    readWord(client, poolHex, TOKEN_B_KEY),
  ]);
  const caps = capsFrom(env);
  for (const [token, reserve, add] of [
    [ta, ra, amountA],
    [tb, rb, amountB],
  ]) {
    const bad = checkBetaReserveCap(caps, token, BigInt(reserve || '0x0') + add);
    if (bad) throw capError(bad, 'Add liquidity');
  }
}

/**
 * Throw unless a new pool's first deposit stays under both tokens' reserve caps. The v2 pool factory
 * only creates canonical v12 pools, so no pool check is needed. No-op off mainnet.
 */
export function assertBetaCreatePoolAllowed({ tokenAHex, tokenBHex, amountA, amountB }, env = viteEnv()) {
  if (!isMainnetBetaApp(env)) return;
  const caps = capsFrom(env);
  for (const [token, amount] of [
    [tokenAHex, amountA],
    [tokenBHex, amountB],
  ]) {
    const bad = checkBetaReserveCap(caps, token, amount);
    if (bad) throw capError(bad, 'Create pool');
  }
}

/** Multihop and ledger routers are off during the beta (review M13). No-op off mainnet. */
export function assertBetaMultihopAllowed(env = viteEnv()) {
  if (!isMainnetBetaApp(env)) return;
  throw new MainnetBetaRailError('multihop_off', 'Multihop routes are off during the Boing mainnet beta. Swap through one canonical pool.');
}
