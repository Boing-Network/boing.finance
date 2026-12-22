/**
 * Pure helpers for the Boing ↔ Base relayer. Every digest here must match, byte for byte:
 * - boing.network `crates/boing-primitives/src/bridge.rs` (BLAKE3 burn digest, escrow, claim id)
 * - `contracts/bridge/src/BoingBridgeVault.sol` (keccak mint digest, burn id)
 * `lib.test.mjs` pins them to vectors printed by the Rust code and to the vault's own `mintDigest`.
 */
import { blake3 } from '@noble/hashes/blake3';
import { AbiCoder, keccak256, solidityPackedKeccak256, getAddress } from 'ethers';

export const BRIDGE_FEE_BPS = 50n;
export const BPS_DENOM = 10_000n;
export const BOING_MAINNET_CHAIN_ID = 6914n;
export const BASE_MAINNET_CHAIN_ID = 8453n;
export const BASE_SEPOLIA_CHAIN_ID = 84532n;

const enc = new TextEncoder();
const BURN_ATTEST_DOMAIN = enc.encode('boing.bridge.burn.v2\0');
const ESCROW_DOMAIN = enc.encode('BOING_BRIDGE_ESCROW_V1');
const CLAIM_USED_DOMAIN = enc.encode('BOING_BRIDGE_CLAIM_USED_V1');
const CLAIM_ID_DOMAIN = enc.encode('BOING_BRIDGE_CLAIM_ID_V1');

export const MINT_TYPEHASH = keccak256(
  enc.encode(
    'MintAttestation(uint64 sourceChainId,bytes32 sourceTxHash,uint64 lockNonce,address recipient,uint256 amount,uint64 destChainId,address vault)',
  ),
);

export const BURNED_TO_BOING_TOPIC = keccak256(
  enc.encode('BurnedToBoing(bytes32,address,bytes32,uint256,uint256,uint256,uint64)'),
);

// ---- byte helpers ---------------------------------------------------------------------------

export function hexToBytes(hex) {
  const h = String(hex).replace(/^0x/i, '');
  if (h.length % 2 !== 0 || /[^0-9a-f]/i.test(h)) throw new Error(`bad hex: ${hex}`);
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(b) {
  return '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function concat(...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function u64le(n) {
  const v = BigInt(n);
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new RangeError('u64 out of range');
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}

export function u128le(n) {
  const v = BigInt(n);
  if (v < 0n || v >= 1n << 128n) throw new RangeError('u128 out of range');
  return concat(u64le(v & 0xffff_ffff_ffff_ffffn), u64le(v >> 64n));
}

export function readU64le(bytes, offset = 0) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(offset, true);
}

export function need32(b, what) {
  if (!(b instanceof Uint8Array) || b.length !== 32) throw new Error(`${what} must be 32 bytes`);
  return b;
}

// ---- protocol rules -------------------------------------------------------------------------

/** Mirrors `bridge_paired_base_chain_id`: mainnet ↔ Base mainnet, everything else ↔ Base Sepolia. */
export function pairedBaseChainId(boingChainId) {
  return BigInt(boingChainId) === BOING_MAINNET_CHAIN_ID ? BASE_MAINNET_CHAIN_ID : BASE_SEPOLIA_CHAIN_ID;
}

/** `bridge_fee_split` / `_splitFee`: fee = amount * 50 / 10000, net = amount - fee. */
export function feeSplit(amount) {
  const a = BigInt(amount);
  const fee = (a * BRIDGE_FEE_BPS) / BPS_DENOM;
  return { net: a - fee, fee };
}

export function bridgeEscrowAccount() {
  return blake3(ESCROW_DOMAIN);
}

export function claimIdFromBurn(sourceChainId, burnId, burnNonce) {
  return blake3(concat(CLAIM_ID_DOMAIN, u64le(sourceChainId), need32(burnId, 'burnId'), u64le(burnNonce)));
}

export function claimConsumedKey(claimId) {
  return blake3(concat(CLAIM_USED_DOMAIN, need32(claimId, 'claimId')));
}

