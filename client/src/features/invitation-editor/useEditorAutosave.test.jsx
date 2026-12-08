import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, useAuth } from '../../auth/AuthContext';
import { ApiError } from '../../api/request';
import { eventFixture } from '../../testSupport/eventFixture';
import EditorProvider from './EditorProvider';
import { useEditor } from './EditorContext';
import { createEditorStore } from './editorStore';
import { emptyFields, invitationFields } from './guestDraftStorage';
import { useEditorAutosave } from './useEditorAutosave';

const owner = { id: 'owner-a' };
const copyId = 'a'.repeat(64);
const event = eventFixture();
const tag = revision => `dr1:${copyId}:${revision}:${'b'.repeat(64)}`;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const acknowledged = (fields, revision = 1) => ({ success: true, data: {
  id: copyId, eventId: event._id, scopeKind: 'new', fields: { ...fields },
  writeRevision: String(revision), contentTag: tag(revision), saveIntent: null, manualBaseline: null,
} });

function Probe({ api }) {
  const status = useEditorAutosave(api);
  const { workspace } = useEditor();
  const auth = useAuth();
  const navigate = useNavigate();
  const currentOwner = workspace.ownership?.ownerId ?? workspace.draftOwnerId;
  return <>
    <output data-testid="preservation">{status ?? 'idle'}</output>
    <output data-testid="fields">{!currentOwner || currentOwner === auth.user?.id ? workspace.fields.title : 'hidden'}</output>
    <button onClick={() => navigate('/another')}>Navigate</button>
  </>;
}

function setup({ user = owner, saved = false } = {}) {
  const store = createEditorStore();
  if (saved) store.openSaved(event, owner.id);
  let revision = 0;
  const initial = acknowledged(saved ? invitationFields(event) : emptyFields(), 0);
  if (saved) {
    initial.data.scopeKind = 'existing';
    initial.data.manualBaseline = { fields: invitationFields(event), contentTag: event.contentTag };
  }
  const api = {
    openNew: vi.fn(async () => initial),
    openEvent: vi.fn(async () => initial),
    update: vi.fn(async (id, fields, expected) => {
      if (id !== copyId || expected !== tag(revision)) throw new ApiError('Stale working copy', { status: 409, kind: 'http' });
      return acknowledged(fields, ++revision);
    }),
  };
  const tree = account => <StrictMode><MemoryRouter><AuthContext.Provider value={{
    user: account, authenticated: Boolean(account), pending: null, initialLoading: false,
  }}><EditorProvider store={store}><Probe api={api} /></EditorProvider></AuthContext.Provider></MemoryRouter></StrictMode>;
  const view = render(tree(user));
  return { ...view, api, store, auth: account => view.rerender(tree(account)),
    edit: value => act(() => store.editField('title', value)),
  };
}

