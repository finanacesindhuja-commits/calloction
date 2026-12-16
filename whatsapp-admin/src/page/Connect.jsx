import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  FaWhatsapp, FaQrcode, FaSyncAlt, FaCheckCircle, FaCloud,
  FaPaperPlane, FaSignOutAlt, FaExclamationTriangle, FaBell,
  FaReceipt, FaShieldAlt, FaCoins, FaHistory, FaArrowRight,
  FaServer, FaClock
} from 'react-icons/fa';
import API_URL from '../apiConfig';
import { useWhatsApp } from '../context/WhatsAppContext';
import sindhujaLogo from '../assets/sindhuja-logo.jpg';

const DEFAULT_TEST_MESSAGE = '🎉 Greetings! Sindhuja Finance WhatsApp receipt & reminder automation is active and connected.';

export default function Connect() {
  const navigate = useNavigate();
  const { waStatus, serverHealth, activity, fetchWaStatus, fetchActivity } = useWhatsApp();

  const [isResetting, setIsResetting] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [restoringCloud, setRestoringCloud] = useState(false);
  const [qrAgeSec, setQrAgeSec] = useState(0);

  // Test / quick message form
  const [testPhone, setTestPhone] = useState('');
  const [testMessage, setTestMessage] = useState(DEFAULT_TEST_MESSAGE);
  const [sendingTest, setSendingTest] = useState(false);
  const [testFeedback, setTestFeedback] = useState(null);
  const [actionBanner, setActionBanner] = useState(null);

  useEffect(() => {
    fetchActivity();
  }, [fetchActivity]);

  // Live ticker for QR age
  useEffect(() => {
    if (!waStatus.qrGeneratedAt) {
      setQrAgeSec(0);
      return;
    }
    const updateAge = () => {
      setQrAgeSec(Math.max(0, Math.floor((Date.now() - waStatus.qrGeneratedAt) / 1000)));
    };
    updateAge();
    const timer = setInterval(updateAge, 1000);
    return () => clearInterval(timer);
  }, [waStatus.qrGeneratedAt]);

  useEffect(() => {
    if (waStatus.isConnected || waStatus.status === 'SCAN_QR') {
      setIsResetting(false);
    }
  }, [waStatus.isConnected, waStatus.status]);

  const handleRefreshQR = async () => {
    if (isResetting) return;
    setIsResetting(true);
    setActionBanner(null);
    try {
      const res = await fetch(`${API_URL}/api/whatsapp/restart`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setActionBanner({ type: 'error', text: data.error || 'Failed to restart WhatsApp pairing' });
        setIsResetting(false);
      } else {
        setActionBanner({ type: 'info', text: 'Generating a fresh WhatsApp QR code... Please wait a few seconds.' });
        setTimeout(() => {
          fetchWaStatus();
        }, 1500);
      }
    } catch (err) {
      setActionBanner({ type: 'error', text: 'Network error while requesting fresh QR: ' + err.message });
      setIsResetting(false);
    }
  };

  const handleCloudBackup = async () => {
    if (backingUp) return;
    setBackingUp(true);
    setActionBanner(null);
    try {
      const res = await fetch(`${API_URL}/api/whatsapp/backup`, { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setActionBanner({
          type: 'success',
          text: `WhatsApp session backed up to Supabase Storage (${data.cloudBucket || 'whatsapp-auth'}). Render restarts/redeploys stay connected.`
        });
        fetchWaStatus();
      } else {
        setActionBanner({ type: 'error', text: data.error || 'Could not backup session right now.' });
      }
    } catch (err) {
      setActionBanner({ type: 'error', text: 'Network error backing up session: ' + err.message });
    } finally {
      setBackingUp(false);
    }
  };

  const handleRestoreCloud = async () => {
    if (restoringCloud) return;
    setRestoringCloud(true);
    setActionBanner(null);
    try {
      const res = await fetch(`${API_URL}/api/whatsapp/restore-cloud`, { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setActionBanner({
          type: 'success',
          text: 'Restored saved WhatsApp session from Supabase Storage! Reconnecting now...'
        });
        setTimeout(() => fetchWaStatus(), 1500);
      } else {
        setActionBanner({ type: 'error', text: data.message || data.error || 'No saved session found in Supabase Storage.' });
      }
    } catch (err) {
      setActionBanner({ type: 'error', text: 'Network error restoring session: ' + err.message });
    } finally {
      setRestoringCloud(false);
    }
  };

  const handleDisconnect = async () => {
    setConfirmDisconnect(false);
    setIsResetting(true);
    setActionBanner(null);
    try {
      const res = await fetch(`${API_URL}/api/whatsapp/logout`, { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setActionBanner({ type: 'success', text: 'WhatsApp session disconnected. A fresh QR code will appear shortly.' });
        setTimeout(() => fetchWaStatus(), 1200);
      } else {
        setActionBanner({ type: 'error', text: data.error || 'Failed to disconnect session' });
        setIsResetting(false);
      }
    } catch (err) {
      setActionBanner({ type: 'error', text: 'Network error disconnecting WhatsApp: ' + err.message });
      setIsResetting(false);
    }
  };

  const handleSendTest = async (e) => {
    e.preventDefault();
    const cleanPhone = testPhone.trim();
    if (!cleanPhone) {
      setTestFeedback({ type: 'error', text: 'Please enter a valid 10-digit mobile number.' });
      return;
    }

    setSendingTest(true);
    setTestFeedback(null);
    try {
      const res = await fetch(`${API_URL}/api/whatsapp/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: cleanPhone,
          message: testMessage.trim() || DEFAULT_TEST_MESSAGE
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setTestFeedback({
          type: 'success',
          text: `Message delivered to ${cleanPhone}${data.messageId ? ` (ID: ${data.messageId})` : ''}!`
        });
        fetchActivity();
      } else {
        setTestFeedback({ type: 'error', text: data.error || 'Failed to deliver test message.' });
      }
    } catch (err) {
      setTestFeedback({ type: 'error', text: 'Network error sending message: ' + err.message });
    } finally {
      setSendingTest(false);
    }
  };

  const automations = [
    {
      title: 'Collection Bills',
      desc: 'Auto-sends itemized EMI & Saving receipts with Sindhuja Finance logo on batch tally.',
      icon: <FaReceipt className="text-emerald-400" />
    },
    {
      title: 'Arrears Settlements',
      desc: 'Dispatches settlement summary with cleared weeks, waived penalty & remaining balance.',
      icon: <FaCoins className="text-amber-400" />
    },
    {
      title: 'Foreclosure NOC',
      desc: 'Automatically sends Loan Closure NOC when a member loan is closed in full.',
      icon: <FaShieldAlt className="text-blue-400" />
    },
    {
      title: 'Twice-Daily Reminders',
      desc: 'Sends overdue EMI & penalty reminders with RO contact number at configured IST slots.',
      icon: <FaBell className="text-indigo-400" />
    }
  ];

  const recentFeed = (activity.recentActivity || []).slice(0, 5);

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto pb-24 space-y-6">
      {/* Top Status & Quick Actions */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 text-xs font-bold uppercase tracking-wider mb-2">
            <FaWhatsapp /> Central WhatsApp Gateway
          </div>
          <h2 className="text-3xl md:text-4xl font-black text-white tracking-tight">
            WhatsApp Connection & Control
          </h2>
          <p className="text-slate-400 text-xs mt-1">
            Link the office WhatsApp number once here — all automatic receipts & payment reminders run from this connection.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            onClick={() => { fetchWaStatus(); fetchActivity(); }}
            className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-slate-200 flex items-center gap-2 transition-all"
          >
            <FaSyncAlt className="text-emerald-400" />
            Refresh Status
          </button>
          <button
            onClick={() => navigate('/reminders')}
            className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-black uppercase tracking-wider flex items-center gap-2 transition-all shadow-lg shadow-indigo-600/20"
          >
            <FaBell /> Open Reminders <FaArrowRight size={10} />
          </button>
        </div>
      </div>

      {/* Action Banner */}
      {actionBanner && (
        <div
          className={`p-4 rounded-2xl border flex items-center justify-between gap-3 text-xs font-bold ${
            actionBanner.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : actionBanner.type === 'error'
              ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
              : 'bg-blue-500/10 border-blue-500/30 text-blue-300'
          }`}
        >
          <span>{actionBanner.text}</span>
          <button onClick={() => setActionBanner(null)} className="text-slate-400 hover:text-white">
            Dismiss
          </button>
        </div>
      )}

      {/* Main Grid: Pairing / Connected Card + Quick Test Message */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Connection & QR Panel */}
        <div className="lg:col-span-7 bg-[#0f172a] border border-white/10 rounded-3xl p-6 md:p-8 shadow-2xl">
          {/* Status Pill */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-5 mb-6 border-b border-white/5">
            <div className="flex items-center gap-3">
              <div
                className={`w-11 h-11 rounded-2xl flex items-center justify-center text-xl border ${
                  waStatus.isConnected
                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400'
                    : waStatus.status === 'SCAN_QR'
                    ? 'bg-amber-500/15 border-amber-500/30 text-amber-400'
                    : 'bg-slate-800 border-white/10 text-slate-400'
                }`}
              >
                {waStatus.isConnected ? <FaCheckCircle /> : <FaQrcode />}
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                  Live Connection State
                </p>
                <p className="text-base font-black text-white">
                  {waStatus.isConnected
                    ? 'Connected & Active'
                    : waStatus.status === 'SCAN_QR'
                    ? 'QR Code Ready — Please Scan'
                    : isResetting
                    ? 'Generating Fresh QR Code...'
                    : waStatus.status || 'Connecting to WhatsApp...'}
                </p>
              </div>
            </div>

            <span
              className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-[11px] font-black uppercase tracking-wider border ${
                waStatus.isConnected
                  ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-400'
                  : waStatus.status === 'SCAN_QR'
                  ? 'bg-amber-500/10 border-amber-500/25 text-amber-400'
                  : 'bg-slate-800 border-white/10 text-slate-400'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  waStatus.isConnected
                    ? 'bg-emerald-400'
                    : waStatus.status === 'SCAN_QR'
                    ? 'bg-amber-400 animate-ping'
                    : 'bg-slate-400 animate-pulse'
                }`}
              />
              {waStatus.status || 'LOADING'}
            </span>
          </div>

          {/* State 1: Connected */}
          {waStatus.isConnected ? (
            <div className="space-y-6">
              <div className="bg-emerald-500/[0.06] border border-emerald-500/20 rounded-3xl p-6 text-center space-y-3">
                <div className="w-16 h-16 bg-emerald-500/20 text-emerald-400 rounded-2xl flex items-center justify-center mx-auto border border-emerald-500/30">
                  <FaWhatsapp className="text-3xl" />
                </div>
                <div>
                  <h3 className="text-xl font-black text-white">WhatsApp Connected Successfully</h3>
                  <p className="text-sm font-mono font-bold text-emerald-400 mt-1">
                    {waStatus.user?.phone ? `+${waStatus.user.phone}` : 'Linked Device'}
                    {waStatus.user?.name ? ` • ${waStatus.user.name}` : ''}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-[11px] font-bold">
                    <FaCloud /> Supabase Storage: {waStatus.cloudSynced ? 'Auto-Saved' : 'Syncing'} ({waStatus.cloudBucket || 'whatsapp-auth'})
                  </span>
                  {waStatus.lastCloudSyncAt && (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-sky-500/10 border border-sky-500/20 text-sky-300 text-[11px] font-mono">
                      Synced: {new Date(waStatus.lastCloudSyncAt).toLocaleTimeString()}
                    </span>
                  )}
                  {waStatus.waVersion && (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/5 border border-white/10 text-slate-300 text-[11px] font-mono">
                      WA Web v{waStatus.waVersion}
                    </span>
                  )}
                </div>
                <div className="pt-2">
                  <button
                    onClick={handleCloudBackup}
                    disabled={backingUp}
                    className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 text-[11px] font-bold transition-all disabled:opacity-50"
                  >
                    <FaCloud className={backingUp ? 'animate-pulse' : ''} />
                    {backingUp ? 'Backing up to Supabase...' : 'Sync Cloud Backup Now'}
                  </button>
                </div>
              </div>

              {/* Session Diagnostics & Controls */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <div className="bg-white/[0.03] border border-white/5 rounded-2xl p-3.5">
                  <p className="text-[10px] font-bold uppercase text-slate-400">Sent (Session)</p>
                  <p className="text-xl font-black font-mono text-emerald-400 mt-0.5">
                    {activity.stats?.sentTotal ?? 0}
                  </p>
                </div>
                <div className="bg-white/[0.03] border border-white/5 rounded-2xl p-3.5">
                  <p className="text-[10px] font-bold uppercase text-slate-400">Failed (Session)</p>
                  <p className="text-xl font-black font-mono text-rose-400 mt-0.5">
                    {activity.stats?.failedTotal ?? 0}
                  </p>
                </div>
                <div className="col-span-2 sm:col-span-1 bg-white/[0.03] border border-white/5 rounded-2xl p-3.5">
                  <p className="text-[10px] font-bold uppercase text-slate-400">Server Uptime</p>
                  <p className="text-xl font-black font-mono text-white mt-0.5">
                    {serverHealth.uptime !== null ? `${Math.floor(serverHealth.uptime / 60)}m` : '--'}
                  </p>
                </div>
              </div>

              {/* Disconnect / Relink Control */}
              <div className="pt-2 border-t border-white/5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs text-slate-400">
                  Need to switch the office WhatsApp number? Disconnect safely and scan a new QR code.
                </p>
                {!confirmDisconnect ? (
                  <button
                    onClick={() => setConfirmDisconnect(true)}
                    disabled={isResetting}
                    className="px-4 py-2.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-400 text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 shrink-0 transition-all"
                  >
                    <FaSignOutAlt /> Disconnect / Switch Number
                  </button>
                ) : (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={handleDisconnect}
                      className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-black uppercase"
                    >
                      Confirm Disconnect
                    </button>
                    <button
                      onClick={() => setConfirmDisconnect(false)}
                      className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-bold"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : waStatus.status === 'SCAN_QR' && waStatus.qrCode ? (
            /* State 2: QR Code Ready */
            <div className="text-center space-y-5">
              <div className="inline-block bg-white p-4 rounded-3xl shadow-2xl">
                <img
                  src={waStatus.qrCode}
                  alt="WhatsApp Pairing QR Code"
                  className="w-60 h-60 sm:w-64 sm:h-64 mx-auto"
                  style={{ imageRendering: 'pixelated' }}
                />
              </div>

              {waStatus.qrGeneratedAt && (
                <p className="text-xs font-mono text-emerald-400">
                  QR Refreshed {qrAgeSec}s ago (auto-updates when expired)
                </p>
              )}

              <div className="bg-slate-900/70 border border-white/5 rounded-2xl p-4 text-left max-w-md mx-auto">
                <p className="text-[11px] font-black uppercase tracking-wider text-emerald-400 mb-2">
                  How to Connect:
                </p>
                <ol className="text-xs text-slate-300 space-y-1.5 list-decimal list-inside leading-relaxed">
                  <li>Open <strong>WhatsApp</strong> on your office mobile phone.</li>
                  <li>Tap <strong>Menu (⋮)</strong> or <strong>Settings</strong> → <strong>Linked Devices</strong>.</li>
                  <li>Tap <strong>Link a Device</strong> and scan the QR code above.</li>
                </ol>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  onClick={handleRestoreCloud}
                  disabled={restoringCloud || isResetting}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-50 border border-sky-500/30 text-xs font-bold text-sky-300 transition-all"
                >
                  <FaCloud className={restoringCloud ? 'animate-pulse' : ''} />
                  {restoringCloud ? 'Restoring...' : 'Restore from Supabase'}
                </button>
                <button
                  onClick={handleRefreshQR}
                  disabled={isResetting}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-50 border border-white/10 text-xs font-bold text-slate-200 transition-all"
                >
                  <FaSyncAlt className={isResetting ? 'animate-spin text-emerald-400' : 'text-emerald-400'} />
                  Get Fresh QR Code
                </button>
              </div>
            </div>
          ) : (
            /* State 3: Initializing / Connecting / Disconnected */
            <div className="text-center py-10 space-y-4">
              <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-emerald-500 mx-auto" />
              <div>
                <p className="text-sm font-black text-white">
                  {isResetting
                    ? 'Resetting Session & Generating QR...'
                    : `Status: ${waStatus.status || 'CONNECTING'}`}
                </p>
                <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
                  {waStatus.lastError
                    ? `Diagnostic note: ${waStatus.lastError} — auto-recovering...`
                    : serverHealth.online
                    ? 'Waiting for WhatsApp Web QR code from server...'
                    : 'Waking up backend server (Render may take 20-40s if idle)...'}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  onClick={handleRestoreCloud}
                  disabled={restoringCloud || isResetting}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-50 border border-sky-500/30 text-xs font-bold text-sky-300 transition-all"
                >
                  <FaCloud className={restoringCloud ? 'animate-pulse' : ''} />
                  {restoringCloud ? 'Restoring...' : 'Restore from Supabase'}
                </button>
                <button
                  onClick={handleRefreshQR}
                  disabled={isResetting}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-black uppercase tracking-wider transition-all"
                >
                  <FaSyncAlt className={isResetting ? 'animate-spin' : ''} />
                  Force Fresh QR Code
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Right: Quick Test / Custom Message Card */}
        <div className="lg:col-span-5 space-y-6">
          <div className="bg-[#0f172a] border border-white/10 rounded-3xl p-6 shadow-2xl">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 text-emerald-400 flex items-center justify-center">
                <FaPaperPlane />
              </div>
              <div>
                <h3 className="text-base font-black text-white">Send Test / Quick Message</h3>
                <p className="text-[11px] text-slate-400">
                  Verify delivery or send a custom WhatsApp message with office logo
                </p>
              </div>
            </div>

            <form onSubmit={handleSendTest} className="space-y-4">
              <div className="flex items-center gap-3 bg-slate-900/70 border border-white/5 rounded-2xl p-3">
                <img
                  src={sindhujaLogo}
                  alt="Sindhuja Finance Logo"
                  className="w-16 h-9 rounded-lg object-cover border border-white/10 shrink-0"
                />
                <div className="min-w-0">
                  <p className="text-[11px] font-black text-emerald-400 uppercase tracking-wider">Branded Logo Active</p>
                  <p className="text-[11px] text-slate-400 truncate">Attached automatically to all outgoing WhatsApp messages</p>
                </div>
              </div>
              <div>
                <label className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
                  Recipient Mobile Number
                </label>
                <input
                  type="text"
                  value={testPhone}
                  onChange={(e) => setTestPhone(e.target.value)}
                  placeholder="10-digit mobile no (e.g. 9876543210)"
                  className="w-full bg-slate-900 border border-white/10 rounded-xl px-4 py-3 text-sm font-mono text-white placeholder-slate-500 outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
                  Message Text
                </label>
                <textarea
                  rows={4}
                  value={testMessage}
                  onChange={(e) => setTestMessage(e.target.value)}
                  className="w-full bg-slate-900 border border-white/10 rounded-xl px-4 py-3 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-emerald-500 resize-none"
                />
              </div>

              {testFeedback && (
                <div
                  className={`p-3 rounded-xl border text-xs font-bold flex items-start gap-2 ${
                    testFeedback.type === 'success'
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                  }`}
                >
                  {testFeedback.type === 'success' ? (
                    <FaCheckCircle className="mt-0.5 shrink-0" />
                  ) : (
                    <FaExclamationTriangle className="mt-0.5 shrink-0" />
                  )}
                  <span>{testFeedback.text}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={sendingTest || !waStatus.isConnected}
                className={`w-full py-3.5 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all ${
                  sendingTest || !waStatus.isConnected
                    ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                    : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg shadow-emerald-600/20 active:scale-95'
                }`}
              >
                <FaWhatsapp className="text-base" />
                {sendingTest
                  ? 'Sending...'
                  : waStatus.isConnected
                  ? 'Send WhatsApp Message'
                  : 'Connect WhatsApp First'}
              </button>
            </form>
          </div>

          {/* Recent Activity Snippet */}
          <div className="bg-[#0f172a] border border-white/10 rounded-3xl p-6 shadow-xl">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-black text-white flex items-center gap-2">
                <FaHistory className="text-sky-400" /> Recent Dispatches
              </h3>
              <button
                onClick={() => navigate('/logs')}
                className="text-[11px] font-bold text-emerald-400 hover:underline flex items-center gap-1"
              >
                View All <FaArrowRight size={9} />
              </button>
            </div>

            {recentFeed.length === 0 ? (
              <p className="text-xs text-slate-500 py-4 text-center">
                No WhatsApp dispatches recorded in this server session yet.
              </p>
            ) : (
              <div className="space-y-2">
                {recentFeed.map((item) => (
                  <div
                    key={item.id}
                    className="bg-slate-900/70 border border-white/5 rounded-xl p-3 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="px-1.5 py-0.5 rounded bg-white/5 text-[10px] font-bold text-slate-300">
                          {item.category}
                        </span>
                        {item.memberName && (
                          <span className="font-bold text-white truncate">{item.memberName}</span>
                        )}
                      </div>
                      <p className="text-[11px] font-mono text-slate-400 mt-0.5 truncate">
                        +{item.phone}
                      </p>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-black uppercase shrink-0 ${
                        item.success
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : 'bg-rose-500/15 text-rose-400'
                      }`}
                    >
                      {item.success ? 'Sent' : 'Failed'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Active Automation Pipelines */}
      <div className="bg-white/[0.02] border border-white/5 rounded-3xl p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-black text-white uppercase tracking-wider flex items-center gap-2">
            <FaServer className="text-emerald-400" /> Active WhatsApp Automation Pipelines
          </h3>
          <span className="text-[11px] text-slate-400 flex items-center gap-1">
            <FaClock /> Runs 24/7 on Render Cloud
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {automations.map((auto) => (
            <div
              key={auto.title}
              className="bg-slate-900/70 border border-white/5 rounded-2xl p-4 space-y-2"
            >
              <div className="flex items-center gap-2.5 text-sm font-black text-white">
                <span className="p-2 rounded-xl bg-white/5">{auto.icon}</span>
                {auto.title}
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">{auto.desc}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