/** `bridge_burn_signable_hash` — what Boing validators Ed25519-sign for `BridgeClaimFromBase`. */
export function burnSignableHash({ boingChainId, sourceChainId, burnId, burnNonce, recipient, amount }) {
  return blake3(
    concat(
      BURN_ATTEST_DOMAIN,
      u64le(boingChainId),
      u64le(sourceChainId),
      need32(burnId, 'burnId'),
      u64le(burnNonce),
      need32(recipient, 'recipient'),
      u128le(amount),
    ),
  );
}

/**
 * bincode of `BridgeAttestationEvidence { digest: [u8;32], attestations: Vec<{ attester: AccountId, signature: Signature }> }`
 * = digest(32) ‖ u64 count ‖ per item: attester(32) ‖ u64(64) ‖ sig(64). `Signature` uses serialize_bytes.
 */
export function encodeAttestationEvidence(digest, attestations) {
  need32(digest, 'digest');
  const parts = [digest, u64le(attestations.length)];
  for (const a of attestations) {
    need32(a.attester, 'attester');
    if (!(a.signature instanceof Uint8Array) || a.signature.length !== 64) {
      throw new Error('attestation signature must be 64 bytes');
    }
    parts.push(a.attester, u64le(64), a.signature);
  }
  return concat(...parts);
}

/** `BoingBridgeVault.mintDigest` (abi.encode, so every field is a 32-byte word). */
export function mintDigest({ sourceChainId, sourceTxHash, lockNonce, recipient, amount, destChainId, vault }) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'uint64', 'bytes32', 'uint64', 'address', 'uint256', 'uint64', 'address'],
      [MINT_TYPEHASH, sourceChainId, sourceTxHash, lockNonce, getAddress(recipient), amount, destChainId, getAddress(vault)],
    ),
  );
}

/** `BoingBridgeVault.burnToBoing` burn id (V2, abi.encodePacked). */
export function vaultBurnId({ localChainId, blockChainId, vault, boingChainId, from, boingRecipient, amount, net, burnNonce }) {
  return solidityPackedKeccak256(
    ['string', 'uint64', 'uint256', 'address', 'uint64', 'address', 'bytes32', 'uint256', 'uint256', 'uint64'],
    ['BOING_BRIDGE_BURN_V2', localChainId, blockChainId, vault, boingChainId, from, boingRecipient, amount, net, burnNonce],
  );
}

/**
 * A successful `BridgeLockToBase` from a block (with receipts) → the mint it entitles.
 * Receipt `return_data` = lock_nonce u64 LE ‖ dest_chain_id u64 LE ‖ dest_recipient(20).
 * Returns null for anything that is not a successful lock. Throws if payload and receipt disagree.
 */
export function lockFromBlockTx(tx, receipt) {
  const p = tx?.payload?.BridgeLockToBase;
  if (!p || !receipt || receipt.success !== true) return null;
  const rd = hexToBytes(receipt.return_data || '0x');
  if (rd.length !== 36) throw new Error(`lock ${receipt.tx_id}: return_data is ${rd.length} bytes, want 36`);
  const lockNonce = readU64le(rd, 0);
  const destChainId = readU64le(rd, 8);
  const destRecipient = bytesToHex(rd.slice(16, 36));
  if (BigInt(p.dest_chain_id) !== destChainId) throw new Error(`lock ${receipt.tx_id}: dest chain mismatch`);
  if (String(p.dest_recipient).toLowerCase() !== destRecipient.toLowerCase()) {
    throw new Error(`lock ${receipt.tx_id}: recipient mismatch`);
  }
  const gross = BigInt(p.amount);
  const { net } = feeSplit(gross);
  return {
    sourceTxHash: receipt.tx_id,
    blockHeight: receipt.block_height,
    sender: tx.sender,
    lockNonce,
    destChainId,
    recipient: getAddress(destRecipient),
    grossAmount: gross,
    // What Boing escrowed and therefore what the vault may mint (it takes its own fee from this).
    mintAmount: net,
  };
}

/** Parse key material: one hex secret per line or comma; blank lines and `#` comments ignored. */
export function parseKeyList(text) {
  return String(text || '')
    .split(/[\n,]/)
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean);
}

/**
 * True when `got` (a log from a receipt fetched through another Base RPC) is the same event as
 * `want` (the log the relayer is about to sign for): same block, tx, position, emitter, topics and
 * data. Used to cross-check burns, so one lying RPC can't get a claim signed.
 */
