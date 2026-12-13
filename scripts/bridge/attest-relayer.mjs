#!/usr/bin/env node
/**
 * Boing ↔ Base bridge attestor + relayer (testnet-first, inventory-free).
 *
 *   node attest-relayer.mjs check            Validate config and print status. Signs and sends nothing. (default)
 *   node attest-relayer.mjs once [--dry-run] One pass over both directions, then exit.
 *   node attest-relayer.mjs run  [--dry-run] Keep polling (use under systemd / pm2 / a service).
 *
 * --dry-run finds work and prints what it would sign and send, without signing or sending.
 * --direction=to-base | to-boing           Only one direction (default: both).
 *
 * Boing → Base: a successful `BridgeLockToBase` at a finalized Boing height → every configured
 *   secp256k1 attestor signs the vault's `mintDigest` → `mintWithAttestation` on Base.
 * Base → Boing: a `BurnedToBoing` event at a finalized Base block → every configured Ed25519
 *   attestor signs `bridge_burn_signable_hash` → `BridgeClaimFromBase` on Boing.
 * Both sides re-check on-chain "already consumed" state before signing, so re-runs are harmless.
 *
 * Keys are read from files, never from chat or the repo. See docs/bridge-deploy-runbook.md and
 * relayer.env.example for every variable.
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as ed from '@noble/ed25519';
import { Contract, JsonRpcProvider, Wallet, getAddress, getBytes, hexlify } from 'ethers';
import {
  createClient,
  fetchNextNonce,
  signTransactionInputForClient,
  encodeSignedTransaction,
} from '@boing-network/boing-sdk';
import {
  BURNED_TO_BOING_TOPIC,
  bridgeEscrowAccount,
  burnSignableHash,
  bytesToHex,
  claimConsumedKey,
  claimIdFromBurn,
  encodeAttestationEvidence,
  hexToBytes,
  lockFromBlockTx,
  mintDigest,
  pairedBaseChainId,
  parseKeyList,
  vaultBurnId,
} from './lib.mjs';

const VAULT_ABI = [
  'function owner() view returns (address)',
  'function paused() view returns (bool)',
  'function guardian() view returns (address)',
  'function token() view returns (address)',
  'function boingChainId() view returns (uint64)',
  'function localChainId() view returns (uint64)',
  'function feeBps() view returns (uint16)',
  'function totalStake() view returns (uint256)',
  'function validatorCount() view returns (uint256)',
  'function validators(uint256) view returns (address signer, uint128 stake, bool active)',
  'function validatorIndexPlusOne(address) view returns (uint256)',
  'function maxTotalSupply() view returns (uint256)',
  'function maxPerMint() view returns (uint256)',
  'function mintDigest(uint64,bytes32,uint64,address,uint256,uint64) view returns (bytes32)',
  'function attestationId(bytes32) pure returns (bytes32)',
  'function mintConsumed(bytes32) view returns (bool)',
  'function burnRecorded(bytes32) view returns (bool)',
  'function mintWithAttestation(uint64 sourceChainId, bytes32 sourceTxHash, uint64 lockNonce, address recipient, uint256 amount, bytes signatures)',
  'event BurnedToBoing(bytes32 indexed burnId, address indexed from, bytes32 boingRecipient, uint256 grossAmount, uint256 netAmount, uint256 feeAmount, uint64 burnNonce)',
];

// ---- CLI / env ------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const mode = ['check', 'once', 'run'].find((m) => argv.includes(m)) || 'check';
const dryRun = argv.includes('--dry-run');
const direction = (argv.find((a) => a.startsWith('--direction=')) || '--direction=both').split('=')[1];
if (!['both', 'to-base', 'to-boing'].includes(direction)) die(`unknown --direction=${direction}`);

const env = process.env;
// The attestor signs whatever this RPC says happened, so it must be the validator's own node, not
// a shared gateway (independent audit 2026-12-13). A remote URL still works but warns at startup.
const BOING_RPC = env.BOING_RPC || 'http://127.0.0.1:8545/';
const BASE_RPC = env.BASE_RPC || env.BASE_SEPOLIA_RPC || '';
const VAULT = env.BRIDGE_VAULT || '';
const STATE_FILE = env.RELAYER_STATE_FILE || new URL('./relayer-state.json', import.meta.url).pathname;
const POLL_MS = Math.max(3, Number(env.POLL_SECONDS || 15)) * 1000;
const BASE_FINALITY = (env.BASE_FINALITY || 'finalized').trim(); // finalized | safe | <confirmations>
// Audit 2026-12-13 (pr-83 follow-up): the Ed25519 attestor signs a claim for every BurnedToBoing log
// BASE_RPC reports, and on testnet that one signature is the whole claim quorum. A lying or
// compromised Base RPC could therefore unlock the Boing escrow with an invented burn. Each burn is
// re-checked against every BASE_RPC_VERIFY endpoint (independent providers or your own Base node)
// before signing. With none configured, claims are refused unless BASE_RPC is local or
// ALLOW_SINGLE_BASE_RPC=1 is set explicitly.
const BASE_RPC_VERIFY = (env.BASE_RPC_VERIFY || '').split(',').map((s) => s.trim()).filter(Boolean);
const ALLOW_SINGLE_BASE_RPC = env.ALLOW_SINGLE_BASE_RPC === '1';
const BOING_BLOCKS_PER_PASS = Number(env.BOING_BLOCKS_PER_PASS || 500);
const BASE_LOG_CHUNK = Number(env.BASE_LOG_CHUNK || 2000);
const MAX_MINT_AMOUNT = env.MAX_MINT_AMOUNT ? BigInt(env.MAX_MINT_AMOUNT) : null; // base units (18 dp)
const MAX_CLAIM_AMOUNT = env.MAX_CLAIM_AMOUNT ? BigInt(env.MAX_CLAIM_AMOUNT) : null;

function log(level, msg, extra) {
  const line = `${new Date().toISOString()} ${level.padEnd(5)} ${msg}`;
  if (extra !== undefined) console.log(line, typeof extra === 'string' ? extra : JSON.stringify(extra, jsonBig));
  else console.log(line);
}
function jsonBig(_k, v) {
  return typeof v === 'bigint' ? v.toString() : v;
}
function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

// ---- keys -----------------------------------------------------------------------------------

async function readSecretList(fileVar, rawVar, what) {
  if (env[fileVar]) return parseKeyList(await readFile(env[fileVar], 'utf8'));
  if (env[rawVar]) {
    log('WARN', `${rawVar} holds ${what} in the environment; prefer ${fileVar} (a chmod 600 file).`);
    return parseKeyList(env[rawVar]);
  }
  return [];
}

async function loadEcdsaWallets(provider) {
  const wallets = [];
  const stores = parseKeyList(env.ATTESTOR_ECDSA_KEYSTORES || '');
  if (stores.length) {
    if (!env.ATTESTOR_KEYSTORE_PASSWORD_FILE) die('ATTESTOR_ECDSA_KEYSTORES needs ATTESTOR_KEYSTORE_PASSWORD_FILE');
    const password = (await readFile(env.ATTESTOR_KEYSTORE_PASSWORD_FILE, 'utf8')).replace(/\r?\n$/, '');
    for (const p of stores) {
      const w = await Wallet.fromEncryptedJson(await readFile(p, 'utf8'), password);
      wallets.push(w.connect(provider));
    }
  }
  for (const k of await readSecretList('ATTESTOR_ECDSA_KEYS_FILE', 'ATTESTOR_ECDSA_KEYS', 'secp256k1 keys')) {
    wallets.push(new Wallet(k.startsWith('0x') ? k : `0x${k}`, provider));
  }
  return wallets;
}

async function loadEd25519Secrets() {
  const out = [];
  for (const k of await readSecretList('ATTESTOR_ED25519_SECRETS_FILE', 'ATTESTOR_ED25519_SECRETS', 'Ed25519 secrets')) {
    const sk = hexToBytes(k);
    if (sk.length !== 32) die('each Ed25519 secret must be 32 bytes of hex (the validator key format)');
    out.push({ sk, pub: await ed.getPublicKeyAsync(sk) });
  }
  return out;
}

async function loadBoingSubmitter(edAttestors) {
  if (env.BOING_SUBMITTER_SECRET_FILE) {
    const [k] = parseKeyList(await readFile(env.BOING_SUBMITTER_SECRET_FILE, 'utf8'));
    const sk = hexToBytes(k);
    return { sk, pub: await ed.getPublicKeyAsync(sk) };
  }
  return edAttestors[0] || null;
}

async function loadBaseSubmitter(provider, ecdsaWallets) {
  if (env.BASE_SUBMITTER_KEY_FILE) {
    const [k] = parseKeyList(await readFile(env.BASE_SUBMITTER_KEY_FILE, 'utf8'));
    return new Wallet(k.startsWith('0x') ? k : `0x${k}`, provider);
  }
  return ecdsaWallets[0] || null;
}

// ---- state ----------------------------------------------------------------------------------

async function loadState() {
  if (!existsSync(STATE_FILE)) return { boingHeight: null, baseBlock: null, refused: [] };
  return JSON.parse(await readFile(STATE_FILE, 'utf8'));
}
async function saveState(s) {
  if (dryRun) return; // a dry run must not move the cursors past work it did not do
  const tmp = `${STATE_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(s, jsonBig, 2));
  await rename(tmp, STATE_FILE);
}

// ---- setup + checks -------------------------------------------------------------------------

function isLocalUrl(u) {
  try {
    const h = new URL(u).hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '::1' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
  } catch {
    return false;
  }
}

async function setup() {
  if (!BASE_RPC) die('set BASE_RPC (Base Sepolia JSON-RPC URL)');
  if (!isLocalUrl(BOING_RPC)) {
    log('WARN', `BOING_RPC ${BOING_RPC} is not a local node. Mints are signed from what it reports, so whoever runs or intercepts it can get fake locks signed. Point it at this validator's own RPC.`);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(VAULT)) die('set BRIDGE_VAULT to the deployed BoingBridgeVault address');

  const boing = createClient({ baseUrl: BOING_RPC });
  const provider = new JsonRpcProvider(BASE_RPC);
  const vault = new Contract(getAddress(VAULT), VAULT_ABI, provider);

  const [info, net, code] = await Promise.all([
    boing.getNetworkInfo(),
    provider.getNetwork(),
    provider.getCode(VAULT),
  ]);
  if (code === '0x') die(`no contract at BRIDGE_VAULT ${VAULT} on chain ${net.chainId}`);
  if (info.chain_id == null) die('Boing RPC does not report chain_id (node needs BOING_CHAIN_ID)');
  const boingChainId = BigInt(info.chain_id);
  const baseChainId = net.chainId;
  const [vBoing, vLocal] = await Promise.all([vault.boingChainId(), vault.localChainId()]);
  if (vBoing !== boingChainId) die(`vault boingChainId ${vBoing} != Boing RPC chain ${boingChainId}`);
  if (vLocal !== baseChainId) die(`vault localChainId ${vLocal} != Base RPC chain ${baseChainId}`);
  if (pairedBaseChainId(boingChainId) !== baseChainId) {
    die(`Boing chain ${boingChainId} pairs with Base ${pairedBaseChainId(boingChainId)}, not ${baseChainId}`);
  }

  const ecdsa = await loadEcdsaWallets(provider);
  const edAttestors = await loadEd25519Secrets();
  const baseSubmitter = await loadBaseSubmitter(provider, ecdsa);

  const verifiers = [];
  for (const url of BASE_RPC_VERIFY) {
    const vp = new JsonRpcProvider(url);
    const vnet = await vp.getNetwork();
    if (vnet.chainId !== baseChainId) die(`BASE_RPC_VERIFY ${url} is chain ${vnet.chainId}, not ${baseChainId}`);
    verifiers.push({ url, provider: vp, vault: new Contract(getAddress(VAULT), VAULT_ABI, vp) });
  }
  if (verifiers.length === 0 && !isLocalUrl(BASE_RPC)) {
    if (ALLOW_SINGLE_BASE_RPC) {
      log('WARN', `Base -> Boing claims trust ${BASE_RPC} alone (ALLOW_SINGLE_BASE_RPC=1). Whoever runs it can get invented burns signed.`);
    } else {
      log('WARN', 'Base -> Boing claims are refused: set BASE_RPC_VERIFY to one or more independent Base RPCs (or ALLOW_SINGLE_BASE_RPC=1 to accept the risk).');
    }
  }
  const boingSubmitter = await loadBoingSubmitter(edAttestors);

  return {
    boing, provider, vault, info, boingChainId, baseChainId, ecdsa, edAttestors, baseSubmitter, boingSubmitter, verifiers,
    escrow: bridgeEscrowAccount(),
  };
}

async function printStatus(ctx) {
  const { boing, provider, vault, info, boingChainId, baseChainId, ecdsa, edAttestors, baseSubmitter, boingSubmitter } = ctx;
  const activation = info.bridge_activation_height ?? null;
  log('INFO', `Boing ${BOING_RPC} chain=${boingChainId} head=${info.head_height} finalized=${info.finalized_height} bridge_activation_height=${activation ?? 'never (bridge off)'}`);
  if (activation == null) log('WARN', 'Boing bridge is not activated: locks and claims are refused until every node sets BOING_BRIDGE_ACTIVATION_HEIGHT.');

  const [owner, paused, guardian, token, feeBps, totalStake, count, capT, capM] = await Promise.all([
    vault.owner(), vault.paused(), vault.guardian(), vault.token(), vault.feeBps(), vault.totalStake(),
    vault.validatorCount(), vault.maxTotalSupply(), vault.maxPerMint(),
  ]);
  log('INFO', `Vault ${vault.target} on Base ${baseChainId}`, { owner, guardian, token, paused, feeBps, totalStake, validators: count, maxTotalSupply: capT, maxPerMint: capM });
  if (paused) log('WARN', 'vault is PAUSED: mints and burns revert until the owner calls unpause().');
  if (totalStake === 0n) log('WARN', 'vault has no attestors yet: run replaceValidatorSet (see runbook step 4).');

  let signed = 0n;
  for (const w of ecdsa) {
    const idx = await vault.validatorIndexPlusOne(w.address);
    if (idx === 0n) {
      log('WARN', `ECDSA attestor ${w.address} is NOT registered on the vault; its signatures would be rejected.`);
      continue;
    }
    const v = await vault.validators(idx - 1n);
    log('INFO', `ECDSA attestor ${w.address} stake=${v.stake} active=${v.active}`);
    if (v.active) signed += v.stake;
  }
  if (ecdsa.length === 0) log('WARN', 'no ECDSA attestor keys loaded (Boing → Base mints need them).');
  else if (totalStake > 0n && signed * 3n < totalStake * 2n) {
    log('WARN', `loaded ECDSA attestors hold ${signed}/${totalStake} vault stake, below 2/3: mints will revert QuorumNotMet.`);
  }

  // Claims need attestations from ⌈2n/3⌉ of the consensus validator set (boing.network bridge
  // quorum fix, 2026-12). Older nodes weighted by bonded stake instead; see the runbook.
  // In open-validator (anchor) mode only the active anchors count, as for block commits.
  const vr = await boing.getValidators().catch(() => null);
  const members = (vr?.validators || []).filter((v) => v.in_set);
  const anchors = vr?.open ? members.filter((v) => v.kind === 'anchor') : [];
  const inSet = new Set((anchors.length ? anchors : members).map((v) => String(v.id).toLowerCase()));
  let mine = 0;
  for (const a of edAttestors) {
    const id = bytesToHex(a.pub);
    const member = inSet.has(id);
    if (member) mine++;
    log(member ? 'INFO' : 'WARN', `Ed25519 attestor ${id} ${member ? 'is in' : 'is NOT in'} the claim electorate (${anchors.length ? 'active anchors' : 'consensus validator set'})`);
  }
  if (vr && edAttestors.length) {
    const n = inSet.size;
    const need = Math.ceil((2 * n) / 3);
    log(mine >= need ? 'INFO' : 'WARN', `claim quorum: ${mine} of ${n} validators loaded, need ${need}`);
  }
  if (edAttestors.length === 0) log('WARN', 'no Ed25519 attestor secrets loaded (Base → Boing claims need them).');

  if (baseSubmitter) {
    const bal = await provider.getBalance(baseSubmitter.address);
    log('INFO', `Base submitter ${baseSubmitter.address} balance=${bal} wei`);
    if (bal === 0n) log('WARN', '  Base submitter has no ETH for gas.');
  }
  if (boingSubmitter) {
    const acct = await boing.getAccount(bytesToHex(boingSubmitter.pub)).catch(() => null);
    log('INFO', `Boing submitter ${bytesToHex(boingSubmitter.pub)} balance=${acct?.balance ?? '0'}`);
  }
  const esc = await boing.getAccount(bytesToHex(ctx.escrow)).catch(() => null);
  log('INFO', `Boing escrow ${bytesToHex(ctx.escrow)} balance=${esc?.balance ?? '0'}`);
  if (MAX_MINT_AMOUNT != null) log('INFO', `relayer refuses mints above ${MAX_MINT_AMOUNT}`);
  if (MAX_CLAIM_AMOUNT != null) log('INFO', `relayer refuses claims above ${MAX_CLAIM_AMOUNT}`);
}

// ---- Boing → Base ---------------------------------------------------------------------------

async function passToBase(ctx, state) {
  const { boing, vault, boingChainId, baseChainId, ecdsa, baseSubmitter } = ctx;
  const info = await boing.getNetworkInfo();
  const activation = info.bridge_activation_height;
  if (activation == null) return;
  if (state.boingHeight == null) {
    state.boingHeight = Number(env.BOING_START_HEIGHT ?? activation) - 1;
  }
  const finalized = Number(info.finalized_height ?? info.head_height);
  const to = Math.min(finalized, state.boingHeight + BOING_BLOCKS_PER_PASS);

  for (let h = state.boingHeight + 1; h <= to; h++) {
    const block = await boing.getBlockByHeight(h, true, false);
    if (!block) throw new Error(`Boing block ${h} not found`);
    const txs = block.transactions || [];
    for (let i = 0; i < txs.length; i++) {
      const lock = lockFromBlockTx(txs[i], block.receipts?.[i]);
      if (!lock) continue;
      await handleLock(ctx, state, lock);
    }
    state.boingHeight = h;
    await saveState(state);
  }

  async function handleLock(ctx, state, lock) {
    const tag = `lock ${lock.sourceTxHash} nonce=${lock.lockNonce} → ${lock.recipient} mint=${lock.mintAmount}`;
    if (lock.destChainId !== baseChainId) {
      log('WARN', `${tag}: destination chain ${lock.destChainId} is not this vault's chain; skipped`);
      return;
    }
    if (MAX_MINT_AMOUNT != null && lock.mintAmount > MAX_MINT_AMOUNT) {
      log('WARN', `${tag}: above MAX_MINT_AMOUNT; NOT signed. Mint it by hand after review.`);
      state.refused.push({ kind: 'mint', ...lock });
      return;
    }
    const local = mintDigest({
      sourceChainId: boingChainId, sourceTxHash: lock.sourceTxHash, lockNonce: lock.lockNonce,
      recipient: lock.recipient, amount: lock.mintAmount, destChainId: baseChainId, vault: vault.target,
    });
    const onchain = await vault.mintDigest(boingChainId, lock.sourceTxHash, lock.lockNonce, lock.recipient, lock.mintAmount, baseChainId);
    if (onchain !== local) throw new Error(`${tag}: vault mintDigest ${onchain} != local ${local} (wrong vault build?)`);
    const id = await vault.attestationId(onchain);
    if (await vault.mintConsumed(id)) {
      log('INFO', `${tag}: already minted`);
      return;
    }
    if (dryRun) {
      log('DRY', `${tag}: would sign digest ${onchain} with ${ecdsa.length} attestor(s) and call mintWithAttestation`);
      return;
    }
    const sigs = [];
    for (const w of ecdsa) {
      if ((await vault.validatorIndexPlusOne(w.address)) === 0n) continue;
      sigs.push(w.signMessageSync(getBytes(onchain)));
    }
    if (sigs.length === 0) throw new Error('no registered ECDSA attestor keys loaded');
    if (!baseSubmitter) throw new Error('no Base submitter key');
    const packed = hexlify(new Uint8Array(sigs.flatMap((s) => Array.from(getBytes(s)))));
    const v = vault.connect(baseSubmitter);
    const args = [boingChainId, lock.sourceTxHash, lock.lockNonce, lock.recipient, lock.mintAmount, packed];
    try {
      await v.mintWithAttestation.staticCall(...args); // surfaces QuorumNotMet / IsPaused / caps before paying gas
    } catch (e) {
      // A lock the vault will never accept as-is (over a cap) must not stall every later lock and
      // claim behind it: park it for review, like MAX_MINT_AMOUNT. Transient errors still throw.
      const name = e?.revert?.name;
      if (name === 'MintCapExceeded' || name === 'MainnetCapsUnset') {
        log('WARN', `${tag}: vault refuses it (${name}); NOT minted. Raise the cap or mint by hand after review.`);
        state.refused.push({ kind: 'mint', reason: name, ...lock });
        return;
      }
      throw e;
    }
    const tx = await v.mintWithAttestation(...args);
    log('INFO', `${tag}: mint sent ${tx.hash}`);
    const rc = await tx.wait(1);
    if (rc.status !== 1) throw new Error(`${tag}: mint tx ${tx.hash} reverted`);
    log('INFO', `${tag}: minted in Base block ${rc.blockNumber}`);
  }
}

// ---- Base → Boing ---------------------------------------------------------------------------

async function baseSafeHead(provider) {
  if (/^\d+$/.test(BASE_FINALITY)) return (await provider.getBlockNumber()) - Number(BASE_FINALITY);
  const b = await provider.getBlock(BASE_FINALITY);
  if (!b) throw new Error(`Base RPC has no "${BASE_FINALITY}" block`);
  return b.number;
}

async function passToBoing(ctx, state) {
  const { provider, vault } = ctx;
  if (state.baseBlock == null) {
    if (!env.BASE_START_BLOCK) die('set BASE_START_BLOCK to the vault deploy block (first run only)');
    state.baseBlock = Number(env.BASE_START_BLOCK) - 1;
  }
  const head = await baseSafeHead(provider);
  while (state.baseBlock < head) {
    const from = state.baseBlock + 1;
    const to = Math.min(head, from + BASE_LOG_CHUNK - 1);
    const logs = await provider.getLogs({ address: vault.target, topics: [BURNED_TO_BOING_TOPIC], fromBlock: from, toBlock: to });
    for (const l of logs) await handleBurn(ctx, state, l);
    state.baseBlock = to;
    await saveState(state);
  }
}

/**
 * Throws (so the burn is retried, never signed) unless every BASE_RPC_VERIFY endpoint independently
 * reports the same log in a successful tx at the same block hash, at or below its own finality
 * head, and the vault's `burnRecorded(burnId)` is true there. See BASE_RPC_VERIFY above.
 */
