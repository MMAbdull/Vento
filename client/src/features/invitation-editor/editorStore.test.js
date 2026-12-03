import { eventFixture } from '../../testSupport/eventFixture';
import { describe, expect, it, vi } from 'vitest';
import { createGuestDraftStorage, emptyFields, GUEST_DRAFT_KEY } from './guestDraftStorage';
import { createEditorStore } from './editorStore';

function storageFixture(record = null) {
  let value = record;
  return {
    getItem: vi.fn(() => value),
    setItem: vi.fn((key, next) => { value = next; }),
    removeItem: vi.fn(() => { value = null; }),
    value: () => value,
  };
}

const event = eventFixture({ _id: '0123456789abcdef01234567', status: 'draft', slug: '' });

describe('versioned guest-only recovery', () => {
  it('round-trips incomplete whitelisted fields without metadata or credentials', () => {
    const browser = storageFixture();
    const storage = createGuestDraftStorage(() => browser);
    const fields = { ...emptyFields(), title: 'Guest', ownerId: 'private', eventId: event._id, csrfToken: 'excluded' };
    expect(storage.write(fields)).toBeNull();
    const record = JSON.parse(browser.value());
    expect(record).toEqual({ version: 1, fields: { ...emptyFields(), title: 'Guest' } });
    expect(browser.setItem.mock.calls[0][0]).toBe(GUEST_DRAFT_KEY);
    expect(storage.read().fields).toEqual(record.fields);
  });

  it.each([
    ['broken JSON', '{broken', 'invalid'],
    ['null', 'null', 'invalid'],
    ['array', '[]', 'invalid'],
    ['future version', JSON.stringify({ version: 2, fields: emptyFields() }), 'unsupported'],
    ['wrong version type', JSON.stringify({ version: '1', fields: emptyFields() }), 'unsupported'],
    ['missing fields', JSON.stringify({ version: 1, fields: {} }), 'invalid'],
    ['extra envelope data', JSON.stringify({ version: 1, fields: emptyFields(), accountId: 'private' }), 'invalid'],
    ['extra field', JSON.stringify({ version: 1, fields: { ...emptyFields(), eventId: 'private' } }), 'invalid'],
    ['non-string field', JSON.stringify({ version: 1, fields: { ...emptyFields(), title: {} } }), 'invalid'],
    ['unsupported theme', JSON.stringify({ version: 1, fields: { ...emptyFields(), theme: 'unknown' } }), 'invalid'],
    ['unsupported language', JSON.stringify({ version: 1, fields: { ...emptyFields(), language: 'unknown' } }), 'invalid'],
    ['unsupported type', JSON.stringify({ version: 1, fields: { ...emptyFields(), eventType: 'unknown' } }), 'invalid'],
    ['invalid date', JSON.stringify({ version: 1, fields: { ...emptyFields(), date: '2027-02-31' } }), 'invalid'],
    ['invalid time', JSON.stringify({ version: 1, fields: { ...emptyFields(), time: '25:00' } }), 'invalid'],
    ['oversized value', 'x'.repeat(20001), 'invalid'],
  ])('rejects %s without deleting the recovery record', (name, record, issue) => {
    const browser = storageFixture(record);
    const storage = createGuestDraftStorage(() => browser);
    expect(storage.read()).toEqual({ fields: null, issue });
    expect(browser.removeItem).not.toHaveBeenCalled();
    expect(browser.setItem).not.toHaveBeenCalled();
  });

  it('handles denied read/write/removal without throwing', () => {
    const storage = createGuestDraftStorage(() => { throw new DOMException('Denied', 'SecurityError'); });
    expect(storage.read().issue).toBe('unavailable');
    expect(storage.write(emptyFields())).toBe('unavailable');
    expect(storage.clearAfterSave()).toBe('cleanup');
  });

  it('keeps oversized edits in memory while reporting recovery failure', () => {
    const browser = storageFixture();
    const store = createEditorStore({ storage: createGuestDraftStorage(() => browser) });
    store.editField('title', 'x'.repeat(2001));
    expect(store.getSnapshot().fields.title).toHaveLength(2001);
    expect(store.getSnapshot().storageIssue).toBe('invalid');
    expect(browser.setItem).not.toHaveBeenCalled();
  });
});

