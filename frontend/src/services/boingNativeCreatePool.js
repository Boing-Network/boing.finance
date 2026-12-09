import { pickExpressProviderForDeploy, executeBoingLaunchWizardDeploy } from './boingNativeLaunchWizardDeploy';
import { boingExpressContractCallSignSimulateSubmit, fetchBoingAccountNonceString } from './boingExpressNativeTx';
import { fetchBoingTransactionReceipt } from './boingTestnetRpc';
import { pickDeployedAccountIdFromBoingReceipt } from './boingDeployReceiptFollowup';
import { encodeNativeAmmAddLiquidityCalldataHex, encodeNativeAmmSetTokensCalldataHex } from './nativeAmmCalldata';
import { encodeNativeDexRegisterPairCalldataHex } from './nativeDexFactoryCalldata';
import { nativeAccountsAccessListJson } from './nativeAmmAccessList';
import { normalizeNativeVmTokenId32 } from './nativeVmTokenRegistry';
import { formatBoingExpressRpcError } from '../utils/boingExpressRpcError';
import {
  boingPoolBytecodeHex,
  predictNonceDerivedContractAddress,
  randomCreateAndSeedPoolSaltHex,
} from '@boing-network/boing-sdk';
import {
  buildCreateAndSeedOneShotBatchRequest,
  buildCreatePoolV2OneShotBatchRequest,
  buildCreatePoolPostDeployBatchRequest,
  executeAddLiquidity,
} from './boingLiquidityTx';
import { withBoingExpressDisplay } from './boingExpressTxDisplay';
import { getSharedBoingClient } from './boingNativeDexClient';
import { boingWalletMissingMessage } from '../utils/boingWalletDiscovery';
import {
  getCreateAndSeedFactoryHex,
  getNativeDexDirectoryV2Hex,
  getPoolFactoryV2Hex,
  canAccountCreateV2Pool,
  POOL_CREATION_RESTRICTED_MESSAGE,
} from '../config/createAndSeedFactory';
import { assertBetaCreatePoolAllowed, isMainnetBetaApp } from './mainnetBetaRails';

const U64_MAX = (1n << 64n) - 1n;

function parsePositiveU64(raw, label) {
  const t = String(raw ?? '').trim();
  if (!t) throw new Error(`Enter a positive integer for ${label}.`);
  let n;
  try {
    n = BigInt(t);
  } catch {
    throw new Error(`${label} must be a whole number in pool units.`);
  }
  if (n <= 0n) throw new Error(`${label} must be greater than 0.`);
  if (n > U64_MAX) throw new Error(`${label} exceeds the native AMM u64 range.`);
  return n;
}

function accessListFor(accounts) {
  const list = nativeAccountsAccessListJson(accounts);
  return list ? { access_list: list } : {};
}

async function contractCall(provider, contract, calldata, accounts, options) {
  return boingExpressContractCallSignSimulateSubmit(
    provider,
    {
      type: 'contract_call',
      contract,
      calldata,
      ...accessListFor(accounts),
    },
    options
  );
}

/**
 * Wait for the deploy receipt; the pool id is the receipt's log address when present, else the predicted
 * nonce-derived address once it holds code. Null if the deploy failed or never confirmed.
 */
export async function resolveDeployedPoolId(txIdHex, predictedPoolId, { maxAttempts = 40, delayMs = 1500 } = {}) {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (i > 0) await new Promise((r) => setTimeout(r, delayMs));
    let receipt = null;
    try {
      receipt = await fetchBoingTransactionReceipt(txIdHex);
    } catch {
      continue;
    }
    if (receipt == null) continue;
    if (receipt.success === false) return null;
    const fromReceipt = pickDeployedAccountIdFromBoingReceipt(receipt);
    if (fromReceipt) return fromReceipt;
    if (!predictedPoolId) return null;
    try {
      const code = await getSharedBoingClient().getContractCode(predictedPoolId);
      if (code) return predictedPoolId;
    } catch {
      /* retry */
    }
  }
  return null;
}

/**
 * Sequential fallback when the post-deploy batch is unavailable or fails (custom bytecode / older nodes).
 */
