import { useState } from 'react';
import { EditorContext } from './EditorContext';
import { createEditorStore } from './editorStore';

export default function EditorProvider({ children, store }) {
  const [ownedStore] = useState(() => store || createEditorStore());
  return <EditorContext.Provider value={ownedStore}>{children}</EditorContext.Provider>;
}
