import { StrictMode } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthStore } from './authStore';
import AuthProvider from './AuthProvider';
import { openSessionNotifications } from './sessionNotifications';
import { useAuth } from './AuthContext';
import { useEditor } from '../features/invitation-editor/EditorContext';
import EditorProvider from '../features/invitation-editor/EditorProvider';
import { createEditorStore } from '../features/invitation-editor/editorStore';
import { emptyFields } from '../features/invitation-editor/guestDraftStorage';

const owner = { id: 'a', name: 'A', email: 'a@example.test' };
const other = { id: 'b', name: 'B', email: 'b@example.test' };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
function channelDouble() {
  const peers = new Set();
  const messages = [];
  class Channel {
    constructor(name) { this.name = name; peers.add(this); }
    postMessage(data) {
      messages.push(data);
      for (const peer of peers) if (peer !== this && peer.name === this.name) peer.onmessage?.({ data });
    }
    close() { peers.delete(this); }
  }
  vi.stubGlobal('BroadcastChannel', Channel);
  return { peers, messages, external: () => new Channel('vento-session-v1') };
}
function setup() {
  const channel = channelDouble();
  let user = owner;
  function tab() {
    let expired;
    const client = { reset: vi.fn(), setCsrf: vi.fn(), subscribe: fn => { expired = fn; } };
    const session = () => {
      if (!user) return Promise.reject({ status: 401 });
      return Promise.resolve({ user, csrfToken: 'synthetic' });
    };
    const api = { me: vi.fn(session), login: vi.fn(async ({ account }) => {
      user = account; return session();
    }), register: vi.fn(), logout: vi.fn(async () => { user = null; return {}; }) };
    const auth = createAuthStore(api, client);
    const editor = createEditorStore();
    const view = render(<StrictMode><MemoryRouter><AuthProvider store={auth}>
      <EditorProvider store={editor}><PrivatePreview /></EditorProvider>
    </AuthProvider></MemoryRouter></StrictMode>);
    return { auth, editor, api, client, view, expire: () => expired({ status: 401 }) };
  }
  return { ...channel, tab, setUser: next => { user = next; } };
}
function PrivatePreview() {
  const auth = useAuth();
  const { workspace } = useEditor();
  return <output data-testid="private-preview">{auth.authenticated ? workspace.fields.title : 'hidden'}</output>;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('cross-tab session invalidation', () => {
  it('connects once per live provider under Strict Mode without mount messages or extra /me calls', async () => {
    const test = setup(); const a = test.tab(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    expect(a.api.me).toHaveBeenCalledTimes(1);
    expect(b.api.me).toHaveBeenCalledTimes(1);
    expect(test.peers.size).toBe(2);
    expect(test.messages).toEqual([]);
    a.view.unmount(); b.view.unmount();
    expect(test.peers.size).toBe(0);
  });
  it('hides private fields at logout start, then clears them after verification without echo', async () => {
    const test = setup(); const a = test.tab(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    act(() => b.editor.editField('title', 'A private fields'));
    const held = deferred();
    a.api.logout.mockImplementation(async () => { await held.promise; test.setUser(null); });
    let logout;
    act(() => { logout = a.auth.logout(); });
    expect(b.view.container.querySelector('[data-testid="private-preview"]').textContent).toBe('hidden');
    expect(b.auth.getSnapshot().status).toBe('unauthenticated');
    expect(b.auth.getSnapshot().pending).toBeNull();
    expect(b.editor.beginOperation('create', owner.id)).toBeNull();
    expect(b.api.me).toHaveBeenCalledTimes(1);
    await act(async () => { held.resolve(); await logout; });
    await waitFor(() => expect(b.auth.getSnapshot().initialLoading).toBe(false));
    expect(b.auth.getSnapshot().status).toBe('unauthenticated');
    expect(b.editor.getSnapshot().fields.title).toBe('');
    expect(b.api.me).toHaveBeenCalledTimes(2);
    expect(test.messages).toEqual([{ version: 1, phase: 'changing' }, { version: 1, phase: 'changed' }]);
  });
  it('account switch adopts only /me identity and leaves the previous private editor blank', async () => {
    const test = setup(); const a = test.tab(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    act(() => b.editor.editField('venue', 'A private venue'));
    await act(async () => a.auth.login({ account: other }));
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(other));
    expect(b.editor.getSnapshot().fields).toEqual(emptyFields());
    expect(b.editor.getSnapshot().draftOwnerId).toBe(other.id);
  });
  it('queued preservation and a late active write cannot restore private data after remote logout', async () => {
    const test = setup(); const a = test.tab(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    const run = vi.fn();
    let token;
    act(() => {
      b.editor.editField('title', 'Private in flight');
      b.editor.writeCoordinator.queuePreservation(owner.id, run, { open: vi.fn() });
      token = b.editor.beginOperation('working-copy-open', owner.id);
    });
    await act(async () => a.auth.logout());
    const commit = vi.fn();
    act(() => expect(b.editor.writeCoordinator.confirm(token, 'working-copy', commit)).toBe(false));
    expect(commit).not.toHaveBeenCalled();
    expect(b.editor.getSnapshot().fields.title).toBe('');
    expect(b.editor.writeCoordinator.hasQueuedPreservation()).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it('a stale /me response cannot restore the previous account after a notification', async () => {
    const test = setup(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    const held = deferred(); b.api.me.mockReturnValueOnce(held.promise);
    let old;
    act(() => { old = b.auth.restore(); });
    const external = test.external();
    act(() => external.postMessage({ version: 1, phase: 'changing' }));
    test.setUser(other);
    await act(async () => external.postMessage({ version: 1, phase: 'changed' }));
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(other));
    await act(async () => { held.resolve({ user: owner, csrfToken: 'old' }); await old; });
    expect(b.auth.getSnapshot().user).toEqual(other);
    external.close();
  });
  it('a crossed local auth response cannot adopt; final cookie verification wins', async () => {
    const test = setup(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    const held = deferred(); b.api.login.mockReturnValueOnce(held.promise);
    let login;
    act(() => { login = b.auth.login({ account: owner }).catch(error => error); });
    const external = test.external(); test.setUser(other);
    act(() => {
      external.postMessage({ version: 1, phase: 'changing' });
      external.postMessage({ version: 1, phase: 'changed' });
    });
    expect(b.auth.getSnapshot().status).not.toBe('authenticated');
    await act(async () => held.resolve({ user: owner, csrfToken: 'obsolete' }));
    expect((await login).kind).toBe('stale');
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(other));
    external.close();
  });
  it('expiry notifies peers once; /me failures never echo or renew activity', async () => {
    const test = setup(); const a = test.tab(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    test.setUser(null);
    // Match the real transport: /me's 401 also emits session invalidation.
    b.api.me.mockImplementationOnce(async () => { b.expire(); throw { status: 401 }; });
    await act(async () => a.expire());
    await waitFor(() => expect(b.auth.getSnapshot().initialLoading).toBe(false));
    expect(b.auth.getSnapshot().user).toBeNull();
    expect(test.messages).toEqual([{ version: 1, phase: 'changed' }]);
    expect(b.api.me).toHaveBeenCalledTimes(2);
  });
  it('same-account edits do not notify or reset another workspace', async () => {
    const test = setup(); const a = test.tab(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    act(() => { a.editor.editField('title', 'A edits'); b.editor.editField('title', 'B edits'); });
    expect(test.messages).toEqual([]);
    expect(b.editor.getSnapshot().fields.title).toBe('B edits');
    expect(b.api.me).toHaveBeenCalledTimes(1);
  });
  it('failed or same-account peer login preserves newer local fields only after authoritative verification', async () => {
    const test = setup(); const a = test.tab(); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().user).toEqual(owner));
    act(() => b.editor.editField('title', 'Unacknowledged local fields'));
    const held = deferred();
    a.api.login.mockImplementationOnce(async () => { await held.promise; throw { status: 400 }; });
    let login;
    act(() => { login = a.auth.login({ account: owner }).catch(error => error); });
    expect(b.view.container.querySelector('[data-testid="private-preview"]').textContent).toBe('hidden');
    await act(async () => held.resolve());
    await login;
    await waitFor(() => expect(b.auth.getSnapshot().status).toBe('authenticated'));
    expect(b.editor.getSnapshot().fields.title).toBe('Unacknowledged local fields');
    await act(async () => a.auth.login({ account: owner }));
    await waitFor(() => expect(b.auth.getSnapshot().status).toBe('authenticated'));
    expect(b.editor.getSnapshot().fields.title).toBe('Unacknowledged local fields');
    const second = deferred();
    a.api.login.mockImplementationOnce(async () => { await second.promise; return { user: owner, csrfToken: 'synthetic' }; });
    let nextLogin;
    act(() => { nextLogin = a.auth.login({ account: owner }); });
    act(() => { b.editor.startGuest(); b.editor.editField('title', 'Explicit new guest design'); });
    expect(b.editor.getSnapshot().draftOwnerId).toBeNull();
    await act(async () => { second.resolve(); await nextLogin; });
    await waitFor(() => expect(b.auth.getSnapshot().status).toBe('authenticated'));
    expect(b.editor.getSnapshot().fields.title).toBe('Explicit new guest design');
  });
  it('guest design continuity remains in memory when another tab signs in', async () => {
    const test = setup(); test.setUser(null); const b = test.tab();
    await waitFor(() => expect(b.auth.getSnapshot().initialLoading).toBe(false));
    act(() => b.editor.editField('title', 'Guest design'));
    const external = test.external();
    act(() => external.postMessage({ version: 1, phase: 'changing' }));
    test.setUser(owner);
    await act(async () => external.postMessage({ version: 1, phase: 'changed' }));
    await waitFor(() => expect(b.editor.getSnapshot().draftOwnerId).toBe(owner.id));
    expect(b.editor.getSnapshot().fields.title).toBe('Guest design');
    external.close();
  });
  it('ignores unsupported messages and never sends private data or persists notification state', () => {
    const test = channelDouble(); const receive = vi.fn();
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const notification = openSessionNotifications(receive);
    const peer = test.external();
    for (const data of [null, {}, { version: 2, phase: 'changed' }, { version: 1, phase: 'login' },
      { version: 1, phase: 'changed', owner: 'forbidden' }]) peer.postMessage(data);
    expect(receive).not.toHaveBeenCalled();
    notification.send('changed');
    expect(test.messages.at(-1)).toEqual({ version: 1, phase: 'changed' });
    expect(storage).not.toHaveBeenCalled();
    notification.close(); peer.close();
  });
  it('unavailable notifications leave server authentication checks functional', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    expect(openSessionNotifications(vi.fn())).toBeNull();
    vi.stubGlobal('BroadcastChannel', class { constructor() { throw new Error('disabled'); } });
    expect(openSessionNotifications(vi.fn())).toBeNull();
  });
});
