import { useAuth } from './AuthContext';

export default function RequireAuth({ children, onAuthenticate }) {
  const auth = useAuth();
  if (auth.initialLoading) return <p role="status">Checking your session…</p>;
  if (!auth.authenticated) return <section className="auth-card"><h1>Sign in to view your invitation</h1>
    <p>Your session may have ended. No action will be retried automatically.</p>
    <button type="button" onClick={onAuthenticate}>Log in to continue</button></section>;
  return children;
}
