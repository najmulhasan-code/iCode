/**
 * Text of a model or a tool as a few words for a person: on one line, and no
 * longer than it may be. Nothing when no words are left.
 */
export function oneLine(text: string, most: number): string | undefined {
  // Control characters, line breaks among them, become spaces.
  // eslint-disable-next-line no-control-regex
  const line = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  if (line === '') {
    return undefined;
  }
  if (line.length <= most) {
    return line;
  }
  // Cut on a whole character, with a mark that it was cut.
  const cut = line.slice(0, most - 1);
  const last = cut.charCodeAt(cut.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut}\u2026`;
}
