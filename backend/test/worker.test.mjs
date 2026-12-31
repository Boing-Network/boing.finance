// Regression tests for the Worker's DB middleware wiring and error logging.
//
// Background: sub-app middleware (`routes.use('*', dbMiddleware)`) used to be registered AFTER the
// route handlers, so in Hono it never ran before them and `c.get('db')` was undefined, which made
// every DB-backed route return 500 ("Cannot read properties of undefined (reading 'select')").
//
// Run with: npm test   (uses Node's built-in test runner and node:sqlite; Node >= 22.13)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Minimal Cloudflare D1 binding backed by node:sqlite (enough for drizzle-orm/d1). */
function createD1(sqlite) {
  const wrap = (sql, params = []) => ({
    bind: (...p) => wrap(sql, p),
    async all() {
      const rows = sqlite.prepare(sql).all(...params);
      return { results: rows, success: true, meta: {} };
    },
    async raw() {
      return sqlite.prepare(sql).all(...params).map((r) => Object.values(r));
    },
    async first(col) {
      const r = sqlite.prepare(sql).get(...params);
      if (!r) return null;
      return col ? r[col] : r;
    },
    async run() {
      const info = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) }, results: [] };
    },
  });
  return {
    prepare: (sql) => wrap(sql),
    async batch(stmts) {
      return Promise.all(stmts.map((s) => s.run()));
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  };
}

function migratedEnv(extra = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(join(root, 'migrations', '0001_core_tables.sql'), 'utf8'));
  sqlite.exec(readFileSync(join(root, 'migrations', '0002_drop_solana_deployments.sql'), 'utf8'));
  sqlite.exec(readFileSync(join(root, 'migrations', '0004_analytics_events.sql'), 'utf8'));
  sqlite.exec(readFileSync(join(root, 'd1-portfolio-snapshots.sql'), 'utf8'));
  return { DB: createD1(sqlite), NODE_ENV: 'test', FRONTEND_URL: 'https://boing.finance', ...extra };
}

const { default: app } = await import('../src/worker.js');
const ADDR = '0x' + 'ab'.repeat(20);

async function get(path, env) {
  const res = await app.request(path, {}, env);
  let body = null;
  try { body = await res.json(); } catch { /* not json */ }
  return { res, body };
}

test('GET /api/portfolio/snapshots returns 200 (db middleware runs before handler)', async () => {
  const env = migratedEnv();
  const { res, body } = await get(`/api/portfolio/snapshots?address=${ADDR}&days=30`, env);
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { success: true, data: [] });
});

test('POST then GET portfolio snapshot round-trips through D1', async () => {
  const env = migratedEnv();
  const post = await app.request('/api/portfolio/snapshot', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userAddress: ADDR, totalValueUsd: 123.45, chainId: 1 }),
  }, env);
  assert.equal(post.status, 200, await post.clone().text());
  const { res, body } = await get(`/api/portfolio/snapshots?address=${ADDR}`, env);
  assert.equal(res.status, 200);
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].value, 123.45);
});

test('removed feature routes are gone', async () => {
  const env = migratedEnv();
  for (const path of ['/api/governance/proposals', `/api/boing/points/${ADDR}`, '/api/solana/deployments']) {
    const { res } = await get(path, env);
    assert.equal(res.status, 404, path);
  }
});

test('dex, public API and analytics route groups get the db', async () => {
  const env = migratedEnv();
  // These groups had the same ordering bug. Some legacy DEX handlers still depend on tables or
  // columns the current schema lacks (e.g. tokens.volume24h), so only assert that the db handle
  // was injected: a missing handle surfaces as "Cannot read properties of undefined".
  for (const path of ['/api/tokens', '/api/swap/recent', '/api/liquidity/pools', '/analytics/tokens', '/analytics/dashboard']) {
    const { res, body } = await get(path, env);
    const detail = JSON.stringify(body);
    assert.ok(!/Cannot read properties of undefined/.test(detail), `${path} -> ${res.status} ${detail}`);
  }
  const recent = await get('/api/swap/recent', env);
  assert.equal(recent.res.status, 200, JSON.stringify(recent.body));
});

test('DB-only route groups fail clearly when the DB binding is missing', async () => {
  const env = { NODE_ENV: 'test', FRONTEND_URL: 'https://boing.finance' };
  const { res, body } = await get(`/api/portfolio/snapshots?address=${ADDR}`, env);
  assert.equal(res.status, 500);
  assert.equal(body.error, 'Database not configured');
});

test('global error handler logs route + real message but keeps the production body generic', async () => {
  const env = migratedEnv({ NODE_ENV: 'production' });
  const logged = [];
  const orig = console.error;
  console.error = (...args) => logged.push(args);
  try {
    // Reading the DB binding throws inside the global injectDb middleware (no try/catch),
    // so the error reaches app.onError.
    Object.defineProperty(env, 'DB', { get() { throw new Error('boom: secret-ish internal detail'); } });
    const { res, body } = await get(`/api/portfolio/snapshots?address=${ADDR}`, env);
    assert.equal(res.status, 500);
    assert.equal(body.message, 'Internal server error');
    assert.ok(!JSON.stringify(body).includes('boom'), 'response must not leak the real error');
    assert.ok(body.errorId, 'response carries an errorId for log correlation');
  } finally {
    console.error = orig;
  }
  const line = logged.map((a) => String(a[0])).find((m) => m.includes('[worker-error]'));
  assert.ok(line, 'error was logged server-side');
  assert.match(line, /GET \/api\/portfolio\/snapshots/);
  assert.match(line, /boom: secret-ish internal detail/);
});

