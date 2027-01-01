// The saved keys, and the keys and servers found on the computer, as the page
// lists them. This file has no dependency on Node or on VS Code: the page, which runs
// in a browser, uses it as the extension does.

/** The kinds of provider a key can be for. */
export const KEY_PROVIDERS = ['anthropic', 'openai-compatible'] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

/** A saved key as the page lists it: its name and where it goes. Never a part of the key. */
export interface KeyLine {
  readonly id: string;
  /** The name the person reads, and can change. */
  readonly label: string;
  /** The host the key is sent to. */
  readonly place: string;
  /** Set on the key in use in this window. */
  readonly inUse?: true;
  /** Set when the models of this key are left out of the list of models. */
  readonly hidden?: true;
  /** The variable of the environment the key is read from, for a key that is not saved itself. */
  readonly from?: string;
  /** Why a key read from a variable cannot be used now. */
  readonly waiting?: string;
  /** Set for a server on this computer that needs no key. */
  readonly keyless?: true;
}

/** A model server found on this computer, by its port, or one that asks for a key. */
export interface LocalLine {
  readonly port: number;
  readonly label: string;
  readonly place: string;
  readonly needsKey?: true;
}

/**
 * A key found in the environment of the editor, by the name of its
 * variable, with the name it would get and its host, or why it cannot be used.
 */
export interface FoundLine {
  readonly variable: string;
  readonly label?: string;
  readonly place?: string;
  /** The variable that set the address in place of the provider's own. */
  readonly base?: string;
  readonly problem?: string;
}

/** A key that an earlier version saved, which has no address of its own yet. */
export interface OldKeyLine {
  readonly provider: KeyProvider;
  /** The host the settings of that version name for it, for the person to confirm. */
  readonly suggested?: string;
  /** The host of the company itself. */
  readonly own: string;
}

/** The saved keys, as the page lists them above the message box. */
export interface KeysNote {
  readonly items: readonly KeyLine[];
  readonly old: readonly OldKeyLine[];
  /** Keys found in the environment that are not in use yet. */
  readonly found?: readonly FoundLine[];
  /** Set when the window is remote: variables are then read on the other machine. */
  readonly remote?: true;
  /** Model servers found on this computer that are not saved yet. */
  readonly local?: readonly LocalLine[];
}

/** Where the person says a key of an earlier version belongs. */
export const OLD_KEY_PLACES = ['suggested', 'own', 'other'] as const;
export type OldKeyPlace = (typeof OLD_KEY_PLACES)[number];

const MOST_KEYS = 200;
export const LONGEST_KEY_TEXT = 300;

/** Whether a value from the extension is a list of saved keys for the page. */
export function isKeysNote(value: unknown): value is KeysNote {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { items, old, found, remote, local } = value as Record<string, unknown>;
  const text = (one: unknown): boolean =>
    typeof one === 'string' && one !== '' && one.length <= LONGEST_KEY_TEXT;
  const provider = (one: unknown): boolean => KEY_PROVIDERS.some((known) => known === one);
  return (
    Array.isArray(items) &&
    items.length <= MOST_KEYS &&
    items.every((one: unknown) => {
      if (typeof one !== 'object' || one === null) {
        return false;
      }
      const line = one as Record<string, unknown>;
      return (
        text(line.id) &&
        text(line.label) &&
        text(line.place) &&
        (line.inUse === undefined || line.inUse === true) &&
        (line.hidden === undefined || line.hidden === true) &&
        (line.from === undefined || text(line.from)) &&
        (line.waiting === undefined || text(line.waiting)) &&
        (line.keyless === undefined || line.keyless === true)
      );
    }) &&
    Array.isArray(old) &&
    old.length <= KEY_PROVIDERS.length &&
    old.every((one: unknown) => {
      if (typeof one !== 'object' || one === null) {
        return false;
      }
      const line = one as Record<string, unknown>;
      return (
        provider(line.provider) &&
        text(line.own) &&
        (line.suggested === undefined || text(line.suggested))
      );
    }) &&
    (found === undefined ||
      (Array.isArray(found) &&
        found.length <= MOST_KEYS &&
        found.every((one: unknown) => {
          if (typeof one !== 'object' || one === null) {
            return false;
          }
          const line = one as Record<string, unknown>;
          // A key that can be used, or a reason that it cannot.
          return (
            text(line.variable) &&
            (line.problem === undefined
              ? text(line.label) && text(line.place) && (line.base === undefined || text(line.base))
              : text(line.problem) &&
                line.label === undefined &&
                line.place === undefined &&
                line.base === undefined)
          );
        }))) &&
    (remote === undefined || remote === true) &&
    (local === undefined ||
      (Array.isArray(local) &&
        local.length <= MOST_KEYS &&
        local.every((one: unknown) => {
          if (typeof one !== 'object' || one === null) {
            return false;
          }
          const line = one as Record<string, unknown>;
          return (
            Number.isInteger(line.port) &&
            (line.port as number) > 0 &&
            (line.port as number) < 65536 &&
            text(line.label) &&
            text(line.place) &&
            (line.needsKey === undefined || line.needsKey === true)
          );
        })))
  );
}
