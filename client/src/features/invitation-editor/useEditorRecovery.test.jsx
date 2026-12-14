import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, transport } from '../../api/request';
import { AuthContext } from '../../auth/AuthContext';
import { eventFixture } from '../../testSupport/eventFixture';
import { verifyFence } from '../invitation-management/eventRecoveryVerification';
import { createEditorStore } from './editorStore';
import EditorProvider from './EditorProvider';
import { useEditor } from './EditorContext';
import { useEditorRecovery } from './useEditorRecovery';
import EditingProgressReview from './EditingProgressReview';
import { invitationFields } from './guestDraftStorage';

const owner = { id: 'owner-a' };
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); transport.reset(); });

function Probe({ api }) {
  const recovery = useEditorRecovery(api);
  const { workspace } = useEditor();
  return <>
    <output data-testid="outcome">{workspace.operation.uncertain ? 'uncertain' : 'verified'}</output>
    <output data-testid="sequence">{workspace.operation.acknowledged.event ?? 'none'}</output>
    <button disabled={workspace.writeBusy} onClick={recovery.recover}>Check progress</button>
    <EditingProgressReview review={recovery.review} fields={workspace.fields} busy={workspace.writeBusy}
      onAccept={recovery.acceptReview} onClose={recovery.closeReview} />
  </>;
}

function legacy({ event = eventFixture(), fence, read } = {}) {
  const store = createEditorStore();
  store.writeCoordinator.syncEnvironment(owner, false, 'editor');
  store.openSaved(event, owner.id);
  store.editField('venue', 'Local unsaved venue');
  const token = store.beginOperation('save', owner.id);
  store.failOperation(token, new ApiError('lost'));
  let current = event;
  const fetcher = vi.fn(async (url, options) => {
    if (url.endsWith('/csrf')) return response({ csrfToken: 'synthetic' });
    if (options.method === 'GET') return read ? read() : response({ data: current });
    if (url.endsWith('/revision-fence')) {
      if (fence) return fence(current, next => { current = next; });
      current = eventFixture({ ...current }, Number(current.writeRevision ?? 0) + 1);
      return response({ success: true, data: current });
    }
    throw new Error('Unexpected write');
  });
  vi.stubGlobal('fetch', fetcher);
  const tree = account => <StrictMode><MemoryRouter><AuthContext.Provider value={{ user: account,
    authenticated: Boolean(account), initialLoading: false, pending: null }}>
    <EditorProvider store={store}><Probe /></EditorProvider>
  </AuthContext.Provider></MemoryRouter></StrictMode>;
  const view = render(tree(owner));
  return { store, token, fetcher, ...view, current: () => current, account: user => view.rerender(tree(user)) };
}

