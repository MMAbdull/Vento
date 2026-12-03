import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from './auth/AuthContext';
import { useAuthDialog } from './auth/AuthDialogContext';
import AuthNavigation from './auth/AuthNavigation';
import { authText } from './auth/authUi';
import { useEditorSession } from './features/invitation-editor/useEditorSession';
import './styles/auth.css';

export default function ApplicationLayout() {
  const auth = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const dialog = useAuthDialog();
  const editorSession = useEditorSession();

  function afterLogout() {
    editorSession.clearPrivate();
    dialog.clearNotice();
    if (location.pathname === '/' || location.pathname.startsWith('/edit/')) navigate('/', { replace: true });
  }

  return (
    <div id="vento-content" tabIndex={-1}>
      <AuthNavigation
        language={dialog.language}
        onLanguageChange={dialog.setLanguage}
        onLogout={afterLogout}
        onAuthenticate={dialog.openAuth}
      />
      <main>
        {auth.authenticated && (dialog.completed || location.state?.authComplete) && (
          <p className="auth-notice" role="status">{authText[dialog.language].success}</p>
        )}
        <Outlet />
      </main>
    </div>
  );
}
