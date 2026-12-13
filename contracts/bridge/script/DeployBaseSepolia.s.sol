// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {BridgedBoing} from "../src/BridgedBoing.sol";
import {BoingBridgeVault} from "../src/BoingBridgeVault.sol";

/// @notice Deploy BridgedBoing + BoingBridgeVault on Base Sepolia, wire them, and optionally seed
/// the attestor set and a pause guardian in the same run.
/// @dev The signing key never goes in an env var. Import it once into Foundry's encrypted keystore
/// (`cast wallet import boing-bridge-deployer --interactive`) and pass `--account` (or `--ledger`):
///
///   export FEE_RECIPIENT=0x...                 # EVM wallet that receives bBOING fees
///   export BOING_CHAIN_ID=6913                 # optional, default 6913
///   export VALIDATOR_SIGNERS=0xAAA,0xBBB       # optional, attestor secp256k1 addresses
///   export VALIDATOR_STAKES=100,100            # optional, same length as VALIDATOR_SIGNERS
///   export GUARDIAN=0x...                      # optional, key allowed to pause
///   forge script script/DeployBaseSepolia.s.sol:DeployBaseSepolia \
///     --rpc-url $BASE_SEPOLIA_RPC --account boing-bridge-deployer --sender 0xYourDeployer --broadcast
///
/// Leave out `--broadcast` for a dry run (simulation only, nothing is sent).
contract DeployBaseSepolia is Script {
    uint64 constant BASE_SEPOLIA = 84532;

    function run() external {
        require(block.chainid == BASE_SEPOLIA, "DeployBaseSepolia: RPC is not Base Sepolia (84532)");

        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint64 boingChainId = uint64(vm.envOr("BOING_CHAIN_ID", uint256(6913)));
        require(boingChainId != 6914, "DeployBaseSepolia: Boing mainnet (6914) pairs only with Base mainnet");
        uint16 feeBps = uint16(vm.envOr("BRIDGE_FEE_BPS", uint256(50)));
        address guardian = vm.envOr("GUARDIAN", address(0));

        address[] memory noSigners = new address[](0);
        uint256[] memory noStakes = new uint256[](0);
        address[] memory signers = vm.envOr("VALIDATOR_SIGNERS", ",", noSigners);
        uint256[] memory stakesRaw = vm.envOr("VALIDATOR_STAKES", ",", noStakes);
        require(signers.length == stakesRaw.length, "DeployBaseSepolia: VALIDATOR_SIGNERS / VALIDATOR_STAKES length mismatch");
        uint128[] memory stakes = new uint128[](stakesRaw.length);
        for (uint256 i = 0; i < stakesRaw.length; i++) {
            require(stakesRaw[i] > 0 && stakesRaw[i] <= type(uint128).max, "DeployBaseSepolia: bad stake");
            stakes[i] = uint128(stakesRaw[i]);
        }

        vm.startBroadcast();

        BridgedBoing token = new BridgedBoing();
        BoingBridgeVault vault = new BoingBridgeVault(token, feeRecipient, boingChainId, BASE_SEPOLIA, feeBps);
        token.setVault(address(vault));
        if (signers.length > 0) {
            vault.replaceValidatorSet(signers, stakes);
        }
        if (guardian != address(0)) {
            vault.setGuardian(guardian);
        }

        vm.stopBroadcast();

        require(token.vault() == address(vault), "DeployBaseSepolia: token not wired to vault");
        require(vault.localChainId() == BASE_SEPOLIA && vault.boingChainId() == boingChainId, "DeployBaseSepolia: chain ids");

        console2.log("BridgedBoing      ", address(token));
        console2.log("BoingBridgeVault  ", address(vault));
        console2.log("owner             ", vault.owner());
        console2.log("feeRecipient      ", feeRecipient);
        console2.log("feeBps            ", feeBps);
        console2.log("boingChainId      ", boingChainId);
        console2.log("validators        ", vault.validatorCount());
        console2.log("totalStake        ", vault.totalStake());
        console2.log("guardian          ", vault.guardian());
    }
}
