import { useAuthDialog } from '../../auth/AuthDialogContext';
import { useAuth } from '../../auth/AuthContext';
import { useEditor } from './EditorContext';
import { useEditorSession } from './useEditorSession';
import { useEditorActions } from './useEditorActions';
import EditorForm from './EditorForm';
import InvitationPreview from '../invitation-preview/InvitationPreview';
import OwnerActions from '../invitation-management/OwnerActions';
import './editor.css';
import RecoveryControls from '../invitation-management/RecoveryControls';
import { compareInvitationFields } from '../invitation-management/compareInvitationFields';
import { useEditorAutosave } from './useEditorAutosave';
import { useEditorRecovery } from './useEditorRecovery';
import EditingProgressReview from './EditingProgressReview';
import { useDraftLocator } from './useDraftLocator';
import { useEditorActivity } from './useEditorActivity';
import { useEditorLifecycle } from './useEditorLifecycle';
import { lifecyclePaused } from './editorLifecycle';
import DraftLifecycleNotice from './DraftLifecycleNotice';

const preservationMessages = {
  pending: ['Changes pending preservation.', 'التغييرات بانتظار حفظ تقدم التحرير.'],
  preserving: ['Preserving editing progress…', 'جارٍ حفظ تقدم التحرير…'],
  preserved: ['Editing progress preserved.', 'تم حفظ تقدم التحرير.'],
  saved: ['Changes saved privately.', 'تم حفظ التغييرات بشكل خاص.'],
  offline: ['Offline: progress is not backed up. Your edits remain here, but refreshing may lose them.', 'غير متصل: لم يُحفظ تقدمك على الخادم. التعديلات هنا، وقد تضيع عند تحديث الصفحة.'],
  uncertain: ['Connection interrupted — changes are still in this editor. Keep this page open while saved progress is checked.', 'انقطع الاتصال — تعديلاتك ما زالت في المحرر. أبقِ الصفحة مفتوحة أثناء التحقق من التقدم المحفوظ.'],
  conflict: ['Different server editing progress requires review. Your current edits remain here.', 'يوجد تقدم تحرير مختلف على الخادم يحتاج إلى مراجعة. تعديلاتك الحالية ما زالت هنا.'],
  unavailable: ['Editing progress could not be preserved. Your edits remain here; refreshing may lose them.', 'تعذر حفظ تقدم التحرير. تعديلاتك هنا وقد تضيع عند تحديث الصفحة.'],
  unpreserved: ['Current editing progress is not yet backed up. Edit again to resume preservation.', 'لم يُحفظ تقدم التحرير الحالي بعد. تابع التحرير لاستئناف الحفظ.'],
};

export default function EditorPage() {
  const { workspace, actions } = useEditor();
  const { canView } = useEditorSession();
  const { openAuth, language } = useAuthDialog();
  const auth = useAuth();
  const saveAction = useEditorActions();
  const preservation = useEditorAutosave();
  const recovery = useEditorRecovery();
  const lifecycle = useEditorLifecycle();
  useDraftLocator();
  useEditorActivity();

  if (!canView) {
    return (
      <section className="auth-card">
        <h1>Your invitation is kept in memory</h1>
        <p>Sign in to the same account to continue. Private details are hidden.</p>
        {!auth.authenticated && <button type="button" onClick={() => openAuth()}>Log in to continue</button>}
        <button type="button" className="auth-secondary" onClick={actions.startGuest}>Start a new invitation</button>
      </section>
    );
  }

  const event = workspace.ownership ? {
    ...workspace.confirmedSaved.fields,
    _id: workspace.ownership.eventId,
    status: workspace.confirmedSaved.status,
    slug: workspace.confirmedSaved.slug,
    publication: workspace.confirmedSaved.publication,
  } : null;

  return (
    <section className="invitation-editor" aria-label="Invitation editor">
      <DraftLifecycleNotice status={workspace.lifecycle} language={workspace.fields.language === 'ar' ? 'ar' : language}
        busy={workspace.writeBusy} onRecover={lifecycle.recover} onRefresh={lifecycle.refresh} />
      <EditingProgressReview review={recovery.review} fields={workspace.fields} busy={workspace.writeBusy}
        onAccept={recovery.acceptReview} onClose={recovery.closeReview} />
      {preservation && <p className="auth-notice" role="status" aria-label="Draft preservation"
        dir={workspace.fields.language === 'ar' ? 'rtl' : 'ltr'} lang={workspace.fields.language}>
        {preservationMessages[preservation][workspace.fields.language === 'ar' ? 1 : 0]}
      </p>}
      {!auth.authenticated && <p className="auth-notice">Guest designs are temporary. Refreshing or closing this tab loses your edits.</p>}
      {recovery.checking && <p role="status">{workspace.fields.language === 'ar' ? 'جارٍ التحقق من تقدمك المحفوظ…' : 'Checking your saved progress…'}</p>}
      {(recovery.uncertain || recovery.needsReview) && !recovery.checking && !lifecyclePaused(workspace) && <button type="button" onClick={recovery.recover}>
        {recovery.needsReview ? (workspace.fields.language === 'ar' ? 'مراجعة التغييرات المحفوظة' : 'Review saved changes')
          : (workspace.fields.language === 'ar' ? 'التحقق من التقدم المحفوظ' : 'Check saved progress')}
      </button>}
      {workspace.ownership && compareInvitationFields(workspace.fields, workspace.confirmedSaved).length > 0 && (
        <p className="auth-notice" role="status">You have unsaved changes. Choose Save Changes to save them.</p>
      )}
      {workspace.confirmedSaved?.publication?.hasUnpublishedChanges && <p className="auth-notice" role="status">
        Your changes have been saved privately. Guests will continue seeing the previously published version until you publish updates.
      </p>}
      {(workspace.ownership || workspace.operation.error) && !lifecyclePaused(workspace) && <RecoveryControls />}
      <div className="invitation-editor__workspace">
        <EditorForm
          fields={workspace.fields}
          isSaved={Boolean(workspace.ownership)}
          onChange={actions.editField}
          onSave={() => saveAction.save()}
          saving={saveAction.saving}
          disabled={saveAction.disabled}
          readOnly={workspace.lifecycle?.unwritable || ['recovery-closed', 'unavailable'].includes(workspace.lifecycle?.state)}
          error={lifecyclePaused(workspace) ? '' : saveAction.error}
        />
        <InvitationPreview fields={workspace.fields} />
      </div>
      {event && (
        <OwnerActions
          key={workspace.ownership.eventId}
          event={event}
          onSave={() => saveAction.save()}
        />
      )}

    </section>
  );
}
