#!/usr/bin/env node
/**
 * Boing ↔ Base bridge attestor + relayer (testnet-first, inventory-free).
 *
 *   node attest-relayer.mjs check            Validate config and print status. Signs and sends nothing. (default)
 *   node attest-relayer.mjs once [--dry-run] One pass over both directions, then exit.
 *   node attest-relayer.mjs run  [--dry-run] Keep polling (use under systemd / pm2 / a service).
 *   node attest-relayer.mjs new-attestor-key <file>
 *                                            Write a fresh Ed25519 attestor key to <file> (mode 600,
 *                                            refuses to overwrite) and print only its public key.
 *
 * --dry-run finds work and prints what it would sign and send, without signing or sending.
 * --direction=to-base | to-boing           Only one direction (default: both).
 *
 * Boing → Base: a successful `BridgeLockToBase` at a finalized Boing height → every configured
 *   secp256k1 attestor signs the vault's `mintDigest` → `mintWithAttestation` on Base.
 * Base → Boing: a `BurnedToBoing` event at a finalized Base block → every configured Ed25519
 *   attestor signs `bridge_burn_signable_hash` → `BridgeClaimFromBase` on Boing. The Ed25519 keys
 *   are dedicated attestor keys that each validator registered on chain (`BridgeSetAttestor`,
 *   boing.network testnet-v0.1.36), never the validator's consensus key.
 * Both sides re-check on-chain "already consumed" state before signing, so re-runs are harmless.
 *
 * Keys are read from files, never from chat or the repo. See docs/bridge-deploy-runbook.md and
 * relayer.env.example for every variable.
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as ed from '@noble/ed25519';
import { Contract, JsonRpcProvider, Wallet, getAddress, getBytes, hexlify } from 'ethers';
import {
  createClient,
  fetchNextNonce,
  signTransactionInputForClient,
  encodeSignedTransaction,
} from '@boing-network/boing-sdk';
import {
  agreedHead, agreedLogs, alchemyLogs, scanPages, cappedMintFees, checkVerifierHosts, requireClaimQuorum,
  BURNED_TO_BOING_TOPIC,
  bridgeEscrowAccount,
  burnSignableHash,
  bytesToHex,
  claimConsumedKey,
  claimIdFromBurn,
  encodeAttestationEvidence,
  hexToBytes,
  parseHeaderText,
  lockFromBlockTx,
  mintDigest,
  pairedBaseChainId,
  parseKeyList,
  confirmBurnOnChain,
  vaultBurnId,
  readBridgeStatus,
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
  'function ownerTimelockDelay() view returns (uint256)',
  'function mintDigest(uint64,bytes32,uint64,address,uint256,uint64) view returns (bytes32)',
  'function attestationId(bytes32) pure returns (bytes32)',
  'function mintConsumed(bytes32) view returns (bool)',
  'function burnRecorded(bytes32) view returns (bool)',
  'function mintWithAttestation(uint64 sourceChainId, bytes32 sourceTxHash, uint64 lockNonce, address recipient, uint256 amount, bytes signatures)',
  'event BurnedToBoing(bytes32 indexed burnId, address indexed from, bytes32 boingRecipient, uint256 grossAmount, uint256 netAmount, uint256 feeAmount, uint64 burnNonce)',
];

// ---- CLI / env ------------------------------------------------------------------------------

const argv = process.argv.slice(2);

if (argv[0] === 'new-attestor-key') {
  const file = argv[1];
  if (!file) {
    console.error('usage: node attest-relayer.mjs new-attestor-key <file>');
    process.exit(2);
  }
  const sk = randomBytes(32);
  // `wx`: fail if the file exists, so an existing key is never overwritten.
  await writeFile(file, `${Buffer.from(sk).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  const pub = await ed.getPublicKeyAsync(sk);
  console.log(`Wrote a new Ed25519 attestor key to ${file} (mode 600).`);
  console.log(`Public key: 0x${Buffer.from(pub).toString('hex')}`);
  console.log('Register it from the validator once the bridge is active (boing.network docs/BOING-BASE-BRIDGE.md):');
  console.log(`  boing bridge set-attestor --attestor 0x${Buffer.from(pub).toString('hex')} --secret-file <validator key file>`);
  process.exit(0);
}

const mode = ['check', 'once', 'run'].find((m) => argv.includes(m)) || 'check';
const dryRun = argv.includes('--dry-run');
const direction = (argv.find((a) => a.startsWith('--direction=')) || '--direction=both').split('=')[1];
if (!['both', 'to-base', 'to-boing'].includes(direction)) die(`unknown --direction=${direction}`);

const env = process.env;
// The attestor signs whatever this RPC says happened, so it must be the validator's own node, not
// a shared gateway (independent audit 2026-12-13). A remote URL still works but warns at startup.
const BOING_RPC = env.BOING_RPC || 'http://127.0.0.1:8545/';
// Extra HTTP headers for BOING_RPC, e.g. a node behind an origin gate (`X-Boing-Origin-Gate: <token>`).
// Read from a file (one `Name: value` per line) so the token never sits in relayer.env or the logs.
const BOING_RPC_HEADERS = parseHeaderFile(env.BOING_RPC_HEADERS_FILE || '');
const BASE_RPC = env.BASE_RPC || env.BASE_SEPOLIA_RPC || '';
const VAULT = env.BRIDGE_VAULT || '';
const STATE_FILE = env.RELAYER_STATE_FILE || new URL('./relayer-state.json', import.meta.url).pathname;
const POLL_MS = Math.max(3, Number(env.POLL_SECONDS || 15)) * 1000;
const BASE_FINALITY = (env.BASE_FINALITY || 'finalized').trim(); // finalized | safe | <confirmations>
const BOING_BLOCKS_PER_PASS = Number(env.BOING_BLOCKS_PER_PASS || 500);
// sepolia.base.org caps eth_getLogs at 200 blocks; raise it only for an RPC that allows more.
const BASE_LOG_CHUNK = Number(env.BASE_LOG_CHUNK || 200);
const MAX_MINT_AMOUNT = env.MAX_MINT_AMOUNT ? BigInt(env.MAX_MINT_AMOUNT) : null; // base units (18 dp)
const MAX_CLAIM_AMOUNT = env.MAX_CLAIM_AMOUNT ? BigInt(env.MAX_CLAIM_AMOUNT) : null;
// Re-audit 2026-12-13: claims unlock Boing escrow on the word of the Base RPC, so a burn must be
// confirmed by independent Base RPCs (other providers) before it is signed. Comma-separated.
const BASE_VERIFY_RPCS = parseKeyList(env.BASE_VERIFY_RPCS || '');
const ALLOW_SINGLE_BASE_RPC = env.ALLOW_SINGLE_BASE_RPC === '1';
// Bridge hardening 2026-12 (audit M3): the relayer refuses to load a validator's consensus key as
// a claim attestor. Register a separate key with `boing bridge set-attestor` instead. Escape hatch
// for rehearsals on nodes older than testnet-v0.1.36 only.
const ALLOW_CONSENSUS_KEY = env.ALLOW_CONSENSUS_KEY === '1';

function parseHeaderFile(path) {
  if (!path) return {};
  try {
    return parseHeaderText(readFileSync(path, 'utf8'));
  } catch (e) {
    console.error(`[relayer] cannot read BOING_RPC_HEADERS_FILE: ${e.message}`);
    process.exit(1);
  }
}

function bridgeStatus() {
  return readBridgeStatus(BOING_RPC, BOING_RPC_HEADERS);
}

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
    if (sk.length !== 32) die('each Ed25519 secret must be 32 bytes of hex');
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

  const boing = createClient({ baseUrl: BOING_RPC, extraHeaders: BOING_RPC_HEADERS });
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

  checkVerifierHosts(BASE_RPC, BASE_VERIFY_RPCS);
  const verifiers = [];
  for (const url of BASE_VERIFY_RPCS) {
    if (url === BASE_RPC) die('BASE_VERIFY_RPCS must not repeat BASE_RPC (use a different provider)');
    const p = new JsonRpcProvider(url);
    const n = await p.getNetwork();
    if (n.chainId !== baseChainId) die(`BASE_VERIFY_RPCS ${new URL(url).host} is chain ${n.chainId}, not ${baseChainId}`);
    // Logs show only the host: provider URLs often carry an API key in the path.
    verifiers.push({ url: new URL(url).host, provider: p, vault: vault.connect(p) });
  }
  const claimsNeedVerifier = verifiers.length === 0 && !isLocalUrl(BASE_RPC);
  if (claimsNeedVerifier && !ALLOW_SINGLE_BASE_RPC) {
    log('WARN', `BASE_RPC (${new URL(BASE_RPC).host}) is a remote provider and BASE_VERIFY_RPCS is empty: Base → Boing claims will NOT be signed. A lying or hijacked RPC could otherwise report fake burns and unlock Boing escrow. Add an independent provider to BASE_VERIFY_RPCS (or run a Base node).`);
  } else if (claimsNeedVerifier) {
    log('WARN', `ALLOW_SINGLE_BASE_RPC=1: claims are signed on the word of ${new URL(BASE_RPC).host} alone. Testnet only.`);
  }

  const ecdsa = await loadEcdsaWallets(provider);
  const edAttestors = await loadEd25519Secrets();
  await refuseConsensusKeys(boing, edAttestors);
  const baseSubmitter = await loadBaseSubmitter(provider, ecdsa);
  const boingSubmitter = await loadBoingSubmitter(edAttestors);

  return {
    boing, provider, vault, info, boingChainId, baseChainId, ecdsa, edAttestors, baseSubmitter, boingSubmitter,
    verifiers, claimsBlocked: claimsNeedVerifier && !ALLOW_SINGLE_BASE_RPC,
    escrow: bridgeEscrowAccount(),
  };
}

/** Stop if a loaded Ed25519 attestor key is a validator's consensus key (see ALLOW_CONSENSUS_KEY). */
async function refuseConsensusKeys(boing, edAttestors) {
  if (edAttestors.length === 0) return;
  const vr = await boing.getValidators().catch(() => null);
  const validatorIds = new Set((vr?.validators || []).map((v) => String(v.id).toLowerCase()));
  for (const a of edAttestors) {
    const id = bytesToHex(a.pub);
    if (!validatorIds.has(id)) continue;
    if (ALLOW_CONSENSUS_KEY) {
      log('WARN', `ALLOW_CONSENSUS_KEY=1: Ed25519 key ${id} is a validator's consensus key. Rehearsal only.`);
      continue;
    }
    die(
      `Ed25519 key ${id} in ATTESTOR_ED25519_SECRETS_FILE is a validator's consensus key. ` +
        'Generate a separate attestor key, register it from the validator with ' +
        '`boing bridge set-attestor --attestor <its public key> --secret-file <validator key file>` ' +
        '(runbook, "Attestor key"), and load only the attestor key here.',
    );
  }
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
  const ownerDelay = await vault.ownerTimelockDelay().catch(() => null);
  if (ownerDelay === 0n) log('WARN', `vault owner ${owner} is not a timelock: one key can swap the attestors and mint. Hand it to the Safe's timelock (runbook, "Owner handover").`);
  else if (ownerDelay != null) log('INFO', `vault owner is a timelock with a ${ownerDelay} s delay`);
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

  // Claims need attestations from ⌈2n/3⌉ of the counting validators (the active anchors in
  // anchor mode), each signed with the attestor key that validator registered on chain.
  const bs = await bridgeStatus();
  if (!bs) {
    log('WARN', 'Boing node has no boing_getBridgeStatus (older than testnet-v0.1.36): attestor registration and claim caps cannot be checked.');
  } else {
    const attestors = bs.claim_quorum?.attestors || [];
    const byKey = new Map(attestors.map((a) => [String(a.attestor).toLowerCase(), a]));
    let mine = 0;
    for (const a of edAttestors) {
      const id = bytesToHex(a.pub);
      const hit = byKey.get(id);
      if (hit) mine++;
      log(hit ? 'INFO' : 'WARN', hit
        ? `Ed25519 attestor ${id} signs claims for validator ${hit.validator}`
        : `Ed25519 attestor ${id} is NOT the registered attestor of any counting validator; its signatures won't count. Register it with \`boing bridge set-attestor\`.`);
    }
    for (const a of attestors) {
      if (!a.registered) log('WARN', `validator ${a.validator} has no registered attestor key: only its consensus key can sign its claims. Register one (runbook, "Attestor key").`);
    }
    if (edAttestors.length) {
      log(mine >= bs.claim_quorum.needed ? 'INFO' : 'WARN', `claim quorum: ${mine} of ${bs.claim_quorum.counting} counting validators loaded, need ${bs.claim_quorum.needed}`);
    }
    const lim = bs.claim_limits;
    if (lim) log('INFO', `Boing claim limits: ${lim.per_claim} per claim, ${lim.per_day} per UTC day (${lim.remaining_in_window} left today)`);
    if (lim && (capM === 0n || capM > BigInt(lim.per_claim))) {
      log('WARN', `vault maxPerMint (${capM}) is above the Boing per-claim limit (${lim.per_claim}): a burn above ${lim.per_claim} could never be claimed. Schedule setMintCaps through the timelock.`);
    }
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
  log('INFO', `Base burns cross-checked on ${ctx.verifiers.length} independent RPC(s)${ctx.verifiers.length ? ': ' + ctx.verifiers.map((v) => v.url).join(', ') : ''}`);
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
  if (info.finalized_height == null || !Number.isSafeInteger(Number(info.finalized_height))) {
    throw new Error('Boing finalized height unavailable');
  }
  const finalized = Number(info.finalized_height);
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
    const fees = env.MAX_MINT_EXECUTION_WEI
      ? cappedMintFees(await v.mintWithAttestation.estimateGas(...args), await ctx.provider.getFeeData(),
          BigInt(env.MAX_MINT_EXECUTION_WEI))
      : {};
    const tx = await v.mintWithAttestation(...args, fees);
    log('INFO', `${tag}: mint sent ${tx.hash}`);
    const rc = await tx.wait(1);
    if (rc.status !== 1) throw new Error(`${tag}: mint tx ${tx.hash} reverted`);
    log('INFO', `${tag}: minted in Base block ${rc.blockNumber}`);
  }
}

