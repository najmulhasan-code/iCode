import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, isInitializeParams, isSupportedVersion } from './initialize.js';

const WHOLE = { protocolVersion: 1, client: { name: 'vscode', version: '0.0.0' } };

describe('isInitializeParams', () => {
  it('accepts a version and a client description', () => {
    const params = { protocolVersion: 1, client: { name: 'vscode', version: '0.0.0' } };
    expect(isInitializeParams(params)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a version given as text', { protocolVersion: '1', client: { name: 'a', version: '1' } }],
    ['a missing client', { protocolVersion: 1 }],
    ['a client without a version', { protocolVersion: 1, client: { name: 'a' } }],
    ['a storage that is no object', { ...WHOLE, storage: '/folder' }],
    ['a storage that is nothing', { ...WHOLE, storage: null }],
    ['a storage without folders', { ...WHOLE, storage: { root: '/folder' } }],
    ['a storage whose folder is no text', { ...WHOLE, storage: { root: '/folder', folders: [1] } }],
    ['a storage whose root is no text', { ...WHOLE, storage: { root: 1, folders: [] } }],
    ['a workspace that is no object', { ...WHOLE, workspace: '/folder' }],
    ['a workspace without folders', { ...WHOLE, workspace: { folders: [] } }],
    ['a workspace whose folder is no text', { ...WHOLE, workspace: { folders: [1] } }],
    [
      'a workspace with more folders than one may have',
      { ...WHOLE, workspace: { folders: Array.from({ length: 65 }, () => '/folder') } },
    ],
    [
      'a workspace whose search program is no text',
      { ...WHOLE, workspace: { folders: ['/folder'], searchProgram: 1 } },
    ],
    ['a word on approvals that is no yes or no', { ...WHOLE, approvals: 'yes' }],
  ])('rejects %s', (_name, value) => {
    expect(isInitializeParams(value)).toBe(false);
  });

  it.each([true, false])('accepts a client that says whether it shows changes: %s', (approvals) => {
    expect(isInitializeParams({ ...WHOLE, approvals })).toBe(true);
  });

  it('accepts a storage with a root and folders', () => {
    expect(isInitializeParams({ ...WHOLE, storage: { root: '/folder', folders: ['/one'] } })).toBe(
      true,
    );
  });
});

describe('the workspace in the params of initialize', () => {
  it('is accepted with folders, and with a search program', () => {
    expect(isInitializeParams({ ...WHOLE, workspace: { folders: ['/one', '/two'] } })).toBe(true);
    expect(
      isInitializeParams({
        ...WHOLE,
        workspace: { folders: ['/one'], searchProgram: '/bin/rg' },
      }),
    ).toBe(true);
  });
});

describe('isSupportedVersion', () => {
  it('accepts the current version and rejects others', () => {
    expect(isSupportedVersion(PROTOCOL_VERSION)).toBe(true);
    expect(isSupportedVersion(PROTOCOL_VERSION + 1)).toBe(false);
    expect(isSupportedVersion(0)).toBe(false);
  });
});

describe('a client that shows commands', () => {
  it('says so with a yes or a no, and nothing else', () => {
    const whole = { protocolVersion: 1, client: { name: 'vscode', version: '0.0.0' } };
    expect(isInitializeParams({ ...whole, approvals: true, commands: true })).toBe(true);
    expect(isInitializeParams({ ...whole, commands: false })).toBe(true);
    expect(isInitializeParams({ ...whole, commands: 'yes' })).toBe(false);
  });
});

describe('a client that draws', () => {
  it('names the kinds it draws, and no others', () => {
    expect(isInitializeParams({ ...WHOLE, drawings: ['mermaid', 'picture'] })).toBe(true);
    expect(isInitializeParams({ ...WHOLE, drawings: [] })).toBe(true);
    expect(isInitializeParams({ ...WHOLE, drawings: ['svg'] })).toBe(false);
    expect(isInitializeParams({ ...WHOLE, drawings: 'mermaid' })).toBe(false);
  });
});
