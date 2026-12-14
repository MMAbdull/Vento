import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, transport } from '../../api/request';
import { createDraftRecoveryApi } from '../../api/draftRecoveryApi';
import { draftProtocolMock } from '../../testSupport/draftProtocolMock';
import { eventFixture } from '../../testSupport/eventFixture';
import { invitationFields } from './guestDraftStorage';
import { createEditorStore } from './editorStore';
import { saveEditorDraft } from './editorSaveWorkflow';
import { recoverWorkingCopy } from './editorRecovery';

afterEach(() => { vi.unstubAllGlobals(); transport.reset(); });

function setup() {
  const store = createEditorStore();
  const owner = { id: 'owner-a' };
  const writes = store.writeCoordinator;
  writes.syncEnvironment(owner, false, 'editor');
  store.bindAccount(owner.id);
  for (const [name, value] of Object.entries(invitationFields(eventFixture()))) store.editField(name, value);
  let event;
  let fault;
  const dispatch = vi.fn(async (url, options) => {
    event = eventFixture({ ...event, ...JSON.parse(options.body) }, event ? Number(event.writeRevision) + 1 : 0);
    return { ok: true, status: 200, json: async () => ({ data: event }) };
  });
  const protocol = draftProtocolMock({ owner: () => owner.id, eventId: eventFixture()._id, dispatch, getEvent: () => event });
  const client = { request: vi.fn(async (url, options = {}) => {
    const command = { ...options, body: options.body ? JSON.stringify(options.body) : undefined };
    if (fault) await fault(url, command, 'before');
    const response = await protocol.handle(url, command);
    if (fault) await fault(url, command, 'after');
    if (!response.ok) throw new ApiError('Conflict', { status: response.status, kind: 'http' });
    return response.json();
  }) };
  const api = createDraftRecoveryApi(client);
  async function save() {
    const workspace = store.getSnapshot();
    let token = writes.begin(workspace.ownership ? 'save' : 'create', owner.id, { uncertain: workspace.operation.uncertain });
    if (!token) return false;
    try {
      const result = await saveEditorDraft({ api, writes, workspace, token,
        previous: workspace.operation.uncertain ?? workspace.operation.saveCommand, onPhase: next => { token = next; } });
      return store.confirmSave(result.event, owner.id, workspace, result.token);
    } catch (error) { writes.fail(token, error); return false; }
  }
  return { store, writes, api, client, protocol, dispatch, save, owner,
    fault: next => { fault = next; }, event: () => event,
    metadata() {
      event = eventFixture({ ...event }, Number(event.writeRevision) + 1);
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: event }) })));
    },
    publish() {
      event = eventFixture({ ...event, publication: undefined, status: 'published', slug: 'stable-link' }, Number(event.writeRevision) + 1);
      store.confirmPublish(event, store.getSnapshot());
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: event }) })));
    } };
}