const advance = ms => act(() => vi.advanceTimersByTimeAsync(ms));
const status = () => screen.getByTestId('preservation').textContent;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('edit-driven automatic preservation scheduler', () => {
  it('does not initialize or write merely by mounting an authenticated workspace in Strict Mode', async () => {
    const { api, store } = setup();
    expect(store.getSnapshot().draftOwnerId).toBe(owner.id);
    await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
    expect(status()).toBe('idle');
  });

  it('debounces for exactly one second and preserves incomplete fields once', async () => {
    const { edit, api, store } = setup();
    edit('Incomplete title');
    expect(status()).toBe('pending');
    await advance(999);
    expect(api.update).not.toHaveBeenCalled();
    await advance(1);
    expect(api.openNew).toHaveBeenCalledTimes(1);
    expect(api.openNew.mock.calls[0][0]).toMatch(/^[a-f0-9-]{36}$/);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update.mock.calls[0]).toEqual([copyId, { ...emptyFields(), title: 'Incomplete title' }, tag(0), { timeoutMs: 15000 }]);
    expect(status()).toBe('preserved');
    expect(store.getSnapshot().ownership).toBeNull();
    expect(store.getSnapshot().confirmedSaved).toBeNull();
    await advance(60000);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('coalesces rapid edits and restarts debounce without duplicate Strict Mode writes', async () => {
    const { edit, api } = setup();
    edit('a'); await advance(500);
    edit('ab'); await advance(500);
    edit('abc'); await advance(999);
    expect(api.update).not.toHaveBeenCalled();
    await advance(1);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update.mock.calls[0][1].title).toBe('abc');
  });

  it('dispatches at five seconds despite continuous editing', async () => {
    const { edit, api } = setup();
    edit('0');
    for (let index = 1; index <= 5; index++) { await advance(900); edit(String(index)); }
    await advance(499);
    expect(api.update).not.toHaveBeenCalled();
    await advance(1);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update.mock.calls[0][1].title).toBe('5');
  });

  it('suppresses identical values, reverted edits and already acknowledged content', async () => {
    const { edit, api } = setup();
    edit('change'); edit('');
    await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    edit('saved'); await advance(1000);
    edit('saved'); edit('temporary'); edit('saved');
    await advance(6000);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(status()).toBe('preserved');
  });

  it('keeps newer edits pending while acknowledging only an older request and then uses its new CAS tag', async () => {
    const { edit, api, store } = setup();
    const held = deferred();
    api.update.mockImplementationOnce(() => held.promise)
      .mockImplementationOnce(async (id, fields, expected) => {
        expect(expected).toBe(tag(1));
        return acknowledged(fields, 2);
      });
    edit('captured'); await advance(1000);
    expect(status()).toBe('preserving');
    edit('newer'); await advance(200);
    await act(async () => held.resolve(acknowledged({ ...emptyFields(), title: 'captured' })));
    expect(store.getSnapshot().fields.title).toBe('newer');
    expect(store.getSnapshot().operation.acknowledged['working-copy']).toBe(1);
    expect(status()).toBe('pending');
    await advance(800);
    expect(api.update).toHaveBeenCalledTimes(2);
    expect(api.update.mock.calls[1][1].title).toBe('newer');
    expect(status()).toBe('preserved');
  });

  it('uses authoritative existing-Event initialization without changing the manual baseline', async () => {
    const { edit, api, store } = setup({ saved: true });
    edit('Private incomplete');
    act(() => store.editField('venue', ''));
    await advance(1000);
    expect(api.openEvent).toHaveBeenCalledWith(event._id, { timeoutMs: 15000 });
    expect(api.openNew).not.toHaveBeenCalled();
    expect(store.getSnapshot().confirmedSaved.contentTag).toBe(event.contentTag);
    expect(store.getSnapshot().fields.venue).toBe('');
    expect(store.getSnapshot().savedRevision).toBe(0);
  });

  it('unmount cancels scheduled work without flush', async () => {
    const { edit, api, unmount } = setup();
    edit('not yet sent'); unmount(); await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
  });

  it('hidden tabs cancel scheduling; returning to visibility alone never flushes', async () => {
    const { edit, api } = setup();
    edit('hidden');
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await advance(6000);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    edit('visible edit'); await advance(1000);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('navigation cancels scheduled work and a later edit starts a fresh debounce window', async () => {
    const { edit, api } = setup();
    edit('before navigation'); await advance(900);
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
    await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    edit('after navigation'); await advance(999);
    expect(api.openNew).not.toHaveBeenCalled();
    await advance(1);
    expect(api.update).toHaveBeenCalledTimes(1);
  });
});

describe('privacy, uncertainty and Save/Publish exclusion', () => {
  it('guest design stays in memory, makes no recovery call and continues through login without automatic replay', async () => {
    const { edit, api, store, auth } = setup({ user: null });
    const write = vi.spyOn(Storage.prototype, 'setItem');
    edit('Guest design'); await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    expect(createEditorStore().getSnapshot().fields.title).toBe('');
    const fields = store.getSnapshot().fields;
    auth(owner);
    expect(store.getSnapshot().draftOwnerId).toBe(owner.id);
    expect(store.getSnapshot().fields).toBe(fields);
    await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    edit('Authenticated design'); await advance(1000);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['logout', 'expiry', 'account-switch', 'reauthentication', 'workspace-change'])('rejects a stale acknowledgement after %s', async transition => {
    const { edit, api, store, auth } = setup();
    const held = deferred();
    api.update.mockImplementationOnce(() => held.promise);
    edit('A private'); await advance(1000);
    if (transition === 'logout') { act(() => store.clearPrivate()); auth(null); }
    if (transition === 'expiry') auth(null);
    if (transition === 'account-switch') auth({ id: 'owner-b' });
    if (transition === 'reauthentication') auth({ ...owner });
    if (transition === 'workspace-change') act(() => store.clearPrivate());
    await act(async () => held.resolve(acknowledged({ ...emptyFields(), title: 'A private' })));
    expect(status()).not.toBe('preserved');
    if (['expiry', 'account-switch'].includes(transition)) expect(screen.getByTestId('fields').textContent).toBe('');
    await advance(60000);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('account switching clears private fields and cancels their scheduled upload', async () => {
    const { edit, api, store, auth } = setup();
    edit('A only'); auth({ id: 'owner-b' });
    expect(screen.getByTestId('fields').textContent).toBe('');
    await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    edit('B attempted overwrite'); await advance(6000);
    expect(store.getSnapshot().fields.title).toBe('B attempted overwrite');
    expect(store.getSnapshot().draftOwnerId).toBe('owner-b');
    expect(api.openNew).toHaveBeenCalledTimes(1);
    expect(api.update.mock.calls[0][1].title).not.toBe('A only');
  });

  it('manual Save cancels the queued preservation without becoming an automatic Event write', async () => {
    const { edit, api, store } = setup();
    act(() => {
      for (const [name, value] of Object.entries(invitationFields(event))) store.editField(name, value);
    });
    edit('explicit');
    act(() => {
      const submitted = store.getSnapshot();
      const token = store.beginOperation('create', owner.id);
      expect(token).not.toBeNull();
      store.confirmSave(eventFixture({ title: 'explicit' }), owner.id, submitted, token);
    });
    await advance(6000);
    expect(api.openNew).not.toHaveBeenCalled();
    expect(status()).toBe('saved');
  });

  it('excludes Save and publication while preservation is pending', async () => {
    const { edit, api, store } = setup();
    const held = deferred();
    api.update.mockImplementationOnce(() => held.promise);
    edit('pending'); await advance(1000);
    expect(store.beginOperation('create', owner.id)).toBeNull();
    expect(store.writeCoordinator.holdPublication(owner.id)).toBeNull();
  });

  it('reports explicit private Save separately even when those fields were already preserved', async () => {
    const { edit, store } = setup({ saved: true });
    edit('Preserved then manually saved'); await advance(1000);
    expect(status()).toBe('preserved');
    act(() => {
      const submitted = store.getSnapshot();
      const token = store.beginOperation('save', owner.id);
      store.confirmSave(eventFixture({ title: 'Preserved then manually saved' }, 1), owner.id, submitted, token);
    });
    expect(status()).toBe('saved');
  });

  it('publication review and Cancel discard queued preservation and never trigger a delayed write', async () => {
    const { edit, api, store } = setup({ saved: true });
    edit('autosaved-only edit');
    let lease;
    act(() => { lease = store.writeCoordinator.holdPublication(owner.id); });
    await advance(6000);
    act(() => store.writeCoordinator.releasePublication(lease));
    await advance(6000);
    expect(api.openEvent).not.toHaveBeenCalled();
    expect(store.getSnapshot().confirmedSaved.contentTag).toBe(event.contentTag);
    edit('next deliberate edit'); await advance(1000);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it.each(['network', 'server', 'protocol', 'timeout', 'aborted'])('keeps %s uncertainty and never loops or replays after later edits', async kind => {
    const { edit, api, store } = setup();
    api.update.mockRejectedValue(new ApiError('Interrupted', { kind }));
    edit('Kept'); await advance(1000);
    expect(status()).toBe('uncertain');
    expect(store.getSnapshot().fields.title).toBe('Kept');
    edit('Newer kept'); await advance(60000);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(store.beginOperation('create', owner.id)).toBeNull();
  });

  it('shows genuine CAS conflict without a retry or Event-baseline adoption', async () => {
    const { edit, api, store } = setup({ saved: true });
    api.update.mockRejectedValue(new ApiError('Changed', { status: 409, kind: 'http' }));
    edit('local'); await advance(1000);
    expect(status()).toBe('conflict');
    edit('still local'); await advance(60000);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().confirmedSaved.contentTag).toBe(event.contentTag);
  });

  it('never overwrites differing pre-existing server progress or automatically restores it', async () => {
    const { edit, api, store } = setup({ saved: true });
    api.openEvent.mockResolvedValue({ ...acknowledged({ ...emptyFields(), title: 'Other device' }, 1),
      data: { ...acknowledged({ ...emptyFields(), title: 'Other device' }, 1).data, scopeKind: 'existing',
        manualBaseline: { fields: invitationFields(event), contentTag: event.contentTag } } });
    edit('Local only'); await advance(1000);
    expect(status()).toBe('conflict');
    expect(api.update).not.toHaveBeenCalled();
    expect(store.getSnapshot().fields.title).toBe('Local only');
  });

  it('accepts a recovery copy matching the current manually saved Event after refresh, even with an older recovery baseline', async () => {
    const { edit, api } = setup({ saved: true });
    api.openEvent.mockResolvedValue({ success: true, data: {
      ...acknowledged(invitationFields(event), 0).data, scopeKind: 'existing',
      manualBaseline: { fields: { ...invitationFields(event), title: 'Earlier manual baseline' }, contentTag: eventFixture({ title: 'Earlier manual baseline' }).contentTag },
    } });
    edit('New deliberate edit after refresh'); await advance(1000);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(status()).toBe('preserved');
  });

  it('reports offline edits as unbacked and does not flush merely when connectivity returns', async () => {
    const { edit, api, store } = setup();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    edit('Offline in memory'); await advance(6000);
    expect(status()).toBe('offline');
    expect(store.getSnapshot().fields.title).toBe('Offline in memory');
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    await advance(6000);
    expect(api.update).not.toHaveBeenCalled();
    edit('Fresh connected edit'); await advance(1000);
    expect(status()).toBe('preserved');
  });

  it('validation rejection is unavailable, requires a genuine edit, and never retries unchanged content', async () => {
    const { edit, api } = setup();
    api.update.mockRejectedValueOnce(new ApiError('Invalid fields', { status: 400, kind: 'validation' }));
    edit('Rejected'); await advance(1000);
    expect(status()).toBe('unavailable');
    await advance(60000);
    expect(api.update).toHaveBeenCalledTimes(1);
  });
});
