import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { createTransport } from '../api/request';
import { createAuthApi } from '../api/authApi';
import { createAuthStore } from './authStore';
import AuthProvider from './AuthProvider';
import { useAuth } from './AuthContext';

const user = { id: 'a', name: 'A', email: 'a@example.test' };
const session = (name = 'A', csrfToken = 'session-token') => ({ user: { ...user, name }, csrfToken });
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function setup() {
  const fetcher = vi.fn();
  const client = createTransport({ baseUrl: 'https://api.example.test/', fetcher });
  const store = createAuthStore(createAuthApi(client), client);
  return { fetcher, client, store };
}
function Probe() {
  const auth = useAuth();
  return <div>{auth.initialLoading ? 'loading' : auth.status}:{auth.user?.name}</div>;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('explicit foreground session activity', () => {
  it('throttles activity, shares its pending request and never renews on session restoration', async () => {
    const { fetcher, store } = setup();
    fetcher.mockResolvedValue(response(session()));
    await store.initialize();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const pending = deferred();
    fetcher.mockReturnValueOnce(pending.promise);
    const first = store.activity();
    expect(store.activity()).toBe(first);
    await act(async () => pending.resolve(response({ success: true })));
    await first;
    await store.activity();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toContain('/api/auth/activity');
    expect(fetcher.mock.calls[1][1].headers['X-CSRF-Token']).toBe('session-token');
  });
  it('cannot adopt an old activity response into a different account', async () => {
    const { fetcher, store } = setup();
    fetcher.mockResolvedValue(response(session()));
    await store.initialize();
    const pending = deferred();
    fetcher.mockReturnValueOnce(pending.promise);
    const activity = store.activity().catch(error => error);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    fetcher.mockResolvedValue(response({ user: { ...user, id: 'b' }, csrfToken: 'new' }));
    await store.login({});
    pending.resolve(response({ success: true }));
    expect((await activity).kind).toBe('stale');
    expect(store.getSnapshot().user.id).toBe('b');
  });
});

describe('authentication state and provider', () => {
  it.each([401, 403])('expired/invalid logout (%s) releases pending UI state after transport invalidation', async status => {
    const { fetcher, store } = setup();
    fetcher.mockResolvedValueOnce(response(session())).mockResolvedValueOnce(response({
      message: status === 403 ? 'Invalid or inactive account' : 'Authentication required',
    }, status));
    await store.initialize();
    await expect(store.logout()).rejects.toMatchObject({ status });
    expect(store.getSnapshot()).toMatchObject({ user: null, pending: null, initialLoading: false });
  });

  it('restores the safe user once under Strict Mode, with initial loading', async () => {
    const { fetcher, store } = setup();
    const pending = deferred();
    fetcher.mockReturnValue(pending.promise);
    render(<StrictMode><AuthProvider store={store}><Probe /></AuthProvider></StrictMode>);
    expect(screen.getByText('loading:')).toBeTruthy();
    await act(async () => pending.resolve(response({ ...session(), user: { ...user, passwordHash: 'excluded' } })));
    expect(screen.getByText('authenticated:A')).toBeTruthy();
    expect(store.getSnapshot().user).toEqual(user);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('https://api.example.test/api/auth/me');
  });

  it.each([401, 403])('missing/expired or invalid account session (%s) clears state', async status => {
    const { fetcher, store } = setup();
    fetcher.mockResolvedValue(response({ message: status === 403 ? 'Invalid or inactive account' : 'Authentication required' }, status));
    await store.initialize();
    expect(store.getSnapshot()).toMatchObject({ user: null, status: 'unauthenticated', initialLoading: false });
  });

  it.each(['login', 'register'])('%s bootstraps CSRF, rotates it and logout clears state', async action => {
    const { fetcher, client, store } = setup();
    fetcher.mockResolvedValueOnce(response({ csrfToken: 'bootstrap' }))
      .mockResolvedValueOnce(response(session())).mockResolvedValueOnce(response({ success: true }));
    await store[action]({ email: user.email, password: 'synthetic-only' });
    expect(store.getSnapshot().status).toBe('authenticated');
    expect(fetcher.mock.calls[1][1].headers['X-CSRF-Token']).toBe('bootstrap');
    expect(await client.getCsrf()).toBe('session-token');
    await store.logout();
    expect(store.getSnapshot().status).toBe('unauthenticated');
    expect(fetcher.mock.calls[2][1].headers['X-CSRF-Token']).toBe('session-token');
  });

  it('rejects concurrent auth mutations before sending another request', async () => {
    const { fetcher, store } = setup();
    const pending = deferred();
    fetcher.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response(session()));
    const login = store.login({});
    await expect(store.register({})).rejects.toMatchObject({ kind: 'busy' });
    await expect(store.logout()).rejects.toMatchObject({ kind: 'busy' });
    pending.resolve(response({ csrfToken: 'bootstrap' }));
    await login;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('ignores an older /me after login changes the session', async () => {
    const { fetcher, store } = setup();
    const old = deferred();
    fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce(response({ csrfToken: 'boot' })).mockResolvedValueOnce(response(session('New')));
    const restore = store.initialize();
    await store.login({});
    old.resolve(response(session('Old', 'old-token')));
    await restore;
    expect(store.getSnapshot().user.name).toBe('New');
  });

  it('an old restoration cannot undo successful logout', async () => {
    const { fetcher, store } = setup();
    const old = deferred();
    fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce(response({ csrfToken: 'session' })).mockResolvedValueOnce(response({ success: true }));
    const restoring = store.initialize();
    await store.logout();
    old.resolve(response(session('Old')));
    await restoring;
    expect(store.getSnapshot()).toMatchObject({ user: null, status: 'unauthenticated' });
  });

  it('coalesces concurrent explicit restoration calls', async () => {
    const { fetcher, store } = setup();
    const pending = deferred();
    fetcher.mockReturnValue(pending.promise);
    const one = store.restore();
    const two = store.restore();
    expect(one).toBe(two);
    pending.resolve(response(session()));
    await one;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([['login', 401], ['register', 400], ['login', 403]])('surfaces %s failure (%s) and allows an explicit next attempt', async (action, status) => {
    const { fetcher, store } = setup();
    fetcher.mockResolvedValueOnce(response({ csrfToken: 'boot' })).mockResolvedValueOnce(response({ message: 'Rejected' }, status))
      .mockResolvedValueOnce(response({ csrfToken: 'fresh' })).mockResolvedValueOnce(response(session()));
    await expect(store[action]({})).rejects.toMatchObject({ status });
    expect(store.getSnapshot()).toMatchObject({ user: null, status: 'error', pending: null });
    await store.login({});
    expect(store.getSnapshot().status).toBe('authenticated');
    expect(fetcher.mock.calls[3][1].headers['X-CSRF-Token']).toBe('fresh');
  });

  it('private account-invalid 403 clears an already authenticated user', async () => {
    const { fetcher, client, store } = setup();
    fetcher.mockResolvedValueOnce(response(session())).mockResolvedValueOnce(response({ message: 'Invalid or inactive account' }, 403));
    await store.initialize();
    await expect(client.request('/private', { protected: true })).rejects.toMatchObject({ kind: 'account' });
    expect(store.getSnapshot()).toMatchObject({ user: null, status: 'unauthenticated' });
  });

  it('does not run activity renewal during initialization, restoration or auth actions', async () => {
    const { fetcher, store } = setup();
    fetcher.mockImplementation(async url => response(url.endsWith('/csrf') ? { csrfToken: 'boot' } : session()));
    await store.initialize();
    await store.restore();
    await store.login({});
    await store.logout();
    expect(fetcher.mock.calls.some(([url]) => url.includes('/activity'))).toBe(false);
  });

  it('does not let an old private 401 invalidate a newer login', async () => {
    const { fetcher, client, store } = setup();
    const old = deferred();
    fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce(response({ csrfToken: 'boot' })).mockResolvedValueOnce(response(session('New')));
    const privateRead = client.request('/api/events/a', { protected: true });
    await store.login({});
    old.resolve(response({}, 401));
    await expect(privateRead).rejects.toMatchObject({ status: 401 });
    expect(store.getSnapshot().user.name).toBe('New');
  });

  it('rejects auth completion invalidated by another private failure so UI cannot report success', async () => {
    const { fetcher, client, store } = setup();
    const pending = deferred();
    fetcher.mockResolvedValueOnce(response({ csrfToken: 'boot' })).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response({}, 401));
    const login = store.login({});
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await expect(client.request('/private', { protected: true })).rejects.toMatchObject({ status: 401 });
    pending.resolve(response(session()));
    await expect(login).rejects.toMatchObject({ kind: 'stale' });
    expect(store.getSnapshot().status).toBe('unauthenticated');
  });

  it('exposes restoration outage and permits explicit recovery', async () => {
    const { fetcher, store } = setup();
    fetcher.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(response(session()));
    await store.initialize();
    expect(store.getSnapshot()).toMatchObject({ status: 'error', error: { kind: 'network' } });
    await store.restore();
    expect(store.getSnapshot().status).toBe('authenticated');
  });

  it('reports failed logout without claiming server revocation', async () => {
    const { fetcher, store } = setup();
    fetcher.mockResolvedValueOnce(response(session())).mockResolvedValueOnce(response({}, 503));
    await store.initialize();
    await expect(store.logout()).rejects.toMatchObject({ kind: 'server' });
    expect(store.getSnapshot()).toMatchObject({ user: null, status: 'error' });
  });

  it('never writes authentication data to browser storage', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const { fetcher, store } = setup();
    fetcher.mockImplementation(async url => response(url.endsWith('/csrf') ? { csrfToken: 'boot' } : session()));
    render(<AuthProvider store={store}><Probe /></AuthProvider>);
    await waitFor(() => expect(store.getSnapshot().status).toBe('authenticated'));
    await act(() => store.login({ email: user.email, password: 'synthetic-only' }));
    await act(() => store.register({ name: 'A', email: user.email, password: 'synthetic-only' }));
    await act(() => store.logout());
    expect(storage).not.toHaveBeenCalled();
  });
});
