const DEFAULT_CLOUD_URL = 'https://calloction.onrender.com';

const resolveApiUrl = () => {
  const configured = (import.meta.env.VITE_API_URL || '').trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }

  if (typeof window !== 'undefined' && window.location) {
    const host = window.location.hostname;
    const isLocal = host === 'localhost' || host === '127.0.0.1';
    if (isLocal) {
      return '';
    }
  }

  return DEFAULT_CLOUD_URL;
};

const API_URL = resolveApiUrl();

export { API_URL, DEFAULT_CLOUD_URL };
export default API_URL;