// ---- Base → Boing ---------------------------------------------------------------------------

async function baseSafeHead(provider) {
  // Numeric confirmations are a weaker choice than "finalized" (Base can reorg until L1 finality).
  if (/^\d+$/.test(BASE_FINALITY)) return (await provider.getBlockNumber()) - Number(BASE_FINALITY);
  const b = await provider.getBlock(BASE_FINALITY);
  if (!b) throw new Error(`Base RPC has no "${BASE_FINALITY}" block`);
  return b.number;
}

async function passToBoing(ctx, state) {
  const { provider, vault } = ctx;
  if (ctx.claimsBlocked) {
    log('WARN', 'to-boing: skipped, no independent Base RPC configured (BASE_VERIFY_RPCS); see startup warning.');
    return;
  }
  if (state.baseBlock == null) {
    if (!env.BASE_START_BLOCK) die('set BASE_START_BLOCK to the vault deploy block (first run only)');
    state.baseBlock = Number(env.BASE_START_BLOCK) - 1;
  }
  const providers = [provider, ...ctx.verifiers.map(v => v.provider)];
  const head = await agreedHead(providers, baseSafeHead, state.baseBlock);
  const readers = [provider, ...ctx.verifiers.map(v => v.url === 'base-sepolia.g.alchemy.com'
    ? { getLogs: filter => alchemyLogs(v.provider, filter) } : v.provider)];
  return scanPages(state.baseBlock, head, BASE_LOG_CHUNK, async (from, to) => {
    const logs = await agreedLogs(readers, { address: vault.target, topics: [BURNED_TO_BOING_TOPIC], fromBlock: from, toBlock: to });
    for (const l of logs) await handleBurn(ctx, state, l);
    await saveState({ ...state, baseBlock: to });
    state.baseBlock = to;
  }, mode === 'run', sleep);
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
  const bs = await bridgeStatus();
  if (bs?.claim_limits && netAmount > BigInt(bs.claim_limits.per_claim)) {
    log('ERROR', `${tag}: above the Boing per-claim limit ${bs.claim_limits.per_claim}; it can't be claimed on chain. Set aside for manual review.`);
    state.refused.push({ kind: 'claim', reason: 'per-claim limit', burnId, burnNonce, boingRecipient, netAmount, tx: l.transactionHash });
    return;
  }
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
  // The burn must exist on chain as reported, on this RPC (burnRecorded) and on every independent
  // verifier RPC (same receipt log, final there too). Throws (retried next pass) on any doubt.
  requireClaimQuorum(bs, edAttestors.map(a => bytesToHex(a.pub)));
  await confirmBurn(ctx, l, burnId, tag);

  const esc = await boing.getAccount(bytesToHex(escrow));
  if (BigInt(esc.balance) < netAmount) throw new Error(`${tag}: Boing escrow holds ${esc.balance}, less than ${netAmount}`);
  // The chain allows only so much per UTC day of block time. Wait (retried each pass, in order)
  // rather than send a claim that would fail.
  if (bs?.claim_limits && netAmount > BigInt(bs.claim_limits.remaining_in_window)) {
    throw new Error(`${tag}: today's Boing claim limit has ${bs.claim_limits.remaining_in_window} left; retrying after the next UTC midnight (block time)`);
  }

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

async function confirmBurn(ctx, l, burnId, tag) {
  await confirmBurnOnChain({ log: l, burnId, tag, vault: ctx.vault, verifiers: ctx.verifiers, safeHead: baseSafeHead });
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
const retries = new Map();
for (;;) {
  // Each direction fails on its own, so a stuck mint never holds up claims (and vice versa).
  let failed = false;
  let catchingUp = false;
  for (const [dir, pass] of [['to-base', passToBase], ['to-boing', passToBoing]]) {
    if (direction !== 'both' && direction !== dir) continue;
    if (Date.now() < (retries.get(dir)?.until ?? 0)) continue;
    try {
      const pending = await pass(ctx, state);
      if (pending === true) catchingUp = true;
      retries.delete(dir);
    } catch (e) {
      failed = true;
      const count = Math.min((retries.get(dir)?.count ?? 0) + 1, 5);
      retries.set(dir, { count, until: Date.now() + Math.min(POLL_MS * 2 ** count, 600000) });
      log('ERROR', `${dir}: ${e?.shortMessage || e?.message || String(e)}`);
    }
  }
  if (failed && mode === 'once') process.exit(1);
  if (mode === 'once') break;
  await sleep(catchingUp ? 2500 : POLL_MS);
}
