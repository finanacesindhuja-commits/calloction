import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import API_URL from '../apiConfig';

const WhatsAppContext = createContext(null);

export function WhatsAppProvider({ children }) {
  const [waStatus, setWaStatus] = useState({
    status: 'DISCONNECTED',
    isConnected: false,
    qrCode: null,
    qrGeneratedAt: null,
    user: null,
    cloudSynced: false,
    cloudBucket: 'whatsapp-auth',
    waVersion: null,
    lastError: null,
    isInitializing: false,
    loading: true
  });
  const [serverHealth, setServerHealth] = useState({
    online: false,
    checking: true,
    uptime: null
  });
  const [activity, setActivity] = useState({
    stats: { sentTotal: 0, failedTotal: 0, startedAt: null },
    recentActivity: []
  });

  const timerRef = useRef(null);

  const fetchWaStatus = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/whatsapp/status`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setWaStatus({ ...data, loading: false });
      setServerHealth(prev => ({ ...prev, online: true, checking: false }));
      return data;
    } catch (err) {
      setWaStatus(prev => ({ ...prev, loading: false }));
      setServerHealth(prev => ({ ...prev, online: false, checking: false }));
      return null;
    }
  }, []);

  const fetchActivity = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/whatsapp/activity`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setActivity({
          stats: data.stats || { sentTotal: 0, failedTotal: 0, startedAt: null },
          recentActivity: Array.isArray(data.recentActivity) ? data.recentActivity : []
        });
      }
    } catch (_) {
      // Ignore transient network errors
    }
  }, []);

  const checkHealth = useCallback(async () => {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);
      const res = await fetch(`${API_URL}/api/health`, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timeout);
      if (res.ok) {
        const data = await res.json();
        setServerHealth({ online: true, checking: false, uptime: data.uptime ?? null });
        return true;
      }
    } catch (_) {}
    setServerHealth(prev => ({ ...prev, online: false, checking: false }));
    return false;
  }, []);

  useEffect(() => {
    checkHealth();
    fetchWaStatus();
    fetchActivity();
  }, [checkHealth, fetchWaStatus, fetchActivity]);

  // Adaptive polling: fast (2.5s) while waiting for QR scan or connecting; slower (12s) once connected
  useEffect(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    const intervalMs = waStatus.isConnected ? 12000 : 2500;
    timerRef.current = setInterval(() => {
      fetchWaStatus();
    }, intervalMs);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [waStatus.isConnected, fetchWaStatus]);

  return (
    <WhatsAppContext.Provider
      value={{
        waStatus,
        serverHealth,
        activity,
        fetchWaStatus,
        fetchActivity,
        checkHealth
      }}
    >
      {children}
    </WhatsAppContext.Provider>
  );
}

export function useWhatsApp() {
  const ctx = useContext(WhatsAppContext);
  if (!ctx) {
    throw new Error('useWhatsApp must be used inside WhatsAppProvider');
  }
  return ctx;
}
