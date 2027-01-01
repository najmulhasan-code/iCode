import { ChatFile, openChatGroup } from '../chats/chatFile.js';
import { ChatLocks } from '../chats/chatLock.js';
import type { JournalLine } from '../chats/journal.js';
import { textMessage } from '../providers/model.js';
import { stepBody, turnEndBody, turnStartBody } from '../chats/sessionRecords.js';

// A program that writes turns into a chat that others write into as well.
// It says each thing on a line of its own: `done` with the text of a line
// once that line was answered as done, and any other outcome by its name.
//
// It is given: the folder of iCode, the chat, a name for itself, how many
// turns it is to write, and how: `stays` keeps the chat after the first
// answer, and `unlocked` writes without a lock. Without one it only tries each
// turn once, since two windows can then stop one another for long.

const [root = '', name = '', me = '', turns = '1', how] = process.argv.slice(2);
/** It ends before the test that started it does. */
const LONGEST_MS = 40_000;
const REQUEST = { adapter: 'a', model: 'm', builder: 1 };
const say = (text: string): void => {
  process.stdout.write(`${text}\n`);
};
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const group = await openChatGroup(root, ['/work/site']);
const locks = new ChatLocks();
let written = 0;

/** Takes the chat and writes one turn, as far as it is let. */
async function writeTurn(evenHeld: boolean): Promise<string> {
  const taken = how === 'unlocked' ? undefined : await locks.take(group, name, { evenHeld });
  if (taken !== undefined && taken.outcome !== 'done') {
    return taken.outcome;
  }
  const lock = taken?.value;
  const read = await ChatFile.open(group, name);
  if (read.outcome !== 'done') {
    lock?.letGo();
    return `not read: ${read.outcome}`;
  }
  const chat = read.value;
  const { openTurn, turns: turn } = chat.state;
  const text = `${me} ${String(written)}`;
  const start: JournalLine = ['turn-start', turnStartBody({ turn, user: text, request: REQUEST })];
  const left: JournalLine[] =
    openTurn === undefined
      ? []
      : [
          [
            'turn-end',
            turnEndBody({ turn: openTurn, outcome: 'interrupted', why: 'core-stopped' }),
          ],
        ];
  const writes: [string, JournalLine[]][] = [
    [text, [...left, start]],
    [
      `${text} answer`,
      [['step', stepBody({ turn, index: 0, message: textMessage('assistant', `${text} answer`) })]],
    ],
  ];
  if (how !== 'stays') {
    const end = turnEndBody({ turn, outcome: 'interrupted', why: 'core-stopped' });
    writes.push(['', [['turn-end', end]]]);
  }
  let answer = 'done';
  for (const [said, lines] of writes) {
    answer = (lock?.mine() ?? true) ? (await chat.append(lines)).outcome : 'taken';
    if (answer !== 'done') {
      break;
    }
    if (said !== '') {
      say(`done ${said}`);
    }
  }
  if (how === 'stays' && answer === 'done') {
    say('stays');
    // Until it is ended from outside.
    await pause(60_000);
  }
  lock?.letGo();
  return answer;
}

let forced = 0;
for (
  let tries = 1;
  (how === 'unlocked' ? tries <= Number(turns) : written < Number(turns)) &&
  performance.now() < LONGEST_MS;
  tries += 1
) {
  // Now and then as when the person says to go ahead while another writes.
  const evenHeld = tries % 7 === 0 && forced < 3;
  forced += evenHeld ? 1 : 0;
  const answer = await writeTurn(evenHeld);
  if (answer === 'done') {
    written += 1;
  } else {
    say(answer);
  }
  await pause(Math.random() * 8);
}
say(`wrote ${String(written)}`);
