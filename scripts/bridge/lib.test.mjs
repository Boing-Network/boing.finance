import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import {
  agreedHead, agreedLogs, cappedMintFees, checkVerifierHosts, requireClaimQuorum,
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

const provider = (head, byte = '1', logs = []) => ({
  head, getBlock: async number => ({ number, hash: '0x' + byte.repeat(64) }), getLogs: async () => [...logs],
});
const safe = async p => p.head;
test('scan only the common finalized range, never rewind', async () => {
  const ps = [provider(111), provider(105), provider(109)];
  assert.equal(await agreedHead(ps, safe, 100), 105);
  assert.equal(await agreedHead(ps, safe, 105), 105);
  await assert.rejects(agreedHead(ps, safe, 106), /behind/);
  await assert.rejects(agreedHead([provider(NaN)], safe, 100), /Invalid/);
});
test('disagreeing hashes, missing block and RPC failure stop advancement', async () => {
  await assert.rejects(agreedHead([provider(5), provider(6,'2')], safe, 2), /disagreement/);
  const p = provider(6);
  p.getBlock = async n => n === 2 ? null : provider(6).getBlock(n);
  await assert.rejects(agreedHead([p], safe, 2), /Missing/);
  await assert.rejects(agreedHead([p], async () => { throw Error('timeout'); }, 2), /timeout/);
});
test('empty, omitted, removed and reordered logs', async () => {
  const filter = {fromBlock: 2, toBlock: 4};
  const a = {index: 1, blockNumber: 3, data:'0x01'};
  const b = {...a, index: 2};
  const logs = (...ls) => provider(6,'1',ls);
  assert.deepEqual(await agreedLogs([logs(),logs()],filter), []);
  assert.deepEqual(await agreedLogs([logs(b,a),logs(a,b)],filter), [a,b]);
  await assert.rejects(agreedLogs([logs(),logs(a)],filter), /disagreement/);
  await assert.rejects(agreedLogs([logs(a),logs({...a, data:'0x02'})],filter), /disagreement/);
  await assert.rejects(agreedLogs([logs({...a, removed:true})],filter), /Invalid/);
});
test('paths or alternate ports cannot duplicate a verifier', () => {
  assert.throws(() => checkVerifierHosts('https://a.test', ['https://b.test','https://B.test.:9090/x']), /distinct/);
});
test('only active, registered, distinct claim keys count', () => {
  const q = {needed:1, counting:1, attestors:[{registered:false, attestor:'A'}]};
  const bs = {as_of_height:4, active_from_height:5, claim_quorum:q};
  assert.throws(() => requireClaimQuorum(bs,['a']), /inactive/);
  bs.as_of_height++;
  assert.throws(() => requireClaimQuorum(bs,['a']), /insufficient/);
  q.attestors[0].registered=true;
  requireClaimQuorum(bs,['a']);
  assert.throws(() => requireClaimQuorum(bs,['b']), /insufficient/);
  q.needed=q.counting=2;
  q.attestors.push(q.attestors[0]);
  assert.throws(() => requireClaimQuorum(bs,['a','a']), /insufficient/);
});

test('mint execution cap includes gas estimate headroom and requires fee data', () => {
  const fees = { maxFeePerGas: 5n, maxPriorityFeePerGas: 1n };
  assert.deepEqual(cappedMintFees(11n, fees, 70n), {gasLimit: 14n, ...fees});
  assert.throws(() => cappedMintFees(11n, fees, 69n), /above cap/);
  assert.throws(() => cappedMintFees(11n, {}, 70n), /unavailable/);
});
import { alchemyLogs, scanPages } from './lib.mjs';
const noWait = async () => {};
test('Alchemy page has no gaps, preserves filters and limits fanout', async () => {
  for (const length of [1,10,11,49,50,51,199,200]) {
    const seen = [], waits = [];
    const filter = { fromBlock: 42, toBlock: 41 + length, address:'vault', topics:['burn'] };
    const getLogs = async f => {
      assert.equal(f.address, filter.address); assert.deepEqual(f.topics, filter.topics);
      assert.ok(f.toBlock - f.fromBlock <= 9);
      for(let i=f.fromBlock;i<=f.toBlock;i++) seen.push(i);
      return [{blockNumber:f.toBlock,index:0}];
    };
    const result = await alchemyLogs({getLogs},filter,async ms => waits.push(ms));
    assert.deepEqual(seen, Array.from({length},(_,i)=>42+i));
    assert.equal(result.length,Math.ceil(length/10));
    assert.deepEqual(waits,Array(Math.ceil(length/50)-1).fill(1650));
  }
});
test('invalid slice, missing event or failed RPC cannot commit a page', async () => {
  const filter = {fromBlock:1,toBlock:20};
  const empty = {getLogs:async()=>[]};
  for (const getLogs of [async()=>null, async()=>[{blockNumber:11,index:0}],
      async()=>[{blockNumber:1,index:0,removed:true}], async()=>{throw Error('429')},
      async f=>f.fromBlock===1?[{blockNumber:1,index:0}]:[]]) {
    let checkpoint=0;
    await assert.rejects(scanPages(0,20,20,async (fromBlock,toBlock)=>{
      await agreedLogs([empty,{getLogs:f=>alchemyLogs({getLogs},f,noWait)},empty],{fromBlock,toBlock});
      checkpoint=toBlock;
    },true,noWait));
    assert.equal(checkpoint,0);
  }
  await assert.rejects(alchemyLogs(empty,{...filter,toBlock:201}));
});
test('run yields for Boing between pages, once drains the same inclusive ranges', async () => {
  for (const single of [true,false]) {
    const pages=[]; let cursor=7, turns=0;
    do { turns++; } while(await scanPages(cursor,410,200,async (a,b)=>{pages.push([a,b]);cursor=b},single,noWait));
    assert.deepEqual(pages,[[8,207],[208,407],[408,410]]);
    assert.equal(turns,single?3:1);
    assert.equal(await scanPages(410,410,200,()=>assert.fail(),single,noWait),false);
  }
  await assert.rejects(scanPages(4,3,1,noWait,true,noWait));
  await assert.rejects(scanPages(4,7,0,noWait,true,noWait));
  await assert.rejects(scanPages(4,7,1,async()=>{throw Error('disk')},true,noWait),/disk/);
});
