import path from 'node:path';

/**
 * The whole path of a file named in a chat, or nothing when it is outside
 * the folders of the workspace. Like the engine, it reads a relative path
 * from the first folder. The name comes from a page, which is not trusted.
 */
export function namedFile(
  name: string,
  folders: readonly string[],
  way: Pick<typeof path, 'resolve' | 'relative' | 'isAbsolute' | 'sep'> = path,
): string | undefined {
  const [first] = folders;
  if (first === undefined || name.trim() === '' || name.includes('\0')) {
    return undefined;
  }
  const whole = way.resolve(first, name);
  const inside = folders.some((folder) => {
    const rest = way.relative(folder, whole);
    return (
      rest !== '' && rest !== '..' && !rest.startsWith(`..${way.sep}`) && !way.isAbsolute(rest)
    );
  });
  return inside ? whole : undefined;
}
