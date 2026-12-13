# Boing ↔ Base bridge: Base Sepolia deploy runbook

For the operator (Nico). Every step that signs runs on your own machine with your own keys. Nothing
here asks you to paste a key anywhere: keys live in Foundry's encrypted keystore or in `chmod 600`
files that only the relayer reads.

*Written 2026-12-13. Contracts: `contracts/bridge/`. Relayer: `scripts/bridge/`. Protocol side:
boing.network `docs/BOING-BASE-BRIDGE.md`.*

## What you end up with

| Piece | Where | Who holds the key |
|-------|-------|-------------------|
| `BridgedBoing` (bBOING) + `BoingBridgeVault` | Base Sepolia (84532) | Deployer = vault owner (keystore) |
| Attestor secp256k1 key, registered on the vault | Relayer host | Relayer (keystore + password file) |
| Boing validator Ed25519 key (signs claims) | Relayer host, next to the validator | Relayer (key file) |
| Guardian key (may pause, can't unpause) | Optional, anywhere | You |
| Relayer process | Same server as the testnet validator | — |

## Order of operations

1. Steps 1–8 below (deploy and dry-run the relayer) can happen any time. They touch only Base Sepolia.
2. **Activation on Boing is a separate, later step** (step 9). It needs a node release that contains
   the bridge quorum fix (boing.network PR "bridge: claim quorum = consensus validator set") and a
   pinned activation height, like the 260,000 upgrade. Do not set `BOING_BRIDGE_ACTIVATION_HEIGHT`
   by hand on the live testnet: today's nodes would refuse every claim (the anchor validator has no
   bonded stake) and would let anyone who bonds 2/3 of stake sign claims.
3. Wait until after the anchor key rotation at block 225,000 before step 7, so the relayer gets the
   new anchor key, not the retiring one.

## 0. Tools

