import type { ChildProcess } from 'node:child_process';

/**
 * Keeps an error on a pipe of a program from ending the engine. On Windows,
 * Node 24 tells of a program that was found but could not be started, for
 * example in a folder whose path is too long, twice: on the program, where
 * its caller hears it, and on each of its pipes, where an error that no one
 * listens for ends the whole process.
 */
export function quietPipes(child: ChildProcess): void {
  for (const pipe of [child.stdin, child.stdout, child.stderr]) {
    pipe?.on('error', () => undefined);
  }
}
