import { eventFixture } from '../../testSupport/eventFixture';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { emptyFields, GUEST_DRAFT_KEY, invitationFields } from './guestDraftStorage';
import { createEditorStore } from './editorStore';

const event = eventFixture({ status: 'draft', slug: '' });
afterEach(() => { vi.restoreAllMocks(); sessionStorage.clear(); });

describe('lifecycle metadata acknowledgement', () => {
  function saved() {
    const store = createEditorStore();
    const user = { id: event.owner };
    store.writeCoordinator.syncEnvironment(user, false, 'editor');
    store.bindAccount(user.id);
    store.confirmSave(event, user.id, store.getSnapshot());
    store.editField('title', 'Newer unsaved fields');
    return { store, user, lease: store.writeCoordinator.holdPublication(user.id) };
  }

  it('updates only a matching saved snapshot and retains newer fields and dirty state', () => {
    const { store, user, lease } = saved();
    const before = store.getSnapshot();
    const advanced = eventFixture({ ...event }, 1);
    expect(store.refreshSavedMetadata(advanced, event.contentTag, user.id, lease)).toBe(true);
    expect(store.getSnapshot().confirmedSaved.contentTag).toBe(advanced.contentTag);
    expect(store.getSnapshot().fields).toBe(before.fields);
    expect(store.getSnapshot().revision).toBe(before.revision);
    expect(store.getSnapshot().savedRevision).toBe(before.savedRevision);
  });

  it.each(['content', 'publication', 'stale', 'account'])('rejects %s mismatches without adopting a baseline', kind => {
    const { store, user, lease } = saved();
    const next = eventFixture({ ...event,
      ...(kind === 'content' ? { title: 'Other saved content' } : {}),
      ...(kind === 'publication' ? { publication: { ...event.publication, hasUnpublishedChanges: true } } : {}),
    }, 1);
    if (kind === 'stale') store.writeCoordinator.workspaceChanged();
    const before = store.getSnapshot().confirmedSaved;
    expect(store.refreshSavedMetadata(next, event.contentTag, kind === 'account' ? 'foreign' : user.id, lease)).toBe(false);
    expect(store.getSnapshot().confirmedSaved).toBe(before);
  });
});

describe('temporary guest workspace: supersedes guest recovery policy', () => {
  it('keeps only whitelisted fields in memory, without any storage access', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const store = createEditorStore();
    store.editField('title', 'Guest');
    store.editField('password', 'excluded');
    expect(store.getSnapshot().fields).toEqual({ ...emptyFields(), title: 'Guest' });
    expect(invitationFields({ ...emptyFields(), owner: 'excluded' })).toEqual(emptyFields());
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(createEditorStore().getSnapshot().fields).toEqual(emptyFields());
  });

  it.each(['{broken', 'null', '[]', JSON.stringify({ version: 99 }),
    JSON.stringify({ version: 1, fields: { ...emptyFields(), title: 'Legacy private marker' } })])('ignores every legacy record without reading or deleting it: %s', raw => {
    sessionStorage.setItem(GUEST_DRAFT_KEY, raw);
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const store = createEditorStore();
    store.editField('title', 'Current memory');
    expect(store.getSnapshot().fields.title).toBe('Current memory');
    expect(read).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('works with denied browser storage and oversized in-memory edits', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw Error('Denied'); });
    const store = createEditorStore();
    store.editField('title', 'x'.repeat(2001));
    expect(store.getSnapshot().fields.title).toHaveLength(2001);
  });
});

