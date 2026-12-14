import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { listEvents } from '../../api/eventApi';
import { useAuth } from '../../auth/AuthContext';
import { useAuthDialog } from '../../auth/AuthDialogContext';
import RequireAuth from '../../auth/RequireAuth';
import { useCurrentUser } from '../../auth/useCurrentUser';
import ResumeDrafts from './ResumeDrafts';
import DraftLifecycleNotice from '../invitation-editor/DraftLifecycleNotice';
import { verifyLifecycle } from '../../api/lifecycleApi';

function OwnerList() {
  const { user } = useAuth();
  const { language } = useAuthDialog();
  const currentUser = useCurrentUser();
  const location = useLocation();
  const recovery = new URLSearchParams(location.search).get('recover') === '1';
  const [state, setState] = useState({ items: [], cursor: null, loading: true, error: '' });
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    listEvents().then(result => {
      result.data.items.forEach(item => verifyLifecycle(item.lifecycle, { eventId: item._id, summary: true }));
      if (active) setState({ items: result.data.items, cursor: result.data.nextCursor, loading: false, error: '' });
    }).catch(error => {
      if (active) setState({ items: [], cursor: null, loading: false, error: error.message });
    });
    return () => { active = false; };
  }, [user, refresh]);

  async function more() {
    if (state.loading || !state.cursor) return;
    const cursor = state.cursor;
    setState(current => ({ ...current, loading: true, error: '' }));
    try {
      const result = await listEvents(cursor);
      result.data.items.forEach(item => verifyLifecycle(item.lifecycle, { eventId: item._id, summary: true }));
      if (currentUser.current !== user) return;
      setState(current => ({ items: [...current.items, ...result.data.items.filter(item => !current.items.some(old => old._id === item._id))],
        cursor: result.data.nextCursor, loading: false, error: '' }));
    } catch (failure) {
      if (currentUser.current === user) setState(current => ({ ...current, loading: false, error: failure.message }));
    }
  }

  return <section className="auth-card invitations-dashboard">
    <h1>My Invitations</h1>
    <ResumeDrafts key={user.id} />
    {recovery && <p>Choose a record to inspect. Matching names or dates do not prove it is your timed-out create.</p>}
    <button type="button" disabled={state.loading} onClick={() => {
      setState({ items: [], cursor: null, loading: true, error: '' });
      setRefresh(value => value + 1);
    }}>Refresh invitations</button>
    {state.loading && <p role="status">Loading invitations…</p>}
    {state.error && <p role="alert">{state.error}</p>}
    {!state.loading && !state.error && !state.items.length && <p>No invitations yet.</p>}
    <ul>{state.items.map(item => <li key={item._id}>
      <h2>{item.title}</h2><p>{item.date?.slice(0, 10)} · {item.status}{item.publication?.hasUnpublishedChanges ? ' — saved draft has unpublished changes' : ''}</p>
      <DraftLifecycleNotice status={item.lifecycle} language={language} />
      <Link to={`/event/${item._id}${recovery ? '?recover=1' : ''}`}>{recovery ? 'Inspect for recovery' : 'Open invitation'}</Link>
    </li>)}</ul>
    {state.cursor && <button type="button" disabled={state.loading} onClick={more}>Load more</button>}
  </section>;
}

export default function MyInvitationsPage() {
  const { user } = useAuth();
  const { openAuth } = useAuthDialog();
  return <RequireAuth onAuthenticate={() => openAuth()}><OwnerList key={user?.id} /></RequireAuth>;
}
