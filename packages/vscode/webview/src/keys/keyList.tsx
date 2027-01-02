import { type ReactNode, useEffect, useRef, useState } from 'react';
import { addressProblem, hostOf, nameProblem, writtenAddress } from '../../../src/keys/keyRules';
import type { KeysNote } from '../../../src/keys/shownKeys';
import { Icon, IconButton } from '../controls/controls';
import type { ChatStore } from '../store';
import { FIELD } from './keyForm';

/** The provider of a key of an earlier version, as a person reads it. */
const OLD_KEY_NAMES = { anthropic: 'Anthropic', 'openai-compatible': 'OpenAI or another server' };

const CHOOSE_TO_SEND = 'Choose a key to send your message';

const SMALL_BUTTON =
  'text-button rounded border border-[var(--vscode-widget-border,transparent)] px-2 py-0.5 text-[0.92em] hover:bg-[var(--vscode-toolbar-hoverBackground)]';

/**
 * One line of text typed in the list of keys: a name, or an address. What
 * is wrong with it is said below it, and it is passed on only when nothing is.
 */
function TextLine({
  label,
  start,
  placeholder,
  problem,
  fine,
  action,
  onDone,
  onCancel,
}: {
  label: string;
  start: string;
  placeholder?: string;
  problem: (typed: string) => string | undefined;
  fine?: (typed: string) => string;
  action: string;
  onDone: (typed: string) => void;
  onCancel: () => void;
}): ReactNode {
  const field = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState(start);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const wrong = typed.trim() === '' ? undefined : problem(typed);
  const ready = typed.trim() !== '' && wrong === undefined;
  const says = wrong ?? (ready ? fine?.(typed) : undefined);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1 px-1 py-1">
      <div className="flex items-center gap-1">
        <input
          ref={field}
          type="text"
          aria-label={label}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
          }}
          data-own-escape
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (event.key === 'Enter') {
              // Never a message sent by the form around the sheet.
              event.preventDefault();
              if (ready) {
                onDone(typed.trim());
              }
            } else if (event.key === 'Escape') {
              // Only this line is left. The list stays.
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            }
          }}
          className={`${FIELD} min-w-0 flex-1`}
        />
        <IconButton
          label={action}
          icon="check"
          disabled={!ready}
          onClick={() => {
            onDone(typed.trim());
          }}
        />
        <IconButton label="Cancel" icon="close" onClick={onCancel} />
      </div>
      {says !== undefined && (
        <p
          role="status"
          className={`text-[0.92em] ${wrong === undefined ? 'text-[var(--vscode-descriptionForeground)]' : 'text-[var(--vscode-errorForeground)]'}`}
        >
          {says}
        </p>
      )}
    </div>
  );
}

/**
 * The saved keys of the person. A tick takes the models of a key into the
 * list of models; the model picked there decides which key is used. The page
 * is told a name and a host of each, and never any part of a key.
 */
