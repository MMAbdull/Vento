export const authText = {
  en: {
    login: 'Log in', signup: 'Sign up', name: 'Name', email: 'Email', password: 'Password',
    busy: 'Please wait…', close: 'Close authentication', switchLogin: 'Already have an account? Log in',
    switchSignup: 'New to Vento? Sign up', required: 'This field is required.',
    passwordRule: 'Use at least 8 characters.', failed: 'Authentication could not be completed. Please try again.',
    invalid: 'Check your email and password.', inactive: 'This account is inactive. Contact support before trying again.',
    csrf: 'The security check failed. Please submit again; no action was retried.',
    forbidden: 'This request is not allowed.', validation: 'Check your details and try again.',
    unavailable: 'Unable to contact Vento. Check your connection and try again.',
    partial: 'Your account may have been created, but sign-in could not be confirmed. Try logging in before signing up again.',
    success: 'You are signed in. Return to your invitation and choose Save or Publish to continue.',
    builder: 'Back to invitation', logout: 'Log out', logoutFailed: 'Logout was not confirmed. Your server session may still be active.',
    loggedOut: 'You are logged out.', check: 'Check session', restoring: 'Checking your session…',
  },
  ar: {
    login: 'تسجيل الدخول', signup: 'إنشاء حساب', name: 'الاسم', email: 'البريد الإلكتروني', password: 'كلمة المرور',
    busy: 'يرجى الانتظار…', close: 'إغلاق نافذة الدخول', switchLogin: 'لديك حساب؟ سجل الدخول',
    switchSignup: 'جديد في فنتو؟ أنشئ حساباً', required: 'هذا الحقل مطلوب.',
    passwordRule: 'استخدم 8 أحرف على الأقل.', failed: 'تعذر إتمام تسجيل الدخول. يرجى المحاولة مجدداً.',
    invalid: 'تحقق من البريد الإلكتروني وكلمة المرور.', inactive: 'هذا الحساب غير نشط. تواصل مع الدعم قبل المحاولة مجدداً.',
    csrf: 'فشل التحقق الأمني. أرسل الطلب مجدداً؛ لم تتم إعادة أي إجراء تلقائياً.',
    forbidden: 'هذا الطلب غير مسموح.', validation: 'تحقق من بياناتك وحاول مجدداً.',
    unavailable: 'تعذر الاتصال بفنتو. تحقق من اتصالك وحاول مجدداً.',
    partial: 'ربما تم إنشاء حسابك، لكن لم يتأكد تسجيل الدخول. حاول تسجيل الدخول قبل إنشاء الحساب مجدداً.',
    success: 'تم تسجيل الدخول. عد إلى دعوتك واضغط الحفظ أو النشر للمتابعة.',
    builder: 'العودة إلى الدعوة', logout: 'تسجيل الخروج', logoutFailed: 'لم يتأكد تسجيل الخروج. قد تبقى جلستك نشطة على الخادم.',
    loggedOut: 'تم تسجيل الخروج.', check: 'التحقق من الجلسة', restoring: 'جارٍ التحقق من جلستك…',
  },
};

export function authErrorMessage(error, mode, language) {
  const t = authText[language] || authText.en;
  if (mode === 'signup' && ['network', 'server', 'protocol', 'stale'].includes(error.kind)) return t.partial;
  if (error.status === 401) return t.invalid;
  if (error.kind === 'account' || ['Account is not active', 'Invalid or inactive account'].includes(error.message)) return t.inactive;
  if (error.status === 403) return error.message === 'CSRF validation failed' ? t.csrf : t.forbidden;
  if (error.kind === 'validation') return error.message === 'Email already registered' ? (language === 'ar' ? 'هذا البريد مسجل بالفعل. حاول تسجيل الدخول.' : 'This email is already registered. Try logging in.') : t.validation;
  if (['network', 'server'].includes(error.kind)) return t.unavailable;
  return t.failed;
}

// Only known application destinations are accepted; query/hash and external URLs are discarded.
export function safeReturnTo(value) {
  return typeof value === 'string' && (value === '/' || value === '/my-invitations' || /^\/(event|edit)\/[a-f\d]{24}$/i.test(value)) ? value : '/';
}
