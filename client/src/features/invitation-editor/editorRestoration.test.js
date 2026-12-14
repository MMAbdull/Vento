import { describe, expect, it, vi } from 'vitest';
import { eventFixture } from '../../testSupport/eventFixture';
import { createEditorStore } from './editorStore';
import { emptyFields, invitationFields } from './guestDraftStorage';
import { loadEditorProgress, restorationFields } from './editorRestoration';

const owner = { id: 'owner-a' };
const event = eventFixture();
const copy = (changes = {}) => ({ id: 'a'.repeat(64), ownerId: owner.id, eventId: event._id,
  fields: { ...invitationFields(event), title: 'Acknowledged progress' },
  manualBaseline: { contentTag: event.contentTag, fields: invitationFields(event) },
  contentTag: `dr1:${'a'.repeat(64)}:4:${'b'.repeat(64)}`, writeRevision: '4', saveIntent: null, ...changes });
const envelope = data => ({ data });
function loader(item = copy(), saved = event) {
  const api = { read: vi.fn(async () => envelope(item)), openEvent: vi.fn(async () => envelope(item)),
    reconcileSave: vi.fn() };
  const eventApi = vi.fn(async () => envelope(saved));
  return { api, eventApi, run: (draft = false) => loadEditorProgress({ id: draft ? item.id : event._id,
    draft, ownerId: owner.id, api, eventApi }) };
}
function store() {
  const editor = createEditorStore();
  editor.writeCoordinator.syncEnvironment(owner, false, 'editor');
  editor.bindAccount(owner.id);
  return editor;
}

describe('acknowledged private restoration', () => {
  it('restores newer progress against an unchanged confirmed manual baseline', async () => {
    const result = await loader().run();
    expect(result.conflict).toBe(false);
    expect(result.fields.title).toBe('Acknowledged progress');
    const editor = store();
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured: editor.getSnapshot() })).toBe(true);
    expect(editor.getSnapshot().confirmedSaved.fields.title).toBe(event.title);
    expect(editor.getSnapshot().operation.acknowledged['working-copy']).toBe(0);
  });
  it('returns saved fields when a clean older copy predates another session Save', () => {
    const newer = eventFixture({ title: 'New saved fields' }, 1);
    expect(restorationFields(newer, copy({ fields: invitationFields(event) }))).toEqual({ fields: invitationFields(newer), conflict: false });
  });
  it('treats revision/publication-only changes as compatible without a review', () => {
    expect(restorationFields(eventFixture({ status: 'published', slug: 'stable' }, 1), copy()).conflict).toBe(false);
  });
  it('requires a review for divergent manual and working content from two tabs', () => {
    expect(restorationFields(eventFixture({ title: 'Other tab Save' }, 1), copy()).conflict).toBe(true);
  });
  it('loads never-saved incomplete progress without an Event lookup', async () => {
    const test = loader(copy({ fields: { ...emptyFields(), title: 'Incomplete' }, manualBaseline: null }));
    expect((await test.run(true)).fields.title).toBe('Incomplete');
    expect(test.eventApi).not.toHaveBeenCalled();
  });
  it.each(['refresh', 'browser restart', 'another authenticated session'])('reconstructs a fresh store after %s', async () => {
    const result = await loader(copy({ manualBaseline: null })).run(true);
    const editor = store();
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured: editor.getSnapshot() })).toBe(true);
    expect(editor.getSnapshot().draftOwnerId).toBe(owner.id);
    expect(editor.getSnapshot().ownership).toBeNull();
    expect(editor.getSnapshot().restoredDraftId).toBe(result.copy.id);
  });
  it.each(['event', 'copy'])('rejects the wrong owner in the %s response', async part => {
    const test = loader(copy(part === 'copy' ? { ownerId: 'other' } : {}),
      part === 'event' ? { ...event, owner: 'other' } : event);
    await expect(test.run()).rejects.toMatchObject({ status: 404 });
    if (part === 'event') expect(test.api.openEvent).not.toHaveBeenCalled();
  });
  it('rejects a late response after a newer local edit, even if its server data is valid', async () => {
    const editor = store();
    const captured = editor.getSnapshot();
    const result = await loader().run();
    editor.editField('title', 'Newer local fields');
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured })).toBe(false);
    expect(editor.getSnapshot().fields.title).toBe('Newer local fields');
  });
  it('requires replacement approval before discarding a different in-memory workspace', async () => {
    const editor = store();
    editor.editField('title', 'Current design');
    const result = await loader().run();
    const captured = editor.getSnapshot();
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured })).toBe(false);
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured, replace: true })).toBe(true);
  });
  it('rejects stale acceptance after account changes or another operation starts', async () => {
    const editor = store();
    const result = await loader().run();
    const captured = editor.getSnapshot();
    const token = editor.beginOperation('create', owner.id);
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured })).toBe(false);
    editor.failOperation(token, { status: 400 });
    editor.writeCoordinator.syncEnvironment({ id: 'other' }, false, 'editor');
    editor.clearPrivate();
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured })).toBe(false);
    expect(editor.getSnapshot().fields.title).toBe('');
  });
  it('does not execute an interrupted first Save while restoring its server intent', async () => {
    const intent = { id: 'c'.repeat(64), requestId: 'request', kind: 'create', state: 'attempted',
      fields: invitationFields(event), expectedEventTag: null };
    const item = copy({ saveIntent: intent, manualBaseline: null });
    const test = loader(item);
    test.api.reconcileSave.mockResolvedValue(envelope({ recovery: item, event: null, state: 'uncertain' }));
    const result = await test.run(true);
    expect(test.api.reconcileSave.mock.calls[0][1].resolution).toBeUndefined();
    const editor = store();
    expect(editor.restoreProgress({ ...result, ownerId: owner.id, captured: editor.getSnapshot() })).toBe(true);
    expect(editor.getSnapshot().operation.uncertain.intent).toEqual(intent);
    expect(editor.getSnapshot().operation.acknowledged.event).toBeUndefined();
  });
});
