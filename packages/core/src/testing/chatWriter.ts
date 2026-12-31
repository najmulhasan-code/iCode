import { ChatFile, openChatGroup } from '../chatFile.js';
import { ChatLocks } from '../chatLock.js';
import type { JournalLine } from '../journal.js';
import { textMessage } from '../model.js';
import { stepBody, turnEndBody, turnStartBody } from '../sessionRecords.js';

// A program that writes turns into a chat that others write into as well.
// It says each thing on a line of its own: `done` with the text of a line
// once that line was answered as done, and any other outcome by its name.
//
// It is given: the folder of iCode, the chat, a name for itself, how many
// turns it is to write, and `stays` when it is to keep the chat after them.

const [root = '', name = '', me = '', turns = '1', stays] = process.argv.slice(2);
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
  const taken = await locks.take(group, name, { evenHeld });
  if (taken.outcome !== 'done') {
    return taken.outcome;
  }
  const lock = taken.value;
  const read = await ChatFile.open(group, name);
  if (read.outcome !== 'done') {
    await lock.letGo();
    return `not read: ${read.outcome}`;
  }
  const chat = read.value;
  if (chat.damage !== undefined) {
    await lock.letGo();
    return `damaged: ${chat.damage}`;
  }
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
  if (stays === undefined) {
    const end = turnEndBody({ turn, outcome: 'interrupted', why: 'core-stopped' });
    writes.push(['', [['turn-end', end]]]);
  }
  let answer = (await chat.writeWith(lock)).outcome;
  for (const [said, lines] of writes) {
    if (answer !== 'done') {
      break;
    }
    answer = (await chat.append(lines)).outcome;
    if (answer === 'done' && said !== '') {
      say(`done ${said}`);
    }
  }
  if (stays !== undefined && answer === 'done') {
    say('stays');
    // Until it is ended from outside.
    await pause(60_000);
  }
  await lock.letGo();
  return answer;
}

for (let tries = 0; written < Number(turns) && tries < 2000; tries += 1) {
  // Now and then as when the person says to go ahead while another writes.
  const answer = await writeTurn(tries % 7 === 6);
  if (answer === 'done') {
    written += 1;
  } else {
    say(answer);
    if (answer.startsWith('damaged')) {
      break;
    }
    await pause(Math.random() * 8);
  }
}
say(`wrote ${String(written)}`);
