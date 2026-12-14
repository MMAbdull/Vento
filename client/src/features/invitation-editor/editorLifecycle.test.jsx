import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { AuthContext } from '../../auth/AuthContext';
import EditorProvider from './EditorProvider';
import { useEditor } from './EditorContext';
import { createEditorStore } from './editorStore';
import { useEditorLifecycle } from './useEditorLifecycle';
import { useEditorActivity } from './useEditorActivity';
import { useEditorAutosave } from './useEditorAutosave';
import { lifecyclePaused } from './editorLifecycle';
import DraftLifecycleNotice from './DraftLifecycleNotice';
import { eventFixture } from '../../testSupport/eventFixture';
import { invitationFields } from './guestDraftStorage';
import { getEventById, fenceEventRevision } from '../../api/eventApi';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { lifecycleApi } from '../../api/lifecycleApi';
import { ApiError } from '../../api/request';

vi.mock('../../api/eventApi', () => ({ getEventById: vi.fn(), fenceEventRevision: vi.fn() }));
vi.mock('../../api/draftRecoveryApi', () => ({ draftRecoveryApi: {
  openEvent: vi.fn(), read: vi.fn(), reconcileSave: vi.fn(), fence: vi.fn(), activity: vi.fn(),
} }));
vi.mock('../../api/lifecycleApi', async original => ({ ...await original(), lifecycleApi: { recover: vi.fn(), activity: vi.fn() } }));

const owner = { id: 'owner-a' };
const id = 'a'.repeat(64);
const day = 86400000;
let event, copy, status;

