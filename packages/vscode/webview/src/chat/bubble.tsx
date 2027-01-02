import type { ImageRef } from '@icode/protocol';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { SentImages } from '../images/images';

/** The most lines of a message that are in sight before the person asks for the rest. */
const BUBBLE_LINES = 8;

/** What the person said: their images, and under them their words. A very long message shows its first lines. */
export function Bubble({
  text,
  images,
  look = '',
}: {
  text: string;
  images?: readonly ImageRef[] | undefined;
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
      {images !== undefined && <SentImages images={images} small={look === 'past'} />}
      <div className="bubble" hidden={text === ''}>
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
