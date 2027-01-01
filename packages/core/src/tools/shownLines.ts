/** The most characters of what a tool got that are shown to the person. */
const MAX_SHOWN_CHARS = 8000;

/**
 * Lines a tool got, for the person to look through. Unlike the model, they
 * have the files at hand, so a long list is cut, after a whole line, and says
 * how much more there was. It is kept with the chat, which stays small so.
 */
export function shownLines(lines: readonly string[]): string {
  let size = 0;
  const fits = lines.findIndex((line) => {
    size += line.length + 1;
    return size > MAX_SHOWN_CHARS;
  });
  // The first line is always given: each is cut by the tool already.
  const shown = lines.slice(0, fits === -1 ? lines.length : Math.max(1, fits));
  const left = lines.length - shown.length;
  return [
    ...shown,
    ...(left === 0
      ? []
      : [`[${String(left)} more ${left === 1 ? 'line' : 'lines'}, not shown here]`]),
  ].join('\n');
}
