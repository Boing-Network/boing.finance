#!/usr/bin/env node
/**
 * Smoke test helper: lock native BOING on Boing for a mint on Base (`BridgeLockToBase`).
 *
 *   BOING_SECRET_FILE=./test-account.key node smoke-lock.mjs <amount BOING> <0xBaseRecipient>
 *
 * Use a throwaway testnet account (faucet-funded), not a validator or treasury key.
 * Prints the tx id; the relayer then mints `amount - 0.5%` (minus the vault's own 0.5%) on Base.
 */
import { readFile } from 'node:fs/promises';
import * as ed from '@noble/ed25519';
import { parseUnits, getAddress } from 'ethers';
import { createClient, fetchNextNonce, signTransactionInputForClient } from '@boing-network/boing-sdk';
import { bridgeEscrowAccount, bytesToHex, hexToBytes, pairedBaseChainId, parseKeyList } from './lib.mjs';

const [amountArg, recipientArg] = process.argv.slice(2);
if (!amountArg || !recipientArg || !process.env.BOING_SECRET_FILE) {
  console.error('usage: BOING_SECRET_FILE=<file> [BOING_RPC=…] node smoke-lock.mjs <amount BOING> <0xBaseRecipient>');
  process.exit(1);
}
const BOING_RPC = process.env.BOING_RPC || 'https://testnet-rpc.boing.network/';
const boing = createClient({ baseUrl: BOING_RPC });
const [k] = parseKeyList(await readFile(process.env.BOING_SECRET_FILE, 'utf8'));
const sk = hexToBytes(k);
const pub = await ed.getPublicKeyAsync(sk);
const info = await boing.getNetworkInfo();
if (info.bridge_activation_height == null) throw new Error('bridge is not active on this Boing network');
const destChainId = pairedBaseChainId(info.chain_id);
const amount = parseUnits(amountArg, 18);
const recipient = hexToBytes(getAddress(recipientArg));
const access = [pub, bridgeEscrowAccount()];
const tx = {
  nonce: await fetchNextNonce(boing, bytesToHex(pub)),
  sender: pub,
  payload: { kind: 'bridgeLockToBase', amount, destChainId, destRecipient: recipient },
  accessList: { read: access, write: access },
};
const res = await boing.submitTransaction(await signTransactionInputForClient(boing, tx, sk));
const id = res.tx_id || res.tx_hash;
console.log(`locked ${amountArg} BOING → ${getAddress(recipientArg)} on chain ${destChainId}: tx ${id}`);
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const rc = await boing.getTransactionReceipt(id).catch(() => null);
  if (!rc) continue;
  console.log(rc.success ? `included at height ${rc.block_height}` : `FAILED: ${rc.error}`);
  process.exit(rc.success ? 0 : 1);
}
console.log('not included after 60 s; check the explorer');
