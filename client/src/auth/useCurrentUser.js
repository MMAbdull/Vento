import { useLayoutEffect, useRef } from 'react';
import { useAuth } from './AuthContext';

// Async UI work may complete after logout, account replacement or unmount.
export function useCurrentUser() {
  const { user } = useAuth();
  const current = useRef(null);
  useLayoutEffect(() => {
    current.current = user;
    return () => { current.current = null; };
  }, [user]);
  return current;
}
