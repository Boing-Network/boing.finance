// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {BridgedBoing} from "../src/BridgedBoing.sol";
import {BoingBridgeVault} from "../src/BoingBridgeVault.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {BridgeOwnerHandover} from "../script/BridgeOwnerHandover.sol";

/// Stand-in for a Safe: any contract can hold the timelock roles; the test pranks as it.
contract FakeSafe {}

contract BoingBridgeVaultTest is Test {
    BridgedBoing internal token;
    BoingBridgeVault internal vault;

    address internal fee = address(0xFEE);
    address internal alice = address(0xA11CE);

    uint64 internal constant BOING_TESTNET = 6913;
    uint64 internal constant BASE_SEPOLIA = 84532;

    uint256 internal v1Sk = 0xA11;
    uint256 internal v2Sk = 0xB22;
    uint256 internal v3Sk = 0xC33;
    address internal v1;
    address internal v2;
    address internal v3;

    function setUp() public {
        vm.chainId(BASE_SEPOLIA);
        // A real block time: the timelock treats timestamp 1 as "done", so a delay-0 handover
        // can't run at Foundry's default block.timestamp of 1.
        vm.warp(1_800_000_000);
        v1 = vm.addr(v1Sk);
        v2 = vm.addr(v2Sk);
        v3 = vm.addr(v3Sk);

        token = new BridgedBoing();
        vault = new BoingBridgeVault(token, fee, BOING_TESTNET, BASE_SEPOLIA, 50);
        token.setVault(address(vault));

        address[] memory signers = new address[](3);
        signers[0] = v1;
        signers[1] = v2;
        signers[2] = v3;
        uint128[] memory stakes = new uint128[](3);
        stakes[0] = 100;
        stakes[1] = 100;
        stakes[2] = 100;
        vault.replaceValidatorSet(signers, stakes);
    }

    function _signMint(
        uint256 sk,
        bytes32 sourceTxHash,
        uint64 lockNonce,
        address recipient,
        uint256 amount
    ) internal view returns (bytes memory) {
        bytes32 digest =
            vault.mintDigest(BOING_TESTNET, sourceTxHash, lockNonce, recipient, amount, BASE_SEPOLIA);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sk, ethHash);
        return abi.encodePacked(r, s, v);
    }

    function test_mint_with_two_of_three_stake() public {
        bytes32 src = bytes32(uint256(0x1234));
        uint256 amount = 1_000 ether;
        bytes memory s1 = _signMint(v1Sk, src, 1, alice, amount);
        bytes memory s2 = _signMint(v2Sk, src, 1, alice, amount);
        bytes memory sigs = bytes.concat(s1, s2);

        vault.mintWithAttestation(BOING_TESTNET, src, 1, alice, amount, sigs);

        uint256 feeAmt = (amount * 50) / 10_000;
        assertEq(token.balanceOf(alice), amount - feeAmt);
        assertEq(token.balanceOf(fee), feeAmt);
    }

    function test_mint_rejects_one_of_three() public {
        bytes32 src = bytes32(uint256(0x99));
        bytes memory s1 = _signMint(v1Sk, src, 2, alice, 100 ether);
        vm.expectRevert(BoingBridgeVault.QuorumNotMet.selector);
        vault.mintWithAttestation(BOING_TESTNET, src, 2, alice, 100 ether, s1);
    }

    function test_mint_replay_rejected() public {
        bytes32 src = bytes32(uint256(0x55));
        uint256 amount = 10 ether;
        bytes memory sigs = bytes.concat(
            _signMint(v1Sk, src, 3, alice, amount), _signMint(v2Sk, src, 3, alice, amount)
        );
        vault.mintWithAttestation(BOING_TESTNET, src, 3, alice, amount, sigs);
        vm.expectRevert(BoingBridgeVault.AlreadyConsumed.selector);
        vault.mintWithAttestation(BOING_TESTNET, src, 3, alice, amount, sigs);
    }

    function test_mint_attestation_is_bound_to_one_vault() public {
        // A second vault on the same Base chain, same Boing chain id and same validator set.
        BridgedBoing token2 = new BridgedBoing();
        BoingBridgeVault vault2 = new BoingBridgeVault(token2, fee, BOING_TESTNET, BASE_SEPOLIA, 50);
        token2.setVault(address(vault2));
        address[] memory signers = new address[](3);
        signers[0] = v1;
        signers[1] = v2;
        signers[2] = v3;
        uint128[] memory stakes = new uint128[](3);
        stakes[0] = 100;
        stakes[1] = 100;
        stakes[2] = 100;
        vault2.replaceValidatorSet(signers, stakes);

        bytes32 src = bytes32(uint256(0x66));
        bytes memory sigs = bytes.concat(
            _signMint(v1Sk, src, 5, alice, 10 ether), _signMint(v2Sk, src, 5, alice, 10 ether)
        );
        vault.mintWithAttestation(BOING_TESTNET, src, 5, alice, 10 ether, sigs);
        // Same signatures can't mint again on the other vault (no double mint after a redeploy).
        vm.expectRevert(BoingBridgeVault.BadSignature.selector);
        vault2.mintWithAttestation(BOING_TESTNET, src, 5, alice, 10 ether, sigs);
    }

    function test_mint_refuses_on_the_wrong_chain() public {
        bytes32 src = bytes32(uint256(0x67));
        bytes memory sigs = bytes.concat(
            _signMint(v1Sk, src, 6, alice, 1 ether), _signMint(v2Sk, src, 6, alice, 1 ether)
        );
        vm.chainId(8453);
        vm.expectRevert(BoingBridgeVault.BadChainId.selector);
        vault.mintWithAttestation(BOING_TESTNET, src, 6, alice, 1 ether, sigs);
    }

    function test_burn_id_differs_per_vault() public {
        BridgedBoing token2 = new BridgedBoing();
        BoingBridgeVault vault2 = new BoingBridgeVault(token2, fee, BOING_TESTNET, BASE_SEPOLIA, 50);
        token2.setVault(address(vault2));
        // Seed alice with 1 bBOING on each vault (only the vault may mint).
        vm.prank(address(vault));
        token.mint(alice, 1 ether);
        vm.prank(address(vault2));
        token2.mint(alice, 1 ether);

        bytes32 r = bytes32(uint256(0xABCD));
        vm.recordLogs();
        vm.prank(alice);
        vault.burnToBoing(1 ether, r);
        vm.prank(alice);
        vault2.burnToBoing(1 ether, r);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("BurnedToBoing(bytes32,address,bytes32,uint256,uint256,uint256,uint64)");
        bytes32[] memory ids = new bytes32[](2);
        uint256 k;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == sig) ids[k++] = logs[i].topics[1];
        }
        assertEq(k, 2);
        assertTrue(ids[0] != ids[1], "same nonce/sender/amount on two vaults must not collide");
    }

    function test_burn_to_boing_emits_and_fees() public {
        // Seed alice with bBOING via mint
        bytes32 src = bytes32(uint256(0x77));
        uint256 amount = 200 ether;
        bytes memory sigs = bytes.concat(
            _signMint(v1Sk, src, 4, alice, amount), _signMint(v3Sk, src, 4, alice, amount)
        );
        vault.mintWithAttestation(BOING_TESTNET, src, 4, alice, amount, sigs);

        uint256 aliceBal = token.balanceOf(alice);
        bytes32 boingRecipient = bytes32(uint256(0xABCD));
        vm.prank(alice);
        vault.burnToBoing(aliceBal, boingRecipient);

        assertEq(token.balanceOf(alice), 0);
        // fee from burn re-minted to fee recipient (plus earlier mint fee)
        assertGt(token.balanceOf(fee), 0);
    }

    function test_fee_bps_default_half_percent() public {
        assertEq(vault.feeBps(), 50);
    }

    // ---- Mainnet caps (Boing 6914 ↔ Base 8453) -------------------------------------------------

    function _mainnetVault() internal returns (BoingBridgeVault mv, BridgedBoing mt) {
        vm.chainId(8453);
        mt = new BridgedBoing();
        mv = new BoingBridgeVault(mt, fee, 6914, 8453, 50);
        mt.setVault(address(mv));
        address[] memory signers = new address[](3);
        signers[0] = v1;
        signers[1] = v2;
        signers[2] = v3;
        uint128[] memory stakes = new uint128[](3);
        stakes[0] = 100;
        stakes[1] = 100;
        stakes[2] = 100;
        mv.replaceValidatorSet(signers, stakes);
    }

    function _mainnetSigs(BoingBridgeVault mv, bytes32 src, uint64 nonce, uint256 amount)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = mv.mintDigest(6914, src, nonce, alice, amount, 8453);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        (uint8 va, bytes32 ra, bytes32 sa) = vm.sign(v1Sk, ethHash);
        (uint8 vb, bytes32 rb, bytes32 sb) = vm.sign(v2Sk, ethHash);
        return abi.encodePacked(ra, sa, va, rb, sb, vb);
    }

    function test_mainnet_vault_refuses_to_mint_without_caps() public {
        (BoingBridgeVault mv,) = _mainnetVault();
        bytes memory sigs = _mainnetSigs(mv, bytes32(uint256(0x6914)), 1, 1 ether); // before expectRevert
        vm.expectRevert(BoingBridgeVault.MainnetCapsUnset.selector);
        mv.mintWithAttestation(6914, bytes32(uint256(0x6914)), 1, alice, 1 ether, sigs);
    }

    function test_mint_caps_bound_per_mint_and_total_supply() public {
        (BoingBridgeVault mv, BridgedBoing mt) = _mainnetVault();
        mv.setMintCaps(15 ether, 10 ether);
        BridgeOwnerHandover.handOver(mv, address(this), address(new FakeSafe()), address(0), 48 hours);

        // Signatures are built before expectRevert: _mainnetSigs calls mv.mintDigest, which would
        // otherwise be the "next call" expectRevert checks.
        bytes32 a = bytes32(uint256(0xA));
        bytes memory overPerMint = _mainnetSigs(mv, a, 1, 11 ether);
        vm.expectRevert(BoingBridgeVault.MintCapExceeded.selector);
        mv.mintWithAttestation(6914, a, 1, alice, 11 ether, overPerMint);

        mv.mintWithAttestation(6914, a, 1, alice, 10 ether, _mainnetSigs(mv, a, 1, 10 ether));
        assertEq(mt.totalSupply(), 10 ether);

        bytes32 b = bytes32(uint256(0xB));
        bytes memory overTotal = _mainnetSigs(mv, b, 2, 6 ether);
        vm.expectRevert(BoingBridgeVault.MintCapExceeded.selector);
        mv.mintWithAttestation(6914, b, 2, alice, 6 ether, overTotal);

        mv.mintWithAttestation(6914, b, 2, alice, 5 ether, _mainnetSigs(mv, b, 2, 5 ether));
        assertEq(mt.totalSupply(), 15 ether);
    }

    function test_only_owner_sets_mint_caps() public {
        vm.prank(alice);
        vm.expectRevert(BoingBridgeVault.OnlyOwner.selector);
        vault.setMintCaps(1, 1);
    }

    // ---- Deploy-time chain pairing -------------------------------------------------------------

    function test_constructor_rejects_wrong_block_chain() public {
        BridgedBoing t = new BridgedBoing();
        vm.chainId(8453);
        vm.expectRevert(BoingBridgeVault.BadChainId.selector);
        new BoingBridgeVault(t, fee, BOING_TESTNET, BASE_SEPOLIA, 50);
    }

    function test_constructor_rejects_testnet_on_base_mainnet() public {
        BridgedBoing t = new BridgedBoing();
        vm.chainId(8453);
        vm.expectRevert(BoingBridgeVault.UnpairedChain.selector);
        new BoingBridgeVault(t, fee, BOING_TESTNET, 8453, 50);
    }

    function test_constructor_rejects_mainnet_on_base_sepolia() public {
        BridgedBoing t = new BridgedBoing();
        vm.expectRevert(BoingBridgeVault.UnpairedChain.selector);
        new BoingBridgeVault(t, fee, 6914, BASE_SEPOLIA, 50);
    }

    // ---- Pause ---------------------------------------------------------------------------------

    function test_guardian_pauses_mint_and_burn_only_owner_unpauses() public {
        address g = address(0x6A2D);
        vault.setGuardian(g);
        vm.prank(g);
        vault.pause();
        assertTrue(vault.paused());

        bytes32 src = bytes32(uint256(0x88));
        bytes memory sigs = bytes.concat(_signMint(v1Sk, src, 9, alice, 1 ether), _signMint(v2Sk, src, 9, alice, 1 ether));
        vm.expectRevert(BoingBridgeVault.IsPaused.selector);
        vault.mintWithAttestation(BOING_TESTNET, src, 9, alice, 1 ether, sigs);

        vm.prank(address(vault));
        token.mint(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(BoingBridgeVault.IsPaused.selector);
        vault.burnToBoing(1 ether, bytes32(uint256(1)));

        vm.prank(g);
        vm.expectRevert(BoingBridgeVault.OnlyOwner.selector);
        vault.unpause();

        vault.unpause();
        vault.mintWithAttestation(BOING_TESTNET, src, 9, alice, 1 ether, sigs);
    }

    function test_stranger_cannot_pause() public {
        vm.prank(alice);
        vm.expectRevert(BoingBridgeVault.OnlyGuardianOrOwner.selector);
        vault.pause();
    }

    // ---- Ownership -----------------------------------------------------------------------------

    function test_two_step_ownership() public {
        address n = address(0xB0B);
        vault.transferOwnership(n);
        assertEq(vault.owner(), address(this));
        vm.prank(alice);
        vm.expectRevert(BoingBridgeVault.OnlyPendingOwner.selector);
        vault.acceptOwnership();
        vm.prank(n);
        vault.acceptOwnership();
        assertEq(vault.owner(), n);
        assertEq(vault.pendingOwner(), address(0));
        vm.expectRevert(BoingBridgeVault.OnlyOwner.selector);
        vault.setFeeBps(10);
    }

    // ---- Validator set -------------------------------------------------------------------------

    function test_validator_set_capped_at_256() public {
        address[] memory signers = new address[](257);
        uint128[] memory stakes = new uint128[](257);
        for (uint256 i = 0; i < 257; i++) {
            signers[i] = address(uint160(0x1000 + i));
            stakes[i] = 1;
        }
        vm.expectRevert(BoingBridgeVault.TooManyValidators.selector);
        vault.replaceValidatorSet(signers, stakes);
    }

    function test_deactivated_validator_cannot_sign() public {
        vault.upsertValidator(v2, 0, false);
        // v1 + v2 signed, but v2 is inactive → BadSignature.
        bytes32 src = bytes32(uint256(0x99AA));
        bytes memory sigs = bytes.concat(_signMint(v1Sk, src, 1, alice, 1 ether), _signMint(v2Sk, src, 1, alice, 1 ether));
        vm.expectRevert(BoingBridgeVault.BadSignature.selector);
        vault.mintWithAttestation(BOING_TESTNET, src, 1, alice, 1 ether, sigs);
        // v1 + v3 is 200/200 of the remaining stake.
        sigs = bytes.concat(_signMint(v1Sk, src, 1, alice, 1 ether), _signMint(v3Sk, src, 1, alice, 1 ether));
        vault.mintWithAttestation(BOING_TESTNET, src, 1, alice, 1 ether, sigs);
    }

    function test_reactivating_with_zero_stake_rejected() public {
        vault.upsertValidator(v2, 0, false);
        vm.expectRevert(BoingBridgeVault.BadStake.selector);
        vault.upsertValidator(v2, 0, true);
    }

    function test_burn_accounting_keeps_supply_equal_to_net_escrow() public {
        // Lock of X on Boing escrows net X' = X - 0.5%; the attested mint amount is X'.
        uint256 escrowed = 995 ether;
        bytes32 src = bytes32(uint256(0xE5C));
        bytes memory sigs = bytes.concat(_signMint(v1Sk, src, 1, alice, escrowed), _signMint(v2Sk, src, 1, alice, escrowed));
        vault.mintWithAttestation(BOING_TESTNET, src, 1, alice, escrowed, sigs);
        assertEq(token.totalSupply(), escrowed);

        uint256 burnAmt = token.balanceOf(alice);
        vm.recordLogs();
        vm.prank(alice);
        vault.burnToBoing(burnAmt, bytes32(uint256(0xAB)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 net;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(vault)) (, , net,,) = abi.decode(logs[i].data, (bytes32, uint256, uint256, uint256, uint64));
        }
        // Boing unlocks `net`; supply drops by exactly `net`, so supply still equals escrow.
        assertEq(token.totalSupply(), escrowed - net);
    }

    // ---- Bridge hardening 2026-12: timelocked owner behind a Safe, canonical signatures ----

    function test_mainnet_vault_mints_only_while_owner_is_a_48h_timelock() public {
        bytes32 src = bytes32(uint256(0x4848));
        (BoingBridgeVault mv,) = _mainnetVault();
        mv.setMintCaps(100 ether, 10 ether);
        assertEq(mv.ownerTimelockDelay(), 0);
        bytes memory sigs = _mainnetSigs(mv, src, 1, 1 ether);
        vm.expectRevert(BoingBridgeVault.MainnetOwnerNotTimelocked.selector);
        mv.mintWithAttestation(6914, src, 1, alice, 1 ether, sigs);

        // A 24 h timelock is not enough on mainnet.
        BridgeOwnerHandover.handOver(mv, address(this), address(new FakeSafe()), address(0), 24 hours);
        assertEq(mv.ownerTimelockDelay(), 24 hours);
        vm.expectRevert(BoingBridgeVault.MainnetOwnerNotTimelocked.selector);
        mv.mintWithAttestation(6914, src, 1, alice, 1 ether, sigs);

        (BoingBridgeVault mv2, BridgedBoing mt2) = _mainnetVault();
        mv2.setMintCaps(100 ether, 10 ether);
        BridgeOwnerHandover.handOver(mv2, address(this), address(new FakeSafe()), address(0), 48 hours);
        mv2.mintWithAttestation(6914, src, 1, alice, 1 ether, _mainnetSigs(mv2, src, 1, 1 ether));
        assertEq(mt2.totalSupply(), 1 ether);
    }

    function test_handover_owner_actions_need_safe_schedule_and_the_delay() public {
        address safe = address(new FakeSafe());
        address guardian = address(0x6A4D);
        TimelockController tl = BridgeOwnerHandover.handOver(vault, address(this), safe, guardian, 24 hours);
        assertEq(vault.owner(), address(tl));
        assertEq(vault.ownerTimelockDelay(), 24 hours);

        // The deployer kept nothing.
        vm.expectRevert(BoingBridgeVault.OnlyOwner.selector);
        vault.setMintCaps(1, 1);
        assertFalse(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), address(this)));
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), address(this)));
        assertFalse(tl.hasRole(tl.EXECUTOR_ROLE(), address(this)));
        assertFalse(tl.hasRole(tl.CANCELLER_ROLE(), address(this)));
        assertTrue(tl.hasRole(tl.CANCELLER_ROLE(), guardian));
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), guardian));

        bytes memory caps = abi.encodeCall(BoingBridgeVault.setMintCaps, (1_000 ether, 100 ether));
        vm.prank(alice);
        vm.expectRevert();
        tl.schedule(address(vault), 0, caps, bytes32(0), bytes32(0), 24 hours);

        // Shorter than the delay is refused.
        vm.prank(safe);
        vm.expectRevert();
        tl.schedule(address(vault), 0, caps, bytes32(0), bytes32(0), 24 hours - 1);

        vm.prank(safe);
        tl.schedule(address(vault), 0, caps, bytes32(0), bytes32(0), 24 hours);
        vm.warp(block.timestamp + 24 hours - 1);
        vm.prank(safe);
        vm.expectRevert();
        tl.execute(address(vault), 0, caps, bytes32(0), bytes32(0));

        vm.warp(block.timestamp + 1);
        // Only the Safe executes.
        vm.prank(alice);
        vm.expectRevert();
        tl.execute(address(vault), 0, caps, bytes32(0), bytes32(0));
        vm.prank(safe);
        tl.execute(address(vault), 0, caps, bytes32(0), bytes32(0));
        assertEq(vault.maxTotalSupply(), 1_000 ether);
        assertEq(vault.maxPerMint(), 100 ether);

    }

    function test_guardian_cancels_a_scheduled_attestor_swap_and_can_still_pause() public {
        address safe = address(new FakeSafe());
        address guardian = address(0x6A4D);
        TimelockController tl = BridgeOwnerHandover.handOver(vault, address(this), safe, guardian, 24 hours);
        vm.prank(address(tl));
        vault.setGuardian(guardian);

        bytes memory swap = _swapToAlice();
        vm.prank(safe);
        tl.schedule(address(vault), 0, swap, bytes32(0), bytes32(uint256(1)), 24 hours);
        bytes32 id = tl.hashOperation(address(vault), 0, swap, bytes32(0), bytes32(uint256(1)));
        vm.prank(guardian);
        tl.cancel(id);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(safe);
        vm.expectRevert();
        tl.execute(address(vault), 0, swap, bytes32(0), bytes32(uint256(1)));
        assertEq(vault.validatorCount(), 3);

        vm.prank(guardian);
        vault.pause();
        assertTrue(vault.paused());
    }

    function _swapToAlice() internal view returns (bytes memory) {
        address[] memory evil = new address[](1);
        evil[0] = alice;
        uint128[] memory w = new uint128[](1);
        w[0] = 1;
        return abi.encodeCall(BoingBridgeVault.replaceValidatorSet, (evil, w));
    }

    function test_handover_refuses_a_safe_without_code() public {
        Harness h = new Harness();
        vault.transferOwnership(address(h));
        h.accept(vault);
        vm.expectRevert(bytes("handover: Safe address has no code (deploy the Safe first)"));
        h.handOver(vault, address(0x5AFE), 24 hours);
    }

    function test_high_s_signature_rejected() public {
        bytes32 src = bytes32(uint256(0x515));
        bytes memory low = _signMint(v1Sk, src, 9, alice, 10 ether);
        bytes memory s2 = _signMint(v2Sk, src, 9, alice, 10 ether);
        bytes memory high = _toHighS(low);
        vm.expectRevert(BoingBridgeVault.BadSignature.selector);
        vault.mintWithAttestation(BOING_TESTNET, src, 9, alice, 10 ether, bytes.concat(high, s2));
        vault.mintWithAttestation(BOING_TESTNET, src, 9, alice, 10 ether, bytes.concat(low, s2));
    }

    /// The same signature with `s` mirrored to the upper half (still a valid ECDSA signature).
    function _toHighS(bytes memory sig) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 sLow;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(sig, 32))
            sLow := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        return abi.encodePacked(r, bytes32(n - uint256(sLow)), v == 27 ? uint8(28) : uint8(27));
    }

    function test_burn_above_the_per_transfer_cap_is_refused() public {
        bytes32 src = bytes32(uint256(0xB0B));
        bytes memory sigs = bytes.concat(_signMint(v1Sk, src, 3, alice, 100 ether), _signMint(v2Sk, src, 3, alice, 100 ether));
        vault.mintWithAttestation(BOING_TESTNET, src, 3, alice, 100 ether, sigs);
        vault.setMintCaps(1_000 ether, 10 ether);
        vm.startPrank(alice);
        vm.expectRevert(BoingBridgeVault.BurnCapExceeded.selector);
        vault.burnToBoing(10 ether + 1, bytes32(uint256(1)));
        vault.burnToBoing(10 ether, bytes32(uint256(1)));
        vm.stopPrank();
    }
}

/// Calls the handover library from a separate contract, so `expectRevert` sees one external call.
contract Harness {
    function accept(BoingBridgeVault vault) external {
        vault.acceptOwnership();
    }

    function handOver(BoingBridgeVault vault, address safe, uint256 delay) external {
        BridgeOwnerHandover.handOver(vault, address(this), safe, address(0), delay);
    }
}
