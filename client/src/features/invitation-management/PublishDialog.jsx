import Dialog from '../../components/Dialog';
import { FIELD_LABELS, readableValue } from './compareInvitationFields';

export default function PublishDialog({ workflow, onSave }) {
  const { dialog, differences, blocked } = workflow;
  if (!dialog) return null;
  const confirming = dialog.stage === 'confirm';
  const updating = dialog.snapshot.status === 'published';
  return (
    <Dialog title={confirming ? updating ? 'Confirm publication updates' : 'Confirm publication of saved version' : 'Unsaved invitation changes'} onClose={workflow.close} showClose={false}>
      {confirming ? <>
        <p>Publish only this verified private saved draft. It will replace the version guests see. Unsaved editor fields will stay unchanged.</p>
        <dl>
          {Object.entries(FIELD_LABELS).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{readableValue(dialog.snapshot.fields[key], key)}</dd></div>)}
          <dt>Saved time</dt><dd>{dialog.snapshot.updatedAt || 'Unavailable'}</dd>
          <dt>Version</dt><dd>Saved version {dialog.snapshot.contentTag.split(':')[2]} · {dialog.snapshot.contentTag.slice(-12)}</dd>
        </dl>
        <button type="button" disabled={blocked} onClick={workflow.confirm}>Confirm Publish</button>
        <button type="button" className="auth-secondary" onClick={workflow.close}>Cancel</button>
      </> : <>
        <table className="invitation-differences">
          <thead><tr><th>Field</th><th>Last saved</th><th>Current</th></tr></thead>
          <tbody>{differences.map(change => <tr key={change.key}>
            <th scope="row">{change.label}</th><td>{readableValue(change.previous, change.key)}</td><td>{readableValue(change.current, change.key)}</td>
          </tr>)}</tbody>
        </table>
        <button type="button" disabled={blocked} onClick={() => { workflow.close(); onSave(); }}>Save Changes</button>
        <button type="button" disabled={blocked} onClick={() => workflow.verify(true)}>Publish Last Saved Version</button>
        <button type="button" className="auth-secondary" onClick={workflow.close}>Cancel</button>
      </>}
    </Dialog>
  );
}
