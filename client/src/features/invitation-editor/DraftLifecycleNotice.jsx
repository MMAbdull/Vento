const messages = {
  active: ['Your private draft is available. Inactivity deadline:', 'مسودتك الخاصة متاحة. موعد انتهاء فترة عدم النشاط:'],
  'expired-recoverable': ['This draft has expired. Recover it before:', 'انتهت صلاحية هذه المسودة. يمكنك استعادتها قبل:'],
  'recovery-closed': ['The recovery window has ended. This draft cannot be changed.', 'انتهت مهلة الاستعادة. لا يمكن تعديل هذه المسودة.'],
  protected: ['This invitation is protected from inactivity expiration.', 'هذه الدعوة محمية من انتهاء الصلاحية بسبب عدم النشاط.'],
  'exempt-unknown': ['This invitation is exempt from automatic draft expiration.', 'هذه الدعوة مستثناة من انتهاء صلاحية المسودات تلقائياً.'],
  unavailable: ['We could not verify this draft. Your changes remain here. Check again when connected.', 'تعذر التحقق من المسودة. تعديلاتك باقية هنا. تحقق مجدداً عند الاتصال.'],
  unresolved: ['A previous Save is still being checked. Your changes remain here. Keep this page open.', 'ما زلنا نتحقق من عملية حفظ سابقة. تعديلاتك باقية هنا. أبقِ هذه الصفحة مفتوحة.'],
};

export default function DraftLifecycleNotice({ status, language = 'en', busy = false, onRecover, onRefresh }) {
  if (!status) return null;
  const ar = language === 'ar';
  const state = status.unresolved ? 'unresolved' : status.unwritable ? 'unavailable' : status.state;
  const deadline = state === 'active' ? status.expiresAt : state === 'expired-recoverable' ? status.recoveryUntil : null;
  const message = state === 'expired-recoverable' && !onRecover
    ? ['This draft has expired. Open it to check recovery before:', 'انتهت صلاحية هذه المسودة. افتحها للتحقق من إمكانية استعادتها قبل:']
    : messages[state] ?? messages.unavailable;
  return <section className="auth-notice draft-lifecycle" aria-label={ar ? 'حالة المسودة' : 'Draft status'} lang={ar ? 'ar' : 'en'} dir={ar ? 'rtl' : 'ltr'}>
    <p role="status">{message[ar ? 1 : 0]}{' '}
      {deadline && <time dateTime={deadline}>{new Intl.DateTimeFormat(ar ? 'ar-JO' : 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(deadline))}</time>}
    </p>
    {state === 'expired-recoverable' && status.canRecover && onRecover && <button type="button" disabled={busy} onClick={onRecover}>
      {busy ? (ar ? 'جارٍ التحقق…' : 'Checking…') : (ar ? 'استعادة المسودة' : 'Recover Draft')}
    </button>}
    {['unavailable', 'unresolved'].includes(state) && onRefresh && <button type="button" disabled={busy} onClick={onRefresh}>
      {ar ? 'التحقق من حالة المسودة' : 'Check draft status'}
    </button>}
  </section>;
}
