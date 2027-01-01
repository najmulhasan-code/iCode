/** The longest line that a text of a talk keeps as it was broken, in letters. */
const LONGEST_LINE = 30;

/** The longest word that fits a note as wide as a side. */
const LONGEST_FITTING = 11;

/** Whether a text of Mermaid is a talk between sides, a sequence diagram. */
export function isTalk(text: string): boolean {
  return /^\s*sequenceDiagram\b/m.test(text);
}

/**
 * Gives the notes and messages of a talk the room they need. Mermaid does not
 * break a text again that has lines of its own, and lets it run over the box of
 * a note, and it breaks a long word apart. So short lines stay as they are, in a
 * box as wide as they are. With a long one among them, the text is broken anew.
 */
export function roomForLines(text: string): string {
  if (!isTalk(text)) {
    return text;
  }
  return text.replace(
    /^(\s*(?:note\s|[^:\n]*-)[^:\n]*:)(?!\s*(?:no)?wrap:)([^\n]*)$/gim,
    (all, before: string, said: string) => {
      const lines = said.split(/<br\s*\/?>/i).map((line) => line.trim());
      if (lines.length === 1 && !said.split(/\s+/).some((word) => word.length > LONGEST_FITTING)) {
        return all;
      }
      return lines.every((line) => line.length <= LONGEST_LINE)
        ? `${before}nowrap:${said}`
        : `${before} ${lines.join(' ')}`;
    },
  );
}
