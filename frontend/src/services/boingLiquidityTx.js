import {
  boingContractCallToExpressTx,
  boingPoolBytecodeHex,
  boingTxToExpressRequest,
  buildBatchTransaction,
  buildBoingPoolCallTransaction,
  buildBoingTokenApproveTransaction,
  buildCreateAndSeedBatchTransaction,
  buildCreatePoolV2BatchTransaction,
  encodeBoingPoolV8AddLiquidityCalldata,
  encodeBoingPoolV8RemoveLiquidityCalldata,
  encodeNativeAmmSetTokensCalldata,
  encodeNativeDexRegisterPairCalldata,
  encodeReferenceApproveCalldata,
  encodeWboingDepositCalldata,
  encodeWboingWithdrawAllCalldata,
  hexToBytes,
} from '@boing-network/boing-sdk';
import { getBoingTokenAllowanceAuto } from './boingTokenBalanceAuto.mjs';
import { WBOING_HEX, isNativeBoingId } from './boingSwapQuote.js';
import { withBoingExpressDisplay } from './boingExpressTxDisplay.js';
import { assertBetaAddLiquidityAllowed } from './mainnetBetaRails.js';
/**
 * Add / remove liquidity on custody (v8/v9) pools, signed through an injected `signSimulateSubmit`
 * (Boing Express in the app, a key in scripts). Only imports `boing-sdk`, so it also runs in Node.
 * Approvals are for EXACTLY the deposit amount and wait for inclusion before the pool call.
 *
 * v10 pools pairing native BOING (wBOING) use ONE batch instead (one Boing Express confirmation):
 *   add:    wBOING.deposit (BOING sent as call value) -> approve wBOING -> approve other token -> add_liquidity
 *   remove: remove_liquidity -> wBOING.withdraw_all (the BOING side arrives as native BOING)
 *
 * Create Pool post-deploy seed: ONE batch after the deploy tx —
 *   set_tokens -> (wrap/approves/)add_liquidity -> optional factory register_pair
 * so Express asks twice (deploy + seed), not four times. Deploy cannot join a batch: Express/protocol
 * batch steps are transfer | contract_call only.
 *
 * When a create-and-seed factory is published (`REACT_APP_BOING_NATIVE_CREATE_AND_SEED_FACTORY`),
 * Create Pool uses ONE batch instead: wrap? → approve → create_and_seed (CREATE2+bind+register) →
 * add_liquidity — no top-level pool deploy.
 *
 * Preferred: the v2 pool factory (`REACT_APP_BOING_NATIVE_POOL_FACTORY_V2` + `_DEX_DIRECTORY_V2`):
 * wrap? → approve → create_pool (canonical v12 pool, fixed 30 bps, registered) → add_liquidity.
 */

const lc = (h) => String(h || '').toLowerCase();

function uniqHex(...ids) {
  return ids.map(lc).filter((v, i, a) => v && /^0x[0-9a-f]{64}$/.test(v) && a.indexOf(v) === i);
}

/** Liquidity call steps only (no set_tokens / register). Shared by add-liquidity and create-pool seed. */
function buildAddLiquidityBatchCalls(p) {
  const pool = lc(p.poolHex);
  const minLp = p.minLp ?? 1n;
  const addCd = encodeBoingPoolV8AddLiquidityCalldata(p.amountA, p.amountB, minLp, 0n);
  if (isNativePair(p)) {
    const w = lc(p.wboingHex || WBOING_HEX);
    const [boingAmount, otherHex, otherAmount] =
      isNativeBoingId(p.tokenAHex) || lc(p.tokenAHex) === w
        ? [p.amountA, p.tokenBHex, p.amountB]
        : [p.amountB, p.tokenAHex, p.amountA];
    return [
      { kind: 'contractCallWithValue', contractHex: w, calldata: encodeWboingDepositCalldata(), value: boingAmount },
      { kind: 'contractCall', contractHex: w, calldata: encodeReferenceApproveCalldata(pool, boingAmount) },
      { kind: 'contractCall', contractHex: lc(otherHex), calldata: encodeReferenceApproveCalldata(pool, otherAmount) },
      { kind: 'contractCall', contractHex: pool, calldata: addCd },
    ];
  }
  return [
    {
      kind: 'contractCall',
      contractHex: lc(p.tokenAHex),
      calldata: encodeReferenceApproveCalldata(pool, p.amountA),
    },
    {
      kind: 'contractCall',
      contractHex: lc(p.tokenBHex),
      calldata: encodeReferenceApproveCalldata(pool, p.amountB),
    },
    { kind: 'contractCall', contractHex: pool, calldata: addCd },
  ];
}

/** Batch request for a native-BOING add (exported for tests). Nonce is refreshed by the signer. */
export function buildNativeAddLiquidityRequest(p) {
  const w = lc(p.wboingHex || WBOING_HEX);
  const tx = buildBatchTransaction({
    nonce: 0n,
    senderHex: p.senderHex,
    calls: buildAddLiquidityBatchCalls(p),
    accessList: (() => {
      const ids = uniqHex(p.senderHex, p.poolHex, p.tokenAHex, p.tokenBHex, w);
      return { read: ids, write: ids };
    })(),
  });
  return boingTxToExpressRequest(tx);
}

