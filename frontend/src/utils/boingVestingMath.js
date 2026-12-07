/**
 * Native vesting math and parsing (boing.network `docs/BOING-NATIVE-VESTING.md`,
 * `crates/boing-primitives/src/vesting.rs`). Pure helpers with no imports so node:test can load this file.
 *
 * A schedule unlocks `amount` in `period_count` equal steps. Step 1 unlocks at `first_unlock_time` (unix
 * seconds, block timestamp), then one step every `period_secs`. After step k of n, floor(amount × k / n) has
 * unlocked; the last step releases the remainder.
 */

/** Average Gregorian month in seconds (Rust `VESTING_MONTH_SECS`). */
export const VESTING_MONTH_SECS = 2_629_746;
export const VESTING_WEEK_SECS = 7 * 86_400;
export const VESTING_DAY_SECS = 86_400;
/** Rust `VESTING_MAX_PERIODS`. */
export const VESTING_MAX_PERIODS = 1_200;
/** Rust `VESTING_MAX_PERIOD_SECS` (10 years). */
export const VESTING_MAX_PERIOD_SECS = 10 * 31_556_952;
/** Rust `VESTING_MAX_START_DELAY_SECS` (20 years after the creating block). */
export const VESTING_MAX_START_DELAY_SECS = 20 * 31_556_952;

/**
 * Schedule id from a `VestingCreate` receipt's `return_data` (u64 little-endian, `0x` hex).
 * @param {string | null | undefined} hex
 * @returns {number | null}
 */
export function scheduleIdFromReturnData(hex) {
  if (typeof hex !== 'string') return null;
  const body = hex.trim().replace(/^0x/i, '');
  if (body.length < 16 || !/^[0-9a-fA-F]+$/.test(body)) return null;
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    v = (v << 8n) | BigInt(parseInt(body.slice(i * 2, i * 2 + 2), 16));
  }
  if (v === 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(v);
}

/**
 * Amount unlocked after `steps` of `periodCount` (Rust `VestingTerms::unlocked_amount`).
 * @param {bigint} total
 * @param {number} steps
 * @param {number} periodCount
 * @returns {bigint}
 */
export function unlockedAfterSteps(total, steps, periodCount) {
  const n = BigInt(periodCount);
  const k = BigInt(Math.max(0, Math.min(steps, periodCount)));
  if (n === 0n || k === 0n) return 0n;
  if (k >= n) return total;
  return (total / n) * k + ((total % n) * k) / n;
}

/**
 * Number of steps unlocked at `nowSecs` (Rust `VestingTerms::steps_unlocked`).
 * @param {{ firstUnlockTime: number, periodSecs: number, periodCount: number }} terms
 * @param {number} nowSecs
 */
export function stepsUnlockedAt(terms, nowSecs) {
  const { firstUnlockTime, periodSecs, periodCount } = terms;
  if (nowSecs < firstUnlockTime || periodCount <= 0) return 0;
  if (!periodSecs) return periodCount;
  return Math.min(periodCount, Math.floor((nowSecs - firstUnlockTime) / periodSecs) + 1);
}

/**
 * Every step of a schedule: when it unlocks and how much it releases.
 * @param {{ amount: string | bigint, firstUnlockTime: number, periodSecs: number, periodCount: number }} s
 * @returns {{ step: number, time: number, amount: bigint, cumulative: bigint }[]}
 */
export function vestingSteps(s) {
  const total = BigInt(s.amount);
  const out = [];
  let prev = 0n;
  for (let k = 1; k <= s.periodCount; k += 1) {
    const cumulative = unlockedAfterSteps(total, k, s.periodCount);
    out.push({
      step: k,
      time: s.firstUnlockTime + (s.periodCount > 1 ? s.periodSecs * (k - 1) : 0),
      amount: cumulative - prev,
      cumulative,
    });
    prev = cumulative;
  }
  return out;
}

/**
 * Normalize a `boing_getVestingSchedule` `schedule` object (amounts are base-unit decimal strings).
 * @param {Record<string, unknown> | null | undefined} raw
 */
