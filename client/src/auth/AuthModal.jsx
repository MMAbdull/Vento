import { useState } from 'react';
import AuthForm from './AuthForm';
import { authText } from './authUi';
import Dialog from '../components/Dialog';

export default function AuthModal({ onClose, onSuccess, language = 'en', initialMode = 'login' }) {
  const [mode, setMode] = useState(initialMode);
  const text = authText[language];
  return (
    <Dialog title={text[mode]} onClose={onClose} language={language} closeLabel={text.close} initialFocus="input">
      <AuthForm key={mode} mode={mode} language={language} onSuccess={onSuccess}
        onSwitch={() => setMode(current => current === 'login' ? 'signup' : 'login')} />
    </Dialog>
  );
}
