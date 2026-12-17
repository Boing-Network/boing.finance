/**
 * Cloudflare Pages Function: same-origin proxy to Boing testnet JSON-RPC.
 * Avoids browser CORS when the public node does not list boing.finance in Allow-Origin.
 *
 * Optional env (Pages / wrangler): BOING_TESTNET_RPC_URL — override upstream base (no trailing slash).
 * One retry on a failed DNS lookup, and a 502 JSON-RPC error instead of a 500: see ../lib/boingRpcProxy.mjs.
 */
import { proxyBoingRpc } from "../lib/boingRpcProxy.mjs";

export async function onRequestPost({ request, env }) {
  return proxyBoingRpc(request, env);
}
