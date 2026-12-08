import Dialog from '../../components/Dialog';
import { FIELD_LABELS, readableValue, editableFields } from '../invitation-management/compareInvitationFields';

export default function EditingProgressReview({ review, fields, busy, onAccept, onClose }) {
  if (!review) return null;
  const serverFields = review.event ? editableFields(review.event) : review.copy.fields;
  const differences = Object.keys(FIELD_LABELS).filter(key => fields[key] !== serverFields[key]);
  const arabic = fields.language === 'ar';
  return <Dialog title={arabic ? 'مراجعة التغييرات المحفوظة' : 'Review different saved changes'} onClose={onClose}>
    <p>{arabic ? 'ستبقى تعديلاتك في المحرر. المتابعة تعتمد النسخة المحفوظة للمقارنة فقط؛ لا تحفظ ولا تنشر دعوتك.'
      : 'Your edits will stay in this editor. Continuing accepts the saved version for comparison only; it does not save or publish your invitation.'}</p>
    {differences.length ? <table className="invitation-differences">
      <thead><tr><th>Field</th><th>Server saved</th><th>Current editor</th></tr></thead>
      <tbody>{differences.map(key => <tr key={key}><th scope="row">{FIELD_LABELS[key]}</th>
        <td>{readableValue(serverFields[key], key)}</td><td>{readableValue(fields[key], key)}</td></tr>)}</tbody>
    </table> : <p>{arabic ? 'الحقول متطابقة؛ تغيرت معلومات النسخة المحفوظة فقط.' : 'The fields match; only saved-version information changed.'}</p>}
    <button type="button" disabled={busy} onClick={onAccept}>{arabic ? 'الاحتفاظ بتعديلاتي' : 'Keep my edits'}</button>
    <button type="button" onClick={onClose}>{arabic ? 'إلغاء' : 'Cancel'}</button>
  </Dialog>;
}
