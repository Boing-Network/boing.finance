import test from 'node:test';
import assert from 'node:assert/strict';
import { canAccountCreateV2Pool, getPoolFactoryV2CreatorHex } from '../src/config/createAndSeedFactory.js';

const id = (b) => `0x${b.repeat(32)}`;
const KEYS = [
  'REACT_APP_BOING_NATIVE_POOL_FACTORY_V2',
  'REACT_APP_BOING_NATIVE_DEX_DIRECTORY_V2',
  'REACT_APP_BOING_NATIVE_POOL_FACTORY_V2_CREATOR',
];

function withEnv(vars, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    fn();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const V2 = {
  REACT_APP_BOING_NATIVE_POOL_FACTORY_V2: id('f1'),
  REACT_APP_BOING_NATIVE_DEX_DIRECTORY_V2: id('d1'),
};

test('only the configured creator may create v2 pools', () => {
  withEnv({ ...V2, REACT_APP_BOING_NATIVE_POOL_FACTORY_V2_CREATOR: id('AB') }, () => {
    assert.equal(getPoolFactoryV2CreatorHex(), id('ab'));
    assert.equal(canAccountCreateV2Pool(id('ab')), true);
    assert.equal(canAccountCreateV2Pool(id('AB').slice(2)), true);
    assert.equal(canAccountCreateV2Pool(id('11')), false);
    assert.equal(canAccountCreateV2Pool(''), false);
  });
});

test('no creator or no v2 factory: leave it to the chain', () => {
  withEnv(V2, () => assert.equal(canAccountCreateV2Pool(id('11')), true));
  withEnv({ REACT_APP_BOING_NATIVE_POOL_FACTORY_V2_CREATOR: id('ab') }, () =>
    assert.equal(canAccountCreateV2Pool(id('11')), true),
  );
});
