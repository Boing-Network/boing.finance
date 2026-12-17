import test from 'node:test';
import assert from 'node:assert/strict';
import { proxyBoingRpc, isDnsLookupFailure } from '../functions/lib/boingRpcProxy.mjs';

const BODY = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'boing_chainHeight', params: [] });
const WORKERD_DNS_ERROR =
  'Network connection failed: failed to lookup address information: No address associated with hostname';

function rpcRequest(body = BODY) {
  return new Request('https://boing.finance/api/boing-rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

function okResponse() {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 7, result: 42 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const noSleep = async () => {};

test('isDnsLookupFailure matches workerd and Node lookup errors only', () => {
  assert.equal(isDnsLookupFailure(new Error(WORKERD_DNS_ERROR)), true);
  assert.equal(isDnsLookupFailure(new Error('getaddrinfo EAI_AGAIN testnet-rpc.boing.network')), true);
  assert.equal(isDnsLookupFailure(new Error('getaddrinfo ENOTFOUND testnet-rpc.boing.network')), true);
  assert.equal(isDnsLookupFailure(new Error('Network connection lost.')), false);
  assert.equal(isDnsLookupFailure(new Error('connection reset')), false);
});

test('passes the upstream answer through on success', async () => {
  const calls = [];
  const res = await proxyBoingRpc(rpcRequest(), { BOING_TESTNET_RPC_URL: 'http://rpc.test/' }, {
    fetchImpl: async (url, init) => {
      calls.push({ url, body: init.body });
      return okResponse();
    },
    sleep: noSleep,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: 7, result: 42 });
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(calls, [{ url: 'http://rpc.test/', body: BODY }]);
});

test('retries once after a DNS lookup failure', async () => {
  let n = 0;
  const res = await proxyBoingRpc(rpcRequest(), {}, {
    fetchImpl: async (url) => {
      n += 1;
      assert.equal(url, 'https://testnet-rpc.boing.network/');
      if (n === 1) throw new Error(WORKERD_DNS_ERROR);
      return okResponse();
    },
    sleep: noSleep,
  });
  assert.equal(n, 2);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result, 42);
});

test('answers 502 with a JSON-RPC error when the retry also fails', async () => {
  let n = 0;
  const res = await proxyBoingRpc(rpcRequest(), {}, {
    fetchImpl: async () => {
      n += 1;
      throw new Error(WORKERD_DNS_ERROR);
    },
    sleep: noSleep,
  });
  assert.equal(n, 2);
  assert.equal(res.status, 502);
  const j = await res.json();
  assert.equal(j.id, 7);
  assert.equal(j.error.code, -32000);
});

test('does not retry other network failures (request may have reached the node)', async () => {
  let n = 0;
  const res = await proxyBoingRpc(rpcRequest(), {}, {
    fetchImpl: async () => {
      n += 1;
      throw new Error('Network connection lost.');
    },
    sleep: noSleep,
  });
  assert.equal(n, 1);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).id, 7);
});

test('502 body carries id null for a non-JSON or batch body', async () => {
  const fail = async () => {
    throw new Error('Network connection lost.');
  };
  const r1 = await proxyBoingRpc(rpcRequest('not json'), {}, { fetchImpl: fail, sleep: noSleep });
  assert.equal((await r1.json()).id, null);
  const r2 = await proxyBoingRpc(rpcRequest('[{"id":1}]'), {}, { fetchImpl: fail, sleep: noSleep });
  assert.equal((await r2.json()).id, null);
});
