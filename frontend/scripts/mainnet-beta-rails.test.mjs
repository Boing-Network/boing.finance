import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAINNET_BETA_NO_FEE_ADMIN,
  MAINNET_BETA_POOL_V12_CODE_HASH,
  assertBetaAddLiquidityAllowed,
  assertBetaCreatePoolAllowed,
  assertBetaMultihopAllowed,
  assertBetaSwapAllowed,
  checkBetaPool,
  isMainnetBetaApp,
  parseMainnetBetaCaps,
} from '../src/services/mainnetBetaRails.js';

const TA = `0x${'0a'.repeat(32)}`;
const TB = `0x${'0b'.repeat(32)}`;
const POOL = `0x${'cc'.repeat(32)}`;
const w = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const MAINNET = {
  REACT_APP_BOING_CHAIN_ID: '6914',
  REACT_APP_MAINNET_BETA_CAPS_JSON: JSON.stringify({
    [TA]: { maxSwapIn: '100', maxPoolReserve: '1000' },
    [TB]: { maxSwapIn: '50', maxPoolReserve: '500' },
  }),
};
const TESTNET = { REACT_APP_BOING_CHAIN_ID: '6913' };

function client({ codeHash = MAINNET_BETA_POOL_V12_CODE_HASH, feeAdmin = MAINNET_BETA_NO_FEE_ADMIN, fee = w(30), ra = 900, rb = 400 } = {}) {
  const slots = { '01': w(ra), '02': w(rb), '04': TA, '05': TB, '07': fee, '08': feeAdmin };
  return {
    getContractCode: async () => (codeHash ? { code_hash: codeHash } : null),
    getContractStorage: async (_p, key) => ({ value: slots[key.slice(-2)] ?? w(0) }),
  };
}

test('dormant off mainnet', async () => {
  assert.equal(isMainnetBetaApp(TESTNET), false);
  await assertBetaSwapAllowed(client({ codeHash: '0x00' }), { poolHex: POOL, tokenInHex: TA, amountIn: 10n ** 30n }, TESTNET);
  await assertBetaAddLiquidityAllowed(client({ codeHash: '0x00' }), { poolHex: POOL, amountA: 1n, amountB: 1n }, TESTNET);
  assertBetaMultihopAllowed(TESTNET);
});

test('pool check: v12, burned fee admin, 30 bps', () => {
  const ok = { codeHash: MAINNET_BETA_POOL_V12_CODE_HASH, feeAdminWord: MAINNET_BETA_NO_FEE_ADMIN, feeBpsWord: w(30) };
  assert.equal(checkBetaPool(ok), null);
  assert.equal(checkBetaPool({ ...ok, feeBpsWord: w(0) }), null);
  assert.equal(checkBetaPool({ ...ok, codeHash: null }), 'no_code');
  assert.equal(checkBetaPool({ ...ok, codeHash: `0x${'11'.repeat(32)}` }), 'not_pool_v12');
  assert.equal(checkBetaPool({ ...ok, feeAdminWord: `0x${'22'.repeat(32)}` }), 'fee_admin_not_burned');
  assert.equal(checkBetaPool({ ...ok, feeBpsWord: w(100) }), 'fee_not_30_bps');
});

test('swap caps and pool checks on mainnet', async () => {
  await assertBetaSwapAllowed(client(), { poolHex: POOL, tokenInHex: TA, amountIn: 100n }, MAINNET);
  await assert.rejects(assertBetaSwapAllowed(client(), { poolHex: POOL, tokenInHex: TA, amountIn: 101n }, MAINNET), { code: 'swap_over_cap' });
  await assert.rejects(
    assertBetaSwapAllowed(client(), { poolHex: POOL, tokenInHex: `0x${'99'.repeat(32)}`, amountIn: 1n }, MAINNET),
    { code: 'token_not_in_beta' },
  );
  await assert.rejects(
    assertBetaSwapAllowed(client({ feeAdmin: `0x${'22'.repeat(32)}` }), { poolHex: POOL, tokenInHex: TA, amountIn: 1n }, MAINNET),
    { code: 'fee_admin_not_burned' },
  );
});

test('pool reserve caps on mainnet', async () => {
  await assertBetaAddLiquidityAllowed(client(), { poolHex: POOL, amountA: 100n, amountB: 100n }, MAINNET);
  await assert.rejects(assertBetaAddLiquidityAllowed(client(), { poolHex: POOL, amountA: 101n, amountB: 1n }, MAINNET), { code: 'pool_over_cap' });
  await assert.rejects(assertBetaAddLiquidityAllowed(client(), { poolHex: POOL, amountA: 1n, amountB: 101n }, MAINNET), { code: 'pool_over_cap' });
});

test('multihop off on mainnet', () => {
  assert.throws(() => assertBetaMultihopAllowed(MAINNET), { code: 'multihop_off' });
});

test('caps JSON validation', () => {
  assert.equal(parseMainnetBetaCaps('').size, 0);
  assert.throws(() => parseMainnetBetaCaps('{"0x12":{"maxSwapIn":"1","maxPoolReserve":"1"}}'));
  assert.throws(() => parseMainnetBetaCaps(JSON.stringify({ [TA]: { maxSwapIn: '0', maxPoolReserve: '1' } })));
});

test('create pool: first deposit must stay under both reserve caps on mainnet', () => {
  const ok = { tokenAHex: TA, tokenBHex: TB, amountA: 1000n, amountB: 500n };
  assert.doesNotThrow(() => assertBetaCreatePoolAllowed(ok, MAINNET));
  assert.throws(() => assertBetaCreatePoolAllowed({ ...ok, amountB: 501n }, MAINNET), /pool_over_cap|limit/);
  assert.throws(() => assertBetaCreatePoolAllowed({ ...ok, tokenBHex: POOL }, MAINNET), /not enabled/);
  assert.doesNotThrow(() => assertBetaCreatePoolAllowed({ ...ok, amountA: 10n ** 30n }, TESTNET));
});