describe('single workspace and immediate account binding', () => {
  it('binds guest design without copying/resetting fields and refuses reassignment', () => {
    const store = createEditorStore();
    store.editField('title', 'Guest continuity');
    const fields = store.getSnapshot().fields;
    store.bindAccount('A');
    expect(store.getSnapshot().fields).toBe(fields);
    expect(store.getSnapshot().draftOwnerId).toBe('A');
    store.bindAccount('B');
    expect(store.getSnapshot().draftOwnerId).toBe('A');
    store.clearPrivate();
    expect(store.getSnapshot().fields).toEqual(emptyFields());
  });

  it('retains explicitly supplied private workspace without browser hydration', () => {
    const store = createEditorStore({ initialWorkspace: { fields: { ...emptyFields(), title: 'Private' },
      ownership: { eventId: event._id, ownerId: 'A' } } });
    store.editField('title', 'Private newer');
    expect(store.getSnapshot().fields.title).toBe('Private newer');
    store.clearPrivate();
    expect(store.getSnapshot().fields.title).toBe('');
  });

  it('preserves newer edits while confirming first Save and never serializes them', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const store = createEditorStore();
    store.editField('title', 'Submitted');
    const submitted = store.getSnapshot();
    store.editField('title', 'Newer');
    expect(store.confirmSave(event, 'A', submitted)).toBe(true);
    expect(store.getSnapshot()).toMatchObject({ fields: { title: 'Newer' }, ownership: { ownerId: 'A', eventId: event._id }, revision: 2, savedRevision: 1 });
    store.editField('title', 'Private later');
    store.confirmSave(event, 'A', store.getSnapshot());
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('malformed Save cannot establish ownership or discard edits', () => {
    const store = createEditorStore();
    store.editField('title', 'Kept');
    expect(() => store.confirmSave({}, 'A', store.getSnapshot())).toThrow(/could not be verified/);
    expect(store.getSnapshot().ownership).toBeNull();
    expect(store.getSnapshot().fields.title).toBe('Kept');
  });

  it('ignores Save for a replaced workspace and preserves the replacement', () => {
    const store = createEditorStore();
    const submitted = store.getSnapshot();
    store.startGuest();
    store.editField('title', 'Replacement');
    expect(store.confirmSave(event, 'A', submitted)).toBe(false);
    expect(store.getSnapshot().ownership).toBeNull();
    expect(store.getSnapshot().fields.title).toBe('Replacement');
  });

  it('account switching cannot edit another account unfinished workspace', () => {
    const store = createEditorStore();
    store.writeCoordinator.syncEnvironment({ id: 'A' }, false, 'editor');
    store.bindAccount('A');
    store.editField('title', 'A private');
    store.writeCoordinator.syncEnvironment({ id: 'B' }, false, 'editor');
    store.editField('title', 'B overwrite');
    expect(store.getSnapshot().fields.title).toBe('A private');
    expect(store.beginOperation('create', 'B')).toBeNull();
  });
});
describe('MT11 revision fence lifecycle', () => {
  function uncertainStore() {
    const store = createEditorStore();
    store.openSaved(event, 'owner-a');
    store.editField('title', 'Local unsaved');
    const original = store.beginOperation('save', 'owner-a');
    store.failOperation(original, { kind: 'network' });
    return { store, original };
  }

  it('allows one owner fence while preserving original uncertainty and local fields', () => {
    const { store, original } = uncertainStore();
    expect(store.beginRecoveryFence('other-owner', original, event.contentTag)).toBeNull();
    const fence = store.beginRecoveryFence('owner-a', original, event.contentTag);
    expect(fence.kind).toBe('fence');
    expect(store.getSnapshot().operation.uncertain).toBe(original);
    expect(store.beginRecoveryFence('owner-a', original, event.contentTag)).toBeNull();
    expect(store.beginOperation('save', 'owner-a')).toBeNull();
    store.settleRecoveryFence(fence);
    expect(store.getSnapshot().operation.uncertain).toBe(original);
    expect(store.getSnapshot().confirmedSaved.contentTag).toBe(event.contentTag);
    store.reconcile(eventFixture({ ...event }, 1));
    expect(store.getSnapshot().operation.uncertain).toBeNull();
    expect(store.getSnapshot().fields.title).toBe('Local unsaved');
  });

  it('logout clears private receipts while a late fence releases only its physical request', () => {
    const { store, original } = uncertainStore();
    const fence = store.beginRecoveryFence('owner-a', original, event.contentTag);
    store.clearPrivate();
    expect(store.getSnapshot().fields.title).toBe('');
    expect(store.settleRecoveryFence(fence, 'Outcome unknown')).toBe(false);
    store.openSaved(event, 'owner-a');
    expect(store.getSnapshot().operation.uncertain).toBeNull();
    expect(store.getSnapshot().operation.error).toBe('');
    const next = store.beginOperation('save', 'owner-a');
    expect(store.settleRecoveryFence(fence)).toBe(false);
    expect(store.getSnapshot().operation.pending).toBe(next);
    store.failOperation(next, { kind: 'network' });
    expect(() => store.reconcile(event)).toThrow(/timed-out request/);
  });
});
