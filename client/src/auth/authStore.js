import { authApi } from '../api/authApi';
import { ApiError, transport } from '../api/request';

// One store per application, independent of provider effect replay in Strict Mode.
export function createAuthStore(api = authApi, client = transport) {
  let state = { user: null, status: 'loading', initialLoading: true, error: null, pending: null };
  let revision = 0;
  let restoration = null;
  let restoring = false;
  let busy = false;
  const listeners = new Set();
  const update = patch => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  client.subscribe(error => {
    revision++;
    update({ user: null, status: 'unauthenticated', initialLoading: false, error: state.initialLoading && error.status === 401 ? null : error });
  });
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
    client.reset({ keepCsrf: action === 'logout' });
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
      restoration = null;
      update({ pending: null, initialLoading: false });
    }
  }
  return {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    initialize: () => busy ? Promise.resolve() : restore(),
    restore: () => { if (!busy && !restoring) restoration = null; return restore(); },
    login: input => mutate('login', input), register: input => mutate('register', input), logout: () => mutate('logout'),
  };
}
export const authStore = createAuthStore();
