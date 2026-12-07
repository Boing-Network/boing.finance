import React, { useCallback, useEffect, useState } from 'react';
import { Helmet } from 'react-helmet-async';

/**
 * System Status — live feed from the Boing status monitor (boing.network repo,
 * workers/status-monitor). The monitor runs on Cloudflare every 2 minutes, independently of the
 * servers it watches, and serves JSON at /v1/status. Nothing on this page is hard-coded: if the
 * feed cannot be reached we say so instead of showing "operational".
 */
const STATUS_PAGE_URL = 'https://status.boing.network';
const FEED_URL =
  (process.env.REACT_APP_STATUS_FEED_URL || '').trim() || `${STATUS_PAGE_URL}/v1/status`;
const REFRESH_MS = 60_000;

const OVERALL_STYLE = {
  operational: { dot: 'bg-green-500', box: 'bg-green-900/20 border-green-500/30' },
  degraded: { dot: 'bg-amber-500', box: 'bg-amber-900/20 border-amber-500/30' },
  partial_outage: { dot: 'bg-red-500', box: 'bg-red-900/20 border-red-500/30' },
  major_outage: { dot: 'bg-red-500', box: 'bg-red-900/25 border-red-500/40' },
  unknown: { dot: 'bg-gray-500', box: 'bg-gray-800/40 border-gray-500/30' },
};

const PILL = {
  up: { label: 'Operational', cls: 'bg-green-900/40 text-green-300' },
  degraded: { label: 'Degraded', cls: 'bg-amber-900/40 text-amber-300' },
  down: { label: 'Down', cls: 'bg-red-900/40 text-red-300' },
  unknown: { label: 'No data', cls: 'bg-gray-700/40 text-gray-300' },
};

const BAR = { up: 'bg-green-500', degraded: 'bg-amber-500', down: 'bg-red-500' };
const MSG = { down: 'text-red-300', degraded: 'text-amber-300' };

const fmtTime = (ms) =>
  new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const pct = (u) => (u == null ? '–' : `${(u * 100).toFixed(2).replace(/\.00$/, '')}%`);
function dur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

function Card({ children, className = '' }) {
  return (
    <div
      className={`rounded-lg border mb-6 ${className}`}
      style={{ backgroundColor: 'var(--bg-card)', borderColor: 'var(--border-color)' }}
    >
      {children}
    </div>
  );
}

function CheckRow({ c }) {
  const pill = PILL[c.status] || PILL.unknown;
  const name = c.link ? (
    <a href={c.link} target="_blank" rel="noopener noreferrer" className="hover:underline" style={{ color: 'var(--text-primary)' }}>
      {c.name}
    </a>
  ) : (
    c.name
  );
  return (
    <li className="px-5 py-4 border-t first:border-t-0" style={{ borderColor: 'var(--border-color)' }}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>{name}</div>
          <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>{c.description}</div>
        </div>
        <span className={`shrink-0 text-xs font-semibold px-2.5 py-0.5 rounded-full ${pill.cls}`}>{pill.label}</span>
      </div>
      <div className={`text-sm mt-1 ${MSG[c.status] || ''}`} style={MSG[c.status] ? undefined : { color: 'var(--text-secondary)' }}>
        {c.message}
        {c.latency_ms != null ? ` · ${c.latency_ms} ms` : ''}
        {c.since && c.status !== 'up' ? ` · since ${fmtTime(c.since)}` : ''}
      </div>
      <div className="flex gap-[2px] h-6 mt-3" aria-label={`${c.name}: 90-day history`}>
        {c.history.map((d) => (
          <span
            key={d.day}
            className={`flex-1 rounded-sm ${BAR[d.worst] || 'bg-gray-600/60'}`}
            title={`${d.day}: ${d.uptime == null ? 'no data' : `${pct(d.uptime)} up`}${d.down_checks ? `, ${d.down_checks} failed checks` : ''}`}
          />
        ))}
      </div>
      <div className="flex justify-between text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
        <span>90 days ago</span>
        <span>{pct(c.uptime_90d)} uptime</span>
        <span>Today</span>
      </div>
    </li>
  );
}

