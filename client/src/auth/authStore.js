import { authApi } from '../api/authApi';
import { ApiError, transport } from '../api/request';
import { openSessionNotifications } from './sessionNotifications';

// One store per application, independent of provider effect replay in Strict Mode.
export function createAuthStore(api = authApi, client = transport, openNotifications = openSessionNotifications) {
  let state = { user: null, status: 'loading', initialLoading: true, error: null, pending: null };
  let revision = 0;
  let restoration = null;
  let restoring = false;
  let busy = false;
  let lastActivityRequest = -Infinity;
  let activityRequest = null;
  let notifications = null;
  let connections = 0;
  let verifyAfterMutation = false;
  const listeners = new Set();
  const update = patch => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  client.subscribe(error => {
    const hadIdentity = state.status === 'authenticated' && Boolean(state.user) && !busy;
    revision++;
    update({ user: null, status: 'unauthenticated', initialLoading: false, pending: null,
      error: state.initialLoading && error.status === 401 ? null : error });
    if (hadIdentity) notifications?.send('changed');
  });
  function sessionChanged(phase) {
    revision++;
    client.reset();
    restoration = null;
    restoring = false;
    activityRequest = null;
    lastActivityRequest = -Infinity;
    // Hide first, then verify. Retain only the prior in-memory identity while
    // hidden so a failed/same-account login cannot discard its unsaved fields.
    // The existing provider clears them when /me proves logout/another owner.
    update({ status: phase === 'changed' ? 'loading' : 'unauthenticated',
      initialLoading: phase === 'changed', pending: null, error: null });
    verifyAfterMutation = phase === 'changed';
    if (verifyAfterMutation && !busy) {
      verifyAfterMutation = false;
      void restore();
    }
  }
  function adopt(data) {
    const user = data?.user;
    if (!user || !['id', 'name', 'email'].every(key => typeof user[key] === 'string') || typeof data.csrfToken !== 'string' || !data.csrfToken) {
      throw new ApiError('Invalid authentication response', { kind: 'protocol' });
    }
    client.setCsrf(data.csrfToken);
    update({ user: { id: user.id, name: user.name, email: user.email }, status: 'authenticated', error: null });
  }
  function restore() {
    if (restoration) return restoration;
    if (busy) return Promise.reject(new ApiError('Authentication operation already in progress', { kind: 'busy' }));
    const current = revision;
    restoring = true;
    const pending = api.me().then(data => { if (current === revision) adopt(data); }).catch(error => {
      if (current === revision) update({ user: null, status: error.status === 401 || error.kind === 'account' ? 'unauthenticated' : 'error', error: error.status === 401 ? null : error });
    }).finally(() => {
      if (restoration === pending) restoring = false;
      if (current === revision) update({ initialLoading: false });
    });
    restoration = pending;
    return pending;
  }
  async function mutate(action, input) {
    if (busy) throw new ApiError('Authentication operation already in progress', { kind: 'busy' });
    busy = true;
    const current = ++revision;
    lastActivityRequest = -Infinity;
    activityRequest = null;
    client.reset({ keepCsrf: action === 'logout' });
    notifications?.send('changing');
    update({ pending: action, error: null });
    try {
      const data = await api[action](input);
      if (current !== revision) throw new ApiError('Session changed during authentication', { kind: 'stale' });
      if (current === revision) {
        if (action === 'logout') { client.reset(); update({ user: null, status: 'unauthenticated' }); }
        else adopt(data);
      }
      return data;
    } catch (error) {
      if (current === revision) {
        client.reset();
        // An ambiguous auth mutation may have changed the cookie; require /me revalidation.
        update({ user: null, status: 'error', error });
      }
      throw error;
    } finally {
      busy = false;
      if (current === revision) {
        restoration = null;
        update({ pending: null, initialLoading: false });
      }
      notifications?.send('changed');
      if (verifyAfterMutation) {
        verifyAfterMutation = false;
        restoration = null;
        void restore();
      }
    }
  }
  return {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    connectSessionNotifications() {
      if (connections++ === 0) notifications = openNotifications(sessionChanged);
      return () => {
        if (--connections === 0) {
          notifications?.close();
          notifications = null;
        }
      };
    },
    initialize: () => busy ? Promise.resolve() : restore(),
    restore: () => { if (!busy && !restoring) restoration = null; return restore(); },
    login: input => mutate('login', input), register: input => mutate('register', input), logout: () => mutate('logout'),
    activity() {
      if (state.status !== 'authenticated' || busy || restoring || typeof api.activity !== 'function') return Promise.resolve(null);
      if (activityRequest) return activityRequest;
      if (Date.now() - lastActivityRequest < 60000) return Promise.resolve(null);
      const current = revision;
      lastActivityRequest = Date.now();
      const pending = api.activity().then(result => {
        if (current !== revision) throw new ApiError('Editing session changed', { kind: 'stale' });
        return result;
      }).finally(() => { if (activityRequest === pending) activityRequest = null; });
      activityRequest = pending;
      return pending;
    },
  };
}
export const authStore = createAuthStore();
