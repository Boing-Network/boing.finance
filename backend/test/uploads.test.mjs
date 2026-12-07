// Upload guards and file serving for the media store (`/api/r2/*`).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { default: app } = await import('../src/worker.js');
const { resetUploadLimits } = await import('../src/services/uploadLimits.js');

/** Minimal R2 bucket binding held in memory. */
function createBucket(seed = {}) {
  const objects = new Map();
  const put = async (key, value, opts = {}) => {
    const bytes =
      value instanceof Uint8Array ? value : new Uint8Array(await new Response(value).arrayBuffer());
    objects.set(key, { bytes, httpMetadata: opts.httpMetadata, customMetadata: opts.customMetadata });
  };
  const bucket = {
    objects,
    put,
    async get(key) {
      const o = objects.get(key);
      return o ? { body: o.bytes, httpMetadata: o.httpMetadata, customMetadata: o.customMetadata } : null;
    },
    async list({ limit = 1000, cursor } = {}) {
      const keys = [...objects.keys()].sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + limit);
      const next = start + limit;
      return {
        objects: page.map((key) => ({ key, size: objects.get(key).bytes.byteLength })),
        truncated: next < keys.length,
        cursor: next < keys.length ? String(next) : undefined,
      };
    },
  };
  for (const [k, size] of Object.entries(seed)) objects.set(k, { bytes: new Uint8Array(size) });
  return bucket;
}

function env(extra = {}) {
  return { NODE_ENV: 'test', FRONTEND_URL: 'https://boing.finance', BOING_STORAGE: createBucket(), ...extra };
}

function uploadRequest(bytes, ip = '203.0.113.7') {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(bytes)], 'logo.png', { type: 'image/png' }));
  return new Request('https://api.test/api/r2/upload', {
    method: 'POST',
    body: form,
    headers: { 'cf-connecting-ip': ip },
  });
}

const MIB = 1024 * 1024;

beforeEach(() => resetUploadLimits());

test('upload succeeds and the file is readable at its slash-containing key', async () => {
  const e = env();
  const res = await app.fetch(uploadRequest(1000), e);
  assert.equal(res.status, 200);
  const { data } = await res.json();
  assert.match(data.fileName, /^uploads\/.+\.png$/);

  const read = await app.fetch(new Request(`https://api.test/api/r2/file/${data.fileName}`), e);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('content-type'), 'image/png');
  assert.equal((await read.arrayBuffer()).byteLength, 1000);

  const encoded = await app.fetch(
    new Request(`https://api.test/api/r2/file/${encodeURIComponent(data.fileName)}`),
    e
  );
  assert.equal(encoded.status, 200);
});

test('upload links use MEDIA_PUBLIC_BASE_URL when set, the Cloudflare address otherwise', async () => {
  const hosted = await (
    await app.fetch(uploadRequest(10), env({ MEDIA_PUBLIC_BASE_URL: 'https://api.boing.finance/api/r2/file/' }))
  ).json();
  assert.equal(hosted.data.url, `https://api.boing.finance/api/r2/file/${hosted.data.fileName}`);

  const legacy = await (await app.fetch(uploadRequest(10), env())).json();
  assert.match(legacy.data.url, /^https:\/\/pub-[a-f0-9]+\.r2\.dev\/uploads\//);
});

test('a visitor over the daily size budget gets 429; another visitor is unaffected', async () => {
  const e = env({ UPLOAD_PER_IP_DAILY_GB: String((1.5 * MIB) / (1024 * MIB)) }); // 1.5 MiB
  assert.equal((await app.fetch(uploadRequest(MIB), e)).status, 200);
  const blocked = await app.fetch(uploadRequest(MIB), e);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await app.fetch(uploadRequest(MIB, '198.51.100.9'), e)).status, 200);
});

test('a visitor over the daily request budget gets 429', async () => {
  const e = env({ UPLOAD_PER_IP_DAILY_REQUESTS: '2' });
  assert.equal((await app.fetch(uploadRequest(10), e)).status, 200);
  assert.equal((await app.fetch(uploadRequest(10), e)).status, 200);
  assert.equal((await app.fetch(uploadRequest(10), e)).status, 429);
});

test('uploads stop with 507 once the store reaches its total cap', async () => {
  const e = env({
    STORAGE_TOTAL_CAP_GB: String((2 * MIB) / (1024 * MIB)), // 2 MiB
    BOING_STORAGE: createBucket({ 'uploads/existing.gif': 1.5 * MIB }),
  });
  assert.equal((await app.fetch(uploadRequest(MIB), e)).status, 507);
  assert.equal((await app.fetch(uploadRequest(0.25 * MIB), e)).status, 200);
  // The accepted upload counts toward the total without re-listing the bucket.
  assert.equal((await app.fetch(uploadRequest(0.4 * MIB, '198.51.100.9'), e)).status, 507);
});

test('metadata uploads are size-limited and counted', async () => {
  const post = (body, e) =>
    app.fetch(
      new Request('https://api.test/api/r2/metadata', {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
      }),
      e
    );
  const e = env({ UPLOAD_PER_IP_DAILY_REQUESTS: '1' });
  assert.equal((await post(JSON.stringify({ name: 'x', pad: 'a'.repeat(1024 * 1024) }), e)).status, 413);
  assert.equal((await post('not json', e)).status, 400);
  assert.equal((await post(JSON.stringify({ name: 'x' }), e)).status, 200);
  assert.equal((await post(JSON.stringify({ name: 'y' }), e)).status, 429);
});
