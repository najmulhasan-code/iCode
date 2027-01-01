/**
 * Says that a picture has something in it that this painter does not know. A
 * file that differs from the picture on the page would be worse than none.
 */
export function cannot(what: string): never {
  throw new Error(`it has ${what}, which cannot be put into an image`);
}
