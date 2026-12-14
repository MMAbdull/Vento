import { useEffect, useSyncExternalStore } from 'react';
import { AuthContext } from './AuthContext';
import { authStore } from './authStore';

export default function AuthProvider({ children, store = authStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => {
    const disconnect = store.connectSessionNotifications?.();
    store.initialize();
    return disconnect;
  }, [store]);
  return <AuthContext.Provider value={{ ...state, authenticated: state.status === 'authenticated',
    login: store.login, register: store.register, logout: store.logout, restore: store.restore, activity: store.activity,
  }}>{children}</AuthContext.Provider>;
}