async function verifyBurnElsewhere(ctx, l, burnId, tag) {
  const { verifiers, vault } = ctx;
  if (verifiers.length === 0) {
    if (isLocalUrl(BASE_RPC) || ALLOW_SINGLE_BASE_RPC) return;
    throw new Error(`${tag}: no BASE_RPC_VERIFY endpoint configured; NOT signed`);
  }
  for (const v of verifiers) {
    const rc = await v.provider.getTransactionReceipt(l.transactionHash);
    if (!rc || rc.status !== 1) throw new Error(`${tag}: ${v.url} has no successful tx ${l.transactionHash}; NOT signed`);
    if (rc.blockHash !== l.blockHash) throw new Error(`${tag}: ${v.url} puts it in block ${rc.blockHash}, not ${l.blockHash}; NOT signed`);
    const head = await baseSafeHead(v.provider);
    if (rc.blockNumber > head) throw new Error(`${tag}: not yet final on ${v.url}; will retry`);
    const match = rc.logs.some(
      (x) =>
        getAddress(x.address) === getAddress(vault.target) &&
        x.data === l.data &&
        x.topics.length === l.topics.length &&
        x.topics.every((t, i) => t === l.topics[i]),
    );
    if (!match) throw new Error(`${tag}: ${v.url} does not show this BurnedToBoing log; NOT signed`);
    const recorded = await v.vault.burnRecorded(burnId, { blockTag: rc.blockNumber });
    if (!recorded) throw new Error(`${tag}: ${v.url} says burnRecorded(${burnId}) is false; NOT signed`);
  }
}

