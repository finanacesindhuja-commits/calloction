import { useState, useEffect, useCallback } from 'react';
import { FaHistory, FaSyncAlt, FaWhatsapp, FaCheckCircle, FaTimesCircle } from 'react-icons/fa';
import API_URL from '../apiConfig';
import { useWhatsApp } from '../context/WhatsAppContext';

export default function Logs() {
  const { activity, fetchActivity } = useWhatsApp();
  const [activeTab, setActiveTab] = useState('reminders'); // 'reminders' | 'activity'
  const [days, setDays] = useState(7);
  const [history, setHistory] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  const loadHistory = useCallback(async (targetDays = days) => {
    setLoadingHistory(true);
    try {
      const res = await fetch(`${API_URL}/api/reminders/history?days=${targetDays}`);
      const data = await res.json();
      if (res.ok) {
        setHistory(Array.isArray(data.history) ? data.history : []);
      }
    } catch (err) {
      console.error('Failed to load reminder history:', err);
    } finally {
      setLoadingHistory(false);
    }
  }, [days]);

  useEffect(() => {
    loadHistory(days);
    fetchActivity();
  }, [days, loadHistory, fetchActivity]);

  const handleRefresh = () => {
    loadHistory(days);
    fetchActivity();
  };

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto pb-24 space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-xl bg-indigo-500/10 text-indigo-400 border border-indigo-500/20 text-xs font-bold uppercase tracking-wider mb-2">
            <FaHistory /> Delivery Logs &amp; Feed
          </div>
          <h2 className="text-3xl md:text-4xl font-black text-white tracking-tight">
            WhatsApp Delivery Logs
          </h2>
          <p className="text-slate-400 text-xs mt-1">
            Inspect scheduled payment reminder runs and live receipt/notification dispatches
          </p>
        </div>

        <button
          onClick={handleRefresh}
          className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-slate-200 flex items-center gap-2 self-start md:self-auto"
        >
          <FaSyncAlt className="text-emerald-400" />
          Refresh Logs
        </button>
      </div>

      {/* Tabs + Days Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
        <div className="flex gap-2">
          <button
            onClick={() => setActiveTab('reminders')}
            className={`px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider transition-all ${
              activeTab === 'reminders'
                ? 'bg-emerald-600 text-white'
                : 'bg-white/5 text-slate-400 hover:text-white'
            }`}
          >
            Reminder Runs ({history.length} Days)
          </button>
          <button
            onClick={() => { setActiveTab('activity'); fetchActivity(); }}
            className={`px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 transition-all ${
              activeTab === 'activity'
                ? 'bg-emerald-600 text-white'
                : 'bg-white/5 text-slate-400 hover:text-white'
            }`}
          >
            <FaWhatsapp /> Live Message Feed ({activity.recentActivity?.length || 0})
          </button>
        </div>

        {activeTab === 'reminders' && (
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            className="bg-slate-900 border border-white/10 rounded-xl px-3 py-2 text-xs font-bold text-slate-200 outline-none focus:border-emerald-500"
          >
            <option value={7}>Last 7 Days</option>
            <option value={14}>Last 14 Days</option>
            <option value={30}>Last 30 Days</option>
          </select>
        )}
      </div>

      {activeTab === 'reminders' ? (
        loadingHistory ? (
          <div className="flex justify-center py-20">
            <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-emerald-500" />
          </div>
        ) : history.length === 0 ? (
          <div className="bg-white/[0.02] border border-dashed border-white/10 rounded-3xl p-14 text-center text-xs text-slate-400">
            No reminders sent in the last {days} days yet.
          </div>
        ) : (
          <div className="space-y-4">
            {history.map((day) => {
              const allRuns = [
                day.slots?.morning ? { ...day.slots.morning, label: 'Slot 1 (Morning)' } : null,
                day.slots?.evening ? { ...day.slots.evening, label: 'Slot 2 (Evening)' } : null,
                ...(day.manualRuns || []).map((r, i) => ({ ...r, label: `Manual #${i + 1} (${r.slot})` }))
              ].filter(Boolean);

              return (
                <div key={day.date} className="bg-white/[0.03] border border-white/10 rounded-3xl p-5 space-y-3">
                  <h3 className="text-sm font-black text-white font-mono">{day.date}</h3>
                  <div className="space-y-2.5">
                    {allRuns.map((run, idx) => (
                      <details key={idx} className="bg-slate-900/70 border border-white/5 rounded-2xl p-3.5">
                        <summary className="cursor-pointer flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-white">
                          <span>
                            {run.label} • <span className="text-slate-400 font-normal">{run.source}</span>
                          </span>
                          <span className="font-mono">
                            <span className="text-emerald-400">✓ {run.sentCount || 0}</span>
                            {' / '}
                            <span className="text-rose-400">✕ {run.failedCount || 0}</span>
                            {' • '}
                            <span className="text-slate-400">{run.status || 'DONE'}</span>
                          </span>
                        </summary>
                        {Array.isArray(run.results) && run.results.length > 0 && (
                          <div className="mt-3 pt-3 border-t border-white/5 space-y-1.5 max-h-72 overflow-y-auto">
                            {run.results.map((r, rIdx) => (
                              <div key={rIdx} className="flex flex-wrap items-center justify-between gap-2 text-[11px] py-1.5 border-b border-white/[0.03]">
                                <div>
                                  <span className="font-bold text-white">{r.memberName}</span>
                                  <span className="text-slate-400 ml-1.5">({r.centerName})</span>
                                  <span className="text-slate-500 ml-1.5 font-mono">₹{Number(r.totalPendingDue || 0).toLocaleString('en-IN')}</span>
                                  {r.partialPaidTotal > 0 && (
                                    <span className="text-sky-400 ml-1.5 font-mono">(Partial Paid: ₹{Number(r.partialPaidTotal).toLocaleString('en-IN')})</span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 font-mono">
                                  <span className="text-slate-400">{r.phone}{r.sentToNominee ? ' (Nominee)' : ''}</span>
                                  <span className={r.success ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                                    {r.success ? 'DELIVERED' : (r.error || 'FAILED')}
                                  </span>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </details>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : (
        /* Live Activity Feed Tab */
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
            <div className="bg-white/[0.03] border border-white/10 rounded-2xl p-4">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Delivered (Session)</p>
              <p className="text-2xl font-black font-mono text-emerald-400 mt-1">{activity.stats?.sentTotal ?? 0}</p>
            </div>
            <div className="bg-white/[0.03] border border-white/10 rounded-2xl p-4">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Failed (Session)</p>
              <p className="text-2xl font-black font-mono text-rose-400 mt-1">{activity.stats?.failedTotal ?? 0}</p>
            </div>
            <div className="col-span-2 sm:col-span-1 bg-white/[0.03] border border-white/10 rounded-2xl p-4">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Tracked Since</p>
              <p className="text-xs font-mono text-slate-200 mt-2">
                {activity.stats?.startedAt ? new Date(activity.stats.startedAt).toLocaleString() : '--'}
              </p>
            </div>
          </div>

          {!activity.recentActivity || activity.recentActivity.length === 0 ? (
            <div className="bg-white/[0.02] border border-dashed border-white/10 rounded-3xl p-14 text-center text-xs text-slate-400">
              No WhatsApp messages dispatched during this backend session yet.
            </div>
          ) : (
            <div className="space-y-2.5">
              {activity.recentActivity.map((entry) => (
                <div
                  key={entry.id}
                  className="bg-white/[0.03] border border-white/10 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 rounded-lg bg-indigo-500/15 border border-indigo-500/25 text-indigo-300 text-[10px] font-black uppercase">
                        {entry.category}
                      </span>
                      {entry.withLogo && (
                        <span className="px-2 py-0.5 rounded-lg bg-sky-500/15 border border-sky-500/25 text-sky-300 text-[10px] font-bold uppercase">
                          With Logo
                        </span>
                      )}
                      {entry.memberName && (
                        <span className="text-sm font-black text-white">{entry.memberName}</span>
                      )}
                      <span className="text-xs font-mono text-slate-400">+{entry.phone}</span>
                    </div>
                    {entry.preview && (
                      <p className="text-xs text-slate-400 truncate">{entry.preview}</p>
                    )}
                    {!entry.success && entry.error && (
                      <p className="text-[11px] text-rose-400 font-bold">Error: {entry.error}</p>
                    )}
                  </div>

                  <div className="flex sm:flex-col items-center sm:items-end justify-between gap-1 shrink-0">
                    <span
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-black uppercase ${
                        entry.success
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : 'bg-rose-500/15 text-rose-400'
                      }`}
                    >
                      {entry.success ? <FaCheckCircle /> : <FaTimesCircle />}
                      {entry.success ? 'Delivered' : 'Failed'}
                    </span>
                    <span className="text-[10px] font-mono text-slate-500">
                      {new Date(entry.sentAt).toLocaleTimeString()}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
