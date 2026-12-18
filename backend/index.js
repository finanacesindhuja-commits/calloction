const express = require('express'); // Last Deploy: 2026-04-14
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const path = require('path');
const fs = require('fs');
const compression = require('compression');
const morgan = require('morgan');
const NodeCache = require('node-cache');
const cron = require('node-cron');
const axios = require('axios');
const whatsappService = require('./whatsappService');
const { createReminderService } = require('./reminderService');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const cache = new NodeCache({ stdTTL: 15 });
const cacheMiddleware = (duration = 15) => (req, res, next) => {
  if (req.method !== 'GET') return next();
  const key = req.originalUrl;
  const cachedResponse = cache.get(key);
  if (cachedResponse) return res.json(cachedResponse);
  res.sendResponse = res.json;
  res.json = (body) => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      cache.set(key, body, duration);
    }
    res.sendResponse(body);
  };
  next();
};

const activePromises = new Map();
async function coalesceRequest(key, fetchFunction) {
  if (activePromises.has(key)) {
    return activePromises.get(key);
  }
  const promise = fetchFunction().finally(() => {
    activePromises.delete(key);
  });
  activePromises.set(key, promise);
  return promise;
}

const app = express();
app.use(compression());
app.use(morgan('dev'));
const PORT = process.env.PORT || 5007;

// Android Capacitor apps send requests from these origins
const androidOrigins = [
  'capacitor://localhost',
  'https://localhost',
  'http://localhost',
];

const envOrigin = process.env.ALLOWED_ORIGIN || '';
const envOrigins = envOrigin && envOrigin !== '*'
  ? envOrigin.split(',').map(o => o.trim()).filter(Boolean)
  : [];

// Build allowed origins list
const allowedOrigins = [
  ...androidOrigins,
  ...envOrigins,
];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, Postman)
    if (!origin) return callback(null, true);
    // Allow if origin is in our list
    if (allowedOrigins.includes(origin)) return callback(null, true);
    // Allow if env is wildcard
    if (!envOrigin || envOrigin === '*') return callback(null, true);
    // Block unknown origins
    callback(new Error('CORS: Origin not allowed - ' + origin));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));
app.use(express.json({ limit: '50mb' }));

// Supabase Configuration
const supabaseUrl = process.env.SUPABASE_URL?.trim();
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const supabase = createClient(supabaseUrl, supabaseKey);

// Helper for Indian Standard Time (IST) Date YYYY-MM-DD
const getTodayIST = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

// Utility to calculate dynamic 20 Rs daily late penalty
const getPenalty = (scheduledDate, scheduleStatus) => {
  const cleanStatus = scheduleStatus ? String(scheduleStatus).trim() : '';
  if (cleanStatus === 'Paid' || cleanStatus === 'Verified' || cleanStatus === 'Received') return 0;
  const todayStr = getTodayIST();
  const todayObj = new Date(todayStr);
  const schedObj = new Date(String(scheduledDate || '').split('T')[0].split(' ')[0]);

  const diffTime = todayObj - schedObj;
  const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

  return diffDays > 0 ? diffDays * 20 : 0;
};

const reminderService = createReminderService({
  supabase,
  whatsappService,
  getTodayIST,
  getPenalty
});

// Google Sheets Sync Helper
async function syncToGoogleSheets(action, payload) {
  const url = process.env.GOOGLE_SHEET_WEBAPP_URL || 'https://script.google.com/macros/s/AKfycbwSah3tejW0xTkCIdKoPBllvan3dvzkxmA9Q3XdlcBWnd5TQa15AmU6_rPf7dW9qy0R/exec';
  if (!url) return { ok: false, error: 'Missing GOOGLE_SHEET_WEBAPP_URL' };
  try {
    const data = { action, ...payload };
    const response = await axios.post(url, data, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 60000
    });
    const resData = response.data;
    const isSuccess = typeof resData === 'object' && resData !== null && resData.status === 'success';
    if (!isSuccess) {
      const errMsg = typeof resData === 'string'
        ? 'Google Apps Script returned HTML/non-JSON response'
        : (resData?.message || 'Google Apps Script returned non-success status');
      console.error(`[Google Sheets Sync] ${action} Rejected:`, errMsg);
      return { ok: false, error: errMsg, data: resData };
    }
    console.log(`[Google Sheets Sync] ${action} Success:`, resData);
    return { ok: true, data: resData };
  } catch (error) {
    console.error(`[Google Sheets Sync] Error (${action}): ${error.message}`);
    return { ok: false, error: error.message };
  }
}

function removePaidFromGoogleSheets(scheduleIds, contextLabel = 'payment') {
  scheduleGoogleSheetsRefresh(`remove-${contextLabel}`, 8000);
  if (!Array.isArray(scheduleIds) || scheduleIds.length === 0) return;
  const uniqueIds = [...new Set(scheduleIds.filter(id => id !== null && id !== undefined && id !== ''))];
  if (uniqueIds.length === 0) return;
  const strIds = uniqueIds.map(id => String(id));
  const numIds = uniqueIds.map(id => Number(id)).filter(n => !Number.isNaN(n));
  const payload = {
    scheduleIds: [...strIds, ...numIds],
    scheduleId: strIds[0],
    ids: [...strIds, ...numIds]
  };

  syncToGoogleSheets('REMOVE_PAID', payload).then(res => {
    if (!res?.ok) {
      setTimeout(() => {
        syncToGoogleSheets('REMOVE_PAID', payload).catch(err =>
          console.error(`[Google Sheets] Retry ${contextLabel} remove error:`, err.message)
        );
      }, 3000);
    }
  }).catch(err => console.error(`[Google Sheets] Async ${contextLabel} remove error:`, err.message));
}

// Health Check (Keep-Alive Target)
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    whatsappStatus: whatsappService.getStatus().status,
    message: 'Collection Control Backend is online and awake!'
  });
});

// ============================================================
// WHATSAPP AUTOMATION ENDPOINTS
// ============================================================
app.get('/api/whatsapp/status', (req, res) => {
  res.json(whatsappService.getStatus());
});

app.get('/api/whatsapp/activity', (req, res) => {
  res.json(whatsappService.getActivity());
});