describe('M5-06 bounded durable Save sequencing', () => {
  it.each(['/save-intent', '/save'])('retains an authoritative lifecycle rejection from %s without replay or a false content conflict', async endpoint => {
    const test = setup();
    const rejected = Object.assign(new ApiError('Draft expired', { status: 409, kind: 'http' }), {
      code: 'LIFECYCLE_EXPIRED',
    });
    test.fault(async (url, options, phase) => {
      if (phase === 'before' && url.endsWith(endpoint)) {
        test.store.editField('message', 'Newer local fields remain');
        throw rejected;
      }
    });

    expect(await test.save()).toBe(false);
    expect(test.store.getSnapshot().operation.code).toBe('LIFECYCLE_EXPIRED');
    expect(test.store.getSnapshot().operation.review).toBeNull();
    expect(test.store.getSnapshot().fields.message).toBe('Newer local fields remain');
    expect(test.dispatch).not.toHaveBeenCalled();
    expect(test.client.request.mock.calls.filter(([url]) => url.endsWith(endpoint))).toHaveLength(1);
    expect(Boolean(test.protocol.getCopy().saveIntent)).toBe(endpoint === '/save');
  });

  it('retains lifecycle admission rejection during bounded reconciliation of a lost first Save', async () => {
    const test = setup();
    let attempts = 0;
    test.fault(async (url, options, phase) => {
      if (phase !== 'before' || !url.endsWith('/save')) return;
      attempts += 1;
      if (attempts === 1) throw new ApiError('Response interrupted');
      throw Object.assign(new ApiError('Draft expired', { status: 409, kind: 'http' }), { code: 'LIFECYCLE_EXPIRED' });
    });

    expect(await test.save()).toBe(false);
    expect(attempts).toBe(2);
    expect(test.store.getSnapshot().operation.code).toBe('LIFECYCLE_EXPIRED');
    expect(test.protocol.getCopy().saveIntent).toBeTruthy();
    expect(test.dispatch).not.toHaveBeenCalled();
  });

  it('safely aligns a metadata-only Event revision during one explicit Save without losing newer local edits', async () => {
    const test = setup();
    expect(await test.save()).toBe(true);
    test.metadata();
    test.store.editField('title', 'Captured current fields');
    let conflicted = false;
    test.fault(async (url, options, phase) => {
      if (!conflicted && phase === 'before' && url.endsWith('/save-intent')) {
        conflicted = true;
        test.store.editField('message', 'Newer local message');
        throw new ApiError('Lifecycle revision changed', { status: 409, kind: 'http' });
      }
    });
    expect(await test.save()).toBe(true);
    expect(conflicted).toBe(true);
    expect(test.event().title).toBe('Captured current fields');
    expect(test.store.getSnapshot().fields.message).toBe('Newer local message');
    expect(test.protocol.eventWrites.map(([, options]) => options.method)).toEqual(['POST', 'PUT']);
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
  });
  it('confirms only the captured sequence, preserves newer fields and binds the reserved identity', async () => {
    const test = setup();
    test.fault(async (url, options, phase) => {
      if (url.endsWith('/save') && phase === 'after') test.store.editField('title', 'Newer edit');
    });
    expect(await test.save()).toBe(true);
    expect(test.store.getSnapshot().fields.title).toBe('Newer edit');
    expect(test.store.getSnapshot().confirmedSaved.fields.title).toBe('Submitted title');
    expect(test.store.getSnapshot().ownership.eventId).toBe(test.protocol.getCopy().eventId);
    expect(test.dispatch).toHaveBeenCalledTimes(1);
    expect(test.store.getSnapshot().operation.recovery.id).toBe(test.protocol.getCopy().id);
  });

  it('repairs a lost committed response without repeating the Event write', async () => {
    const test = setup();
    let lost = false;
    test.fault(async (url, options, phase) => {
      if (!lost && url.endsWith('/save') && phase === 'after') { lost = true; throw new ApiError('lost'); }
    });
    expect(await test.save()).toBe(true);
    expect(test.dispatch).toHaveBeenCalledTimes(1);
    expect(test.client.request.mock.calls.some(([url]) => url.endsWith('/reconcile-save'))).toBe(true);
  });

  it('one later customer Save completes interrupted first creation and saves newer captured fields without duplicates', async () => {
    const test = setup();
    let offline = false;
    test.fault(async (url, options, phase) => {
      if (offline) throw new ApiError('offline');
      if (url.endsWith('/save') && phase === 'before') {
        test.protocol.change({ saveIntent: { ...test.protocol.getCopy().saveIntent, state: 'attempted' } });
        offline = true;
        throw new ApiError('interrupted before insert');
      }
    });
    expect(await test.save()).toBe(false);
    const reservedId = test.protocol.getCopy().eventId;
    expect(test.event()).toBeUndefined();
    test.store.editField('title', 'Newer requested Save');
    test.fault(null);
    expect(await test.save()).toBe(true);
    expect(test.event()._id).toBe(reservedId);
    expect(test.event().title).toBe('Newer requested Save');
    expect(test.protocol.eventWrites.map(([, options]) => options.method)).toEqual(['POST', 'PUT']);
    expect(test.store.getSnapshot().confirmedSaved.fields.title).toBe('Newer requested Save');
  });

  it('does not adopt a foreign pending intent or accept a forged acknowledgement', async () => {
    const test = setup();
    test.fault(async (url, options, phase) => {
      if (url.endsWith('/save') && phase === 'after') {
        test.protocol.change({ lastSave: { ...test.protocol.getCopy().lastSave, requestId: crypto.randomUUID() } });
        throw new ApiError('lost');
      }
    });
    expect(await test.save()).toBe(false);
    expect(test.store.getSnapshot().ownership).toBeNull();
    expect(test.store.getSnapshot().operation.uncertain).toBeTruthy();
  });

  it('ignores authoritative completion after account switching', async () => {
    const test = setup();
    test.fault(async (url, options, phase) => {
      if (url.endsWith('/save') && phase === 'after') test.writes.syncEnvironment({ id: 'owner-b' }, false, 'editor');
    });
    expect(await test.save()).toBe(false);
    expect(test.store.getSnapshot().ownership).toBeNull();
    expect(test.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(['before', 'after'])('continues one Save after lost baseline alignment (%s commit), without replaying Event content', async timing => {
    const test = setup();
    expect(await test.save()).toBe(true);
    test.publish();
    test.store.editField('title', 'New private version');
    let interrupted = false;
    test.fault(async (url, options, phase) => {
      if (!interrupted && url.endsWith('/reconcile-save') && phase === timing
          && JSON.parse(options.body).intentId === null) {
        interrupted = true;
        throw new ApiError('lost metadata acknowledgement');
      }
    });
    expect(await test.save()).toBe(true);
    expect(interrupted).toBe(true);
    expect(test.event().title).toBe('New private version');
    expect(test.protocol.eventWrites.map(([, options]) => options.method)).toEqual(['POST', 'PUT']);
    expect(test.client.request.mock.calls.filter(([url]) => url.endsWith('/revision-fence'))).toHaveLength(timing === 'before' ? 1 : 0);
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
  });

  it('fences a lost reservation even when an older completed receipt exists, then saves newer fields once', async () => {
    const test = setup();
    expect(await test.save()).toBe(true);
    test.store.editField('title', 'Interrupted request B');
    let offline = false;
    let delayedBody;
    test.fault(async (url, options, phase) => {
      if (offline) throw new ApiError('offline');
      if (url.endsWith('/save-intent') && phase === 'before') {
        delayedBody = JSON.parse(options.body);
        offline = true;
        throw new ApiError('lost reservation');
      }
    });
    expect(await test.save()).toBe(false);
    test.store.editField('title', 'Current request C');
    test.fault(null);
    expect(await test.save()).toBe(true);
    expect(test.client.request.mock.calls.filter(([url]) => url.endsWith('/revision-fence'))).toHaveLength(1);
    expect(test.event().title).toBe('Current request C');
    await expect(test.api.reserveSave(test.protocol.getCopy().id, delayedBody)).rejects.toMatchObject({ status: 409 });
    expect(test.dispatch).toHaveBeenCalledTimes(2);
    expect(test.store.getSnapshot().operation.uncertain).toBeNull();
  });

  it('continues one Save after a metadata-only reservation race, with one Event write', async () => {
    const test = setup();
    let advanced = false;
    test.fault(async (url, options, phase) => {
      if (!advanced && url.endsWith('/save-intent') && phase === 'before') {
        advanced = true; test.protocol.change();
      }
    });
    expect(await test.save()).toBe(true);
    expect(test.dispatch).toHaveBeenCalledTimes(1);
    expect(test.client.request.mock.calls.filter(([url]) => url.endsWith('/save-intent'))).toHaveLength(2);
    expect(test.store.getSnapshot().operation.review).toBeUndefined();
  });

  it('executes its verified still-reserved intent after a working-copy precondition rejection', async () => {
    const test = setup();
    let advanced = false;
    test.fault(async (url, options, phase) => {
      if (!advanced && url.endsWith('/save') && phase === 'before') {
        advanced = true;
        test.protocol.change({ fields: { ...test.protocol.getCopy().fields, title: 'Newer server progress' } });
        test.store.editField('title', 'Newer local progress');
      }
    });
    expect(await test.save()).toBe(true);
    expect(test.dispatch).toHaveBeenCalledTimes(1);
    expect(test.event().title).toBe('Submitted title');
    expect(test.protocol.getCopy().fields.title).toBe('Newer server progress');
    expect(test.store.getSnapshot().fields.title).toBe('Newer local progress');
  });

  it('does not overwrite genuinely different progress found during a rejected reservation', async () => {
    const test = setup();
    test.fault(async (url, options, phase) => {
      if (url.endsWith('/save-intent') && phase === 'before') {
        test.protocol.change({ fields: { ...test.protocol.getCopy().fields, title: 'Different server progress' } });
      }
    });
    expect(await test.save()).toBe(false);
    expect(test.dispatch).not.toHaveBeenCalled();
    expect(test.store.getSnapshot().fields.title).toBe('Submitted title');
    expect(test.store.getSnapshot().operation.review.copy.fields.title).toBe('Different server progress');
  });

  it('bounds repeated metadata races without misreporting a content conflict or Save success', async () => {
    const test = setup();
    test.fault(async (url, options, phase) => {
      if (url.endsWith('/save-intent') && phase === 'before') test.protocol.change();
    });
    expect(await test.save()).toBe(false);
    expect(test.dispatch).not.toHaveBeenCalled();
    expect(test.client.request.mock.calls.filter(([url]) => url.endsWith('/save-intent'))).toHaveLength(2);
    expect(test.store.getSnapshot().operation.uncertain).toBeTruthy();
    expect(test.store.getSnapshot().operation.status).toBe('uncertain');
    expect(test.store.getSnapshot().ownership).toBeNull();
  });
});

describe('working-copy recovery has a separate barrier', () => {
  const id = 'a'.repeat(64);
  const tag = revision => `dr1:${id}:${revision}:${'b'.repeat(64)}`;
  const fields = invitationFields(eventFixture());
  const token = { workingCopyId: id, expectedTag: tag(1), fields,
    baseFingerprint: JSON.stringify({ ...fields, title: 'Baseline' }) };
  const copy = revision => ({ id, eventId: eventFixture()._id, fields, writeRevision: String(revision), contentTag: tag(revision), saveIntent: null });

  it('acknowledges matching advanced content without a fence or replay', async () => {
    const api = { read: vi.fn(async () => ({ data: copy(2) })), fence: vi.fn() };
    expect((await recoverWorkingCopy(api, token, () => {})).committed).toBe(true);
    expect(api.fence).not.toHaveBeenCalled();
  });
  it('fences an unchanged version, preserving all other server state', async () => {
    const api = { read: async () => ({ data: copy(1) }), fence: vi.fn(async () => ({ data: copy(2) })) };
    expect((await recoverWorkingCopy(api, token, () => {})).committed).toBe(false);
    expect(api.fence).toHaveBeenCalledTimes(1);
  });
  it('rejects changed content and false metadata-only acknowledgements', async () => {
    const api = { read: async () => ({ data: { ...copy(2), fields: { ...fields, title: 'Other tab' } } }), fence: vi.fn() };
    await expect(recoverWorkingCopy(api, token, () => {})).rejects.toMatchObject({ status: 409 });
    api.read = async () => ({ data: copy(1) });
    api.fence = async () => ({ data: { ...copy(2), updatedAt: 'changed' } });
    await expect(recoverWorkingCopy(api, token, () => {})).rejects.toMatchObject({ kind: 'protocol' });
  });
  it('pauses for another pending Save without inventing a content conflict or consuming its intent', async () => {
    const api = { read: vi.fn(async () => ({ data: { ...copy(2), saveIntent: { id: 'c'.repeat(64) } } })), fence: vi.fn() };
    await expect(recoverWorkingCopy(api, token, () => {})).rejects.toMatchObject({ kind: 'protocol', status: 0,
      message: 'Another Save is still being checked. Keep your edits here and check saved progress again.' });
    expect(api.read).toHaveBeenCalledExactlyOnceWith(id, { timeoutMs: 15000 });
    expect(api.fence).not.toHaveBeenCalled();
  });
});
