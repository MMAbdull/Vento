import { eventFixture } from '../../testSupport/eventFixture';
import { draftProtocolMock } from '../../testSupport/draftProtocolMock';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import App from '../../App';
import AuthProvider from '../../auth/AuthProvider';
import { createAuthStore } from '../../auth/authStore';
import { createAuthApi } from '../../api/authApi';
import { transport } from '../../api/request';
import InvitationPreview from '../invitation-preview/InvitationPreview';
import PublicInvitation from '../../pages/PublicInvitation';
import { emptyFields, GUEST_DRAFT_KEY } from './guestDraftStorage';

const user = { id: 'customer-a', name: 'Customer A', email: 'a@example.test' };
const savedEvent = eventFixture({ _id: '0123456789abcdef01234567', owner: user.id, status: 'draft', title: 'Submitted title', eventType: 'wedding', date: '2027-04-02', time: '18:00', venue: 'Garden', theme: 'classic-rose', language: 'en' });
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const subscriptions = [];

beforeEach(() => {
  sessionStorage.clear();
  transport.reset();
  const subscribe = transport.subscribe;
  vi.spyOn(transport, 'subscribe').mockImplementation(listener => {
    const unsubscribe = subscribe(listener);
    subscriptions.push(unsubscribe);
    return unsubscribe;
  });
});

afterEach(() => {
  cleanup();
  subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  transport.reset();
});

function setup({ authenticated = false, save } = {}) {
  const handle = async (url, options) => {
    if (url.endsWith('/me')) return authenticated ? response({ user, csrfToken: 'session' }) : response({}, 401);
    if (url.endsWith('/csrf')) return response({ csrfToken: 'bootstrap' });
    if (url.endsWith('/login') || url.endsWith('/register')) return response({ user, csrfToken: 'rotated' });
    if (url.endsWith('/logout')) return response({ success: true });
    if (url.includes('/api/events')) return save ? save(options) : response({ data: savedEvent }, 201);
    throw new Error('Unexpected test request');
  };
  const protocol = draftProtocolMock({ owner: () => user.id, eventId: savedEvent._id, dispatch: handle });
  const fetcher = vi.fn(async (url, options) => await protocol.handle(url, options) ?? handle(url, options));
  fetcher.eventWrites = protocol.eventWrites;
  vi.stubGlobal('fetch', fetcher);
  const store = createAuthStore(createAuthApi(transport), transport);
  const view = render(
    <StrictMode><MemoryRouter><AuthProvider store={store}><App /></AuthProvider></MemoryRouter></StrictMode>,
  );
  return { ...view, fetcher, store };
}

async function ready(store) {
  await waitFor(() => expect(store.getSnapshot().initialLoading).toBe(false));
}

