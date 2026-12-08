import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { EditorContext } from './EditorContext';
import { createEditorStore } from './editorStore';

export default function EditorProvider({ children, store }) {
  const [ownedStore] = useState(() => store || createEditorStore());
  const auth = useAuth();
  const location = useLocation();
  const previousOwner = useRef(null);
  useLayoutEffect(() => {
    ownedStore.writeCoordinator.syncEnvironment(auth.authenticated ? auth.user : null,
      Boolean(!auth.authenticated || auth.pending || auth.initialLoading), location.key);
    if (previousOwner.current && previousOwner.current !== auth.user?.id) ownedStore.clearPrivate();
    previousOwner.current = auth.user?.id ?? null;
    if (auth.authenticated && !auth.pending) ownedStore.bindAccount(auth.user.id);
  }, [ownedStore, auth.user, auth.authenticated, auth.pending, auth.initialLoading, location.key]);
  useLayoutEffect(() => {
    ownedStore.writeCoordinator.activate();
    return () => ownedStore.writeCoordinator.deactivate();
  }, [ownedStore]);
  return <EditorContext.Provider value={ownedStore}>{children}</EditorContext.Provider>;
}
