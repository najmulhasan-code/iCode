// What a screen reader is told while a reply is written.
import { type ReactNode, useEffect, useState } from 'react';
import type { ReplyPart } from '../../../src/chats/replyParts';
import type { SentNote } from '../../../src/chats/shownWaiting';
import { BACKGROUND_HINT } from '../tools/boxes';
import { linePieces } from '../tools/diffLines';
import { STAYS } from './replyRows';
import { statusOf } from './status';
import { type ChatState, waitingIn } from '../store';
import { questionAbout, questionOf } from '../tools/toolWords';

/** How long a step goes on before a screen reader is told of it. */
export const SAY_STEP_AFTER_MS = 1500;

/**
 * The words of the step at work, once it has gone on for a moment: the many
 * short steps would otherwise be read out one over the other.
 */
export function Settled({ words }: { words: string }): ReactNode {
  const [said, setSaid] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setSaid(words);
    }, SAY_STEP_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [words]);
  return said === words ? said : '';
}

/**
 * Where the messages the person sent while a reply is written stand, for a
 * screen reader. They are counted, so that each one more, and each one that
 * was read, changes the words and is said.
 */
export function waitingWords({ waiting, pending, notSent }: ChatState): string {
  const last = waiting.reduce<SentNote | undefined>(
    (latest, note) => (latest === undefined || note.key > latest.key ? note : latest),
    undefined,
  );
  const sent = pending?.parts.filter((part) => part.kind === 'sent') ?? [];
  if (notSent !== null) {
    return notSent;
  }
  if ((last ?? sent.at(-1))?.late === true) {
    return STAYS;
  }
  const count = (many: number, one: string, more: string): readonly string[] =>
    many === 0 ? [] : [many === 1 ? `Your message ${one}` : `${String(many)} messages ${more}`];
  const next = waiting.filter(({ state }) => state === 'next').length;
  return [
    ...count(sent.filter(({ state }) => state === undefined).length, 'was read', 'were read'),
    ...count(next, 'is next', 'are next'),
    ...count(waiting.length - next, 'is not read yet', 'are not read yet'),
  ].join('. ');
}

/** What a screen reader says while a request needs a yes, if one does. */
export function questionWords(parts: readonly ReplyPart[]): string | undefined {
  const waiting = waitingIn(parts);
  const [asked] = waiting;
  if (asked?.command !== undefined) {
    // The question as it stands in the chat, with the command it is about.
    const { command, background } = asked.command;
    const words = [questionOf(asked), ...command.split(/\r?\n/)].map((line) =>
      linePieces(line)
        .map((piece) => piece.text)
        .join(''),
    );
    return [...words, ...(background === true ? [BACKGROUND_HINT] : [])].join(' ');
  }
  if (asked?.change === undefined) {
    return undefined;
  }
  return waiting.length === 1
    ? questionOf(asked, (path) => path)
    : `${questionAbout(waiting)} ${waiting.flatMap(({ change }) => change?.change.path ?? []).join(', ')}`;
}

/** The words of the step that goes on now, for a screen reader, or nothing between steps. */
export function goingWords(parts: readonly ReplyPart[]): string {
  const { about, words } = statusOf(parts, []);
  return about.startsWith('call') ? words : '';
}
