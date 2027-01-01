import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';

/** How long a sheet that still asks for what it shows stays out of sight. The styles wait as long. */
const SHEET_WAITS_MS = 200;

/**
 * A small sheet that opens just above the message box. It closes when the
 * person presses Escape, presses anywhere else in the page, or moves the
 * cursor out of it. After Escape the cursor goes back to what opened it.
 * It stays open while the person is in another window.
 */
export function Sheet({
  opener,
  onClose,
  waits = false,
  roomy = false,
  children,
}: {
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** What it shows is still asked for. */
  waits?: boolean;
  /** It has its full height, because more is still to come. */
  roomy?: boolean;
  children: ReactNode;
}): ReactNode {
  const sheet = useRef<HTMLDivElement>(null);
  // One that was in sight with its full height closes up in steps around what came.
  const [seen, setSeen] = useState(!waits);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSeen(true);
    }, SHEET_WAITS_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  // The latest one is called, and the listeners are set once.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const inside = (target: EventTarget | null): boolean =>
      target instanceof Node &&
      (sheet.current?.contains(target) === true || opener.current?.contains(target) === true);
    // A press on the opener is its own to handle: it closes the sheet.
    const elsewhere = (event: Event): void => {
      if (!inside(event.target)) {
        close.current();
      }
    };
    // Before anything else hears the key: Escape closes the sheet and does
    // nothing more, wherever the cursor is, also while a reply is running.
    const escape = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing) {
        // A line inside the sheet that is typed in is left first, by its own handler.
        if (event.target instanceof Element && event.target.closest('[data-own-escape]') !== null) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        close.current();
        opener.current?.focus();
      }
    };
    document.addEventListener('pointerdown', elsewhere);
    document.addEventListener('focusin', elsewhere);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', elsewhere);
      document.removeEventListener('focusin', elsewhere);
      document.removeEventListener('keydown', escape, true);
    };
  }, [opener]);
  return (
    <div
      ref={sheet}
      className={`${waits ? 'waits' : ''} ${roomy ? 'roomy' : ''} ${seen ? 'seen' : ''} sheet z-10 mx-3 mb-0.5 flex flex-col overflow-y-auto rounded-lg border border-[var(--vscode-editorWidget-border,var(--vscode-widget-border,transparent))] bg-[var(--vscode-editorWidget-background,var(--vscode-input-background))] text-[var(--vscode-editorWidget-foreground,var(--vscode-foreground))]`}
    >
      {children}
    </div>
  );
}
