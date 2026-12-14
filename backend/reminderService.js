const fs = require('fs');
const path = require('path');

const REMINDER_BUCKET = 'whatsapp-reminders';
const CONFIG_OBJECT = 'config.json';
const LOCAL_FALLBACK_DIR = path.join(__dirname, 'reminder_cache');

const DEFAULT_CONFIG = {
  enabled: true,
  morningTime: '10:00',
  eveningTime: '18:30',
  catchUpWindowMinutes: 90,
  delayMinMs: 2500,
  delayMaxMs: 4000,
  updatedAt: null
};

const INACTIVE_LOAN_STATUSES = new Set([
  'CLOSED',
  'FORECLOSED',
  'SETTLED',
  'CANCELLED',
  'REJECTED',
  'COMPLETED'
]);

const CLOSED_SCHEDULE_STATUSES = new Set(['paid', 'verified', 'received']);

function isValidHHMM(val) {
  return typeof val === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(val.trim());
}

function parseTimeToMinutes(hhmm) {
  if (!isValidHHMM(hhmm)) return null;
  const [h, m] = hhmm.trim().split(':').map(Number);
  return h * 60 + m;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomDelay(minMs, maxMs) {
  const min = Math.max(500, Number(minMs) || 2500);
  const max = Math.max(min, Number(maxMs) || 4000);
  return Math.floor(min + Math.random() * (max - min + 1));
}

function createReminderService({ supabase, whatsappService, getTodayIST, getPenalty }) {
  class ReminderService {
    constructor() {
      this.bucketReady = false;
      this.configCache = null;
      this.lastConfigSyncAt = 0;
      this.dayStateCache = new Map();
      this.isBatchRunning = false;
      this.progress = {
        isRunning: false,
        slot: null,
        source: null,
        startedAt: null,
        total: 0,
        processed: 0,
        sentCount: 0,
        failedCount: 0,
        skippedCount: 0,
        currentMember: null,
        lastRun: null
      };
    }

    getNowIST() {
      const now = new Date();
      const dateIST = getTodayIST();
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
      }).formatToParts(now);
      const hour = Number(parts.find(p => p.type === 'hour')?.value || 0);
      const minute = Number(parts.find(p => p.type === 'minute')?.value || 0);
      const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      return {
        now,
        dateIST,
        hour,
        minute,
        hhmm,
        totalMinutes: hour * 60 + minute
      };
    }

    async ensureBucket() {
      if (this.bucketReady) return true;
      try {
        const { data: buckets, error } = await supabase.storage.listBuckets();
        if (!error && !buckets?.some(b => b.name === REMINDER_BUCKET)) {
          await supabase.storage.createBucket(REMINDER_BUCKET, { public: false });
          console.log(`[Reminders] Created Supabase Storage bucket "${REMINDER_BUCKET}".`);
        }
        this.bucketReady = true;
        return true;
      } catch (err) {
        console.warn('[Reminders] Bucket check warning:', err.message);
        return false;
      }
    }

    readLocalJson(relPath) {
      try {
        const full = path.join(LOCAL_FALLBACK_DIR, relPath);
        if (fs.existsSync(full)) {
          return JSON.parse(fs.readFileSync(full, 'utf8'));
        }
      } catch (_) {}
      return null;
    }

    writeLocalJson(relPath, data) {
      try {
        const full = path.join(LOCAL_FALLBACK_DIR, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, JSON.stringify(data, null, 2), 'utf8');
      } catch (_) {}
    }

    async downloadJson(storagePath) {
      await this.ensureBucket();
      try {
        const { data, error } = await supabase.storage
          .from(REMINDER_BUCKET)
          .download(storagePath);
        if (data && !error) {
          const text = Buffer.from(await data.arrayBuffer()).toString('utf8');
          const parsed = JSON.parse(text);
          this.writeLocalJson(storagePath, parsed);
          return parsed;
        }
      } catch (_) {}
      return this.readLocalJson(storagePath);
    }

    async uploadJson(storagePath, payload) {
      this.writeLocalJson(storagePath, payload);
      await this.ensureBucket();
      try {
        const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
        const { error } = await supabase.storage
          .from(REMINDER_BUCKET)
          .upload(storagePath, body, {
            contentType: 'application/json',
            upsert: true
          });
        if (error) {
          console.warn(`[Reminders] Storage upload warning (${storagePath}):`, error.message);
          return false;
        }
        return true;
      } catch (err) {
        console.warn(`[Reminders] Storage upload error (${storagePath}):`, err.message);
        return false;
      }
    }

    async getConfig(forceRefresh = false) {
      if (this.configCache && !forceRefresh) return this.configCache;
      const stored = await this.downloadJson(CONFIG_OBJECT);
      const merged = {
        ...DEFAULT_CONFIG,
        ...(stored && typeof stored === 'object' ? stored : {})
      };
      if (!isValidHHMM(merged.morningTime)) merged.morningTime = DEFAULT_CONFIG.morningTime;
      if (!isValidHHMM(merged.eveningTime)) merged.eveningTime = DEFAULT_CONFIG.eveningTime;
      this.configCache = merged;
      this.lastConfigSyncAt = Date.now();
      return merged;
    }

    async updateConfig({ enabled, morningTime, eveningTime, catchUpWindowMinutes } = {}) {
      const current = await this.getConfig(true);
      const next = { ...current };

      if (enabled !== undefined) {
        next.enabled = Boolean(enabled);
      }
      if (morningTime !== undefined) {
        if (!isValidHHMM(morningTime)) {
          throw new Error('Invalid morningTime format. Use HH:MM (24-hour, e.g. 10:00)');
        }
        next.morningTime = morningTime.trim();
      }
      if (eveningTime !== undefined) {
        if (!isValidHHMM(eveningTime)) {
          throw new Error('Invalid eveningTime format. Use HH:MM (24-hour, e.g. 18:30)');
        }
        next.eveningTime = eveningTime.trim();
      }
      if (next.morningTime === next.eveningTime) {
        throw new Error('Morning and Evening reminder times must be different');
      }
      if (catchUpWindowMinutes !== undefined) {
        const win = Number(catchUpWindowMinutes);
        if (Number.isNaN(win) || win < 5 || win > 360) {
          throw new Error('catchUpWindowMinutes must be between 5 and 360');
        }
        next.catchUpWindowMinutes = win;
      }

      next.updatedAt = new Date().toISOString();
      this.configCache = next;
      this.lastConfigSyncAt = Date.now();
      await this.uploadJson(CONFIG_OBJECT, next);
      return next;
    }

    async getDayState(dateIST, forceRefresh = false) {
      if (!forceRefresh && this.dayStateCache.has(dateIST)) {
        return this.dayStateCache.get(dateIST);
      }
      const storagePath = `runs/${dateIST}.json`;
      const stored = await this.downloadJson(storagePath);
      const state = stored && typeof stored === 'object'
        ? {
            date: dateIST,
            slots: stored.slots || {},
            manualRuns: Array.isArray(stored.manualRuns) ? stored.manualRuns : []
          }
        : {
            date: dateIST,
            slots: {},
            manualRuns: []
          };
      this.dayStateCache.set(dateIST, state);
      return state;
    }

    async saveDayState(dateIST, state) {
      this.dayStateCache.set(dateIST, state);
      await this.uploadJson(`runs/${dateIST}.json`, state);
    }

    getSentLoanIdsForSlot(dayState, slot) {
      const sentIds = new Set();
      if (slot === 'morning' || slot === 'evening') {
        const slotRun = dayState?.slots?.[slot];
        if (slotRun && Array.isArray(slotRun.results)) {
          slotRun.results.forEach(r => {
            if (r.success && r.loanId) sentIds.add(Number(r.loanId));
          });
        }
      }
      return sentIds;
    }

    getTodayRemindedMap(dayState) {
      const map = {};
      const recordRun = (run, label) => {
        if (!run || !Array.isArray(run.results)) return;
        for (const r of run.results) {
          if (r.success && r.loanId) {
            const id = Number(r.loanId);
            if (!map[id]) map[id] = [];
            map[id].push({
              slot: label,
              sentAt: r.sentAt || run.completedAt || run.startedAt,
              phone: r.phone,
              sentToNominee: Boolean(r.sentToNominee)
            });
          }
        }
      };
      recordRun(dayState?.slots?.morning, 'morning');
      recordRun(dayState?.slots?.evening, 'evening');
      (dayState?.manualRuns || []).forEach(r => recordRun(r, 'manual'));
      return map;
    }

    async getPendingReminderTargets({
      staffId = null,
      centerId = null,
      loanId = null,
      includeToday = null,
      onlyPartial = false
    } = {}) {
      const { dateIST, hour } = this.getNowIST();
      // For individual loanId manual checks, include today's dues by default so it matches Pending Settlement screen.
      // For batch reminders, before 6:00 PM IST focus on strictly overdue schedules (< today);
      // at/after 6:00 PM IST include today's unpaid dues too (<= today).
      const shouldIncludeToday = includeToday !== null && includeToday !== undefined
        ? Boolean(includeToday)
        : (loanId ? true : hour >= 18);

      // 1. Fetch all unpaid schedules matching cutoff (paginated)
      const schedules = [];
      const pageSize = 1000;
      let from = 0;
      while (true) {
        let query = supabase
          .from('collection_schedules')
          .select('id, loan_id, member_id, member_name, week_number, amount, collected_amount, scheduled_date, status, center_id, center_name');

        if (loanId) {
          query = query.eq('loan_id', Number(loanId));
        }
        if (centerId) {
          query = query.eq('center_id', Number(centerId));
        }

        query = shouldIncludeToday
          ? query.lte('scheduled_date', dateIST)
          : query.lt('scheduled_date', dateIST);

        const { data: page, error: schErr } = await query
          .not('status', 'in', '("Paid","Received","Verified")')
          .order('scheduled_date', { ascending: true })
          .range(from, from + pageSize - 1);

        if (schErr) throw schErr;
        if (!page || page.length === 0) break;
        schedules.push(...page);
        if (page.length < pageSize) break;
        from += pageSize;
      }

      if (schedules.length === 0) {
        return { dateIST, hourIST: hour, shouldIncludeToday, targets: [], summary: this.summarizeTargets([]) };
      }

      // 2. Fetch centers and staff in parallel to resolve RO Name & RO Mobile accurately
      const [{ data: centers, error: centerErr }, { data: staffRows, error: staffErr }] = await Promise.all([
        supabase.from('centers').select('id, name, staff_id'),
        supabase.from('staff').select('staff_id, name, mobile, role')
      ]);
      if (centerErr) throw centerErr;
      if (staffErr) throw staffErr;

      const centerMap = {};
      (centers || []).forEach(c => { centerMap[c.id] = c; });

      const staffMap = {};
      (staffRows || []).forEach(st => {
        if (st.staff_id) {
          staffMap[String(st.staff_id).trim().toUpperCase()] = st;
        }
      });

      const resolveRO = (centerIdVal, loanStaffId, loanStaffName) => {
        const centerObj = centerMap[centerIdVal];
        const rawCenterStaff = centerObj?.staff_id ? String(centerObj.staff_id).trim() : '';
        const cleanedCenterStaff = rawCenterStaff.replace(/^(DELETED_)+/i, '').trim().toUpperCase();
        const rawCenterUpper = rawCenterStaff.toUpperCase();
        const loanStaffUpper = loanStaffId ? String(loanStaffId).trim().toUpperCase() : '';

        const staffEntry =
          (rawCenterUpper && staffMap[rawCenterUpper]) ||
          (loanStaffUpper && staffMap[loanStaffUpper]) ||
          (cleanedCenterStaff && staffMap[cleanedCenterStaff]) ||
          null;

        return {
          roStaffId: staffEntry?.staff_id || (loanStaffUpper || cleanedCenterStaff || ''),
          roName: staffEntry?.name || loanStaffName || 'Relationship Officer',
          roMobile: staffEntry?.mobile ? String(staffEntry.mobile).trim() : ''
        };
      };

      // 3. Group schedules by loan_id
      const loanScheduleMap = {};
      for (const s of schedules) {
        const cleanStatus = s.status ? String(s.status).trim() : 'Pending';
        if (CLOSED_SCHEDULE_STATUSES.has(cleanStatus.toLowerCase())) continue;
        if (!s.loan_id) continue;
        if (!loanScheduleMap[s.loan_id]) loanScheduleMap[s.loan_id] = [];
        loanScheduleMap[s.loan_id].push(s);
      }

      const distinctLoanIds = Object.keys(loanScheduleMap).map(Number);
      if (distinctLoanIds.length === 0) {
        return { dateIST, hourIST: hour, shouldIncludeToday, targets: [], summary: this.summarizeTargets([]) };
      }

      // 4. Fetch loan + member details in chunks of 500
      const loans = [];
      for (let i = 0; i < distinctLoanIds.length; i += 500) {
        const chunk = distinctLoanIds.slice(i, i + 500);
        const { data: loanRows, error: loanErr } = await supabase
          .from('loans')
          .select('id, member_id, member_name, mobile_no, nominee_mobile, amount_sanctioned, center_id, staff_id, staff_name, status, member_photo_url, centers(name), members(id, member_no)')
          .in('id', chunk);
        if (loanErr) throw loanErr;
        if (loanRows) loans.push(...loanRows);
      }

      const staffFilterUpper = staffId ? String(staffId).trim().toUpperCase() : null;
      const targets = [];

      for (const loan of loans) {
        const loanStatus = String(loan.status || '').trim().toUpperCase();
        if (INACTIVE_LOAN_STATUSES.has(loanStatus)) continue;

        const schs = loanScheduleMap[loan.id] || [];
        let scheduledEMITotal = 0;
        let partialPaidTotal = 0;
        let pendingEMITotal = 0;
        let totalPenalty = 0;
        let maxDaysLate = 0;
        const weeks = [];
        const partialWeeks = [];
        let oldestPendingDate = null;

        for (const s of schs) {
          const schedDateStr = String(s.scheduled_date || '').split('T')[0].split(' ')[0];
          const schedAmt = Math.max(0, Number(s.amount) || 0);
          const collectedAmt = Math.max(0, Number(s.collected_amount) || 0);
          const remEMI = Math.max(0, schedAmt - collectedAmt);
          const penalty = getPenalty(schedDateStr, s.status);
          if (remEMI + penalty <= 0) continue;

          const isPartialSch = collectedAmt > 0 || String(s.status || '').trim().toLowerCase() === 'partial';
          scheduledEMITotal += schedAmt;
          partialPaidTotal += Math.min(schedAmt, collectedAmt);
          pendingEMITotal += remEMI;
          totalPenalty += penalty;

          if (s.week_number) {
            const wk = Number(s.week_number);
            if (!weeks.includes(wk)) weeks.push(wk);
            if (isPartialSch && !partialWeeks.includes(wk)) partialWeeks.push(wk);
          }
          if (schedDateStr) {
            if (!oldestPendingDate || schedDateStr < oldestPendingDate) {
              oldestPendingDate = schedDateStr;
            }
            const dDiff = Math.floor((new Date(dateIST) - new Date(schedDateStr)) / (1000 * 60 * 60 * 24));
            if (dDiff > maxDaysLate) maxDaysLate = dDiff;
          }
        }

        const totalPendingDue = pendingEMITotal + totalPenalty;
        if (totalPendingDue <= 0) continue;

        const hasPartialPayment = partialPaidTotal > 0 || partialWeeks.length > 0;
        if (onlyPartial && !hasPartialPayment) {
          continue;
        }

        const roInfo = resolveRO(loan.center_id, loan.staff_id, loan.staff_name);
        if (staffFilterUpper && String(roInfo.roStaffId || '').trim().toUpperCase() !== staffFilterUpper) {
          continue;
        }

        weeks.sort((a, b) => a - b);
        partialWeeks.sort((a, b) => a - b);
        const centerName = loan.centers?.name || centerMap[loan.center_id]?.name || schs[0]?.center_name || 'N/A';
        const memberNo = loan.members?.member_no || 'N/A';
        const mobileNo = loan.mobile_no ? String(loan.mobile_no).trim() : '';
        const nomineeMobile = loan.nominee_mobile ? String(loan.nominee_mobile).trim() : '';
        const hasValidPhone = Boolean(
          whatsappService.formatPhoneNumber(mobileNo) ||
          whatsappService.formatPhoneNumber(nomineeMobile)
        );

        const item = {
          loanId: loan.id,
          memberId: loan.member_id || loan.members?.id || null,
          memberNo,
          memberName: loan.member_name || schs[0]?.member_name || 'Member',
          memberPhotoUrl: loan.member_photo_url || null,
          centerId: loan.center_id,
          centerName,
          mobileNo,
          nomineeMobile,
          hasValidPhone,
          pendingWeeksCount: weeks.length || schs.length,
          weeks,
          partialWeeks,
          hasPartialPayment,
          scheduledEMITotal,
          partialPaidTotal,
          oldestPendingDate,
          daysLate: maxDaysLate,
          pendingEMITotal,
          totalPenalty,
          totalPendingDue,
          roStaffId: roInfo.roStaffId,
          roName: roInfo.roName,
          roMobile: roInfo.roMobile
        };

        item.messagePreview = whatsappService.generatePendingReminderText(item);
        targets.push(item);
      }

      targets.sort((a, b) => b.totalPendingDue - a.totalPendingDue);

      const availableCenters = (centers || [])
        .filter(c => c.id && c.name && !String(c.name).toUpperCase().startsWith('DELETED_'))
        .map(c => ({ id: c.id, name: c.name, staffId: c.staff_id || '' }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));

      const availableRos = (staffRows || [])
        .filter(st => st.staff_id && !String(st.staff_id).toUpperCase().startsWith('DELETED_') && (!st.role || st.role === 'Relationship Officer'))
        .map(st => ({ staffId: String(st.staff_id).trim(), name: st.name || st.staff_id, mobile: st.mobile || '' }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));

      return {
        dateIST,
        hourIST: hour,
        shouldIncludeToday,
        targets,
        summary: this.summarizeTargets(targets),
        filterOptions: {
          ros: availableRos,
          centers: availableCenters
        }
      };
    }

    summarizeTargets(targets) {
      let totalEMI = 0;
      let totalPenalty = 0;
      let totalDue = 0;
      let totalPartialPaid = 0;
      let partialCount = 0;
      let reachableCount = 0;
      for (const t of targets) {
        totalEMI += Number(t.pendingEMITotal) || 0;
        totalPenalty += Number(t.totalPenalty) || 0;
        totalDue += Number(t.totalPendingDue) || 0;
        totalPartialPaid += Number(t.partialPaidTotal) || 0;
        if (t.hasPartialPayment) partialCount++;
        if (t.hasValidPhone) reachableCount++;
      }
      return {
        memberCount: targets.length,
        reachableCount,
        missingPhoneCount: targets.length - reachableCount,
        partialCount,
        totalPartialPaid,
        totalEMI,
        totalPenalty,
        totalDue
      };
    }

    buildReminderEntry(target, sendRes) {
      return {
        loanId: target.loanId,
        memberNo: target.memberNo,
        memberName: target.memberName,
        centerName: target.centerName,
        roStaffId: target.roStaffId,
        roName: target.roName,
        roMobile: target.roMobile,
        hasPartialPayment: Boolean(target.hasPartialPayment),
        partialPaidTotal: Number(target.partialPaidTotal) || 0,
        pendingEMITotal: target.pendingEMITotal,
        totalPenalty: target.totalPenalty,
        totalPendingDue: target.totalPendingDue,
        phone: sendRes.phone || target.mobileNo || target.nomineeMobile || '',
        sentToNominee: Boolean(sendRes.sentToNominee),
        success: Boolean(sendRes.success),
        messageId: sendRes.messageId || null,
        error: sendRes.error || null,
        sentAt: new Date().toISOString()
      };
    }

    async sendSingleMemberReminder(loanId, { source = 'manual-single', includeToday = true } = {}) {
      if (!loanId) throw new Error('loanId is required');
      const waStatus = whatsappService.getStatus();
      if (!waStatus.isConnected) {
        return {
          success: false,
          error: `WhatsApp is not connected (${waStatus.status}). Please scan QR at /whatsapp first.`
        };
      }

      const { dateIST, targets } = await this.getPendingReminderTargets({ loanId, includeToday });
      if (!targets || targets.length === 0) {
        return { success: false, error: 'No pending overdue amount found for this loan.' };
      }

      const target = targets[0];
      const sendRes = await whatsappService.sendReminderToMember({
        ...target,
        messageText: target.messagePreview
      });

      const entry = this.buildReminderEntry(target, sendRes);

      const dayState = await this.getDayState(dateIST, true);
      dayState.manualRuns.unshift({
        slot: 'single',
        source,
        startedAt: entry.sentAt,
        completedAt: entry.sentAt,
        totalPending: 1,
        sentCount: entry.success ? 1 : 0,
        failedCount: entry.success ? 0 : 1,
        skippedCount: 0,
        results: [entry]
      });
      dayState.manualRuns = dayState.manualRuns.slice(0, 50);
      await this.saveDayState(dateIST, dayState);

      return {
        ...entry,
        target
      };
    }

    async runReminderBatch({
      slot = 'manual',
      source = 'manual',
      force = false,
      staffId = null,
      centerId = null,
      includeToday = null,
      onlyPartial = false,
      asyncRun = false
    } = {}) {
      if (this.isBatchRunning) {
        return {
          started: false,
          skipped: true,
          reason: 'Reminder batch is already running'
        };
      }

      this.isBatchRunning = true;
      let handedOffToBackground = false;

      try {
        const { dateIST, totalMinutes } = this.getNowIST();
        const config = await this.getConfig(true);
        const isScheduledSlot = slot === 'morning' || slot === 'evening';

        if (isScheduledSlot && !force && !config.enabled) {
          return {
            started: false,
            skipped: true,
            reason: 'Automatic daily reminders are paused in settings'
          };
        }

        // External backup triggers (e.g. GitHub Actions) must respect custom UI Morning/Evening times
        if (isScheduledSlot && !force && source === 'github-actions') {
          const targetMins = parseTimeToMinutes(slot === 'morning' ? config.morningTime : config.eveningTime);
          const windowMins = Number(config.catchUpWindowMinutes) || 90;
          if (targetMins !== null && (totalMinutes < targetMins || totalMinutes > targetMins + windowMins)) {
            return {
              started: false,
              skipped: true,
              reason: `Outside configured ${slot} window (${slot === 'morning' ? config.morningTime : config.eveningTime} IST)`
            };
          }
        }

        const dayState = await this.getDayState(dateIST, true);
        if (isScheduledSlot && !force && dayState.slots[slot]?.status === 'COMPLETED') {
          return {
            started: false,
            skipped: true,
            reason: `${slot} reminder already completed today (${dateIST})`
          };
        }

        const waStatus = whatsappService.getStatus();
        if (!waStatus.isConnected) {
          if (isScheduledSlot) {
            dayState.slots[slot] = {
              ...(dayState.slots[slot] || {}),
              slot,
              source,
              status: 'SKIPPED_DISCONNECTED',
              lastAttemptAt: new Date().toISOString(),
              error: `WhatsApp is not connected (${waStatus.status})`
            };
            await this.saveDayState(dateIST, dayState);
          }
          return {
            started: false,
            skipped: true,
            reason: `WhatsApp is not connected (${waStatus.status})`
          };
        }

        const effectiveIncludeToday = includeToday !== null && includeToday !== undefined
          ? includeToday
          : (slot === 'evening' ? true : null);

        const snapshot = await this.getPendingReminderTargets({
          staffId,
          centerId,
          includeToday: effectiveIncludeToday,
          onlyPartial
        });
        const targets = snapshot.targets || [];
        const alreadySentInSlot = isScheduledSlot && !force
          ? this.getSentLoanIdsForSlot(dayState, slot)
          : new Set();

        const pendingTargets = targets.filter(t => !alreadySentInSlot.has(Number(t.loanId)));

        if (pendingTargets.length === 0) {
          const emptyRecord = {
            slot,
            source,
            status: 'COMPLETED',
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            totalPending: targets.length,
            sentCount: 0,
            failedCount: 0,
            skippedCount: targets.length,
            results: dayState.slots[slot]?.results || []
          };
          if (isScheduledSlot) {
            dayState.slots[slot] = emptyRecord;
          } else {
            dayState.manualRuns.unshift(emptyRecord);
            dayState.manualRuns = dayState.manualRuns.slice(0, 50);
          }
          await this.saveDayState(dateIST, dayState);
          this.progress.lastRun = emptyRecord;
          return {
            started: true,
            skipped: false,
            async: false,
            ...emptyRecord
          };
        }

        const executeSend = async () => {
          const startedAt = new Date().toISOString();
          this.progress = {
            isRunning: true,
            slot,
            source,
            startedAt,
            total: pendingTargets.length,
            processed: 0,
            sentCount: 0,
            failedCount: 0,
            skippedCount: targets.length - pendingTargets.length,
            currentMember: null,
            lastRun: this.progress.lastRun
          };

          const existingResults = isScheduledSlot && !force && Array.isArray(dayState.slots[slot]?.results)
            ? [...dayState.slots[slot].results]
            : [];
          const newResults = [];
          let abortedDisconnected = false;

          try {
            console.log(`[Reminders] Starting ${slot} batch (${source}): ${pendingTargets.length} pending members...`);

            for (let i = 0; i < pendingTargets.length; i++) {
              const target = pendingTargets[i];
              this.progress.currentMember = `${target.memberName} (${target.centerName})`;

              if (!whatsappService.getStatus().isConnected) {
                abortedDisconnected = true;
                console.warn(`[Reminders] Aborting ${slot} batch at ${i}/${pendingTargets.length}: WhatsApp disconnected.`);
                break;
              }

              const sendRes = await whatsappService.sendReminderToMember({
                ...target,
                messageText: target.messagePreview
              });

              const entry = this.buildReminderEntry(target, sendRes);

              newResults.push(entry);
              this.progress.processed = i + 1;
              if (entry.success) {
                this.progress.sentCount++;
              } else {
                this.progress.failedCount++;
              }

              if (i < pendingTargets.length - 1) {
                await sleep(randomDelay(config.delayMinMs, config.delayMaxMs));
              }
            }

            const mergedResults = isScheduledSlot && !force
              ? [...existingResults.filter(r => r.success), ...newResults]
              : newResults;

            const totalSent = mergedResults.filter(r => r.success).length;
            const totalFailed = mergedResults.filter(r => !r.success).length;
            const runStatus = abortedDisconnected && totalSent === 0
              ? 'INTERRUPTED_DISCONNECTED'
              : abortedDisconnected
              ? 'PARTIAL_DISCONNECTED'
              : 'COMPLETED';

            const runRecord = {
              slot,
              source,
              status: runStatus,
              startedAt,
              completedAt: new Date().toISOString(),
              totalPending: targets.length,
              sentCount: totalSent,
              failedCount: totalFailed,
              skippedCount: targets.length - pendingTargets.length,
              results: mergedResults
            };

            const latestDayState = await this.getDayState(dateIST, true);
            if (isScheduledSlot) {
              latestDayState.slots[slot] = runRecord;
            } else {
              latestDayState.manualRuns.unshift(runRecord);
              latestDayState.manualRuns = latestDayState.manualRuns.slice(0, 50);
            }
            await this.saveDayState(dateIST, latestDayState);

            console.log(`[Reminders] Finished ${slot} batch (${runStatus}): ${totalSent} sent, ${totalFailed} failed.`);
            this.progress.lastRun = runRecord;
            return runRecord;
          } finally {
            this.progress.isRunning = false;
            this.progress.currentMember = null;
            this.isBatchRunning = false;
          }
        };

        if (asyncRun) {
          handedOffToBackground = true;
          executeSend().catch(err => {
            console.error(`[Reminders] Background batch error (${slot}):`, err.message);
          });
          return {
            started: true,
            skipped: false,
            async: true,
            slot,
            source,
            totalPending: pendingTargets.length
          };
        }

        const runRecord = await executeSend();
        return {
          started: true,
          skipped: false,
          async: false,
          ...runRecord
        };
      } finally {
        if (!handedOffToBackground) {
          this.isBatchRunning = false;
        }
      }
    }

    async checkAndRunScheduledReminders(triggerSource = 'cron-minute') {
      try {
        if (this.isBatchRunning) return { checked: true, skipped: true, reason: 'Batch already running' };
        const needsConfigRefresh = !this.configCache || (Date.now() - this.lastConfigSyncAt > 5 * 60 * 1000);
        const config = await this.getConfig(needsConfigRefresh);
        if (!config.enabled) return { checked: true, skipped: true, reason: 'Disabled' };

        const { dateIST, totalMinutes } = this.getNowIST();
        const morningMins = parseTimeToMinutes(config.morningTime);
        const eveningMins = parseTimeToMinutes(config.eveningTime);
        const windowMins = Number(config.catchUpWindowMinutes) || 90;

        // Prune stale dates from memory cache so dayStateCache stays compact
        for (const cachedDate of this.dayStateCache.keys()) {
          if (cachedDate !== dateIST) this.dayStateCache.delete(cachedDate);
        }

        const dayState = await this.getDayState(dateIST, false);
        const waConnected = whatsappService.getStatus().isConnected;

        const slotsToEvaluate = [
          { slot: 'morning', targetMins: morningMins },
          { slot: 'evening', targetMins: eveningMins }
        ];

        for (const item of slotsToEvaluate) {
          if (item.targetMins === null) continue;
          const withinWindow = totalMinutes >= item.targetMins && totalMinutes <= (item.targetMins + windowMins);
          if (!withinWindow) continue;

          const existing = dayState.slots?.[item.slot];
          if (existing?.status === 'COMPLETED') continue;

          // Throttle retries only while still disconnected; fire immediately once WhatsApp connects
          if (!waConnected && existing?.status === 'SKIPPED_DISCONNECTED' && existing.lastAttemptAt) {
            const elapsedMs = Date.now() - new Date(existing.lastAttemptAt).getTime();
            if (elapsedMs < 2 * 60 * 1000) continue;
          }

          console.log(`[Reminders Scheduler] Triggering "${item.slot}" slot (${triggerSource}) for ${dateIST}...`);
          return await this.runReminderBatch({
            slot: item.slot,
            source: triggerSource,
            force: false,
            asyncRun: true
          });
        }

        return { checked: true, triggered: false };
      } catch (err) {
        console.error(`[Reminders Scheduler] Error (${triggerSource}):`, err.message);
        return { checked: true, error: err.message };
      }
    }

    getNextScheduledSlot(config, dayState, totalMinutes) {
      if (!config?.enabled) return null;
      const candidates = [
        { slot: 'morning', label: 'Morning', time: config.morningTime, mins: parseTimeToMinutes(config.morningTime) },
        { slot: 'evening', label: 'Evening', time: config.eveningTime, mins: parseTimeToMinutes(config.eveningTime) }
      ].filter(c => c.mins !== null).sort((a, b) => a.mins - b.mins);

      if (candidates.length === 0) return null;

      for (const c of candidates) {
        const doneToday = dayState?.slots?.[c.slot]?.status === 'COMPLETED';
        if (!doneToday && (totalMinutes <= c.mins + (Number(config.catchUpWindowMinutes) || 90))) {
          return { dayLabel: totalMinutes >= c.mins ? 'Due Now' : 'Today', ...c };
        }
      }

      return { dayLabel: 'Tomorrow', ...candidates[0] };
    }

    async getOverview({ staffId = null, centerId = null, includeToday = null, onlyPartial = false } = {}) {
      const { dateIST, hour, hhmm, totalMinutes } = this.getNowIST();
      const [config, dayState, snapshot] = await Promise.all([
        this.getConfig(true),
        this.getDayState(dateIST, true),
        this.getPendingReminderTargets({ staffId, centerId, includeToday, onlyPartial })
      ]);

      const remindedTodayMap = this.getTodayRemindedMap(dayState);
      const targets = snapshot.targets.map(t => ({
        ...t,
        remindedToday: remindedTodayMap[t.loanId] || []
      }));

      return {
        dateIST,
        currentTimeIST: hhmm,
        hourIST: hour,
        shouldIncludeToday: snapshot.shouldIncludeToday,
        config,
        nextScheduledSlot: this.getNextScheduledSlot(config, dayState, totalMinutes),
        whatsappStatus: whatsappService.getStatus(),
        progress: this.progress,
        todaySlots: {
          morning: dayState.slots?.morning || null,
          evening: dayState.slots?.evening || null
        },
        manualRunsToday: (dayState.manualRuns || []).slice(0, 10),
        summary: snapshot.summary,
        filterOptions: snapshot.filterOptions || { ros: [], centers: [] },
        targets
      };
    }

    async getHistory(days = 7) {
      const limit = Math.min(30, Math.max(1, Number(days) || 7));
      const { dateIST } = this.getNowIST();
      const baseDate = new Date(dateIST);
      const history = [];

      for (let i = 0; i < limit; i++) {
        const d = new Date(baseDate);
        d.setUTCDate(d.getUTCDate() - i);
        const dStr = d.toISOString().split('T')[0];
        const state = await this.getDayState(dStr, i === 0);
        if (state.slots?.morning || state.slots?.evening || (state.manualRuns && state.manualRuns.length > 0)) {
          history.push(state);
        }
      }

      return history;
    }
  }

  return new ReminderService();
}

module.exports = {
  createReminderService,
  isValidHHMM,
  parseTimeToMinutes
};
