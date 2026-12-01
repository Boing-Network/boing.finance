// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {BridgedBoing} from "../src/BridgedBoing.sol";
import {BoingBridgeVault} from "../src/BoingBridgeVault.sol";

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

    function _signMintFor(uint256 sk, uint64 boingChain, bytes32 src, uint64 nonce, address to, uint256 amount)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = vault.mintDigest(boingChain, src, nonce, to, amount, BASE_SEPOLIA);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sk, ethHash);
        return abi.encodePacked(r, s, v);
    }

    function _mainnetSigs(bytes32 src, uint64 nonce, uint256 amount) internal view returns (bytes memory) {
        return bytes.concat(_signMintFor(v1Sk, 6914, src, nonce, alice, amount), _signMintFor(v2Sk, 6914, src, nonce, alice, amount));
    }

    function test_mainnet_vault_refuses_to_mint_without_caps() public {
        vault.setBoingChainId(6914);
        bytes memory sigs = _mainnetSigs(bytes32(uint256(0x6914)), 1, 1 ether); // before expectRevert
        vm.expectRevert(BoingBridgeVault.MainnetCapsUnset.selector);
        vault.mintWithAttestation(6914, bytes32(uint256(0x6914)), 1, alice, 1 ether, sigs);
    }

    function test_mint_caps_bound_per_mint_and_total_supply() public {
        vault.setBoingChainId(6914);
        vault.setMintCaps(15 ether, 10 ether);

        // Signatures are built before expectRevert: _mainnetSigs calls vault.mintDigest, which would
        // otherwise be the "next call" expectRevert checks.
        bytes32 a = bytes32(uint256(0xA));
        bytes memory overPerMint = _mainnetSigs(a, 1, 11 ether);
        vm.expectRevert(BoingBridgeVault.MintCapExceeded.selector);
        vault.mintWithAttestation(6914, a, 1, alice, 11 ether, overPerMint);

        vault.mintWithAttestation(6914, a, 1, alice, 10 ether, _mainnetSigs(a, 1, 10 ether));
        assertEq(token.totalSupply(), 10 ether);

        bytes32 b = bytes32(uint256(0xB));
        bytes memory overTotal = _mainnetSigs(b, 2, 6 ether);
        vm.expectRevert(BoingBridgeVault.MintCapExceeded.selector);
        vault.mintWithAttestation(6914, b, 2, alice, 6 ether, overTotal);

        vault.mintWithAttestation(6914, b, 2, alice, 5 ether, _mainnetSigs(b, 2, 5 ether));
        assertEq(token.totalSupply(), 15 ether);
    }

    function test_only_owner_sets_mint_caps() public {
        vm.prank(alice);
        vm.expectRevert(BoingBridgeVault.OnlyOwner.selector);
        vault.setMintCaps(1, 1);
    }
}
