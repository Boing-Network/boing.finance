# Boing â†” Base bridge: Base Sepolia deploy runbook

For the operator (Nico). Every step that signs runs on your own machine with your own keys. Nothing
here asks you to paste a key anywhere: keys live in Foundry's encrypted keystore or in `chmod 600`
files that only the relayer reads.

*Written 2026-12-13, updated 2026-12-14 for the bridge hardening (timelocked Safe owner, separate
claim attestor key, chain-side claim caps). Contracts: `contracts/bridge/`. Relayer: `scripts/bridge/`. Protocol side:
boing.network `docs/BOING-BASE-BRIDGE.md`.*

## What you end up with

| Piece | Where | Who holds the key |
|-------|-------|-------------------|
| `BridgedBoing` (bBOING) + `BoingBridgeVault` | Base Sepolia (84532) | Owner = a `TimelockController` (24 h delay) |
| Safe (2-of-3 suggested) | Base Sepolia | The only proposer and executor on the timelock: three keys of yours on separate devices |
| Deployer key | Your machine | Used once for the deploy, keeps no role afterwards |
| Attestor secp256k1 key, registered on the vault | Relayer host | Relayer (keystore + password file) |
| Claim attestor Ed25519 key, registered on Boing with `BridgeSetAttestor` | Relayer host | Relayer (key file). **Not** the validator's consensus key |
| Guardian key (may pause at once, and cancel a scheduled owner action; can't unpause) | Anywhere | You |
| Relayer process | Same server as the testnet validator | â€” |

## Order of operations

1. Steps 1â€“8 below (deploy and dry-run the relayer) can happen any time. They touch only Base Sepolia.
2. **Activation on Boing** is pinned at block **300,000** by boing.network testnet-v0.1.36 (step 9).
   Do not set `BOING_BRIDGE_ACTIVATION_HEIGHT` by hand: a testnet node refuses a value different from
   the pinned one.
3. The claim attestor key can only be registered once the bridge is active (from block 300,000), so
   step 6b happens then, before the relayer signs its first claim.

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

# Guardian (can pause the vault and cancel a scheduled owner action in an incident).
cast wallet new
cast wallet import boing-bridge-guardian --interactive

cast wallet list   # shows the three accounts; addresses: cast wallet address --account <name>
```

Fund the deployer and the attestor addresses from a Base Sepolia faucet.

**Create the Safe** at [app.safe.global](https://app.safe.global) on Base Sepolia: 2-of-3, with three
owner keys of yours on separate devices (for example a hardware wallet, your desktop wallet, and an
offline backup). Losing one key then neither stops you nor lets anyone else act. You can change the
owners later from the Safe itself. Note its address for `SAFE`.

## 2. Test the contracts

```bash
cd contracts/bridge
forge test            # 27 tests, all should pass
```

## 3. Dry-run the deploy

```bash
export BASE_SEPOLIA_RPC=https://sepolia.base.org
export DEPLOYER=$(cast wallet address --account boing-bridge-deployer)
export FEE_RECIPIENT=0x...            # EVM wallet that receives the 0.5% bBOING fee
export VALIDATOR_SIGNERS=$(cast wallet address --account boing-bridge-attestor)
export VALIDATOR_STAKES=100           # one attestor holds all vault stake on testnet
export GUARDIAN=$(cast wallet address --account boing-bridge-guardian)
export SAFE=0x...                     # your Safe on Base Sepolia (it must already exist)
# Defaults, change only if you mean to:
# export OWNER_TIMELOCK_DELAY=86400               # 24 h
# export MAX_PER_MINT=10000000000000000000000     # 10,000 bBOING per mint and per burn (= Boing per-claim limit)
# export MAX_TOTAL_SUPPLY=250000000000000000000000 # 250,000 bBOING outstanding

./scripts/bridge/deploy-base-sepolia.sh        # simulates; asks for the keystore password; sends nothing
```

The dry run checks the RPC is chain 84532, runs `forge test`, and prints the addresses it would deploy.

## 4. Deploy

```bash
./scripts/bridge/deploy-base-sepolia.sh --broadcast
```

One run deploys bBOING and the vault, wires them (`setVault`), registers the attestor with
`replaceValidatorSet`, sets the guardian and the mint caps, then **hands the vault to a timelock**:
it deploys an OpenZeppelin `TimelockController`, has it accept ownership, raises its delay to 24 h,
gives your Safe the proposer, executor and canceller roles (and the guardian the canceller role), and
the deployer gives up every role. The script stops if any of that doesn't hold. Write down from the log, or from
`contracts/bridge/broadcast/DeployBaseSepolia.s.sol/84532/run-latest.json`:

- `BridgedBoing` address
- `BoingBridgeVault` address
- the timelock address (`timelock (owner)`)
- the block number of the deploy (`BASE_START_BLOCK` for the relayer)

Optional, verify on Basescan: `forge verify-contract <address> src/BoingBridgeVault.sol:BoingBridgeVault --chain base-sepolia --etherscan-api-key $BASESCAN_API_KEY --constructor-args $(cast abi-encode "constructor(address,address,uint64,uint64,uint16)" <token> $FEE_RECIPIENT 6913 84532 50)`.

## 5. Check the vault on chain

```bash
V=0x...   # vault
cast call $V "owner()(address)"        --rpc-url $BASE_SEPOLIA_RPC   # the timelock
cast call $V "ownerTimelockDelay()(uint256)" --rpc-url $BASE_SEPOLIA_RPC   # 86400
cast call $V "maxPerMint()(uint256)"   --rpc-url $BASE_SEPOLIA_RPC   # 10000e18
cast call $V "boingChainId()(uint64)"  --rpc-url $BASE_SEPOLIA_RPC   # 6913
cast call $V "totalStake()(uint256)"   --rpc-url $BASE_SEPOLIA_RPC   # 100
cast call $V "paused()(bool)"          --rpc-url $BASE_SEPOLIA_RPC   # false
```

## 5b. Owner actions go through the Safe and wait 24 h

Every owner function (`replaceValidatorSet`, `upsertValidator`, `setMintCaps`, `setFeeBps`,
`setFeeRecipient`, `setGuardian`, `unpause`, `transferOwnership`) is now two Safe transactions to the
**timelock**, a day apart. Anyone can watch the pending action on chain during the wait, and the guardian
(or the Safe) can cancel it.

```bash
T=0x...   # timelock
DATA=$(cast calldata "setMintCaps(uint256,uint256)" 250000000000000000000000 10000000000000000000000)
SALT=0x$(openssl rand -hex 32)
# 1. In the Safe (Transaction Builder â†’ custom data), to = $T, value 0, data =
cast calldata "schedule(address,uint256,bytes,bytes32,bytes32,uint256)" $V 0 $DATA 0x0000000000000000000000000000000000000000000000000000000000000000 $SALT 86400
# 2. After 24 h, the same with execute:
cast calldata "execute(address,uint256,bytes,bytes32,bytes32)" $V 0 $DATA 0x0000000000000000000000000000000000000000000000000000000000000000 $SALT
# Cancel during the wait (Safe or guardian): id = hashOperation(...) with the same arguments
cast call $T "hashOperation(address,uint256,bytes,bytes32,bytes32)(bytes32)" $V 0 $DATA 0x0000000000000000000000000000000000000000000000000000000000000000 $SALT --rpc-url $BASE_SEPOLIA_RPC
cast send $T "cancel(bytes32)" <id> --account boing-bridge-guardian --rpc-url $BASE_SEPOLIA_RPC
```

Keep `maxPerMint` at or below the Boing per-claim limit (testnet 10,000 BOING): the vault refuses
burns above `maxPerMint`, because Boing could never pay them out. A mainnet vault also refuses to
mint unless its owner is a timelock with at least a 48 h delay.

## 6. Set up the relayer (on the validator's server)

```bash
cd scripts/bridge
npm ci
mkdir -p ~/.boing-bridge && chmod 700 ~/.boing-bridge
# Attestor keystore password, one line, no trailing spaces:
read -rs PW && printf '%s\n' "$PW" > ~/.boing-bridge/attestor.password && unset PW
# A NEW Ed25519 claim attestor key (never the validator's consensus key; the relayer refuses that):
node attest-relayer.mjs new-attestor-key ~/.boing-bridge/attestor-ed25519.key   # prints its public key
chmod 600 ~/.boing-bridge/*
cp relayer.env.example relayer.env    # fill in BRIDGE_VAULT, BASE_RPC, BASE_VERIFY_RPCS, BASE_START_BLOCK, key paths
```

Copy the attestor keystore file (`~/.foundry/keystores/boing-bridge-attestor`) to the server if you
created it elsewhere. The Boing claim fee comes from the attestor key's account: send it a few BOING
from the faucet, or set `BOING_SUBMITTER_SECRET_FILE` to a separate funded testnet account.

## 6b. Register the claim attestor key (from block 300,000)

Once the bridge is active, send one `BridgeSetAttestor` from the validator (the anchor), signed with
its consensus key on the validator machine. The key file never leaves it:

```bash
boing --rpc-url http://127.0.0.1:8545/ bridge set-attestor \
  --attestor 0x<public key printed above> --secret-file /path/to/validator.key
boing --rpc-url http://127.0.0.1:8545/ bridge status   # claim_quorum.attestors[].registered = true
```

From the next block only that key signs the anchor's claims; the consensus key no longer counts. To
rotate (for example if the relayer host is compromised), generate a new key and run `set-attestor`
again; to go back to the default, pass the validator's own public key.

## 7. Check and dry-run the relayer

```bash
set -a; . ./relayer.env; set +a
node attest-relayer.mjs check            # validates chain ids, vault, attestors, balances; signs nothing
node attest-relayer.mjs once --dry-run   # finds work and prints what it would sign; sends nothing
```

`check` should show the vault owner as a timelock with an 86400 s delay, the ECDSA attestor
registered with stake 100, the Ed25519 attestor "signs claims for validator 0x55bcâ€¦", the Boing claim
limits (10,000 per claim, 50,000 per UTC day), and `claim quorum: 1 of 1`. Before block 300,000 it
warns that the bridge is off and that the attestor isn't registered yet; that is expected.

## 8. Run it as a service

```bash
node attest-relayer.mjs run    # under systemd, pm2 or NSSM (Windows); restarts are safe
```

It keeps cursors in `relayer-state.json`, re-checks "already minted / already claimed" on chain before
every signature, waits for Boing finality and Base `finalized` blocks, and backs off on errors.
Set `MAX_MINT_AMOUNT` / `MAX_CLAIM_AMOUNT` to refuse large transfers automatically during testing.
Boing itself refuses claims above 10,000 BOING or past 50,000 BOING in one UTC day (block time). The
relayer sets aside a burn above the per-claim limit for review, and waits for the next UTC day when
the daily limit is used up.

## 9. Activate on Boing (testnet-v0.1.36, block 300,000)

boing.network testnet-v0.1.36 pins the testnet bridge at block 300,000, with the claim caps and
attestor keys. Every validator must run v0.1.36 before 260,000 and every node before 300,000. Until
300,000, locks, claims and `BridgeSetAttestor` are refused and the relayer idles.

## 10. Wire the Finance UI

Set on Cloudflare Pages (testnet only), then rebuild:

```
REACT_APP_BOING_BASE_BRIDGE_VAULT=<vault>
REACT_APP_BRIDGED_BOING_TOKEN=<BridgedBoing>
```

The Boing â†” Base tab currently explains the flow; it does not yet send locks or burns itself.

## 11. Smoke test (after activation)

```bash
# Lock 1 BOING from a throwaway faucet-funded testnet account:
BOING_SECRET_FILE=~/.boing-bridge/test-account.key node smoke-lock.mjs 1 0xYourBaseSepoliaAddress
# The relayer mints â‰ˆ0.990 bBOING (0.5% Boing fee, then 0.5% vault fee).

# Burn it back to a Boing account (32-byte hex):
cast send $V "burnToBoing(uint256,bytes32)" <amount-in-wei> 0x<boing-account> \
  --account <your-test-wallet> --rpc-url $BASE_SEPOLIA_RPC
# Once the Base block is finalized (~15â€“20 min), the relayer sends BridgeClaimFromBase.
```

Invariant to watch: bBOING `totalSupply()` equals the Boing escrow balance
(`0x7a62e6f23267b1c99bad1c77f280ceb4b6b606ffdaf8094b0790d456326b6379`).

## Incident: pause

```bash
cast send $V "pause()"   --account boing-bridge-guardian --rpc-url $BASE_SEPOLIA_RPC   # stops mints and burns
# unpause is an owner action: schedule it from the Safe through the timelock (step 5b), 24 h wait
```

The guardian can also cancel any scheduled owner action during its wait (step 5b), for example an
attestor swap you didn't make.

To replace a leaked vault attestor: schedule `replaceValidatorSet([new],[100])` from the Safe, then
update the relayer keystore. To replace a leaked claim attestor: `boing bridge set-attestor` with a
new key from the validator (step 6b); it takes effect from the next Boing block. Until then the Boing
claim caps bound what the old key can unlock.

## Before any mainnet vault

- Owner must be a timelock with at least a 48 h delay (a 6914 vault refuses to mint otherwise), with
  a Safe as proposer; use `BridgeOwnerHandover` as the Sepolia script does.
- `setMintCaps(maxTotalSupply, maxPerMint)` is required: a 6914 vault refuses to mint without caps.
  Keep `maxPerMint` at or below the Boing mainnet per-claim limit (25,000 BOING).
- More than one independent attestor on both sides; the vault stake mirror must follow the Boing
  validator set.
- Base mainnet deploy needs its own script (this one refuses any chain but 84532).

## Relayer checkpoint checks

Configure distinct provider hosts operated independently. With BASE_FINALITY=finalized the scanner waits for the lowest finalized height across the primary and every verifier. Before advancing it checks the full block hashes at the cursor and common head, then compares the ordered burn logs for each range, including empty ranges. Set BASE_LOG_CHUNK within the smallest provider range limit. If a provider regresses, times out or disagrees, check the provider before resuming. Preserve the cursor. Do not lower the finality setting. Each claim still requires matching receipts, recorded burns and sufficient registered claim keys at an active height. Boing locks require an explicit finalized height.

Optional MAX_MINT_EXECUTION_WEI limits each mint's execution gas cost in wei using the estimated gas plus 20% headroom and the EIP-1559 maximum fee. Allow separately for L1 data fees. A missing fee quote or one above the limit delays the mint for retry.
