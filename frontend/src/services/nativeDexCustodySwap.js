/**
 * Custody (v8/v9) pool swaps through the canonical custody router, and native BOING swaps against v10 pools
 * (wrap / unwrap wBOING inside one signed batch).
 *
 * Flow: discover pools (`boing_listDexPools` + custody probe) -> live quote -> read allowance ->
 * approve the router for EXACTLY `amountIn` when needed (waits for inclusion) -> router swap with a
 * slippage-bounded `min_out`. The v1 ledger-pool swap panel is untouched.
 *
 * Only imports `boing-sdk` so it runs in Node too (see `scripts/check-custody-swap.mjs`); wallet signing is injected.
 */
import {
  CANONICAL_BOING_TESTNET_CUSTODY_ROUTER_HEX,
  boingContractCallToExpressTx,
  discoverBoingCustodyPools,
  getBoingPoolState,
  boingTxToExpressRequest,
  planBoingNativeSwap,
  quoteBoingCustodySwap,
} from '@boing-network/boing-sdk';
import { getBoingTokenAllowanceAuto } from './boingTokenBalanceAuto.mjs';
import { WBOING_HEX, isNativeBoingId, isRetiredBoingPool } from './boingSwapQuote.js';
import { withBoingExpressDisplay } from './boingExpressTxDisplay.js';
import { assertBetaSwapAllowed } from './mainnetBetaRails.js';

export const CUSTODY_ROUTER_HEX =
  (typeof process !== 'undefined' && process.env?.REACT_APP_BOING_CUSTODY_ROUTER?.trim()) ||
  CANONICAL_BOING_TESTNET_CUSTODY_ROUTER_HEX;

/** UI states for the allowance / approval step. */
export const CUSTODY_APPROVAL = Object.freeze({
  IDLE: 'idle',
  CHECKING: 'checking',
  SUFFICIENT: 'sufficient',
  NEEDS_APPROVAL: 'needs_approval',
  APPROVING: 'approving',
  APPROVED: 'approved',
  SWAPPING: 'swapping',
  DONE: 'done',
  ERROR: 'error',
});

/** @param {import('@boing-network/boing-sdk').BoingClient} client */
export async function loadCustodyPools(client) {
  return (await discoverBoingCustodyPools(client)).filter((p) => !isRetiredBoingPool(p));
}

/**
 * Deploy name / symbol for custody tokens via full `boing_getDexToken` (not light), best effort.
 * @param {import('@boing-network/boing-sdk').BoingClient} client
 * @param {string[]} ids
 * @returns {Promise<Array<{ id: string, symbol: string, name: string }>>}
 */
export async function loadCustodyTokenMetadata(client, ids) {
  const rows = await Promise.all(
    (ids || []).slice(0, 25).map(async (id) => {
      try {
        const r = await client.getDexToken(id);
        if (!r) return null;
        return { id: String(r.id || id).toLowerCase(), symbol: String(r.symbol || ''), name: String(r.name || '') };
      } catch {
        return null;
      }
    }),
  );
  return rows.filter(Boolean);
}

/** Slippage percent (UI, e.g. 0.5) -> bps bigint, clamped to [0, 5000]. */
export function slippagePercentToBps(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n) || n < 0) return 50n;
  return BigInt(Math.min(5000, Math.round(n * 100)));
}

/**
 * @param {import('@boing-network/boing-sdk').BoingClient} client
 * @param {{ poolHex: string, tokenInHex: string, amountIn: bigint, slippagePercent: number, senderHex: string, routerHex?: string }} p
 */
export async function planCustodySwap(client, p) {
  await assertBetaSwapAllowed(client, { poolHex: p.poolHex, tokenInHex: p.tokenInHex, amountIn: p.amountIn });
  return quoteBoingCustodySwap(client, {
    poolHex: p.poolHex,
    tokenInHex: p.tokenInHex,
    amountIn: p.amountIn,
    slippageBps: slippagePercentToBps(p.slippagePercent),
    senderHex: p.senderHex,
    routerHex: p.routerHex || CUSTODY_ROUTER_HEX,
  });
}