async function handleBurn(ctx, state, l) {
  const { boing, vault, boingChainId, baseChainId, edAttestors, boingSubmitter, escrow } = ctx;
  if (l.removed) return;
  const ev = vault.interface.parseLog(l);
  const { burnId, from, boingRecipient, grossAmount, netAmount, burnNonce } = ev.args;
  const tag = `burn ${burnId} nonce=${burnNonce} (Base tx ${l.transactionHash}) → ${boingRecipient} net=${netAmount}`;

  const expectId = vaultBurnId({
    localChainId: baseChainId, blockChainId: baseChainId, vault: vault.target, boingChainId,
    from, boingRecipient, amount: grossAmount, net: netAmount, burnNonce,
  });
  if (expectId !== burnId) {
    log('ERROR', `${tag}: burn id does not match its fields (expected ${expectId}); NOT signed`);
    return;
  }
  await verifyBurnElsewhere(ctx, l, burnId, tag);
  if (MAX_CLAIM_AMOUNT != null && netAmount > MAX_CLAIM_AMOUNT) {
    log('WARN', `${tag}: above MAX_CLAIM_AMOUNT; NOT signed. Claim it by hand after review.`);
    state.refused.push({ kind: 'claim', burnId, burnNonce, boingRecipient, netAmount, tx: l.transactionHash });
    return;
  }

  const burnIdB = getBytes(burnId);
  const recipient = getBytes(boingRecipient);
  const usedKey = claimConsumedKey(claimIdFromBurn(baseChainId, burnIdB, burnNonce));
  const word = await boing.getContractStorage(bytesToHex(escrow), bytesToHex(usedKey));
  if (BigInt(word.value || '0x0') !== 0n) {
    log('INFO', `${tag}: already claimed on Boing`);
    return;
  }
  const esc = await boing.getAccount(bytesToHex(escrow));
  if (BigInt(esc.balance) < netAmount) throw new Error(`${tag}: Boing escrow holds ${esc.balance}, less than ${netAmount}`);

  const digest = burnSignableHash({ boingChainId, sourceChainId: baseChainId, burnId: burnIdB, burnNonce, recipient, amount: netAmount });
  if (dryRun) {
    log('DRY', `${tag}: would sign ${bytesToHex(digest)} with ${edAttestors.length} attestor(s) and send BridgeClaimFromBase`);
    return;
  }
  if (edAttestors.length === 0) throw new Error('no Ed25519 attestor secrets loaded');
  if (!boingSubmitter) throw new Error('no Boing submitter key');

  const attestations = [];
  for (const a of edAttestors) attestations.push({ attester: a.pub, signature: await ed.signAsync(digest, a.sk) });
  const evidence = encodeAttestationEvidence(digest, attestations);

  const senderHex = bytesToHex(boingSubmitter.pub);
  const access = uniqueAccounts([boingSubmitter.pub, escrow, recipient]);
  const tx = {
    nonce: await fetchNextNonce(boing, senderHex),
    sender: boingSubmitter.pub,
    payload: {
      kind: 'bridgeClaimFromBase',
      amount: netAmount,
      sourceChainId: baseChainId,
      burnId: burnIdB,
      burnNonce,
      recipient,
      evidence,
    },
    accessList: { read: access, write: access },
  };
  const sim = await boing.simulateTransaction(bytesToHex(encodeSignedTransaction(tx, new Uint8Array(64))));
  if (sim && sim.success === false) throw new Error(`${tag}: simulation failed: ${sim.error || JSON.stringify(sim)}`);
  const signed = await signTransactionInputForClient(boing, tx, boingSubmitter.sk);
  const res = await boing.submitTransaction(signed);
  const txId = res.tx_id || res.tx_hash;
  log('INFO', `${tag}: claim sent ${txId}`);
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const rc = await boing.getTransactionReceipt(txId).catch(() => null);
    if (!rc) continue;
    if (!rc.success) throw new Error(`${tag}: claim ${txId} failed on Boing: ${rc.error}`);
    log('INFO', `${tag}: claimed at Boing height ${rc.block_height}`);
    return;
  }
  throw new Error(`${tag}: claim ${txId} not included after 60 s (will re-check next pass)`);
}

function uniqueAccounts(list) {
  const seen = new Set();
  return list.filter((a) => {
    const k = bytesToHex(a);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- main -----------------------------------------------------------------------------------

const ctx = await setup();
await printStatus(ctx);
if (mode === 'check') {
  log('INFO', 'check only: nothing was signed or sent. Use `once` or `run` to relay.');
  process.exit(0);
}
if (dryRun) log('INFO', 'DRY RUN: nothing will be signed or sent.');

const state = await loadState();
let failures = 0;
for (;;) {
  // Each direction fails on its own, so a stuck mint never holds up claims (and vice versa).
  let failed = false;
  for (const [dir, pass] of [['to-base', passToBase], ['to-boing', passToBoing]]) {
    if (direction !== 'both' && direction !== dir) continue;
    try {
      await pass(ctx, state);
    } catch (e) {
      failed = true;
      log('ERROR', `${dir}: ${e?.shortMessage || e?.message || String(e)}`);
    }
  }
  if (failed) {
    failures++;
    if (mode === 'once') process.exit(1);
  } else failures = 0;
  if (mode === 'once') break;
  await sleep(Math.min(POLL_MS * 2 ** Math.min(failures, 5), 10 * 60_000));
}
