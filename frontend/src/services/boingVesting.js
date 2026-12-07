/**
 * Native vesting on Boing L1 (payloads 44 VestingCreate / 45 VestingClaim; boing.network
 * `docs/BOING-NATIVE-VESTING.md`). Reads go through the app's Boing RPC proxy; signing goes through
 * Boing Express (`vesting_create` / `vesting_claim`, wallet feature `nativeVesting`).
 *
 * Finding a wallet's schedules: the node has no "schedules by beneficiary" index, but
 * `boing_getAccountTransactions` lists every committed `VestingCreate` whose beneficiary (or sender) is
 * the account. Each successful one's receipt `return_data` is the schedule id (u64 LE).
 */
import { boingJsonRpc, fetchBoingTransactionReceipt, normalizeBoingFaucetAccountHex } from './boingTestnetRpc';
import { boingExpressSendTransaction } from './boingExpressNativeTx';
import { normalizeVestingSchedule, scheduleIdFromReturnData, vestingActiveAt } from '../utils/boingVestingMath';

/** Wallet capability flag (Boing Express 0.1.28+). */
export const NATIVE_VESTING_FEATURE = 'nativeVesting';
const NATIVE_VESTING_MIN_EXPRESS_VERSION = '0.1.28';

/** Public quest-rewards rules (lists every payout round's distributor account). */
const DEFAULT_REWARDS_RULES_URL = 'https://boing.network/api/rewards/rules';

/** Pages of `boing_getAccountTransactions` (100 rows each) scanned per lookup. */
const MAX_HISTORY_PAGES = 20;

const SCHEDULE_ID_CACHE_PREFIX = 'boing.vesting.scheduleIds.v1:';

/**
 * @param {number | string} scheduleId
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ schedule: ReturnType<typeof normalizeVestingSchedule>, scheduleCount: number, escrow: string | null, asOfHeight: number | null, asOfTimestamp: number | null, activeFromHeight: number | null }>}
 */
export async function fetchVestingSchedule(scheduleId, options = {}) {
  const r = await boingJsonRpc('boing_getVestingSchedule', [Number(scheduleId)], options);
  return {
    schedule: normalizeVestingSchedule(r?.schedule),
    scheduleCount: Number(r?.schedule_count ?? 0),
    escrow: r?.escrow ? String(r.escrow) : null,
    asOfHeight: r?.as_of_height != null ? Number(r.as_of_height) : null,
    asOfTimestamp: r?.as_of_timestamp != null ? Number(r.as_of_timestamp) : null,
    activeFromHeight: r?.active_from_height != null ? Number(r.active_from_height) : null,
  };
}

/**
 * Whether this node supports vesting at all, and from which height. Uses schedule id 1 as a probe.
 * @param {{ signal?: AbortSignal }} [options]
 * `active` is true once the next block is at or past `activeFromHeight`; `scheduled` when a height is set but
 * not reached yet (the node refuses vesting txs until then).
 * @returns {Promise<{ supported: boolean, active: boolean, scheduled: boolean, activeFromHeight: number | null, headHeight: number | null, scheduleCount: number, asOfTimestamp: number | null, escrow: string | null }>}
 */
export async function fetchVestingStatus(options = {}) {
  try {
    const r = await fetchVestingSchedule(1, options);
    return {
      supported: true,
      active: vestingActiveAt(r.activeFromHeight, r.asOfHeight),
      scheduled: r.activeFromHeight != null && !vestingActiveAt(r.activeFromHeight, r.asOfHeight),
      activeFromHeight: r.activeFromHeight,
      headHeight: r.asOfHeight,
      scheduleCount: r.scheduleCount,
      asOfTimestamp: r.asOfTimestamp,
      escrow: r.escrow,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/method not found|unknown method|not supported|-32601/i.test(msg)) {
      return { supported: false, active: false, scheduled: false, activeFromHeight: null, headHeight: null, scheduleCount: 0, asOfTimestamp: null, escrow: null };
    }
    throw e;
  }
}

function readCachedIds(accountHex) {
  try {
    const raw = window.localStorage.getItem(SCHEDULE_ID_CACHE_PREFIX + accountHex);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => Number.isInteger(x) && x > 0) : [];
  } catch {
    return [];
  }
}

function writeCachedIds(accountHex, ids) {
  try {
    window.localStorage.setItem(SCHEDULE_ID_CACHE_PREFIX + accountHex, JSON.stringify(ids));
  } catch {
    /* storage full or disabled */
  }
}

/**
 * Schedule ids where `account` is the beneficiary or the creator, newest first.
 * @param {string} account
 * @param {{ signal?: AbortSignal, maxPages?: number }} [options]
 * @returns {Promise<{ ids: number[], truncated: boolean }>}
 */