function projection(state = 'active', draft = false) {
  const now = Date.now();
  const expires = now + (state === 'active' ? 29 : state === 'recovery-closed' ? -8 : -1) * day;
  const protectedState = ['protected', 'exempt-unknown'].includes(state);
  return { state, authority: draft ? 'working-copy' : 'event', authorityId: draft ? id : event._id,
    authorityContentTag: draft ? copy.contentTag : event.contentTag, canRecover: state === 'expired-recoverable',
    expiresAt: protectedState ? null : new Date(expires).toISOString(),
    recoveryUntil: protectedState ? null : new Date(expires + 7 * day).toISOString(), serverNow: new Date(now).toISOString() };
}
function metadata(state = 'active') {
  event = eventFixture({ ...event }, Number(event.writeRevision) + 1);
  status = projection(state);
  if (state === 'active') {
    status = { ...status, expiresAt: new Date(Date.now() + 30 * day).toISOString(), recoveryUntil: new Date(Date.now() + 37 * day).toISOString() };
  }
  return { success: true, data: event, lifecycle: status };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function Probe() {
  const { workspace, actions } = useEditor();
  const lifecycle = useEditorLifecycle();
  useEditorActivity(draftRecoveryApi, lifecycleApi);
  const location = useLocation();
  return <><DraftLifecycleNotice status={workspace.lifecycle} language={workspace.fields.language}
    busy={workspace.writeBusy} onRecover={lifecycle.recover} onRefresh={lifecycle.refresh} />
    <input aria-label="Local title" value={workspace.fields.title} onChange={e => actions.editField('title', e.target.value)} />
    <input aria-label="Local message" value={workspace.fields.message} onChange={e => actions.editField('message', e.target.value)} />
    <button disabled={lifecyclePaused(workspace)}>Manual Save</button><output>{location.pathname}</output></>;
}
function Preservation() { useEditorAutosave(draftRecoveryApi); return null; }
function setup(state = 'active', { draft = false, pending = false, language = 'en', preserve = false } = {}) {
  copy = { ...copy, scopeKind: draft ? 'new' : 'existing' };
  status = projection(state, draft);
  if (pending) {
    copy = { ...copy, manualBaseline: null, saveIntent: { id: 'b'.repeat(64), requestId: 'request', reservationTag: copy.contentTag,
      fields: invitationFields(event), eventId: event._id, kind: 'create', state: 'attempted', contentHash: 'c'.repeat(64), expectedEventTag: null } };
    status = { ...status, unresolved: true };
  }
  const store = createEditorStore();
  store.writeCoordinator.syncEnvironment(owner, false, 'editor');
  store.bindAccount(owner.id);
  store.restoreProgress({ event: draft ? null : event, copy: draft ? { ...copy, manualBaseline: null } : copy,
    ownerId: owner.id, captured: store.getSnapshot(), lifecycle: status });
  if (language === 'ar') store.editField('language', 'ar');
  const view = render(<MemoryRouter><AuthContext.Provider value={{ authenticated: true, user: owner, pending: null,
    initialLoading: false, activity: vi.fn() }}><EditorProvider store={store}>{preserve && <Preservation />}<Probe /></EditorProvider></AuthContext.Provider></MemoryRouter>);
  return { ...view, store };
}

beforeEach(() => {
  vi.clearAllMocks();
  event = eventFixture();
  copy = { id, ownerId: owner.id, eventId: event._id, scopeKind: 'existing', schemaVersion: 1,
    fields: invitationFields(event), manualBaseline: { contentTag: event.contentTag, fields: invitationFields(event) },
    contentTag: `dr1:${id}:0:${'d'.repeat(64)}`, writeRevision: '0', saveIntent: null, lastMeaningfulActivityAt: null };
  getEventById.mockImplementation(async () => ({ data: event, lifecycle: status }));
  draftRecoveryApi.openEvent.mockImplementation(async () => ({ data: copy }));
  draftRecoveryApi.read.mockImplementation(async () => ({ data: copy, lifecycle: status }));
  lifecycleApi.activity.mockImplementation(async () => metadata());
  lifecycleApi.recover.mockImplementation(async () => metadata());
  fenceEventRevision.mockImplementation(async () => metadata(status.state));
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('customer lifecycle integration', () => {
  it('replaces a stale active deadline after authoritative Save rejection without saving local edits', async () => {
    const test = setup();
    act(() => {
      const token = test.store.writeCoordinator.begin('save', owner.id);
      test.store.editField('message', 'Keep newer local edits');
      status = projection('expired-recoverable');
      test.store.writeCoordinator.fail(token, Object.assign(new ApiError('Draft expired', {
        status: 409, kind: 'http',
      }), { code: 'LIFECYCLE_EXPIRED' }));
    });

    await waitFor(() => expect(test.store.getSnapshot().lifecycle.state).toBe('expired-recoverable'));
    expect(screen.getByRole('button', { name: 'Recover Draft' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Manual Save' }).disabled).toBe(true);
    expect(test.store.getSnapshot().fields.message).toBe('Keep newer local edits');
    expect(test.store.getSnapshot().operation.review).toBeNull();
    expect(lifecycleApi.recover).not.toHaveBeenCalled();
  });

  it('renews only a genuine saved-Event edit, preserves newer edits and throttles later signals', async () => {
    const test = setup();
    expect(lifecycleApi.activity).not.toHaveBeenCalled();
    const held = deferred();
    lifecycleApi.activity.mockReturnValueOnce(held.promise);
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Newer local title' } });
    await waitFor(() => expect(lifecycleApi.activity).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('Local message'), { target: { value: 'While activity was pending' } });
    await act(async () => held.resolve(metadata()));
    expect(test.store.getSnapshot().fields.title).toBe('Newer local title');
    expect(test.store.getSnapshot().fields.message).toBe('While activity was pending');
    expect(test.store.getSnapshot().confirmedSaved.fields.title).toBe('Submitted title');
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Another edit' } });
    await act(async () => {});
    expect(lifecycleApi.activity).toHaveBeenCalledTimes(1);
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
  });

  it('never renews on loading, restoration, rerender or passive visibility events', async () => {
    setup();
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {});
    expect(lifecycleApi.activity).not.toHaveBeenCalled();
    expect(draftRecoveryApi.activity).not.toHaveBeenCalled();
    expect(getEventById).not.toHaveBeenCalled();
  });

  it('refreshes the authority proof after manual Save so later foreground edits can still renew activity', async () => {
    const test = setup();
    event = eventFixture({ ...event, message: 'Confirmed manual content' }, 1);
    status = projection('active');
    act(() => test.store.confirmSave(event, owner.id, test.store.getSnapshot()));
    await waitFor(() => expect(test.store.getSnapshot().lifecycle.authorityContentTag).toBe(event.contentTag));
    expect(lifecycleApi.activity).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Genuine edit after Save' } });
    await waitFor(() => expect(lifecycleApi.activity).toHaveBeenCalledTimes(1));
    expect(test.store.getSnapshot().fields.title).toBe('Genuine edit after Save');
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
  });

  it('prioritizes a foreground activity receipt and then preserves newer edits through the same coordinator', async () => {
    draftRecoveryApi.update = vi.fn(async (key, fields) => {
      copy = { ...copy, fields, writeRevision: '1', contentTag: `dr1:${id}:1:${'e'.repeat(64)}` };
      return { success: true, data: copy };
    });
    const held = deferred(); lifecycleApi.activity.mockReturnValueOnce(held.promise);
    const test = setup('active', { preserve: true });
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'New title before preservation' } });
    await waitFor(() => expect(lifecycleApi.activity).toHaveBeenCalledTimes(1));
    expect(draftRecoveryApi.update).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Local message'), { target: { value: 'Newer queued message' } });
    await act(async () => held.resolve(metadata()));
    await waitFor(() => expect(draftRecoveryApi.update).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(draftRecoveryApi.update.mock.calls[0][1].message).toBe('Newer queued message');
    expect(test.store.getSnapshot().fields.message).toBe('Newer queued message');
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
  });

  it.each(['recovery-closed', 'protected', 'exempt-unknown'])('does not offer Recover or background renewal for %s', async state => {
    setup(state);
    expect(screen.queryByRole('button', { name: 'Recover Draft' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Memory only' } });
    await act(async () => {});
    expect(lifecycleApi.activity).not.toHaveBeenCalled();
    if (state === 'recovery-closed') expect(screen.getByRole('button', { name: 'Manual Save' }).disabled).toBe(true);
  });

  it('explicit Recover preserves newer local fields and dirty revisions without Save or Publish', async () => {
    const test = setup('expired-recoverable');
    const held = deferred(); lifecycleApi.recover.mockReturnValueOnce(held.promise);
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Keep my edits' } });
    const revision = test.store.getSnapshot().revision;
    fireEvent.click(screen.getByRole('button', { name: 'Recover Draft' }));
    await waitFor(() => expect(lifecycleApi.recover).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Checking…' }));
    expect(lifecycleApi.recover).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Local message'), { target: { value: 'Newer still' } });
    await act(async () => held.resolve(metadata()));
    expect(test.store.getSnapshot().fields.title).toBe('Keep my edits');
    expect(test.store.getSnapshot().fields.message).toBe('Newer still');
    expect(test.store.getSnapshot().revision).toBe(revision + 1);
    expect(test.store.getSnapshot().savedRevision).toBe(0);
    expect(screen.queryByRole('button', { name: 'Recover Draft' })).toBeNull();
  });

  it('verifies a lost committed recovery response without replaying Recover', async () => {
    const test = setup('expired-recoverable');
    lifecycleApi.recover.mockImplementationOnce(async () => { metadata(); throw new ApiError('Synthetic response loss'); });
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Retained' } });
    fireEvent.click(screen.getByRole('button', { name: 'Recover Draft' }));
    await waitFor(() => expect(test.store.getSnapshot().operation.uncertain).toBeNull());
    await screen.findByText(/Your private draft is available/);
    expect(lifecycleApi.recover).toHaveBeenCalledTimes(1);
    expect(fenceEventRevision).not.toHaveBeenCalled();
    expect(test.store.getSnapshot().fields.title).toBe('Retained');
  });

  it('fences an unchanged lost response before allowing another explicit Recover', async () => {
    const test = setup('expired-recoverable');
    lifecycleApi.recover.mockRejectedValueOnce(new ApiError('Synthetic disconnection'));
    fireEvent.click(screen.getByRole('button', { name: 'Recover Draft' }));
    await waitFor(() => expect(fenceEventRevision).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(test.store.getSnapshot().operation.uncertain).toBeNull());
    expect(lifecycleApi.recover).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Recover Draft' })).toBeTruthy();
    expect(test.store.getSnapshot().lifecycle.state).toBe('expired-recoverable');
  });

  it('refreshes stale activity status without replaying or logging out', async () => {
    const test = setup();
    lifecycleApi.activity.mockImplementationOnce(async () => { metadata(); throw Object.assign(new ApiError('Stale tag', { status: 409, kind: 'http' }), { code: 'LIFECYCLE_CONFLICT' }); });
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Still mine' } });
    await waitFor(() => expect(lifecycleApi.activity).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(test.store.getSnapshot().confirmedSaved.contentTag).toBe(event.contentTag));
    await waitFor(() => expect(test.store.getSnapshot().operation.pending).toBeNull());
    expect(lifecycleApi.activity).toHaveBeenCalledTimes(1);
    expect(test.store.getSnapshot().fields.title).toBe('Still mine');
  });

  it('keeps an unresolved expired first Save paused, with its durable intent and local fields intact', async () => {
    draftRecoveryApi.reconcileSave.mockImplementation(async () => ({ data: { state: 'uncertain', recovery: copy, event: null } }));
    const test = setup('expired-recoverable', { draft: true, pending: true });
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Do not lose me' } });
    await screen.findByText(/A previous Save is still being checked/);
    await waitFor(() => expect(draftRecoveryApi.reconcileSave).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Recover Draft' })).toBeNull();
    expect(test.store.getSnapshot().fields.title).toBe('Do not lose me');
    expect(copy.saveIntent).not.toBeNull();
    expect(test.store.getSnapshot().operation.uncertain).not.toBeNull();
    expect(lifecycleApi.recover).not.toHaveBeenCalled();
  });

  it('follows a verified committed first Save without replaying it or replacing newer local fields', async () => {
    draftRecoveryApi.reconcileSave.mockImplementation(async () => {
      const intent = copy.saveIntent;
      copy = { ...copy, saveIntent: null, manualBaseline: { contentTag: event.contentTag, fields: intent.fields },
        lastSave: { id: intent.id, requestId: intent.requestId, reservationTag: intent.reservationTag,
          contentHash: intent.contentHash, outcome: 'saved', eventTag: event.contentTag } };
      status = projection('expired-recoverable');
      return { data: { state: 'saved', recovery: copy, event } };
    });
    const test = setup('expired-recoverable', { draft: true, pending: true });
    fireEvent.change(screen.getByLabelText('Local title'), { target: { value: 'Newer than the committed first Save' } });
    await waitFor(() => expect(test.store.getSnapshot().ownership?.eventId).toBe(event._id));
    expect(test.store.getSnapshot().fields.title).toBe('Newer than the committed first Save');
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
    expect(screen.getByText(`/edit/${event._id}`)).toBeTruthy();
    expect(lifecycleApi.recover).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Recover Draft' })).toBeTruthy();
  });

  it('does not settle an older uncertain Save using a different request receipt', async () => {
    draftRecoveryApi.reconcileSave.mockImplementation(async () => {
      const intent = copy.saveIntent;
      copy = { ...copy, saveIntent: null, manualBaseline: { contentTag: event.contentTag, fields: intent.fields },
        lastSave: { id: intent.id, requestId: intent.requestId, reservationTag: intent.reservationTag,
          contentHash: intent.contentHash, outcome: 'saved', eventTag: event.contentTag } };
      status = projection('expired-recoverable');
      return { data: { state: 'saved', recovery: copy, event } };
    });
    const test = setup('expired-recoverable', { draft: true, pending: true });
    copy = { ...copy, saveIntent: { ...copy.saveIntent, id: 'f'.repeat(64), requestId: 'another-request' } };
    await waitFor(() => expect(draftRecoveryApi.reconcileSave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(test.store.getSnapshot().writeBusy).toBe(false));
    expect(test.store.getSnapshot().operation.uncertain).not.toBeNull();
    expect(test.store.getSnapshot().ownership).toBeNull();
    expect(screen.queryByRole('button', { name: 'Recover Draft' })).toBeNull();
  });

  it.each([null, { id: 'owner-b' }])('ignores a delayed status response after logout/account switching: %j', async nextUser => {
    const test = setup('expired-recoverable');
    const held = deferred(); getEventById.mockReturnValueOnce(held.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Recover Draft' }));
    await waitFor(() => expect(getEventById).toHaveBeenCalledTimes(1));
    test.rerender(<MemoryRouter><AuthContext.Provider value={{ authenticated: Boolean(nextUser), user: nextUser, pending: null,
      initialLoading: false }}><EditorProvider store={test.store}><Probe /></EditorProvider></AuthContext.Provider></MemoryRouter>);
    await act(async () => held.resolve({ data: event, lifecycle: status }));
    expect(test.store.getSnapshot().fields.title).toBe('');
    expect(test.store.getSnapshot().lifecycle).toBeNull();
    expect(test.store.getSnapshot().writeBusy).toBe(false);
    expect(lifecycleApi.recover).not.toHaveBeenCalled();
  });

  it('rejects a foreign owner response without adopting data or offering recovery', async () => {
    const test = setup('expired-recoverable');
    getEventById.mockResolvedValue({ data: { ...event, owner: 'foreign-account' }, lifecycle: status });
    fireEvent.click(screen.getByRole('button', { name: 'Recover Draft' }));
    await screen.findByText(/We could not verify this draft/);
    expect(test.store.getSnapshot().fields.title).toBe('Submitted title');
    expect(screen.queryByRole('button', { name: 'Recover Draft' })).toBeNull();
    expect(lifecycleApi.recover).not.toHaveBeenCalled();
  });

  it('renders readable Arabic status with RTL and an accessible explicit action', () => {
    setup('expired-recoverable', { language: 'ar' });
    const region = screen.getByRole('region', { name: 'حالة المسودة' });
    expect(region.getAttribute('dir')).toBe('rtl');
    expect(region.querySelector('time').getAttribute('datetime')).toBe(status.recoveryUntil);
    const button = screen.getByRole('button', { name: 'استعادة المسودة' });
    button.focus(); expect(document.activeElement).toBe(button);
    expect(button.type).toBe('button');
  });
});
