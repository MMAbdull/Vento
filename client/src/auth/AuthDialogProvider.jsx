import { useCallback, useState } from 'react';
import AuthModal from './AuthModal';
import { AuthDialogContext } from './AuthDialogContext';

export default function AuthDialogProvider({ children }) {
  const [language, setLanguage] = useState('en');
  const [mode, setMode] = useState(null);
  const [completed, setCompleted] = useState(false);

  const openAuth = useCallback((nextMode = 'login') => {
    setCompleted(false);
    setMode(typeof nextMode === 'string' ? nextMode : 'login');
  }, []);

  const value = {
    language,
    setLanguage,
    completed,
    clearNotice: () => setCompleted(false),
    openAuth,
  };

  return (
    <AuthDialogContext.Provider value={value}>
      {children}
      {mode && (
        <AuthModal
          initialMode={mode}
          language={language}
          onClose={() => setMode(null)}
          onSuccess={() => {
            setMode(null);
            setCompleted(true);
          }}
        />
      )}
    </AuthDialogContext.Provider>
  );
}
