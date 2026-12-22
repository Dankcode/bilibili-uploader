/**
 * Text rules shared by the Studio page editor (scripts/studio_edit_dom.mjs),
 * the app and the agent bridge, so all three agree on what "the same
 * description" and "a description YouTube accepts" mean.
 */
export const DESCRIPTION_LIMIT = 5000;

/** Studio may turn spaces into no-break spaces and trim line ends; those are not changes. */
export function normalizeText(value) {
  return String(value ?? '').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').split('\n').map((line) => line.trimEnd()).join('\n').trim();
}

/** YouTube's own limits for a description, checked before anything opens. Empty string = fine. */
export function descriptionProblem(text) {
  const value = String(text ?? '');
  if (value.length > DESCRIPTION_LIMIT) return `Descriptions are limited to 5,000 characters (this one has ${value.length.toLocaleString('en')})`;
  if (/[<>]/.test(value)) return 'YouTube does not allow < or > in descriptions';
  return '';
}
