/**
 * Vesting (Boing L1 native vesting, payloads 44 / 45). Shows the connected wallet's schedules (what has
 * unlocked, what is claimable, the full step timeline), claims through Boing Express, looks up any
 * schedule by number (?id=), and lets a wallet lock BOING for someone on a schedule.
 * Rules: boing.network docs/BOING-NATIVE-VESTING.md.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import toast from 'react-hot-toast';
import { useWallet } from '../contexts/WalletContext';
import { BOING_NATIVE_L1_CHAIN_ID, getNetworkByChainId } from '../config/networks';
import { getBoingObserverAccountUrl } from '../config/boingExplorerUrls';
import { BOING_EXPRESS_ORIGIN } from '../config/networkExternalLinks';
import { isBoingNativeAccountIdHex } from '../utils/boingWalletDiscovery';
import { formatNativeLedger, parseBoingToLedger } from '../utils/boingNativeAmount';
import { formatBoingExpressRpcError } from '../utils/boingExpressRpcError';
import { fetchNextBlockNativeDecimals } from '../services/boingNativeVm';
import { normalizeBoingFaucetAccountHex } from '../services/boingTestnetRpc';
import { pickExpressProviderForDeploy } from '../services/boingNativeLaunchWizardDeploy';
import {
  fetchQuestRewardDistributors,
  fetchVestingSchedule,
  fetchVestingSchedulesForAccount,
  fetchVestingStatus,
  sendVestingClaim,
  sendVestingCreate,
  walletNativeVestingSupport,
} from '../services/boingVesting';
import {
  describeDuration,
  describeVestingCadence,
  validateVestingTerms,
  vestingSteps,
  VESTING_DAY_SECS,
  VESTING_MONTH_SECS,
  VESTING_WEEK_SECS,
} from '../utils/boingVestingMath';
import { useConnectBoingExpress } from './BoingOnlyGate';

const DECIMALS = 18;

const card = { backgroundColor: 'var(--bg-card)', borderColor: 'var(--border-color)' };
const muted = { color: 'var(--text-secondary)' };
const faint = { color: 'var(--text-tertiary)' };
const strong = { color: 'var(--text-primary)' };
const secondaryBtn = {
  borderColor: 'rgba(59,130,246,0.45)',
  color: 'var(--text-primary)',
  backgroundColor: 'var(--bg-secondary)',
};

function shortHex(hex) {
  if (!hex || typeof hex !== 'string') return '—';
  const h = hex.replace(/^0x/i, '');
  if (h.length <= 16) return `0x${h}`;
  return `0x${h.slice(0, 6)}…${h.slice(-4)}`;
}

function fmt(raw) {
  return formatNativeLedger(raw, DECIMALS, 4);
}

function formatDate(secs) {
  if (secs == null) return '—';
  return new Date(secs * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatDateTime(secs) {
  if (secs == null) return '—';
  return new Date(secs * 1000).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function relative(secs, nowSecs) {
  if (secs == null) return '';
  const d = secs - nowSecs;
  if (Math.abs(d) < 60) return 'now';
  return d > 0 ? `in ${describeDuration(d)}` : `${describeDuration(-d)} ago`;
}

function pct(part, total) {
  const t = BigInt(total || '0');
  if (t === 0n) return 0;
  return Number((BigInt(part || '0') * 10000n) / t) / 100;
}

function sumField(list, field) {
  return list.reduce((acc, s) => acc + BigInt(s[field] || '0'), 0n).toString();
}

function ProgressBar({ schedule }) {
  const claimed = pct(schedule.claimed, schedule.amount);
  const claimable = pct(schedule.claimable, schedule.amount);
  return (
    <div>
      <div
        className="h-3 w-full rounded-full overflow-hidden flex"
        style={{ backgroundColor: 'var(--bg-secondary)' }}
        role="img"
        aria-label={`${claimed}% claimed, ${claimable}% ready to claim`}
      >
        <div style={{ width: `${claimed}%`, backgroundColor: 'rgb(45, 212, 191)' }} />
        <div style={{ width: `${claimable}%`, backgroundColor: 'rgb(250, 204, 21)' }} />
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs" style={faint}>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: 'rgb(45, 212, 191)' }} />
          Claimed
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: 'rgb(250, 204, 21)' }} />
          Ready to claim
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }} />
          Locked
        </span>
      </div>
    </div>
  );
}

function StepsTable({ schedule, nowSecs }) {
  const steps = useMemo(() => vestingSteps(schedule), [schedule]);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" data-testid="vesting-steps">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wide" style={faint}>
            <th className="py-1 pr-3 font-medium">Step</th>
            <th className="py-1 pr-3 font-medium">Unlocks</th>
            <th className="py-1 pr-3 font-medium text-right">Amount</th>
            <th className="py-1 font-medium text-right">Status</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((st) => {
            const done = st.step <= schedule.stepsUnlocked;
            const claimedThrough = BigInt(schedule.claimed) >= st.cumulative;
            const status = claimedThrough ? 'Claimed' : done ? 'Ready' : st.time <= nowSecs ? 'Next block' : 'Locked';
            const color = claimedThrough ? 'rgb(45, 212, 191)' : done ? 'rgb(250, 204, 21)' : 'var(--text-tertiary)';
            return (
              <tr key={st.step} className="border-t" style={{ borderColor: 'var(--border-color)' }}>
                <td className="py-1.5 pr-3 tabular-nums" style={muted}>
                  {st.step}
                </td>
                <td className="py-1.5 pr-3" style={strong}>
                  {formatDate(st.time)}
                </td>
                <td className="py-1.5 pr-3 text-right tabular-nums" style={strong}>
                  {fmt(st.amount.toString())}
                </td>
                <td className="py-1.5 text-right text-xs font-medium" style={{ color }}>
                  {status}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ScheduleCard({ schedule, nowSecs, account, distributors, onClaim, claiming, role }) {
  const [showSteps, setShowSteps] = useState(false);
  const isQuest = distributors.includes(schedule.creator);
  const isMine = account && schedule.beneficiary === account;
  const claimable = BigInt(schedule.claimable || '0');
  const done = BigInt(schedule.locked || '0') === 0n && claimable === 0n;
  const nextDue = schedule.nextUnlockTime != null && schedule.nextUnlockTime <= nowSecs;
  return (
    <div className="rounded-xl border p-5 space-y-4" style={card} data-testid="vesting-schedule-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-semibold" style={strong}>
              {isQuest ? 'Quest rewards' : `Vesting #${schedule.id}`}
            </h3>
            {isQuest && (
              <span className="text-xs px-2 py-0.5 rounded-full" style={{ backgroundColor: 'rgba(45,212,191,0.15)', color: 'rgb(45, 212, 191)' }}>
                #{schedule.id}
              </span>
            )}
            {done && (
              <span className="text-xs px-2 py-0.5 rounded-full" style={{ backgroundColor: 'var(--bg-secondary)', ...muted }}>
                Fully claimed
              </span>
            )}
          </div>
          <p className="text-xs mt-1" style={faint}>
            {role === 'created' ? (
              <>For {shortHex(schedule.beneficiary)}</>
            ) : (
              <>From {isQuest ? 'the Boing quest rewards distributor' : shortHex(schedule.creator)}</>
            )}{' '}
            · {describeVestingCadence(schedule.periodCount, schedule.periodSecs)}
          </p>
        </div>
        <div className="text-right">
          <p className="text-xs uppercase tracking-wide" style={faint}>
            Ready to claim
          </p>
          <p className="text-2xl font-bold tabular-nums" style={strong}>
            {fmt(schedule.claimable)} <span className="text-sm font-medium">BOING</span>
          </p>
        </div>
      </div>

      <ProgressBar schedule={schedule} />

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
        {[
          ['Total', schedule.amount],
          ['Unlocked', schedule.unlocked],
          ['Claimed', schedule.claimed],
          ['Still locked', schedule.locked],
        ].map(([label, v]) => (
          <div key={label}>
            <p className="text-xs" style={faint}>
              {label}
            </p>
            <p className="font-semibold tabular-nums" style={strong}>
              {fmt(v)}
            </p>
          </div>
        ))}
      </div>

      <div className="text-sm space-y-1" style={muted}>
        {schedule.nextUnlockTime != null ? (
          <p>
            <span style={strong}>Next unlock:</span> {formatDateTime(schedule.nextUnlockTime)} ({relative(schedule.nextUnlockTime, nowSecs)})
            {nextDue ? '. It is counted once the next block is produced.' : ''}
          </p>
        ) : (
          <p>
            <span style={strong}>Every step has unlocked.</span>
          </p>
        )}
        <p>
          <span style={strong}>Fully unlocked:</span> {formatDate(schedule.endTime)}
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {isMine && role !== 'created' && (
          <button
            type="button"
            onClick={() => onClaim(schedule)}
            disabled={claimable === 0n || claiming}
            className="px-5 py-2.5 min-h-[44px] rounded-xl text-sm font-medium inline-flex items-center bg-cyan-600 text-white hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed"
            data-testid="vesting-claim"
          >
            {claiming ? 'Claiming…' : claimable === 0n ? 'Nothing to claim yet' : `Claim ${fmt(schedule.claimable)} BOING`}
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowSteps((v) => !v)}
          className="px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-medium border inline-flex items-center"
          style={secondaryBtn}
        >
          {showSteps ? 'Hide steps' : `Show all ${schedule.periodCount} steps`}
        </button>
        <Link
          to={`/vesting?id=${schedule.id}`}
          className="px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-medium inline-flex items-center"
          style={muted}
        >
          Link to this schedule
        </Link>
      </div>

      {showSteps && <StepsTable schedule={schedule} nowSecs={nowSecs} />}
    </div>
  );
}

const CADENCES = [
  { key: 'monthly', label: 'Monthly', secs: VESTING_MONTH_SECS },
  { key: 'weekly', label: 'Weekly', secs: VESTING_WEEK_SECS },
  { key: 'daily', label: 'Daily', secs: VESTING_DAY_SECS },
  { key: 'once', label: 'All at once', secs: 0 },
];

function CreateScheduleForm({ account, provider, onCreated, disabledReason }) {
  const [beneficiary, setBeneficiary] = useState('');
  const [amount, setAmount] = useState('');
  const [firstDate, setFirstDate] = useState(() => {
    const d = new Date(Date.now() + 30 * 86_400_000);
    return d.toISOString().slice(0, 10);
  });
  const [cadence, setCadence] = useState('monthly');
  const [steps, setSteps] = useState('6');
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);

  const cad = CADENCES.find((c) => c.key === cadence) || CADENCES[0];
  const periodCount = cad.key === 'once' ? 1 : Number(steps);
  const firstUnlockTime = Math.floor(new Date(`${firstDate}T00:00:00`).getTime() / 1000);
  const beneficiaryHex = normalizeBoingFaucetAccountHex(beneficiary.trim());
  const amountLedger = parseBoingToLedger(amount, DECIMALS);
  const nowSecs = Math.floor(Date.now() / 1000);
  const error = validateVestingTerms({
    amountLedger,
    periodCount,
    periodSecs: cad.secs,
    firstUnlockTime,
    nowSecs,
    beneficiaryHex,
  });
  const preview = !error
    ? vestingSteps({ amount: amountLedger, firstUnlockTime, periodSecs: cad.secs, periodCount })
    : [];
  const self = beneficiaryHex && beneficiaryHex === account;

  const submit = async (e) => {
    e.preventDefault();
    if (error || !ack || !provider) return;
    setBusy(true);
    try {
      const decimals = await fetchNextBlockNativeDecimals();
      if (decimals !== DECIMALS) throw new Error('This network still counts BOING in whole units. Vesting needs base units.');
      await sendVestingCreate(provider, {
        beneficiary: beneficiaryHex,
        amount: amountLedger,
        firstUnlockTime,
        periodSecs: cad.secs,
        periodCount,
      });
      toast.success('Schedule submitted. It shows up here once the block is in.');
      setAck(false);
      onCreated?.();
    } catch (err) {
      toast.error(formatBoingExpressRpcError(err));
    } finally {
      setBusy(false);
    }
  };

  const inputStyle = {
    backgroundColor: 'var(--bg-secondary)',
    borderColor: 'var(--border-color)',
    color: 'var(--text-primary)',
  };

  return (
    <form onSubmit={submit} className="space-y-4" data-testid="vesting-create-form">
      <label className="block text-sm">
        <span style={muted}>Beneficiary account</span>
        <input
          value={beneficiary}
          onChange={(e) => setBeneficiary(e.target.value)}
          placeholder="0x… (64 hex characters)"
          className="mt-1 w-full rounded-lg border px-3 py-2 font-mono text-sm"
          style={inputStyle}
          spellCheck={false}
        />
      </label>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="block text-sm">
          <span style={muted}>Amount (BOING)</span>
          <input
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            inputMode="decimal"
            placeholder="1000"
            className="mt-1 w-full rounded-lg border px-3 py-2 text-sm tabular-nums"
            style={inputStyle}
          />
        </label>
        <label className="block text-sm">
          <span style={muted}>First unlock</span>
          <input
            type="date"
            value={firstDate}
            onChange={(e) => setFirstDate(e.target.value)}
            className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            style={inputStyle}
          />
        </label>
        <label className="block text-sm">
          <span style={muted}>Release</span>
          <select
            value={cadence}
            onChange={(e) => setCadence(e.target.value)}
            className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            style={inputStyle}
          >
            {CADENCES.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        {cad.key !== 'once' && (
          <label className="block text-sm">
            <span style={muted}>Number of steps</span>
            <input
              value={steps}
              onChange={(e) => setSteps(e.target.value.replace(/[^\d]/g, ''))}
              inputMode="numeric"
              className="mt-1 w-full rounded-lg border px-3 py-2 text-sm tabular-nums"
              style={inputStyle}
            />
          </label>
        )}
      </div>

      {error && (amount || beneficiary) ? (
        <p className="text-sm text-amber-300">{error}</p>
      ) : null}

      {preview.length > 0 && (
        <div className="rounded-lg border px-3 py-2 text-sm" style={{ borderColor: 'var(--border-color)' }}>
          <p style={strong}>
            {fmt(amountLedger)} BOING, {describeVestingCadence(periodCount, cad.secs)}: {fmt(preview[0].amount.toString())} BOING on{' '}
            {formatDate(preview[0].time)}
            {preview.length > 1 ? `, fully unlocked on ${formatDate(preview[preview.length - 1].time)}` : ''}.
          </p>
          {self && (
            <p className="text-xs mt-1" style={faint}>
              You are the beneficiary: this locks your own BOING until those dates.
            </p>
          )}
        </div>
      )}

      <label className="flex items-start gap-2 text-sm" style={muted}>
        <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-1" />
        <span>
          I understand nobody can cancel or change this schedule, including me, and only the beneficiary can claim it.
        </span>
      </label>

      <button
        type="submit"
        disabled={Boolean(error) || !ack || busy || Boolean(disabledReason)}
        className="px-5 py-2.5 min-h-[44px] rounded-xl text-sm font-medium inline-flex items-center bg-cyan-600 text-white hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {busy ? 'Waiting for wallet…' : 'Lock BOING on this schedule'}
      </button>
      {disabledReason && (
        <p className="text-xs" style={faint}>
          {disabledReason}
        </p>
      )}
    </form>
  );
}

export default function VestingBoingContent() {
  const { account, isConnected, chainId, getWalletProvider } = useWallet();
  const { connect: connectWallet, busy: connecting } = useConnectBoingExpress();
  const [searchParams, setSearchParams] = useSearchParams();
  const net = getNetworkByChainId(BOING_NATIVE_L1_CHAIN_ID);
  const onBoing = Number(chainId) === BOING_NATIVE_L1_CHAIN_ID;
  const accountHex = account && isBoingNativeAccountIdHex(account) ? normalizeBoingFaucetAccountHex(account) : null;
  const showWallet = isConnected && Boolean(accountHex) && onBoing;

  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [mine, setMine] = useState(null);
  const [mineLoading, setMineLoading] = useState(false);
  const [mineError, setMineError] = useState(null);
  const [distributors, setDistributors] = useState([]);
  const [walletSupport, setWalletSupport] = useState(null);
  const [claimingId, setClaimingId] = useState(null);
  const [lookupInput, setLookupInput] = useState(searchParams.get('id') || '');
  const [lookup, setLookup] = useState(null);
  const [lookupError, setLookupError] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const t = setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(t);
  }, []);

  const provider = useMemo(
    () => (showWallet ? pickExpressProviderForDeploy(getWalletProvider) : null),
    [showWallet, getWalletProvider],
  );

  const loadStatus = useCallback(async () => {
    setStatusError(null);
    try {
      setStatus(await fetchVestingStatus());
    } catch (e) {
      setStatusError(e?.message || String(e));
    }
  }, []);

  const loadMine = useCallback(async () => {
    if (!showWallet) {
      setMine(null);
      return;
    }
    setMineLoading(true);
    setMineError(null);
    try {
      setMine(await fetchVestingSchedulesForAccount(accountHex));
    } catch (e) {
      setMineError(e?.message || String(e));
    } finally {
      setMineLoading(false);
    }
  }, [showWallet, accountHex]);

  const loadLookup = useCallback(async (idRaw) => {
    const id = Number(String(idRaw || '').replace(/^#/, '').trim());
    if (!Number.isInteger(id) || id < 1) {
      setLookup(null);
      setLookupError(idRaw ? 'Enter a schedule number (1 or more).' : null);
      return;
    }
    setLookupError(null);
    try {
      const r = await fetchVestingSchedule(id);
      if (!r.schedule) {
        setLookup(null);
        setLookupError(`Schedule #${id} does not exist yet (${r.scheduleCount.toLocaleString('en-US')} created so far).`);
      } else {
        setLookup(r.schedule);
      }
    } catch (e) {
      setLookup(null);
      setLookupError(e?.message || String(e));
    }
  }, []);

  useEffect(() => {
    loadStatus();
    fetchQuestRewardDistributors().then(setDistributors);
  }, [loadStatus]);

  useEffect(() => {
    loadMine();
  }, [loadMine]);

  useEffect(() => {
    const id = searchParams.get('id');
    if (id) loadLookup(id);
  }, [searchParams, loadLookup]);

  useEffect(() => {
    let live = true;
    if (!provider) {
      setWalletSupport(null);
      return undefined;
    }
    if (provider.isBoingWeb === true) {
      setWalletSupport({ supported: true, version: null });
      return undefined;
    }
    walletNativeVestingSupport(provider).then((r) => live && setWalletSupport(r));
    return () => {
      live = false;
    };
  }, [provider]);

  const refreshAll = () => {
    loadStatus();
    loadMine();
    if (searchParams.get('id')) loadLookup(searchParams.get('id'));
  };

  const onClaim = async (schedule) => {
    if (!provider) return;
    if (walletSupport && !walletSupport.supported) {
      toast.error('Update Boing Express to claim vesting from boing.finance.');
      return;
    }
    setClaimingId(schedule.id);
    try {
      await sendVestingClaim(provider, schedule.id);
      toast.success(`Claimed ${fmt(schedule.claimable)} BOING. Your balance updates once the block is in.`);
      setTimeout(refreshAll, 4000);
    } catch (e) {
      toast.error(formatBoingExpressRpcError(e));
    } finally {
      setClaimingId(null);
    }
  };

  const receiving = mine?.receiving || [];
  const created = mine?.created || [];
  const chainNow = Math.max(nowSecs, mine?.asOfTimestamp || 0);
  const vestingOff = status && status.supported && !status.active;
  const unsupported = status && !status.supported;
  const walletOutdated = walletSupport && !walletSupport.supported;

  const submitLookup = (e) => {
    e.preventDefault();
    const v = lookupInput.replace(/^#/, '').trim();
    if (v) setSearchParams({ id: v });
    else {
      setSearchParams({});
      setLookup(null);
      setLookupError(null);
    }
  };

  return (
    <>
      <Helmet>
        <title>Vesting | Boing Finance</title>
        <meta
          name="description"
          content="See your vested BOING on Boing Network: what has unlocked, what is ready to claim, and when the rest unlocks. Claim with Boing Express."
        />
      </Helmet>
      <div className="relative z-10 container mx-auto px-4 py-8" data-testid="vesting-page">
        <div className="max-w-3xl mx-auto space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="text-3xl font-bold mb-1" style={strong}>
                Vesting
              </h1>
              <p className="text-sm" style={muted}>
                {net?.name || 'Boing Testnet'} · chain {BOING_NATIVE_L1_CHAIN_ID}
                {status?.active ? ` · ${status.scheduleCount.toLocaleString('en-US')} schedules on chain` : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={refreshAll}
              disabled={mineLoading}
              className="px-4 py-2 rounded-lg text-sm font-medium border"
              style={{ borderColor: 'var(--border-color)', color: 'var(--text-primary)', backgroundColor: 'var(--bg-secondary)' }}
            >
              {mineLoading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          <div
            className="rounded-xl border px-4 py-3 text-sm"
            style={{ borderColor: 'rgba(45, 212, 191, 0.4)', backgroundColor: 'var(--bg-card)', ...muted }}
          >
            Vested BOING is locked on chain and unlocks in steps on fixed dates. Nobody can cancel or redirect it. When a
            step unlocks, claim it here to move it to your balance.
          </div>

          {(vestingOff || unsupported) && (
            <div
              className="rounded-xl border px-4 py-3 text-sm"
              role="status"
              style={{ borderColor: 'rgba(250, 204, 21, 0.45)', backgroundColor: 'var(--bg-card)', ...muted }}
              data-testid="vesting-off-notice"
            >
              {status?.scheduled ? (
                <>
                  <strong style={strong}>
                    Vesting turns on for {net?.name || 'this network'} at block {status.activeFromHeight.toLocaleString('en-US')}.
                  </strong>{' '}
                  The chain is at block {status.headHeight != null ? status.headHeight.toLocaleString('en-US') : '—'}. Until then the
                  network refuses new schedules and claims. It is on from the first block on mainnet.
                </>
              ) : (
                <>
                  <strong style={strong}>Vesting is not switched on for {net?.name || 'this network'} yet.</strong> It is on from
                  the first block on mainnet. Schedules will show here as soon as the network turns it on.
                </>
              )}
            </div>
          )}
          {statusError && (
            <div className="rounded-xl border px-4 py-3 text-sm text-red-300" style={{ borderColor: 'rgba(248,113,113,0.4)' }} role="alert">
              Could not reach the network: {statusError}
            </div>
          )}

          {/* Look up by number */}
          <form onSubmit={submitLookup} className="rounded-xl border p-4 flex flex-wrap items-end gap-3" style={card}>
            <label className="text-sm flex-1 min-w-[12rem]">
              <span style={muted}>Look up a schedule by number</span>
              <input
                value={lookupInput}
                onChange={(e) => setLookupInput(e.target.value)}
                placeholder="e.g. 42"
                inputMode="numeric"
                className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
              />
            </label>
            <button type="submit" className="px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-medium border" style={secondaryBtn}>
              Look up
            </button>
          </form>
          {lookupError && (
            <p className="text-sm text-amber-300" role="alert">
              {lookupError}
            </p>
          )}
          {lookup && (
            <ScheduleCard
              schedule={lookup}
              nowSecs={chainNow}
              account={showWallet ? accountHex : null}
              distributors={distributors}
              onClaim={onClaim}
              claiming={claimingId === lookup.id}
              role={showWallet && lookup.creator === accountHex && lookup.beneficiary !== accountHex ? 'created' : 'receiving'}
            />
          )}

          {!showWallet && (
            <div className="rounded-xl border p-6 text-center space-y-3" style={card}>
              <h2 className="text-xl font-semibold" style={strong}>
                Connect to see your vesting
              </h2>
              <p className="text-sm" style={muted}>
                Quest rewards and other vested BOING sent to your account show up here with their unlock dates.
              </p>
              <button
                type="button"
                onClick={connectWallet}
                disabled={connecting}
                className="px-5 py-2.5 min-h-[44px] rounded-xl text-sm font-medium bg-cyan-600 text-white hover:bg-cyan-500"
              >
                {connecting ? 'Connecting…' : 'Connect Boing Express'}
              </button>
            </div>
          )}

          {showWallet && walletOutdated && (
            <div
              className="rounded-xl border px-4 py-3 text-sm"
              role="status"
              style={{ borderColor: 'rgba(250, 204, 21, 0.45)', backgroundColor: 'var(--bg-card)', ...muted }}
              data-testid="vesting-wallet-outdated"
            >
              <strong style={strong}>Update Boing Express to claim here.</strong> Your version
              {walletSupport?.version ? ` (${walletSupport.version})` : ''} can't sign vesting claims yet. Until it updates,
              you can claim with the CLI: <code className="text-xs">boing vesting claim &lt;number&gt;</code>.{' '}
              <a href={BOING_EXPRESS_ORIGIN} target="_blank" rel="noopener noreferrer" className="text-cyan-400 underline">
                Get the latest Boing Express
              </a>
            </div>
          )}

          {showWallet && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4" data-testid="vesting-summary">
                {[
                  ['Ready to claim', sumField(receiving, 'claimable')],
                  ['Still locked', sumField(receiving, 'locked')],
                  ['Claimed so far', sumField(receiving, 'claimed')],
                ].map(([label, v]) => (
                  <div key={label} className="rounded-xl border p-5" style={card}>
                    <p className="text-xs uppercase tracking-wide mb-1" style={faint}>
                      {label}
                    </p>
                    <p className="text-2xl font-bold tabular-nums" style={strong}>
                      {fmt(v)} <span className="text-sm font-medium">BOING</span>
                    </p>
                  </div>
                ))}
              </div>

              {mineError && (
                <div className="rounded-xl border px-4 py-3 text-sm text-red-300" style={{ borderColor: 'rgba(248,113,113,0.4)' }} role="alert">
                  Could not load your schedules: {mineError}
                </div>
              )}

              <h2 className="text-xl font-semibold pt-2" style={strong}>
                Your vesting
              </h2>
              {mineLoading && !mine ? (
                <div className="rounded-xl border p-6 text-center" style={card}>
                  <p style={muted}>Looking for schedules sent to your account…</p>
                </div>
              ) : receiving.length === 0 ? (
                <div className="rounded-xl border p-6 text-center" style={card} data-testid="vesting-empty">
                  <p style={strong}>No vested BOING for this account yet.</p>
                  <p className="text-sm mt-1" style={muted}>
                    Quest rewards are paid after mainnet launch, partly vested. They will show up here.
                  </p>
                </div>
              ) : (
                receiving.map((s) => (
                  <ScheduleCard
                    key={s.id}
                    schedule={s}
                    nowSecs={chainNow}
                    account={accountHex}
                    distributors={distributors}
                    onClaim={onClaim}
                    claiming={claimingId === s.id}
                    role="receiving"
                  />
                ))
              )}
              {mine?.truncated && (
                <p className="text-xs" style={faint}>
                  This account has a long history, so only recent transactions were searched. Look up older schedules by number.
                </p>
              )}

              {created.length > 0 && (
                <>
                  <h2 className="text-xl font-semibold pt-2" style={strong}>
                    Schedules you created
                  </h2>
                  {created.map((s) => (
                    <ScheduleCard
                      key={s.id}
                      schedule={s}
                      nowSecs={chainNow}
                      account={accountHex}
                      distributors={distributors}
                      onClaim={onClaim}
                      claiming={false}
                      role="created"
                    />
                  ))}
                </>
              )}

              <div className="rounded-xl border p-5 space-y-3" style={card}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-semibold" style={strong}>
                      Lock BOING on a schedule
                    </h2>
                    <p className="text-sm" style={muted}>
                      Send BOING to someone (a teammate, a contributor, yourself) that unlocks in steps.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowCreate((v) => !v)}
                    className="px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-medium border"
                    style={secondaryBtn}
                    data-testid="vesting-create-toggle"
                  >
                    {showCreate ? 'Close' : 'Create a schedule'}
                  </button>
                </div>
                {showCreate && (
                  <CreateScheduleForm
                    account={accountHex}
                    provider={provider}
                    onCreated={() => setTimeout(loadMine, 4000)}
                    disabledReason={
                      vestingOff || unsupported
                        ? status?.scheduled
                          ? `Vesting turns on at block ${status.activeFromHeight.toLocaleString('en-US')}.`
                          : 'Vesting is not switched on for this network yet.'
                        : walletOutdated
                          ? 'Update Boing Express to create schedules here.'
                          : null
                    }
                  />
                )}
              </div>

              <p className="text-xs" style={faint}>
                Your account:{' '}
                <a href={getBoingObserverAccountUrl(accountHex)} target="_blank" rel="noopener noreferrer" className="text-cyan-400 underline">
                  {shortHex(accountHex)} on boing.observer
                </a>
              </p>
            </>
          )}

          {isConnected && accountHex && !onBoing && (
            <div className="rounded-xl border p-6 text-center" style={card}>
              <h2 className="text-xl font-bold mb-2" style={strong}>
                Switch to Boing L1
              </h2>
              <p className="text-sm" style={muted}>
                Switch network in Boing Express to chain {BOING_NATIVE_L1_CHAIN_ID}, then refresh.
              </p>
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-2">
            <Link to="/portfolio" className="px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-medium border inline-flex items-center" style={secondaryBtn}>
              Portfolio
            </Link>
            <Link to="/staking" className="px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-medium border inline-flex items-center" style={secondaryBtn}>
              Staking
            </Link>
          </div>
        </div>
      </div>
    </>
  );
}