const Status = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(FEED_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData(await res.json());
      setError(null);
    } catch (e) {
      setError(e?.message || String(e));
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const overall = data?.overall || 'unknown';
  const style = OVERALL_STYLE[overall] || OVERALL_STYLE.unknown;

  return (
    <>
      <Helmet>
        <title>System Status | boing.finance</title>
        <meta
          name="description"
          content="Live status of the Boing testnet RPC, bootnode, faucet, websites and boing.finance, checked every 2 minutes."
        />
        <meta property="og:title" content="System Status | boing.finance" />
        <meta property="og:description" content="Live status of Boing Network and boing.finance services." />
        <meta property="og:type" content="website" />
        <meta property="og:url" content="https://boing.finance/status" />
      </Helmet>

      <div className="relative w-full min-w-0" style={{ color: 'var(--text-primary)' }}>
        <div className="container mx-auto px-4 py-8">
          <div className="max-w-3xl mx-auto">
            <div className="text-center mb-8">
              <h1 className="text-4xl md:text-5xl font-bold mb-3" style={{ color: 'var(--text-primary)' }}>
                System Status
              </h1>
              <p className="text-base" style={{ color: 'var(--text-secondary)' }}>
                Checked every 2 minutes from outside the servers it watches.{' '}
                <a href={STATUS_PAGE_URL} target="_blank" rel="noopener noreferrer" className="underline">
                  status.boing.network
                </a>
              </p>
            </div>

            {error && (
              <div className="bg-red-900/20 border border-red-500/30 rounded-lg p-4 mb-6 text-sm text-red-200">
                <strong>Could not load the status feed</strong> ({error}).{' '}
                {data ? 'Showing the last data received. ' : ''}Retrying every minute. You can also open{' '}
                <a href={STATUS_PAGE_URL} target="_blank" rel="noopener noreferrer" className="underline">
                  status.boing.network
                </a>{' '}
                directly.
              </div>
            )}

            {!data && !error && (
              <Card className="p-6 text-center">
                <span style={{ color: 'var(--text-secondary)' }}>Loading status…</span>
              </Card>
            )}

            {data && (
              <>
                <div className={`rounded-lg border p-5 mb-2 flex items-center gap-3 ${style.box}`}>
                  <span className={`w-3.5 h-3.5 rounded-full shrink-0 ${style.dot}`} />
                  <h2 className="text-xl font-bold">{data.overall_text}</h2>
                </div>
                <p className="text-xs mb-6 ml-1" style={{ color: 'var(--text-secondary)' }}>
                  {data.last_run_at ? `Last checked ${ago(data.last_run_at)}` : 'No checks have run yet'}
                  {data.chain ? ` · Testnet height ${data.chain.head_height.toLocaleString()}` : ''}
                </p>

                {data.groups.map((g) => (
                  <Card key={g.name}>
                    <h3
                      className="px-5 py-3 text-xs font-semibold uppercase tracking-wider border-b"
                      style={{ color: 'var(--text-secondary)', borderColor: 'var(--border-color)' }}
                    >
                      {g.name}
                    </h3>
                    <ul>
                      {g.checks.map((c) => (
                        <CheckRow key={c.id} c={c} />
                      ))}
                    </ul>
                  </Card>
                ))}

                <Card className="px-5 py-2">
                  <h3 className="py-3 text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                    Recent incidents
                  </h3>
                  {data.incidents.length === 0 && (
                    <p className="pb-4 text-sm" style={{ color: 'var(--text-secondary)' }}>No incidents recorded.</p>
                  )}
                  <ul>
                    {data.incidents.slice(0, 10).map((i) => {
                      const open = i.ended_at == null;
                      const pill = open ? PILL[i.status] || PILL.down : PILL.up;
                      return (
                        <li key={`${i.check_id}-${i.started_at}`} className="py-3 border-t text-sm" style={{ borderColor: 'var(--border-color)' }}>
                          <div className="flex justify-between gap-3">
                            <strong>
                              {i.check_name}: {i.status === 'down' ? 'outage' : 'degraded'}
                            </strong>
                            <span className={`text-xs font-semibold px-2.5 py-0.5 rounded-full ${pill.cls}`}>
                              {open ? 'Ongoing' : 'Resolved'}
                            </span>
                          </div>
                          <div style={{ color: 'var(--text-secondary)' }}>{i.message}</div>
                          <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                            {fmtTime(i.started_at)} ·{' '}
                            {open ? `ongoing for ${dur(Date.now() - i.started_at)}` : `lasted ${dur(i.ended_at - i.started_at)}`}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </Card>
              </>
            )}

            <Card className="p-6 text-center">
              <h2 className="text-xl font-bold mb-4" style={{ color: 'var(--text-primary)' }}>
                Report an issue
              </h2>
              <div className="flex flex-col sm:flex-row gap-4 justify-center">
                <a
                  href="mailto:support@boing.finance"
                  className="hover:bg-gray-600 px-6 py-3 rounded-lg transition-colors border"
                  style={{
                    backgroundColor: 'var(--bg-secondary)',
                    borderColor: 'var(--border-color)',
                    color: 'var(--text-primary)',
                  }}
                >
                  Email Support
                </a>
                <a
                  href="/contact-us"
                  className="bg-blue-600 hover:bg-blue-700 px-6 py-3 rounded-lg transition-colors"
                  style={{ color: 'var(--text-primary)' }}
                >
                  Contact Form
                </a>
                <a
                  href="/bug-report"
                  className="bg-red-600 hover:bg-red-700 text-white px-6 py-3 rounded-lg transition-colors"
                >
                  Report Issues
                </a>
              </div>
            </Card>
          </div>
        </div>
      </div>
    </>
  );
};

export default Status;
