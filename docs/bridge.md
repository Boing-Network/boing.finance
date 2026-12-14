# Bridge

**Today:** the [Bridge](https://boing.finance/bridge) page has two modes — **Other chains (LI.FI)** (live) and **Boing ↔ Base** (native path, testnet code shipped, not activated until operators deploy). Boing L1 (6913) is not a LI.FI network.

**Native path:** inventory-free Boing ↔ Base with validator ⌈2W/3⌉ stake attestation and a **0.5%** fee. See [Native Boing ↔ Base bridge](#native-boing--base-bridge-testnet-code-shipped).

## LI.FI (other chains, live)

> 👋 **Everyday users:** [Bridge](https://boing.finance/bridge) moves tokens between every **LI.FI** network (EVM, Solana, Bitcoin, Sui, Tron). Boing does **not** hold bridge inventory.  
> 🛠️ **Developers:** chains/tokens/status come straight from `https://li.quest/v1`; quotes go through `GET /api/aggregator/lifi/quote`.  
> 🛰️ **Operators:** register integrator `boing.finance` on [LI.FI Partner Portal](https://portal.li.fi/) and set the fee wallet.

*Last reviewed: November 2026.*

## What shipped

- **Chains:** `GET /v1/chains?chainTypes=EVM,SVM,UTXO,MVM,TVM` (every mainnet LI.FI chain, about 70), cached 6 h in memory + localStorage. Both selectors list them all; on the sending side chains without an app wallet (Bitcoin, Sui, Tron, Zcash) say *Receive only*.
- **Tokens:** `GET /v1/tokens?chains=<id>` per chain (thousands on large chains), cached 6 h (compact form, last 4 chains in localStorage). Search by symbol, name or address; when the list has no exact match the modal asks `GET /v1/token` (finds tokens outside the default list, e.g. BONK on Solana). The list is windowed (`components/bridge/VirtualList.jsx`), logos come from LI.FI.
- **Select Token tabs:** *My Tokens* = balances (EVM: `GET /v1/wallets/{address}/balances`; Solana: RPC `getParsedTokenAccountsByOwner`), *Popular* = full LI.FI list (gas token and major coins first), *Custom* = imported tokens, *Import* = paste an address, validated with `GET /v1/token`. Footer shows the selected network.
- **Quotes:** `GET /v1/quote` (one ready-to-sign step) with slippage (0.1 / 0.5 / 1 / 3 %), `toAddress` for other chain types. Preview quotes before a wallet is connected use throwaway addresses; execution always re-quotes with the real sender and recipient.
- **Execution:** EVM: switch / add the network (from LI.FI `metamask` data) → exact-amount ERC-20 approval only if the allowance is short (USDT on Ethereum is reset to 0 first) → send `transactionRequest`. Solana: sign the LI.FI versioned transaction (Phantom `signAndSendTransaction`, else sign + send via RPC).
- **Status:** `GET /v1/status` every 12 s until `DONE` / `FAILED` (partial and refunded explained); recent transfers persist in localStorage. Errors are mapped to plain sentences (`utils/lifiCore.js` `explainLifiError`).
- **0.5%** platform fee on cross-chain quotes (`fee=0.005`, integrator `boing.finance`).
- Deep link to Jumper/LI.FI under *Route details*.
- **No** native `CrossChainBridge` deploy, relayer, or destination inventory. No LI.FI SDK (plain REST keeps the bundle small).

Boing L1 (6913) is not a LI.FI network.

## LI.FI limits

| Endpoint | Without API key | With the Worker's key |
|----------|-----------------|------------------------|
| `/quote`, `/advanced/routes` | 75 requests / 2 h per IP | 100 req/min (12,000 / 2 h) shared across users |
| `/chains`, `/tokens`, `/token`, `/status`, `/wallets` | 100 requests / min per IP | — (called from the browser) |

So quotes go through the Worker (key server-side, never in the browser) and fall back to direct LI.FI only if the Worker is down. Wallet balances (`/wallets/…/balances`) cover EVM addresses only.

## Fees

| Fee | Who | How |
|-----|-----|-----|
| 0.5% platform | Boing | LI.FI integrator `fee` on cross-chain quotes |
| Gas | User | Source-chain tx |
| Route / bridge / DEX | Third party | Included in the LI.FI quote |

LI.FI takes the integrator cut from the **sending** token and pays the wallet configured for this integrator in the Partner Portal (FeeForwarder on supported chains). Passing `fee` without portal registration may still quote, but **payouts will not land in Nico’s wallet**.

The Swap page trades only on Boing native pools and does not use LI.FI.

## What Nico must set

Live values stay **out of git**. Set them on Cloudflare (and optionally GitHub Actions so CI can sync):

1. Log in at [portal.li.fi](https://portal.li.fi/) and register integrator **`boing.finance`**.
2. Paste the EVM / Solana / Bitcoin fee wallets in the portal (LI.FI pays those wallets; Sol/BTC are direct payout, no inventory).
3. Worker secrets (`cd backend`):

```bash
printf '%s' "$LIFI_API_KEY" | wrangler secret put LIFI_API_KEY --env production
printf '%s' "$LIFI_FEE_RECIPIENT" | wrangler secret put LIFI_FEE_RECIPIENT --env production
printf '%s' "$LIFI_FEE_RECIPIENT_SOL" | wrangler secret put LIFI_FEE_RECIPIENT_SOL --env production
printf '%s' "$LIFI_FEE_RECIPIENT_BTC" | wrangler secret put LIFI_FEE_RECIPIENT_BTC --env production
```

4. Optional GitHub Actions secrets with the same names — `deploy-backend.yml` copies them to the Worker on production deploys.
5. Optional Pages overlay `REACT_APP_LIFI_FEE_RECIPIENT` (build-time). The Bridge UI also reads `/api/aggregator/bridge-config` at runtime.

**No bridge inventory.** Fee wallets only receive payouts.

## API

- `GET /api/aggregator/lifi/quote?fromChain=&toChain=&fromToken=&toToken=&fromAmount=&fromAddress=[&toAddress=&slippage=&order=]` — any LI.FI chain id or key; returns `{ success: true, data: <LI.FI step> }` or `{ success: false, lifi: true, status, error: <LI.FI error body> }`
- `GET /api/aggregator/bridge-config` — fee bps, recipient if configured
- `GET /api/bridge/status` — aggregator mode, not a proprietary uptime probe

## Native Boing ↔ Base bridge (testnet code shipped)

**Not live on public testnet until operators deploy; Boing activates it at block 300,000 (testnet-v0.1.36).** Inventory-free lock/mint · **0.5% per chain** (about 1% Boing → Base, 0.5% Base → Boing, about 1.5% for a round trip) · Base-first · claims need **⌈2n/3⌉** of the counting validators' registered attestor keys, within Boing's per-claim and per-day caps.

| Piece | Location | Status |
|-------|----------|--------|
| Base Sepolia vault + bBOING | `contracts/bridge/` (Foundry) | Code + 27 tests in CI; owner = timelock (24 h) controlled by a Safe; **keys = Nico** |
| Deploy | `scripts/bridge/deploy-base-sepolia.sh` (Foundry keystore, dry run by default) | Manual |
| Attestor / relayer | `scripts/bridge/attest-relayer.mjs` (`check`, `once`, `run`, `--dry-run`) | Working; tested end to end against a local node + anvil |
| Smoke lock | `scripts/bridge/smoke-lock.mjs` | For testing after activation |
| Boing protocol txs | `boing.network` `BridgeLockToBase` (41) / `BridgeClaimFromBase` (42) / `BridgeSetAttestor` (50) | Testnet from block 300,000 (testnet-v0.1.36 preset) |
| Finance UI | `/bridge` → **Boing ↔ Base** tab | Explains the flow; does not send locks/burns yet |

### Flows

1. **Boing → Base:** user locks native BOING on Boing (0.5% to the Boing treasury, the rest escrowed) → the relayer waits for Boing finality, the attestors ECDSA-sign the vault's `mintDigest` → `mintWithAttestation` mints **bBOING** (the vault takes its own 0.5%).
2. **Base → Boing:** user `burnToBoing` → the relayer waits for a `finalized` Base block, checks the burn id, the validators Ed25519-sign the burn digest → `BridgeClaimFromBase` unlocks the burn's `netAmount` from escrow.

No Boing-held market inventory. bBOING `totalSupply()` always equals the Boing escrow balance.

### Vault safety controls

- **Pause:** a `guardian` key (or the owner) can `pause()`; only the owner can `unpause()`. Paused = no mints, no burns.
- **Two-step ownership:** `transferOwnership` then `acceptOwnership` from the new owner.
- **Timelocked owner (2026-12 hardening):** the deploy hands the vault to an OpenZeppelin `TimelockController` (24 h on testnet) whose only proposer and executor is a Safe. Swapping attestors, raising caps, changing the fee and unpausing all wait out the delay in public; the guardian can cancel a scheduled action. A mainnet vault refuses to mint unless its owner is a timelock with at least 48 h.
- **Per-transfer cap both ways:** `maxPerMint` also caps each burn, so nobody can burn more than Boing's per-claim limit allows (testnet 10,000 BOING) and get stuck.
- **Canonical signatures:** high-`s` ECDSA signatures are refused.
- **Chain pairing fixed at deploy:** the constructor refuses a `localChainId` other than the chain it runs on, and mirrors Boing's pairing (6914 ↔ Base 8453 only, every other Boing chain ↔ Base Sepolia only). `boingChainId` is immutable, so the mainnet cap rule can't be switched off later.
- **Attestor set:** at most 256 (the quorum bitmap width); a deactivated attestor can't sign; ⌈2/3⌉ of vault stake is required.

### What Nico must run

Step by step, with every command: [bridge-deploy-runbook.md](bridge-deploy-runbook.md). In short: create keys in Foundry's keystore → `forge test` → dry-run then `--broadcast` the deploy → `attest-relayer.mjs check` / `once --dry-run` → run it as a service → set the Pages env → at block 300,000, register the claim attestor key from the validator (`boing bridge set-attestor`).

See also: network `docs/BOING-BASE-BRIDGE.md` and the project pack `docs/boing-base-bridge-implementation.md`.

### Mainnet beta caps (Base vault)

`BoingBridgeVault.setMintCaps(maxTotalSupply, maxPerMint)` bounds bBOING minting. A vault whose `boingChainId` is **6914** refuses every mint (`MainnetCapsUnset`) until both caps are non-zero: with a single Boing validator, one attestation key can sign a mint, so the cap is the most that a leaked key can create. Testnet vaults keep `0` (uncapped). The Boing node also keeps `BOING_BRIDGE_ACTIVATION_HEIGHT` refused on chain 6914 during the beta, so the bridge stays off at launch and is enabled in a later release once the capped vault is deployed. See boing.network `docs/MAINNET-BETA-LAUNCH-RUNBOOK.md`.

### Before mainnet: gathering signatures from several machines

Today `attest-relayer.mjs` signs only with the keys loaded on its own machine. That works while one anchor signs Boing claims and one vault attestor signs Base mints. With two or more anchors or vault attestors, no single relayer reaches ⌈2n/3⌉ unless one machine holds every key, which defeats having several. Mainnet needs this before more than one attestor is registered (bridge re-audit 2026-12-13, note 1).

Planned design (not built yet):

1. **Each attestor runs its own relayer in sign-only mode.** It watches the same locks and burns, runs every existing check (local Boing node, Base finality, the independent `BASE_VERIFY_RPCS` cross-check, caps) and signs only what it verified itself.
2. **Signatures go to a shared, untrusted mailbox.** Each relayer posts `{direction, digest, attester, signature}` to a small append-only store (a Worker with D1 is enough on the free tier). The store needs no trust: anyone reading it re-verifies every signature against the on-chain attestor set and the digest it recomputed from chain data.
3. **One submitter assembles and sends.** A relayer in submit mode collects signatures for a digest, drops invalid or duplicate ones, and submits `mintWithAttestation` or `BridgeClaimFromBase` once it has a quorum. Any attestor can act as the submitter; if two submit, the second fails harmlessly on `AlreadyConsumed`.
4. **Stuck items stay fail-closed.** An item without a quorum is retried and reported, and never blocks the other direction.

Until this ships, keep exactly one Boing anchor attestor and one vault attestor on testnet.

