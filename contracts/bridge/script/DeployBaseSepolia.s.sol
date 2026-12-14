// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {BridgedBoing} from "../src/BridgedBoing.sol";
import {BoingBridgeVault} from "../src/BoingBridgeVault.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {BridgeOwnerHandover} from "./BridgeOwnerHandover.sol";

/// @notice Deploy BridgedBoing + BoingBridgeVault on Base Sepolia, wire them, seed the attestor
/// set, mint caps and pause guardian, then hand ownership to a timelock that only your Safe
/// controls (bridge hardening 2026-12), all in one run.
/// @dev The signing key never goes in an env var. Import it once into Foundry's encrypted keystore
/// (`cast wallet import boing-bridge-deployer --interactive`) and pass `--account` (or `--ledger`):
///
///   export FEE_RECIPIENT=0x...                 # EVM wallet that receives bBOING fees
///   export BOING_CHAIN_ID=6913                 # optional, default 6913
///   export VALIDATOR_SIGNERS=0xAAA,0xBBB       # optional, attestor secp256k1 addresses
///   export VALIDATOR_STAKES=100,100            # optional, same length as VALIDATOR_SIGNERS
///   export GUARDIAN=0x...                      # optional, key allowed to pause (and to cancel
///                                              #   a scheduled owner action during the wait)
///   export SAFE=0x...                          # required: Safe that will own the vault via the timelock
///   export OWNER_TIMELOCK_DELAY=86400          # optional, seconds (default 24 h)
///   export MAX_PER_MINT=10000000000000000000000      # optional, default 10,000 bBOING
///   export MAX_TOTAL_SUPPLY=250000000000000000000000 # optional, default 250,000 bBOING
///   forge script script/DeployBaseSepolia.s.sol:DeployBaseSepolia \
///     --rpc-url $BASE_SEPOLIA_RPC --account boing-bridge-deployer --sender 0xYourDeployer --broadcast
///
/// Leave out `--broadcast` for a dry run (simulation only, nothing is sent).
contract DeployBaseSepolia is Script {
    uint64 constant BASE_SEPOLIA = 84532;

    struct Config {
        address feeRecipient;
        uint64 boingChainId;
        uint16 feeBps;
        address guardian;
        address safe;
        uint256 delay;
        uint256 maxPerMint;
        uint256 maxTotalSupply;
        address[] signers;
        uint128[] stakes;
    }

    function _config() internal view returns (Config memory c) {
        c.feeRecipient = vm.envAddress("FEE_RECIPIENT");
        c.boingChainId = uint64(vm.envOr("BOING_CHAIN_ID", uint256(6913)));
        require(c.boingChainId != 6914, "DeployBaseSepolia: Boing mainnet (6914) pairs only with Base mainnet");
        c.feeBps = uint16(vm.envOr("BRIDGE_FEE_BPS", uint256(50)));
        c.guardian = vm.envOr("GUARDIAN", address(0));
        c.safe = vm.envOr("SAFE", address(0));
        require(
            c.safe != address(0) || vm.envOr("ALLOW_DEPLOYER_OWNER", false),
            "DeployBaseSepolia: set SAFE (the Safe that will own the vault through the timelock)"
        );
        c.delay = vm.envOr("OWNER_TIMELOCK_DELAY", uint256(24 hours));
        require(c.delay >= 1 hours && c.delay <= 30 days, "DeployBaseSepolia: OWNER_TIMELOCK_DELAY out of range");
        // Mirror the Boing chain-side claim cap (10,000 BOING per claim) on the mint side.
        c.maxPerMint = vm.envOr("MAX_PER_MINT", uint256(10_000 ether));
        c.maxTotalSupply = vm.envOr("MAX_TOTAL_SUPPLY", uint256(250_000 ether));
        require(c.maxPerMint > 0 && c.maxPerMint <= c.maxTotalSupply, "DeployBaseSepolia: bad mint caps");

        address[] memory noSigners = new address[](0);
        uint256[] memory noStakes = new uint256[](0);
        c.signers = vm.envOr("VALIDATOR_SIGNERS", ",", noSigners);
        uint256[] memory stakesRaw = vm.envOr("VALIDATOR_STAKES", ",", noStakes);
        require(c.signers.length == stakesRaw.length, "DeployBaseSepolia: VALIDATOR_SIGNERS / VALIDATOR_STAKES length mismatch");
        c.stakes = new uint128[](stakesRaw.length);
        for (uint256 i = 0; i < stakesRaw.length; i++) {
            require(stakesRaw[i] > 0 && stakesRaw[i] <= type(uint128).max, "DeployBaseSepolia: bad stake");
            c.stakes[i] = uint128(stakesRaw[i]);
        }
    }

    function run() external {
        require(block.chainid == BASE_SEPOLIA, "DeployBaseSepolia: RPC is not Base Sepolia (84532)");
        Config memory c = _config();

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();

        BridgedBoing token = new BridgedBoing();
        BoingBridgeVault vault = new BoingBridgeVault(token, c.feeRecipient, c.boingChainId, BASE_SEPOLIA, c.feeBps);
        token.setVault(address(vault));
        if (c.signers.length > 0) {
            vault.replaceValidatorSet(c.signers, c.stakes);
        }
        if (c.guardian != address(0)) {
            vault.setGuardian(c.guardian);
        }
        vault.setMintCaps(c.maxTotalSupply, c.maxPerMint);
        TimelockController timelock;
        if (c.safe != address(0)) {
            timelock = BridgeOwnerHandover.handOver(vault, deployer, c.safe, c.guardian, c.delay);
        }

        vm.stopBroadcast();

        require(token.vault() == address(vault), "DeployBaseSepolia: token not wired to vault");
        require(
            vault.localChainId() == BASE_SEPOLIA && vault.boingChainId() == c.boingChainId,
            "DeployBaseSepolia: chain ids"
        );
        _report(token, vault, timelock, c);
    }

    function _report(BridgedBoing token, BoingBridgeVault vault, TimelockController timelock, Config memory c)
        internal
        view
    {
        console2.log("BridgedBoing      ", address(token));
        console2.log("BoingBridgeVault  ", address(vault));
        console2.log("owner             ", vault.owner());
        console2.log("feeRecipient      ", c.feeRecipient);
        console2.log("feeBps            ", c.feeBps);
        console2.log("boingChainId      ", c.boingChainId);
        console2.log("validators        ", vault.validatorCount());
        console2.log("totalStake        ", vault.totalStake());
        console2.log("guardian          ", vault.guardian());
        console2.log("maxPerMint        ", vault.maxPerMint());
        console2.log("maxTotalSupply    ", vault.maxTotalSupply());
        console2.log("timelock (owner)  ", address(timelock));
        console2.log("timelock delay    ", address(timelock) == address(0) ? 0 : timelock.getMinDelay());
        console2.log("Safe (proposer)   ", c.safe);
        if (c.safe == address(0)) {
            console2.log("WARNING: ALLOW_DEPLOYER_OWNER=1, the deployer key still owns the vault.");
        }
    }
}