async function seedPoolSequential({
  provider,
  account,
  poolId,
  tokenA,
  tokenB,
  amountABn,
  amountBBn,
  factory,
  custody,
  getWalletProvider,
  warnings,
}) {
  let setTokensTxHash = null;
  let setTokensSkipped = false;
  try {
    setTokensTxHash = await contractCall(
      provider,
      poolId,
      encodeNativeAmmSetTokensCalldataHex(tokenA, tokenB),
      [account, poolId, tokenA, tokenB],
      custody ? { senderHex: account, waitForInclusion: true } : undefined
    );
  } catch (e) {
    setTokensSkipped = true;
    warnings.push(
      `set_tokens did not land (${formatBoingExpressRpcError(e)}). v1 ledger-only pools skip this; add liquidity may still work.`
    );
  }

  let addLiquidityTxHash = null;
  try {
    if (custody) {
      const res = await executeAddLiquidity(getSharedBoingClient(), {
        poolHex: poolId,
        tokenAHex: tokenA,
        tokenBHex: tokenB,
        amountA: amountABn,
        amountB: amountBBn,
        minLp: 1n,
        senderHex: account,
        signSimulateSubmit: (tx, o) =>
          boingExpressContractCallSignSimulateSubmit(provider, tx, { senderHex: account, waitForInclusion: o?.waitForInclusion }),
      });
      addLiquidityTxHash = res.add;
    } else {
      addLiquidityTxHash = await contractCall(
        provider,
        poolId,
        encodeNativeAmmAddLiquidityCalldataHex(amountABn, amountBBn, 0n),
        [account, poolId, tokenA, tokenB]
      );
    }
  } catch (e) {
    return {
      ok: false,
      code: 'add_liquidity_failed',
      message: `Pool deployed at ${poolId}, but the first add_liquidity failed: ${formatBoingExpressRpcError(e)}`,
      poolId,
      setTokensTxHash,
      setTokensSkipped,
      warnings,
    };
  }

  let registerTxHash = null;
  let registerSkipped = !factory;
  if (factory) {
    try {
      registerTxHash = await contractCall(
        provider,
        factory,
        encodeNativeDexRegisterPairCalldataHex(tokenA, tokenB, poolId),
        [account, factory, poolId, tokenA, tokenB]
      );
    } catch (e) {
      registerSkipped = true;
      warnings.push(
        `Factory register_pair failed (${formatBoingExpressRpcError(e)}). The pool exists; an operator who controls the factory can register it later.`
      );
    }
  } else {
    warnings.push('No native DEX factory id is published on this network, so the pair was not registered for discovery.');
  }

  return {
    ok: true,
    poolId,
    setTokensTxHash,
    addLiquidityTxHash,
    registerTxHash,
    setTokensSkipped,
    registerSkipped,
    postDeployBatched: false,
    warnings,
  };
}

/**
 * Deploy a native CP pool, bind token ids, seed the first add_liquidity, and optionally register on the factory.
 * Custody path: deploy (1 Express approval) + post-deploy batch bind/seed/register (1 Express approval).
 * Does not claim success if deploy inclusion or seeding fails.
 *
 * @returns {Promise<{
 *   ok: boolean,
 *   code?: string,
 *   message?: string,
 *   poolId?: string | null,
 *   deployTxHash?: string,
 *   boingTxIdHex?: string | null,
 *   setTokensTxHash?: string | null,
 *   addLiquidityTxHash?: string | null,
 *   registerTxHash?: string | null,
 *   setTokensSkipped?: boolean,
 *   registerSkipped?: boolean,
 *   postDeployBatched?: boolean,
 *   warnings?: string[],
 * }>}
 */
