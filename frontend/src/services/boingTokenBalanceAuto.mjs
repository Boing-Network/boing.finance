/**
 * Token balance reads that follow the token's storage layout.
 *
 * Older reference tokens (fungible v1/v2/v4, wBOING v1, secured v1/v2) keep balances at `holder ^ mask`.
 * The hashed-key replacements (fungible v5, wBOING v2, secured v3) use `BLAKE3(pad32(tag) || holder)`
 * (boing.network security fixes, GHSA-rc7f-6m44-f4j9). The layout is decided by the token's installed
 * code, matched exactly against the SDK templates, the same rule the node's token discovery uses.
 */
import {
  boingTokenBytecodeHex,
  decodeBoingTokenBalanceWord,
  DEFAULT_REFERENCE_FUNGIBLE_SECURED_V3_RUNTIME_BYTECODE_HEX,
  getBoingTokenAllowance,
  getBoingTokenBalance,
  securedV3BalanceStorageKeyHex,
  validateHex32,
  WRAPPED_BOING_V2_BYTECODE_HEX,
} from '@boing-network/boing-sdk';

const bare = (h) => String(h || '').trim().replace(/^0x/i, '').toLowerCase();

/** @returns {'fungible-v5' | 'secured-v3' | 'xor'} */
export function boingTokenBalanceLayoutOfCode(codeHex) {
  const c = bare(codeHex);
  if (!c) return 'xor';
  if (c === bare(boingTokenBytecodeHex(5)) || c === bare(WRAPPED_BOING_V2_BYTECODE_HEX)) return 'fungible-v5';
  if (c === bare(DEFAULT_REFERENCE_FUNGIBLE_SECURED_V3_RUNTIME_BYTECODE_HEX)) return 'secured-v3';
  return 'xor';
}

const layoutCache = new Map();

/** Layout of the token at `tokenHex` (cached: installed code never changes). A failed read or an address without code is not cached. */
export async function boingTokenBalanceLayout(client, tokenHex) {
  const id = validateHex32(tokenHex).toLowerCase();
  if (layoutCache.has(id)) return layoutCache.get(id);
  const code = await client.getContractCode(id);
  const layout = boingTokenBalanceLayoutOfCode(code?.bytecode);
  // No code yet (deploy not included, or a lagging RPC node): don't pin the XOR layout. A cached
  // 'xor' for a v5 token reads allowances at the wrong slot, so the custody swap stays stuck on
  // "Approval not visible yet" until reload.
  if (bare(code?.bytecode)) layoutCache.set(id, layout);
  return layout;
}

/** Test hook. */
export function clearBoingTokenBalanceLayoutCache() {
  layoutCache.clear();
}

/**
 * `getBoingTokenBalance` for any reference token version.
 * @returns {Promise<bigint>}
 */
export async function getBoingTokenBalanceAuto(client, tokenHex, holderHex) {
  const layout = await boingTokenBalanceLayout(client, tokenHex);
  if (layout === 'fungible-v5') return getBoingTokenBalance(client, tokenHex, holderHex, 5);
  if (layout === 'secured-v3') {
    const word = await client.getContractStorage(validateHex32(tokenHex), securedV3BalanceStorageKeyHex(holderHex));
    if (typeof word?.value !== 'string') throw new Error('unexpected boing_getContractStorage result');
    return decodeBoingTokenBalanceWord(word.value);
  }
  return getBoingTokenBalance(client, tokenHex, holderHex);
}

/**
 * `getBoingTokenAllowance` for any reference token version (v5 / wBOING v2 use hashed allowance keys).
 * @returns {Promise<bigint>}
 */
export async function getBoingTokenAllowanceAuto(client, tokenHex, ownerHex, spenderHex) {
  const layout = await boingTokenBalanceLayout(client, tokenHex);
  return getBoingTokenAllowance(client, tokenHex, ownerHex, spenderHex, layout === 'fungible-v5' ? 5 : undefined);
}
