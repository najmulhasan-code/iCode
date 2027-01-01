/**
 * A type for a new tab that no open tab has.
 *
 * VS Code gives all pages of one type the same address, and the browser runs
 * the closed-off frames of one address in one process. With a type of its
 * own, a drawing that gets stuck in one tab never holds up those of another.
 * VS Code remembers the address of every type, so numbers are used again.
 */
export function ownType(type: string, open: Iterable<string>): string {
  const taken = new Set(open);
  for (let number = 1; ; number += 1) {
    const own = `${String(number)}.${type}`;
    if (!taken.has(own)) {
      return own;
    }
  }
}
