import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import App from '../../App';
import AuthProvider from '../../auth/AuthProvider';
import { createAuthStore } from '../../auth/authStore';
import { createAuthApi } from '../../api/authApi';
import { transport } from '../../api/request';
import { eventFixture } from '../../testSupport/eventFixture';
import { compareInvitationFields, editableFields, FIELD_LABELS, savedSnapshot } from './compareInvitationFields';
import { validateRSVP } from '../rsvp/validateRSVP';
import { GUEST_DRAFT_KEY } from '../invitation-editor/guestDraftStorage';
import { createEditorStore } from '../invitation-editor/editorStore';

const owner = { id: 'owner-a', name: 'Owner A', email: 'a@example.test' };
const id = '0123456789abcdef01234567';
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

function NavigationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output data-testid="route">{location.pathname}</output>
    <button onClick={() => navigate('/edit/' + id)}>Visit saved editor</button>
    <button onClick={() => navigate('/edit/1123456789abcdef01234567')}>Visit another editor</button>
    <button onClick={() => navigate('/')}>Visit new editor</button>
    <button onClick={() => navigate('/event/' + id)}>Visit management</button>
  </>;
}

function setup({ initial = `/event/${id}`, event = eventFixture(), published, override = {} } = {}) {
  const server = { event, published: published ?? (event.status === 'published' ? { ...event } : null), user: owner, rows: [event] };
  const fetcher = vi.fn(async (url, options) => {
    const path = new URL(url, 'http://test.local').pathname;
    if (override[`${options.method} ${path}`]) return override[`${options.method} ${path}`](options, server, new URL(url, 'http://test.local').searchParams);
    if (path === '/api/auth/me') return response({ user: server.user, csrfToken: 'session' });
    if (path === '/api/auth/csrf') return response({ csrfToken: 'csrf' });
    if (path === '/api/auth/logout') return response({ success: true });
    if (path.startsWith('/api/events/slug/')) return response({ data: server.published });
    if (path.endsWith('/rsvps')) return response({ data: [] });
    if (path === '/api/events' && options.method === 'GET') return response({ data: { items: server.rows, nextCursor: null } });
    if (path === '/api/events' && options.method === 'POST') {
      server.event = eventFixture(JSON.parse(options.body));
      return response({ data: server.event }, 201);
    }
    if (path === `/api/events/${id}` && options.method === 'GET') return response({ data: { ...server.event } });
    if (path === '/api/events/' + id + '/revision-fence' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      if (body.expectedContentTag !== server.event.contentTag) return response({ message: 'Conflict' }, 409);
      server.event = eventFixture({ ...server.event }, Number(server.event.writeRevision) + 1);
      return response({ success: true, data: server.event });
    }
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body);
      if (body.expectedContentTag !== server.event.contentTag) return response({ message: 'Conflict' }, 409);
      const { expectedContentTag: discarded, ...fields } = body;
      void discarded;
      const publishing = path.endsWith('/publish');
      if (publishing) server.published = { ...server.event };
      server.event = eventFixture({ ...server.event, ...fields,
        publication: { hasPublishedVersion: Boolean(server.published), hasUnpublishedChanges: Boolean(server.published && JSON.stringify(editableFields({ ...server.event, ...fields })) !== JSON.stringify(editableFields(server.published))), publishedAt: null, eventType: server.published?.eventType || null },
        ...(path.endsWith('/publish') ? { status: 'published', slug: server.event.slug || 'saved-link' } : {}),
      }, Number(server.event.writeRevision) + 1);
      return response({ data: server.event });
    }
    throw new Error(`Unmocked ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const auth = createAuthStore(createAuthApi(transport), transport);
  const view = render(<StrictMode><MemoryRouter initialEntries={[initial]}><AuthProvider store={auth}><App /><NavigationProbe /></AuthProvider></MemoryRouter></StrictMode>);
  return { ...view, server, fetcher, auth };
}

async function openEditor() {
  fireEvent.click(await screen.findByRole('button', { name: 'Edit invitation' }));
  await screen.findByLabelText('Event Title');
}

function writes(fetcher) {
  return fetcher.mock.calls.filter(([url, options]) => url.includes('/api/events') && ['POST', 'PUT'].includes(options.method));
}

async function publishDialog() {
  fireEvent.click(screen.getByRole('button', { name: 'Publish Event' }));
  return within(await screen.findByRole('dialog'));
}

describe('M4 field comparison', () => {
  it('keeps uncertain operations associated with their event across workspace replacement and logout', () => {
    const storage = { read: () => ({ fields: null }), clearAfterSave: () => null, write: () => null };
    const store = createEditorStore({ storage });
    const first = eventFixture();
    store.openSaved(first, owner.id);
    const pending = store.beginOperation('save', owner.id);
    store.clearPrivate();
    store.failOperation(pending, { kind: 'network' });
    store.openSaved(eventFixture({ _id: '1123456789abcdef01234567' }), owner.id);
    store.openSaved(first, owner.id);
    expect(store.getSnapshot().operation.uncertain).toBeTruthy();
    expect(() => store.reconcile(first)).toThrow(/timed-out request/);
    expect(() => store.reconcile(eventFixture({ title: 'Unversioned change' }))).toThrow(/newer revision/);
    store.reconcile(eventFixture({}, 1));
    expect(store.getSnapshot().operation.uncertain).toBeNull();
  });
  it('compares all eight fields and treats edit/revert as clean without revision counters', () => {
    const snapshot = savedSnapshot(eventFixture());
    for (const key of Object.keys(FIELD_LABELS)) {
      const fields = { ...snapshot.fields, [key]: `${snapshot.fields[key]} changed` };
      expect(compareInvitationFields(fields, snapshot)).toEqual([{ key, label: FIELD_LABELS[key], previous: snapshot.fields[key], current: fields[key] }]);
      fields[key] = snapshot.fields[key];
      expect(compareInvitationFields(fields, snapshot)).toEqual([]);
    }
    expect(editableFields({ ...eventFixture(), date: '2027-04-02T00:00:00.000Z' }).date).toBe('2027-04-02');
  });
  it('rejects missing tags/invalid saved fields instead of publishing preview placeholders', () => {
    expect(() => savedSnapshot({ ...eventFixture(), contentTag: undefined })).toThrow();
    expect(() => savedSnapshot(eventFixture({ date: '2027-02-31' }))).toThrow();
    expect(() => savedSnapshot(eventFixture({ title: '' }))).toThrow();
    expect(() => savedSnapshot(eventFixture({ theme: 'unknown' }))).toThrow();
  });
});

describe('M4 publication intent and explicit actions', () => {
  it('dirty dialog has exactly the three approved actions and Cancel performs no write', async () => {
    const { fetcher } = setup();
    await openEditor();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Unsaved title' } });
    const dialog = await publishDialog();
    expect(dialog.getAllByRole('button').map(button => button.textContent)).toEqual(['Save Changes', 'Publish Last Saved Version', 'Cancel']);
    expect(dialog.getByText('Names / title')).toBeTruthy();
    expect(dialog.getByText('Submitted title')).toBeTruthy();
    expect(dialog.getByText('Unsaved title')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(writes(fetcher)).toHaveLength(0);
    expect(screen.getByLabelText('Event Title').value).toBe('Unsaved title');
  });

  it('Save Changes saves only, returns to editor and updates the confirmed baseline', async () => {
    const { fetcher } = setup();
    await openEditor();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Explicitly saved' } });
    const dialog = await publishDialog();
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes', exact: true }));
    await waitFor(() => expect(writes(fetcher)).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(false));
    expect(writes(fetcher)[0][0]).not.toContain('/publish');
    expect(screen.queryByRole('dialog')).toBeNull();
    const confirmation = await publishDialog();
    expect(confirmation.getByRole('button', { name: 'Confirm Publish' })).toBeTruthy();
    expect(writes(fetcher)).toHaveLength(1);
  });

  it('Publish Last Saved Version verifies, confirms and preserves unsaved text without saving it', async () => {
    const { fetcher, server } = setup();
    await openEditor();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Keep unsaved' } });
    let dialog = await publishDialog();
    fireEvent.click(dialog.getByRole('button', { name: 'Publish Last Saved Version' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Confirm publication of saved version' }));
    expect(dialog.getByText('Submitted title')).toBeTruthy();
    expect(writes(fetcher)).toHaveLength(0);
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Publish' }));
    await screen.findByText('Event Published!');
    expect(writes(fetcher)).toHaveLength(1);
    expect(writes(fetcher)[0][0]).toContain('/publish');
    expect(Object.keys(JSON.parse(writes(fetcher)[0][1].body))).toEqual(['expectedContentTag']);
    expect(server.event.title).toBe('Submitted title');
    expect(screen.getByLabelText('Event Title').value).toBe('Keep unsaved');
  });

  it('clean publish still requires confirmation and edit/revert is clean', async () => {
    const { fetcher } = setup();
    await openEditor();
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Other' } });
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Garden' } });
    const dialog = await publishDialog();
    expect(dialog.getByRole('button', { name: 'Confirm Publish' })).toBeTruthy();
    expect(writes(fetcher)).toHaveLength(0);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('server version changes block publication without silently accepting another tab', async () => {
    const { fetcher, server } = setup();
    await openEditor();
    server.event = eventFixture({ title: 'Other tab saved' }, 1);
    fireEvent.click(screen.getByRole('button', { name: 'Publish Event' }));
    await screen.findByText(/Saved version changed on the server/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(writes(fetcher)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Review server saved version' }));
    expect(dialog.getAllByText('Other tab saved').length).toBeGreaterThan(0);
    fireEvent.click(dialog.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    expect(screen.getByLabelText('Event Title').value).toBe('Submitted title');
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('a change after final confirmation causes conflict without a retry or overwrite', async () => {
    const { fetcher, server } = setup();
    await openEditor();
    const dialog = await publishDialog();
    server.event = eventFixture({ title: 'Intervening saved version' }, 1);
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Publish' }));
    await screen.findByText('Conflict');
    expect(server.event.status).toBe('draft');
    expect(server.event.title).toBe('Intervening saved version');
    expect(screen.getByLabelText('Event Title').value).toBe('Submitted title');
    expect(writes(fetcher)).toHaveLength(1);
  });

  it('a save pending or ambiguous blocks publish; unchanged GET does not resolve uncertainty', async () => {
    const { fetcher, server } = setup({ override: {
      [`PUT /api/events/${id}`]: () => { throw new TypeError('offline'); },
    } });
    await openEditor();
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Unsaved venue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/Outcome is uncertain/);
    expect(screen.getByRole('button', { name: 'Publish Event' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    let dialog = within(await screen.findByRole('dialog', { name: 'Review server saved version' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    await dialog.findByText(/timed-out request may still finish/);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    server.event = eventFixture({ venue: 'Unsaved venue' }, 1);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Review server saved version' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    expect(screen.getByRole('button', { name: 'Publish Event' }).disabled).toBe(false);
    expect(writes(fetcher)).toHaveLength(1);
  });

  it('blocks publication while a save is pending and preserves edits made during it', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { fetcher } = setup({ override: { [`PUT /api/events/${id}`]: () => pending } });
    await openEditor();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Submitted update' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(writes(fetcher)).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Publish Event' }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Newer edit' } });
    await act(async () => finish(response({ data: eventFixture({ title: 'Submitted update' }, 1) })));
    expect(screen.getByLabelText('Event Title').value).toBe('Newer edit');
    expect(screen.getByText(/You have unsaved changes/)).toBeTruthy();
    expect(writes(fetcher)).toHaveLength(1);
  });

  it('saves published invitations privately without a live-save warning or automatic publication', async () => {
    const { server, fetcher } = setup({ event: eventFixture({ status: 'published', slug: 'stable-url' }) });
    await openEditor();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Private modification' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(server.event.title).toBe('Private modification'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByText(/Your changes have been saved privately/)).toBeTruthy();
    expect(server.published.title).toBe('Submitted title');
    expect(server.event.slug).toBe('stable-url');
    expect(writes(fetcher)).toHaveLength(1);
    expect(writes(fetcher)[0][0]).not.toContain('/publish');
    fireEvent.click(screen.getByRole('button', { name: 'Publish Updates' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.queryByRole('button', { name: 'Save Changes' })).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Publish' }));
    await waitFor(() => expect(server.published.title).toBe('Private modification'));
    expect(writes(fetcher)).toHaveLength(2);
  });
});

describe('M4 owner listing/reopening and manual recovery', () => {
  it('loads paginated invitations and handles empty and failed lists', async () => {
    setup({ initial: '/my-invitations', override: { 'GET /api/events': (options, server, query) => {
      const next = query.has('cursor');
      return response({ data: { items: [eventFixture(next ? { _id: '1123456789abcdef01234567', title: 'Second invitation' } : {})], nextCursor: next ? null : 'next' } });
    } } });
    await screen.findByRole('heading', { name: 'My Invitations' });
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByRole('heading', { name: 'Second invitation' });
    expect(screen.getAllByRole('link', { name: 'Open invitation' })).toHaveLength(2);
  });
  it.each(['empty', 'failure', 'malformed'])('presents the %s list state without writes', async state => {
    const { fetcher } = setup({ initial: '/my-invitations', override: {
      'GET /api/events': () => state === 'failure' ? response({}, 503) : response({ data: state === 'malformed' ? {} : { items: [], nextCursor: null } }),
    } });
    if (state === 'empty') await screen.findByText('No invitations yet.');
    else await screen.findByRole('alert');
    expect(writes(fetcher)).toHaveLength(0);
  });
  it('lists invitations and requires explicit replacement of guest fields', async () => {
    const { auth } = setup({ initial: '/' });
    await waitFor(() => expect(auth.getSnapshot().initialLoading).toBe(false));
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Guest kept' } });
    fireEvent.click(screen.getByRole('link', { name: 'My Invitations' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Open invitation' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit invitation' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Replace editor workspace?' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Replace Workspace' }));
    expect(screen.getByLabelText('Event Title').value).toBe('Submitted title');
    expect(JSON.parse(sessionStorage.getItem(GUEST_DRAFT_KEY)).fields.title).toBe('Guest kept');
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Private changes' } });
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).not.toContain('Private changes');
  });

  it('manually recovers an ambiguous create only after selecting and confirming an owner record', async () => {
    const { auth, fetcher } = setup({ initial: '/', override: {
      'POST /api/events': () => { throw new TypeError('offline'); },
    } });
    await waitFor(() => expect(auth.getSnapshot().initialLoading).toBe(false));
    for (const [label, value] of [['Event Type', 'wedding'], ['Event Title', 'My uncertain draft'], ['Date', '2027-04-02'], ['Time', '18:00'], ['Venue', 'Garden']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Inspect My Invitations' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Inspect for recovery' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Recover Selected Invitation' }));
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).not.toBeNull();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Confirm Recovery' }));
    expect(screen.getByLabelText('Event Title').value).toBe('My uncertain draft');
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBeNull();
    expect(writes(fetcher)).toHaveLength(1);
  });
});

describe('M4 RSVP compatibility', () => {
  it('submits a public decline with numeric zero and no CSRF/authentication requirement', async () => {
    const { fetcher } = setup({ initial: '/invite/wedding/public', override: {
      'GET /api/auth/me': () => response({}, 401),
      'GET /api/events/slug/public': () => response({ data: eventFixture({ status: 'published', slug: 'public' }) }),
      [`POST /api/events/${id}/rsvps`]: () => response({ success: true }, 201),
    } });
    await screen.findByRole('heading', { name: 'RSVP' });
    fireEvent.change(screen.getByLabelText('Your Name'), { target: { value: 'Guest' } });
    fireEvent.change(screen.getByLabelText('Attendance'), { target: { value: 'not-attending' } });
    expect(screen.queryByLabelText('Number of Guests')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Submit RSVP' }));
    await screen.findByText('Your RSVP has been submitted.');
    const request = fetcher.mock.calls.find(([url, options]) => url.endsWith('/rsvps') && options.method === 'POST');
    expect(JSON.parse(request[1].body).guestCount).toBe(0);
    expect(request[1].headers['X-CSRF-Token']).toBeUndefined();
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/csrf'))).toBe(false);
  });
  it('normalizes decline to numeric zero and rejects unsafe attending counts', () => {
    expect(validateRSVP({ guestName: 'Guest', status: 'not-attending', guestCount: 8, message: '' }).guestCount).toBe(0);
    for (const count of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'bad']) {
      expect(() => validateRSVP({ guestName: 'Guest', status: 'attending', guestCount: count, message: '' })).toThrow();
    }
  });
});


describe('frozen published version', () => {
  it('renders only the frozen guest response, without private editor fields or owner controls', async () => {
    setup({ initial: '/invite/wedding/stable-url',
      event: eventFixture({ title: 'PRIVATE DRAFT', status: 'published', slug: 'stable-url' }),
      published: eventFixture({ title: 'Frozen guest content', status: 'published', slug: 'stable-url' }),
    });
    expect(await screen.findByText('Frozen guest content')).toBeTruthy();
    expect(screen.queryByText('PRIVATE DRAFT')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Publish Updates' })).toBeNull();
  });

  it('publishes the saved private version after final confirmation while preserving unsaved edits', async () => {
    const { server, fetcher } = setup({
      event: eventFixture({ title: 'Saved private version', status: 'published', slug: 'stable-url' }),
      published: eventFixture({ title: 'Previous public version', status: 'published', slug: 'stable-url' }),
    });
    await openEditor();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Still unsaved' } });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Updates' }));
    let dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getAllByRole('button').map(button => button.textContent)).toEqual(['Save Changes', 'Publish Last Saved Version', 'Cancel']);
    fireEvent.click(dialog.getByRole('button', { name: 'Publish Last Saved Version' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Confirm publication updates' }));
    expect(writes(fetcher)).toHaveLength(0);
    expect(dialog.getByText('Saved private version')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Publish' }));
    await waitFor(() => expect(server.published.title).toBe('Saved private version'));
    expect(screen.getByLabelText('Event Title').value).toBe('Still unsaved');
    expect(writes(fetcher)).toHaveLength(1);
    expect(JSON.parse(writes(fetcher)[0][1].body)).toEqual({ expectedContentTag: expect.any(String) });
  });

  it('dirty Publish Updates Save Changes saves privately and never replaces the public version', async () => {
    const { server, fetcher } = setup({ event: eventFixture({ status: 'published', slug: 'stable-url' }) });
    await openEditor();
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Saved only privately' } });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Updates' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(server.event.title).toBe('Saved only privately'));
    expect(server.published.title).toBe('Submitted title');
    expect(writes(fetcher)).toHaveLength(1);
    expect(writes(fetcher)[0][0]).not.toContain('/publish');
  });

  it('ambiguous publication keeps the previous visible version and never retries', async () => {
    const { server, fetcher } = setup({ event: eventFixture({ status: 'published', slug: 'stable-url' }),
      override: { ['PUT /api/events/' + id + '/publish']: () => { throw new TypeError('Network lost'); } },
    });
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Publish Updates' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Publish' }));
    await screen.findByText(/Outcome is uncertain/);
    expect(server.published.title).toBe('Submitted title');
    expect(writes(fetcher)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Publish Updates' }).disabled).toBe(true);
  });
});


describe('MT-04 refresh-safe editor routes', () => {
  it('first Save establishes the canonical edit URL and a full remount restores the private saved draft', async () => {
    const first = setup({ initial: '/' });
    await waitFor(() => expect(first.auth.getSnapshot().initialLoading).toBe(false));
    for (const [label, value] of [['Event Type', 'wedding'], ['Event Title', 'Private saved route'], ['Date', '2027-04-02'], ['Time', '18:00'], ['Venue', 'Garden']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Create Event' }));
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/edit/' + id));
    expect(writes(first.fetcher)).toHaveLength(1);
    expect(writes(first.fetcher)[0][1].method).toBe('POST');
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Unsaved before reload' } });
    const saved = first.server.event;
    first.unmount();
    transport.reset();
    const reloaded = setup({ initial: '/edit/' + id, event: saved });
    await waitFor(() => expect(screen.getByLabelText('Event Title').value).toBe('Private saved route'));
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create Event' })).toBeNull();
    expect(writes(reloaded.fetcher)).toHaveLength(0);
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBeNull();
  });

  it('Edit from management uses /edit/:id and same-event navigation preserves unsaved fields and uncertain receipts', async () => {
    const { fetcher } = setup({ override: { ['PUT /api/events/' + id]: () => { throw new TypeError('offline'); } } });
    await openEditor();
    expect(screen.getByTestId('route').textContent).toBe('/edit/' + id);
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Keep this unsaved venue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/Outcome is uncertain/);
    fireEvent.click(screen.getByRole('button', { name: 'Visit management' }));
    await openEditor();
    expect(screen.getByLabelText('Venue').value).toBe('Keep this unsaved venue');
    expect(screen.getByRole('button', { name: 'Publish Event' }).disabled).toBe(true);
    expect(writes(fetcher)).toHaveLength(1);
  });

  it('direct entry waits for authentication restoration before fetching the private draft', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { fetcher } = setup({ initial: '/edit/' + id, override: { 'GET /api/auth/me': () => pending } });
    expect(screen.queryByLabelText('Event Title')).toBeNull();
    expect(fetcher.mock.calls.some(([url]) => url.includes('/api/events/'))).toBe(false);
    await act(async () => finish(response({ user: owner, csrfToken: 'restored' })));
    await waitFor(() => expect(screen.getByLabelText('Event Title').value).toBe('Submitted title'));
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('unauthenticated direct entry keeps the edit URL and does not request private content', async () => {
    const { fetcher } = setup({ initial: '/edit/' + id, override: { 'GET /api/auth/me': () => response({}, 401) } });
    await screen.findByText('Sign in to view your invitation');
    expect(screen.getByTestId('route').textContent).toBe('/edit/' + id);
    expect(fetcher.mock.calls.some(([url]) => url.includes('/api/events/'))).toBe(false);
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('invalid IDs fail without sending an event request', async () => {
    const { fetcher } = setup({ initial: '/edit/not-an-id' });
    await screen.findByText('Invalid invitation ID.');
    expect(fetcher.mock.calls.some(([url]) => url.includes('/api/events/'))).toBe(false);
  });

  it.each([403, 404, 503])('direct entry reports HTTP %s explicitly without creating a blank editor', async status => {
    const { fetcher } = setup({ initial: '/edit/' + id, override: {
      ['GET /api/events/' + id]: () => response({ message: 'Unavailable' }, status),
    } });
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('Event Title')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry loading invitation' })).toBeTruthy();
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('expired owner loading requires login without automatically replaying a write', async () => {
    const { fetcher } = setup({ initial: '/edit/' + id, override: {
      ['GET /api/events/' + id]: () => response({}, 401),
    } });
    await screen.findByText('Sign in to view your invitation');
    expect(screen.queryByLabelText('Event Title')).toBeNull();
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('an unavailable server can be retried explicitly', async () => {
    let available = false;
    setup({ initial: '/edit/' + id, override: {
      ['GET /api/events/' + id]: (options, server) => available ? response({ data: server.event }) : response({}, 503),
    } });
    await screen.findByRole('alert');
    available = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading invitation' }));
    await waitFor(() => expect(screen.getByLabelText('Event Title').value).toBe('Submitted title'));
  });

  it('different invitations require replacement confirmation; Cancel retains the active draft', async () => {
    const otherId = '1123456789abcdef01234567';
    const { fetcher } = setup({ initial: '/edit/' + id, override: {
      ['GET /api/events/' + otherId]: () => response({ data: eventFixture({ _id: otherId, title: 'Other private invitation' }) }),
    } });
    await screen.findByLabelText('Event Title');
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Keep local edits' } });
    fireEvent.click(screen.getByRole('button', { name: 'Visit another editor' }));
    let dialog = within(await screen.findByRole('dialog', { name: 'Replace editor workspace?' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Event Title').value).toBe('Keep local edits');
    expect(screen.getByTestId('route').textContent).toBe('/edit/' + id);
    fireEvent.click(screen.getByRole('button', { name: 'Visit another editor' }));
    dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Replace Workspace' }));
    expect(screen.getByLabelText('Event Title').value).toBe('Other private invitation');
    expect(writes(fetcher)).toHaveLength(0);
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toBeNull();
  });

  it('guest recovery cannot overwrite a selected saved invitation or receive its private edits', async () => {
    sessionStorage.setItem(GUEST_DRAFT_KEY, JSON.stringify({ version: 1, fields: {
      eventType: '', title: 'Guest recovery', date: '', time: '', venue: '', message: '', language: 'en', theme: 'classic-rose',
    } }));
    setup({ initial: '/edit/' + id });
    const dialog = within(await screen.findByRole('dialog', { name: 'Replace editor workspace?' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Replace Workspace' }));
    expect(screen.getByLabelText('Event Title').value).toBe('Submitted title');
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Private venue' } });
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).toContain('Guest recovery');
    expect(sessionStorage.getItem(GUEST_DRAFT_KEY)).not.toContain('Private venue');
  });

  it('/ remains new-invitation creation and protects replacement of an existing workspace', async () => {
    setup({ initial: '/edit/' + id });
    await screen.findByLabelText('Event Title');
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Unsaved existing invitation' } });
    fireEvent.click(screen.getByRole('button', { name: 'Visit new editor' }));
    expect(screen.queryByLabelText('Event Title')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Return to existing invitation' }));
    expect(screen.getByLabelText('Event Title').value).toBe('Unsaved existing invitation');
    fireEvent.click(screen.getByRole('button', { name: 'Visit new editor' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start a new invitation' }));
    expect(screen.getByRole('button', { name: 'Create Event' })).toBeTruthy();
    expect(screen.getByLabelText('Event Title').value).toBe('');
  });

  it('late loading results cannot replace a different route', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { fetcher } = setup({ initial: '/edit/' + id, override: { ['GET /api/events/' + id]: () => pending } });
    await screen.findByText('Loading saved invitation…');
    fireEvent.click(screen.getByRole('button', { name: 'Visit new editor' }));
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'New guest workspace' } });
    await act(async () => finish(response({ data: eventFixture({ title: 'Stale private content' }) })));
    expect(screen.getByLabelText('Event Title').value).toBe('New guest workspace');
    expect(screen.queryByText('Stale private content')).toBeNull();
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('account switching ignores the previous account loading response and never displays its private fields', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { server, auth } = setup({ initial: '/edit/' + id, override: {
      ['GET /api/events/' + id]: (options, state) => state.user.id === owner.id ? pending : response({}, 404),
    } });
    await screen.findByText('Loading saved invitation…');
    server.user = { id: 'owner-b', name: 'Owner B', email: 'b@example.test' };
    await act(async () => auth.restore());
    await screen.findByText('Invitation not found or unavailable to this account.');
    await act(async () => finish(response({ data: eventFixture({ title: 'Owner A private fields' }) })));
    expect(screen.queryByLabelText('Event Title')).toBeNull();
    expect(screen.queryByText('Owner A private fields')).toBeNull();
  });
});

describe('MT-04 saved-baseline reviews', () => {
  it('unchanged server version shows status without a modal and preserves unsaved local fields', async () => {
    const { fetcher } = setup({ initial: '/edit/' + id });
    await screen.findByLabelText('Event Title');
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Local unsaved content' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    await screen.findByText('Saved version is current');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('Event Title').value).toBe('Local unsaved content');
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('changed saved content is distinguished from local edits; Cancel does not adopt the server baseline', async () => {
    const { server, fetcher } = setup({ initial: '/edit/' + id });
    await screen.findByLabelText('Event Title');
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Local version' } });
    server.event = eventFixture({ title: 'Server version' }, 1);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/server-saved invitation fields changed/)).toBeTruthy();
    expect(within(dialog.getAllByRole('table')[0]).getByText('Submitted title')).toBeTruthy();
    expect(within(dialog.getAllByRole('table')[1]).getByText('Local version')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish Event' }));
    await screen.findByText(/Saved version changed on the server/);
    expect(screen.getByLabelText('Event Title').value).toBe('Local version');
    expect(writes(fetcher)).toHaveLength(0);
  });

  it('revision/metadata-only changes show an explanation instead of an empty table and require acceptance', async () => {
    const { server, fetcher } = setup({ initial: '/edit/' + id });
    await screen.findByLabelText('Event Title');
    server.event = eventFixture({ ...server.event, updatedAt: '2026-12-01T12:00:00.000Z' }, 1);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    let dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('No saved invitation fields changed. Only the revision or saved/publication metadata changed.')).toBeTruthy();
    expect(dialog.queryByRole('table')).toBeNull();
    expect(dialog.getByText(/no field differences to display/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Publish Event' }));
    await screen.findByText(/Saved version changed on the server/);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(writes(fetcher)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Publish Event' }));
    await screen.findByRole('dialog', { name: 'Confirm publication of saved version' });
  });

  it('an old Check Saved Version response cannot reopen a modal after a successful save changes the baseline', async () => {
    let finish;
    let checking = false;
    const pending = new Promise(resolve => { finish = resolve; });
    const { server } = setup({ initial: '/edit/' + id, override: {
      ['GET /api/events/' + id]: (options, state) => checking ? pending : response({ data: state.event }),
    } });
    await screen.findByLabelText('Event Title');
    const old = server.event;
    checking = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'New confirmed private draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(server.event.title).toBe('New confirmed private draft'));
    await act(async () => finish(response({ data: old })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Saved version is current')).toBeNull();
    expect(screen.getByLabelText('Event Title').value).toBe('New confirmed private draft');
  });
});


describe('MT-04 uncertainty and stale recovery reads', () => {
  it('identical-field uncertainty stays blocked until a newer revision is explicitly accepted', async () => {
    const { server, fetcher } = setup({ initial: '/edit/' + id, override: {
      ['PUT /api/events/' + id]: () => { throw new TypeError('Unknown save outcome'); },
    } });
    await screen.findByLabelText('Event Title');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/Outcome is uncertain/);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    let dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/timed-out request may still finish/)).toBeTruthy();
    expect(dialog.queryByRole('table')).toBeNull();
    expect(dialog.getByRole('button', { name: 'Accept Verified Saved Baseline' }).disabled).toBe(true);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    server.event = eventFixture({}, 1);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    dialog = within(await screen.findByRole('dialog'));
    expect(screen.getByRole('button', { name: 'Publish Event' }).disabled).toBe(true);
    expect(dialog.queryByRole('table')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    expect(screen.getByRole('button', { name: 'Publish Event' }).disabled).toBe(false);
    expect(writes(fetcher)).toHaveLength(1);
  });

  it('a delayed recovery read cannot open a review after account switching', async () => {
    let finish;
    let hold = false;
    const pending = new Promise(resolve => { finish = resolve; });
    const { server, auth } = setup({ initial: '/edit/' + id, override: {
      ['GET /api/events/' + id]: (options, state) => state.user.id !== owner.id ? response({}, 404)
        : hold ? pending : response({ data: state.event }),
    } });
    await screen.findByLabelText('Event Title');
    hold = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    server.user = { id: 'owner-b', name: 'Owner B', email: 'b@example.test' };
    await act(async () => auth.restore());
    await screen.findByText('Invitation not found or unavailable to this account.');
    await act(async () => finish(response({ data: eventFixture({ title: 'Stale owner A' }, 1) })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Saved version is current')).toBeNull();
    expect(screen.queryByLabelText('Event Title')).toBeNull();
  });
});


describe('MT11 explicit revision-fence recovery', () => {
  const savePath = 'PUT /api/events/' + id;
  const fencePath = 'POST /api/events/' + id + '/revision-fence';

  async function uncertain({ override = {}, event = eventFixture() } = {}) {
    const handlers = { [savePath]: () => { throw new TypeError('Save outcome unknown'); }, ...override };
    const environment = setup({ initial: '/edit/' + id, event, override: handlers });
    await screen.findByLabelText('Event Title');
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Local unsaved venue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/Outcome is uncertain/);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    const dialog = within(await screen.findByRole('dialog'));
    return { ...environment, dialog, handlers };
  }

  function confirmFence(dialog) {
    fireEvent.click(dialog.getByRole('button', { name: 'Fence Pending Write' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Recovery Fence' }));
  }

  const fences = fetcher => writes(fetcher).filter(([url]) => url.endsWith('/revision-fence'));

  it('fences explicitly, requires baseline acceptance, preserves edits and requires a separate manual Save', async () => {
    const { dialog, server, fetcher, handlers } = await uncertain({ event: eventFixture({ status: 'published', slug: 'stable-link' }) });
    const old = server.event;
    expect(fences(fetcher)).toHaveLength(0);
    confirmFence(dialog);
    const completed = within(await screen.findByRole('dialog'));
    await completed.findByText(/Older-version writes are fenced/);
    expect(fences(fetcher)).toHaveLength(1);
    expect(JSON.parse(fences(fetcher)[0][1].body)).toEqual({ expectedContentTag: old.contentTag });
    expect(fences(fetcher)[0][1].credentials).toBe('include');
    expect(fences(fetcher)[0][1].headers['X-CSRF-Token']).toBeTruthy();
    expect(server.event.venue).toBe('Garden');
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(true);
    expect(screen.getByLabelText('Venue').value).toBe('Local unsaved venue');
    fireEvent.click(completed.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(false);
    expect(writes(fetcher)).toHaveLength(2);
    delete handlers[savePath];
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(server.event.venue).toBe('Local unsaved venue'));
    expect(server.published.venue).toBe('Garden');
    expect(writes(fetcher)).toHaveLength(3);
    expect(writes(fetcher).some(([url]) => url.endsWith('/publish'))).toBe(false);
  });

  it('Cancel before confirmation sends no fence and adopts no baseline', async () => {
    const { dialog, fetcher } = await uncertain();
    fireEvent.click(dialog.getByRole('button', { name: 'Fence Pending Write' }));
    expect(dialog.getByText(/does not save or publish your current edits/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(fences(fetcher)).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(true);
    expect(screen.getByLabelText('Venue').value).toBe('Local unsaved venue');
  });

  it('keeps the original uncertainty after a lost fence response and resolves only through explicit advanced-version acceptance', async () => {
    const { dialog, fetcher } = await uncertain({ override: {
      [fencePath]: (options, server) => {
        server.event = eventFixture({ ...server.event }, Number(server.event.writeRevision) + 1);
        throw new TypeError('Response lost');
      },
    } });
    confirmFence(dialog);
    await screen.findByText(/Recovery outcome requires review/);
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(true);
    expect(fences(fetcher)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    const review = within(await screen.findByRole('dialog'));
    fireEvent.click(review.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(false);
    expect(fences(fetcher)).toHaveLength(1);
    expect(screen.getByLabelText('Venue').value).toBe('Local unsaved venue');
  });

  it('does not auto-retry a conflicting fence or accept another mutation silently', async () => {
    const { dialog, fetcher } = await uncertain({ override: {
      [fencePath]: (options, server) => {
        server.event = eventFixture({ ...server.event, title: 'Other saved version' }, 1);
        return response({ message: 'Conflict' }, 409);
      },
    } });
    confirmFence(dialog);
    await screen.findByText(/no recovery request was retried/);
    expect(fences(fetcher)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    const review = within(await screen.findByRole('dialog'));
    expect(review.queryByRole('button', { name: 'Fence Pending Write' })).toBeNull();
    expect(review.getAllByText('Other saved version').length).toBeGreaterThan(0);
  });

  it.each(['owner', 'event', 'revision', 'revision-type', 'tag', 'fields', 'publication', 'timestamp', 'false-envelope'])('rejects an unverified fence response: %s', async invalid => {
    const { dialog } = await uncertain({ override: {
      [fencePath]: (options, server) => {
        let event = eventFixture({ ...server.event }, 1);
        if (invalid === 'owner') event = eventFixture({ ...event, owner: 'wrong-owner' }, 1);
        if (invalid === 'event') event = eventFixture({ ...event, _id: '1123456789abcdef01234567' }, 1);
        if (invalid === 'revision') event = eventFixture({ ...event }, 2);
        if (invalid === 'revision-type') event = { ...event, writeRevision: 1 };
        if (invalid === 'tag') event = { ...event, contentTag: server.event.contentTag };
        if (invalid === 'fields') event = eventFixture({ ...event, venue: 'Changed by fence' }, 1);
        if (invalid === 'publication') event = eventFixture({ ...event, publication: { ...event.publication, hasUnpublishedChanges: true } }, 1);
        if (invalid === 'timestamp') event = eventFixture({ ...event, updatedAt: '2026-12-03T01:00:00.000Z' }, 1);
        return response({ success: invalid !== 'false-envelope', data: event });
      },
    } });
    confirmFence(dialog);
    await screen.findByText(/Recovery outcome requires review/);
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(true);
    expect(screen.getByLabelText('Venue').value).toBe('Local unsaved venue');
  });

  it('allows only one overlapping fence; closing a pending review cannot clear uncertainty or reopen it on completion', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { dialog, fetcher, server } = await uncertain({ override: { [fencePath]: () => pending } });
    fireEvent.click(dialog.getByRole('button', { name: 'Fence Pending Write' }));
    const confirm = dialog.getByRole('button', { name: 'Confirm Recovery Fence' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(fences(fetcher)).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Check Saved Version' }).disabled).toBe(true);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    server.event = eventFixture({ ...server.event }, 1);
    await act(async () => finish(response({ data: server.event })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(true);
    expect(screen.getByLabelText('Venue').value).toBe('Local unsaved venue');
    expect(fences(fetcher)).toHaveLength(1);
  });

  it('a response completing after account switching cannot expose or accept the previous account baseline', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { dialog, server, auth } = await uncertain({ override: { [fencePath]: () => pending } });
    confirmFence(dialog);
    server.user = { id: 'owner-b', name: 'Owner B', email: 'b@example.test' };
    await act(async () => auth.restore());
    await screen.findByText('Invitation not found or unavailable to this account.');
    await act(async () => finish(response({ data: eventFixture({ ...server.event }, 1) })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByLabelText('Venue')).toBeNull();
  });
});


describe('MT11 legacy and unsuccessful fence recovery', () => {
  it('can recover an owned legacy draft with a missing revision without saving its current edits', async () => {
    const event = eventFixture();
    event.writeRevision = null;
    event.contentTag = event.contentTag.replace(':0:', ':missing:');
    const { fetcher, server } = setup({ initial: '/edit/' + id, event, override: {
      ['PUT /api/events/' + id]: () => { throw new TypeError('Offline'); },
    } });
    await screen.findByLabelText('Event Title');
    fireEvent.change(screen.getByLabelText('Venue'), { target: { value: 'Legacy unsaved' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/Outcome is uncertain/);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    let dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Fence Pending Write' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Recovery Fence' }));
    await screen.findByText(/Older-version writes are fenced/);
    dialog = within(screen.getByRole('dialog'));
    expect(server.event.writeRevision).toBe('1');
    fireEvent.click(dialog.getByRole('button', { name: 'Accept Verified Saved Baseline' }));
    expect(screen.getByLabelText('Venue').value).toBe('Legacy unsaved');
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(false);
    expect(writes(fetcher)).toHaveLength(2);
  });

  it('a fence that never reached the server stays uncertain; a subsequent fence requires a fresh Check and explicit confirmation', async () => {
    const fencePath = 'POST /api/events/' + id + '/revision-fence';
    const handlers = {
      ['PUT /api/events/' + id]: () => { throw new TypeError('Offline save'); },
      [fencePath]: () => { throw new TypeError('Offline fence'); },
    };
    const { server, fetcher } = setup({ initial: '/edit/' + id, override: handlers });
    await screen.findByLabelText('Event Title');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(/Outcome is uncertain/);
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    let dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Fence Pending Write' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Recovery Fence' }));
    await screen.findByText(/Recovery outcome requires review/);
    expect(server.event.writeRevision).toBe('0');
    expect(writes(fetcher)).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Save Changes' }).disabled).toBe(true);
    delete handlers[fencePath];
    fireEvent.click(screen.getByRole('button', { name: 'Check Saved Version' }));
    dialog = within(await screen.findByRole('dialog'));
    expect(writes(fetcher)).toHaveLength(2);
    fireEvent.click(dialog.getByRole('button', { name: 'Fence Pending Write' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm Recovery Fence' }));
    await screen.findByText(/Older-version writes are fenced/);
    expect(writes(fetcher)).toHaveLength(3);
    expect(server.event.writeRevision).toBe('1');
  });
});
