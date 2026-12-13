/**
 * Boing token v2 launch: pure builders (no React, no RPC; Node-testable with
 * `node --test scripts/boing-token-v2-launch.test.mjs`).
 *
 * boing.finance deploys the **reference fungible template v4** (`boingTokenBytecodeHex(4)` in boing-sdk, the
 * same template as `boing token deploy` and the SDK default): the v2 layout and selectors (`transfer`, one-time
 * `mint_first`, `approve`, `transfer_from`, `allowance`), but every rejected call fails the transaction instead
 * of reporting success with nothing moved (security review M3). v8+ pools hold v2 and v4 tokens alike. Amounts are whole units
 * (no decimals). Name and symbol go in the deploy transaction's asset metadata, which is what the
 * node's token discovery (`boing_listDexTokens` / `boing_getDexToken`), boing.observer and Boing Express read.
 *
 * The whole supply is minted to the deployer **inside the deploy transaction**: the v4 runtime is wrapped in
 * `0xFD` init code (see {@link buildBoingTokenV2MintAtDeployBytecodeHex}) that sets admin = deployer,
 * credits the supply and marks `mint_first` as used, then claims the token for the deployer in the linked
 * NFT↔token registry v2. One transaction and one signature (Deploy token and the project pack alike), so
 * there is no window between deploy and mint in which another account could call the token first.
 */
import {
  appendRegistryClaim,
  BOING_DEPLOY_INIT_MARKER,
  finishInitDeploy,
  hexToU8,
  initWriter,
  OP,
  runtimeBytesForInit,
  word,
} from './boingDeployInit.js';
import {
  assertBoingTokenDeployable,
  boingTokenBytecodeHex,
  boingTokenDeployBytecodeHex,
  buildContractDeployMetaTx,
  bytesToHex,
  encodeReferenceMintFirstCalldata,
  predictNonceDerivedContractAddress,
  recommendedBoingTokenVersion,
  REF_FUNGIBLE_V5_BALANCE_TAG,
  REFERENCE_FUNGIBLE_BALANCE_XOR,
  validateBoingTokenMetadata,
  validateHex32,
} from '@boing-network/boing-sdk';

/**
 * Template version deployed for new tokens before the Blake3 opcode is live: v4 (v2 storage layout and
 * selectors, strict failures). v4 keys balances as `holder ^ mask`, which lets a crafted transfer forge an
 * allowance (GHSA-rc7f-6m44-f4j9), so once Blake3 is active the launch deploys v5 instead
 * ({@link boingTokenLaunchVersion}). v5 has the same selectors, admin and mint-once slots, with hashed
 * balance and allowance keys.
 */
export const BOING_TOKEN_V2_VERSION = 4;
/** Hashed-key template deployed once the Blake3 opcode is active. */
export const BOING_TOKEN_V5_VERSION = 5;

/**
 * Version to launch: 5 when `boing_getNetworkInfo` says the Blake3 opcode is active at the head, else 4.
 * @param {{ blake3_opcode_activation_height?: number | string | null, head_height?: number | string | null } | null | undefined} networkInfo
 * @returns {4 | 5}
 */
export function boingTokenLaunchVersion(networkInfo) {
  const act = networkInfo?.blake3_opcode_activation_height;
  const head = networkInfo?.head_height;
  if (act == null || head == null) return BOING_TOKEN_V2_VERSION;
  try {
    return recommendedBoingTokenVersion(BigInt(act), BigInt(head)) === 5 ? BOING_TOKEN_V5_VERSION : BOING_TOKEN_V2_VERSION;
  } catch {
    return BOING_TOKEN_V2_VERSION;
  }
}

function launchVersion(v) {
  const version = v == null ? BOING_TOKEN_V2_VERSION : Number(v);
  if (version !== 4 && version !== 5) throw new Error('token launch version must be 4 or 5');
  assertBoingTokenDeployable(version);
  return version;
}
/** v2 balances are whole units. */
export const BOING_TOKEN_V2_DECIMALS = 0;
export const BOING_TOKEN_V2_PURPOSE = 'token';
const U128_MAX = (1n << 128n) - 1n;

/**
 * Deploy-form security options the v2 template has no code for. They stay available on EVM and Solana;
 * on Boing they are hidden (a restricted transfer path would also break custody-pool `transfer_from`).
 */