describe('MT11 protection reused behind friendly recovery', () => {
  it('automatically establishes a metadata barrier, preserves edits and never retries content', async () => {
    const test = legacy({ event: eventFixture({ status: 'published', slug: 'stable-link' }) });
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toBe('verified'));
    expect(test.store.getSnapshot().fields.venue).toBe('Local unsaved venue');
    expect(test.current().venue).toBe('Garden');
    expect(test.current().slug).toBe('stable-link');
    expect(test.store.getSnapshot().operation.acknowledged.event).toBeUndefined();
    const writes = test.fetcher.mock.calls.filter(([, options]) => options.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toContain('/revision-fence');
    expect(writes[0][1].credentials).toBe('include');
    expect(writes[0][1].headers['X-CSRF-Token']).toBe('synthetic');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('settles a lost fence response by reading the advanced barrier without another fence', async () => {
    const test = legacy({ fence: (current, set) => {
      set(eventFixture({ ...current }, 1));
      throw new TypeError('lost');
    } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check progress' }).disabled).toBe(false));
    expect(test.store.getSnapshot().operation.uncertain).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check progress' }));
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toBe('verified'));
    expect(test.fetcher.mock.calls.filter(([url]) => url.endsWith('/revision-fence'))).toHaveLength(1);
    expect(test.store.getSnapshot().fields.venue).toBe('Local unsaved venue');
  });

  it('keeps genuine foreign changes for explicit review; Cancel adopts nothing', async () => {
    const foreign = eventFixture({ title: 'Other saved version' }, 1);
    const test = legacy({ read: () => response({ data: foreign }) });
    await screen.findByRole('dialog', { name: 'Review different saved changes' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(test.store.getSnapshot().operation.uncertain).toBe(test.token);
    expect(test.store.getSnapshot().confirmedSaved.fields.title).toBe('Submitted title');
    expect(test.fetcher.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check progress' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Keep my edits' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
    expect(test.store.getSnapshot().fields.venue).toBe('Local unsaved venue');
    expect(test.store.getSnapshot().confirmedSaved.fields.title).toBe('Other saved version');
    expect(screen.getByTestId('sequence').textContent).toBe('none');
  });

  it('does not overlap recovery requests or accept an account-switched response', async () => {
    const pending = defer();
    const test = legacy({ fence: () => pending.promise });
    await waitFor(() => expect(test.fetcher.mock.calls.some(([url]) => url.endsWith('/revision-fence'))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Check progress' }));
    expect(test.fetcher.mock.calls.filter(([url]) => url.endsWith('/revision-fence'))).toHaveLength(1);
    test.account({ id: 'owner-b' });
    await act(async () => pending.resolve(response({ data: eventFixture({}, 1) })));
    expect(test.store.getSnapshot().confirmedSaved).toBeNull();
    expect(test.store.getSnapshot().fields.venue).toBe('');
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
  });

  it('requires a fresh bounded attempt after a fence never reaches the server', async () => {
    let connected = false;
    const test = legacy({ fence: (current, set) => {
      if (!connected) throw new TypeError('offline');
      const event = eventFixture({ ...current }, 1); set(event); return response({ data: event });
    } });
    await waitFor(() => expect(test.fetcher.mock.calls.filter(([url]) => url.endsWith('/revision-fence'))).toHaveLength(1));
    await waitFor(() => expect(test.store.getSnapshot().writeBusy).toBe(false));
    connected = true;
    expect(test.store.getSnapshot().operation.uncertain).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check progress' }));
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toBe('verified'));
    expect(test.fetcher.mock.calls.filter(([url]) => url.endsWith('/revision-fence'))).toHaveLength(2);
  });

  it('handles legacy missing revisions without saving or publishing', async () => {
    const event = eventFixture(); event.writeRevision = null; event.contentTag = event.contentTag.replace(':0:', ':missing:');
    const test = legacy({ event });
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toBe('verified'));
    expect(test.current().writeRevision).toBe('1');
    expect(test.current().venue).toBe('Garden');
  });

  it.each(['owner', 'event', 'revision', 'revision-type', 'tag', 'fields', 'publication', 'timestamp', 'false-envelope'])(
    'rejects an unverified automatic fence: %s', async invalid => {
      const test = legacy({ fence: current => {
        let event = eventFixture({ ...current }, 1);
        if (invalid === 'owner') event = eventFixture({ ...event, owner: 'wrong-owner' }, 1);
        if (invalid === 'event') event = eventFixture({ ...event, _id: '1123456789abcdef01234567' }, 1);
        if (invalid === 'revision') event = eventFixture({ ...event }, 2);
        if (invalid === 'revision-type') event = { ...event, writeRevision: 1 };
        if (invalid === 'tag') event = { ...event, contentTag: current.contentTag };
        if (invalid === 'fields') event = eventFixture({ ...event, venue: 'Changed' }, 1);
        if (invalid === 'publication') event = eventFixture({ ...event, publication: { ...event.publication, hasUnpublishedChanges: true } }, 1);
        if (invalid === 'timestamp') event = eventFixture({ ...event, updatedAt: '2026-12-03T01:00:00.000Z' }, 1);
        return response({ success: invalid !== 'false-envelope', data: event });
      } });
      await waitFor(() => expect(test.fetcher.mock.calls.some(([url]) => url.endsWith('/revision-fence'))).toBe(true));
      await waitFor(() => expect(test.store.getSnapshot().writeBusy).toBe(false));
      expect(test.store.getSnapshot().operation.uncertain).toBeTruthy();
      expect(test.store.getSnapshot().fields.venue).toBe('Local unsaved venue');
      expect(test.store.getSnapshot().confirmedSaved.contentTag).toBe(eventFixture().contentTag);
    });

  it('verifies the shared fence proof without mutating either DTO', () => {
    const before = eventFixture(); const after = eventFixture({}, 1);
    expect(verifyFence(after, before, owner.id).contentTag).toBe(after.contentTag);
    expect(before.writeRevision).toBe('0');
  });
});

describe('automatic private preservation recovery', () => {
  const id = 'a'.repeat(64);
  const tag = revision => `dr1:${id}:${revision}:${'b'.repeat(64)}`;
  function setup({ conflict = false, advanced = false, foreign = false, lostFence = false } = {}) {
    const store = createEditorStore();
    store.writeCoordinator.syncEnvironment(owner, false, 'editor');
    store.openSaved(eventFixture(), owner.id);
    const baseline = invitationFields(eventFixture());
    let copy = { id, eventId: eventFixture()._id, fields: baseline, writeRevision: '1', contentTag: tag(1),
      saveIntent: null, manualBaseline: { fields: baseline, contentTag: eventFixture().contentTag } };
    const prime = store.beginOperation('working-copy-open', owner.id);
    store.writeCoordinator.bindRecovery(prime, copy);
    store.writeCoordinator.confirm(prime, null);
    store.editField('title', 'Captured preservation');
    const token = store.writeCoordinator.begin('working-copy', owner.id, { workingCopyId: id, expectedTag: tag(1) });
    store.failOperation(token, new ApiError('interrupted', conflict ? { status: 409, kind: 'http' } : {}));
    store.editField('title', 'Newer local edit');
    if (advanced || foreign) copy = { ...copy, fields: { ...baseline, title: foreign ? 'Other tab' : 'Captured preservation' },
      writeRevision: '2', contentTag: tag(2) };
    const api = {
      read: vi.fn(async () => ({ data: structuredClone(copy) })),
      fence: vi.fn(async () => {
        copy = { ...copy, writeRevision: String(Number(copy.writeRevision) + 1), contentTag: tag(Number(copy.writeRevision) + 1) };
        if (lostFence) throw new ApiError('lost fence response');
        return { data: structuredClone(copy) };
      }),
    };
    const tree = account => <StrictMode><MemoryRouter><AuthContext.Provider value={{ user: account,
      authenticated: Boolean(account), initialLoading: false, pending: null }}>
      <EditorProvider store={store}><Probe api={api} /></EditorProvider>
    </AuthContext.Provider></MemoryRouter></StrictMode>;
    const view = render(tree(owner));
    return { store, token, api, ...view, account: account => view.rerender(tree(account)) };
  }

  it('acknowledges only the captured sequence after a lost committed PUT', async () => {
    const test = setup({ advanced: true });
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toBe('verified'));
    expect(test.store.getSnapshot().operation.acknowledged['working-copy']).toBe(test.token.sequence);
    expect(test.store.getSnapshot().fields.title).toBe('Newer local edit');
    expect(test.store.getSnapshot().confirmedSaved.fields.title).toBe('Submitted title');
    expect(test.api.fence).not.toHaveBeenCalled();
  });
  it('establishes a safe non-commit barrier without claiming newer edits are preserved', async () => {
    const test = setup();
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toBe('verified'));
    expect(test.store.getSnapshot().operation.acknowledged['working-copy']).toBeUndefined();
    expect(test.store.getSnapshot().fields.title).toBe('Newer local edit');
    expect(test.api.fence).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('requires explicit review for foreign content (known CAS rejection: %s)', async conflict => {
    const test = setup({ conflict, foreign: true });
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(test.api.fence).not.toHaveBeenCalled();
    expect(test.store.getSnapshot().operation.recovery.contentTag).toBe(tag(1));
    fireEvent.click(screen.getByRole('button', { name: 'Check progress' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Keep my edits' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(test.store.getSnapshot().fields.title).toBe('Newer local edit');
    expect(test.store.getSnapshot().operation.recovery.contentTag).toBe(tag(3));
    expect(test.store.getSnapshot().operation.acknowledged['working-copy']).toBeUndefined();
  });
  it('retains uncertainty after a lost working fence and verifies it without a second fence', async () => {
    const test = setup({ lostFence: true });
    await waitFor(() => expect(test.api.fence).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(test.store.getSnapshot().writeBusy).toBe(false));
    expect(test.store.getSnapshot().operation.uncertain).toBe(test.token);
    fireEvent.click(screen.getByRole('button', { name: 'Check progress' }));
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toBe('verified'));
    expect(test.api.fence).toHaveBeenCalledTimes(1);
    expect(test.store.getSnapshot().fields.title).toBe('Newer local edit');
  });
});
