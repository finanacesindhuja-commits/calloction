import { useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  FaWhatsapp, FaBell, FaHistory, FaBars, FaTimes,
  FaQrcode, FaCloud, FaServer, FaCheckCircle
} from 'react-icons/fa';
import { useWhatsApp } from '../context/WhatsAppContext';
import sindhujaLogo from '../assets/sindhuja-logo.jpg';

export default function Layout({ children }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const { waStatus, serverHealth } = useWhatsApp();

  const navItems = [
    { name: 'Connection & QR', path: '/', icon: <FaQrcode /> },
    { name: 'Payment Reminders', path: '/reminders', icon: <FaBell /> },
    { name: 'Delivery & Logs', path: '/logs', icon: <FaHistory /> }
  ];

  const pageMeta = {
    '/': { title: 'WhatsApp Connection & QR', subtitle: 'Device Pairing, Cloud Session & Live Controls' },
    '/reminders': { title: 'Payment Reminders', subtitle: 'Twice-Daily IST Automation & Overdue Broadcast' },
    '/logs': { title: 'Delivery & Activity Logs', subtitle: 'Reminder History & Automated Receipt Feed' }
  };

  const currentMeta = pageMeta[location.pathname] || pageMeta['/'];
  const closeSidebar = () => setIsSidebarOpen(false);

  return (
    <div className="min-h-screen w-full flex bg-[#0a0f1c] text-slate-200">
      {/* Sidebar */}
      <aside
        className={`fixed top-0 left-0 h-full w-80 bg-[#0f172a] border-r border-white/5 z-50 transform transition-transform duration-300 ease-out shadow-2xl flex flex-col lg:translate-x-0 ${
          isSidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Brand Header */}
        <div className="p-6 border-b border-white/5">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-3">
              <div className="w-12 h-11 rounded-2xl overflow-hidden border border-emerald-500/30 shadow-lg shadow-emerald-500/15 shrink-0 bg-[#0b1f3a]">
                <img src={sindhujaLogo} alt="Sindhuja Finance" className="w-full h-full object-cover" />
              </div>
              <div>
                <h2 className="font-black text-white uppercase tracking-tight leading-none">
                  WhatsApp Admin
                </h2>
                <p className="text-[10px] text-emerald-400 font-bold uppercase tracking-[0.18em] mt-1">
                  Sindhuja Finance
                </p>
              </div>
            </div>
            <button
              onClick={closeSidebar}
              className="p-2.5 bg-white/5 rounded-xl hover:bg-red-500/10 hover:text-red-400 transition-all lg:hidden"
              aria-label="Close navigation"
            >
              <FaTimes />
            </button>
          </div>

          {/* Live Connection Status Card */}
          <div
            className={`rounded-2xl p-4 border transition-all ${
              waStatus.loading
                ? 'bg-slate-800/60 border-white/10'
                : waStatus.isConnected
                ? 'bg-emerald-500/10 border-emerald-500/25'
                : waStatus.status === 'SCAN_QR'
                ? 'bg-amber-500/10 border-amber-500/30'
                : 'bg-rose-500/10 border-rose-500/25'
            }`}
          >
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                Session Status
              </span>
              <span
                className={`w-2.5 h-2.5 rounded-full ${
                  waStatus.loading
                    ? 'bg-slate-500 animate-pulse'
                    : waStatus.isConnected
                    ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]'
                    : waStatus.status === 'SCAN_QR'
                    ? 'bg-amber-400 animate-ping'
                    : 'bg-rose-500 animate-pulse'
                }`}
              />
            </div>
            <p className="text-sm font-black text-white">
              {waStatus.loading
                ? 'Checking Server...'
                : waStatus.isConnected
                ? 'Connected & Active'
                : waStatus.status === 'SCAN_QR'
                ? 'QR Ready to Scan'
                : waStatus.status || 'Disconnected'}
            </p>
            <p className="text-[11px] font-mono text-slate-300/80 mt-0.5 truncate">
              {waStatus.isConnected && waStatus.user?.phone
                ? `+${waStatus.user.phone}${waStatus.user?.name ? ` (${waStatus.user.name})` : ''}`
                : 'Scan QR in Connection tab to link'}
            </p>
          </div>
        </div>

        {/* Navigation */}
        <nav className="p-6 space-y-2 flex-1 overflow-y-auto">
          <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest mb-3">
            Control Center
          </p>
          {navItems.map((item) => {
            const active = location.pathname === item.path;
            return (
              <button
                key={item.path}
                onClick={() => {
                  navigate(item.path);
                  closeSidebar();
                }}
                className={`w-full flex items-center gap-3.5 px-4 py-3.5 rounded-2xl text-sm font-bold transition-all ${
                  active
                    ? 'bg-emerald-600 text-white shadow-lg shadow-emerald-600/20'
                    : 'text-slate-400 hover:bg-white/5 hover:text-white'
                }`}
              >
                <span className="text-base">{item.icon}</span>
                <span>{item.name}</span>
              </button>
            );
          })}

          {/* Active Background Automations Info */}
          <div className="pt-6 mt-6 border-t border-white/5 space-y-2.5">
            <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">
              Linked Automations
            </p>
            <div className="bg-white/[0.02] border border-white/5 rounded-2xl p-3.5 space-y-2 text-[11px] text-slate-300">
              <div className="flex items-center gap-2">
                <FaCheckCircle className="text-emerald-400 shrink-0" />
                <span>Collection Auto-Bills (Logo)</span>
              </div>
              <div className="flex items-center gap-2">
                <FaCheckCircle className="text-emerald-400 shrink-0" />
                <span>Arrears Settlement Receipts</span>
              </div>
              <div className="flex items-center gap-2">
                <FaCheckCircle className="text-emerald-400 shrink-0" />
                <span>Foreclosure NOC Receipts</span>
              </div>
              <div className="flex items-center gap-2">
                <FaCheckCircle className="text-emerald-400 shrink-0" />
                <span>Saving Withdrawal Receipts</span>
              </div>
              <div className="flex items-center gap-2">
                <FaCheckCircle className="text-emerald-400 shrink-0" />
                <span>2x Daily Payment Reminders</span>
              </div>
            </div>
          </div>
        </nav>

        {/* Footer Server Status */}
        <div className="p-5 border-t border-white/5 space-y-2 text-[11px]">
          <div className="flex items-center justify-between bg-white/[0.03] border border-white/5 rounded-xl px-3.5 py-2.5">
            <span className="flex items-center gap-2 text-slate-400 font-semibold">
              <FaServer className={serverHealth.online ? 'text-emerald-400' : 'text-amber-400'} />
              Backend API
            </span>
            <span className={`font-black uppercase text-[10px] ${serverHealth.online ? 'text-emerald-400' : 'text-amber-400'}`}>
              {serverHealth.checking ? 'Waking...' : serverHealth.online ? 'Online' : 'Reconnecting'}
            </span>
          </div>
          <div className="flex items-center justify-between bg-white/[0.03] border border-white/5 rounded-xl px-3.5 py-2.5">
            <span className="flex items-center gap-2 text-slate-400 font-semibold">
              <FaCloud className={waStatus.cloudSynced ? 'text-sky-400' : 'text-slate-500'} />
              Cloud Session
            </span>
            <span className={`font-black uppercase text-[10px] ${waStatus.cloudSynced ? 'text-sky-400' : 'text-slate-500'}`}>
              {waStatus.cloudSynced ? 'Synced' : 'Pending'}
            </span>
          </div>
        </div>
      </aside>

      {/* Mobile Overlay */}
      {isSidebarOpen && (
        <div
          className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[45] lg:hidden"
          onClick={closeSidebar}
        />
      )}

      {/* Main Content */}
      <div className="flex-1 flex flex-col lg:ml-80 w-full overflow-x-hidden">
        {/* Top Header */}
        <header className="h-20 border-b border-white/5 px-4 sm:px-6 flex items-center justify-between sticky top-0 bg-[#0a0f1c]/90 backdrop-blur-xl z-40">
          <div className="flex items-center gap-3.5">
            <button
              onClick={() => setIsSidebarOpen(!isSidebarOpen)}
              className="p-3 bg-white/5 rounded-xl border border-white/5 hover:bg-white/10 transition-all lg:hidden"
              aria-label="Toggle navigation"
            >
              <FaBars className="text-emerald-400" />
            </button>
            <div>
              <h1 className="text-sm sm:text-base font-black text-white uppercase tracking-tight leading-none">
                {currentMeta.title}
              </h1>
              <p className="text-[10px] text-emerald-400 font-bold uppercase tracking-widest mt-1">
                {currentMeta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              onClick={() => navigate('/')}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-bold border transition-all ${
                waStatus.loading
                  ? 'bg-slate-800/60 border-slate-700 text-slate-400'
                  : waStatus.isConnected
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/20'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-400 hover:bg-rose-500/20 animate-pulse'
              }`}
            >
              <FaWhatsapp className="text-sm" />
              <span className="hidden sm:inline">
                {waStatus.loading
                  ? 'Checking...'
                  : waStatus.isConnected
                  ? `Connected ${waStatus.user?.phone ? `(+${waStatus.user.phone})` : ''}`
                  : waStatus.status === 'SCAN_QR'
                  ? 'Scan QR Now'
                  : 'Disconnected'}
              </span>
              <span
                className={`w-2 h-2 rounded-full ${
                  waStatus.loading
                    ? 'bg-slate-500'
                    : waStatus.isConnected
                    ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                    : 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.8)]'
                }`}
              />
            </button>
          </div>
        </header>

        <main className="flex-1 flex flex-col min-h-[calc(100vh-5rem)]">
          {children}
        </main>
      </div>
    </div>
  );
}
