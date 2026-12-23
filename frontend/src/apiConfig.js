import { Capacitor } from '@capacitor/core';

// Centralized API configuration
const DEFAULT_CLOUD_URL = 'https://ojhxryeefkzhgwxwgsxj.supabase.co/functions/v1/collection-api';
const rawEnvUrl = (import.meta.env.VITE_API_URL || '').trim();
let API_URL = rawEnvUrl && !rawEnvUrl.includes('calloction.onrender.com') ? rawEnvUrl : '';
const isNative = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform();

if (typeof window !== 'undefined' && window.location) {
  const host = window.location.hostname;
  const isLocal = host === 'localhost' || host === '127.0.0.1';

  if (isLocal && !isNative) {
    // In local development browser, use relative path so Vite proxy forwards to localhost:5007
    API_URL = '';
  } else {
    // In production web (Vercel, Render, etc.) or Capacitor Android app,
    // ALWAYS use the active cloud backend (never localhost inside native WebView)
    if (!API_URL || (isNative && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(API_URL))) {
      API_URL = DEFAULT_CLOUD_URL;
    }
  }
} else if (!API_URL) {
  API_URL = DEFAULT_CLOUD_URL;
}

// Remove any trailing slashes
API_URL = API_URL.replace(/\/+$/, '');

const LOAN_APP_URL = (import.meta.env.VITE_LOAN_APP_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');
const isLoanAppAvailable = !isNative || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(LOAN_APP_URL);

/** Open the loan origination portal externally on native Android or in-place on web. */
const openLoanApp = (centerId, memberId) => {
  const url = `${LOAN_APP_URL}/centers?auto_center_id=${centerId}&auto_member_id=${memberId}`;
  if (isNative) {
    window.open(url, '_blank', 'noopener,noreferrer');
  } else {
    window.location.href = url;
  }
};

export { API_URL, LOAN_APP_URL, isNative, isLoanAppAvailable, openLoanApp };
export default API_URL;
