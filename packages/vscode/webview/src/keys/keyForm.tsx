import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  KEY_PLACES,
  KNOWN_SERVERS,
  keyServer,
  type KeyPlace,
  addressProblem,
  placeAddress,
  hostOf,
  ANTHROPIC_ADDRESS,
  OPENAI_ADDRESS,
  keyWords,
  nameProblem,
  writtenAddress,
  keyOwner,
} from '../../../src/keys/keyRules';

/** The look of a line to type in. */
export const FIELD =
  'rounded-md border border-[var(--vscode-input-border,transparent)] bg-[var(--vscode-input-background)] px-2 py-1 text-[var(--vscode-input-foreground)] outline-none placeholder:text-[var(--vscode-input-placeholderForeground)] focus:border-[var(--vscode-focusBorder)]';

/** The places a key that is not recognised can belong to, as a person reads them. */
const PLACE_NAMES: Record<KeyPlace, string> = {
  openai: 'OpenAI',
  ...(Object.fromEntries(
    Object.entries(KNOWN_SERVERS).map(([place, server]) => [place, server.name]),
  ) as Record<keyof typeof KNOWN_SERVERS, string>),
  // Named with its model, to tell it apart from Groq in the same list.
  xai: 'xAI (Grok)',
  'openai-server': 'Other OpenAI-compatible server',
  'anthropic-server': 'Other Anthropic-compatible server',
};

/**
 * Where a person types a new key. While it is typed, the form says where
 * the key will be sent. A key that is not recognised needs a place, and a
 * server needs its address. The extension checks all of it again.
 *
 * The key lives only in its field: the page keeps no copy of it, and the
 * field is emptied when the key is passed on.
 */
