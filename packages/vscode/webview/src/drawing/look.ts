import type { Look } from './messages';

/** Where each colour of a picture comes from: the variables of the chat's own styles. */
const COLOURS = {
  ground: '--talk-ground',
  ink: '--talk-ink',
  quietInk: '--talk-quiet',
  box: '--talk-box',
  edge: '--talk-waits',
  rule: '--talk-rule',
  blue: '--line-file',
  orange: '--line-look',
  green: '--line-command',
  purple: '--line-memory',
  yellow: '--word-value',
  red: '--line-bad',
  grey: '--line-tool',
} as const;

/** The size of the text of the chat that the sizes in a picture are made for, in pixels. */
const USUAL_TEXT = 14;

/** Reads the look of the chat as it is now. */
function readLook(): Look {
  // Only a real property gives a colour that is worked out, whatever it is written as.
  const probe = document.createElement('span');
  document.body.append(probe);
  const styles = getComputedStyle(probe);
  const colours = Object.fromEntries(
    Object.entries(COLOURS).map(([name, variable]) => {
      probe.style.color = `var(${variable})`;
      return [name, styles.color];
    }),
  ) as Record<keyof typeof COLOURS, string>;
  const font = styles.fontFamily;
  probe.style.fontSize = 'var(--size-panel)';
  const zoom = Number.parseFloat(styles.fontSize) / USUAL_TEXT;
  probe.remove();
  const { classList } = document.body;
  const highLight = classList.contains('vscode-high-contrast-light');
  return {
    ...colours,
    font,
    zoom,
    dark: !highLight && !classList.contains('vscode-light'),
    high: highLight || classList.contains('vscode-high-contrast'),
  };
}

let look: Look | undefined;
const told = new Set<() => void>();
let watcher: MutationObserver | undefined;

function lookAgain(): void {
  const now = readLook();
  if (JSON.stringify(now) !== JSON.stringify(look)) {
    look = now;
    for (const changed of told) {
      changed();
    }
  }
}

/** The look of the chat: the same object until it changes. */
export function currentLook(): Look {
  look ??= readLook();
  return look;
}

/** Calls back when the look has changed. VS Code then changes the classes and variables of the page. */
export function watchLook(changed: () => void): () => void {
  told.add(changed);
  if (watcher === undefined) {
    watcher = new MutationObserver(lookAgain);
    for (const element of [document.documentElement, document.body]) {
      watcher.observe(element, { attributes: true, attributeFilter: ['class', 'style'] });
    }
    lookAgain();
  }
  return () => {
    told.delete(changed);
    if (told.size === 0) {
      watcher?.disconnect();
      watcher = undefined;
      // Nothing tells of a change from here on.
      look = undefined;
    }
  };
}
