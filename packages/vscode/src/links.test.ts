import { describe, expect, it } from 'vitest';
import { fileOfLink, validateLink } from './links';

describe('validateLink', () => {
  it.each([
    ['https://example.com', 'https://example.com/'],
    ['https://example.com/docs?q=1#part', 'https://example.com/docs?q=1#part'],
    ['HTTPS://Example.com/Path', 'https://example.com/Path'],
    ['mailto:someone@example.com', 'mailto:someone@example.com'],
    ['http://example.com/a', 'http://example.com/a'],
    ['http://127.0.0.1:8000', 'http://127.0.0.1:8000/'],
    ['http://localhost:3000/shop?q=1', 'http://localhost:3000/shop?q=1'],
  ])('allows %s', (value, canonical) => {
    expect(validateLink(value)).toBe(canonical);
  });

  it.each([
    ['a script', 'javascript:alert(1)'],
    ['a script with mixed case', 'JaVaScRiPt:alert(1)'],
    ['a script hidden by a tab', 'java\tscript:alert(1)'],
    ['a script hidden by a line break', 'https://example.com\njavascript:alert(1)'],
    ['a script behind spaces', ' javascript:alert(1)'],
    ['an encoded scheme', 'javascript&#58;alert(1)'],
    ['a percent-encoded scheme', 'javascript%3Aalert(1)'],
    ['data', 'data:text/html,<script>alert(1)</script>'],
    ['blob', 'blob:https://example.com/0c1d'],
    ['a file', 'file:///etc/passwd'],
    ['a VS Code command', 'command:workbench.action.terminal.new'],
    ['a VS Code link', 'vscode://file/C:/x'],
    ['a relative path', 'docs/readme.md'],
    ['a root-relative path', '/etc/passwd'],
    ['a fragment', '#section'],
    ['a protocol-relative address', '//example.com/x'],
    ['a backslash trick', 'https:\\\\example.com'],
    ['a user name', 'https://user@example.com'],
    ['a user name before this computer', 'http://localhost@example.com'],
    ['no host', 'http://'],
    ['a password', 'https://user:pass@example.com'],
    ['an empty string', ''],
    ['a very long address', `https://example.com/${'a'.repeat(3000)}`],
    ['a null character', 'https://example.com/\u0000'],
  ])('refuses %s', (_name, value) => {
    expect(validateLink(value)).toBe('');
  });
});

describe('fileOfLink', () => {
  it.each([
    ['index.html', { path: 'index.html' }],
    ['./src/a.ts', { path: './src/a.ts' }],
    ['my%20page.html', { path: 'my page.html' }],
    ['docs/readme.md#usage', { path: 'docs/readme.md' }],
    ['src/a.ts#L12', { path: 'src/a.ts', line: 12 }],
    ['src/a.ts#L12-L20', { path: 'src/a.ts', line: 12 }],
    ['a.ts:7', { path: 'a.ts', line: 7 }],
    ['src/a.ts:7:3', { path: 'src/a.ts', line: 7 }],
  ])('reads %s', (value, file) => {
    expect(fileOfLink(value)).toEqual(file);
  });

  it.each([
    'javascript:alert(1)',
    'javascript%3Aalert(1)',
    'command:workbench.action.terminal.new',
    'file:///etc/passwd',
    'C:/secret.txt',
    '/etc/passwd',
    '//example.com/x',
    '\\\\server\\share',
    '%2Fetc%2Fpasswd',
    '#section',
    '%zz',
    '',
    'localhost:8000',
  ])('names no file for %s', (value) => {
    expect(fileOfLink(value)).toBeUndefined();
  });
});