export function KeyList({
  keys,
  toSend = false,
  says,
  store,
}: {
  keys: KeysNote;
  /** A message in the box waits for a key to be chosen. */
  toSend?: boolean;
  /** Why the keys are not listed, when they are not. */
  says?: string | undefined;
  store: ChatStore;
}): ReactNode {
  const [naming, setNaming] = useState<string | null>(null);
  // When a name was saved or left, the cursor goes back to the line of that key.
  const rows = useRef<HTMLUListElement>(null);
  const named = useRef<string | null>(null);
  useEffect(() => {
    if (naming !== null) {
      named.current = naming;
    } else if (named.current !== null) {
      const id = named.current;
      named.current = null;
      rows.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(id)}"]`)?.focus();
    }
  }, [naming]);
  // The provider of the earlier key that an address is being typed for.
  const [placing, setPlacing] = useState<string | null>(null);
  const found = keys.found ?? [];
  const local = keys.local ?? [];
  // Sending the message brought the person here, so the cursor comes along: on
  // the list as a whole, where an Enter that is still held down chooses nothing.
  const list = useRef<HTMLDivElement>(null);
  const brought = useRef(toSend);
  useEffect(() => {
    if (brought.current) {
      list.current?.focus();
    }
  }, []);
  return (
    <div
      ref={list}
      role="group"
      aria-label={toSend ? CHOOSE_TO_SEND : 'API keys'}
      tabIndex={-1}
      className="flex flex-col p-1 outline-none"
    >
      {toSend && says === undefined && <p className="px-2 py-1.5">{CHOOSE_TO_SEND}</p>}
      {says !== undefined && (
        <p role="status" className="px-2 py-1.5 text-[var(--vscode-descriptionForeground)]">
          {says}
        </p>
      )}
      {says === undefined &&
        keys.items.length === 0 &&
        keys.old.length === 0 &&
        found.every((line) => line.problem !== undefined) &&
        local.every((line) => line.needsKey === true) && (
          <p className="px-2 py-1.5 text-[var(--vscode-descriptionForeground)]">
            No key is saved yet.
          </p>
        )}
      {keys.items.length > 0 && (
        <ul ref={rows} aria-label="Saved keys" className="flex flex-col">
          {keys.items.map((item) => (
            <li key={item.id} className="group flex items-center gap-0.5">
              {item.waiting !== undefined ? (
                <>
                  <span className="flex min-w-0 flex-1 flex-col px-2 py-1.5 opacity-70">
                    <span className="truncate">{item.label}</span>
                    <span className="break-all text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                      {item.waiting}
                    </span>
                  </span>
                  <IconButton
                    label={`Remove ${item.label}`}
                    icon="trash"
                    onClick={() => {
                      store.removeKey(item.id);
                    }}
                  />
                </>
              ) : naming === item.id ? (
                <TextLine
                  label={`Name of ${item.label}`}
                  start={item.label}
                  problem={(typed) => nameProblem(typed, item.place)}
                  action="Save the name"
                  onDone={(name) => {
                    setNaming(null);
                    store.renameKey(item.id, name);
                  }}
                  onCancel={() => {
                    setNaming(null);
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={item.hidden !== true}
                    data-key={item.id}
                    title={
                      item.hidden === true
                        ? 'Show the models of this key'
                        : 'Leave the models of this key out'
                    }
                    onClick={() => {
                      store.showKey(item.id, item.hidden === true);
                    }}
                    className="sheet-item flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left"
                  >
                    <span className="flex w-4 shrink-0 justify-center">
                      {item.hidden !== true && <Icon name="check" />}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">
                        {item.label}
                        {/* Which key a reply is sent with, in words beside the name. */}
                        {item.inUse === true && keys.items.length > 1 && (
                          <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                            {' '}
                            (in use)
                          </span>
                        )}
                      </span>
                      {/* A server that goes by its host is not named twice. */}
                      {(item.place !== item.label ||
                        item.from !== undefined ||
                        item.keyless === true) && (
                        <span className="break-all text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                          {item.from !== undefined
                            ? `${item.place}, from ${item.from}`
                            : item.keyless === true
                              ? `${item.place}, no key needed`
                              : item.place}
                        </span>
                      )}
                    </span>
                  </button>
                  {/* Both shown when the pointer or the keyboard is on the line, so the list reads as names. */}
                  <span className="flex gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                    <IconButton
                      label={`Rename ${item.label}`}
                      icon="edit"
                      onClick={() => {
                        setNaming(item.id);
                      }}
                    />
                    <IconButton
                      label={`Remove ${item.label}`}
                      icon="trash"
                      onClick={() => {
                        store.removeKey(item.id);
                      }}
                    />
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {found.length + local.length > 0 && (
        <div
          role="group"
          aria-label={
            keys.remote === true ? 'Found on the remote machine' : 'Found on this computer'
          }
          className="mt-1 flex flex-col gap-1 border-t border-[var(--vscode-widget-border,transparent)] px-2 pt-2 pb-1"
        >
          <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
            {keys.remote === true ? 'Found on the remote machine' : 'Found on this computer'}.
            {found.length > 0 && ' Keys are read when VS Code starts.'}
          </span>
          {local.map((line) => (
            <div key={line.port} className="flex items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{line.label}</span>
                <span className="break-words text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                  {line.needsKey === true
                    ? `${line.place} needs a key.`
                    : `${line.place}, no key needed`}
                </span>
              </span>
              {line.needsKey !== true && (
                <button
                  type="button"
                  aria-label={`Use ${line.label}`}
                  className={SMALL_BUTTON}
                  onClick={() => {
                    store.useLocal(line.port);
                  }}
                >
                  Use
                </button>
              )}
            </div>
          ))}
          {found.map((line) => (
            <div key={line.variable} className="flex items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{line.label ?? line.variable}</span>
                <span className="break-words text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                  {line.problem ??
                    `${line.variable}, sent only to ${line.place ?? ''}${line.base === undefined ? '' : ` (set by ${line.base})`}`}
                </span>
              </span>
              {line.problem === undefined && (
                <button
                  type="button"
                  aria-label={`Use ${line.label ?? line.variable} from ${line.variable}`}
                  className={SMALL_BUTTON}
                  onClick={() => {
                    store.useFoundKey(line.variable);
                  }}
                >
                  Use
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {keys.old.map((old) => (
        <div
          key={old.provider}
          role="group"
          aria-label={`Key from an earlier version, ${OLD_KEY_NAMES[old.provider]}`}
          className="mt-1 flex flex-col gap-1 border-t border-[var(--vscode-widget-border,transparent)] px-2 pt-2 pb-1"
        >
          <span>Key from an earlier version ({OLD_KEY_NAMES[old.provider]})</span>
          <div className="flex flex-wrap gap-1">
            {old.suggested !== undefined && (
              <button
                type="button"
                className={SMALL_BUTTON}
                onClick={() => {
                  store.keepOldKey(old.provider, 'suggested');
                }}
              >
                Use with {old.suggested}
              </button>
            )}
            {old.suggested !== old.own && (
              <button
                type="button"
                className={SMALL_BUTTON}
                onClick={() => {
                  store.keepOldKey(old.provider, 'own');
                }}
              >
                Use with {old.own}
              </button>
            )}
            <button
              type="button"
              className={SMALL_BUTTON}
              onClick={() => {
                setPlacing(old.provider);
              }}
            >
              Other address
            </button>
            <button
              type="button"
              className={SMALL_BUTTON}
              onClick={() => {
                store.removeOldKey(old.provider);
              }}
            >
              Remove
            </button>
          </div>
          {placing === old.provider && (
            <TextLine
              label="Address of the server"
              start=""
              placeholder="https://"
              problem={addressProblem}
              fine={(typed) => `Sent only to ${hostOf(writtenAddress(typed))}.`}
              action="Use"
              onDone={(address) => {
                setPlacing(null);
                store.keepOldKey(old.provider, 'other', address);
              }}
              onCancel={() => {
                setPlacing(null);
              }}
            />
          )}
        </div>
      ))}
      <button
        type="button"
        onClick={() => {
          store.addKey();
        }}
        className="sheet-item mt-1 flex items-center gap-2 rounded px-2 py-1.5 text-left"
      >
        <Icon name="add" />
        Add a key
      </button>
    </div>
  );
}
