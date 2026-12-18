import { useState, useEffect } from 'react';
import { 
  FaUserCircle, FaHistory, FaUsers, FaArrowRight, FaArrowLeft, 
  FaPrint, FaCheckCircle, FaClock, FaRegCheckCircle, FaFingerprint,
  FaLock, FaCheck, FaTrophy, FaSearch
} from 'react-icons/fa';
import API_URL from '../apiConfig';

const formatIstDateTime = (isoStr) => {
  if (!isoStr) return null;
  const parsed = new Date(isoStr);
  if (Number.isNaN(parsed.getTime())) return null;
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

const toIstYmd = (isoStr) => {
  if (!isoStr) return null;
  const parsed = new Date(isoStr);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed);
};

export default function Dashboard() {
  const [centers, setCenters] = useState([]);
  const [centerSearch, setCenterSearch] = useState('');
  const [selectedCenter, setSelectedCenter] = useState(null);
  const [selectedMember, setSelectedMember] = useState(null);
  const [billData, setBillData] = useState({ schedules: [], members: [] });
  const [loading, setLoading] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [closedLoanIds, setClosedLoanIds] = useState(new Set()); // track CLOSED loans

  const apiUrl = API_URL;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const isSettledStatus = (s, loanStatus = null) => {
    if (typeof s === 'string') {
      return ['paid', 'received', 'verified', 'foreclosed'].includes(s.trim().toLowerCase());
    }
    const cleanStatus = String(s?.status || '').trim().toLowerCase();
    const cleanPlan = String(s?.plan_name || '').trim().toUpperCase();
    const isClosed = ['foreclosed', 'closed', 'settled', 'cancelled', 'rejected', 'archived'].includes(
      String(loanStatus || '').trim().toLowerCase()
    );
    if (cleanStatus === 'foreclosed' || cleanPlan.includes('SETTLED') || cleanPlan.includes('FORECLOSED') || isClosed) {
      return ['paid', 'received', 'verified', 'foreclosed'].includes(cleanStatus);
    }
    const amt = Number(s?.amount) || 0;
    const col = Number(s?.collected_amount) || 0;
    if (col > 0 && amt > 0 && col < amt) return false;
    return ['paid', 'received', 'verified'].includes(cleanStatus);
  };

  useEffect(() => {
    fetchCenters();
    const interval = setInterval(() => {
      fetchCenters();
    }, 10000);
    return () => clearInterval(interval);
  }, []);

  const fetchCenters = async () => {
    try {
      const staffId = localStorage.getItem('staffId');
      const res = await fetch(`${apiUrl}/api/centers?staffId=${staffId}&includeAll=true`);
      const data = await res.json();
      if (res.ok) setCenters(data);
    } catch (err) { console.error('Centers error:', err); }
  };

  const fetchBills = async (centerId) => {
    setLoading(true);
    try {
      const res = await fetch(`${apiUrl}/api/bills/${centerId}`);
      const data = await res.json();
      if (res.ok) {
        setBillData(data);
        setSelectedCenter(centers.find(c => c.id === centerId));
        setSelectedMember(null); // Reset member view when center changes
      }
    } catch (err) { console.error('Bills error:', err); }
    finally { setLoading(false); }
  };

  const handleRecordPayment = async (scheduleId) => {
    if (processing) return;
    setProcessing(true);
    try {
      const res = await fetch(`${apiUrl}/api/collections/${scheduleId}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}) // Backend will now default to full target
      });
      if (res.ok) {
        const responseData = await res.json();
        // Refresh data locally
        const updatedSchedules = billData.schedules.map(s => s.id === scheduleId ? {
          ...s,
          status: responseData.status || 'Paid',
          collected_amount: responseData.collected_amount ?? s.collected_amount
        } : s);
        setBillData(prev => ({
          ...prev,
          schedules: updatedSchedules
        }));
        // Notify sidebar to refresh stats
        window.dispatchEvent(new Event('collectionSubmitted'));

        // If loan is now CLOSED, mark it
        if (responseData.closedLoan) {
          setClosedLoanIds(prev => new Set([...prev, responseData.closedLoan.id]));
        }

        // Auto-go back to member list if today's bill for this member is now paid
        if (selectedMember) {
          const memberIdKey = String(selectedMember.id);
          const mSchedules = updatedSchedules.filter(s =>
            String(s.loan_id || s.member_id || '') === memberIdKey ||
            (s.member_name?.trim().toLowerCase() === selectedMember.member_name?.trim().toLowerCase())
          );
          const hasTodayPending = mSchedules.some(s => s.scheduled_date?.split('T')[0].split(' ')[0] === today && !isSettledStatus(s, selectedMember.status));
          if (!hasTodayPending) {
            setSelectedMember(null);
          }
        }
      }
    } catch (err) { 
      console.error('Payment error:', err); 
      alert('Error recording payment. Please try again.');
    } finally { setProcessing(false); }
  };

  // Group schedules by member_id or loan_id for better data access
  // We use a more robust approach: group by Name if IDs are inconsistent
  const memberSchedules = billData.schedules.reduce((acc, s) => {
    // We try to use ID as primary key, but we also store name-based keys for fallback
    const idKey = String(s.loan_id || s.member_id || "unknown");
    const nameKey = s.member_name ? `name_${s.member_name.trim().toLowerCase()}` : null;
    
    if (!acc[idKey]) acc[idKey] = [];
    acc[idKey].push(s);
    
    if (nameKey) {
      if (!acc[nameKey]) acc[nameKey] = [];
      acc[nameKey].push(s);
    }
    
    return acc;
  }, {});

  return (
    <div className="min-h-screen bg-[#0a0f1c] text-slate-200 pb-20">
      <main className="max-w-7xl mx-auto p-4 md:p-8">
        {/* Header */}
        <header className="flex justify-between items-center mb-8 bg-white/[0.02] p-6 rounded-3xl border border-white/5 backdrop-blur-md">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 bg-gradient-to-br from-blue-500 to-indigo-600 rounded-2xl flex items-center justify-center shadow-xl border border-white/10">
              <FaCheck className="text-white text-2xl" />
            </div>
            <div>
              <div className="flex items-center gap-3 mb-0.5">
                <p className="text-[10px] text-blue-400 font-black uppercase tracking-[0.2em]">Collection Terminal</p>
                <div className="flex items-center gap-1.5 px-2 py-0.5 bg-emerald-500/10 border border-emerald-500/20 rounded-full">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                  <span className="text-[8px] font-bold text-emerald-500 tracking-wider uppercase">LIVE</span>
                </div>
              </div>
              <h1 className="text-xl font-black text-white tracking-tight">RO Dashboard</h1>
            </div>
          </div>
          <button onClick={() => window.location.reload()} className="p-3 bg-white/5 rounded-2xl border border-white/5 hover:bg-white/10 transition-all">
            <FaHistory className="text-slate-400" />
          </button>
        </header>

        {/* Hierarchical View */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
          
          {/* STEP 1: Center Selection */}
          {!selectedCenter ? (
            <div className="lg:col-span-12 space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-2">
                <div className="flex items-center gap-3">
                  <div className="w-2 h-2 bg-blue-500 rounded-full animate-pulse-soft"></div>
                  <h2 className="text-sm font-black text-white uppercase tracking-widest">
                    1. Select Field Center ({centers.length})
                  </h2>
                </div>
                <div className="relative w-full sm:w-72">
                  <FaSearch className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-500" size={12} />
                  <input
                    type="text"
                    placeholder="Search center (e.g. PANANGUDI-08)..."
                    value={centerSearch}
                    onChange={(e) => setCenterSearch(e.target.value)}
                    className="w-full bg-slate-900 border border-white/10 text-white rounded-xl pl-9 pr-3 py-2.5 text-xs focus:ring-2 focus:ring-blue-500 outline-none"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                {centers
                  .filter(c => !centerSearch.trim() || String(c.name || '').toLowerCase().includes(centerSearch.trim().toLowerCase()))
                  .map(center => (
                  <button 
                    key={center.id}
                    onClick={() => fetchBills(center.id)}
                    className="group bg-slate-800/40 border border-white/5 p-8 rounded-[2.5rem] text-left transition-all hover:border-blue-500/50 hover:bg-blue-600/5 hover:-translate-y-1"
                  >
                    <div className="flex justify-between items-start mb-4">
                      <div className="w-12 h-12 bg-white/5 rounded-2xl flex items-center justify-center group-hover:bg-blue-500/10 group-hover:text-blue-400 transition-colors">
                        <FaUsers size={20} />
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap justify-end">
                        {center.hasTodaySchedule && (
                          <span className="px-2 py-0.5 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[9px] font-black uppercase">
                            Today
                          </span>
                        )}
                        {center.partialCount > 0 && (
                          <span className="px-2 py-0.5 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[9px] font-black uppercase">
                            {center.partialCount} Partial
                          </span>
                        )}
                        {center.fullPendingCount > 0 && (
                          <span className="px-2 py-0.5 rounded-lg bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[9px] font-black uppercase">
                            {center.fullPendingCount} Full Due
                          </span>
                        )}
                        <FaArrowRight className="text-slate-700 group-hover:text-blue-500 transform group-hover:translate-x-1 transition-all" />
                      </div>
                    </div>
                    <h3 className="text-2xl font-black text-white mb-1 group-hover:text-blue-400 transition-colors uppercase tracking-tight">{center.name}</h3>
                    <p className="text-[10px] text-slate-500 uppercase font-black tracking-widest">{center.meeting_day || 'Weekly Access'}</p>
                    <div className="text-[10px] text-blue-500/50 font-bold mt-2">ID: #{center.id}</div>
                  </button>
                ))}
                {centers.length === 0 && (
                   <div className="col-span-full py-20 text-center bg-white/[0.02] rounded-[2.5rem] border border-dashed border-white/5">
                      <p className="text-slate-500 font-bold uppercase tracking-widest">No active collections found</p>
                   </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* BACK BUTTON AND CONTEXT */}
              <div className="lg:col-span-12 flex items-center justify-between bg-white/[0.02] p-4 rounded-2xl border border-white/5">
                <div className="flex items-center gap-4">
                  <button 
                    onClick={() => { setSelectedCenter(null); setSelectedMember(null); }}
                    className="p-3 bg-white/5 hover:bg-white/10 rounded-xl text-slate-400 hover:text-white transition-all"
                  >
                    <FaArrowLeft size={16} />
                  </button>
                  <div>
                    <h2 className="font-black text-white tracking-tight">{selectedCenter.name}</h2>
                    <p className="text-[10px] font-bold text-blue-400 uppercase tracking-widest">Center ➔ {selectedMember ? selectedMember.member_name : 'Member List'}</p>
                  </div>
                </div>
                {selectedMember && (
                  <button onClick={() => setSelectedMember(null)} className="text-[10px] font-black uppercase text-indigo-400 border border-indigo-500/20 px-4 py-2 rounded-xl hover:bg-indigo-500/10 transition-all">
                    Back to Member List
                  </button>
                )}
              </div>

              {/* STEP 2: Members List OR STEP 3: Member Ledger */}
              <div className="lg:col-span-12">
                {!selectedMember ? (
                  <div className="space-y-6">
                    <div className="flex items-center gap-3">
                      <div className="w-2 h-2 bg-indigo-500 rounded-full animate-pulse-soft"></div>
                      <h3 className="text-xs font-black text-white uppercase tracking-widest">2. Select Member of {selectedCenter.name}</h3>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                      {billData.members.map(member => {
                        const mSchedules = memberSchedules[String(member.id)] || memberSchedules[`name_${member.member_name?.trim().toLowerCase()}`] || [];
                        // ✅ CLOSED = only when DB loan status is 'CLOSED' (all EMIs paid & verified by backend)
                        const isClosed = member.status === 'CLOSED' || closedLoanIds.has(member.id);
                        const partialScheds = mSchedules.filter(s => !isSettledStatus(s, member.status) && (String(s.status || '').trim().toLowerCase() === 'partial' || Number(s.collected_amount || 0) > 0));
                        const fullOverdueScheds = mSchedules.filter(s => {
                          const sDate = String(s.scheduled_date || '').split('T')[0].split(' ')[0];
                          const isPart = String(s.status || '').trim().toLowerCase() === 'partial' || Number(s.collected_amount || 0) > 0;
                          return !isSettledStatus(s, member.status) && !isPart && sDate && sDate <= today;
                        });
                        const partialPaidSum = partialScheds.reduce((sum, s) => sum + Number(s.collected_amount || 0), 0);
                        const partialDueSum = partialScheds.reduce((sum, s) => sum + Math.max(0, Number(s.amount || 0) - Number(s.collected_amount || 0)), 0);
                        const fullDueSum = fullOverdueScheds.reduce((sum, s) => sum + Math.max(0, Number(s.amount || 0)), 0);

                        return (
                          <button 
                            key={member.id}
                            onClick={() => !isClosed && setSelectedMember(member)}
                            className={`group border p-6 rounded-3xl text-left transition-all ${
                              isClosed
                                ? 'bg-yellow-500/5 border-yellow-500/20 cursor-default opacity-80'
                                : partialScheds.length > 0
                                ? 'bg-amber-500/5 border-amber-500/30 hover:border-amber-400/60 hover:bg-amber-500/10'
                                : fullOverdueScheds.length > 0
                                ? 'bg-rose-500/5 border-rose-500/30 hover:border-rose-400/60 hover:bg-rose-500/10'
                                : 'bg-slate-800/40 border-white/5 hover:border-indigo-500/50 hover:bg-indigo-600/5'
                            }`}
                          >
                            <div className="flex justify-between items-center mb-4">
                              <div className={`w-14 h-14 rounded-2xl flex items-center justify-center overflow-hidden border-2 shadow-xl transition-all ${
                                isClosed ? 'bg-yellow-900/30 border-yellow-500/30' : 'bg-slate-800 border-white/10 group-hover:border-indigo-500/50'
                              }`}>
                                {member.member_photo_url ? (
                                  <img src={member.member_photo_url} alt="Profile" className="w-full h-full object-cover" />
                                ) : (
                                  <FaUserCircle className={`text-3xl ${isClosed ? 'text-yellow-600' : 'text-slate-600'}`} />
                                )}
                              </div>
                              {/* Status Badge */}
                              {isClosed ? (
                                <div className="flex items-center gap-1.5 text-[10px] font-black text-yellow-400 uppercase bg-yellow-500/10 border border-yellow-500/20 px-3 py-1 rounded-lg">
                                  <FaTrophy size={10} /> CLOSED
                                </div>
                              ) : (partialScheds.length > 0 || fullOverdueScheds.length > 0) ? (
                                <div className="flex flex-wrap gap-1 justify-end">
                                  {partialScheds.length > 0 && (
                                    <div className="text-[10px] font-black text-amber-300 uppercase bg-amber-500/15 border border-amber-500/30 px-2.5 py-1 rounded-lg">
                                      Partial ({partialScheds.length})
                                    </div>
                                  )}
                                  {fullOverdueScheds.length > 0 && (
                                    <div className="text-[10px] font-black text-rose-300 uppercase bg-rose-500/15 border border-rose-500/30 px-2.5 py-1 rounded-lg">
                                      Full Due ({fullOverdueScheds.length})
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="text-[10px] font-black text-emerald-400 uppercase bg-emerald-500/10 px-2 py-1 rounded-lg">Active</div>
                              )}
                            </div>
                            <h4 className={`text-xl font-black tracking-tight uppercase transition-colors ${
                              isClosed ? 'text-yellow-200/80' : 'text-white group-hover:text-indigo-400'
                            }`}>{member.member_name}</h4>
                            <p className="text-[11px] text-slate-400 font-bold mt-1">Loan: ₹{Number(member.amount_sanctioned || 0).toLocaleString()}</p>
                            <div className="mt-4 flex justify-between items-center text-xs">
                              <span className="text-slate-500">Fixed Week:</span>
                              <span className="font-black text-white">₹{(mSchedules[0]?.amount || 0)}</span>
                            </div>
                            {!isClosed && (partialScheds.length > 0 || fullOverdueScheds.length > 0) && (
                              <div className="mt-2.5 pt-2.5 border-t border-amber-500/15 flex flex-wrap justify-between items-center gap-1 text-[11px] font-bold">
                                {partialScheds.length > 0 && (
                                  <span className="text-emerald-400">Paid: ₹{partialPaidSum.toLocaleString()} • <span className="text-amber-300">P.Bal: ₹{partialDueSum.toLocaleString()}</span></span>
                                )}
                                {fullOverdueScheds.length > 0 && (
                                  <span className="text-rose-300">Full Due: ₹{fullDueSum.toLocaleString()}</span>
                                )}
                              </div>
                            )}
                            {isClosed && (
                              <div className="mt-3 flex items-center gap-2 text-[10px] font-black text-yellow-500/70 uppercase tracking-widest">
                                <FaTrophy size={10} /> Loan Fully Repaid
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
                    {/* STEP 3: ALL WEEKS REPAYMENT CARD */}
                    <div className="bg-slate-800/40 border border-white/5 rounded-[2.5rem] p-8 md:p-10 shadow-2xl relative overflow-hidden">
                      <div className="absolute top-0 right-0 w-80 h-80 bg-indigo-500/5 blur-[120px] pointer-events-none"></div>
                      
                      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-6 mb-12">
                        <div>
                          <p className="text-[10px] text-indigo-400 font-black uppercase tracking-[0.2em] mb-2">3. Full Repayment Ledger (All Weeks)</p>
                          <h2 className="text-3xl font-black text-white tracking-tighter uppercase">{selectedMember.member_name}</h2>
                          <div className="flex items-center gap-4 mt-3">
                            <div className="px-4 py-1.5 bg-white/5 rounded-xl text-[10px] font-bold text-slate-400 uppercase border border-white/5">
                              Center: <span className="text-white">{selectedCenter.name}</span>
                            </div>
                            <div className="px-4 py-1.5 bg-indigo-500/10 rounded-xl text-[10px] font-bold text-indigo-400 uppercase border border-indigo-500/20">
                              Member No: <span className="text-white">{selectedMember.member_no || 'N/A'}</span>
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-col sm:flex-row items-center gap-4">
                          <button className="flex items-center gap-2 px-6 py-3 bg-white/5 hover:bg-white/10 rounded-2xl text-[10px] font-black uppercase text-slate-200 border border-white/5 transition-all">
                            <FaPrint /> Print Member Book
                          </button>
                        </div>
                      </div>

                      {/* Repayment Grid - ALL WEEKS (No date filter) */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-6">
                        {((memberSchedules[String(selectedMember.id)] || memberSchedules[`name_${selectedMember.member_name?.trim().toLowerCase()}`]) || [])
                          .map((week, idx) => {
                          const isSettled = isSettledStatus(week, selectedMember?.status);
                          const collectedAmt = Number(week.collected_amount || 0);
                          const isPartial = !isSettled && (String(week.status || '').trim().toLowerCase() === 'partial' || collectedAmt > 0);
                          const weekYmd = String(week.scheduled_date || '').split('T')[0].split(' ')[0];
                          const isOverdueFull = !isSettled && !isPartial && weekYmd && weekYmd <= today;
                          const emiBalance = Math.max(0, Number(week.amount || 0) - collectedAmt);
                          const paidToday = collectedAmt > 0 && toIstYmd(week.approved_at) === today;
                          const paidAtStr = formatIstDateTime(week.approved_at);
                          return (
                          <div key={week.id} className={`p-6 rounded-3xl border transition-all ${
                            isSettled
                              ? 'bg-emerald-500/5 border-emerald-500/30 ring-1 ring-emerald-500/20'
                              : isPartial
                              ? 'bg-amber-500/5 border-amber-500/40 ring-1 ring-amber-500/20'
                              : isOverdueFull
                              ? 'bg-rose-500/5 border-rose-500/30 ring-1 ring-rose-500/20'
                              : 'bg-[#0a0f1c] border-white/5 shadow-inner'
                          }`}>
                            <div className="flex justify-between items-start mb-4">
                              <div>
                                <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest mb-1">
                                  Week {week.week_number || idx + 1}
                                </p>
                                <p className="text-[10px] text-blue-400 font-medium font-mono">{week.scheduled_date}</p>
                              </div>
                              <div className="flex items-center gap-1.5 flex-wrap justify-end">
                                {paidToday && (
                                  <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[9px] font-black uppercase">
                                    Paid Today
                                  </span>
                                )}
                                {isSettled ? (
                                  <FaCheckCircle className="text-emerald-400 shadow-emerald-500/50" />
                                ) : isPartial ? (
                                  <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[9px] font-black uppercase">
                                    Partial
                                  </span>
                                ) : isOverdueFull ? (
                                  <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[9px] font-black uppercase">
                                    Full Pending
                                  </span>
                                ) : (
                                  <FaClock className="text-amber-500/40" />
                                )}
                              </div>
                            </div>
                            <div className="mb-6">
                              <p className="text-[10px] text-slate-500 uppercase font-black mb-1">
                                {isSettled ? 'Collected' : isPartial ? 'Partial Balance (EMI Only)' : 'Remaining Due'}
                              </p>
                              <h4 className="text-2xl font-black text-white tracking-tighter">
                                ₹{(isSettled ? (collectedAmt || Number(week.amount || 0)) : isPartial ? emiBalance : Number(week.amount || 0)).toLocaleString()}
                              </h4>
                              {isPartial && (
                                <div className="mt-1.5 flex items-center justify-between text-[10px] font-bold">
                                  <span className="text-slate-400">Bill: ₹{Number(week.amount || 0).toLocaleString()}</span>
                                  <span className="text-emerald-400">Paid: ₹{collectedAmt.toLocaleString()}</span>
                                </div>
                              )}
                              {paidAtStr && collectedAmt > 0 && (
                                <p className="text-[9px] text-emerald-300/80 font-mono mt-1">
                                  {paidAtStr}
                                </p>
                              )}
                            </div>
                            
                            {isSettled ? (
                              <button disabled className="w-full py-3 bg-slate-900 text-slate-500 rounded-2xl text-[10px] font-black uppercase border border-white/5 flex items-center justify-center gap-2 cursor-not-allowed pointer-events-none opacity-60">
                                <FaLock className="text-slate-600" /> {week.status === 'Received' ? 'RECEIVED' : 'LOCKED'}
                              </button>
                            ) : (
                              <button 
                                onClick={() => handleRecordPayment(week.id)}
                                disabled={processing}
                                className="w-full py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-2xl text-[10px] font-black uppercase shadow-lg shadow-indigo-600/20 transition-all flex items-center justify-center gap-2 active:scale-95"
                              >
                                {processing ? 'Wait...' : <><FaFingerprint /> {isPartial ? 'Clear Remaining' : 'Record Paid'}</>}
                              </button>
                            )}
                          </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </main>
    </div>
  );
}
