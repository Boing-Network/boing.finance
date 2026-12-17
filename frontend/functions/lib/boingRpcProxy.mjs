/**
 * Same-origin JSON-RPC proxy used by `functions/api/boing-rpc.js`.
 *
 * A failed DNS lookup of the upstream host (seen ~1-2 times an hour on the self-hosted workerd behind
 * Docker Desktop's resolver) is retried once: the request never left, so the retry cannot repeat a call.
 * Any other network failure, or a second lookup failure, answers 502 with a JSON-RPC error instead of
 * an uncaught exception (500).
 */

const DNS_FAILURE_RE = /failed to lookup address|getaddrinfo|EAI_AGAIN|ENOTFOUND|EAI_NODATA|name resolution/i;
const DNS_RETRY_DELAY_MS = 150;

export function isDnsLookupFailure(err) {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return DNS_FAILURE_RE.test(msg);
}

function jsonRpcIdOf(body) {
  try {
    const parsed = JSON.parse(body);
    if (parsed && !Array.isArray(parsed) && 'id' in parsed) return parsed.id;
  } catch {
    /* not JSON: id stays null */
  }
  return null;
}

/**
 * @param {Request} request
 * @param {{ BOING_TESTNET_RPC_URL?: string }} env
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} [deps] test hooks
 */
export async function proxyBoingRpc(request, env, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const upstreamBase = ((env && env.BOING_TESTNET_RPC_URL) || 'https://testnet-rpc.boing.network').replace(/\/$/, '');
  const upstreamUrl = `${upstreamBase}/`;
  const body = await request.text();
  const init = {
    method: 'POST',
    headers: {
      'Content-Type': request.headers.get('Content-Type') || 'application/json',
      Accept: 'application/json',
    },
    body,
  };

  let res;
  try {
    try {
      res = await fetchImpl(upstreamUrl, init);
    } catch (err) {
      if (!isDnsLookupFailure(err)) throw err;
      console.warn(`boing-rpc upstream DNS lookup failed, retrying once: ${err instanceof Error ? err.message : err}`);
      await sleep(DNS_RETRY_DELAY_MS);
      res = await fetchImpl(upstreamUrl, init);
    }
  } catch (err) {
    console.warn(`boing-rpc upstream fetch failed: ${err instanceof Error ? err.message : err}`);
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: jsonRpcIdOf(body),
        error: { code: -32000, message: 'Upstream RPC unreachable, please retry' },
      }),
      { status: 502, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } },
    );
  }

  const text = await res.text();
  return new Response(text, {
    status: res.status,
    headers: {
      'Content-Type': res.headers.get('Content-Type') || 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}
