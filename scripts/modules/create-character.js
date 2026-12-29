/**
 * Create a character in Archivist. The backstory is optional, so one that is
 * too long is left out instead of losing the whole character.
 * @param {object} archivistApi - `createCharacter`
 * @param {string} apiKey
 * @param {object} payload
 * @returns {Promise<object>} the API result, with the payload it is for as `sent`
 */
export async function createCharacterWithOptionalBackstory(
  archivistApi,
  apiKey,
  payload
) {
  const res = await archivistApi.createCharacter(apiKey, payload);
  if (!res.isBackstoryTooLong) return { ...res, sent: payload };
  const sent = { ...payload };
  delete sent.backstory;
  return { ...(await archivistApi.createCharacter(apiKey, sent)), sent };
}
