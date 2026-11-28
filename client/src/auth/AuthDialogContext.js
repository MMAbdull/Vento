import { createContext, useContext } from 'react';

export const AuthDialogContext = createContext(null);

export function useAuthDialog() {
  const dialog = useContext(AuthDialogContext);
  if (!dialog) throw new Error('useAuthDialog requires AuthDialogProvider');
  return dialog;
}
