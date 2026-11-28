export const GUEST_DRAFT_KEY = 'vento.guest-draft.v1';
const VERSION = 1;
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

function validFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return false;
  const keys = Object.keys(emptyFields());
  if (Object.keys(fields).length !== keys.length) return false;
  if (!keys.every(key => typeof fields[key] === 'string')) return false;
  if (!eventTypes.includes(fields.eventType) || !['en', 'ar'].includes(fields.language)) return false;
  if (fields.theme !== 'classic-rose') return false;
  if (fields.title.length > 2000 || fields.venue.length > 2000 || fields.message.length > 10000) return false;
  if (fields.date && !/^\d{4}-\d{2}-\d{2}$/.test(fields.date)) return false;
  if (fields.date) {
    const date = new Date(`${fields.date}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== fields.date) return false;
  }
  return !fields.time || /^([01]\d|2[0-3]):[0-5]\d$/.test(fields.time);
}

// Browser storage is a recovery copy, never an authentication or saved-event store.
export function createGuestDraftStorage(getStorage = () => window.sessionStorage) {
  return {
    read() {
      try {
        const raw = getStorage().getItem(GUEST_DRAFT_KEY);
        if (!raw) return { fields: null, issue: null };
        if (raw.length > 20000) return { fields: null, issue: 'invalid' };
        const record = JSON.parse(raw);
        if (!record || typeof record !== 'object' || Array.isArray(record)) return { fields: null, issue: 'invalid' };
        if (record.version !== VERSION) return { fields: null, issue: 'unsupported' };
        if (Object.keys(record).length !== 2 || !validFields(record.fields)) return { fields: null, issue: 'invalid' };
        return { fields: invitationFields(record.fields), issue: null };
      } catch (error) {
        return { fields: null, issue: error instanceof SyntaxError ? 'invalid' : 'unavailable' };
      }
    },
    write(fields) {
      const content = invitationFields(fields);
      if (!validFields(content)) return 'invalid';
      try {
        getStorage().setItem(GUEST_DRAFT_KEY, JSON.stringify({ version: VERSION, fields: content }));
        return null;
      } catch {
        return 'unavailable';
      }
    },
    clearAfterSave() {
      try {
        getStorage().removeItem(GUEST_DRAFT_KEY);
        return null;
      } catch {
        return 'cleanup';
      }
    },
    cleanupProof() {
      try { return getStorage().getItem(GUEST_DRAFT_KEY); } catch { return null; }
    },
    retryCleanup(proof) {
      try {
        if (typeof proof !== 'string') return 'changed';
        const current = getStorage().getItem(GUEST_DRAFT_KEY);
        if (current === null) return null;
        if (current !== proof) return 'changed';
        getStorage().removeItem(GUEST_DRAFT_KEY);
        return null;
      } catch { return 'cleanup'; }
    },
  };
}
