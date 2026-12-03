import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from './AuthContext';
import { authText, safeReturnTo } from './authUi';

export default function AuthNavigation({ language, onLanguageChange, onLogout, onAuthenticate }) {
  const auth = useAuth();
  const location = useLocation();
  const [notice, setNotice] = useState('');
  const text = authText[language];
  const returnState = { returnTo: safeReturnTo(location.pathname) };
  const showNotice = (
    (notice === 'loggedOut' && auth.status === 'unauthenticated') ||
    (notice === 'logoutFailed' && auth.status === 'error')
  );

  async function logout() {
    setNotice('');
    try {
      await auth.logout();
      onLogout();
      setNotice('loggedOut');
    } catch {
      setNotice('logoutFailed');
    }
  }

  function promptInEditor(event, mode) {
    const modifiedClick = event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;
    const inEditor = location.pathname === '/' || /^\/edit\/[a-f\d]{24}$/i.test(location.pathname);
    if (!inEditor || modifiedClick) return;
    event.preventDefault();
    onAuthenticate(mode);
  }

  return (
    <header className="auth-navigation" lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'}>
      <nav aria-label={language === 'ar' ? 'الحساب' : 'Account'}>
        <Link to="/" className="vento-brand">Vento</Link>
        <label className="auth-language">
          {language === 'ar' ? 'لغة الواجهة' : 'Interface language'}
          <select value={language} onChange={event => onLanguageChange(event.target.value)}>
            <option value="en">English</option>
            <option value="ar">العربية</option>
          </select>
        </label>
        {auth.initialLoading && <span role="status">{text.restoring}</span>}
        {!auth.initialLoading && auth.authenticated && (
          <>
            <span>{auth.user.name}</span>
            <Link to="/my-invitations">{language === 'ar' ? 'دعواتي' : 'My Invitations'}</Link>
            <button type="button" onClick={logout} disabled={Boolean(auth.pending)}>
              {auth.pending === 'logout' ? text.busy : text.logout}
            </button>
          </>
        )}
        {!auth.initialLoading && !auth.authenticated && (
          <>
            <Link to="/login" state={returnState} onClick={event => promptInEditor(event, 'login')}>
              {text.login}
            </Link>
            <Link to="/signup" state={returnState} onClick={event => promptInEditor(event, 'signup')}>
              {text.signup}
            </Link>
          </>
        )}
      </nav>
      {showNotice && <p role="status">{text[notice]}</p>}
      {auth.status === 'error' && (
        <div>
          <p role="alert">{language === 'ar' ? 'تعذر تأكيد الجلسة.' : 'Your session could not be confirmed.'}</p>
          <button
            type="button"
            disabled={Boolean(auth.pending)}
            onClick={() => {
              setNotice('');
              auth.restore();
            }}
          >
            {text.check}
          </button>
        </div>
      )}
    </header>
  );
}