- [Foundry](https://book.getfoundry.sh/getting-started/installation) (`forge`, `cast`). On Windows use
  Git Bash or WSL; every command below is bash.
- Node.js 20 or newer.
- A Base Sepolia RPC URL. The public `https://sepolia.base.org` works for a deploy; for the relayer an
  Alchemy / Infura / QuickNode Base Sepolia URL is steadier (it polls `eth_getLogs`).
- For the relayer, a **second, independent** Base Sepolia RPC from another provider (`BASE_VERIFY_RPCS`).
  The relayer signs Boing escrow unlocks for the burns Base reports, so it confirms every burn on that
  second provider first. Without one (and without your own Base node) it signs no claims.
- About 0.02 Base Sepolia ETH for the deployer and 0.01 for the attestor (it pays gas for mints). Any
  Base Sepolia faucet works.

## 1. Create the keys (on your machine)

```bash
# Deployer / vault owner. Prints an address and a key: import it, then clear your terminal.
cast wallet new
cast wallet import boing-bridge-deployer --interactive   # paste the key, choose a password

# Attestor (signs Base mints). Same thing, different name.
cast wallet new
cast wallet import boing-bridge-attestor --interactive

# Optional guardian (can pause the vault in an incident).
cast wallet new
cast wallet import boing-bridge-guardian --interactive

cast wallet list   # shows the three accounts; addresses: cast wallet address --account <name>
```

Fund the deployer and the attestor addresses from a Base Sepolia faucet.

## 2. Test the contracts

```bash
cd contracts/bridge
forge test            # 21 tests, all should pass
```

## 3. Dry-run the deploy

```bash
export BASE_SEPOLIA_RPC=https://sepolia.base.org
export DEPLOYER=$(cast wallet address --account boing-bridge-deployer)
export FEE_RECIPIENT=0x...            # EVM wallet that receives the 0.5% bBOING fee
export VALIDATOR_SIGNERS=$(cast wallet address --account boing-bridge-attestor)
export VALIDATOR_STAKES=100           # one attestor holds all vault stake on testnet
export GUARDIAN=$(cast wallet address --account boing-bridge-guardian)   # or leave unset

./scripts/bridge/deploy-base-sepolia.sh        # simulates; asks for the keystore password; sends nothing
```

The dry run checks the RPC is chain 84532, runs `forge test`, and prints the addresses it would deploy.

## 4. Deploy

```bash
./scripts/bridge/deploy-base-sepolia.sh --broadcast
```

One run deploys bBOING and the vault, wires them (`setVault`), registers the attestor with
`replaceValidatorSet`, and sets the guardian. Write down from the log, or from
`contracts/bridge/broadcast/DeployBaseSepolia.s.sol/84532/run-latest.json`:

- `BridgedBoing` address
- `BoingBridgeVault` address
- the block number of the deploy (`BASE_START_BLOCK` for the relayer)

Optional, verify on Basescan: `forge verify-contract <address> src/BoingBridgeVault.sol:BoingBridgeVault --chain base-sepolia --etherscan-api-key $BASESCAN_API_KEY --constructor-args $(cast abi-encode "constructor(address,address,uint64,uint64,uint16)" <token> $FEE_RECIPIENT 6913 84532 50)`.

## 5. Check the vault on chain

```bash
V=0x...   # vault
cast call $V "owner()(address)"        --rpc-url $BASE_SEPOLIA_RPC
cast call $V "boingChainId()(uint64)"  --rpc-url $BASE_SEPOLIA_RPC   # 6913
cast call $V "totalStake()(uint256)"   --rpc-url $BASE_SEPOLIA_RPC   # 100
cast call $V "paused()(bool)"          --rpc-url $BASE_SEPOLIA_RPC   # false
```

## 6. Set up the relayer (on the validator's server)

```bash
cd scripts/bridge
npm ci
mkdir -p ~/.boing-bridge && chmod 700 ~/.boing-bridge
# Attestor keystore password, one line, no trailing spaces:
read -rs PW && printf '%s\n' "$PW" > ~/.boing-bridge/attestor.password && unset PW
# The validator's Ed25519 key (the same 32-byte hex the node uses as BOING_VALIDATOR_KEY):
cp /path/to/validator.key ~/.boing-bridge/validator-ed25519.key
chmod 600 ~/.boing-bridge/*
cp relayer.env.example relayer.env    # fill in BRIDGE_VAULT, BASE_RPC, BASE_VERIFY_RPCS, BASE_START_BLOCK, key paths
```

Copy the attestor keystore file (`~/.foundry/keystores/boing-bridge-attestor`) to the server if you
created it elsewhere. The Boing claim fee comes from the validator account unless you set
`BOING_SUBMITTER_SECRET_FILE` to a separate funded testnet account (recommended: the validator
account may hold no BOING).

## 7. Check and dry-run the relayer

```bash
set -a; . ./relayer.env; set +a
node attest-relayer.mjs check            # validates chain ids, vault, attestors, balances; signs nothing
node attest-relayer.mjs once --dry-run   # finds work and prints what it would sign; sends nothing
```

`check` should show the attestor registered with stake 100, the validator key "in the consensus
validator set", and `claim quorum: 1 of 1`. Before activation it warns that the bridge is off; that
is expected.

## 8. Run it as a service

```bash
node attest-relayer.mjs run    # under systemd, pm2 or NSSM (Windows); restarts are safe
```

It keeps cursors in `relayer-state.json`, re-checks "already minted / already claimed" on chain before
every signature, waits for Boing finality and Base `finalized` blocks, and backs off on errors.
Set `MAX_MINT_AMOUNT` / `MAX_CLAIM_AMOUNT` to refuse large transfers automatically during testing.

## 9. Activate on Boing (later, separate release)

Needs the node release with the quorum fix. Then pin the testnet activation height in the network
preset (like `docs/TESTNET-UPGRADE-260000.md`), so every node agrees without hand-set env vars. Until
that height, locks and claims are refused and the relayer idles.

## 10. Wire the Finance UI

Set on Cloudflare Pages (testnet only), then rebuild:

```
REACT_APP_BOING_BASE_BRIDGE_VAULT=<vault>
REACT_APP_BRIDGED_BOING_TOKEN=<BridgedBoing>
```

The Boing ↔ Base tab currently explains the flow; it does not yet send locks or burns itself.

## 11. Smoke test (after activation)

```bash
# Lock 1 BOING from a throwaway faucet-funded testnet account:
BOING_SECRET_FILE=~/.boing-bridge/test-account.key node smoke-lock.mjs 1 0xYourBaseSepoliaAddress
# The relayer mints ≈0.990 bBOING (0.5% Boing fee, then 0.5% vault fee).

# Burn it back to a Boing account (32-byte hex):
cast send $V "burnToBoing(uint256,bytes32)" <amount-in-wei> 0x<boing-account> \
  --account <your-test-wallet> --rpc-url $BASE_SEPOLIA_RPC
# Once the Base block is finalized (~15–20 min), the relayer sends BridgeClaimFromBase.
```

Invariant to watch: bBOING `totalSupply()` equals the Boing escrow balance
(`0x7a62e6f23267b1c99bad1c77f280ceb4b6b606ffdaf8094b0790d456326b6379`).

## Incident: pause

```bash
cast send $V "pause()"   --account boing-bridge-guardian --rpc-url $BASE_SEPOLIA_RPC   # stops mints and burns
cast send $V "unpause()" --account boing-bridge-deployer --rpc-url $BASE_SEPOLIA_RPC   # owner only
```

To replace a leaked attestor: `replaceValidatorSet([new],[100])` from the owner, then update the
relayer keystore.

## Before any mainnet vault

- Owner should be a multisig (two-step `transferOwnership` → `acceptOwnership` from the Safe).
- `setMintCaps(maxTotalSupply, maxPerMint)` is required: a 6914 vault refuses to mint without caps.
- More than one independent attestor on both sides; the vault stake mirror must follow the Boing
  validator set.
- Base mainnet deploy needs its own script (this one refuses any chain but 84532).
