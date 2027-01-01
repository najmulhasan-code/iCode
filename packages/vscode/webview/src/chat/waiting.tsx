import { type ReactNode, useLayoutEffect, useRef } from 'react';
import { Bubble } from './bubble';
import { STAYS } from './replyRows';
import type { ChatStore } from '../store';
import { type SentNote, nameOf } from '../../../src/chats/shownWaiting';

/** The most of a message that is said with a control for it. */
const NAMED = 60;

/**
 * The messages that wait, under the work they were sent into: those kept for
 * later, and those the model has not read. A press on one, or its plain word,
 * brings it back into the message box.
 */
export function Waiting({
  items,
  store,
}: {
  items: readonly SentNote[];
  store: ChatStore;
}): ReactNode {
  return (
    <div className="waiting" role="group" aria-label="Messages that wait">
      {items.map((item, at) => {
        const { key, text, images, state, late } = item;
        const name = nameOf(item);
        const named = name.length > NAMED ? `${name.slice(0, NAMED)}…` : name;
        return (
          <div key={key} className="waits-item">
            {state === 'next' && (
              // Said of each, and shown above the first.
              <div className={items[at - 1]?.state === 'next' ? 'sr-only' : 'waits-word'}>Next</div>
            )}
            <div
              className={late === true ? '' : 'waits-press'}
              onClick={(event) => {
                if (
                  late !== true &&
                  (event.target as Element).closest('.bubble, .chat-image') !== null &&
                  (event.target as Element).closest('button') === null &&
                  getSelection()?.isCollapsed !== false
                ) {
                  store.takeBack(key, true);
                }
              }}
            >
              <Bubble text={text} images={images} look="waits" />
            </div>
            <div className="waits-foot">
              {state === 'unread' && <span>{late === true ? STAYS : 'Not read yet'}</span>}
              {late !== true && <AskBack id={key} named={named} store={store} />}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The words by which a message that waits is asked back. */
function AskBack({ id, named, store }: { id: number; named: string; store: ChatStore }): ReactNode {
  const words = useRef<HTMLSpanElement>(null);
  // They go once the model has read the message, also from under the cursor,
  // which would then be nowhere.
  useLayoutEffect(() => {
    const element = words.current;
    return () => {
      if (element?.contains(document.activeElement) === true) {
        store.toComposer();
      }
    };
  }, [store]);
  return (
    <span ref={words} className="waits-words">
      <button
        type="button"
        aria-label={`Edit: ${named}`}
        onClick={() => {
          store.takeBack(id, true);
        }}
      >
        Edit
      </button>
      <button
        type="button"
        aria-label={`Remove: ${named}`}
        onClick={() => {
          store.takeBack(id, false);
        }}
      >
        Remove
      </button>
    </span>
  );
}