export async function findVestingScheduleIds(account, options = {}) {
  const hex = normalizeBoingFaucetAccountHex(account);
  if (!hex) throw new Error('Boing account id must be 32 bytes (64 hex characters).');
  const maxPages = options.maxPages ?? MAX_HISTORY_PAGES;
  const txIds = [];
  let cursor = null;
  let pages = 0;
  let truncated = false;
  do {
    const page = await boingJsonRpc(
      'boing_getAccountTransactions',
      [hex, { cursor, limit: 100 }],
      { signal: options.signal },
    );
    for (const row of page?.transactions || []) {
      const p = row?.payload;
      if (!p || p.kind !== 'vesting_create' || row.success === false) continue;
      const ben = String(p.beneficiary || '').toLowerCase();
      const sender = String(row.sender || '').toLowerCase();
      if (ben === hex || sender === hex) txIds.push(String(row.tx_id));
    }
    cursor = page?.next_cursor ?? null;
    pages += 1;
    if (cursor && pages >= maxPages) truncated = true;
  } while (cursor && pages < maxPages);

  const ids = new Set(readCachedIds(hex));
  const receipts = await Promise.all(
    txIds.map((id) => fetchBoingTransactionReceipt(id, { signal: options.signal }).catch(() => null)),
  );
  for (const rc of receipts) {
    if (!rc || rc.success === false) continue;
    const sid = scheduleIdFromReturnData(rc.return_data);
    if (sid) ids.add(sid);
  }
  const out = [...ids].sort((a, b) => b - a);
  writeCachedIds(hex, out);
  return { ids: out, truncated };
}

/** Ready-to-claim first, then by next unlock, fully claimed last. */
function sortForDisplay(list) {
  const rank = (s) => (BigInt(s.claimable) > 0n ? 0 : BigInt(s.locked) > 0n ? 1 : 2);
  return [...list].sort(
    (a, b) => rank(a) - rank(b) || (a.nextUnlockTime ?? Infinity) - (b.nextUnlockTime ?? Infinity) || b.id - a.id,
  );
}

/**
 * Load a wallet's schedules (as beneficiary and as creator).
 * @param {string} account
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function fetchVestingSchedulesForAccount(account, options = {}) {
  const hex = normalizeBoingFaucetAccountHex(account);
  const { ids, truncated } = await findVestingScheduleIds(hex, options);
  const rows = await Promise.all(ids.map((id) => fetchVestingSchedule(id, options).catch(() => null)));
  const schedules = rows.map((r) => r?.schedule).filter(Boolean);
  const asOfTimestamp = rows.find((r) => r?.asOfTimestamp != null)?.asOfTimestamp ?? null;
  return {
    receiving: sortForDisplay(schedules.filter((s) => s.beneficiary === hex)),
    created: schedules.filter((s) => s.creator === hex && s.beneficiary !== hex),
    asOfTimestamp,
    truncated,
  };
}

/**
 * Distributor accounts used for quest reward payouts (lowercase 0x hex). Empty when the rules
 * cannot be fetched; the page then just shows the creator address.
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<string[]>}
 */
export async function fetchQuestRewardDistributors(options = {}) {
  const url = process.env.REACT_APP_BOING_REWARDS_RULES_URL || DEFAULT_REWARDS_RULES_URL;
  try {
    const res = await fetch(url, { signal: options.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) return [];
    const json = await res.json();
    const list = json?.distribution?.distributor_accounts_hex;
    return Array.isArray(list) ? list.map((x) => String(x).toLowerCase()).filter((x) => /^0x[0-9a-f]{64}$/.test(x)) : [];
  } catch {
    return [];
  }
}

function versionAtLeast(v, min) {
  const a = String(v).split('.').map((x) => parseInt(x, 10) || 0);
  const b = String(min).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return true;
}

/**
 * Whether the connected wallet can sign `vesting_create` / `vesting_claim`.
 * @param {{ request: Function, features?: string[], version?: string } | null} provider
 * @returns {Promise<{ supported: boolean, version: string | null }>}
 */
export async function walletNativeVestingSupport(provider) {
  if (!provider || typeof provider.request !== 'function') return { supported: false, version: null };
  const decide = (features, version) => {
    if (Array.isArray(features)) return features.includes(NATIVE_VESTING_FEATURE);
    if (typeof version === 'string' && version) return versionAtLeast(version, NATIVE_VESTING_MIN_EXPRESS_VERSION);
    return null;
  };
  const direct = decide(provider.features, provider.version);
  if (direct != null) return { supported: direct, version: provider.version ?? null };
  try {
    const caps = await Promise.race([
      provider.request({ method: 'boing_getCapabilities', params: [] }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
    ]);
    const r = decide(caps?.features, caps?.version);
    if (r != null) return { supported: r, version: caps?.version ?? null };
  } catch {
    /* older wallets reject the method */
  }
  return { supported: false, version: null };
}

/**
 * Claim everything unlocked on a schedule (sender must be the beneficiary).
 * @param {{ request: Function }} provider
 * @param {number} scheduleId
 */
export async function sendVestingClaim(provider, scheduleId) {
  return boingExpressSendTransaction(provider, {
    type: 'vesting_claim',
    schedule_id: String(scheduleId),
  });
}

/**
 * Lock the sender's BOING into a new schedule. Amount is in ledger base units.
 * @param {{ request: Function }} provider
 * @param {{ beneficiary: string, amount: string, firstUnlockTime: number, periodSecs: number, periodCount: number }} terms
 */
export async function sendVestingCreate(provider, terms) {
  return boingExpressSendTransaction(provider, {
    type: 'vesting_create',
    beneficiary: terms.beneficiary,
    amount: String(terms.amount),
    first_unlock_time: String(Math.floor(terms.firstUnlockTime)),
    period_secs: String(terms.periodCount > 1 ? Math.floor(terms.periodSecs) : 0),
    period_count: terms.periodCount,
  });
}