/**
 * Execute a plan. `signSimulateSubmit(expressTx, { waitForInclusion })` signs in the wallet (or with a key in
 * scripts), simulates, submits and returns `{ txHash, boingTxIdHex }`. Nonces are refreshed by the signer.
 * Re-reads the allowance after the approval so the swap never runs without one.
 *
 * @param {import('@boing-network/boing-sdk').BoingClient} client
 * @param {import('@boing-network/boing-sdk').BoingCustodySwapPlan} plan
 * @param {{
 *   senderHex: string,
 *   routerHex?: string,
 *   signSimulateSubmit: Function,
 *   onState?: (s: string) => void,
 *   approveDisplay?: string,
 *   swapDisplay?: string,
 * }} o
 */
export async function executeCustodySwap(client, plan, o) {
  const routerHex = o.routerHex || CUSTODY_ROUTER_HEX;
  const set = (s) => o.onState?.(s);
  const out = { approve: null, swap: null };
  if (plan.approveTx) {
    set(CUSTODY_APPROVAL.APPROVING);
    out.approve = await o.signSimulateSubmit(
      withBoingExpressDisplay(boingContractCallToExpressTx(plan.approveTx), o.approveDisplay),
      { waitForInclusion: true },
    );
    const now = await getBoingTokenAllowanceAuto(client, plan.hop.tokenInHex, o.senderHex, routerHex);
    if (now < plan.amountIn) throw new Error(`Approval not visible yet (allowance ${now} < ${plan.amountIn}); retry in a moment.`);
    set(CUSTODY_APPROVAL.APPROVED);
  }
  set(CUSTODY_APPROVAL.SWAPPING);
  out.swap = await o.signSimulateSubmit(
    withBoingExpressDisplay(boingContractCallToExpressTx(plan.swapTx), o.swapDisplay),
    { waitForInclusion: true },
  );
  set(CUSTODY_APPROVAL.DONE);
  return out;
}
/**
 * Native BOING swap plan against a v10 pool whose one side is wBOING (`tokenInHex` / `tokenOutHex` = wBOING
 * means native BOING). One atomic batch, one signature:
 *   BOING in:  wBOING.deposit (sends the BOING as call value) -> approve(pool) -> pool.swap
 *   BOING out: approve(pool) -> pool.swap -> wBOING.withdraw_all (pays native BOING out)
 * Fresh reserves and the next nonce are read here; the wallet refreshes the nonce again before signing.
 *
 * @param {import('@boing-network/boing-sdk').BoingClient} client
 * @param {{ poolHex: string, tokenInHex: string, tokenOutHex: string, amountIn: bigint, slippagePercent: number,
 *   senderHex: string, wboingHex?: string }} p
 */
export async function planNativeBoingSwap(client, p) {
  const wboingHex = (p.wboingHex || WBOING_HEX).toLowerCase();
  await assertBetaSwapAllowed(client, {
    poolHex: p.poolHex,
    tokenInHex: isNativeBoingId(p.tokenInHex) ? wboingHex : p.tokenInHex,
    amountIn: p.amountIn,
  });
  const [state, acct] = await Promise.all([getBoingPoolState(client, p.poolHex), client.getAccount(p.senderHex)]);
  const plan = planBoingNativeSwap({
    poolHex: p.poolHex,
    wboingHex,
    state,
    assetIn: isNativeBoingId(p.tokenInHex) ? 'native' : p.tokenInHex,
    assetOut: isNativeBoingId(p.tokenOutHex) ? 'native' : p.tokenOutHex,
    amountIn: p.amountIn,
    slippageBps: slippagePercentToBps(p.slippagePercent),
    senderHex: p.senderHex,
    nonce: BigInt(acct?.nonce ?? 0),
    poolVersion: 10,
  });
  return { ...plan, native: true, approvalState: 'sufficient', approveTx: null };
}

/**
 * Sign and submit a {@link planNativeBoingSwap} plan (one Boing Express approval showing the BOING value).
 * @param {Awaited<ReturnType<typeof planNativeBoingSwap>>} plan
 * @param {{ signSimulateSubmit: Function, onState?: (s: string) => void, swapDisplay?: string }} o
 */
export async function executeNativeBoingSwap(plan, o) {
  o.onState?.(CUSTODY_APPROVAL.SWAPPING);
  const swap = await o.signSimulateSubmit(
    withBoingExpressDisplay(boingTxToExpressRequest(plan.tx), o.swapDisplay),
    { waitForInclusion: true },
  );
  o.onState?.(CUSTODY_APPROVAL.DONE);
  return { approve: null, swap };
}
