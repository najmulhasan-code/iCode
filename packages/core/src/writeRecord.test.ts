import { describe, expect, it } from 'vitest';
import { WriteRecord, writeKey } from './writeRecord.js';

const a = {};
const b = {};
const file = writeKey('/work/f.txt');

describe('the record of when each conversation wrote', () => {
  it('counts what another one wrote while a window was open, also a write still going on', () => {
    const record = new WriteRecord();
    const window = record.window(a);
    // Written after the command ended and before the snapshot after it.
    record.writing(b, ['/work/f.txt']).end();
    // Begun during the snapshot after the command, and not over yet.
    const going = record.writing(b, ['/work/g.txt']);
    const others = window.others();
    window.end();
    going.end();

    expect([...others.paths].sort()).toEqual([file, writeKey('/work/g.txt')].sort());
    expect(others.unknown).toBe(false);
  });

  it('does not count its own writes, nor writes over before the window began', () => {
    const record = new WriteRecord();
    record.writing(b, ['/work/f.txt']).end();
    const window = record.window(a);
    record.writing(a, ['/work/f.txt']).end();
    const others = window.others();
    window.end();

    expect(others).toEqual({ paths: new Set(), unknown: false });
    // Nothing is kept once no window is open.
    expect(record.size).toBe(0);
  });

  it('counts a window of another one, or writes of unknown paths, as touching every path', () => {
    const record = new WriteRecord();
    const mine = record.window(a);
    const theirs = record.window(b);
    expect(mine.others().unknown).toBe(true);
    expect(theirs.others().unknown).toBe(true);
    theirs.end();
    mine.end();

    const later = record.window(a);
    record.writing(b).end();
    expect(later.others().unknown).toBe(true);
    later.end();
  });
});