export function KeyForm({
  toSend = false,
  taken,
  onSave,
  onCancel,
}: {
  /** A message in the box waits for this key. */
  toSend?: boolean;
  /** The hosts that already have a saved key. */
  taken: readonly string[];
  onSave: (key: string, place?: KeyPlace, address?: string, name?: string) => void;
  onCancel: () => void;
}): ReactNode {
  const key = useRef<HTMLInputElement>(null);
  // What is said of the key that is typed, and whether its place is known. Never a part of it.
  const [said, setSaid] = useState<{ words: string; ok: boolean; known: boolean; host?: string }>({
    words: '',
    ok: false,
    known: false,
  });
  const [name, setName] = useState('');
  const [place, setPlace] = useState<KeyPlace | undefined>(undefined);
  const [address, setAddress] = useState('');
  useEffect(() => {
    key.current?.focus();
  }, []);
  const asksPlace = said.ok && !said.known;
  // A place of its own has its address. Another server needs one typed.
  const fixed = asksPlace && place !== undefined ? placeAddress(place) : undefined;
  const server = asksPlace && place !== undefined && fixed === undefined;
  const typedAddress = address.trim();
  const wrong = server && typedAddress !== '' ? addressProblem(typedAddress) : undefined;
  const placed =
    said.ok &&
    (said.known || fixed !== undefined || (server && typedAddress !== '' && wrong === undefined));
  // Where the key will go, once that is known.
  const host = !placed
    ? undefined
    : said.known
      ? said.host
      : fixed !== undefined
        ? hostOf(fixed)
        : hostOf(writtenAddress(typedAddress));
  // A name is offered only for a further key of a place: the first needs none to be told apart.
  const further = host !== undefined && taken.includes(host);
  const typedName = further ? name.trim() : '';
  const badName = typedName === '' || host === undefined ? undefined : nameProblem(typedName, host);
  const ready = placed && badName === undefined;
  const named = typedName === '' ? undefined : typedName;
  const save = (): void => {
    const field = key.current;
    if (field === null || !ready) {
      return;
    }
    const value = field.value;
    field.value = '';
    if (said.known) {
      onSave(value, undefined, undefined, named);
    } else if (server) {
      onSave(value, place, typedAddress, named);
    } else {
      onSave(value, place, undefined, named);
    }
  };
  const onEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      save();
    }
  };
  return (
    <div
      role="group"
      aria-label="Add a key"
      className="flex flex-col gap-2 p-2.5"
      onKeyDown={(event) => {
        // Enter in a field of this form never sends the message of the form around it.
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault();
        }
      }}
    >
      <label className="flex flex-col gap-1">
        <span>{toSend ? 'Add a key to send your message' : 'Add a key'}</span>
        <input
          ref={key}
          type="password"
          placeholder="Paste your API key"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            const now = keyWords(event.target.value);
            const owner = now.ok ? keyOwner(event.target.value) : undefined;
            const server = now.ok ? keyServer(event.target.value) : undefined;
            const own =
              owner === 'anthropic'
                ? ANTHROPIC_ADDRESS
                : owner === 'openai'
                  ? OPENAI_ADDRESS
                  : server === undefined
                    ? undefined
                    : KNOWN_SERVERS[server].address;
            setSaid({
              ...now,
              known: own !== undefined,
              ...(own === undefined ? {} : { host: hostOf(own) }),
            });
          }}
          onKeyDown={onEnter}
          className={FIELD}
        />
      </label>
      <p
        role="status"
        className={`text-[0.92em] ${said.words !== '' && !said.ok ? 'text-[var(--vscode-errorForeground)]' : 'text-[var(--vscode-descriptionForeground)]'}`}
      >
        {said.words === '' ? 'Stored in the secret storage of the editor.' : said.words}
      </p>
      {asksPlace && (
        <fieldset className="grid grid-cols-2 gap-x-2 gap-y-1">
          <legend className="sr-only">The provider of the key</legend>
          {KEY_PLACES.map((one) => (
            <label
              key={one}
              // The two kinds of other server have long names, and a line each.
              className={`flex min-w-0 items-center gap-1.5 ${one.endsWith('-server') ? 'col-span-2' : ''}`}
            >
              <input
                type="radio"
                name="key-place"
                checked={place === one}
                onChange={() => {
                  setPlace(one);
                }}
              />
              {PLACE_NAMES[one]}
            </label>
          ))}
          {/* Always in the page, so that a screen reader says what comes into it. */}
          <p
            role="status"
            className="col-span-2 text-[0.92em] text-[var(--vscode-descriptionForeground)]"
          >
            {fixed === undefined ? '' : `Sent only to ${hostOf(fixed)}.`}
          </p>
          {server && (
            <div className="col-span-2 flex flex-col gap-1">
              <input
                type="text"
                aria-label="Address of the server"
                placeholder="https://"
                autoComplete="off"
                spellCheck={false}
                value={address}
                onChange={(event) => {
                  setAddress(event.target.value);
                }}
                onKeyDown={onEnter}
                className={FIELD}
              />
              {typedAddress !== '' && (
                <p
                  role="status"
                  className={`text-[0.92em] ${wrong === undefined ? 'text-[var(--vscode-descriptionForeground)]' : 'text-[var(--vscode-errorForeground)]'}`}
                >
                  {wrong ?? `Sent only to ${hostOf(writtenAddress(typedAddress))}.`}
                </p>
              )}
            </div>
          )}
        </fieldset>
      )}
      {further && (
        <label className="flex flex-col gap-1">
          <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
            Another key for {host}. Name (optional)
          </span>
          <input
            type="text"
            aria-label="Name of the key"
            autoComplete="off"
            spellCheck={false}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
            onKeyDown={onEnter}
            className={FIELD}
          />
          {badName !== undefined && (
            <span role="status" className="text-[0.92em] text-[var(--vscode-errorForeground)]">
              {badName}
            </span>
          )}
        </label>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="text-button rounded-md px-2.5 py-1 hover:bg-[var(--vscode-toolbar-hoverBackground)]"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!ready}
          onClick={save}
          className="text-button rounded-md bg-[var(--vscode-button-background)] px-2.5 py-1 text-[var(--vscode-button-foreground)] hover:bg-[var(--vscode-button-hoverBackground)] disabled:cursor-default disabled:opacity-40"
        >
          Save
        </button>
      </div>
    </div>
  );
}
