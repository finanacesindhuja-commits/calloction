const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers } = require('@whiskeysockets/baileys');
const { createClient } = require('@supabase/supabase-js');
const QRCode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');

const AUTH_FOLDER = path.join(__dirname, 'auth_info_baileys');
const SESSION_BUNDLE_FILE = 'session_bundle.json.gz';
const SESSION_BACKUP_FILE = 'session_bundle_backup.json.gz';
const LOGO_PATH = path.join(__dirname, 'assets', 'sindhuja-logo.jpg');
const LOGO_THUMB_PATH = path.join(__dirname, 'assets', 'sindhuja-logo-thumb.jpg');

class WhatsAppService {
  constructor() {
    this.sock = null;
    this.qrCodeDataUrl = null;
    this.qrGeneratedAt = null;
    this.connectionStatus = 'DISCONNECTED'; // 'DISCONNECTED' | 'SCAN_QR' | 'CONNECTING' | 'CONNECTED'
    this.connectedUser = null;
    this.isInitializing = false;
    this.isResetting = false;
    this.isShuttingDown = false;
    this.keepAliveTimer = null;
    this.periodicBackupTimer = null;
    this.reconnectTimer = null;
    this.supabase = null;
    this.supabaseBucket = 'whatsapp-auth';
    this.syncTimer = null;
    this.isSyncing = false;
    this.pendingResync = false;
    this.cloudRestored = false;
    this.lastCloudSyncAt = null;
    this.consecutiveFailures = 0;
    this.fatalDisconnectCount = 0;
    this.lastError = null;
    this.waVersion = null;
    this.logoBuffer = null;
    this.logoThumbBase64 = null;
    this.sendQueue = Promise.resolve();
    this.waExistsCache = new Map();
    this.recentActivity = [];
    this.activityStats = {
      sentTotal: 0,
      failedTotal: 0,
      startedAt: new Date().toISOString()
    };
  }

  inferMessageCategory(text = '') {
    const content = String(text);
    if (content.includes('PAYMENT REMINDER')) return 'Payment Reminder';
    if (content.includes('COLLECTION RECEIPT')) return 'Collection Receipt';
    if (content.includes('LOAN CLOSURE RECEIPT')) return 'Foreclosure NOC';
    if (content.includes('ARREARS SETTLEMENT RECEIPT')) return 'Arrears Settlement';
    if (content.includes('SAVING WITHDRAWAL RECEIPT')) return 'Saving Withdrawal';
    return 'WhatsApp Message';
  }

  recordActivity({ phone, text, category, memberName, withLogo, success, error, messageId }) {
    if (success) this.activityStats.sentTotal += 1;
    else this.activityStats.failedTotal += 1;

    const preview = String(text || '')
      .replace(/\*/g, '')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' • ')
      .slice(0, 180);

