import { useEffect, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import AuthForm from '../auth/AuthForm';
import { authText, safeReturnTo } from '../auth/authUi';
import { useAuthDialog } from '../auth/AuthDialogContext';

export default function AuthPage({ mode }) {
  const { language } = useAuthDialog();
  const location = useLocation();
  const navigate = useNavigate();
  const heading = useRef(null);
  const returnTo = safeReturnTo(location.state?.returnTo);
  const text = authText[language];

  useEffect(() => {
    heading.current.focus();
  }, [mode]);

  function switchMode() {
    navigate(mode === 'login' ? '/signup' : '/login', {
      replace: true,
      state: { returnTo },
    });
  }

  function returnAfterAuthentication() {
    navigate(returnTo, { replace: true, state: { authComplete: true } });
  }

  return (
    <section className="auth-card" lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'}>
      <h1 tabIndex={-1} ref={heading}>{text[mode]}</h1>
      <AuthForm
        key={mode}
        mode={mode}
        language={language}
        onSwitch={switchMode}
        onSuccess={returnAfterAuthentication}
      />
      <Link to={returnTo}>{text.builder}</Link>
    </section>
  );
}
