// Field utilities retained at their established import path. No browser persistence.
// Legacy key is exported only for regression fixtures proving old records are ignored.
export const GUEST_DRAFT_KEY = 'vento.guest-draft.v1';
export const eventTypes = ['', 'wedding', 'engagement', 'gender-reveal', 'birthday', 'baby-shower', 'anniversary', 'graduation', 'corporate', 'other'];

export function emptyFields() {
  return {
    eventType: '',
    title: '',
    date: '',
    time: '',
    venue: '',
    message: '',
    language: 'en',
    theme: 'classic-rose',
  };
}

export function invitationFields(source) {
  return Object.fromEntries(Object.keys(emptyFields()).map(key => [key, source[key]]));
}
