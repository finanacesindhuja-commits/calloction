import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  FaCoins, FaSearch, FaCheckCircle, FaExclamationCircle, 
  FaCalendarAlt, FaTimes, FaShieldAlt, FaReceipt, FaArrowRight,
  FaCheck, FaUndo, FaPercentage, FaHistory, FaHandHoldingUsd
} from 'react-icons/fa';
import API_URL, { isLoanAppAvailable, openLoanApp } from '../apiConfig';
import SuccessCelebrationModal from '../components/SuccessCelebrationModal';

const formatDisplayDate = (value) => {
  if (!value) return '—';
  const raw = String(value).trim();
  const ymd = raw.split('T')[0].split(' ')[0];
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (match) {
    const [, y, m, d] = match;
    const utcDate = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    return utcDate.toLocaleDateString('en-IN', {
      timeZone: 'UTC',
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    });
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });
};

const formatDisplayDateTime = (value) => {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return formatDisplayDate(value);
  return parsed.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
};

export default function PendingSettlement() {
  const navigate = useNavigate();
  const staffId = localStorage.getItem('staffId');
  const [searchTerm, setSearchTerm] = useState('');
  const [pendingMembers, setPendingMembers] = useState([]);
  const [viewFilter, setViewFilter] = useState('partial'); // 'partial' | 'both' | 'full' | 'all'
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState(null);
  const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

  // Selected Member / Loan for Settlement Modal
  const [selectedLoanId, setSelectedLoanId] = useState(null);
  const [detailData, setDetailData] = useState(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [activeModalTab, setActiveModalTab] = useState('settle'); // 'settle' | 'history'

  // Settlement Form State
  const [selectedScheduleIds, setSelectedScheduleIds] = useState([]);
  const [amountPaid, setAmountPaid] = useState('');
  const [waiverPercentage, setWaiverPercentage] = useState(0);
  const [customWaiverInput, setCustomWaiverInput] = useState('');
  const [paymentMode, setPaymentMode] = useState('Cash');
  const [remarks, setRemarks] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Notification state
  const [notification, setNotification] = useState(null);

  // Abort controller ref for cancelling in-flight requests
  const abortRef = useRef(null);
  // Debounce timer ref
  const debounceRef = useRef(null);

  // ─── Core fetch function (no hooks dependency issues) ───────────────────────
  const doFetch = async (search) => {
    // Cancel any previous in-flight request
    if (abortRef.current) abortRef.current.abort();
    abortRef.current = new AbortController();
    const signal = abortRef.current.signal;

    setLoading(true);
    setFetchError(null);
    try {
      const url = search && search.trim()
        ? `${API_URL}/api/pending-settlement/members?search=${encodeURIComponent(search.trim())}`
        : `${API_URL}/api/pending-settlement/members?filter=all`;
      const res = await fetch(url, { signal });
      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}`);
      }
      const data = await res.json();
      setPendingMembers(Array.isArray(data) ? data : []);
    } catch (err) {
      if (err.name === 'AbortError') return; // Stale request cancelled — ignore
      console.error('Error fetching pending members:', err);
      setFetchError('Could not load data right now. Server may be waking up — tap Retry.');
    } finally {
      setLoading(false);
    }
  };

  // On initial load, automatically display members with Partial balances so partial amounts are immediately visible
  useEffect(() => {
    doFetch('');
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (abortRef.current) abortRef.current.abort();
    };
  }, []);

  const handleSearchChange = (val) => {
    setSearchTerm(val);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!val || !val.trim()) {
      doFetch('');
      return;
    }
    // Debounce: wait 350ms after last keystroke — prevents race conditions
    debounceRef.current = setTimeout(() => {
      doFetch(val.trim());
    }, 350);
  };

  // Keep old name working for post-payment refresh
  const fetchPendingMembers = (search) => {
    doFetch(search && search.trim() ? search.trim() : (searchTerm && searchTerm.trim() ? searchTerm.trim() : ''));
  };

  const handleOpenSettlement = async (loanId) => {
    setSelectedLoanId(loanId);
    setDetailsLoading(true);
    setWaiverPercentage(0);
    setCustomWaiverInput('');
    setPaymentMode('Cash');
    setRemarks('');

    try {
      const res = await fetch(`${API_URL}/api/pending-settlement/loan/${loanId}`);
      if (res.ok) {
        const data = await res.json();
        setDetailData(data);
        // By default, select all pending schedules
        const allPendingIds = (data.pendingSchedules || []).map(s => s.id);
        setSelectedScheduleIds(allPendingIds);

        // Pre-fill amount paid with grand total
        const defaultTotal = data.summary?.grandTotalDue || 0;
        setAmountPaid(defaultTotal > 0 ? String(defaultTotal) : '');
      } else {
        setNotification({ type: 'error', message: 'Failed to load loan pending schedules' });
        setSelectedLoanId(null);
      }
    } catch (err) {
      console.error(err);
      setNotification({ type: 'error', message: 'Error loading pending details' });
      setSelectedLoanId(null);
    } finally {
      setDetailsLoading(false);
    }
  };

  const handleCloseModal = () => {
    setSelectedLoanId(null);
    setDetailData(null);
    setSelectedScheduleIds([]);
    setAmountPaid('');
    setWaiverPercentage(0);
    setCustomWaiverInput('');
  };

  // Toggle specific schedule selection
  const handleToggleSchedule = (id) => {
    let updated;
    if (selectedScheduleIds.includes(id)) {
      updated = selectedScheduleIds.filter(sId => sId !== id);
    } else {
      updated = [...selectedScheduleIds, id];
    }
    setSelectedScheduleIds(updated);

    // Re-calculate target total for selected
    recalculateTarget(updated, waiverPercentage);
  };

  // Percentage Waiver Change Handlers
  const handleWaiverChange = (pct) => {
    const num = Math.min(100, Math.max(0, Number(pct) || 0));
    setWaiverPercentage(num);
    setCustomWaiverInput(num === 0 ? '' : String(num));
    recalculateTarget(selectedScheduleIds, num);
  };

  const handleCustomWaiverChange = (val) => {
    setCustomWaiverInput(val);
    const num = val === '' ? 0 : Math.min(100, Math.max(0, Number(val) || 0));
    setWaiverPercentage(num);
    recalculateTarget(selectedScheduleIds, num);
  };

  const recalculateTarget = (scheduleIds, pct = waiverPercentage) => {
    if (!detailData) return;
    const numPct = Math.min(100, Math.max(0, Number(pct) || 0));
    const selectedSchedules = (detailData.pendingSchedules || []).filter(s => scheduleIds.includes(s.id));
    let total = 0;
    selectedSchedules.forEach(s => {
      const fullP = s.penalty || 0;
      const waivedP = Math.round((fullP * numPct) / 100);
      const netP = Math.max(0, fullP - waivedP);
      total += (s.remEMI || 0) + netP;
    });
    setAmountPaid(total > 0 ? String(total) : '');
  };

  // Calculate selected total due with percentage & partial breakdown
  const calculateSelectedTotal = () => {
    if (!detailData) return { billTotal: 0, partialPaidTotal: 0, emiTotal: 0, penaltyTotal: 0, waivedPenalty: 0, netPenalty: 0, grandTotal: 0 };
    const numPct = Math.min(100, Math.max(0, Number(waiverPercentage) || 0));
    const selected = (detailData.pendingSchedules || []).filter(s => selectedScheduleIds.includes(s.id));
    let billTotal = 0;
    let partialPaidTotal = 0;
    let emiTotal = 0;
    let penaltyTotal = 0;
    selected.forEach(s => {
      billTotal += (Number(s.amount) || 0);
      partialPaidTotal += (Number(s.collectedAmount ?? s.collected_amount) || 0);
      emiTotal += (s.remEMI || 0);
      penaltyTotal += (s.penalty || 0);
    });
    const waivedPenalty = Math.round((penaltyTotal * numPct) / 100);
    const netPenalty = Math.max(0, penaltyTotal - waivedPenalty);
    return {
      billTotal,
      partialPaidTotal,
      emiTotal,
      penaltyTotal,
      waivedPenalty,
      netPenalty,
      grandTotal: emiTotal + netPenalty
    };
  };

  const totals = calculateSelectedTotal();
  const targetTotal = totals.grandTotal;
  const waiverPct = Math.min(100, Math.max(0, Number(waiverPercentage) || 0));
  const enteredNum = Number(amountPaid) || 0;

  // Waterfall Allocation Preview for UI
  const getAllocationPreview = () => {
    if (!detailData || enteredNum <= 0) return [];
    const numPct = Math.min(100, Math.max(0, Number(waiverPercentage) || 0));
    const selected = (detailData.pendingSchedules || []).filter(s => selectedScheduleIds.includes(s.id));
    let remaining = enteredNum;
    const result = [];

    for (const s of selected) {
      const fullP = s.penalty || 0;
      const waivedP = Math.round((fullP * numPct) / 100);
      const netP = Math.max(0, fullP - waivedP);
      const target = (s.remEMI || 0) + netP;
      const apply = Math.min(remaining, target);
      remaining -= apply;

      result.push({
        weekNumber: s.week_number,
        target,
        applied: apply,
        isCleared: apply >= target,
        isPartial: apply > 0 && apply < target
      });
    }
    return result;
  };

  const allocationPreview = getAllocationPreview();

  const handleSubmitSettlement = async () => {
    if (!selectedLoanId || enteredNum <= 0) {
      setNotification({ type: 'error', message: 'Please enter a valid payment amount!' });
      return;
    }

    if (selectedScheduleIds.length === 0) {
      setNotification({ type: 'error', message: 'Please select at least one week to settle!' });
      return;
    }

    setIsSubmitting(true);
    try {
      const numPct = Math.min(100, Math.max(0, Number(waiverPercentage) || 0));
      const res = await fetch(`${API_URL}/api/pending-settlement/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          loanId: selectedLoanId,
          amountPaid: enteredNum,
          waivePenalty: numPct === 100,
          waiverPercentage: numPct,
          selectedScheduleIds,
          paymentMode,
          remarks
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        window.dispatchEvent(new Event('collectionSubmitted'));
        handleCloseModal();
        fetchPendingMembers(searchTerm);

        if (data.closedLoan) {
          setNotification({
            type: 'success',
            title: 'All Dues Cleared & Loan Completed!',
            message: isLoanAppAvailable
              ? `Entire loan for ${data.closedLoan.member_name} is now paid in full! Would you like to apply for their next loan?`
              : `Entire loan for ${data.closedLoan.member_name} is now paid in full!`,
            ...(isLoanAppAvailable
              ? {
                  actionBtn: 'Apply Next Loan',
                  action: () => openLoanApp(data.closedLoan.center_id, data.closedLoan.member_id)
                }
              : {})
          });
        } else {
          setNotification({
            type: 'success',
            title: 'Settlement Recorded Successfully!',
            message: `Received ₹${enteredNum.toLocaleString()}! Cleared: ${data.settledWeeks?.join(', ') || 'Partial settlement'}. Remaining Loan Balance: ₹${(data.remainingLoanBalance || 0).toLocaleString()}.`
          });
        }
      } else {
        setNotification({ type: 'error', message: data.error || 'Failed to process settlement' });
      }
    } catch (err) {
      console.error(err);
      setNotification({ type: 'error', message: 'Network / Server error occurred' });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto pb-40">
      {/* Page Header */}
      <div className="mb-8 flex flex-col md:flex-row md:justify-between md:items-end gap-6">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20 text-xs font-bold uppercase tracking-wider mb-2">
            <FaCoins /> Arrears & Dues Settlement
          </div>
          <h1 className="text-3xl md:text-4xl font-black text-white tracking-tight">
            Arrears Dues Collection & Settlement
          </h1>
          <p className="text-slate-400 font-medium text-xs mt-1">
            Collect accumulated pending weeks, settle arrears in total, or adjust with penalty waiver
          </p>
        </div>
      </div>

      {/* Hero Member Search Bar */}
      <div className="bg-white/5 border border-white/10 p-5 rounded-3xl backdrop-blur-xl mb-8">
        <label className="block text-[10px] font-black text-amber-400 uppercase tracking-widest mb-2 ml-1">
          Search Member by ID, Member No, Name or Loan ID
        </label>
        <div className="relative">
          <FaSearch className="absolute left-5 top-1/2 -translate-y-1/2 text-amber-400 text-lg" />
          <input
            type="text"
            placeholder="Type Member ID (e.g. 133), Member No (e.g. LN-370408), Name, Loan ID..."
            value={searchTerm}
            onChange={(e) => handleSearchChange(e.target.value)}
            className="w-full bg-slate-900/90 border border-amber-500/30 text-white rounded-2xl pl-14 pr-12 py-4 text-base focus:ring-2 focus:ring-amber-500 outline-none transition-all placeholder-slate-500"
          />
          {searchTerm && (
            <button
              onClick={() => handleSearchChange('')}
              className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white p-2"
              title="Clear search"
            >
              <FaTimes />
            </button>
          )}
        </div>
        {!searchTerm.trim() && !loading && !fetchError && (
          <div className="mt-3 flex flex-wrap gap-2">
            {[
              { id: 'partial', label: 'Partial + Combined', count: pendingMembers.filter(m => m.hasPartialPayment).length },
              { id: 'both', label: 'Partial + Full Both', count: pendingMembers.filter(m => m.hasBothPartialAndFull).length },
              { id: 'full', label: 'Full Pending Due', count: pendingMembers.filter(m => m.hasFullPending || (!m.hasPartialPayment && m.pendingWeeksCount > 0)).length },
              { id: 'all', label: 'All Overdue', count: pendingMembers.length }
            ].map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setViewFilter(tab.id)}
                className={`px-3 py-1.5 rounded-xl text-[11px] font-black uppercase tracking-wider border transition-all ${
                  viewFilter === tab.id
                    ? 'bg-amber-500 text-slate-950 border-amber-400 shadow-lg shadow-amber-500/20'
                    : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10'
                }`}
              >
                {tab.label} ({tab.count})
              </button>
            ))}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/25 text-amber-300 font-bold">
            {searchTerm.trim()
              ? `Search Results for "${searchTerm.trim()}" (${pendingMembers.length})`
              : viewFilter === 'partial'
              ? `Partial & Combined Balances (${pendingMembers.filter(m => m.hasPartialPayment).length})`
              : viewFilter === 'both'
              ? `Partial + Full Pending Members (${pendingMembers.filter(m => m.hasBothPartialAndFull).length})`
              : viewFilter === 'full'
              ? `Full Overdue Pending (${pendingMembers.filter(m => m.hasFullPending || (!m.hasPartialPayment && m.pendingWeeksCount > 0)).length})`
              : `All Pending & Partial Dues (${pendingMembers.length})`}
          </span>
          {!searchTerm.trim() && (
            <span className="text-[11px] text-slate-400">
              Shows Partial + Full Pending EMI clearly with due dates & payment dates — old penalty kept separate inside Settle Dues.
            </span>
          )}
        </div>
      </div>

      {/* Member Cards List */}
      {(() => {
        const displayedMembers = searchTerm.trim()
          ? pendingMembers
          : pendingMembers.filter(m => {
              if (viewFilter === 'partial') return m.hasPartialPayment;
              if (viewFilter === 'both') return m.hasBothPartialAndFull;
              if (viewFilter === 'full') return m.hasFullPending || (!m.hasPartialPayment && m.pendingWeeksCount > 0);
              return true;
            });

        if (loading) {
          return (
            <div className="flex justify-center p-20">
              <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-amber-500"></div>
            </div>
          );
        }
        if (fetchError) {
          return (
            <div className="bg-rose-500/10 border border-rose-500/30 rounded-3xl p-12 text-center space-y-4">
              <p className="text-sm font-bold text-rose-300">{fetchError}</p>
              <button
                type="button"
                onClick={() => doFetch(searchTerm)}
                className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs uppercase tracking-wider"
              >
                Retry Loading
              </button>
            </div>
          );
        }
        if (displayedMembers.length === 0) {
          return !searchTerm.trim() ? (
            <div className="bg-slate-900/40 border border-dashed border-white/10 rounded-3xl p-16 text-center">
              <div className="w-16 h-16 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-400 flex items-center justify-center mx-auto mb-4 text-2xl shadow-lg">
                <FaCheckCircle />
              </div>
              <h3 className="text-xl font-bold text-white mb-2">No Pending Balances in This View</h3>
              <p className="text-xs text-slate-400 max-w-md mx-auto mb-4">
                Try switching tabs above (Partial + Combined / Full Pending Due / All Overdue) or search by Member ID / LN number.
              </p>
            </div>
          ) : (
            <div className="bg-slate-900/50 border border-dashed border-white/10 rounded-3xl p-16 text-center">
              <div className="w-16 h-16 rounded-full bg-slate-800 flex items-center justify-center mx-auto mb-4 text-3xl">
                🔍
              </div>
              <h3 className="text-lg font-bold text-white mb-1">No Member Found!</h3>
              <p className="text-xs text-slate-400 max-w-sm mx-auto">
                No member found matching "<span className="text-amber-400 font-mono font-bold">{searchTerm}</span>". Please check the Member ID or LN number.
              </p>
            </div>
          );
        }

        return (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {displayedMembers.map(item => {
            const isTabBrowseMode = !searchTerm.trim();
            const hasPartial = item.hasPartialPayment || Number(item.partialPaidTotal || 0) > 0;
            const hasBoth = Boolean(item.hasBothPartialAndFull) || (hasPartial && Number(item.fullPendingWeeksCount || 0) > 0);
            const partialEmiBal = item.partialEmiBalTotal !== undefined
              ? Number(item.partialEmiBalTotal || 0)
              : (hasPartial ? Number(item.pendingEMITotal || 0) : 0);
            const fullPendingEmi = item.fullPendingEmiTotal !== undefined
              ? Number(item.fullPendingEmiTotal || 0)
              : (!hasPartial ? Number(item.pendingEMITotal || 0) : 0);
            const scheduleRows = Array.isArray(item.schedules) ? item.schedules : [];
            return (
            <div
              key={item.loanId}
              className="bg-white/5 border border-white/10 hover:border-amber-500/50 rounded-3xl p-5 flex flex-col justify-between transition-all group hover:shadow-2xl hover:shadow-amber-500/10"
            >
              <div>
                <div className="flex items-center gap-4 mb-3">
                  <div className="w-14 h-14 rounded-2xl bg-slate-800 flex items-center justify-center overflow-hidden border border-white/10 shrink-0 shadow-lg">
                    {item.memberPhotoUrl ? (
                      <img
                        src={item.memberPhotoUrl}
                        alt={item.memberName}
                        className="w-full h-full object-cover"
                        onError={(e) => { e.target.style.display = 'none'; }}
                      />
                    ) : (
                      <span className="text-xl font-bold text-amber-400">
                        {item.memberName?.charAt(0).toUpperCase()}
                      </span>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap mb-1">
                      <span className="px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-400 border border-amber-500/20 text-[10px] font-mono font-black">
                        ID: #{item.memberId || 'N/A'}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-white/5 text-slate-300 text-[10px] font-mono font-semibold">
                        {item.memberNo}
                      </span>
                      {hasBoth ? (
                        <span className="px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30 text-[9px] font-black uppercase tracking-wider">
                          Partial + Full
                        </span>
                      ) : hasPartial ? (
                        <span className="px-2 py-0.5 rounded bg-yellow-500/20 text-yellow-300 border border-yellow-500/30 text-[9px] font-black uppercase tracking-wider">
                          Partial
                        </span>
                      ) : item.pendingWeeksCount > 0 ? (
                        <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[9px] font-black uppercase tracking-wider">
                          Full Pending
                        </span>
                      ) : null}
                      {item.maxDaysLate > 0 && (
                        <span className="px-2 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 text-[9px] font-black uppercase tracking-wider">
                          {item.maxDaysLate}d Late
                        </span>
                      )}
                    </div>
                    <h3 className="font-bold text-white text-base truncate group-hover:text-amber-400 transition-colors uppercase">
                      {item.memberName}
                    </h3>
                    <p className="text-[11px] text-slate-400 font-mono truncate">
                      Loan #{item.loanId} • <span className="text-amber-300 font-bold uppercase">{item.centerName}</span>
                    </p>
                    <p className="text-[10px] text-slate-400 font-mono mt-0.5 truncate">
                      {item.schemeName ? `${item.schemeName} • ` : ''}
                      Sanctioned ₹{Number(item.amountSanctioned || 0).toLocaleString()}
                      {item.mobileNo ? ` • 📱 ${item.mobileNo}` : ''}
                    </p>
                  </div>
                </div>

                {/* Date Summary Chips */}
                {(item.oldestDueDate || item.lastPaymentAt) && (
                  <div className="flex flex-wrap gap-1.5 mb-3 text-[10px]">
                    {item.oldestDueDate && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/10 border border-rose-500/20 text-rose-200 font-semibold">
                        <FaCalendarAlt className="text-rose-400" size={10} />
                        Due Date: {formatDisplayDate(item.oldestDueDate)}
                        {item.latestDueDate && item.latestDueDate !== item.oldestDueDate
                          ? ` → ${formatDisplayDate(item.latestDueDate)}`
                          : ''}
                      </span>
                    )}
                    {item.lastPaymentAt && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-200 font-semibold">
                        Paid On: {formatDisplayDateTime(item.lastPaymentAt)}
                        {(() => {
                          const d = new Date(item.lastPaymentAt);
                          return !Number.isNaN(d.getTime()) && new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d) === todayIst;
                        })() && (
                          <span className="ml-1 px-1.5 py-0.2 rounded bg-emerald-500/30 text-emerald-200 text-[8px] font-black uppercase">
                            Today
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                )}

                {/* Detailed Per-Week Breakdown with Dates */}
                {scheduleRows.length > 0 && (
                  <div className="bg-slate-950/60 rounded-2xl p-2.5 border border-white/5 mb-3 space-y-1.5 max-h-40 overflow-y-auto pr-1">
                    <p className="text-[9px] font-black uppercase tracking-wider text-slate-400 px-1">
                      Week-wise Due &amp; Partial Breakdown:
                    </p>
                    {scheduleRows.map(sch => (
                      <div
                        key={sch.id || `${sch.week_number}-${sch.scheduled_date}`}
                        className="rounded-xl bg-white/[0.03] border border-white/5 px-2.5 py-2 text-[10px] space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono font-black text-amber-300">W{sch.week_number}</span>
                            <span className="text-slate-300 font-semibold">{formatDisplayDate(sch.scheduled_date)}</span>
                            {sch.isPartial ? (
                              <span className="px-1.5 py-0.2 rounded bg-yellow-500/20 text-yellow-300 font-black uppercase text-[8px]">
                                Partial
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-300 font-black uppercase text-[8px]">
                                Full Pending
                              </span>
                            )}
                            {sch.daysLate > 0 && (
                              <span className="text-rose-400 font-bold">({sch.daysLate}d late)</span>
                            )}
                          </div>
                          <span className="font-mono font-black text-white">
                            Bal ₹{Number(sch.remEMI || 0).toLocaleString()}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-slate-400">
                          <span>
                            Bill ₹{Number(sch.billAmount || 0).toLocaleString()} •{' '}
                            {Number(sch.collectedAmount || 0) > 0 ? (
                              <span className="text-emerald-400 font-bold">
                                Paid ₹{Number(sch.collectedAmount).toLocaleString()}
                              </span>
                            ) : (
                              <span className="text-rose-300 font-bold">Unpaid</span>
                            )}
                            {sch.penalty > 0 && (
                              <span className="text-yellow-400/90 font-semibold">
                                {' '}• Fee ₹{Number(sch.penalty).toLocaleString()}
                              </span>
                            )}
                          </span>
                          {sch.approved_at && (
                            <span className="text-emerald-300/80 font-mono text-[9px]">
                              Updated: {formatDisplayDateTime(sch.approved_at)}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Overdue info summary */}
                <div className="bg-slate-900/60 rounded-2xl p-3 border border-white/5 mb-4 space-y-2">
                  <div className="flex justify-between items-center text-xs gap-2">
                    <span className="text-slate-400 font-medium shrink-0">Pending Weeks:</span>
                    {item.pendingWeeksCount > 0 ? (
                      <span className="px-2 py-0.5 rounded-md bg-red-500/10 text-red-400 font-bold text-[11px] text-right">
                        {item.pendingWeeksCount} wks ({item.weeks.map(w => (item.partialWeeks?.includes(w) ? `W${w} Partial` : `W${w} Full`)).join(', ')})
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-400 font-bold text-[11px]">
                        ✓ All Paid to Date (0 Arrears)
                      </span>
                    )}
                  </div>

                  {hasPartial && (
                    <>
                      <div className="flex justify-between items-center text-xs">
                        <span className="text-slate-400 font-medium">Total Scheduled Bill:</span>
                        <span className="font-mono font-bold text-slate-300">₹{Number(item.scheduledEMITotal || 0).toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between items-center text-xs">
                        <span className="text-emerald-400 font-medium">Partial Paid:</span>
                        <span className="font-mono font-bold text-emerald-400">-₹{Number(item.partialPaidTotal || 0).toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between items-center text-xs">
                        <span className="text-amber-300 font-semibold">Partial EMI Balance ({item.partialWeeksCount || item.partialWeeks?.length || 1}w):</span>
                        <span className="font-mono font-bold text-amber-300">₹{partialEmiBal.toLocaleString()}</span>
                      </div>
                    </>
                  )}

                  {fullPendingEmi > 0 && (
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-rose-300 font-semibold">
                        Full Pending EMI ({item.fullPendingWeeksCount || item.fullPendingWeeks?.length || 1}w):
                      </span>
                      <span className="font-mono font-bold text-rose-300">₹{fullPendingEmi.toLocaleString()}</span>
                    </div>
                  )}

                  <div className="flex justify-between items-center text-xs">
                    <span className="text-slate-400 font-medium">
                      {hasBoth ? 'Total Pending EMI (Partial + Full):' : hasPartial ? 'Partial Balance (EMI Only):' : 'Total Full Pending EMI:'}
                    </span>
                    <span className="font-mono font-bold text-white">₹{Number(item.pendingEMITotal || 0).toLocaleString()}</span>
                  </div>

                  {item.totalPenalty > 0 && (
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-yellow-400/90 font-medium">
                        {isTabBrowseMode ? 'Old Penalty (Not Added):' : 'Late Penalty:'}
                      </span>
                      <span className="font-mono font-bold text-yellow-400/90">+ ₹{Number(item.totalPenalty || 0).toLocaleString()}</span>
                    </div>
                  )}

                  <div className="pt-2 border-t border-white/5 flex justify-between items-baseline">
                    <span className="text-[10px] font-black uppercase text-amber-400">
                      {isTabBrowseMode
                        ? (hasBoth ? 'Combined EMI Balance:' : hasPartial ? 'Partial EMI Balance:' : 'Pending EMI Balance:')
                        : 'Total Pending Due:'}
                    </span>
                    <span className={`text-xl font-black font-mono ${(isTabBrowseMode ? item.pendingEMITotal : item.totalPendingDue) > 0 ? 'text-white' : 'text-emerald-400'}`}>
                      {isTabBrowseMode
                        ? (item.pendingEMITotal > 0 ? `₹${Number(item.pendingEMITotal).toLocaleString()}` : '₹0 (Clear)')
                        : (item.totalPendingDue > 0 ? `₹${Number(item.totalPendingDue).toLocaleString()}` : '₹0 (Clear)')}
                    </span>
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <button
                  onClick={() => handleOpenSettlement(item.loanId)}
                  className={`w-full py-3.5 rounded-xl font-black text-xs uppercase tracking-wider transition-all flex items-center justify-center gap-2 active:scale-95 shadow-lg ${
                    item.pendingWeeksCount > 0
                      ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-amber-500/20'
                      : 'bg-blue-600 hover:bg-blue-500 text-white shadow-blue-600/20'
                  }`}
                >
                  {item.pendingWeeksCount > 0 ? (
                    <>
                      <FaReceipt /> Settle Dues ({item.pendingWeeksCount} Wks) <FaArrowRight size={10} />
                    </>
                  ) : (
                    <>
                      <FaHistory /> View History / Foreclose <FaArrowRight size={10} />
                    </>
                  )}
                </button>
              </div>
            </div>
            );
          })}
        </div>
        );
      })()}

      {/* Settlement & Adjustment Modal */}
      {selectedLoanId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200">
          <div className="bg-[#0f172a] border border-white/10 rounded-3xl max-w-2xl w-full p-6 md:p-8 shadow-2xl relative my-8 animate-in zoom-in-95 duration-200 max-h-[90vh] flex flex-col">
            {/* Top Close Button */}
            <button
              onClick={handleCloseModal}
              className="absolute top-5 right-5 p-2 rounded-xl bg-white/5 hover:bg-red-500/10 text-slate-400 hover:text-red-400 transition-all"
            >
              <FaTimes />
            </button>

            {/* Modal Title & Member Info */}
            <div className="mb-4">
              <div className="inline-flex items-center gap-2 text-[10px] font-black text-amber-400 uppercase tracking-widest mb-1">
                <FaCoins /> Member Arrears & Settlement Portal
              </div>
              <h2 className="text-2xl font-black text-white tracking-tight">
                {detailData?.loan?.member_name || 'Member Settlement'}
              </h2>
              <div className="flex items-center gap-2 flex-wrap text-xs text-slate-400 mt-1.5">
                <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 font-mono font-bold text-[11px] border border-amber-500/20">
                  Member ID: #{detailData?.loan?.member_id || detailData?.loan?.members?.id || 'N/A'}
                </span>
                <span className="px-2 py-0.5 rounded bg-white/5 text-slate-300 font-mono text-[11px]">
                  No: {detailData?.loan?.members?.member_no || 'N/A'}
                </span>
                <span className="px-2 py-0.5 rounded bg-white/5 text-slate-300 font-mono text-[11px]">
                  Loan #{selectedLoanId}
                </span>
                <span className="px-2 py-0.5 rounded bg-blue-500/10 text-blue-300 font-bold uppercase text-[11px] border border-blue-500/20">
                  Center: {detailData?.loan?.centers?.name}
                </span>
                {detailData?.loan?.mobile_no && (
                  <span className="text-slate-400 font-mono text-[11px]">
                    📱 {detailData.loan.mobile_no}
                  </span>
                )}
              </div>
              {detailData?.loan && (
                <div className="flex items-center gap-2 flex-wrap text-[11px] mt-2">
                  <span className="px-2 py-0.5 rounded bg-white/5 text-slate-300 font-mono">
                    Sanctioned: ₹{Number(detailData.loan.amount_sanctioned || 0).toLocaleString()}
                  </span>
                  {(detailData.loan.schemes?.scheme_name || detailData.loan.scheme_name) && (
                    <span className="px-2 py-0.5 rounded bg-purple-500/10 text-purple-300 border border-purple-500/20 font-semibold">
                      {detailData.loan.schemes?.scheme_name || detailData.loan.scheme_name}
                    </span>
                  )}
                  <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 font-mono font-bold">
                    Total Paid: ₹{Number(detailData.summary?.totalLoanPaid || 0).toLocaleString()}
                  </span>
                  {detailData.summary?.oldestDueDate && (
                    <span className="px-2 py-0.5 rounded bg-rose-500/10 text-rose-300 border border-rose-500/20 font-semibold">
                      Oldest Due: {formatDisplayDate(detailData.summary.oldestDueDate)}
                      {detailData.summary?.maxDaysLate > 0 ? ` (${detailData.summary.maxDaysLate}d late)` : ''}
                    </span>
                  )}
                  {detailData.summary?.lastPaymentAt && (
                    <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-200 border border-amber-500/20 font-mono">
                      Last Paid: {formatDisplayDateTime(detailData.summary.lastPaymentAt)}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Modal Navigation Tabs */}
            <div className="flex border-b border-white/10 mb-4 gap-2">
              <button
                onClick={() => setActiveModalTab('settle')}
                className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold uppercase tracking-wider border-b-2 transition-all ${
                  activeModalTab === 'settle'
                    ? 'border-amber-500 text-amber-400 bg-amber-500/5'
                    : 'border-transparent text-slate-400 hover:text-white'
                }`}
              >
                <FaReceipt size={12} />
                Settle Dues ({detailData?.pendingSchedules?.length || 0} Pending)
              </button>
              <button
                onClick={() => setActiveModalTab('history')}
                className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold uppercase tracking-wider border-b-2 transition-all ${
                  activeModalTab === 'history'
                    ? 'border-amber-500 text-amber-400 bg-amber-500/5'
                    : 'border-transparent text-slate-400 hover:text-white'
                }`}
              >
                <FaHistory size={12} />
                Collection History ({detailData?.allSchedules?.length || 0} Weeks)
              </button>
            </div>

            {detailsLoading ? (
              <div className="py-20 flex justify-center">
                <div className="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-amber-500"></div>
              </div>
            ) : detailData ? (
              <div className="flex-1 overflow-y-auto pr-1 space-y-5">
                {activeModalTab === 'history' ? (
                  /* FULL COLLECTION HISTORY VIEW */
                  <div className="space-y-4">
                    {/* History Summary Grid */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <div className="bg-slate-900/80 border border-white/5 p-3 rounded-2xl text-center">
                        <p className="text-[9px] uppercase font-bold text-slate-500">Total Weeks</p>
                        <p className="text-base font-black text-white">{detailData.allSchedules?.length || 0}</p>
                      </div>
                      <div className="bg-emerald-500/5 border border-emerald-500/10 p-3 rounded-2xl text-center">
                        <p className="text-[9px] uppercase font-bold text-emerald-400">Paid Weeks</p>
                        <p className="text-base font-black text-emerald-400">
                          {detailData.allSchedules?.filter(s => s.isPaid).length || 0}
                        </p>
                      </div>
                      <div className="bg-rose-500/5 border border-rose-500/10 p-3 rounded-2xl text-center">
                        <p className="text-[9px] uppercase font-bold text-rose-400">Pending / Overdue</p>
                        <p className="text-base font-black text-rose-400">
                          {detailData.pendingSchedules?.length || 0}
                        </p>
                      </div>
                      <div className="bg-amber-500/5 border border-amber-500/10 p-3 rounded-2xl text-center">
                        <p className="text-[9px] uppercase font-bold text-amber-400">Total Due</p>
                        <p className="text-base font-black text-white font-mono">
                          ₹{(detailData.summary?.grandTotalDue || 0).toLocaleString()}
                        </p>
                      </div>
                    </div>

                    {/* Timeline List of All Weeks */}
                    <div>
                      <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 mb-2">
                        Complete Repayment Timeline:
                      </p>
                      <div className="space-y-2 max-h-72 overflow-y-auto pr-1 scrollbar-thin">
                        {(detailData.allSchedules || []).map(sch => (
                          <div
                            key={sch.id}
                            className={`p-3 rounded-2xl border transition-all flex items-center justify-between ${
                              sch.isPaid
                                ? 'bg-emerald-500/[0.04] border-emerald-500/10'
                                : sch.isPastOrToday
                                ? 'bg-rose-500/[0.04] border-rose-500/20'
                                : 'bg-slate-900/40 border-white/5 opacity-70'
                            }`}
                          >
                            <div className="flex items-center gap-3">
                              <div
                                className={`w-9 h-9 rounded-xl flex items-center justify-center font-mono font-black text-xs ${
                                  sch.isPaid
                                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                                    : sch.isPastOrToday
                                    ? 'bg-rose-500/20 text-rose-400 border border-rose-500/30'
                                    : 'bg-slate-800 text-slate-500'
                                }`}
                              >
                                W{sch.week_number}
                              </div>
                              <div>
                                <div className="flex items-center gap-2 flex-wrap">
                                  <p className="text-xs font-bold text-white">Due: {formatDisplayDate(sch.scheduled_date)}</p>
                                  <span
                                    className={`px-2 py-0.5 rounded text-[9px] font-extrabold uppercase tracking-wider ${
                                      sch.isPaid
                                        ? 'bg-emerald-500/20 text-emerald-400'
                                        : (sch.isPartial || sch.status === 'Partial')
                                        ? 'bg-yellow-500/20 text-yellow-400'
                                        : sch.isPastOrToday
                                        ? 'bg-rose-500/20 text-rose-400'
                                        : 'bg-slate-800 text-slate-400'
                                    }`}
                                  >
                                    {sch.isPaid ? 'Paid' : (sch.isPartial || sch.status === 'Partial') ? 'Partial' : sch.isPastOrToday ? 'Overdue' : 'Upcoming'}
                                  </span>
                                  {!sch.isPaid && sch.daysLate > 0 && (
                                    <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 text-[9px] font-bold">
                                      {sch.daysLate}d late
                                    </span>
                                  )}
                                </div>
                                <p className="text-[10px] text-slate-400 mt-0.5">
                                  Bill: ₹{Number(sch.amount).toLocaleString()}
                                  {Number(sch.collectedAmount ?? sch.collected_amount ?? 0) > 0 && (
                                    <span className="text-emerald-400 font-bold ml-1.5">
                                      • Paid: ₹{Number(sch.collectedAmount ?? sch.collected_amount ?? 0).toLocaleString()}
                                    </span>
                                  )}
                                  {!sch.isPaid && Number(sch.collectedAmount ?? sch.collected_amount ?? 0) > 0 && (
                                    <span className="text-amber-300 font-bold ml-1.5">
                                      • Bal EMI: ₹{Number(sch.remEMI || 0).toLocaleString()}
                                    </span>
                                  )}
                                  {sch.penalty > 0 && (
                                    <span className="text-yellow-400 font-bold ml-1.5">
                                      • Late Fee: +₹{sch.penalty}
                                    </span>
                                  )}
                                </p>
                                {(sch.approved_at || sch.approved_by) && (
                                  <p className="text-[10px] text-emerald-300/80 font-mono mt-0.5">
                                    {sch.approved_at ? `Updated: ${formatDisplayDateTime(sch.approved_at)}` : ''}
                                    {sch.approved_by ? ` • By: ${sch.approved_by}` : ''}
                                  </p>
                                )}
                              </div>
                            </div>

                            <div>
                              {!sch.isPaid && sch.isPastOrToday && (
                                <button
                                  onClick={() => {
                                    setSelectedScheduleIds([sch.id]);
                                    recalculateTarget([sch.id], waiverPercentage);
                                    setActiveModalTab('settle');
                                  }}
                                  className="px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500 text-amber-300 hover:text-slate-950 font-bold text-xs transition-all flex items-center gap-1 shadow-sm"
                                >
                                  Settle
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Quick Bottom Actions from History View */}
                    <div className="pt-2 flex flex-col sm:flex-row gap-2 border-t border-white/5">
                      {detailData.pendingSchedules && detailData.pendingSchedules.length > 0 && (
                        <button
                          onClick={() => {
                            const allIds = detailData.pendingSchedules.map(s => s.id);
                            setSelectedScheduleIds(allIds);
                            recalculateTarget(allIds, waiverPercentage);
                            setActiveModalTab('settle');
                          }}
                          className="flex-1 py-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs uppercase tracking-wider transition-all flex items-center justify-center gap-2"
                        >
                          <FaReceipt /> Settle All {detailData.pendingSchedules.length} Overdue Weeks
                        </button>
                      )}
                      <button
                        onClick={() => {
                          handleCloseModal();
                          navigate('/foreclosure');
                        }}
                        className="py-3 px-4 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/30 font-bold text-xs uppercase tracking-wider transition-all flex items-center justify-center gap-2"
                      >
                        <FaHandHoldingUsd /> Full Foreclosure
                      </button>
                    </div>
                  </div>
                ) : (
                  /* SETTLE DUES FORM VIEW */
                  <>
                {/* Pending Schedules Selection List */}
                <div>
                  <div className="flex justify-between items-center mb-2">
                    <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                      Select Pending Weeks to Clear:
                    </span>
                    <button
                      onClick={() => {
                        const allIds = (detailData.pendingSchedules || []).map(s => s.id);
                        if (selectedScheduleIds.length === allIds.length) {
                          setSelectedScheduleIds([]);
                          setAmountPaid('0');
                        } else {
                          setSelectedScheduleIds(allIds);
                          recalculateTarget(allIds, waiverPercentage);
                        }
                      }}
                      className="text-[10px] font-bold text-amber-400 hover:underline uppercase"
                    >
                      {selectedScheduleIds.length === detailData.pendingSchedules.length ? 'Deselect All' : 'Select All'}
                    </button>
                  </div>

                  <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                    {detailData.pendingSchedules.map(sch => {
                      const isChecked = selectedScheduleIds.includes(sch.id);
                      const fullP = sch.penalty || 0;
                      const waivedP = Math.round((fullP * waiverPct) / 100);
                      const netP = Math.max(0, fullP - waivedP);
                      const weekTotal = sch.remEMI + netP;

                      return (
                        <div
                          key={sch.id}
                          onClick={() => handleToggleSchedule(sch.id)}
                          className={`p-3 rounded-2xl border transition-all cursor-pointer flex items-center justify-between ${
                            isChecked
                              ? 'bg-amber-500/10 border-amber-500/40 text-white'
                              : 'bg-white/5 border-white/5 text-slate-400 hover:bg-white/10'
                          }`}
                        >
                          <div className="flex items-center gap-3">
                            <div className={`w-5 h-5 rounded-lg flex items-center justify-center text-xs font-bold ${isChecked ? 'bg-amber-500 text-slate-950' : 'border border-white/20'}`}>
                              {isChecked && <FaCheck size={10} />}
                            </div>
                            <div>
                              <p className="text-xs font-bold flex items-center gap-2 flex-wrap">
                                <span>Week {sch.week_number}</span>
                                <span className="text-[10px] text-slate-300 font-semibold">Due: {formatDisplayDate(sch.scheduled_date)}</span>
                                {sch.daysLate > 0 && (
                                  <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 text-[9px] font-bold">
                                    {sch.daysLate}d late
                                  </span>
                                )}
                                {(sch.isPartial || Number(sch.collectedAmount ?? sch.collected_amount ?? 0) > 0) ? (
                                  <span className="px-1.5 py-0.5 rounded bg-yellow-500/20 text-yellow-300 border border-yellow-500/30 text-[9px] font-black uppercase">
                                    Partial
                                  </span>
                                ) : (
                                  <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[9px] font-black uppercase">
                                    Full Pending
                                  </span>
                                )}
                              </p>
                              {(sch.isPartial || Number(sch.collectedAmount ?? sch.collected_amount ?? 0) > 0) && (
                                <p className="text-[10px] text-emerald-400 font-bold">
                                  Bill: ₹{Number(sch.amount).toLocaleString()} • Paid: ₹{Number(sch.collectedAmount ?? sch.collected_amount ?? 0).toLocaleString()} • Bal EMI: ₹{Number(sch.remEMI || 0).toLocaleString()}
                                </p>
                              )}
                              {sch.approved_at && (
                                <p className="text-[10px] text-amber-200/80 font-mono">
                                  Last Paid: {formatDisplayDateTime(sch.approved_at)}
                                </p>
                              )}
                              {fullP > 0 && (
                                <p className="text-[10px] text-yellow-400 font-bold">
                                  {waiverPct > 0 ? (
                                    <>Late Fee: <span className="line-through text-slate-500">₹{fullP}</span> → ₹{netP} <span className="text-emerald-400 font-normal">({waiverPct}% waived)</span></>
                                  ) : (
                                    <>Includes +₹{fullP} Late Fee</>
                                  )}
                                </p>
                              )}
                            </div>
                          </div>

                          <div className="text-right shrink-0">
                            <span className="font-mono font-black text-sm text-white block">
                              ₹{weekTotal.toLocaleString()}
                            </span>
                            {fullP > 0 && (
                              <span className="text-[9px] text-slate-400 font-mono">
                                EMI Bal ₹{Number(sch.remEMI || 0).toLocaleString()}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Penalty Waiver Percentage Control */}
                <div className="bg-yellow-500/10 border border-yellow-500/20 rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-xl bg-yellow-500/20 text-yellow-400 flex items-center justify-center text-sm font-black shrink-0">
                        <FaPercentage />
                      </div>
                      <div>
                        <p className="text-xs font-black text-yellow-300 uppercase tracking-wider">
                          Late Penalty Waiver Concession
                        </p>
                        <p className="text-[10px] text-slate-400">
                          Enter percentage to discount or waive off late penalties
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 bg-black/40 px-3 py-1 rounded-xl border border-yellow-500/30">
                      <span className="text-[10px] font-bold text-slate-400 uppercase">Waiver:</span>
                      <span className="font-mono font-black text-xs text-yellow-400">{waiverPct}%</span>
                    </div>
                  </div>

                  {/* Percentage Presets + Custom Input */}
                  <div className="grid grid-cols-6 gap-2 items-center">
                    {[0, 25, 50, 75, 100].map(pct => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() => handleWaiverChange(pct)}
                        className={`py-2 px-1 rounded-xl text-xs font-black transition-all ${
                          waiverPct === pct
                            ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/30 ring-2 ring-amber-400'
                            : 'bg-white/5 hover:bg-white/10 text-slate-300 border border-white/5'
                        }`}
                      >
                        {pct === 0 ? '0%' : pct === 100 ? '100%' : `${pct}%`}
                      </button>
                    ))}

                    {/* Custom Percentage Input */}
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        max="100"
                        placeholder="Custom"
                        value={customWaiverInput}
                        onChange={(e) => handleCustomWaiverChange(e.target.value)}
                        className="w-full bg-slate-900/90 border border-yellow-500/30 rounded-xl py-2 pl-2 pr-5 text-center text-xs font-mono font-black text-white focus:border-yellow-400 outline-none"
                      />
                      <span className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[10px] text-slate-500 pointer-events-none font-bold">%</span>
                    </div>
                  </div>

                  {/* Dynamic Calculation Breakdown */}
                  {totals.penaltyTotal > 0 && (
                    <div className="bg-black/30 rounded-xl p-2.5 border border-white/5 grid grid-cols-3 gap-2 text-center text-xs">
                      <div>
                        <p className="text-[10px] text-slate-400 font-medium">Original Late Fee</p>
                        <p className="font-mono font-bold text-slate-300 mt-0.5">₹{totals.penaltyTotal.toLocaleString()}</p>
                      </div>
                      <div>
                        <p className="text-[10px] text-emerald-400 font-medium">Waived ({waiverPct}%)</p>
                        <p className="font-mono font-bold text-emerald-400 mt-0.5">-₹{totals.waivedPenalty.toLocaleString()}</p>
                      </div>
                      <div>
                        <p className="text-[10px] text-yellow-400 font-medium">Net Late Fee Due</p>
                        <p className="font-mono font-bold text-white mt-0.5">₹{totals.netPenalty.toLocaleString()}</p>
                      </div>
                    </div>
                  )}
                </div>

                {/* Amount Paid Input & Target */}
                <div className="bg-slate-900/90 rounded-2xl p-5 border border-white/10 space-y-3">
                  {totals.partialPaidTotal > 0 && (
                    <div className="bg-black/30 rounded-xl p-2.5 border border-white/5 grid grid-cols-3 gap-2 text-center text-xs">
                      <div>
                        <p className="text-[10px] text-slate-400 font-medium">Scheduled Bill</p>
                        <p className="font-mono font-bold text-slate-300 mt-0.5">₹{totals.billTotal.toLocaleString()}</p>
                      </div>
                      <div>
                        <p className="text-[10px] text-emerald-400 font-medium">Partial Paid</p>
                        <p className="font-mono font-bold text-emerald-400 mt-0.5">-₹{totals.partialPaidTotal.toLocaleString()}</p>
                      </div>
                      <div>
                        <p className="text-[10px] text-amber-300 font-medium">Balance EMI</p>
                        <p className="font-mono font-bold text-white mt-0.5">₹{totals.emiTotal.toLocaleString()}</p>
                      </div>
                    </div>
                  )}
                  <div className="flex justify-between items-center text-xs">
                    <span className="text-slate-400 font-bold">Selected Target Dues:</span>
                    <span className="font-mono font-bold text-white text-sm">₹{targetTotal.toLocaleString()}</span>
                  </div>

                  <div>
                    <label className="block text-[10px] font-black uppercase text-amber-400 tracking-wider mb-1.5">
                      Amount Member is Paying Now:
                    </label>
                    <div className="relative">
                      <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400 font-bold text-lg">₹</span>
                      <input
                        type="number"
                        min="1"
                        placeholder="0"
                        value={amountPaid}
                        onChange={(e) => setAmountPaid(e.target.value)}
                        className="w-full bg-[#0a0f1c] border border-amber-500/30 text-white rounded-xl py-3.5 pl-9 pr-4 text-xl font-mono font-black focus:border-amber-500 outline-none"
                      />
                    </div>
                  </div>

                  {/* Waterfall Allocation Live Preview */}
                  {allocationPreview.length > 0 && (
                    <div className="pt-2 border-t border-white/5">
                      <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
                        Adjustment Split Preview:
                      </p>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        {allocationPreview.map((item, idx) => (
                          <div
                            key={idx}
                            className={`p-2 rounded-xl text-center text-xs border ${
                              item.isCleared
                                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                                : item.isPartial
                                ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
                                : 'bg-white/5 border-white/5 text-slate-500'
                            }`}
                          >
                            <p className="font-bold">W{item.weekNumber}</p>
                            <p className="text-[10px] font-mono">
                              {item.isCleared ? '✓ Cleared' : item.isPartial ? `Partial ₹${item.applied}` : 'Unpaid'}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Payment Mode & Remarks */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[10px] font-black text-slate-400 uppercase tracking-wider mb-1">
                      Payment Mode
                    </label>
                    <select
                      value={paymentMode}
                      onChange={(e) => setPaymentMode(e.target.value)}
                      className="w-full bg-slate-900 border border-white/10 text-white rounded-xl px-3 py-2 text-xs font-bold focus:ring-2 focus:ring-amber-500 outline-none"
                    >
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI / GPay / PhonePe</option>
                      <option value="Bank Transfer">Bank Transfer / NEFT</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-black text-slate-400 uppercase tracking-wider mb-1">
                      Remarks (Optional)
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Arrears full clear"
                      value={remarks}
                      onChange={(e) => setRemarks(e.target.value)}
                      className="w-full bg-slate-900 border border-white/10 text-white rounded-xl px-3 py-2 text-xs outline-none focus:border-amber-500"
                    />
                  </div>
                </div>

                {/* Submit Action Buttons */}
                <div className="pt-3 flex gap-3">
                  <button
                    onClick={handleCloseModal}
                    className="flex-1 py-3.5 rounded-xl border border-white/10 text-slate-400 hover:text-white text-xs font-bold uppercase tracking-wider transition-all"
                  >
                    Cancel
                  </button>
                  <button
                    disabled={isSubmitting || enteredNum <= 0}
                    onClick={handleSubmitSettlement}
                    className={`flex-[2] py-3.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all flex items-center justify-center gap-2 shadow-xl ${
                      !isSubmitting && enteredNum > 0
                        ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 active:scale-95 shadow-amber-500/20'
                        : 'bg-slate-800 text-slate-500 cursor-not-allowed'
                    }`}
                  >
                    {isSubmitting ? (
                      <span className="animate-spin rounded-full h-4 w-4 border-t-2 border-b-2 border-slate-950"></span>
                    ) : (
                      <>
                        <FaCheckCircle /> Confirm Settlement
                      </>
                    )}
                  </button>
                </div>
                </>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Notification Modal */}
      {/* Custom celebration modal notification */}
      <SuccessCelebrationModal
        notification={notification}
        onClose={() => setNotification(null)}
      />
    </div>
  );
}
