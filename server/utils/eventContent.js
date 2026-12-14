const FIELDS = ['eventType', 'title', 'date', 'time', 'venue', 'message', 'language', 'theme'];
const contentDefinition = {
  eventType: {
    type: String, required: true,
    enum: ['wedding', 'engagement', 'gender-reveal', 'birthday', 'baby-shower', 'anniversary', 'graduation', 'corporate', 'other'],
  },
  title: { type: String, required: true, trim: true },
  date: { type: Date, required: true },
  time: { type: String, required: true },
  venue: { type: String, required: true, trim: true },
  message: { type: String, trim: true },
  language: { type: String, enum: ['ar', 'en'], default: 'en' },
  theme: { type: String, default: 'classic-rose' },
};

function contentFields(source) {
  const fields = Object.fromEntries(FIELDS.filter(name => Object.hasOwn(source, name)).map(name => [name, source[name]]));
  if (!Object.hasOwn(fields, 'language')) fields.language = 'en';
  if (!Object.hasOwn(fields, 'theme')) fields.theme = 'classic-rose';
  return fields;
}

function sameContent(left, right) {
  return FIELDS.every(name => {
    const a = left[name];
    const b = right[name];
    if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
    const fallback = name === 'language' ? 'en' : name === 'theme' ? 'classic-rose' : '';
    return (a ?? fallback) === (b ?? fallback);
  });
}

function isLegacy(raw) {
  return !Object.hasOwn(raw, 'contentModelVersion') && !Object.hasOwn(raw, 'publishedSnapshot');
}

function publishedContent(raw) {
  if (isLegacy(raw)) return raw.status === 'published' ? contentFields(raw) : null;
  if (raw.contentModelVersion !== 2) throw new Error('Unsupported invitation representation');
  const snapshot = raw.publishedSnapshot;
  if (snapshot === null && raw.status !== 'published') return null;
  const fields = snapshot?.fields;
  const valid = fields && typeof fields === 'object' && !Array.isArray(fields) &&
    Object.keys(snapshot).every(key => ['fields', 'publishedAt', 'sourceWriteRevision'].includes(key)) &&
    Object.keys(fields).every(key => FIELDS.includes(key)) &&
    ['eventType', 'title', 'time', 'venue', 'language', 'theme'].every(key => typeof fields[key] === 'string' && fields[key].trim()) &&
    fields.date instanceof Date && Number.isFinite(fields.date.getTime()) &&
    contentDefinition.eventType.enum.includes(fields.eventType) &&
    ['en', 'ar'].includes(fields.language) && fields.theme === 'classic-rose' &&
    (fields.message == null || typeof fields.message === 'string') &&
    (snapshot.publishedAt === null || snapshot.publishedAt instanceof Date && Number.isFinite(snapshot.publishedAt.getTime())) &&
    (snapshot.sourceWriteRevision === null || typeof snapshot.sourceWriteRevision === 'string' && /^(0|[1-9]\d{0,18})$/.test(snapshot.sourceWriteRevision) && BigInt(snapshot.sourceWriteRevision) <= 9223372036854775807n);
  if (!valid) throw new Error('Published invitation requires review');
  return contentFields(fields);
}

function publicationInfo(raw) {
  const fields = publishedContent(raw);
  return {
    hasPublishedVersion: Boolean(fields),
    hasUnpublishedChanges: Boolean(fields && !sameContent(contentFields(raw), fields)),
    publishedAt: raw.publishedSnapshot?.publishedAt?.toISOString() || null,
    eventType: fields?.eventType || null,
  };
}

module.exports = { FIELDS, contentDefinition, contentFields, sameContent, isLegacy, publishedContent, publicationInfo };
