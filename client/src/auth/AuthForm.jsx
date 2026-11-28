import { useEffect, useId, useRef, useState } from 'react';
import { useAuth } from './AuthContext';
import { authErrorMessage, authText } from './authUi';

export default function AuthForm({ mode, language = 'en', onSuccess, onSwitch }) {
  const auth = useAuth();
  const t = authText[language];
  const prefix = useId();
  const sending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [values, setValues] = useState({ name: '', email: '', password: '' });
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  const [success, setSuccess] = useState(false);
  const formRef = useRef(null);
  const disabled = Boolean(auth.pending) || auth.initialLoading;

  async function submit(event) {
    event.preventDefault();
    if (sending.current || disabled || success) return;
    const next = {};
    if (mode === 'signup' && !values.name.trim()) next.name = t.required;
    if (!values.email.trim()) next.email = t.required;
    if (!values.password.trim()) next.password = t.required;
    else if (mode === 'signup' && values.password.length < 8) next.password = t.passwordRule;
    setErrors(next);
    setFailure('');
    if (Object.keys(next).length) {
      formRef.current.elements.namedItem(Object.keys(next)[0])?.focus();
      return;
    }
    sending.current = true;
    try {
      const input = { email: values.email.trim(), password: values.password };
      if (mode === 'signup') input.name = values.name.trim();
      await (mode === 'signup' ? auth.register(input) : auth.login(input));
      if (!mounted.current) return;
      setValues({ name: '', email: '', password: '' });
      setSuccess(true);
      onSuccess();
    } catch (error) {
      if (!mounted.current) return;
      setValues(current => ({ ...current, password: '' }));
      setFailure(authErrorMessage(error, mode, language));
    } finally { sending.current = false; }
  }
  if (success || auth.authenticated) return <p role="status">{t.success}</p>;
  return (
    <form ref={formRef} onSubmit={submit} noValidate className="auth-form" aria-busy={disabled}>
      {auth.initialLoading && <p role="status">{t.restoring}</p>}
      {(mode === 'signup' ? ['name', 'email', 'password'] : ['email', 'password']).map(field => (
        <div className="auth-field" key={field}>
          <label htmlFor={`${prefix}-${field}`}>{t[field]}</label>
          <input id={`${prefix}-${field}`} name={field} type={field === 'password' ? 'password' : 'text'}
            inputMode={field === 'email' ? 'email' : undefined} dir={field === 'email' ? 'ltr' : undefined}
            autoComplete={field === 'password' ? (mode === 'signup' ? 'new-password' : 'current-password') : field}
            value={values[field]} onChange={event => setValues(current => ({ ...current, [field]: event.target.value }))}
            required aria-invalid={Boolean(errors[field])} aria-describedby={errors[field] ? `${prefix}-${field}-error` : undefined}
            readOnly={disabled} />
          {errors[field] && <p id={`${prefix}-${field}-error`} className="auth-error">{errors[field]}</p>}
        </div>
      ))}
      {failure && <p role="alert" className="auth-error">{failure}</p>}
      <button type="submit" disabled={disabled}>{disabled ? t.busy : t[mode]}</button>
      <button type="button" className="auth-secondary" onClick={onSwitch} disabled={disabled}>
        {mode === 'signup' ? t.switchLogin : t.switchSignup}
      </button>
    </form>
  );
}
