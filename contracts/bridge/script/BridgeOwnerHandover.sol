// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {BoingBridgeVault} from "../src/BoingBridgeVault.sol";

/// @notice Hand a freshly deployed vault to a `TimelockController` that only a Safe controls.
/// @dev Called by the deployer (the vault's current owner) in one run, so the handover needs no
/// waiting period: the timelock starts with delay 0 and the deployer as temporary admin,
/// proposer and executor; it accepts vault ownership, raises its own delay to `delay`, gives the
/// Safe the proposer, executor and canceller roles (and the guardian the canceller role), then the
/// deployer gives up every role. Afterwards each owner action (`replaceValidatorSet`,
/// `upsertValidator`, `setMintCaps`, `setFeeBps`, `setFeeRecipient`, `setGuardian`, `unpause`,
/// `transferOwnership`) is a Safe `schedule`, a public wait of `delay`, then a Safe `execute`.
/// The guardian can still pause at once, and can cancel a scheduled action during the wait.
library BridgeOwnerHandover {
    bytes32 internal constant SALT_ACCEPT = keccak256("boing.bridge.owner-handover.accept");
    bytes32 internal constant SALT_DELAY = keccak256("boing.bridge.owner-handover.delay");

    /// @param deployer The account sending these calls (the vault's current owner): the broadcaster
    /// in a script, the test contract in a test.
    function handOver(BoingBridgeVault vault, address deployer, address safe, address guardian, uint256 delay)
        internal
        returns (TimelockController timelock)
    {
        require(safe != address(0), "handover: Safe address is zero");
        require(safe.code.length > 0, "handover: Safe address has no code (deploy the Safe first)");
        require(delay > 0, "handover: zero delay");
        require(vault.owner() == deployer, "handover: deployer is not the vault owner");

        address[] memory me = new address[](1);
        me[0] = deployer;
        timelock = new TimelockController(0, me, me, deployer);

        vault.transferOwnership(address(timelock));
        bytes memory accept = abi.encodeCall(BoingBridgeVault.acceptOwnership, ());
        timelock.schedule(address(vault), 0, accept, bytes32(0), SALT_ACCEPT, 0);
        timelock.execute(address(vault), 0, accept, bytes32(0), SALT_ACCEPT);

        bytes memory setDelay = abi.encodeCall(TimelockController.updateDelay, (delay));
        timelock.schedule(address(timelock), 0, setDelay, bytes32(0), SALT_DELAY, 0);
        timelock.execute(address(timelock), 0, setDelay, bytes32(0), SALT_DELAY);

        timelock.grantRole(timelock.PROPOSER_ROLE(), safe);
        timelock.grantRole(timelock.EXECUTOR_ROLE(), safe);
        timelock.grantRole(timelock.CANCELLER_ROLE(), safe);
        if (guardian != address(0)) {
            timelock.grantRole(timelock.CANCELLER_ROLE(), guardian);
        }
        timelock.revokeRole(timelock.PROPOSER_ROLE(), deployer);
        timelock.revokeRole(timelock.EXECUTOR_ROLE(), deployer);
        timelock.revokeRole(timelock.CANCELLER_ROLE(), deployer);
        timelock.renounceRole(timelock.DEFAULT_ADMIN_ROLE(), deployer);

        require(vault.owner() == address(timelock), "handover: timelock is not the owner");
        require(vault.pendingOwner() == address(0), "handover: pending owner left");
        require(timelock.getMinDelay() == delay, "handover: delay");
        require(!timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), deployer), "handover: deployer still admin");
        require(!timelock.hasRole(timelock.PROPOSER_ROLE(), deployer), "handover: deployer still proposer");
        require(!timelock.hasRole(timelock.EXECUTOR_ROLE(), deployer), "handover: deployer still executor");
        require(timelock.hasRole(timelock.PROPOSER_ROLE(), safe), "handover: Safe is not proposer");
    }
}
