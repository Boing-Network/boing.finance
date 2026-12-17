# Native DEX on Boing L1

> 👋 **Everyday users:** on Boing L1, swap with [Boing Express](https://boing.express). The Swap tab uses the network default constant-product pool when the RPC publishes one.  
> 🛠️ **Developers:** Boing L1 uses Boing VM bytecode + `@boing-network/boing-sdk`. This repo no longer has any Solidity.  
> 🛰️ **Operators:** publish `end_user.canonical_native_*` on the node. Do not bake historical SDK hexes as live.

How **boing.finance** treats **Boing Network L1** (chain id **6913**, Boing VM) versus **EVM** chains, what is shipped, and what still belongs to the network team.

**Discovery RPCs, operator handoff, and client wiring:** [native-dex-discovery.md](./native-dex-discovery.md).  
**Canonical env catalog:** `frontend/.env.example`.  

*Last reviewed: November 2026.*

```mermaid
flowchart LR
  subgraph boing [Boing L1]
    VM[Boing VM programs] --> SDK["@boing-network/boing-sdk"]
    SDK --> Express[Boing Express]
  end
  App[boing.finance] --> evm
  App --> boing
```

---

## 1. What runs where

There is **no compiler switch** that turns Solidity into Boing VM bytecode. (The old EVM `contracts/` tree was removed from this repo in November 2026.) Boing L1 does **not** run EVM opcodes for application contracts.

| Stack | Technology | Used on Boing L1 today? |
|--------|------------|-------------------------|
| **DEXFactoryV2, DEXRouter, LiquidityLocker, DEXPair** (removed EVM tree) | Solidity → EVM bytecode | **No.** Removed; the app trades only on Boing. |
| **Native constant-product AMM** | Built-in Boing execution + `ContractCall` calldata | **Yes** — swap / add liquidity in-app when a pool id is published (`REACT_APP_BOING_NATIVE_AMM_POOL` or live `end_user.canonical_native_cp_pool`). Hosted Fly testnet publishes a canonical pool (verified 2026-11-01); always prefer the live RPC snapshot. |
| **Factory / many pairs / router / locker on L1** | Boing VM programs (new bytecode), not `.sol` artifacts | **Partial.** Module ids come from live RPC `end_user` hints or env; do not bake historical SDK hexes. Full Uniswap-class factory UX still depends on protocol + a published factory. |

### What the app does today

- **EVM networks:** `ethers`, ABIs under `frontend/src/artifacts/`, addresses from `frontend/src/config/contracts.js`. **Create Pool** uses Boing DEXFactory when those addresses are live (Sepolia today). On other Uniswap V2–compatible chains it calls that venue’s router `addLiquidity` (which creates the pair). **Liquidity** add/remove on an existing pair uses the same venue (Boing router, else Uniswap/Pancake V2). BNB Smart Chain uses PancakeSwap V2.
- **Boing L1 (6913):** Boing RPC + Boing Express signing. `contracts.js` defines:
  - `nativeConstantProductPool` — 32-byte pool `AccountId` from `REACT_APP_BOING_NATIVE_AMM_POOL` when set; otherwise `0x00…00` until the hosted chain publishes `end_user.canonical_native_cp_pool`.
  - `nativeVm.dexFactory`, `swapRouter`, `ledgerRouterV2` / `V3`, `liquidityLocker`, plus LP vault / share token ids (env or live RPC; zeros when unpublished).
  - Runtime defaults come from **`fetchNativeDexIntegrationDefaults`** (`@boing-network/boing-sdk`): live `boing_getNetworkInfo.end_user` plus env overrides. Historical SDK-embedded 6913 hexes are **not** treated as live.

The **Swap** tab on 6913 targets the **network default** constant-product pool. **Create Pool** prefers the canonical **v2 pool factory** when `REACT_APP_BOING_NATIVE_POOL_FACTORY_V2` and `REACT_APP_BOING_NATIVE_DEX_DIRECTORY_V2` are set: one Express Batch approves the predicted pool, calls `create_pool` (pool v12, fixed 30 bps, fee admin burned, pair registered in the factory-only directory) and seeds `add_liquidity`. If a pool for the pair already exists, Create Pool stops and points to Add liquidity. On mainnet beta this is the only path; without the v2 ids Create Pool is unavailable there. Otherwise it falls back to the v1 **create-and-seed** factory when `REACT_APP_BOING_NATIVE_CREATE_AND_SEED_FACTORY` is set: one Express Batch CREATE2s the pool, binds tokens, seeds `add_liquidity`, and `register_pair`s on the directory (one user approval). Without that factory, Create Pool falls back to deploy + one bind/seed/register batch (two approvals — deploy cannot join a protocol batch). Amounts are human units (same as Swap). **Pools → Your liquidity** add/remove (Advanced section for a pasted id) works on the canonical pool, a directory venue, or a pasted pool AccountId. Additional factory pairs (including multihop) are surfaced under **Pools** and **Smart route**.

### “Deploy the Solidity DEX on Boing” actually means

1. **On-chain programs** written for the Boing VM (instruction set, storage, logs, gas).
2. **QA / deploy policy** — bytecode passes `boing_qaCheck`, then **ContractDeploy** (optional Create2).
3. **Published ids** — 32-byte `AccountId` hex for factory, router, locker (and per-pair accounts if the design mirrors Uniswap pairs).
4. **App wiring** — `boing_simulateTransaction` / `boing_submitTransaction` with Boing calldata (`@boing-network/boing-sdk`), not `eth_call` / MetaMask for those flows.

Solidity in this repo remains a **reference design** and **EVM deployment source**.

---

## 2. Transparency (four layers)

End-to-end “contracts visible on **boing.observer** with clear behavior” spans:

| Layer | Role |
|-------|------|
| **Boing VM + RPC** | Execution, storage, events. Methods such as `boing_getTransactionReceipt`, `boing_getContractStorage`, `boing_getLogs`. |
| **boing.observer** | Accounts and transactions (richer contract pages as Observer ships them). |
| **“Etherscan-verified” clarity** | Published artifacts / interfaces (upstream) and/or a verifier product — **not** something the frontend alone can replace. |
| **boing.finance** | Deploy/swap UX, Observer links, `tx_id` from the signed payload, **View contract** when receipts include a log `address`. |

Account URLs: `https://boing.observer/account/{accountHex}` via `frontend/src/config/boingExplorerUrls.js`. Override with `REACT_APP_BOING_EXPLORER_BASE_URL`, else prefer RPC `boing_getNetworkInfo` → `end_user.explorer_url` (HTTPS), else `https://boing.observer`.

| Concept | EVM (e.g. Sepolia) | Boing L1 (6913) |
|--------|---------------------|------------------|
| Deploy unit | `solc` bytecode | **Boing VM bytecode** (templates in **@boing-network/boing-sdk** / env overrides) |
| Address | 20-byte `0x…` | **32-byte `AccountId`** (`0x` + 64 hex) |
| How dApps deploy | `ethers.ContractFactory` / MetaMask | **Boing Express** + `contract_deploy_meta` (+ QA) |
| Solidity | Deployed here | **Not used** (removed from this repo) |

---

## 3. Roadmap

Cross-repo: Boing VM programs must exist before this app can offer full factory/router/locker parity on L1. Protocol checklist: [BOING-NATIVE-DEX-CAPABILITY.md](https://github.com/Boing-Network/boing.network/blob/main/docs/BOING-NATIVE-DEX-CAPABILITY.md#engineering-dex-style-products-on-boing-l1) (engineering section).

### Phase 0 — shipped

- [x] Native constant-product pool + **NativeAmmSwapPanel** (swap / add liquidity via Boing Express).
- [x] **Liquidity** add/remove on existing pairs: EVM Uniswap/Pancake V2 or Boing router, Boing L1 any pool AccountId, Solana Raydium CPMM deposit/withdraw.
- [x] `nativeVm.*` + env wiring in `contracts.js`; live RPC / env only (no historical SDK hex as live).
- [x] EVM path unchanged: Sepolia / mainnets use **DEXFactoryV2** via ethers.

### Phase P0 — reliability (shipped in this repo)

- [x] Richer deploy errors (`boingExpressRpcError.js`) for invalid opcode / template mismatch.
- [x] Observer URLs in `boingExplorerUrls.js` including `/tx/{tx_id}`.
- [x] Post-deploy deep link: `tx_id` from signed tx, background-poll `boing_getTransactionReceipt`, parse `logs[].address` — `boingExpressNativeTx.js`, `boingDeployReceiptFollowup.js`, `boingDeploySuccessToast.jsx`.
- [x] CI smoke: from `frontend/`, `npm run smoke:boing-rpc` (`boing_chainHeight`; optional `BOING_SMOKE_BYTECODE_HEX` for `boing_qaCheck`). Env: `BOING_SMOKE_RPC_URL`.
- [ ] **Verifier / artifact registry UI** — upstream (network + Observer).

### Phase 1 — network & bytecode (blocking; protocol owners)

- [ ] Calldata & storage spec for factory / router / locker aligned with Boing VM.
- [ ] Reference implementations as Boing VM bytecode.
- [ ] QA registry + testnet deploy + published AccountIds (beyond current canon).
- [ ] Indexer / RPC expectations (log topics, receipt layout) if Observer or the app list pairs from chain events.

### Phase 2 — app integration (in progress)

Much of the original “wait for non-zero ids” gate is **done on testnet** via SDK embeds + `BoingNativeDexIntegrationContext`. Remaining:

- [ ] Broader read paths if the network adds subgraph-class indexes.
- [ ] Additional `ContractCall` builders as new VM modules ship.
- [ ] `REACT_APP_BOING_NATIVE_VM_DEX_UI=1` when factory/router UI is fully productized (hides the amber “modules configured, UI in progress” banner).
- [ ] Transparency UX when RPC adds stable deployed-account fields (`pickDeployedAccountIdFromBoingReceipt`).

Feature detection: `getFeatureSupport().nativeVmDex` in `frontend/src/config/featureSupport.js`.

### Phase 3 — hardening

- [ ] Error mapping (QA reject, rate limits) consistent with existing `boingExpress` helpers.
- [ ] Broader E2E smoke against public testnet RPC.

### Upstream handoff status (this repo)

| Priority | Item | Status |
|----------|------|--------|
| **P0** | Canonical pool / factory ids vs ops docs and `boing_getNetworkInfo` | **Hosted Fly ledger (2026-08-24):** `end_user` is null — do not bake historical `0x7247ddc3…`. Re-set `frontend/env/github-build.*.env` after ops bootstraps DEX. |
| **P1** | `fetchNativeDexIntegrationDefaults` / merge | **Wired** — context + `buildNativeDexOverridesFromEnv()`. |
| **P1** | `nativeDexRouting` | **Wired** — `hydrateCpPoolVenuesFromRpc` + `findBestCpRoute`; optional register-log merge when `REACT_APP_BOING_NATIVE_DEX_REGISTER_LOG_FROM_BLOCK` is set. |
| **P2** | `providerSupportsBoingNativeRpc` | **Wired** — `WalletContext` blocks connect on 6913 when the injected provider fails the SDK check (steer to Boing Express). |

---

## 4. Uniswap-style capability (shipped vs next)

| Capability | Status |
|------------|--------|
| **Pool discovery** | Venues + factory pair count + search + pagination + `register_pair` log count (when from-block env is set). Optional D1 directory (`GET /v1/directory/pools`) merged by `poolHex` when `REACT_APP_BOING_NATIVE_DEX_DIRECTORY_BASE_URL` is set. **Next:** chain-native event index if product requires it. |
| **Token picker** | Curated + directory + user-saved + recent + optional token-list JSON; indexer `tokenDirectory` merged via context. **Next:** richer on-chain metadata without indexer. |
| **Charts / TVL / volume** | Reserve bars + localStorage time-series + optional indexer history; first-party indexer CLI / Pages function; optional CoinGecko oracle. **Still upstream at scale:** long-range USD TVL. |
| **Multihop** | Smart route + Pools page → Swap prefill + URL deep links (`nativeTradeTab`, `nativeTokenIn`/`Out`; `/pools?tab=liquidity&addPool=`). Unsigned simulate when `REACT_APP_BOING_RPC_UNSIGNED_SIMULATE_METHOD=boing_simulateContractCall`. |
| **LP positions** | Per-pool total LP; share-token balances; vault↔pool map JSON. **Next:** LP NFT semantics. |
| **Mobile polish** | Scrollable tabs, 44px targets. **Next:** wallet deep links. |

### Native trade hub

`#boing-native-trade` on `/swap` — tabs **Swap | Advanced** (`NativeBoingTradeHub`). Query params: `nativeTradeTab` (`swap`, `advanced`), `nativeTokenIn` / `nativeTokenOut` (prefill the swap pair).

`/pools` on Boing (`BoingPoolsSection`) has two tabs: **All pools** (`BoingPoolsTab`: search, Add liquidity, Swap, Details, Create a pool) and **Your liquidity** (`BoingYourLiquidityTab`: positions with Add / Remove, add form). Query params: `tab=liquidity`, `addPool=0x…` (opens the add form for that pool), `pool=0x…` (pre-fills the pool search). Old links redirect to `/pools` (`swapPoolsRedirect.js`, `SwapRoute` in `App.jsx`): `/swap?nativeTradeTab=pools`, `?tab=pools`, `?nativePool=0x…`, and `/swap?nativeTradeTab=liquidity`, `?tab=liquidity`, `?addPool=0x…` → `/pools?tab=liquidity`. The old **Liquidity** page (`/liquidity`) is merged in: it redirects to `/pools?tab=liquidity` keeping every param (`pool=0x…` → `addPool=0x…`), and its tools (paste-any-pool add/remove `NativeBoingManagePoolPanel`, `NativeLiquidityPositionsPanel`, LP vault `NativeAmmLpVaultPanel`) live in the collapsed **Advanced** section under Your liquidity (`BoingLiquidityAdvanced`).

Key modules: `BoingNativeDexIntegrationContext`, `nativeDexIndexerDirectoryMerge.js`, `boingNativeLpShareBalance.js`, `NativeLiquidityPositionsPanel.jsx`, `nativeVmTokenRegistry.js`, `NativeVmTokenPickerField.jsx`.

### Native BOING (wBOING + v10 pools)

From block 1150 (testnet-v0.1.18) contract calls can carry native BOING (`ContractCallWithValue`, see boing.network `docs/NATIVE-VALUE-AND-WBOING.md`). The simple swap card and Pools / Your liquidity show **BOING** (18 decimals) in place of wBOING (`REACT_APP_BOING_WBOING`, default wBOING v2 `0x49684ab3d12775ff7cb6d0dbf96c70a6e78534d2deb7a7e0babd12d94988f799`; v1 `0x35555ffe…9c55` is retired):

- **Swap:** pairs with BOING route to the v10 pool and sign ONE batch: `deposit` (value) -> `approve(pool)` -> `swap`, or `approve(pool)` -> `swap` -> `withdraw_all` (`planNativeBoingSwap` / `planBoingNativeSwap`). Other pairs keep the custody router (v8 / v9) with its approve-then-swap flow.
- **Add / remove liquidity** on a BOING pool: one batch (`deposit` (value) -> approve both -> `add_liquidity`; `remove_liquidity` -> `withdraw_all`).
- Amounts are decimal-aware (`parseTokenAmount` / `formatTokenAmount`); rates are per whole token. Max on BOING keeps headroom for the **micro base fee** (~0.00021 BOING/transfer-scale) plus an optional **priority tip** (`boingPriorityTip.js` / Native AMM tip selector). Tips require a Boing Express build that accepts `priority_tip` on dApp JSON.
- Testnet pools (v12, since 2026-12-17): BOING/USDC `0xdc67ddae95fae4a2308fbb893bb6b38f5da729e9141a820bbfc57e4612b57c79`, BOING/tBOING `0x5b28877d84dc61042a80786b8f7034de1fa415a8edbd8d68e7920112cb36d92b`, USDC/tBOING `0x97c6a9409904b3588db867643c89aa8696c1f9e4b20d0dfef309e621215c3158`. The 2026-10 tokens (wBOING v1, USDC `0x6676f971…`, tBOING `0x6fce9d3e…`) and their v9/v10 pools are retired (GHSA-rc7f-6m44-f4j9) and hidden from the swap card (`RETIRED_BOING_TOKENS`).

### First-party indexer (operators)

Same JSON shape as `REACT_APP_BOING_NATIVE_DEX_INDEXER_STATS_URL`:

1. **Cloudflare Pages** — `REACT_APP_BOING_NATIVE_DEX_INDEXER_STATS_URL=/api/native-dex-indexer-stats`. Bind `NATIVE_DEX_INDEXER_KV` in `frontend/wrangler.toml`.
2. **CLI** — from `frontend/`: `npm run indexer:native-dex` (see `.env.example`).
3. **GitHub Actions** — `.github/workflows/native-dex-indexer.yml`.

Core: `frontend/indexer/buildNativeDexIndexerStats.mjs`.

Example indexer JSON:

```json
{
  "updatedAt": "2026-04-08T12:00:00Z",
  "tokenDirectory": [
    { "id": "0x…64hex…", "symbol": "TKA", "name": "Token A" }
  ],
  "pools": [
    {
      "poolHex": "0x5b60d6f8514d1a8a40340fa354951d778b0821cd3ff7e534d0bea50f67d38976",
      "volume24hApprox": "12345",
      "swapCount24h": 12,
      "tvlUsdApprox": "1234.56"
    }
  ]
}
```

---

## 5. Frontend env (native DEX)

Prefer `frontend/.env.example`. Commonly used:

| Env var | Purpose |
|---------|---------|
| `REACT_APP_BOING_NATIVE_AMM_POOL` | Override native CP pool `AccountId`. |
| `REACT_APP_BOING_NATIVE_VM_DEX_FACTORY` | Factory module id. |
| `REACT_APP_BOING_NATIVE_VM_SWAP_ROUTER` | Router module id. |
| `REACT_APP_BOING_NATIVE_VM_LIQUIDITY_LOCKER` | Locker module id. |
| `REACT_APP_BOING_NATIVE_DEX_LEDGER_ROUTER_V2` / `_V3` | Ledger router ids. |
| `REACT_APP_BOING_NATIVE_AMM_LP_VAULT` / `_LP_SHARE_TOKEN` | Vault / share token. |
| `REACT_APP_BOING_L1_DEX_DOCS_URL` | Optional public URL for this documentation (in-app banners). |
| `REACT_APP_BOING_EXPLORER_BASE_URL` | Optional HTTPS explorer base. |
| `REACT_APP_BOING_NATIVE_VM_DEX_UI` | `1` when factory/router UI is fully wired. |
| `REACT_APP_BOING_NATIVE_DEX_INDEXER_STATS_URL` | HTTPS JSON merged into Pools + stats strip. |
| `REACT_APP_BOING_NATIVE_DEX_DIRECTORY_BASE_URL` | Worker origin for D1 directory merge. |
| `REACT_APP_BOING_NATIVE_DEX_REGISTER_LOG_FROM_BLOCK` | Inclusive from-block for factory `register_pair` logs. |

Discovery-specific flags: [native-dex-discovery.md](./native-dex-discovery.md).

**Pages / Worker (not `REACT_APP_*`):** `NATIVE_DEX_INDEXER_KV`, `BOING_TESTNET_RPC_URL`, `NATIVE_DEX_INDEXER_API_DISABLE`, etc.

---

## 6. Related repositories

- **Boing node / VM / SDK:** [boing.network](https://github.com/Boing-Network/boing.network)
- **Partner backlog:** [HANDOFF-DEPENDENT-PROJECTS.md](https://github.com/Boing-Network/boing.network/blob/main/docs/HANDOFF-DEPENDENT-PROJECTS.md)
- **RPC URLs / chain IDs:** [THREE-CODEBASE-ALIGNMENT.md](https://github.com/Boing-Network/boing.network/blob/main/docs/THREE-CODEBASE-ALIGNMENT.md)
- **Canonical testnet pool:** [OPS-CANONICAL-TESTNET-NATIVE-AMM-POOL.md](https://github.com/Boing-Network/boing.network/blob/main/docs/OPS-CANONICAL-TESTNET-NATIVE-AMM-POOL.md)

This repo consumes **`@boing-network/boing-sdk`** via `file:../boing.network/boing-sdk` (keep that checkout at **0.5.24 or newer** for the list-RPC helpers; the current published version is **0.5.38**). External apps should `npm i @boing-network/boing-sdk` — not unscoped `boing-sdk`.

## Mainnet beta rails (chain 6914)

`frontend/src/services/mainnetBetaRails.js` is dormant on testnet. In a mainnet build (`REACT_APP_BOING_CHAIN_ID=6914`):

- swaps and add-liquidity only run against pool **v12** (100 bps on-chain fee cap) with the keyless fee admin (`NOFEEADMIN…01`) and a 30 bps fee; anything else is refused before the wallet prompt;
- each token needs an entry in `REACT_APP_MAINNET_BETA_CAPS_JSON` (`maxSwapIn`, `maxPoolReserve`, raw units); tokens without one are refused;
- multihop routes are off.

The node commits a QA registry at genesis that blocks deploying pool templates v1–v11 and the v1 directory and create-and-seed factory (canonical pools come from the v2 pool factory, and the v2 directory accepts only that factory), and the SDK exports the same check as `assertMainnetBetaPool`. Show `MAINNET_BETA_LABEL` ("Mainnet beta: limits apply") on every DEX surface and publish the cap values on the beta page.
