import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatFile, type ChatGroup, openChatGroup } from './chatFile.js';
import { ChatLocks } from './chatLock.js';

// Windows that are processes of their own and write into one chat on the
// real disk. Which of them is faster is not known, so every outcome that is
// right is taken: what is asked is only that no line that was answered as
// done is missing, and that the chat reads as whole.

const WRITER = fileURLToPath(new URL('../dist/testing/chatWriter.js', import.meta.url));

let base: string;
let root: string;
let group: ChatGroup;
let name: string;
const started: ChildProcess[] = [];

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'icode-lock-race-'));
  root = join(base, 'home');
  group = await openChatGroup(root, ['/work/site']);
  const made = await ChatFile.create(group, { at: Date.now() });
  if (made.outcome !== 'done') {
    throw new Error(`the chat was not made: ${made.outcome}`);
  }
  name = made.value.name;
});

afterEach(async () => {
  for (const child of started.splice(0)) {
    child.kill('SIGKILL');
  }
  await rm(base, { recursive: true, force: true, maxRetries: 10 });
});

/** Starts a window that writes turns. Gives what it says, and the end of it. */
function writer(...given: string[]): {
  child: ChildProcess;
  said: string[];
  ended: Promise<unknown>;
} {
  const child = spawn(process.execPath, [WRITER, root, name, ...given], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  started.push(child);
  const said: string[] = [];
  let rest = '';
  child.stdout.setEncoding('utf8').on('data', (piece: string) => {
    const lines = (rest + piece).split('\n');
    rest = lines.pop() ?? '';
    said.push(...lines);
  });
  return { child, said, ended: once(child, 'close') };
}

/** The texts of the chat as it is on the disk now, which must be whole. */
async function texts(): Promise<string[]> {
  const read = await ChatFile.open(group, name);
  if (read.outcome !== 'done') {
    throw new Error(`the chat was not read: ${read.outcome}`);
  }
  expect(read.value.damage).toBeUndefined();
  expect(read.value.bytes).toBeGreaterThan(0);
  return read.value.reading.display.flatMap((entry) => ('text' in entry ? [entry.text] : []));
}

const doneOf = (said: readonly string[]): string[] =>
  said.filter((line) => line.startsWith('done ')).map((line) => line.slice('done '.length));

describe('two windows that write into one chat', () => {
  it('lose no line that was answered as done, and leave the chat whole', async () => {
    const one = writer('one', '12');
    const other = writer('other', '12');
    await Promise.all([one.ended, other.ended]);

    const said = [...one.said, ...other.said];
    expect(said.filter((line) => /damaged|empty|missing|conflict/.test(line))).toEqual([]);
    expect([one.said.at(-1), other.said.at(-1)]).toEqual(['wrote 12', 'wrote 12']);
    const held = await texts();
    expect(doneOf(said).filter((text) => !held.includes(text))).toEqual([]);
    expect(await new ChatLocks().look(group, name)).toBe('free');
  }, 60_000);

  it('go on after one of them was ended by force in the middle of its turn', async () => {
    const killed = writer('killed', '1', 'stays');
    while (!killed.said.includes('stays')) {
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 10)), killed.ended]);
      expect(killed.child.exitCode).toBeNull();
    }
    expect(await new ChatLocks().look(group, name)).toBe('held');
    killed.child.kill('SIGKILL');
    await killed.ended;

    const next = [writer('one', '3'), writer('other', '3')];
    await Promise.all(next.map(({ ended }) => ended));

    const said = [killed, ...next].flatMap((window) => window.said);
    expect(next.map((window) => window.said.at(-1))).toEqual(['wrote 3', 'wrote 3']);
    const held = await texts();
    expect(doneOf(said)).toContain('killed 0 answer');
    expect(doneOf(said).filter((text) => !held.includes(text))).toEqual([]);
  }, 60_000);
});