function fillInvitation() {
  for (const [label, value] of [['Event Type', 'wedding'], ['Event Title', 'Submitted title'], ['Date', '2027-04-02'], ['Time', '18:00'], ['Venue', 'Garden']]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
}

function eventCalls(fetcher) {
  return [...fetcher.mock.calls.filter(([url, options]) => url.includes('/api/events') && options.method !== 'GET'), ...fetcher.eventWrites];
}

function loginInDialog() {
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('Email'), { target: { value: user.email } });
  fireEvent.change(dialog.getByLabelText('Password'), { target: { value: 'test-password-only' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
}

describe('M3 guest editor and pure preview', () => {
  it('previews incomplete guest fields immediately without event, RSVP or owner calls', async () => {
    const { store, fetcher } = setup();
    await ready(store);
    const preview = within(screen.getByRole('region', { name: 'Invitation preview' }));
    expect(preview.getByText('Your invitation title')).toBeTruthy();
    expect(preview.getByText('Choose a date')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Live guest title' } });
    expect(preview.getByText('Live guest title')).toBeTruthy();
    expect(screen.queryByText(/Invalid Date/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Publish Event' })).toBeNull();
    expect(screen.queryByText('RSVP Responses')).toBeNull();
    expect(screen.queryByRole('link', { name: /manage/i })).toBeNull();
    expect(eventCalls(fetcher)).toHaveLength(0);
  });

  it('pure preview renders invalid dates as placeholders, safe text and Arabic direction without fetch', () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const fields = { ...emptyFields(), date: '2027-02-31', title: '<script>unsafe()</script>', language: 'ar' };
    render(<InvitationPreview fields={fields} />);
    expect(screen.getByText('<script>unsafe()</script>')).toBeTruthy();
    expect(screen.getByText('اختر التاريخ')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Invitation preview' }).getAttribute('dir')).toBe('rtl');
    expect(document.querySelector('script')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('published guest invitation keeps public RSVP separate from the unsaved editor', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ data: { ...savedEvent, status: 'published' } }));
    vi.stubGlobal('fetch', fetcher);
    render(
      <MemoryRouter initialEntries={['/invite/wedding/public']}>
        <Routes><Route path="/invite/:eventType/:slug" element={<PublicInvitation />} /></Routes>
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { name: 'RSVP' });
    expect(screen.queryByRole('region', { name: 'Invitation editor' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Publish Event' })).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toContain('/api/events/slug/public');
  });

  it('loses temporary guest fields across a new application mount', async () => {
    const first = setup();
    await ready(first.store);
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Recovered guest' } });
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'ar' } });
    first.unmount();
    const second = setup();
    await ready(second.store);
    expect(screen.getByLabelText('Event Title').value).toBe('');
    expect(screen.getByRole('region', { name: 'Invitation preview' }).getAttribute('dir')).toBe('ltr');
    expect(eventCalls(second.fetcher)).toHaveLength(0);
  });

  it('Strict Mode ignores legacy recovery and never writes/removes it', async () => {
    sessionStorage.setItem(GUEST_DRAFT_KEY, JSON.stringify({ version: 1, fields: { ...emptyFields(), title: 'Recovered' } }));
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const { store } = setup();
    await ready(store);
    expect(screen.getByLabelText('Event Title').value).toBe('');
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each(['broken JSON', JSON.stringify({ version: 99, fields: emptyFields() })])('invalid/unsupported storage keeps the editor usable: %s', async raw => {
    sessionStorage.setItem(GUEST_DRAFT_KEY, raw);
    const { store } = setup();
    await ready(store);
    expect(screen.getByLabelText('Event Title').value).toBe('');
    expect(screen.getByText(/Guest designs are temporary/)).toBeTruthy();
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBe(raw);
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Replacement guest' } });
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBe(raw);
  });

  it('denied storage access preserves in-memory editing and preview', async () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    const { store } = setup();
    await ready(store);
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Memory only' } });
    expect(screen.getByLabelText('Event Title').value).toBe('Memory only');
    expect(screen.getByRole('heading', { name: 'Memory only' })).toBeTruthy();
    expect(screen.getByText(/Guest designs are temporary/)).toBeTruthy();
  });

  it('quota errors preserve newer in-memory fields', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError'); });
    const { store } = setup();
    await ready(store);
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Kept despite quota' } });
    expect(screen.getByRole('heading', { name: 'Kept despite quota' })).toBeTruthy();
    expect(screen.getByText(/Guest designs are temporary/)).toBeTruthy();
  });

  it.each(['Log in', 'Sign up'])('optional %s opens a dismissible modal over the exact same editor', async label => {
    const { store, fetcher } = setup();
    await ready(store);
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Uninterrupted design' } });
    fireEvent.click(screen.getByRole('link', { name: label }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByLabelText('Event Title').value).toBe('Uninterrupted design');
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.getByLabelText('Event Title').value).toBe('Uninterrupted design');
    expect(eventCalls(fetcher)).toHaveLength(0);
  });

  it('authentication preserves in-memory design without browser persistence or Save replay', async () => {
    const { store, fetcher } = setup();
    await ready(store);
    fillInvitation();
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    loginInDialog();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByLabelText('Event Title').value).toBe('Submitted title');
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(eventCalls(fetcher)).toHaveLength(0);
  });
});

describe('M3 explicit ownership transition', () => {
  it('keeps newer edits in memory through first save without browser persistence', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { store, fetcher } = setup({ authenticated: true, save: () => pending });
    await ready(store);
    fillInvitation();
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    await waitFor(() => expect(eventCalls(fetcher)).toHaveLength(1));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Newer title' } });
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBeNull();
    await act(async () => finish(response({ data: savedEvent }, 201)));
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeTruthy();
    expect(screen.getByLabelText('Event Title').value).toBe('Newer title');
    expect(screen.getByRole('heading', { name: 'Newer title' })).toBeTruthy();
    expect(remove).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBeNull();
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Private venue' } });
    expect(writes).not.toHaveBeenCalled();
    expect(eventCalls(fetcher)).toHaveLength(1);
    expect(screen.getByText(/You have unsaved changes/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(eventCalls(fetcher)).toHaveLength(2));
    expect(JSON.parse(eventCalls(fetcher)[1][1].body)).toMatchObject({ title: 'Newer title', venue: 'Private venue' });
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([400, 503, 'network', 'malformed', 'false-envelope'])('failed/ambiguous save (%s) retains fields after bounded verification without browser persistence', async failure => {
    const { store, fetcher } = setup({ authenticated: true, save: () => {
      if (failure === 'network') throw new TypeError('offline');
      if (failure === 'malformed') return response({ data: {} });
      if (failure === 'false-envelope') return response({ success: false, data: savedEvent });
      return response({ message: 'Rejected' }, failure);
    } });
    await ready(store);
    fillInvitation();
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    if (failure !== 400) await screen.findByRole('button', { name: 'Check saved progress' });
    else await screen.findByText('Rejected');
    expect(screen.getByRole('button', { name: 'Create Event' }).disabled).toBe(false);
    expect(screen.getByLabelText('Event Title').value).toBe('Submitted title');
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(eventCalls(fetcher)).toHaveLength(failure === 400 ? 1 : 2);
  });

  it('a later storage record never overwrites the current guest workspace during auth transitions', async () => {
    const { store } = setup();
    await ready(store);
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Current design' } });
    sessionStorage.setItem(GUEST_DRAFT_KEY, JSON.stringify({ version: 1, fields: { ...emptyFields(), title: 'Stale stored design' } }));
    fireEvent.click(screen.getByRole('link', { name: 'Log in' }));
    loginInDialog();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByLabelText('Event Title').value).toBe('Current design');
  });
});
