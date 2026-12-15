import { describe, expect, it } from 'vitest';
import { backgroundOutcome } from './backgroundTools.js';

describe('what the model is told of a command that keeps running', () => {
  it('says why it could not be started', () => {
    const told = backgroundOutcome('command 1', {
      result: {
        ended: 'not-started',
        output: 'The command could not be started: no such folder',
        truncated: false,
      },
      text: '',
      skipped: 0,
    });

    expect(told.content).toBe(
      'command 1 could not be started.\nThe command could not be started: no such folder',
    );
  });

  it('says how much was left out before what it gives', () => {
    expect(backgroundOutcome('command 2', { text: 'newest\n', skipped: 120 }).content).toBe(
      'command 2 still runs.\n[120 bytes it wrote before this were left out: only the newest is kept.]\nnewest\n',
    );
  });
});