export const BOING_TOKEN_V2_UNSUPPORTED_SECURITY = Object.freeze([
  'enableFreezing',
  'enableBlacklist',
  'maxTxAmount',
  'antiBot',
  'cooldown',
  'antiWhale',
  'pauseFunction',
  'timelock',
  'maxWallet',
]);

/** What a v2 token guarantees by construction (recorded in the launch metadata document). */
export const BOING_TOKEN_V2_SECURITY = Object.freeze({
  // One `mint_first`, ever: no one can mint after the initial supply.
  renounceMint: true,
  // The admin's only power is that one mint, so nothing is left to renounce after it.
  renounceOwnership: true,
});

/** Template bytecode from boing-sdk: v4 by default, or v5 (ignores any env override). */
export function boingTokenV2BytecodeHex(version = BOING_TOKEN_V2_VERSION) {
  return boingTokenBytecodeHex(launchVersion(version));
}

/**
 * Parse the initial supply (whole tokens, digits only, 1 .. 2^128-1).
 * @param {unknown} raw
 * @returns {bigint}
 */
export function parseBoingTokenV2Supply(raw) {
  const s = String(raw ?? '').trim().replace(/[_,\s]/g, '');
  if (!s) throw new Error('Enter an initial supply.');
  if (!/^\d+$/.test(s)) throw new Error('Initial supply must be a whole number (Boing tokens have no decimals).');
  const v = BigInt(s);
  if (v <= 0n) throw new Error('Initial supply must be greater than 0.');
  if (v > U128_MAX) throw new Error('Initial supply is too large (max 2^128 - 1).');
  return v;
}

/**
 * Express `contract_deploy_meta` for the v4 / v5 template (no nonce). Without `bytecodeHexOverride` the
 * runtime is wrapped in the SDK's admin-at-deploy init (`boingTokenDeployBytecodeHex`, no supply): the
 * deployer is admin from the deploy on, so nobody can call the new token first and take `mint_first`
 * (audit 2026-12-13, M1). A bare v4 runtime would make the first caller admin, and a bare v5 runtime has
 * no admin at all. The launch itself passes the mint-at-deploy payload from {@link buildBoingTokenV2LaunchTx}.
 * @param {{ name: string, symbol: string, purpose?: string, descriptionHashHex?: string, bytecodeHexOverride?: string }} input
 */
export function buildBoingTokenV2DeployMetaTx({ name, symbol, purpose, descriptionHashHex, bytecodeHexOverride, version }) {
  const n = String(name ?? '').trim();
  const sym = String(symbol ?? '').trim().toUpperCase();
  if (!n || !sym) throw new Error('Token name and symbol are required.');
  validateBoingTokenMetadata(n, sym);
  const override = String(bytecodeHexOverride ?? '').trim();
  return buildContractDeployMetaTx({
    bytecodeHex: override || boingTokenDeployBytecodeHex({ version: launchVersion(version) }),
    assetName: n,
    assetSymbol: sym,
    purposeCategory: purpose || BOING_TOKEN_V2_PURPOSE,
    descriptionHashHex: String(descriptionHashHex ?? '').trim() || undefined,
  });
}

/**
 * Express `contract_call` for the one-time `mint_first(to, amount)`. Only the token's admin (its deployer,
 * for tokens deployed with {@link buildBoingTokenV2DeployMetaTx}) can call it; the launch mints at deploy instead.
 * Access list = SDK `buildBoingTokenMintTransaction` ([sender, token] read and write).
 * @param {{ senderHex: string, tokenHex: string, amount: bigint, toHex?: string }} input
 */
export function buildBoingTokenV2MintTx({ senderHex, tokenHex, amount, toHex }) {
  const sender = validateHex32(senderHex).toLowerCase();
  const token = validateHex32(tokenHex).toLowerCase();
  const to = validateHex32(toHex || sender).toLowerCase();
  if (typeof amount !== 'bigint' || amount <= 0n || amount > U128_MAX) throw new Error('mint amount must be 1 .. 2^128-1');
  return {
    type: 'contract_call',
    contract: token,
    calldata: bytesToHex(encodeReferenceMintFirstCalldata(to, amount)),
    access_list: { read: [sender, token], write: [sender, token] },
  };
}

