import { invitationThemes } from './themes';

// Pure rendering: no auth, persistence, owner actions, RSVP or API imports.
export default function InvitationPreview({ fields }) {
  const Theme = invitationThemes[fields.theme];
  return (
    <section className="invitation-preview" aria-label="Invitation preview" lang={fields.language} dir={fields.language === 'ar' ? 'rtl' : 'ltr'}>
      <h2>{fields.language === 'ar' ? 'معاينة الدعوة' : 'Invitation preview'}</h2>
      {Theme ? <Theme event={fields} preview /> : <p>Theme not found</p>}
    </section>
  );
}
