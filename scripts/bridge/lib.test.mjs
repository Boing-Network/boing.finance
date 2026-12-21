import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import {
  readBridgeStatus, bytesToHex, hexToBytes, burnSignableHash, encodeAttestationEvidence, bridgeEscrowAccount,
  claimIdFromBurn, feeSplit, pairedBaseChainId, lockFromBlockTx, u128le, parseKeyList, sameLog, confirmBurnOnChain, parseHeaderText,
} from './lib.mjs';

ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));

// Vectors printed by boing-primitives (bridge.rs) on 2026-12-13; see PR description.
const RUST = {
  burnDigest: '0xb0b83b342c201671ff18f7d6bce3f5b8cef30b16ff0da64559b2b532ce1bc650',
  evidence:
    '0xb0b83b342c201671ff18f7d6bce3f5b8cef30b16ff0da64559b2b532ce1bc6500100000000000000ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c4000000000000000ef61b01cad76091a9ba6a13cc9ed3d384e2acae771935b9324089987d7822941fbc88b920799917e17aa0131ee6eadbe53db50a5d5602547988232997e5bed09',
  escrow: '0x7a62e6f23267b1c99bad1c77f280ceb4b6b606ffdaf8094b0790d456326b6379',
  claimId: '0xf93fe78652f2381c466175d741bc3a02140c20948cdc4932423844955bb61a28',
};

test('burn digest matches bridge_burn_signable_hash', () => {
  const d = burnSignableHash({
    boingChainId: 6913n, sourceChainId: 84532n, burnId: new Uint8Array(32).fill(0x22),
    burnNonce: 5n, recipient: new Uint8Array(32).fill(0x11), amount: 995_000_000_000_000_000n,
  });
  assert.equal(bytesToHex(d), RUST.burnDigest);
});

test('evidence bincode + Ed25519 signature match Rust', () => {
  const sk = new Uint8Array(32).fill(7);
  const digest = hexToBytes(RUST.burnDigest);
  const attester = ed.getPublicKey(sk);
  const signature = ed.sign(digest, sk);
  assert.equal(bytesToHex(encodeAttestationEvidence(digest, [{ attester, signature }])), RUST.evidence);
});

test('escrow account and claim id match Rust', () => {
  assert.equal(bytesToHex(bridgeEscrowAccount()), RUST.escrow);
  assert.equal(bytesToHex(claimIdFromBurn(84532n, new Uint8Array(32).fill(0x22), 5n)), RUST.claimId);
});

test('fee split and chain pairing', () => {
  assert.deepEqual(feeSplit(10_000n), { net: 9_950n, fee: 50n });
  assert.equal(pairedBaseChainId(6913), 84532n);
  assert.equal(pairedBaseChainId(6914), 8453n);
  assert.throws(() => u128le(1n << 128n));
});

test('lockFromBlockTx reads the receipt and refuses mismatches', () => {
  const rd = '0x' + '0200000000000000' + '344a010000000000' + '44'.repeat(20);
  const tx = { sender: '0x' + 'aa'.repeat(32), payload: { BridgeLockToBase: { amount: '1000000', dest_chain_id: 84532, dest_recipient: '0x' + '44'.repeat(20) } } };
  const r = { tx_id: '0x' + '33'.repeat(32), block_height: 9, success: true, return_data: rd };
  const lock = lockFromBlockTx(tx, r);
  assert.equal(lock.lockNonce, 2n);
  assert.equal(lock.destChainId, 84532n);
  assert.equal(lock.mintAmount, 995_000n);
  assert.equal(lockFromBlockTx(tx, { ...r, success: false }), null);
  assert.throws(() => lockFromBlockTx({ ...tx, payload: { BridgeLockToBase: { ...tx.payload.BridgeLockToBase, dest_recipient: '0x' + '55'.repeat(20) } } }, r));
});

test('parseKeyList skips comments and blanks', () => {
  assert.deepEqual(parseKeyList('# validator\n0xaa\n\n0xbb, 0xcc # x'), ['0xaa', '0xbb', '0xcc']);
});

