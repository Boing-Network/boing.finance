import test from 'node:test';
import assert from 'node:assert/strict';
import { readSwapBalance, readSwapReserves } from '../src/services/swapReads.mjs';
import { WBOING_HEX } from '../src/services/boingSwapQuote.js';
import { NATIVE_CONSTANT_PRODUCT_RESERVE_A_KEY_HEX as keyA, NATIVE_CONSTANT_PRODUCT_RESERVE_B_KEY_HEX as keyB } from '@boing-network/boing-sdk';

test('honors rate limit cooldown and recovers an account balance without resubmitting', async () => {
  const waits = [];
  let count = 0;
  const client = { getAccount() {
    if (!count++) throw Object.assign(new Error('HTTP 429'), { retryAfterMs: 5000 });
    return { balance: '15' };
  }};
  assert.equal(await readSwapBalance(client, 'owner', WBOING_HEX, { wait: ms => waits.push(ms) }), 15n);
  assert.deepEqual(waits, [5000]);
  assert.equal(count, 2);
});

test('only retries the throttled reserve, without probing the directory', async () => {
  const keys = [];
  const client = { getContractStorage(pool, key) {
    assert.equal(pool, 'traded');
    keys.push(key);
    if (keys.length === 1) throw Object.assign(new Error('Retry in 60s'), { code: -32016 });
    return { value: key === keyA ? '0x03' : '0x04' };
  }};
  const reserves = await readSwapReserves(client, 'traded', { wait: ms => assert.equal(ms, 60000) });
  assert.deepEqual(keys, [keyA, keyB, keyA]);
  assert.deepEqual(reserves, { reserveA: 3n, reserveB: 4n });
});

test('a cancelled balance retry sends no further requests', async () => {
  const c = new AbortController();
  let n = 0;
  const client = { getAccount() { n++; throw new Error('rate limited'); } };
  await assert.rejects(readSwapBalance(client, 'owner', WBOING_HEX, { signal: c.signal, wait: () => c.abort() }), { name: 'AbortError' });
  assert.equal(n, 1);
});

test('persistent throttling is bounded and unrelated failures fail immediately', async () => {
  for (const [message, count] of [['HTTP 429', 4], ['invalid account', 1]]) {
    let n = 0;
    const client = { getAccount() { n++; throw new Error(message); } };
    await assert.rejects(readSwapBalance(client, 'owner', WBOING_HEX, { wait: () => {} }), { message });
    assert.equal(n, count);
  }
});

test('supplemental discovery stays within 24 block reads by default and supports dedicated RPC overrides', async () => {
  const { deployScanSpan } = await import('../src/services/deployScanSpan.mjs');
  for (const raw of [undefined, '', ' ', 'invalid', '2048oops', '0', '-1']) {
    assert.equal(deployScanSpan(raw), 24);
  }
  assert.equal(deployScanSpan('8'), 8);
  assert.equal(deployScanSpan('2048'), 2048);
  assert.equal(deployScanSpan('99999'), 50000);
});
