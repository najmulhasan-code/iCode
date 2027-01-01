import { expect, it, vi } from 'vitest';
import { renderChatHtml } from './chatView';

vi.mock('vscode', () => ({}));

it('lets the page load an image that holds its own content, and none from an address', () => {
  const page = renderChatHtml('https://own.example', 'style.css', 'main.js', 1);

  expect(/img-src ([^;]*);/.exec(page)?.[1]).toBe('data:');
});
