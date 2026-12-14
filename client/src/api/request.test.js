import { describe, expect, it, vi, afterEach } from 'vitest';
import { createTransport, transport } from './request';
import { createAuthApi } from './authApi';
import { createAuthStore } from '../auth/authStore';
import { createRSVP, getRSVPsByEvent } from './rsvpApi';
import { createEvent, getEventById, getEventBySlug, updateEvent, publishEvent } from './eventApi';

const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); transport.reset(); });

describe('opt-in request interruption', () => {
  it('times out a stalled fetch without replay and ignores its late authentication response', async () => {
    vi.useFakeTimers();
    let finish;
    const fetcher = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const client = createTransport({ fetcher });
    const invalidate = vi.fn();
    client.subscribe(invalidate);
    const pending = client.request('/save', { method: 'PUT', protected: true, timeoutMs: 100 });
    const assertion = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    finish(response({}, 401));
    await Promise.resolve();
    await Promise.resolve();
    expect(invalidate).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reports abort as uncertainty even when fetch ignores cancellation', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(() => new Promise(() => {}));
    const client = createTransport({ fetcher });
    const pending = client.request('/save', { method: 'PUT', signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('never dispatches an already aborted request', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetcher = vi.fn();
    await expect(createTransport({ fetcher }).request('/save', { signal: controller.signal })).rejects.toMatchObject({ kind: 'aborted' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not cancel another caller sharing CSRF bootstrap or send the aborted mutation later', async () => {
    let bootstrap;
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise(resolve => { bootstrap = resolve; }))
      .mockResolvedValue(response({ success: true }));
    const client = createTransport({ fetcher });
    const controller = new AbortController();
    const canceled = client.request('/canceled', { method: 'PUT', csrf: true, signal: controller.signal });
    const surviving = client.request('/surviving', { method: 'PUT', csrf: true });
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ kind: 'aborted' });
    bootstrap(response({ csrfToken: 'shared' }));
    await surviving;
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/auth/csrf', '/surviving']);
  });

  it('cleans up an unused deadline after success', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValue(response({ success: true }));
    await createTransport({ fetcher }).request('/read', { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(200);
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(false);
  });

  it.each([0, -1, NaN, Infinity])('rejects invalid deadline %s before dispatch', async timeoutMs => {
    const fetcher = vi.fn();
    await expect(createTransport({ fetcher }).request('/read', { timeoutMs })).rejects.toMatchObject({ kind: 'validation' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('shared API transport', () => {
  it('coalesces CSRF acquisition and sends credentialed JSON mutations with empty bodies', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ csrfToken: 'boot' })).mockResolvedValue(response({ success: true }));
    const client = createTransport({ baseUrl: 'https://api.example.test/', fetcher });
    await Promise.all([client.request('/one', { method: 'POST', csrf: true }), client.request('/two', { method: 'PUT', csrf: true })]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[0][0]).toBe('https://api.example.test/api/auth/csrf');
    for (const [, options] of fetcher.mock.calls) expect(options.credentials).toBe('include');
    expect(fetcher.mock.calls[1][1]).toMatchObject({ body: '{}', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'boot' } });
    expect(fetcher.mock.calls[1][1].headers).not.toHaveProperty('Origin'); // Browser supplies Origin.
  });

  it.each([[400, 'validation'], [422, 'validation'], [401, 'authentication'], [403, 'authorization'], [404, 'http'], [500, 'server'], [503, 'server']])('classifies HTTP %s as %s', async (status, kind) => {
    const client = createTransport({ fetcher: vi.fn().mockResolvedValue(response({ message: 'Controlled failure' }, status)) });
    await expect(client.request('/test')).rejects.toMatchObject({ status, kind });
  });

  it('classifies network failure without exposing raw errors', async () => {
    const client = createTransport({ fetcher: vi.fn().mockRejectedValue(new Error('sensitive internal failure')) });
    await expect(client.request('/test')).rejects.toMatchObject({ status: 0, kind: 'network', message: 'Unable to reach the server' });
  });

  it('handles non-JSON server errors and rejects malformed successful responses', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, status: 502, json: async () => { throw Error(); } })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw Error(); } });
    const client = createTransport({ fetcher });
    await expect(client.request('/test')).rejects.toMatchObject({ status: 502, kind: 'server' });
    await expect(client.request('/test')).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('never sends a mutation when CSRF acquisition fails', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({}, 503));
    const client = createTransport({ fetcher });
    await expect(client.request('/test', { method: 'POST', csrf: true })).rejects.toMatchObject({ kind: 'server' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('invalidates on private 401 without replaying the mutation', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ user: { id: 'a', name: 'A', email: 'a@test' }, csrfToken: 'session' }))
      .mockResolvedValueOnce(response({}, 401));
    const client = createTransport({ fetcher });
    const store = createAuthStore(createAuthApi(client), client);
    await store.initialize();
    await expect(client.request('/api/events', { method: 'POST', body: { title: 'Draft' }, protected: true, csrf: true })).rejects.toMatchObject({ status: 401 });
    expect(store.getSnapshot().status).toBe('unauthenticated');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
  });

  it.each(['CSRF validation failed', 'Request origin or content type rejected', 'Forbidden'])('retains user for ordinary 403: %s', async message => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ user: { id: 'a', name: 'A', email: 'a@test' }, csrfToken: 'session' }))
      .mockResolvedValueOnce(response({ message }, 403)).mockResolvedValueOnce(response({ csrfToken: 'fresh' }));
    const client = createTransport({ fetcher });
    const store = createAuthStore(createAuthApi(client), client);
    await store.initialize();
    await expect(client.request('/api/events', { method: 'POST', protected: true, csrf: true })).rejects.toMatchObject({ status: 403 });
    expect(store.getSnapshot().status).toBe('authenticated');
    expect(await client.getCsrf()).toBe('fresh');
  });

  it('does not send or adopt a stale CSRF bootstrap after session changes', async () => {
    let resolve;
    const fetcher = vi.fn(() => new Promise(r => { resolve = r; }));
    const client = createTransport({ fetcher });
    const request = client.request('/mutation', { method: 'POST', csrf: true });
    client.setCsrf('new-session');
    resolve(response({ csrfToken: 'old-bootstrap' }));
    await expect(request).rejects.toMatchObject({ kind: 'stale' });
    expect(await client.getCsrf()).toBe('new-session');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('public RSVP submits directly without CSRF or an account, even on 401', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ success: true }, 201)).mockResolvedValueOnce(response({}, 401));
    vi.stubGlobal('fetch', fetcher);
    const invalidation = vi.fn();
    const unsubscribe = transport.subscribe(invalidation);
    await createRSVP('event', { name: 'Guest', status: 'declined', guestCount: 0 });
    expect(fetcher.mock.calls[0][0]).toContain('/api/events/event/rsvps');
    expect(fetcher.mock.calls[0][1].headers).not.toHaveProperty('X-CSRF-Token');
    await expect(createRSVP('event', {})).rejects.toMatchObject({ status: 401 });
    expect(invalidation).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('existing event and RSVP wrappers preserve response data and apply private CSRF only to writes', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ data: { id: 'event' } }));
    vi.stubGlobal('fetch', fetcher);
    transport.setCsrf('session');
    for (const operation of [() => createEvent({ title: 'Event' }), () => updateEvent('e', {}), () => publishEvent('e'), () => getEventById('e'), () => getRSVPsByEvent('e'), () => getEventBySlug('public')]) {
      expect(await operation()).toEqual({ data: { id: 'event' } });
    }
    expect(fetcher).toHaveBeenCalledTimes(6);
    for (const [, options] of fetcher.mock.calls.slice(0, 3)) expect(options.headers['X-CSRF-Token']).toBe('session');
    for (const [, options] of fetcher.mock.calls.slice(3)) expect(options.headers).not.toHaveProperty('X-CSRF-Token');
    expect(fetcher.mock.calls[2][1].body).toBe('{}');
  });
});