test('sameLog matches only the identical event from another RPC', () => {
  const log = {
    address: '0x00000000000000000000000000000000000000aA', blockHash: '0x' + '11'.repeat(32),
    transactionHash: '0x' + '22'.repeat(32), blockNumber: 7, index: 3, data: '0xabcd',
    topics: ['0x' + '33'.repeat(32), '0x' + '44'.repeat(32)],
  };
  assert.equal(sameLog(log, { ...log, address: log.address.toLowerCase() }), true);
  assert.equal(sameLog(log, { ...log, data: '0xabce' }), false);
  assert.equal(sameLog(log, { ...log, index: 4 }), false);
  assert.equal(sameLog(log, { ...log, blockHash: '0x' + '12'.repeat(32) }), false);
  assert.equal(sameLog(log, { ...log, address: '0x00000000000000000000000000000000000000bb' }), false);
  assert.equal(sameLog(log, { ...log, topics: [log.topics[0]] }), false);
  assert.equal(sameLog(log, null), false);
});

test('confirmBurnOnChain refuses a burn any verifier cannot see', async () => {
  const log = {
    address: '0x00000000000000000000000000000000000000aa', blockHash: '0x' + '11'.repeat(32),
    transactionHash: '0x' + '22'.repeat(32), blockNumber: 7, index: 0, data: '0x01', topics: ['0x' + '33'.repeat(32)],
  };
  const vault = (recorded) => ({ burnRecorded: async () => recorded });
  const verifier = ({ receipt, recorded = true }) => ({
    url: 'verify.example', vault: vault(recorded), provider: { getTransactionReceipt: async () => receipt },
  });
  const good = { status: 1, blockNumber: 7, logs: [log] };
  const args = (verifiers, primary = true, head = 10) => ({
    log, burnId: '0x' + '44'.repeat(32), tag: 'burn', vault: vault(primary), verifiers, safeHead: async () => head,
  });
  await confirmBurnOnChain(args([verifier({ receipt: good })]));
  await confirmBurnOnChain(args([], true)); // ALLOW_SINGLE_BASE_RPC / local node path
  await assert.rejects(confirmBurnOnChain(args([], false)), /burnRecorded is false on BASE_RPC/);
  await assert.rejects(confirmBurnOnChain(args([verifier({ receipt: null })])), /no successful receipt/);
  await assert.rejects(confirmBurnOnChain(args([verifier({ receipt: { ...good, status: 0 } })])), /no successful receipt/);
  await assert.rejects(
    confirmBurnOnChain(args([verifier({ receipt: { ...good, logs: [{ ...log, data: '0x02' }] } })])),
    /does not show this burn log/,
  );
  await assert.rejects(confirmBurnOnChain(args([verifier({ receipt: good })], true, 6)), /not final/);
  await assert.rejects(confirmBurnOnChain(args([verifier({ receipt: good, recorded: false })])), /false on verify.example/);
});

test('parseHeaderText reads Name: value lines and refuses junk', () => {
  assert.deepEqual(parseHeaderText('# gate\r\nX-Boing-Origin-Gate: abc:def \n\n'), { 'X-Boing-Origin-Gate': 'abc:def' });
  assert.deepEqual(parseHeaderText(''), {});
  assert.throws(() => parseHeaderText('no colon here'), /Name: value/);
});

test('bridge status treats only method-not-found as legacy', async () => {
  const read = (reply) => readBridgeStatus('https://rpc.test', {}, async () =>
    Response.json({ jsonrpc: '2.0', id: 1, ...reply }));
  const result = { claim_limits: { per_claim: '123' }, claim_quorum: { attestors: [] } };
  assert.deepEqual(await read({ result }), result);
  assert.equal(await read({ error: { code: -32601 } }), null);
  await assert.rejects(read({ error: { code: -32000 } }), /RPC error/);
  await assert.rejects(read({ id: 2, result }), /invalid RPC/);
  await assert.rejects(read({ result: {} }), /incomplete/);
  await assert.rejects(readBridgeStatus('https://rpc.test', {}, async () =>
    new Response('Bad Gateway', { status: 502 })), /HTTP 502/);
});

test('bridge status aborts a stalled read without falling back to legacy behavior', async () => {
  const stalled = async (_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 1000);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
  await assert.rejects(readBridgeStatus('https://rpc.test', {}, stalled, 10), { name: 'TimeoutError' });
});
