export function validateRSVP(fields) {
  const guestName = fields.guestName.trim();
  const message = fields.message.trim();
  const guestCount = fields.status === 'not-attending' ? 0 : Number(fields.guestCount);
  const forbiddenName = [...guestName].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  if (!guestName || guestName.length > 200 || !/[\p{L}\p{N}]/u.test(guestName) || forbiddenName) throw new Error('Enter a guest name containing a letter or number (maximum 200 characters).');
  if (!['attending', 'not-attending'].includes(fields.status)) throw new Error('Choose a valid attendance status.');
  if (!Number.isSafeInteger(guestCount) || (fields.status === 'attending' && guestCount < 1)) throw new Error('Enter a positive whole guest count.');
  const forbiddenMessage = [...message].some(character => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && ![9, 10, 13].includes(code));
  });
  if (message.length > 2000 || forbiddenMessage) throw new Error('Message must be valid text of at most 2000 characters.');
  return { guestName, status: fields.status, guestCount, message };
}