/**
 * The single launch transaction (Deploy token page): v4 runtime + mint-at-deploy init at `nonce`, with the
 * nonce-derived token address. `runtimeHexOverride` (Advanced) replaces the v4 runtime; it must use the
 * v1/v2 reference fungible storage layout, since the init writes admin / balance / mint-once slots.
 * @param {{ senderHex: string, nonce: bigint | number | string, name: string, symbol: string, supply: unknown,
 *   purpose?: string, descriptionHashHex?: string, runtimeHexOverride?: string, claimRegistryHex?: string | null }} input
 * @returns {{ tokenHex: string, supply: bigint, deployTx: Record<string, unknown> }}
 */
export function buildBoingTokenV2LaunchTx(input) {
  const senderHex = validateHex32(input.senderHex).toLowerCase();
  const nonce = BigInt(input.nonce);
  if (nonce < 0n) throw new Error('nonce must be >= 0');
  const supply = parseBoingTokenV2Supply(input.supply);
  const tokenHex = predictNonceDerivedContractAddress(senderHex, nonce).toLowerCase();
  const feeRecipientHex = String(input.feeRecipientHex ?? '').trim() || null;
  const feeAmount =
    typeof input.feeAmount === 'bigint'
      ? input.feeAmount
      : input.feeAmount != null
        ? BigInt(input.feeAmount)
        : 0n;
  const runtimeHexOverride = String(input.runtimeHexOverride ?? '').trim() || undefined;
  // A custom runtime keeps the v1/v2 storage layout the XOR init writes.
  const version = runtimeHexOverride ? BOING_TOKEN_V2_VERSION : launchVersion(input.version);
  const bytecode = buildBoingTokenV2MintAtDeployBytecodeHex({
    supply,
    version,
    runtimeHex: runtimeHexOverride,
    claimRegistryHex: input.claimRegistryHex || null,
    feeRecipientHex,
    feeAmount,
  });
  const deployTx = {
    ...buildBoingTokenV2DeployMetaTx({ ...input, bytecodeHexOverride: bytecode }),
    nonce: nonce.toString(),
  };
  return {
    tokenHex,
    supply,
    version,
    deployTx,
    feeMintedAtDeploy: Boolean(feeRecipientHex && feeAmount > 0n),
    feeAmount,
    feeRecipientHex: feeRecipientHex ? validateHex32(feeRecipientHex).toLowerCase() : null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Mint-at-deploy (Deploy token + project pack): the v4 runtime (v2 storage layout) wrapped in a `0xFD` init that runs inside the deploy
 * transaction itself. The init (CALLER = the deployer) stores, in the new token's storage:
 *   admin slot      = deployer          (same slot the v2 lazy-admin prologue checks)
 *   balance[deployer] = supply          (v1/v2 balance slot: holder ^ REF_FUNGIBLE_BALANCE_XOR)
 *   mint-once flag  = 1                 (so `mint_first` is already spent)
 * then RETURNs the unchanged v4 runtime, which becomes the contract code. For v5 the balance slot is
 * `BLAKE3(pad32("BOING_REF_FUNGIBLE_BAL_V5") || holder)`, computed in the init with the Blake3 opcode
 * (same sequence as boing-execution `emit_hashed_account_key_raw`); admin and mint-once slots are the same. One transaction, so there
 * is no moment where the token exists without an admin and anyone else could call it first.
 * Same init mechanism as the secured fungible template (boing-sdk referenceFungibleSecuredDeployBytecode);
 * no VM change. Storage layout: boing.network crates/boing-execution/src/reference_token.rs
 * (admin 0x..f0, mint-once 0x..f1, balance XOR mask).
 * ---------------------------------------------------------------------------------------------- */

/** v1/v2 reference fungible admin slot (`ref_fungible_admin_key`). */
export const BOING_TOKEN_ADMIN_SLOT_HEX = `0x${'00'.repeat(31)}f0`;
/** v1/v2 reference fungible mint-once slot (`ref_fungible_mint_once_key`). */
export const BOING_TOKEN_MINT_ONCE_SLOT_HEX = `0x${'00'.repeat(31)}f1`;
export { BOING_DEPLOY_INIT_MARKER };
/** `pad32("BOING_REF_FUNGIBLE_BAL_V5")`: the v5 balance-mapping tag word. */
export const BOING_TOKEN_V5_BALANCE_TAG_WORD = (() => {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(REF_FUNGIBLE_V5_BALANCE_TAG));
  return out;
})();

/**
 * `0xFD || init` deploy bytecode: v4 runtime with supply minted at deploy.
 * When `feeRecipientHex` + `feeAmount` are set, credits `supply - fee` to the deployer and `fee` to
 * the treasury in the same init (one Express approval; no post-create transfer).
 * With `claimRegistryHex` the init also calls the linked NFT↔token registry v2 `claim_self(deployer)`.
 * `version: 5` deploys the v5 runtime and writes hashed balance slots (needs the Blake3 opcode).
 * @param {{ supply: unknown, version?: 4 | 5, runtimeHex?: string, balanceXorMask?: Uint8Array, claimRegistryHex?: string | null,
 *   feeRecipientHex?: string | null, feeAmount?: bigint }} input
 * @returns {`0x${string}`}
 */
export function buildBoingTokenV2MintAtDeployBytecodeHex({
  supply,
  version,
  runtimeHex,
  balanceXorMask,
  claimRegistryHex = null,
  feeRecipientHex = null,
  feeAmount = 0n,
} = {}) {
  const amount = parseBoingTokenV2Supply(supply);
  let fee = typeof feeAmount === 'bigint' ? feeAmount : BigInt(feeAmount || 0);
  if (fee < 0n) throw new Error('feeAmount must be >= 0');
  if (fee > amount) throw new Error('feeAmount cannot exceed supply');
  let feeTo = null;
  if (fee > 0n) {
    feeTo = validateHex32(feeRecipientHex || '').toLowerCase();
  } else {
    fee = 0n;
  }
  const creatorAmount = amount - fee;
  const v = launchVersion(version);
  if (v === BOING_TOKEN_V5_VERSION && (runtimeHex || balanceXorMask)) {
    throw new Error('v5 launch uses the bundled v5 runtime and hashed balance keys; no runtime or mask override');
  }
  const runtime = runtimeBytesForInit(runtimeHex || boingTokenV2BytecodeHex(v));
  const mask = balanceXorMask || REFERENCE_FUNGIBLE_BALANCE_XOR;
  if (!(mask instanceof Uint8Array) || mask.length !== 32) throw new Error('balance XOR mask must be 32 bytes');
  const w = initWriter();
  /** Stack: [... holder] -> [... key]. */
  const balanceKey = (pushHolder) => {
    pushHolder();
    if (v === BOING_TOKEN_V5_VERSION) {
      // mem[32..64] = holder; mem[0..32] = tag; key = BLAKE3(mem[0..64])
      w.push32(word(32n));
      w.op(OP.MSTORE);
      w.push32(BOING_TOKEN_V5_BALANCE_TAG_WORD);
      w.push32(word(0n));
      w.op(OP.MSTORE);
      w.push32(word(64n));
      w.push32(word(0n));
      w.op(OP.BLAKE3);
    } else {
      w.push32(mask);
      w.op(OP.XOR);
    }
  };
  // admin = CALLER
  w.op(OP.CALLER);
  w.push32(hexToU8(BOING_TOKEN_ADMIN_SLOT_HEX));
  w.op(OP.SSTORE);
  // balance[CALLER] = creatorAmount (full supply when no fee)
  if (creatorAmount > 0n) {
    w.push32(word(creatorAmount));
    balanceKey(() => w.op(OP.CALLER));
    w.op(OP.SSTORE);
  }
  // balance[treasury] = fee
  if (fee > 0n && feeTo) {
    w.push32(word(fee));
    balanceKey(() => w.push32(hexToU8(feeTo)));
    w.op(OP.SSTORE);
  }
  // mint-once = 1
  w.push32(word(1n));
  w.push32(hexToU8(BOING_TOKEN_MINT_ONCE_SLOT_HEX));
  w.op(OP.SSTORE);
  // linked NFT↔token registry v2: the creator is the token's claimer from this transaction on
  appendRegistryClaim(w, claimRegistryHex);
  return finishInitDeploy(w, runtime);
}