export function normalizeVestingSchedule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const str = (v) => (v == null ? '0' : String(v));
  const num = (v) => (v == null || v === '' ? null : Number(v));
  return {
    id: Number(raw.id),
    beneficiary: String(raw.beneficiary || '').toLowerCase(),
    creator: String(raw.creator || '').toLowerCase(),
    amount: str(raw.amount),
    claimed: str(raw.claimed),
    unlocked: str(raw.unlocked),
    claimable: str(raw.claimable),
    locked: str(raw.locked),
    firstUnlockTime: Number(raw.first_unlock_time ?? 0),
    periodSecs: Number(raw.period_secs ?? 0),
    periodCount: Number(raw.period_count ?? 0),
    stepsUnlocked: Number(raw.steps_unlocked ?? 0),
    nextUnlockTime: num(raw.next_unlock_time),
    endTime: num(raw.end_time),
  };
}

/**
 * Plain-words cadence: "6 monthly steps", "one release", "4 steps every 2 days".
 * @param {number} periodCount
 * @param {number} periodSecs
 */
export function describeVestingCadence(periodCount, periodSecs) {
  if (periodCount <= 1) return 'one release';
  if (periodSecs === VESTING_MONTH_SECS) return `${periodCount} monthly steps`;
  if (periodSecs === VESTING_WEEK_SECS) return `${periodCount} weekly steps`;
  if (periodSecs === VESTING_DAY_SECS) return `${periodCount} daily steps`;
  return `${periodCount} steps every ${describeDuration(periodSecs)}`;
}

/**
 * Rough human duration ("3 days", "5 hours", "45 minutes", "20 seconds").
 * @param {number} secs
 */
export function describeDuration(secs) {
  const s = Math.max(0, Math.round(secs));
  const units = [
    [31_556_952, 'year'],
    [VESTING_MONTH_SECS, 'month'],
    [VESTING_DAY_SECS, 'day'],
    [3_600, 'hour'],
    [60, 'minute'],
  ];
  for (const [size, name] of units) {
    if (s >= size) {
      const n = Math.round((s / size) * 10) / 10;
      return `${n} ${name}${n === 1 ? '' : 's'}`;
    }
  }
  return `${s} second${s === 1 ? '' : 's'}`;
}

/**
 * Check a create form against the protocol limits; returns an error sentence or null.
 * @param {{ amountLedger: string | null, periodCount: number, periodSecs: number, firstUnlockTime: number, nowSecs: number, beneficiaryHex: string | null, senderHex?: string | null }} f
 */
export function validateVestingTerms(f) {
  if (!f.beneficiaryHex) return 'Enter the beneficiary account (0x + 64 hex characters).';
  if (/^0x0{64}$/i.test(f.beneficiaryHex)) return 'The beneficiary cannot be the zero account.';
  if (!f.amountLedger || BigInt(f.amountLedger) <= 0n) return 'Enter an amount greater than zero.';
  if (!Number.isInteger(f.periodCount) || f.periodCount < 1 || f.periodCount > VESTING_MAX_PERIODS) {
    return `Steps must be a whole number from 1 to ${VESTING_MAX_PERIODS.toLocaleString('en-US')}.`;
  }
  if (BigInt(f.amountLedger) < BigInt(f.periodCount)) return 'The amount is too small to split into that many steps.';
  if (f.periodCount > 1 && (!f.periodSecs || f.periodSecs < 1 || f.periodSecs > VESTING_MAX_PERIOD_SECS)) {
    return 'The time between steps must be between 1 second and 10 years.';
  }
  if (!Number.isFinite(f.firstUnlockTime) || f.firstUnlockTime <= 0) return 'Pick the first unlock date.';
  if (f.firstUnlockTime > f.nowSecs + VESTING_MAX_START_DELAY_SECS) {
    return 'The first unlock must be within 20 years.';
  }
  return null;
}

/**
 * Whether vesting transactions are accepted now. A transaction submitted now executes in the next
 * block (head + 1), and the node refuses vesting payloads before `active_from_height`.
 * @param {number | null | undefined} activeFromHeight `null` = vesting off on this node
 * @param {number | null | undefined} headHeight `as_of_height` from `boing_getVestingSchedule`
 */
export function vestingActiveAt(activeFromHeight, headHeight) {
  if (activeFromHeight == null) return false;
  if (headHeight == null) return true;
  return headHeight + 1 >= activeFromHeight;
}