export async function createBoingNativeConstantProductPool({
  getWalletProvider,
  account,
  tokenAHex,
  tokenBHex,
  amountA,
  amountB,
  factoryHex,
  poolLabel,
  poolSymbol,
  purposeCategory,
  qaPoolAcknowledged,
  customBytecode,
  descriptionHash,
}) {
  const warnings = [];
  const tokenA = normalizeNativeVmTokenId32(tokenAHex);
  const tokenB = normalizeNativeVmTokenId32(tokenBHex);
  if (!tokenA || !tokenB) {
    return { ok: false, code: 'bad_tokens', message: 'Pick two 32-byte token account ids.' };
  }
  if (tokenA === tokenB) {
    return { ok: false, code: 'same_token', message: 'Token A and Token B must be different.' };
  }

  let amountABn;
  let amountBBn;
  try {
    amountABn = parsePositiveU64(amountA, 'Token A amount');
    amountBBn = parsePositiveU64(amountB, 'Token B amount');
  } catch (e) {
    return { ok: false, code: 'bad_amount', message: e?.message || 'Invalid amounts.' };
  }

  const provider = pickExpressProviderForDeploy(getWalletProvider);
  if (!provider) {
    return { ok: false, code: 'no_provider', message: boingWalletMissingMessage() };
  }

  // No override -> custody pool v8: token-v2 pairs pulled with approvals, quoted and swapped by the swap card.
  const custody = !String(customBytecode || '').trim();
  const createAndSeedFactory = custody ? getCreateAndSeedFactoryHex() : '';
  const factory = normalizeNativeVmTokenId32(factoryHex || '');

  // Canonical path: v2 pool factory (pool v12, fixed 30 bps, burned fee admin, factory-only directory).
  const factoryV2 = custody ? getPoolFactoryV2Hex() : '';
  const directoryV2 = custody ? getNativeDexDirectoryV2Hex() : '';
  if (factoryV2 && directoryV2) {
    if (!canAccountCreateV2Pool(account)) {
      return { ok: false, code: 'pool_creation_restricted', message: POOL_CREATION_RESTRICTED_MESSAGE };
    }
    let poolHex = null;
    try {
      const built = buildCreatePoolV2OneShotBatchRequest({
        factoryHex: factoryV2,
        directoryHex: directoryV2,
        tokenAHex: tokenA,
        tokenBHex: tokenB,
        amountA: amountABn,
        amountB: amountBBn,
        minLp: 1n,
        senderHex: account,
      });
      poolHex = built.poolHex;
      assertBetaCreatePoolAllowed({
        tokenAHex: built.tokenAHex,
        tokenBHex: built.tokenBHex,
        amountA: amountABn,
        amountB: amountBBn,
      });
      const existing = await getSharedBoingClient()
        .getContractCode(poolHex)
        .catch(() => null);
      if (existing?.code_hash) {
        return {
          ok: false,
          code: 'pool_exists',
          poolId: poolHex,
          message: 'A pool for this pair already exists. Add liquidity to it from the Pools page instead.',
        };
      }
      const batchTx = withBoingExpressDisplay(built.request, 'Create pool, seed liquidity, and register the pair');
      const hash = await boingExpressContractCallSignSimulateSubmit(provider, batchTx, {
        senderHex: account,
        waitForInclusion: true,
      });
      return {
        ok: true,
        poolId: poolHex,
        deployTxHash: hash,
        boingTxIdHex: hash,
        setTokensTxHash: hash,
        addLiquidityTxHash: hash,
        registerTxHash: hash,
        setTokensSkipped: false,
        registerSkipped: false,
        postDeployBatched: true,
        createAndSeedOneShot: true,
        custody: true,
        warnings,
      };
    } catch (e) {
      if (e?.name === 'MainnetBetaRailError') {
        return { ok: false, code: e.code, message: e.message };
      }
      return {
        ok: false,
        code: 'create_pool_failed',
        poolId: poolHex,
        message: `Create pool failed: ${formatBoingExpressRpcError(e)}`,
      };
    }
  }

  // Mainnet beta only allows canonical v2-factory pools (v1 factory and direct pool deploys are blocked).
  if (isMainnetBetaApp()) {
    return {
      ok: false,
      code: 'factory_v2_not_configured',
      message: 'Creating pools is not available yet on Boing mainnet beta.',
    };
  }

  // Legacy one-approval path: v1 create-and-seed factory + Batch (approve → create_and_seed → add_liquidity).
  if (createAndSeedFactory) {
    try {
      const saltHex32 = randomCreateAndSeedPoolSaltHex();
      const { poolHex, request } = buildCreateAndSeedOneShotBatchRequest({
        factoryHex: createAndSeedFactory,
        saltHex32,
        tokenAHex: tokenA,
        tokenBHex: tokenB,
        amountA: amountABn,
        amountB: amountBBn,
        minLp: 1n,
        senderHex: account,
        directoryHex: factory || null,
        poolBytecodeHex: boingPoolBytecodeHex(8),
      });
      const batchTx = withBoingExpressDisplay(
        request,
        factory
          ? 'Create pool, seed liquidity, and register the pair'
          : 'Create pool and seed liquidity'
      );
      const oneShotHash = await boingExpressContractCallSignSimulateSubmit(provider, batchTx, {
        senderHex: account,
        waitForInclusion: true,
      });
      if (!factory) {
        warnings.push(
          'No native DEX directory id is published on this network, so the pair was not registered for discovery.'
        );
      }
      return {
        ok: true,
        poolId: poolHex,
        deployTxHash: oneShotHash,
        boingTxIdHex: oneShotHash,
        setTokensTxHash: oneShotHash,
        addLiquidityTxHash: oneShotHash,
        registerTxHash: factory ? oneShotHash : null,
        setTokensSkipped: false,
        registerSkipped: !factory,
        postDeployBatched: true,
        createAndSeedOneShot: true,
        custody: true,
        warnings,
      };
    } catch (e) {
      warnings.push(
        `Create-and-seed one-shot failed (${formatBoingExpressRpcError(e)}); falling back to deploy + bind/seed.`
      );
    }
  }

  // Pool templates emit no deploy log, so the receipt alone does not name the new account: predict the
  // nonce-derived address up front and confirm it has code once the deploy is included.
  let predictedPoolId = null;
  try {
    predictedPoolId = predictNonceDerivedContractAddress(account, BigInt(await fetchBoingAccountNonceString(account))).toLowerCase();
  } catch {
    predictedPoolId = null;
  }

  const deploy = await executeBoingLaunchWizardDeploy({
    kind: 'liquidity_pool',
    getWalletProvider,
    poolLabel: (poolLabel || '').trim() || undefined,
    poolSymbol: (poolSymbol || '').trim() || undefined,
    customBytecode: custody ? boingPoolBytecodeHex(8) : customBytecode,
    descriptionHash,
    purposeCategory,
    qaPoolAcknowledged,
  });
  if (!deploy.ok) {
    return {
      ok: false,
      code: deploy.code || 'deploy_failed',
      message: deploy.message,
      qaResult: deploy.qaResult,
    };
  }

  const poolId = deploy.boingTxIdHex ? await resolveDeployedPoolId(deploy.boingTxIdHex, predictedPoolId) : null;
  if (!poolId) {
    return {
      ok: false,
      code: 'deploy_unconfirmed',
      message:
        'Pool bytecode was submitted, but the deployed account id is not in the receipt yet. Open the transaction on boing.observer and finish set_tokens / add liquidity from Native VM if it included.',
      deployTxHash: deploy.txHash,
      boingTxIdHex: deploy.boingTxIdHex,
      poolId: null,
    };
  }

  // Custody: one Express approval for bind + seed (+ register). Custom bytecode keeps the sequential path.
  if (custody) {
    try {
      const batchTx = withBoingExpressDisplay(
        buildCreatePoolPostDeployBatchRequest({
          poolHex: poolId,
          tokenAHex: tokenA,
          tokenBHex: tokenB,
          amountA: amountABn,
          amountB: amountBBn,
          minLp: 1n,
          senderHex: account,
          factoryHex: factory || null,
        }),
        factory
          ? 'Bind tokens, seed liquidity, and register the pair'
          : 'Bind tokens and seed liquidity'
      );
      const seedHash = await boingExpressContractCallSignSimulateSubmit(provider, batchTx, {
        senderHex: account,
        waitForInclusion: true,
      });
      if (!factory) {
        warnings.push('No native DEX factory id is published on this network, so the pair was not registered for discovery.');
      }
      return {
        ok: true,
        poolId,
        deployTxHash: deploy.txHash,
        boingTxIdHex: deploy.boingTxIdHex,
        setTokensTxHash: seedHash,
        addLiquidityTxHash: seedHash,
        registerTxHash: factory ? seedHash : null,
        setTokensSkipped: false,
        registerSkipped: !factory,
        postDeployBatched: true,
        custody: true,
        warnings,
      };
    } catch (e) {
      warnings.push(
        `One-shot bind/seed batch failed (${formatBoingExpressRpcError(e)}); retrying as separate Express steps.`
      );
      const seq = await seedPoolSequential({
        provider,
        account,
        poolId,
        tokenA,
        tokenB,
        amountABn,
        amountBBn,
        factory,
        custody: true,
        getWalletProvider,
        warnings,
      });
      return {
        ...seq,
        deployTxHash: deploy.txHash,
        boingTxIdHex: deploy.boingTxIdHex,
        custody: true,
      };
    }
  }

  const seq = await seedPoolSequential({
    provider,
    account,
    poolId,
    tokenA,
    tokenB,
    amountABn,
    amountBBn,
    factory,
    custody: false,
    getWalletProvider,
    warnings,
  });
  return {
    ...seq,
    deployTxHash: deploy.txHash,
    boingTxIdHex: deploy.boingTxIdHex,
    custody: false,
  };
}
