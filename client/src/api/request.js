export class ApiError extends Error {
  constructor(message, { status = 0, kind = 'network' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.kind = kind;
  }
}

export function createTransport({ baseUrl = '', fetcher = (...args) => fetch(...args) } = {}) {
  let csrfToken = null;
  let generation = 0;
  let bootstrap = null;
  const listeners = new Set();
  const reset = ({ keepCsrf = false } = {}) => { generation++; if (!keepCsrf) csrfToken = null; bootstrap = null; };
  const setCsrf = token => { generation++; csrfToken = token; bootstrap = null; };

  async function request(path, { method = 'GET', body, protected: privateRequest = false, csrf = false } = {}) {
    const started = generation;
    const headers = { Accept: 'application/json' };
    if (csrf) headers['X-CSRF-Token'] = await getCsrf();
    if (csrf && started !== generation) throw new ApiError('Session changed during request', { kind: 'stale' });
    const mutation = !['GET', 'HEAD'].includes(method);
    if (mutation) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetcher(`${baseUrl.replace(/\/$/, '')}${path}`, {
        method, credentials: 'include', cache: 'no-store', headers,
        ...(mutation ? { body: JSON.stringify(body ?? {}) } : {}),
      });
    } catch {
      throw new ApiError('Unable to reach the server');
    }
    let data;
    try { data = await response.json(); } catch {
      if (response.ok) throw new ApiError('Invalid server response', { status: response.status, kind: 'protocol' });
    }
    if (!response.ok) {
      const status = response.status;
      const accountInvalid = status === 403 && data?.message === 'Invalid or inactive account';
      const kind = status === 401 ? 'authentication' : accountInvalid ? 'account' : status === 403 ? 'authorization'
        : [400, 422].includes(status) ? 'validation' : status >= 500 ? 'server' : 'http';
      const error = new ApiError(status >= 500 ? 'The server could not complete the request' : data?.message || 'Request failed', { status, kind });
      // Preserve HTTP status but tell UI consumers not to prompt for an obsolete session.
      if (privateRequest && (status === 401 || accountInvalid) && started !== generation) error.kind = 'stale';
      if (status === 403 && !accountInvalid && started === generation) reset();
      if (privateRequest && (status === 401 || accountInvalid) && started === generation) {
        reset();
        listeners.forEach(listener => listener(error));
      }
      throw error;
    }
    return data;
  }

  function getCsrf() {
    if (csrfToken) return Promise.resolve(csrfToken);
    if (bootstrap) return bootstrap;
    const started = generation;
    const pending = request('/api/auth/csrf').then(data => {
      if (typeof data?.csrfToken !== 'string' || !data.csrfToken) throw new ApiError('Invalid CSRF response', { kind: 'protocol' });
      if (started !== generation) throw new ApiError('Session changed during request', { kind: 'stale' });
      csrfToken = data.csrfToken;
      return csrfToken;
    }).finally(() => { if (bootstrap === pending) bootstrap = null; });
    bootstrap = pending;
    return pending;
  }
  return { request, getCsrf, reset, setCsrf, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } };
}

export const transport = createTransport({ baseUrl: import.meta.env.VITE_API_URL });