test('scheduled analytics shares feeds and stores only per-network amounts', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(join(root, 'drizzle/0002_analytics_snapshots.sql'), 'utf8'));
  const env = { DB: createD1(sqlite), NODE_ENV: 'test' };
  const { default: Analytics } = await import('../src/services/analyticsService.js');
  const feeds = t.mock.method(Analytics.prototype, 'fetchInputs', async () => [
    null, {}, { protocols: [{
      total24h: 10, total7d: 70, total30d: 300, total1y: 3650,
      breakdown24h: { ethereum: { dex: 7 }, polygon: { dex: 3 } },
      breakdown30d: { ethereum: { dex: 210 }, polygon: { dex: 90 } }
    }] }
  ]);
  await app.scheduled({}, env);
  assert.equal(feeds.mock.callCount(), 1);
  const rows = sqlite.prepare('SELECT range, sum(total_volume) AS total FROM analytics_snapshots GROUP BY range').all();
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.range, r.total])), { '24h': 10, '7d': 70, '30d': 300, '1y': 3650 });
});

test('events migration supports the live feed and filters unrelated rows', async () => {
  const env = migratedEnv();
  await env.DB.exec("INSERT INTO analytics_events (event_type, event_name) VALUES ('chain_realtime','swap'), ('page_view','other')");
  const { res, body } = await get('/api/realtime/events', env);
  assert.equal(res.status, 200);
  assert.deepEqual(body.data.map(row => row.eventName), ['swap']);
});

test('analytics reports unavailable without caching a zero or a global total', async (t) => {
  const { default: Analytics } = await import('../src/services/analyticsService.js');
  const writes = [];
  const env = migratedEnv({ CACHE: {
    get: async key => key === 'analytics:24h:1' ? '{"success":true,"data":{"totalVolume":"0"}}' : null,
    put: async key => writes.push(key)
  } });
  await env.DB.exec(readFileSync(join(root, 'drizzle/0002_analytics_snapshots.sql'), 'utf8'));
  t.mock.method(Analytics.prototype, 'fetchInputs', async () => [
    { data: { total_volume: { usd: 123 } } },
    { base: [{ attributes: { volume_usd: { h24: '82' } } }] },
    { total24h: 99, protocols: [] }
  ]);
  const { res, body } = await get('/api/analytics?range=24h&networks=1', env);
  assert.equal(res.status, 503);
  assert.equal(body.code, 'ANALYTICS_UNAVAILABLE');
  assert.equal(res.headers.get('retry-after'), '60');
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.ok(!writes.some(key => key.startsWith('analytics:')));
});

test('analytics distinguishes measured zero from missing volume and filters networks', async () => {
  const { default: Analytics } = await import('../src/services/analyticsService.js');
  const a = new Analytics({});
  const pool = h24 => [{ attributes: { volume_usd: { h24 } } }];
  for (const v of [null, '', 'oops', -1, Infinity]) {
    assert.equal(await a.getAnalyticsData('24h', [1], [null, { eth: pool(v) }, null]), null);
  }
  const data = await a.getAnalyticsData('24h', [1], [null, { eth: pool('0'), base: pool(900) }, null]);
  assert.equal(data.totalVolume, '0');
  assert.deepEqual(Object.keys(data.networkStats), ['Ethereum']);
  assert.equal(data.topPairs.length, 1);
});

test('collector refuses to publish snapshots during a full feed outage', async (t) => {
  const { default: Analytics } = await import('../src/services/analyticsService.js');
  t.mock.method(Analytics.prototype, 'fetchInputs', async () => [null, {}, null]);
  const collector = (await import('../src/scheduled/collectAnalytics.js')).default;
  await assert.rejects(collector.scheduled({}, migratedEnv()), /No network analytics/);
});

test('online readiness requires completed schema expansion and healthy storage', async () => {
  const db = new DatabaseSync(':memory:');
  const env = {
    BOING_ONLINE: '1', DB: createD1(db),
    BOING_STORAGE: { head: async () => null }, CACHE: { get: async () => null }
  };
  const probe = async (status) => {
    const res = await app.request('/ready', {}, env);
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), { ready: status === 200 });
    assert.match(res.headers.get('cache-control'), /no-store/);
  };
  await probe(503);
  db.exec('CREATE TABLE finance_schema_history(version INTEGER PRIMARY KEY, checksum TEXT)');
  await probe(503);
  db.exec("INSERT INTO finance_schema_history VALUES (1, 'test')");
  await probe(200);
  env.CACHE.get = async () => { throw Error('offline'); };
  await probe(503);
  db.close();
});
