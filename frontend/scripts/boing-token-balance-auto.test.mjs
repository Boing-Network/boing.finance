import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boingTokenBalanceStorageKeyHex,
  boingTokenBytecodeHex,
  DEFAULT_REFERENCE_FUNGIBLE_SECURED_V3_RUNTIME_BYTECODE_HEX,
  fungibleV5AllowanceStorageKeyHex,
  fungibleV5BalanceStorageKeyHex,
  securedV3BalanceStorageKeyHex,
  WRAPPED_BOING_V2_BYTECODE_HEX,
} from '@boing-network/boing-sdk';
import {
  boingTokenBalanceLayoutOfCode,
  clearBoingTokenBalanceLayoutCache,
  getBoingTokenAllowanceAuto,
  getBoingTokenBalanceAuto,
} from '../src/services/boingTokenBalanceAuto.mjs';

const ME = '0x' + '11'.repeat(32);
const SPENDER = '0x' + '22'.repeat(32);
const V5 = '0x' + 'a5'.repeat(32);
const V4 = '0x' + 'a4'.repeat(32);
const SEC = '0x' + 'a3'.repeat(32);
const w = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');

function fakeClient() {
  const codes = { [V5]: boingTokenBytecodeHex(5), [V4]: boingTokenBytecodeHex(4), [SEC]: DEFAULT_REFERENCE_FUNGIBLE_SECURED_V3_RUNTIME_BYTECODE_HEX };
  const slots = new Map([
    [`${V5}|${fungibleV5BalanceStorageKeyHex(ME)}`, w(55)],
    [`${V5}|${boingTokenBalanceStorageKeyHex(ME)}`, w(999)],
    [`${V5}|${fungibleV5AllowanceStorageKeyHex(ME, SPENDER)}`, w(8)],
    [`${V4}|${boingTokenBalanceStorageKeyHex(ME)}`, w(44)],
    [`${SEC}|${securedV3BalanceStorageKeyHex(ME)}`, w(33)],
  ]);
  const calls = { code: 0 };
  return {
    calls,
    async getContractCode(id) {
      calls.code++;
      return codes[id] ? { bytecode: codes[id] } : null;
    },
    async getContractStorage(id, key) {
      const k = String(key).startsWith('0x') ? key : `0x${key}`;
      return { value: slots.get(`${id}|${k.toLowerCase()}`) ?? w(0) };
    },
  };
}

test('layout follows the installed code', () => {
  assert.equal(boingTokenBalanceLayoutOfCode(boingTokenBytecodeHex(5)), 'fungible-v5');
  assert.equal(boingTokenBalanceLayoutOfCode(WRAPPED_BOING_V2_BYTECODE_HEX), 'fungible-v5');
  assert.equal(boingTokenBalanceLayoutOfCode(DEFAULT_REFERENCE_FUNGIBLE_SECURED_V3_RUNTIME_BYTECODE_HEX), 'secured-v3');
  assert.equal(boingTokenBalanceLayoutOfCode(boingTokenBytecodeHex(4)), 'xor');
  assert.equal(boingTokenBalanceLayoutOfCode(null), 'xor');
});

test('balances and allowances are read at the right key, with code cached per token', async () => {
  clearBoingTokenBalanceLayoutCache();
  const c = fakeClient();
  assert.equal(await getBoingTokenBalanceAuto(c, V5, ME), 55n);
  assert.equal(await getBoingTokenBalanceAuto(c, V4, ME), 44n);
  assert.equal(await getBoingTokenBalanceAuto(c, SEC, ME), 33n);
  assert.equal(await getBoingTokenAllowanceAuto(c, V5, ME, SPENDER), 8n);
  assert.equal(await getBoingTokenBalanceAuto(c, V5, ME), 55n);
  assert.equal(c.calls.code, 3);
});

test('an address without code is not cached as the XOR layout', async () => {
  clearBoingTokenBalanceLayoutCache();
  let deployed = false;
  const c = fakeClient();
  const inner = c.getContractCode.bind(c);
  // v5 token whose deploy is not visible on this RPC node yet.
  c.getContractCode = async (id) => (id === V5 && !deployed ? null : inner(id));
  assert.equal(await getBoingTokenAllowanceAuto(c, V5, ME, SPENDER), 0n);
  deployed = true;
  assert.equal(await getBoingTokenAllowanceAuto(c, V5, ME, SPENDER), 8n);
  assert.equal(await getBoingTokenBalanceAuto(c, V5, ME), 55n);
});
