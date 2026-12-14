const DAY_MS = 24 * 60 * 60 * 1000;
const INACTIVITY_MS = 30 * DAY_MS;
const RECOVERY_MS = 7 * DAY_MS;

function validDate(value) {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function canonicalLifecycle(value, { workingCopy = false } = {}) {
  const allowed = ['version', 'enrolledAt', ...(workingCopy ? [] : ['lastMeaningfulActivityAt'])];
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !allowed.includes(key))
      || !['version', 'enrolledAt'].every(key => Object.hasOwn(value, key))
      || value.version !== 1 || !validDate(value.enrolledAt)) {
    throw new TypeError('Invalid draft lifecycle metadata');
  }
  const result = { version: 1, enrolledAt: new Date(value.enrolledAt) };
  if (Object.hasOwn(value, 'lastMeaningfulActivityAt')) {
    const activity = value.lastMeaningfulActivityAt;
    if (activity !== null && (!validDate(activity) || activity < value.enrolledAt)) {
      throw new TypeError('Invalid draft lifecycle activity');
    }
    result.lastMeaningfulActivityAt = activity === null ? null : new Date(activity);
  }
  return result;
}

const unavailable = () => ({ state: 'unavailable', expiresAt: null, recoveryUntil: null });

// The caller supplies the invitation-specific protection decision and server time.
// This policy never loads data, issues receipts, advances clocks or enforces writes.
function evaluateDraftLifecycle(record, { protectionDecision, now }) {
  if (!record || !validDate(now) || !['verified-unpaid', 'protected', 'unknown'].includes(protectionDecision)) {
    return unavailable();
  }
  const workingCopy = Object.hasOwn(record, 'scopeKind');
  const validStatus = workingCopy ? ['new', 'existing'].includes(record.scopeKind)
    : ['draft', 'published', 'unpublished'].includes(record.status);
  if (!validStatus) return unavailable();
  if (protectionDecision === 'protected' || record.status === 'published'
      || record.publishedSnapshot != null) {
    return { state: 'protected', expiresAt: null, recoveryUntil: null };
  }
  let metadata;
  try {
    if (Object.hasOwn(record, 'lifecycle')) metadata = canonicalLifecycle(record.lifecycle, { workingCopy });
  } catch {
    return unavailable();
  }
  if (!metadata || protectionDecision === 'unknown') {
    return { state: 'exempt-unknown', expiresAt: null, recoveryUntil: null };
  }
  const activity = workingCopy ? record.lastMeaningfulActivityAt : metadata.lastMeaningfulActivityAt;
  if (activity != null && (!validDate(activity) || activity < metadata.enrolledAt)) return unavailable();
  const anchor = activity ?? metadata.enrolledAt;
  const expiresAt = new Date(anchor.getTime() + INACTIVITY_MS);
  const recoveryUntil = new Date(expiresAt.getTime() + RECOVERY_MS);
  if (anchor > now || !validDate(expiresAt) || !validDate(recoveryUntil)) return unavailable();
  const state = now < expiresAt ? 'active' : now < recoveryUntil ? 'expired-recoverable' : 'recovery-closed';
  return { state, expiresAt, recoveryUntil };
}

// Calculates a prospective metadata transition only; persistence/CAS is M6-03+.
function recoveredLifecycle(record, context) {
  if (evaluateDraftLifecycle(record, context).state !== 'expired-recoverable') {
    throw new TypeError('Draft is not eligible for explicit recovery');
  }
  const workingCopy = Object.hasOwn(record, 'scopeKind');
  const lifecycle = canonicalLifecycle(record.lifecycle, { workingCopy });
  if (workingCopy) return { lifecycle, lastMeaningfulActivityAt: new Date(context.now) };
  return { lifecycle: { ...lifecycle, lastMeaningfulActivityAt: new Date(context.now) } };
}

module.exports = { DAY_MS, INACTIVITY_MS, RECOVERY_MS, canonicalLifecycle, evaluateDraftLifecycle, recoveredLifecycle };
