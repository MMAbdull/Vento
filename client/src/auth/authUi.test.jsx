import { eventFixture } from '../testSupport/eventFixture';
import { draftProtocolMock } from '../testSupport/draftProtocolMock';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import App from '../App';
import AuthProvider from './AuthProvider';
import { createAuthStore } from './authStore';
import { createAuthApi } from '../api/authApi';
import { transport } from '../api/request';
import { safeReturnTo } from './authUi';

const customer = { id: 'owner-a', name: 'Customer A', email: 'a@example.test' };
const eventId = '0123456789abcdef01234567';
const invitation = eventFixture({ _id: eventId, eventType: 'wedding', title: 'Private saved invitation', date: '2027-04-02', time: '18:00', venue: 'Garden', language: 'en', theme: 'classic-rose', status: 'draft' });
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { resolve, promise }; };
const unsubscriptions = [];
beforeEach(() => {
  sessionStorage.clear();
  transport.reset();
  const subscribe = transport.subscribe;
  vi.spyOn(transport, 'subscribe').mockImplementation(fn => { const unsubscribe = subscribe(fn); unsubscriptions.push(unsubscribe); return unsubscribe; });
});
afterEach(() => { cleanup(); unsubscriptions.splice(0).forEach(fn => fn()); vi.restoreAllMocks(); vi.unstubAllGlobals(); transport.reset(); });

function RouteProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output data-testid="route">{location.pathname}</output>
    <button onClick={() => navigate(-1)}>Browser Back</button>
    <button onClick={() => navigate('/login')}>Visit login page</button>
    <button onClick={() => navigate('/signup')}>Visit signup page</button>
  </>;
}
function setup({ initial = '/', user = null, handlers = {} } = {}) {
  const server = { user };
  const handle = async (url, options) => {
    const path = new URL(url, 'http://test.local').pathname;
    const handler = handlers[`${options.method} ${path}`];
    if (handler) return handler(options, server);
    if (path === '/api/auth/me') return server.user ? response({ user: server.user, csrfToken: 'session' }) : response({}, 401);
    if (path === '/api/auth/csrf') return response({ csrfToken: 'bootstrap' });
    if (path === '/api/auth/login' || path === '/api/auth/register') { server.user = customer; return response({ user: customer, csrfToken: 'rotated' }); }
    if (path === '/api/auth/logout') { server.user = null; return response({ success: true }); }
    if (path.endsWith('/rsvps')) return response({ data: [] });
    if (path === '/api/events' && options.method === 'POST') return response({ data: { ...invitation, ...JSON.parse(options.body) } }, 201);
    if (path.endsWith('/publish')) return response({ data: { ...invitation, status: 'published' } });
    if (path === `/api/events/${eventId}`) return response({ data: invitation });
    throw new Error(`Unmocked request: ${options.method} ${path}`);
  };
  const protocol = draftProtocolMock({ owner: () => customer.id, eventId, dispatch: handle, getEvent: () => invitation });
  const fetcher = vi.fn(async (url, options) => await protocol.handle(url, options) ?? handle(url, options));
  fetcher.eventWrites = protocol.eventWrites;
  vi.stubGlobal('fetch', fetcher);
  const store = createAuthStore(createAuthApi(transport), transport);
  const rendered = render(<StrictMode><MemoryRouter initialEntries={[initial]}><AuthProvider store={store}><App /><RouteProbe /></AuthProvider></MemoryRouter></StrictMode>);
  return { ...rendered, fetcher, store, server };
}
async function ready(store) { await waitFor(() => expect(store.getSnapshot().initialLoading).toBe(false)); }
function edit() {
  for (const [label, value] of [['Event Type', 'wedding'], ['Event Title', 'Guest edits'], ['Date', '2027-04-02'], ['Time', '18:00'], ['Venue', 'My garden'], [/Message/, 'Do not lose this text']]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
}
function assertEdits() {
  expect(screen.getByLabelText('Event Title').value).toBe('Guest edits');
  expect(screen.getByLabelText('Venue').value).toBe('My garden');
  expect(screen.getByLabelText(/Message/).value).toBe('Do not lose this text');
}
function fillAuth(container = screen, signup = false) {
  if (signup) fireEvent.change(container.getByLabelText('Name'), { target: { value: ' Customer A ' } });
  fireEvent.change(container.getByLabelText('Email'), { target: { value: ' a@example.test ' } });
  fireEvent.change(container.getByLabelText('Password'), { target: { value: 'test-password-only' } });
}
function authPosts(fetcher, endpoint = 'login') { return fetcher.mock.calls.filter(([url, options]) => url.includes(`/api/auth/${endpoint}`) && options.method === 'POST'); }
function eventWrites(fetcher) { return [...fetcher.mock.calls, ...fetcher.eventWrites].filter(([url, options]) => url.includes('/api/events') && ['POST', 'PUT'].includes(options.method)); }
async function openEditorModal(store) {
  await ready(store); edit();
  const trigger = screen.getByRole('button', { name: 'Create Event' });
  trigger.focus(); fireEvent.click(trigger);
  return { trigger, dialog: within(await screen.findByRole('dialog')) };
}

describe('M2 routes and authentication forms', () => {
  it('logs in through the dedicated page, returning safely with guest edits and no automatic save', async () => {
    const { store, fetcher } = setup();
    await ready(store); edit();
    fireEvent.click(screen.getByRole('button', { name: 'Visit login page' }));
    expect(screen.getByRole('heading', { name: 'Log in' })).toBe(document.activeElement);
    fillAuth(); fireEvent.click(screen.getByRole('button', { name: 'Log in', exact: true }));
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/'));
    assertEdits(); expect(screen.getByText('Customer A')).toBeTruthy();
    expect(eventWrites(fetcher)).toHaveLength(0);
    expect(authPosts(fetcher)[0][1]).toMatchObject({ credentials: 'include', headers: { 'X-CSRF-Token': 'bootstrap' } });
    expect(JSON.parse(authPosts(fetcher)[0][1].body)).toEqual({ email: customer.email, password: 'test-password-only' });
  });
  it('preserves fields when returning without signing in and when switching auth routes', async () => {
    const { store } = setup(); await ready(store); edit();
    fireEvent.click(screen.getByRole('button', { name: 'Visit signup page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Already have an account? Log in' }));
    expect(screen.getByTestId('route').textContent).toBe('/login');
    fireEvent.click(screen.getByRole('link', { name: 'Back to invitation' })); assertEdits();
    fireEvent.click(screen.getByRole('button', { name: 'Visit login page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Browser Back' })); assertEdits();
  });
  it('validates signup fields, focuses invalid input and then registers', async () => {
    const { store, fetcher } = setup({ initial: '/signup' }); await ready(store);
    fireEvent.click(screen.getByRole('button', { name: 'Sign up', exact: true }));
    expect(screen.getAllByText('This field is required.')).toHaveLength(3);
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));
    expect(screen.getByLabelText('Name').getAttribute('aria-invalid')).toBe('true');
    expect(authPosts(fetcher, 'register')).toHaveLength(0);
    fillAuth(screen, true); fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign up', exact: true }));
    expect(screen.getByText('Use at least 8 characters.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'test-password-only' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign up', exact: true }));
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/'));
    expect(JSON.parse(authPosts(fetcher, 'register')[0][1].body).name).toBe('Customer A');
  });
  it.each([[401, 'Invalid email or password', 'Check your email and password.'],
    [403, 'Account is not active', 'This account is inactive. Contact support before trying again.'],
    [403, 'CSRF validation failed', 'The security check failed. Please submit again; no action was retried.'],
    [503, '', 'Unable to contact Vento. Check your connection and try again.']])('presents login HTTP %s appropriately', async (status, message, expected) => {
    const { store } = setup({ initial: '/login', handlers: { 'POST /api/auth/login': () => response({ message }, status) } });
    await ready(store); fillAuth(); fireEvent.click(screen.getByRole('button', { name: 'Log in', exact: true }));
    await screen.findByText(expected); expect(screen.getByLabelText('Password').value).toBe('');
    expect(screen.getByTestId('route').textContent).toBe('/login');
  });
  it('offers login recovery when registration may have created the account before a session error', async () => {
    const { store, fetcher } = setup({ initial: '/signup', handlers: { 'POST /api/auth/register': () => response({}, 500) } });
    await ready(store); fillAuth(screen, true); fireEvent.click(screen.getByRole('button', { name: 'Sign up', exact: true }));
    await screen.findByText(/Your account may have been created/);
    expect(authPosts(fetcher, 'register')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Already have an account? Log in' }));
    expect(screen.getByTestId('route').textContent).toBe('/login');
  });
  it('does not submit twice while authentication is pending', async () => {
    const pending = deferred();
    const { store, fetcher } = setup({ initial: '/login', handlers: { 'POST /api/auth/login': () => pending.promise } });
    await ready(store); fillAuth(); const button = screen.getByRole('button', { name: 'Log in', exact: true });
    fireEvent.submit(button.closest('form')); fireEvent.submit(button.closest('form'));
    await waitFor(() => expect(authPosts(fetcher)).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Please wait…' }).disabled).toBe(true);
    await act(async () => pending.resolve(response({ user: customer, csrfToken: 'rotated' })));
    expect(authPosts(fetcher)).toHaveLength(1);
  });
  it.each(['https://evil.example', '//evil.example', '/\\evil.example', '/login', '/event/not-an-id', '/edit/not-an-id', '/edit/0123456789abcdef01234567?next=https://evil.example', '/?next=https://evil.example'])('rejects unsafe return destination %s', async returnTo => {
    expect(safeReturnTo(returnTo)).toBe('/');
  });
  it('allows only known same-app destinations, including owner routes', () => {
    expect(safeReturnTo(`/event/${eventId}`)).toBe(`/event/${eventId}`);
    expect(safeReturnTo('/')).toBe('/');
  });
  it.each(['https://evil.example', `/event/${eventId}`, `/edit/${eventId}`])('validates the actual dedicated-page return flow: %s', async returnTo => {
    const { store, fetcher } = setup({ initial: { pathname: '/login', state: { returnTo } } });
    await ready(store); fillAuth(); fireEvent.click(screen.getByRole('button', { name: 'Log in', exact: true }));
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe(returnTo.startsWith('https:') ? '/' : returnTo));
    expect(eventWrites(fetcher)).toHaveLength(0);
  });
  it('shows duplicate-email registration feedback without retrying registration', async () => {
    const { store, fetcher } = setup({ initial: '/signup', handlers: { 'POST /api/auth/register': () => response({ message: 'Email already registered' }, 400) } });
    await ready(store); fillAuth(screen, true); fireEvent.click(screen.getByRole('button', { name: 'Sign up', exact: true }));
    await screen.findByText('This email is already registered. Try logging in.');
    expect(authPosts(fetcher, 'register')).toHaveLength(1);
  });
  it('shows a network error without a credential retry', async () => {
    const { store, fetcher } = setup({ initial: '/login', handlers: { 'POST /api/auth/login': () => { throw new TypeError('offline'); } } });
    await ready(store); fillAuth(); fireEvent.click(screen.getByRole('button', { name: 'Log in', exact: true }));
    await screen.findByText('Unable to contact Vento. Check your connection and try again.');
    expect(authPosts(fetcher)).toHaveLength(1);
  });
  it('rechecks /me on a new frontend mount, without claiming browser-cookie persistence', async () => {
    const one = setup({ user: customer }); await ready(one.store); one.unmount();
    const two = setup({ user: customer }); await ready(two.store);
    expect(screen.getByText('Customer A')).toBeTruthy();
    expect(two.fetcher.mock.calls.filter(([url]) => url.endsWith('/me'))).toHaveLength(1);
  });
});

