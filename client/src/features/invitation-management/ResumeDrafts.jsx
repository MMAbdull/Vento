import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { useCurrentUser } from '../../auth/useCurrentUser';
import { draftRecoveryApi } from '../../api/draftRecoveryApi';
import { useAuthDialog } from '../../auth/AuthDialogContext';
import { verifyLifecycle } from '../../api/lifecycleApi';
import DraftLifecycleNotice from '../invitation-editor/DraftLifecycleNotice';

export default function ResumeDrafts() {
  const { user } = useAuth();
  const { language } = useAuthDialog();
  const currentUser = useCurrentUser();
  const [page, setPage] = useState({ items: [], cursor: null, loading: true, error: '' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    draftRecoveryApi.list({ timeoutMs: 15000 }).then(result => {
      if (!live || currentUser.current !== user) return;
      if (result.data.ownerId !== user.id) throw new Error('Unable to verify your unfinished invitations.');
      result.data.items.forEach(item => verifyLifecycle(item.lifecycle, { eventId: item.eventId, copyId: item.id, summary: true }));
      setPage({ items: result.data.items, cursor: result.data.nextCursor, loading: false, error: '' });
    }).catch(error => {
      if (live && currentUser.current === user) setPage({ items: [], cursor: null, loading: false, error: error.message });
    });
    return () => { live = false; };
  }, [attempt, currentUser, user]);
  async function more() {
    if (!page.cursor || page.loading) return;
    setPage(previous => ({ ...previous, loading: true }));
    try {
      const result = await draftRecoveryApi.list({ cursor: page.cursor, timeoutMs: 15000 });
      if (currentUser.current !== user) return;
      if (result.data.ownerId !== user.id) throw new Error('Unable to verify your unfinished invitations.');
      result.data.items.forEach(item => verifyLifecycle(item.lifecycle, { eventId: item.eventId, copyId: item.id, summary: true }));
      setPage(previous => ({ items: [...previous.items, ...result.data.items.filter(item => !previous.items.some(old => old.id === item.id))],
        cursor: result.data.nextCursor, loading: false, error: '' }));
    } catch (error) {
      if (currentUser.current === user) setPage(previous => ({ ...previous, loading: false, error: error.message }));
    }
  }
  const items = page.items.filter(item => item.manuallySaved === false && item.hasProgress === true);
  return <section aria-label="Unfinished invitations">
    <h2>Unfinished invitations</h2>
    <p>Continue privately preserved designs you have not manually saved yet.</p>
    {page.loading && <p role="status">Loading unfinished invitations…</p>}
    {page.error && <><p>{page.error}</p><button onClick={() => setAttempt(value => value + 1)}>Retry unfinished invitations</button></>}
    {!page.loading && !page.error && !items.length && <p>No unfinished invitations on this page.</p>}
    <ul>{items.map(item => <li key={item.id}><span>{item.title || 'Untitled invitation'}</span>{' '}
      <DraftLifecycleNotice status={item.lifecycle} language={language} />
      <Link to={`/draft/${item.id}`}>{item.lifecycle?.state === 'recovery-closed' ? 'View draft status' : 'Resume invitation'}</Link></li>)}</ul>
    {page.cursor && <button onClick={more} disabled={page.loading}>More unfinished invitations</button>}
  </section>;
}
