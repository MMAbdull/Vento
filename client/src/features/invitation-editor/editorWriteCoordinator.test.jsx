import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/request';
import { AuthContext } from '../../auth/AuthContext';
import { eventFixture } from '../../testSupport/eventFixture';
import EditorProvider from './EditorProvider';
import { useEditor } from './EditorContext';
import { createEditorStore } from './editorStore';

const owner = { id: 'owner-a' };
const event = eventFixture();
const copyId = 'a'.repeat(64);
const copyVersion = { workingCopyId: copyId, expectedTag: `dr1:${copyId}:0:${'b'.repeat(64)}` };
const acknowledgedCopy = token => ({ success: true, data: {
  id: copyId, contentTag: `dr1:${copyId}:1:${'c'.repeat(64)}`, writeRevision: '1', fields: token.fields,
} });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function setup() {
  const store = createEditorStore();
  store.openSaved(event, owner.id);
  const coordinator = store.writeCoordinator;
  coordinator.syncEnvironment(owner, false, 'editor');
  return { store, coordinator };
}

afterEach(cleanup);

describe('one editor write ledger', () => {
  it('admits one synchronous write across repeated competing calls', () => {
    const { store, coordinator } = setup();
    const token = store.beginOperation('save', owner.id);
    expect(token).not.toBeNull();
    for (const kind of ['save', 'publish', 'working-copy', 'create']) {
      expect(store.beginOperation(kind, owner.id)).toBeNull();
    }
    expect(coordinator.getOperation()).toMatchObject({ pending: token, status: 'pending' });
  });

  it('captures immutable whitelisted fields and acknowledges only the submitted sequence', () => {
    const { store, coordinator } = setup();
    store.editField('title', 'Submitted');
    const submitted = store.getSnapshot();
    const token = store.beginOperation('save', owner.id);
    store.editField('title', 'Newer edit');
    expect(Object.isFrozen(token.fields)).toBe(true);
    expect(token.fields.title).toBe('Submitted');
    expect(Object.keys(token.fields)).toHaveLength(8);
    expect(store.confirmSave(eventFixture({ title: 'Submitted' }, 1), owner.id, submitted, token)).toBe(true);
    expect(store.getSnapshot().fields.title).toBe('Newer edit');
    expect(store.getSnapshot().savedRevision).toBe(submitted.revision);
    expect(coordinator.getOperation()).toMatchObject({ status: 'confirmed', acknowledged: { event: token.sequence } });
  });

  it('gives manual Save priority over queued preservation without replaying the queue', async () => {
    const { store, coordinator } = setup();
    const preserve = vi.fn();
    expect(coordinator.queuePreservation(owner.id, preserve, copyVersion)).toBe(true);
    const token = store.beginOperation('save', owner.id);
    expect(coordinator.hasQueuedPreservation()).toBe(false);
    store.failOperation(token, new ApiError('Invalid fields', { status: 422, kind: 'validation' }));
    expect(await coordinator.flushPreservation()).toBe(false);
    expect(preserve).not.toHaveBeenCalled();
  });

  it('dispatches preservation only explicitly, using the latest sequence, in its own domain', async () => {
    const { store, coordinator } = setup();
    const pending = deferred();
    const preserve = vi.fn(() => pending.promise);
    coordinator.queuePreservation(owner.id, preserve, copyVersion);
    store.editField('title', 'Latest at dispatch');
    expect(preserve).not.toHaveBeenCalled();
    const flushing = coordinator.flushPreservation();
    const token = preserve.mock.calls[0][0];
    expect(token.fields.title).toBe('Latest at dispatch');
    expect(store.beginOperation('save', owner.id)).toBeNull();
    store.editField('title', 'After dispatch');
    expect(token.baseTag).toBe(copyVersion.expectedTag);
    pending.resolve(acknowledgedCopy(token));
    expect(await flushing).toBe(true);
    expect(coordinator.getOperation().acknowledged).toEqual({ 'working-copy': token.sequence });
    expect(store.getSnapshot().confirmedSaved.contentTag).toBe(event.contentTag);
    expect(store.getSnapshot().savedRevision).toBe(0);
    expect(store.getSnapshot().fields.title).toBe('After dispatch');
  });

  it.each(['network', 'server', 'protocol', 'timeout', 'aborted', 'stale'])('retains %s uncertainty and refuses automatic continuation', kind => {
    const { store, coordinator } = setup();
    const token = store.beginOperation('save', owner.id);
    store.failOperation(token, new ApiError('Interrupted', { kind }));
    expect(coordinator.getOperation()).toMatchObject({ pending: null, uncertain: token, status: 'uncertain' });
    expect(store.beginOperation('save', owner.id)).toBeNull();
    expect(coordinator.holdPublication(owner.id)).toBeNull();
    expect(() => store.reconcile(event)).toThrow('unchanged');
  });

  it.each([[422, 'validation', 'failed'], [409, 'http', 'conflict'], [401, 'authentication', 'failed']])('keeps authoritative %s rejection distinct from uncertainty', (status, kind, expected) => {
    const { store, coordinator } = setup();
    const token = store.beginOperation('save', owner.id);
    if (status === 401) coordinator.syncEnvironment(null, false, 'editor');
    store.failOperation(token, new ApiError('Rejected', { status, kind }));
    expect(coordinator.getOperation(owner.id)).toMatchObject({ uncertain: null, status: expected });
  });

  it.each(['account', 'logout', 'reauthentication', 'navigation', 'unmount', 'workspace'])('ignores late success after %s without losing the old receipt', change => {
    const { store, coordinator } = setup();
    const token = store.beginOperation('save', owner.id);
    if (change === 'account') coordinator.syncEnvironment({ id: 'owner-b' }, false, 'editor');
    if (change === 'logout') coordinator.syncEnvironment(null, false, 'editor');
    if (change === 'reauthentication') coordinator.syncEnvironment({ ...owner }, false, 'editor');
    if (change === 'navigation') coordinator.syncEnvironment(owner, false, 'management');
    if (change === 'unmount') coordinator.deactivate();
    if (change === 'workspace') store.clearPrivate();
    const commit = vi.fn();
    expect(coordinator.confirm(token, 'event', commit)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(coordinator.getOperation(owner.id, token.ledgerKey).uncertain).toBe(change === 'workspace' ? null : token);
    coordinator.activate();
    coordinator.syncEnvironment(owner, false, 'reopened');
    if (change === 'workspace') store.openSaved(event, owner.id);
    if (change === 'workspace') expect(store.beginOperation('save', owner.id)).not.toBeNull();
    else expect(store.beginOperation('save', owner.id)).toBeNull();
  });

  it('never lets an old duplicate completion settle a newer request', () => {
    const { store, coordinator } = setup();
    const old = store.beginOperation('save', owner.id);
    store.failOperation(old, new ApiError('Rejected', { status: 422, kind: 'validation' }));
    const next = store.beginOperation('save', owner.id);
    expect(coordinator.confirm(old, 'event')).toBe(false);
    store.failOperation(old, new ApiError('Late response'));
    expect(coordinator.getOperation().pending).toBe(next);
  });

  it('retains working-copy uncertainty independently of Event reconciliation and fencing', async () => {
    const { store, coordinator } = setup();
    coordinator.queuePreservation(owner.id, async () => { throw new ApiError('Lost response'); }, copyVersion);
    await coordinator.flushPreservation();
    const uncertain = coordinator.getOperation().uncertain;
    expect(uncertain.domain).toBe('working-copy');
    expect(() => store.reconcile(eventFixture({}, 1))).toThrow('own version domain');
    expect(store.beginRecoveryFence(owner.id, uncertain, event.contentTag)).toBeNull();
  });

  it('excludes preservation and Save throughout publication review; Cancel flushes nothing', async () => {
    const { store, coordinator } = setup();
    const preserve = vi.fn();
    coordinator.queuePreservation(owner.id, preserve, copyVersion);
    const lease = coordinator.holdPublication(owner.id);
    expect(store.beginOperation('save', owner.id)).toBeNull();
    expect(await coordinator.flushPreservation()).toBe(false);
    coordinator.releasePublication(lease);
    expect(preserve).not.toHaveBeenCalled();
    expect(coordinator.hasQueuedPreservation()).toBe(true);
  });

  it('publication acknowledges the saved sequence while leaving newer edits and queued preservation untouched', () => {
    const { store, coordinator } = setup();
    store.editField('title', 'Unsaved private edit');
    const captured = store.getSnapshot();
    coordinator.holdPublication(owner.id);
    const token = store.beginOperation('publish', owner.id);
    expect(store.confirmPublish(eventFixture({ status: 'published', slug: 'stable' }, 1), captured, token)).toBe(true);
    expect(coordinator.getOperation().acknowledged.publication).toBe(0);
    expect(store.getSnapshot().fields.title).toBe('Unsaved private edit');
    expect(store.getSnapshot().savedRevision).toBe(0);
  });

  it.each(['event-tag', 'wrong-copy', 'unchanged-revision', 'different-fields', 'missing-success'])('does not acknowledge an unverifiable preservation response: %s', defect => {
    const { coordinator } = setup();
    coordinator.queuePreservation(owner.id, async token => {
      const response = acknowledgedCopy(token);
      if (defect === 'event-tag') response.data.contentTag = event.contentTag;
      if (defect === 'wrong-copy') response.data.id = 'd'.repeat(64);
      if (defect === 'unchanged-revision') response.data.contentTag = copyVersion.expectedTag;
      if (defect === 'different-fields') response.data.fields = { ...token.fields, title: 'Unexpected' };
      if (defect === 'missing-success') delete response.success;
      return response;
    }, copyVersion);
    return coordinator.flushPreservation().then(confirmed => {
      expect(confirmed).toBe(false);
      expect(coordinator.getOperation().status).toBe('uncertain');
      expect(coordinator.getOperation().acknowledged).toEqual({});
    });
  });
});

function Probe({ send }) {
  const { actions } = useEditor();
  const navigate = useNavigate();
  return <>
    <button onClick={() => actions.editField('title', 'Ordinary edit')}>Edit</button>
    <button onClick={() => {
      const token = actions.beginOperation('save', owner.id);
      if (token) send(token);
    }}>Save</button>
    <button onClick={() => navigate('/another')}>Navigate</button>
  </>;
}

describe('Strict Mode provider lifecycle', () => {
  it('makes no mount/edit writes and still prevents duplicate explicit Save and stale navigation acknowledgement', () => {
    const { store, coordinator } = setup();
    const send = vi.fn();
    const view = render(<StrictMode><MemoryRouter><AuthContext.Provider value={{ user: owner, authenticated: true }}>
      <EditorProvider store={store}><Probe send={send} /></EditorProvider>
    </AuthContext.Provider></MemoryRouter></StrictMode>);
    fireEvent.click(screen.getByText('Edit'));
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Save'));
    fireEvent.click(screen.getByText('Save'));
    expect(send).toHaveBeenCalledTimes(1);
    const token = send.mock.calls[0][0];
    fireEvent.click(screen.getByText('Navigate'));
    act(() => expect(coordinator.confirm(token, 'event')).toBe(false));
    expect(store.getSnapshot().fields.title).toBe('Ordinary edit');
    view.unmount();
    expect(coordinator.begin('save', owner.id)).toBeNull();
  });
});
