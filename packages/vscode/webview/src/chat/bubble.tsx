import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';

/** The most lines of a message that are in sight before the person asks for the rest. */
const BUBBLE_LINES = 8;

/** What the person wrote. A very long message shows its first lines. */
export function Bubble({
  text,
  look = '',
}: {
  text: string;
  /** Of a folded task, or not read yet. */
  look?: 'past' | 'waits' | '';
}): ReactNode {
  const words = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [whole, setWhole] = useState(false);
  useLayoutEffect(() => {
    const element = words.current;
    if (element === null) {
      return undefined;
    }
    const sizes = new ResizeObserver(() => {
      if (!element.classList.contains('whole')) {
        setLong(element.scrollHeight > element.clientHeight + 1);
      }
    });
    sizes.observe(element);
    return () => {
      sizes.disconnect();
    };
  }, [text]);
  return (
    <div className={`bubble-row ${look}`}>
      <div className="bubble">
        <div
          ref={words}
          className={`bubble-words ${whole ? 'whole' : ''}`}
          style={{ WebkitLineClamp: whole ? 'none' : BUBBLE_LINES }}
        >
          {text}
        </div>
        {long && (
          <button
            type="button"
            className="more"
            aria-expanded={whole}
            onClick={() => {
              setWhole(!whole);
            }}
          >
            {whole ? 'less' : 'more'}
          </button>
        )}
      </div>
    </div>
  );
}
