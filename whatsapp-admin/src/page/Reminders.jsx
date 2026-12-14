import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  FaBell, FaWhatsapp, FaPaperPlane, FaClock, FaCheckCircle,
  FaExclamationTriangle, FaSearch, FaSyncAlt, FaEye, FaTimes,
  FaPhoneAlt, FaUserTie, FaHistory, FaToggleOn, FaToggleOff, FaSave,
  FaQrcode
} from 'react-icons/fa';
import API_URL from '../apiConfig';
import sindhujaLogo from '../assets/sindhuja-logo.jpg';

function format12Hour(hhmm) {
  if (!hhmm || !hhmm.includes(':')) return hhmm || '';
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${mStr} ${suffix}`;
}

export default function Reminders() {
  const navigate = useNavigate();

  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Admin filters & toggles
  const [selectedStaffId, setSelectedStaffId] = useState('');
  const [selectedCenterId, setSelectedCenterId] = useState('');
  const [includeTodayOverride, setIncludeTodayOverride] = useState(null);
  const [onlyPartial, setOnlyPartial] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  // Schedule config form
  const [enabled, setEnabled] = useState(true);
  const [morningTime, setMorningTime] = useState('10:00');
  const [eveningTime, setEveningTime] = useState('18:30');
  const [savingConfig, setSavingConfig] = useState(false);
  const [configDirty, setConfigDirty] = useState(false);

  // Sending states
  const [sendingBatch, setSendingBatch] = useState(false);
  const [sendingLoanId, setSendingLoanId] = useState(null);
  const [previewMember, setPreviewMember] = useState(null);
  const [banner, setBanner] = useState(null);

  const fetchOverview = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);

    try {
      const params = new URLSearchParams();
      if (selectedStaffId) params.set('staffId', selectedStaffId);
      if (selectedCenterId) params.set('centerId', selectedCenterId);
      if (includeTodayOverride !== null) params.set('includeToday', String(includeTodayOverride));
      if (onlyPartial) params.set('onlyPartial', 'true');
      const qs = params.toString();
      const res = await fetch(`${API_URL}/api/reminders/overview${qs ? `?${qs}` : ''}`);
      const data = await res.json();
      if (res.ok) {
        setOverview(data);
        if (!configDirty && data.config) {
          setEnabled(Boolean(data.config.enabled));
          setMorningTime(data.config.morningTime || '10:00');
          setEveningTime(data.config.eveningTime || '18:30');
        }
      }
    } catch (err) {
      console.error('Error loading reminders overview:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [selectedStaffId, selectedCenterId, includeTodayOverride, onlyPartial, configDirty]);

  useEffect(() => {
    fetchOverview(false);
  }, [fetchOverview]);

  // Poll progress every 2.5 seconds while batch send is running
  const isRunning = Boolean(overview?.progress?.isRunning);
  useEffect(() => {
    if (!isRunning && !sendingBatch) return;
    const timer = setInterval(() => {
      fetchOverview(true);
    }, 2500);
    return () => clearInterval(timer);
  }, [isRunning, sendingBatch, fetchOverview]);

  useEffect(() => {
    if (sendingBatch && overview && !overview.progress?.isRunning) {
      setSendingBatch(false);
    }
  }, [sendingBatch, overview]);

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    setBanner(null);
    try {
      const res = await fetch(`${API_URL}/api/reminders/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, morningTime, eveningTime })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setConfigDirty(false);
        setBanner({
          type: 'success',
          text: `Schedule updated! Reminders will run daily at ${format12Hour(data.config.morningTime)} & ${format12Hour(data.config.eveningTime)} IST (${data.config.enabled ? 'Active' : 'Paused'}).`
        });
        fetchOverview(true);
      } else {
        setBanner({ type: 'error', text: data.error || 'Failed to update schedule' });
      }
    } catch (err) {
      setBanner({ type: 'error', text: 'Network error while saving settings' });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleToggleEnabled = async () => {
    const nextVal = !enabled;
    setEnabled(nextVal);
    setSavingConfig(true);
    try {
      const res = await fetch(`${API_URL}/api/reminders/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextVal })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setConfigDirty(false);
        setBanner({
          type: nextVal ? 'success' : 'info',
          text: nextVal ? 'Twice-daily automatic reminders enabled.' : 'Automatic daily reminders paused.'
        });
        fetchOverview(true);
      }
    } catch (_) {
      setEnabled(!nextVal);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRunBatchNow = async (slot = 'manual') => {
    if (!overview?.whatsappStatus?.isConnected) {
      setBanner({
        type: 'error',
        text: 'WhatsApp is disconnected! Please link your WhatsApp number in "Connection & QR" first.'
      });
      return;
    }

    setSendingBatch(true);
    setBanner(null);
    try {
      const payload = {
        slot,
        source: 'whatsapp-admin-manual',
        force: slot !== 'manual',
        async: true,
        staffId: selectedStaffId || null,
        centerId: selectedCenterId || null,
        onlyPartial
      };
      if (includeTodayOverride !== null) {
        payload.includeToday = includeTodayOverride;
      }

      const res = await fetch(`${API_URL}/api/reminders/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (res.ok && data.started) {
        setBanner({
          type: 'info',
          text: data.async
            ? `Sending WhatsApp reminders to ${data.totalPending} pending members in background...`
            : `Completed! Sent: ${data.sentCount}, Failed: ${data.failedCount}.`
        });
        fetchOverview(true);
        if (!data.async) {
          setSendingBatch(false);
        }
      } else {
        setSendingBatch(false);
        setBanner({ type: 'error', text: data.reason || data.error || 'Could not start reminder batch' });
      }
    } catch (err) {
      setSendingBatch(false);
      setBanner({ type: 'error', text: 'Failed to trigger reminder batch: ' + err.message });
    }
  };

  const handleSendSingle = async (loanId) => {
    if (!overview?.whatsappStatus?.isConnected) {
      setBanner({
        type: 'error',
        text: 'WhatsApp is disconnected! Please connect WhatsApp first.'
      });
      return;
    }
    setSendingLoanId(loanId);
    setBanner(null);
    try {
      const res = await fetch(`${API_URL}/api/reminders/send/${loanId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'whatsapp-admin-single',
          includeToday: includeTodayOverride !== null ? includeTodayOverride : true
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setBanner({
          type: 'success',
          text: `Reminder sent to ${data.memberName} (${data.phone}${data.sentToNominee ? ' - Nominee' : ''}) with RO contact ${data.roMobile || ''}!`
        });
        fetchOverview(true);
      } else {
        setBanner({ type: 'error', text: data.error || 'Failed to send WhatsApp reminder' });
      }
    } catch (err) {
      setBanner({ type: 'error', text: 'Network error sending reminder: ' + err.message });
    } finally {
      setSendingLoanId(null);
    }
  };

  const targets = overview?.targets || [];
  const filteredTargets = targets.filter(t => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.trim().toLowerCase();
    return (
      t.memberName?.toLowerCase().includes(q) ||
      t.memberNo?.toLowerCase().includes(q) ||
      t.centerName?.toLowerCase().includes(q) ||
      t.mobileNo?.includes(q) ||
      t.nomineeMobile?.includes(q) ||
      t.roName?.toLowerCase().includes(q) ||
      String(t.loanId).includes(q)
    );
  });

  const waConnected = Boolean(overview?.whatsappStatus?.isConnected);
  const progress = overview?.progress || {};
  const morningRun = overview?.todaySlots?.morning;
  const eveningRun = overview?.todaySlots?.evening;
  const ros = overview?.filterOptions?.ros || [];
  const centers = overview?.filterOptions?.centers || [];

  const renderSlotBadge = (run, label, timeStr) => {
    if (!run) {
      return (
        <div className="bg-slate-900/70 border border-white/10 rounded-2xl p-3.5 flex items-center justify-between">
          <div>
            <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">{label}</p>
            <p className="text-sm font-black text-white mt-0.5">{format12Hour(timeStr)} IST</p>
          </div>
          <span className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-400 text-[10px] font-bold uppercase">
            Scheduled
          </span>
        </div>
      );
    }
    const isOk = run.status === 'COMPLETED';
    const isSkipped = String(run.status || '').includes('DISCONNECTED');
    return (
      <div className={`border rounded-2xl p-3.5 flex items-center justify-between ${
        isOk
          ? 'bg-emerald-500/10 border-emerald-500/20'
          : isSkipped
          ? 'bg-rose-500/10 border-rose-500/20'
          : 'bg-amber-500/10 border-amber-500/20'
      }`}>
        <div>
          <p className="text-[10px] font-black uppercase tracking-wider text-slate-300">{label} • {format12Hour(timeStr)} IST</p>
          <p className="text-xs font-bold text-white mt-1">
            {isOk ? `Sent ${run.sentCount}/${run.totalPending}` : run.error || run.status}
            {run.failedCount > 0 && <span className="text-rose-400 ml-2">({run.failedCount} failed)</span>}
          </p>
        </div>
        <span className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase ${
          isOk ? 'bg-emerald-500/20 text-emerald-400' : 'bg-rose-500/20 text-rose-400'
        }`}>
          {isOk ? 'Done' : 'Issue'}
        </span>
      </div>
    );
  };

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto pb-28 space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 text-xs font-bold uppercase tracking-wider mb-2">
            <FaBell /> Automated WhatsApp Payment Reminders
          </div>
          <h1 className="text-3xl md:text-4xl font-black text-white tracking-tight">
            Pending Payment Reminders
          </h1>
          <p className="text-slate-400 text-xs mt-1">
            Sends twice-daily WhatsApp reminders with EMI due, ₹20/day penalty, total payable &amp; RO contact number
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            onClick={() => navigate('/logs')}
            className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-slate-200 flex items-center gap-2 transition-all"
          >
            <FaHistory className="text-indigo-400" />
            Delivery Logs
          </button>
          <button
            onClick={() => fetchOverview(true)}
            disabled={refreshing}
            className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-slate-200 flex items-center gap-2 transition-all"
          >
            <FaSyncAlt className={refreshing ? 'animate-spin text-blue-400' : 'text-blue-400'} />
            Refresh
          </button>
          <button
            onClick={() => handleRunBatchNow('manual')}
            disabled={isRunning || sendingBatch || !waConnected || targets.length === 0}
            className={`px-5 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 transition-all shadow-lg ${
              isRunning || sendingBatch || !waConnected || targets.length === 0
                ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/20 active:scale-95'
            }`}
          >
            <FaPaperPlane />
            {isRunning ? `Sending ${progress.processed}/${progress.total}...` : `Send All Now (${targets.length})`}
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {banner && (
        <div className={`p-4 rounded-2xl border flex items-center justify-between gap-3 text-xs font-bold ${
          banner.type === 'success'
            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
            : banner.type === 'error'
            ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            : 'bg-blue-500/10 border-blue-500/30 text-blue-300'
        }`}>
          <div className="flex items-center gap-2.5">
            {banner.type === 'success' ? <FaCheckCircle className="text-base shrink-0" /> : <FaExclamationTriangle className="text-base shrink-0" />}
            <span>{banner.text}</span>
          </div>
          <button onClick={() => setBanner(null)} className="text-slate-400 hover:text-white p-1">
            <FaTimes />
          </button>
        </div>
      )}

      {/* WhatsApp Disconnected Alert */}
      {overview && !waConnected && (
        <div className="bg-rose-500/10 border border-rose-500/30 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-500/20 text-rose-400 flex items-center justify-center text-lg shrink-0">
              <FaWhatsapp />
            </div>
            <div>
              <p className="text-sm font-black text-white">WhatsApp Not Connected ({overview.whatsappStatus?.status || 'DISCONNECTED'})</p>
              <p className="text-xs text-rose-200/80">Automatic &amp; manual reminders require an active WhatsApp session.</p>
            </div>
          </div>
          <button
            onClick={() => navigate('/')}
            className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2"
          >
            <FaQrcode /> Connect WhatsApp QR
          </button>
        </div>
      )}

      {/* Live Progress Bar when sending */}
      {isRunning && (
        <div className="bg-blue-500/10 border border-blue-500/30 rounded-2xl p-4 space-y-2">
          <div className="flex justify-between items-center text-xs font-bold">
            <span className="text-blue-300 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-blue-400 animate-ping" />
              Sending to: {progress.currentMember || '...'}
            </span>
            <span className="font-mono text-white">
              {progress.processed || 0} / {progress.total || 0} (✓ {progress.sentCount || 0} • ✕ {progress.failedCount || 0})
            </span>
          </div>
          <div className="w-full h-2.5 bg-slate-900 rounded-full overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-emerald-500 to-blue-500 transition-all duration-300"
              style={{ width: `${progress.total ? Math.round((progress.processed / progress.total) * 100) : 0}%` }}
            />
          </div>
        </div>
      )}

      {/* Twice-Daily Auto Schedule Card */}
      <div className="bg-white/[0.03] border border-white/10 rounded-3xl p-5 md:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/5 pb-4">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-indigo-500/20 border border-indigo-500/30 text-indigo-400 flex items-center justify-center text-lg">
              <FaClock />
            </div>
            <div>
              <h2 className="text-base font-black text-white">Twice-Daily Automatic Schedule (IST)</h2>
              <p className="text-[11px] text-slate-400">
                Server IST: <span className="font-mono text-slate-200">{overview?.dateIST || '--'} {overview?.currentTimeIST || '--'}</span> • Cutoff: {overview?.shouldIncludeToday ? 'Including Today Dues' : 'Overdue Arrears (< Today)'}
                {overview?.nextScheduledSlot && (
                  <span className="ml-2 text-emerald-400 font-bold">
                    • Next Auto Run: {overview.nextScheduledSlot.dayLabel} {format12Hour(overview.nextScheduledSlot.time)} IST
                  </span>
                )}
              </p>
            </div>
          </div>

          <button
            onClick={handleToggleEnabled}
            disabled={savingConfig}
            className={`flex items-center gap-2.5 px-4 py-2 rounded-xl border text-xs font-black uppercase tracking-wider transition-all ${
              enabled
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400'
                : 'bg-slate-800 border-white/10 text-slate-400'
            }`}
          >
            {enabled ? <FaToggleOn className="text-xl" /> : <FaToggleOff className="text-xl" />}
            {enabled ? 'Auto Active (2x Daily)' : 'Auto Paused'}
          </button>
        </div>

        {/* Time Pickers + Today Slot Badges */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-end">
          <div className="lg:col-span-3">
            <label className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
              1st Reminder (Morning IST)
            </label>
            <input
              type="time"
              value={morningTime}
              onChange={(e) => { setMorningTime(e.target.value); setConfigDirty(true); }}
              className="w-full bg-slate-900 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm font-mono font-bold text-white outline-none focus:border-indigo-500"
            />
          </div>
          <div className="lg:col-span-3">
            <label className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
              2nd Reminder (Evening IST)
            </label>
            <input
              type="time"
              value={eveningTime}
              onChange={(e) => { setEveningTime(e.target.value); setConfigDirty(true); }}
              className="w-full bg-slate-900 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm font-mono font-bold text-white outline-none focus:border-indigo-500"
            />
          </div>
          <div className="lg:col-span-2">
            <button
              onClick={handleSaveConfig}
              disabled={savingConfig}
              className="w-full py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all"
            >
              <FaSave /> Save Times
            </button>
          </div>
          <div className="lg:col-span-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-2.5">
            {renderSlotBadge(morningRun, 'Slot 1 (Morning)', morningTime)}
            {renderSlotBadge(eveningRun, 'Slot 2 (Evening)', eveningTime)}
          </div>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white/[0.03] border border-white/10 rounded-2xl p-4">
          <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Pending Members</p>
          <p className="text-2xl font-black text-white mt-1 font-mono">{overview?.summary?.memberCount || 0}</p>
          <p className="text-[10px] text-emerald-400 mt-0.5">{overview?.summary?.reachableCount || 0} reachable on phone</p>
        </div>
        <div className="bg-white/[0.03] border border-white/10 rounded-2xl p-4">
          <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Pending EMI Total</p>
          <p className="text-2xl font-black text-blue-400 mt-1 font-mono">₹{(overview?.summary?.totalEMI || 0).toLocaleString('en-IN')}</p>
          <p className="text-[10px] text-slate-400 mt-0.5">
            {overview?.summary?.partialCount > 0
              ? `${overview.summary.partialCount} partial paid (₹${(overview.summary.totalPartialPaid || 0).toLocaleString('en-IN')})`
              : 'Unpaid installment arrears'}
          </p>
        </div>
        <div className="bg-white/[0.03] border border-white/10 rounded-2xl p-4">
          <p className="text-[10px] font-black uppercase tracking-wider text-amber-400">Late Penalty Total</p>
          <p className="text-2xl font-black text-amber-400 mt-1 font-mono">₹{(overview?.summary?.totalPenalty || 0).toLocaleString('en-IN')}</p>
          <p className="text-[10px] text-slate-500 mt-0.5">₹20/day per overdue week</p>
        </div>
        <div className="bg-white/[0.03] border border-white/10 rounded-2xl p-4">
          <p className="text-[10px] font-black uppercase tracking-wider text-rose-400">Grand Total Payable</p>
          <p className="text-2xl font-black text-white mt-1 font-mono">₹{(overview?.summary?.totalDue || 0).toLocaleString('en-IN')}</p>
          <p className="text-[10px] text-slate-500 mt-0.5">EMI + Late Penalty</p>
        </div>
      </div>

      {/* Admin Filters Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-white/10 pb-4">
        <div className="text-xs font-black uppercase tracking-wider text-slate-300">
          Pending Members ({filteredTargets.length})
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* RO Filter */}
          <select
            value={selectedStaffId}
            onChange={(e) => setSelectedStaffId(e.target.value)}
            className="bg-slate-900 border border-white/10 rounded-xl px-3 py-2 text-xs font-bold text-slate-200 outline-none focus:border-indigo-500"
          >
            <option value="">All ROs</option>
            {ros.map((ro) => (
              <option key={ro.staffId} value={ro.staffId}>
                {ro.name} ({ro.staffId})
              </option>
            ))}
          </select>

          {/* Center Filter */}
          <select
            value={selectedCenterId}
            onChange={(e) => setSelectedCenterId(e.target.value)}
            className="bg-slate-900 border border-white/10 rounded-xl px-3 py-2 text-xs font-bold text-slate-200 outline-none focus:border-indigo-500"
          >
            <option value="">All Centers</option>
            {centers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          {/* Partial Paid Filter */}
          <button
            onClick={() => setOnlyPartial(prev => !prev)}
            className={`px-3 py-2 rounded-xl border text-[11px] font-bold transition-all ${
              onlyPartial
                ? 'bg-sky-500/20 border-sky-500/40 text-sky-300'
                : 'bg-slate-900 border-white/10 text-slate-400 hover:text-white'
            }`}
            title="Show and send reminders only for members with partial payments"
          >
            {onlyPartial ? '✓ Partial Paid Only' : `Partial Paid (${overview?.summary?.partialCount || 0})`}
          </button>

          {/* Cutoff Toggle */}
          <button
            onClick={() => setIncludeTodayOverride(prev => prev === true ? null : true)}
            className={`px-3 py-2 rounded-xl border text-[11px] font-bold transition-all ${
              includeTodayOverride === true
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                : 'bg-slate-900 border-white/10 text-slate-400 hover:text-white'
            }`}
            title="Default uses smart 6 PM IST cutoff. Click to force-include today's due schedules."
          >
            {includeTodayOverride === true ? '✓ Including Today Dues' : 'Auto Cutoff (6 PM IST)'}
          </button>

          {/* Search Input */}
          <div className="relative">
            <FaSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs" />
            <input
              type="text"
              placeholder="Search member, LN, phone, RO..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="bg-slate-900 border border-white/10 rounded-xl pl-8 pr-3 py-2 text-xs text-white placeholder-slate-500 outline-none focus:border-blue-500 w-56"
            />
          </div>
        </div>
      </div>

      {/* Pending Targets Grid */}
      {loading ? (
        <div className="flex justify-center py-20">
          <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-emerald-500" />
        </div>
      ) : filteredTargets.length === 0 ? (
        <div className="bg-white/[0.02] border border-dashed border-white/10 rounded-3xl p-16 text-center">
          <FaCheckCircle className="text-4xl text-emerald-400 mx-auto mb-3" />
          <h3 className="text-lg font-black text-white">No Pending Dues Found</h3>
          <p className="text-xs text-slate-400 mt-1">All matching members are up to date with payments.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {filteredTargets.map(item => (
            <div
              key={item.loanId}
              className="bg-white/[0.03] border border-white/10 hover:border-emerald-500/40 rounded-3xl p-5 flex flex-col justify-between gap-4 transition-all"
            >
              <div className="space-y-3">
                {/* Member Title */}
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap mb-1">
                      <span className="px-2 py-0.5 rounded bg-white/5 text-slate-300 font-mono text-[10px] font-bold">
                        {item.memberNo}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-blue-500/10 text-blue-300 text-[10px] font-bold uppercase">
                        {item.centerName}
                      </span>
                      {item.hasPartialPayment && (
                        <span className="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[10px] font-black uppercase">
                          Partial Paid
                        </span>
                      )}
                    </div>
                    <h3 className="text-base font-black text-white uppercase truncate">{item.memberName}</h3>
                    <p className="text-[11px] text-slate-400 font-mono mt-0.5">
                      📱 {item.mobileNo || 'N/A'} {item.nomineeMobile ? `• Nom: ${item.nomineeMobile}` : ''}
                    </p>
                  </div>
                  {item.remindedToday?.length > 0 && (
                    <span className="px-2 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 text-[9px] font-black uppercase shrink-0">
                      Sent Today ({item.remindedToday.length}x)
                    </span>
                  )}
                </div>

                {/* Amount & Penalty Breakdown */}
                <div className="bg-slate-900/70 border border-white/5 rounded-2xl p-3 space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Pending Weeks:</span>
                    <span className="text-rose-400 font-bold">
                      {item.pendingWeeksCount} wks ({item.daysLate}d late)
                    </span>
                  </div>
                  {item.partialPaidTotal > 0 && (
                    <>
                      <div className="flex justify-between">
                        <span className="text-slate-400">Schedule Total:</span>
                        <span className="font-mono text-slate-300">₹{(item.scheduledEMITotal || 0).toLocaleString('en-IN')}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-sky-400">Partial Paid:</span>
                        <span className="font-mono font-bold text-sky-400">- ₹{item.partialPaidTotal.toLocaleString('en-IN')}</span>
                      </div>
                    </>
                  )}
                  <div className="flex justify-between">
                    <span className="text-slate-400">{item.partialPaidTotal > 0 ? 'Balance EMI:' : 'Pending EMI:'}</span>
                    <span className="font-mono font-bold text-white">₹{item.pendingEMITotal.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-amber-400">Late Penalty:</span>
                    <span className="font-mono font-bold text-amber-400">₹{item.totalPenalty.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="flex justify-between items-baseline pt-1.5 border-t border-white/5">
                    <span className="text-[10px] font-black uppercase text-emerald-400">Total Payable:</span>
                    <span className="text-lg font-black font-mono text-white">₹{item.totalPendingDue.toLocaleString('en-IN')}</span>
                  </div>
                </div>

                {/* RO Info Badge */}
                <div className="flex items-center justify-between bg-indigo-500/10 border border-indigo-500/20 rounded-xl px-3 py-2 text-[11px]">
                  <span className="flex items-center gap-1.5 text-indigo-300 font-bold truncate">
                    <FaUserTie /> {item.roName}
                  </span>
                  <span className="flex items-center gap-1 font-mono font-black text-white shrink-0">
                    <FaPhoneAlt className="text-emerald-400 text-[10px]" /> {item.roMobile || 'No Phone'}
                  </span>
                </div>
              </div>

              {/* Card Actions */}
              <div className="flex gap-2">
                <button
                  onClick={() => setPreviewMember(item)}
                  className="px-3 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 text-xs font-bold flex items-center justify-center gap-1.5 transition-all"
                >
                  <FaEye /> Preview
                </button>
                <button
                  onClick={() => handleSendSingle(item.loanId)}
                  disabled={sendingLoanId === item.loanId || !waConnected || !item.hasValidPhone}
                  className={`flex-1 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all ${
                    sendingLoanId === item.loanId || !waConnected || !item.hasValidPhone
                      ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                      : 'bg-emerald-600 hover:bg-emerald-500 text-white active:scale-95'
                  }`}
                >
                  <FaWhatsapp className="text-sm" />
                  {sendingLoanId === item.loanId ? 'Sending...' : 'Send Reminder'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Message Preview Modal */}
      {previewMember && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
          <div className="bg-[#0f172a] border border-white/10 rounded-3xl max-w-lg w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-emerald-400 text-xs font-black uppercase tracking-wider">
                <FaWhatsapp className="text-base" /> WhatsApp Message Preview
              </div>
              <button onClick={() => setPreviewMember(null)} className="text-slate-400 hover:text-white p-1.5">
                <FaTimes />
              </button>
            </div>
            <div className="bg-[#0b141a] border border-emerald-500/20 rounded-2xl p-3.5 space-y-3 max-h-[62vh] overflow-y-auto">
              <img
                src={sindhujaLogo}
                alt="Sindhuja Finance Logo"
                className="w-full max-h-44 object-cover rounded-xl border border-white/10"
              />
              <div className="text-xs text-slate-100 whitespace-pre-wrap font-sans leading-relaxed px-1">
                {previewMember.messagePreview}
              </div>
            </div>
            <div className="flex gap-2.5 pt-1">
              <button
                onClick={() => setPreviewMember(null)}
                className="flex-1 py-2.5 rounded-xl border border-white/10 text-slate-300 text-xs font-bold uppercase"
              >
                Close
              </button>
              <button
                onClick={() => {
                  const id = previewMember.loanId;
                  setPreviewMember(null);
                  handleSendSingle(id);
                }}
                disabled={!waConnected || !previewMember.hasValidPhone}
                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-black uppercase flex items-center justify-center gap-2"
              >
                <FaPaperPlane /> Send This Now
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
