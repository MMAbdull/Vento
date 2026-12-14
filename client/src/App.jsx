import { Route, Routes } from 'react-router-dom';
import ApplicationLayout from './ApplicationLayout';
import AuthDialogProvider from './auth/AuthDialogProvider';
import EditorProvider from './features/invitation-editor/EditorProvider';
import EditorRoute from './features/invitation-editor/EditorRoute';
import AuthPage from './pages/AuthPage';
import PublicInvitation from './pages/PublicInvitation';
import EventManagement from './pages/EventManagement';
import MyInvitationsPage from './features/invitation-management/MyInvitationsPage';

export default function App() {
  return (
    <EditorProvider>
      <AuthDialogProvider>
        <Routes>
          <Route element={<ApplicationLayout />}>
            <Route path="/" element={<EditorRoute />} />
            <Route path="/edit/:id" element={<EditorRoute />} />
            <Route path="/draft/:draftId" element={<EditorRoute />} />
            <Route path="/login" element={<AuthPage mode="login" />} />
            <Route path="/signup" element={<AuthPage mode="signup" />} />
            <Route path="/event/:id" element={<EventManagement />} />
            <Route path="/my-invitations" element={<MyInvitationsPage />} />
            <Route path="/invite/:eventType/:slug" element={<PublicInvitation />} />
          </Route>
        </Routes>
      </AuthDialogProvider>
    </EditorProvider>
  );
}