    this.recentActivity.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      phone: phone || '',
      category: category || this.inferMessageCategory(text),
      memberName: memberName || null,
      withLogo: Boolean(withLogo),
      preview,
      success: Boolean(success),
      error: error || null,
      messageId: messageId || null,
      sentAt: new Date().toISOString()
    });
    if (this.recentActivity.length > 100) {
      this.recentActivity.length = 100;
    }
  }

  getLogoBuffer() {
    if (this.logoBuffer) return this.logoBuffer;
    try {
      if (fs.existsSync(LOGO_PATH)) {
        this.logoBuffer = fs.readFileSync(LOGO_PATH);
      }
    } catch (e) {
      console.error('[WhatsApp] Failed to load receipt logo:', e.message);
    }
    return this.logoBuffer;
  }

  getLogoPayload(caption) {
    const buffer = this.getLogoBuffer();
    if (!buffer) return null;
    if (this.logoThumbBase64 === null) {
      try {
        if (fs.existsSync(LOGO_THUMB_PATH)) {
          this.logoThumbBase64 = fs.readFileSync(LOGO_THUMB_PATH).toString('base64');
        } else {
          this.logoThumbBase64 = '';
        }
      } catch (_) {
        this.logoThumbBase64 = '';
      }
    }

    const payload = {
      image: buffer,
      caption,
      mimetype: 'image/jpeg',
      width: 1024,
      height: 571
    };
    if (this.logoThumbBase64) {
      payload.jpegThumbnail = this.logoThumbBase64;
    }
    return payload;
  }

  initSupabase() {
    if (this.supabase) return this.supabase;
    const url = process.env.SUPABASE_URL?.trim();
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (url && key) {
      try {
        this.supabase = createClient(url, key);
      } catch (e) {
        console.error('[WhatsApp] Failed to init Supabase client:', e.message);
      }
    }
    return this.supabase;
  }

  async ensureBucketExists() {
    if (!this.initSupabase()) return;
    try {
      const { data: buckets, error } = await this.supabase.storage.listBuckets();
      if (!error && !buckets?.some(b => b.name === this.supabaseBucket)) {
        await this.supabase.storage.createBucket(this.supabaseBucket, { public: false });
        console.log(`[WhatsApp] Created Supabase Storage bucket "${this.supabaseBucket}".`);
      }
    } catch (e) {
      // Ignore if already exists
    }
  }

  async downloadBundleObject(objectName) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { data, error } = await this.supabase.storage
          .from(this.supabaseBucket)
          .download(objectName);

        if (data && !error) {
          const buffer = Buffer.from(await data.arrayBuffer());
          const decompressed = zlib.gunzipSync(buffer).toString('utf8');
          const bundle = JSON.parse(decompressed);
          if (!bundle || typeof bundle !== 'object' || !bundle['creds.json']) {
            console.warn(`[WhatsApp] "${objectName}" is missing creds.json.`);
            return null;
          }
          const parsedCreds = JSON.parse(bundle['creds.json']);
          if (!parsedCreds?.registered && !parsedCreds?.me?.id) {
            console.warn(`[WhatsApp] "${objectName}" contains unregistered creds.`);
            return null;
          }
          return { bundle, sizeKB: Math.round(buffer.length / 1024) };
        }

        const errText = String(error?.message || '').toLowerCase();
        if (error?.statusCode === '404' || errText.includes('not found') || errText.includes('object not found')) {
          return null;
        }
        if (attempt < 3) {
          console.warn(`[WhatsApp] "${objectName}" download attempt ${attempt} failed (${error?.message || 'unknown'}), retrying in 2s...`);
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      } catch (bundleErr) {
        if (attempt < 3) {
          console.warn(`[WhatsApp] "${objectName}" download attempt ${attempt} error (${bundleErr.message}), retrying in 2s...`);
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
    }
    return null;
  }

  async downloadAuthFromSupabase(forceOverwrite = false) {
    if (!this.initSupabase()) return false;
    try {
      if (!fs.existsSync(AUTH_FOLDER)) {
        fs.mkdirSync(AUTH_FOLDER, { recursive: true });
      }

      console.log(`[WhatsApp] Checking Supabase cloud storage for saved session${forceOverwrite ? ' (force restore)' : ''}...`);

      // 1. Try primary bundle first, then fallback to golden backup bundle
      const restored = (await this.downloadBundleObject(SESSION_BUNDLE_FILE)) ||
        (await this.downloadBundleObject(SESSION_BACKUP_FILE));

      if (restored) {
        if (forceOverwrite && fs.existsSync(AUTH_FOLDER)) {
          for (const existingFile of fs.readdirSync(AUTH_FOLDER)) {
            if (existingFile.endsWith('.json')) {
              try { fs.unlinkSync(path.join(AUTH_FOLDER, existingFile)); } catch (_) {}
            }
          }
        }
        let restoredCount = 0;
        for (const [file, content] of Object.entries(restored.bundle)) {
          if (!file.endsWith('.json') || typeof content !== 'string') continue;
          try {
            JSON.parse(content);
            fs.writeFileSync(path.join(AUTH_FOLDER, file), content, 'utf8');
            restoredCount++;
          } catch (_) {
            console.warn(`[WhatsApp] Skipped invalid JSON entry "${file}" during cloud restore.`);
          }
        }
        this.cloudRestored = fs.existsSync(path.join(AUTH_FOLDER, 'creds.json'));
        this.lastCloudSyncAt = new Date().toISOString();
        console.log(`[WhatsApp] Restored session bundle (${restoredCount} files, ${restored.sizeKB} KB) from Supabase cloud. Has creds: ${this.cloudRestored}`);
        return this.cloudRestored;
      }

      // 2. If local session already exists and is registered, save it to the cloud bundle right now
      if (fs.existsSync(path.join(AUTH_FOLDER, 'creds.json'))) {
        try {
          const localCreds = JSON.parse(fs.readFileSync(path.join(AUTH_FOLDER, 'creds.json'), 'utf8'));
          if (localCreds?.registered || localCreds?.me?.id) {
            console.log('[WhatsApp] Local registered creds found. Initializing cloud session bundle...');
            await this.saveSessionToSupabase({ updateBackup: true });
            this.cloudRestored = true;
            return true;
          }
        } catch (_) {}
      }

      // 3. Legacy migration: check if older individual files exist in Supabase storage
      let offset = 0;
      const allFiles = [];
      while (true) {
        const { data: files, error } = await this.supabase.storage
          .from(this.supabaseBucket)
          .list('', { limit: 100, offset });

        if (error || !files || files.length === 0) break;
        allFiles.push(...files);
        if (files.length < 100) break;
        offset += files.length;
      }

      const individualFiles = allFiles.filter(f => f.name && f.name.endsWith('.json') && f.name !== SESSION_BUNDLE_FILE && f.name !== SESSION_BACKUP_FILE);
      if (individualFiles.length === 0) {
        console.log('[WhatsApp] No existing session found in Supabase cloud storage.');
        return false;
      }

      console.log(`[WhatsApp] Migrating ${individualFiles.length} legacy session files from Supabase cloud...`);
      // Download legacy files in small controlled batches of 15 to prevent Supabase 544 Database Timeout
      const batchSize = 15;
      for (let i = 0; i < individualFiles.length; i += batchSize) {
        const batch = individualFiles.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (file) => {
            try {
              const { data, error } = await this.supabase.storage
                .from(this.supabaseBucket)
                .download(file.name);
              if (data && !error) {
                const buffer = Buffer.from(await data.arrayBuffer());
                fs.writeFileSync(path.join(AUTH_FOLDER, file.name), buffer);
              }
            } catch (dlErr) {}
          })
        );
      }

      this.cloudRestored = fs.existsSync(path.join(AUTH_FOLDER, 'creds.json'));
      if (this.cloudRestored) {
        console.log('[WhatsApp] Legacy files migrated successfully. Creating compressed cloud bundle...');
        await this.saveSessionToSupabase();
        // Clean up legacy files from cloud storage in background
        this.cleanupLegacyCloudFiles(individualFiles.map(f => f.name));
      }

      return this.cloudRestored;
    } catch (err) {
      console.error('[WhatsApp] Failed to sync session from Supabase cloud:', err.message);
      return false;
    }
  }

  async saveSessionToSupabase({ updateBackup = false } = {}) {
    if (!this.initSupabase()) return false;
    const credsPath = path.join(AUTH_FOLDER, 'creds.json');
    if (!fs.existsSync(AUTH_FOLDER) || !fs.existsSync(credsPath)) {
      return false;
    }
    // Only backup registered/paired sessions so unregistered QR-temp creds don't pollute cloud storage
    try {
      const credsData = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      if (!credsData?.registered && !credsData?.me?.id) {
        return false;
      }
    } catch (_) {
      return false;
    }
    if (this.isSyncing) {
      this.pendingResync = true;
      return false;
    }
    this.isSyncing = true;

    try {
      const files = fs.readdirSync(AUTH_FOLDER);
      const bundle = {};
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
          const raw = fs.readFileSync(path.join(AUTH_FOLDER, f), 'utf8');
          if (!raw) continue;
          JSON.parse(raw); // Skip half-written files so Supabase Storage stays atomic and uncorrupted
          bundle[f] = raw;
        } catch (_) {}
      }
      if (!bundle['creds.json']) return false;
      const count = Object.keys(bundle).length;

      const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(bundle)));
      const { error } = await this.supabase.storage
        .from(this.supabaseBucket)
        .upload(SESSION_BUNDLE_FILE, compressed, {
          contentType: 'application/gzip',
          upsert: true
        });

      if (error) {
        console.error('[WhatsApp] Failed to upload session bundle:', error.message);
        return false;
      }

      if (updateBackup) {
        await this.supabase.storage
          .from(this.supabaseBucket)
          .upload(SESSION_BACKUP_FILE, compressed, {
            contentType: 'application/gzip',
            upsert: true
          }).catch(() => {});
      }

      this.cloudRestored = true;
      this.lastCloudSyncAt = new Date().toISOString();
      console.log(`[WhatsApp] Backed up session bundle (${count} files, ${Math.round(compressed.length / 1024)} KB) to Supabase cloud.`);
      return true;
    } catch (err) {
      console.error('[WhatsApp] Error saving session bundle to Supabase:', err.message);
      return false;
    } finally {
      this.isSyncing = false;
      if (this.pendingResync && !this.isShuttingDown) {
        this.pendingResync = false;
        this.triggerSessionSync(500);
      }
    }
  }

  triggerSessionSync(delayMs = 3000) {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
    }
    this.syncTimer = setTimeout(() => {
      this.saveSessionToSupabase().catch(err => {
        console.error('[WhatsApp] Debounced sync error:', err.message);
      });
    }, delayMs);
  }

  async cleanupLegacyCloudFiles(fileNames) {
    if (!this.initSupabase() || !fileNames || fileNames.length === 0) return;
    try {
      const batchSize = 50;
      for (let i = 0; i < fileNames.length; i += batchSize) {
        const batch = fileNames.slice(i, i + batchSize);
        await this.supabase.storage.from(this.supabaseBucket).remove(batch);
      }
      console.log(`[WhatsApp] Cleaned up ${fileNames.length} legacy files from Supabase storage.`);
    } catch (e) {
      // Ignore background cleanup errors
    }
  }

  startKeepAlive() {
    this.stopKeepAlive();
    // Passive socket health check every 60s (Baileys sends native WebSocket ping frames every 25s;
    // avoid spamming sendPresenceUpdate('available') when idle to prevent anti-bot disconnects)
    this.keepAliveTimer = setInterval(() => {
      if (this.connectionStatus === 'CONNECTED' && !this.isShuttingDown) {
        const wsOpen = this.sock?.ws?.isOpen;
        if (this.sock && wsOpen === false && !this.isInitializing && !this.reconnectTimer) {
          console.warn('[WhatsApp] WebSocket closed unexpectedly — scheduling reconnect...');
          this.connectionStatus = 'DISCONNECTED';
          this.scheduleReconnect(1500);
        }
      }
    }, 60000);

    // Periodic safety backup to Supabase Storage (both primary & golden backup) every 10 minutes while connected
    this.periodicBackupTimer = setInterval(() => {
      if (this.connectionStatus === 'CONNECTED' && !this.isSyncing && !this.isShuttingDown) {
        this.saveSessionToSupabase({ updateBackup: true }).catch(err => {
          console.error('[WhatsApp] Periodic cloud backup error:', err.message);
        });
      }
    }, 10 * 60 * 1000);
  }

  stopKeepAlive() {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.periodicBackupTimer) {
      clearInterval(this.periodicBackupTimer);
      this.periodicBackupTimer = null;
    }
  }

  cleanupSocket() {
    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners();
        this.sock.end(undefined);
      } catch (e) {}
      this.sock = null;
    }
  }

  scheduleReconnect(delayMs = 2000) {
    if (this.isShuttingDown) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.isInitializing = false;
      if (!this.isShuttingDown) {
        this.init();
      }
    }, delayMs);
  }

  async gracefulShutdown() {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;
    console.log('[WhatsApp] Graceful shutdown initiated — flushing Supabase session backup and closing socket cleanly...');
    this.stopKeepAlive();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.cleanupSocket();
    try {
      this.pendingResync = false;
      this.isSyncing = false;
      await this.saveSessionToSupabase({ updateBackup: true });
    } catch (e) {
      console.error('[WhatsApp] Shutdown session flush error:', e.message);
    }
  }

  async resolveWhatsAppVersion() {
    try {
      const waWeb = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(15000) });
      if (waWeb?.isLatest && Array.isArray(waWeb.version)) {
        return { version: waWeb.version, isLatest: true };
      }
    } catch (e) {
      console.warn('[WhatsApp] fetchLatestWaWebVersion failed:', e.message);
    }
    try {
      const baileysVer = await fetchLatestBaileysVersion();
      if (Array.isArray(baileysVer?.version) && baileysVer.version[2] > 1043857760) {
        return baileysVer;
      }
    } catch (_) {}
    // Fallback to verified live WhatsApp Web client_revision (2.3000.1056665813)
    return { version: [2, 3000, 1056665813], isLatest: false };
  }

  async init() {
    if (this.isInitializing || this.isResetting || this.isShuttingDown) return;
    this.isInitializing = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      // 1. Clean up any existing socket & listeners to prevent duplicate/ghost sockets (fixes 440 Connection Replaced)
      this.cleanupSocket();

      if (!fs.existsSync(AUTH_FOLDER)) {
        fs.mkdirSync(AUTH_FOLDER, { recursive: true });
      }

      // 2. Only restore from Supabase cloud if NO registered local session exists on disk
      // (CRUCIAL: Prevents overwriting newest active cryptographic keys with stale cloud snapshots on reconnect,
      // while ensuring unpaired temp creds never block restoring a valid session from Supabase!)
      let hasRegisteredLocalCreds = false;
      const credsFile = path.join(AUTH_FOLDER, 'creds.json');
      if (fs.existsSync(credsFile)) {
        try {
          const parsedCreds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
          hasRegisteredLocalCreds = Boolean(parsedCreds?.registered || parsedCreds?.me?.id);
        } catch (_) {}
      }
      if (!hasRegisteredLocalCreds) {
        console.log('[WhatsApp] No registered local session on disk. Checking Supabase cloud storage for saved session bundle...');
        await this.ensureBucketExists();
        await this.downloadAuthFromSupabase(true);
      } else {
        console.log('[WhatsApp] Active registered local session found on disk. Preserving local encryption keys.');
      }

      const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
      const { version, isLatest } = await this.resolveWhatsAppVersion();
      this.waVersion = version.join('.');

      console.log(`[WhatsApp] Initializing Baileys engine (v${this.waVersion}, isLatest: ${isLatest})...`);

      this.connectionStatus = 'CONNECTING';

      this.sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 25000,
        keepAliveIntervalMs: 25000,
        retryRequestDelayMs: 1500,
        qrTimeout: 60000,
      });

      // Hook credentials save to automatically trigger debounced session backup
      const enhancedSaveCreds = async () => {
        try {
          await saveCreds();
          this.triggerSessionSync(2000);
        } catch (err) {
          console.error('[WhatsApp] Save creds error:', err.message);
        }
      };
      this.sock.ev.on('creds.update', enhancedSaveCreds);

      // Hook keys.set to automatically trigger debounced session backup
      const originalKeysSet = state.keys.set;
      state.keys.set = async (data) => {
        await originalKeysSet(data);
        this.triggerSessionSync(3500);
      };

      this.sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrCodeDataUrl = await QRCode.toDataURL(qr, {
              scale: 10,
              margin: 4,
              errorCorrectionLevel: 'M',
              color: { dark: '#000000', light: '#ffffff' }
            });
            this.qrGeneratedAt = Date.now();
            this.connectionStatus = 'SCAN_QR';
            this.consecutiveFailures = 0;
            this.lastError = null;
            console.log('[WhatsApp] New QR code generated. Visit /whatsapp to scan.');
          } catch (err) {
            console.error('[WhatsApp] Failed to generate QR data URL:', err.message);
          }
        }

        if (connection === 'open') {
          this.connectionStatus = 'CONNECTED';
          this.qrCodeDataUrl = null;
          this.qrGeneratedAt = null;
          this.consecutiveFailures = 0;
          this.fatalDisconnectCount = 0;
          this.lastError = null;
          const userJid = this.sock.user?.id || '';
          const phone = userJid.split(':')[0] || userJid.split('@')[0];
          this.connectedUser = {
            name: this.sock.user?.name || 'Sindhuja Fin Office',
            phone: phone
          };
          console.log(`[WhatsApp] Connected successfully as ${this.connectedUser.phone} (${this.connectedUser.name})!`);
          this.startKeepAlive();
          // Save golden session backup to Supabase cloud storage
          this.saveSessionToSupabase({ updateBackup: true }).catch(() => {
            this.triggerSessionSync(1000);
          });
        }

        if (connection === 'close') {
          this.stopKeepAlive();
          if (this.isShuttingDown) {
            this.connectionStatus = 'DISCONNECTED';
            return;
          }
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const errMsg = lastDisconnect?.error?.message || '';
          const isRegistered = Boolean(state.creds?.registered || state.creds?.me?.id);
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;
          const isFatalUnregisteredOrRejected =
            statusCode === DisconnectReason.forbidden ||
            statusCode === DisconnectReason.multideviceMismatch ||
            (!isRegistered && (statusCode === DisconnectReason.badSession || statusCode === 405));

          this.lastError = statusCode ? `Code ${statusCode}${errMsg ? ': ' + errMsg : ''}` : (errMsg || 'Connection closed');
          this.connectionStatus = 'DISCONNECTED';
          this.qrCodeDataUrl = null;
          this.qrGeneratedAt = null;
          console.log(`[WhatsApp] Connection closed. StatusCode: ${statusCode}. Registered: ${isRegistered}. LoggedOut: ${isLoggedOut}. Error: ${errMsg}`);

          if (isLoggedOut || isFatalUnregisteredOrRejected) {
            if (!isRegistered) {
              // Unpaired temp QR session: reset local files only (never wipe cloud backup)
              this.consecutiveFailures = 0;
              this.fatalDisconnectCount = 0;
              await this.resetAuth(false, { clearCloud: false });
              this.scheduleReconnect(1000);
            } else {
              // Paired session: NEVER immediately wipe Supabase Storage!
              // First retry reconnecting (attempts 1-2), then restore fresh from Supabase cloud backup (attempt 3),
              // and only reset local disk (preserving cloud backup) if WhatsApp permanently rejects 4+ times (device unlinked on phone).
              this.fatalDisconnectCount++;
              if (this.fatalDisconnectCount <= 2) {
                const retryMs = this.fatalDisconnectCount * 3000;
                console.warn(`[WhatsApp] Code ${statusCode} on paired session (attempt ${this.fatalDisconnectCount}/4). Preserving Supabase session and retrying in ${retryMs / 1000}s...`);
                this.scheduleReconnect(retryMs);
              } else if (this.fatalDisconnectCount === 3) {
                console.warn(`[WhatsApp] Code ${statusCode} persisted (attempt 3/4). Restoring clean session from Supabase Storage before reconnecting...`);
                await this.downloadAuthFromSupabase(true);
                this.scheduleReconnect(2000);
              } else {
                console.error(`[WhatsApp] Device unlinked or permanently rejected by WhatsApp (code ${statusCode} after 4 attempts). Switching local state to QR mode while preserving cloud backup.`);
                this.consecutiveFailures = 0;
                this.fatalDisconnectCount = 0;
                await this.resetAuth(false, { clearCloud: false });
                this.lastError = `Device unlinked from phone (Code ${statusCode}) — scan QR to re-link`;
                this.scheduleReconnect(1000);
              }
            }
          } else if (statusCode === 515) {
            // Code 515 = restartRequired (stream restart required after QR pairing) - reconnect immediately
            console.log('[WhatsApp] Stream restart required (code 515). Reconnecting in 500ms...');
            this.consecutiveFailures = 0;
            this.fatalDisconnectCount = 0;
            this.scheduleReconnect(500);
          } else if (statusCode === 440) {
            // Code 440 = connectionReplaced - NEVER wipe a paired session; back off cleanly
            this.consecutiveFailures++;
            if (!isRegistered && this.consecutiveFailures >= 3) {
              console.log('[WhatsApp] Repeated 440 on unpaired session. Resetting local auth for clean QR...');
              this.consecutiveFailures = 0;
              await this.resetAuth(false, { clearCloud: false });
              this.scheduleReconnect(1500);
            } else {
              const backoffMs = Math.min(30000, 5000 * this.consecutiveFailures);
              console.log(`[WhatsApp] Connection replaced (code 440). Keeping session intact, reconnecting in ${backoffMs / 1000}s...`);
              this.scheduleReconnect(backoffMs);
            }
          } else {
            this.consecutiveFailures++;
            if (!isRegistered && this.consecutiveFailures >= 3) {
              console.log(`[WhatsApp] ${this.consecutiveFailures} consecutive failures on unpaired session (${this.lastError}). Clearing stale local files for fresh QR...`);
              this.consecutiveFailures = 0;
              await this.resetAuth(false, { clearCloud: false });
              this.scheduleReconnect(1000);
            } else {
              // Paired session: NEVER auto-delete credentials on transient drops/timeouts! Use exponential backoff.
              const backoffMs = Math.min(30000, 2000 * Math.pow(2, Math.min(this.consecutiveFailures - 1, 4)));
              console.log(`[WhatsApp] Temporary disconnect (${this.lastError}). Keeping session intact, reconnecting in ${backoffMs / 1000}s (attempt ${this.consecutiveFailures})...`);
              this.scheduleReconnect(backoffMs);
            }
          }
        }
      });

    } catch (err) {
      console.error('[WhatsApp] Initialization error:', err.message);
      this.lastError = err.message;
      this.connectionStatus = 'DISCONNECTED';
      this.qrCodeDataUrl = null;
      this.qrGeneratedAt = null;
      this.scheduleReconnect(3000);
    } finally {
      this.isInitializing = false;
    }
  }

  async resetAuth(triggerInit = true, { clearCloud = false } = {}) {
    if (this.isResetting) return;
    this.isResetting = true;
    try {
      this.connectedUser = null;
      this.qrCodeDataUrl = null;
      this.qrGeneratedAt = null;
      this.connectionStatus = 'DISCONNECTED';
      this.consecutiveFailures = 0;
      this.fatalDisconnectCount = 0;
      this.stopKeepAlive();

      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      if (this.syncTimer) {
        clearTimeout(this.syncTimer);
        this.syncTimer = null;
      }

      // Remove listeners BEFORE closing socket so old socket close event doesn't race
      this.cleanupSocket();

      // Wipe local auth files
      if (fs.existsSync(AUTH_FOLDER)) {
        fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
      }

      // ONLY wipe Supabase cloud storage when the user explicitly clicks Disconnect / Fresh QR!
      if (clearCloud && this.initSupabase()) {
        this.cloudRestored = false;
        this.lastCloudSyncAt = null;
        try {
          await this.supabase.storage.from(this.supabaseBucket).remove([SESSION_BUNDLE_FILE, SESSION_BACKUP_FILE]);
          const { data: files } = await this.supabase.storage
            .from(this.supabaseBucket)
            .list('', { limit: 1000 });
          if (files && files.length > 0) {
            const names = files.map(f => f.name).filter(Boolean);
            await this.supabase.storage.from(this.supabaseBucket).remove(names);
          }
          console.log('[WhatsApp] Explicitly cleared session files from Supabase cloud storage.');
        } catch (e) {
          console.error('[WhatsApp] Error clearing Supabase session files:', e.message);
        }
      }
    } catch (e) {
      console.error('[WhatsApp] Error resetting auth:', e.message);
    } finally {
      this.isResetting = false;
      if (triggerInit) {
        this.scheduleReconnect(500);
      }
    }
  }

  async restoreFromCloud() {
    if (this.isResetting) return false;
    this.isResetting = true;
    try {
      this.stopKeepAlive();
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.cleanupSocket();
      const restored = await this.downloadAuthFromSupabase(true);
      this.consecutiveFailures = 0;
      this.fatalDisconnectCount = 0;
      return restored;
    } finally {
      this.isResetting = false;
      this.scheduleReconnect(500);
    }
  }

  formatPhoneNumber(phone) {
    if (!phone) return null;
    let clean = String(phone).replace(/\D/g, '');
    if (clean.length === 10) {
      clean = '91' + clean;
    }
    if (clean.length >= 11 && clean.startsWith('91')) {
      return clean;
    }
    return clean.length >= 10 ? clean : null;
  }

  enqueueSend(taskFn) {
    const run = this.sendQueue.then(taskFn, taskFn);
    this.sendQueue = run.catch(() => {});
    return run;
  }

  async sendMessage(rawPhone, text, options = {}) {
    const result = await this.enqueueSend(() => this._deliverMessage(rawPhone, text, options));
    this.recordActivity({
      phone: this.formatPhoneNumber(rawPhone) || String(rawPhone || ''),
      text,
      category: options.category,
      memberName: options.memberName,
      withLogo: result.withLogo,
      success: result.success,
      error: result.error,
      messageId: result.messageId
    });
    return result;
  }

  async _deliverMessage(rawPhone, text, options = {}) {
    const formattedPhone = this.formatPhoneNumber(rawPhone);
    if (!formattedPhone) {
      return { success: false, error: 'Invalid phone number: ' + rawPhone };
    }

    if (this.connectionStatus !== 'CONNECTED' || !this.sock) {
      return { success: false, error: 'WhatsApp is not connected (status: ' + this.connectionStatus + ')' };
    }

    const meId = this.sock?.user?.id || this.sock?.authState?.creds?.me?.id;
    if (!meId) {
      return { success: false, error: 'WhatsApp session is still authenticating — retrying shortly' };
    }

    try {
      const jid = `${formattedPhone}@s.whatsapp.net`;

      // Verify the number is registered on WhatsApp (cached in memory to prevent USync query bursts)
      const cached = this.waExistsCache.get(formattedPhone);
      if (cached && cached.expiresAt > Date.now()) {
        if (!cached.exists) {
          return { success: false, error: `Number ${formattedPhone} is not registered on WhatsApp` };
        }
      } else {
        try {
          const waCheckPromise = this.sock.onWhatsApp(jid);
          const waCheckTimeout = new Promise((resolve) => setTimeout(() => resolve(null), 5000));
          const waCheck = await Promise.race([waCheckPromise, waCheckTimeout]);
          if (Array.isArray(waCheck)) {
            const entry = waCheck[0];
            const exists = Boolean(entry && entry.exists);
            this.waExistsCache.set(formattedPhone, {
              exists,
              expiresAt: Date.now() + (exists ? 6 * 60 * 60 * 1000 : 30 * 60 * 1000)
            });
            if (!exists) {
              return { success: false, error: `Number ${formattedPhone} is not registered on WhatsApp` };
            }
          }
        } catch (checkErr) {
          // If onWhatsApp lookup fails transiently, continue to attempt sendMessage
        }
      }

      const sendWithTimeout = (payload, ms = 15000) => {
        const p = this.sock.sendMessage(jid, payload);
        const t = new Promise((_, reject) => setTimeout(() => reject(new Error(`WhatsApp send timeout (${ms / 1000}s)`)), ms));
        return Promise.race([p, t]);
      };

      const logoEnabled = options.withLogo !== false;
      const sendBrandedMessage = async () => {
        if (String(text || '').length <= 1024) {
          const payload = this.getLogoPayload(text);
          if (!payload) return null;
          const result = await sendWithTimeout(payload, 25000);
          return { success: true, withLogo: true, messageId: result?.key?.id };
        }
        const headerPayload = this.getLogoPayload('✨ *SINDHUJA FINANCE*');
        if (!headerPayload) return null;
        await sendWithTimeout(headerPayload, 25000);
        const result = await sendWithTimeout({ text }, 15000);
        return { success: true, withLogo: true, messageId: result?.key?.id };
      };

      if (logoEnabled && this.getLogoBuffer()) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const sent = await sendBrandedMessage();
            if (sent) return sent;
          } catch (imgErr) {
            console.warn(`[WhatsApp] Logo send attempt ${attempt} failed for ${formattedPhone}:`, imgErr.message);
            if (attempt < 2) {
              await new Promise(resolve => setTimeout(resolve, 1200));
            }
          }
        }
      }

      const result = await sendWithTimeout({ text }, 15000);
      return { success: true, withLogo: false, messageId: result?.key?.id };
    } catch (err) {
      console.error(`[WhatsApp] Error sending to ${formattedPhone}:`, err.message);
      return { success: false, error: err.message };
    }
  }

  generateBillReceiptText({
    memberName,
    memberNo,
    centerName,
    date,
    week,
    amountPaid,
    savingCredited,
    totalSavingBalance,
    totalLoan,
    remainingBalance
  }) {
    const formattedDate = date || new Date().toISOString().split('T')[0];
    const lines = [
      `🧾 *SINDHUJA FINANCE - COLLECTION RECEIPT*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `👤 *Name:* ${memberName || 'Member'}`,
      memberNo ? `🔢 *Member No:* ${memberNo}` : null,
      centerName ? `📍 *Center:* ${centerName}` : null,
      `📅 *Date:* ${formattedDate}`,
      week ? `📆 *EMI Week:* ${week}` : null,
      `💵 *Amount Paid Today:* ₹${Number(amountPaid || 0).toLocaleString('en-IN')}`,
      Number(savingCredited) > 0 ? `🪙 *Saving Credited:* ₹${Number(savingCredited).toLocaleString('en-IN')}` : null,
      (totalSavingBalance !== undefined && totalSavingBalance !== null) ? `🏦 *Total Saving Balance:* ₹${Number(totalSavingBalance).toLocaleString('en-IN')}` : null,
      totalLoan ? `💳 *Total Loan:* ₹${Number(totalLoan).toLocaleString('en-IN')}` : null,
      (remainingBalance !== undefined && remainingBalance !== null) ? `📊 *Remaining Balance:* ₹${Number(remainingBalance).toLocaleString('en-IN')}` : null,
      `━━━━━━━━━━━━━━━━━━━━`,
      `✅ *Your weekly EMI payment has been received.*`,
      `🙏 *Thank you - Sindhuja Finance!*`
    ].filter(Boolean);

    return lines.join('\n');
  }

  generateForeclosureReceiptText({
    memberName,
    memberNo,
    centerName,
    date,
    settlementAmount,
    discountAmount,
    waiverPercentage,
    existingSavingBalance,
    totalLoan
  }) {
    const formattedDate = date || new Date().toLocaleDateString('en-GB');
    const waiverLabel = Number(waiverPercentage) > 0
      ? `🎁 *Waiver / Rebate (${Number(waiverPercentage)}%):* ₹${Number(discountAmount).toLocaleString('en-IN')}`
      : (Number(discountAmount) > 0 ? `🎁 *Discount / Rebate:* ₹${Number(discountAmount).toLocaleString('en-IN')}` : null);
    const lines = [
      `🎉 *SINDHUJA FINANCE - LOAN CLOSURE RECEIPT (NOC)*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `👤 *Name:* ${memberName || 'Member'}`,
      memberNo ? `🔢 *Member No:* ${memberNo}` : null,
      centerName ? `📍 *Center:* ${centerName}` : null,
      `📅 *Closure Date:* ${formattedDate}`,
      totalLoan ? `💳 *Total Loan:* ₹${Number(totalLoan).toLocaleString('en-IN')}` : null,
      waiverLabel,
      `💵 *Settlement Amount Paid (EMI Only):* ₹${Number(settlementAmount || 0).toLocaleString('en-IN')}`,
      Number(existingSavingBalance) > 0 ? `🏦 *Saving Passbook Balance:* ₹${Number(existingSavingBalance).toLocaleString('en-IN')} (Carry-forward / Refundable)` : null,
      `📊 *Remaining Balance:* ₹0 (Fully Closed)`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `✅ *Your loan has been successfully foreclosed & closed (LOAN CLOSED).*`,
      `🌟 *You are now eligible to apply for your next loan immediately.*`,
      `🙏 *Thank you - Sindhuja Finance!*`
    ].filter(Boolean);

    return lines.join('\n');
  }

  generatePendingSettlementReceiptText({
    memberName,
    memberNo,
    centerName,
    date,
    amountPaid,
    settledWeeks,
    waivedPenalty,
    savingCredited,
    totalSavingBalance,
    remainingBalance
  }) {
    const formattedDate = date || new Date().toLocaleDateString('en-GB');
    const lines = [
      `🧾 *SINDHUJA FINANCE - ARREARS SETTLEMENT RECEIPT*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `👤 *Name:* ${memberName || 'Member'}`,
      memberNo ? `🔢 *Member No:* ${memberNo}` : null,
      centerName ? `📍 *Center:* ${centerName}` : null,
      `📅 *Date:* ${formattedDate}`,
      settledWeeks && settledWeeks.length > 0 ? `📆 *Settled Weeks:* ${settledWeeks.join(', ')}` : null,
      `💵 *Total Amount Paid:* ₹${Number(amountPaid || 0).toLocaleString('en-IN')}`,
      Number(savingCredited) > 0 ? `🪙 *Saving Credited:* ₹${Number(savingCredited).toLocaleString('en-IN')}` : null,
      (totalSavingBalance !== undefined && totalSavingBalance !== null) ? `🏦 *Total Saving Balance:* ₹${Number(totalSavingBalance).toLocaleString('en-IN')}` : null,
      Number(waivedPenalty) > 0 ? `🎁 *Waived Penalty:* ₹${Number(waivedPenalty).toLocaleString('en-IN')}` : null,
      (remainingBalance !== undefined && remainingBalance !== null) ? `📊 *Total Remaining Balance:* ₹${Number(remainingBalance).toLocaleString('en-IN')}` : null,
      `━━━━━━━━━━━━━━━━━━━━`,
      `✅ *Your pending dues have been successfully settled & credited.*`,
      `🙏 *Thank you - Sindhuja Finance!*`
    ].filter(Boolean);

    return lines.join('\n');
  }

  generateSavingWithdrawalReceiptText({
    memberName,
    memberNo,
    centerName,
    date,
    withdrawnAmount,
    remainingBalance,
    notes
  }) {
    const formattedDate = date || new Date().toLocaleDateString('en-GB');
    const lines = [
      `🏦 *SINDHUJA FINANCE - SAVING WITHDRAWAL RECEIPT*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `👤 *Name:* ${memberName || 'Member'}`,
      memberNo ? `🔢 *Member No:* ${memberNo}` : null,
      centerName ? `📍 *Center:* ${centerName}` : null,
      `📅 *Date:* ${formattedDate}`,
      `💵 *Saving Withdrawn:* ₹${Number(withdrawnAmount || 0).toLocaleString('en-IN')}`,
      `🪙 *Remaining Saving Balance:* ₹${Number(remainingBalance || 0).toLocaleString('en-IN')}`,
      notes ? `📝 *Note:* ${notes}` : null,
      `━━━━━━━━━━━━━━━━━━━━`,
      `✅ *Your saving withdrawal has been processed.*`,
      `🙏 *Thank you - Sindhuja Finance!*`
    ].filter(Boolean);

    return lines.join('\n');
  }

  formatDisplayPhone(phone) {
    if (!phone) return '';
    const digits = String(phone).replace(/\D/g, '');
    if (digits.length === 10) return `+91 ${digits}`;
    if (digits.length === 12 && digits.startsWith('91')) return `+91 ${digits.slice(2)}`;
    return String(phone).trim();
  }

  generatePendingReminderText({
    memberName,
    memberNo,
    centerName,
    weeks,
    partialWeeks,
    hasPartialPayment,
    scheduledEMITotal,
    partialPaidTotal,
    daysLate,
    pendingEMITotal,
    totalPenalty,
    totalPendingDue,
    roName,
    roMobile
  }) {
    const weekList = Array.isArray(weeks)
      ? [...new Set(weeks.map(Number).filter(n => !Number.isNaN(n) && n > 0))].sort((a, b) => a - b)
      : [];
    const partialSet = new Set(
      Array.isArray(partialWeeks)
        ? partialWeeks.map(Number).filter(n => !Number.isNaN(n) && n > 0)
        : []
    );

    let weeksText = '';
    if (weekList.length > 0 && weekList.length <= 6) {
      weeksText = `${weekList.length} ${weekList.length === 1 ? 'Week' : 'Weeks'} (${weekList.map(w => (partialSet.has(w) ? `W${w} Partial` : `W${w}`)).join(', ')})`;
    } else if (weekList.length > 6) {
      const partialNote = partialSet.size > 0 ? ` • ${partialSet.size} Partial` : '';
      weeksText = `${weekList.length} Weeks (W${weekList[0]} - W${weekList[weekList.length - 1]}${partialNote})`;
    }

    const emiVal = Math.max(0, Number(pendingEMITotal) || 0);
    const partialPaidVal = Math.max(0, Number(partialPaidTotal) || 0);
    const scheduledVal = Math.max(emiVal + partialPaidVal, Number(scheduledEMITotal) || 0);
    const isPartial = Boolean(hasPartialPayment || partialPaidVal > 0);
    const penaltyVal = Math.max(0, Number(totalPenalty) || 0);
    const totalVal = Math.max(0, Number(totalPendingDue) || (emiVal + penaltyVal));
    const roDisplayPhone = this.formatDisplayPhone(roMobile);

    const lines = [
      `🔔 *SINDHUJA FINANCE - ${isPartial ? 'PARTIAL BALANCE REMINDER' : 'PAYMENT REMINDER'}*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `👤 *Name:* ${memberName || 'Member'}`,
      memberNo && memberNo !== 'N/A' ? `🔢 *Member No:* ${memberNo}` : null,
      centerName && centerName !== 'N/A' ? `📍 *Center:* ${centerName}` : null,
      weeksText ? `📆 *Pending Weeks:* ${weeksText}` : null,
      Number(daysLate) > 0 ? `⏳ *Overdue:* ${Number(daysLate)} ${Number(daysLate) === 1 ? 'Day' : 'Days'}` : null,
      `━━━━━━━━━━━━━━━━━━━━`,
      partialPaidVal > 0 ? `🧾 *Total Schedule EMI (மொத்த தவணை):* ₹${scheduledVal.toLocaleString('en-IN')}` : null,
      partialPaidVal > 0 ? `✅ *Partial Paid (பகுதி செலுத்தியது):* ₹${partialPaidVal.toLocaleString('en-IN')}` : null,
      partialPaidVal > 0
        ? `💵 *Balance Pending EMI (மீதி நிலுவை):* ₹${emiVal.toLocaleString('en-IN')}`
        : `💵 *Pending EMI (நிலுவை தவணை):* ₹${emiVal.toLocaleString('en-IN')}`,
      penaltyVal > 0
        ? `⚠️ *Late Penalty (தாமத அபராதம் ₹20/day):* ₹${penaltyVal.toLocaleString('en-IN')}`
        : `⚠️ *Late Penalty (தாமத அபராதம்):* ₹0`,
      `💰 *Total Payable (மொத்த தொகை):* ₹${totalVal.toLocaleString('en-IN')}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      roName ? `👨‍💼 *RO Name:* ${roName}` : null,
      roDisplayPhone ? `📞 *RO Number:* ${roDisplayPhone}` : null,
      `━━━━━━━━━━━━━━━━━━━━`,
      partialPaidVal > 0
        ? `📌 பகுதித் தொகை வரவு வைக்கப்பட்டுள்ளது. மீதி நிலுவைத் தொகையை செலுத்தி கணக்கை புதுப்பிக்கவும். விவரங்களுக்கு உங்கள் RO-ஐ தொடர்பு கொள்ளவும்.`
        : `📌 தங்கள் கணக்கில் நிலுவைத் தொகை உள்ளது. தவணைத் தொகையை செலுத்தி கூடுதல் தாமத அபராதத்தைத் தவிர்க்கவும். விவரங்களுக்கு உங்கள் RO-ஐ தொடர்பு கொள்ளவும்.`,
      partialPaidVal > 0
        ? `Your partial payment has been credited. Settle the remaining balance to keep your account updated and avoid additional daily late charges.`
        : `This is an official reminder for your pending installment. Settle the due amount to avoid additional daily late charges, and contact your RO for details.`
    ].filter(Boolean);

    return lines.join('\n');
  }

  async sendReminderToMember(reminder) {
    const primaryPhone = reminder.mobileNo || reminder.nomineeMobile || '';
    const normPrimary = this.formatPhoneNumber(primaryPhone);
    const normNominee = this.formatPhoneNumber(reminder.nomineeMobile);
    const hasDistinctNominee = Boolean(
      reminder.mobileNo &&
      reminder.nomineeMobile &&
      normNominee &&
      normNominee !== normPrimary
    );

    if (!primaryPhone) {
      return { success: false, phone: '', sentToNominee: false, error: 'No mobile number available' };
    }

    const messageText = reminder.messageText || this.generatePendingReminderText(reminder);
    const sendOpts = { category: 'Payment Reminder', memberName: reminder.memberName };
    const primaryRes = await this.sendMessage(primaryPhone, messageText, sendOpts);

    if (!primaryRes.success && hasDistinctNominee) {
      console.log(`[WhatsApp Reminder] ${reminder.memberName}: primary phone failed (${primaryRes.error}), trying nominee (${reminder.nomineeMobile})...`);
      await new Promise(resolve => setTimeout(resolve, 1000));
      const nomineeRes = await this.sendMessage(reminder.nomineeMobile, messageText, sendOpts);
      return {
        phone: reminder.nomineeMobile,
        sentToNominee: true,
        ...nomineeRes
      };
    }

    return {
      phone: primaryPhone,
      sentToNominee: !reminder.mobileNo && Boolean(reminder.nomineeMobile),
      ...primaryRes
    };
  }

  // Send bills to multiple members with rate-limiting safety delay
  // If member's number fails, automatically fallback to nominee number
  async sendBatchBills(bills) {
    if (!bills || !bills.length) return [];
    const results = [];

    for (let i = 0; i < bills.length; i++) {
      const bill = bills[i];
      const messageText = this.generateBillReceiptText(bill);
      const sendOpts = { category: 'Collection Receipt', memberName: bill.memberName };

      // Try member phone first
      let res = await this.sendMessage(bill.phone, messageText, sendOpts);

      // If member phone failed and nominee phone exists, try nominee
      if (!res.success && bill.phone2) {
        console.log(`[WhatsApp] Member ${bill.memberName}: primary phone failed, trying nominee (${bill.phone2})...`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        const nomineeRes = await this.sendMessage(bill.phone2, messageText, sendOpts);
        results.push({
          memberName: bill.memberName,
          phone: bill.phone2,
          sentToNominee: true,
          amount: bill.amountPaid,
          ...nomineeRes
        });
      } else {
        results.push({
          memberName: bill.memberName,
          phone: bill.phone,
          sentToNominee: false,
          amount: bill.amountPaid,
          ...res
        });
      }

      // 1.5s delay between messages to prevent spam detection
      if (i < bills.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }

    return results;
  }

  getActivity() {
    return {
      stats: { ...this.activityStats },
      recentActivity: [...this.recentActivity]
    };
  }

  getStatus() {
    return {
      status: this.connectionStatus,
      isConnected: this.connectionStatus === 'CONNECTED',
      qrCode: this.qrCodeDataUrl,
      qrGeneratedAt: this.qrGeneratedAt,
      user: this.connectedUser,
      cloudSynced: this.cloudRestored || this.connectionStatus === 'CONNECTED',
      cloudBucket: this.supabaseBucket,
      lastCloudSyncAt: this.lastCloudSyncAt,
      waVersion: this.waVersion,
      lastError: this.lastError,
      isInitializing: this.isInitializing || this.isResetting
    };
  }
}

const whatsappService = new WhatsAppService();
module.exports = whatsappService;
