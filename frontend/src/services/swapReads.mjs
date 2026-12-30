import {
  NATIVE_CONSTANT_PRODUCT_RESERVE_A_KEY_HEX,
  NATIVE_CONSTANT_PRODUCT_RESERVE_B_KEY_HEX,
  decodeBoingStorageWordU128,
} from '@boing-network/boing-sdk';
import { getBoingTokenBalanceAuto } from './boingTokenBalanceAuto.mjs';
import { isNativeBoingId } from './boingSwapQuote.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Read-only UI data. Never wrap a signature, simulation or submission in this retry loop.
async function read(fn, { signal, wait = sleep } = {}) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (error) {
      const limited = error.code === -32016 || /429|rate limit|too many requests/i.test(error.message);
      if (!limited || attempt >= 3) throw error;
      const seconds = /retry in (\d+)s/i.exec(error.message)?.[1];
      const delay = Math.max([2000, 8000, 60000][attempt], error.retryAfterMs || 0, Number(seconds || 0) * 1000);
      if (delay > 120000) throw error;
      await wait(delay);
    }
  }
}

export function readSwapBalance(client, account, id, options) {
  return read(async () => {
    if (isNativeBoingId(id)) return BigInt((await client.getAccount(account))?.balance ?? 0);
    return getBoingTokenBalanceAuto(client, id, account);
  }, options);
}

// Refresh only the traded pool. Discovery probes every pool with a simulation.
export async function readSwapReserves(client, poolHex, options) {
  const reserve = async key => {
    const word = await read(() => client.getContractStorage(poolHex, key), options);
    if (typeof word?.value !== 'string') throw new Error('Missing pool reserve');
    return decodeBoingStorageWordU128(word.value);
  };
  const [reserveA, reserveB] = await Promise.all([
    reserve(NATIVE_CONSTANT_PRODUCT_RESERVE_A_KEY_HEX),
    reserve(NATIVE_CONSTANT_PRODUCT_RESERVE_B_KEY_HEX),
  ]);
  return { reserveA, reserveB };
}