/**
 * Post-deploy Create Pool seed: set_tokens + liquidity (+ optional register_pair) in ONE Express approval.
 * @param {{
 *   poolHex: string, tokenAHex: string, tokenBHex: string, amountA: bigint, amountB: bigint,
 *   senderHex: string, minLp?: bigint, factoryHex?: string | null, wboingHex?: string,
 * }} p
 */
export function buildCreatePoolPostDeployBatchRequest(p) {
  const pool = lc(p.poolHex);
  const tokenA = lc(p.tokenAHex);
  const tokenB = lc(p.tokenBHex);
  const factory = p.factoryHex ? lc(p.factoryHex) : '';
  const w = lc(p.wboingHex || WBOING_HEX);
  const calls = [
    { kind: 'contractCall', contractHex: pool, calldata: encodeNativeAmmSetTokensCalldata(tokenA, tokenB) },
    ...buildAddLiquidityBatchCalls(p),
  ];
  if (factory) {
    calls.push({
      kind: 'contractCall',
      contractHex: factory,
      calldata: encodeNativeDexRegisterPairCalldata(tokenA, tokenB, pool),
    });
  }
  const ids = uniqHex(p.senderHex, pool, tokenA, tokenB, w, factory || null);
  const tx = buildBatchTransaction({
    nonce: 0n,
    senderHex: p.senderHex,
    calls,
    accessList: { read: ids, write: ids },
  });
  return boingTxToExpressRequest(tx);
}

/**
 * True one-approval Create Pool when the create-and-seed factory is published.
 * @param {{
 *   factoryHex: string, saltHex32: string, tokenAHex: string, tokenBHex: string,
 *   amountA: bigint, amountB: bigint, senderHex: string, minLp?: bigint,
 *   directoryHex?: string | null, poolBytecodeHex?: string, wboingHex?: string,
 * }} p
 */
export function buildCreateAndSeedOneShotBatchRequest(p) {
  const tokenA = lc(p.tokenAHex);
  const tokenB = lc(p.tokenBHex);
  const w = lc(p.wboingHex || WBOING_HEX);
  const poolBytecode = hexToBytes(p.poolBytecodeHex || boingPoolBytecodeHex(8));
  let wrap = null;
  let amountA = p.amountA;
  let amountB = p.amountB;
  let legA = tokenA;
  let legB = tokenB;
  if (isNativeBoingId(tokenA) || tokenA === w) {
    wrap = { contractHex: w, calldata: encodeWboingDepositCalldata(), value: amountA };
    legA = w;
  } else if (isNativeBoingId(tokenB) || tokenB === w) {
    wrap = { contractHex: w, calldata: encodeWboingDepositCalldata(), value: amountB };
    legB = w;
  }
  const { poolHex, tx } = buildCreateAndSeedBatchTransaction({
    senderHex: p.senderHex,
    factoryHex: p.factoryHex,
    saltHex32: p.saltHex32,
    tokenAHex: legA,
    tokenBHex: legB,
    amountA,
    amountB,
    minLp: p.minLp ?? 1n,
    directoryHex: p.directoryHex || null,
    poolBytecode,
    wrap,
    nonce: 0n,
  });
  return { poolHex, request: boingTxToExpressRequest(tx) };
}

/**
 * One-approval Create Pool through the canonical v2 pool factory. The pool id is the factory's
 * per-pair CREATE2 address, so it is known before signing.
 * @param {{
 *   factoryHex: string, directoryHex: string, tokenAHex: string, tokenBHex: string,
 *   amountA: bigint, amountB: bigint, senderHex: string, minLp?: bigint, wboingHex?: string,
 * }} p
 */
export function buildCreatePoolV2OneShotBatchRequest(p) {
  const tokenA = lc(p.tokenAHex);
  const tokenB = lc(p.tokenBHex);
  const w = lc(p.wboingHex || WBOING_HEX);
  let wrap = null;
  let legA = tokenA;
  let legB = tokenB;
  if (isNativeBoingId(tokenA) || tokenA === w) {
    wrap = { contractHex: w, calldata: encodeWboingDepositCalldata(), value: p.amountA };
    legA = w;
  } else if (isNativeBoingId(tokenB) || tokenB === w) {
    wrap = { contractHex: w, calldata: encodeWboingDepositCalldata(), value: p.amountB };
    legB = w;
  }
  const { poolHex, tx } = buildCreatePoolV2BatchTransaction({
    senderHex: p.senderHex,
    factoryHex: p.factoryHex,
    directoryHex: p.directoryHex,
    tokenAHex: legA,
    tokenBHex: legB,
    amountA: p.amountA,
    amountB: p.amountB,
    minLp: p.minLp ?? 1n,
    wrap,
    nonce: 0n,
  });
  return { poolHex, tokenAHex: legA, tokenBHex: legB, request: boingTxToExpressRequest(tx) };
}

