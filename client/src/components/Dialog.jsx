import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';

export default function Dialog({ title, children, onClose, language = 'en', closeLabel = 'Close dialog', initialFocus = 'h2', showClose = true }) {
  const headingId = useId();
  const dialog = useRef(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    const previous = document.activeElement;
    const main = document.getElementById('vento-content');
    const wasInert = main?.inert;
    const overflow = document.body.style.overflow;
    if (main) main.inert = true;
    document.body.style.overflow = 'hidden';
    dialog.current.querySelector(initialFocus)?.focus();
    const focusable = () => [...dialog.current.querySelectorAll('button:not(:disabled), input:not(:disabled), a[href]')];
    function keydown(event) {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); }
      if (event.key !== 'Tab') return;
      const items = focusable();
      const index = items.indexOf(document.activeElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); items.at(-1)?.focus(); }
      else if (!event.shiftKey && (index < 0 || index === items.length - 1)) { event.preventDefault(); items[0]?.focus(); }
    }
    function contain(event) {
      if (!dialog.current.contains(event.target)) (focusable()[0] || dialog.current).focus();
    }
    document.addEventListener('keydown', keydown);
    document.addEventListener('focusin', contain);
    return () => {
      document.removeEventListener('keydown', keydown);
      document.removeEventListener('focusin', contain);
      document.body.style.overflow = overflow;
      if (main) main.inert = wasInert;
      if (previous?.isConnected) previous.focus();
      else main?.focus();
    };
  }, [initialFocus]);
  useEffect(() => { dialog.current.querySelector(initialFocus)?.focus(); }, [title, initialFocus]);

  return createPortal(
    <div className="auth-overlay">
      <section ref={dialog} className="auth-card auth-dialog" role="dialog" aria-modal="true" aria-labelledby={headingId}
        lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'} tabIndex={-1}>
        {showClose && <button className="auth-close auth-secondary" type="button" onClick={onClose} aria-label={closeLabel}>×</button>}
        <h2 id={headingId} tabIndex={-1}>{title}</h2>
        {children}
      </section>
    </div>, document.body,
  );
}
