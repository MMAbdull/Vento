import { describe, expect, it, vi } from 'vitest';
import { createDraftRecoveryApi } from './draftRecoveryApi';
import { ApiError } from './request';
import { emptyFields } from '../features/invitation-editor/guestDraftStorage';
import { eventFixture } from '../testSupport/eventFixture';

const id = 'a'.repeat(64);
const event = eventFixture();
const tag = `dr1:${id}:0:${'b'.repeat(64)}`;
const copy = () => ({
  id, eventId: event._id, scopeKind: 'new', schemaVersion: 1, fields: emptyFields(),
  manualBaseline: null, saveIntent: null, writeRevision: '0', contentTag: tag,
  createdAt: '2026-12-05T12:00:00.000Z', updatedAt: '2026-12-05T12:00:00.000Z',
});
const setup = data => {
  const request = vi.fn().mockResolvedValue({ success: true, data });
  return { request, api: createDraftRecoveryApi({ request }) };
};

describe('authenticated working-copy and durable Save API adapter', () => {
  it('opens explicit new/existing scopes and sends no implicit follow-up request', async () => {
    const { api, request } = setup(copy());
    await api.openNew('synthetic-workspace-key');
    expect(request).toHaveBeenLastCalledWith('/api/draft-recovery/open', expect.objectContaining({
      method: 'POST', protected: true, csrf: true, body: { workspaceKey: 'synthetic-workspace-key' },
    }));
    await api.openEvent(event._id);
    expect(request).toHaveBeenLastCalledWith('/api/draft-recovery/open', expect.objectContaining({ body: { eventId: event._id } }));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads without CSRF and whitelists authenticated updates without Event publication', async () => {
    const { api, request } = setup(copy());
    await api.read(id);
    expect(request).toHaveBeenLastCalledWith(`/api/draft-recovery/${id}`, expect.objectContaining({ method: 'GET', protected: true, csrf: false }));
    await api.update(id, { ...emptyFields(), title: 'Private', owner: 'excluded', password: 'excluded' }, tag);
    expect(request.mock.calls[1][1].body).toEqual({ fields: { ...emptyFields(), title: 'Private' }, expectedContentTag: tag });
    await api.fence(id, tag);
    expect(request).toHaveBeenLastCalledWith(`/api/draft-recovery/${id}/revision-fence`, expect.objectContaining({ method: 'POST', csrf: true, body: { expectedContentTag: tag } }));
  });

  it.each(['reserved', 'attempted', 'saved', 'uncertain', 'conflict', 'superseded', 'baseline-accepted'])('returns the explicit %s protocol state without replay', async state => {
    const { api, request } = setup({ state, recovery: copy(), event });
    const result = await api.executeSave(id, { intentId: 'c'.repeat(64), expectedContentTag: tag });
    expect(result.data.state).toBe(state);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].body).not.toHaveProperty('continueFirstCreate');
  });

  it('uses exact reservation, explicit continuation and reconciliation contracts', async () => {
    const { api, request } = setup({ state: 'reserved', recovery: copy(), event: null });
    await api.reserveSave(id, { requestId: 'request', fields: { ...emptyFields(), secret: 'excluded' }, expectedContentTag: tag, expectedEventTag: null });
    expect(request).toHaveBeenLastCalledWith(`/api/draft-recovery/${id}/save-intent`, expect.objectContaining({ body: {
      requestId: 'request', fields: emptyFields(), expectedContentTag: tag, expectedEventTag: null,
    } }));
    await api.executeSave(id, { intentId: 'intent', expectedContentTag: tag, continueFirstCreate: true });
    expect(request.mock.calls[1][1].body).toEqual({ intentId: 'intent', expectedContentTag: tag, continueFirstCreate: true });
    await api.reconcileSave(id, { intentId: 'intent', expectedContentTag: tag, resolution: 'accept-current', expectedEventTag: event.contentTag });
    expect(request).toHaveBeenLastCalledWith(`/api/draft-recovery/${id}/reconcile-save`, expect.objectContaining({ body: {
      intentId: 'intent', expectedContentTag: tag, resolution: 'accept-current', expectedEventTag: event.contentTag,
    } }));
  });

  it('passes opt-in cancellation/deadlines through the existing request client', async () => {
    const { api, request } = setup(copy());
    const signal = new AbortController().signal;
    await api.read(id, { signal, timeoutMs: 5000 });
    expect(request.mock.calls[0][1]).toMatchObject({ signal, timeoutMs: 5000 });
  });

  it.each([
    { id: 'wrong' }, { eventId: 'wrong' }, { writeRevision: 0 }, { writeRevision: '1' },
    { contentTag: `dr1:${id}:9223372036854775808:${'b'.repeat(64)}`, writeRevision: '9223372036854775808' },
    { fields: { title: 'incomplete' } }, { schemaVersion: 2 }, { createdAt: 'invalid' },
    { manualBaseline: {} }, { saveIntent: {} },
  ])('rejects an unverifiable working-copy response: %j', changed => {
    const { api } = setup({ ...copy(), ...changed });
    return expect(api.read(id)).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('rejects wrong identities and mismatched Event receipts', async () => {
    const { api } = setup(copy());
    await expect(api.read('d'.repeat(64))).rejects.toMatchObject({ kind: 'protocol' });
    await expect(api.openEvent('1'.repeat(24))).rejects.toMatchObject({ kind: 'protocol' });
    const mismatch = setup({ state: 'saved', recovery: copy(), event: eventFixture({ _id: '1'.repeat(24) }) });
    await expect(mismatch.api.executeSave(id, {})).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('keeps HTTP conflict/authentication errors intact and never retries', async () => {
    const { api, request } = setup(copy());
    const error = new ApiError('Conflict', { status: 409, kind: 'http' });
    request.mockRejectedValue(error);
    await expect(api.update(id, emptyFields(), tag)).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['saved', 'superseded', 'baseline-accepted'])('rejects %s without a verified Event', async state => {
    const { api } = setup({ state, recovery: copy(), event: null });
    await expect(api.executeSave(id, {})).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('validates owner list envelopes and encodes pagination', async () => {
    const { api, request } = setup({ items: [{ id, eventId: event._id, scopeKind: 'new', title: '' }], nextCursor: null });
    await api.list({ limit: 10, cursor: 'a+b' });
    expect(request).toHaveBeenLastCalledWith('/api/draft-recovery?limit=10&cursor=a%2Bb', { protected: true });
    request.mockResolvedValue({ success: true, data: { items: [{}], nextCursor: null } });
    await expect(api.list()).rejects.toMatchObject({ kind: 'protocol' });
  });
});
