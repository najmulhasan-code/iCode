/**
 * A line that holds a text, of at most so many bytes: a text that is too long
 * loses its middle. Nothing when not even the rest of the line fits.
 *
 * @param line Writes the line with the text it is given.
 */
export function lineWithin(
  text: string,
  most: number,
  line: (text: string) => string,
): string | undefined {
  const whole = line(text);
  if (Buffer.byteLength(whole) <= most) {
    return whole;
  }
  // How many bytes a character takes in the line depends on the character,
  // so the longest cut that fits is looked for, by halving.
  let found: string | undefined;
  let low = 0;
  let high = Math.floor(Math.min(text.length, most) / 2);
  while (low <= high) {
    const half = Math.floor((low + high) / 2);
    // Never half of a character that is written as two.
    const start = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, '');
    const end = text.slice(text.length - half).replace(/^[\uDC00-\uDFFF]/, '');
    const left = String(text.length - start.length - end.length);
    const cut = line(`${start} [${left} characters are left out here] ${end}`);
    if (Buffer.byteLength(cut) <= most) {
      found = cut;
      low = half + 1;
    } else {
      high = half - 1;
    }
  }
  return found;
}
