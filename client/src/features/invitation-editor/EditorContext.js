import { createContext, useContext, useSyncExternalStore } from 'react';

export const EditorContext = createContext(null);

export function useEditor() {
  const actions = useContext(EditorContext);
  if (!actions) throw new Error('useEditor requires EditorProvider');
  const workspace = useSyncExternalStore(actions.subscribe, actions.getSnapshot);
  return { workspace, actions };
}
