import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rulesLine } from './rulesLine';

const app = { root: join('work', 'app'), path: 'AGENTS.md' };
const web = { root: join('work', 'web'), path: 'AGENTS.md' };

describe('the line that names the project rules', () => {
  it('names the folders, and is nothing without rules', () => {
    expect(rulesLine({ files: [app, web] })).toEqual({ folders: ['app', 'web'] });
    expect(rulesLine(undefined)).toBeUndefined();
    expect(rulesLine({ files: [{ root: '/', path: 'AGENTS.md' }] })).toEqual({ folders: ['/'] });
  });

  it('names the folders below a root after the roots, and none of them as removed', () => {
    const below = { root: app.root, path: 'packages/web/AGENTS.md' };
    expect(rulesLine({ files: [app], nested: [below] })).toEqual({
      folders: ['app', 'app/packages/web'],
    });
    expect(rulesLine({ files: [], nested: [below] })).toEqual({ folders: ['app/packages/web'] });
    expect(rulesLine({ files: [], changed: true, nested: [below] })).toEqual({
      folders: ['app/packages/web'],
      note: 'The project rules were removed, and the model was told.',
    });
    expect(rulesLine({ files: [], nested: [{ root: '/', path: 'web/AGENTS.md' }] })).toEqual({
      folders: ['/web'],
    });
  });

  it('says when they changed, were cut, could not be read, or were removed', () => {
    expect(rulesLine({ files: [app], unread: [web], cut: true, changed: true })).toEqual({
      folders: ['app'],
      note:
        'They changed, and the model now has the new ones. ' +
        'They are longer than iCode gives the model, so the end is left out. ' +
        'The AGENTS.md of web could not be read.',
    });
    expect(rulesLine({ files: [], changed: true })).toEqual({
      folders: [],
      note: 'The project rules were removed, and the model was told.',
    });
  });
});