describe('single editor workspace authority', () => {
  it('does not hydrate over an explicitly supplied customer workspace', () => {
    const storage = { read: vi.fn(), write: vi.fn(), clearAfterSave: vi.fn() };
    const store = createEditorStore({ storage, initialWorkspace: {
      fields: { ...emptyFields(), title: 'Private' },
      ownership: { eventId: event._id, ownerId: 'A', status: 'draft' },
      revision: 0,
    } });
    expect(storage.read).not.toHaveBeenCalled();
    store.editField('title', 'Private newer');
    expect(storage.write).not.toHaveBeenCalled();
    expect(store.getSnapshot().fields.title).toBe('Private newer');
    store.clearPrivate();
    expect(store.getSnapshot().fields.title).toBe('');
    expect(storage.read).not.toHaveBeenCalled();
  });

  it('preserves newer edits while adopting confirmed ownership and clearing recovery once', () => {
    const browser = storageFixture();
    const store = createEditorStore({ storage: createGuestDraftStorage(() => browser) });
    store.editField('title', 'Submitted');
    const submitted = store.getSnapshot();
    store.editField('title', 'Newer');
    expect(browser.value()).toContain('Newer');
    expect(store.confirmSave(event, 'A', submitted)).toBe(true);
    expect(store.getSnapshot()).toMatchObject({ fields: { title: 'Newer' }, ownership: { ownerId: 'A', eventId: event._id }, revision: 2, savedRevision: 1 });
    expect(browser.value()).toBeNull();
    expect(browser.removeItem).toHaveBeenCalledTimes(1);
    store.editField('title', 'Private edit');
    store.confirmSave(event, 'A', store.getSnapshot());
    expect(browser.removeItem).toHaveBeenCalledTimes(1);
    expect(browser.setItem).toHaveBeenCalledTimes(2);
  });

  it('does not clear storage on malformed successful responses', () => {
    const browser = storageFixture();
    const store = createEditorStore({ storage: createGuestDraftStorage(() => browser) });
    store.editField('title', 'Kept');
    expect(() => store.confirmSave({}, 'A', store.getSnapshot())).toThrow(/could not be verified/);
    expect(store.getSnapshot().ownership).toBeNull();
    expect(browser.value()).toContain('Kept');
    expect(browser.removeItem).not.toHaveBeenCalled();
  });

  it('ignores a response for a replaced workspace without deleting its recovery', () => {
    const browser = storageFixture();
    const store = createEditorStore({ storage: createGuestDraftStorage(() => browser) });
    const submitted = store.getSnapshot();
    store.startGuest();
    store.editField('title', 'Replacement');
    expect(store.confirmSave(event, 'A', submitted)).toBe(false);
    expect(store.getSnapshot().ownership).toBeNull();
    expect(browser.value()).toContain('Replacement');
    expect(browser.removeItem).not.toHaveBeenCalled();
  });

  it('retains private/newer fields when recovery removal fails and never serializes them again', () => {
    const browser = storageFixture();
    browser.removeItem.mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    const store = createEditorStore({ storage: createGuestDraftStorage(() => browser) });
    store.editField('title', 'Guest original');
    store.confirmSave(event, 'A', store.getSnapshot());
    store.editField('title', 'Private later');
    expect(store.getSnapshot()).toMatchObject({ fields: { title: 'Private later' }, storageIssue: 'cleanup' });
    expect(browser.setItem).toHaveBeenCalledTimes(1);
    expect(browser.value()).not.toContain('Private later');
  });
});

describe('M4 guarded manual guest cleanup', () => {
  it('can retry the original failed removal without serializing private edits', () => {
    const browser = storageFixture();
    browser.removeItem.mockImplementationOnce(() => { throw new Error('Denied'); });
    const store = createEditorStore({ storage: createGuestDraftStorage(() => browser) });
    store.editField('title', 'Guest');
    store.confirmSave(event, 'A', store.getSnapshot());
    store.editField('title', 'Private later');
    store.retryGuestCleanup();
    expect(browser.value()).toBeNull();
    expect(store.getSnapshot().fields.title).toBe('Private later');
    expect(store.getSnapshot().storageIssue).toBeNull();
  });

  it('never recaptures/deletes an unrelated guest record after later private saves', () => {
    const browser = storageFixture();
    browser.removeItem.mockImplementationOnce(() => { throw new Error('Denied'); });
    const store = createEditorStore({ storage: createGuestDraftStorage(() => browser) });
    store.editField('title', 'Original guest');
    store.confirmSave(event, 'A', store.getSnapshot());
    const replacement = JSON.stringify({ version: 1, fields: { ...emptyFields(), title: 'Unrelated recovery' } });
    browser.setItem(GUEST_DRAFT_KEY, replacement);
    store.editField('title', 'Private edit');
    store.confirmSave(eventFixture({ title: 'Private edit' }, 1), 'A', store.getSnapshot());
    expect(() => store.retryGuestCleanup()).toThrow(/record changed/);
    expect(browser.value()).toBe(replacement);
    expect(browser.removeItem).toHaveBeenCalledTimes(1);
  });
});


describe('MT11 revision fence lifecycle', () => {
  function uncertainStore() {
    const store = createEditorStore({ storage: { read: () => ({ fields: null }), write: () => null } });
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

  it('lost/failed fence receipts survive logout and cannot settle a newer operation', () => {
    const { store, original } = uncertainStore();
    const fence = store.beginRecoveryFence('owner-a', original, event.contentTag);
    store.clearPrivate();
    store.settleRecoveryFence(fence, 'Outcome unknown');
    store.openSaved(event, 'owner-a');
    expect(store.getSnapshot().operation.uncertain).toBe(original);
    expect(store.getSnapshot().operation.error).toBe('Outcome unknown');
    const next = store.beginRecoveryFence('owner-a', original, event.contentTag);
    expect(store.settleRecoveryFence(fence)).toBe(false);
    expect(store.getSnapshot().operation.pending).toBe(next);
    store.settleRecoveryFence(next);
    expect(() => store.reconcile(event)).toThrow(/timed-out request/);
  });
});
