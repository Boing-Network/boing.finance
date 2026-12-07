// Upload guards for the public media store (`/api/r2/*` write routes).
//
// The upload routes take files from anyone, so two limits protect the disk behind the bucket:
//   1. a per-visitor budget (bytes and requests) over a rolling 24 hours, and
//   2. a cap on the total size of the bucket.
//
// Counters live in memory. That is exact when the API runs as one long-lived process (self-hosted)
// and best-effort on Cloudflare, where each isolate keeps its own counters.

const DAY_MS = 24 * 60 * 60 * 1000;
const GIB = 1024 * 1024 * 1024;

export const UPLOAD_PER_IP_DAILY_GB_DEFAULT = 5;
export const UPLOAD_PER_IP_DAILY_REQUESTS_DEFAULT = 20000;
export const STORAGE_TOTAL_CAP_GB_DEFAULT = 50;
/** How long a measured bucket size is trusted before the bucket is listed again. */
const TOTAL_SIZE_TTL_MS = 10 * 60 * 1000;
const MAX_TRACKED_CLIENTS = 10000;

/** ip -> { windowStart, bytes, requests } */
const usageByClient = new Map();
/** WeakMap keyed by bucket binding -> { bytes, measuredAt } */
const totalByBucket = new WeakMap();

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function uploadLimitConfig(env = {}) {
  return {
    perClientBytes: Math.floor(positiveNumber(env.UPLOAD_PER_IP_DAILY_GB, UPLOAD_PER_IP_DAILY_GB_DEFAULT) * GIB),
    perClientRequests: Math.floor(
      positiveNumber(env.UPLOAD_PER_IP_DAILY_REQUESTS, UPLOAD_PER_IP_DAILY_REQUESTS_DEFAULT)
    ),
    totalCapBytes: Math.floor(positiveNumber(env.STORAGE_TOTAL_CAP_GB, STORAGE_TOTAL_CAP_GB_DEFAULT) * GIB),
  };
}

/** Visitor address as seen by Cloudflare (edge or tunnel); falls back to the first forwarded hop. */
export function clientKey(c) {
  const direct = c.req.header('cf-connecting-ip');
  if (direct) return direct.trim();
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}

function usageFor(key, now) {
  let usage = usageByClient.get(key);
  if (!usage || now - usage.windowStart >= DAY_MS) {
    if (usageByClient.size >= MAX_TRACKED_CLIENTS) {
      for (const [k, v] of usageByClient) {
        if (now - v.windowStart >= DAY_MS) usageByClient.delete(k);
      }
      if (usageByClient.size >= MAX_TRACKED_CLIENTS) usageByClient.clear();
    }
    usage = { windowStart: now, bytes: 0, requests: 0 };
    usageByClient.set(key, usage);
  }
  return usage;
}

async function measureBucket(bucket) {
  let bytes = 0;
  let cursor;
  do {
    const page = await bucket.list({ limit: 1000, cursor });
    for (const obj of page.objects || []) bytes += Number(obj.size) || 0;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return bytes;
}

async function totalBytes(bucket, now) {
  const cached = totalByBucket.get(bucket);
  if (cached && now - cached.measuredAt < TOTAL_SIZE_TTL_MS) return cached.bytes;
  const bytes = await measureBucket(bucket);
  totalByBucket.set(bucket, { bytes, measuredAt: now });
  return bytes;
}

/**
 * Decide whether an upload of `bytes` may proceed. Does not record anything.
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string, retryAfterSeconds?: number }>}
 */
export async function checkUpload(c, bytes, { now = Date.now() } = {}) {
  const size = Math.max(0, Number(bytes) || 0);
  const config = uploadLimitConfig(c.env);
  const usage = usageFor(clientKey(c), now);
  const retryAfterSeconds = Math.max(1, Math.ceil((usage.windowStart + DAY_MS - now) / 1000));

  if (usage.requests + 1 > config.perClientRequests) {
    return { ok: false, status: 429, error: 'Daily upload request limit reached. Try again later.', retryAfterSeconds };
  }
  if (usage.bytes + size > config.perClientBytes) {
    return { ok: false, status: 429, error: 'Daily upload size limit reached. Try again later.', retryAfterSeconds };
  }
  if (c.env.BOING_STORAGE) {
    const total = await totalBytes(c.env.BOING_STORAGE, now);
    if (total + size > config.totalCapBytes) {
      return { ok: false, status: 507, error: 'Media storage is full. Uploads are paused.' };
    }
  }
  return { ok: true };
}

/** Record an accepted upload against the visitor and the bucket total. */
export function recordUpload(c, bytes, { now = Date.now() } = {}) {
  const size = Math.max(0, Number(bytes) || 0);
  const usage = usageFor(clientKey(c), now);
  usage.requests += 1;
  usage.bytes += size;
  const cached = c.env.BOING_STORAGE && totalByBucket.get(c.env.BOING_STORAGE);
  if (cached) cached.bytes += size;
}

export function limitResponse(c, verdict) {
  if (verdict.retryAfterSeconds) c.header('Retry-After', String(verdict.retryAfterSeconds));
  return c.json({ success: false, error: verdict.error }, verdict.status);
}

/** Test hook: forget all counters. */
export function resetUploadLimits() {
  usageByClient.clear();
}
