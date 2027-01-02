import { type ReactNode, useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import { usedTools } from '../../src/chats/replyParts';
import type { RulesLine } from '../../src/panelProtocol';
import { IconButton } from './controls/controls';
import { Thread } from './chat/conversation';
import { ImagesHere } from './images/images';
import { PictureWays } from './drawing/ways';
import type { ChatState, ChatStore } from './store';
import { stopsReply } from './chat/timing';
import { Welcome } from './chat/welcome';
import { Settled, waitingWords, questionWords, goingWords } from './chat/screenReader';
import { Composer } from './chat/composer';
import { History } from './chat/chatList';

export function App({ store }: { store: ChatStore }): ReactNode {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const { textSize } = state;
  useLayoutEffect(() => {
    if (textSize !== null) {
      document.documentElement.style.setProperty('--chat-font-size', `${String(textSize)}px`);
    }
  }, [textSize]);
  return (
    <PictureWays value={store.pictures}>
      <ImagesHere value={store.images}>
        {state.history === null ? (
          <Chat store={store} state={state} />
        ) : (
          <History store={store} state={state} />
        )}
      </ImagesHere>
    </PictureWays>
  );
}

function Chat({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const empty = state.entries.length === 0 && state.pending === null;
  const working = state.pending !== null;
  // Escape stops the reply, wherever the cursor is. Anything that takes the
  // key first, such as the open details of the meter, keeps it.
  useEffect(() => {
    if (!working) {
      return undefined;
    }
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (stopsReply(event, true)) {
        event.preventDefault();
        store.stop();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [store, working]);
  return (
    <div className="flex h-full flex-col">
      {/*
        Tells a screen reader once that a reply is on its way. It is always
        here and outside the conversation, which is marked busy while a reply
        is written and may hold its changes back until then.
      */}
      <div role="status" className="sr-only">
        {working
          ? (questionWords(state.pending.parts) ??
            // Said once, at the start: not again after a question is answered.
            (state.pending.reply === '' && !usedTools(state.pending.parts) ? (
              'iCode is working'
            ) : (
              <Settled words={goingWords(state.pending.parts)} />
            )))
          : ''}
      </div>
      {/* What became of a message sent meanwhile: the conversation itself is busy, and is not read out. */}
      <div aria-live="polite" className="sr-only">
        {waitingWords(state)}
      </div>
      {state.inTab && (
        // A tab has no view title of its own for these, as the side view has.
        <div className="flex justify-end gap-1 px-2 pt-1">
          <IconButton
            label="New chat"
            icon="add"
            onClick={() => {
              store.newChat();
            }}
          />
          <IconButton
            label="Chat history"
            icon="history"
            onClick={() => {
              store.askHistory();
            }}
          />
          <IconButton
            label="API keys"
            icon="key"
            onClick={() => {
              store.openKeys();
            }}
          />
        </div>
      )}
      {empty ? <Welcome store={store} state={state} /> : <Thread store={store} state={state} />}
      <Composer store={store} state={state} />
      {state.rules !== null && <RulesNote store={store} rules={state.rules} />}
      {state.notSaved !== null && (
        <p className="px-4 pb-2 text-[0.92em] text-[var(--vscode-descriptionForeground)]">
          {state.notSaved}
        </p>
      )}
    </div>
  );
}

/**
 * The quiet line that names the project rules (AGENTS.md) the model follows
 * in this chat. Each folder name opens its file.
 */
function RulesNote({ store, rules }: { store: ChatStore; rules: RulesLine }): ReactNode {
  return (
    <p className="px-4 pb-2 text-[0.92em] text-[var(--vscode-descriptionForeground)]">
      {rules.folders.length > 0 && (
        <>
          Following AGENTS.md in{' '}
          {rules.folders.map((folder, index) => (
            <span key={index}>
              {index > 0 && ', '}
              <button
                type="button"
                className="icode-link"
                title={`Open the AGENTS.md of ${folder}`}
                onClick={() => {
                  store.openRules(index);
                }}
              >
                {folder}
              </button>
            </span>
          ))}
          .
        </>
      )}
      {rules.note !== undefined && (rules.folders.length > 0 ? ' ' : '') + rules.note}
    </p>
  );
}
