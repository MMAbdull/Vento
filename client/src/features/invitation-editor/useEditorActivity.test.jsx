import { StrictMode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '../../auth/AuthContext';
import EditorProvider from './EditorProvider';
import { createEditorStore } from './editorStore';
import { useEditorActivity } from './useEditorActivity';
import { useEditorAutosave } from './useEditorAutosave';
import { emptyFields } from './guestDraftStorage';
import { useDraftLocator } from './useDraftLocator';

const owner = { id: 'owner-a' };
const id = 'a'.repeat(64);
const tag = n => `dr1:${id}:${n}:${'b'.repeat(64)}`;
const advance = ms => act(() => vi.advanceTimersByTimeAsync(ms));
function Probe({ api }) { useEditorAutosave(api); useEditorActivity(api); useDraftLocator(); return null; }
function setup(user = owner) {
  const store = createEditorStore();
  let copy = { id, ownerId: owner.id, eventId: '1'.repeat(24), scopeKind: 'new', saveIntent: null,
    fields: emptyFields(), contentTag: tag(0), writeRevision: '0', lastMeaningfulActivityAt: null };
  function change(patch) {
    const n = Number(copy.writeRevision) + 1;
    copy = { ...copy, ...patch, contentTag: tag(n), writeRevision: String(n) };
    return { success: true, data: copy };
  }
  const api = { openNew: vi.fn(async () => ({ success: true, data: copy })),
    update: vi.fn(async (key, fields) => change({ fields })),
    activity: vi.fn(async () => change({ lastMeaningfulActivityAt: new Date().toISOString() })) };
  const activity = vi.fn(async () => ({}));
  const view = render(<StrictMode><MemoryRouter><AuthContext.Provider value={{ user, authenticated: Boolean(user),
    pending: null, initialLoading: false, activity }}><EditorProvider store={store}><Probe api={api} /></EditorProvider>
  </AuthContext.Provider></MemoryRouter></StrictMode>);
  return { ...view, store, api, activity, edit: value => act(() => store.editField('title', value)) };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('foreground editing activity', () => {
  it('never renews on mounting, page loading, idle time or visibility changes', async () => {
    const test = setup();
    await advance(120000);
    document.dispatchEvent(new Event('visibilitychange'));
    await advance(120000);
    expect(test.activity).not.toHaveBeenCalled();
    expect(test.api.activity).not.toHaveBeenCalled();
    expect(test.api.openNew).not.toHaveBeenCalled();
  });
  it('records an actual edit only after acknowledgement and throttles metadata for one minute', async () => {
    const test = setup();
    test.edit('First');
    expect(test.activity).toHaveBeenCalledTimes(1);
    expect(test.api.activity).not.toHaveBeenCalled();
    await advance(1000);
    expect(test.api.activity).toHaveBeenCalledTimes(1);
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
    expect(test.store.getSnapshot().operation.acknowledged['working-copy']).toBe(1);
    test.edit('Second'); await advance(1000);
    expect(test.api.activity).toHaveBeenCalledTimes(1);
    await advance(60000);
    expect(test.api.activity).toHaveBeenCalledTimes(1);
    test.edit('Third'); await advance(1000);
    expect(test.api.activity).toHaveBeenCalledTimes(2);
    expect(test.store.getSnapshot().fields.title).toBe('Third');
  });
  it('does not record guest or hidden-page edits', async () => {
    const test = setup(null);
    test.edit('Guest'); await advance(5000);
    expect(test.activity).not.toHaveBeenCalled();
    expect(test.api.activity).not.toHaveBeenCalled();
  });
  it('does not count edits in a hidden authenticated editor as foreground activity', async () => {
    const test = setup();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    test.edit('Hidden edit'); await advance(6000);
    expect(test.activity).not.toHaveBeenCalled();
    expect(test.api.activity).not.toHaveBeenCalled();
  });
  it('does not renew or mark activity merely because server progress is restored', async () => {
    const test = setup();
    const copy = { id, ownerId: owner.id, eventId: '1'.repeat(24), fields: { ...emptyFields(), title: 'Restored' },
      manualBaseline: null, saveIntent: null, contentTag: tag(4), writeRevision: '4' };
    act(() => test.store.restoreProgress({ event: null, copy, ownerId: owner.id, captured: test.store.getSnapshot() }));
    await advance(120000);
    expect(test.activity).not.toHaveBeenCalled();
    expect(test.api.activity).not.toHaveBeenCalled();
    expect(test.api.update).not.toHaveBeenCalled();
  });
  it('leaves an unacknowledged edit unsignalled at the metadata endpoint', async () => {
    const test = setup();
    test.api.update.mockImplementation(() => new Promise(() => {}));
    test.edit('Not confirmed'); await advance(6000);
    expect(test.api.activity).not.toHaveBeenCalled();
    expect(test.store.getSnapshot().fields.title).toBe('Not confirmed');
  });
});
