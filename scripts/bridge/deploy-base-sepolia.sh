#!/usr/bin/env bash
# Deploy BridgedBoing + BoingBridgeVault to Base Sepolia (84532). See docs/bridge-deploy-runbook.md.
#
# The key stays in Foundry's encrypted keystore; this script never reads it:
#   cast wallet import boing-bridge-deployer --interactive
#
#   export BASE_SEPOLIA_RPC=https://sepolia.base.org
#   export DEPLOYER=0x...                 # address of the keystore account
#   export FEE_RECIPIENT=0x...
#   export VALIDATOR_SIGNERS=0x...        # optional: attestor address(es), comma-separated
#   export VALIDATOR_STAKES=100           # optional: same count as VALIDATOR_SIGNERS
#   export GUARDIAN=0x...                 # optional: key allowed to pause and to cancel scheduled owner actions
#   export SAFE=0x...                     # required: your Safe on Base Sepolia (owns the vault via a 24 h timelock)
#   ./scripts/bridge/deploy-base-sepolia.sh            # dry run (simulates, sends nothing)
#   ./scripts/bridge/deploy-base-sepolia.sh --broadcast  # real deploy
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../contracts/bridge" && pwd)"
cd "$ROOT"

: "${BASE_SEPOLIA_RPC:?set BASE_SEPOLIA_RPC}"
: "${FEE_RECIPIENT:?set FEE_RECIPIENT (EVM fee wallet)}"
: "${DEPLOYER:?set DEPLOYER (address of the keystore account)}"
if [ -z "${SAFE:-}" ] && [ "${ALLOW_DEPLOYER_OWNER:-}" != "1" ]; then
  echo "Set SAFE to your Safe's address on Base Sepolia (it owns the vault through the timelock)." >&2
  exit 1
fi
ACCOUNT="${KEYSTORE_ACCOUNT:-boing-bridge-deployer}"
export BOING_CHAIN_ID="${BOING_CHAIN_ID:-6913}"
export BRIDGE_FEE_BPS="${BRIDGE_FEE_BPS:-50}"

CHAIN="$(cast chain-id --rpc-url "$BASE_SEPOLIA_RPC")"
if [ "$CHAIN" != "84532" ]; then
  echo "RPC reports chain $CHAIN, expected Base Sepolia 84532. Stopping." >&2
  exit 1
fi

BROADCAST=()
if [ "${1:-}" = "--broadcast" ]; then
  BROADCAST=(--broadcast)
  echo "Deploying to Base Sepolia from $DEPLOYER (keystore account '$ACCOUNT') …"
else
  echo "DRY RUN (nothing is sent). Re-run with --broadcast to deploy."
fi

forge test
forge script script/DeployBaseSepolia.s.sol:DeployBaseSepolia \
  --rpc-url "$BASE_SEPOLIA_RPC" \
  --account "$ACCOUNT" \
  --sender "$DEPLOYER" \
  "${BROADCAST[@]}" \
  -vv

if [ ${#BROADCAST[@]} -gt 0 ]; then
  echo
  echo "Next (runbook steps 6-8):"
  echo "  - Note BridgedBoing, BoingBridgeVault and the deploy block from broadcast/DeployBaseSepolia.s.sol/84532/run-latest.json"
  echo "  - cd ../../scripts/bridge && node attest-relayer.mjs check"
fi
