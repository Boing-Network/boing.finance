import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeVestingCadence,
  normalizeVestingSchedule,
  scheduleIdFromReturnData,
  stepsUnlockedAt,
  unlockedAfterSteps,
  validateVestingTerms,
  vestingSteps,
  VESTING_MONTH_SECS,
  vestingActiveAt,
} from '../src/utils/boingVestingMath.js';

test('schedule id from VestingCreate return_data (u64 LE)', () => {
  assert.equal(scheduleIdFromReturnData('0x0700000000000000'), 7);
  assert.equal(scheduleIdFromReturnData('0x0001000000000000'), 256);
  assert.equal(scheduleIdFromReturnData('0x'), null);
  assert.equal(scheduleIdFromReturnData('0x0000000000000000'), null);
  assert.equal(scheduleIdFromReturnData(null), null);
});

test('unlocked amount matches Rust VestingTerms::unlocked_amount (remainder on the last step)', () => {
  assert.equal(unlockedAfterSteps(100n, 1, 3), 33n);
  assert.equal(unlockedAfterSteps(100n, 2, 3), 66n);
  assert.equal(unlockedAfterSteps(100n, 3, 3), 100n);
  assert.equal(unlockedAfterSteps(100n, 0, 3), 0n);
  const big = 10n ** 30n + 7n;
  assert.equal(unlockedAfterSteps(big, 5, 6), (big * 5n) / 6n);
});

test('steps unlocked follow the block timestamp', () => {
  const t = { firstUnlockTime: 1000, periodSecs: 100, periodCount: 3 };
  assert.equal(stepsUnlockedAt(t, 999), 0);
  assert.equal(stepsUnlockedAt(t, 1000), 1);
  assert.equal(stepsUnlockedAt(t, 1199), 2);
  assert.equal(stepsUnlockedAt(t, 99999), 3);
  assert.equal(stepsUnlockedAt({ firstUnlockTime: 1000, periodSecs: 0, periodCount: 1 }, 1000), 1);
});

test('step timeline sums to the full amount', () => {
  const steps = vestingSteps({ amount: '1000', firstUnlockTime: 10, periodSecs: VESTING_MONTH_SECS, periodCount: 6 });
  assert.equal(steps.length, 6);
  assert.equal(steps[0].time, 10);
  assert.equal(steps[5].time, 10 + 5 * VESTING_MONTH_SECS);
  assert.equal(steps.reduce((a, s) => a + s.amount, 0n), 1000n);
  assert.equal(steps[5].cumulative, 1000n);
});

test('normalize RPC schedule', () => {
  const s = normalizeVestingSchedule({
    id: 3, beneficiary: '0xAB', creator: '0xCD', amount: '600', claimed: '100', unlocked: '200', claimable: '100',
    locked: '400', first_unlock_time: 5, period_secs: 10, period_count: 6, steps_unlocked: 2, next_unlock_time: 25, end_time: 55,
  });
  assert.equal(s.beneficiary, '0xab');
  assert.equal(s.periodCount, 6);
  assert.equal(s.nextUnlockTime, 25);
  assert.equal(normalizeVestingSchedule(null), null);
});

test('cadence words and validation', () => {
  assert.equal(describeVestingCadence(6, VESTING_MONTH_SECS), '6 monthly steps');
  assert.equal(describeVestingCadence(1, 0), 'one release');
  assert.equal(describeVestingCadence(4, 7200), '4 steps every 2 hours');
  const ok = {
    amountLedger: '1000', periodCount: 6, periodSecs: VESTING_MONTH_SECS, firstUnlockTime: 2_000_000_000,
    nowSecs: 1_800_000_000, beneficiaryHex: `0x${'ab'.repeat(32)}`,
  };
  assert.equal(validateVestingTerms(ok), null);
  assert.match(validateVestingTerms({ ...ok, beneficiaryHex: `0x${'00'.repeat(32)}` }), /zero/);
  assert.match(validateVestingTerms({ ...ok, periodCount: 1201 }), /Steps/);
  assert.match(validateVestingTerms({ ...ok, amountLedger: '3' }), /too small/);
  assert.match(validateVestingTerms({ ...ok, firstUnlockTime: 1_800_000_000 + 21 * 31_556_952 }), /20 years/);
});

test('vesting activation compares the next block with active_from_height', () => {
  assert.equal(vestingActiveAt(null, 100), false);
  assert.equal(vestingActiveAt(177700, 150000), false);
  assert.equal(vestingActiveAt(177700, 177698), false);
  assert.equal(vestingActiveAt(177700, 177699), true);
  assert.equal(vestingActiveAt(177700, 180000), true);
  assert.equal(vestingActiveAt(0, 5), true);
  assert.equal(vestingActiveAt(177700, null), true);
});
