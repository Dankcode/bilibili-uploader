/**
 * The line of an error worth reading first. Python failures put the cause on
 * the last line after pages of warnings and traceback; the full text stays in
 * the step log. Shared by the console and the server.
 */
export function errorHeadline(text) {
  const full = String(text || '').trim();
  let headline = full;
  if (/Traceback|warnings\.warn|FutureWarning/.test(full)) {
    // Last "SomethingError: message" in the text is the actual cause.
    const matches = [...full.matchAll(/(?:^|[\s.(])([A-Z][A-Za-z_]*(?:Error|Exception)): /g)];
    if (matches.length) headline = full.slice(matches.at(-1).index).trim().replace(/^[\s.(]/, '');
    // Only warnings survived (the log was cut short): keep the lead-in.
    else headline = full.split(/\s*(?:\n|Error: \/)/)[0];
  }
  headline = headline.split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
  return headline.length > 280 ? `${headline.slice(0, 277)}…` : headline;
}