app.post('/api/whatsapp/backup', async (req, res) => {
  try {
    const saved = await whatsappService.saveSessionToSupabase({ updateBackup: true });
    res.json({
      success: Boolean(saved),
      ...whatsappService.getStatus()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/restore-cloud', async (req, res) => {
  try {
    const restored = await whatsappService.restoreFromCloud();
    res.json({
      success: Boolean(restored),
      message: restored ? 'Restored WhatsApp session from Supabase Storage' : 'No saved session found in Supabase Storage',
      ...whatsappService.getStatus()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/logout', async (req, res) => {
  try {
    await whatsappService.resetAuth(true, { clearCloud: true });
    res.json({ success: true, message: 'WhatsApp session reset' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/restart', async (req, res) => {
  try {
    await whatsappService.resetAuth(true, { clearCloud: true });
    res.json({ success: true, message: 'WhatsApp fresh pairing started' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/test', async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone) return res.status(400).json({ error: 'Phone number is required' });
    const result = await whatsappService.sendMessage(
      phone,
      message || 'Sindhuja Fin WhatsApp Test Message',
      { category: 'Test Message' }
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// PENDING PAYMENT REMINDER ENDPOINTS (Twice Daily + Manual)
// ============================================================
app.get('/api/reminders/overview', async (req, res) => {
  try {
    const { staffId, centerId, includeToday, onlyPartial } = req.query;
    const includeFlag = includeToday !== undefined ? includeToday === 'true' : null;
    const overview = await reminderService.getOverview({
      staffId: staffId || null,
      centerId: centerId || null,
      includeToday: includeFlag,
      onlyPartial: onlyPartial === 'true'
    });
    res.json(overview);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/reminders/status', (req, res) => {
  res.json({
    ...reminderService.progress,
    whatsappStatus: whatsappService.getStatus()
  });
});

app.get('/api/reminders/history', async (req, res) => {
  try {
    const days = Number(req.query.days) || 7;
    const history = await reminderService.getHistory(days);
    res.json({ history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/reminders/config', async (req, res) => {
  try {
    const { enabled, morningTime, eveningTime, catchUpWindowMinutes } = req.body || {};
    const config = await reminderService.updateConfig({
      enabled,
      morningTime,
      eveningTime,
      catchUpWindowMinutes
    });
    res.json({ success: true, config });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/reminders/run', async (req, res) => {
  try {
    const body = req.body || {};
    const slot = body.slot || req.query.slot || 'manual';
    const source = body.source || req.query.source || 'manual-api';
    const force = body.force === true || req.query.force === 'true';
    const staffId = body.staffId || req.query.staffId || null;
    const centerId = body.centerId || req.query.centerId || null;
    const includeToday = body.includeToday !== undefined
      ? Boolean(body.includeToday)
      : (req.query.includeToday !== undefined ? req.query.includeToday === 'true' : null);
    const onlyPartial = body.onlyPartial === true || req.query.onlyPartial === 'true';
    const asyncRun = body.async === true || req.query.async === 'true';

    const result = await reminderService.runReminderBatch({
      slot,
      source,
      force,
      staffId,
      centerId,
      includeToday,
      onlyPartial,
      asyncRun
    });

    const statusCode = result.async && result.started ? 202 : 200;
    res.status(statusCode).json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/reminders/send/:loanId', async (req, res) => {
  try {
    const { loanId } = req.params;
    const { source, includeToday } = req.body || {};
    const result = await reminderService.sendSingleMemberReminder(loanId, {
      source: source || 'manual-single',
      includeToday: includeToday !== undefined ? Boolean(includeToday) : true
    });
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Interactive Web Page to Scan QR Code & Connect WhatsApp
app.get('/whatsapp', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="ta">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sindhuja Fin - WhatsApp Automation Connect</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;700;800;900&display=swap" rel="stylesheet">
  <style>
    body { font-family: 'Plus Jakarta Sans', sans-serif; background-color: #0b0f19; color: #f8fafc; }
  </style>
</head>
<body class="min-h-screen flex items-center justify-center p-4">
  <div class="max-w-md w-full bg-slate-900/90 border border-white/10 rounded-3xl p-6 sm:p-8 backdrop-blur-xl shadow-2xl">
    <div class="text-center mb-6">
      <div class="inline-flex p-3 rounded-2xl bg-emerald-500/10 text-emerald-400 mb-3 border border-emerald-500/20">
        <svg class="w-8 h-8" fill="currentColor" viewBox="0 0 24 24"><path d="M12.031 6.172c-3.181 0-5.767 2.586-5.768 5.766-.001 1.298.38 2.27 1.019 3.287l-.582 2.128 2.182-.573c.978.58 1.911.928 3.145.929 3.178 0 5.767-2.587 5.768-5.766.001-3.187-2.575-5.771-5.764-5.771zm3.392 8.244c-.144.405-.837.774-1.17.824-.299.045-.677.063-1.092-.069-.252-.08-.575-.187-.988-.365-1.739-.751-2.874-2.502-2.961-2.617-.087-.116-.708-.94-.708-1.793s.448-1.273.607-1.446c.159-.173.346-.217.462-.217l.332.007c.106.005.249-.04.39.298.144.347.491 1.2.534 1.287.043.087.072.188.014.304-.058.116-.087.188-.173.289l-.26.304c-.087.086-.177.18-.076.354.101.174.449.741.964 1.201.662.591 1.221.774 1.394.86.174.086.275.072.376-.043.101-.116.433-.506.549-.68.116-.173.231-.144.39-.086s1.011.477 1.184.564.289.13.332.202c.043.073.043.419-.101.824z"/></svg>
      </div>
      <h1 class="text-2xl font-black tracking-tight text-white">Sindhuja Finance</h1>
      <p class="text-xs uppercase tracking-widest text-emerald-400 font-bold mt-1">WhatsApp Automation Connect</p>
    </div>

    <!-- Status Badge -->
    <div id="statusBadge" class="flex items-center justify-center gap-2 py-2 px-4 rounded-xl mb-6 bg-slate-800 text-slate-400 text-xs font-bold uppercase tracking-wider">
      <span class="w-2.5 h-2.5 rounded-full bg-slate-500 animate-pulse"></span>
      Checking connection...
    </div>

    <!-- QR Code Section -->
    <div id="qrSection" class="hidden text-center">
      <div class="bg-white p-4 rounded-2xl inline-block shadow-lg mb-3">
        <img id="qrImage" src="" alt="WhatsApp QR Code" class="w-64 h-64 mx-auto" style="image-rendering: pixelated;" />
      </div>
      <p id="qrTimestamp" class="text-[11px] text-emerald-400/80 font-mono mb-3"></p>
      <div class="bg-slate-800/60 rounded-2xl p-4 text-left border border-white/5 mb-4">
        <p class="text-xs font-bold text-emerald-400 uppercase tracking-wider mb-2">Connection Instructions:</p>
        <ol class="text-xs text-slate-300 space-y-1.5 list-decimal list-inside leading-relaxed">
          <li>Open <b>WhatsApp</b> on your mobile phone.</li>
          <li>Go to <b>Menu (⋮)</b> or <b>Settings</b> and tap <b>Linked Devices</b>.</li>
          <li>Tap <b>Link a Device</b>.</li>
          <li>Scan the <b>QR Code</b> above using your camera.</li>
        </ol>
      </div>
      <div class="mb-4">
        <button id="refreshQrBtn" onclick="refreshQR()" class="inline-flex items-center gap-2 px-4 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-bold rounded-xl border border-white/10 transition-all hover:border-emerald-500/50">
          <svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
          Get Fresh QR Code
        </button>
      </div>
      <p class="text-[11px] text-slate-500 animate-pulse">This page will automatically update once scanned...</p>
    </div>

    <!-- Connected Section -->
    <div id="connectedSection" class="hidden text-center py-4">
      <div class="w-16 h-16 bg-emerald-500/20 text-emerald-400 rounded-full flex items-center justify-center mx-auto mb-3 border border-emerald-500/30">
        <svg class="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"></path></svg>
      </div>
      <h3 class="text-lg font-bold text-white mb-1">WhatsApp Connected Successfully!</h3>
      <p id="connectedUser" class="text-xs text-emerald-400 font-mono font-bold mb-4">+91 XXXXXXXXXX</p>
      
      <div id="cloudBadge" class="inline-flex items-center gap-1.5 px-3 py-1 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-full text-[11px] font-semibold mb-5">
        <span>☁️</span> Supabase Cloud Session: Auto-Saved (Render restart safe)
      </div>

      <p class="text-xs text-slate-400 bg-slate-800/40 p-3 rounded-xl border border-white/5 mb-6 leading-relaxed">
        Automatic WhatsApp receipts are sent on collection submission, and pending payment reminders (with EMI, penalty &amp; RO contact) are sent twice daily.
      </p>

      <!-- Test Message Form -->
      <div class="bg-slate-800/50 rounded-2xl p-4 border border-white/5 text-left mb-4">
        <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Send Test Message (Phone Number):</label>
        <div class="flex gap-2">
          <input id="testPhone" type="text" placeholder="10 Digit Mobile No" class="flex-1 bg-slate-900 border border-white/10 text-white rounded-xl px-3 py-2 text-xs font-mono outline-none focus:border-emerald-500" />
          <button onclick="sendTestMessage()" class="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold px-4 py-2 rounded-xl transition-all">Send</button>
        </div>
        <p id="testResult" class="text-[11px] mt-2 hidden"></p>
      </div>

      <button onclick="logoutWhatsApp()" class="text-xs text-red-400 hover:text-red-300 font-bold tracking-wider uppercase underline transition-all">Disconnect / Link Another Number</button>
    </div>

    <!-- Loading Spinner -->
    <div id="loadingSection" class="text-center py-8">
      <div class="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-emerald-500 mx-auto mb-3"></div>
      <p id="loadingText" class="text-xs text-slate-300 font-semibold mb-1">Starting WhatsApp Engine...</p>
      <p id="loadingSubText" class="text-[11px] text-slate-500 mb-5">Generating QR Code, please wait a few seconds...</p>
      <button id="forceQrBtn" onclick="refreshQR()" class="inline-flex items-center gap-2 px-4 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-bold rounded-xl border border-white/10 transition-all hover:border-emerald-500/50">
        <svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
        Force Fresh QR Code
      </button>
    </div>
  </div>

  <script>
    let isResetting = false;

    async function checkStatus() {
      try {
        const res = await fetch('/api/whatsapp/status', { cache: 'no-store' });
        const data = await res.json();

        const badge = document.getElementById('statusBadge');
        const qrSection = document.getElementById('qrSection');
        const connectedSection = document.getElementById('connectedSection');
        const loadingSection = document.getElementById('loadingSection');

        if (data.isConnected) {
          isResetting = false;
          badge.className = 'flex items-center justify-center gap-2 py-2 px-4 rounded-xl mb-6 bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 text-xs font-bold uppercase tracking-wider';
          badge.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]"></span> Connected & Active';
          
          document.getElementById('connectedUser').textContent = (data.user?.phone ? '+' + data.user.phone : '') + (data.user?.name ? ' (' + data.user.name + ')' : '');
          
          qrSection.classList.add('hidden');
          loadingSection.classList.add('hidden');
          connectedSection.classList.remove('hidden');
        } else if (data.status === 'SCAN_QR' && data.qrCode) {
          isResetting = false;
          badge.className = 'flex items-center justify-center gap-2 py-2 px-4 rounded-xl mb-6 bg-yellow-500/10 text-yellow-400 border border-yellow-500/20 text-xs font-bold uppercase tracking-wider';
          badge.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-yellow-400 animate-ping"></span> QR Code Ready - Please Scan';

          const imgEl = document.getElementById('qrImage');
          if (imgEl.src !== data.qrCode) {
            imgEl.src = data.qrCode;
          }
          const tsEl = document.getElementById('qrTimestamp');
          if (data.qrGeneratedAt) {
            const ageSec = Math.max(0, Math.floor((Date.now() - data.qrGeneratedAt) / 1000));
            tsEl.textContent = 'QR Refreshed ' + ageSec + 's ago (Auto-updates if expired)';
          } else {
            tsEl.textContent = '';
          }
          connectedSection.classList.add('hidden');
          loadingSection.classList.add('hidden');
          qrSection.classList.remove('hidden');
        } else {
          badge.className = 'flex items-center justify-center gap-2 py-2 px-4 rounded-xl mb-6 bg-slate-800 text-slate-400 text-xs font-bold uppercase tracking-wider';
          badge.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-slate-500 animate-pulse"></span> ' + (isResetting ? 'Generating Fresh QR...' : 'Connecting to WhatsApp...');

          const loadingText = document.getElementById('loadingText');
          const loadingSubText = document.getElementById('loadingSubText');
          loadingText.textContent = isResetting ? 'Resetting Session & Creating QR...' : ('Status: ' + (data.status || 'CONNECTING'));
          loadingSubText.textContent = data.lastError ? ('Last note: ' + data.lastError + ' — auto-recovering...') : 'Waiting for WhatsApp QR Code...';

          qrSection.classList.add('hidden');
          connectedSection.classList.add('hidden');
          loadingSection.classList.remove('hidden');
        }
      } catch (err) {
        console.error('Status check error:', err);
      }
    }

    async function sendTestMessage() {
      const phone = document.getElementById('testPhone').value.trim();
      const resEl = document.getElementById('testResult');
      if (!phone) return alert('Please enter a valid phone number');
      resEl.className = 'text-[11px] mt-2 text-slate-400 block';
      resEl.textContent = 'Sending...';
      try {
        const res = await fetch('/api/whatsapp/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone, message: '🎉 Greetings! Sindhuja Finance WhatsApp receipt automation is now connected successfully.' })
        });
        const data = await res.json();
        if (data.success) {
          resEl.className = 'text-[11px] mt-2 text-emerald-400 block font-bold';
          resEl.textContent = '✅ Test message delivered successfully!';
        } else {
          resEl.className = 'text-[11px] mt-2 text-red-400 block';
          resEl.textContent = '❌ Failed to send: ' + (data.error || 'Unknown error');
        }
      } catch (e) {
        resEl.className = 'text-[11px] mt-2 text-red-400 block';
        resEl.textContent = '❌ Error: ' + e.message;
      }
    }

    async function refreshQR() {
      if (isResetting) return;
      isResetting = true;
      const btn1 = document.getElementById('refreshQrBtn');
      const btn2 = document.getElementById('forceQrBtn');
      if (btn1) btn1.disabled = true;
      if (btn2) btn2.disabled = true;

      const badge = document.getElementById('statusBadge');
      badge.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-yellow-400 animate-spin"></span> Generating Fresh QR Code...';
      try {
        await fetch('/api/whatsapp/restart', { method: 'POST' });
      } catch (e) {
        console.error(e);
      } finally {
        setTimeout(() => {
          if (btn1) btn1.disabled = false;
          if (btn2) btn2.disabled = false;
          checkStatus();
        }, 1500);
      }
    }

    async function logoutWhatsApp() {
      if (!confirm('Do you want to disconnect WhatsApp session?')) return;
      await fetch('/api/whatsapp/logout', { method: 'POST' });
      location.reload();
    }

    setInterval(checkStatus, 2000);
    checkStatus();
  </script>
</body>
</html>`);
});

// ============================================================
// CENTRAL EMI STRUCTURE — Single source of truth for all loan amounts
// Any change to EMI structure must be made HERE only.
// ============================================================
const EMI_STRUCTURES = {
  10000: { 1:1100, 2:1100, 3:1100, 4:1100, 5:1080, 6:1080, 7:1080, 8:1080, 9:1070, 10:1070, 11:1070, 12:1070 },
  11000: { 1:1050, 2:1050, 3:1050, 4:1050, 5:1020, 6:1020, 7:1020, 8:1020, 9:980, 10:980, 11:980, 12:980, 13:950, 14:950, 15:950, 16:950 },
  12000: { 1:1050, 2:1050, 3:1050, 4:1050, 5:1020, 6:1020, 7:1020, 8:1020, 9:980, 10:980, 11:980, 12:980, 13:950, 14:950, 15:950, 16:950 },
  13000: { 1:1050, 2:1050, 3:1050, 4:1050, 5:1020, 6:1020, 7:1020, 8:1020, 9:990, 10:990, 11:990, 12:990, 13:970, 14:970, 15:970, 16:970, 17:940, 18:940 },
  15000: { 1:1000, 2:1000, 3:1000, 4:1000, 5:980, 6:980, 7:980, 8:980, 9:960, 10:960, 11:960, 12:960, 13:940, 14:940, 15:940, 16:940, 17:920, 18:920, 19:920, 20:920, 21:900, 22:900 }
};

const getEMIAmount = (amountSanctioned, weekNumber) => {
  const structure = EMI_STRUCTURES[amountSanctioned];
  if (!structure) return null;
  return structure[weekNumber] || null;
};

// ============================================================
// MEMBER SAVINGS HELPERS (WEEKLY_SAVING / WITHDRAWAL / STP)
// Rule: Partial payments cover EMI (+ penalty) first; remaining
// excess up to saving_amount is credited as WEEKLY_SAVING.
// Unique constraint on member_savings.schedule_id is respected.
// ============================================================
const getScheduleSplit = (schedule) => {
  const totalBill = Number(schedule.amount) || 0;
  const savingAmount = Number(schedule.saving_amount) || 0;
  const emiAmount = (schedule.emi_amount !== null && schedule.emi_amount !== undefined && Number(schedule.emi_amount) > 0)
    ? Number(schedule.emi_amount)
    : Math.max(0, totalBill - savingAmount);
  return { emiAmount, savingAmount, totalBill };
};

async function recalculateLoanTotalSaving(loanId) {
  if (!loanId) return { balance: 0, weeklyTotal: 0, withdrawalTotal: 0 };
  const { data: rows, error } = await supabase
    .from('member_savings')
    .select('transaction_type, amount')
    .eq('loan_id', loanId);

  if (error) {
    console.error('[Savings] Recalc error:', error.message);
    return { balance: 0, weeklyTotal: 0, withdrawalTotal: 0 };
  }

  let weeklyTotal = 0;
  let withdrawalTotal = 0;
  (rows || []).forEach(r => {
    const amt = Number(r.amount) || 0;
    if (r.transaction_type === 'WEEKLY_SAVING') weeklyTotal += amt;
    else if (r.transaction_type === 'WITHDRAWAL') withdrawalTotal += amt;
  });

  const balance = Math.max(0, weeklyTotal - withdrawalTotal);
  await supabase.from('loans').update({ total_saving: balance }).eq('id', loanId);
  return { balance, weeklyTotal, withdrawalTotal };
}

async function syncScheduleSaving(schedule, totalCollectedOnSchedule, penalty = 0, createdBy = 'Collection RO') {
  try {
    if (!schedule || !schedule.id || !schedule.loan_id) return 0;
    const { emiAmount, savingAmount } = getScheduleSplit(schedule);
    if (savingAmount <= 0) return 0;

    // Priority rule: EMI (+ penalty) first, balance up to savingAmount goes to WEEKLY_SAVING
    const emiPlusPenalty = emiAmount + Math.max(0, Number(penalty) || 0);
    const eligibleSaving = Math.min(savingAmount, Math.max(0, Number(totalCollectedOnSchedule || 0) - emiPlusPenalty));

    // Check existing WEEKLY_SAVING entry for this unique schedule_id
    const { data: existing } = await supabase
      .from('member_savings')
      .select('id, amount, transaction_type')
      .eq('schedule_id', schedule.id)
      .maybeSingle();

    if (existing) {
      // Never downgrade an already credited amount (e.g. if Manager Control credited it)
      const prevAmt = Number(existing.amount) || 0;
      if (eligibleSaving > prevAmt && existing.transaction_type === 'WEEKLY_SAVING') {
        await supabase
          .from('member_savings')
          .update({
            amount: eligibleSaving,
            notes: `Week ${schedule.week_number || '-'} saving updated (₹${emiAmount} EMI + ₹${eligibleSaving} Saving)`
          })
          .eq('id', existing.id);
        await recalculateLoanTotalSaving(schedule.loan_id);
        return eligibleSaving;
      }
      return prevAmt;
    }

    if (eligibleSaving <= 0) return 0;

    const { error: insertErr } = await supabase
      .from('member_savings')
      .insert([{
        loan_id: schedule.loan_id,
        member_id: schedule.member_id || null,
        member_name: schedule.member_name || '',
        center_id: schedule.center_id || null,
        center_name: schedule.center_name || '',
        schedule_id: schedule.id,
        week_number: schedule.week_number || null,
        transaction_type: 'WEEKLY_SAVING',
        amount: eligibleSaving,
        notes: `Week ${schedule.week_number || '-'} collection saving (₹${emiAmount} EMI + ₹${eligibleSaving} Saving)`,
        created_by: createdBy || 'Collection RO'
      }]);

    // Handle race condition on unique schedule_id gracefully
    if (insertErr && insertErr.code === '23505') {
      const { data: raceRow } = await supabase
        .from('member_savings')
        .select('id, amount, transaction_type')
        .eq('schedule_id', schedule.id)
        .maybeSingle();
      if (raceRow && eligibleSaving > (Number(raceRow.amount) || 0) && raceRow.transaction_type === 'WEEKLY_SAVING') {
        await supabase.from('member_savings').update({ amount: eligibleSaving }).eq('id', raceRow.id);
      }
    } else if (insertErr) {
      console.error('[Savings] Insert error:', insertErr.message);
      return 0;
    }

    await recalculateLoanTotalSaving(schedule.loan_id);
    return eligibleSaving;
  } catch (err) {
    console.error('[Savings] Sync error:', err.message);
    return 0;
  }
}

// ============================================================
// FORECLOSURE SPLIT & AUDIT STORAGE HELPERS
// Rule: Foreclosure settles EMI (+ penalty) ONLY — future uncollected
// saving_amount is NEVER charged and NEVER credited as WEEKLY_SAVING.
// ============================================================
const FORECLOSURE_BUCKET = 'loan-foreclosures';
const FORECLOSURE_STORAGE_PATH = 'records.json';

// Shared helpers to distinguish truly settled schedules from active short-paid Partial schedules
const isLoanClosedStatus = (loanStatus) =>
  ['foreclosed', 'closed', 'settled', 'cancelled', 'rejected', 'archived'].includes(
    String(loanStatus || '').trim().toLowerCase()
  );

const isScheduleEffectivelySettled = (schedule, loanStatus = null) => {
  const cleanStatus = String(schedule?.status || '').trim().toLowerCase();
  const cleanPlan = String(schedule?.plan_name || '').trim().toUpperCase();
  if (cleanStatus === 'foreclosed' || cleanPlan.includes('SETTLED') || cleanPlan.includes('FORECLOSED') || isLoanClosedStatus(loanStatus)) {
    return ['paid', 'received', 'verified', 'foreclosed'].includes(cleanStatus);
  }
  const billAmt = Number(schedule?.amount) || 0;
  const collectedAmt = Number(schedule?.collected_amount) || 0;
  // Even if Manager marked cash 'Received' / 'Paid', any short-payment (< bill) remains an open Partial balance
  if (collectedAmt > 0 && billAmt > 0 && collectedAmt < billAmt) {
    return false;
  }
  return ['paid', 'received', 'verified'].includes(cleanStatus);
};

const isSchedulePartialRow = (schedule, loanStatus = null) => {
  if (isScheduleEffectivelySettled(schedule, loanStatus)) return false;
  const cleanStatus = String(schedule?.status || '').trim().toLowerCase();
  const billAmt = Number(schedule?.amount) || 0;
  const collectedAmt = Number(schedule?.collected_amount) || 0;
  return cleanStatus === 'partial' || (collectedAmt > 0 && billAmt > 0 && collectedAmt < billAmt) || collectedAmt > 0;
};

const getPenaltyForSchedule = (schedule, loanStatus = null) => {
  if (isScheduleEffectivelySettled(schedule, loanStatus)) return 0;
  // Calculate late fee dynamically for any unsettled (Pending, Partial, or Received short-paid) schedule
  return getPenalty(schedule?.scheduled_date, 'Pending');
};

const isScheduleSettledStatus = (status) =>
  ['paid', 'received', 'verified', 'foreclosed'].includes(String(status || '').trim().toLowerCase());

const toISTDateString = (isoOrDate) => {
  if (!isoOrDate) return null;
  const parsed = new Date(isoOrDate);
  if (Number.isNaN(parsed.getTime())) {
    return String(isoOrDate).split('T')[0].split(' ')[0] || null;
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed);
};

const getForeclosureScheduleSplit = (schedule, loan = null) => {
  const totalBill = Number(schedule?.amount) || 0;
  const hasExplicitSaving = schedule?.saving_amount !== null && schedule?.saving_amount !== undefined && Number(schedule.saving_amount) > 0;
  const hasExplicitEmi = schedule?.emi_amount !== null && schedule?.emi_amount !== undefined && Number(schedule.emi_amount) > 0;
  const isLoanSaving = Boolean(loan?.is_saving_plan) ||
    String(loan?.scheme_name || '').toLowerCase().includes('saving') ||
    String(schedule?.plan_name || '').toLowerCase().includes('saving');

  let savingAmount = hasExplicitSaving ? Number(schedule.saving_amount) : 0;
  if (!hasExplicitSaving && !hasExplicitEmi && isLoanSaving && (Number(loan?.saving_per_week) || 0) > 0) {
    savingAmount = Math.min(totalBill, Number(loan.saving_per_week) || 0);
  }

  const emiAmount = hasExplicitEmi
    ? Number(schedule.emi_amount)
    : Math.max(0, totalBill - savingAmount);

  return { emiAmount, savingAmount, totalBill };
};

const calculateForeclosureBreakdown = (rawSchedules, loan = null) => {
  let totalCollected = 0;
  let remainingEMISum = 0;
  let excludedSavingSum = 0;
  let totalPenalty = 0;
  const unpaidItems = [];

  const schedules = (rawSchedules || []).map(s => {
    const rawPenalty = getPenaltyForSchedule(s, loan?.status);
    const { emiAmount, savingAmount } = getForeclosureScheduleSplit(s, loan);
    const collected = Number(s.collected_amount) || 0;
    const isPaid = isScheduleEffectivelySettled(s, loan?.status);

    totalCollected += collected;

    // EMI (+ penalty) first; any remaining collected covers prior partial saving,
    // and uncollected future saving_amount is NEVER charged on foreclosure.
    const emiPlusPenaltyTarget = emiAmount + rawPenalty;
    const emiAndPenaltyCollected = Math.min(collected, emiPlusPenaltyTarget);
    const emiAndPenaltyDue = isPaid ? 0 : Math.max(0, emiPlusPenaltyTarget - emiAndPenaltyCollected);
    const priorEmiCollected = Math.min(emiAmount, collected);
    const remEMI = isPaid ? 0 : Math.max(0, emiAmount - priorEmiCollected);
    const penaltyDue = isPaid ? 0 : Math.max(0, emiAndPenaltyDue - remEMI);
    const priorSavingCollected = Math.max(0, Math.min(savingAmount, collected - emiPlusPenaltyTarget));
    const remSavingExcluded = isPaid ? 0 : Math.max(0, savingAmount - priorSavingCollected);

    if (!isPaid) {
      remainingEMISum += remEMI;
      excludedSavingSum += remSavingExcluded;
      totalPenalty += penaltyDue;
      unpaidItems.push({
        schedule: s,
        alreadyCollected: collected,
        priorEmiCollected,
        priorSavingCollected,
        remEMI,
        penalty: penaltyDue,
        weight: emiAndPenaltyDue
      });
    }

    return {
      ...s,
      emi_amount: emiAmount,
      saving_amount: savingAmount,
      penalty: penaltyDue,
      fullAmount: emiAmount + penaltyDue,
      collected,
      remEMI,
      remSavingExcluded,
      due: emiAndPenaltyDue
    };
  });

  const totalWeeks = schedules.length;
  const paidWeeks = totalWeeks - unpaidItems.length;
  const pendingWeeks = unpaidItems.length;
  const grossSettlementAmount = remainingEMISum + totalPenalty;

  return {
    schedules,
    unpaidItems,
    summary: {
      totalWeeks,
      paidWeeks,
      pendingWeeks,
      totalCollected,
      remainingEMISum,
      excludedSavingSum,
      totalPenalty,
      grossSettlementAmount
    }
  };
};

const isMissingTableError = (error) => {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return code === '42P01' || code === 'PGRST205' || msg.includes('loan_foreclosures') || msg.includes('does not exist') || msg.includes('could not find the table');
};

async function ensureForeclosureBucket() {
  try {
    const { data: buckets, error } = await supabase.storage.listBuckets();
    if (!error && !buckets?.some(b => b.name === FORECLOSURE_BUCKET)) {
      await supabase.storage.createBucket(FORECLOSURE_BUCKET, { public: false });
    }
    return true;
  } catch (err) {
    console.warn('[Foreclosure] Storage bucket check warning:', err.message);
    return false;
  }
}

async function readStorageForeclosures() {
  try {
    await ensureForeclosureBucket();
    const { data, error } = await supabase.storage
      .from(FORECLOSURE_BUCKET)
      .download(FORECLOSURE_STORAGE_PATH);
    if (data && !error) {
      const text = Buffer.from(await data.arrayBuffer()).toString('utf8');
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (_) {}
  return [];
}

async function writeStorageForeclosures(records) {
  try {
    await ensureForeclosureBucket();
    const body = Buffer.from(JSON.stringify(records, null, 2), 'utf8');
    const { error } = await supabase.storage
      .from(FORECLOSURE_BUCKET)
      .upload(FORECLOSURE_STORAGE_PATH, body, {
        contentType: 'application/json',
        upsert: true
      });
    if (error) {
      console.warn('[Foreclosure] Storage write warning:', error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('[Foreclosure] Storage write error:', err.message);
    return false;
  }
}

async function saveForeclosureRecord(record) {
  // Always persist in Supabase Storage so zero data is lost even before SQL migration
  const existingList = await readStorageForeclosures();
  const idx = existingList.findIndex(r => Number(r.loan_id) === Number(record.loan_id));
  if (idx >= 0) {
    existingList[idx] = { ...existingList[idx], ...record };
  } else {
    existingList.unshift(record);
  }
  existingList.sort((a, b) => new Date(b.foreclosed_at || b.created_at || 0) - new Date(a.foreclosed_at || a.created_at || 0));
  const storageSaved = await writeStorageForeclosures(existingList);

  let tableSaved = false;
  let dbRecord = null;
  try {
    const { data, error } = await supabase
      .from('loan_foreclosures')
      .upsert([record], { onConflict: 'loan_id' })
      .select()
      .single();
    if (!error && data) {
      tableSaved = true;
      dbRecord = data;
    } else if (error && !isMissingTableError(error)) {
      console.error('[Foreclosure] Table upsert warning:', error.message);
    }
  } catch (err) {
    console.warn('[Foreclosure] Table save skipped:', err.message);
  }

  return { tableSaved, storageSaved, record: dbRecord || record };
}

async function listForeclosureRecords() {
  const storageRecords = await readStorageForeclosures();
  try {
    const { data: tableRecords, error } = await supabase
      .from('loan_foreclosures')
      .select('*')
      .order('foreclosed_at', { ascending: false });

    if (!error && Array.isArray(tableRecords)) {
      // Auto-backfill any Storage records missing from SQL table (e.g. created before migration)
      const existingLoanIds = new Set(tableRecords.map(r => Number(r.loan_id)));
      const missingInTable = storageRecords.filter(r => !existingLoanIds.has(Number(r.loan_id)));
      if (missingInTable.length > 0) {
        const { data: synced, error: syncErr } = await supabase
          .from('loan_foreclosures')
          .upsert(missingInTable, { onConflict: 'loan_id' })
          .select();
        if (!syncErr && Array.isArray(synced)) {
          return [...tableRecords, ...synced].sort(
            (a, b) => new Date(b.foreclosed_at || b.created_at || 0) - new Date(a.foreclosed_at || a.created_at || 0)
          );
        }
      }
      return tableRecords;
    }
  } catch (_) {}

  return storageRecords;
}

// ============================================================
// AUTO-HEAL: Silently fix null loan_ids + wrong amounts for a center
// Preserves Saving Plan amounts (emi_amount + saving_amount) & foreclosed loans untouched!
// ============================================================
async function healCenterSchedules(centerId) {
  const { data: loans } = await supabase
    .from('loans')
    .select('id, member_name, amount_sanctioned, member_id, status, is_saving_plan, saving_per_week, scheme_name')
    .eq('center_id', centerId);
  if (!loans || loans.length === 0) return 0;

  const loanByName = {};
  const loanById = {};
  loans.forEach(l => {
    loanByName[l.member_name?.trim()?.toLowerCase()] = l;
    loanById[l.id] = l;
  });

  const { data: schedules } = await supabase.from('collection_schedules').select('*').eq('center_id', centerId);
  if (!schedules || schedules.length === 0) return 0;

  let fixedCount = 0;
  for (const s of schedules) {
    const updates = {};
    let loan = s.loan_id ? loanById[s.loan_id] : null;

    if (!s.loan_id) {
      const matched = loanByName[s.member_name?.trim()?.toLowerCase()];
      if (matched) {
        updates.loan_id = matched.id;
        updates.member_id = matched.member_id;
        loan = matched;
      }
    }

    // Protect Closed/Foreclosed loans and Saving Plan loans from being overwritten with non-saving EMI table
    if (loan) {
      const loanStatusUpper = String(loan.status || '').trim().toUpperCase();
      const isClosedOrForeclosed = ['CLOSED', 'FORECLOSED', 'SETTLED'].includes(loanStatusUpper) ||
        String(s.plan_name || '').toUpperCase().includes('FORECLOSED');
      const isSaving = Boolean(loan.is_saving_plan) ||
        String(loan.scheme_name || '').toLowerCase().includes('saving') ||
        String(s.plan_name || '').toLowerCase().includes('saving') ||
        (Number(s.saving_amount) || 0) > 0 ||
        (Number(s.emi_amount) || 0) > 0;
      if (!isClosedOrForeclosed && !isSaving) {
        const correctAmount = getEMIAmount(loan.amount_sanctioned, s.week_number);
        if (correctAmount !== null && s.amount !== correctAmount) {
          updates.amount = correctAmount;
          if (['Paid', 'Received', 'Verified'].includes(s.status) && s.collected_amount === s.amount) {
            updates.collected_amount = correctAmount;
          }
        }
      }
    }

    if (Object.keys(updates).length > 0) {
      const { error } = await supabase.from('collection_schedules').update(updates).eq('id', s.id);
      if (!error) fixedCount++;
    }
  }
  return fixedCount;
}

async function autoHealCenter(centerId) {
  try {
    await healCenterSchedules(centerId);
  } catch (err) {
    // Silent — auto-heal must never crash the main request
    console.error('[AutoHeal] Error:', err.message);
  }
}

// Stats for RO Dashboard
app.get('/api/stats', cacheMiddleware(15), async (req, res) => {
  try {
    const { staffId } = req.query;
    const cacheKey = `/api/stats?staffId=${staffId || ''}`;
    
    const result = await coalesceRequest(cacheKey, async () => {
      const today = getTodayIST();
      
      // Step 0: Identify allowed centers if staffId is provided
      let allowedCenterIds = null;
      if (staffId) {
        const { data: staffCenters } = await supabase
          .from('centers')
          .select('id')
          .ilike('staff_id', staffId);
        allowedCenterIds = (staffCenters || []).map(c => c.id);
        
        if (allowedCenterIds.length === 0) {
          return { targetToday: 0, collectedToday: 0, emiCollectedToday: 0, savingCollectedToday: 0, activeCenters: 0, efficiency: 0, centerDues: [] };
        }
      }

      // 1. Current Target Collection (Dues up to today — paginated to avoid Supabase 1,000-row cap)
      const allSchedules = [];
      const pageSize = 1000;
      let from = 0;
      while (true) {
        let schQuery = supabase
          .from('collection_schedules')
          .select('id, amount, emi_amount, saving_amount, plan_name, status, collected_amount, loan_id, member_id, scheduled_date, approved_at, center_id')
          .order('scheduled_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, from + pageSize - 1);

        if (allowedCenterIds) {
          schQuery = schQuery.in('center_id', allowedCenterIds);
        }

        const { data: page, error: schError } = await schQuery;
        if (schError) throw schError;
        if (!page || page.length === 0) break;
        allSchedules.push(...page);
        if (page.length < pageSize) break;
        from += pageSize;
      }

      let targetToday = 0; // Remaining total due as of RIGHT NOW
      let strictlyCollectedToday = 0; // Cash physically collected today
      let startOfDayTarget = 0; // What was due when the RO woke up today
      const todayScheduleIds = [];

      const { data: allCentersData } = await supabase.from('centers').select('id, name');
      const centerMap = {};
      (allCentersData || []).forEach(c => centerMap[c.id] = c.name);

      const { data: allLoansForStats } = await supabase.from('loans').select('id, status');
      const loanStatusMap = {};
      (allLoansForStats || []).forEach(l => { loanStatusMap[l.id] = l.status; });

      let centerTargets = {};

      (allSchedules || []).forEach(s => {
        const approvedDate = toISTDateString(s.approved_at);
        const isForeclosedRow = String(s.plan_name || '').toUpperCase().startsWith('FORECLOSED');
        const loanStatus = s.loan_id ? loanStatusMap[s.loan_id] : null;
        const settled = isScheduleEffectivelySettled(s, loanStatus);

        if (s.scheduled_date <= today) {
          const penalty = getPenaltyForSchedule(s, loanStatus);
          const fullAmount = (Number(s.amount) || 0) + penalty;
          const collected = Number(s.collected_amount) || 0;
          const due = fullAmount - collected;
          
          // 1. Calculate remaining target currently
          if (!settled) {
            const dueAmount = due > 0 ? due : 0;
            targetToday += dueAmount;
            
            if (dueAmount > 0 && s.center_id) {
              if (!centerTargets[s.center_id]) centerTargets[s.center_id] = 0;
              centerTargets[s.center_id] += dueAmount;
            }
          }

          // 2. Calculate Efficiency strictly for TODAY's efforts
          if (approvedDate === today) {
            // If a payment was made TODAY, the target this morning included what they just paid
            strictlyCollectedToday += collected;
            startOfDayTarget += (due > 0 ? due : 0) + collected;
            if (s.id) todayScheduleIds.push(s.id);
          } else if (!settled) {
            // If no payment was made today, whatever is due right now was also due this morning
            startOfDayTarget += due > 0 ? due : 0;
          }
        } else if (isForeclosedRow && approvedDate === today) {
          // Include future-dated schedules that were settled today via foreclosure (EMI-only cash collected)
          const collected = Number(s.collected_amount) || 0;
          if (collected > 0) {
            strictlyCollectedToday += collected;
            startOfDayTarget += collected;
          }
        }
      });

      // Calculate Saving portion credited on today's collected schedules + manual savings today
      let scheduledSavingToday = 0;
      if (todayScheduleIds.length > 0) {
        const { data: todaySavings } = await supabase
          .from('member_savings')
          .select('amount')
          .in('schedule_id', todayScheduleIds)
          .eq('transaction_type', 'WEEKLY_SAVING');
        (todaySavings || []).forEach(sv => {
          scheduledSavingToday += Number(sv.amount) || 0;
        });
      }

      let manualSavingToday = 0;
      let manualSavQuery = supabase
        .from('member_savings')
        .select('amount, center_id, created_at')
        .is('schedule_id', null)
        .eq('transaction_type', 'WEEKLY_SAVING');
      if (allowedCenterIds) {
        manualSavQuery = manualSavQuery.in('center_id', allowedCenterIds);
      }
      const { data: manualSavRows } = await manualSavQuery;
      (manualSavRows || []).forEach(sv => {
        if (!sv.created_at) return;
        const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(sv.created_at));
        if (istDate === today) {
          manualSavingToday += Number(sv.amount) || 0;
        }
      });

      const savingCollectedToday = scheduledSavingToday + manualSavingToday;
      const emiCollectedToday = Math.max(0, strictlyCollectedToday - scheduledSavingToday);

      const efficiency = startOfDayTarget > 0 
        ? Math.round((strictlyCollectedToday / startOfDayTarget) * 100) 
        : 0;

      // Include manual savings cash collected today alongside EMI + scheduled collections
      let collectedToday = emiCollectedToday + savingCollectedToday;

      // 2. Active Centers Count
      let loanQuery = supabase
        .from('loans')
        .select('center_id')
        .eq('status', 'DISBURSED');

      if (allowedCenterIds) {
        loanQuery = loanQuery.in('center_id', allowedCenterIds);
      }

      const { data: activeLoans, error: loanError } = await loanQuery;

      if (loanError) throw loanError;
      const activeCenters = [...new Set(activeLoans.map(l => l.center_id))].length;

      const centerDues = Object.keys(centerTargets).map(id => ({
        id,
        name: centerMap[id] || 'Unknown Center',
        due: centerTargets[id]
      })).sort((a, b) => a.name.localeCompare(b.name));

      return {
        targetToday,
        collectedToday,
        emiCollectedToday,
        savingCollectedToday,
        activeCenters,
        efficiency,
        centerDues
      };
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET Centers with Active Collections (strictly scheduled_date === targetDate, just like original day-wise flow)
app.get('/api/centers', cacheMiddleware(15), async (req, res) => {
  try {
    const { staffId, date, includeAll } = req.query;
    const includeAllFlag = String(includeAll || '').toLowerCase() === 'true';
    const cacheKey = `/api/centers?staffId=${staffId || ''}&date=${date || ''}&includeAll=${includeAllFlag ? 'true' : ''}`;

    const result = await coalesceRequest(cacheKey, async () => {
      const today = getTodayIST();
      const targetDate = date || today;

      let staffCenterIds = null;
      if (staffId) {
        const { data: staffCenters } = await supabase
          .from('centers')
          .select('id')
          .ilike('staff_id', staffId);
        staffCenterIds = (staffCenters || []).map(c => c.id);
        if (staffCenterIds.length === 0) return [];
      }

      // Strictly fetch unpaid or short-paid partial schedules for targetDate ONLY
      let schQuery = supabase
        .from('collection_schedules')
        .select('center_id, loan_id, status, amount, collected_amount, plan_name')
        .eq('scheduled_date', targetDate)
        .neq('status', 'Foreclosed');

      if (staffCenterIds) {
        schQuery = schQuery.in('center_id', staffCenterIds);
      }

      const { data: rawDateSchedules, error: schError } = await schQuery;
      if (schError) throw schError;

      // Exclude schedules belonging to closed/foreclosed loans
      const candidateLoanIds = [...new Set((rawDateSchedules || []).map(s => s.loan_id).filter(Boolean))];
      const loanStatusMap = {};
      if (candidateLoanIds.length > 0) {
        const { data: loanRows } = await supabase
          .from('loans')
          .select('id, status')
          .in('id', candidateLoanIds);
        (loanRows || []).forEach(l => {
          loanStatusMap[l.id] = l.status;
        });
      }

      const todayScheduledCenterSet = new Set(
        (rawDateSchedules || [])
          .filter(s => {
            if (!s.center_id) return false;
            const loanStatus = s.loan_id ? loanStatusMap[s.loan_id] : null;
            if (isLoanClosedStatus(loanStatus)) return false;
            return !isScheduleEffectivelySettled(s, loanStatus);
          })
          .map(s => s.center_id)
      );

      let activeCenterIds = [...todayScheduledCenterSet];
      if (includeAllFlag) {
        // Dashboard needs ALL centers assigned to this staff that have active/closed loans (all days of week)
        let allLoansQuery = supabase
          .from('loans')
          .select('center_id')
          .in('status', ['DISBURSED', 'ACTIVE', 'CREDITED', 'SANCTIONED', 'CLOSED']);
        if (staffCenterIds) {
          allLoansQuery = allLoansQuery.in('center_id', staffCenterIds);
        }
        const { data: allLoanCenters, error: alcErr } = await allLoansQuery;
        if (alcErr) throw alcErr;
        activeCenterIds = [...new Set([
          ...activeCenterIds,
          ...(allLoanCenters || []).map(l => l.center_id).filter(Boolean)
        ])];
      }

      if (activeCenterIds.length === 0) return [];

      let centerQuery = supabase
        .from('centers')
        .select('*')
        .in('id', activeCenterIds)
        .order('name', { ascending: true });

      if (staffId) {
        centerQuery = centerQuery.ilike('staff_id', staffId);
      }

      const { data: centers, error: centerError } = await centerQuery;
      if (centerError) throw centerError;

      // Count any Partial (or short-paid Received) schedules inside these centers (informational only)
      const { data: activeCenterLoans } = await supabase
        .from('loans')
        .select('id, status')
        .in('center_id', activeCenterIds);
      const centerLoanStatusMap = {};
      (activeCenterLoans || []).forEach(l => { centerLoanStatusMap[l.id] = l.status; });

      const overdueRows = [];
      let pFrom = 0;
      const pPageSize = 1000;
      while (true) {
        const { data: pageRows, error: pErr } = await supabase
          .from('collection_schedules')
          .select('id, center_id, loan_id, scheduled_date, status, amount, collected_amount, plan_name')
          .in('center_id', activeCenterIds)
          .lte('scheduled_date', targetDate)
          .neq('status', 'Foreclosed')
          .order('scheduled_date', { ascending: true })
          .order('id', { ascending: true })
          .range(pFrom, pFrom + pPageSize - 1);
        if (pErr) throw pErr;
        if (!pageRows || pageRows.length === 0) break;
        overdueRows.push(...pageRows);
        if (pageRows.length < pPageSize) break;
        pFrom += pPageSize;
      }

      const partialCountMap = {};
      const fullPendingCountMap = {};
      overdueRows.forEach(p => {
        if (!p.center_id) return;
        const loanStatus = p.loan_id ? centerLoanStatusMap[p.loan_id] : null;
        if (isLoanClosedStatus(loanStatus)) return;
        if (isScheduleEffectivelySettled(p, loanStatus)) return;
        if (isSchedulePartialRow(p, loanStatus)) {
          partialCountMap[p.center_id] = (partialCountMap[p.center_id] || 0) + 1;
        } else if (String(p.scheduled_date || '').split('T')[0].split(' ')[0] < targetDate) {
          fullPendingCountMap[p.center_id] = (fullPendingCountMap[p.center_id] || 0) + 1;
        }
      });

      const mapped = (centers || []).map(c => ({
        ...c,
        hasTodaySchedule: todayScheduledCenterSet.has(c.id),
        partialCount: partialCountMap[c.id] || 0,
        fullPendingCount: fullPendingCountMap[c.id] || 0
      }));

      if (includeAllFlag) {
        // Put Today-active centers & centers with Partial/Overdue balances first while keeping alphabetical order inside groups
        mapped.sort((a, b) => {
          const aScore = (a.hasTodaySchedule ? 4 : 0) + (a.partialCount > 0 ? 2 : 0) + (a.fullPendingCount > 0 ? 1 : 0);
          const bScore = (b.hasTodaySchedule ? 4 : 0) + (b.partialCount > 0 ? 2 : 0) + (b.fullPendingCount > 0 ? 1 : 0);
          if (bScore !== aScore) return bScore - aScore;
          return String(a.name || '').localeCompare(String(b.name || ''));
        });
      }

      return mapped;
    });
    
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET 12/15-Week Bills for a Center
app.get('/api/bills/:centerId', async (req, res) => {
  try {
    const { centerId } = req.params;

    // AUTO-HEAL: Run silently in background — fix null loan_ids & wrong amounts (preserves saving plans)
    autoHealCenter(parseInt(centerId)).catch(() => {});
    
    // 1. Get all schedules for this center
    const { data: rawSchedules, error: schError } = await supabase
      .from('collection_schedules')
      .select('*')
      .eq('center_id', centerId)
      .order('scheduled_date', { ascending: true });

    if (schError) throw schError;

    // 2. Get members of this center — include CLOSED loans & Saving Plan fields
    const { data: members, error: memError } = await supabase
      .from('loans')
      .select('member_name, id, member_id, amount_sanctioned, member_photo_url, status, is_saving_plan, stp_amount, saving_per_week, total_saving, scheme_name, members(member_no)')
      .eq('center_id', centerId)
      .in('status', ['DISBURSED', 'ACTIVE', 'CREDITED', 'SANCTIONED', 'ARCHIVED', 'CLOSED']);

    if (memError) throw memError;

    const loanStatusMap = {};
    (members || []).forEach(m => { loanStatusMap[m.id] = m.status; });

    // Map schedules to include daily penalty (also on short-paid Received schedules)
    const schedules = (rawSchedules || []).map(s => ({
      ...s,
      penalty: getPenaltyForSchedule(s, loanStatusMap[s.loan_id])
    }));

    const formattedMembers = (members || []).map(m => ({
      ...m,
      member_no: m.members?.member_no || null
    }));

    res.json({
      schedules: schedules || [],
      members: formattedMembers
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST: Full system audit — fix all null loan_ids & wrong amounts across all centers (preserving saving plans)
app.post('/api/admin/heal-all', async (req, res) => {
  try {
    const { data: centers } = await supabase.from('centers').select('id, name');
    if (!centers) return res.json({ message: 'No centers found' });

    let totalFixed = 0;
    const report = [];

    for (const center of centers) {
      const centerFixed = await healCenterSchedules(center.id);
      if (centerFixed > 0) {
        totalFixed += centerFixed;
        report.push({ center: center.name, fixed: centerFixed });
      }
    }

    res.json({ message: 'Heal complete', totalFixed, report });
    if (totalFixed > 0) {
      scheduleGoogleSheetsRefresh('heal-all', 5000);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST: Record a payment for a specific schedule
app.post('/api/collections/:id/pay', async (req, res) => {
  try {
    const { id } = req.params;
    const { collectedAmount, staffName } = req.body;

    // First find the original schedule amount + loan_id + member info + saving split
    const { data: schedule, error: schError } = await supabase
      .from('collection_schedules')
      .select('id, amount, emi_amount, saving_amount, scheduled_date, status, loan_id, member_id, member_name, week_number, collected_amount, center_id, center_name')
      .eq('id', id)
      .single();

    if (schError) throw schError;

    const penalty = getPenalty(schedule.scheduled_date, schedule.status);
    const targetAmount = Number(schedule.amount) + penalty;
    
    // If collectedAmount is not provided (undefined), default to targetAmount (Paid in Full)
    const amountToSave = (collectedAmount !== undefined && collectedAmount !== null) 
      ? Number(collectedAmount) 
      : targetAmount;

    let newStatus = 'Pending';
    if (amountToSave > 0 && amountToSave < targetAmount) {
      newStatus = 'Partial';
    } else if (amountToSave >= targetAmount) {
      newStatus = 'Paid';
    }

    const { data, error } = await supabase
      .from('collection_schedules')
      .update({ 
        status: newStatus,
        collected_amount: amountToSave,
        approved_at: new Date().toISOString()
      })
      .eq('id', id)
      .select();

    if (error) throw error;

    // Sync WEEKLY_SAVING ledger into member_savings & loans.total_saving (respects EMI-first partial rule)
    const savingCredited = await syncScheduleSaving(schedule, amountToSave, penalty, staffName || 'Collection RO');

    // --- CHECK FOR LOAN CLOSURE ---
    // Trigger for every payment — handles ARCHIVED + DISBURSED loans equally
    let closedLoan = null;
    if (schedule.loan_id) {
      const { data: allLoanSchedules } = await supabase
        .from('collection_schedules')
        .select('status, scheduled_date')
        .eq('loan_id', schedule.loan_id)
        .order('scheduled_date', { ascending: true });

      let isFullyPaid = false;
      if (allLoanSchedules && allLoanSchedules.length > 0) {
        const lastSchedule = allLoanSchedules[allLoanSchedules.length - 1];
        const previousSchedules = allLoanSchedules.slice(0, -1);
        
        const lastOk = (lastSchedule.status === 'Paid' || lastSchedule.status === 'Received');
        const prevOk = previousSchedules.every(s => s.status === 'Received');
        
        isFullyPaid = lastOk && prevOk;
      }

      if (isFullyPaid) {
        const { data: closed } = await supabase
          .from('loans')
          .update({ status: 'CLOSED' })
          .eq('id', schedule.loan_id)
          .select('id, member_name, member_id, center_id')
          .maybeSingle();
        closedLoan = closed || null;
      }
    }

    cache.flushAll();

    // Google Sheets Sync: Remove specific schedule row when paid or base bill is fully collected,
    // and always queue a debounced full-sync so partial payments also update the sheet cleanly.
    if (['Paid', 'Received', 'Verified'].includes(newStatus) || amountToSave >= (Number(schedule.amount) || 0)) {
      removePaidFromGoogleSheets([id], 'single pay');
    } else {
      scheduleGoogleSheetsRefresh('single pay partial', 8000);
    }

    // --- DISPATCH WHATSAPP RECEIPT FOR SINGLE PAYMENT ---
    const paidThisTime = amountToSave - (Number(schedule.collected_amount) || 0);
    if (paidThisTime > 0 && schedule.loan_id) {
      supabase.from('loans')
        .select('id, member_name, mobile_no, nominee_mobile, amount_sanctioned, is_saving_plan, total_saving, centers(name), members(member_no)')
        .eq('id', schedule.loan_id)
        .single()
        .then(async ({ data: loan }) => {
          if (loan) {
            const primaryPhone = loan.mobile_no;
            const nomineePhone = loan.nominee_mobile;
            const phone = primaryPhone || nomineePhone;
            if (phone) {
              const { data: loanSchedules } = await supabase
                .from('collection_schedules')
                .select('amount, collected_amount, status')
                .eq('loan_id', loan.id);
              
              let remainingBal = 0;
              (loanSchedules || []).forEach(s => {
                if (!isScheduleEffectivelySettled(s, loan.status)) {
                  const rem = Number(s.amount) - (Number(s.collected_amount) || 0);
                  if (rem > 0) remainingBal += rem;
                }
              });

              const receiptText = whatsappService.generateBillReceiptText({
                memberName: loan.member_name,
                memberNo: loan.members?.member_no || '',
                centerName: loan.centers?.name || '',
                date: new Date().toLocaleDateString('en-GB'),
                week: schedule.week_number ? `Week ${schedule.week_number}` : '',
                amountPaid: paidThisTime,
                savingCredited: savingCredited > 0 ? savingCredited : null,
                totalSavingBalance: loan.is_saving_plan ? (Number(loan.total_saving) || 0) : null,
                totalLoan: loan.amount_sanctioned,
                remainingBalance: remainingBal
              });

              // Try primary phone; if fails and nominee exists, try nominee
              const sendOpts = { category: 'Collection Receipt', memberName: loan.member_name };
              const res1 = await whatsappService.sendMessage(phone, receiptText, sendOpts);
              if (!res1.success && primaryPhone && nomineePhone) {
                console.log(`[WhatsApp] Single pay: primary failed, trying nominee for ${loan.member_name}`);
                await whatsappService.sendMessage(nomineePhone, receiptText, sendOpts);
              }
            }
          }
        }).catch(err => console.error('[WhatsApp] Error preparing single receipt:', err.message));
    }

    res.json({ ...data[0], closedLoan, savingCredited });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST: Batch Record Payments for a Center
app.post('/api/collections/batch-pay', async (req, res) => {
  try {
    const { payments = [], manualSavings = [], staffName } = req.body;
    const hasPayments = Array.isArray(payments) && payments.length > 0;
    const hasManualSavings = Array.isArray(manualSavings) && manualSavings.some(m => (Number(m.amount) || 0) > 0);
    if (!hasPayments && !hasManualSavings) {
      return res.status(400).json({ error: 'No payments or saving entries provided' });
    }

    // Fetch original schedules to verify target amounts & saving split
    const scheduleIds = hasPayments ? payments.map(p => p.scheduleId).filter(Boolean) : [];
    let schedules = [];
    if (scheduleIds.length > 0) {
      const { data: schRows, error: schError } = await supabase
        .from('collection_schedules')
        .select('id, amount, emi_amount, saving_amount, loan_id, member_id, member_name, center_id, center_name, scheduled_date, status, week_number, collected_amount')
        .in('id', scheduleIds);
      if (schError) throw schError;
      schedules = schRows || [];
    }

    const penaltyMap = {};
    const updates = payments.map(payment => {
      const schedule = schedules.find(s => s.id === payment.scheduleId);
      if (!schedule) return null;

      const penalty = getPenalty(schedule.scheduled_date, schedule.status);
      penaltyMap[schedule.id] = penalty;
      const targetAmount = Number(schedule.amount) + penalty;
      const amountToSave = Number(payment.collectedAmount) || 0;

      let newStatus = 'Pending'; // Or whatever default
      if (amountToSave > 0 && amountToSave < targetAmount) {
        newStatus = 'Partial';
      } else if (amountToSave >= targetAmount) {
        newStatus = 'Paid';
      }

      return {
        id: payment.scheduleId,
        status: newStatus,
        collected_amount: amountToSave,
        approved_at: new Date().toISOString()
      };
    }).filter(u => u !== null);

    // Using Promise.all since Supabase currently handles bulk updates best via upsert or simple loop
    const results = updates.length > 0
      ? await Promise.all(
          updates.map(update =>
            supabase.from('collection_schedules')
              .update(update)
              .eq('id', update.id)
              .select()
          )
        )
      : [];

    // --- SYNC WEEKLY SAVINGS TO member_savings ---
    const savingCreditedByLoan = {};
    for (const update of updates) {
      const sch = schedules.find(s => s.id === update.id);
      if (!sch || (Number(sch.saving_amount) || 0) <= 0) continue;
      const prevSavingAmt = Math.min(
        Number(sch.saving_amount) || 0,
        Math.max(0, (Number(sch.collected_amount) || 0) - getScheduleSplit(sch).emiAmount - (penaltyMap[sch.id] || 0))
      );
      const newSavingTotal = await syncScheduleSaving(sch, update.collected_amount, penaltyMap[sch.id] || 0, staffName || 'Collection RO');
      const deltaSaving = Math.max(0, newSavingTotal - prevSavingAmt);
      if (sch.loan_id && deltaSaving > 0) {
        savingCreditedByLoan[sch.loan_id] = (savingCreditedByLoan[sch.loan_id] || 0) + deltaSaving;
      }
    }

    // --- RECORD MANUAL / EXTRA SAVINGS FOR ANY MEMBER (regular or extra voluntary deposit) ---
    const manualSavingLoanIds = [];
    if (hasManualSavings) {
      const validManual = manualSavings.filter(ms => (Number(ms.amount) || 0) > 0 && ms.loanId);
      const lookupIds = [...new Set(validManual.map(ms => Number(ms.loanId)))];
      const { data: msLoans } = lookupIds.length > 0
        ? await supabase
            .from('loans')
            .select('id, member_id, member_name, center_id, centers(name)')
            .in('id', lookupIds)
        : { data: [] };
      const msLoanMap = {};
      (msLoans || []).forEach(l => { msLoanMap[l.id] = l; });

      for (const ms of validManual) {
        const amt = Number(ms.amount) || 0;
        const lObj = msLoanMap[Number(ms.loanId)];
        if (!lObj || amt <= 0) continue;

        const { error: msInsErr } = await supabase
          .from('member_savings')
          .insert([{
            loan_id: lObj.id,
            member_id: lObj.member_id || null,
            member_name: lObj.member_name || ms.memberName || '',
            center_id: lObj.center_id || ms.centerId || null,
            center_name: lObj.centers?.name || '',
            schedule_id: null,
            week_number: ms.weekNumber || null,
            transaction_type: 'WEEKLY_SAVING',
            amount: amt,
            notes: ms.notes || (ms.weekNumber ? `Week ${ms.weekNumber} manual saving deposit` : 'Manual saving deposit'),
            created_by: staffName || 'Collection RO'
          }]);

        if (!msInsErr) {
          await recalculateLoanTotalSaving(lObj.id);
          savingCreditedByLoan[lObj.id] = (savingCreditedByLoan[lObj.id] || 0) + amt;
          manualSavingLoanIds.push(lObj.id);
        } else {
          console.error('[Savings] Manual saving insert error:', msInsErr.message);
        }
      }
    }

    // --- CHECK FOR LOAN CLOSURE ---
    // 1. Identify all affected loan IDs
    const affectedLoanIds = [...new Set(schedules.map(s => s.loan_id).filter(id => id != null))];
    const closedLoans = [];

    for (const loanId of affectedLoanIds) {
      // 2. Check if all schedules for this specific loan meet the closure criteria
      const { data: allLoanSchedules, error: checkError } = await supabase
        .from('collection_schedules')
        .select('status, scheduled_date')
        .eq('loan_id', loanId)
        .order('scheduled_date', { ascending: true });

      if (!checkError && allLoanSchedules && allLoanSchedules.length > 0) {
        const lastSchedule = allLoanSchedules[allLoanSchedules.length - 1];
        const previousSchedules = allLoanSchedules.slice(0, -1);
        
        const lastOk = (lastSchedule.status === 'Paid' || lastSchedule.status === 'Received');
        const prevOk = previousSchedules.every(s => s.status === 'Received');
        
        const isFullyPaid = lastOk && prevOk;
        
        if (isFullyPaid) {
          // 3. Update loan status to 'CLOSED'
          const { data: closedLoan, error: closeError } = await supabase
            .from('loans')
            .update({ status: 'CLOSED' })
            .eq('id', loanId)
            .select('id, member_name, member_id, center_id')
            .maybeSingle();

          if (!closeError && closedLoan) {
            closedLoans.push(closedLoan);
          }
        }
      }
    }

    cache.flushAll();

    // Google Sheets Sync: Remove specific schedule rows when paid or base bill is fully collected
    const paidScheduleIds = updates
      .filter(u => {
        const sch = schedules.find(s => s.id === u.id);
        return ['Paid', 'Received', 'Verified'].includes(u.status) || u.collected_amount >= (Number(sch?.amount) || 0);
      })
      .map(u => u.id);

    if (paidScheduleIds.length > 0) {
      removePaidFromGoogleSheets(paidScheduleIds, 'batch pay');
    } else if (updates.length > 0) {
      scheduleGoogleSheetsRefresh('batch pay partial', 8000);
    }

    // --- AUTOMATIC WHATSAPP BILL DISPATCH TO ALL PAID MEMBERS ---
    try {
      const loanPaymentMap = {};
      for (const payment of payments) {
        const sch = schedules.find(s => s.id === payment.scheduleId);
        if (!sch || !sch.loan_id) continue;
        const paidThisTime = Number(payment.collectedAmount) - (Number(sch.collected_amount) || 0);
        if (paidThisTime <= 0) continue;

        if (!loanPaymentMap[sch.loan_id]) {
          loanPaymentMap[sch.loan_id] = {
            loanId: sch.loan_id,
            totalPaid: 0,
            weeks: []
          };
        }
        loanPaymentMap[sch.loan_id].totalPaid += paidThisTime;
        if (sch.week_number && !loanPaymentMap[sch.loan_id].weeks.includes(`Week ${sch.week_number}`)) {
          loanPaymentMap[sch.loan_id].weeks.push(`Week ${sch.week_number}`);
        }
      }

      // Ensure loans that received manual saving also appear in WhatsApp bill map
      for (const ms of (manualSavings || [])) {
        const amt = Number(ms.amount) || 0;
        const lId = Number(ms.loanId);
        if (amt <= 0 || !lId) continue;
        if (!loanPaymentMap[lId]) {
          loanPaymentMap[lId] = {
            loanId: lId,
            totalPaid: 0,
            weeks: ms.weekNumber ? [`Week ${ms.weekNumber}`] : []
          };
        }
        loanPaymentMap[lId].totalPaid += amt;
      }

      const paidLoanIds = Object.keys(loanPaymentMap).map(Number);
      if (paidLoanIds.length > 0) {
        // Fetch loan details and mobile numbers + updated saving balance
        const { data: loansData } = await supabase
          .from('loans')
          .select('id, member_name, mobile_no, nominee_mobile, amount_sanctioned, is_saving_plan, total_saving, center_id, centers(name), members(member_no)')
          .in('id', paidLoanIds);

        // Fetch all schedules for balance calculation
        const { data: allSchedulesForLoans } = await supabase
          .from('collection_schedules')
          .select('loan_id, amount, collected_amount, status')
          .in('loan_id', paidLoanIds);

        const loanStatusMapForWa = {};
        (loansData || []).forEach(l => { loanStatusMapForWa[l.id] = l.status; });
        const balanceMap = {};
        (allSchedulesForLoans || []).forEach(s => {
          if (!balanceMap[s.loan_id]) balanceMap[s.loan_id] = 0;
          if (!isScheduleEffectivelySettled(s, loanStatusMapForWa[s.loan_id])) {
            const due = Number(s.amount) - (Number(s.collected_amount) || 0);
            if (due > 0) balanceMap[s.loan_id] += due;
          }
        });

        const billsToSend = [];
        (loansData || []).forEach(loan => {
          const info = loanPaymentMap[loan.id];
          if (!info || info.totalPaid <= 0) return;
          const phone = loan.mobile_no;
          const phone2 = loan.nominee_mobile || null;
          if (!phone && !phone2) return;

          const savingCreditedNow = savingCreditedByLoan[loan.id] || 0;
          billsToSend.push({
            phone: phone || phone2,
            phone2: phone ? phone2 : null, // nominee fallback only if primary exists
            memberName: loan.member_name,
            memberNo: loan.members?.member_no || '',
            centerName: loan.centers?.name || '',
            date: new Date().toLocaleDateString('en-GB'),
            week: info.weeks.join(', '),
            amountPaid: info.totalPaid,
            savingCredited: savingCreditedNow > 0 ? savingCreditedNow : null,
            totalSavingBalance: (loan.is_saving_plan || savingCreditedNow > 0 || (Number(loan.total_saving) || 0) > 0) ? (Number(loan.total_saving) || 0) : null,
            totalLoan: loan.amount_sanctioned,
            remainingBalance: balanceMap[loan.id] !== undefined ? balanceMap[loan.id] : null
          });
        });

        if (billsToSend.length > 0) {
          console.log(`[WhatsApp] Dispatching bills to ${billsToSend.length} members in background...`);
          whatsappService.sendBatchBills(billsToSend).then(results => {
            const successCount = results.filter(r => r.success).length;
            console.log(`[WhatsApp] Successfully delivered ${successCount}/${billsToSend.length} bills.`);
          }).catch(err => {
            console.error('[WhatsApp] Batch dispatch error:', err.message);
          });
        }
      }
    } catch (waErr) {
      console.error('[WhatsApp] Pre-dispatch error:', waErr.message);
    }

    res.json({ 
      message: 'Batch payments recorded successfully', 
      successCount: results.length + (manualSavingLoanIds?.length || 0),
      closedLoans 
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// FORECLOSURE (LOAN SETTLEMENT) ENDPOINTS
// ============================================================

// 1. Search Active Loans for Foreclosure
app.get('/api/foreclosure/loans', async (req, res) => {
  try {
    const { centerId, search, staffId } = req.query;

    let query = supabase
      .from('loans')
      .select('id, member_id, member_name, mobile_no, nominee_mobile, amount_sanctioned, center_id, status, member_photo_url, is_saving_plan, saving_per_week, total_saving, scheme_name, created_at, centers(name, staff_id), members(id, member_no)')
      .in('status', ['DISBURSED', 'ACTIVE', 'CREDITED', 'SANCTIONED', 'ARCHIVED']);

    // If searching by keyword, don't restrict to centerId or staffId so member can be tracked anywhere
    if (!search || !search.trim()) {
      if (centerId) {
        query = query.eq('center_id', centerId);
      }
      if (staffId) {
        const { data: staffCenters } = await supabase.from('centers').select('id').ilike('staff_id', staffId);
        const staffCenterIds = (staffCenters || []).map(c => c.id);
        if (staffCenterIds.length > 0) {
          query = query.in('center_id', staffCenterIds);
        }
      }
    }

    const { data: loans, error } = await query.order('id', { ascending: false });
    if (error) throw error;

    let filtered = loans || [];
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const cleanQ = q.replace(/[\s-]/g, '');
      filtered = filtered.filter(l => {
        const memNo = l.members?.member_no ? String(l.members.member_no).toLowerCase() : '';
        const cleanMemNo = memNo.replace(/[\s-]/g, '');
        return (
          (l.member_name && l.member_name.toLowerCase().includes(q)) ||
          (l.member_id && String(l.member_id).toLowerCase().includes(q)) ||
          (l.members?.id && String(l.members.id).toLowerCase().includes(q)) ||
          (memNo && (memNo.includes(q) || cleanMemNo.includes(cleanQ))) ||
          (l.mobile_no && String(l.mobile_no).includes(q)) ||
          (l.nominee_mobile && String(l.nominee_mobile).includes(q)) ||
          (l.id && String(l.id).includes(q)) ||
          (l.centers?.name && l.centers.name.toLowerCase().includes(q))
        );
      });
    }

    res.json(filtered);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get Loan Full Foreclosure Breakdown (EMI ONLY — excludes uncollected future savings)
app.get('/api/loans/:loanId/foreclosure-details', async (req, res) => {
  try {
    const { loanId } = req.params;

    // Fetch loan
    const { data: loan, error: loanErr } = await supabase
      .from('loans')
      .select('*, centers(name), members(member_no)')
      .eq('id', loanId)
      .single();

    if (loanErr || !loan) {
      return res.status(404).json({ error: 'Loan not found' });
    }

    // Fetch schedules
    const { data: rawSchedules, error: schErr } = await supabase
      .from('collection_schedules')
      .select('*')
      .eq('loan_id', loanId)
      .order('scheduled_date', { ascending: true });

    if (schErr) throw schErr;

    const { schedules, summary } = calculateForeclosureBreakdown(rawSchedules, loan);

    // Fetch member's carry-forward saving balance across all their loans
    let availableSavingBalance = 0;
    try {
      const mKey = loan.member_id || loan.members?.member_no || null;
      let savRows = [];
      if (mKey) {
        const { data: rowsByMember } = await supabase
          .from('member_savings')
          .select('transaction_type, amount')
          .eq('member_id', mKey);
        savRows = rowsByMember || [];
      } else {
        const { data: rowsByLoan } = await supabase
          .from('member_savings')
          .select('transaction_type, amount')
          .eq('loan_id', loanId);
        savRows = rowsByLoan || [];
      }
      let savIn = 0;
      let savOut = 0;
      savRows.forEach(r => {
        if (r.transaction_type === 'WEEKLY_SAVING') savIn += Number(r.amount) || 0;
        else if (r.transaction_type === 'WITHDRAWAL') savOut += Number(r.amount) || 0;
      });
      availableSavingBalance = Math.max(0, savIn - savOut);
    } catch (savErr) {
      console.error('Foreclosure saving lookup warning:', savErr.message);
    }

    res.json({
      loan,
      schedules,
      summary: {
        ...summary,
        availableSavingBalance
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Process Full Foreclosure Settlement (EMI ONLY, saves Waiver % & full Manager audit record)
app.post('/api/loans/:loanId/foreclose', async (req, res) => {
  try {
    const { loanId } = req.params;
    const {
      settlementAmount,
      discountAmount,
      waiverPercentage,
      paymentMode,
      remarks,
      approvedBy,
      staffId,
      staffName
    } = req.body;

    const { data: loan, error: loanErr } = await supabase
      .from('loans')
      .select('id, member_id, member_name, mobile_no, nominee_mobile, amount_sanctioned, center_id, status, is_saving_plan, saving_per_week, scheme_name, total_saving, staff_id, staff_name, centers(name), members(member_no)')
      .eq('id', loanId)
      .single();

    if (loanErr || !loan) {
      return res.status(404).json({ error: 'Loan not found' });
    }

    if (String(loan.status || '').trim().toUpperCase() === 'CLOSED') {
      return res.status(400).json({ error: 'Loan is already closed!' });
    }

    // Fetch all schedules for week counts & unpaid breakdown
    const { data: allSchedules, error: allSchErr } = await supabase
      .from('collection_schedules')
      .select('id, week_number, amount, emi_amount, saving_amount, collected_amount, scheduled_date, status, plan_name')
      .eq('loan_id', loanId)
      .order('week_number', { ascending: true })
      .order('scheduled_date', { ascending: true });

    if (allSchErr) throw allSchErr;

    const { unpaidItems: unpaidBreakdown, summary } = calculateForeclosureBreakdown(allSchedules, loan);
    const {
      totalWeeks,
      paidWeeks: paidWeeksBefore,
      remainingEMISum,
      excludedSavingSum,
      totalPenalty,
      grossSettlementAmount
    } = summary;

    let actualDiscount = 0;
    if (discountAmount !== undefined && discountAmount !== null && discountAmount !== '') {
      actualDiscount = Math.min(grossSettlementAmount, Math.max(0, Math.round(Number(discountAmount) || 0)));
    } else if (waiverPercentage !== undefined && waiverPercentage !== null && waiverPercentage !== '') {
      const pctInput = Math.min(100, Math.max(0, Number(waiverPercentage) || 0));
      actualDiscount = Math.round((grossSettlementAmount * pctInput) / 100);
    } else if (settlementAmount !== undefined && settlementAmount !== null) {
      const netInput = Math.min(grossSettlementAmount, Math.max(0, Math.round(Number(settlementAmount) || 0)));
      actualDiscount = Math.max(0, grossSettlementAmount - netInput);
    }

    const actualNetPaid = Math.max(0, grossSettlementAmount - actualDiscount);
    let effectiveWaiverPct = 0;
    if (grossSettlementAmount > 0 && actualDiscount > 0) {
      const rawPct = Number(((actualDiscount / grossSettlementAmount) * 100).toFixed(2));
      const reqPct = waiverPercentage !== undefined && waiverPercentage !== null && waiverPercentage !== ''
        ? Math.min(100, Math.max(0, Number(waiverPercentage) || 0))
        : null;
      // Preserve clean user-selected integer/decimal % when discount matches its rounded rupee value
      effectiveWaiverPct = (reqPct !== null && Math.round((grossSettlementAmount * reqPct) / 100) === actualDiscount)
        ? Number(reqPct.toFixed(2))
        : rawPct;
    }

    // Atomically lock loan status to 'CLOSED' first to prevent concurrent double-foreclosure
    const { data: closedLoan, error: closeErr } = await supabase
      .from('loans')
      .update({ status: 'CLOSED' })
      .eq('id', loanId)
      .neq('status', 'CLOSED')
      .select('id, member_name, member_id, center_id')
      .maybeSingle();

    if (closeErr) throw closeErr;
    if (!closedLoan) {
      return res.status(409).json({ error: 'Loan was already closed by another request!' });
    }

    const foreclosedAt = new Date().toISOString();
    const scheduleTag = effectiveWaiverPct > 0
      ? `FORECLOSED (${effectiveWaiverPct}% Waiver)`
      : 'FORECLOSED';

    const unpaidSchedules = unpaidBreakdown.map(item => item.schedule);
    const scheduleIds = unpaidSchedules.map(s => s.id);

    // Distribute ONLY actualNetPaid (EMI-only after waiver) across unpaid schedules & exclude future savings
    try {
      if (unpaidBreakdown.length > 0) {
        const totalWeight = unpaidBreakdown.reduce((sum, item) => sum + item.weight, 0);
        let allocated = 0;

        const scheduleUpdates = unpaidBreakdown.map((item, idx) => {
          let share = 0;
          if (totalWeight > 0) {
            if (idx === unpaidBreakdown.length - 1) {
              share = Math.max(0, actualNetPaid - allocated);
            } else {
              share = Math.floor((actualNetPaid * item.weight) / totalWeight);
              allocated += share;
            }
          }
          return {
            id: item.schedule.id,
            collected_amount: item.alreadyCollected + share,
            emi_amount: item.priorEmiCollected + share,
            saving_amount: item.priorSavingCollected,
            plan_name: scheduleTag,
            status: 'Paid',
            approved_at: foreclosedAt
          };
        });

        const updateResults = await Promise.all(
          scheduleUpdates.map(u =>
            supabase
              .from('collection_schedules')
              .update({
                status: u.status,
                collected_amount: u.collected_amount,
                emi_amount: u.emi_amount,
                saving_amount: u.saving_amount,
                plan_name: u.plan_name,
                approved_at: u.approved_at
              })
              .eq('id', u.id)
          )
        );
        const firstErr = updateResults.find(r => r.error)?.error;
        if (firstErr) throw firstErr;
      }
    } catch (schUpdErr) {
      // Roll back loan status if schedule update failed
      await supabase.from('loans').update({ status: loan.status }).eq('id', loanId);
      throw schUpdErr;
    }

    // Fetch existing carry-forward saving balance (passbook balance stays safe for member)
    let existingSavingBalance = Number(loan.total_saving) || 0;
    try {
      const mKey = loan.member_id || null;
      const { data: savRows } = mKey
        ? await supabase.from('member_savings').select('transaction_type, amount').eq('member_id', mKey)
        : await supabase.from('member_savings').select('transaction_type, amount').eq('loan_id', loanId);
      if (Array.isArray(savRows)) {
        let sIn = 0;
        let sOut = 0;
        savRows.forEach(r => {
          if (r.transaction_type === 'WEEKLY_SAVING') sIn += Number(r.amount) || 0;
          else if (r.transaction_type === 'WITHDRAWAL') sOut += Number(r.amount) || 0;
        });
        existingSavingBalance = Math.max(0, sIn - sOut);
      }
    } catch (_) {}

    // Persist complete Foreclosure Audit Record for Manager Control (SQL table + Storage backup)
    const auditRecord = {
      loan_id: Number(loan.id),
      member_id: loan.member_id || null,
      member_no: loan.members?.member_no || '',
      member_name: loan.member_name,
      center_id: loan.center_id || null,
      center_name: loan.centers?.name || '',
      amount_sanctioned: Number(loan.amount_sanctioned) || 0,
      scheme_name: loan.scheme_name || '',
      is_saving_plan: Boolean(loan.is_saving_plan),
      total_weeks: (allSchedules || []).length,
      paid_weeks_before: paidWeeksBefore,
      foreclosed_weeks_count: unpaidSchedules.length,
      foreclosed_week_numbers: unpaidSchedules.map(s => s.week_number).filter(w => w !== null && w !== undefined),
      remaining_emi_gross: remainingEMISum,
      excluded_saving_amount: excludedSavingSum,
      late_penalty_amount: totalPenalty,
      gross_settlement_amount: grossSettlementAmount,
      waiver_percentage: effectiveWaiverPct,
      waiver_amount: actualDiscount,
      net_settlement_paid: actualNetPaid,
      existing_saving_balance: existingSavingBalance,
      payment_mode: paymentMode || 'Cash',
      remarks: remarks ? String(remarks).trim() : '',
      foreclosed_by_staff_id: staffId || approvedBy || loan.staff_id || '',
      foreclosed_by_name: staffName || loan.staff_name || 'Collection RO',
      foreclosed_at: foreclosedAt,
      manager_status: 'PENDING_VERIFICATION',
      verified_by: null,
      verified_by_name: null,
      verified_at: null,
      manager_remarks: null,
      created_at: foreclosedAt
    };

    const savedAudit = await saveForeclosureRecord(auditRecord);
    cache.flushAll();

    // Google Sheets Sync: Remove any pending rows for these schedules (Async background)
    if (scheduleIds.length > 0) {
      removePaidFromGoogleSheets(scheduleIds, 'foreclosure');
    }

    // Send WhatsApp Foreclosure Receipt (NOC) in background
    (async () => {
      try {
        const primaryPhone = loan.mobile_no;
        const nomineePhone = loan.nominee_mobile;
        const phone = primaryPhone || nomineePhone;

        if (phone) {
          const receiptText = whatsappService.generateForeclosureReceiptText({
            memberName: loan.member_name,
            memberNo: loan.members?.member_no || '',
            centerName: loan.centers?.name || '',
            date: new Date().toLocaleDateString('en-GB'),
            settlementAmount: actualNetPaid,
            discountAmount: actualDiscount,
            waiverPercentage: effectiveWaiverPct,
            existingSavingBalance,
            totalLoan: loan.amount_sanctioned
          });

          const sendOpts = { category: 'Foreclosure NOC', memberName: loan.member_name };
          const res1 = await whatsappService.sendMessage(phone, receiptText, sendOpts);
          if (!res1.success && primaryPhone && nomineePhone) {
            await whatsappService.sendMessage(nomineePhone, receiptText, sendOpts);
          }
        }
      } catch (waErr) {
        console.error('[WhatsApp] Foreclosure message error:', waErr.message);
      }
    })();

    res.json({
      success: true,
      message: 'Loan foreclosed and closed successfully!',
      closedLoan: {
        id: loan.id,
        member_name: loan.member_name,
        member_id: loan.member_id,
        center_id: loan.center_id
      },
      foreclosureRecord: savedAudit.record
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Manager Control / Audit Endpoints: List All Force Closures with Waiver % & Details
app.get('/api/foreclosures', async (req, res) => {
  try {
    const { status, search, date } = req.query;
    let records = await listForeclosureRecords();

    if (status && status.toUpperCase() !== 'ALL') {
      const targetSt = status.trim().toUpperCase();
      records = records.filter(r => String(r.manager_status || 'PENDING_VERIFICATION').toUpperCase() === targetSt);
    }

    if (date && date.trim()) {
      const targetDate = date.trim();
      records = records.filter(r => {
        if (!r.foreclosed_at) return false;
        const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(r.foreclosed_at));
        return istDate === targetDate;
      });
    }

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const cleanQ = q.replace(/[\s-]/g, '');
      records = records.filter(r => {
        const memNo = String(r.member_no || '').toLowerCase();
        const cleanMemNo = memNo.replace(/[\s-]/g, '');
        return (
          String(r.member_name || '').toLowerCase().includes(q) ||
          memNo.includes(q) ||
          cleanMemNo.includes(cleanQ) ||
          String(r.center_name || '').toLowerCase().includes(q) ||
          String(r.loan_id || '').includes(q) ||
          String(r.member_id || '').includes(q)
        );
      });
    }

    const totalCount = records.length;
    const totalGrossEMI = records.reduce((s, r) => s + (Number(r.remaining_emi_gross) || 0), 0);
    const totalExcludedSavings = records.reduce((s, r) => s + (Number(r.excluded_saving_amount) || 0), 0);
    const totalWaiverAmount = records.reduce((s, r) => s + (Number(r.waiver_amount) || 0), 0);
    const totalNetCollected = records.reduce((s, r) => s + (Number(r.net_settlement_paid) || 0), 0);
    const avgWaiverPct = totalCount > 0
      ? Number((records.reduce((s, r) => s + (Number(r.waiver_percentage) || 0), 0) / totalCount).toFixed(2))
      : 0;

    res.json({
      records,
      summary: {
        totalCount,
        pendingCount: records.filter(r => String(r.manager_status || 'PENDING_VERIFICATION').toUpperCase() === 'PENDING_VERIFICATION').length,
        verifiedCount: records.filter(r => String(r.manager_status || '').toUpperCase() === 'VERIFIED').length,
        totalGrossEMI,
        totalExcludedSavings,
        totalWaiverAmount,
        totalNetCollected,
        avgWaiverPct
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Get Single Loan Foreclosure Audit Detail
app.get('/api/foreclosures/loan/:loanId', async (req, res) => {
  try {
    const loanId = Number(req.params.loanId);
    const records = await listForeclosureRecords();
    const record = records.find(r => Number(r.loan_id) === loanId);
    if (!record) return res.status(404).json({ error: 'Foreclosure record not found' });
    res.json(record);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Manager Control Verify / Approve Foreclosure
app.post('/api/foreclosures/:loanId/verify', async (req, res) => {
  try {
    const loanId = Number(req.params.loanId);
    const { verifiedBy, verifiedByName, managerRemarks } = req.body || {};

    const records = await listForeclosureRecords();
    const existing = records.find(r => Number(r.loan_id) === loanId);
    if (!existing) {
      return res.status(404).json({ error: 'Foreclosure record not found' });
    }

    const verifiedAt = new Date().toISOString();
    const updatedRecord = {
      ...existing,
      manager_status: 'VERIFIED',
      verified_by: verifiedBy || 'MANAGER',
      verified_by_name: verifiedByName || verifiedBy || 'Manager',
      verified_at: verifiedAt,
      manager_remarks: managerRemarks ? String(managerRemarks).trim() : (existing.manager_remarks || null)
    };

    const saved = await saveForeclosureRecord(updatedRecord);

    // Mark foreclosed schedules as 'Received' by manager so daily collection queue clears cleanly
    await supabase
      .from('collection_schedules')
      .update({
        status: 'Received',
        approved_by: verifiedBy || 'MANAGER'
      })
      .eq('loan_id', loanId)
      .eq('status', 'Paid');

    cache.flushAll();
    res.json({ success: true, record: saved.record });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// PENDING ARREARS SETTLEMENT ENDPOINTS
// ============================================================
const getDaysLateFromDate = (scheduledDate, todayStr) => {
  const cleanDate = String(scheduledDate || '').split('T')[0].split(' ')[0];
  if (!cleanDate) return 0;
  const diffDays = Math.floor((new Date(todayStr) - new Date(cleanDate)) / (1000 * 60 * 60 * 24));
  return diffDays > 0 ? diffDays : 0;
};

const summarizePendingLoanSchedules = (loan, pendingSchedules, todayStr = getTodayIST()) => {
  let scheduledEMITotal = 0;
  let partialPaidTotal = 0;
  let pendingEMITotal = 0;
  let partialEmiBalTotal = 0;
  let fullPendingEmiTotal = 0;
  let partialPenaltyTotal = 0;
  let fullPendingPenaltyTotal = 0;
  let totalPenalty = 0;
  let maxDaysLate = 0;
  let oldestDueDate = null;
  let latestDueDate = null;
  let lastPaymentAt = null;
  const weeks = [];
  const partialWeeks = [];
  const fullPendingWeeks = [];

  const detailedSchedules = (pendingSchedules || []).map(s => {
    const penalty = getPenaltyForSchedule(s, loan?.status);
    const schedBill = Number(s.amount) || 0;
    const collectedAmt = Number(s.collected_amount) || 0;
    const remEMI = Math.max(0, schedBill - collectedAmt);
    const isPartial = isSchedulePartialRow(s, loan?.status);
    const isFullPending = !isPartial;
    const schedDateStr = String(s.scheduled_date || '').split('T')[0].split(' ')[0];
    const daysLate = getDaysLateFromDate(schedDateStr, todayStr);

    scheduledEMITotal += schedBill;
    partialPaidTotal += collectedAmt;
    pendingEMITotal += remEMI;
    totalPenalty += penalty;
    if (isPartial) {
      partialEmiBalTotal += remEMI;
      partialPenaltyTotal += penalty;
    } else {
      fullPendingEmiTotal += remEMI;
      fullPendingPenaltyTotal += penalty;
    }

    if (daysLate > maxDaysLate) maxDaysLate = daysLate;
    if (schedDateStr && (!oldestDueDate || schedDateStr < oldestDueDate)) oldestDueDate = schedDateStr;
    if (schedDateStr && (!latestDueDate || schedDateStr > latestDueDate)) latestDueDate = schedDateStr;
    if (collectedAmt > 0 && s.approved_at && (!lastPaymentAt || new Date(s.approved_at) > new Date(lastPaymentAt))) {
      lastPaymentAt = s.approved_at;
    }

    if (s.week_number && !weeks.includes(s.week_number)) {
      weeks.push(s.week_number);
    }
    if (isPartial && s.week_number && !partialWeeks.includes(s.week_number)) {
      partialWeeks.push(s.week_number);
    }
    if (isFullPending && s.week_number && !fullPendingWeeks.includes(s.week_number)) {
      fullPendingWeeks.push(s.week_number);
    }

    return {
      id: s.id,
      week_number: s.week_number,
      scheduled_date: schedDateStr,
      status: s.status,
      isPartial,
      isFullPending,
      daysLate,
      billAmount: schedBill,
      collectedAmount: collectedAmt,
      remEMI,
      penalty,
      totalDue: remEMI + penalty,
      approved_at: s.approved_at || null
    };
  });

  const partialWeeksCount = partialWeeks.length;
  const fullPendingWeeksCount = fullPendingWeeks.length;
  const hasPartialPayment = partialWeeksCount > 0 || partialPaidTotal > 0;
  const hasFullPending = fullPendingWeeksCount > 0;
  const hasBothPartialAndFull = partialWeeksCount > 0 && fullPendingWeeksCount > 0;

  return {
    loanId: loan.id,
    memberId: loan.member_id || loan.members?.id,
    memberName: loan.member_name,
    memberNo: loan.members?.member_no || 'N/A',
    memberPhotoUrl: loan.member_photo_url,
    centerName: loan.centers?.name || 'N/A',
    centerId: loan.center_id,
    mobileNo: loan.mobile_no || loan.nominee_mobile || '',
    amountSanctioned: loan.amount_sanctioned,
    schemeName: loan.scheme_name || '',
    isSavingPlan: Boolean(loan.is_saving_plan),
    pendingWeeksCount: detailedSchedules.length,
    partialWeeksCount,
    fullPendingWeeksCount,
    weeks: weeks.sort((a, b) => a - b),
    partialWeeks: partialWeeks.sort((a, b) => a - b),
    fullPendingWeeks: fullPendingWeeks.sort((a, b) => a - b),
    hasPartialPayment,
    hasFullPending,
    hasBothPartialAndFull,
    oldestDueDate,
    latestDueDate,
    lastPaymentAt,
    maxDaysLate,
    scheduledEMITotal,
    partialPaidTotal,
    partialEmiBalTotal,
    fullPendingEmiTotal,
    pendingEMITotal,
    partialPenaltyTotal,
    fullPendingPenaltyTotal,
    totalPenalty,
    totalPendingDue: pendingEMITotal + totalPenalty,
    schedules: detailedSchedules
  };
};

// 1. Get All Members with Pending Overdue Dues (supports ?onlyPartial=true or ?filter=partial|both|full|all)
app.get('/api/pending-settlement/members', async (req, res) => {
  try {
    const { centerId, search, staffId, onlyPartial, filter } = req.query;
    const onlyPartialFlag = String(onlyPartial || '').toLowerCase() === 'true';
    const filterMode = String(filter || (onlyPartialFlag ? 'partial' : 'all')).trim().toLowerCase();
    const today = getTodayIST();

    // CASE A: User is actively searching by Member ID / Member No / LN / Name / Loan ID
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const cleanQ = q.replace(/[\s-]/g, '');

      const { data: allLoans, error: loansErr } = await supabase
        .from('loans')
        .select('id, member_id, member_name, mobile_no, nominee_mobile, amount_sanctioned, scheme_name, is_saving_plan, center_id, status, member_photo_url, centers(name), members(id, member_no)')
        .in('status', ['DISBURSED', 'ACTIVE', 'CREDITED', 'SANCTIONED', 'ARCHIVED']);

      if (loansErr) throw loansErr;

      const matchedLoans = (allLoans || []).filter(l => {
        const memNo = l.members?.member_no ? String(l.members.member_no).toLowerCase() : '';
        const cleanMemNo = memNo.replace(/[\s-]/g, '');
        return (
          (l.member_name && l.member_name.toLowerCase().includes(q)) ||
          (l.member_id && String(l.member_id).toLowerCase().includes(q)) ||
          (l.members?.id && String(l.members.id).toLowerCase().includes(q)) ||
          (memNo && (memNo.includes(q) || cleanMemNo.includes(cleanQ))) ||
          (l.mobile_no && String(l.mobile_no).includes(q)) ||
          (l.nominee_mobile && String(l.nominee_mobile).includes(q)) ||
          (l.id && String(l.id).includes(q)) ||
          (l.centers?.name && l.centers.name.toLowerCase().includes(q))
        );
      });

      if (matchedLoans.length === 0) return res.json([]);

      const loanIds = matchedLoans.map(l => l.id);
      const { data: allSchedules, error: schErr } = await supabase
        .from('collection_schedules')
        .select('*')
        .in('loan_id', loanIds)
        .order('scheduled_date', { ascending: true })
        .order('id', { ascending: true });

      if (schErr) throw schErr;

      const schMap = {};
      (allSchedules || []).forEach(s => {
        if (!schMap[s.loan_id]) schMap[s.loan_id] = [];
        schMap[s.loan_id].push(s);
      });

      let results = matchedLoans.map(loan => {
        const schs = schMap[loan.id] || [];
        const pendingSchs = schs.filter(s => s.scheduled_date <= today && !isScheduleEffectivelySettled(s, loan.status));
        return summarizePendingLoanSchedules(loan, pendingSchs, today);
      });

      if (filterMode === 'partial') {
        results = results.filter(r => r.hasPartialPayment && r.pendingWeeksCount > 0);
      } else if (filterMode === 'both') {
        results = results.filter(r => r.hasBothPartialAndFull);
      } else if (filterMode === 'full') {
        results = results.filter(r => r.hasFullPending);
      }

      results.sort((a, b) => {
        if (filterMode === 'partial') {
          return (Number(b.hasBothPartialAndFull) - Number(a.hasBothPartialAndFull)) || (b.pendingEMITotal - a.pendingEMITotal);
        }
        return (b.pendingEMITotal - a.pendingEMITotal) || (b.totalPendingDue - a.totalPendingDue);
      });
      return res.json(results);
    }

    // CASE B: Fetch ALL unsettled due/overdue schedules for active loans (both Partial AND Full Pending!)
    let staffCenterIds = null;
    if (staffId) {
      const { data: staffCenters } = await supabase.from('centers').select('id').ilike('staff_id', staffId);
      staffCenterIds = (staffCenters || []).map(c => c.id);
      if (staffCenterIds.length === 0) return res.json([]);
    }

    // Fetch active (non-closed, non-foreclosed) loans upfront
    let activeLoansQuery = supabase
      .from('loans')
      .select('id, member_id, member_name, mobile_no, nominee_mobile, amount_sanctioned, scheme_name, is_saving_plan, center_id, status, member_photo_url, centers(name), members(id, member_no)')
      .in('status', ['DISBURSED', 'ACTIVE', 'CREDITED', 'SANCTIONED']);
    if (centerId) {
      activeLoansQuery = activeLoansQuery.eq('center_id', centerId);
    }
    if (staffCenterIds) {
      activeLoansQuery = activeLoansQuery.in('center_id', staffCenterIds);
    }
    const { data: activeLoansData, error: activeLoansErr } = await activeLoansQuery;
    if (activeLoansErr) throw activeLoansErr;
    if (!activeLoansData || activeLoansData.length === 0) return res.json([]);

    const activeLoanMap = {};
    activeLoansData.forEach(l => { activeLoanMap[l.id] = l; });

    // Paginate with deterministic id tiebreaker so rows near 1,000 boundary are never skipped
    const pendingSchedules = [];
    let from = 0;
    const pageSize = 1000;
    while (true) {
      let schQuery = supabase
        .from('collection_schedules')
        .select('id, loan_id, member_id, member_name, week_number, amount, collected_amount, scheduled_date, approved_at, status, center_id, plan_name')
        .lte('scheduled_date', today)
        .neq('status', 'Foreclosed')
        .order('scheduled_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + pageSize - 1);

      if (centerId) {
        schQuery = schQuery.eq('center_id', centerId);
      }
      if (staffCenterIds) {
        schQuery = schQuery.in('center_id', staffCenterIds);
      }

      const { data: page, error: schErr } = await schQuery;
      if (schErr) throw schErr;
      if (!page || page.length === 0) break;
      pendingSchedules.push(...page);
      if (page.length < pageSize) break;
      from += pageSize;
    }

    // Group ALL unsettled rows (BOTH Partial AND Full Pending weeks) per active loan
    const loanGroupMap = {};
    pendingSchedules.forEach(s => {
      if (!s.loan_id || !activeLoanMap[s.loan_id]) return;
      const loanStatus = activeLoanMap[s.loan_id].status;
      if (isScheduleEffectivelySettled(s, loanStatus)) return;
      if (!loanGroupMap[s.loan_id]) {
        loanGroupMap[s.loan_id] = [];
      }
      loanGroupMap[s.loan_id].push(s);
    });

    const loanIds = Object.keys(loanGroupMap).map(Number);
    if (loanIds.length === 0) return res.json([]);

    let result = loanIds
      .map(id => summarizePendingLoanSchedules(activeLoanMap[id], loanGroupMap[id] || [], today))
      .filter(Boolean);

    if (filterMode === 'partial') {
      // Keep loans that have a Partial week, AND keep ALL their full pending overdue weeks intact!
      result = result.filter(r => r.hasPartialPayment && r.pendingWeeksCount > 0);
    } else if (filterMode === 'both') {
      result = result.filter(r => r.hasBothPartialAndFull);
    } else if (filterMode === 'full') {
      result = result.filter(r => r.hasFullPending);
    }

    result.sort((a, b) => {
      if (filterMode === 'partial' || filterMode === 'all') {
        const rankDiff = (Number(b.hasPartialPayment) - Number(a.hasPartialPayment)) || (Number(b.hasBothPartialAndFull) - Number(a.hasBothPartialAndFull));
        if (rankDiff !== 0) return rankDiff;
        return (b.pendingEMITotal - a.pendingEMITotal) || (b.totalPendingDue - a.totalPendingDue);
      }
      return (b.pendingEMITotal - a.pendingEMITotal) || (b.totalPendingDue - a.totalPendingDue);
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get Single Loan Detailed Pending Breakdown
app.get('/api/pending-settlement/loan/:loanId', async (req, res) => {
  try {
    const { loanId } = req.params;
    const today = getTodayIST();

    const { data: loan, error: loanErr } = await supabase
      .from('loans')
      .select('*, centers(name), members(member_no)')
      .eq('id', loanId)
      .single();

    if (loanErr || !loan) return res.status(404).json({ error: 'Loan not found' });

    // Fetch all schedules for this loan
    const { data: schedules, error: schErr } = await supabase
      .from('collection_schedules')
      .select('*')
      .eq('loan_id', loanId)
      .order('scheduled_date', { ascending: true });

    if (schErr) throw schErr;

    const formattedSchedules = (schedules || []).map(s => {
      const isPaid = isScheduleEffectivelySettled(s, loan.status);
      const penalty = getPenaltyForSchedule(s, loan.status);
      const isPastOrToday = s.scheduled_date <= today;
      const collectedAmt = Number(s.collected_amount) || 0;
      const isPartial = isSchedulePartialRow(s, loan.status);
      const remEMI = isPaid ? 0 : Math.max(0, Number(s.amount) - collectedAmt);
      const totalDue = remEMI + penalty;
      const daysLate = isPaid ? 0 : getDaysLateFromDate(s.scheduled_date, today);

      return {
        ...s,
        penalty,
        daysLate,
        isPastOrToday,
        isPaid,
        isPartial,
        isFullPending: isPastOrToday && !isPaid && !isPartial,
        collectedAmount: collectedAmt,
        remEMI,
        totalDue
      };
    });

    // Pending schedules only (scheduled_date <= today and not paid)
    const pendingSchedules = formattedSchedules.filter(s => s.isPastOrToday && !s.isPaid);

    let scheduledEMITotal = 0;
    let partialPaidTotal = 0;
    let pendingEMITotal = 0;
    let partialEmiBalTotal = 0;
    let fullPendingEmiTotal = 0;
    let totalPenalty = 0;
    let totalLoanPaid = 0;
    let maxDaysLate = 0;
    let oldestDueDate = null;
    let lastPaymentAt = null;
    const partialWeeks = [];
    const fullPendingWeeks = [];

    formattedSchedules.forEach(s => {
      totalLoanPaid += s.collectedAmount;
      if (s.collectedAmount > 0 && s.approved_at && (!lastPaymentAt || new Date(s.approved_at) > new Date(lastPaymentAt))) {
        lastPaymentAt = s.approved_at;
      }
    });

    pendingSchedules.forEach(s => {
      scheduledEMITotal += Number(s.amount) || 0;
      partialPaidTotal += s.collectedAmount;
      pendingEMITotal += s.remEMI;
      if (s.isPartial) {
        partialEmiBalTotal += s.remEMI;
      } else {
        fullPendingEmiTotal += s.remEMI;
      }
      totalPenalty += s.penalty;
      if (s.daysLate > maxDaysLate) maxDaysLate = s.daysLate;
      const dStr = String(s.scheduled_date || '').split('T')[0].split(' ')[0];
      if (dStr && (!oldestDueDate || dStr < oldestDueDate)) oldestDueDate = dStr;
      if (s.isPartial && s.week_number && !partialWeeks.includes(s.week_number)) partialWeeks.push(s.week_number);
      if (!s.isPartial && s.week_number && !fullPendingWeeks.includes(s.week_number)) fullPendingWeeks.push(s.week_number);
    });

    res.json({
      loan,
      allSchedules: formattedSchedules,
      pendingSchedules,
      summary: {
        totalSchedules: formattedSchedules.length,
        paidCount: formattedSchedules.filter(s => s.isPaid).length,
        pendingCount: pendingSchedules.length,
        partialWeeksCount: partialWeeks.length,
        fullPendingWeeksCount: fullPendingWeeks.length,
        hasPartialPayment: partialPaidTotal > 0 || partialWeeks.length > 0,
        hasFullPending: fullPendingWeeks.length > 0,
        hasBothPartialAndFull: partialWeeks.length > 0 && fullPendingWeeks.length > 0,
        partialWeeks,
        fullPendingWeeks,
        oldestDueDate,
        lastPaymentAt,
        maxDaysLate,
        totalLoanPaid,
        scheduledEMITotal,
        partialPaidTotal,
        partialEmiBalTotal,
        fullPendingEmiTotal,
        pendingEMITotal,
        totalPenalty,
        grandTotalDue: pendingEMITotal + totalPenalty
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Process Pending Arrears Settlement (Waterfall Allocation)
app.post('/api/pending-settlement/pay', async (req, res) => {
  try {
    const { loanId, amountPaid, waivePenalty, waiverPercentage, selectedScheduleIds, paymentMode, remarks, staffName } = req.body;
    const today = getTodayIST();
    const paidAmount = Number(amountPaid) || 0;

    if (paidAmount <= 0) {
      return res.status(400).json({ error: 'Amount paid must be greater than zero' });
    }

    // Fetch loan details
    const { data: loan, error: loanErr } = await supabase
      .from('loans')
      .select('id, status, member_name, mobile_no, nominee_mobile, amount_sanctioned, is_saving_plan, total_saving, center_id, centers(name), members(member_no)')
      .eq('id', loanId)
      .single();

    if (loanErr || !loan) return res.status(404).json({ error: 'Loan not found' });

    // Fetch pending or short-paid schedules for this loan (do not exclude Received short-paid rows!)
    let schQuery = supabase
      .from('collection_schedules')
      .select('*')
      .eq('loan_id', loanId)
      .neq('status', 'Foreclosed')
      .order('scheduled_date', { ascending: true });

    if (selectedScheduleIds && selectedScheduleIds.length > 0) {
      schQuery = schQuery.in('id', selectedScheduleIds);
    } else {
      schQuery = schQuery.lte('scheduled_date', today);
    }

    const { data: rawSchedulesToProcess, error: schErr } = await schQuery;
    if (schErr) throw schErr;
    const schedulesToProcess = (rawSchedulesToProcess || []).filter(sch => !isScheduleEffectivelySettled(sch, loan.status));
    if (schedulesToProcess.length === 0) {
      return res.status(400).json({ error: 'No pending schedules to settle' });
    }

    let remainingCash = paidAmount;
    const updates = [];
    const settledWeeks = [];
    let waivedPenaltyTotal = 0;

    // Calculate effective percentage waiver (0% to 100%)
    let pct = 0;
    if (waiverPercentage !== undefined && waiverPercentage !== null && waiverPercentage !== '') {
      pct = Math.min(100, Math.max(0, Number(waiverPercentage) || 0));
    } else if (waivePenalty) {
      pct = 100;
    }

    for (let idx = 0; idx < schedulesToProcess.length; idx++) {
      const sch = schedulesToProcess[idx];
      if (remainingCash <= 0) break;

      const fullPenalty = getPenaltyForSchedule(sch, loan.status);
      const waivedPortion = Math.round((fullPenalty * pct) / 100);
      const penalty = Math.max(0, fullPenalty - waivedPortion);
      waivedPenaltyTotal += waivedPortion;

      const targetForThisSchedule = Number(sch.amount) + penalty;
      const alreadyCollected = Number(sch.collected_amount) || 0;
      const dueOnSchedule = Math.max(0, targetForThisSchedule - alreadyCollected);
      const isLastSchedule = idx === schedulesToProcess.length - 1;

      const allocation = dueOnSchedule > 0
        ? Math.min(remainingCash, dueOnSchedule)
        : (isLastSchedule ? remainingCash : 0);
      const newCollectedTotal = alreadyCollected + allocation;
      remainingCash -= allocation;

      let newStatus = 'Pending';
      if (newCollectedTotal >= targetForThisSchedule) {
        newStatus = 'Paid';
        if (sch.week_number) settledWeeks.push(`Week ${sch.week_number}`);
      } else if (newCollectedTotal > 0) {
        newStatus = 'Partial';
      }

      updates.push({
        id: sch.id,
        schedule: sch,
        appliedPenalty: penalty,
        collected_amount: newCollectedTotal,
        status: newStatus,
        approved_at: new Date().toISOString()
      });
    }

    // Apply updates to collection_schedules
    await Promise.all(
      updates.map(u => 
        supabase
          .from('collection_schedules')
          .update({
            collected_amount: u.collected_amount,
            status: u.status,
            approved_at: u.approved_at
          })
          .eq('id', u.id)
      )
    );
    cache.flushAll();

    // Sync WEEKLY_SAVING ledger for each settled/partially settled schedule (after-waiver penalty)
    let savingCreditedTotal = 0;
    for (const u of updates) {
      const sch = u.schedule;
      if ((Number(sch.saving_amount) || 0) <= 0) continue;
      const prevSavingAmt = Math.min(
        Number(sch.saving_amount) || 0,
        Math.max(0, (Number(sch.collected_amount) || 0) - getScheduleSplit(sch).emiAmount - u.appliedPenalty)
      );
      const newSavingAmt = await syncScheduleSaving(sch, u.collected_amount, u.appliedPenalty, staffName || 'Collection RO');
      savingCreditedTotal += Math.max(0, newSavingAmt - prevSavingAmt);
    }

    // Google Sheets Sync: Remove any schedules that turned 'Paid' or fully collected base amount
    const newlyPaidIds = updates
      .filter(u => ['Paid', 'Received', 'Verified'].includes(u.status) || u.collected_amount >= (Number(u.schedule?.amount) || 0))
      .map(u => u.id);
    if (newlyPaidIds.length > 0) {
      removePaidFromGoogleSheets(newlyPaidIds, 'settlement');
    } else if (updates.length > 0) {
      scheduleGoogleSheetsRefresh('settlement partial', 8000);
    }

    // Check if entire loan is now fully cleared / closed
    const { data: allLoanSchedules } = await supabase
      .from('collection_schedules')
      .select('status, amount, collected_amount')
      .eq('loan_id', loanId);

    let isFullyPaid = false;
    let closedLoan = null;
    if (allLoanSchedules && allLoanSchedules.length > 0) {
      isFullyPaid = allLoanSchedules.every(s => isScheduleEffectivelySettled(s, loan.status));
      if (isFullyPaid) {
        const { data: closed } = await supabase
          .from('loans')
          .update({ status: 'CLOSED' })
          .eq('id', loanId)
          .select('id, member_name, member_id, center_id')
          .single();
        closedLoan = closed || null;
      }
    }

    // Calculate remaining loan balance + latest saving balance
    let remainingLoanBal = 0;
    const { data: freshSchedules } = await supabase
      .from('collection_schedules')
      .select('amount, collected_amount, status')
      .eq('loan_id', loanId);

    (freshSchedules || []).forEach(s => {
      if (!isScheduleEffectivelySettled(s, closedLoan ? 'CLOSED' : loan.status)) {
        const d = Number(s.amount) - (Number(s.collected_amount) || 0);
        if (d > 0) remainingLoanBal += d;
      }
    });

    const { data: freshLoanSaving } = await supabase
      .from('loans')
      .select('total_saving')
      .eq('id', loanId)
      .maybeSingle();

    // Send WhatsApp settlement receipt in background
    (async () => {
      try {
        const primaryPhone = loan.mobile_no;
        const nomineePhone = loan.nominee_mobile;
        const phone = primaryPhone || nomineePhone;

        if (phone) {
          const receiptText = whatsappService.generatePendingSettlementReceiptText({
            memberName: loan.member_name,
            memberNo: loan.members?.member_no || '',
            centerName: loan.centers?.name || '',
            date: new Date().toLocaleDateString('en-GB'),
            amountPaid: paidAmount,
            settledWeeks,
            waivedPenalty: waivedPenaltyTotal,
            savingCredited: savingCreditedTotal > 0 ? savingCreditedTotal : null,
            totalSavingBalance: loan.is_saving_plan ? (Number(freshLoanSaving?.total_saving) || 0) : null,
            remainingBalance: remainingLoanBal
          });

          const sendOpts = { category: 'Arrears Settlement', memberName: loan.member_name };
          const res1 = await whatsappService.sendMessage(phone, receiptText, sendOpts);
          if (!res1.success && primaryPhone && nomineePhone) {
            await whatsappService.sendMessage(nomineePhone, receiptText, sendOpts);
          }
        }
      } catch (waErr) {
        console.error('[WhatsApp] Settlement receipt error:', waErr.message);
      }
    })();

    res.json({
      success: true,
      message: 'Pending settlement processed successfully!',
      settledWeeks,
      totalPaid: paidAmount,
      savingCredited: savingCreditedTotal,
      remainingLoanBalance: remainingLoanBal,
      closedLoan
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// MEMBER SAVINGS & PASSBOOK ENDPOINTS
// Constraints: public.member_savings.transaction_type IN ('STP', 'WEEKLY_SAVING', 'WITHDRAWAL')
// Carry-forward balance across closed/active loans per member.
// ============================================================

// 1. Search Members & Carry-Forward Saving Balances
app.get('/api/savings/members', async (req, res) => {
  try {
    const { search } = req.query;

    const { data: allLoans, error: loansErr } = await supabase
      .from('loans')
      .select('id, member_id, member_name, mobile_no, nominee_mobile, amount_sanctioned, center_id, status, member_photo_url, is_saving_plan, stp_amount, saving_per_week, total_saving, scheme_name, centers(name), members(id, member_no)')
      .in('status', ['DISBURSED', 'ACTIVE', 'CREDITED', 'SANCTIONED', 'ARCHIVED', 'CLOSED'])
      .order('id', { ascending: false });

    if (loansErr) throw loansErr;

    let filteredLoans = allLoans || [];
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const cleanQ = q.replace(/[\s-]/g, '');
      filteredLoans = filteredLoans.filter(l => {
        const memNo = l.members?.member_no ? String(l.members.member_no).toLowerCase() : '';
        const cleanMemNo = memNo.replace(/[\s-]/g, '');
        return (
          (l.member_name && l.member_name.toLowerCase().includes(q)) ||
          (l.member_id && String(l.member_id).toLowerCase().includes(q)) ||
          (l.members?.id && String(l.members.id).toLowerCase().includes(q)) ||
          (memNo && (memNo.includes(q) || cleanMemNo.includes(cleanQ))) ||
          (l.mobile_no && String(l.mobile_no).includes(q)) ||
          (l.id && String(l.id).includes(q)) ||
          (l.centers?.name && l.centers.name.toLowerCase().includes(q))
        );
      });
    } else {
      filteredLoans = filteredLoans.filter(l => l.is_saving_plan || (Number(l.total_saving) || 0) > 0);
    }

    if (filteredLoans.length === 0) return res.json([]);

    const memberIds = [...new Set(filteredLoans.map(l => l.member_id).filter(Boolean))];
    const loanIds = filteredLoans.map(l => l.id);

    // Fetch all member_savings transactions for matched members or loans
    let savQuery = supabase.from('member_savings').select('*');
    if (memberIds.length > 0 && loanIds.length > 0) {
      savQuery = savQuery.or(`member_id.in.(${memberIds.join(',')}),loan_id.in.(${loanIds.join(',')})`);
    } else if (loanIds.length > 0) {
      savQuery = savQuery.in('loan_id', loanIds);
    }
    const { data: allSavings, error: savErr } = await savQuery;
    if (savErr) throw savErr;

    // Group by member_id (or loan-<id> fallback if member_id is null) for Carry Forward summary
    const memberMap = {};
    filteredLoans.forEach(l => {
      const key = l.member_id ? `m-${l.member_id}` : `l-${l.id}`;
      if (!memberMap[key]) {
        memberMap[key] = {
          memberKey: key,
          memberId: l.member_id || l.members?.id || null,
          latestLoanId: l.id,
          memberName: l.member_name,
          memberNo: l.members?.member_no || 'N/A',
          memberPhotoUrl: l.member_photo_url,
          centerName: l.centers?.name || 'N/A',
          centerId: l.center_id,
          mobileNo: l.mobile_no || l.nominee_mobile || '',
          isSavingPlan: Boolean(l.is_saving_plan),
          savingPerWeek: Number(l.saving_per_week) || 0,
          stpAmount: Number(l.stp_amount) || 0,
          loanIds: [],
          loans: [],
          totalWeeklySaving: 0,
          totalWithdrawn: 0,
          totalSTP: 0,
          availableBalance: 0
        };
      } else {
        if (l.is_saving_plan) memberMap[key].isSavingPlan = true;
        if ((Number(l.saving_per_week) || 0) > memberMap[key].savingPerWeek) {
          memberMap[key].savingPerWeek = Number(l.saving_per_week) || 0;
        }
        if ((Number(l.stp_amount) || 0) > memberMap[key].stpAmount) {
          memberMap[key].stpAmount = Number(l.stp_amount) || 0;
        }
      }
      memberMap[key].loanIds.push(l.id);
      memberMap[key].loans.push({
        id: l.id,
        status: l.status,
        amountSanctioned: l.amount_sanctioned,
        isSavingPlan: Boolean(l.is_saving_plan),
        savingPerWeek: Number(l.saving_per_week) || 0,
        stpAmount: Number(l.stp_amount) || 0,
        totalSaving: Number(l.total_saving) || 0
      });
    });

    (allSavings || []).forEach(tx => {
      const key = tx.member_id ? `m-${tx.member_id}` : `l-${tx.loan_id}`;
      const m = memberMap[key];
      if (!m) return;
      const amt = Number(tx.amount) || 0;
      if (tx.transaction_type === 'WEEKLY_SAVING') m.totalWeeklySaving += amt;
      else if (tx.transaction_type === 'WITHDRAWAL') m.totalWithdrawn += amt;
      else if (tx.transaction_type === 'STP') m.totalSTP += amt;
    });

    const results = Object.values(memberMap).map(m => ({
      ...m,
      availableBalance: Math.max(0, m.totalWeeklySaving - m.totalWithdrawn)
    }));

    results.sort((a, b) => b.availableBalance - a.availableBalance);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Full Saving Passbook Ledger for a Member (or Loan)
app.get('/api/savings/member/:memberKey', async (req, res) => {
  try {
    const { memberKey } = req.params;
    const { loanId } = req.query;

    let loansQuery = supabase
      .from('loans')
      .select('id, member_id, member_name, mobile_no, nominee_mobile, amount_sanctioned, center_id, status, member_photo_url, is_saving_plan, stp_amount, saving_per_week, total_saving, scheme_name, created_at, centers(name), members(id, member_no)')
      .order('id', { ascending: false });

    const numericId = Number(String(memberKey).replace(/^m-|^l-/, ''));
    if (String(memberKey).startsWith('l-') && !loanId) {
      loansQuery = loansQuery.eq('id', numericId);
    } else if (!Number.isNaN(numericId) && numericId > 0) {
      loansQuery = loansQuery.eq('member_id', numericId);
    } else if (loanId) {
      loansQuery = loansQuery.eq('id', Number(loanId));
    } else {
      return res.status(400).json({ error: 'Invalid member identifier' });
    }

    const { data: memberLoans, error: lErr } = await loansQuery;
    if (lErr) throw lErr;
    if (!memberLoans || memberLoans.length === 0) {
      return res.status(404).json({ error: 'Member loans not found' });
    }

    const loanIds = memberLoans.map(l => l.id);
    const actualMemberId = memberLoans[0].member_id;

    let txQuery = supabase
      .from('member_savings')
      .select('*')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });

    if (actualMemberId) {
      txQuery = txQuery.or(`member_id.eq.${actualMemberId},loan_id.in.(${loanIds.join(',')})`);
    } else {
      txQuery = txQuery.in('loan_id', loanIds);
    }

    const { data: rawTx, error: txErr } = await txQuery;
    if (txErr) throw txErr;

    let runningBalance = 0;
    let totalWeeklySaving = 0;
    let totalWithdrawn = 0;
    let totalSTP = 0;

    const transactions = (rawTx || []).map(tx => {
      const amt = Number(tx.amount) || 0;
      if (tx.transaction_type === 'WEEKLY_SAVING') {
        totalWeeklySaving += amt;
        runningBalance += amt;
      } else if (tx.transaction_type === 'WITHDRAWAL') {
        totalWithdrawn += amt;
        runningBalance = Math.max(0, runningBalance - amt);
      } else if (tx.transaction_type === 'STP') {
        totalSTP += amt;
      }
      return {
        ...tx,
        runningBalance
      };
    });

    res.json({
      member: {
        memberId: actualMemberId,
        memberName: memberLoans[0].member_name,
        memberNo: memberLoans[0].members?.member_no || 'N/A',
        memberPhotoUrl: memberLoans[0].member_photo_url,
        centerName: memberLoans[0].centers?.name || 'N/A',
        centerId: memberLoans[0].center_id,
        mobileNo: memberLoans[0].mobile_no || memberLoans[0].nominee_mobile || '',
        latestLoanId: memberLoans[0].id
      },
      loans: memberLoans,
      summary: {
        totalWeeklySaving,
        totalWithdrawn,
        availableBalance: Math.max(0, totalWeeklySaving - totalWithdrawn),
        totalSTP
      },
      transactions: transactions.reverse() // newest first for display
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Manual Add / Deposit Member Saving ('WEEKLY_SAVING' — respects SQL CHECK constraint)
app.post('/api/savings/deposit', async (req, res) => {
  try {
    const { memberId, loanId, amount, notes, staffName } = req.body;
    const depositAmt = Number(amount) || 0;

    if (depositAmt <= 0) {
      return res.status(400).json({ error: 'Saving amount must be greater than zero' });
    }

    let loanQuery = supabase
      .from('loans')
      .select('id, member_id, member_name, mobile_no, nominee_mobile, center_id, total_saving, centers(name), members(member_no)')
      .order('id', { ascending: false });

    if (memberId) {
      loanQuery = loanQuery.eq('member_id', memberId);
    } else if (loanId) {
      loanQuery = loanQuery.eq('id', loanId);
    } else {
      return res.status(400).json({ error: 'Member ID or Loan ID is required' });
    }

    const { data: loansList, error: lErr } = await loanQuery;
    if (lErr || !loansList || loansList.length === 0) {
      return res.status(404).json({ error: 'Member loan record not found' });
    }

    const actualMemberId = loansList[0].member_id || memberId || null;
    const loanIds = loansList.map(l => l.id);
    const targetLoan = (loanId && loansList.find(l => Number(l.id) === Number(loanId))) || loansList[0];

    const { data: inserted, error: insErr } = await supabase
      .from('member_savings')
      .insert([{
        loan_id: targetLoan.id,
        member_id: actualMemberId,
        member_name: targetLoan.member_name,
        center_id: targetLoan.center_id,
        center_name: targetLoan.centers?.name || '',
        schedule_id: null,
        week_number: null,
        transaction_type: 'WEEKLY_SAVING',
        amount: depositAmt,
        notes: notes?.trim() || 'Manual saving deposit',
        created_by: staffName || 'Collection RO'
      }])
      .select()
      .single();

    if (insErr) throw insErr;

    await recalculateLoanTotalSaving(targetLoan.id);

    let balQuery = supabase.from('member_savings').select('transaction_type, amount');
    if (actualMemberId) {
      balQuery = balQuery.or(`member_id.eq.${actualMemberId},loan_id.in.(${loanIds.join(',')})`);
    } else {
      balQuery = balQuery.in('loan_id', loanIds);
    }
    const { data: txRows } = await balQuery;
    let weeklyTotal = 0;
    let withdrawalTotal = 0;
    (txRows || []).forEach(r => {
      const a = Number(r.amount) || 0;
      if (r.transaction_type === 'WEEKLY_SAVING') weeklyTotal += a;
      else if (r.transaction_type === 'WITHDRAWAL') withdrawalTotal += a;
    });
    const newAvailableBalance = Math.max(0, weeklyTotal - withdrawalTotal);

    res.json({
      success: true,
      message: `₹${depositAmt.toLocaleString('en-IN')} added to ${targetLoan.member_name}'s savings.`,
      transaction: inserted,
      availableBalance: newAvailableBalance
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Withdraw / Refund Member Saving ('WITHDRAWAL')
app.post('/api/savings/withdraw', async (req, res) => {
  try {
    const { memberId, loanId, amount, notes, staffName } = req.body;
    const withdrawAmt = Number(amount) || 0;

    if (withdrawAmt <= 0) {
      return res.status(400).json({ error: 'Withdrawal amount must be greater than zero' });
    }

    // Fetch member's loans to identify target loan & contact details
    let loanQuery = supabase
      .from('loans')
      .select('id, member_id, member_name, mobile_no, nominee_mobile, center_id, total_saving, centers(name), members(member_no)')
      .order('id', { ascending: false });

    if (memberId) {
      loanQuery = loanQuery.eq('member_id', memberId);
    } else if (loanId) {
      loanQuery = loanQuery.eq('id', loanId);
    } else {
      return res.status(400).json({ error: 'Member ID or Loan ID is required' });
    }

    const { data: loansList, error: lErr } = await loanQuery;
    if (lErr || !loansList || loansList.length === 0) {
      return res.status(404).json({ error: 'Member loan record not found' });
    }

    const actualMemberId = loansList[0].member_id || memberId || null;
    const loanIds = loansList.map(l => l.id);

    // Check true live saving balance across carry-forward account
    let balQuery = supabase.from('member_savings').select('transaction_type, amount');
    if (actualMemberId) {
      balQuery = balQuery.or(`member_id.eq.${actualMemberId},loan_id.in.(${loanIds.join(',')})`);
    } else {
      balQuery = balQuery.in('loan_id', loanIds);
    }

    const { data: txRows, error: balErr } = await balQuery;
    if (balErr) throw balErr;

    let weeklyTotal = 0;
    let withdrawalTotal = 0;
    (txRows || []).forEach(r => {
      const a = Number(r.amount) || 0;
      if (r.transaction_type === 'WEEKLY_SAVING') weeklyTotal += a;
      else if (r.transaction_type === 'WITHDRAWAL') withdrawalTotal += a;
    });

    const availableBalance = Math.max(0, weeklyTotal - withdrawalTotal);
    if (withdrawAmt > availableBalance) {
      return res.status(400).json({
        error: `Insufficient saving balance! Available balance is ₹${availableBalance.toLocaleString('en-IN')}`
      });
    }

    // Attach withdrawal to loan with positive saving balance (or specified/latest loan)
    const targetLoan = (loanId && loansList.find(l => Number(l.id) === Number(loanId))) ||
      loansList.find(l => (Number(l.total_saving) || 0) > 0) ||
      loansList[0];

    const { data: inserted, error: insErr } = await supabase
      .from('member_savings')
      .insert([{
        loan_id: targetLoan.id,
        member_id: actualMemberId,
        member_name: targetLoan.member_name,
        center_id: targetLoan.center_id,
        center_name: targetLoan.centers?.name || '',
        schedule_id: null,
        week_number: null,
        transaction_type: 'WITHDRAWAL',
        amount: withdrawAmt,
        notes: notes?.trim() || 'Saving withdrawal / refund to member',
        created_by: staffName || 'Collection RO'
      }])
      .select()
      .single();

    if (insErr) throw insErr;

    // Deduct from loans.total_saving across member's loans with positive saving
    let remToDeduct = withdrawAmt;
    for (const l of loansList) {
      if (remToDeduct <= 0) break;
      const curSav = Number(l.total_saving) || 0;
      if (curSav > 0) {
        const deductHere = Math.min(curSav, remToDeduct);
        await supabase.from('loans').update({ total_saving: curSav - deductHere }).eq('id', l.id);
        remToDeduct -= deductHere;
      }
    }

    const newAvailableBalance = Math.max(0, availableBalance - withdrawAmt);

    // Send WhatsApp Saving Withdrawal Receipt (Async background)
    (async () => {
      try {
        const primaryPhone = targetLoan.mobile_no;
        const nomineePhone = targetLoan.nominee_mobile;
        const phone = primaryPhone || nomineePhone;
        if (phone) {
          const msg = whatsappService.generateSavingWithdrawalReceiptText({
            memberName: targetLoan.member_name,
            memberNo: targetLoan.members?.member_no || '',
            centerName: targetLoan.centers?.name || '',
            date: new Date().toLocaleDateString('en-GB'),
            withdrawnAmount: withdrawAmt,
            remainingBalance: newAvailableBalance,
            notes: notes?.trim() || ''
          });
          const sendOpts = { category: 'Saving Withdrawal', memberName: targetLoan.member_name };
          const res1 = await whatsappService.sendMessage(phone, msg, sendOpts);
          if (!res1.success && primaryPhone && nomineePhone) {
            await whatsappService.sendMessage(nomineePhone, msg, sendOpts);
          }
        }
      } catch (waErr) {
        console.error('[WhatsApp] Withdrawal receipt error:', waErr.message);
      }
    })();

    res.json({
      success: true,
      message: 'Saving withdrawal recorded successfully!',
      transaction: inserted,
      availableBalance: newAvailableBalance
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE Center (cascade: storage images → schedules → loans → center)
app.delete('/api/centers/:id', async (req, res) => {
  const centerId = parseInt(req.params.id);
  if (!centerId) return res.status(400).json({ error: 'Invalid center ID' });

  try {
    // Step 1: Verify center exists
    const { data: center, error: ce } = await supabase
      .from('centers')
      .select('id, name')
      .eq('id', centerId)
      .single();
    if (ce || !center) return res.status(404).json({ error: 'Center not found' });

    // Step 2: Fetch all loan photo URLs BEFORE deleting loans
    const { data: loans, error: le } = await supabase
      .from('loans')
      .select('id, member_photo_url')
      .eq('center_id', centerId);
    if (le) throw le;

    // Step 3: Delete storage images for this center's loans only
    const photoUrls = (loans || []).map(l => l.member_photo_url).filter(Boolean);
    const storageDeleted = [];
    for (const url of photoUrls) {
      try {
        const filename = url.split('/').pop().split('?')[0];
        const { error: se } = await supabase.storage.from('loan-documents').remove([filename]);
        if (!se) storageDeleted.push(filename);
      } catch (_) {}
    }

    // Step 4: Delete collection_schedules for this center only
    const { error: e1, count: c1 } = await supabase
      .from('collection_schedules')
      .delete({ count: 'exact' })
      .eq('center_id', centerId);
    if (e1) throw e1;

    // Step 5: Delete loans for this center only
    const { error: e2, count: c2 } = await supabase
      .from('loans')
      .delete({ count: 'exact' })
      .eq('center_id', centerId);
    if (e2) throw e2;

    // Step 6: Delete the center itself
    const { error: e3 } = await supabase
      .from('centers')
      .delete()
      .eq('id', centerId);
    if (e3) throw e3;

    // Invalidate cache
    cache.flushAll();
    scheduleGoogleSheetsRefresh('center deleted', 3000);

    res.json({
      success: true,
      message: `Center "${center.name}" deleted successfully`,
      deleted: {
        center: center.name,
        schedules: c1 || 0,
        loans: c2 || 0,
        images: storageDeleted.length
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/login', async (req, res) => {
  const { staffId, password, role } = req.body;
  
  try {
    // Check if the user exists and the password matches in the 'staff' table
    // Using .eq for fast indexed case-normalized matching
    const { data: staff, error } = await supabase
      .from('staff')
      .select('*')
      .eq('staff_id', String(staffId || '').trim().toUpperCase())
      .eq('password', String(password || '').trim())
      .single();

    if (error || !staff) {
      return res.status(401).json({ message: 'Invalid Staff ID or Password!' });
    }

    // Strict check for the 'Relationship Officer' role
    if (staff.role !== 'Relationship Officer') {
      return res.status(403).json({ message: 'Access Denied: Only Relationship Officers are permitted to enter this portal!' });
    }

    // Success response with actual name, ID, and branch from database
    return res.status(200).json({
      message: 'Login successful',
      role: staff.role,
      staffId: staff.staff_id,
      name: staff.name,
      branch: staff.branch
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Database authentication failed' });
  }
});

// Serve WhatsApp Admin standalone build if available at /whatsapp-admin
const whatsappAdminDist = path.join(__dirname, '../whatsapp-admin/dist');
if (fs.existsSync(whatsappAdminDist)) {
  app.get('/whatsapp-admin', (req, res, next) => {
    if (req.originalUrl.split('?')[0] === '/whatsapp-admin') {
      return res.redirect(301, '/whatsapp-admin/');
    }
    return next();
  });
  app.use('/whatsapp-admin', express.static(whatsappAdminDist));
  app.get('/whatsapp-admin/*', (req, res) => {
    res.sendFile(path.join(whatsappAdminDist, 'index.html'));
  });
}

// Serve Static Files from Frontend Dist folder
app.use(express.static(path.join(__dirname, '../frontend/dist')));

// SPA Catch-all: Hand over non-API routes to React Router
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  res.sendFile(path.join(__dirname, '../frontend/dist/index.html'));
});

// ============================================================
// AUTO-HEAL ALL CENTERS — Runs on startup and daily at midnight
// Fixes: null loan_ids + wrong EMI amounts across ALL centers
// ============================================================
async function autoHealAll(trigger = 'manual') {
  try {
    console.log(`[AutoHeal] Starting full system heal (trigger: ${trigger})...`);
    const { data: centers } = await supabase.from('centers').select('id, name');
    if (!centers || centers.length === 0) return;

    let totalFixed = 0;

    for (const center of centers) {
      const centerFixed = await healCenterSchedules(center.id);
      if (centerFixed > 0) {
        totalFixed += centerFixed;
        console.log(`[AutoHeal] ${center.name}: fixed ${centerFixed} record(s)`);
      }
    }

    console.log(`[AutoHeal] Done. Total fixed: ${totalFixed} record(s).`);
    cache.flushAll(); // Clear cache so fresh data is served after heal
  } catch (err) {
    console.error('[AutoHeal] Error during full heal:', err.message);
  }
}

// Helper function to sync current pending collections to Google Sheets
const SYNC_STATE_FILE = path.join(__dirname, 'last_sync_date.json');
let isGoogleSheetsSyncRunning = false;
let lastGoogleSheetsSyncAt = 0;
let lastSyncedSignature = null;
let googleSheetsRefreshTimer = null;

function scheduleGoogleSheetsRefresh(reason = 'change', delayMs = 8000) {
  if (googleSheetsRefreshTimer) {
    clearTimeout(googleSheetsRefreshTimer);
  }
  googleSheetsRefreshTimer = setTimeout(async () => {
    googleSheetsRefreshTimer = null;
    if (isGoogleSheetsSyncRunning) {
      scheduleGoogleSheetsRefresh(`${reason}-retry`, 5000);
      return;
    }
    try {
      console.log(`[Google Sheets Sync] Debounced full refresh triggered (${reason})...`);
      await syncAllPendingToGoogleSheets({ force: true });
    } catch (err) {
      console.error(`[Google Sheets Sync] Debounced refresh error (${reason}):`, err.message);
    }
  }, delayMs);
}

function getLastSyncDate() {
  try {
    if (fs.existsSync(SYNC_STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8'));
      return data.lastSyncDate || null;
    }
  } catch (_) {}
  return null;
}

function setLastSyncDate(dateStr) {
  try {
    fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify({ lastSyncDate: dateStr, updatedAt: new Date().toISOString() }), 'utf8');
  } catch (err) {
    console.error('[Google Sheets Sync] Error writing sync state file:', err.message);
  }
}

async function fetchNormalizedPendingRecords({ includeToday = null } = {}) {
  const now = new Date();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
  const currentHourIST = parseInt(
    new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hourCycle: 'h23' }).format(now),
    10
  );

  // Business rule: Today's (on-day) collections are only added to Google Sheet AFTER 6:00 PM IST (18:00).
  // Before 6:00 PM IST, sync only overdue schedules from previous days (scheduled_date < today).
  const shouldIncludeToday = includeToday !== null ? Boolean(includeToday) : currentHourIST >= 18;
  const cutoffMode = shouldIncludeToday ? 'AFTER_6PM' : 'BEFORE_6PM';

  // Fetch all unpaid pending schedules matching cutoff using pagination (avoids Supabase 1,000-row cap)
  const schedules = [];
  const pageSize = 1000;
  let from = 0;
  while (true) {
    let query = supabase
      .from('collection_schedules')
      .select('id, amount, status, collected_amount, scheduled_date, member_id, loan_id, center_id, center_name, member_name, week_number');

    query = shouldIncludeToday
      ? query.lte('scheduled_date', today)
      : query.lt('scheduled_date', today);

    const { data: page, error: schError } = await query
      .not('status', 'in', '("Paid","Received","Verified")')
      .order('scheduled_date', { ascending: true })
      .range(from, from + pageSize - 1);

    if (schError) throw schError;
    if (!page || page.length === 0) break;
    schedules.push(...page);
    if (page.length < pageSize) break;
    from += pageSize;
  }

  if (schedules.length === 0) {
    return { today, currentHourIST, shouldIncludeToday, records: [], signature: `${today}|${cutoffMode}|EMPTY` };
  }

  // 1. Fetch centers for name lookup fallback
  const { data: centers } = await supabase.from('centers').select('id, name');
  const centerMap = {};
  if (centers) {
    centers.forEach(c => { centerMap[c.id] = c.name; });
  }

  // 2. Fetch associated loans for status, member_no and mobile numbers (indexed ID lookup + Name fallback)
  const loanIds = [...new Set(schedules.map(s => s.loan_id).filter(Boolean))];
  const missingLoanNames = [...new Set(
    schedules.filter(s => !s.loan_id && s.member_name).map(s => s.member_name.trim())
  )];

  const loanById = {};
  const loanByName = {};
  const registerLoan = (l) => {
    const info = {
      status: l.status ? String(l.status).trim().toUpperCase() : '',
      mobile1: l.mobile_no ? String(l.mobile_no).trim() : '',
      mobile2: l.nominee_mobile ? String(l.nominee_mobile).trim() : '',
      memberNo: l.members?.member_no || ''
    };
    loanById[l.id] = info;
    if (l.member_name) {
      loanByName[l.member_name.trim().toLowerCase()] = info;
    }
  };

  for (let i = 0; i < loanIds.length; i += 500) {
    const chunk = loanIds.slice(i, i + 500);
    const { data: loansById } = await supabase
      .from('loans')
      .select('id, member_name, mobile_no, nominee_mobile, status, members(member_no)')
      .in('id', chunk);
    (loansById || []).forEach(registerLoan);
  }

  if (missingLoanNames.length > 0) {
    const { data: loansByName } = await supabase
      .from('loans')
      .select('id, member_name, mobile_no, nominee_mobile, status, members(member_no)')
      .in('member_name', missingLoanNames);
    (loansByName || []).forEach(registerLoan);
  }

  // 3. Build records strictly from exact database amounts (exclude closed loans & already-billed rows)
  const inactiveLoanStatuses = new Set(['CLOSED', 'FORECLOSED', 'SETTLED', 'CANCELLED', 'REJECTED', 'COMPLETED']);
  const closedScheduleStatuses = new Set(['paid', 'verified', 'received']);
  const records = [];

  for (const s of schedules) {
    const cleanStatus = s.status ? String(s.status).trim() : 'Pending';
    if (closedScheduleStatuses.has(cleanStatus.toLowerCase())) continue;

    const loanInfo = (s.loan_id ? loanById[s.loan_id] : null) ||
                     (s.member_name ? loanByName[s.member_name.trim().toLowerCase()] : null) ||
                     { status: '', mobile1: '', mobile2: '', memberNo: '' };

    if (loanInfo.status && inactiveLoanStatuses.has(loanInfo.status)) continue;

    const baseAmount = Number(s.amount) || 0;
    const collectedAmount = Number(s.collected_amount) || 0;
    const amountDue = baseAmount - collectedAmount;
    if (amountDue <= 0) continue;

    const schedDateStr = String(s.scheduled_date || '').split('T')[0].split(' ')[0];
    const weekNum = Number(s.week_number) || 0;

    let daysLate = 0;
    if (schedDateStr) {
      const sDate = new Date(schedDateStr);
      const tDate = new Date(today);
      daysLate = Math.max(0, Math.floor((tDate - sDate) / (1000 * 60 * 60 * 24)));
    }

    records.push({
      pendingDate: schedDateStr,
      daysLate,
      centerName: String(s.center_name || centerMap[s.center_id] || '').trim(),
      memberId: loanInfo.memberNo || String(s.member_name || '').trim(),
      memberName: String(s.member_name || '').trim(),
      weekNumber: weekNum || '',
      weekLabel: weekNum ? `Week ${weekNum}` : '',
      mobile1: loanInfo.mobile1 || '',
      mobile2: loanInfo.mobile2 || '',
      baseAmount,
      collectedAmount,
      pendingDue: amountDue,
      status: cleanStatus,
      scheduleId: s.id
    });
  }

  // 4. Sort strictly Date-wise (oldest date first), then Center -> Member -> Week -> ID
  records.sort((a, b) => {
    const dateCmp = String(a.pendingDate).localeCompare(String(b.pendingDate));
    if (dateCmp !== 0) return dateCmp;
    const centerCmp = String(a.centerName).localeCompare(String(b.centerName));
    if (centerCmp !== 0) return centerCmp;
    const nameCmp = String(a.memberName).localeCompare(String(b.memberName));
    if (nameCmp !== 0) return nameCmp;
    const weekCmp = (Number(a.weekNumber) || 0) - (Number(b.weekNumber) || 0);
    if (weekCmp !== 0) return weekCmp;
    return Number(a.scheduleId) - Number(b.scheduleId);
  });

  const signature = `${today}|${cutoffMode}|${records.map(r => `${r.scheduleId}:${r.baseAmount}:${r.collectedAmount}:${r.status}`).join(',')}`;
  return { today, currentHourIST, shouldIncludeToday, records, signature };
}

async function syncAllPendingToGoogleSheets({ force = false, includeToday = null, prefetched = null } = {}) {
  if (isGoogleSheetsSyncRunning) {
    console.log('[Google Sheets Sync] Sync already in progress — skipping duplicate trigger.');
    return { syncedCount: 0, skipped: true, reason: 'Sync already in progress' };
  }
  if (!force && Date.now() - lastGoogleSheetsSyncAt < 90 * 1000) {
    console.log('[Google Sheets Sync] Sync just completed recently — skipping duplicate trigger.');
    return { syncedCount: 0, skipped: true, reason: 'Recently synced' };
  }

  isGoogleSheetsSyncRunning = true;
  try {
    const snapshot = prefetched || await fetchNormalizedPendingRecords({ includeToday });
    const { today, shouldIncludeToday, records, signature } = snapshot;
    console.log(`[Google Sheets Sync] Starting full pending sync (includeToday=${shouldIncludeToday}, count=${records.length})...`);

    const syncRes = await syncToGoogleSheets('ADD_PENDING', { records });
    if (syncRes?.ok) {
      if (shouldIncludeToday) {
        setLastSyncDate(today);
      }
      lastGoogleSheetsSyncAt = Date.now();
      lastSyncedSignature = signature;
      console.log(`[Google Sheets Sync] Synced ${records.length} pending records (strictly date-wise, includeToday=${shouldIncludeToday}).`);
    } else {
      console.error(`[Google Sheets Sync] Sync failed for ${records.length} records: ${syncRes?.error || 'Unknown error'}`);
    }
    return {
      syncedCount: records.length,
      includeToday: shouldIncludeToday,
      synced: Boolean(syncRes?.ok),
      sheetResponse: syncRes?.data || null,
      error: syncRes?.error || null
    };
  } finally {
    isGoogleSheetsSyncRunning = false;
  }
}

// Catch-up, drift-reconciliation & daily 6 PM sync watchdog
async function checkAndRunDailySync(triggerSource = 'schedule') {
  try {
    if (isGoogleSheetsSyncRunning) return;

    const snapshot = await fetchNormalizedPendingRecords();
    const lastSync = getLastSyncDate();
    const isDaily6PmDue = snapshot.currentHourIST >= 18 && lastSync !== snapshot.today;
    const hasDrifted = lastSyncedSignature === null || snapshot.signature !== lastSyncedSignature;

    if (isDaily6PmDue || hasDrifted) {
      console.log(`[Google Sheets Sync] Triggering sync (source: ${triggerSource}, hourIST: ${snapshot.currentHourIST}, includeToday: ${snapshot.shouldIncludeToday}, daily6pm: ${isDaily6PmDue}, drifted: ${hasDrifted}, count: ${snapshot.records.length})...`);
      const res = await syncAllPendingToGoogleSheets({ force: true, prefetched: snapshot });
      if (res.synced) {
        console.log(`[Google Sheets Sync] Sync completed successfully (${res.syncedCount} records).`);
      }
    }
  } catch (err) {
    console.error(`[Google Sheets Sync] Watchdog check error (${triggerSource}):`, err.message);
  }
}

// Admin manual Google Sheets Sync endpoint
app.post('/api/admin/sync-sheets', async (req, res) => {
  try {
    const force = req.body?.force === true || req.query?.force === 'true';
    const includeToday = req.body?.includeToday !== undefined
      ? Boolean(req.body.includeToday)
      : (req.query?.includeToday !== undefined ? req.query.includeToday === 'true' : null);
    const result = await syncAllPendingToGoogleSheets({ force, includeToday });
    if (!result.synced && !result.skipped) {
      return res.status(502).json({
        message: 'Google Sheets sync failed',
        ...result
      });
    }
    res.json({ message: 'Google Sheets sync completed successfully', ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// CRON JOB: Sync pending collections to Google Sheets at 6 PM daily
// ============================================================
cron.schedule('0 18 * * *', async () => {
  console.log('[Cron] Triggering 6 PM Google Sheets sync for pending collections...');
  await checkAndRunDailySync('cron-18:00');
}, {
  scheduled: true,
  timezone: "Asia/Kolkata"
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Collection Control Backend running on port ${PORT}`);

  // LAYER 1: Startup initialization (heal deferred to prevent database lockup)
  console.log(`[Startup] Server initialized. AutoHeal scheduled for midnight.`);

  // LAYER 2: Daily automatic heal — runs every 24 hours at midnight
  const msUntilMidnight = () => {
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    return midnight - now;
  };

  // First fire at next midnight, then every 24h
  setTimeout(() => {
    autoHealAll('daily-midnight');
    setInterval(() => autoHealAll('daily-midnight'), 24 * 60 * 60 * 1000);
  }, msUntilMidnight());

  console.log(`[AutoHeal] Startup heal running. Next daily heal at midnight.`);

  // LAYER 3: Catch-up Google Sheets 6 PM sync on server startup if missed
  checkAndRunDailySync('startup');

  // LAYER 4: Watchdog for Google Sheets 6 PM sync — checks every 5 minutes
  // If laptop was asleep, suspended, or offline at 18:00, this will run as soon as it wakes up
  setInterval(() => {
    checkAndRunDailySync('watchdog-5min');
  }, 5 * 60 * 1000);

  // Initialize WhatsApp Automation Engine ONLY on Render cloud (or when ENABLE_WHATSAPP=true locally)
  // Prevents a local dev/PC instance from conflicting (Code 440) with the live cloud WhatsApp session
  const isRenderCloud = Boolean(
    process.env.RENDER ||
    process.env.RENDER_SERVICE_ID ||
    process.env.RENDER_INSTANCE_ID ||
    process.env.ENABLE_WHATSAPP === 'true'
  );

  if (isRenderCloud) {
    whatsappService.init().catch(err => {
      console.error('[WhatsApp] Failed to start WhatsApp engine:', err.message);
    });

    // WhatsApp Watchdog: Check every 1 minute — auto-reinitialize only if truly idle/disconnected
    setInterval(() => {
      const status = whatsappService.getStatus();
      if (!whatsappService.isShuttingDown && status.status === 'DISCONNECTED' && !whatsappService.isInitializing && !whatsappService.isResetting && !whatsappService.reconnectTimer) {
        console.log('[WhatsApp Watchdog] Disconnected detected — attempting auto-reconnect...');
        whatsappService.init().catch(err => {
          console.error('[WhatsApp Watchdog] Reconnect failed:', err.message);
        });
      }
    }, 60 * 1000); // Every 1 minute

    // Twice-Daily WhatsApp Payment Reminder Scheduler (IST)
    // Runs every minute at :00 in Asia/Kolkata + 20s precision backup ticker so slots fire on the exact minute
    cron.schedule('* * * * *', async () => {
      if (!whatsappService.isShuttingDown) {
        await reminderService.checkAndRunScheduledReminders('cron-ist');
      }
    }, {
      timezone: "Asia/Kolkata",
      noOverlap: true
    });

    setInterval(() => {
      if (!whatsappService.isShuttingDown) {
        reminderService.checkAndRunScheduledReminders('precision-20s');
      }
    }, 20 * 1000);

    setTimeout(() => {
      if (!whatsappService.isShuttingDown) {
        reminderService.checkAndRunScheduledReminders('startup-delay');
      }
    }, 15 * 1000);

    console.log('[Reminders] Exact-minute twice-daily IST payment reminder scheduler active.');
  } else {
    console.log('[WhatsApp] Local machine detected — skipping auto-connect so Render cloud WhatsApp stays uninterrupted (set ENABLE_WHATSAPP=true to enable locally).');
  }

  // LAYER 5: Render Free Tier Keep-Alive Self-Pinger
  // Keeps the Render Free web service permanently awake 24/7 (Never Sleeps, Zero Cold Starts)
  const KEEP_ALIVE_URL = process.env.KEEP_ALIVE_URL || 'https://calloction.onrender.com';
  if (process.env.NODE_ENV === 'production' || process.env.RENDER || KEEP_ALIVE_URL) {
    console.log(`[Keep-Alive] Registered active 24/7 self-ping for ${KEEP_ALIVE_URL} every 8 mins (Never Sleep mode)`);
    // Initial ping 10 seconds after server start
    setTimeout(async () => {
      try {
        const initPing = await axios.get(`${KEEP_ALIVE_URL}/api/health`, { timeout: 10000 });
        console.log(`[Keep-Alive] Initial startup ping successful (Status ${initPing.status})`);
      } catch (e) {
        console.log(`[Keep-Alive] Initial ping note: ${e.message}`);
      }
    }, 10000);

    // Continuous 8-minute ping loop (Render sleeps at 15m idle, so 8m guarantees it NEVER sleeps)
    setInterval(async () => {
      try {
        const pingRes = await axios.get(`${KEEP_ALIVE_URL}/api/health`, { timeout: 15000 });
        console.log(`[Keep-Alive] Keep-alive ping sent: ${KEEP_ALIVE_URL}/api/health (Status ${pingRes.status}, Uptime: ${pingRes.data?.uptime}s)`);
      } catch (err) {
        console.log(`[Keep-Alive] Keep-alive note: ${err.message}`);
      }
    }, 8 * 60 * 1000);
  }
});

// Graceful shutdown for Render rolling deploys — cleanly closes WhatsApp socket & flushes Supabase session
let isProcessShuttingDown = false;
const handleShutdown = async (signal) => {
  if (isProcessShuttingDown) return;
  isProcessShuttingDown = true;
  console.log(`[Server] Received ${signal}. Shutting down gracefully...`);
  const forceExitTimer = setTimeout(() => process.exit(0), 6000);
  forceExitTimer.unref();
  try {
    await whatsappService.gracefulShutdown();
  } catch (_) {}
  server.close(() => {
    clearTimeout(forceExitTimer);
    process.exit(0);
  });
};

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));