/** Batch request for a native-BOING remove (exported for tests). */
export function buildNativeRemoveLiquidityRequest(p) {
  const w = lc(p.wboingHex || WBOING_HEX);
  const tx = buildBatchTransaction({
    nonce: 0n,
    senderHex: p.senderHex,
    calls: [
      { kind: 'contractCall', contractHex: p.poolHex, calldata: encodeBoingPoolV8RemoveLiquidityCalldata(p.burn, p.minA, p.minB, 0n) },
      { kind: 'contractCall', contractHex: w, calldata: encodeWboingWithdrawAllCalldata() },
    ],
    accessList: (() => {
      const ids = [p.senderHex, p.poolHex, p.tokenAHex, p.tokenBHex, w].map(lc).filter((v, i, a) => a.indexOf(v) === i);
      return { read: ids, write: ids };
    })(),
  });
  return boingTxToExpressRequest(tx);
}

/** True when the pool pairs native BOING (either side is wBOING). */
const isNativePair = (p) => isNativeBoingId(p.tokenAHex) || isNativeBoingId(p.tokenBHex);

/**
 * @param {import('@boing-network/boing-sdk').BoingClient} client
 * @param {{ poolHex: string, tokenAHex: string, tokenBHex: string, amountA: bigint, amountB: bigint, minLp?: bigint,
 *   senderHex: string, signSimulateSubmit: Function, onState?: (s: string) => void }} p
 */
export async function executeAddLiquidity(client, p) {
  await assertBetaAddLiquidityAllowed(client, { poolHex: p.poolHex, amountA: p.amountA, amountB: p.amountB });
  const out = { approvals: [], add: null };
  if (isNativePair(p)) {
    p.onState?.('add_native');
    out.add = await p.signSimulateSubmit(
      withBoingExpressDisplay(
        buildNativeAddLiquidityRequest(p),
        p.addDisplay || 'Wrap BOING, approve tokens, and add liquidity',
      ),
      { waitForInclusion: true },
    );
    return out;
  }
  const legs = [
    [p.tokenAHex, p.amountA, 'a'],
    [p.tokenBHex, p.amountB, 'b'],
  ];
  for (const [token, amount, side] of legs) {
    const have = await getBoingTokenAllowanceAuto(client, token, p.senderHex, p.poolHex);
    if (have >= amount) continue;
    p.onState?.(`approve_${side}`);
    const tx = buildBoingTokenApproveTransaction({ nonce: 0n, senderHex: p.senderHex, tokenHex: token, toHex: p.poolHex, amount });
    const approveDisplay =
      typeof p.approveDisplayFor === 'function' ? p.approveDisplayFor(side, token, amount) : `Approve ${amount.toString()} tokens for liquidity`;
    out.approvals.push(
      await p.signSimulateSubmit(withBoingExpressDisplay(boingContractCallToExpressTx(tx), approveDisplay), {
        waitForInclusion: true,
      }),
    );
  }
  p.onState?.('add');
  const tx = buildBoingPoolCallTransaction({
    nonce: 0n,
    senderHex: p.senderHex,
    poolHex: p.poolHex,
    calldata: encodeBoingPoolV8AddLiquidityCalldata(p.amountA, p.amountB, p.minLp ?? 1n, 0n),
    extraAccountsHex: [p.tokenAHex, p.tokenBHex],
  });
  out.add = await p.signSimulateSubmit(
    withBoingExpressDisplay(boingContractCallToExpressTx(tx), p.addDisplay || 'Add liquidity to pool'),
    { waitForInclusion: true },
  );
  return out;
}

/**
 * @param {import('@boing-network/boing-sdk').BoingClient} _client
 * @param {{ poolHex: string, tokenAHex: string, tokenBHex: string, burn: bigint, minA: bigint, minB: bigint,
 *   senderHex: string, signSimulateSubmit: Function }} p
 */
export async function executeRemoveLiquidity(_client, p) {
  if (isNativePair(p)) {
    return p.signSimulateSubmit(
      withBoingExpressDisplay(
        buildNativeRemoveLiquidityRequest(p),
        p.removeDisplay || 'Remove liquidity and unwrap to BOING',
      ),
      { waitForInclusion: true },
    );
  }
  const tx = buildBoingPoolCallTransaction({
    nonce: 0n,
    senderHex: p.senderHex,
    poolHex: p.poolHex,
    calldata: encodeBoingPoolV8RemoveLiquidityCalldata(p.burn, p.minA, p.minB, 0n),
    extraAccountsHex: [p.tokenAHex, p.tokenBHex],
  });
  return p.signSimulateSubmit(
    withBoingExpressDisplay(boingContractCallToExpressTx(tx), p.removeDisplay || 'Remove liquidity from pool'),
    { waitForInclusion: true },
  );
}