export function sameLog(want, got) {
  if (!want || !got) return false;
  const eqHex = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  const topicsA = want.topics || [];
  const topicsB = got.topics || [];
  return (
    eqHex(want.address, got.address) &&
    eqHex(want.blockHash, got.blockHash) &&
    eqHex(want.transactionHash, got.transactionHash) &&
    Number(want.blockNumber) === Number(got.blockNumber) &&
    Number(want.index) === Number(got.index) &&
    eqHex(want.data, got.data) &&
    topicsA.length === topicsB.length &&
    topicsA.every((t, i) => eqHex(t, topicsB[i]))
  );
}

/**
 * Before a claim is signed: the burn must be recorded by the vault on the primary RPC, and every
 * verifier (an independent Base RPC: `{ url, provider, vault }`) must return a successful receipt
 * holding the same log, final by `safeHead(provider)`, with `burnRecorded` true. Throws otherwise.
 */
export async function confirmBurnOnChain({ log, burnId, tag, vault, verifiers, safeHead }) {
  if (!(await vault.burnRecorded(burnId))) throw new Error(`${tag}: vault.burnRecorded is false on BASE_RPC; NOT signed`);
  for (const v of verifiers) {
    const rc = await v.provider.getTransactionReceipt(log.transactionHash);
    if (!rc || rc.status !== 1) throw new Error(`${tag}: ${v.url} has no successful receipt for ${log.transactionHash}; NOT signed`);
    if (!(rc.logs || []).some((x) => sameLog(log, x))) throw new Error(`${tag}: ${v.url} does not show this burn log; NOT signed`);
    const fin = await safeHead(v.provider);
    if (rc.blockNumber > fin) throw new Error(`${tag}: block ${rc.blockNumber} not final on ${v.url} yet (at ${fin})`);
    if (!(await v.vault.burnRecorded(burnId))) throw new Error(`${tag}: vault.burnRecorded is false on ${v.url}; NOT signed`);
  }
}

/** HTTP headers from `Name: value` lines (BOING_RPC_HEADERS_FILE). Blank lines and `#` comments are skipped. */
export function parseHeaderText(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    const name = i > 0 ? line.slice(0, i).trim() : '';
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error('BOING_RPC_HEADERS_FILE: each line must be `Name: value`');
    out[name] = line.slice(i + 1).trim();
  }
  return out;
}

/** Only method-not-found indicates a legacy node. The relay loop backs off on outages. */
export async function readBridgeStatus(url, headers, fetchImpl = fetch, timeoutMs = 10_000) {
  const method = 'boing_getBridgeStatus';
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(method + ': HTTP ' + res.status);
  const body = await res.json();
  if (body?.jsonrpc !== '2.0' || body.id !== 1) throw new Error(method + ': invalid RPC response');
  if (body.error) {
    if (body.error.code === -32601) return null;
    throw new Error(method + ': RPC error ' + body.error.code);
  }
  const status = body.result;
  if (!Array.isArray(status?.claim_quorum?.attestors) || !('claim_limits' in status)) {
    throw new Error(method + ': incomplete bridge status');
  }
  return status;
}

export function checkVerifierHosts(primary, others) {
  const hosts = [primary, ...others].map(url => new URL(url).hostname.toLowerCase().replace(/\.$/, ''));
  if (new Set(hosts).size !== hosts.length) throw new Error('Base providers must have distinct hosts');
}

function height(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid Base height');
  return n;
}

// A lower finalized tag must stall a scan, never rewind a durable cursor.
export async function agreedHead(providers, safeHead, cursor) {
  height(cursor);
  const heads = await Promise.all(providers.map(p => safeHead(p)));
  const head = Math.min(...heads.map(height));
  if (head < cursor) throw new Error(`Base finality behind checkpoint (${head} < ${cursor}); waiting`);
  if (head === cursor) return head;
  await agreeBlock(providers, head);
  if (cursor > 0) await agreeBlock(providers, cursor);
  return head;
}

