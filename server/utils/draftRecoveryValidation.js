const { EventError } = require('./eventVersion');
const { FIELDS, contentDefinition } = require('./eventContent');

const MAX_REQUEST_BYTES = 32 * 1024;
// The legacy field payload budget plus bounded intent IDs and version tags.
const MAX_SAVE_COMMAND_BYTES = MAX_REQUEST_BYTES + 4096;
const emptyFields = () => Object.fromEntries(FIELDS.map(name => [name,
  name === 'language' ? 'en' : name === 'theme' ? 'classic-rose' : '']));

function exactKeys(value, allowed, required = allowed) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key))
    && required.every(key => Object.hasOwn(value, key));
}

function validateBody(body, allowed, required = allowed, maxBytes = MAX_REQUEST_BYTES) {
  if (!exactKeys(body, allowed, required)) throw new EventError('Invalid working-copy request');
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes) {
    throw new EventError('Working-copy request is too large', 413);
  }
}

function validateManualFields(fields, complete = false) {
  if (!exactKeys(fields, FIELDS) || !FIELDS.every(name => typeof fields[name] === 'string')) {
    throw new EventError('Invitation fields are invalid');
  }
  if (Buffer.byteLength(JSON.stringify(fields), 'utf8') > MAX_REQUEST_BYTES) {
    throw new EventError('Invitation request is too large', 413);
  }
  // Request canonicalization still runs through the actual Event/Mongoose validator.
  // Stored canonical intents/baselines need a synchronous integrity check, without
  // importing autosave's narrower size, theme or time-input restrictions.
  if (complete && (!contentDefinition.eventType.enum.includes(fields.eventType)
      || !fields.title.trim() || !fields.venue.trim() || !fields.time
      || !validDate(fields.date) || !['en', 'ar'].includes(fields.language))) {
    throw new EventError('Invitation fields are invalid');
  }
  return Object.fromEntries(FIELDS.map(name => [name, fields[name]]));
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateFields(fields) {
  const valid = exactKeys(fields, FIELDS)
    && FIELDS.every(name => typeof fields[name] === 'string')
    && ['', ...contentDefinition.eventType.enum].includes(fields.eventType)
    && ['en', 'ar'].includes(fields.language) && fields.theme === 'classic-rose'
    && fields.title.length <= 2000 && fields.venue.length <= 2000 && fields.message.length <= 10000
    && (!fields.date || validDate(fields.date))
    && (!fields.time || /^([01]\d|2[0-3]):[0-5]\d$/.test(fields.time));
  if (!valid) throw new EventError('Working-copy fields are invalid');
  return Object.fromEntries(FIELDS.map(name => [name, fields[name]]));
}

module.exports = { MAX_REQUEST_BYTES, MAX_SAVE_COMMAND_BYTES, emptyFields, exactKeys, validateBody, validateFields, validateManualFields };