describe('M2 modal and guest continuation', () => {
  it('opens, traps keyboard focus, closes on Escape and restores trigger focus without losing fields', async () => {
    const { store } = setup(); const { trigger, dialog } = await openEditorModal(store);
    expect(document.activeElement).toBe(dialog.getByLabelText('Email'));
    const close = dialog.getByRole('button', { name: 'Close authentication' });
    close.focus(); fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(dialog.getByRole('button', { name: 'New to Vento? Sign up' }));
    fireEvent.keyDown(document.activeElement, { key: 'Tab' }); expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull(); expect(document.activeElement).toBe(trigger); assertEdits();
    expect(document.getElementById('vento-content').inert).toBeFalsy();
  });
  it('preserves edits on close-button cancellation', async () => {
    const { store } = setup(); const { dialog } = await openEditorModal(store);
    fireEvent.click(dialog.getByRole('button', { name: 'Close authentication' })); assertEdits();
  });
  it('switches login/signup modes, clears password fields and keeps invitation text', async () => {
    const { store } = setup(); const { dialog } = await openEditorModal(store);
    fireEvent.change(dialog.getByLabelText('Password'), { target: { value: 'temporary-test' } });
    fireEvent.click(dialog.getByRole('button', { name: 'New to Vento? Sign up' }));
    expect(dialog.getByLabelText('Name')).toBe(document.activeElement);
    expect(dialog.getByLabelText('Password').value).toBe('');
    fireEvent.click(dialog.getByRole('button', { name: 'Already have an account? Log in' }));
    expect(dialog.queryByLabelText('Name')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Close authentication' })); assertEdits();
  });
  it('retains guest edits after modal failure then succeeds without automatically saving', async () => {
    let attempts = 0;
    const { store, fetcher } = setup({ handlers: { 'POST /api/auth/login': () => ++attempts === 1 ? response({}, 401) : response({ user: customer, csrfToken: 'rotated' }) } });
    const { dialog } = await openEditorModal(store); fillAuth(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
    await dialog.findByText('Check your email and password.'); assertEdits();
    fillAuth(dialog); fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()); assertEdits();
    expect(eventWrites(fetcher)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    await waitFor(() => expect(eventWrites(fetcher)).toHaveLength(1));
  });
  it('registers from the modal while preserving all guest fields', async () => {
    const { store, fetcher } = setup(); const { dialog } = await openEditorModal(store);
    fireEvent.click(dialog.getByRole('button', { name: 'New to Vento? Sign up' })); fillAuth(dialog, true);
    fireEvent.click(dialog.getByRole('button', { name: 'Sign up', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()); assertEdits();
    expect(eventWrites(fetcher)).toHaveLength(0);
  });
  it('supports Arabic labels/direction and logical focus behavior', async () => {
    const { store } = setup(); await ready(store); edit();
    fireEvent.change(screen.getByLabelText('Interface language'), { target: { value: 'ar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    const modal = await screen.findByRole('dialog'); const dialog = within(modal);
    expect(modal.getAttribute('dir')).toBe('rtl'); expect(modal.getAttribute('lang')).toBe('ar');
    expect(dialog.getByLabelText('البريد الإلكتروني')).toBe(document.activeElement);
    fireEvent.keyDown(document.activeElement, { key: 'Escape' }); assertEdits();
  });
  it('an expired create clears private fields and never replays Save after authentication', async () => {
    let writes = 0;
    const { store, fetcher } = setup({ user: customer, handlers: { 'POST /api/events': options => ++writes === 1 ? response({}, 401) : response({ data: { ...invitation, ...JSON.parse(options.body) } }, 201) } });
    await ready(store); edit(); fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    const dialog = within(await screen.findByRole('dialog')); fillAuth(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByLabelText('Event Title').value).toBe('');
    expect(eventWrites(fetcher)).toHaveLength(1);
    edit();
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    await waitFor(() => expect(eventWrites(fetcher)).toHaveLength(2));
  });
  it('persists neither guest fields nor authentication credentials', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const { store } = setup(); const { dialog } = await openEditorModal(store); fillAuth(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(storage).not.toHaveBeenCalled();
  });
  it('dismissed pending authentication cannot navigate away from a later page', async () => {
    const pending = deferred();
    const { store } = setup({ handlers: { 'POST /api/auth/login': () => pending.promise } });
    const { dialog } = await openEditorModal(store); fillAuth(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Visit signup page' }));
    await act(async () => pending.resolve(response({ user: customer, csrfToken: 'rotated' })));
    expect(screen.getByTestId('route').textContent).toBe('/signup');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Back to invitation' })); assertEdits();
  });
  it('expired publish requires an explicit second publish after reauthentication', async () => {
    let writes = 0;
    const { fetcher } = setup({ initial: `/event/${eventId}`, user: customer,
      handlers: { [`PUT /api/events/${eventId}/publish`]: () => ++writes === 1 ? response({}, 401) : response({ data: eventFixture({ ...invitation, publication: undefined, status: 'published', slug: 'saved-link' }, 1) }) } });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit invitation' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Publish Event' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Publish' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Log in' })); fillAuth(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
    const publish = await screen.findByRole('button', { name: 'Publish Event' });
    expect(eventWrites(fetcher)).toHaveLength(1);
    fireEvent.click(publish);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Publish' }));
    await screen.findByText('Event Published!'); expect(eventWrites(fetcher)).toHaveLength(2);
  });
});

describe('M2 logout and private views', () => {
  it('reports failed logout, hides private data and permits explicit session recheck', async () => {
    const { store } = setup({ initial: `/event/${eventId}`, user: customer, handlers: { 'POST /api/auth/logout': () => response({}, 503) } });
    await screen.findByText('Private saved invitation');
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    await screen.findByText('Logout was not confirmed. Your server session may still be active.');
    expect(screen.queryByText('Private saved invitation')).toBeNull(); expect(screen.queryByText('You are logged out.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check session' }));
    await screen.findByText('Private saved invitation'); expect(store.getSnapshot().status).toBe('authenticated');
  });
  it('successful logout clears saved private editor state, including its RSVP view', async () => {
    const { store } = setup({ user: customer }); await ready(store); edit();
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    await screen.findByRole('button', { name: 'Save Changes' });
    fireEvent.click(screen.getByRole('button', { name: 'Log out' })); await screen.findByText('You are logged out.');
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/'));
    expect(screen.getByLabelText('Event Title').value).toBe(''); expect(screen.queryByText('RSVP Responses')).toBeNull();
  });
  it('logout clears an authenticated unsaved invitation before first Save', async () => {
    const { store } = setup({ user: customer }); await ready(store); edit();
    fireEvent.click(screen.getByRole('button', { name: 'Log out' })); await screen.findByText('You are logged out.');
    expect(screen.getByLabelText('Event Title').value).toBe('');
    expect(screen.getByLabelText('Venue').value).toBe('');
  });
  it.each([200, 401])('ignores late save response (%s) after successful logout', async status => {
    const pending = deferred();
    const { store } = setup({ user: customer, handlers: { 'POST /api/events': () => pending.promise } });
    await ready(store); edit(); fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    fireEvent.click(screen.getByRole('button', { name: 'Log out' })); await screen.findByText('You are logged out.');
    await act(async () => pending.resolve(response({ data: invitation }, status)));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull();
    expect(screen.getByLabelText('Event Title').value).toBe('');
  });
  it('hides account-bound fields from another signed-in account after expiry', async () => {
    let writes = 0;
    const other = { id: 'owner-b', name: 'Customer B', email: 'b@example.test' };
    const { store } = setup({ user: customer, handlers: {
      'POST /api/events': options => response({ data: { ...invitation, ...JSON.parse(options.body) } }),
      [`PUT /api/events/${eventId}`]: () => { writes++; return response({}, 401); },
      'POST /api/auth/login': () => response({ user: other, csrfToken: 'other-session' }),
    } });
    await ready(store); edit(); fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save Changes' }));
    const dialog = within(await screen.findByRole('dialog')); fillAuth(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Log in', exact: true }));
    await screen.findByText('Customer B');
    expect(screen.queryByLabelText('Event Title')).toBeNull();
    expect(await screen.findByText('Invitation not found or unavailable to this account.')).toBeTruthy(); expect(writes).toBe(1);
  });
});