async function agreeBlock(providers, n) {
  const blocks = await Promise.all(providers.map(p => p.getBlock(n)));
  const hashes = blocks.map(b => {
    if (b?.number !== n || !/^0x[a-f0-9]{64}$/i.test(b.hash)) throw new Error(`Missing Base block ${n}`);
    return b.hash.toLowerCase();
  });
  if (new Set(hashes).size !== 1) throw new Error(`Base hash disagreement at ${n}`);
}

// Only the log query is split. Finality, block hashes and receipts use the original provider.
export async function alchemyLogs(provider, filter, wait = ms => new Promise(r => setTimeout(r, ms))) {
  const start = height(filter.fromBlock), end = height(filter.toBlock);
  if (end < start || end - start >= 200) throw new Error('Invalid Alchemy page');
  const result = [];
  for (let page = start; page <= end; page += 50) {
    if (page !== start) await wait(1650);
    const slices = [];
    for (let fromBlock = page; fromBlock <= Math.min(page + 49, end); fromBlock += 10) {
      const toBlock = Math.min(fromBlock + 9, end);
      slices.push((async () => {
        const logs = await provider.getLogs({ ...filter, fromBlock, toBlock });
        if (!Array.isArray(logs) || logs.some(l => l.removed || height(l.blockNumber) < fromBlock ||
            l.blockNumber > toBlock)) throw new Error('Invalid Alchemy slice');
        return logs;
      })());
    }
    result.push(...(await Promise.all(slices)).flat());
  }
  return result;
}

// A bounded pass lets the single writer serve the opposite direction during replay.
export async function scanPages(cursor, head, size, visit, singlePage, wait) {
  height(cursor); height(head);
  if (cursor > head || !Number.isSafeInteger(size) || size < 1) throw new Error('Invalid scan bounds');
  while (cursor < head) {
    const to = Math.min(head, cursor + size);
    await visit(cursor + 1, to);
    cursor = to;
    if (singlePage) break;
    if (cursor < head) await wait(2500);
  }
  return cursor < head;
}

// Compare even empty ranges. A dropped log must not become a permanent skipped burn.
export async function agreedLogs(providers, filter) {
  const batches = await Promise.all(providers.map(p => p.getLogs(filter)));
  for (const logs of batches) {
    if (!Array.isArray(logs) || logs.some(l => l.removed || height(l.blockNumber) < filter.fromBlock ||
        l.blockNumber > filter.toBlock || !Number.isSafeInteger(l.index))) throw new Error('Invalid Base log range');
    logs.sort((a,b) => a.blockNumber - b.blockNumber || a.index - b.index);
  }
  const [first, ...others] = batches;
  if (others.some(logs => logs.length !== first.length || logs.some((l,i) => !sameLog(first[i], l)))) {
    throw new Error(`Base burn log disagreement at ${filter.fromBlock}-${filter.toBlock}`);
  }
  return first;
}

export function requireClaimQuorum(status, ids) {
  const q = status?.claim_quorum;
  if (!Number.isSafeInteger(q?.needed) || q.needed < 1 || !Array.isArray(q.attestors) ||
      q.counting !== q.attestors.length || status.as_of_height == null || status.active_from_height == null ||
      status.as_of_height < status.active_from_height) throw new Error('Claim quorum unavailable or inactive');
  const loaded = new Set(ids.map(id => id.toLowerCase()));
  const matched = new Set(q.attestors.filter(a => a.registered && loaded.has(a.attestor.toLowerCase()))
    .map(a => a.attestor.toLowerCase()));
  if (matched.size < q.needed) throw new Error(`Registered claim quorum insufficient (${matched.size}/${q.needed})`);
}

// L1 data fees on rollups are separate from the execution gas limit.
export function cappedMintFees(estimate, fees, limit) {
  const gasLimit = (estimate * 12n + 9n) / 10n;
  const { maxFeePerGas, maxPriorityFeePerGas } = fees;
  if (estimate <= 0n || maxFeePerGas == null || maxPriorityFeePerGas == null ||
      maxFeePerGas <= 0n || maxPriorityFeePerGas < 0n || maxPriorityFeePerGas > maxFeePerGas ||
      gasLimit * maxFeePerGas > limit) throw new Error('Mint execution fee unavailable or above cap');
  return { gasLimit, maxFeePerGas, maxPriorityFeePerGas };
}
