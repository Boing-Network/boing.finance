import AnalyticsService from '../services/analyticsService.js';
import { drizzle } from 'drizzle-orm/d1';
import { analyticsSnapshots } from '../database/schema.js';
import { lt } from 'drizzle-orm';

export default {
  async scheduled(event, env) {
    const service = new AnalyticsService(env);
    const db = drizzle(env.DB);
    const networks = [1, 137, 56, 42161, 10, 8453];
    const inputs = await service.fetchInputs();
    const timestamp = new Date().toISOString();
    const rows = [];
    for (const range of ['24h', '7d', '30d', '1y']) {
      const data = await service.getAnalyticsData(range, networks, inputs);
      if (!data) continue;
      for (const network of networks) {
        const name = service.getNetworkName(network);
        const stats = data.networkStats[name];
        if (!stats) continue; // Never substitute a global total or a fabricated zero.
        const marketData = data.marketData;
        rows.push({
          range, network, timestamp,
          totalVolume: String(stats.volume),
          totalLiquidity: String(stats.liquidity ?? 0),
          totalPools: stats.pools ?? 0,
          totalTransactions: stats.transactions ?? 0,
          marketCap: marketData?.total_market_cap?.usd?.toString() ?? null,
          activeCryptocurrencies: marketData?.active_cryptocurrencies ?? null,
          markets: marketData?.markets ?? null,
          snapshotData: JSON.stringify({
            networkStats: stats, marketData,
            topPairs: data.topPairs.filter(pair => pair.network === name)
          })
        });
      }
    }
    if (!rows.length) throw new Error('No network analytics available');
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
    await db.batch([
      ...rows.map(row => db.insert(analyticsSnapshots).values(row)),
      db.delete(analyticsSnapshots).where(lt(analyticsSnapshots.timestamp, cutoff))
    ]);
    console.log('Analytics snapshots stored', rows.length);
  }
};
